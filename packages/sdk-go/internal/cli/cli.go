// Package cli parses flags, dispatches commands, and emits results. Mirrors
// index.ts: same flags, per-command extra fields, and exit codes.
package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/badge"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/changelog"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	detectcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/export"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/freshness"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	initcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/init"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/serve"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/status"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/updatepin"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/ecosystem"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/git"
	"github.com/leji-org/leji/packages/sdk-go/internal/jsonenc"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
	"github.com/leji-org/leji/packages/sdk-go/internal/lejiignore"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/mounts"
	"github.com/leji-org/leji/packages/sdk-go/internal/schemas"
	"github.com/leji-org/leji/packages/sdk-go/internal/writeplan"
)

type flags struct {
	root         string
	json         bool
	check        bool
	strict       bool
	yes          bool
	open         bool
	content      bool
	dryRun       bool
	wireAdapters bool
	noAgents     bool
	hooks        bool
	explain      bool
	fetch        bool
	allowNonFF   bool
	checkIntegr  bool
	help         bool
	version      bool
	port         *int
	dir          string
	level        string
	mode         string
	name         string
	hasName      bool
	agent        string
	host         string
	role         string
	out          string
	hasOut       bool
	keep         int
	hasKeep      bool
	before       string
	hasBefore    bool
	provider     string
	paths        string
	categories   string
	// topics is repeatable: one whole topic per occurrence, accumulated in order.
	topics     []string
	asOf       string
	federation string
	to         string
	hasTo      bool
	hostArgs   []string
}

// fullOidRe is the schema's own pin shape: a full commit id, never an
// abbreviation and never a revision expression, so all three SDKs accept one
// spelling.
var fullOidRe = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)

// quoteTopic renders s the way Node's JSON.stringify(s) does. jsonenc covers the
// ordinary escapes; a lone surrogate (the only reason this message is ever
// printed) arrives as its three-byte WTF-8 encoding, which jsonenc would decode
// to U+FFFD, so it is emitted here as the `\udXXX` escape a well-formed
// JSON.stringify writes.
func quoteTopic(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for i := 0; i < len(s); {
		if s[i] == 0xED && i+2 < len(s) && s[i+1] >= 0xA0 && s[i+1] <= 0xBF && s[i+2] >= 0x80 && s[i+2] <= 0xBF {
			fmt.Fprintf(&b, "\\u%04x", 0xD000|(int(s[i+1]&0x3F)<<6)|int(s[i+2]&0x3F))
			i += 3
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		enc, _ := jsonenc.Marshal(string(r))
		b.Write(enc[1 : len(enc)-1])
		i += size
	}
	b.WriteByte('"')
	return b.String()
}

// shortCommit truncates a commit id the way the TS reference's slice(0, 12) does:
// by UTF-16 code units, which for a hex object id is the same as bytes.
func shortCommit(commit string) string {
	if len(commit) <= 12 {
		return commit
	}
	return commit[:12]
}

// isFlagToken reports whether a token is itself a flag (not a bare "-") and so
// cannot be a value: `--root --json` is a missing value, not root="--json".
func isFlagToken(v string, ok bool) bool {
	return ok && v != "-" && strings.HasPrefix(v, "-")
}

// keepMax is the largest `--keep`, chosen so all three SDKs carry the value
// identically: above it strconv.Atoi overflows while Node's Number() and
// Python's int() keep going, and no changelog has 2^31 entries.
const keepMax = 2147483647

// expandEqualsFlags expands `--flag=value` into `--flag value` for declared
// value flags, so both spellings work (`--federation=available` and
// `--federation available`). Tokens after a literal `--` are host pass-through
// and stay untouched.
func expandEqualsFlags(argv []string) []string {
	out := make([]string, 0, len(argv))
	passthrough := false
	for _, a := range argv {
		if a == "--" {
			passthrough = true
		}
		eq := -1
		if !passthrough && strings.HasPrefix(a, "--") {
			eq = strings.Index(a, "=")
		}
		if eq > 2 && valueFlags[a[:eq]] {
			out = append(out, a[:eq], a[eq+1:])
		} else {
			out = append(out, a)
		}
	}
	return out
}

func parseFlags(argv []string) (flags, []string, string) {
	argv = expandEqualsFlags(argv)
	f := flags{root: ".", dir: "."}
	var rest []string
	for i := 0; i < len(argv); i++ {
		arg := argv[i]
		switch arg {
		case "--hooks":
			f.hooks = true
		case "--":
			// Everything after a literal -- passes verbatim to the launched host.
			// Only `start` declares `--` in cli.json, and the per-command flag check
			// rejects it anywhere else: a swallowed `leji validate -- --bogus` exited
			// 0, so a typo'd flag reported success on a validation command.
			f.hostArgs = argv[i+1:]
			i = len(argv)
		case "--root":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--root requires a value"
			}
			f.root = v
		case "--dir":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--dir requires a value"
			}
			f.dir = v
		case "--level":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--level requires a value"
			}
			if v != "core" && v != "indexed" {
				return f, rest, "--level must be core or indexed"
			}
			f.level = v
		case "--mode":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--mode requires a value"
			}
			if v != "solo" && v != "team" {
				return f, rest, "--mode must be solo or team"
			}
			f.mode = v
		case "--name":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--name requires a value"
			}
			f.name = v
			f.hasName = true
		case "--agent":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--agent requires a value"
			}
			f.agent = v
		case "--host":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--host requires a value"
			}
			f.host = v
		case "--role":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--role requires a value"
			}
			f.role = v
		case "--out":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--out requires a value"
			}
			f.out = v
			f.hasOut = true
		case "--keep":
			i++
			raw, ok := "", i < len(argv)
			if ok {
				raw = argv[i]
			}
			if raw == "" || isFlagToken(raw, ok) {
				return f, rest, "--keep requires a value"
			}
			v, err := strconv.Atoi(raw)
			if err != nil || v < 1 || v > keepMax {
				return f, rest, "--keep must be a positive integer"
			}
			f.keep = v
			f.hasKeep = true
		case "--before":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--before requires a value"
			}
			f.before = v
			f.hasBefore = true
		case "--provider":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--provider requires a value"
			}
			f.provider = v
		case "--paths":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--paths requires a value"
			}
			f.paths = v
		case "--categories":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--categories requires a value"
			}
			f.categories = v
		// Repeatable and never comma-split: a topic is free text, so a comma inside
		// one would be unrepresentable under the --paths/--categories list form. An
		// empty occurrence is kept here and rejected by the command, so the caller
		// gets the topic-shaped message rather than a bare usage dump.
		case "--topics":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if !ok || isFlagToken(v, ok) {
				return f, rest, "--topics requires a value"
			}
			f.topics = append(f.topics, v)
		case "--as-of":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--as-of requires a value"
			}
			f.asOf = v
		case "--open":
			f.open = true
		case "--fetch":
			f.fetch = true
		case "--allow-non-fast-forward":
			f.allowNonFF = true
		case "--to":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--to requires a value"
			}
			if !fullOidRe.MatchString(v) {
				return f, rest, "--to must be a full 40- or 64-character lowercase hex commit id"
			}
			f.to = v
			f.hasTo = true
		case "--federation":
			i++
			v, ok := "", i < len(argv)
			if ok {
				v = argv[i]
			}
			if v == "" || isFlagToken(v, ok) {
				return f, rest, "--federation requires a value"
			}
			f.federation = v
		case "--check-integrity":
			f.checkIntegr = true
		case "--port":
			i++
			raw, ok := "", i < len(argv)
			if ok {
				raw = argv[i]
			}
			if raw == "" || isFlagToken(raw, ok) {
				return f, rest, "--port requires a value"
			}
			v, err := strconv.Atoi(raw)
			if err != nil || v < 0 || v > 65535 {
				return f, rest, "--port must be 0-65535"
			}
			f.port = &v
		case "--json":
			f.json = true
		case "--check":
			f.check = true
		case "--content":
			f.content = true
		case "--dry-run":
			f.dryRun = true
		case "--wire-adapters":
			f.wireAdapters = true
		case "--no-agents":
			f.noAgents = true
		case "--explain":
			f.explain = true
		case "--strict":
			f.strict = true
		case "--yes", "-y":
			f.yes = true
		case "-h", "--help":
			f.help = true
		// No -V: there is no --verbose flag, so the GNU "-v means verbose"
		// convention does not apply.
		case "-v", "--version":
			f.version = true
		default:
			if strings.HasPrefix(arg, "-") {
				return f, rest, "unknown option " + arg
			}
			rest = append(rest, arg)
		}
	}
	return f, rest, ""
}

// printUnindexedNudge writes the `index` generate run's closing nudge.
// Byte-identical in all three SDKs and quiet at zero: a layer with nothing
// unindexed says nothing.
func printUnindexedNudge(count int) {
	if count <= 0 {
		return
	}
	fmt.Printf("%d file(s) unindexed: add to a category index or leave as reference deliberately\n", count)
}

// runExport is the one export run, reached by both of its names: `leji export`
// (the front door) and `leji viewer build` (the viewer subsystem's name for the same
// operation, beside `viewer serve`). One code path, so the two are byte-identical by
// construction: same default output, same JSON document, same exits.
//
// Exits: 0 written (warnings allowed), 1 an error finding (or, under `--strict`, a
// lint finding) with the target left byte-untouched, 2 a usage error or a refusal.
func runExport(f flags, ignoreContext *lejiignore.Context) int {
	load := manifest.LoadManifest(f.root)
	out := ""
	if f.hasOut {
		out = f.out
	}
	// A failure before the pipeline can run (an unreadable manifest) reports in the
	// command's OWN document, never the generic one: a `--json` consumer parses one
	// shape under every outcome and either name.
	if load.Manifest == nil {
		declared := out
		if declared == "" {
			declared = layout.DistRel
		}
		return reportExport(f, export.BuildResult{Out: declared, Findings: load.Findings})
	}
	r, err := export.BuildViewer(f.root, load.Manifest, out, export.Options{
		Strict:        f.strict,
		IgnoreContext: ignoreContext,
		PrintLine:     func(line string) { fmt.Fprintln(os.Stderr, escapeControls(line)) },
	})
	if err != nil {
		errorLine(err.Error())
		return 2
	}
	return reportExport(f, r)
}

// reportExport is the one export report, for every outcome the pipeline can reach.
func reportExport(f flags, r export.BuildResult) int {
	sorted := findings.Sort(r.Findings)
	if f.json {
		// The canonical JSON document for this command, under either name.
		o := newJSONObj()
		o.set("command", "export")
		o.set("ok", r.Wrote)
		o.set("out", r.Out)
		arr := make([]any, 0, len(sorted))
		for _, fnd := range sorted {
			arr = append(arr, findingToMap(fnd))
		}
		o.set("findings", arr)
		o.set("warning", export.ProtectWarning)
		var buf bytes.Buffer
		o.encode(&buf, "", "  ")
		fmt.Println(buf.String())
		if r.Wrote {
			return 0
		}
		return 1
	}
	if !r.Wrote {
		s := findings.Summarize(sorted)
		printFindings(sorted)
		errWord := "errors"
		if s.Errors == 1 {
			errWord = "error"
		}
		warnWord := "warnings"
		if s.Warnings == 1 {
			warnWord = "warning"
		}
		strictNote := ""
		if f.strict {
			strictNote = "; strict, the export is not written"
		}
		fmt.Printf("failed (%d %s, %d %s%s)\n", s.Errors, errWord, s.Warnings, warnWord, strictNote)
		return 1
	}
	// Human mode says where the export went and repeats the protect-your-context
	// warning, which is the part a person must act on before hosting it.
	fmt.Println(escapeControls(fmt.Sprintf("Exported the static viewer to %s/", r.Out)))
	fmt.Printf("\n%s\n", export.ProtectWarning)
	return 0
}

