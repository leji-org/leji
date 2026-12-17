package cli

// Lines of text output, outside the findings printer, that carry text taken from the
// repository. Mirrors packages/sdk/test/repository-lines.test.ts. The checklist of `leji
// conformance` and the text `--explain` adds, the unindexed, dangling and pending lines of
// `leji status`, the row `leji mounts status` prints for each mount, and the context root
// `leji init` echoes when it refuses one. A terminal obeys a control character it is
// sent, so each of these writes every control character as a finding's line does, in the
// form `--json` uses, and a line with none prints verbatim. Each case runs the CLI in
// process on a temp copy of an example, except the refused root's, which calls InitLayer
// with the answers on its input, since `init` reads the root from its prompts.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/export"
	initcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/init"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/writeplan"
)

const (
	// rlKinds is a mount name holding one control character of each kind text output
	// writes.
	rlKinds          = "acme\x1b[2J\tname\nline\x7f\u009bcontext"
	rlMissing        = "docs/domain/mis\x1b[31msing.md"
	rlCategories     = "at least domain or system mapped and populated with at least one intent document, plus decisions with a real record"
	rlIndexCurrent   = "a generated context index, current with the tree"
	rlRouting        = "each mount carries routing metadata: categories, plus topics or requiredWhen"
	rlRowTail        = " @ 7d3f2a19c4e8 \u00b7 present: false \u00b7 pin: unknown"
	rlNoSource       = "   no reachable object store holds the pin (declare a hint, or pass --fetch)"
	rlUnindexed      = "Unindexed (present, in no category index; reference): 1"
	rlDangling       = "Dangling index entries (listed but unresolved): 1"
	rlPending        = "Pending index entries (governed, not yet in the stored index; run `leji index`): 1"
	rlContentQuality = "Content quality (not a conformance gate): run `leji validate --content` for placeholder and thin-content warnings."
)

// rlEditManifest rewrites the context layer's leji.json after edit has changed its
// decoded form.
func rlEditManifest(t *testing.T, dir string, edit func(m map[string]any)) {
	t.Helper()
	p := filepath.Join(dir, "leji.json")
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read leji.json: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("parse leji.json: %v", err)
	}
	edit(m)
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(m); err != nil {
		t.Fatalf("encode leji.json: %v", err)
	}
	if err := os.WriteFile(p, buf.Bytes(), 0o644); err != nil {
		t.Fatalf("write leji.json: %v", err)
	}
}

// rlHostWithMount is the federated host with its one declared mount renamed to name, and
// drop removed from the mount.
func rlHostWithMount(t *testing.T, name string, drop ...string) string {
	t.Helper()
	dir := findingLayer(t, "multi-repo/core-context")
	rlEditManifest(t, dir, func(m map[string]any) {
		mount := m["federation"].(map[string]any)["mounts"].([]any)[0].(map[string]any)
		mount["name"] = name
		for _, key := range drop {
			delete(mount, key)
		}
	})
	return dir
}

// rlMonorepoWithEntries is the monorepo example with its domain index written whole, as
// committed and then entries. Written whole rather than edited in place, so the edit
// cannot miss.
func rlMonorepoWithEntries(t *testing.T, entries ...string) string {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	var b strings.Builder
	b.WriteString("# \U0001f4d6 Domain\n```leji-index\n- path: docs/domain/\n")
	for _, entry := range entries {
		b.WriteString("- path: " + entry + "\n")
	}
	b.WriteString("```\n")
	if err := os.WriteFile(filepath.Join(dir, "docs", "context", "domain.md"), []byte(b.String()), 0o644); err != nil {
		t.Fatalf("write the domain index: %v", err)
	}
	return dir
}

// rlLineAfter is the line after the one that reads header.
func rlLineAfter(t *testing.T, lines []string, header string) string {
	t.Helper()
	at := slices.Index(lines, header)
	if at < 0 {
		t.Fatalf("no line reads %q:\n%s", header, strings.Join(lines, "\n"))
	}
	if at+1 >= len(lines) {
		return ""
	}
	return lines[at+1]
}

// rlWantLine fails unless want is one of lines.
func rlWantLine(t *testing.T, lines []string, want string) {
	t.Helper()
	if !slices.Contains(lines, want) {
		t.Fatalf("no line reads %q:\n%s", want, strings.Join(lines, "\n"))
	}
}

func TestTheChecklistLineAnIndexEntryHoldingU001BPrintsAsAnEscape(t *testing.T) {
	lines, _ := runLines(t, "conformance", "--root", rlMonorepoWithEntries(t, rlMissing))
	detail := `entry "docs/domain/mis\u001b[31msing.md" does not exist`
	rlWantLine(t, lines, "FAIL    [core] "+rlCategories+": "+detail)
	// Index currency fails on the same entry, and its line carries the same detail.
	rlWantLine(t, lines, "FAIL    [indexed] "+rlIndexCurrent+": "+detail)
	wantNoControl(t, lines)
}

func TestTheChecklistLineAMountNameHoldingAControlCharacterOfEachKindStaysOneLine(t *testing.T) {
	// Without its routing fields the mount fails the routing item, whose line quotes its name.
	dir := rlHostWithMount(t, rlKinds, "categories", "topics", "requiredWhen")
	lines, _ := runLines(t, "conformance", "--root", dir)
	rlWantLine(t, lines, "FAIL    [federated] "+rlRouting+": "+
		`mount "acme\u001b[2J\tname\nline\u007f\u009bcontext" lacks categories and/or topics or requiredWhen`)
	// The checklist ends at the first empty line, and holds one line for each item.
	_, document := runLines(t, "conformance", "--json", "--root", dir)
	var payload struct {
		Items []json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal([]byte(document), &payload); err != nil {
		t.Fatalf("parse --json: %v", err)
	}
	if got, want := slices.Index(lines, ""), len(payload.Items); got != want {
		t.Fatalf("the checklist holds %d lines, want %d", got, want)
	}
	wantNoControl(t, lines)
}

func TestTheExplanationABlockersDetailPrintsAsAnEscapeAndTheTextKeepsItsOwnLines(t *testing.T) {
	lines, _ := runLines(t, "conformance", "--explain", "--root", rlMonorepoWithEntries(t, rlMissing))
	blocker := "   - " + rlCategories + `: entry "docs/domain/mis\u001b[31msing.md" does not exist`
	rlWantLine(t, lines, blocker)
	// The explanation's own line feeds still break its lines: its heading stands alone
	// after an empty line, and its blockers follow it up to the next empty line.
	at := slices.Index(lines, `To reach "core":`)
	if at <= 0 {
		t.Fatalf("the explanation names the next level on a line of its own:\n%s", strings.Join(lines, "\n"))
	}
	wantEqual(t, lines[at-1], "")
	end := at + 1 + slices.Index(lines[at+1:], "")
	if end <= at {
		t.Fatal("no empty line follows the blockers")
	}
	if !slices.Contains(lines[at+1:end], blocker) {
		t.Fatalf("the blocker is not among the lines after the heading: %q", lines[at+1:end])
	}
	for _, l := range lines[at+1 : end] {
		if !strings.HasPrefix(l, "   - ") {
			t.Fatalf("a line among the blockers is not one: %q", l)
		}
	}
	wantEqual(t, lines[end+1], rlContentQuality)
	wantNoControl(t, lines)
}

func TestTheDanglingLineAnIndexEntryHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	dir := rlMonorepoWithEntries(t, "docs/domain/mis\x1b[31m\tsi\x7f\u009bng.md")
	lines, _ := runLines(t, "status", "--root", dir)
	wantEqual(t, rlLineAfter(t, lines, rlDangling),
		`  docs/context/domain.md: entry "docs/domain/mis\u001b[31m\tsi\u007f\u009bng.md" does not exist`)
	wantNoControl(t, lines)
}

