// Package initcmd bootstraps a context layer from the vendored templates.
package initcmd

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/assets"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/ecosystem"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/git"
	"github.com/leji-org/leji/packages/sdk-go/internal/jsonenc"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
	"github.com/leji-org/leji/packages/sdk-go/internal/lejiignore"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/writeplan"
)

type Options struct {
	Dir   string
	Yes   bool
	Name  string
	Level string // "core" | "indexed"
	// DryRun computes and returns the write plan without touching the filesystem.
	DryRun bool
	// Agent is the launchable host (id or alias) to hand the scaffold to; rejected
	// when it names none.
	Agent string
	// Mode is the working mode: "solo" scaffolds the identity and writing-style
	// starters and runs the owner-voice interview; empty means "team" (today's
	// behavior).
	Mode string
	// StdinTTY reports whether stdin is a real TTY (the same check that gates the
	// handoff offer). The interactive mode question is TTY-only so the
	// piped-stdin question protocol keeps its exact line count.
	StdinTTY bool
	// NoAgents skips generating the portable `AGENTS.md` pointer (written by
	// default when absent; an existing file is never touched).
	NoAgents bool
	// In/Out are overridable for tests; default to os.Stdin / os.Stdout.
	In  io.Reader
	Out io.Writer
	// IgnoreContext is the invocation's notice state for the self-managed
	// `.leji/.gitignore`, which this command ensures when it creates the onboarding
	// workspace. Nil means a context local to this call.
	IgnoreContext *lejiignore.Context
	// QuestionText is the form a question is shown in, given the question as composed. A
	// default the person accepts is the value itself, not this form. Without it a
	// question is shown as composed.
	QuestionText func(string) string
}

// workingModes are the layer's working modes: a team of one ("solo") or a team ("team").
var workingModes = []string{"solo", "team"}

// assertMode validates a mode value from a direct SDK caller before any filesystem work.
func assertMode(mode string) (string, error) {
	if !contains(workingModes, mode) {
		return "", fmt.Errorf("--mode must be solo or team; got %q", mode)
	}
	return mode, nil
}

type answers struct {
	name         string
	description  string
	rootPath     string
	ownerName    string
	ownerContact string
	categories   []string
	level        string
	// mode is the working mode ("solo" | "team"); solo scaffolds the identity
	// and writing-style starters.
	mode string
	// layout holds resolved scaffold paths; nil means the spec defaults under
	// rootPath. adopt fills this with collision-resolved alternates.
	layout *ScaffoldLayout
}

// ScaffoldLayout is the repo-relative paths the scaffolder writes. Defaults derive
// from rootPath; adopt resolves each against the existing tree to avoid clobbering.
type ScaffoldLayout struct {
	BootProfilePath string
	// ContextDir holds the category index files, trailing slash.
	ContextDir string
	// AgentsDir is the agent-profiles directory, trailing slash.
	AgentsDir     string
	IndexPath     string
	ChangelogPath string
}

// defaultLayout is the spec-default layout under a context root (no collision resolution).
func defaultLayout(rootPath string) ScaffoldLayout {
	return ScaffoldLayout{
		BootProfilePath: fsx.JoinUnderRoot(rootPath, "boot-profile.md"),
		ContextDir:      fsx.JoinUnderRoot(rootPath, "context/"),
		AgentsDir:       fsx.JoinUnderRoot(rootPath, "agents/"),
		IndexPath:       fsx.JoinUnderRoot(rootPath, "context-index.json"),
		ChangelogPath:   fsx.JoinUnderRoot(rootPath, "context-changelog.json"),
	}
}

// resolveScaffoldPath picks the first candidate name (under rootPath) that is free,
// so adopt never writes its scaffold over a repo's existing content. Occupancy is
// decided on the standing entry rather than by a stat, so a dangling candidate link
// is occupied and the next name is tried, exactly as an existing file has always been.
func resolveScaffoldPath(root, rootPath, name string, alternates []string, dir bool) (string, error) {
	suffix := ""
	if dir {
		suffix = "/"
	}
	free := func(rel string) (bool, error) {
		return nothingStandsAt(filepath.Join(root, fsx.StripSlash(rel)))
	}
	for _, candidate := range append([]string{name}, alternates...) {
		rel := fsx.JoinUnderRoot(rootPath, candidate+suffix)
		ok, err := free(rel)
		if err != nil {
			return "", err
		}
		if ok {
			return rel, nil
		}
	}
	// Past the listed names, a counter. For a file it goes before the extension
	// (`boot-profile-2.md`), so the name keeps the ending its readers go by: the
	// manifest schema requires a boot profile path that ends in `.md`. A directory
	// has no extension to keep, and neither does a file name with no dot past its
	// first character, so there the counter ends the name.
	stem, ext := name, ""
	if dot := strings.LastIndex(name, "."); !dir && dot > 0 {
		stem, ext = name[:dot], name[dot:]
	}
	for n := 2; ; n++ {
		rel := fsx.JoinUnderRoot(rootPath, fmt.Sprintf("%s-%d%s%s", stem, n, ext, suffix))
		ok, err := free(rel)
		if err != nil {
			return "", err
		}
		if ok {
			return rel, nil
		}
	}
}

// resolveLayout resolves a scaffold layout against an existing repo: each colliding
// default path falls back to a safe alternate.
func resolveLayout(root, rootPath string) (ScaffoldLayout, error) {
	var layout ScaffoldLayout
	for _, pick := range []struct {
		into       *string
		name       string
		alternates []string
		dir        bool
	}{
		{&layout.BootProfilePath, "boot-profile.md", []string{"leji-boot-profile.md"}, false},
		{&layout.ContextDir, "context", []string{"leji-context", "context-layer"}, true},
		{&layout.AgentsDir, "agents", []string{"agent-profiles", "leji-agents"}, true},
		{&layout.IndexPath, "context-index.json", []string{"leji-context-index.json"}, false},
		{&layout.ChangelogPath, "context-changelog.json", []string{"leji-context-changelog.json"}, false},
	} {
		rel, err := resolveScaffoldPath(root, rootPath, pick.name, pick.alternates, pick.dir)
		if err != nil {
			return ScaffoldLayout{}, err
		}
		*pick.into = rel
	}
	return layout, nil
}

func (a answers) effectiveLayout() ScaffoldLayout {
	if a.layout != nil {
		return *a.layout
	}
	return defaultLayout(a.rootPath)
}

type Result struct {
	Written []string
	// Findings are index-generation findings. Errors mean no index was written, and
	// the caller reports them and fails, the same way `leji index` does.
	Findings []findings.Finding
	Manifest *manifest.Manifest
	// Mode is the working mode the layer was scaffolded with ("solo" | "team").
	Mode string
	// Plan is the classified write plan (always populated; the only output under DryRun).
	Plan   []writeplan.PlanEntry
	DryRun bool
	// Detected lists the coding-agent hosts found for this repo, ranked; informs
	// the handoff offer.
	Detected []detect.DetectedHost
	// Root is the absolute layer root (resolved Dir); the cwd for the handoff launch
	// and the MCP-install offer.
	Root string
}