// nullEmpty maps a badge field's "" (no value) to JSON null. None of them has a
// legitimate empty value, so the empty string is unambiguously "none".
func nullEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// reportBadge is the one `leji badge` report, for every outcome the command can
// reach. The JSON document is the shared emit() shape plus the badge's own fields,
// emitted under success and refusal alike so a consumer parses one document; the
// human channel says what was written and hands over the markdown line to paste.
//
// Exits: `0` the badge is written or already current, `1` a conformance error
// finding or nothing machine-verified in this run, `2` a `--out` usage error
// (rendered by the caller, with no level reported) or a refusal to overwrite a file
// that is not a badge of this contract.
func reportBadge(f flags, r badge.Result) int {
	sorted := findings.Sort(r.Findings)
	summary := findings.Summarize(sorted)
	ok := summary.Errors == 0
	code := 1
	if ok {
		code = 0
	}
	if r.Refusal != "" {
		code = 2
	}
	if f.json {
		extra := newExtra()
		extra.set("out", nullEmpty(r.Out))
		extra.set("level", nullEmpty(r.Level))
		extra.set("claimedLevel", nullEmpty(r.ClaimedLevel))
		extra.set("verifiedLevel", nullEmpty(r.VerifiedLevel))
		extra.set("markdown", nullEmpty(r.Markdown))
		extra.set("action", nullEmpty(r.Action))
		fmt.Println(emitJSON("badge", ok, sorted, summary, extra))
		if r.Refusal != "" {
			errorLine(r.Refusal)
		}
		return code
	}
	if r.Refusal != "" {
		errorLine(r.Refusal)
		return 2
	}
	if !ok {
		printFindings(sorted)
		fmt.Println("Run leji conformance --explain.")
		return 1
	}
	verb := "Unchanged"
	switch r.Action {
	case badge.Wrote:
		verb = "Wrote"
	case badge.Overwrote:
		verb = "Overwrote"
	}
	fmt.Printf("%s %s: %s\n", verb, r.Out, badge.Label(r.Level))
	// The badge states what this run verified, so a claim it did not reach is said
	// out loud rather than quietly dropped.
	if r.ClaimedLevel != "" && r.ClaimedLevel != r.VerifiedLevel {
		fmt.Printf("Claimed %s; this offline run verified %s (leji conformance --federation=verify checks the claim).\n",
			r.ClaimedLevel, r.VerifiedLevel)
	}
	fmt.Print("\nAdd it to your README (paths are relative to the repository root):\n\n")
	fmt.Println(strings.TrimRight(r.Markdown, "\n"))
	return 0
}

// emit prints findings and returns the exit code (0 ok, 1 on errors).
func emit(command string, fs []findings.Finding, asJSON bool, extra *orderedExtra) int {
	sorted := findings.Sort(fs)
	summary := findings.Summarize(sorted)
	ok := summary.Errors == 0
	if asJSON {
		fmt.Println(emitJSON(command, ok, sorted, summary, extra))
	} else {
		printFindings(sorted)
		var parts []string
		if extra != nil {
			for _, k := range extra.keys {
				v := extra.values[k]
				switch v.(type) {
				case string, int:
					parts = append(parts, fmt.Sprintf("%s: %v", k, v))
				}
			}
		}
		errWord := "errors"
		if summary.Errors == 1 {
			errWord = "error"
		}
		warnWord := "warnings"
		if summary.Warnings == 1 {
			warnWord = "warning"
		}
		status := "failed"
		if ok {
			status = "ok"
		}
		extras := ""
		if len(parts) > 0 {
			extras = "; " + strings.Join(parts, ", ")
		}
		fmt.Println(escapeControls(fmt.Sprintf("%s (%d %s, %d %s%s)", status, summary.Errors, errWord, summary.Warnings, warnWord, extras)))
	}
	if ok {
		return 0
	}
	return 1
}

// reportScaffoldIndex reports index-generation findings from init/adopt. The
// scaffold is already on disk, so this never unwinds it; it says what could not be
// indexed and returns the exit status, because a scaffold whose index is missing
// will fail the CI that `leji ci` generates and reporting success would hide that
// until then.
// isCalendarDate reports whether v is a real calendar date in YYYY-MM-DD. Parsing
// is the check: a pattern alone accepts 2026-02-30.
func isCalendarDate(v string) bool {
	t, err := time.Parse("2006-01-02", v)
	return err == nil && t.Format("2006-01-02") == v
}

func reportScaffoldIndex(fs []findings.Finding) int {
	if !findings.HasErrors(fs) {
		return 0
	}
	fmt.Println()
	printFindings(findings.Sort(fs))
	fmt.Fprintln(os.Stderr, "leji: the context index could not be generated, so it was not written.")
	fmt.Fprintln(os.Stderr, "      The scaffold is in place; fix the findings above and run `leji index`.")
	return 1
}