func TestTheUnindexedLineAFileNameHoldingU001BPrintsAsAnEscape(t *testing.T) {
	dir := findingLayer(t, "monorepo")
	// No category index lists `docs/notes/`, so the file is unindexed.
	if err := writeLayerFile(dir, "docs/notes/un\x1b[31mlisted.md", "# Unlisted\n\nA document.\n"); err != nil {
		// Windows refuses a control character in a file name.
		t.Skipf("this platform refuses U+001B in a file name: %v", err)
	}
	lines, _ := runLines(t, "status", "--root", dir)
	wantEqual(t, rlLineAfter(t, lines, rlUnindexed), `  docs/notes/un\u001b[31mlisted.md`)
	wantNoControl(t, lines)
}

func TestThePendingLineAGovernedFileNameHoldingU001BPrintsAsAnEscape(t *testing.T) {
	dir := findingLayer(t, "monorepo")
	// The domain index lists `docs/domain/`, so the file is governed, and pending until
	// `leji index` runs.
	if err := writeLayerFile(dir, "docs/domain/un\x1b[31mlisted.md", "# Unlisted\n\nA document.\n"); err != nil {
		// Windows refuses a control character in a file name.
		t.Skipf("this platform refuses U+001B in a file name: %v", err)
	}
	lines, _ := runLines(t, "status", "--root", dir)
	wantEqual(t, rlLineAfter(t, lines, rlPending), `  docs/domain/un\u001b[31mlisted.md`)
	wantNoControl(t, lines)
}

func TestTheMountRowEveryControlCharacterFromU0000ToU009FPrintsInItsEscapeForm(t *testing.T) {
	// After them, characters that are not control characters, each written as it is: a
	// no-break space, format characters, the two separators, a byte order mark, U+FFFD,
	// a character beyond U+FFFF, a backslash and a quotation mark.
	const rest = "\u00a0\u061c\u200b\u200e\u202e\u2028\u2029\u2066\ufeff\ufffd\U0001f600\\\""
	var name, expected strings.Builder
	for code := rune(0); code < 0xa0; code++ {
		name.WriteRune(code)
		expected.WriteString(written(code))
	}
	lines, _ := runLines(t, "mounts", "status", "--root", rlHostWithMount(t, name.String()+rest))
	if len(lines) == 0 {
		t.Fatal("mounts status printed nothing")
	}
	wantEqual(t, lines[0], expected.String()+rest+rlRowTail)
	// The row and the reason under it: a line feed in the name does not split the row.
	if len(lines) != 2 {
		t.Fatalf("%d lines, want 2: %q", len(lines), lines)
	}
	wantEqual(t, lines[1], rlNoSource)
	wantNoControl(t, lines)
}

