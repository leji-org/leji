package initcmd

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// The preflight's "is the root the working directory" test compares the two roots as
// the guards judge them (GuardRoot on both sides), so a root given through a link to the
// working directory is still the working directory, and the printed commands name no
// --root. A guard on the root's own resolution: the outcome does not move.
func TestCommandWalkPreflightARootLinkedToTheWorkingDirectoryIsTheWorkingDirectory(t *testing.T) {
	dir := preflightGitLayer(t)
	via := filepath.Join(t.TempDir(), "via")
	if err := os.Symlink(dir, via); err != nil {
		t.Skipf("symbolic links are not available here: %v", err)
	}
	prev, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(prev) })
	hio, _ := queryIO(nil)
	got := rowOf(t, runFor(t, via, nil, twoHosts, hio).Checks, CheckMCP).Fix
	want := []string{"leji start", "leji doctor --agent claude-code", "leji doctor --agent codex"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("fix = %q, want %q", got, want)
	}
}