// escapeControls is a finding line with every control character written as an escape.
// A finding's path, message and detail can hold text taken from a file or a file name,
// and a terminal obeys a control character it is sent, so one printed as it is could
// hide or rewrite the lines around it. The control characters are U+0000 to U+001F,
// U+007F and U+0080 to U+009F, and each is written as JSON.stringify writes it: the five
// short forms, and \u00xx for every other, U+007F and U+0080 to U+009F included, which
// JSON leaves as they are. A byte that is not UTF-8 is written as U+FFFD, as the other
// two CLIs write it: a byte from 0x80 to 0x9F would otherwise reach a terminal that
// reads it as a control. Nothing else changes: a backslash already in the text stays one
// backslash, so the line is for a person to read, and the --json document carries the
// exact string. It runs on the whole composed line, so a field added to the line later
// is escaped too.
func escapeControls(line string) string {
	var b strings.Builder
	// Ranging over a string gives utf8.RuneError, U+FFFD, for each byte that is not
	// UTF-8, so WriteRune writes U+FFFD in its place.
	for _, r := range line {
		switch r {
		case '\b':
			b.WriteString(`\b`)
		case '\t':
			b.WriteString(`\t`)
		case '\n':
			b.WriteString(`\n`)
		case '\f':
			b.WriteString(`\f`)
		case '\r':
			b.WriteString(`\r`)
		default:
			if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
				fmt.Fprintf(&b, "\\u%04x", r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	return b.String()
}

// errorLine writes one "leji: <message>" line on standard error. The message can hold
// text taken from a file, a file name or leji.json, so the whole line is written with
// its control characters as escapes.
func errorLine(message string) {
	fmt.Fprintln(os.Stderr, escapeControls("leji: "+message))
}

// adoptedForDisplay is the adoption result as text output shows it: each path and each
// manifest value with its control characters written as escapes. The --json document
// is built from the result as it is.
func adoptedForDisplay(result initcmd.AdoptResult) initcmd.AdoptResult {
	escapeAll := func(list []string) []string {
		if list == nil {
			return nil
		}
		out := make([]string, len(list))
		for i, s := range list {
			out[i] = escapeControls(s)
		}
		return out
	}
	shown := result
	if result.Manifest != nil {
		m := *result.Manifest
		m.BootProfilePath = escapeControls(m.BootProfilePath)
		m.RootPath = escapeControls(m.RootPath)
		shown.Manifest = &m
	}
	shown.Plan = make([]writeplan.PlanEntry, len(result.Plan))
	for i, e := range result.Plan {
		e.Rel = escapeControls(e.Rel)
		shown.Plan[i] = e
	}
	shown.Wired = escapeAll(result.Wired)
	shown.Recorded = escapeAll(result.Recorded)
	shown.Migrated = escapeAll(result.Migrated)
	shown.GovernanceIndex = escapeControls(result.GovernanceIndex)
	shown.ArchivesOutsideLayer = escapeAll(result.ArchivesOutsideLayer)
	return shown
}

// printNotices prints the lines a scaffold has about the standing folders and files whose
// names it did not take, after a blank line, or nothing when there are none.
func printNotices(notices []string) {
	if len(notices) == 0 {
		return
	}
	fmt.Println()
	for _, line := range notices {
		fmt.Println(escapeControls(line))
	}
}

func printFindings(fs []findings.Finding) {
	for _, f := range fs {
		where := ""
		if f.HasPath && f.Path != "" {
			where = " " + f.Path
			// A rule that locates a line says so, so a reader can go to it.
			if f.Line > 0 {
				where += ":" + strconv.Itoa(f.Line)
			}
		}
		sev := "warning"
		if f.Severity == findings.Error {
			sev = "error  "
		}
		// A rule that names the act it failed at says which one, on the same line.
		detail := ""
		if f.Detail != "" {
			detail = " (detail: " + f.Detail + ")"
		}
		fmt.Println(escapeControls(fmt.Sprintf("%s %s%s: %s%s", sev, f.Rule, where, f.Message, detail)))
	}
}

// orderedExtra preserves the insertion order of the per-command extra fields.
type orderedExtra struct {
	keys   []string
	values map[string]any
}

func newExtra() *orderedExtra { return &orderedExtra{values: map[string]any{}} }
func (e *orderedExtra) set(k string, v any) {
	if _, ok := e.values[k]; !ok {
		e.keys = append(e.keys, k)
	}
	e.values[k] = v
}

func findingToMap(f findings.Finding) *jsonObj {
	o := newJSONObj()
	o.set("rule", f.Rule)
	o.set("severity", f.Severity)
	if f.HasPath {
		o.set("path", f.Path)
	}
	// The rendering lint locates its findings; every other rule carries neither key,
	// and the field is omitted rather than emitted as a zero (matching Node/Python).
	if f.Line > 0 {
		o.set("line", f.Line)
	}
	if f.Construct != "" {
		o.set("construct", f.Construct)
	}
	o.set("message", f.Message)
	// A rule with more than one act names the one it failed at, immediately after
	// the message; every other rule carries no such key.
	if f.Detail != "" {
		o.set("detail", f.Detail)
	}
	return o
}

func emitJSON(command string, ok bool, fs []findings.Finding, summary findings.Summary, extra *orderedExtra) string {
	root := newJSONObj()
	root.set("command", command)
	root.set("ok", ok)
	findingsArr := make([]any, 0, len(fs))
	for _, f := range fs {
		findingsArr = append(findingsArr, findingToMap(f))
	}
	root.set("findings", findingsArr)
	sum := newJSONObj()
	sum.set("errors", summary.Errors)
	sum.set("warnings", summary.Warnings)
	root.set("summary", sum)
	if extra != nil {
		for _, k := range extra.keys {
			root.set(k, extra.values[k])
		}
	}
	var buf bytes.Buffer
	root.encode(&buf, "", "  ")
	return buf.String()
}

// valueFlags drives per-command flag validation from cli.json: each command
// accepts the globals plus its own flags; any other is a usage error, not
// silently ignored.
var valueFlags = map[string]bool{"--root": true, "--dir": true, "--level": true, "--mode": true, "--name": true, "--port": true, "--agent": true, "--host": true, "--role": true, "--out": true, "--keep": true, "--before": true, "--provider": true, "--paths": true, "--categories": true, "--topics": true, "--as-of": true, "--federation": true, "--to": true}

func flagTokens(s string) []string {
	var out []string
	for _, part := range strings.Split(s, ",") {
		if fields := strings.Fields(part); len(fields) > 0 {
			out = append(out, fields[0])
		}
	}
	return out
}

func seenFlags(argv []string) []string {
	var out []string
	for i := 0; i < len(argv); i++ {
		a := argv[i]
		// `--` is itself a declared flag (on `start` only); everything after it is
		// host pass-through and never our flags, so the scan records it and stops.
		if a == "--" {
			out = append(out, "--")
			break
		}
		if strings.HasPrefix(a, "-") {
			eq := -1
			if strings.HasPrefix(a, "--") {
				eq = strings.Index(a, "=")
			}
			name := a
			if eq > 2 {
				name = a[:eq]
			}
			out = append(out, name)
			if valueFlags[name] && eq < 0 {
				i++ // skip the flag's value, not a flag itself
			}
		}
	}
	return out
}

// twoWordCommands take a subcommand (e.g. `changelog check`, `viewer serve`).
// The bare form is valid only when cli.json documents it (e.g. `viewer`); a bare
// `changelog` falls through to the dispatcher's usage error.
var twoWordCommands = map[string]bool{"changelog": true, "viewer": true, "mounts": true}

func allowedFlagsFor(command, sub string) (map[string]bool, bool) {
	spec, err := schemas.LoadCliSpec()
	if err != nil {
		return nil, false
	}
	name := command
	if twoWordCommands[command] && sub != "" {
		name = command + " " + sub
	}
	var cmd *schemas.CliCommand
	for i := range spec.Commands {
		if spec.Commands[i].Name == name {
			cmd = &spec.Commands[i]
			break
		}
	}
	if cmd == nil {
		return nil, false
	}
	allowed := map[string]bool{}
	for _, o := range append(append([]schemas.CliOption{}, spec.GlobalOptions...), cmd.Options...) {
		for _, t := range flagTokens(o.Flags) {
			allowed[t] = true
		}
	}
	return allowed, true
}

// setupResult is everything the Setup report found, for the caller to print and then
// act on.
type setupResult struct {
	manifest  *manifest.Manifest
	detected  []detect.DetectedHost
	eco       ecosystem.Report
	hio       *initcmd.HandoffIO
	host      *initcmd.StartHost
	preflight initcmd.PreflightResult
}

// setupReport is the part of `leji start` that runs before anything launches, and the
// whole of `leji doctor`: load the manifest, check the boot profile, resolve the host,
// run the checks. It returns a nil result and the exit code when there is nothing to
// report (no manifest, no boot profile, a usage error), otherwise the report.
func setupReport(command string, f flags, interactive bool) (*setupResult, int) {
	load := manifest.LoadManifest(f.root)
	if load.Manifest == nil {
		return nil, emit(command, load.Findings, f.json, nil)
	}
	detected := detect.DetectHosts(detect.Options{Root: f.root})
	// The repository's own ecosystem, read once: the preflight probes the runner it
	// names, and the JSON document reports it.
	eco := ecosystem.Detect(f.root)
	// The boot profile is checked first, before any report or prompt: a context layer
	// whose entrypoint is missing has nothing to enter.
	if !initcmd.BootProfileReady(f.root, load.Manifest) {
		if f.json {
			o := newJSONObj()
			o.set("command", command)
			o.set("ok", false)
			o.set("ready", false)
			o.set("error", "boot-missing")
			o.set("checks", []any{})
			o.set("ecosystem", ecosystemJSON(eco))
			var buf bytes.Buffer
			o.encode(&buf, "", "  ")
			fmt.Println(buf.String())
		} else {
			fmt.Fprintln(os.Stderr, escapeControls("leji: boot profile "+load.Manifest.BootProfilePath+" is missing or invalid; run leji validate"))
		}
		return nil, 1
	}
	hio := initcmd.DefaultHandoffIO(os.Stdin, os.Stdout)
	hio.PrintLine = func(out io.Writer, line string) { fmt.Fprintln(out, escapeControls(line)) }
	// The host is resolved BEFORE the report, so the MCP rows answer for the host this
	// run actually targets. An --agent naming no launchable host errors here, exactly
	// as it did inside EnterLayer: a usage error.
	host, err := initcmd.ResolveStartHost(detected, f.agent, interactive, hio, os.Stdout)
	if err != nil {
		errorLine(err.Error())
		return nil, 2
	}
	preflight := initcmd.RunPreflight(initcmd.PreflightOptions{
		Root: f.root, Manifest: load.Manifest, Host: host, Detected: detected, Report: eco,
	}, hio)
	return &setupResult{manifest: load.Manifest, detected: detected, eco: eco, hio: hio, host: host, preflight: preflight}, 0
}

// printSetup prints the Setup block as a terminal shows it: each detail and each fix
// line with its control characters written as escapes. The --json document is built
// from the checks as they are.
func printSetup(checks []initcmd.Check, color, launch bool) {
	shown := make([]initcmd.Check, len(checks))
	for i, c := range checks {
		c.Detail = escapeControls(c.Detail)
		if c.Fix != nil {
			fix := make([]string, len(c.Fix))
			for j, line := range c.Fix {
				fix[j] = escapeControls(line)
			}
			c.Fix = fix
		}
		shown[i] = c
	}
	fmt.Println("\n" + initcmd.RenderPreflight(shown, color, launch))
}

// closedReader is the channel Run names when it asks to be told of SIGPIPE. Nothing
// reads it: the signal package never blocks on a full channel, and the request's whole
// effect is that a failed write returns its error.
var closedReader = make(chan os.Signal, 1)

func Run(argv []string) int {
	// A reader that closes the pipe early (`leji validate --json | head -c 100`) has
	// chosen what it reads, and that is not an error of the command. Go ends a program
	// by SIGPIPE on a failed write to standard output or standard error unless the
	// program asks to be told of the signal; asking turns the write into an error
	// return that no caller reads, so the command finishes and its own exit status
	// stands, as in the Node and Python CLIs. A question is the exception, at the
	// question (initcmd's showQuestion). Notify rather than Ignore: Reset undoes a
	// Notify, which the question relies on, and a program the CLI starts inherits an
	// ignored signal but gets the default back for a notified one. First, so the usage
	// and help written before a command is known are covered too.
	signal.Notify(closedReader, syscall.SIGPIPE)
	f, rest, perr := parseFlags(argv)
	usage := BuildUsage()
	if perr != "" {
		fmt.Fprintf(os.Stderr, "leji: %s\n\n", perr)
		fmt.Fprintln(os.Stderr, usage)
		return 2
	}
	// Meta-flags short-circuit before dispatch, wherever they appear in argv, so
	// `leji <command> --help`/`--version` never runs the command (a help request
	// must not have side effects).
	if f.help {
		var hcmd, hsub string
		if len(rest) > 0 {
			hcmd = rest[0]
		}
		if len(rest) > 1 {
			hsub = rest[1]
		}
		hname := hcmd
		if twoWordCommands[hcmd] && hsub != "" {
			hname = hcmd + " " + hsub
		}
		if hname != "" {
			if h, ok := BuildCommandHelp(hname); ok {
				fmt.Println(h)
				return 0
			}
		}
		fmt.Println(usage)
		return 0
	}
	if f.version {
		fmt.Println(schemas.DisplayVersion())
		return 0
	}
	var command, sub string
	if len(rest) > 0 {
		command = rest[0]
	}
	if len(rest) > 1 {
		sub = rest[1]
	}
	if command == "" || command == "help" {
		fmt.Println(usage)
		if command != "" {
			return 0
		}
		return 2
	}
	if command == "version" {
		fmt.Println(schemas.DisplayVersion())
		return 0
	}

	// Reject any flag not declared for this command in cli.json (globals allowed
	// everywhere). Runs after the version/help short-circuit; unknown commands fall
	// through to the dispatcher's default.
	if allowed, ok := allowedFlagsFor(command, sub); ok {
		for _, t := range seenFlags(argv) {
			if !allowed[t] {
				where := command
				if twoWordCommands[command] && sub != "" {
					where = command + " " + sub
				}
				fmt.Fprintf(os.Stderr, "leji: %s is not valid for %q\n\n", t, where)
				fmt.Fprintln(os.Stderr, usage)
				return 2
			}
		}
	}

	// Reject surplus positional arguments. Python's parser rejected them while this
	// implementation and Node silently ignored them, so a typo or an accidentally
	// appended filename was accepted by two implementations out of three.
	{
		expected := 1
		if twoWordCommands[command] && sub != "" {
			expected = 2
		}
		if command == "mounts" && (sub == "locate" || sub == "update-pin") {
			expected++
		}
		// `view` has its own usage message for a stray subcommand, and it is the more
		// useful one; let that case fall through to it.
		if command != "view" && len(rest) > expected {
			where := command
			if twoWordCommands[command] && sub != "" {
				where = command + " " + sub
			}
			fmt.Fprintf(os.Stderr, "leji: unexpected argument %q for %q\n\n", rest[expected], where)
			fmt.Fprintln(os.Stderr, usage)
			return 2
		}
	}

	// One notice state for this invocation, created at the command entry point and
	// handed to every path that can create a `.leji/` role: whatever a command
	// establishes, it says at most once that it left an existing `.leji/.gitignore`
	// alone. A second repository, or a long-lived host calling the SDK directly, never
	// inherits it.
	ignoreContext := lejiignore.NewContext()

	switch command {
	case "validate":
		result, verr := validate.ValidateLayer(f.root, f.content)
		if verr != nil {
			errorLine(verr.Error())
			return 2
		}
		if f.federation == "" {
			return emit("validate", result.Findings, f.json, nil)
		}
		if f.federation != "available" && f.federation != "required" {
			fmt.Fprint(os.Stderr, "leji: --federation must be available or required\n\n")
			fmt.Fprintln(os.Stderr, usage)
			return 2
		}
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("validate", result.Findings, f.json, nil)
		}
		var taskMounts map[string]bool
		if f.federation == "required" {
			if f.paths == "" {
				fmt.Fprint(os.Stderr, "leji: --federation=required needs --paths <a,b,...> (the task scope)\n\n")
				fmt.Fprintln(os.Stderr, usage)
				return 2
			}
			paths := []string{}
			for _, p := range strings.Split(f.paths, ",") {
				p = strings.TrimSpace(p)
				if p != "" {
					paths = append(paths, p)
				}
			}
			routed, rerr := layer.Route(f.root, load.Manifest, layer.RouteInput{Paths: paths})
			if rerr != nil {
				errorLine(rerr.Error())
				return 2
			}
			taskMounts = map[string]bool{}
			for _, mt := range routed.Mounts {
				taskMounts[mt.Name] = true
			}
		}
		enforcement, eerr := mounts.FederationEnforcement(f.root, load.Manifest, f.federation, taskMounts)
		if eerr != nil {
			errorLine(eerr.Error())
			return 2
		}
		all := append([]findings.Finding{}, result.Findings...)
		for _, ef := range enforcement {
			all = append(all, findings.New(ef.Rule, ef.Severity, ef.Message, ef.Path))
		}
		return emit("validate --federation="+f.federation, all, f.json, nil)
	case "index":
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("index", load.Findings, f.json, nil)
		}
		if f.check {
			result, cerr := indexgen.CheckIndex(f.root, load.Manifest)
			if cerr != nil {
				errorLine(cerr.Error())
				return 2
			}
			extra := newExtra()
			stale := true
			if result.Stale != nil {
				stale = *result.Stale
			}
			extra.set("stale", stale)
			return emit("index --check", append(load.Findings, result.Findings...), f.json, extra)
		}
		result, werr := indexgen.WriteIndex(f.root, load.Manifest)
		if werr != nil {
			errorLine(werr.Error())
			return 2
		}
		extra := newExtra()
		// WriteIndex refuses to write when generation hit a hard error, and reports it
		// in Findings with a nil error; in that case report nothing written and do not
		// seed a changelog off a bad tree.
		wrote := !findings.HasErrors(result.Findings)
		entries := 0
		if wrote && result.Index != nil {
			entries = len(result.Index.Entries)
		}
		if wrote {
			extra.set("written", manifest.EffectiveIndexPath(load.Manifest))
		}
		extra.set("entries", entries)
		if wrote {
			// If the layer claims indexed (or higher) and has no changelog yet, seed it
			// (otherwise only `init --level indexed` does).
			seeded, err := changelog.SeedChangelogIfMissing(f.root, load.Manifest)
			if err != nil {
				errorLine(err.Error())
				return 2
			}
			if seeded != "" {
				extra.set("changelog", seeded)
			}
		}
		code := emit("index", append(load.Findings, result.Findings...), f.json, extra)
		// A generate run ends by naming what the layer governs but does not index.
		// A nudge, never a gate: the exit code is emit's alone, and nothing is
		// printed when the count is zero. Text output only; --json carries one
		// document and nothing after it.
		if !f.json {
			printUnindexedNudge(len(status.UnindexedPaths(f.root, load.Manifest)))
		}
		return code
	case "changelog":
		if sub == "check" {
			load := manifest.LoadManifest(f.root)
			if load.Manifest == nil {
				return emit("changelog check", load.Findings, f.json, nil)
			}
			rel := manifest.EffectiveChangelogPath(load.Manifest)
			result := validate.CheckChangelogAppendOnly(f.root, rel, f.strict)
			extra := newExtra()
			extra.set("verified", result.Verified)
			return emit("changelog check", append(load.Findings, result.Findings...), f.json, extra)
		}
		if sub == "compact" {
			if !f.hasKeep && !f.hasBefore {
				fmt.Fprint(os.Stderr, "leji: changelog compact requires --keep or --before\n\n")
				fmt.Fprintln(os.Stderr, usage)
				return 2
			}
			// Compaction removes entries. A merely digit-shaped date would select a run
			// for a destructive rewrite on a day that does not exist.
			if f.hasBefore && !isCalendarDate(f.before) {
				fmt.Fprintf(os.Stderr, "leji: --before must be a calendar date (YYYY-MM-DD), got %q\n", f.before)
				return 2
			}
			load := manifest.LoadManifest(f.root)
			if load.Manifest == nil {
				return emit("changelog compact", load.Findings, f.json, nil)
			}
			result, cerr := changelog.CompactChangelog(f.root, load.Manifest, changelog.CompactOptions{
				Keep: f.keep, HasKeep: f.hasKeep, Before: f.before, HasBefore: f.hasBefore,
			})
			if cerr != nil {
				errorLine(cerr.Error())
				return 2
			}
			extra := newExtra()
			extra.set("changelog", result.Path)
			extra.set("folded", result.Folded)
			extra.set("kept", result.Kept)
			if result.Folded == 0 && len(result.Findings) == 0 {
				extra.set("note", "nothing to compact")
			}
			return emit("changelog compact", append(load.Findings, result.Findings...), f.json, extra)
		}
		fmt.Fprint(os.Stderr, "leji: usage: leji changelog <check|compact>\n\n")
		return 2
	case "freshness":
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("freshness", load.Findings, f.json, nil)
		}
		report := freshness.FreshnessReport(f.root, load.Manifest, f.strict)
		if !f.json {
			for _, item := range report.Upcoming {
				fmt.Println(escapeControls(fmt.Sprintf("upcoming %s: review after %s", item.Path, item.ReviewAfter)))
			}
		}
		extra := newExtra()
		extra.set("declared", report.Declared)
		if f.json {
			extra.set("expired", freshItems(report.Expired))
			extra.set("upcoming", freshItems(report.Upcoming))
		} else {
			extra.set("expired", len(report.Expired))
			extra.set("upcoming", len(report.Upcoming))
		}
		return emit("freshness", append(load.Findings, report.Findings...), f.json, extra)
	case "status":
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("status", load.Findings, f.json, nil)
		}
		report, serr := status.StatusReport(f.root, load.Manifest)
		if serr != nil {
			errorLine(serr.Error())
			return 2
		}
		flagged := len(report.Unindexed) + len(report.Dangling) + len(report.Stale) + len(report.Pending)
		exit := 0
		if f.strict && flagged > 0 {
			exit = 1
		}
		if f.json {
			o := newJSONObj()
			o.set("command", "status")
			o.set("ok", exit == 0)
			o.set("strict", f.strict)
			unindexed := make([]any, 0, len(report.Unindexed))
			for _, p := range report.Unindexed {
				unindexed = append(unindexed, p)
			}
			o.set("unindexed", unindexed)
			dangling := make([]any, 0, len(report.Dangling))
			for _, d := range report.Dangling {
				do := newJSONObj()
				do.set("indexFile", d.IndexFile)
				do.set("detail", d.Detail)
				dangling = append(dangling, do)
			}
			o.set("dangling", dangling)
			stale := make([]any, 0, len(report.Stale))
			for _, p := range report.Stale {
				stale = append(stale, p)
			}
			o.set("stale", stale)
			pending := make([]any, 0, len(report.Pending))
			for _, p := range report.Pending {
				pending = append(pending, p)
			}
			o.set("pending", pending)
			shadowed := make([]any, 0, len(report.Shadowed))
			for _, s := range report.Shadowed {
				so := newJSONObj()
				so.set("indexFile", s.IndexFile)
				so.set("path", s.Path)
				shadowed = append(shadowed, so)
			}
			o.set("shadowed", shadowed)
			skippedReadmes := make([]any, 0, len(report.SkippedReadmes))
			for _, s := range report.SkippedReadmes {
				so := newJSONObj()
				so.set("indexFile", s.IndexFile)
				so.set("path", s.Path)
				skippedReadmes = append(skippedReadmes, so)
			}
			o.set("skippedReadmes", skippedReadmes)
			proj := newJSONObj()
			proj.set("state", report.Projection.State)
			switch report.Projection.State {
			case "ok":
				proj.set("commit", report.Projection.Commit)
				proj.set("files", report.Projection.Files)
			case "fail":
				proj.set("commit", report.Projection.Commit)
				proj.set("detail", report.Projection.Detail)
			}
			o.set("projection", proj)
			var buf bytes.Buffer
			o.encode(&buf, "", "  ")
			fmt.Println(buf.String())
			return exit
		}
		fmt.Printf("Unindexed (present, in no category index; reference): %d\n", len(report.Unindexed))
		for _, p := range report.Unindexed {
			// A file's path under the root path, from the disk.
			fmt.Println(escapeControls("  " + p))
		}
		fmt.Printf("Dangling index entries (listed but unresolved): %d\n", len(report.Dangling))
		for _, d := range report.Dangling {
			// The index file's path, from leji.json, and a finding's message, which quotes the entry.
			fmt.Println(escapeControls(fmt.Sprintf("  %s: %s", d.IndexFile, d.Detail)))
		}
		fmt.Printf("Stale index entries (in stored index, no longer resolved): %d\n", len(report.Stale))
		for _, p := range report.Stale {
			fmt.Println(escapeControls("  " + p))
		}
		fmt.Printf("Pending index entries (governed, not yet in the stored index; run `leji index`): %d\n", len(report.Pending))
		for _, p := range report.Pending {
			// A governed file's path, from the disk.
			fmt.Println(escapeControls("  " + p))
		}
		// Informational only: shadowed selectors never count toward strict.
		fmt.Printf("Shadowed selectors (fully displaced by more-specific ones): %d\n", len(report.Shadowed))
		for _, s := range report.Shadowed {
			fmt.Println(escapeControls(fmt.Sprintf("  %s: %s", s.IndexFile, s.Path)))
		}
		// Informational only: directory expansion skips READMEs by rule; this
		// surfaces each skip so governing one is a decision, not an accident.
		fmt.Printf("READMEs skipped by directory expansion (govern with an explicit entry, or leave as reference): %d\n", len(report.SkippedReadmes))
		for _, s := range report.SkippedReadmes {
			fmt.Println(escapeControls(fmt.Sprintf("  %s: %s", s.IndexFile, s.Path)))
		}
		// Report-only: judged against HEAD's object store, so it sees what a host's
		// hydrate would see, including untracked-but-bound files.
		proj := report.Projection
		switch proj.State {
		case "no-commit":
			fmt.Println("Projection (as a mounted sibling, at HEAD): no commit to judge")
		case "ok":
			fileWord := "files"
			if proj.Files == 1 {
				fileWord = "file"
			}
			fmt.Printf("Projection (as a mounted sibling, at %s): closure enumerates completely (%d %s)\n",
				shortCommit(proj.Commit), proj.Files, fileWord)
		default:
			fmt.Println(escapeControls(fmt.Sprintf("Projection (as a mounted sibling, at %s): FAILS: %s", shortCommit(proj.Commit), proj.Detail)))
		}
		statusWord := "ok"
		if exit != 0 {
			statusWord = "flagged"
		}
		itemWord := "items"
		if flagged == 1 {
			itemWord = "item"
		}
		strictNote := ""
		if f.strict {
			strictNote = ", strict"
		}
		fmt.Printf("%s (%d %s%s)\n", statusWord, flagged, itemWord, strictNote)
		return exit
	case "route":
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("route", load.Findings, f.json, nil)
		}
		asOf := f.asOf
		if asOf == "" {
			asOf = time.Now().UTC().Format("2006-01-02")
		}
		// Validate before routing. An unknown category or a non-date silently produced a
		// plausible, empty result: the caller cannot tell "nothing routes here" from
		// "you typed it wrong".
		if !isCalendarDate(asOf) {
			fmt.Fprintf(os.Stderr, "leji: --as-of must be a calendar date (YYYY-MM-DD), got %q\n", asOf)
			return 2
		}
		splitList := func(s string) []string {
			out := []string{}
			for _, x := range strings.Split(s, ",") {
				x = strings.TrimSpace(x)
				if x != "" {
					out = append(out, x)
				}
			}
			return out
		}
		requestedCategories := splitList(f.categories)
		for _, c := range requestedCategories {
			known := false
			for _, k := range manifest.CategoryIDs {
				if c == k {
					known = true
					break
				}
			}
			if !known {
				fmt.Fprintf(os.Stderr, "leji: unknown category %q; expected one of %s\n",
					c, strings.Join(manifest.CategoryIDs, ", "))
				return 2
			}
		}
		// Each --topics occurrence is one whole topic: never split, never trimmed. A
		// topic is a non-empty string of Unicode scalar values, so an unpaired
		// surrogate (which has no UTF-8 encoding) is rejected here rather than routed
		// as a value no manifest can match.
		requestedTopics := f.topics
		for _, t := range requestedTopics {
			if t == "" {
				fmt.Fprintln(os.Stderr, "leji: --topics takes a non-empty topic; each occurrence is one whole topic")
				return 2
			}
		}
		for _, t := range requestedTopics {
			if layer.HasLoneSurrogate(t) {
				fmt.Fprintf(os.Stderr, "leji: invalid topic %s; a topic is Unicode scalar values (no unpaired surrogates)\n", quoteTopic(t))
				return 2
			}
		}
		result, routeErr := layer.Route(f.root, load.Manifest, layer.RouteInput{
			Paths: splitList(f.paths), Categories: requestedCategories, Topics: requestedTopics, AsOf: asOf,
		})
		if routeErr != nil {
			errorLine(routeErr.Error())
			return 2
		}
		nullable := func(p *string) any {
			if p == nil {
				return nil
			}
			return *p
		}
		if f.json {
			o := newJSONObj()
			o.set("command", "route")
			o.set("ok", true)
			o.set("asOf", asOf)
			o.set("pathScoped", result.PathScoped)
			cats := make([]any, 0, len(result.Categories))
			for _, c := range result.Categories {
				cats = append(cats, c)
			}
			o.set("categories", cats)
			sigs := make([]any, 0, len(result.CategorySignals))
			for _, c := range result.CategorySignals {
				sigs = append(sigs, c)
			}
			o.set("categorySignals", sigs)
			docs := make([]any, 0, len(result.Documents))
			for _, d := range result.Documents {
				do := newJSONObj()
				do.set("path", d.Path)
				do.set("category", d.Category)
				do.set("reviewAfter", nullable(d.ReviewAfter))
				do.set("expired", d.Expired)
				docs = append(docs, do)
			}
			o.set("documents", docs)
			recs := make([]any, 0, len(result.Records))
			for _, r := range result.Records {
				ro := newJSONObj()
				ro.set("path", r.Path)
				ro.set("category", r.Category)
				ro.set("date", nullable(r.Date))
				ro.set("required", r.Required)
				recs = append(recs, ro)
			}
			o.set("records", recs)
			decs := make([]any, 0, len(result.Decisions))
			for _, dec := range result.Decisions {
				deo := newJSONObj()
				deo.set("id", dec.ID)
				deo.set("path", dec.Path)
				deo.set("status", dec.Status)
				deo.set("matchedBy", dec.MatchedBy)
				deo.set("reviewAfter", nullable(dec.ReviewAfter))
				deo.set("expired", dec.Expired)
				decs = append(decs, deo)
			}
			o.set("decisions", decs)
			mts := make([]any, 0, len(result.Mounts))
			for _, mt := range result.Mounts {
				mo := newJSONObj()
				mo.set("name", mt.Name)
				mo.set("pin", mt.Pin)
				mts = append(mts, mo)
			}
			o.set("mounts", mts)
			var buf bytes.Buffer
			o.encode(&buf, "", "  ")
			fmt.Println(buf.String())
			return 0
		}
		fmt.Printf("Task routing as of %s\n", asOf)
		if len(result.Categories) > 0 {
			fmt.Printf("Categories: %s\n", strings.Join(result.Categories, ", "))
		} else {
			fmt.Println("Categories: (none)")
		}
		fmt.Printf("Documents (%d):\n", len(result.Documents))
		for _, d := range result.Documents {
			fr := ""
			if d.ReviewAfter != nil {
				exp := ""
				if d.Expired {
					exp = ", EXPIRED"
				}
				fr = fmt.Sprintf(" (review after %s%s)", *d.ReviewAfter, exp)
			}
			fmt.Println(escapeControls(fmt.Sprintf("   %s [%s]%s", d.Path, d.Category, fr)))
		}
		fmt.Printf("Records (%d; dated candidates, never current intent):\n", len(result.Records))
		for _, r := range result.Records {
			dated := "undated"
			if r.Date != nil {
				dated = "dated " + *r.Date
			}
			req := ""
			if r.Required {
				req = ", required by task path"
			}
			fmt.Println(escapeControls(fmt.Sprintf("   %s [%s] (%s%s)", r.Path, r.Category, dated, req)))
		}
		fmt.Printf("Decisions (%d):\n", len(result.Decisions))
		for _, dec := range result.Decisions {
			fmt.Println(escapeControls(fmt.Sprintf("   %s [%s] (%s)", dec.ID, dec.Status, dec.MatchedBy)))
		}
		fmt.Printf("Mounts (%d):\n", len(result.Mounts))
		for _, mt := range result.Mounts {
			fmt.Println(escapeControls(fmt.Sprintf("   %s @ %s", mt.Name, mt.Pin)))
		}
		if !result.PathScoped {
			fmt.Println("Note: no task paths given; path-scoped routing was not evaluated.")
		}
		return 0
	case "conformance":
		if f.federation != "" && f.federation != "verify" {
			fmt.Fprint(os.Stderr, "leji: --federation on conformance takes only verify\n\n")
			fmt.Fprintln(os.Stderr, usage)
			return 2
		}
		result, rerr := conformance.Report(f.root, f.federation == "verify", ignoreContext)
		if rerr != nil {
			errorLine(rerr.Error())
			return 2
		}
		if !f.json {
			for _, item := range result.Items {
				mark := "manual "
				switch item.Status {
				case conformance.Pass:
					mark = "pass   "
				case conformance.Fail:
					mark = "FAIL   "
				case conformance.Unknown:
					mark = "unknown"
				case conformance.NotApplicable:
					mark = "n/a    "
				}
				detail := ""
				if item.Detail != "" {
					detail = ": " + item.Detail
				}
				// An item's detail: a finding's message, or a sentence quoting a name or a path from leji.json.
				fmt.Println(escapeControls(fmt.Sprintf("%s [%s] %s%s", mark, item.Level, item.Description, detail)))
			}
			fmt.Println("")
			if f.explain {
				// Every item's detail is escaped, in a copy, before the text is built: the text's own line feeds are leji's.
				shown := result
				shown.Items = make([]conformance.ChecklistItem, len(result.Items))
				for i, it := range result.Items {
					it.Detail = escapeControls(it.Detail)
					shown.Items[i] = it
				}
				fmt.Println(conformance.RenderExplain(shown) + "\n")
			}
		}
		extra := newExtra()
		claimed := result.ClaimedLevel
		if claimed == "" {
			claimed = "none"
		}
		verified := result.VerifiedLevel
		if verified == "" {
			verified = "none"
		}
		extra.set("claimedLevel", claimed)
		extra.set("verifiedLevel", verified)
		extra.set("processAttested", result.ProcessAttested)
		if f.json {
			extra.set("items", checklistItems(result.Items))
		}
		return emit("conformance", result.Findings, f.json, extra)
	case "badge":
		out := badge.DefaultOut
		if f.hasOut {
			out = f.out
		}
		result, berr := badge.Run(f.root, out)
		if berr != nil {
			errorLine(berr.Error())
			return 2
		}
		// A rejected `--out` is a usage error, in the CLI's usage-error form and ahead
		// of every level the command could have reported.
		if result.UsageError != "" {
			fmt.Fprintf(os.Stderr, "leji: %s\n\n", result.UsageError)
			fmt.Fprintln(os.Stderr, usage)
			return 2
		}
		return reportBadge(f, result)
	case "mounts":
		if sub != "hydrate" && sub != "status" && sub != "locate" && sub != "update-pin" {
			fmt.Fprint(os.Stderr, "leji: usage: leji mounts <hydrate|status|locate|update-pin>\n\n")
			fmt.Fprintln(os.Stderr, usage)
			return 2
		}
		// Argument shape is settled before anything on disk is read: a usage error is
		// never contingent on a manifest loading.
		if sub == "update-pin" {
			if len(rest) < 3 || rest[2] == "" {
				fmt.Fprint(os.Stderr, "leji: usage: leji mounts update-pin <name> [--to <oid>]\n\n")
				fmt.Fprintln(os.Stderr, usage)
				return 2
			}
			if f.allowNonFF && !f.hasTo {
				fmt.Fprint(os.Stderr, "leji: --allow-non-fast-forward is valid only with an explicit --to <oid>\n\n")
				fmt.Fprintln(os.Stderr, usage)
				return 2
			}
		}
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("mounts "+sub, load.Findings, f.json, nil)
		}
		// A store or cache the repository tracks, or whose tracking git cannot list, is
		// refused as `hydrate` refuses it, before any of these reads it.
		refused := func() bool {
			refusal := mounts.TrackedMountsRefusal(f.root)
			if refusal != "" {
				errorLine(refusal)
			}
			return refusal != ""
		}
		if sub == "update-pin" {
			if refused() {
				return 1
			}
			r, uerr := updatepin.Run(f.root, load.Manifest, updatepin.Options{
				Name:                rest[2],
				To:                  f.to,
				HasTo:               f.hasTo,
				AllowNonFastForward: f.allowNonFF,
				Fetch:               f.fetch,
				DryRun:              f.dryRun,
				IgnoreContext:       ignoreContext,
			})
			if uerr != nil {
				errorLine(uerr.Error())
				return 2
			}
			return reportUpdatePin(f, r)
		}
		if sub == "hydrate" {
			r, err := mounts.HydrateMounts(f.root, load.Manifest, mounts.HydrateOptions{Fetch: f.fetch, IgnoreContext: ignoreContext})
			if err != nil {
				errorLine(err.Error())
				return 2
			}
			if r.Fatal != "" {
				errorLine(r.Fatal)
				return 1
			}
			rows := make([]mountFindingRow, 0, len(r.Outcomes))
			for _, o := range r.Outcomes {
				rows = append(rows, mountFindingRow{
					name:                 o.Name,
					status:               o.Status,
					detail:               o.Detail,
					storeFetched:         o.StoreFetched,
					witnessRefreshFailed: o.WitnessRefreshFailed,
					projectionFailed:     o.ProjectionFailed,
				})
			}
			issues := mountFindings(rows, r.Reasons)
			hadError := false
			for _, o := range r.Outcomes {
				if o.Status == "error" {
					hadError = true
				}
			}
			if f.json {
				fmt.Println(mountsHydrateJSON(r.Outcomes, !hadError, issues))
			} else {
				available := 0
				for _, o := range r.Outcomes {
					detail := ""
					if o.Detail != "" {
						detail = ": " + o.Detail
					}
					fmt.Println(escapeControls(fmt.Sprintf("%-11s %s%s", o.Status, o.Name, detail)))
					if o.Status == "hydrated" || o.Status == "cached" {
						available++
					}
				}
				printFindings(issues)
				word := "ok"
				if hadError {
					word = "failed"
				}
				mountWord := "mounts"
				if len(r.Outcomes) == 1 {
					mountWord = "mount"
				}
				fmt.Printf("%s (%d/%d %s available)\n", word, available, len(r.Outcomes), mountWord)
			}
			// Best-effort: unavailability is availability, never failure, whether no
			// object store held the pin or the pinned layer would not project. Errors
			// (declaration, and the projection's safety guards) are.
			if hadError {
				return 1
			}
			return 0
		}
		if sub == "locate" {
			name := ""
			if len(rest) > 2 {
				name = rest[2]
			}
			if name == "" {
				fmt.Fprint(os.Stderr, "leji: usage: leji mounts locate <name>\n\n")
				return 2
			}
			if refused() {
				return 1
			}
			r, err := mounts.LocateMount(f.root, load.Manifest, name)
			if err != nil {
				errorLine(err.Error())
				return 2
			}
			if f.json {
				fmt.Println(mountsLocateJSON(r))
			} else {
				fmt.Println(escapeControls(fmt.Sprintf("name: %s", r.Name)))
				fmt.Println(escapeControls(fmt.Sprintf("pin: %s", strOr(r.Pin, "(undeclared)"))))
				fmt.Printf("present: %t · verified: %t\n", r.Present, r.Verified)
				fmt.Println(escapeControls(fmt.Sprintf("path: %s", strOr(r.Path, "(not hydrated)"))))
				if r.Detail != "" {
					fmt.Println(escapeControls(fmt.Sprintf("note: %s", r.Detail)))
				}
			}
			if r.Present {
				return 0
			}
			return 1
		}
		if refused() {
			return 1
		}
		rows, err := mounts.MountStatus(f.root, load.Manifest, mounts.StatusOptions{CheckIntegrity: f.checkIntegr})
		if err != nil {
			errorLine(err.Error())
			return 2
		}
		// No per-row findings here: `status` never fetches, so it has nothing of
		// its own to report.
		issues := mountFindings(nil, nil)
		if f.json {
			fmt.Println(mountsStatusJSON(rows, issues))
		} else {
			for _, row := range rows {
				rep := row.PinReport
				pinLine := rep.State
				switch rep.State {
				case "behind":
					pinLine = fmt.Sprintf("behind %d (vs %s)", *rep.Behind, strOr(rep.ComparedRef, "null"))
				case "diverged":
					pinLine = fmt.Sprintf("diverged +%d/-%d (vs %s)", *rep.Ahead, *rep.Behind, strOr(rep.ComparedRef, "null"))
				case "ahead":
					pinLine = fmt.Sprintf("ahead %d (vs %s)", *rep.Ahead, strOr(rep.ComparedRef, "null"))
				}
				ver := ""
				if row.Verified != nil {
					ver = fmt.Sprintf(" · verified: %t", *row.Verified)
				}
				pin := row.Pin
				if len(pin) > 12 {
					pin = pin[:12]
				}
				// A mount's name, from leji.json, and in three states the ref its pin is compared with.
				fmt.Println(escapeControls(fmt.Sprintf("%s @ %s \u00b7 present: %t%s \u00b7 pin: %s", row.Name, pin, row.Present, ver, pinLine)))
				if rep.Reason != "" {
					prose := mountReasons[rep.Reason]
					if prose == "" {
						prose = rep.Reason
					}
					fmt.Printf("   %s\n", prose)
				}
			}
			if len(rows) == 0 {
				fmt.Println("no federation.mounts declared")
			}
			printFindings(issues)
		}
		return 0
	case "export":
		return runExport(f, ignoreContext)
	case "view", "viewer":
		// `leji view` is an alias for `leji viewer serve` that also opens the browser.
		// `leji viewer` generates only; `leji viewer serve` serves.
		isAlias := command == "view"
		if command == "viewer" && sub != "" && sub != "serve" && sub != "build" {
			fmt.Fprint(os.Stderr, "leji: usage: leji viewer [serve|build]\n\n")
			fmt.Fprintln(os.Stderr, usage)
			return 2
		}
		if isAlias && sub != "" {
			fmt.Fprint(os.Stderr, "leji: usage: leji view\n\n")
			fmt.Fprintln(os.Stderr, usage)
			return 2
		}
		if command == "viewer" && sub == "build" {
			return runExport(f, ignoreContext)
		}
		wantServe := isAlias || sub == "serve"
		wantOpen := f.open || isAlias
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("viewer", load.Findings, f.json, nil)
		}
		result, err := viewer.GenerateViewer(f.root, load.Manifest, ignoreContext)
		if err != nil {
			errorLine(err.Error())
			return 2
		}
		// Terse by design: findings when something needs attention, one status
		// line otherwise. The full write list lives in --json.
		allFindings := append(load.Findings, result.Findings...)
		var code int
		switch {
		case f.json:
			extra := newExtra()
			extra.set("written", strings.Join(result.Written, ", "))
			extra.set("entries", result.Entries)
			code = emit("viewer", allFindings, true, extra)
		case len(allFindings) > 0:
			code = emit("viewer", allFindings, false, nil)
		default:
			code = 0
		}
		if !wantServe || code != 0 {
			if !f.json && code == 0 {
				fmt.Printf("viewer ready (%d entries) → %s/   serve: leji view\n", result.Entries, layout.ViewerRel)
			}
			return code
		}
		port := viewer.ResolveViewerPort(load.Manifest, f.port)
		var logf func(string)
		if !f.json {
			logf = func(line string) { fmt.Println(line) }
		}
		// The generation above just projected the index: the first layer map is that
		// snapshot rather than a second generation of the same tree.
		ln, srv, err := serve.Serve(f.root, port, load.Manifest.RootPath, logf,
			serve.Options{Entries: result.IndexEntries, Names: result.CategoryNames})
		if err != nil {
			errorLine(err.Error())
			return 2
		}
		actual := port
		if tcp, ok := ln.Addr().(*net.TCPAddr); ok {
			actual = tcp.Port
		}
		// Display localhost (nicer, still a secure context); the server stays bound
		// to 127.0.0.1, which localhost resolves to on loopback. Viewer is served
		// at the web root, so the URL is just `/`.
		url := fmt.Sprintf("http://localhost:%d/", actual)
		title := manifest.EffectiveViewerTitle(load.Manifest)
		// Under --json this run's standard output is its document alone, so the serving
		// line, the one report of a port picked by --port 0, goes to standard error.
		servingTo := os.Stdout
		if f.json {
			servingTo = os.Stderr
		}
		fmt.Fprintln(servingTo, escapeControls(fmt.Sprintf("%s viewer → %s   (Ctrl+C to stop)", title, url)))
		if wantOpen {
			serve.OpenBrowser(url)
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		serveErr := make(chan error, 1)
		go func() { serveErr <- srv.Serve(ln) }()
		select {
		case <-ctx.Done():
			stop()
			_ = srv.Shutdown(context.Background())
			<-serveErr
			return 0
		case err := <-serveErr:
			if err != nil && !errors.Is(err, http.ErrServerClosed) {
				errorLine(err.Error())
				return 2
			}
			return 0
		}
	case "detect":
		hosts := detectcmd.DetectLayer(f.root)
		detectEco := ecosystem.Detect(f.root)
		if f.json {
			fmt.Println(detectJSON(hosts, detectEco))
		} else {
			fmt.Println(detectcmd.RenderDetect(hosts, detectEco))
		}
		return 0
	case "adopt":
		dir := f.dir
		if f.dir == "." && f.root != "." {
			dir = f.root
		}
		opts := initcmd.AdoptOptions{Dir: dir, Yes: f.yes, DryRun: f.dryRun, WireAdapters: f.wireAdapters, NoAgents: f.noAgents, Agent: f.agent, Mode: f.mode, IgnoreContext: ignoreContext}
		if f.hasName {
			opts.Name = f.name
		}
		result, err := initcmd.AdoptLayer(opts)
		if err != nil {
			errorLine(err.Error())
			return 2
		}
		// The repository's own dependency ecosystem, read once and reported by every
		// output mode: the human block, the JSON document, and the offer.
		adoptEco := ecosystem.Detect(result.Root)
		shown := adoptedForDisplay(result)
		if result.DryRun {
			if f.json {
				return emitScaffold("adopt", result.Findings, nil, adoptEco, true)
			}
			// A wire-only run scaffolds nothing, so "Adopting the existing
			// repository" misnames it: the layer is already there and the plan
			// beneath is entrypoint conversions.
			fmt.Println()
			if result.WiredOnly {
				fmt.Println(escapeControls(fmt.Sprintf("Wiring vendor entrypoints into the existing layer (context root: %s).", result.DetectedRoot)))
			} else {
				fmt.Println(escapeControls(fmt.Sprintf("Adopting the existing repository (context root: %s).", result.DetectedRoot)))
			}
			fmt.Println("\n" + writeplan.Render(shown.Plan))
			printNotices(result.Notices)
			fmt.Println("\nNo files written (--dry-run). Re-run without --dry-run to apply.")
			fmt.Println("\n" + ecosystem.RenderBlock(adoptEco))
			return 0
		}
		if f.json {
			return emitScaffold("adopt", result.Findings, result.Written, adoptEco, false)
		}
		fmt.Println()
		fmt.Println(escapeControls(fmt.Sprintf("Wrote %d files (context root: %s):", len(result.Written), result.DetectedRoot)))
		for _, rel := range result.Written {
			fmt.Println(escapeControls("   " + rel))
		}
		printNotices(result.Notices)
		indexFailed := reportScaffoldIndex(result.Findings)
		hio := initcmd.DefaultHandoffIO(os.Stdin, os.Stdout)
		// Under --json this run returned above, so the offers below never run in it:
		// none prompts, and no package manager runs.
		interactive := !f.yes && !f.json && stdinIsTTY()
		// A wire-only run scaffolds no layer, so it makes no declaration offer.
		dependencyFailed := false
		if !result.WiredOnly {
			offer := initcmd.OfferDependency(initcmd.DependencyOfferOptions{
				Root: result.Root, Report: adoptEco, Interactive: interactive,
			}, os.Stdout)
			dependencyFailed = initcmd.DependencyAddFailed(offer)
		}
		mcp := initcmd.OfferMcpInstall(initcmd.McpOfferOptions{Root: result.Root, Detected: result.Detected, Interactive: interactive, Agent: f.agent}, hio, os.Stdout)
		if gerr := initcmd.OfferApprovalGuard(initcmd.GuardOfferOptions{Root: result.Root, RootPath: result.Manifest.RootPath, Detected: result.Detected, Interactive: interactive, Agent: f.agent, IgnoreContext: ignoreContext, BriefPath: result.BriefPath}, hio, os.Stdout); gerr != nil {
			errorLine(gerr.Error())
			return 2
		}
		launched, herr := initcmd.HandoffOffer(result.Manifest, result.Detected, interactive, hio, os.Stdout, f.agent, result.Root, mcp, result.BriefPath)
		if herr != nil {
			errorLine(herr.Error())
			return 2
		}
		if !launched {
			fmt.Println(initcmd.EnteringAdopted(shown))
		}
		// The layer is written either way; a consented add that failed means the
		// durable setup this run promised was not reached, and the exit says so.
		if indexFailed != 0 || dependencyFailed {
			return 1
		}
		return 0
	case "init":
		dir := f.dir
		if f.dir == "." && f.root != "." {
			dir = f.root
		}
		// StdinTTY gates the interactive mode question the same way the handoff
		// offer is gated: piped/CI runs never see it.
		opts := initcmd.Options{Dir: dir, Yes: f.yes, Level: f.level, DryRun: f.dryRun, NoAgents: f.noAgents, Agent: f.agent, Mode: f.mode, StdinTTY: stdinIsTTY(), IgnoreContext: ignoreContext, QuestionText: escapeControls}
		if f.hasName {
			opts.Name = f.name
		}
		result, err := initcmd.InitLayer(opts)
		if err != nil {
			errorLine(err.Error())
			return 2
		}
		initEco := ecosystem.Detect(result.Root)
		if result.DryRun {
			if f.json {
				return emitScaffold("init", result.Findings, nil, initEco, true)
			}
			fmt.Println("\n" + writeplan.Render(result.Plan))
			printNotices(result.Notices)
			fmt.Println("\nNo files written (--dry-run). Re-run without --dry-run to create them.")
			fmt.Println("\n" + ecosystem.RenderBlock(initEco))
			return 0
		}
		if f.json {
			return emitScaffold("init", result.Findings, result.Written, initEco, false)
		}
		fmt.Printf("\nWrote %d files:\n", len(result.Written))
		for _, rel := range result.Written {
			fmt.Printf("   %s\n", rel)
		}
		printNotices(result.Notices)
		indexFailed := reportScaffoldIndex(result.Findings)
		hio := initcmd.DefaultHandoffIO(os.Stdin, os.Stdout)
		interactive := !f.yes && !f.json && stdinIsTTY()
		offer := initcmd.OfferDependency(initcmd.DependencyOfferOptions{
			Root: result.Root, Report: initEco, Interactive: interactive,
		}, os.Stdout)
		mcp := initcmd.OfferMcpInstall(initcmd.McpOfferOptions{Root: result.Root, Detected: result.Detected, Interactive: interactive, Agent: f.agent}, hio, os.Stdout)
		if gerr := initcmd.OfferApprovalGuard(initcmd.GuardOfferOptions{Root: result.Root, RootPath: result.Manifest.RootPath, Detected: result.Detected, Interactive: interactive, Agent: f.agent, IgnoreContext: ignoreContext, BriefPath: result.BriefPath}, hio, os.Stdout); gerr != nil {
			errorLine(gerr.Error())
			return 2
		}
		launched, herr := initcmd.HandoffOffer(result.Manifest, result.Detected, interactive, hio, os.Stdout, f.agent, result.Root, mcp, result.BriefPath)
		if herr != nil {
			errorLine(herr.Error())
			return 2
		}
		if !launched {
			fmt.Println(initcmd.EnteringTheLayer(result.Manifest, result.Mode, result.BriefPath))
		}
		if indexFailed != 0 || initcmd.DependencyAddFailed(offer) {
			return 1
		}
		return 0
	case "start":
		// Under --json this run is not interactive: it prompts for nothing, launches
		// nothing, and runs no repair.
		interactive := !f.yes && !f.json && stdinIsTTY()
		report, code := setupReport("start", f, interactive)
		if report == nil {
			return code
		}
		startEco, hio, host, preflight := report.eco, report.hio, report.host, report.preflight
		if f.json {
			// Report only: nothing launches, and a gap is reported rather than
			// blocking (`ready` is the scriptable signal). `--agent` chooses the host
			// the MCP checks report on.
			o := newJSONObj()
			o.set("command", "start")
			o.set("ok", true)
			o.set("ready", preflight.Ready)
			o.set("checks", preflightChecksJSON(preflight.Checks))
			o.set("ecosystem", ecosystemJSON(startEco))
			var buf bytes.Buffer
			o.encode(&buf, "", "  ")
			fmt.Println(buf.String())
			return 0
		}
		// The one place color is decided: a terminal question, asked at the boundary and
		// injected, so the block itself never consults the process.
		color := initcmd.ColorDecision(stdoutIsTTY(), os.LookupEnv)
		printSetup(preflight.Checks, color, true)
		initcmd.OfferPreflightFixes(initcmd.PreflightOfferOptions{
			Root: f.root, Host: host, Result: preflight, Runner: ecosystem.RunnerArgv(startEco),
			Interactive: interactive,
		}, hio, os.Stdout)
		outcome, err := initcmd.EnterLayer(initcmd.StartOptions{
			Root: f.root, Manifest: report.manifest, Detected: report.detected, Agent: f.agent, Interactive: interactive,
			HostArgs: f.hostArgs, Host: host, HostResolved: true,
		}, hio, os.Stdout)
		if err != nil {
			errorLine(err.Error())
			return 2
		}
		if outcome == initcmd.StartFallback {
			shown := *report.manifest
			shown.BootProfilePath = escapeControls(shown.BootProfilePath)
			hostArgs := make([]string, len(f.hostArgs))
			for i, a := range f.hostArgs {
				hostArgs[i] = escapeControls(a)
			}
			fmt.Println(initcmd.EnteringViaBoot(&shown, hostArgs))
		}
		return 0
	case "doctor":
		// The report `start` prints before it launches, as a command of its own. It is
		// never interactive: nothing prompts, nothing is offered, nothing launches.
		report, code := setupReport("doctor", f, false)
		if report == nil {
			return code
		}
		if f.json {
			// The document `start --json` prints, apart from `command`: `ok` says the
			// report was produced, and `ready` (with the exit status) is the verdict.
			o := newJSONObj()
			o.set("command", "doctor")
			o.set("ok", true)
			o.set("ready", report.preflight.Ready)
			o.set("checks", preflightChecksJSON(report.preflight.Checks))
			o.set("ecosystem", ecosystemJSON(report.eco))
			var buf bytes.Buffer
			o.encode(&buf, "", "  ")
			fmt.Println(buf.String())
		} else {
			color := initcmd.ColorDecision(stdoutIsTTY(), os.LookupEnv)
			printSetup(report.preflight.Checks, color, false)
		}
		if report.preflight.Ready {
			return 0
		}
		return 1
	case "ci":
		// One detection for the whole command: the hook and the CI job both run what
		// a clean install of this repository provides.
		ecoReport := ecosystem.Detect(f.root)
		if f.hooks {
			load := manifest.LoadManifest(f.root)
			if load.Manifest == nil {
				return emit("ci", load.Findings, f.json, nil)
			}
			h, err := initcmd.EnsureLocalHook(f.root, ecosystem.RunnerArgv(ecoReport))
			if err != nil {
				errorLine(err.Error())
				return 2
			}
			if f.json {
				o := newJSONObj()
				o.set("command", "ci")
				o.set("ok", true)
				o.set("hook", h.Path)
				o.set("action", h.Action)
				if h.Action == "manual" {
					o.set("reason", h.Reason)
					if h.Reason == "non-shell-hook" {
						o.set("interpreter", h.Interpreter)
					}
					o.set("snippet", h.Snippet)
				} else if h.Reason == "runs-checks" {
					o.set("managed", h.Managed)
					o.set("reason", h.Reason)
				}
				o.set("ecosystem", ecosystemJSON(ecoReport))
				var buf bytes.Buffer
				o.encode(&buf, "", "  ")
				fmt.Println(buf.String())
			} else if h.Action == "manual" {
				// A hooks dir outside the repository, or a hook that is not a POSIX shell
				// script (a binary one names no interpreter): the block is printed for the
				// hook to run itself.
				var lead string
				switch {
				case h.Reason == "outside-root":
					lead = fmt.Sprintf("%s resolves outside the repository (core.hooksPath); add this yourself where your hooks run:", h.Path)
				case h.Interpreter != "":
					lead = fmt.Sprintf("%s was not modified (its #! line runs %s, not a POSIX shell leji recognizes); have the hook run these two checks itself:", h.Path, h.Interpreter)
				default:
					lead = fmt.Sprintf("%s was not modified (it is a binary file, not a shell script); have the hook run these two checks itself:", h.Path)
				}
				fmt.Printf("%s\n\n%s\n", escapeControls(lead), h.Snippet)
			} else if h.Reason == "runs-checks" {
				fmt.Println(escapeControls(fmt.Sprintf("%s already runs `leji validate` and `leji index --check`; no leji block added.", h.Path)))
			} else if h.Managed == "block" {
				var lead string
				switch h.Action {
				case "unchanged":
					lead = fmt.Sprintf("Hook block already current in %s", h.Path)
				case "created":
					lead = fmt.Sprintf("Wrote leji hook block to %s", h.Path)
				default:
					lead = fmt.Sprintf("Merged leji hook block into %s", h.Path)
				}
				fmt.Println(escapeControls(fmt.Sprintf("%s (validate + index --check before every commit; remove the leji block to opt out).", lead)))
			} else {
				verb := "Wrote"
				if h.Action == "unchanged" {
					verb = "Hook already current"
				}
				fmt.Println(escapeControls(fmt.Sprintf("%s %s (validate + index --check before every commit; per-clone, delete to opt out).", verb, h.Path)))
			}
			if !f.json {
				fmt.Println(ecosystem.RenderLine(ecoReport))
			}
			return 0
		}
		// No --provider: infer from the origin remote (a GitLab repo must
		// never silently receive a GitHub workflow); say which and why.
		provider := f.provider
		if provider == "" {
			origin, _ := git.OriginURL(f.root)
			inferred := initcmd.CiProviderFromRemote(origin)
			provider = inferred
			if provider == "" {
				provider = "github"
			}
			if !f.json {
				if inferred != "" {
					fmt.Println(escapeControls(fmt.Sprintf("No --provider given; origin remote (%s) → %s.", origin, inferred)))
				} else {
					fmt.Println("No --provider given and no recognizable origin remote; defaulting to github.")
				}
			}
		}
		if provider != "github" && provider != "gitlab" && provider != "circleci" && provider != "azure" {
			fmt.Fprintf(os.Stderr, "leji: unknown provider %q; expected github, gitlab, circleci, or azure\n\n", provider)
			return 2
		}
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("ci", load.Findings, f.json, nil)
		}
		r, err := initcmd.EnsureCiWorkflow(f.root, provider, &ecoReport)
		if err != nil {
			errorLine(err.Error())
			return 2
		}
		if f.json {
			o := newJSONObj()
			o.set("command", "ci")
			o.set("ok", true)
			o.set("provider", r.Provider)
			o.set("workflow", r.Path)
			o.set("action", r.Action)
			o.set("created", r.Action == "created")
			if r.Action == "manual" {
				o.set("reason", r.Reason)
				o.set("snippet", r.Snippet)
			}
			if r.Note != "" {
				o.set("note", r.Note)
			}
			o.set("ecosystem", ecosystemJSON(ecoReport))
			var buf bytes.Buffer
			o.encode(&buf, "", "  ")
			fmt.Println(buf.String())
		} else {
			switch r.Action {
			case "created":
				fmt.Printf("Wrote %s\n", r.Path)
			case "updated":
				fmt.Printf("Updated %s\n", r.Path)
			case "unchanged":
				fmt.Printf("%s already present; nothing to do.\n", r.Path)
			case "manual":
				// Not leji's to replace: a generated file was edited, or it was written by
				// hand. Either way it is left alone, and the sentence says which one it is.
				lead := r.Path + " already exists and was not generated by leji; not modifying it. Add this yourself:"
				if r.Reason == "edited" {
					lead = r.Path + " was generated by leji and edited since; not modifying it. Merge this yourself:"
				}
				fmt.Printf("%s\n\n%s\n", lead, r.Snippet)
			}
			if r.Note != "" {
				fmt.Println(r.Note)
			}
			fmt.Println(ecosystem.RenderLine(ecoReport))
		}
		return 0
	case "agent":
		if f.name == "" {
			fmt.Fprint(os.Stderr, "leji: agent requires --name\n\n")
			fmt.Fprintln(os.Stderr, usage)
			return 2
		}
		if err := initcmd.AssertManifestUTF8(f.root); err != nil {
			errorLine(err.Error())
			return 2
		}
		load := manifest.LoadManifest(f.root)
		if load.Manifest == nil {
			return emit("agent", load.Findings, f.json, nil)
		}
		r, err := initcmd.AddAgent(f.root, load.Manifest, initcmd.AgentOptions{Host: f.host, Name: f.name, Role: f.role})
		if err != nil {
			errorLine(err.Error())
			return 2
		}
		if f.json {
			o := newJSONObj()
			o.set("command", "agent")
			o.set("ok", true)
			o.set("name", r.Name)
			o.set("role", r.Role)
			if r.HostID == "" {
				o.set("host", nil)
			} else {
				o.set("host", r.HostID)
			}
			o.set("profile", r.ProfilePath)
			created := newJSONObj()
			created.set("profile", r.ProfileCreated)
			created.set("manifest", r.ManifestChanged)
			o.set("created", created)
			if r.Note != "" {
				o.set("note", r.Note)
			}
			var buf bytes.Buffer
			o.encode(&buf, "", "  ")
			fmt.Println(buf.String())
		} else {
			var lines []string
			if r.ProfileCreated {
				lines = append(lines, "Wrote "+r.ProfilePath)
			} else {
				lines = append(lines, r.ProfilePath+" already present")
			}
			roleHost := "role " + r.Role
			if r.HostID != "" {
				roleHost = "role " + r.Role + ", host " + r.HostID
			}
			if r.ManifestChanged {
				lines = append(lines, fmt.Sprintf("Bound agent %q (%s) in leji.json", r.Name, roleHost))
			} else {
				lines = append(lines, fmt.Sprintf("agent %q already bound in leji.json; nothing to do.", r.Name))
			}
			if r.Note != "" {
				lines = append(lines, r.Note)
			}
			for i, l := range lines {
				lines[i] = escapeControls(l)
			}
			fmt.Println(strings.Join(lines, "\n"))
		}
		return 0
	default:
		fmt.Fprintf(os.Stderr, "leji: unknown command %q\n\n", command)
		fmt.Fprintln(os.Stderr, usage)
		return 2
	}
}

