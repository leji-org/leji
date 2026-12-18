package badge

import (
	"os"
	"path/filepath"
	"testing"
)

// `leji badge` judges `--out` by the containment walk from the root it judged, under a
// root reached through a link (base/via -> base/repo), with a parent of `--out` that
// climbs out of the repository, enters outside/, steps back and names a directory inside
// again: the usage error is the same with outside/ present and with it removed.
func TestCommandWalkBadgeAParentOfOutLinkedOutAndBackMustResolveInside(t *testing.T) {
	for _, outsidePresent := range []bool{true, false} {
		base, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		repo := filepath.Join(base, "repo")
		for _, dir := range []string{filepath.Join(repo, "kept-badge"), filepath.Join(base, "outside")} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		via := filepath.Join(base, "via")
		if err := os.Symlink("repo", via); err != nil {
			t.Skipf("symbolic links are not available here: %v", err)
		}
		if err := os.Symlink(filepath.FromSlash("../outside/../repo/kept-badge"), filepath.Join(repo, "badges")); err != nil {
			t.Fatal(err)
		}
		if !outsidePresent {
			if err := os.RemoveAll(filepath.Join(base, "outside")); err != nil {
				t.Fatal(err)
			}
		}
		r, err := Run(via, "badges/leji.svg")
		if err != nil {
			t.Fatal(err)
		}
		if want := `--out "badges/leji.svg" must resolve inside the repository`; r.UsageError != want {
			t.Fatalf("outside/ present %v: got %q, want %q", outsidePresent, r.UsageError, want)
		}
	}
}