func TestALineWithNoControlCharacterPrintsVerbatim(t *testing.T) {
	// The federated host as committed.
	_, out := runLines(t, "mounts", "status", "--root", findingLayer(t, "multi-repo/core-context"))
	wantEqual(t, out, "acme-product-context"+rlRowTail+"\n"+rlNoSource+"\n")

	// The six characters `\u001b`, a backslash, quotation marks, U+00E9, U+200E, U+202E,
	// U+2066 and U+1F600 are not control characters: each is written as it is, and a
	// backslash is not doubled, on the row and on the checklist line that quotes the name.
	name := `acme\u001b back\slash "quote" ` + "\u00e9\u200e\u202e\u2066\U0001f600"
	dir := rlHostWithMount(t, name, "categories")
	row, _ := runLines(t, "mounts", "status", "--root", dir)
	if len(row) == 0 {
		t.Fatal("mounts status printed nothing")
	}
	wantEqual(t, row[0], name+rlRowTail)
	checklist, _ := runLines(t, "conformance", "--root", dir)
	rlWantLine(t, checklist, "FAIL    [federated] "+rlRouting+`: mount "`+name+`" lacks categories and/or topics or requiredWhen`)

	// The rejected index path shapes: each dangling line keeps its path as written, the
	// backslash included.
	lines, _ := runLines(t, "status", "--root", rlMonorepoWithEntries(t, `docs\bad.md`, "/abs/bad.md", "../up/bad.md"))
	at := slices.Index(lines, "Dangling index entries (listed but unresolved): 3")
	if at < 0 || at+4 > len(lines) {
		t.Fatalf("no three dangling lines:\n%s", strings.Join(lines, "\n"))
	}
	const invalid = " (must be a repository-relative POSIX path)"
	want := []string{
		`  docs/context/domain.md: line 4: invalid path "docs\bad.md"` + invalid,
		`  docs/context/domain.md: line 5: invalid path "/abs/bad.md"` + invalid,
		`  docs/context/domain.md: line 6: invalid path "../up/bad.md"` + invalid,
	}
	if got := lines[at+1 : at+4]; !slices.Equal(got, want) {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
}

func TestJSONIsUnchangedAControlCharacterKeepsItsJSONForm(t *testing.T) {
	dir := rlMonorepoWithEntries(t, rlMissing)
	detail := `entry "` + rlMissing + `" does not exist`

	_, document := runLines(t, "conformance", "--json", "--root", dir)
	if !strings.Contains(document, `mis\u001b[31msing.md`) || strings.Contains(document, "\x1b") {
		t.Fatalf("the JSON text holds the escape and no raw U+001B: %s", document)
	}
	var conformance struct {
		Items []struct {
			ID     string `json:"id"`
			Detail string `json:"detail"`
		} `json:"items"`
	}
	if err := json.Unmarshal([]byte(document), &conformance); err != nil {
		t.Fatalf("parse conformance --json: %v", err)
	}
	found := false
	for _, item := range conformance.Items {
		if item.ID == "categories" {
			found = true
			wantEqual(t, item.Detail, detail)
		}
	}
	if !found {
		t.Fatal("no categories item")
	}

	_, document = runLines(t, "status", "--json", "--root", dir)
	if !strings.Contains(document, `mis\u001b[31msing.md`) || strings.Contains(document, "\x1b") {
		t.Fatalf("the JSON text holds the escape and no raw U+001B: %s", document)
	}
	var status struct {
		Dangling []struct {
			Detail string `json:"detail"`
		} `json:"dangling"`
	}
	if err := json.Unmarshal([]byte(document), &status); err != nil {
		t.Fatalf("parse status --json: %v", err)
	}
	if len(status.Dangling) != 1 {
		t.Fatalf("%d dangling entries, want 1", len(status.Dangling))
	}
	wantEqual(t, status.Dangling[0].Detail, detail)

	_, document = runLines(t, "mounts", "status", "--json", "--root", rlHostWithMount(t, rlKinds))
	if !strings.Contains(document, `acme\u001b[2J\tname\nline`) || strings.Contains(document, "\x1b") {
		t.Fatalf("the JSON text holds the escapes and no raw U+001B: %s", document)
	}
	var mounts struct {
		Mounts []struct {
			Name string `json:"name"`
		} `json:"mounts"`
	}
	if err := json.Unmarshal([]byte(document), &mounts); err != nil {
		t.Fatalf("parse mounts status --json: %v", err)
	}
	if len(mounts.Mounts) != 1 {
		t.Fatalf("%d mounts, want 1", len(mounts.Mounts))
	}
	wantEqual(t, mounts.Mounts[0].Name, rlKinds)
}

func TestAByteThatIsNotUTF8FromAFilesContentPrintsAsUFFFD(t *testing.T) {
	dir := rlMonorepoWithEntries(t, "docs/domain/mis\x9b2Jsing.md")
	detail := "entry \"docs/domain/mis\ufffd2Jsing.md\" does not exist"

	statusLines, status := runLines(t, "status", "--root", dir)
	wantEqual(t, rlLineAfter(t, statusLines, rlDangling), "  docs/context/domain.md: "+detail)
	checklistLines, checklist := runLines(t, "conformance", "--root", dir)
	rlWantLine(t, checklistLines, "FAIL    [core] "+rlCategories+": "+detail)
	// Standard output is valid UTF-8 and holds no character from U+0080 to U+009F, so no
	// byte from 0x80 to 0x9F stands outside a UTF-8 sequence.
	for _, out := range []string{status, checklist} {
		if !utf8.ValidString(out) {
			t.Fatalf("standard output is not valid UTF-8: %q", out)
		}
		for _, r := range out {
			if r >= 0x80 && r <= 0x9f {
				t.Fatalf("standard output holds U+%04X: %q", r, out)
			}
		}
	}
}

func TestAByteThatIsNotUTF8FromAFilesNamePrintsAsUFFFD(t *testing.T) {
	dir := findingLayer(t, "monorepo")
	// No category index lists `docs/notes/`, so the file is unindexed.
	if err := writeLayerFile(dir, "docs/notes/un\x9b[31mlisted.md", "# Unlisted\n\nA document.\n"); err != nil {
		// macOS and Windows refuse a file name that is not UTF-8.
		t.Skipf("a file name that is not UTF-8 cannot be created on this platform: %v", err)
	}
	lines, out := runLines(t, "status", "--root", dir)
	wantEqual(t, rlLineAfter(t, lines, rlUnindexed), "  docs/notes/un\ufffd[31mlisted.md")
	if !utf8.ValidString(out) {
		t.Fatalf("standard output is not valid UTF-8: %q", out)
	}
}

// --- the context root `leji init` refuses ---

// rlInitInNewDir runs `leji init` into a directory that does not exist yet, the context
// root answered at the prompt: whether the directory was created, and the error.
func rlInitInNewDir(t *testing.T, root string) (bool, error) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "repo")
	answers := []string{"demo-context", "A demo context layer.", root, "Jo", "jo@acme.example", "y", "y", "y", "y", "y"}
	in := strings.NewReader(strings.Join(answers, "\n") + "\n")
	_, err := initcmd.InitLayer(initcmd.Options{Dir: dir, In: in, Out: io.Discard})
	_, statErr := os.Stat(dir)
	return !errors.Is(statErr, fs.ErrNotExist), err
}

// The `leji: ` prefix and the exit code are the CLI's, which parity compares. `--json`
// is a flag of the CLI and reaches no option here: the CLI prints this error and exits
// before it reads `--json`.
func TestTheRootEchoARefusedContextRootPrintsItsControlCharactersAsEscapes(t *testing.T) {
	const tail = ` is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab`
	// The root is echoed in JSON's form, which already writes U+0000 to U+001F as escapes;
	// U+007F and U+0080 to U+009F take the same form. U+202E is a format character, not a
	// control character, and is written as it is.
	for _, row := range []struct {
		root   string
		quoted string
	}{
		{"ctx\x7f\u009b\u202e #1", `"ctx\u007f\u009b` + "\u202e" + ` #1/"`},
		{"c\x1b[2Jt\u0085x #1", `"c\u001b[2Jt\u0085x #1/"`},
	} {
		created, err := rlInitInNewDir(t, row.root)
		if err == nil {
			t.Fatalf("%q: no error", row.root)
		}
		wantEqual(t, err.Error(), "context root "+row.quoted+tail)
		if controlCharacter.MatchString(err.Error()) {
			t.Fatalf("%q: the message holds a control character: %q", row.root, err.Error())
		}
		if created {
			t.Fatalf("%q: the target directory was created", row.root)
		}
	}
}