// emitScaffold is the one --json document init and adopt emit: a single object,
// like every other command's, carrying what the run wrote and the repository's
// dependency ecosystem. The run returns here before any offer, so no package manager
// has run, and init without --yes has already asked its questions on standard output.
func emitScaffold(command string, fnds []findings.Finding, written []string, eco ecosystem.Report, dryRun bool) int {
	sorted := findings.Sort(fnds)
	summary := findings.Summarize(sorted)
	ok := summary.Errors == 0
	root := newJSONObj()
	root.set("command", command)
	root.set("ok", ok)
	findingsArr := make([]any, 0, len(sorted))
	for _, fnd := range sorted {
		findingsArr = append(findingsArr, findingToMap(fnd))
	}
	root.set("findings", findingsArr)
	sum := newJSONObj()
	sum.set("errors", summary.Errors)
	sum.set("warnings", summary.Warnings)
	root.set("summary", sum)
	if dryRun {
		root.set("dryRun", true)
	}
	root.set("written", stringsToAny(written))
	root.set("ecosystem", ecosystemJSON(eco))
	var buf bytes.Buffer
	root.encode(&buf, "", "  ")
	fmt.Println(buf.String())
	if ok {
		return 0
	}
	return 1
}

// preflightChecksJSON renders the preflight rows with each check's keys in the
// fixed contract order, and a null fix where there is nothing to run. Four keys and
// no others: the row carries a render-only fix kind that the document never publishes.
func preflightChecksJSON(checks []initcmd.Check) []any {
	arr := make([]any, 0, len(checks))
	for _, c := range checks {
		o := newJSONObj()
		o.set("id", c.ID)
		o.set("status", c.Status)
		o.set("detail", c.Detail)
		if c.Fix == nil {
			o.set("fix", nil)
		} else {
			o.set("fix", stringsToAny(c.Fix))
		}
		arr = append(arr, o)
	}
	return arr
}

