package layer

// A governed document can hold bytes that are not UTF-8. The scans read it as the
// reference SDK does: each maximal invalid sequence becomes one U+FFFD in the text taken
// from it. Mirrors the profile, record and index-file cases of
// packages/sdk/test/not-utf8-documents.test.ts; every such byte is a \x escape.

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// notUtf8R is U+FFFD, written as its UTF-8 bytes.
const notUtf8R = "\xef\xbf\xbd"

// notUtf8Example is the example context layer, four directories above this package.
func notUtf8Example(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Join(wd, "..", "..", "..", "..", "examples", "monorepo")
}

// notUtf8Edited is an example file's bytes with old replaced once by new.
func notUtf8Edited(t *testing.T, rel, old, new string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(notUtf8Example(t), rel))
	if err != nil || !strings.Contains(string(data), old) {
		t.Fatalf("%s holds %q: %v", rel, old, err)
	}
	return strings.Replace(string(data), old, new, 1)
}

// notUtf8Layer is a copy of the example with files written over it, under the test's own
// temporary root, with TMPDIR inside that root so nothing lands beside other suites' files.
func notUtf8Layer(t *testing.T, files map[string]string) (string, *manifest.Manifest) {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", base)
	root := filepath.Join(base, "layer")
	if err := os.CopyFS(root, notUtf8WithoutLeji{os.DirFS(notUtf8Example(t))}); err != nil {
		t.Fatal(err)
	}
	for rel, text := range files {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(rel)), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	load := manifest.LoadManifest(root)
	if load.Manifest == nil {
		t.Fatalf("manifest: %v", load.Findings)
	}
	return root, load.Manifest
}

// notUtf8WithoutLeji hides every entry named .leji. A local `leji view` leaves its gitignored
// viewer build in the working tree, and a test copy that carried it would change what
// the scans see.
type notUtf8WithoutLeji struct{ fs.FS }

func (f notUtf8WithoutLeji) ReadDir(name string) ([]fs.DirEntry, error) {
	entries, err := fs.ReadDir(f.FS, name)
	return slices.DeleteFunc(entries, func(e fs.DirEntry) bool { return e.Name() == ".leji" }), err
}

// ReadLink and Lstat pass through, so a symlink in the source copies as a symlink.
func (f notUtf8WithoutLeji) ReadLink(name string) (string, error)   { return fs.ReadLink(f.FS, name) }
func (f notUtf8WithoutLeji) Lstat(name string) (fs.FileInfo, error) { return fs.Lstat(f.FS, name) }

const (
	notUtf8Partner = "docs/agents/thought-partner.md"
	notUtf8Record  = "docs/decisions/0001-adopt-leji.md"
)

func TestNotUtf8TheProfileScanReadsUFFFDIntoThePurposeAndReportsNothing(t *testing.T) {
	text := notUtf8Edited(t, notUtf8Partner, "Independent second opinion", "Independent second \xe9 opinion")
	root, m := notUtf8Layer(t, map[string]string{notUtf8Partner: text + "\xff\xfe\n"})
	want := "Independent second " + notUtf8R + " opinion on copy, design calls, and judgment questions."
	for _, p := range ScanAgentProfiles(root, m) {
		if p.RelPath == notUtf8Partner {
			if p.Frontmatter["purpose"] != want || len(p.Findings) != 0 {
				t.Fatalf("purpose %q, findings %v; want %q and none", p.Frontmatter["purpose"], p.Findings, want)
			}
			return
		}
	}
	t.Fatal("the profile was not scanned")
}

func TestNotUtf8TheRecordScanReadsUFFFDIntoTheTitleAndReportsNothing(t *testing.T) {
	text := notUtf8Edited(t, notUtf8Record, "title: Adopt the Leji", "title: Adopt the L\xe9ji")
	root, m := notUtf8Layer(t, map[string]string{notUtf8Record: text + "\xff\xfe\n"})
	want := "Adopt the L" + notUtf8R + "ji context layer"
	for _, p := range ScanDecisionRecords(root, m) {
		if p.RelPath == notUtf8Record {
			if p.Frontmatter["title"] != want || len(p.Findings) != 0 {
				t.Fatalf("title %q, findings %v; want %q and none", p.Frontmatter["title"], p.Findings, want)
			}
			return
		}
	}
	t.Fatal("the record was not scanned")
}

func TestNotUtf8AnIndexFileIsReadAndAMissingEntryIsNamedWithUFFFD(t *testing.T) {
	const domainIndex = "docs/context/domain.md"
	listed := "```leji-index\n- path: docs/domain/\n"
	edited := notUtf8Edited(t, domainIndex, listed, "Prose \xff\xfe.\n\n"+listed+"- path: docs/domain/gloss\xffary.md\n")
	root, m := notUtf8Layer(t, map[string]string{domainIndex: edited})
	scan := ScanCategories(root, m)
	want := `entry "docs/domain/gloss` + notUtf8R + `ary.md" does not exist`
	if len(scan.Findings) != 1 || scan.Findings[0].Rule != "index-entry-missing" ||
		scan.Findings[0].Path != domainIndex || scan.Findings[0].Message != want {
		t.Fatalf("findings %+v; want one index-entry-missing on %s, %q", scan.Findings, domainIndex, want)
	}
	// Every other entry resolves: the documents are the ones the unedited example gives.
	plain, pm := notUtf8Layer(t, nil)
	paths := func(s CategoryScan) (out []string) {
		for _, d := range s.Docs {
			out = append(out, d.RelPath)
		}
		return out
	}
	if got, base := paths(scan), paths(ScanCategories(plain, pm)); !slices.Equal(got, base) {
		t.Fatalf("documents %v; want the example's %v", got, base)
	}
}

// The decode table's byte strings: how many U+FFFD each invalid sequence becomes, as the
// reference SDK's read gives them. The last three end inside a sequence.
func TestNotUtf8GovernedTextDecodesEachMaximalInvalidSequenceToOneUFFFD(t *testing.T) {
	r := notUtf8R
	table := [][2]string{
		{"a\xff\xfeb", "a" + r + r + "b"},
		{"a\xe9b", "a" + r + "b"},
		{"a\xe9\xe8b", "a" + r + r + "b"},
		{"a\xe2\x80 b", "a" + r + " b"},
		{"a\xe0\xa0b", "a" + r + "b"},
		{"a\xf0\x9f\x98b", "a" + r + "b"},
		{"a\xed\xa0\x80b", "a" + r + r + r + "b"},
		{"a\xc0\xafb", "a" + r + r + "b"},
		{"a\xf4\x90\x80\x80b", "a" + r + r + r + r + "b"},
		{"a\xe2\x82", "a" + r},
		{"a\xf0\x9f\x98", "a" + r},
		{"a\xc3", "a" + r},
	}
	for i, row := range table {
		if got := GovernedText(row[0]); got != row[1] {
			t.Errorf("row %d: GovernedText(%q) = %q; want %q", i+1, row[0], got, row[1])
		}
	}
	valid := "Caf\xc3\xa9 \xe2\x80\x94 \xf0\x9f\x98\x80"
	if got := GovernedText(valid); got != valid {
		t.Errorf("a valid string came back as %q", got)
	}
}
