package conformance

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// skipLeji hides every entry named .leji, so a local viewer build in the example never
// rides into the fixture. ReadLink and Lstat pass through.
type skipLeji struct{ fs.FS }

func (f skipLeji) ReadDir(name string) ([]fs.DirEntry, error) {
	entries, err := fs.ReadDir(f.FS, name)
	return slices.DeleteFunc(entries, func(e fs.DirEntry) bool { return e.Name() == ".leji" }), err
}
func (f skipLeji) ReadLink(name string) (string, error)   { return fs.ReadLink(f.FS, name) }
func (f skipLeji) Lstat(name string) (fs.FileInfo, error) { return fs.Lstat(f.FS, name) }

// `leji conformance` judges the changelog by the containment walk from the root, under a
// root reached through a link (base/via -> base/repo), with the changelog a link that
// climbs out of the repository, enters outside/, steps back and names a copy inside
// again: the item fails as the escape with outside/ present and with it removed.
func TestCommandWalkConformanceTheChangelogLinkedOutAndBackIsTheEscape(t *testing.T) {
	wd, _ := os.Getwd()
	example := filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo")
	for _, outsidePresent := range []bool{true, false} {
		base, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		R := filepath.Join(base, "repo")
		if err := os.CopyFS(R, skipLeji{os.DirFS(example)}); err != nil {
			t.Fatal(err)
		}
		via := filepath.Join(base, "via")
		if err := os.Symlink("repo", via); err != nil {
			t.Skipf("symbolic links are not available here: %v", err)
		}
		if err := os.MkdirAll(filepath.Join(base, "outside"), 0o755); err != nil {
			t.Fatal(err)
		}
		changelog := filepath.Join(R, "docs", "context-changelog.json")
		if err := os.MkdirAll(filepath.Join(R, "kept"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(changelog, filepath.Join(R, "kept", "context-changelog.json")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.FromSlash("../../outside/../repo/kept/context-changelog.json"), changelog); err != nil {
			t.Fatal(err)
		}
		if !outsidePresent {
			if err := os.RemoveAll(filepath.Join(base, "outside")); err != nil {
				t.Fatal(err)
			}
		}
		r, err := Report(via, false)
		if err != nil {
			t.Fatal(err)
		}
		status := ""
		for _, item := range r.Items {
			if item.ID == "changelog" {
				status = item.Status
			}
		}
		if status != Fail {
			t.Fatalf("outside/ present %v: the changelog item is %q, want %q", outsidePresent, status, Fail)
		}
	}
}