func gitConfig(key string) string {
	cmd := exec.Command("git", "config", "--get", key)
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

var nonAlnum = regexp.MustCompile(`[^a-z0-9]+`)

// nonAlnum collapses each run of non-alphanumerics to a single '-', so dashes are
// never consecutive; trimming one per end suffices (mirrors the Node/Python SDKs;
// avoids the polynomial `-+$` backtracking, harmless under RE2 but kept uniform).
var trimDash = regexp.MustCompile(`^-|-$`)

func slugBase(dir string) string {
	abs, _ := fsx.Absolute(dir)
	base := strings.ToLower(filepath.Base(abs))
	base = nonAlnum.ReplaceAllString(base, "-")
	base = trimDash.ReplaceAllString(base, "")
	return base
}

// unnamedOwner is the owner name the scaffold falls back to when git has no `user.name`.
const unnamedOwner = "<named owner>"

// ownerInProse is an owner name as it is written into Markdown prose. The fallback is
// an angle-bracket placeholder, which CommonMark reads as inline raw HTML: a viewer
// drops it from the page and `leji export --strict` refuses it. Its `<` is escaped so
// it renders as the text it is; a name the user gave is written as given.
func ownerInProse(name string) string {
	if name == unnamedOwner {
		return `\` + name
	}
	return name
}

func defaultAnswers(dir string, opts Options) answers {
	base := slugBase(dir)
	name := opts.Name
	if name == "" {
		name = base + "-context"
	}
	ownerName := gitConfig("user.name")
	if ownerName == "" {
		ownerName = unnamedOwner
	}
	level := opts.Level
	if level == "" {
		level = "core"
	}
	return answers{
		name:         name,
		description:  "Shared context layer for this repository.",
		rootPath:     "docs/",
		ownerName:    ownerName,
		ownerContact: gitConfig("user.email"),
		categories:   []string{"domain", "system", "decisions"},
		level:        level,
		mode:         "team",
	}
}

// categoryOrder is the canonical category order for manifests and scaffolds.
var categoryOrder = []string{"domain", "system", "practice", "governance", "decisions"}

// normalizeCategories normalizes a category set: `decisions` always; solo forces
// `domain` + `practice`; the spec minimum (domain or system) holds; canonical
// order regardless of input.
func normalizeCategories(categories []string, mode string) []string {
	set := map[string]bool{}
	for _, c := range categories {
		set[c] = true
	}
	set["decisions"] = true
	if mode == "solo" {
		set["domain"] = true
		set["practice"] = true
	}
	if !set["domain"] && !set["system"] {
		set["domain"] = true
	}
	var out []string
	for _, c := range categoryOrder {
		if set[c] {
			out = append(out, c)
		}
	}
	return out
}

// closedReader is the channel showQuestion names when it asks again to be told of
// SIGPIPE. Nothing reads it: the request's whole effect is that a failed write returns
// its error.
var closedReader = make(chan os.Signal, 1)

// showQuestion writes a question whose answer is read next. An answer is never read
// to a question that could not be shown: an empty line takes a question's default,
// and a line typed earlier would be read as its answer, so reading on would act on a
// question nobody saw. The CLI
// asks to be told of a closed pipe instead of being ended by it, so that a report
// nobody reads keeps the command's exit status. When the question's write fails, that
// request is undone and the question written again, so where the platform ends a
// program whose reader has gone (SIGPIPE, status 141 in a shell), it ends this run as
// it ends any such program. The request is made again straight after that one write:
// when the write shows the question, every later write keeps the command's exit
// status, and when it fails, the error line below cannot end the run by SIGPIPE if
// standard error's reader has gone too. Where the second write fails as well
// (Windows, or a write error that is not a closed pipe), the run ends with the error
// and status 2, as a command error does, with nothing after the question run.
func showQuestion(out io.Writer, text string) {
	if _, err := io.WriteString(out, text); err == nil {
		return
	}
	signal.Reset(syscall.SIGPIPE)
	_, err := io.WriteString(out, text)
	signal.Notify(closedReader, syscall.SIGPIPE)
	if err == nil {
		return
	}
	fmt.Fprintf(os.Stderr, "leji: %s\n", err.Error())
	os.Exit(2)
}

func prompt(opts Options) (answers, error) {
	defaults := defaultAnswers(opts.Dir, opts)
	if opts.Mode != "" {
		m, err := assertMode(opts.Mode)
		if err != nil {
			return answers{}, err
		}
		defaults.mode = m
	}
	if opts.Yes {
		return defaults, nil
	}
	in := opts.In
	if in == nil {
		in = os.Stdin
	}
	out := opts.Out
	if out == nil {
		out = os.Stdout
	}
	reader := bufio.NewReader(in)
	nextLine := func() string {
		line, err := reader.ReadString('\n')
		if err != nil && line == "" {
			return ""
		}
		return strings.TrimRight(line, "\r\n")
	}
	ask := func(q, fallback string) string {
		text := q + ": "
		if fallback != "" {
			text = q + " (" + fallback + "): "
		}
		if opts.QuestionText != nil {
			text = opts.QuestionText(text)
		}
		showQuestion(out, text)
		a := strings.TrimSpace(nextLine())
		if a == "" {
			return fallback
		}
		return a
	}
	askYesNo := func(q string, fallback bool) bool {
		hint := "y/N"
		if fallback {
			hint = "Y/n"
		}
		showQuestion(out, q+" ["+hint+"]: ")
		a := strings.ToLower(strings.TrimSpace(nextLine()))
		if a == "" {
			return fallback
		}
		return a == "y" || a == "yes"
	}

	name := ask("Layer name", defaults.name)
	description := ask("One-line description", defaults.description)
	rootPath := strings.TrimSpace(ask("Context root", defaults.rootPath))
	// A repository-root context layer is canonical "." , never "./" (which the path
	// guard rejects) nor a bare "" that later concatenations would turn into a
	// hidden ".context/". A subdirectory root gets a trailing slash.
	if rootPath == "" || rootPath == "." || rootPath == "./" {
		rootPath = "."
	} else if !strings.HasSuffix(rootPath, "/") {
		rootPath += "/"
	}
	ownerName := ask("Primary owner (name)", defaults.ownerName)
	ownerContact := ask("Primary owner (contact)", defaults.ownerContact)

	// The mode question is TTY-only so the piped-stdin protocol keeps its exact
	// line count; piped runs stay `team` and select solo via --mode solo.
	mode := defaults.mode
	if opts.Mode == "" && opts.StdinTTY {
		a := strings.ToLower(ask("Working mode (team/solo)", "team"))
		if a == "solo" {
			mode = "solo"
		} else {
			mode = "team"
		}
	}

	var categories []string
	if mode == "solo" {
		// Solo forces domain + practice (identity and writing-style live there);
		// system and governance stay the repository's call.
		categories = append(categories, "domain")
		if askYesNo("Map system (architecture, invariants)?", true) {
			categories = append(categories, "system")
		}
		categories = append(categories, "practice")
		if askYesNo("Map governance (agent guardrails, operating rules)?", false) {
			categories = append(categories, "governance")
		}
	} else {
		if askYesNo("Map domain (business language, product semantics)?", true) {
			categories = append(categories, "domain")
		}
		if askYesNo("Map system (architecture, invariants)?", true) {
			categories = append(categories, "system")
		}
		if askYesNo("Map practice (conventions, proven patterns)?", false) {
			categories = append(categories, "practice")
		}
		if askYesNo("Map governance (agent guardrails, operating rules)?", false) {
			categories = append(categories, "governance")
		}
	}
	categories = append(categories, "decisions")
	if !contains(categories, "domain") && !contains(categories, "system") {
		categories = append([]string{"domain"}, categories...)
		io.WriteString(out, "At least domain or system is required; mapping domain.\n")
	}
	indexed := askYesNo("Claim the indexed level (adds the machine changelog)?", defaults.level == "indexed")
	level := "core"
	if indexed {
		level = "indexed"
	}
	return answers{
		name:         name,
		description:  description,
		rootPath:     rootPath,
		ownerName:    ownerName,
		ownerContact: ownerContact,
		categories:   categories,
		level:        level,
		mode:         mode,
	}, nil
}

func readTemplate(name string) string {
	b, _ := assets.FS.ReadFile("templates/" + name)
	return string(b)
}

// hasDotSegment reports whether any path segment starts with '.'. Dot-paths
// (the transient `.leji/` brief) are excluded from the governed machine
// surface, so they never seed the changelog.
func hasDotSegment(rel string) bool {
	for _, seg := range strings.Split(rel, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

func hasDotDotSegment(p string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(p), "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

// validateRelPath guards a write path. It enforces the manifest schema
// relative-path rule (^(?!/)(?!\./)(?!.*(^|/)\.\.(/|$))(?!.*\\).*$): reject
// absolute paths, a leading "./", any ".." segment, and backslashes. Because it
// guards write paths, it also refuses "." and an empty path, which the pattern
// admits but which name no file.
func validateRelPath(rel string) error {
	if rel == "" {
		return fmt.Errorf("empty write path is not allowed")
	}
	if filepath.IsAbs(rel) {
		return fmt.Errorf("path %q is absolute; write paths must be relative to the layer root", rel)
	}
	if strings.Contains(rel, "\\") {
		return fmt.Errorf("path %q contains a backslash; only forward-slash relative paths are allowed", rel)
	}
	slashed := filepath.ToSlash(rel)
	if strings.HasPrefix(slashed, "/") {
		return fmt.Errorf("path %q is absolute; write paths must be relative to the layer root", rel)
	}
	if strings.HasPrefix(slashed, "./") || slashed == "." {
		return fmt.Errorf("path %q must not start with \"./\"", rel)
	}
	if hasDotDotSegment(slashed) {
		return fmt.Errorf("path %q escapes the layer root via \"..\"", rel)
	}
	return nil
}

// indexCanNameRoot reports whether a `leji-index` entry can name a path under this
// context root. init writes one entry per category, `- path: <root><category>/`, and the
// index grammar has no quoted form: a `#` after a space or a tab begins a comment, so the
// entry's path ends there. Under such a root every category index names some other path,
// and the new layer fails its own validation. Space and tab are the grammar's whole
// whitespace alphabet, so the test is on those two characters and consults no runtime
// whitespace class.
func indexCanNameRoot(rootPath string) bool {
	return !strings.Contains(rootPath, " #") && !strings.Contains(rootPath, "\t#")
}

// resolveUnderRoot validates rel and asserts the resolved target stays under
// the resolved root, returning the absolute write path.
func resolveUnderRoot(root, rel string) (string, error) {
	if err := validateRelPath(rel); err != nil {
		return "", err
	}
	abs := filepath.Join(root, rel)
	relBack, err := filepath.Rel(root, abs)
	if err != nil {
		return "", fmt.Errorf("path %q could not be resolved under the layer root: %w", rel, err)
	}
	if relBack == ".." || strings.HasPrefix(relBack, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path %q escapes the layer root", rel)
	}
	return abs, nil
}

// escapeRefusal is the one error these commands have always raised for a target
// they may not write: the layer is scaffolded inside the repository it was pointed
// at, or not at all.
func escapeRefusal(rel string) error {
	return fmt.Errorf("refusing to write through a symlink that escapes the target: \"%s\"", rel)
}

// guardedOrRefuse turns a refused chokepoint verdict into that same error, so every
// init/adopt write reports one way.
func guardedOrRefuse(rel string, verdict layout.TargetVerdict, err error) error {
	if err != nil {
		return err
	}
	if !verdict.OK {
		return escapeRefusal(rel)
	}
	return nil
}

// ensureLejiIgnoreOrRefuse ensures the tool's own ignore file: the transient
// onboarding workspace is a `.leji/` role, so these commands ensure it exactly as
// every other role establisher does. A refusal is the refusal this command has always
// raised for an escaping target.
func ensureLejiIgnoreOrRefuse(root string, ignoreContext *lejiignore.Context) error {
	outcome, err := lejiignore.EnsureFile(root, ignoreContext)
	if err != nil {
		return err
	}
	if outcome == lejiignore.Refused {
		return escapeRefusal(layout.LejiIgnoreRel)
	}
	return nil
}

// initRole is the `.leji/` role an init or adopt write legitimately lands in: the
// transient onboarding workspace is the tool's own `work` role, and everything else
// these commands write is user content with no `.leji/` role at all.
func initRole(rel string) string {
	slashed := filepath.ToSlash(rel)
	if slashed == layout.WorkRel || strings.HasPrefix(slashed, layout.WorkRel+"/") {
		return layout.WorkRel
	}
	return ""
}

// nothingStandsAt reports that NOTHING stands at abs, which is what makes a
// candidate name free.
//
// The ORIGINAL directory entry decides it, exactly as an exclusive create does: a
// stat follows symlinks, so a dangling link reads as a free name and the write that
// follows lands at the link's missing destination. Any standing entry, a dangling
// link included, is occupied.
//
// A name nothing stands at is free even when it resolves out of this tool's reach,
// because the search is for an unused NAME, not a permission to write: every other
// name under a context root symlinked out of the repository resolves out of reach
// too, so refusing them one by one would never terminate. The write itself is judged
// where it always is, at the chokepoint, which refuses that target as it has.
// An lstat that fails for any other reason (permission, I/O) answers neither: the
// name cannot be judged, so the failure travels out rather than being read as
// "occupied" and quietly moved past, exactly as the reference lets it throw.
func nothingStandsAt(abs string) (bool, error) {
	if _, err := os.Lstat(abs); err != nil {
		if os.IsNotExist(err) {
			return true, nil
		}
		return false, err
	}
	return false, nil
}

// readMergeSource reads a file this command is about to merge and rewrite, through
// the verified read rather than by pathname: the bytes that decide the merge come
// from the descriptor the rule cleared, so the file that was judged is the file that
// is read and then written. present is false when nothing stands there (the create
// path); a standing entry that cannot be verified as a regular file inside the
// repository is the same refusal a write to it would be.
func readMergeSource(rootReal, abs, rel string) (text string, present bool, err error) {
	read, err := fsx.VerifiedTargetRead(rootReal, abs, initRole(rel))
	if err != nil {
		return "", false, err
	}
	if read.Status == fsx.ReadRefused {
		return "", false, escapeRefusal(rel)
	}
	if read.Status != fsx.ReadRegular {
		return "", false, nil
	}
	return string(read.Bytes), true, nil
}

// verifiedVendorFiles is the present vendor entrypoints and their VERIFIED bytes,
// read once. The same bytes decide whether an entrypoint is converted, are archived
// under governance/, and are compared for the draft report, so no act rests on a
// second read by pathname of a file this command then rewrites. An entry that cannot
// be verified as a regular file inside the repository is treated as absent, exactly
// as an escaping symlink already was.
func verifiedVendorFiles(root string) (map[string]string, error) {
	rootReal := fsx.GuardRoot(root)
	present := map[string]string{}
	for _, rel := range validate.KnownVendorFiles {
		read, err := fsx.VerifiedTargetRead(rootReal, filepath.Join(rootReal, rel), "")
		if err != nil {
			return nil, err
		}
		if read.Status == fsx.ReadRegular {
			present[rel] = string(read.Bytes)
		}
	}
	return present, nil
}

// redirectUpdateNote is the note on a planned overwrite that rewrites Leji's own
// redirect from one form to the other.
const redirectUpdateNote = "update Leji's boot-profile redirect (nothing to migrate)"

// redirectCalledFor is the redirect to the boot profile at bootRel this run writes:
// the full form where that boot profile carries the resuming section and the short
// form where it does not, so no redirect names a section its boot profile lacks. A
// boot profile this run writes comes from the template, which carries the section.
// One it does not write is read through the verified read, and one that cannot be
// read calls for the short form.
func redirectCalledFor(root, bootRel string, profileWritten bool) string {
	if profileWritten {
		return detect.AdapterContent(bootRel)
	}
	rootReal := fsx.GuardRoot(root)
	read, err := fsx.VerifiedTargetRead(rootReal, filepath.Join(rootReal, bootRel), "")
	if err == nil && read.Status == fsx.ReadRegular && carriesResumeSection(read.Bytes) {
		return detect.AdapterContent(bootRel)
	}
	return detect.ShortAdapterContent(bootRel)
}

// carriesResumeSection reports whether a boot profile has a line that is exactly the
// resuming section's heading, read on bytes as the spec's line grammars read a line:
// a leading UTF-8 byte order mark is stripped, lines split on LF, and a trailing CR
// is tolerated, as are trailing spaces and tabs (ASCII space and tab, and nothing
// else).
func carriesResumeSection(data []byte) bool {
	heading := []byte("## " + detect.ResumeSection)
	body := bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf})
	for _, line := range bytes.Split(body, []byte{'\n'}) {
		line = bytes.TrimRight(bytes.TrimSuffix(line, []byte{'\r'}), " \t")
		if bytes.Equal(line, heading) {
			return true
		}
	}
	return false
}

// planCreates reports whether this run's write plan creates the file at rel, rather
// than keeping one that stands there.
func planCreates(root, rel string) bool {
	return writeplan.Build(root, []writeplan.PlannedWrite{{Rel: rel}}, nil, nil)[0].Status == writeplan.Create
}

// vendorRels is the present vendor entrypoints in KnownVendorFiles order, which is
// the order every list built from them has reported.
func vendorRels(vendor map[string]string) []string {
	var rels []string
	for _, rel := range validate.KnownVendorFiles {
		if _, ok := vendor[rel]; ok {
			rels = append(rels, rel)
		}
	}
	return rels
}

// writeFileOnce writes a file this command owns, once: never over an existing one,
// and never through a standing entry it cannot verify. The skip is decided by the
// verified read rather than a pathname check, because a stat follows symlinks: a
// dangling link at the target reads as absent and the guarded write then lands at
// the link's destination, a name this command never planned. Only absent is free; a
// regular file is the never-overwrite skip; anything else standing there is the
// escape refusal, with nothing written.
func writeFileOnce(root, rel, content string, written *[]string) error {
	rootReal := fsx.GuardRoot(root)
	abs, err := resolveUnderRoot(rootReal, rel)
	if err != nil {
		return err
	}
	standing, err := fsx.VerifiedTargetRead(rootReal, abs, initRole(rel))
	if err != nil {
		return err
	}
	if standing.Status == fsx.ReadRegular {
		return nil
	}
	if standing.Status == fsx.ReadRefused {
		return escapeRefusal(rel)
	}
	verdict, err := fsx.WriteFileGuarded(rootReal, abs, initRole(rel), []byte(content), fsx.WriteOptions{})
	if err := guardedOrRefuse(rel, verdict, err); err != nil {
		return err
	}
	*written = append(*written, rel)
	return nil
}

// crlfAsLf is a file's text as it is compared with what leji writes: each CR directly
// followed by an LF is dropped. A checkout that converts line endings hands back with
// CRLF a file leji wrote with LF, and it is still that file. Only the pair is read
// this way: a CR with no LF after it stays, and so does every other byte.
func crlfAsLf(text string) string {
	return strings.ReplaceAll(text, "\r\n", "\n")
}

// ensureLejiGitignored idempotently ensures the repo-root .gitignore ignores
// `.leji/`, the one line that covers every role of the unified tree (chrome,
// export output, onboarding workspace, mounts) and any role added later. Matches
// the line exactly, with CRLF read as LF, so it never treats a comment or
// `docs/.leji/` as equivalent.
func ensureLejiGitignored(rootAbs string) error {
	rootReal := fsx.GuardRoot(rootAbs)
	abs := filepath.Join(rootReal, ".gitignore")
	const entry = layout.LejiDir + "/"
	text, _, err := readMergeSource(rootReal, abs, ".gitignore")
	if err != nil {
		return err
	}
	for _, line := range strings.Split(crlfAsLf(text), "\n") {
		if line == entry {
			return nil
		}
	}
	next := entry + "\n"
	if text != "" {
		sep := ""
		if !strings.HasSuffix(text, "\n") {
			sep = "\n"
		}
		next = text + sep + entry + "\n"
	}
	verdict, err := fsx.WriteFileGuarded(rootReal, abs, "", []byte(next), fsx.WriteOptions{})
	return guardedOrRefuse(".gitignore", verdict, err)
}

// assertLejiWorkspacePrivate refuses to write the transient onboarding workspace
// while any file under the root `.leji/` is tracked by git: tracked means the
// ignore boundary is not intact, and private artifacts could land in history.
// The fix is the owner's call (git rm --cached), never run silently.
func assertLejiWorkspacePrivate(root string) error {
	tracked, ok := git.TrackedUnder(root, layout.LejiDir)
	if ok && len(tracked) > 0 {
		return fmt.Errorf("%d file(s) under %s/ are tracked by git; untrack them (git rm --cached) so onboarding artifacts stay private", len(tracked), layout.LejiDir)
	}
	return nil
}

// writeManifestExclusive creates leji.json with O_EXCL so the existence check and
// write are atomic: a concurrent run or a planted symlink cannot be overwritten or
// followed. Already-exists is surfaced as each entry point's initial-guard message.
func writeManifestExclusive(rootAbs, abs string, content []byte, mode string) error {
	// Both callers build abs under the rootAbs they hand here, so it is spelled under the
	// resolved root the chokepoint is handed, which is the one it holds.
	rootReal := fsx.GuardRoot(rootAbs)
	handed := abs
	base, berr := fsx.Absolute(rootAbs)
	candidate, cerr := fsx.Absolute(abs)
	if rel, rerr := filepath.Rel(base, candidate); berr == nil && cerr == nil && rerr == nil {
		handed = filepath.Join(rootReal, rel)
	}
	verdict, err := fsx.WriteFileGuarded(rootReal, handed, "", content, fsx.WriteOptions{Exclusive: true})
	if err != nil {
		return err
	}
	if verdict.Exists {
		if mode == "adopt" {
			return errors.New("leji.json already exists here; this repository already has a Leji layer")
		}
		return errors.New("leji.json already exists here; init refuses to overwrite an existing layer")
	}
	return guardedOrRefuse("leji.json", verdict, nil)
}

type categoryStub struct {
	file, title, summary, body string
}

var categoryStubs = map[string]categoryStub{
	"domain": {"glossary.md", "Glossary",
		"What the core terms of this product mean, in our own words.",
		"- TODO: define a core term in your own words, including what it does not mean.\n"},
	"system": {"invariants.md", "System Invariants",
		"The constraints every change lives with.",
		"- TODO: state an invariant every change must respect (e.g. money values are integer minor units).\n"},
	"practice": {"conventions.md", "Conventions",
		"Conventions and patterns applied automatically.",
		"- TODO: record a convention that has proven out at least twice (the proven-twice gate).\n"},
	"governance": {"operating-rules.md", "Operating Rules",
		"What agents may do unprompted and what needs a human gate.",
		"- TODO: list what an agent may do without asking.\n- TODO: list what requires a human gate.\n"},
}

func stubContent(title, summary, body string) string {
	return "---\nsummary: " + summary + "\n---\n\n# " + title + "\n\n" + body
}

// soloStarters are the solo-mode starters: owner identity (domain) and writing
// style (practice), scaffolded from canonical templates so the interview has
// real homes to fill.
var soloStarters = []struct {
	category, file, template string
}{
	{"domain", "identity.md", "identity.md"},
	{"practice", "writing-style.md", "writing-style.md"},
}

// buildManifest constructs the typed manifest and the ordered root. The ordered
// root omits vendorAdapters/agents; the caller appends them later so the emitted
// key order matches Node's object-mutation order.
func buildManifest(a answers, adapters []string) (*manifest.Manifest, *ordered) {
	r := a.rootPath
	schemaURL := "https://leji.org/schemas/v1.0/context-manifest.schema.json"
	layout := a.effectiveLayout()
	def := defaultLayout(r)

	m := &manifest.Manifest{
		Schema:          schemaURL,
		Leji:            "1.0",
		Name:            a.name,
		Description:     a.description,
		RootPath:        r,
		BootProfilePath: layout.BootProfilePath,
		Categories:      map[string]manifest.CategoryMapping{},
		Owners: manifest.Owners{
			Primary: manifest.Owner{Name: a.ownerName, Contact: a.ownerContact},
		},
		Conformance: &manifest.Conformance{
			ClaimedLevel: a.level,
			ClaimedAt:    time.Now().UTC().Format("2006-01-02"),
		},
	}
	// A machine block is emitted only for paths that differ from their spec default
	// (a collision-resolved alternate from adopt); otherwise the manifest stays
	// minimal and the resolvers find files at the defaults. So a fresh init, or an
	// adopt with no collisions, emits no machine block.
	machine := &manifest.Machine{}
	hasMachine := false
	if layout.IndexPath != def.IndexPath {
		machine.IndexPath = layout.IndexPath
		hasMachine = true
	}
	if layout.ChangelogPath != def.ChangelogPath {
		machine.ChangelogPath = layout.ChangelogPath
		hasMachine = true
	}
	if layout.AgentsDir != def.AgentsDir {
		machine.AgentProfilesPath = layout.AgentsDir
		hasMachine = true
	}
	if hasMachine {
		m.Machine = machine
	}
	for _, c := range a.categories {
		m.Categories[c] = manifest.CategoryMapping{Indexes: []string{layout.ContextDir + c + ".md"}}
	}
	if len(adapters) > 0 {
		m.VendorAdapters = adapters
	}

	// Key order must match the Node object-construction order.
	root := newOrdered()
	root.set("$schema", schemaURL)
	root.set("leji", "1.0")
	root.set("name", a.name)
	root.set("description", a.description)
	root.set("rootPath", r)
	root.set("bootProfilePath", layout.BootProfilePath)
	cats := newOrdered()
	for _, c := range a.categories {
		cat := newOrdered()
		cat.set("indexes", []string{layout.ContextDir + c + ".md"})
		cats.set(c, cat)
	}
	root.set("categories", cats)
	owners := newOrdered()
	primary := newOrdered()
	primary.set("name", a.ownerName)
	if a.ownerContact != "" {
		primary.set("contact", a.ownerContact)
	}
	owners.set("primary", primary)
	root.set("owners", owners)
	conf := newOrdered()
	conf.set("claimedLevel", a.level)
	conf.set("claimedAt", m.Conformance.ClaimedAt)
	root.set("conformance", conf)
	if hasMachine {
		mo := newOrdered()
		if machine.IndexPath != "" {
			mo.set("indexPath", machine.IndexPath)
		}
		if machine.ChangelogPath != "" {
			mo.set("changelogPath", machine.ChangelogPath)
		}
		if machine.AgentProfilesPath != "" {
			mo.set("agentProfilesPath", machine.AgentProfilesPath)
		}
		root.set("machine", mo)
	}
	if len(adapters) > 0 {
		root.set("vendorAdapters", adapters)
	}

	return m, root
}

// Titles double as the viewer's group labels (the sidebar groups by index-file
// H1), so they carry the category emoji the sidebar used to add itself.
var categoryIndexTitles = map[string]string{
	"domain":     "📖 Domain",
	"system":     "⚙️ System",
	"practice":   "🛠️ Practice",
	"governance": "🛡️ Governance",
	"decisions":  "🧭 Decisions",
}

// categoryIndexFile is a stub category index file: a `leji-index` block listing
// the category's source directory.
func categoryIndexFile(rootPath, category string) string {
	title := categoryIndexTitles[category]
	if title == "" {
		title = category
	}
	return "# " + title + "\n\n" +
		"This index lists the " + category + " content of the layer. Content lives where it sits; " +
		"this file declares what counts as " + category + " context.\n\n" +
		"```leji-index\n" +
		"- path: " + fsx.JoinUnderRoot(rootPath, category+"/") + "\n" +
		"```\n"
}

func serializeManifest(root *ordered) []byte {
	var buf bytes.Buffer
	root.encode(&buf)
	buf.WriteByte('\n')
	return buf.Bytes()
}

// changelogLineRe strips the changelog maintenance duty at core level, where no
// changelog is seeded. The index routing sentence and the regenerate duty stay:
// the index ships at every level.
var changelogLineRe = regexp.MustCompile("- Append an entry to `[^`]*context-changelog\\.json`[^\n]*\n")

// planWithIndexTruth restates the index entry truthfully. Leji owns the generated
// index and regenerates it, so an existing one is replaced rather than skipped;
// writeplan.Build classifies any existing path as "skip-exists", which would promise
// a file is left alone that WriteIndex then rewrites.
func planWithIndexTruth(plan []writeplan.PlanEntry, indexRel string) []writeplan.PlanEntry {
	for i, e := range plan {
		if e.Rel == indexRel && e.Status == "skip-exists" {
			plan[i] = writeplan.PlanEntry{
				Rel:    e.Rel,
				Status: "overwrite",
				Note:   "regenerated from the category index files",
			}
		}
	}
	return plan
}

func buildBootProfile(a answers) string {
	text := readTemplate("boot-profile.md")
	text = strings.Replace(text,
		"<One paragraph: what this repository/product is, who it serves, what stage it is at.>",
		a.description, 1)
	r := a.rootPath

	// Rewrite the template's docs/ prefixes for the chosen root (JoinUnderRoot(".", "")
	// is "", so a "." root yields context-index.json, not .context-index.json).
	text = strings.ReplaceAll(text, "docs/", fsx.JoinUnderRoot(r, ""))
	// The template names the default profiles directory and index. A layout that moved
	// either must name the moved path, so the boot profile and the manifest agree. Only
	// the code spans are matched, so a longer path that contains a default is never
	// touched, and the swap runs after the root rewrite, which would mangle a chosen
	// path under a root whose name contains `docs/`.
	chosen, def := a.effectiveLayout(), defaultLayout(r)
	for _, pair := range [][2]string{{def.AgentsDir, chosen.AgentsDir}, {def.IndexPath, chosen.IndexPath}} {
		if pair[0] != pair[1] {
			text = strings.ReplaceAll(text, "`"+pair[0]+"`", "`"+pair[1]+"`")
		}
	}

	if a.level == "core" {
		// The index ships at every level, so its routing sentence and its regenerate
		// duty both stay: a core scaffold that denied the index would leave the
		// adopter no instruction for the `leji index --check` gate `leji ci` writes.
		// Only the changelog line goes, since the changelog is an `indexed` artifact.
		text = changelogLineRe.ReplaceAllString(text, "")
	}
	if a.mode == "solo" {
		// Route identity and writing work to the solo starters. Inserted after the
		// root rewrite (the routes carry final paths); one placeholder line stays
		// for the task types the onboarding discovers.
		identityRoute := "- identity, positioning, or public claims → `" + fsx.JoinUnderRoot(r, "domain/") + "identity.md`"
		styleRoute := "- writing or outward-facing communication → `" + fsx.JoinUnderRoot(r, "practice/") + "writing-style.md`"
		text = strings.Replace(text,
			"- \\<task type> → \\<paths or category>\n- \\<task type> → \\<paths or category>\n",
			identityRoute+"\n"+styleRoute+"\n- \\<task type> → \\<paths or category>\n", 1)
	}
	return text
}

// A string written into YAML frontmatter must read back as the same string. A plain
// scalar cannot carry every string: a leading indicator, a colon before a space, a
// space before `#`, an outer space and a control character each change the value or
// break the document, and a reader resolves some plain words to a number, a boolean
// or null. Such a string is written double-quoted. So is every word the type-word
// pattern below holds, some of which the three SDKs' readers keep as text; its comment
// says why. A string is written plain, as given, only when a plain scalar carries it
// and the pattern does not hold it. The choice is made on the string alone, so the
// three SDKs write the same bytes.
const yamlLeadingIndicators = ",[]{}#&*!|>'\"%@`"

// The words the pattern holds: the YAML 1.2 core nulls, booleans and numbers, which the
// frontmatter readers of the three SDKs type as other than a string (a number with no
// finite value, such as `.inf`, they keep as text, as they do quoted), and the YAML 1.1
// numbers and the merge and value keys, which the Python reader of release 1.5.2 and
// earlier resolves: quoting them keeps a layer written now reading the same there. The
// YAML 1.1 words such as `yes`, and dates, are not here, because the three readers keep
// them as strings, and so does that Python reader. The Node and Python SDKs hold the
// same pattern.
var yamlTypeWordRe = regexp.MustCompile("^(?:" + `~|null|Null|NULL|true|True|TRUE|false|False|FALSE|[-+]?[0-9]+|0o[0-7]+|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)|[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+|[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|<<|=` + ")$")

// yamlNotRaw reports a code point YAML takes only escaped: a C0 or C1 control, DEL, a
// line or paragraph separator, a noncharacter at the end of the BMP, or a surrogate.
func yamlNotRaw(r rune) bool {
	return r <= 0x1f || (r >= 0x7f && r <= 0x9f) || r == 0x2028 || r == 0x2029 || r == 0xfffe || r == 0xffff ||
		(r >= 0xd800 && r <= 0xdfff)
}

func yamlPlainSafe(s string) bool {
	if s == "" || yamlTypeWordRe.MatchString(s) {
		return false
	}
	for _, r := range s {
		if yamlNotRaw(r) {
			return false
		}
	}
	if strings.HasPrefix(s, " ") || strings.HasSuffix(s, " ") || strings.HasSuffix(s, ":") {
		return false
	}
	if strings.IndexByte(yamlLeadingIndicators, s[0]) >= 0 {
		return false
	}
	// A lone `-` or `?` opens a nested collection, as one before a space does.
	if strings.IndexByte("-?:", s[0]) >= 0 && (len(s) < 2 || s[1] == ' ') {
		return false
	}
	return !strings.Contains(s, ": ") && !strings.Contains(s, " #")
}

// yamlScalar is a string as one YAML scalar: plain where that reads back as the
// string, double-quoted otherwise.
func yamlScalar(s string) string {
	if yamlPlainSafe(s) {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"' || r == '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case yamlNotRaw(r):
			fmt.Fprintf(&b, "\\u%04x", r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

// coreReads is the template's two `requiredRead` entries, which the builder composes.
const coreReads = "  - docs/boot-profile.md\n  - docs/governance/\n"

func buildCoreProfile(a answers) string {
	// Every role reads the boot profile the layer declares, so a layout that moved it
	// lists the moved one.
	second := "decisions/"
	if contains(a.categories, "governance") {
		second = "governance/"
	}
	reads := "  - " + yamlScalar(a.effectiveLayout().BootProfilePath) + "\n" +
		"  - " + yamlScalar(fsx.JoinUnderRoot(a.rootPath, second)) + "\n"
	// The template's other text takes both rewrites, root and owner. The two entries
	// take neither: a rewrite run over a composed path changes a root that holds `docs/`
	// or a replacement pattern. The owner fill stays for the escalation line, which names
	// a person: a profile that shipped `<ownerName>` would be the placeholder the lint
	// exists to catch.
	parts := strings.Split(readTemplate("agents/core.md"), coreReads)
	for i, part := range parts {
		part = strings.ReplaceAll(part, "docs/", fsx.JoinUnderRoot(a.rootPath, ""))
		parts[i] = strings.ReplaceAll(part, "<ownerName>", ownerInProse(a.ownerName))
	}
	return strings.Join(parts, reads)
}

func buildFirstDecision(a answers) string {
	today := time.Now().UTC().Format("2006-01-02")
	indexedLine := "manifest, boot profile, category content, decision records"
	if a.level == "indexed" {
		indexedLine = "manifest, boot profile, category content, decision records, generated index, machine changelog"
	}
	return "---\n" +
		"id: adopt-leji\n" +
		"title: Adopt the Leji context layer\n" +
		"status: accepted\n" +
		"date: " + today + "\n" +
		"deciders:\n" +
		"  - " + yamlScalar(a.ownerName) + "\n" +
		"---\n\n" +
		"# Adopt the Leji context layer\n\n" +
		"## Context\n\n" +
		"This repository takes a shared, versioned context layer: one record of how it works, kept in the repository and read by people and agents alike.\n\n" +
		"## Decision\n\n" +
		"Adopt Leji at the `" + a.level + "` level: " + indexedLine + ".\n\n" +
		"## Consequences\n\n" +
		"Context changes ride the same review gate as the work that surfaces them, and " + ownerInProse(a.ownerName) + " owns the layer. Agent entrypoints point at the context layer rather than carrying their own copy: the portable `AGENTS.md` pointer where the scaffold writes one, and vendor entrypoints only where `leji adopt --wire-adapters` converts them with your consent.\n"
}

func buildChangelog(a answers, written []string) string {
	today := time.Now().UTC().Format("2006-01-02")
	root := newOrdered()
	root.set("$schema", "https://leji.org/schemas/v1.0/context-changelog.schema.json")
	root.set("schemaVersion", "1.0")
	entry := newOrdered()
	entry.set("id", "seed-layer")
	entry.set("date", today)
	entry.set("type", "added")
	entry.set("summary", "Seeded the context layer with leji init.")
	entry.set("paths", written)
	entry.set("proposedBy", "leji init")
	entry.set("approvedBy", a.ownerName)
	root.set("entries", []*ordered{entry})
	var buf bytes.Buffer
	root.encode(&buf)
	buf.WriteByte('\n')
	return buf.String()
}

// buildBrief returns the transient onboarding brief, rewritten for the chosen
// root (JoinUnderRoot(".", "") is "", so a "." root yields `context/...`, never
// `.context/`) and stamped with the working mode so the agent runs the right
// interview without re-asking. The workspace paths it names are root-relative
// already and need no rewriting.
func buildBrief(a answers) string {
	text := strings.ReplaceAll(readTemplate("onboarding-brief.md"), "<root>/", fsx.JoinUnderRoot(a.rootPath, ""))
	return strings.ReplaceAll(text, "<mode>", a.mode)
}

// BriefPath is the path of the transient onboarding brief: the workspace role of
// the unified root `.leji/`, under a dot-directory so it is excluded from the
// index, the viewer, and the changelog. Root-relative whatever rootPath is.
const BriefPath = layout.WorkRel + "/onboarding-brief.md"

const CIWorkflowPath = ".github/workflows/leji.yml"

// Per-provider CI config paths, relative to the repository root.
const GitlabCIPath = ".gitlab-ci.yml"
const CircleCIConfigPath = ".circleci/config.yml"
const AzurePipelinePath = ".azure-pipelines/leji.yml"

const gitlabMarkerStart = "# >>> leji ci (managed) >>>"
const gitlabMarkerEnd = "# <<< leji ci (managed) <<<"

// depName is the npm package name; its presence in the repo's package.json selects
// the local-first CI and hook variants over the `npx @leji-org/leji@1` fallback.
const depName = "@leji-org/leji"

// AzureActivationNote is printed/returned when an Azure pipeline file is created:
// Azure Pipelines does not auto-discover a YAML file (unlike the other three), so
// the file is written but the pipeline still has to be created in Azure DevOps.
const AzureActivationNote = "Azure Pipelines does not auto-run this file. Create a pipeline that points at it (e.g. `az pipelines create --yml-path .azure-pipelines/leji.yml`), and on Azure Repos add a build-validation branch policy on main for pull-request checks."

// HookResult is the result of EnsureLocalHook: created/updated our managed
// hook, left an unmanaged hook untouched ("manual", with the snippet to add),
// or unchanged. Managed says whether the writer owns a standalone hook file
// (".git/hooks" or a custom core.hooksPath dir) or a marker-delimited block
// inside a husky hook.
type HookResult struct {
	Path    string
	Action  CiAction
	Snippet string // set only when Action == "manual"
	Managed string // "file" | "block"
	// Reason is why a "manual" result was returned: "outside-root" (a hooks dir
	// resolving outside the repo) or "non-shell-hook" (an existing hook that is not a
	// POSIX shell script leji can read, so shell lines are never written into it).
	// Empty otherwise.
	Reason string
	// Interpreter is read only when Reason is "non-shell-hook": the name the hook's #!
	// line runs; "env" and every word after it, when env carries another option or
	// names nothing; or "" for a binary file. Bytes outside printable ASCII read as "?".
	Interpreter string
}

const hookMarker = "# leji pre-commit (managed)"

// ShQuote quotes one argv element for sh. Single quotes take everything
// literally, and an embedded quote is closed, escaped, and reopened ('\”), the
// one escape a POSIX shell accepts inside them. The runner comes from the
// repository's own package manager, so it is never interpolated raw into
// generated shell.
func ShQuote(word string) string {
	return "'" + strings.ReplaceAll(word, "'", `'\''`) + "'"
}

// shCommand renders the runner argv as one quoted command prefix.
func shCommand(runner []string) string {
	quoted := make([]string, len(runner))
	for i, w := range runner {
		quoted[i] = ShQuote(w)
	}
	return strings.Join(quoted, " ")
}

// The failure message is single-quoted for the SHELL: the backticks around
// `leji index` are literal text, and inside a double-quoted echo sh would run them
// as a command substitution (regenerating the index the hook just refused a commit
// over). Never emit an unquoted backtick, "$(", or "$VAR" into generated shell
// unless expansion is the intent.
func hookGates(runner []string) string {
	leji := shCommand(runner)
	return leji + " validate || exit 1\n" +
		leji + " index --check || {\n" +
		"   echo 'leji: stored index is stale; run `leji index` and stage the result.' >&2\n" +
		"   exit 1\n" +
		"}\n"
}

// HookBody is the standalone managed pre-commit hook, running the repository's own
// runner.
func HookBody(runner []string) string {
	return "#!/bin/sh\n" +
		hookMarker + "\n" +
		"# Validate the context layer and refuse a commit that would leave the stored\n" +
		"# index stale. Local mirror of the CI gate; delete this file to opt out.\n" +
		hookGates(runner)
}

const huskyMarkerStart = "# >>> leji hooks (managed) >>>"
const huskyMarkerEnd = "# <<< leji hooks (managed) <<<"

// HuskyBlock runs the same two gates HookBody runs, wrapped in markers so the
// block can be merged into a husky repo's hand-authored .husky/pre-commit without
// touching its rest.
func HuskyBlock(runner []string) string {
	return huskyMarkerStart + "\n" + hookGates(runner) + huskyMarkerEnd + "\n"
}

// hooksPathConfig returns the configured core.hooksPath for the repo at root, or
// "" when unset. Run from the repo root (git -C) so local, global, and system
// scopes resolve; an argv array, never a shell string. Used ONLY to decide
// husky-shape; the write location comes from gitHooksDir.
func hooksPathConfig(root string) string {
	out, err := exec.Command("git", "-C", root, "config", "core.hooksPath").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// gitHooksDir returns the effective hooks directory git would run, resolved absolute
// against rootAbs, or "" when there is no repository, or git gave no answer.
// `git rev-parse --git-path hooks` is authoritative: it honors core.hooksPath scoping
// and tilde expansion (~/hooks -> $HOME/hooks), and works in linked worktrees where
// .git is a file.
func gitHooksDir(rootAbs string) string {
	out, err := exec.Command("git", "-C", rootAbs, "rev-parse", "--git-path", "hooks").Output()
	if err != nil {
		return ""
	}
	dir := strings.TrimSpace(string(out))
	if dir == "" {
		return ""
	}
	// Lexically normalize to a cleaned absolute path (matches Node's path.resolve):
	// filepath.Join cleans; Clean the already-absolute case too.
	if !filepath.IsAbs(dir) {
		return filepath.Join(rootAbs, dir)
	}
	return filepath.Clean(dir)
}

// gitDirs returns git's own directories for the repo at rootAbs, resolved absolute:
// this working tree's git dir and the common dir it shares with every linked
// worktree. Both are read-only queries, and together they are what decides whether a
// hook target is clone-local (personal) rather than committed (shared). ok is false
// when there is no repository, or git gave no answer.
func gitDirs(rootAbs string) (gitDir, commonDir string, ok bool) {
	out, err := exec.Command("git", "-C", rootAbs, "rev-parse", "--git-dir", "--git-common-dir").Output()
	if err != nil {
		return "", "", false
	}
	var lines []string
	for _, l := range strings.Split(string(out), "\n") {
		if t := strings.TrimSpace(l); t != "" {
			lines = append(lines, t)
		}
	}
	if len(lines) < 2 {
		return "", "", false
	}
	abs := func(p string) string {
		if filepath.IsAbs(p) {
			return filepath.Clean(p)
		}
		return filepath.Join(rootAbs, p)
	}
	return abs(lines[0]), abs(lines[1]), true
}

// huskyShape returns the husky shape of the configured hooks path: "underscore" for
// husky v9 (.husky/_), "direct" for husky v8 (.husky), or "" when not husky-shaped or
// unset. Decides block-vs-file routing and (with the resolved hooks dir) the
// .husky/pre-commit user-file target.
func huskyShape(rootAbs, hooksPath string) string {
	if hooksPath == "" {
		return ""
	}
	resolved := hooksPath
	if !filepath.IsAbs(resolved) {
		resolved = filepath.Join(rootAbs, resolved)
	}
	resolved = fsx.StripSlash(resolved)
	base := filepath.Base(resolved)
	if base == "_" && filepath.Base(filepath.Dir(resolved)) == ".husky" {
		return "underscore"
	}
	if base == ".husky" {
		return "direct"
	}
	return ""
}

// HookOwnership says who owns the pre-commit hook this repository would get,
// decided by where the write would actually land rather than by the mechanism that
// would perform it: "personal" under git's own directories AND inside this working
// tree (.git/hooks, a core.hooksPath resolving inside them): per clone, never
// committed, and safe to write; "shared" inside the working tree but not under git's
// directories (husky, a githooks/ hooks path): committed, so a maintainer's call;
// "outside-root" under git's directories but OUTSIDE this working tree (a linked
// worktree, whose hooks live in the common git directory): per clone, but the writer
// refuses to write outside the repository root, so it is reported; "external"
// anywhere else (a global or $HOME hooks path, a symlink escaping the repository):
// reported, never written; "no-git" when there is no repository to hang a hook on.
type HookOwnership = string

// HookState is what stands at that target: leji's own managed hook or block,
// nothing at all, or a hook this tool did not write.
type HookState = string

// HookReport is the read-only answer `leji start` reports and EnsureLocalHook would
// act on.
type HookReport struct {
	Ownership HookOwnership // "personal" | "shared" | "external" | "no-git"
	State     HookState     // "current" | "absent" | "foreign"
	// Path is the target, repository-relative when it lies inside the repository,
	// else the absolute path git resolved; empty when there is no repository.
	Path    string
	Managed string // "file" | "block"
	// Snippet is what a person adds by hand where leji must not write: the block.
	Snippet string
	// NonShell is true only outside husky, for a hook the interpreter rule refuses (not
	// a POSIX shell script leji can read), which EnsureLocalHook never writes.
	NonShell bool
}

// hookText returns the hook file's text, or ok=false when nothing readable stands
// there. Read-only: this answers a question, and every write still goes through
// EnsureLocalHook.
func hookText(abs string) (string, bool) {
	info, err := os.Stat(abs)
	if err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	b, err := os.ReadFile(abs)
	if err != nil {
		return "", false
	}
	return string(b), true
}

// HookStatus is EnsureLocalHook's resolve step without the write: where the managed
// pre-commit hook would go for this repository, who owns that location, and what
// stands there now. The whole point is that a report can be produced without
// touching anything: `leji start` prints it, and only a consented repair goes on to
// EnsureLocalHook.
func HookStatus(root string, runner []string) HookReport {
	rootAbs, err := fsx.Absolute(root)
	if err != nil {
		rootAbs = root
	}
	argv := runner
	if argv == nil {
		argv = ecosystem.RunnerArgv(ecosystem.Detect(rootAbs))
	}
	hooksDir := gitHooksDir(rootAbs)
	gitDir, commonDir, haveGit := gitDirs(rootAbs)
	if hooksDir == "" || !haveGit {
		return HookReport{Ownership: "no-git", State: "absent", Managed: "file", Snippet: HuskyBlock(argv)}
	}
	shape := huskyShape(rootAbs, hooksPathConfig(rootAbs))
	target := filepath.Join(hooksDir, "pre-commit")
	if shape == "underscore" {
		target = filepath.Join(filepath.Dir(hooksDir), "pre-commit")
	}
	// Git's directories are tested FIRST: an ordinary .git/hooks also lies inside the
	// working tree, and it is per-clone state, not something a commit can carry. A
	// clone-local target that nonetheless falls outside this working tree (a linked
	// worktree's shared hooks directory) is reported rather than offered: the writer
	// refuses everything outside the repository root, so offering it would promise a
	// write that cannot happen.
	inRepo := fsx.ResolvedWithinRoot(rootAbs, target)
	cloneLocal := fsx.ResolvedWithinRoot(gitDir, target) || fsx.ResolvedWithinRoot(commonDir, target)
	ownership := "external"
	switch {
	case cloneLocal && inRepo:
		ownership = "personal"
	case cloneLocal:
		ownership = "outside-root"
	case inRepo:
		ownership = "shared"
	}
	// The installer's own tests, in the installer's order: outside husky, leji's
	// standalone file first, then the interpreter, then the block, so a hook the
	// command refuses to write never reads as current.
	existing, have := hookText(target)
	state, nonShell, standalone := "foreign", false, false
	switch {
	case !have:
		state = "absent"
	case shape != "":
		if carriesHookBlock(existing) {
			state = "current"
		}
	case !carriesHookBlock(existing) && isStandaloneHook(existing):
		state, standalone = "current", true
	default:
		if _, refused := hookInterpreter(existing); refused {
			nonShell = true
		} else if carriesHookBlock(existing) {
			state = "current"
		}
	}
	managed := "block"
	if shape == "" && (!have || standalone) {
		managed = "file"
	}
	shown := fsx.ToPosix(target)
	if inRepo {
		if rel, err := filepath.Rel(rootAbs, target); err == nil {
			shown = fsx.ToPosix(rel)
		}
	}
	return HookReport{Ownership: ownership, State: state, Path: shown, Managed: managed, Snippet: HuskyBlock(argv), NonShell: nonShell}
}

// EnsureLocalHook writes a managed pre-commit hook running the same checks CI runs,
// so drift is caught before a commit instead of at the pipeline. The write location
// is git's effective hooks dir (rev-parse --git-path hooks); core.hooksPath decides
// whether a husky repo gets a managed block in the user-editable .husky/pre-commit
// (v8/v9) or a standalone managed hook is written. A hooks dir resolving outside the
// repo (a global core.hooksPath) is never written. The snippet comes back for a
// manual hand-add, as does an existing unmanaged hook.
func EnsureLocalHook(root string, runner []string) (HookResult, error) {
	rootAbs, err := fsx.Absolute(root)
	if err != nil {
		rootAbs = root
	}
	hooksDir := gitHooksDir(rootAbs)
	if hooksDir == "" {
		if git.Answer(rootAbs) == git.NoRepository {
			return HookResult{}, errors.New("not a git repository; hooks need one")
		}
		return HookResult{}, errors.New(git.NoAnswerText + "; hooks need a repository git can read")
	}
	// The hook runs what a clean install of THIS repository provides: the detected
	// manager's runner when the CLI is actually declared, else the plain binary on
	// PATH. Injectable so a test pins a runner without planting a manifest.
	argv := runner
	if argv == nil {
		argv = ecosystem.RunnerArgv(ecosystem.Detect(rootAbs))
	}
	shape := huskyShape(rootAbs, hooksPathConfig(rootAbs))
	// Husky's user-editable hook is .husky/pre-commit: the hooks dir itself for v8
	// (.husky), its parent for v9 (.husky/_). Only a direct v8 hook is run by git
	// itself, so only it must stay executable.
	target := filepath.Join(hooksDir, "pre-commit")
	if shape == "underscore" {
		target = filepath.Join(filepath.Dir(hooksDir), "pre-commit")
	}
	// Never write outside the repository; report the computed target and the block to
	// add by hand where the hooks run. The hook is written through the chokepoint,
	// judged on the resolved path at the act, so a target that stopped resolving inside
	// the repository between this check and the write comes back as the same result.
	manual := func() HookResult {
		return HookResult{Path: fsx.ToPosix(target), Action: "manual", Snippet: HuskyBlock(argv), Managed: "block", Reason: "outside-root"}
	}
	if !fsx.ResolvedWithinRoot(rootAbs, target) {
		return manual(), nil
	}
	rel, _ := filepath.Rel(rootAbs, target)
	guardRootAbs := fsx.GuardRoot(rootAbs)
	// The writers are handed the resolved root, so the target is spelled under it: git's
	// relative output lies under the raw root and is moved; an absolute hooks path git
	// reports under the resolved root already is handed on as it is, never moved twice.
	// The condition reads its own Rel, since a refused one (another volume) leaves rel
	// empty, and joining that would hand the root itself.
	handed := target
	if r, err := filepath.Rel(rootAbs, target); err == nil && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) {
		handed = filepath.Join(guardRootAbs, r)
	}
	if shape != "" {
		return ensureHuskyBlock(guardRootAbs, handed, fsx.ToPosix(rel), shape == "direct", manual, argv)
	}
	return ensureHookFile(guardRootAbs, handed, fsx.ToPosix(rel), manual, argv)
}

// ensureHookFile writes/refreshes the managed pre-commit hook at hookAbs outside husky.
// Absent, the standalone file is created; leji's own standalone file is refreshed
// whole; a hook that is not a POSIX shell script leji can read is never touched, and
// the block comes back to add by hand; any other hook keeps its own lines and gets the
// block, replaced in place when it carries one and inserted after its #! line when not.
func ensureHookFile(rootAbs, hookAbs, rel string, manual func() HookResult, runner []string) (HookResult, error) {
	body := HookBody(runner)
	// The hook's own bytes decide whether it is ours to rewrite, so they come from the
	// verified read: an entry standing at the hook path that cannot be verified as a
	// regular file inside the repository is reported for a hand-add, never merged. Go
	// strings are bytes, so every byte outside the block is written back as it was.
	hookRead, err := fsx.VerifiedTargetRead(rootAbs, hookAbs, "")
	if err != nil {
		return HookResult{}, err
	}
	if hookRead.Status == fsx.ReadRefused {
		return manual(), nil
	}
	if hookRead.Status != fsx.ReadRegular {
		verdict, err := fsx.WriteFileGuarded(rootAbs, hookAbs, "", []byte(body), fsx.WriteOptions{Mode: 0o755})
		if err != nil {
			return HookResult{}, err
		}
		if !verdict.OK {
			return manual(), nil
		}
		return HookResult{Path: rel, Action: "created", Managed: "file"}, nil
	}
	existing := string(hookRead.Bytes)
	if !carriesHookBlock(existing) && isStandaloneHook(existing) {
		// A standalone hook is run by git itself, so a non-executable file is given its
		// execute bits; byte-current, that is a mode-only correction reported updated.
		if existing != body {
			verdict, err := fsx.WriteFileGuarded(rootAbs, hookAbs, "", []byte(body), fsx.WriteOptions{Mode: 0o755})
			if err != nil {
				return HookResult{}, err
			}
			if !verdict.OK {
				return manual(), nil
			}
		}
		exec, err := isExecutable(hookAbs)
		if err != nil {
			return HookResult{}, err
		}
		if exec {
			if existing == body {
				return HookResult{Path: rel, Action: "unchanged", Managed: "file"}, nil
			}
			return HookResult{Path: rel, Action: "updated", Managed: "file"}, nil
		}
		ok, err := addExecBits(rootAbs, hookAbs)
		if err != nil {
			return HookResult{}, err
		}
		if !ok {
			return manual(), nil
		}
		return HookResult{Path: rel, Action: "updated", Managed: "file"}, nil
	}
	block := HuskyBlock(runner)
	if interpreter, nonShell := hookInterpreter(existing); nonShell {
		return HookResult{Path: rel, Action: "manual", Snippet: block, Managed: "block", Reason: "non-shell-hook", Interpreter: interpreter}, nil
	}
	merged := insertHookBlock(existing, block)
	if carriesHookBlock(existing) {
		merged = mergeManagedBlock(existing, block, huskyMarkerStart, huskyMarkerEnd)
	}
	return writeHookBlock(rootAbs, hookAbs, rel, existing, merged, true, manual)
}

// ensureHuskyBlock merges the managed block into a husky hook file at hookAbs,
// following the GitLab managed-block rules: replace an existing block in place
// (unchanged if byte-identical), append it after one blank line to a file without
// it, or create the file as "#!/bin/sh" + block (mode 0755) when absent. The rest
// of a user-authored husky hook is left untouched. requireExec (a direct .husky hook
// git runs itself): a file with no execute bit gets them, and a byte-current one is a
// mode-only correction reported "updated".
func ensureHuskyBlock(rootAbs, hookAbs, rel string, requireExec bool, manual func() HookResult, runner []string) (HookResult, error) {
	block := HuskyBlock(runner)
	// The user's own hook is merged, so its bytes come from the verified read: what the
	// merge judged is what the rewrite is based on.
	hookRead, err := fsx.VerifiedTargetRead(rootAbs, hookAbs, "")
	if err != nil {
		return HookResult{}, err
	}
	if hookRead.Status == fsx.ReadRefused {
		return manual(), nil
	}
	if hookRead.Status != fsx.ReadRegular {
		verdict, err := fsx.WriteFileGuarded(rootAbs, hookAbs, "",
			[]byte("#!/bin/sh\n"+block), fsx.WriteOptions{Mode: 0o755})
		if err != nil {
			return HookResult{}, err
		}
		if !verdict.OK {
			return manual(), nil
		}
		return HookResult{Path: rel, Action: "created", Managed: "block"}, nil
	}
	existing := string(hookRead.Bytes)
	merged := mergeManagedBlock(existing, block, huskyMarkerStart, huskyMarkerEnd)
	return writeHookBlock(rootAbs, hookAbs, rel, existing, merged, requireExec, manual)
}

// posixShells are the five shells whose scripts a #! line may name for the block to
// be written in.
var posixShells = []string{"sh", "bash", "dash", "ksh", "zsh"}

// carriesHookBlock reports whether text carries a managed hook block: a start marker
// with an end marker after it.
func carriesHookBlock(text string) bool {
	_, _, ok := managedBlockSpan(text, huskyMarkerStart, huskyMarkerEnd)
	return ok
}

// isStandaloneHook reports whether text opens with the head every release writes for
// the standalone hook: "#!/bin/sh", then the standalone marker, each ending LF or CRLF.
// A marker anywhere else does not make a hook leji's to rewrite whole.
func isStandaloneHook(text string) bool {
	lines := strings.SplitN(text, "\n", 3)
	if len(lines) < 3 {
		return false
	}
	return strings.TrimSuffix(lines[0], "\r") == "#!/bin/sh" && strings.TrimSuffix(lines[1], "\r") == hookMarker
}

// printable replaces every byte of w outside printable ASCII (0x21 to 0x7E) with "?".
func printable(w string) string {
	b := []byte(w)
	for i, c := range b {
		if c < 0x21 || c > 0x7e {
			b[i] = '?'
		}
	}
	return string(b)
}

// hookInterpreter reports what the hook's first line runs. nonShell is false for a
// POSIX shell script leji can write the block into: a #! line naming sh, bash, dash,
// ksh or zsh, directly or through env with only -i words, then one -, then NAME=value
// words before it, in the order env reads them; a #! line naming nothing; or no #! line
// and no NUL byte, which git runs through sh. Anything else is refused, and name is
// what the result reports: the name; "env" and every word after it, when env carries
// another option or names nothing; or "" for a binary file.
func hookInterpreter(text string) (name string, nonShell bool) {
	first := text
	if nl := strings.Index(text, "\n"); nl != -1 {
		first = text[:nl]
	}
	first = strings.TrimSuffix(first, "\r")
	if !strings.HasPrefix(first, "#!") {
		return "", strings.Contains(text, "\x00")
	}
	words := strings.FieldsFunc(first[2:], func(r rune) bool { return r == ' ' || r == '\t' })
	if len(words) == 0 {
		return "", false
	}
	base := func(w string) string {
		if b := w[strings.LastIndex(w, "/")+1:]; b != "" {
			return b
		}
		return w
	}
	name = base(words[0])
	if name == "env" {
		i := 1
		for i < len(words) && words[i] == "-i" {
			i++
		}
		if i < len(words) && words[i] == "-" {
			i++
		}
		for i < len(words) && !strings.HasPrefix(words[i], "-") && strings.Index(words[i], "=") > 0 {
			i++
		}
		if i == len(words) || strings.HasPrefix(words[i], "-") {
			seq := append([]string{"env"}, words[1:]...)
			for j := range seq {
				seq[j] = printable(seq[j])
			}
			return strings.Join(seq, " "), true
		}
		name = base(words[i])
	}
	if slices.Contains(posixShells, name) {
		return "", false
	}
	return printable(name), true
}

// insertHookBlock returns text with the block after its #! line and before its own
// lines, one blank line between them; with no #! line, the block first. Line endings
// are not touched.
func insertHookBlock(text, block string) string {
	if text == "" {
		return block
	}
	head, rest := "", text
	if strings.HasPrefix(text, "#!") {
		if nl := strings.Index(text, "\n"); nl == -1 {
			head, rest = text+"\n", ""
		} else {
			head, rest = text[:nl+1], text[nl+1:]
		}
	}
	if rest == "" {
		return head + block
	}
	return head + block + "\n" + rest
}

// addExecBits gives a hook git runs itself the execute bits it lacks: one for each
// class that can read it, and always the owner's, so no read or write bit is added or
// removed. The mode is read after any write, so the set-id bits are as that write left
// them. ok=false is a refused chmod.
func addExecBits(rootAbs, hookAbs string) (bool, error) {
	info, err := os.Stat(hookAbs)
	if err != nil {
		return false, err
	}
	m := info.Mode() & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky)
	verdict, err := fsx.ChmodGuarded(rootAbs, hookAbs, "", m|(m&0o444)>>2|0o100)
	if err != nil {
		return false, err
	}
	return verdict.OK, nil
}

// writeHookBlock writes a merged hook in place (its inode and mode are kept) when its
// bytes changed, then, where git runs it itself (requireExec), adds the execute bits it
// lacks: either is "updated", neither "unchanged". A refused write or chmod is the
// hand-add result.
func writeHookBlock(rootAbs, hookAbs, rel, existing, merged string, requireExec bool, manual func() HookResult) (HookResult, error) {
	if merged != existing {
		verdict, err := fsx.WriteFileGuarded(rootAbs, hookAbs, "", []byte(merged), fsx.WriteOptions{})
		if err != nil {
			return HookResult{}, err
		}
		if !verdict.OK {
			return manual(), nil
		}
	}
	if requireExec {
		exec, err := isExecutable(hookAbs)
		if err != nil {
			return HookResult{}, err
		}
		if !exec {
			ok, err := addExecBits(rootAbs, hookAbs)
			if err != nil {
				return HookResult{}, err
			}
			if !ok {
				return manual(), nil
			}
			return HookResult{Path: rel, Action: "updated", Managed: "block"}, nil
		}
	}
	if merged != existing {
		return HookResult{Path: rel, Action: "updated", Managed: "block"}, nil
	}
	return HookResult{Path: rel, Action: "unchanged", Managed: "block"}, nil
}

// isExecutable reports whether the file at abs has any executable bit set.
func isExecutable(abs string) (bool, error) {
	info, err := os.Stat(abs)
	if err != nil {
		return false, err
	}
	return info.Mode()&0o111 != 0, nil
}

// CiProvider is the CI provider targeted by `leji ci`.
type CiProvider = string

// CiProviderFromRemote infers the CI provider from a git remote URL: github.com
// hosts GitHub Actions, any gitlab host (gitlab.com or self-managed) GitLab CI,
// Azure DevOps hosts Azure Pipelines. Returns "" when the remote names none of
// them (CircleCI is not remote-inferable).
func CiProviderFromRemote(url string) CiProvider {
	if url == "" {
		return ""
	}
	u := strings.ToLower(url)
	switch {
	case strings.Contains(u, "github.com"):
		return "github"
	case strings.Contains(u, "gitlab"):
		return "gitlab"
	case strings.Contains(u, "dev.azure.com"), strings.Contains(u, "visualstudio.com"):
		return "azure"
	}
	return ""
}

// CiAction is what EnsureCiWorkflow did.
type CiAction = string

// CiResult is what EnsureCiWorkflow did, for the command to report.
type CiResult struct {
	Provider string
	Path     string
	Action   string // "created" | "updated" | "unchanged" | "manual"
	Snippet  string // set only when Action == "manual"
	Note     string // set only when Action == "created" for azure
	// Reason is why a whole file was left "manual": it carries the generator's
	// marker line and was edited since ("edited"), or it carries none ("foreign").
	// Empty otherwise.
	Reason string
}

// EnsureCiWorkflow adds a CI workflow running `leji validate` (the `leji ci`
// command), with the job the repository's own package manager needs. GitHub,
// CircleCI and Azure own whole files: created when absent, REPLACED when the file
// standing there is one leji generated (this release or an earlier one), and left
// untouched with a hand-add snippet when it is foreign or was edited. GitLab owns a
// marker-delimited block inside the shared .gitlab-ci.yml and merges it. All
// deterministic text so the three SDKs stay byte-identical. Refuses a symlink that
// escapes root.
func EnsureCiWorkflow(root, provider string, report *ecosystem.Report) (CiResult, error) {
	rootAbs, err := fsx.Absolute(root)
	if err != nil {
		return CiResult{}, err
	}
	// Local-first: a repository that DECLARES the CLI and carries its manager's lock
	// evidence installs its own locked dependencies and runs the local binary; every
	// other state takes the fallback that needs no manifest.
	detected := ecosystem.Report{}
	if report != nil {
		detected = *report
	} else {
		detected = ecosystem.Detect(rootAbs)
	}
	job := resolveCiJob(detected, provider)
	// Every arm decides what stands at its target through the verified read, never
	// through a pathname check: a stat follows symlinks, so a dangling link at the
	// workflow path reads as absent and the create lands at the link's destination.
	// Absent is the create path; a verified regular file is judged by its bytes; a
	// standing entry that cannot be verified is the same refusal a write to it would
	// be.
	rootReal := fsx.GuardRoot(rootAbs)

	// wholeFile is the shared arm: create, replace what we own, or hand back a snippet.
	wholeFile := func(rel, snippet, note string) (CiResult, error) {
		abs := filepath.Join(rootReal, rel)
		if err := guardWithinRoot(rootAbs, abs, rel); err != nil {
			return CiResult{}, err
		}
		content := buildCiFile(provider, job)
		existing, present, err := readMergeSource(rootReal, abs, rel)
		if err != nil {
			return CiResult{}, err
		}
		if !present {
			if err := writeFileAtomic(rootAbs, abs, rel, content); err != nil {
				return CiResult{}, err
			}
			return CiResult{Provider: provider, Path: rel, Action: "created", Note: note}, nil
		}
		// Both tests read the file with CRLF as LF, so a converted copy of leji's own file
		// is not an edit; the reason a file is left alone is still taken from the file as
		// read. A file that is not UTF-8 equals no generated text either way.
		asLf := crlfAsLf(existing)
		if asLf == content {
			return CiResult{Provider: provider, Path: rel, Action: "unchanged"}, nil
		}
		if !isLejiGenerated(provider, asLf) {
			return CiResult{Provider: provider, Path: rel, Action: "manual", Snippet: snippet, Reason: ciManualReason(existing)}, nil
		}
		if err := writeFileAtomic(rootAbs, abs, rel, content); err != nil {
			return CiResult{}, err
		}
		return CiResult{Provider: provider, Path: rel, Action: "updated"}, nil
	}

	switch provider {
	case "github":
		return wholeFile(CIWorkflowPath, buildGithubWorkflow(job), "")
	case "gitlab":
		abs := filepath.Join(rootReal, GitlabCIPath)
		if err := guardWithinRoot(rootAbs, abs, GitlabCIPath); err != nil {
			return CiResult{}, err
		}
		block := buildGitlabBlock(job)
		// The merge is a read-then-write of one target, so the bytes come from the
		// verified read: the file the rule judged is the file that is read and then
		// rewritten.
		text, present, err := readMergeSource(rootReal, abs, GitlabCIPath)
		if err != nil {
			return CiResult{}, err
		}
		if !present {
			if err := writeFileAtomic(rootAbs, abs, GitlabCIPath, block); err != nil {
				return CiResult{}, err
			}
			return CiResult{Provider: provider, Path: GitlabCIPath, Action: "created"}, nil
		}
		// Unchanged when the merge would leave the file, read with CRLF as LF, as it is.
		// Otherwise what is written is the merge of the bytes as read, as for any file.
		asLf := crlfAsLf(text)
		if mergeGitlabBlock(asLf, block) == asLf {
			return CiResult{Provider: provider, Path: GitlabCIPath, Action: "unchanged"}, nil
		}
		merged := mergeGitlabBlock(text, block)
		if err := writeFileAtomic(rootAbs, abs, GitlabCIPath, merged); err != nil {
			return CiResult{}, err
		}
		return CiResult{Provider: provider, Path: GitlabCIPath, Action: "updated"}, nil
	case "circleci":
		return wholeFile(CircleCIConfigPath, buildCircleCiSnippet(job), "")
	case "azure":
		// The activation note is created-only: a re-run on an existing file stays quiet.
		return wholeFile(AzurePipelinePath, buildAzurePipeline(job), AzureActivationNote)
	}
	// Unreachable from the CLI (it validates first); guards direct helper callers so
	// an unknown provider errors consistently across the three SDKs.
	return CiResult{}, fmt.Errorf("unknown provider %q", provider)
}

func guardWithinRoot(rootAbs, abs, rel string) error {
	if !fsx.ResolvedWithinRoot(rootAbs, abs) {
		return fmt.Errorf("refusing to write through a symlink that escapes the target: %q", rel)
	}
	return nil
}

// writeFileAtomic writes abs atomically (a file of its own, then a rename, inside the
// write chokepoint) so an interrupted write never leaves a partial file. On failure
// that file is removed and a deterministic, OS-text-free error is returned so the three
// SDKs report I/O failures identically.
func writeFileAtomic(rootAbs, abs, rel, contents string) error {
	verdict, err := fsx.WriteFileAtomicGuarded(fsx.GuardRoot(rootAbs), abs, initRole(rel), []byte(contents))
	if err != nil {
		return writeFailure(rel, err)
	}
	return guardedOrRefuse(rel, verdict, nil)
}

// writeFailure renders a deterministic, OS-text-free message, keeping stderr
// byte-identical across the SDKs.
func writeFailure(rel string, err error) error {
	if errors.Is(err, os.ErrPermission) {
		return fmt.Errorf("cannot write %q: permission denied", rel)
	}
	return fmt.Errorf("cannot write %q", rel)
}

// mergeGitlabBlock inserts/replaces the managed block in an existing
// `.gitlab-ci.yml`: replaces the first block, drops later duplicates, leaving one.
func mergeGitlabBlock(text, block string) string {
	return mergeManagedBlock(text, block, gitlabMarkerStart, gitlabMarkerEnd)
}

// mergeManagedBlock inserts/replaces a marker-delimited managed block, byte-exactly.
// Replaces the first block, drops later duplicates, leaving one; a block-less file
// gets the block appended after one blank line; an empty file becomes the block.
func mergeManagedBlock(text, block, startMarker, endMarker string) string {
	if start, end, ok := managedBlockSpan(text, startMarker, endMarker); ok {
		return text[:start] + block + stripManagedBlocks(text[end:], startMarker, endMarker)
	}
	if text == "" {
		return block
	}
	sep := "\n\n"
	if strings.HasSuffix(text, "\n") {
		sep = "\n"
	}
	return text + sep + block
}

// managedBlockSpan returns the [start, end) byte span of the first managed block
// in text, or ok=false if there is none. The block ends at the first end marker after
// the first start marker, through its line, and opens at the last start marker before
// that end marker: an earlier start marker has no end marker of its own, and it is
// kept with the lines after it.
func managedBlockSpan(text, startMarker, endMarker string) (start, end int, ok bool) {
	first := strings.Index(text, startMarker)
	if first == -1 {
		return 0, 0, false
	}
	rel := strings.Index(text[first:], endMarker)
	if rel == -1 {
		return 0, 0, false
	}
	endMarkerIdx := first + rel
	start = first + strings.LastIndex(text[first:endMarkerIdx], startMarker)
	nl := strings.Index(text[endMarkerIdx:], "\n")
	if nl == -1 {
		end = len(text)
	} else {
		end = endMarkerIdx + nl + 1
	}
	return start, end, true
}

// stripManagedBlocks removes every managed block from text (drops duplicates left
// after the first), then every start marker a later end marker would pair with,
// through the end of its line, so the next run finds nothing to pair and deletes no
// line between them. Every other byte is kept.
func stripManagedBlocks(text, startMarker, endMarker string) string {
	var out strings.Builder
	rest := text
	for {
		start, end, ok := managedBlockSpan(rest, startMarker, endMarker)
		if !ok {
			out.WriteString(rest)
			break
		}
		out.WriteString(rest[:start])
		rest = rest[end:]
	}
	joined := out.String()
	lastEnd := strings.LastIndex(joined, endMarker)
	if lastEnd == -1 {
		return joined
	}
	var kept strings.Builder
	from := 0
	for {
		rel := strings.Index(joined[from:], startMarker)
		if rel == -1 || from+rel > lastEnd {
			kept.WriteString(joined[from:])
			return kept.String()
		}
		s := from + rel
		kept.WriteString(joined[from:s])
		if nl := strings.Index(joined[s:], "\n"); nl == -1 {
			from = len(joined)
		} else {
			from = s + nl + 1
		}
	}
}

func hostIDs() []string {
	ids := make([]string, len(detect.HostSpecs))
	for i, s := range detect.HostSpecs {
		ids[i] = s.ID
	}
	return ids
}

// agentTokenRe is the agent-profile schema's id pattern: a kebab identifier, safe
// as a path segment. A token can still be a word YAML resolves (`true`, `null`,
// `123`), so the profile's head writes each through the scalar rule.
var agentTokenRe = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

func assertAgentToken(label, value string) error {
	if !agentTokenRe.MatchString(value) {
		return fmt.Errorf("%s must be lowercase letters, digits, and single dashes (e.g. \"thought-partner\"); got %q", label, value)
	}
	return nil
}

// BuildAgentProfile is a starter agent profile. `reviewer` (the default) keeps the
// review-focused posture; any other role gets a neutral template. The frontmatter
// satisfies the agent-profile schema (id/name/role/requiredRead/mustAskWhen).
func BuildAgentProfile(name, role, hostID, bootProfilePath, coreProfilePath string) string {
	hostLine := ""
	hostNote := ""
	if hostID != "" {
		hostLine = "host: " + hostID + "\n"
		hostNote = " (host `" + hostID + "`)"
	}
	head := "---\n" +
		"id: " + yamlScalar(name) + "\n" +
		"name: " + yamlScalar(name) + "\n" +
		"role: " + yamlScalar(role) + "\n" +
		hostLine +
		"inherits: core\n"
	if role == "reviewer" {
		return head +
			"purpose: Independent review of proposed context-layer changes before a person approves.\n" +
			"requiredRead:\n" +
			"  - " + yamlScalar(bootProfilePath) + "\n" +
			"  - " + yamlScalar(coreProfilePath) + "\n" +
			"mustAskWhen:\n" +
			"  - a proposal weakens an invariant or guardrail\n" +
			"  - a change to settled behavior lacks a decision record\n" +
			"---\n\n" +
			"# " + name + "\n\n" +
			"A second agent" + hostNote + " that reviews context-layer proposals against the spec and this\n" +
			"layer's own rules before a person approves. Inherits the core posture; it never loosens it.\n\n" +
			"## Review focus\n\n" +
			"- The proposal matches how this team actually works (domain, system, governance).\n" +
			"- Placeholders are gone and claims are grounded in the repository.\n" +
			"- A change to settled behavior carries a decision record.\n"
	}
	return head +
		"requiredRead:\n" +
		"  - " + yamlScalar(bootProfilePath) + "\n" +
		"  - " + yamlScalar(coreProfilePath) + "\n" +
		"mustAskWhen:\n" +
		"  - a change would weaken an invariant or guardrail\n" +
		"  - a change to settled behavior lacks a decision record\n" +
		"---\n\n" +
		"# " + name + "\n\n" +
		"The `" + role + "` agent" + hostNote + " bound to this context layer. Inherits the core posture\n" +
		"from the boot profile and core profile; it never loosens it.\n\n" +
		"## Responsibilities\n\n" +
		"- TODO: describe what this agent is responsible for.\n" +
		"- TODO: list what it may do unprompted and what needs a human gate.\n"
}

type AgentOptions struct {
	Host string
	Name string
	Role string
}

// AgentsDefaultNote is guidance for the `default` binding: selecting a role profile
// there is not the same as loading it, a distinction the key's name invites readers
// to miss. Written-only, like the CI activation note: a re-run that binds nothing
// stays terse.
const AgentsDefaultNote = "agents.default selects a role profile; it does not load it. If its instructions must apply before every task, fold them into the boot profile; otherwise keep the profile role-scoped and engage it through the relevant protocol."

// AgentResult is what AddAgent did, for the command to report. Each artifact is
// independently idempotent: a *Created/ManifestChanged of false means it was
// already there. Note is advisory text the caller surfaces verbatim (set when the
// `default` binding is written).
type AgentResult struct {
	Name            string
	Role            string
	HostID          string // "" for a host-agnostic resident agent (no --host)
	ProfilePath     string
	ProfileCreated  bool
	ManifestChanged bool
	Note            string
}

// coreProfileEntry is the core profile a new agent profile lists: the path of the one
// profile in the layer's profile set whose `id` is `core`, the one its `inherits: core`
// resolves to, or `<root>agents/core.md` when the set holds none or more than one. Each
// file is read through the command's verified read and must be valid UTF-8, so a file
// outside the repository, one in a `.leji/` role or one that is not UTF-8 is passed over
// the same way in every SDK. Both of the command's targets are judged before this runs,
// so nothing here may become a new way for it to fail: every read error reads as no
// profile, and the scan itself returns no error.
func coreProfileEntry(rootAbs, rootReal string, m *manifest.Manifest) string {
	read := func(rel string) (string, bool) {
		found, err := fsx.VerifiedTargetRead(rootReal, filepath.Join(rootReal, rel), "")
		if err != nil || found.Status != fsx.ReadRegular || !utf8.Valid(found.Bytes) {
			return "", false
		}
		return string(found.Bytes), true
	}
	var cores []string
	for _, p := range layer.ScanProfileSetWith(rootAbs, m, read) {
		if id, _ := p.Frontmatter["id"].(string); id == "core" {
			cores = append(cores, p.RelPath)
		}
	}
	if len(cores) == 1 {
		return cores[0]
	}
	return fsx.JoinUnderRoot(m.RootPath, "agents/core.md")
}

// AddAgent wires a named agent into an existing layer (the `leji agent` command):
// writes a starter profile and binds it in leji.json via an in-place text edit.
// Never overwrites an existing profile; re-running with the same args is a no-op.
func AddAgent(root string, m *manifest.Manifest, opts AgentOptions) (AgentResult, error) {
	rootAbs, err := fsx.Absolute(root)
	if err != nil {
		rootAbs = root
	}
	name := opts.Name
	role := opts.Role
	if role == "" {
		role = "reviewer"
	}
	if err := assertAgentToken("agent name", name); err != nil {
		return AgentResult{}, err
	}
	if err := assertAgentToken("agent role", role); err != nil {
		return AgentResult{}, err
	}
	// --host is optional: a host pins the profile to a specific external CLI; with
	// none, this is a host-agnostic resident agent any host can run. Either way we
	// never write a vendor file; those are migrated from an existing entrypoint,
	// never created.
	hostID := ""
	if opts.Host != "" {
		id := detect.ResolveHostId(opts.Host)
		var spec *detect.HostSpec
		if id != "" {
			spec = detect.SpecByID(id)
		}
		if spec == nil {
			return AgentResult{}, fmt.Errorf("unknown host %q; known: %s", opts.Host, strings.Join(hostIDs(), ", "))
		}
		hostID = spec.ID
	}

	base := manifest.EffectiveAgentProfilesPath(m)
	if !strings.HasSuffix(base, "/") {
		base += "/"
	}
	profileRel := base + name + ".md"
	rootReal := fsx.GuardRoot(rootAbs)
	profileAbs := filepath.Join(rootReal, profileRel)

	// Both halves of this command are judged BEFORE either is written: binding an agent
	// means a profile file and a manifest edit, and a run that can only do one of them
	// must do neither. The manifest is read through the verified read (its bytes are
	// spliced and written straight back), so a target that cannot be verified as a
	// regular file inside the repository refuses the whole command with nothing
	// written. Absent refuses too: this command edits a manifest, it never creates one.
	manifestAbs := filepath.Join(rootReal, "leji.json")
	manifestRead, err := fsx.VerifiedTargetRead(rootReal, manifestAbs, "")
	if err != nil {
		return AgentResult{}, err
	}
	if manifestRead.Status != fsx.ReadRegular {
		return AgentResult{}, escapeRefusal("leji.json")
	}
	original := string(manifestRead.Bytes)
	text, _, err := manifest.BindAgentInManifestText(original, name, profileRel)
	if err != nil {
		return AgentResult{}, err
	}
	manifestChanged := text != original

	// The profile half is judged next, still before either write: a pathname check
	// follows symlinks, so a dangling link at the profile name reads as absent and the
	// write lands at the link's destination. Only absent is written; a verified regular
	// file is the never-overwrite skip this command has always made; anything else
	// standing there refuses the whole command with nothing written.
	profileRead, err := fsx.VerifiedTargetRead(rootReal, profileAbs, "")
	if err != nil {
		return AgentResult{}, err
	}
	if profileRead.Status == fsx.ReadRefused {
		return AgentResult{}, escapeRefusal(profileRel)
	}
	profileCreated := profileRead.Status == fsx.ReadAbsent

	if profileCreated {
		profile := []byte(BuildAgentProfile(name, role, hostID, m.BootProfilePath, coreProfileEntry(rootAbs, rootReal, m)))
		verdict, werr := fsx.WriteFileGuarded(rootReal, profileAbs, "", profile, fsx.WriteOptions{})
		if err := guardedOrRefuse(profileRel, verdict, werr); err != nil {
			return AgentResult{}, err
		}
	}
	if manifestChanged {
		verdict, werr := fsx.WriteFileGuarded(rootReal, manifestAbs, "", []byte(text), fsx.WriteOptions{})
		if err := guardedOrRefuse("leji.json", verdict, werr); err != nil {
			return AgentResult{}, err
		}
	}

	r := AgentResult{
		Name:            name,
		Role:            role,
		HostID:          hostID,
		ProfilePath:     profileRel,
		ProfileCreated:  profileCreated,
		ManifestChanged: manifestChanged,
	}
	if name == "default" && manifestChanged {
		r.Note = AgentsDefaultNote
	}
	return r, nil
}

// assertCleanWorkingTree refuses a dirty working tree: the "git restore cleanly
// undoes Leji's writes" safety net only holds if the tree started clean. A non-git
// directory has no such net and is allowed (bootstrapping before `git init`).
func assertCleanWorkingTree(root string) error {
	if clean, isRepo := git.WorkingTreeClean(root); isRepo && !clean {
		return errors.New("the working tree has uncommitted changes; commit or stash them first so this stays cleanly reversible (preview with --dry-run)")
	}
	return nil
}

// InitLayer bootstraps a context layer. Returns an error when leji.json exists.
// With DryRun, computes the write plan and touches nothing.
func InitLayer(opts Options) (Result, error) {
	// Flag values are checked before anything on disk is read, the way the CLI
	// parser rejects --mode/--level.
	if opts.Agent != "" {
		if _, err := assertAgentHost(opts.Agent); err != nil {
			return Result{}, err
		}
	}
	root, _ := fsx.Absolute(opts.Dir)
	if _, err := os.Stat(filepath.Join(root, "leji.json")); err == nil {
		return Result{}, errors.New("leji.json already exists here; init refuses to overwrite an existing layer")
	}
	if !opts.DryRun {
		if err := assertCleanWorkingTree(root); err != nil {
			return Result{}, err
		}
	}
	detected := detect.DetectHosts(detect.Options{Root: root})
	a, err := prompt(opts)
	if err != nil {
		return Result{}, err
	}
	a.categories = normalizeCategories(a.categories, a.mode)
	// The interactive root path (and every path derived from it) must stay a
	// relative, in-tree path before anything is written, so an answer like
	// "../../etc/" or an absolute path cannot escape the target directory.
	//
	// "." is the repository root itself, which the manifest schema's rootPath
	// pattern admits. It is a root to join names under, never a path that is
	// written: JoinUnderRoot puts nothing before a name under ".", so each derived
	// path is a fixed name at the top of the target and goes through the same
	// guarded writes as under any other root. So "." is admitted here, as a root,
	// while validateRelPath keeps refusing it as a write path.
	if a.rootPath != "." {
		if err := validateRelPath(fsx.StripSlash(a.rootPath)); err != nil {
			return Result{}, fmt.Errorf("context root %q is not a safe relative path: %w", a.rootPath, err)
		}
		// The manifest schema's relative-path pattern is ECMAScript, where "." matches
		// no line feed, carriage return, U+2028 or U+2029, so a root holding one fails
		// the schema and the reference's guard refuses it. validateRelPath tests the
		// pattern's four refusals by name and none of these, so they are tested here,
		// with the same refusal: a context layer written under such a root fails
		// validation.
		if strings.ContainsAny(a.rootPath, "\n\r\u2028\u2029") {
			return Result{}, fmt.Errorf("context root %q is not a safe relative path", a.rootPath)
		}
	}
	// The same place and the same exit as the path guard, and for the same reason: a
	// root that cannot be scaffolded correctly is refused before anything is written.
	if !indexCanNameRoot(a.rootPath) {
		quoted, _ := jsonenc.Marshal(a.rootPath)
		// jsonenc escapes U+0000 to U+001F and writes a byte that is not UTF-8 as U+FFFD.
		// U+007F and U+0080 to U+009F are terminal controls it leaves as they are, so they
		// take the same form text output writes.
		echoed := regexp.MustCompile(`[\x{7f}-\x{9f}]`).ReplaceAllStringFunc(string(quoted), func(c string) string {
			return fmt.Sprintf(`\u%04x`, []rune(c)[0])
		})
		return Result{}, fmt.Errorf("context root %s is not a path a leji-index entry can name: "+
			"an entry's path ends at a \"#\" that follows a space or a tab", echoed)
	}
	m, ord := buildManifest(a, nil)
	r := a.rootPath
	layout := a.effectiveLayout()
	manifestBytes := serializeManifest(ord)

	// Assemble the files init owns, in write order. leji.json comes first so the
	// overwrite guard is effective on a retry after an interrupted run.
	writes := []writeplan.PlannedWrite{{Rel: "leji.json", Content: string(manifestBytes)}}
	writes = append(writes, writeplan.PlannedWrite{Rel: m.BootProfilePath, Content: buildBootProfile(a)})
	// The portable discovery adapter: a pointer-only AGENTS.md so any host that
	// auto-loads it cold-starts into the boot profile. Default-on; --no-agents
	// skips it, and an existing file is never touched (it stays in wontModify).
	if !opts.NoAgents && !fsx.IsFile(filepath.Join(root, detect.PortableAdapter)) {
		bootRel := m.BootProfilePath
		redirect := redirectCalledFor(root, bootRel, planCreates(root, bootRel))
		writes = append(writes, writeplan.PlannedWrite{Rel: detect.PortableAdapter, Content: redirect})
	}
	for _, category := range a.categories {
		if category == "decisions" {
			continue
		}
		stub := categoryStubs[category]
		writes = append(writes, writeplan.PlannedWrite{
			Rel:     fsx.JoinUnderRoot(r, category+"/") + stub.file,
			Content: stubContent(stub.title, stub.summary, stub.body),
		})
	}
	if a.mode == "solo" {
		// Solo starters live in their category directories, so the existing
		// category index files govern them with no extra wiring.
		for _, s := range soloStarters {
			writes = append(writes, writeplan.PlannedWrite{Rel: fsx.JoinUnderRoot(r, s.category+"/") + s.file, Content: readTemplate(s.template)})
		}
	}
	writes = append(writes, writeplan.PlannedWrite{Rel: fsx.JoinUnderRoot(r, "decisions/") + "0001-adopt-leji.md", Content: buildFirstDecision(a)})
	// Write a stub index file per category so the manifest's `indexes` resolve to
	// real, populated content.
	for _, category := range a.categories {
		writes = append(writes, writeplan.PlannedWrite{Rel: layout.ContextDir + category + ".md", Content: categoryIndexFile(r, category)})
	}
	writes = append(writes, writeplan.PlannedWrite{Rel: layout.AgentsDir + "core.md", Content: buildCoreProfile(a)})
	writes = append(writes, writeplan.PlannedWrite{Rel: BriefPath, Content: buildBrief(a)})
	if a.level == "indexed" {
		// The changelog records the paths seeded; compute from the planned set
		// (everything except the changelog and the generated index). Dot-paths
		// (the transient `.leji/` brief) are excluded from the governed machine
		// surface, so they never seed the changelog.
		var seeded []string
		for _, w := range writes {
			if !hasDotSegment(w.Rel) {
				seeded = append(seeded, w.Rel)
			}
		}
		sort.Strings(seeded)
		writes = append(writes, writeplan.PlannedWrite{Rel: manifest.EffectiveChangelogPath(m), Content: buildChangelog(a, seeded)})
	}

	// Foreign entrypoint files Leji detects but will never modify.
	var wontModify []string
	for _, rel := range validate.KnownVendorFiles {
		if fsx.IsFile(filepath.Join(root, rel)) {
			wontModify = append(wontModify, rel)
		}
	}
	// The index is generated at every level, not only at `indexed`. `leji index
	// --check` is a CI gate for any layer, so a scaffold that omits the index hands
	// the adopter a red first run on the documented happy path. The changelog stays
	// gated: it is an `indexed` requirement, and seeding one at `core` over-scaffolds.
	indexRel := manifest.EffectiveIndexPath(m)
	planWrites := append(append([]writeplan.PlannedWrite{}, writes...),
		writeplan.PlannedWrite{Rel: indexRel, Content: ""})
	plan := planWithIndexTruth(writeplan.Build(root, planWrites, wontModify, nil), indexRel)

	if opts.DryRun {
		return Result{Written: []string{}, Manifest: m, Mode: a.mode, Plan: plan, DryRun: true, Detected: detected, Root: root}, nil
	}

	var written []string
	if err := os.MkdirAll(root, 0o755); err != nil {
		return Result{}, err
	}
	// The tracked-file preflight and the `.leji/` ignore run BEFORE any write at
	// all, so the private onboarding workspace can never land in git and a failed
	// preflight leaves the tree untouched.
	if err := assertLejiWorkspacePrivate(root); err != nil {
		return Result{}, err
	}
	if err := ensureLejiGitignored(root); err != nil {
		return Result{}, err
	}
	// leji.json is created exclusively (O_EXCL): this closes the check-then-write
	// race and refuses to follow a symlink at the final component, so a concurrent
	// init or a planted symlink cannot be overwritten or escaped. Every other file
	// goes through writeFileOnce so nothing is overwritten.
	if err := writeManifestExclusive(root, filepath.Join(root, "leji.json"), manifestBytes, "init"); err != nil {
		return Result{}, err
	}
	written = append(written, "leji.json")
	// The changelog is held back until the index generates cleanly. Seeding it off a
	// tree that cannot be indexed would leave a layer claiming `indexed` with a
	// changelog, no index, and a `leji.json` that blocks re-running `init`.
	changelogRel := ""
	if a.level == "indexed" {
		changelogRel = manifest.EffectiveChangelogPath(m)
	}
	var changelogWrite *writeplan.PlannedWrite
	for i, w := range writes[1:] {
		if changelogRel != "" && w.Rel == changelogRel {
			changelogWrite = &writes[1:][i]
			continue
		}
		if err := writeFileOnce(root, w.Rel, w.Content, &written); err != nil {
			return Result{}, err
		}
	}
	// The onboarding workspace is a `.leji/` role and now exists, so the tool ignores
	// its own tree from inside: the nested counterpart to the root `.gitignore` line
	// above, and the one that covers a layer whose root file never received it.
	if err := ensureLejiIgnoreOrRefuse(root, opts.IgnoreContext); err != nil {
		return Result{}, err
	}

	// The whole of the `leji index` rule, not half of it: WriteIndex reports a hard
	// generation failure in Result.Findings with a nil error, so checking only the
	// error return would miss it. On failure the file is not claimed, the dependent
	// changelog is not seeded, and the findings travel out for the caller to report.
	idx, err := indexgen.WriteIndex(root, m)
	if err != nil {
		return Result{}, err
	}
	if !findings.HasErrors(idx.Findings) {
		written = append(written, indexRel)
		if changelogWrite != nil {
			if err := writeFileOnce(root, changelogWrite.Rel, changelogWrite.Content, &written); err != nil {
				return Result{}, err
			}
		}
	}

	sort.Strings(written)
	return Result{Written: written, Findings: idx.Findings, Manifest: m, Mode: a.mode, Plan: plan, DryRun: false, Detected: detected, Root: root}, nil
}

// EnteringTheLayer is the post-init guidance printed by the CLI. The team copy
// is unchanged from pre-mode releases; solo swaps one sentence to name the
// interview.
func EnteringTheLayer(m *manifest.Manifest, mode string) string {
	brief := BriefPath
	var how []string
	if mode == "solo" {
		how = []string{
			"The brief teaches the agent the Leji spec and points it at this repo: it reads your",
			"code, interviews you for identity and writing style (answer in text or drop files),",
			"and fills in real context. Prefer to do it yourself?",
		}
	} else {
		how = []string{
			"The brief teaches the agent the Leji spec and points it at this repo: it reads your",
			"code, asks what it cannot infer, and fills in real context. Prefer to do it yourself?",
		}
	}
	lines := []string{
		"",
		"The scaffold is in place, but the content is still placeholder. Hand it to your agent",
		"to populate from your actual repository:",
		"",
		"   claude \"Read ./" + brief + " and follow it.\"",
		"   codex \"Read ./" + brief + " and follow it.\"",
		"",
	}
	lines = append(lines, how...)
	lines = append(lines,
		"Edit the seeded documents directly. Either way, check progress with:",
		"",
		"   leji validate --content   # placeholder / thin-content warnings",
		"   leji conformance          # the level reached and what is next",
	)
	return strings.Join(lines, "\n")
}

// promptHostIDs are the CLI hosts that accept an inline prompt argument, so Leji
// can launch the handoff (`claude "..."`, `codex "..."`). Directory-style IDE hosts
// (Cursor, Windsurf) and unverified prompt syntaxes (Gemini) are left out; when only
// those are present the offer is skipped and the printed instructions stand.
var promptHostIDs = []string{"claude-code", "codex"}

type promptHost struct {
	id   string
	bin  string
	name string
}

// LaunchResult is the outcome of spawning an agent: Started=false means it never
// started; a non-nil Err with Started=true means it ran but did not finish cleanly.
type LaunchResult struct {
	Started bool
	Err     error
	// Stdout is the child's captured standard output, set only for a captured run
	// (RunOptions.Capture); empty otherwise.
	Stdout string
}

// RunOptions bounds one child run. Quiet suppresses child output (the MCP presence
// check); Capture reads stdout back instead (bounded by TimeoutMs and MaxBytes,
// with stdin closed and stderr discarded), which is what the preflight version probe
// needs; Env, when non-nil, REPLACES the environment entirely (nothing of this
// process's is inherited), which is how the probe stays sanitized.
type RunOptions struct {
	Quiet     bool
	Capture   bool
	TimeoutMs int
	MaxBytes  int
	Env       map[string]string
}

// HandoffIO is injectable I/O for the handoff offer, so the interactive flow is
// deterministically testable. DefaultHandoffIO is the production wiring.
type HandoffIO struct {
	// ReadLine prompts and returns one trimmed line; "" means nothing was typed: an
	// empty line, or the end of input. An offer declines on it.
	ReadLine func(question, fallback string) string
	// Launch runs the chosen agent with the prompt from cwd; cwd anchors the agent
	// at the layer root so a relative prompt path resolves (matters for
	// `leji start --root <dir>`). An empty cwd uses the current directory. Host
	// flags (from `leji start -- <flags>`) go before the prompt argument.
	Launch func(bin, promptArg, cwd string, hostArgs []string) LaunchResult
	// Run runs a host subcommand (the MCP presence check / register) or a bounded
	// probe from cwd, per RunOptions.
	Run func(bin string, args []string, cwd string, opts RunOptions) LaunchResult
	// PrintLine prints a line that carries text from the repository or from git, by
	// the caller's rule. Without one the line is printed as it is. The launch always
	// receives the prompt and the arguments unchanged.
	PrintLine func(out io.Writer, line string)
}

// DefaultHandoffIO wires a one-shot stdin line reader and a stdio-inherit spawn.
func DefaultHandoffIO(in io.Reader, out io.Writer) *HandoffIO {
	reader := bufio.NewReader(in)
	return &HandoffIO{
		ReadLine: func(question, fallback string) string {
			showQuestion(out, question+" ["+fallback+"]: ")
			line, err := reader.ReadString('\n')
			if err != nil && line == "" {
				return ""
			}
			return strings.TrimSpace(line)
		},
		Launch: func(bin, promptArg, cwd string, hostArgs []string) LaunchResult {
			// cwd anchors the agent at the layer root so a relative prompt path
			// resolves. Host flags (from `leji start -- <flags>`) go before the
			// prompt argument.
			args := append(append([]string{}, hostArgs...), promptArg)
			cmd := exec.Command(bin, args...)
			cmd.Dir = cwd
			cmd.Stdin = os.Stdin
			cmd.Stdout = os.Stdout
			cmd.Stderr = os.Stderr
			err := cmd.Run()
			if err == nil {
				return LaunchResult{Started: true}
			}
			// An ExitError means the process started but exited non-zero or was
			// signalled; anything else (e.g. exec.Error) means it never started.
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				return LaunchResult{Started: true, Err: err}
			}
			return LaunchResult{Started: false, Err: err}
		},
		Run: func(bin string, args []string, cwd string, opts RunOptions) LaunchResult {
			if opts.Capture {
				return captureRun(bin, args, cwd, opts, probeWaitDelay)
			}
			cmd := exec.Command(bin, args...)
			cmd.Dir = cwd
			if !opts.Quiet {
				cmd.Stdin = os.Stdin
				cmd.Stdout = os.Stdout
				cmd.Stderr = os.Stderr
			}
			err := cmd.Run()
			if err == nil {
				return LaunchResult{Started: true}
			}
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				return LaunchResult{Started: true, Err: err}
			}
			return LaunchResult{Started: false, Err: err}
		},
	}
}

// captureRun is the bounded probe: stdin closed so nothing can prompt, stderr
// discarded, output and wall time bounded. Exceeding either bound comes back as a
// failed run, which every caller treats as a failed probe.
//
// The result is the direct child's own exit. Once the child has exited on its own, the
// run reads on for at most grace, never past the deadline, and then closes its end of
// the pipe, whatever still holds the other end.
//
// What ending this run reaches. At the deadline or the cap the direct child is ended
// with SIGKILL, the context's kill, and nothing else: the child is started in this
// process's group, not one of its own, and the kill names it alone, so a process it
// started keeps running, where the Python CLI on POSIX ends the probe's process group. A
// process still holding the pipe after the child has exited on its own is never
// signalled, in any of the three CLIs: the run reads on for probeWaitDelay, closes its
// end, and returns the child's own exit.
func captureRun(bin string, args []string, cwd string, opts RunOptions, grace time.Duration) LaunchResult {
	ctx := context.Background()
	var cancel context.CancelFunc
	if opts.TimeoutMs > 0 {
		ctx, cancel = context.WithTimeout(ctx, time.Duration(opts.TimeoutMs)*time.Millisecond)
	} else {
		// Cancellable even without a deadline, because the output cap ends the run too.
		ctx, cancel = context.WithCancel(ctx)
	}
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = cwd
	cmd.Stdin = nil
	cmd.Stderr = nil
	// The environment is REPLACED, never extended: a non-nil Env is the child's whole
	// environment, so nothing of this process's reaches the probe. Built from an empty
	// slice and sorted, so the same options always produce the same environment.
	env := make([]string, 0, len(opts.Env))
	for k, v := range opts.Env {
		env = append(env, k+"="+v)
	}
	sort.Strings(env)
	cmd.Env = env
	// A pipe of the run's own, its write end an *os.File, so os/exec starts no copying
	// goroutine and Wait returns at the direct child's exit, not when the pipe closes.
	pr, pw, err := os.Pipe()
	if err != nil {
		return LaunchResult{Started: false, Err: err}
	}
	cmd.Stdout = pw
	if err := cmd.Start(); err != nil {
		pr.Close()
		pw.Close()
		return LaunchResult{Started: false, Err: err}
	}
	// Only the child, and what it starts, hold the write end now.
	pw.Close()
	var buf bytes.Buffer
	capped := &cappedWriter{buf: &buf, limit: opts.MaxBytes, stop: cancel}
	var sink io.Writer = &buf
	if opts.MaxBytes > 0 {
		sink = capped
	}
	copied := make(chan struct{})
	go func() {
		_, _ = io.Copy(sink, pr)
		close(copied)
	}()
	err = cmd.Wait()
	// A context still live means the child ended on its own: read on until the pipe
	// closes, the grace ends, or the deadline or the cap ends the context. A context
	// already done means a bound ended the child, and no grace follows a bound.
	if ctx.Err() == nil {
		timer := time.NewTimer(grace)
		select {
		case <-copied:
		case <-timer.C:
		case <-ctx.Done():
		}
		timer.Stop()
	}
	// Closing the read end is what stops the copy; the buffer and the cap's record are
	// read only after it has stopped.
	pr.Close()
	<-copied
	// The cap is checked first: over it the child was killed, so whatever Wait reports
	// afterwards (a signal) describes the kill, not the program.
	if capped.overflowed {
		return LaunchResult{Started: true, Err: errProbeCapped, Stdout: buf.String()}
	}
	// A nil error is the child's own exit 0, which is the result even when the deadline
	// passed during the grace.
	if err == nil {
		return LaunchResult{Started: true, Stdout: buf.String()}
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return LaunchResult{Started: true, Err: err, Stdout: buf.String()}
	}
	return LaunchResult{Started: false, Err: err}
}

// errProbeCapped is what a run that produced more than the cap comes back as.
var errProbeCapped = errors.New("probe output exceeded the cap")

// probeWaitDelay is how long a captured run reads on after the direct child has exited
// on its own, for bytes a process the child started is still writing. A run whose pipe
// has already closed returns at once and never waits on it.
const probeWaitDelay = 500 * time.Millisecond

// cappedWriter fails the write once the child has produced more than limit bytes, so
// a probe pointed at a program that streams forever cannot fill memory.
type cappedWriter struct {
	buf   *bytes.Buffer
	limit int
	// stop cancels the run's context, which kills the child. A writer that only
	// refused the write would leave a chatty child blocked on a full pipe until the
	// timeout expired, so the cap would bound memory but not time.
	stop context.CancelFunc
	// overflowed records that the cap was reached, so the caller reports the cap
	// rather than whatever error the kill produced.
	overflowed bool
}

func (w *cappedWriter) Write(p []byte) (int, error) {
	// Exactly `limit` bytes is not overflow: the cap is the most that may be held.
	if w.buf.Len()+len(p) > w.limit {
		w.overflowed = true
		if w.stop != nil {
			w.stop()
		}
		return 0, errProbeCapped
	}
	return w.buf.Write(p)
}

// BootProfileReady reports whether the manifest's boot profile is a safe relative
// path that actually exists: the one condition `leji start` refuses to run under,
// checked before anything is reported or launched.
func BootProfileReady(root string, m *manifest.Manifest) bool {
	rootAbs, err := fsx.Absolute(root)
	if err != nil {
		rootAbs = root
	}
	return validateRelPath(m.BootProfilePath) == nil && fsx.IsFile(filepath.Join(rootAbs, m.BootProfilePath))
}

// StartHost is the host `leji start` targets, resolved before the preflight runs so
// the report can name it before the launch takes the terminal.
type StartHost struct {
	ID   string
	Bin  string
	Name string
}

func (h *StartHost) internal() *promptHost {
	if h == nil {
		return nil
	}
	return &promptHost{id: h.ID, bin: h.Bin, name: h.Name}
}

func exported(h *promptHost) *StartHost {
	if h == nil {
		return nil
	}
	return &StartHost{ID: h.id, Bin: h.bin, Name: h.name}
}

// ResolveStartHost decides which host `leji start` targets: --agent forces one, a
// single detected prompt-capable host is it, and several ask (interactive only).
// Split out of EnterLayer so the preflight can report on the host this run has
// actually selected. Errors on an unknown or non-launchable --agent, as before.
func ResolveStartHost(detected []detect.DetectedHost, agent string, interactive bool, hio *HandoffIO, out io.Writer) (*StartHost, error) {
	if agent != "" {
		h, err := assertAgentHost(agent)
		if err != nil {
			return nil, err
		}
		return exported(h), nil
	}
	hosts := promptCapableHosts(detected)
	if len(hosts) == 1 {
		return exported(&hosts[0]), nil
	}
	if len(hosts) > 1 && interactive {
		return exported(pickFromMultiple(hosts, hio, out)), nil
	}
	return nil, nil
}

// StartHosts is the detected hosts `leji start` could launch, ranked: what the
// preflight names when several are present and none was picked.
func StartHosts(detected []detect.DetectedHost) []StartHost {
	hosts := promptCapableHosts(detected)
	out := make([]StartHost, 0, len(hosts))
	for i := range hosts {
		out = append(out, *exported(&hosts[i]))
	}
	return out
}

// promptCapableHosts returns the detected on-PATH hosts launchable with an inline
// prompt, ranked (detected is already strongest-first).
func promptCapableHosts(detected []detect.DetectedHost) []promptHost {
	var out []promptHost
	for _, h := range detected {
		if !h.OnPath || !contains(promptHostIDs, h.ID) {
			continue
		}
		if spec := detect.SpecByID(h.ID); spec != nil {
			out = append(out, promptHost{id: h.ID, bin: spec.Bins[0], name: spec.Name})
		}
	}
	return out
}

// resolvePromptHost returns the launchable host an --agent value names (id or
// alias), or nil when it names none. Detection state is irrelevant: the value is
// either a host Leji can launch or it is not.
func resolvePromptHost(agent string) *promptHost {
	id := detect.ResolveHostId(agent)
	if id == "" || !contains(promptHostIDs, id) {
		return nil
	}
	spec := detect.SpecByID(id)
	if spec == nil {
		return nil
	}
	return &promptHost{id: spec.ID, bin: spec.Bins[0], name: spec.Name}
}

// assertAgentHost rejects an --agent value naming no launchable host, the way
// --mode and --level reject unknown values: the accepted set is named and the
// command fails. Silently accepting it made `--agent nosuchhost` behave as if the
// flag were never passed.
func assertAgentHost(agent string) (*promptHost, error) {
	host := resolvePromptHost(agent)
	if host == nil {
		return nil, fmt.Errorf("--agent must be a launchable host (%s); got %q", strings.Join(promptHostIDs, ", "), agent)
	}
	return host, nil
}

// pickFromMultiple asks which of several detected hosts to launch (numbered), or
// none. Requires an explicit in-range number; empty/n/junk/out-of-range all skip,
// so we never launch an agent the user did not pick.
func pickFromMultiple(hosts []promptHost, hio *HandoffIO, out io.Writer) *promptHost {
	io.WriteString(out, "\nDetected coding agents on your PATH:\n")
	for i, h := range hosts {
		fmt.Fprintf(out, "   %d) %s\n", i+1, h.name)
	}
	a := strings.ToLower(hio.ReadLine("Which agent? (number, or Enter to skip)", "skip"))
	if a == "" || a == "n" || a == "no" {
		return nil
	}
	if n, err := strconv.Atoi(a); err == nil && n >= 1 && n <= len(hosts) {
		return &hosts[n-1]
	}
	return nil
}

// chooseHost asks which detected host to hand off to: a single host confirms
// [y/N]; several are numbered via pickFromMultiple.
func chooseHost(hosts []promptHost, promptArg string, hio *HandoffIO, out io.Writer) *promptHost {
	if len(hosts) == 1 {
		h := hosts[0]
		a := strings.ToLower(hio.ReadLine("Hand the scaffold to "+h.name+" now ("+h.bin+" \""+promptArg+"\")?", "y/N"))
		// Launching an agent is a side effect, so it takes a typed yes: an empty line
		// and the end of input both decline, as they do in the numbered menu.
		if a == "y" || a == "yes" {
			return &h
		}
		return nil
	}
	return pickFromMultiple(hosts, hio, out)
}

// launchHost launches a chosen host from cwd. Returns true only on a clean exit;
// a spawn failure or non-zero/signalled exit returns false (caller falls back).
// windowsQuote writes PowerShell's backtick before each $, backtick and typographic
// double quote, and doubles each double quote.
var windowsQuote = strings.NewReplacer("$", "`$", "`", "``", "“", "`“", "”", "`”", "„", "`„", `"`, `""`)

// readBackslash reports whether the backslash at byte i of value is one a shell reads:
// before another, before a single quote, before a control character, or at the end.
func readBackslash(value string, i int) bool {
	if i+1 == len(value) {
		return true
	}
	next, _ := utf8.DecodeRuneInString(value[i+1:])
	return next == '\\' || next == '\'' || next <= 0x1f || (next >= 0x7f && next <= 0x9f)
}

// quoteArgument writes one word of a printed command as one argument for the
// platform's shell. Letters, digits and _ - . / : + = are printed as they are, unless
// the word begins with = or, on Windows, begins with - and holds a period. Any other
// word is in double quotes while nothing in it is read inside them. On Windows,
// PowerShell's backtick goes before each $, backtick and typographic double quote, and
// each double quote is doubled; elsewhere a word holding a double quote, $, a
// backtick, ! or a backslash a shell reads is single-quoted instead, with each such
// backslash written outside the quotes.
func quoteArgument(value string, windows bool) string {
	typed := value != "" && !strings.HasPrefix(value, "=") &&
		!(windows && strings.HasPrefix(value, "-") && strings.Contains(value, "."))
	for i := 0; i < len(value) && typed; i++ {
		c := value[i]
		typed = c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte("_./:+=-", c) >= 0
	}
	if typed {
		return value
	}
	if windows {
		return `"` + windowsQuote.Replace(value) + `"`
	}
	single := strings.ContainsAny(value, "\"$`!")
	for i := 0; i < len(value) && !single; i++ {
		single = value[i] == '\\' && readBackslash(value, i)
	}
	if !single {
		return `"` + value + `"`
	}
	var b strings.Builder
	b.WriteByte('\'')
	for i := 0; i < len(value); i++ {
		switch {
		case value[i] == '\'':
			b.WriteString(`'\''`)
		case value[i] == '\\' && readBackslash(value, i):
			b.WriteString(`'\\'`)
		default:
			b.WriteByte(value[i])
		}
	}
	b.WriteByte('\'')
	return b.String()
}

// hostCommand is `<bin> <args…> <prompt>` as a person would paste it: each argument and
// the prompt quoted for the shell of the platform this runs on.
func hostCommand(bin, promptArg string, hostArgs []string) string {
	words := []string{bin}
	for _, w := range append(append([]string{}, hostArgs...), promptArg) {
		words = append(words, quoteArgument(w, runtime.GOOS == "windows"))
	}
	return strings.Join(words, " ")
}

func launchHost(host promptHost, promptArg string, hio *HandoffIO, cwd string, out io.Writer, hostArgs []string) bool {
	line := "Starting " + host.name + ": " + hostCommand(host.bin, promptArg, hostArgs)
	fmt.Fprintln(out)
	if hio.PrintLine != nil {
		hio.PrintLine(out, line)
	} else {
		fmt.Fprintln(out, line)
	}
	fmt.Fprintln(out)
	res := hio.Launch(host.bin, promptArg, cwd, hostArgs)
	if !res.Started {
		fmt.Fprintf(os.Stderr, "\nleji: could not start %s (%v).\n", host.bin, res.Err)
		return false
	}
	// Started but exited non-zero or was killed (e.g. Ctrl-C): did not finish
	// cleanly, so fall back to the printed instructions.
	return res.Err == nil
}

// McpOfferOutcome tells HandoffOffer how to proceed after the MCP offer resolved
// its target host: follow its own flow ("default" or the zero value), launch the
// host the user already picked there ("launch"), or suppress the handoff entirely
// ("skip", the user declined the pick).
type McpOfferOutcome struct {
	next string      // "", "default", "launch", or "skip"
	host *promptHost // the picked host when next == "launch"
}

// HandoffOffer offers to hand the scaffold to a detected agent and launch it.
// Interactive only (never fires non-interactively, so scripted/CI output and
// cross-SDK parity are unchanged). Returns true when an agent launched and finished
// cleanly, false to fall back to the printed instructions.
func HandoffOffer(m *manifest.Manifest, detected []detect.DetectedHost, interactive bool, hio *HandoffIO, out io.Writer, agent, cwd string, mcp McpOfferOutcome) (bool, error) {
	if !interactive {
		return false, nil
	}
	promptArg := "Read ./" + BriefPath + " and follow it."
	// --agent forces a specific launchable host (skipping the prompt); otherwise the
	// detected hosts drive the offer. The interactive gate above keeps this off the
	// scripted/CI path, so cross-SDK parity is unchanged.
	var chosen *promptHost
	switch {
	case agent != "":
		host, err := assertAgentHost(agent)
		if err != nil {
			return false, err
		}
		chosen = host
	case mcp.next == "skip":
		// The user declined the host pick during the MCP offer; don't re-ask.
		return false, nil
	case mcp.next == "launch":
		// The pick already happened during the MCP offer; launch the same host, so
		// the registered MCP server and the launched agent never diverge.
		chosen = mcp.host
	default:
		hosts := promptCapableHosts(detected)
		if len(hosts) == 0 {
			return false, nil
		}
		chosen = chooseHost(hosts, promptArg, hio, out)
	}
	if chosen == nil {
		return false, nil
	}
	// Anchor the launch at the layer root so the brief's relative path resolves
	// under `leji init/adopt --dir <x>` run from elsewhere.
	return launchHost(*chosen, promptArg, hio, cwd, out, nil), nil
}

// McpOfferOptions configures OfferMcpInstall, the pre-handoff MCP registration offer.
type McpOfferOptions struct {
	// Root is the absolute layer root: the cwd for the check/register, so a
	// project-scoped write (Claude's `.mcp.json`) lands in this repository.
	Root        string
	Detected    []detect.DetectedHost
	Interactive bool
	// Agent forces a specific launchable host (claude-code/codex); empty means detect.
	Agent string
}

// OfferMcpInstall offers, before the init/adopt handoff launches an agent, to register
// the local Leji MCP server for the launchable host, so the launched session gains
// native spec + validation tools. Interactive only, and skipped when the server is
// already registered (a quiet presence check), so it never nags or fires in scripts/CI.
// With several hosts detected the pick happens ONCE, here, and the returned outcome
// carries it into HandoffOffer, so the registered MCP server and the launched agent
// never diverge. Never returns an error: a failed check or register falls back to a
// printed manual command.
func OfferMcpInstall(opts McpOfferOptions, hio *HandoffIO, out io.Writer) McpOfferOutcome {
	def := McpOfferOutcome{next: "default"}
	if !opts.Interactive {
		return def
	}
	// Resolve the one host this session targets: --agent forces it, a single
	// detected host is it, several ask (numbered, same as the handoff pick).
	var target *promptHost
	picked := false
	if opts.Agent != "" {
		target = resolvePromptHost(opts.Agent)
		// An unknown --agent stays default: HandoffOffer raises the proper error.
		if target == nil {
			return def
		}
	} else {
		hosts := promptCapableHosts(opts.Detected)
		if len(hosts) == 0 {
			return def
		}
		if len(hosts) == 1 {
			target = &hosts[0]
		} else {
			target = pickFromMultiple(hosts, hio, out)
			if target == nil {
				return McpOfferOutcome{next: "skip"}
			}
			picked = true
		}
	}
	outcome := def
	if picked {
		outcome = McpOfferOutcome{next: "launch", host: target}
	}
	spec := detect.SpecByID(target.id)
	if spec == nil || len(spec.McpAdd) == 0 {
		return outcome
	}
	// A handoff-only IO (nil Run) can't run the check/register; skip rather than
	// panic (this function never surfaces an error). Production always wires Run.
	if hio.Run == nil {
		return outcome
	}
	// Skip the offer when already registered (clean exit), so re-running init/adopt
	// never re-nags, but say so: a silent skip is indistinguishable from the offer
	// being broken. A failed check (e.g. an older host CLI) falls through to the offer.
	if len(spec.McpCheck) > 0 {
		chk := hio.Run(target.bin, spec.McpCheck, opts.Root, RunOptions{Quiet: true})
		if chk.Started && chk.Err == nil {
			fmt.Fprintf(out, "Leji MCP server already registered for %s; skipping the install offer.\n", target.name)
			return outcome
		}
	}
	scopeNote := " (writes .mcp.json here; commit it to share with your team)"
	if target.id == "codex" {
		scopeNote = " (writes ~/.codex config, user-level)"
	}
	answer := strings.ToLower(hio.ReadLine("Register the Leji MCP server for "+target.name+" so the agent can retrieve the spec and validate natively?"+scopeNote, "y/N"))
	// The register writes host configuration, so it takes a typed yes.
	if !(answer == "y" || answer == "yes") {
		return outcome
	}
	res := hio.Run(target.bin, spec.McpAdd, opts.Root, RunOptions{})
	if !res.Started {
		fmt.Fprintf(os.Stderr, "\nleji: could not run %s (%v); register it manually:\n   %s %s\n", target.bin, res.Err, target.bin, strings.Join(spec.McpAdd, " "))
		return outcome
	}
	if res.Err == nil {
		fmt.Fprintf(out, "Registered the Leji MCP server for %s.\n", target.name)
	} else {
		fmt.Fprintf(out, "%s did not register cleanly; it may already be present, or add it manually:\n   %s %s\n", target.bin, target.bin, strings.Join(spec.McpAdd, " "))
	}
	return outcome
}

// StartOutcome is the result of EnterLayer: an agent launched cleanly, fell back
// to the printed commands, or the boot profile is missing/invalid.
type StartOutcome string

const (
	StartLaunched    StartOutcome = "launched"
	StartFallback    StartOutcome = "fallback"
	StartBootMissing StartOutcome = "boot-missing"
)

// StartOptions configures EnterLayer (the `leji start` command).
type StartOptions struct {
	Root     string
	Manifest *manifest.Manifest
	Detected []detect.DetectedHost
	// Agent forces a specific launchable host (claude-code/codex); empty means detect.
	Agent string
	// Interactive is a real TTY and not --yes; required to launch an interactive agent.
	Interactive bool
	// HostArgs are extra arguments passed verbatim to the launched host binary,
	// before the prompt (from `leji start -- <flags>`, e.g. Claude Code's --chrome).
	HostArgs []string
	// Host is the host the caller already resolved, so the preflight report can name
	// it before the launch takes the terminal. It is used only when HostResolved is
	// true; otherwise EnterLayer resolves one itself, as before. A nil Host with
	// HostResolved true is an explicit "no host", which falls back to the printed
	// commands.
	Host         *StartHost
	HostResolved bool
}

// bootPrompt is the prompt `leji start` hands the agent: point it at the boot profile.
func bootPrompt(bootRel string) string {
	return "Read ./" + bootRel + ", follow it, and tell me when you're ready."
}

// EnterLayer boots a coding agent into an existing layer, pointed at the boot
// profile, launched from the layer root so the relative boot path resolves.
// Returns StartLaunched on a clean run, StartFallback when there is nothing to
// launch, or StartBootMissing when the boot path is unsafe or absent. A non-nil
// error means an unknown/non-launchable Agent (usage error → exit 2).
func EnterLayer(opts StartOptions, hio *HandoffIO, out io.Writer) (StartOutcome, error) {
	root, err := fsx.Absolute(opts.Root)
	if err != nil {
		root = opts.Root
	}
	if !BootProfileReady(root, opts.Manifest) {
		return StartBootMissing, nil
	}
	promptArg := bootPrompt(opts.Manifest.BootProfilePath)

	// A caller that already resolved the host (the preflight names it before the
	// launch) passes it in; otherwise it is resolved here, as before.
	var host *promptHost
	if opts.HostResolved {
		host = opts.Host.internal()
	} else {
		h, err := ResolveStartHost(opts.Detected, opts.Agent, opts.Interactive, hio, out)
		if err != nil {
			return StartFallback, err
		}
		host = h.internal()
	}

	if host == nil || !opts.Interactive {
		return StartFallback, nil
	}
	if launchHost(*host, promptArg, hio, root, out, opts.HostArgs) {
		return StartLaunched, nil
	}
	return StartFallback, nil
}

// EnteringViaBoot is printed when `leji start` launches nothing: the copy-paste
// commands to enter the layer via the boot profile.
func EnteringViaBoot(m *manifest.Manifest, hostArgs []string) string {
	promptArg := bootPrompt(m.BootProfilePath)
	// Host flags the user asked for (leji start -- <flags>) stay in the printed
	// commands, so the copy-paste path launches what the direct path would have.
	lines := []string{
		"",
		"No coding agent was launched. To enter this context layer, run one of:",
		"",
		"   " + hostCommand("claude", promptArg, hostArgs),
		"   " + hostCommand("codex", promptArg, hostArgs),
		"",
		"Each points the agent at the boot profile, which loads the team context before any work.",
	}
	return strings.Join(lines, "\n")
}

var docsCandidates = []string{"docs/", "doc/", "documentation/"}

// pickDocsRoot chooses the docs root from a set of directory names, as a pure
// function of it. Exact spelling first, then the lowest remaining name. Both
// halves are needed: a case-sensitive filesystem may hold several variants at
// once, and directory-entry order is not guaranteed, so taking the first match
// found would make the recorded rootPath depend on the order a read happened to
// return. Kept separate from the filesystem so the ordering rule is testable
// against an injected set. Returns "" when nothing matches.
func pickDocsRoot(dirNames []string) string {
	for _, candidate := range docsCandidates {
		want := fsx.StripSlash(candidate)
		var matches []string
		for _, n := range dirNames {
			// ToLower, not EqualFold: EqualFold folds long-s onto ASCII "s" and
			// would match names the other SDKs reject.
			if strings.ToLower(n) == strings.ToLower(want) {
				matches = append(matches, n)
			}
		}
		if len(matches) == 0 {
			continue
		}
		sort.Strings(matches)
		hit := matches[0]
		for _, n := range matches {
			if n == want {
				hit = n
				break
			}
		}
		return hit + "/"
	}
	return ""
}

// detectDocsRoot reports the existing docs directory named as it is on disk, or
// "" when there is none. Matching is case-insensitive and the answer is the real
// entry, which are two halves of one defect: testing IsDir(root/"docs") succeeds
// on a case-insensitive filesystem when the directory is actually "Docs", and
// returning the candidate rather than the entry then recorded a rootPath that
// does not match disk. Directoryness is tested through IsDir, which follows
// symlinks, because a documentation root is allowed to be a directory symlink.
func detectDocsRoot(root string) string {
	entries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	var dirs []string
	for _, e := range entries {
		if fsx.IsDir(filepath.Join(root, e.Name())) {
			dirs = append(dirs, e.Name())
		}
	}
	return pickDocsRoot(dirs)
}

// AdoptOptions configures adoptLayer: bringing Leji into an existing repository.
type AdoptOptions struct {
	Dir    string
	Yes    bool
	DryRun bool
	// WireAdapters converts present vendor entrypoints to redirects (consented
	// overwrite). Also accepted on a repository that already has a layer, where it
	// wires only.
	WireAdapters bool
	Agent        string
	Name         string
	// Mode is the working mode: "solo" scaffolds the identity and writing-style
	// starters. Flag-only for adopt (adopt never reads stdin); empty means "team".
	Mode string
	// NoAgents skips generating the portable `AGENTS.md` pointer (written by
	// default when absent; an existing file keeps the migrate/--wire-adapters flow).
	NoAgents bool
	// IgnoreContext is the invocation's notice state for the self-managed
	// `.leji/.gitignore`, which this command ensures when it creates the onboarding
	// workspace. Nil means a context local to this call.
	IgnoreContext *lejiignore.Context
}

// AdoptResult is the init result plus what adoption found and did.
type AdoptResult struct {
	Result
	DetectedRoot string
	// Migrated lists vendor files whose content was migrated into the layer.
	Migrated []string
	// Draft is true when a non-redirecting vendor file remains, so the layer is
	// not yet core-conformant.
	Draft bool
	// WiredOnly is true when the run wired adapters into a layer that already
	// existed (--wire-adapters on a repository with a leji.json) instead of
	// adopting a new one.
	WiredOnly bool
	// Wired lists the vendor entrypoints this run converted to redirects.
	Wired []string
	// Recorded lists the vendor entrypoints this run added to vendorAdapters in
	// leji.json (--wire-adapters on an existing context layer only).
	Recorded []string
	// GovernanceIndex is the index file of the governance category this run added to
	// leji.json (--wire-adapters on an existing context layer only).
	GovernanceIndex string
	// ArchivesOutsideLayer lists the archives this run relied on that no category in
	// leji.json selects, so they are outside the context layer (--wire-adapters on an
	// existing context layer only).
	ArchivesOutsideLayer []string
}

var mdExtRe = regexp.MustCompile(`(?i)\.md$`)

// importedSlug derives the imported-file slug: basename without .md, lowercased,
// non-alnum runs to '-', trimmed.
func importedSlug(rel string) string {
	base := filepath.Base(rel)
	base = mdExtRe.ReplaceAllString(base, "")
	base = strings.ToLower(base)
	base = nonAlnum.ReplaceAllString(base, "-")
	base = trimDash.ReplaceAllString(base, "")
	return base
}

// longestBacktickRun returns the longest run of consecutive backticks in content.
func longestBacktickRun(content string) int {
	longest, run := 0, 0
	for _, c := range content {
		if c == '`' {
			run++
			if run > longest {
				longest = run
			}
		} else {
			run = 0
		}
	}
	return longest
}

func migrationDoc(sourceRel, content string) string {
	summary := "Agent instructions migrated verbatim from " + sourceRel + "; refine into the right categories."
	// Fence the migrated content so raw HTML/Markdown is shown verbatim, never
	// rendered: the fenced migration cannot inject script into the Docsify preview.
	// The fence is one backtick longer than the longest run in the content.
	fenceLen := longestBacktickRun(content) + 1
	if fenceLen < 3 {
		fenceLen = 3
	}
	fence := strings.Repeat("`", fenceLen)
	return "---\nsummary: " + summary + "\n---\n\n# Imported agent instructions (" + sourceRel + ")\n\n" +
		"<!-- Migrated by `leji adopt` from " + sourceRel + ". Split this into domain/system/practice/governance " +
		"as appropriate; the original file is unchanged. -->\n\n" + fence + "\n" + strings.TrimSpace(content) + "\n" + fence + "\n"
}

func adoptExistingDecision(a answers, migrated []string) string {
	today := time.Now().UTC().Format("2006-01-02")
	return "---\n" +
		"id: adopt-existing-agent-context\n" +
		"title: Adopt existing agent instructions into the context layer\n" +
		"status: accepted\n" +
		"date: " + today + "\n" +
		"deciders:\n" +
		"  - " + yamlScalar(a.ownerName) + "\n" +
		"---\n\n" +
		"# Adopt existing agent instructions into the context layer\n\n" +
		"## Context\n\n" +
		"This repository already carried agent configuration (" + strings.Join(migrated, ", ") + "). That content is team knowledge that belonged in the context layer, not in a per-tool file.\n\n" +
		"## Decision\n\n" +
		"Its content was migrated into the layer (see `" + fsx.JoinUnderRoot(a.rootPath, "governance/") + "`). The original file(s) were left unchanged; converting them to one-line redirects is a separate, consented step (`leji adopt --wire-adapters`).\n\n" +
		"## Consequences\n\n" +
		"The context layer is the single source of truth. Until the vendor entrypoints redirect, the layer does not claim core conformance.\n"
}

// AdoptLayer brings Leji into an existing repository: reuse an existing docs root,
// migrate vendor-entrypoint content into the layer (originals untouched), and seed
// the scaffold. Refuses when a layer already exists. With WireAdapters, converts
// the present entrypoints to redirects (a consented overwrite, after migration);
// otherwise the result is an adoption draft that is not yet core-conformant.
func AdoptLayer(opts AdoptOptions) (AdoptResult, error) {
	if opts.Agent != "" {
		if _, err := assertAgentHost(opts.Agent); err != nil {
			return AdoptResult{}, err
		}
	}
	root, _ := fsx.Absolute(opts.Dir)
	if _, err := os.Stat(filepath.Join(root, "leji.json")); err == nil {
		// `adopt --yes` prints `leji adopt --wire-adapters` as the step that finishes
		// an adoption draft, and by then the layer exists. Refusing the flag here left
		// that repository non-conformant with no command that could fix it, so the
		// flag wires adapters into the layer already on disk and scaffolds nothing.
		if opts.WireAdapters {
			return wireAdaptersIntoLayer(root, opts)
		}
		return AdoptResult{}, errors.New("leji.json already exists here; this repository already has a Leji layer")
	}
	if !opts.DryRun {
		if err := assertCleanWorkingTree(root); err != nil {
			return AdoptResult{}, err
		}
	}
	detected := detect.DetectHosts(detect.Options{Root: root})
	detectedRoot := detectDocsRoot(root)
	if detectedRoot == "" {
		detectedRoot = "docs/"
	}
	if err := validateRelPath(fsx.StripSlash(detectedRoot)); err != nil {
		return AdoptResult{}, fmt.Errorf("context root %q is not a safe relative path: %w", detectedRoot, err)
	}

	vendor, err := verifiedVendorFiles(root)
	if err != nil {
		return AdoptResult{}, err
	}
	vendorPresent := vendorRels(vendor)

	base := slugBase(root)
	name := opts.Name
	if name == "" {
		name = base + "-context"
	}
	ownerName := gitConfig("user.name")
	if ownerName == "" {
		ownerName = unnamedOwner
	}
	mode := "team"
	if opts.Mode != "" {
		var merr error
		if mode, merr = assertMode(opts.Mode); merr != nil {
			return AdoptResult{}, merr
		}
	}
	// Adopt over an existing repository: resolve every scaffold path against what is
	// already there so the layer never clobbers existing content. The viewer dir
	// (.leji/, reserved and gitignored) is generated by `leji viewer`, not
	// scaffolded here, so there is nothing to collide at adopt time.
	adoptLayout, layoutErr := resolveLayout(root, detectedRoot)
	if layoutErr != nil {
		return AdoptResult{}, layoutErr
	}
	// Vendor files are judged against a redirect to the boot profile this layer will
	// declare, the one `leji validate` checks them against, not the default name.
	bootRel := adoptLayout.BootProfilePath
	redirect := redirectCalledFor(root, bootRel, planCreates(root, bootRel))
	// Migrate any vendor file that is not Leji's own redirect to this boot profile, so
	// its content (whether on its own lines or sharing a line with the boot-path
	// reference) is archived before --wire-adapters overwrites it. Leji's redirect, in
	// either form, or an empty file has nothing to preserve.
	var toMigrate []string
	for _, rel := range vendorPresent {
		if strings.TrimSpace(vendor[rel]) != "" && !detect.IsLejiRedirect(vendor[rel], bootRel) {
			toMigrate = append(toMigrate, rel)
		}
	}
	categories := []string{"domain", "system"}
	if len(toMigrate) > 0 {
		categories = append(categories, "governance")
	}
	categories = append(categories, "decisions")
	a := answers{
		name:         name,
		description:  "Shared context layer for this repository.",
		rootPath:     detectedRoot,
		ownerName:    ownerName,
		ownerContact: gitConfig("user.email"),
		categories:   normalizeCategories(categories, mode),
		level:        "core",
		mode:         mode,
		layout:       &adoptLayout,
	}

	r := a.rootPath
	layout := a.effectiveLayout()

	// Convert only EXISTING vendor entrypoints (never create new ones) that aren't
	// already the redirect this run writes. The verified bytes decide it, the same bytes
	// toMigrate was built from, so what this run read from an entrypoint is archived
	// before the entrypoint is overwritten, unless it read only whitespace or Leji's own
	// redirect in the other form. A second read by pathname could return other bytes, or
	// fail, and the overwrite would then rest on content this run never verified.
	var toConvert []string
	if opts.WireAdapters {
		for _, rel := range vendorPresent {
			if strings.TrimSpace(vendor[rel]) != strings.TrimSpace(redirect) {
				toConvert = append(toConvert, rel)
			}
		}
	}
	m, ord := buildManifest(a, toConvert)
	manifestBytes := serializeManifest(ord)

	writes := []writeplan.PlannedWrite{{Rel: "leji.json", Content: string(manifestBytes)}}
	writes = append(writes, writeplan.PlannedWrite{Rel: m.BootProfilePath, Content: buildBootProfile(a)})
	// The portable discovery adapter, only when no AGENTS.md exists: a present one
	// keeps the migrate/--wire-adapters flow (its content is archived first).
	if !opts.NoAgents && !fsx.IsFile(filepath.Join(root, detect.PortableAdapter)) {
		writes = append(writes, writeplan.PlannedWrite{Rel: detect.PortableAdapter, Content: redirect})
	}
	for _, category := range a.categories {
		if category == "decisions" {
			continue
		}
		stub := categoryStubs[category]
		writes = append(writes, writeplan.PlannedWrite{
			Rel:     fsx.JoinUnderRoot(r, category+"/") + stub.file,
			Content: stubContent(stub.title, stub.summary, stub.body),
		})
	}
	if a.mode == "solo" {
		// Solo starters are collision-safe: an existing identity.md or
		// writing-style.md is skipped (skip-exists), never overwritten.
		for _, s := range soloStarters {
			writes = append(writes, writeplan.PlannedWrite{Rel: fsx.JoinUnderRoot(r, s.category+"/") + s.file, Content: readTemplate(s.template)})
		}
	}
	writes = append(writes, writeplan.PlannedWrite{Rel: fsx.JoinUnderRoot(r, "decisions/") + "0001-adopt-leji.md", Content: buildFirstDecision(a)})
	// Write a stub index file per category so the manifest's `indexes` resolve to
	// real, populated content.
	for _, category := range a.categories {
		writes = append(writes, writeplan.PlannedWrite{Rel: layout.ContextDir + category + ".md", Content: categoryIndexFile(r, category)})
	}
	writes = append(writes, writeplan.PlannedWrite{Rel: layout.AgentsDir + "core.md", Content: buildCoreProfile(a)})
	writes = append(writes, writeplan.PlannedWrite{Rel: BriefPath, Content: buildBrief(a)})

	var migrated []string
	migrationDocByVendor := map[string]string{}
	plannedRels := map[string]bool{}
	for _, w := range writes {
		plannedRels[w.Rel] = true
	}
	for _, rel := range toMigrate {
		base := importedSlug(rel)
		// Disambiguate against BOTH the planned write set and what already exists on
		// disk, so the migrated copy is never skipped by writeFileOnce. A skipped copy
		// followed by --wire-adapters overwriting the entrypoint would lose content.
		slug := base
		docRel := fsx.JoinUnderRoot(r, "governance/") + "imported-" + slug + ".md"
		// The on-disk half is decided on the standing entry, never by a stat, which
		// follows symlinks: a dangling candidate would read as a free name and the
		// archive would be written at the link's missing destination. Any standing entry
		// is occupied and the next name is tried (the rule archivePath mirrors).
		for n := 2; ; n++ {
			if !plannedRels[docRel] {
				free, ferr := nothingStandsAt(filepath.Join(root, fsx.StripSlash(docRel)))
				if ferr != nil {
					return AdoptResult{}, ferr
				}
				if free {
					break
				}
			}
			slug = fmt.Sprintf("%s-%d", base, n)
			docRel = fsx.JoinUnderRoot(r, "governance/") + "imported-" + slug + ".md"
		}
		plannedRels[docRel] = true
		writes = append(writes, writeplan.PlannedWrite{Rel: docRel, Content: migrationDoc(rel, vendor[rel])})
		migrationDocByVendor[rel] = docRel
		migrated = append(migrated, rel)
	}
	if len(migrated) > 0 {
		writes = append(writes, writeplan.PlannedWrite{
			Rel:     fsx.JoinUnderRoot(r, "decisions/") + "0002-adopt-existing-agent-context.md",
			Content: adoptExistingDecision(a, migrated),
		})
	}

	for _, rel := range toConvert {
		w := writeplan.PlannedWrite{Rel: rel, Content: redirect}
		if detect.IsLejiRedirect(vendor[rel], bootRel) {
			w.Note = redirectUpdateNote
		}
		writes = append(writes, w)
	}

	var wontModify []string
	for _, rel := range vendorPresent {
		if !contains(toConvert, rel) {
			wontModify = append(wontModify, rel)
		}
	}
	// Same reasoning as InitLayer: the generated index ships with every adoption so
	// the `leji ci` gate passes on the first run.
	adoptIndexRel := manifest.EffectiveIndexPath(m)
	plan := planWithIndexTruth(writeplan.Build(root, append(append([]writeplan.PlannedWrite{}, writes...),
		writeplan.PlannedWrite{Rel: adoptIndexRel, Content: ""}), wontModify, toConvert), adoptIndexRel)
	draft := false
	for _, rel := range wontModify {
		if !strings.Contains(vendor[rel], bootRel) {
			draft = true
			break
		}
	}

	if opts.DryRun {
		return AdoptResult{
			Result:       Result{Written: []string{}, Manifest: m, Mode: a.mode, Plan: plan, DryRun: true, Detected: detected, Root: root},
			DetectedRoot: detectedRoot,
			Migrated:     migrated,
			Draft:        draft,
			Wired:        toConvert,
		}, nil
	}

	var written []string
	if err := os.MkdirAll(root, 0o755); err != nil {
		return AdoptResult{}, err
	}
	// The tracked-file preflight and the `.leji/` ignore run BEFORE any write at
	// all, so the private onboarding workspace can never land in git and a failed
	// preflight leaves the tree untouched.
	if err := assertLejiWorkspacePrivate(root); err != nil {
		return AdoptResult{}, err
	}
	if err := ensureLejiGitignored(root); err != nil {
		return AdoptResult{}, err
	}
	// O_EXCL: close the check-then-write race and refuse to follow a planted
	// symlink at the final component.
	if err := writeManifestExclusive(root, filepath.Join(root, "leji.json"), manifestBytes, "adopt"); err != nil {
		return AdoptResult{}, err
	}
	written = append(written, "leji.json")
	convert := map[string]bool{}
	for _, rel := range toConvert {
		convert[rel] = true
	}
	for _, w := range writes[1:] {
		if convert[w.Rel] {
			// Never overwrite a vendor entrypoint until its migrated copy is on disk:
			// if the migration write was skipped, leave the original untouched rather
			// than replacing it with a redirect and losing its content.
			if docRel, ok := migrationDocByVendor[w.Rel]; ok && !contains(written, docRel) {
				continue
			}
			abs, rerr := resolveUnderRoot(fsx.GuardRoot(root), w.Rel)
			if rerr != nil {
				return AdoptResult{}, rerr
			}
			verdict, werr := fsx.WriteFileGuarded(fsx.GuardRoot(root), abs, initRole(w.Rel), []byte(w.Content), fsx.WriteOptions{})
			if err := guardedOrRefuse(w.Rel, verdict, werr); err != nil {
				return AdoptResult{}, err
			}
			written = append(written, w.Rel)
		} else {
			if err := writeFileOnce(root, w.Rel, w.Content, &written); err != nil {
				return AdoptResult{}, err
			}
		}
	}
	// The onboarding workspace is a `.leji/` role and now exists, so the tool ignores
	// its own tree from inside: the nested counterpart to the root `.gitignore` line
	// above, and the one that covers a layer whose root file never received it.
	if err := ensureLejiIgnoreOrRefuse(root, opts.IgnoreContext); err != nil {
		return AdoptResult{}, err
	}

	// Same rule as `leji index`: WriteIndex reports a hard generation failure in
	// Result.Findings with a nil error, so the file is claimed only when it was
	// written, and the findings travel out for the caller to report.
	idx, ierr := indexgen.WriteIndex(root, m)
	if ierr != nil {
		return AdoptResult{}, ierr
	}
	if !findings.HasErrors(idx.Findings) {
		written = append(written, adoptIndexRel)
	}

	sort.Strings(written)
	return AdoptResult{
		Result:       Result{Written: written, Findings: idx.Findings, Manifest: m, Mode: a.mode, Plan: plan, DryRun: false, Detected: detected, Root: root},
		DetectedRoot: detectedRoot,
		Migrated:     migrated,
		Draft:        draft,
		Wired:        toConvert,
	}, nil
}

// archivePath is where a vendor entrypoint's content is archived under
// governance/, and whether this run writes it: the first free imported-<slug>.md,
// which this run writes (write true), or the name where this exact migration doc,
// with CRLF read as LF on both sides, is already on disk (the normal case,
// AdoptLayer having archived it on the first pass), which this run reuses (write
// false). Mirrors the slug and disambiguation rules AdoptLayer uses.
func archivePath(root, rootPath, vendorRel, doc string) (rel string, write bool, err error) {
	rootReal := fsx.GuardRoot(root)
	base := importedSlug(vendorRel)
	for n := 1; ; n++ {
		slug := base
		if n > 1 {
			slug = fmt.Sprintf("%s-%d", base, n)
		}
		rel := fsx.JoinUnderRoot(rootPath, "governance/") + "imported-" + slug + ".md"
		abs := filepath.Join(rootReal, fsx.StripSlash(rel))
		// The candidate is judged on the standing entry and, when one stands, on its
		// verified bytes: a pathname existence check follows symlinks, so a dangling
		// candidate link would read as free and the write would follow it to its missing
		// destination. Nothing standing is free; the identical archive is already on
		// disk; anything else (different bytes, or a standing entry this run cannot
		// verify) is occupied, and the next name is tried.
		free, ferr := nothingStandsAt(abs)
		if ferr != nil {
			return "", false, ferr
		}
		if free {
			return rel, true, nil
		}
		standing, err := fsx.VerifiedTargetRead(rootReal, abs, "")
		if err != nil {
			return "", false, err
		}
		// The doc wraps the vendor file as read: on a converting checkout the vendor
		// file's own lines in it keep CRLF while leji's lines around them are LF, and the
		// archive on disk has CRLF on every line. So both sides are read with CRLF as LF.
		// A Go string is its bytes, so the reading admits nothing but line endings.
		if standing.Status == fsx.ReadRegular && crlfAsLf(string(standing.Bytes)) == crlfAsLf(doc) {
			return rel, false, nil
		}
	}
}

// jsonMember is a member of a JSON object in the manifest's text: its key, decoded;
// where the key's opening quote stands; where its value starts; and the position just
// past the value.
type jsonMember struct {
	key                      string
	keyAt, valueAt, valueEnd int
}

// wiringManifest is the manifest the second step edits: its text, the value every
// decision reads (decoded generically, and typed from the members a parser keeps), and
// the members of its root object and of categories, with the root's closing brace.
type wiringManifest struct {
	text       string
	parsed     any
	typed      manifest.Manifest
	root       []jsonMember
	rootClose  int
	categories []jsonMember
}

var errManifestEdit = errors.New("leji.json: the manifest's text could not be edited in place to record this run; nothing was written")

// jsonWs is JSON whitespace, exactly: space, tab, LF and CR.
const jsonWs = " \t\n\r"

// jsonSkipWs is the position of the first byte at or after at that is not JSON
// whitespace.
func jsonSkipWs(text string, at int) int {
	for at < len(text) && strings.IndexByte(jsonWs, text[at]) >= 0 {
		at++
	}
	return at
}

// jsonHex4 reads the four hex digits of a \u escape at at.
func jsonHex4(text string, at int) (rune, bool) {
	if at+4 > len(text) {
		return 0, false
	}
	v, err := strconv.ParseUint(text[at:at+4], 16, 32)
	if err != nil {
		return 0, false
	}
	return rune(v), true
}

// jsonStringAt is the string whose opening quote is at at, with its escapes decoded as
// the parser decodes them, and the position just past its closing quote. A high and a
// low surrogate escape in sequence decode to the one code point they spell.
func jsonStringAt(text string, at int) (string, int, error) {
	if at >= len(text) || text[at] != '"' {
		return "", 0, errManifestEdit
	}
	var out strings.Builder
	i := at + 1
	for i < len(text) && text[i] != '"' {
		if text[i] != '\\' {
			out.WriteByte(text[i])
			i++
			continue
		}
		if i+1 >= len(text) {
			return "", 0, errManifestEdit
		}
		esc := text[i+1]
		i += 2
		switch esc {
		case '"', '\\', '/':
			out.WriteByte(esc)
		case 'b':
			out.WriteByte('\b')
		case 'f':
			out.WriteByte('\f')
		case 'n':
			out.WriteByte('\n')
		case 'r':
			out.WriteByte('\r')
		case 't':
			out.WriteByte('\t')
		case 'u':
			unit, ok := jsonHex4(text, i)
			if !ok {
				return "", 0, errManifestEdit
			}
			i += 4
			if !utf16.IsSurrogate(unit) {
				out.WriteRune(unit)
				break
			}
			if i+1 < len(text) && text[i] == '\\' && text[i+1] == 'u' {
				if lo, ok := jsonHex4(text, i+2); ok {
					if r := utf16.DecodeRune(unit, lo); r != utf8.RuneError {
						out.WriteRune(r)
						i += 6
						break
					}
				}
			}
			// An unpaired surrogate decodes to U+FFFD, as the parser decodes it.
			out.WriteRune(utf8.RuneError)
		default:
			return "", 0, errManifestEdit
		}
	}
	if i >= len(text) {
		return "", 0, errManifestEdit
	}
	return out.String(), i + 1, nil
}

// jsonValueEnd is the position just past the JSON value that starts at at. An object or
// an array is skipped through its own members, so a key inside a string or a nested
// object is never read as one of the members the edit reads.
func jsonValueEnd(text string, at int) (int, error) {
	if at >= len(text) {
		return 0, errManifestEdit
	}
	switch text[at] {
	case '"':
		_, end, err := jsonStringAt(text, at)
		return end, err
	case '{':
		_, closing, err := jsonObjectMembers(text, at)
		return closing + 1, err
	case '[':
		_, closing, err := jsonArrayEnds(text, at)
		return closing + 1, err
	}
	// A number, true, false or null runs to the next separator or whitespace.
	i := at
	for i < len(text) && strings.IndexByte(",]}"+jsonWs, text[i]) < 0 {
		i++
	}
	if i == at {
		return 0, errManifestEdit
	}
	return i, nil
}

// jsonObjectMembers is the members of the object whose opening brace is at at, in
// order, and the position of its closing brace.
func jsonObjectMembers(text string, at int) ([]jsonMember, int, error) {
	if at >= len(text) || text[at] != '{' {
		return nil, 0, errManifestEdit
	}
	var members []jsonMember
	i := jsonSkipWs(text, at+1)
	if i < len(text) && text[i] == '}' {
		return members, i, nil
	}
	for {
		key, keyEnd, err := jsonStringAt(text, i)
		if err != nil {
			return nil, 0, err
		}
		colon := jsonSkipWs(text, keyEnd)
		if colon >= len(text) || text[colon] != ':' {
			return nil, 0, errManifestEdit
		}
		valueAt := jsonSkipWs(text, colon+1)
		valueEnd, err := jsonValueEnd(text, valueAt)
		if err != nil {
			return nil, 0, err
		}
		members = append(members, jsonMember{key: key, keyAt: i, valueAt: valueAt, valueEnd: valueEnd})
		i = jsonSkipWs(text, valueEnd)
		if i < len(text) && text[i] == '}' {
			return members, i, nil
		}
		if i >= len(text) || text[i] != ',' {
			return nil, 0, errManifestEdit
		}
		i = jsonSkipWs(text, i+1)
	}
}

// jsonArrayEnds is the position just past each element of the array whose opening
// bracket is at at, and the position of its closing bracket.
func jsonArrayEnds(text string, at int) ([]int, int, error) {
	if at >= len(text) || text[at] != '[' {
		return nil, 0, errManifestEdit
	}
	var ends []int
	i := jsonSkipWs(text, at+1)
	if i < len(text) && text[i] == ']' {
		return ends, i, nil
	}
	for {
		end, err := jsonValueEnd(text, i)
		if err != nil {
			return nil, 0, err
		}
		ends = append(ends, end)
		i = jsonSkipWs(text, end)
		if i < len(text) && text[i] == ']' {
			return ends, i, nil
		}
		if i >= len(text) || text[i] != ',' {
			return nil, 0, errManifestEdit
		}
		i = jsonSkipWs(text, i+1)
	}
}

// uniqueJSONMembers refuses a member name the object repeats, compared decoded: an edit
// made by position and a parser that keeps the last member could act on different
// members of one name. The first repeat in text order is named.
func uniqueJSONMembers(members []jsonMember, where string) error {
	seen := map[string]bool{}
	for _, m := range members {
		if seen[m.key] {
			key, err := jsonenc.Marshal(m.key)
			if err != nil {
				return errManifestEdit
			}
			return fmt.Errorf("leji.json: the key %s appears more than once %s, so the manifest cannot be edited in place to record this run; nothing was written", key, where)
		}
		seen[m.key] = true
	}
	return nil
}

// foldEntryPath folds an entry path as the context layer folds an index entry:
// normalizeEntryPath in internal/layer, which is unexported there.
func foldEntryPath(p string) string {
	return path.Clean(p)
}

// governanceIndexTarget is the index file of the governance category this run creates,
// and whether this run writes it: in the directory of the context layer's first index
// file, the first of governance.md, governance-2.md, ... that is free. A name is
// occupied when it is the last segment of a path the manifest declares or this run
// writes, ASCII letters compared without regard to case, whatever the directory, so a
// filesystem that folds case can never make the two one file. Otherwise it is judged on
// disk by archivePath's rule: nothing standing there is free and is written; a verified
// regular file holding the index file's bytes, each CRLF read as LF on both sides, is
// free and is reused; anything else is occupied.
func governanceIndexTarget(root string, m *manifest.Manifest, planned []string) (string, bool, error) {
	first := ""
	for _, c := range categoryOrder {
		if cm, ok := m.Categories[c]; ok && len(cm.Indexes) > 0 {
			first = cm.Indexes[0]
			break
		}
	}
	if first == "" {
		return "", false, errManifestEdit
	}
	dir := first[:strings.LastIndex(first, "/")+1]
	declared := []string{
		manifest.EffectiveIndexPath(m),
		manifest.EffectiveChangelogPath(m),
		manifest.EffectiveAgentProfilesPath(m),
		manifest.EffectiveDecisionRecordsPath(m),
		m.BootProfilePath,
	}
	for _, cm := range m.Categories {
		declared = append(declared, cm.Indexes...)
	}
	declared = append(declared, planned...)
	taken := map[string]bool{}
	for _, p := range declared {
		folded := foldEntryPath(p)
		name := []byte(folded[strings.LastIndex(folded, "/")+1:])
		for i, c := range name {
			if 'A' <= c && c <= 'Z' {
				name[i] = c + ('a' - 'A')
			}
		}
		taken[string(name)] = true
	}
	want := categoryIndexFile(m.RootPath, "governance")
	rootReal := fsx.GuardRoot(root)
	for n := 1; ; n++ {
		name := "governance.md"
		if n > 1 {
			name = fmt.Sprintf("governance-%d.md", n)
		}
		if taken[name] {
			continue
		}
		rel := dir + name
		abs, err := resolveUnderRoot(rootReal, rel)
		if err != nil {
			return "", false, err
		}
		free, err := nothingStandsAt(abs)
		if err != nil {
			return "", false, err
		}
		if free {
			return rel, true, nil
		}
		standing, err := fsx.VerifiedTargetRead(rootReal, abs, "")
		if err != nil {
			return "", false, err
		}
		if standing.Status == fsx.ReadRegular && crlfAsLf(string(standing.Bytes)) == crlfAsLf(want) {
			return rel, false, nil
		}
	}
}

// manifestTextForWiring is the manifest's text as the second step edits it and the
// value every decision reads: valid UTF-8, parsed, held to the loader's rule that every
// string is a well-formed Unicode scalar sequence over the text the loader checks (the
// members a parser keeps), and scanned, refusing a member name repeated in the root
// object or in categories.
func manifestTextForWiring(data []byte) (wiringManifest, error) {
	if !utf8.Valid(data) {
		return wiringManifest{}, errors.New("leji.json is not valid UTF-8, so it cannot be edited in place to record this run; nothing was written")
	}
	w := wiringManifest{text: string(data)}
	if err := json.Unmarshal(data, &w.parsed); err != nil {
		return wiringManifest{}, errManifestEdit
	}
	kept := manifest.LastMemberText(w.text)
	if !manifest.AllStringsScalar([]byte(kept)) {
		return wiringManifest{}, errManifestEdit
	}
	if err := json.Unmarshal([]byte(kept), &w.typed); err != nil {
		return wiringManifest{}, errManifestEdit
	}
	var err error
	w.root, w.rootClose, err = jsonObjectMembers(w.text, jsonSkipWs(w.text, 0))
	if err != nil {
		return wiringManifest{}, err
	}
	if err := uniqueJSONMembers(w.root, "in the manifest root"); err != nil {
		return wiringManifest{}, err
	}
	for _, m := range w.root {
		if m.key != "categories" {
			continue
		}
		if w.categories, _, err = jsonObjectMembers(w.text, m.valueAt); err != nil {
			return wiringManifest{}, err
		}
		if err := uniqueJSONMembers(w.categories, "in \"categories\""); err != nil {
			return wiringManifest{}, err
		}
		return w, nil
	}
	return wiringManifest{}, errManifestEdit
}

// wiringRecordedInManifestText is the manifest's text with this run's record inserted,
// and nothing else changed: the governance category, when governanceIndex names the
// index file this run creates, before decisions (or before the first category when
// decisions is not mapped); and recorded at the end of vendorAdapters, which is added as
// the last root member when absent. Every byte of the text stays, in order, and the
// added lines end as the line before the root's closing brace ends, so a CRLF manifest
// stays CRLF. The edited text must parse to exactly the intended change.
func wiringRecordedInManifestText(w wiringManifest, recorded []string, governanceIndex string) (string, error) {
	text := w.text
	// wsStart is where the run of JSON whitespace that ends at end starts.
	wsStart := func(end int) int {
		for end > 0 && strings.IndexByte(jsonWs, text[end-1]) >= 0 {
			end--
		}
		return end
	}
	nl := "\n"
	if strings.Contains(text[wsStart(w.rootClose):w.rootClose], "\r\n") {
		nl = "\r\n"
	}
	quote := func(s string) (string, error) {
		b, err := jsonenc.Marshal(s)
		return string(b), err
	}
	type insert struct {
		at   int
		text string
	}
	var inserts []insert
	if governanceIndex != "" {
		var anchor *jsonMember
		for i := range w.categories {
			if w.categories[i].key == "decisions" {
				anchor = &w.categories[i]
				break
			}
		}
		if anchor == nil && len(w.categories) > 0 {
			anchor = &w.categories[0]
		}
		if anchor == nil {
			return "", errManifestEdit
		}
		indexPath, err := quote(governanceIndex)
		if err != nil {
			return "", errManifestEdit
		}
		sep := text[wsStart(anchor.keyAt):anchor.keyAt]
		member := strings.Join([]string{"\"governance\": {", "      \"indexes\": [", "        " + indexPath, "      ]"}, nl)
		inserts = append(inserts, insert{anchor.keyAt, member + nl + "    }," + sep})
	}
	if len(recorded) > 0 {
		entries := make([]string, len(recorded))
		for i, rel := range recorded {
			q, err := quote(rel)
			if err != nil {
				return "", errManifestEdit
			}
			entries[i] = "    " + q
		}
		var listed *jsonMember
		for i := range w.root {
			if w.root[i].key == "vendorAdapters" {
				listed = &w.root[i]
			}
		}
		switch {
		case listed == nil:
			if len(w.root) == 0 {
				return "", errManifestEdit
			}
			inserts = append(inserts, insert{w.root[len(w.root)-1].valueEnd,
				"," + nl + "  \"vendorAdapters\": [" + nl + strings.Join(entries, ","+nl) + nl + "  ]"})
		default:
			ends, _, err := jsonArrayEnds(text, listed.valueAt)
			if err != nil {
				return "", err
			}
			if len(ends) > 0 {
				var b strings.Builder
				for _, e := range entries {
					b.WriteString("," + nl + e)
				}
				inserts = append(inserts, insert{ends[len(ends)-1], b.String()})
			} else {
				inserts = append(inserts, insert{listed.valueAt + 1, nl + strings.Join(entries, ","+nl) + nl + "  "})
			}
		}
	}
	sort.Slice(inserts, func(i, j int) bool { return inserts[i].at > inserts[j].at })
	edited := text
	for _, in := range inserts {
		edited = edited[:in.at] + in.text + edited[in.at:]
	}
	var want any
	if err := json.Unmarshal([]byte(text), &want); err != nil {
		return "", errManifestEdit
	}
	root, ok := want.(map[string]any)
	if !ok {
		return "", errManifestEdit
	}
	if governanceIndex != "" {
		categories, ok := root["categories"].(map[string]any)
		if !ok {
			return "", errManifestEdit
		}
		categories["governance"] = map[string]any{"indexes": []any{governanceIndex}}
	}
	if len(recorded) > 0 {
		list, _ := root["vendorAdapters"].([]any)
		for _, rel := range recorded {
			list = append(list, rel)
		}
		root["vendorAdapters"] = list
	}
	var got any
	if err := json.Unmarshal([]byte(edited), &got); err != nil {
		return "", errManifestEdit
	}
	if !reflect.DeepEqual(got, want) {
		return "", errManifestEdit
	}
	return edited, nil
}

// wireAdaptersIntoLayer runs `leji adopt --wire-adapters` against a repository that
// already has a layer: the second half of the two-step adoption whose first half
// prints this command. It converts every present vendor entrypoint that is not
// already the redirect the boot profile calls for, archiving its content under
// governance/ first unless it is Leji's own redirect in the other form (the same
// never-lose-content guarantee AdoptLayer gives) and skipping the
// archive when the identical migration doc is already there. It then leaves the
// context layer the one-step adoption leaves: leji.json lists the entrypoints it
// converts in vendorAdapters, and where the context layer maps no governance category
// and the run relies on an archive, it writes the category index file the one-step
// adoption writes and maps the category, so the archive is governed with the rest of
// the context layer. A governance the context layer already maps is left as the team
// curated it. It scaffolds nothing else.
//
// The clean-tree check AdoptLayer runs is deliberately skipped: the adopt run this
// finishes is what left the tree dirty, so requiring a clean tree would reinstate
// the dead end. Content safety comes from the archive, not from git, and leji.json is
// edited in place: every byte it had stays, and it is replaced in one rename, so an
// interrupted run leaves it as it was and undoing a run is deleting what it inserted.
func wireAdaptersIntoLayer(root string, opts AdoptOptions) (AdoptResult, error) {
	load := manifest.LoadManifest(root)
	m := load.Manifest
	if m == nil {
		return AdoptResult{}, errors.New("leji.json is not a readable layer manifest; run `leji validate` for detail")
	}
	r := m.RootPath
	bootRel := m.BootProfilePath
	// This run writes no boot profile, so the redirect is the one the boot profile on
	// disk calls for.
	redirect := redirectCalledFor(root, bootRel, false)
	vendor, err := verifiedVendorFiles(root)
	if err != nil {
		return AdoptResult{}, err
	}
	vendorPresent := vendorRels(vendor)
	var toConvert []string
	for _, rel := range vendorPresent {
		if strings.TrimSpace(vendor[rel]) != strings.TrimSpace(redirect) {
			toConvert = append(toConvert, rel)
		}
	}

	// Archives first, so a vendor entrypoint is never overwritten before its content
	// is on disk; an empty file, or Leji's own redirect in the other form, has nothing
	// to preserve.
	var writes []writeplan.PlannedWrite
	var archived []string
	// Every archive this run relies on, whether it writes it or finds it already there.
	var relied []string
	for _, rel := range toConvert {
		content := vendor[rel]
		if strings.TrimSpace(content) == "" || detect.IsLejiRedirect(content, bootRel) {
			continue
		}
		doc := migrationDoc(rel, content)
		docRel, write, aerr := archivePath(root, r, rel, doc)
		if aerr != nil {
			return AdoptResult{}, aerr
		}
		relied = append(relied, docRel)
		if !write {
			continue
		}
		writes = append(writes, writeplan.PlannedWrite{Rel: docRel, Content: doc})
		archived = append(archived, rel)
	}

	// With something to convert, the manifest is read once more, before any write and
	// under --dry-run too, through the verified read: its bytes decide the record and
	// are the bytes the edit keeps and writes back. A manifest the edit cannot be made
	// on safely is refused whether or not this run would edit it.
	rootReal := fsx.GuardRoot(root)
	var recorded []string
	governance, governanceWrite := "", false
	edited, editing := "", false
	if len(toConvert) > 0 {
		read, rerr := fsx.VerifiedTargetRead(rootReal, filepath.Join(rootReal, "leji.json"), "")
		if rerr != nil {
			return AdoptResult{}, rerr
		}
		if read.Status != fsx.ReadRegular {
			return AdoptResult{}, escapeRefusal("leji.json")
		}
		wiring, werr := manifestTextForWiring(read.Bytes)
		if werr != nil {
			return AdoptResult{}, werr
		}
		for _, rel := range toConvert {
			if !contains(wiring.typed.VendorAdapters, rel) {
				recorded = append(recorded, rel)
			}
		}
		if _, mapped := wiring.typed.Categories["governance"]; len(relied) > 0 && !mapped {
			planned := append(append([]string{}, relied...), toConvert...)
			var gerr error
			governance, governanceWrite, gerr = governanceIndexTarget(root, &wiring.typed, planned)
			if gerr != nil {
				return AdoptResult{}, gerr
			}
		}
		if len(recorded) > 0 || governance != "" {
			var eerr error
			if edited, eerr = wiringRecordedInManifestText(wiring, recorded, governance); eerr != nil {
				return AdoptResult{}, eerr
			}
			editing = true
		}
	}
	// The manifest names the index file only after the file exists, and an entrypoint is
	// rewritten only after its archive and the manifest are on disk, so a run stopped
	// after any write is finished by running it again.
	if governanceWrite {
		writes = append(writes, writeplan.PlannedWrite{Rel: governance, Content: categoryIndexFile(r, "governance")})
	}
	if editing {
		writes = append(writes, writeplan.PlannedWrite{Rel: "leji.json", Content: edited})
	}
	for _, rel := range toConvert {
		w := writeplan.PlannedWrite{Rel: rel, Content: redirect}
		if detect.IsLejiRedirect(vendor[rel], bootRel) {
			w.Note = redirectUpdateNote
		}
		writes = append(writes, w)
	}

	var wontModify []string
	for _, rel := range vendorPresent {
		if !contains(toConvert, rel) {
			wontModify = append(wontModify, rel)
		}
	}
	overwrite := toConvert
	if editing {
		overwrite = append(append([]string{}, toConvert...), "leji.json")
	}
	var notes []string
	if len(recorded) > 0 {
		notes = append(notes, "list the converted entrypoints in vendorAdapters")
	}
	if governance != "" {
		notes = append(notes, "map "+fsx.JoinUnderRoot(r, "governance/")+" into the governance category")
	}
	plan := writeplan.Build(root, writes, wontModify, overwrite)
	for i := range plan {
		if plan[i].Rel == "leji.json" && plan[i].Status == writeplan.Overwrite {
			plan[i].Note = strings.Join(notes, " and ")
		}
	}
	changed := *m
	if governance != "" {
		categories := make(map[string]manifest.CategoryMapping, len(m.Categories)+1)
		for k, v := range m.Categories {
			categories[k] = v
		}
		categories["governance"] = manifest.CategoryMapping{Indexes: []string{governance}}
		changed.Categories = categories
	}
	if len(recorded) > 0 {
		changed.VendorAdapters = append(append([]string{}, m.VendorAdapters...), recorded...)
	}
	// Detected is empty by construction: wiring finishes an adoption rather than
	// starting one, so this run makes no MCP-install or agent-launch offer.
	result := AdoptResult{
		Result:          Result{Manifest: &changed, Mode: "team", Plan: plan, Detected: nil, Root: root},
		DetectedRoot:    r,
		Migrated:        archived,
		Draft:           false,
		WiredOnly:       true,
		Wired:           toConvert,
		Recorded:        recorded,
		GovernanceIndex: governance,
	}
	if opts.DryRun {
		result.Written = []string{}
		result.DryRun = true
		return result, nil
	}

	var written []string
	for _, w := range writes {
		abs, rerr := resolveUnderRoot(rootReal, w.Rel)
		if rerr != nil {
			return AdoptResult{}, rerr
		}
		// The manifest and the category index file are replaced whole by a rename, so an
		// interrupted write leaves the file as it was.
		var verdict layout.TargetVerdict
		var werr error
		if w.Rel == "leji.json" || (governanceWrite && w.Rel == governance) {
			verdict, werr = fsx.WriteFileAtomicGuarded(rootReal, abs, initRole(w.Rel), []byte(w.Content))
		} else {
			verdict, werr = fsx.WriteFileGuarded(rootReal, abs, initRole(w.Rel), []byte(w.Content), fsx.WriteOptions{})
		}
		if err := guardedOrRefuse(w.Rel, verdict, werr); err != nil {
			return AdoptResult{}, err
		}
		written = append(written, w.Rel)
	}
	if len(toConvert) > 0 {
		// The context layer as `leji index` reads it after these writes. The stored index
		// is written when this run archived, when it mapped governance, or when the
		// reader's own check finds it stale for any reason, so a retry after an
		// interrupted run brings it current; then it is checked again, since a write can
		// leave an index the check still rejects. Whether an archive is in the context
		// layer is the generated index's answer, read whatever its findings.
		reloaded := manifest.LoadManifest(root)
		if reloaded.Manifest == nil {
			result.Findings = append(result.Findings, reloaded.Findings...)
		} else {
			layer := reloaded.Manifest
			generated, gerr := indexgen.GenerateIndex(root, layer)
			if gerr != nil {
				return AdoptResult{}, gerr
			}
			indexed := map[string]bool{}
			if generated.Index != nil {
				for _, e := range generated.Index.Entries {
					indexed[e.Path] = true
				}
			}
			for _, rel := range relied {
				if !indexed[rel] {
					result.ArchivesOutsideLayer = append(result.ArchivesOutsideLayer, rel)
				}
			}
			stale := false
			if len(archived) == 0 && governance == "" {
				check, cerr := indexgen.CheckIndex(root, layer)
				if cerr != nil {
					return AdoptResult{}, cerr
				}
				stale = check.Stale == nil || *check.Stale
			}
			if len(archived) > 0 || governance != "" || stale {
				idx, ierr := indexgen.WriteIndex(root, layer)
				if ierr != nil {
					return AdoptResult{}, ierr
				}
				result.Findings = append(result.Findings, idx.Findings...)
				if !findings.HasErrors(idx.Findings) {
					written = append(written, manifest.EffectiveIndexPath(layer))
					after, aerr := indexgen.CheckIndex(root, layer)
					if aerr != nil {
						return AdoptResult{}, aerr
					}
					if after.Stale == nil || *after.Stale {
						result.Findings = append(result.Findings, after.Findings...)
					}
				}
			}
		}
	}
	sort.Strings(written)
	result.Written = written
	result.DryRun = false
	return result, nil
}

// EnteringAdopted is the post-adopt guidance printed by the CLI.
func EnteringAdopted(result AdoptResult) string {
	if result.WiredOnly {
		return enteringWired(result)
	}
	lines := []string{EnteringTheLayer(result.Manifest, result.Mode)}
	if len(result.Migrated) > 0 {
		lines = append(lines, "",
			"Migrated "+strings.Join(result.Migrated, ", ")+" into "+fsx.JoinUnderRoot(result.Manifest.RootPath, "governance/")+" (originals untouched); refine into the right categories.")
	}
	if result.Draft {
		lines = append(lines, "",
			"This is an adoption draft: NOT yet core-conformant, because an existing vendor entrypoint",
			"does not redirect to the boot profile (the spec requires it). Finish with:",
			"",
			"   leji adopt --wire-adapters   # convert them to redirects (their content is already migrated)")
	}
	return strings.Join(lines, "\n")
}

// enteringWired is what `adopt --wire-adapters` reports when it wired an existing layer.
func enteringWired(result AdoptResult) string {
	if len(result.Wired) == 0 {
		return "Every vendor entrypoint already redirects to the boot profile; nothing to wire."
	}
	lines := []string{"Wired " + strings.Join(result.Wired, ", ") + " to redirect to " + result.Manifest.BootProfilePath + "."}
	governanceDir := fsx.JoinUnderRoot(result.Manifest.RootPath, "governance/")
	if len(result.Recorded) > 0 {
		lines = append(lines, "Listed "+strings.Join(result.Recorded, ", ")+" in vendorAdapters in leji.json.")
	}
	if len(result.Migrated) > 0 || result.GovernanceIndex != "" {
		lines = append(lines, "")
	}
	if len(result.Migrated) > 0 {
		lines = append(lines, "Archived their previous content in "+governanceDir+"; refine into the right categories.")
	}
	if result.GovernanceIndex != "" {
		lines = append(lines, "Mapped the governance category in leji.json (index file "+result.GovernanceIndex+"): everything in "+governanceDir+" is now part of the context layer.")
	}
	if len(result.ArchivesOutsideLayer) > 0 {
		lines = append(lines, "",
			strings.Join(result.ArchivesOutsideLayer, ", ")+" outside the context layer: no category in leji.json selects them. To include them, add them, or "+governanceDir+", to an index file of a category, then run leji index.")
	}
	lines = append(lines, "", "The layer should now be core-conformant. Confirm with:", "", "   leji validate")
	return strings.Join(lines, "\n")
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}
