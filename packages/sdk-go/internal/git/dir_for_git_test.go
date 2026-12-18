package git

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// TestDirForGitCleansAgainstTheWorkingDirectory: the directory made absolute against the
// working directory and cleaned, without reading through a link before a `..`, and an
// absolute clean path as given. The fallback, the argument as given when no working
// directory can be read, is not reached here: the working-directory read is private to
// the fsx package. Mirrors the reference's unit test in test/root-git-reads.test.ts.
func TestDirForGitCleansAgainstTheWorkingDirectory(t *testing.T) {
	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	T := filepath.Join(parent, "a")
	for _, dir := range []string{filepath.Join(T, "repo"), filepath.Join(T, "other", "repo"), filepath.Join(T, "other", "deep"), filepath.Join(T, "noperm")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(T, "file"), []byte("a regular file\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("other", "deep"), filepath.Join(T, "x")); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("a link cannot be made here: %v", err)
		}
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		noperm := filepath.Join(T, "noperm")
		if err := os.Chmod(noperm, 0); err != nil {
			t.Fatal(err)
		}
		// A directory left unsearchable could not be removed, so its mode goes back first.
		t.Cleanup(func() { _ = os.Chmod(noperm, 0o755) })
	}
	t.Chdir(T)

	sep := string(filepath.Separator)
	repo := filepath.Join(T, "repo")
	for _, first := range []string{"x", "missing", "file", "noperm"} {
		spelling := strings.Join([]string{first, "..", "repo"}, sep)
		if got := DirForGit(spelling); got != repo {
			t.Errorf("DirForGit(%q) = %q, want %q", spelling, got, repo)
		}
	}
	if got := DirForGit(repo); got != repo {
		t.Errorf("an absolute clean path comes back unchanged: %q", got)
	}
	if got := DirForGit(""); got != T {
		t.Errorf("the empty string names the working directory: %q, want %q", got, T)
	}
}