// --- the other lines of text output that carry text from the repository ---
//
// The error line that ends a command, and the lines of `mounts hydrate`, `mounts
// locate`, `status`, `freshness`, `route`, `index`, `agent`, `adopt`, `ci` and `export`
// that name a path, a manifest value, frontmatter text or git's configuration. Each
// writes its control characters in the form above, on standard output and standard
// error alike. The TypeScript and Python test files carry the same cases under the same
// names.

const (
	// rlValue is a value read from a manifest, frontmatter, git's configuration or a URL.
	rlValue      = "\x1b[2J\x7f\u009b"
	rlValueShown = `\u001b[2J\u007f\u009b`
	// rlDisk is part of a name that must exist on disk: every platform the suites run on
	// accepts it.
	rlDisk      = "\x7f\u009b"
	rlDiskShown = `\u007f\u009b`
)

// rlDiskNames is the disk fixture, and with U+001B added where this platform accepts
// that in a name.
func rlDiskNames(t *testing.T) []string {
	t.Helper()
	if err := os.WriteFile(filepath.Join(t.TempDir(), "probe\x1b"+rlDisk), nil, 0o644); err != nil {
		return []string{rlDisk}
	}
	return []string{rlDisk, "\x1b" + rlDisk}
}

// rlShown is text as a line of text output writes it.
func rlShown(text string) string {
	var b strings.Builder
	for _, r := range text {
		if r < 0xa0 {
			b.WriteString(written(r))
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// rlBoth is one run of the CLI in process, both streams captured, each as text and as
// the lines a terminal shows.
type rlBoth struct {
	code            int
	stdout, stderr  string
	lines, errLines []string
}

func rlRunBoth(t *testing.T, argv ...string) rlBoth {
	t.Helper()
	code, stdout, stderr := captureRun(t, argv)
	lines := func(text string) []string {
		l := strings.Split(text, "\n")
		return l[:len(l)-1]
	}
	return rlBoth{code: code, stdout: stdout, stderr: stderr, lines: lines(stdout), errLines: lines(stderr)}
}

// rlNoControl fails when a line of either stream holds a control character.
func rlNoControl(t *testing.T, r rlBoth) {
	t.Helper()
	wantNoControl(t, r.lines)
	wantNoControl(t, r.errLines)
}

// rlWantCode fails unless the run exited with want.
func rlWantCode(t *testing.T, r rlBoth, want int, label string) {
	t.Helper()
	if r.code != want {
		t.Fatalf("%s: exit %d, want %d\nstdout:\n%s\nstderr:\n%s", label, r.code, want, r.stdout, r.stderr)
	}
}

// rlGit runs git in dir, with an identity for any commit it makes.
func rlGit(t *testing.T, dir, input string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.name=T", "-c", "user.email=t@example.com"}, args...)...)
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %q: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

// rlDistThroughLink is the monorepo example whose `.leji/dist` is a link to the
// directory name at the root, holding files; false where this platform cannot make the
// link.
func rlDistThroughLink(t *testing.T, name string, files ...string) (string, bool) {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	for _, file := range files {
		if err := writeLayerFile(dir, name+"/"+file, "kept\n"); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(dir, name), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, ".leji"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("..", name), filepath.Join(dir, ".leji", "dist")); err != nil {
		return "", false
	}
	return dir, true
}

// rlMonorepoWithStoredEntry is the monorepo example with one more entry in its stored
// index, at entryPath.
func rlMonorepoWithStoredEntry(t *testing.T, entryPath string) string {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	at := filepath.Join(dir, "docs", "context-index.json")
	data, err := os.ReadFile(at)
	if err != nil {
		t.Fatal(err)
	}
	var index map[string]any
	if err := json.Unmarshal(data, &index); err != nil {
		t.Fatal(err)
	}
	index["entries"] = append(index["entries"].([]any), map[string]any{
		"id":           "gone",
		"path":         entryPath,
		"title":        "Gone",
		"category":     "domain",
		"kind":         "intent",
		"lastModified": "2026-06-17",
		"contentHash":  "sha256:0000000000000000",
	})
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(index); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(at, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

// rlCommittedLayer is the monorepo example in a git repository of its own, with its
// first commit.
func rlCommittedLayer(t *testing.T) string {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	rlGit(t, dir, "", "init", "-q")
	rlGit(t, dir, "", "add", "-A")
	rlGit(t, dir, "", "commit", "-q", "-m", "seed")
	return dir
}

// rlLayerUnderRoot is the monorepo example with its context root moved to rootName,
// every path that names it rewritten, and a `CLAUDE.md` that does not redirect to the
// boot profile.
func rlLayerUnderRoot(t *testing.T, rootName string) string {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	if rootName != "docs" {
		if err := os.Rename(filepath.Join(dir, "docs"), filepath.Join(dir, rootName)); err != nil {
			t.Fatal(err)
		}
	}
	for _, rel := range []string{"leji.json", "context-index.json", "context/domain.md", "context/system.md", "context/decisions.md"} {
		at := filepath.Join(dir, rootName, filepath.FromSlash(rel))
		if rel == "leji.json" {
			at = filepath.Join(dir, rel)
		}
		// JSON text takes the name in its own escaped form.
		name := rootName
		if strings.HasSuffix(rel, ".json") {
			quoted := jsonString(t, rootName)
			name = quoted[1 : len(quoted)-1]
		}
		data, err := os.ReadFile(at)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(at, []byte(strings.ReplaceAll(string(data), "docs/", name+"/")), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("# Notes\n\nPost to the ledger only.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestTheErrorLineAMessageHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	dir, ok := rlDistThroughLink(t, "out"+rlDisk+"dir", "kept.txt")
	if !ok {
		t.Skip("this platform cannot make a symbolic link")
	}
	for _, flags := range [][]string{nil, {"--json"}} {
		label := strings.Join(flags, " ")
		r := rlRunBoth(t, append(append([]string{"export"}, flags...), "--root", dir)...)
		wantEqual(t, r.stderr, `leji: refusing to build the viewer into "out`+rlDiskShown+`dir": the target exists and is neither empty nor a previous viewer export; remove it or pick another --out`+"\n")
		wantEqual(t, r.stdout, "")
		rlWantCode(t, r, 2, label)
		rlNoControl(t, r)
	}
}

func TestTheHydrateRowAMountNameHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	r := rlRunBoth(t, "mounts", "hydrate", "--root", rlHostWithMount(t, rlKinds))
	if len(r.lines) == 0 {
		t.Fatalf("mounts hydrate printed nothing:\n%s", r.stderr)
	}
	wantEqual(t, r.lines[0], `unavailable acme\u001b[2J\tname\nline\u007f\u009bcontext: no reachable object store holds the pin (declare a hint, or pass --fetch)`)
	rlWantCode(t, r, 0, "hydrate")
	rlNoControl(t, r)
}

func TestTheLocateLinesAMountNameHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	r := rlRunBoth(t, "mounts", "locate", rlKinds, "--root", rlHostWithMount(t, rlKinds))
	if len(r.lines) == 0 {
		t.Fatalf("mounts locate printed nothing:\n%s", r.stderr)
	}
	wantEqual(t, r.lines[0], "name: "+rlShown(rlKinds))
	rlWantLine(t, r.lines, "path: (not hydrated)")
	rlWantCode(t, r, 1, "locate")
	rlNoControl(t, r)
}

func TestTheStaleLineAStoredIndexEntryHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	r := rlRunBoth(t, "status", "--root", rlMonorepoWithStoredEntry(t, "docs/domain/go"+rlValue+"ne.md"))
	wantEqual(t, rlLineAfter(t, r.lines, "Stale index entries (in stored index, no longer resolved): 1"),
		"  docs/domain/go"+rlValueShown+"ne.md")
	rlWantCode(t, r, 0, "status")
	rlNoControl(t, r)
}

func TestTheShadowedAndSkippedLinesAPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	for _, name := range rlDiskNames(t) {
		t.Logf("name %q", name)
		sub := "docs/domain/di" + name + "r"
		dir := rlMonorepoWithEntries(t, sub+"/", sub+"/a.md")
		if err := writeLayerFile(dir, sub+"/README.md", "# Readme\n"); err != nil {
			t.Fatal(err)
		}
		if err := writeLayerFile(dir, sub+"/a.md", "# A\n\nA document.\n"); err != nil {
			t.Fatal(err)
		}
		r := rlRunBoth(t, "status", "--root", dir)
		wantEqual(t, rlLineAfter(t, r.lines, "Shadowed selectors (fully displaced by more-specific ones): 1"),
			"  docs/context/domain.md: "+rlShown(sub)+"/")
		wantEqual(t, rlLineAfter(t, r.lines, "READMEs skipped by directory expansion (govern with an explicit entry, or leave as reference): 1"),
			"  docs/context/domain.md: "+rlShown(sub)+"/README.md")
		rlWantCode(t, r, 0, "status")
		rlNoControl(t, r)
	}
}

func TestTheProjectionLineACommittedPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	// A path that is not UTF-8 is committed through git's index, so no platform is asked
	// to hold the name on disk; the projection is judged against the commit.
	dir := rlCommittedLayer(t)
	blob := rlGit(t, dir, "# X\n", "hash-object", "-w", "--stdin")
	entry := "100644 " + blob + "\tdocs/domain/x\x1b[2J\x9b.md\x00"
	rlGit(t, dir, entry, "update-index", "-z", "--index-info")
	rlGit(t, dir, "", "commit", "-q", "-m", "x")
	head := rlGit(t, dir, "", "rev-parse", "HEAD")
	r := rlRunBoth(t, "status", "--root", dir)
	rlWantLine(t, r.lines, "Projection (as a mounted sibling, at "+head[:12]+`): FAILS: non-UTF-8 path in the pinned tree: docs/domain/x\u001b[2J`+"\ufffd.md")
	rlNoControl(t, r)
}

func TestTheUpcomingLineADocumentPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	date := time.Now().UTC().Add(7 * 24 * time.Hour).Format("2006-01-02")
	for _, name := range rlDiskNames(t) {
		t.Logf("name %q", name)
		dir := findingLayer(t, "monorepo")
		rel := "docs/domain/up" + name + "coming.md"
		text := "---\nsummary: Upcoming.\nfreshness:\n  reviewAfter: " + date + "\n---\n\n# Upcoming\n\nA document.\n"
		if err := writeLayerFile(dir, rel, text); err != nil {
			t.Fatal(err)
		}
		r := rlRunBoth(t, "freshness", "--root", dir)
		rlWantLine(t, r.lines, "upcoming "+rlShown(rel)+": review after "+date)
		rlWantCode(t, r, 0, "freshness")
		rlNoControl(t, r)
	}
}

// rlRoutedHost is the federated host with its mount named rlKinds, its decision
// record's `id` holding the value fixture, and a domain document at docRel.
func rlRoutedHost(t *testing.T, docRel string) string {
	t.Helper()
	dir := rlHostWithMount(t, rlKinds)
	record := filepath.Join(dir, "docs", "decisions", "0001-adopt-leji.md")
	data, err := os.ReadFile(record)
	if err != nil {
		t.Fatal(err)
	}
	text := regexp.MustCompile(`(?m)^id: .*$`).ReplaceAllLiteralString(string(data), `id: "adopt\u001b[2J\u007f\u009bleji"`)
	if err := os.WriteFile(record, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writeLayerFile(dir, docRel, "---\nsummary: A note.\n---\n\n# Note\n\nA document.\n"); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestTheRouteLinesPathsADecisionsIdAndAMountNameHoldingControlCharactersPrintAsEscapes(t *testing.T) {
	for _, name := range rlDiskNames(t) {
		t.Logf("name %q", name)
		doc := "docs/domain/no" + name + "te.md"
		r := rlRunBoth(t, "route", "--categories", "domain,governance", "--root", rlRoutedHost(t, doc))
		rlWantLine(t, r.lines, "   "+rlShown(doc)+" [domain]")
		rlWantLine(t, r.lines, "   adopt"+rlValueShown+"leji [accepted] (category)")
		rlWantLine(t, r.lines, "   "+rlShown(rlKinds)+" @ 7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1")
		rlWantCode(t, r, 0, "route")
		rlNoControl(t, r)
	}
}

func TestTheSummaryLineAnIndexPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	for _, name := range rlDiskNames(t) {
		t.Logf("name %q", name)
		dir := findingLayer(t, "monorepo")
		rel := "docs/x" + name + "context-index.json"
		rlEditManifest(t, dir, func(m map[string]any) {
			m["machine"].(map[string]any)["indexPath"] = rel
		})
		r := rlRunBoth(t, "index", "--root", dir)
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("the index was not written: %v\n%s%s", err, r.stdout, r.stderr)
		}
		var index struct {
			Entries []json.RawMessage `json:"entries"`
		}
		if err := json.Unmarshal(data, &index); err != nil {
			t.Fatal(err)
		}
		rlWantLine(t, r.lines, fmt.Sprintf("ok (0 errors, 0 warnings; written: %s, entries: %d)", rlShown(rel), len(index.Entries)))
		rlWantCode(t, r, 0, "index")
		rlNoControl(t, r)
	}
}

func TestTheAgentLinesAProfilePathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	for _, name := range rlDiskNames(t) {
		t.Logf("name %q", name)
		dir := findingLayer(t, "monorepo")
		profiles := "docs/ag" + name + "ents/"
		rlEditManifest(t, dir, func(m map[string]any) {
			m["machine"].(map[string]any)["agentProfilesPath"] = profiles
		})
		r := rlRunBoth(t, "agent", "--name", "reviewer", "--root", dir)
		if len(r.lines) == 0 {
			t.Fatalf("agent printed nothing:\n%s", r.stderr)
		}
		wantEqual(t, r.lines[0], "Wrote "+rlShown(profiles)+"reviewer.md")
		rlWantCode(t, r, 0, "agent")
		rlNoControl(t, r)
	}
}

func TestTheAdoptLinesAContextRootAndABootProfilePathHoldingControlCharactersPrintAsEscapes(t *testing.T) {
	for _, name := range rlDiskNames(t) {
		t.Logf("name %q", name)
		// The same run over a context root named `docs` gives every line; the fixture's run
		// gives the same lines with the root written as text output writes it.
		root := "do" + name + "cs"
		for _, flags := range [][]string{{"--dry-run"}, nil} {
			label := strings.Join(flags, " ")
			plain := rlRunBoth(t, append(append([]string{"adopt", "--wire-adapters"}, flags...), "--dir", rlLayerUnderRoot(t, "docs"))...)
			r := rlRunBoth(t, append(append([]string{"adopt", "--wire-adapters"}, flags...), "--dir", rlLayerUnderRoot(t, root))...)
			want := make([]string, len(plain.lines))
			for i, l := range plain.lines {
				want[i] = strings.ReplaceAll(l, "docs/", rlShown(root)+"/")
			}
			if !slices.Equal(r.lines, want) {
				t.Fatalf("%s: got\n%s\nwant\n%s", label, strings.Join(r.lines, "\n"), strings.Join(want, "\n"))
			}
			if len(flags) == 0 {
				rlWantLine(t, r.lines, "Wired CLAUDE.md to redirect to "+rlShown(root)+"/boot-profile.md.")
			}
			rlWantCode(t, r, plain.code, label)
			rlNoControl(t, r)
		}
	}
}

// rlGitLayer is the monorepo example in a git repository whose hooks path is hooksPath.
func rlGitLayer(t *testing.T, hooksPath string) string {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	rlGit(t, dir, "", "init", "-q")
	rlGit(t, dir, "", "config", "core.hooksPath", hooksPath)
	return dir
}

func TestTheHookLinesAHooksPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	plain := rlRunBoth(t, "ci", "--hooks", "--root", rlGitLayer(t, "hookdir"))
	for _, name := range rlDiskNames(t) {
		t.Logf("name %q", name)
		r := rlRunBoth(t, "ci", "--hooks", "--root", rlGitLayer(t, "hook"+name+"dir"))
		want := make([]string, len(plain.lines))
		for i, l := range plain.lines {
			want[i] = strings.ReplaceAll(l, "hookdir", "hook"+rlShown(name)+"dir")
		}
		if !slices.Equal(r.lines, want) {
			t.Fatalf("got\n%s\nwant\n%s", strings.Join(r.lines, "\n"), strings.Join(want, "\n"))
		}
		if len(r.lines) == 0 || !strings.Contains(r.lines[0], "hook"+rlShown(name)+"dir") {
			t.Fatalf("the hook line does not name the path:\n%s", r.stdout)
		}
		rlWantCode(t, r, 0, "ci --hooks")
		rlNoControl(t, r)
	}
}

// rlLayerWithOrigin is the monorepo example in a git repository whose origin remote is url.
func rlLayerWithOrigin(t *testing.T, url string) string {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	rlGit(t, dir, "", "init", "-q")
	rlGit(t, dir, "", "remote", "add", "origin", url)
	return dir
}

func TestTheOriginLineAnOriginURLHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	dir := rlLayerWithOrigin(t, "https://github.com/acme/"+rlValue+".git")
	r := rlRunBoth(t, "ci", "--root", dir)
	if len(r.lines) == 0 {
		t.Fatalf("ci printed nothing:\n%s", r.stderr)
	}
	wantEqual(t, r.lines[0], "No --provider given; origin remote (https://github.com/acme/"+rlValueShown+".git) → github.")
	if entries, err := os.ReadDir(filepath.Join(dir, ".github", "workflows")); err != nil || len(entries) == 0 {
		t.Fatalf("the workflow is not written: %v", err)
	}
	rlWantCode(t, r, 0, "ci")
	rlNoControl(t, r)
}

