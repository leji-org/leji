package mounts

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
)

// The mounts directory a relative root is handed is established under the root as
// GuardRoot reads it, after a cd through a link where the kernel's working directory
// and $PWD climb to different directories: the kernel's.
func TestAMountsDirectoryUnderARelativeRootAfterACdThroughALinkIsUnderTheGuardedRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: Windows keeps no logical working directory")
	}
	T, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{filepath.Join(T, "repo"), filepath.Join(T, "outside", "deep")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join("..", "outside", "deep"), filepath.Join(T, "repo", "cwd")); err != nil {
		t.Fatal(err)
	}
	logical := filepath.Join(T, "repo", "cwd")
	t.Chdir(logical)
	t.Setenv("PWD", logical)
	rel := filepath.Join(".leji", "mounts", "store", "x")
	got, ok, err := establishMountsDir("..", filepath.Join("..", rel), nil)
	if err != nil || !ok {
		t.Fatalf("established: %v %v", ok, err)
	}
	root := fsx.GuardRoot("..")
	if root != filepath.Join(T, "outside") {
		t.Errorf("GuardRoot(..): the physical directory's resolution: %q", root)
	}
	if got != filepath.Join(root, rel) {
		t.Errorf("the mounts directory is under the guarded root %q: %q", root, got)
	}
	if _, err := os.Stat(filepath.Join(T, "repo", ".leji")); !os.IsNotExist(err) {
		t.Errorf("nothing is made under the logical directory: %v", err)
	}
}
