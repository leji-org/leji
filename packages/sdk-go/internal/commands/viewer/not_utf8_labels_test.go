package viewer

// A document's declared title can hold bytes that are not UTF-8. The viewer's title and
// sidebar label read it as the reference SDK does: each maximal invalid sequence becomes
// one U+FFFD. Mirrors the label cases of packages/sdk/test/not-utf8-documents.test.ts;
// every such byte is a \x escape.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// notUtf8R is U+FFFD, written as its UTF-8 bytes.
const notUtf8R = "\xef\xbf\xbd"

// notUtf8Root holds files under the test's own temporary root, with TMPDIR inside it.
func notUtf8Root(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	t.Setenv("TMPDIR", root)
	for rel, text := range files {
		abs := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(abs, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestNotUtf8TheTitleAndLabelOfADeclaredTitleHoldingSuchAByte(t *testing.T) {
	const record = "docs/decisions/0001-adopt-leji.md"
	wd, _ := os.Getwd()
	data, err := os.ReadFile(filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo", filepath.FromSlash(record)))
	if err != nil {
		t.Fatal(err)
	}
	root := notUtf8Root(t, map[string]string{
		"docs/domain/titled.md": "---\ntitle: Fran\xe7ais\n---\n\n# Heading\n",
		record:                  strings.Replace(string(data), "title: Adopt the Leji", "title: Adopt the L\xe9ji", 1),
	})
	want := "Fran" + notUtf8R + "ais"
	if got := docTitle(root, "docs/domain/titled.md"); got != want {
		t.Errorf("docTitle %q; want %q", got, want)
	}
	if got := sidebarLabel(root, "docs/domain/titled.md", "domain/titled.md", false); got != want {
		t.Errorf("sidebarLabel %q; want %q", got, want)
	}
	label := "0001. Adopt the L" + notUtf8R + "ji context layer"
	if got := sidebarLabel(root, record, "decisions/0001-adopt-leji.md", true); got != label {
		t.Errorf("the record's sidebarLabel %q; want %q", got, label)
	}
}

func TestNotUtf8TheTitleAndLabelOfADocumentThatIsValidUTF8(t *testing.T) {
	words := "Caf\xc3\xa9 \xe2\x80\x94 \xf0\x9f\x98\x80"
	valid := "---\ntitle: " + words + "\n---\n\n# " + words + "\n"
	root := notUtf8Root(t, map[string]string{
		"docs/domain/valid-lf.md":   valid,
		"docs/domain/valid-crlf.md": strings.ReplaceAll(valid, "\n", "\r\n"),
	})
	for _, name := range []string{"valid-lf", "valid-crlf"} {
		rel := "docs/domain/" + name + ".md"
		if got := docTitle(root, rel); got != words {
			t.Errorf("%s: docTitle %q", rel, got)
		}
		if got := sidebarLabel(root, rel, "domain/"+name+".md", false); got != words {
			t.Errorf("%s: sidebarLabel %q", rel, got)
		}
	}
}
