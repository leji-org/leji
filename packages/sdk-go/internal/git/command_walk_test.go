package git

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The changelog history check's HEAD read places the declared path by the containment
// walk from the root, under a root reached through a link (base/via -> base/repo), and
// hands git the location relative to the top level.

const walkChangelog = "docs/context-changelog.json"

// historyLayer is base/repo with the changelog committed, base/via linked to it, and
// base/outside beside them. It returns the received root and the repository.
func historyLayer(t *testing.T) (via, repo string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo = filepath.Join(base, "repo")
	if err := os.MkdirAll(filepath.Join(repo, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(base, "outside"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, filepath.FromSlash(walkChangelog)), []byte("{\"entries\": []}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"init", "-q"},
		{"config", "user.email", "t@e.com"},
		{"config", "user.name", "T"},
		{"config", "commit.gpgsign", "false"},
		{"config", "core.autocrlf", "false"},
		{"add", "-A"},
		{"commit", "-qm", "seed"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	via = filepath.Join(base, "via")
	if err := os.Symlink("repo", via); err != nil {
		t.Skipf("symbolic links are not available here: %v", err)
	}
	return via, repo
}

func committedText(t *testing.T, repo string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join(repo, filepath.FromSlash(walkChangelog)))
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func TestCommandWalkGitADeclaredPathLinkedOutAndBackHasNoBaseline(t *testing.T) {
	for _, outsidePresent := range []bool{true, false} {
		via, repo := historyLayer(t)
		link := filepath.Join(repo, "docs", "head-link.json")
		if err := os.Symlink(filepath.FromSlash("../../outside/../repo/"+walkChangelog), link); err != nil {
			t.Fatal(err)
		}
		if !outsidePresent {
			if err := os.RemoveAll(filepath.Join(filepath.Dir(repo), "outside")); err != nil {
				t.Fatal(err)
			}
		}
		if got, ok := ShowHead(via, "docs/head-link.json"); ok {
			t.Fatalf("outside/ present %v: a baseline was read: %q", outsidePresent, got)
		}
	}
}

func TestCommandWalkGitADeclaredPathWithATrailingSeparatorReadsItsHEADCopy(t *testing.T) {
	via, repo := historyLayer(t)
	if got, ok := ShowHead(via, walkChangelog+"/"); !ok || got != committedText(t, repo) {
		t.Fatalf("got %q, %v", got, ok)
	}
}

func TestCommandWalkGitADeclaredPathReachedThroughAChainOf64LinksReadsItsHEADCopy(t *testing.T) {
	via, repo := historyLayer(t)
	for i := 0; i < 64; i++ {
		target := "chain-" + strconv.Itoa(i+1) + ".json"
		if i == 63 {
			target = "context-changelog.json"
		}
		if err := os.Symlink(target, filepath.Join(repo, "docs", "chain-"+strconv.Itoa(i)+".json")); err != nil {
			t.Fatal(err)
		}
	}
	if got, ok := ShowHead(via, "docs/chain-0.json"); !ok || got != committedText(t, repo) {
		t.Fatalf("got %q, %v", got, ok)
	}
}

func TestCommandWalkGitADeclaredPathMissingFromTheWorkingTreeReadsItsHEADCopy(t *testing.T) {
	via, repo := historyLayer(t)
	want := committedText(t, repo)
	if err := os.Remove(filepath.Join(repo, filepath.FromSlash(walkChangelog))); err != nil {
		t.Fatal(err)
	}
	if got, ok := ShowHead(via, walkChangelog); !ok || got != want {
		t.Fatalf("got %q, %v", got, ok)
	}
}

func TestCommandWalkGitADeclaredPathInAnotherLetterCaseReadsItsHEADCopyOnACaseInsensitiveVolume(t *testing.T) {
	via, repo := historyLayer(t)
	if _, err := os.Lstat(filepath.Join(repo, filepath.FromSlash(strings.ToUpper(walkChangelog)))); err != nil {
		t.Skip("a case-sensitive volume")
	}
	if got, ok := ShowHead(via, "docs/CONTEXT-CHANGELOG.JSON"); !ok || got != committedText(t, repo) {
		t.Fatalf("got %q, %v", got, ok)
	}
}