func TestTheExportLineAnOutputReachedThroughALinkPrintsTheLinkTargetsNameAsEscapes(t *testing.T) {
	dir, ok := rlDistThroughLink(t, "out"+rlDisk+"dir")
	if !ok {
		t.Skip("this platform cannot make a symbolic link")
	}
	r := rlRunBoth(t, "export", "--root", dir)
	if len(r.lines) == 0 {
		t.Fatalf("export printed nothing:\n%s", r.stderr)
	}
	wantEqual(t, r.lines[0], "Exported the static viewer to out"+rlDiskShown+"dir/")
	rlWantCode(t, r, 0, "export")
	rlNoControl(t, r)
	j := rlRunBoth(t, "export", "--json", "--root", dir)
	var doc struct {
		Out string `json:"out"`
	}
	if err := json.Unmarshal([]byte(j.stdout), &doc); err != nil {
		t.Fatalf("parse --json: %v\n%s", err, j.stdout)
	}
	wantEqual(t, doc.Out, "out"+rlDisk+"dir")
	rlWantCode(t, j, 0, "export --json")
}

// rlLinkIntoWork is the monorepo example with a link at linkRel to a file under
// `.leji/work/`; false where this platform cannot make the link.
func rlLinkIntoWork(t *testing.T, linkRel string) (string, bool) {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	if err := writeLayerFile(dir, ".leji/work/private.md", "# Private\n\nA working note.\n"); err != nil {
		t.Fatal(err)
	}
	at := filepath.Join(dir, filepath.FromSlash(linkRel))
	target, err := filepath.Rel(filepath.Dir(at), filepath.Join(dir, ".leji", "work", "private.md"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, at); err != nil {
		return "", false
	}
	return dir, true
}

func TestTheSkippedLineAContentPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	for _, name := range rlDiskNames(t) {
		t.Logf("name %q", name)
		dir, ok := rlLinkIntoWork(t, "docs/li"+name+"nk.md")
		if !ok {
			t.Skip("this platform cannot make a symbolic link")
		}
		r := rlRunBoth(t, "export", "--root", dir)
		// The line names the source by its path under the context root.
		rlWantLine(t, r.errLines, "skipped li"+rlShown(name)+"nk.md: resolves into .leji/work (private); not served or exported")
		rlWantCode(t, r, 0, "export")
		rlNoControl(t, r)
	}
}

