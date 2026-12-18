package indexgen_test

// A governed document with bytes that are not UTF-8 is indexed as the reference SDK indexes
// it: one U+FFFD per maximal invalid sequence, the hash over the bytes. Mirrors the reference's
// not-utf8-documents test; an external package, so it drives the CLI too. Bytes are \x escapes.

import (
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/cli"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

const (
	r     = "\xef\xbf\xbd" // U+FFFD, written as its UTF-8 bytes
	index = "docs/context-index.json"
	stray = "---\nsummary: Caf\xe9 terms\ntags: [bil\xffling, ok]\n---\n\n# Stray \xe2\x80 bytes\n\n" +
		"Body \xff\xfe and an emoji cut short \xf0\x9f\x98\n"
)

// newLayer copies the example context layer, files over it, under the test's own root and TMPDIR.
func newLayer(t *testing.T, files map[string]string) string {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err, "resolve the temporary root")
	t.Setenv("TMPDIR", base)
	root := filepath.Join(base, "layer")
	must(t, os.CopyFS(root, withoutLeji{os.DirFS("../../../../../examples/monorepo")}), "copy the example")
	for rel, text := range files {
		write(t, root, rel, text)
	}
	return root
}

// withoutLeji hides every entry named .leji, the gitignored build a local `leji view` leaves, which
// would change what export and conformance see. ReadLink and Lstat pass a symlink through as one.
type withoutLeji struct{ fs.FS }

func (f withoutLeji) ReadDir(name string) ([]fs.DirEntry, error) {
	entries, err := fs.ReadDir(f.FS, name)
	return slices.DeleteFunc(entries, func(e fs.DirEntry) bool { return e.Name() == ".leji" }), err
}
func (f withoutLeji) ReadLink(name string) (string, error)   { return fs.ReadLink(f.FS, name) }
func (f withoutLeji) Lstat(name string) (fs.FileInfo, error) { return fs.Lstat(f.FS, name) }

// must fails the test on an error a helper would otherwise drop, naming the operation.
func must(t *testing.T, err error, what string) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", what, err)
	}
}

func write(t *testing.T, root, rel, text string) {
	must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(rel)), []byte(text), 0o644), "write "+rel)
}

func read(t *testing.T, root, rel string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	must(t, err, "read "+rel)
	return string(data)
}

func expect(t *testing.T, ok bool, format string, args ...any) {
	t.Helper()
	if !ok {
		t.Errorf(format, args...)
	}
}

func generate(t *testing.T, root string) (*indexgen.ContextIndex, []string) {
	t.Helper()
	res, err := indexgen.GenerateIndex(root, manifest.LoadManifest(root).Manifest)
	if err != nil || res.Index == nil {
		t.Fatalf("generate: %v", err)
	}
	var found []string
	for _, f := range res.Findings {
		found = append(found, f.Rule+" "+f.Path+": "+f.Message)
	}
	return res.Index, found
}

// entry is rel's entry as the index is written, the encoder's work included: id|title|summary|tags|hash.
func entry(t *testing.T, ix *indexgen.ContextIndex, rel string) string {
	var doc struct{ Entries []map[string]any }
	must(t, json.Unmarshal([]byte(indexgen.SerializeIndex(ix)), &doc), "parse the written index")
	i := slices.IndexFunc(doc.Entries, func(e map[string]any) bool { return e["path"] == rel })
	if i < 0 {
		return "(no entry)"
	}
	e := doc.Entries[i]
	return fmt.Sprintf("%v|%v|%v|%q|%v", e["id"], e["title"], e["summary"], e["tags"], e["contentHash"])
}

// run is the CLI in process on root: its exit code and its error lines (every line for conformance).
func run(t *testing.T, root string, args ...string) (int, []string) {
	t.Helper()
	rd, wr, err := os.Pipe()
	must(t, err, "open a pipe for the CLI's output")
	// The reader's error comes back over the channel, so the test fails in its own goroutine.
	data, readErr := []byte(nil), make(chan error)
	go func() { var err error; data, err = io.ReadAll(rd); readErr <- err }()
	orig := os.Stdout
	os.Stdout = wr
	code := cli.Run(append(args, "--root", root))
	os.Stdout = orig
	must(t, wr.Close(), "close the CLI's output pipe")
	must(t, <-readErr, "read the CLI's output")
	var lines []string
	for _, l := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(l, "error") || args[0] == "conformance" {
			lines = append(lines, l)
		}
	}
	return code, lines
}