// detectJSON renders the detect result as {command, ok, hosts:[...]}, with each
// host's keys in Node DetectedHost order and a null adapter for directory hosts.
func detectJSON(hosts []detect.DetectedHost, eco ecosystem.Report) string {
	root := newJSONObj()
	root.set("command", "detect")
	root.set("ok", true)
	arr := make([]any, 0, len(hosts))
	for _, h := range hosts {
		o := newJSONObj()
		o.set("id", h.ID)
		o.set("name", h.Name)
		o.set("strength", string(h.Strength))
		o.set("onPath", h.OnPath)
		o.set("inRepo", h.InRepo)
		o.set("userConfig", h.UserConfig)
		if h.Adapter == "" {
			o.set("adapter", nil)
		} else {
			o.set("adapter", h.Adapter)
		}
		arr = append(arr, o)
	}
	root.set("hosts", arr)
	root.set("ecosystem", ecosystemJSON(eco))
	var buf bytes.Buffer
	root.encode(&buf, "", "  ")
	return buf.String()
}

// strOr renders a nullable string the way a JS template renders it, with a
// fallback for the null case.
func strOr(p *string, fallback string) string {
	if p == nil {
		return fallback
	}
	return *p
}

// nullableStr maps a nil pointer to JSON null.
func nullableStr(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}