// rlIdentityRepository is a fresh repository with one commit, its own configuration's
// user.name and user.email set to value.
func rlIdentityRepository(t *testing.T, value string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "repo")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	rlGit(t, dir, "", "init", "-q")
	rlGit(t, dir, "", "config", "user.name", value)
	rlGit(t, dir, "", "config", "user.email", value)
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Repo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("git", "add", "-A")
	cmd.Dir = dir
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	rlGit(t, dir, "", "commit", "-q", "-m", "seed")
	return dir
}

// rlGitOnly is a PATH that holds git and nothing else.
func rlGitOnly(t *testing.T) string {
	t.Helper()
	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.Symlink(git, filepath.Join(dir, filepath.Base(git))); err != nil {
		return filepath.Dir(git)
	}
	return dir
}

func TestTheInitQuestionsAGitIdentityHoldingControlCharactersIsShownAsEscapes(t *testing.T) {
	dir := rlIdentityRepository(t, rlValue)
	var stdout, stderr bytes.Buffer
	// Run inside the repository, whose own configuration git reads for the defaults.
	// Every question takes its default.
	ended := pipeRun{
		args: []string{"init", "--dir", dir}, dir: dir, path: rlGitOnly(t),
		stdin: strings.NewReader(strings.Repeat("\n", 12)), stdout: &stdout, stderr: &stderr,
	}.start(t).wait(t)
	out := stdout.String()
	if !strings.Contains(out, "Primary owner (name) ("+rlValueShown+"): ") ||
		!strings.Contains(out, "Primary owner (contact) ("+rlValueShown+"): ") {
		t.Fatalf("the questions do not show the defaults as escapes:\n%q", out)
	}
	wantNoControl(t, strings.Split(out, "\n"))
	data, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatalf("leji.json: %v\n%s", err, stderr.String())
	}
	var m struct {
		Owners struct {
			Primary struct {
				Name    string `json:"name"`
				Contact string `json:"contact"`
			} `json:"primary"`
		} `json:"owners"`
	}
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, m.Owners.Primary.Name, rlValue)
	wantEqual(t, m.Owners.Primary.Contact, rlValue)
	if ended.code != 0 {
		t.Fatalf("exit %d\n%s", ended.code, stderr.String())
	}
}

