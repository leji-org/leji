package fsx

import (
	"io"
	"os"
	"path/filepath"
	"testing"
)

// The verified open on the walk: the source is located by the containment walk from the
// root it is handed, so what stands outside the root decides nothing. Each fixture is a
// layer under base/repo, reached as base/via (a link to repo), with base/outside beside
// it; the root is handed as received, base/via.

// linkedRoot lays out base/repo with docs/real.md, base/via -> repo, and base/outside,
// and returns the received root (base/via) and the repository (base/repo).
func linkedRoot(t *testing.T) (via, repo, outside string) {
	t.Helper()
	base := t.TempDir()
	repo = filepath.Join(base, "repo")
	outside = filepath.Join(base, "outside")
	for _, dir := range []string{filepath.Join(repo, "docs"), outside} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(repo, "docs", "real.md"), []byte("inside\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	via = filepath.Join(base, "via")
	if err := os.Symlink("repo", via); err != nil {
		t.Skipf("symbolic links are not available here: %v", err)
	}
	return via, repo, outside
}

// readUnderRoot opens abs on the walk from root, allowing anything the walk places, and
// returns the bytes, or ok=false when no descriptor came back.
func readUnderRoot(t *testing.T, root, abs string) (string, bool) {
	t.Helper()
	src, err := OpenVerifiedSourceUnderRoot(root, abs, func(string) bool { return true })
	if err != nil {
		t.Fatalf("OpenVerifiedSourceUnderRoot: %v", err)
	}
	if src.File == nil {
		return "", false
	}
	defer func() { _ = src.File.Close() }()
	body, err := io.ReadAll(src.File)
	if err != nil {
		t.Fatal(err)
	}
	return string(body), true
}

func TestOpenVerifiedSourceUnderRootRefusesALinkOutOfTheRootAndBackInBothStates(t *testing.T) {
	via, repo, outside := linkedRoot(t)
	link := filepath.Join(repo, "docs", "linked.md")
	if err := os.Symlink(filepath.Join("..", "..", "outside", "..", "repo", "docs", "real.md"), link); err != nil {
		t.Fatal(err)
	}
	abs := filepath.Join(via, "docs", "linked.md")
	if _, ok := readUnderRoot(t, via, abs); ok {
		t.Fatal("with outside/ present, a link out of the root and back must not open")
	}
	if err := os.RemoveAll(outside); err != nil {
		t.Fatal(err)
	}
	if _, ok := readUnderRoot(t, via, abs); ok {
		t.Fatal("with outside/ removed, a link out of the root and back must not open")
	}
	// The root-less open follows the same link to the file inside when outside/ exists,
	// which is the difference the walk removes.
}

func TestOpenVerifiedSourceUnderRootOpensAPlainFile(t *testing.T) {
	via, _, _ := linkedRoot(t)
	body, ok := readUnderRoot(t, via, filepath.Join(via, "docs", "real.md"))
	if !ok || body != "inside\n" {
		t.Fatalf("a plain file under the root must open: %q, %v", body, ok)
	}
}

func TestOpenVerifiedSourceUnderRootJudgesTheLocationTheWalkGives(t *testing.T) {
	// The root handed as received, a link: allow sees the location under the resolved
	// root, never the spelling through the root's own link.
	via, repo, _ := linkedRoot(t)
	R, ok := ResolvedPath(repo)
	if !ok {
		t.Fatal("the repository must resolve")
	}
	var judged string
	src, err := OpenVerifiedSourceUnderRoot(via, filepath.Join(via, "docs", "real.md"), func(real string) bool {
		judged = real
		return true
	})
	if err != nil || src.File == nil {
		t.Fatalf("the file must open: %v", err)
	}
	_ = src.File.Close()
	if want := filepath.Join(R, "docs", "real.md"); judged != want || src.Real != want {
		t.Fatalf("judged %q and real %q, want %q", judged, src.Real, want)
	}
}

func TestOpenVerifiedSourceUnderRootRefusesAPathSpelledUnderAnotherRoot(t *testing.T) {
	// A source spelled under a root other than the one handed is outside it: the walk
	// holds only the root as handed and its resolution.
	via, _, outside := linkedRoot(t)
	stray := filepath.Join(outside, "stray.md")
	if err := os.WriteFile(stray, []byte("outside\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, ok := readUnderRoot(t, via, stray); ok {
		t.Fatal("a file outside the root must not open")
	}
}
