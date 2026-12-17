package mounts_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/mounts"
)

// The submodule candidates are placed by the containment walk from the root, and git
// runs on the location, under a root reached through a link (base/via -> base/repo). A
// `.gitmodules` path that climbs out of the repository, enters outside/, steps back and
// names a committed repository inside again is no object source, with outside/ present
// and with it removed.
func TestCommandWalkMountsASubmodulePathLinkedOutAndBackIsNotAnObjectSource(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	url := "https://example.org/acme/shared-context.git"
	identity, ok := mounts.NormalizeSource(url)
	if !ok {
		t.Fatal("the source normalizes")
	}
	for _, outsidePresent := range []bool{true, false} {
		base, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		repo := filepath.Join(base, "repo")
		sub := filepath.Join(repo, "kept-sub")
		for _, dir := range []string{sub, filepath.Join(base, "outside")} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(sub, "README.md"), []byte("# shared\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		git(t, sub, "init", "-q")
		git(t, sub, "add", "-A")
		git(t, sub, "-c", "user.email=t@e.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "-qm", "seed")
		pin := git(t, sub, "rev-parse", "HEAD")
		gitmodules := "[submodule \"shared\"]\n\tpath = shared\n\turl = " + url + "\n"
		if err := os.WriteFile(filepath.Join(repo, ".gitmodules"), []byte(gitmodules), 0o644); err != nil {
			t.Fatal(err)
		}
		via := filepath.Join(base, "via")
		if err := os.Symlink("repo", via); err != nil {
			t.Skipf("symbolic links are not available here: %v", err)
		}
		if err := os.Symlink(filepath.FromSlash("../outside/../repo/kept-sub"), filepath.Join(repo, "shared")); err != nil {
			t.Fatal(err)
		}
		if !outsidePresent {
			if err := os.RemoveAll(filepath.Join(base, "outside")); err != nil {
				t.Fatal(err)
			}
		}
		candidates, _ := mounts.ObjectSourceCandidates(via, mounts.MountDecl{Name: "shared", Source: url, Pin: pin}, identity)
		if len(candidates) != 0 {
			t.Fatalf("outside/ present %v: %+v", outsidePresent, candidates)
		}
	}
}
