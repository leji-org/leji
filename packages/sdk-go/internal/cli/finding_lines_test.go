package cli

// A finding's line in text output. Mirrors packages/sdk/test/finding-lines.test.ts. A
// finding's path, message and detail can hold text taken from a file or a file name, and
// a terminal obeys a control character it is sent, so every control character in the
// line is written as an escape, in the form `--json` uses, and a finding with none
// prints verbatim. Each case runs the CLI in process on a temp copy of an example.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/jsonenc"
)

// controlCharacter matches U+0000 to U+001F, U+007F and U+0080 to U+009F: the characters
// text output escapes.
var controlCharacter = regexp.MustCompile("[\\x{0}-\\x{1f}\\x{7f}-\\x{9f}]")

const nameLine = "declares a name no leji-mounts entry could carry: the value carries a control or line-separator character"

// findingLayer is a temp copy of the example under examples/<rel>.
func findingLayer(t *testing.T, rel string) string {
	t.Helper()
	dir := t.TempDir()
	copyTree(t, filepath.Join(repoRoot(t), "examples", filepath.FromSlash(rel)), dir)
	return dir
}

// replaceInFile replaces the one occurrence of old in the file at rel.
func replaceInFile(t *testing.T, dir, rel, old, replacement string) {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(rel))
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	if n := strings.Count(string(data), old); n != 1 {
		t.Fatalf("%s holds %q %d times, not once", rel, old, n)
	}
	if err := os.WriteFile(p, []byte(strings.Replace(string(data), old, replacement, 1)), 0o644); err != nil {
		t.Fatalf("write %s: %v", rel, err)
	}
}

// jsonString is s as a JSON string, as the reference writes it.
func jsonString(t *testing.T, s string) string {
	t.Helper()
	b, err := jsonenc.Marshal(s)
	if err != nil {
		t.Fatalf("marshal %q: %v", s, err)
	}
	return string(b)
}

// hostWithMount is the federated host with its one declared mount renamed to name.
func hostWithMount(t *testing.T, name string) string {
	t.Helper()
	dir := findingLayer(t, "multi-repo/core-context")
	replaceInFile(t, dir, "leji.json", `"name": "acme-product-context"`, `"name": `+jsonString(t, name))
	return dir
}

func writeLayerFile(dir, rel, text string) error {
	p := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	return os.WriteFile(p, []byte(text), 0o644)
}

// runLines runs the CLI in process: each line it wrote, without its line ending, and the
// text of its standard output.
func runLines(t *testing.T, argv ...string) ([]string, string) {
	t.Helper()
	_, out, _ := captureRun(t, argv)
	lines := strings.Split(out, "\n")
	return lines[:len(lines)-1], out
}

// lineOf is the one line that starts with prefix, or "".
func lineOf(t *testing.T, lines []string, prefix string) string {
	t.Helper()
	var found []string
	for _, l := range lines {
		if strings.HasPrefix(l, prefix) {
			found = append(found, l)
		}
	}
	if len(found) > 1 {
		t.Fatalf("%d lines start with %q", len(found), prefix)
	}
	if len(found) == 0 {
		return ""
	}
	return found[0]
}

// withControl is the lines that hold a control character. A line's own ending is not
// part of it.
func withControl(lines []string) []string {
	var out []string
	for _, l := range lines {
		if controlCharacter.MatchString(l) {
			out = append(out, l)
		}
	}
	return out
}

// written is how text output writes one code point from U+0000 to U+009F, as the
// contract states it: the five short forms, a backslash, `u` and four lowercase
// hexadecimal digits for every other control character, and a printable character as it
// is.
func written(code rune) string {
	if code >= 0x20 && code < 0x7f {
		return string(code)
	}
	switch code {
	case 0x08:
		return `\b`
	case 0x09:
		return `\t`
	case 0x0a:
		return `\n`
	case 0x0c:
		return `\f`
	case 0x0d:
		return `\r`
	}
	return fmt.Sprintf(`\u%04x`, code)
}

// printed is what printFindings writes for fs.
func printed(t *testing.T, fs []findings.Finding) string {
	t.Helper()
	orig := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	os.Stdout = w
	printFindings(fs)
	w.Close()
	os.Stdout = orig
	return drain(r)
}

