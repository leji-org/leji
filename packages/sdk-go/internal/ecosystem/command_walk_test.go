package ecosystem

import (
	"os"
	"path/filepath"
	"testing"
)

// The ecosystem report opens a root manifest through the verified open on the walk from
// the root, under a root reached through a link (base/via -> base/repo). A manifest that
// is a link out of the repository and back is refused with outside/ present and with it
// removed: a guard, since the up-front lstat already refuses any link.
func TestCommandWalkEcosystemARootManifestLinkedOutAndBackIsRefused(t *testing.T) {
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
		if err := os.WriteFile(filepath.Join(repo, "kept", "package.json"), []byte(`{"name":"x"}`+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		via := filepath.Join(base, "via")
		if err := os.Symlink("repo", via); err != nil {
			t.Skipf("symbolic links are not available here: %v", err)
		}
		if err := os.Symlink(filepath.FromSlash("../outside/../repo/kept/package.json"), filepath.Join(repo, "package.json")); err != nil {
			t.Fatal(err)
		}
		if !outsidePresent {
			if err := os.RemoveAll(filepath.Join(base, "outside")); err != nil {
				t.Fatal(err)
			}
		}
		status := ""
		for _, r := range Detect(via).All {
			if r.Ecosystem == "node" {
				status = r.Status
			}
		}
		if status != "refused-evidence" {
			t.Fatalf("outside/ present %v: the node record is %q", outsidePresent, status)
		}
	}
}