// mountFindings is what `mounts hydrate` and `mounts status` emit: what this run
// observed and nothing beyond it. The row-level warnings describe the run that is
// happening, never a remembered one, and all are visibility rather than failure:
// `hydrate` stays best-effort, so none moves the exit code.
// reasons carries the resolver's reason for the one `--fetch` act that failed, per
// mount: the finding names the act, the reason says what the act ran into.
func mountFindings(rows []mountFindingRow, reasons map[string]string) []findings.Finding {
	var out []findings.Finding
	for _, r := range rows {
		// An unavailable mount whose pinned layer would not project: the outcome alone
		// is not the diagnostic interface JSON consumers read, so the failure reaches
		// findings[] too, carrying the projection's own stable detail unaltered.
		if r.status == "unavailable" && r.projectionFailed {
			out = append(out, findings.New(
				"mount-projection-failed",
				findings.Warning,
				"mount \""+r.name+"\" did not project at its pin: "+r.detail,
				r.name,
			))
		}
		reason := reasons[r.name]
		if r.storeFetched != nil && !*r.storeFetched {
			detail := ""
			if reason != "" {
				detail = "current pin: " + reason
			}
			out = append(out, findings.NewWithDetail(
				"mount-store-fetch-failed",
				findings.Warning,
				"the managed store could not be established by the requested fetch",
				r.name,
				detail,
			))
		}
		if r.witnessRefreshFailed {
			detail := ""
			if reason != "" {
				detail = "witness: " + reason
			}
			out = append(out, findings.NewWithDetail(
				"mount-witness-refresh-failed",
				findings.Warning,
				"the managed witness ref could not be refreshed by the requested fetch",
				r.name,
				detail,
			))
		}
	}
	return findings.Sort(out)
}