func TestNotUtf8TwoDocumentsThroughTheIndexGeneratorAndTheCommand(t *testing.T) {
	docs := map[string]string{"docs/domain/stray-lf.md": stray, "docs/domain/stray-crlf.md": strings.ReplaceAll(stray, "\n", "\r\n")}
	root := newLayer(t, docs)
	ix, found := generate(t, root)
	expect(t, len(found) == 0, "findings %q", found)
	for _, id := range []string{"stray-lf", "stray-crlf"} {
		got := entry(t, ix, "docs/domain/"+id+".md")
		want := fmt.Sprintf("%s|Stray %s bytes|Caf%s terms|%q|sha256:672120dded095670", id, r, r, []string{"bil" + r + "ling", "ok"})
		expect(t, got == want, "entry %s\n got %s\nwant %s", id, got, want)
	}
	text := indexgen.SerializeIndex(ix)
	expect(t, utf8.ValidString(text) && strings.Contains(text, r) && !strings.Contains(text, "\xff") && !strings.Contains(text, "\xfe"), "the written index: %s", text)
	for _, args := range [][]string{{"index"}, {"index", "--check"}} {
		code, out := run(t, root, args...)
		expect(t, code == 0, "leji %s exit %d: %q", strings.Join(args, " "), code, out)
	}
	for rel, text := range docs {
		expect(t, read(t, root, rel) == text, "%s was rewritten", rel)
	}
}

// Each first heading's bytes and the title they give; the last three end inside a sequence.
func TestNotUtf8TheDecodeTable(t *testing.T) {
	table := [][2]string{
		{"# a\xff\xfeb\n", "a" + r + r + "b"}, {"# a\xe9b\n", "a" + r + "b"}, {"# a\xe9\xe8b\n", "a" + r + r + "b"},
		{"# a\xe2\x80 b\n", "a" + r + " b"}, {"# a\xe0\xa0b\n", "a" + r + "b"}, {"# a\xf0\x9f\x98b\n", "a" + r + "b"},
		{"# a\xed\xa0\x80b\n", "a" + r + r + r + "b"}, {"# a\xc0\xafb\n", "a" + r + r + "b"}, {"# a\xf4\x90\x80\x80b\n", "a" + r + r + r + r + "b"},
		{"# a\xe2\x82", "a" + r}, {"# a\xf0\x9f\x98", "a" + r}, {"# a\xc3", "a" + r},
	}
	files := map[string]string{}
	for i, row := range table {
		files[fmt.Sprintf("docs/domain/row-%02d.md", i+1)] = row[0]
	}
	ix, _ := generate(t, newLayer(t, files))
	for i, row := range table {
		t.Run(fmt.Sprintf("row %d", i+1), func(t *testing.T) {
			got := strings.Split(entry(t, ix, fmt.Sprintf("docs/domain/row-%02d.md", i+1)), "|")[1]
			expect(t, got == row[1], "title %q; want %q", got, row[1])
		})
	}
}

func TestNotUtf8RecoveredFrontmatterInLejiIndex(t *testing.T) {
	for _, c := range [][3]string{
		{"id: bad\xe9id", "id-pattern", `derived id "bad` + r + `id" is not lowercase-hyphen`},
		{"kind: rec\xe9ord", "kind-invalid", `frontmatter kind must be intent or record; got "rec` + r + `ord"`},
	} {
		t.Run(c[1], func(t *testing.T) {
			root := newLayer(t, map[string]string{"docs/domain/recovered.md": "---\n" + c[0] + "\n---\n\n# Recovered\n"})
			stored := read(t, root, index)
			_, got := generate(t, root)
			expect(t, slices.Equal(got, []string{c[1] + " docs/domain/recovered.md: " + c[2]}), "findings %q; want one %s naming %q", got, c[1], c[2])
			code, _ := run(t, root, "index")
			expect(t, code == 1 && read(t, root, index) == stored, "leji index exit %d; want 1, and the stored index not rewritten", code)
		})
	}
}

