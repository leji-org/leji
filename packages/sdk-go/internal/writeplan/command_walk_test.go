package writeplan

import (
	"os"
	"path/filepath"
	"testing"
)

// The write plan tests each planned path by the containment walk from the root before
// it asks whether something stands there, under a root reached through a link
// (base/via -> base/repo). A planned path under a parent that climbs out of the
// repository, enters outside/, steps back and names a directory inside again is one to
// create with outside/ present and with it removed; the guarded write then refuses it.
func TestCommandWalkWritePlanAPlannedPathUnderAParentLinkedOutAndBackIsOneToCreate(t *testing.T) {
	for _, outsidePresent := range []bool{true, false} {
		base, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		repo := filepath.Join(base, "repo")
		for _, dir := range []string{filepath.Join(repo, "kept"), filepath.Join(base, "outside")} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(repo, "kept", "planned.md"), []byte("# already here\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		via := filepath.Join(base, "via")
		if err := os.Symlink("repo", via); err != nil {
			t.Skipf("symbolic links are not available here: %v", err)
		}
		if err := os.Symlink(filepath.FromSlash("../outside/../repo/kept"), filepath.Join(repo, "planned-dir")); err != nil {
			t.Fatal(err)
		}
		if !outsidePresent {
			if err := os.RemoveAll(filepath.Join(base, "outside")); err != nil {
				t.Fatal(err)
			}
		}
		entries := Build(via, []PlannedWrite{{Rel: "planned-dir/planned.md"}}, nil, nil)
		if len(entries) != 1 || entries[0].Status != Create {
			t.Fatalf("outside/ present %v: %+v", outsidePresent, entries)
		}
	}
}