type mountFindingRow struct {
	name                 string
	status               string
	detail               string
	storeFetched         *bool
	witnessRefreshFailed bool
	projectionFailed     bool
}

// mountReasons is prose for the stable `mounts status` reason codes: --json emits
// the code, a person reads the sentence.
var mountReasons = map[string]string{
	"mount-source-unnormalizable": "source is not a normalizable locator",
	"mount-no-tracking-ref":       "no trackingRef declared; the source's advertised default branch needs network access",
	"mount-tracking-ref-invalid":  "trackingRef is not a fully qualified branch or tag",
	"mount-pin-unavailable":       "no reachable object store holds the pin (declare a hint, or pass --fetch)",
	"mount-witness-unavailable":   "no object store holding the pin resolves the witness ref; run `leji mounts hydrate --fetch`",
	"mount-source-ambiguous":      "more than one submodule matches the source; declare an explicit hint in .leji/mounts.local.json",
	"mount-ancestry-incomplete":   "incomplete ancestry; the comparison repository cannot answer the range",
}

// mountsHydrateJSON renders {command, ok, outcomes, findings} with each outcome's
// keys in Node insertion order and undefined fields omitted.
func mountsHydrateJSON(outcomes []mounts.HydrateOutcome, ok bool, fs []findings.Finding) string {
	root := newJSONObj()
	root.set("command", "mounts hydrate")
	root.set("ok", ok)
	arr := make([]any, 0, len(outcomes))
	for _, o := range outcomes {
		oo := newJSONObj()
		oo.set("name", o.Name)
		oo.set("status", o.Status)
		if o.Detail != "" {
			oo.set("detail", o.Detail)
		}
		if o.ProjectionFailed {
			oo.set("projectionFailed", true)
		}
		if o.CacheKey != "" {
			oo.set("cacheKey", o.CacheKey)
		}
		if o.ObjectSource != "" {
			oo.set("objectSource", o.ObjectSource)
		}
		if o.StoreFetched != nil {
			oo.set("storeFetched", *o.StoreFetched)
		}
		if o.WitnessRefreshFailed {
			oo.set("witnessRefreshFailed", true)
		}
		arr = append(arr, oo)
	}
	root.set("outcomes", arr)
	findingsArr := make([]any, 0, len(fs))
	for _, f := range fs {
		findingsArr = append(findingsArr, findingToMap(f))
	}
	root.set("findings", findingsArr)
	var buf bytes.Buffer
	root.encode(&buf, "", "  ")
	return buf.String()
}