func TestTheAgentRefusalAProfilePathHoldingControlCharactersIsNamedAsEscapesInTheSameForms(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "outside.md")
	if err := os.WriteFile(outside, []byte("# Outside\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var dir, profiles string
	// The value fixture, or the disk fixture where this platform refuses U+001B in a name.
	for _, part := range []string{rlValue, rlDisk} {
		dir = findingLayer(t, "monorepo")
		profiles = "docs/ag" + part + "ents/"
		if err := os.Mkdir(filepath.Join(dir, filepath.FromSlash(profiles)), 0o755); err == nil {
			break
		}
		profiles = ""
	}
	t.Logf("profiles %q", profiles)
	rlEditManifest(t, dir, func(m map[string]any) {
		m["machine"].(map[string]any)["agentProfilesPath"] = profiles
	})
	if err := os.Symlink(outside, filepath.Join(dir, filepath.FromSlash(profiles), "reviewer.md")); err != nil {
		t.Skip("this platform cannot make a symbolic link")
	}
	manifestBytes, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, flags := range [][]string{nil, {"--json"}} {
		label := strings.Join(flags, " ")
		r := rlRunBoth(t, append(append([]string{"agent", "--name", "reviewer"}, flags...), "--root", dir)...)
		wantEqual(t, r.stderr, `leji: refusing to write through a symlink that escapes the target: "`+rlShown(profiles)+`reviewer.md"`+"\n")
		wantEqual(t, r.stdout, "")
		rlWantCode(t, r, 2, label)
		rlNoControl(t, r)
		if data, _ := os.ReadFile(outside); string(data) != "# Outside\n" {
			t.Fatalf("%s: the file outside the root was written", label)
		}
		if data, _ := os.ReadFile(filepath.Join(dir, "leji.json")); !bytes.Equal(data, manifestBytes) {
			t.Fatalf("%s: leji.json was written", label)
		}
	}
}

// --- what stays as it is ---

// rlStrings is every string a JSON document holds, at any depth.
func rlStrings(value any) []string {
	switch v := value.(type) {
	case string:
		return []string{v}
	case []any:
		var out []string
		for _, item := range v {
			out = append(out, rlStrings(item)...)
		}
		return out
	case map[string]any:
		var out []string
		for _, item := range v {
			out = append(out, rlStrings(item)...)
		}
		return out
	}
	return nil
}

func TestJSONIsUnchangedForEachOfTheseCommands(t *testing.T) {
	type jsonCase struct {
		label string
		args  []string
		holds string
		code  int
	}
	cases := []jsonCase{
		{"hydrate", []string{"mounts", "hydrate", "--root", rlHostWithMount(t, rlKinds)}, rlKinds, 0},
		{"locate", []string{"mounts", "locate", rlKinds, "--root", rlHostWithMount(t, rlKinds)}, rlKinds, 1},
		{"status", []string{"status", "--root", rlMonorepoWithStoredEntry(t, "docs/domain/go"+rlValue+"ne.md")}, "docs/domain/go" + rlValue + "ne.md", 0},
		{"route", []string{"route", "--categories", "domain,governance", "--root", rlRoutedHost(t, "docs/domain/no"+rlDisk+"te.md")}, "adopt" + rlValue + "leji", 0},
		{"ci --hooks", []string{"ci", "--hooks", "--root", rlGitLayer(t, "hook"+rlDisk+"dir")}, "hook" + rlDisk + "dir", 0},
		{"adopt", []string{"adopt", "--wire-adapters", "--dir", rlLayerUnderRoot(t, "do"+rlDisk+"cs")}, "do" + rlDisk + "cs/", 0},
	}
	freshness := findingLayer(t, "monorepo")
	date := time.Now().UTC().Add(7 * 24 * time.Hour).Format("2006-01-02")
	if err := writeLayerFile(freshness, "docs/domain/up"+rlDisk+"coming.md",
		"---\nsummary: U.\nfreshness:\n  reviewAfter: "+date+"\n---\n\n# U\n\nA document.\n"); err != nil {
		t.Fatal(err)
	}
	cases = append(cases, jsonCase{"freshness", []string{"freshness", "--root", freshness}, "up" + rlDisk + "coming", 0})
	index := findingLayer(t, "monorepo")
	rlEditManifest(t, index, func(m map[string]any) {
		m["machine"].(map[string]any)["indexPath"] = "docs/x" + rlDisk + "context-index.json"
	})
	cases = append(cases, jsonCase{"index", []string{"index", "--root", index}, "x" + rlDisk + "context", 0})
	agent := findingLayer(t, "monorepo")
	rlEditManifest(t, agent, func(m map[string]any) {
		m["machine"].(map[string]any)["agentProfilesPath"] = "docs/ag" + rlDisk + "ents/"
	})
	cases = append(cases, jsonCase{"agent", []string{"agent", "--name", "reviewer", "--root", agent}, "ag" + rlDisk + "ents", 0})
	if exported, ok := rlDistThroughLink(t, "out"+rlDisk+"dir"); ok {
		cases = append(cases, jsonCase{"export", []string{"export", "--root", exported}, "out" + rlDisk + "dir", 0})
	}
	for _, c := range cases {
		r := rlRunBoth(t, append(c.args, "--json")...)
		var doc any
		if err := json.Unmarshal([]byte(r.stdout), &doc); err != nil {
			t.Fatalf("%s: not one JSON document: %v\n%s%s", c.label, err, r.stdout, r.stderr)
		}
		if !slices.ContainsFunc(rlStrings(doc), func(s string) bool { return strings.Contains(s, c.holds) }) {
			t.Fatalf("%s: the document does not hold %q:\n%s", c.label, c.holds, r.stdout)
		}
		rlWantCode(t, r, c.code, c.label)
	}
}

func TestTheLibrarysPlanAndClosingTextAreUnchangedRenderWritePlanAndEnteringAdoptedReturnAPathAsItIs(t *testing.T) {
	rel := "do" + rlValue + "cs/governance/CLAUDE.md"
	plan := writeplan.Render([]writeplan.PlanEntry{{Rel: rel, Status: writeplan.Create}})
	rlWantLine(t, strings.Split(plan, "\n"), "   create      "+rel)
	load := manifest.LoadManifest(rlLayerUnderRoot(t, "do"+rlDisk+"cs"))
	if load.Manifest == nil {
		t.Fatalf("the manifest does not load: %v", load.Findings)
	}
	m := *load.Manifest
	m.BootProfilePath = "do" + rlValue + "cs/boot-profile.md"
	result := initcmd.AdoptResult{Result: initcmd.Result{Manifest: &m}, WiredOnly: true, Wired: []string{"CLAU" + rlValue + "DE.md"}}
	rlWantLine(t, strings.Split(initcmd.EnteringAdopted(result), "\n"),
		"Wired CLAU"+rlValue+"DE.md to redirect to do"+rlValue+"cs/boot-profile.md.")
}

func TestTheClosingTextKeepsItsOwnLines(t *testing.T) {
	plain := rlRunBoth(t, "adopt", "--wire-adapters", "--dir", rlLayerUnderRoot(t, "docs"))
	r := rlRunBoth(t, "adopt", "--wire-adapters", "--dir", rlLayerUnderRoot(t, "do"+rlDisk+"cs"))
	closing := func(lines []string) []string {
		at := slices.IndexFunc(lines, func(l string) bool { return strings.HasPrefix(l, "Wired ") })
		if at < 0 {
			return nil
		}
		return lines[at:]
	}
	if len(closing(plain.lines)) <= 1 {
		t.Fatalf("the closing text is not several lines:\n%s", plain.stdout)
	}
	if got, want := len(closing(r.lines)), len(closing(plain.lines)); got != want {
		t.Fatalf("the closing text holds %d lines, want %d:\n%s", got, want, r.stdout)
	}
}

func TestTheExportAndInitCalledWithNoLinePrinterOrQuestionFormWriteAsBefore(t *testing.T) {
	dir, ok := rlLinkIntoWork(t, "docs/li"+rlDisk+"nk.md")
	if !ok {
		t.Skip("this platform cannot make a symbolic link")
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatalf("the manifest does not load: %v", load.Findings)
	}
	orig := os.Stderr
	rErr, wErr, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stderr = wErr
	_, berr := export.BuildViewer(dir, load.Manifest, "", export.Options{})
	wErr.Close()
	os.Stderr = orig
	stderr := drain(rErr)
	if berr != nil {
		t.Fatal(berr)
	}
	if !strings.Contains(stderr, "skipped li"+rlDisk+"nk.md: resolves into .leji/work (private); not served or exported\n") {
		t.Fatalf("standard error:\n%q", stderr)
	}

	// InitLayer with no question form, run inside the repository whose own configuration
	// git reads: the question shows the default as it is.
	repo := filepath.Join(t.TempDir(), "repo")
	if err := os.Mkdir(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	rlGit(t, repo, "", "init", "-q")
	rlGit(t, repo, "", "config", "user.name", rlValue)
	chdirTo(t, repo)
	var out bytes.Buffer
	if _, err := initcmd.InitLayer(initcmd.Options{
		Dir: repo, DryRun: true, In: strings.NewReader(strings.Repeat("\n", 12)), Out: &out,
	}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "Primary owner (name) ("+rlValue+"): ") {
		t.Fatalf("the question:\n%q", out.String())
	}
}

func TestTheSummaryLineWithNoExtrasPrintsAsBefore(t *testing.T) {
	r := rlRunBoth(t, "validate", "--root", rlCommittedLayer(t))
	if len(r.lines) == 0 {
		t.Fatalf("validate printed nothing:\n%s", r.stderr)
	}
	wantEqual(t, r.lines[len(r.lines)-1], "ok (0 errors, 0 warnings)")
	rlWantCode(t, r, 0, "validate")
}
