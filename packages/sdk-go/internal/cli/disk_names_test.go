package cli

// A file name holding a byte that is not UTF-8. Mirrors packages/sdk/test/disk-names.test.ts
// and packages/sdk-py/tests/test_disk_names.py. A Go string is the name's bytes: an order
// and a filesystem call see them as they are, and a writer of text writes U+FFFD for each
// such byte. The vectors in fixtures/name-bytes/vectors.json hold the names as hexadecimal,
// since no such name can be committed, and run on every platform. The cases that create
// such a file skip where the platform refuses the name.

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/jsonenc"
)

type nameVector struct {
	Hex   string `json:"hex"`
	UTF8  bool   `json:"utf8"`
	Shown string `json:"shown"`
}

func nameVectors(t *testing.T) []nameVector {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(repoRoot(t), "fixtures", "name-bytes", "vectors.json"))
	if err != nil {
		t.Fatalf("read the vectors: %v", err)
	}
	var file struct {
		Names []nameVector `json:"names"`
	}
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatalf("parse the vectors: %v", err)
	}
	return file.Names
}

func TestDiskNameVectorsAreShownAsTheFixtureStates(t *testing.T) {
	for _, v := range nameVectors(t) {
		raw, err := hex.DecodeString(v.Hex)
		if err != nil {
			t.Fatalf("%s: %v", v.Hex, err)
		}
		name := string(raw)
		if utf8.ValidString(name) != v.UTF8 {
			t.Errorf("%s: valid UTF-8 is %t, the fixture says %t", v.Hex, !v.UTF8, v.UTF8)
		}
		wantEqual(t, escapeControls(name), v.Shown)
		got, _ := jsonenc.Marshal(name)
		want, _ := jsonenc.Marshal(v.Shown)
		wantEqual(t, string(got), string(want))
	}
}

const diskNameDoc = "---\nsummary: A.\n---\n\n# A\n\nA document.\n"

// rc is U+FFFD and eAcute U+00E9, whose UTF-8 bytes are c3 a9.
const (
	rc     = "\U0000FFFD"
	eAcute = "\U000000E9"
)

// diskNameLayer is a copy of the example layer with files under the given names, or a
// skip where the platform refuses a name that is not UTF-8.
func diskNameLayer(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := findingLayer(t, "monorepo")
	for rel, text := range files {
		if err := writeLayerFile(dir, rel, text); err != nil {
			t.Skipf("a file name that is not UTF-8 cannot be created on this platform: %v", err)
		}
	}
	return dir
}

func wantTerminalSafe(t *testing.T, what, out string) {
	t.Helper()
	if !utf8.ValidString(out) {
		t.Fatalf("%s is not valid UTF-8: %q", what, out)
	}
	for _, r := range out {
		if r >= 0x80 && r <= 0x9f {
			t.Fatalf("%s holds U+%04X: %q", what, r, out)
		}
	}
}

func TestDiskNameAValidDocumentIsIndexedAndListedWithUFFFD(t *testing.T) {
	dir := diskNameLayer(t, map[string]string{"docs/domain/a\x9b[2J.md": diskNameDoc})
	code, out, errs := captureRun(t, []string{"index", "--root", dir})
	if code != 0 {
		t.Fatalf("index exit %d: %s", code, errs)
	}
	wantTerminalSafe(t, "index", out)
	data, err := os.ReadFile(filepath.Join(dir, "docs", "context-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	wantTerminalSafe(t, "the index", string(data))
	var index struct {
		Entries []struct {
			ID   string `json:"id"`
			Path string `json:"path"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(data, &index); err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, e := range index.Entries {
		if e.ID == "a-2j" {
			paths = append(paths, e.Path)
		}
	}
	wantEqual(t, strings.Join(paths, ","), "docs/domain/a"+rc+"[2J.md")
	if code, _, errs := captureRun(t, []string{"index", "--check", "--root", dir}); code != 0 {
		t.Fatalf("index --check exit %d: %s", code, errs)
	}
	// Listed as stale and as pending after the index is written, as the reference does.
	lines, status := runLines(t, "status", "--root", dir)
	wantTerminalSafe(t, "status", status)
	var named []string
	for _, l := range lines {
		if strings.HasPrefix(l, "  docs/domain/a") {
			named = append(named, l)
		}
	}
	wantEqual(t, strings.Join(named, "\n"), "  docs/domain/a"+rc+"[2J.md\n  docs/domain/a"+rc+"[2J.md")
}

// In bytes a<80> comes before a<c3 a9>; shown, a<ef bf bd> comes after it.
func TestDiskNameAnIndexJustWrittenReadsCurrentWhereNamesDifferPastSuchAByte(t *testing.T) {
	dir := diskNameLayer(t, map[string]string{
		"docs/domain/a\x80.md":           diskNameDoc,
		"docs/domain/a" + eAcute + ".md": diskNameDoc,
		"docs/domain/a\x9b[2J.md":        diskNameDoc,
		"docs/domain/a" + rc + "[2J.md":  diskNameDoc,
	})
	if code, _, errs := captureRun(t, []string{"index", "--root", dir}); code != 0 {
		t.Fatalf("index exit %d: %s", code, errs)
	}
	if code, out, errs := captureRun(t, []string{"index", "--check", "--root", dir}); code != 0 {
		t.Fatalf("index --check exit %d: %s%s", code, out, errs)
	}
}

func TestDiskNameSixNamesAreSixFindingsInTheOrderOfTheirBytes(t *testing.T) {
	const bogus = "---\nkind: bogus\n---\n\n# A\n"
	files := map[string]string{}
	for _, n := range []string{"o\x9b", "o" + eAcute, "o" + rc, "oz", "o\U0001f600", "o\xe2\x82"} {
		files["docs/domain/"+n+".md"] = bogus
	}
	dir := diskNameLayer(t, files)
	code, out, _ := captureRun(t, []string{"validate", "--root", dir})
	if code != 1 {
		t.Fatalf("validate exit %d", code)
	}
	wantTerminalSafe(t, "validate", out)
	var got []string
	for _, l := range strings.Split(out, "\n") {
		if strings.HasPrefix(l, "error   kind-invalid ") {
			got = append(got, l)
		}
	}
	var want []string
	for _, n := range []string{"oz", "o" + rc, "o" + eAcute, "o" + rc + rc, "o" + rc, "o\U0001f600"} {
		want = append(want, "error   kind-invalid docs/domain/"+n+`.md: frontmatter kind must be intent or record; got "bogus"`)
	}
	wantEqual(t, strings.Join(got, "\n"), strings.Join(want, "\n"))
}

func TestDiskNameExportNamesALinkIntoAPrivateRoleWithAnEscape(t *testing.T) {
	dir := diskNameLayer(t, map[string]string{".leji/work/notes.md": "# Notes\n"})
	if err := os.Symlink("../.leji/work/notes.md", filepath.Join(dir, "docs", "l\x9b\n.md")); err != nil {
		t.Skipf("a file name that is not UTF-8 cannot be created on this platform: %v", err)
	}
	code, _, errs := captureRun(t, []string{"export", "--root", dir})
	if code != 0 {
		t.Fatalf("export exit %d: %s", code, errs)
	}
	wantTerminalSafe(t, "standard error", errs)
	wantEqual(t, errs, "skipped l"+rc+"\\n.md: resolves into .leji/work (private); not served or exported\n")
}