// mountsLocateJSON renders {command, ...locate fields} in Node key order.
func mountsLocateJSON(r mounts.LocateResult) string {
	root := newJSONObj()
	root.set("command", "mounts locate")
	root.set("name", r.Name)
	root.set("sourceIdentity", nullableStr(r.SourceIdentity))
	root.set("pin", nullableStr(r.Pin))
	root.set("present", r.Present)
	root.set("verified", r.Verified)
	root.set("path", nullableStr(r.Path))
	if r.Detail != "" {
		root.set("detail", r.Detail)
	}
	var buf bytes.Buffer
	root.encode(&buf, "", "  ")
	return buf.String()
}

// pinReportJSON renders one pinReport with its keys in Node insertion order
// (behind/ahead only when counted, reason only when degraded). Shared by
// `mounts status` and `mounts update-pin`, which report the same object.
func pinReportJSON(rep mounts.PinReport) *jsonObj {
	po := newJSONObj()
	po.set("state", rep.State)
	if rep.Behind != nil {
		po.set("behind", *rep.Behind)
	}
	if rep.Ahead != nil {
		po.set("ahead", *rep.Ahead)
	}
	po.set("comparedRef", nullableStr(rep.ComparedRef))
	po.set("comparisonRepository", nullableStr(rep.ComparisonRepository))
	po.set("witnessProvenance", nullableStr(rep.WitnessProvenance))
	po.set("ancestryComplete", rep.AncestryComplete)
	if rep.Reason != "" {
		po.set("reason", rep.Reason)
	}
	po.set("observedAt", rep.ObservedAt)
	return po
}

// reportUpdatePin renders one `mounts update-pin` run. The comparison is shown
// first, then what the run did with it, then the follow-up act this command
// deliberately does not perform. Every string is Leji-authored: git's stderr never
// reaches output.
func reportUpdatePin(f flags, r updatepin.Result) int {
	// An internal refusal after validation carries no document at all: there is no
	// outcome to report, only the act this run would not perform.
	if r.WriteError != "" {
		errorLine(r.WriteError)
		return 2
	}
	sorted := findings.Sort(r.Findings)
	summary := findings.Summarize(sorted)
	ok := summary.Errors == 0
	if f.json {
		extra := newExtra()
		mo := newJSONObj()
		mo.set("name", r.Mount.Name)
		mo.set("sourceIdentity", nullableStr(r.Mount.SourceIdentity))
		mo.set("trackingRef", nullableStr(r.Mount.TrackingRef))
		mo.set("from", nullableStr(r.Mount.From))
		mo.set("to", nullableStr(r.Mount.To))
		extra.set("mount", mo)
		if r.PinReport == nil {
			extra.set("pinReport", nil)
		} else {
			extra.set("pinReport", pinReportJSON(*r.PinReport))
		}
		extra.set("action", r.Action)
		extra.set("override", r.Override)
		if r.Reason != "" {
			extra.set("reason", r.Reason)
		}
		fmt.Println(emitJSON("mounts update-pin", ok, sorted, summary, extra))
		if ok {
			return 0
		}
		return 1
	}
	rep := r.PinReport
	if rep != nil && rep.State != "unknown" && r.Mount.To != nil && r.Mount.From != nil {
		// Offline, the witness is the last one successfully observed, never a claim
		// that the source was looked at during this run.
		observed := " (last observed witness; run with --fetch to observe the source)"
		if f.fetch {
			observed = ""
		}
		fmt.Println(escapeControls(fmt.Sprintf("%s @ %s → %s · pin: %s (behind %d, ahead %d) · via %s%s",
			r.Mount.Name, updatepin.ShortOid(*r.Mount.From), updatepin.ShortOid(*r.Mount.To),
			rep.State, *rep.Behind, *rep.Ahead, strOr(rep.ComparisonRepository, "null"), observed)))
	}
	overridden := ""
	if r.Override {
		overridden = " (non-fast-forward, overridden)"
	}
	from12, to12 := "", ""
	if r.Mount.From != nil {
		from12 = updatepin.ShortOid(*r.Mount.From)
	}
	if r.Mount.To != nil {
		to12 = updatepin.ShortOid(*r.Mount.To)
	}
	switch r.Action {
	case updatepin.ActionUpdated:
		fmt.Println(escapeControls(fmt.Sprintf("Updated leji.json: %s pin %s → %s%s", r.Mount.Name, from12, to12, overridden)))
		// Moving the pin is one act; materializing the new projection is another.
		hydrate := " --fetch"
		if f.fetch {
			hydrate = ""
		}
		fmt.Printf("Run leji mounts hydrate%s to hydrate the new pin.\n", hydrate)
	case updatepin.ActionUnchanged:
		fmt.Println(escapeControls(fmt.Sprintf("Unchanged: %s pin %s is already the target", r.Mount.Name, from12)))
	case updatepin.ActionDryRun:
		fmt.Println(escapeControls(fmt.Sprintf("Would update leji.json: %s pin %s → %s (dry run)%s", r.Mount.Name, from12, to12, overridden)))
	case updatepin.ActionRefused:
		// The refusal's own finding is what the document carries, so the human line
		// is read off it rather than looked up a second time: one sentence, and the
		// act it failed at when the rule names one.
		prose, detail := "", ""
		for _, f := range sorted {
			if f.Severity == findings.Error {
				prose, detail = f.Message, f.Detail
				break
			}
		}
		if prose == "" {
			prose = updatepin.Reasons[r.Reason]
		}
		if prose == "" {
			prose = r.Reason
		}
		if detail != "" {
			detail = " (detail: " + detail + ")"
		}
		fmt.Println(escapeControls(fmt.Sprintf("Refused: %s%s", prose, detail)))
	}
	if ok {
		return 0
	}
	return 1
}

// mountsStatusJSON renders {command, mounts, findings} with each row's pinReport
// keys in Node insertion order (behind/ahead only when counted, reason only when
// degraded).
func mountsStatusJSON(rows []mounts.StatusResult, fs []findings.Finding) string {
	root := newJSONObj()
	root.set("command", "mounts status")
	arr := make([]any, 0, len(rows))
	for _, row := range rows {
		ro := newJSONObj()
		ro.set("name", row.Name)
		ro.set("sourceIdentity", nullableStr(row.SourceIdentity))
		ro.set("pin", row.Pin)
		ro.set("trackingRef", nullableStr(row.TrackingRef))
		ro.set("present", row.Present)
		if row.Verified == nil {
			ro.set("verified", nil)
		} else {
			ro.set("verified", *row.Verified)
		}
		ro.set("pinReport", pinReportJSON(row.PinReport))
		arr = append(arr, ro)
	}
	root.set("mounts", arr)
	findingsArr := make([]any, 0, len(fs))
	for _, f := range fs {
		findingsArr = append(findingsArr, findingToMap(f))
	}
	root.set("findings", findingsArr)
	var buf bytes.Buffer
	root.encode(&buf, "", "  ")
	return buf.String()
}

func freshItems(items []freshness.Item) []any {
	out := make([]any, 0, len(items))
	for _, it := range items {
		o := newJSONObj()
		o.set("path", it.Path)
		o.set("reviewAfter", it.ReviewAfter)
		out = append(out, o)
	}
	return out
}

func checklistItems(items []conformance.ChecklistItem) []any {
	out := make([]any, 0, len(items))
	for _, it := range items {
		o := newJSONObj()
		o.set("id", it.ID)
		o.set("level", it.Level)
		o.set("description", it.Description)
		o.set("status", it.Status)
		if it.Detail != "" {
			o.set("detail", it.Detail)
		}
		out = append(out, o)
	}
	return out
}