// The stored ids are the file names', as an index written without reading the declaration has
// them; one document then declares the other's. The finding is on the second in path order.
func TestNotUtf8TheStoredIDCollision(t *testing.T) {
	for _, c := range [][4]string{{"a", "b", "b", "b"}, {"z", "a", "a", "z"}} {
		declarer, holder, taken, on := c[0], c[1], c[2], c[3]
		t.Run(declarer+"-"+holder, func(t *testing.T) {
			declared, held := "docs/domain/"+declarer+".md", "docs/domain/"+holder+".md"
			plain := "---\nsummary: Caf\xe9 terms\n---\n\n# " + declarer + "\n"
			root := newLayer(t, map[string]string{held: "# " + holder + "\n", declared: plain})
			code, out := run(t, root, "index")
			expect(t, code == 0, "the first leji index exit %d: %q", code, out)
			write(t, root, declared, strings.Replace(plain, "---\n", "---\nid: "+taken+"\n", 1))
			stored := read(t, root, index)
			want := "id-duplicate docs/domain/" + on + `.md: index id "` + taken + `" already used by docs/domain/a.md`
			_, got := generate(t, root)
			expect(t, slices.Equal(got, []string{want}), "findings %q; want %q", got, want)
			code, _ = run(t, root, "index")
			expect(t, code == 1 && read(t, root, index) == stored, "leji index on the declaration exit %d; want 1, and the stored index not rewritten", code)
			write(t, root, declared, plain)
			code, _ = run(t, root, "index")
			ix, _ := generate(t, root)
			ids := strings.Split(entry(t, ix, declared), "|")[0] + " " + strings.Split(entry(t, ix, held), "|")[0]
			expect(t, code == 0 && ids == declarer+" "+holder, "exit %d, ids %s; want 0 and %s %s", code, ids, declarer, holder)
		})
	}
}

func TestNotUtf8ADocumentThatIsValidUTF8ReadsExactlyAsWritten(t *testing.T) {
	words, tag := "Caf\xc3\xa9 \xe2\x80\x94 \xf0\x9f\x98\x80", "caf\xc3\xa9\xe2\x80\x94\xf0\x9f\x98\x80"
	valid := "---\ntitle: " + words + "\nsummary: " + words + "\ntags: [" + tag + ", ok]\n---\n\n# " + words + "\n"
	ix, _ := generate(t, newLayer(t, map[string]string{"docs/domain/valid-lf.md": valid, "docs/domain/valid-crlf.md": strings.ReplaceAll(valid, "\n", "\r\n")}))
	for _, rel := range []string{"docs/domain/valid-lf.md", "docs/domain/valid-crlf.md"} {
		got, want := entry(t, ix, rel), fmt.Sprintf("|%s|%s|%q|", words, words, []string{tag, "ok"})
		expect(t, strings.Contains(got, want), "%s: %s; want title, summary and tags %s", rel, got, want)
	}
	expect(t, !strings.Contains(indexgen.SerializeIndex(ix), r), "the serialized index holds U+FFFD")
}

// A bound profile outside the profiles directory, its recovered frontmatter lacking two lists.
// A git work tree around a copy moves `conformance`, so it is compared with an unedited copy's.
func TestNotUtf8TheCommandsOnABoundProfileWithoutTwoLists(t *testing.T) {
	const review = "docs/domain/review.md"
	root := newLayer(t, map[string]string{review: "---\nid: reviewer\nname: Reviewer\nrole: reviewer\npurpose: Reads a \xe9 change.\n---\n\n# Reviewer\n"})
	write(t, root, "leji.json", strings.Replace(read(t, root, "leji.json"), `"agents": {`, `"agents": {"reviewer": "`+review+`", `, 1))
	code, out := run(t, root, "index")
	expect(t, code == 0, "leji index exit %d: %q", code, out)
	missing := "error   profile-frontmatter " + review + ": (root) is missing required property "
	schema := []string{missing + `"mustAskWhen"`, missing + `"requiredRead"`}
	for _, args := range [][]string{{"validate"}, {"validate", "--content"}} {
		code, out := run(t, root, args...)
		expect(t, code == 1 && slices.Equal(out, schema), "leji %s exit %d, errors %q; want 1 and %q", strings.Join(args, " "), code, out, schema)
	}
	code, out = run(t, root, "conformance")
	baseCode, baseOut := run(t, newLayer(t, nil), "conformance")
	expect(t, code == baseCode && slices.Equal(out, baseOut), "leji conformance exit %d, %q; want the unedited copy's, %d, %q", code, out, baseCode, baseOut)
	code, out = run(t, root, "export", "--out", "site")
	expect(t, code == 0, "leji export exit %d: %q", code, out)
}