func wantEqual(t *testing.T, got, want string) {
	t.Helper()
	if got != want {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
}

func wantNoControl(t *testing.T, lines []string) {
	t.Helper()
	if held := withControl(lines); len(held) > 0 {
		t.Fatalf("lines holding a control character: %q", held)
	}
}

func TestFindingLinesAMountNameHoldingU001BPrintsAsAnEscape(t *testing.T) {
	dir := hostWithMount(t, "acme\x1b[2Jcontext")
	lines, _ := runLines(t, "validate", "--root", dir)
	wantEqual(t, lineOf(t, lines, "error   mount-name-line "),
		`error   mount-name-line leji.json: mount "acme\u001b[2Jcontext" `+nameLine)
	wantNoControl(t, lines)
}

func TestFindingLinesEveryControlCharacterFromU0000ToU009FPrintsInItsEscapeForm(t *testing.T) {
	// For U+0000 to U+001F the form is the one this SDK's JSON writer gives, so the two
	// outputs spell a character one way.
	for code := rune(0); code < 0x20; code++ {
		quoted := jsonString(t, string(code))
		wantEqual(t, written(code), quoted[1:len(quoted)-1])
	}
	var name, expected strings.Builder
	name.WriteString("T")
	expected.WriteString("T")
	for code := rune(0); code < 0xa0; code++ {
		name.WriteRune(code)
		expected.WriteString(written(code))
	}
	name.WriteString("Z")
	expected.WriteString("Z")
	dir := hostWithMount(t, name.String())
	lines, out := runLines(t, "validate", "--root", dir)
	wantEqual(t, lineOf(t, lines, "error   mount-name-line "),
		`error   mount-name-line leji.json: mount "`+expected.String()+`" `+nameLine)
	wantNoControl(t, lines)
	// A line feed in a finding does not split it, so the count of lines is the count
	// of findings and the summary.
	_, document := runLines(t, "validate", "--json", "--root", dir)
	var payload struct {
		Findings []json.RawMessage `json:"findings"`
	}
	if err := json.Unmarshal([]byte(document), &payload); err != nil {
		t.Fatalf("parse --json: %v", err)
	}
	if got, want := strings.Count(out, "\n"), len(payload.Findings)+1; got != want {
		t.Fatalf("%d lines, want %d", got, want)
	}
}

func TestFindingLinesAPathFromLejiJSONHoldingU001BPrintsAsAnEscape(t *testing.T) {
	dir := findingLayer(t, "monorepo")
	replaceInFile(t, dir, "leji.json", `"thought-partner": "docs/agents/thought-partner.md"`,
		`"thought-partner": `+jsonString(t, "docs/agents/th\x1b[31mought.md"))
	lines, _ := runLines(t, "validate", "--root", dir)
	wantEqual(t, lineOf(t, lines, "error   missing-declared-file "),
		`error   missing-declared-file docs/agents/th\u001b[31mought.md: agents.thought-partner profile declared in leji.json does not exist`)
	wantNoControl(t, lines)
}

func TestFindingLinesAPathFromAFileNameHoldingU001BPrintsAsAnEscape(t *testing.T) {
	dir := findingLayer(t, "monorepo")
	if err := writeLayerFile(dir, "docs/domain/a\x1b[31mb.md", "---\nkind: bogus\n---\n\n# A\n\n[x](./nowhere.md)\n"); err != nil {
		// Windows refuses a control character in a file name.
		t.Skipf("this platform refuses U+001B in a file name: %v", err)
	}
	lines, _ := runLines(t, "validate", "--root", dir)
	wantEqual(t, lineOf(t, lines, "error   kind-invalid "),
		`error   kind-invalid docs/domain/a\u001b[31mb.md: frontmatter kind must be intent or record; got "bogus"`)
	wantEqual(t, lineOf(t, lines, "error   link-unresolved "),
		`error   link-unresolved docs/domain/a\u001b[31mb.md:7: link target "./nowhere.md" does not resolve`)
	wantNoControl(t, lines)
}

func TestFindingLinesThePathMessageAndDetailOfOneFindingPrintAsEscapes(t *testing.T) {
	// No command builds a detail from a repository's text, so the printer is called with
	// a finding whose three fields each hold a control character.
	got := printed(t, []findings.Finding{{
		Rule: "a-rule", Severity: findings.Error, Path: "the\x1bpath", HasPath: true, Line: 3,
		Message: "the\tmessage", Detail: "the\u009bdetail",
	}})
	wantEqual(t, got, `error   a-rule the\u001bpath:3: the\tmessage (detail: the\u009bdetail)`+"\n")
}

func TestFindingLinesAByteThatIsNotUTF8PrintsAsUFFFD(t *testing.T) {
	// A Go string can hold a byte that is not UTF-8, as a file's bytes give it: 0x9B and
	// 0xE9 alone. Each is written as U+FFFD.
	got := printed(t, []findings.Finding{findings.New("a-rule", findings.Error, "a\x9bb\xe9c", "")})
	wantEqual(t, got, "error   a-rule: a\ufffdb\ufffdc\n")
}

func TestFindingLinesAFindingWithNoControlCharacterPrintsVerbatim(t *testing.T) {
	// The three errors a padded mount name raises, each printed verbatim.
	padded, _ := runLines(t, "validate", "--root", hostWithMount(t, "acme-product-context "))
	for _, want := range []string{
		`error   mount-surfacing-missing docs/boot-profile.md: declared mount "acme-product-context " has no entry in the leji-mounts block`,
		`error   mount-surfacing-unknown docs/boot-profile.md: line 26: entry names "acme-product-context", which this layer does not declare as a mount`,
		`error   mount-name-line leji.json: mount "acme-product-context " declares a name no leji-mounts entry could carry: the value has leading or trailing whitespace`,
	} {
		found := false
		for _, l := range padded {
			found = found || l == want
		}
		if !found {
			t.Fatalf("missing line %q in %q", want, padded)
		}
	}

	// A backslash, a quotation mark, U+00E9, U+200E, U+202E and U+1F600 are not control
	// characters: each is written as it is, and a backslash is not doubled.
	name := "a\\b\"c\u00e9\u200e\u202e\U0001f600"
	lines, _ := runLines(t, "validate", "--root", hostWithMount(t, name))
	wantEqual(t, lineOf(t, lines, "error   mount-surfacing-missing "),
		`error   mount-surfacing-missing docs/boot-profile.md: declared mount "`+name+`" has no entry in the leji-mounts block`)
}

func TestFindingLinesValidateJSONWritesAControlCharacterAsItDoesToday(t *testing.T) {
	dir := hostWithMount(t, "acme\x1b[2Jcontext")
	_, out := runLines(t, "validate", "--json", "--root", dir)
	if !strings.Contains(out, `acme\u001b[2Jcontext`) {
		t.Fatalf("the JSON text holds no escape: %q", out)
	}
	if strings.Contains(out, "\x1b") {
		t.Fatalf("the JSON text holds a raw U+001B")
	}
	var payload struct {
		Findings []struct {
			Rule    string `json:"rule"`
			Message string `json:"message"`
		} `json:"findings"`
	}
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("parse --json: %v", err)
	}
	var messages []string
	for _, f := range payload.Findings {
		if f.Rule == "mount-name-line" {
			messages = append(messages, f.Message)
		}
	}
	if len(messages) != 1 || messages[0] != "mount \"acme\x1b[2Jcontext\" "+nameLine {
		t.Fatalf("mount-name-line messages %q", messages)
	}
}

func TestFindingLinesADuplicatedFrontmatterKeyHoldingU001BPrintsAsAnEscape(t *testing.T) {
	dir := findingLayer(t, "monorepo")
	// The key is written as its author would: a backslash and `e` inside double quotes,
	// which the reader decodes to U+001B.
	if err := writeLayerFile(dir, "docs/domain/duplicate-key.md", "---\n\"k\\e[2J\": 1\n\"k\\e[2J\": 2\n---\n\n# Duplicate key\n"); err != nil {
		t.Fatalf("write: %v", err)
	}
	lines, _ := runLines(t, "validate", "--root", dir)
	wantEqual(t, lineOf(t, lines, "error   document-frontmatter "),
		`error   document-frontmatter docs/domain/duplicate-key.md: invalid YAML: duplicate key: k\u001b[2J`)
	wantNoControl(t, lines)
}
