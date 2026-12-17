package cli

import (
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// The outputs that speak of git for a root, through the CLI in process: a committed layer
// where git gave no answer, a `.git` file naming a missing directory, and a layer with no
// `.git` at all, each under a ceiling at its own top. Mirrors the reference's
// test/git-answer.test.ts.

const gitAnswerNoAnswer = "git gave no answer here (git is missing, failed or timed out)"

// gitAnswerText is each output's words for a directory with no repository, then where
// git gave no answer.
var gitAnswerText = map[string][2]string{
	"unverifiable": {"not a git repository; append-only discipline cannot be verified",
		gitAnswerNoAnswer + "; append-only discipline cannot be verified"},
	"required": {"context layer is not in a git repository; core conformance requires git (a degraded, no-git copy cannot claim conformance)",
		gitAnswerNoAnswer + "; core conformance requires git, and this run could not confirm the repository"},
	"item":       {"not a git repository here; a degraded copy cannot verify conformance", gitAnswerNoAnswer + "; this run could not confirm the repository"},
	"hookRow":    {"not a git repository", gitAnswerNoAnswer},
	"hooksError": {"not a git repository; hooks need one", gitAnswerNoAnswer + "; hooks need a repository git can read"},
}

var gitAnswerRealPath = os.Getenv("PATH")

// gitAnswerLayer is the example layer at T/layer: committed, a `.git` file naming a
// missing directory, or no `.git` at all. The run that follows finds git as git says.
func gitAnswerLayer(t *testing.T, kind, git string) string {
	t.Helper()
	if git == "exit-1" && runtime.GOOS == "windows" {
		t.Skip("a shell stub cannot stand in for git.exe on Windows")
	}
	T, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(T, "layer")
	copyFixture(t, "valid-badge-indexed", root)
	switch kind {
	case "committed":
		config := filepath.Join(T, "gitconfig")
		rootGitReadsWrite(t, config, "")
		for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"add", "-A"}, {"commit", "-q", "-m", "seed"}} {
			cmd := exec.Command("git", append([]string{"-c", "commit.gpgsign=false"}, args...)...)
			cmd.Dir = root
			cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + config, "GIT_CEILING_DIRECTORIES=" + T,
				"GIT_AUTHOR_NAME=x", "GIT_AUTHOR_EMAIL=x@leji.org", "GIT_COMMITTER_NAME=x", "GIT_COMMITTER_EMAIL=x@leji.org"}
			for _, kv := range os.Environ() {
				if !strings.HasPrefix(kv, "GIT_") {
					cmd.Env = append(cmd.Env, kv)
				}
			}
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("git %v: %v: %s", args, err, out)
			}
		}
	case "gitfile":
		rootGitReadsWrite(t, filepath.Join(root, ".git"), "gitdir: "+filepath.Join(T, "missing")+"\n")
	}
	for _, kv := range os.Environ() {
		if name, _, _ := strings.Cut(kv, "="); strings.HasPrefix(name, "GIT_") {
			t.Setenv(name, "")
			_ = os.Unsetenv(name)
		}
	}
	path := gitAnswerRealPath
	if git != "real" {
		path = filepath.Join(T, "bin-"+git)
		if git == "exit-1" {
			rootGitReadsWrite(t, filepath.Join(path, "git"), "#!/bin/sh\nexit 1\n")
			if err := os.Chmod(filepath.Join(path, "git"), 0o755); err != nil {
				t.Fatal(err)
			}
		} else if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", path)
	t.Setenv("GIT_CEILING_DIRECTORIES", T)
	return root
}

type gitAnswerReport struct {
	VerifiedLevel string `json:"verifiedLevel"`
	Items         []struct {
		ID, Status, Detail string
	} `json:"items"`
	Findings []struct{ Rule, Message string } `json:"findings"`
	Checks   []map[string]any                 `json:"checks"`
}

func gitAnswerRun(t *testing.T, argv ...string) (int, gitAnswerReport, string, string) {
	t.Helper()
	code, out, errs := captureRun(t, argv)
	var r gitAnswerReport
	if strings.Contains(strings.Join(argv, " "), "--json") {
		if err := json.Unmarshal([]byte(out), &r); err != nil {
			t.Fatalf("%v: %v: %s", argv, err, out)
		}
	}
	return code, r, out, errs
}

func (r gitAnswerReport) rules() []string {
	var out []string
	for _, f := range r.Findings {
		out = append(out, f.Rule)
	}
	return out
}

func (r gitAnswerReport) git() (status, detail string) {
	for _, i := range r.Items {
		if i.ID == "git" {
			return i.Status, i.Detail
		}
	}
	return "", ""
}

// gitAnswerOutputs checks every output in column which and returns the conformance run.
func gitAnswerOutputs(t *testing.T, root string, which int) (int, gitAnswerReport) {
	t.Helper()
	code, r, out, _ := gitAnswerRun(t, "validate", "--json", "--root", root)
	var messages []string
	for _, f := range r.Findings {
		if f.Rule == "changelog-unverifiable" || f.Rule == "git-required" {
			messages = append(messages, f.Message)
		}
	}
	if want := []string{gitAnswerText["unverifiable"][which], gitAnswerText["required"][which]}; code != 0 || !slices.Equal(messages, want) {
		t.Fatalf("validate: exit %d, %q, want %q\n%s", code, messages, want, out)
	}
	_, _, out, _ = gitAnswerRun(t, "changelog", "check", "--root", root)
	if !strings.Contains(out, "changelog-unverifiable docs/context-changelog.json: "+gitAnswerText["unverifiable"][which]+"\n") {
		t.Fatalf("changelog check: %s", out)
	}
	_, doctor, _, _ := gitAnswerRun(t, "doctor", "--json", "--root", root)
	want := map[string]any{"id": "hook", "status": "missing", "detail": gitAnswerText["hookRow"][which], "fix": nil}
	if i := slices.IndexFunc(doctor.Checks, func(c map[string]any) bool { return c["id"] == "hook" }); i < 0 || !reflect.DeepEqual(doctor.Checks[i], want) {
		t.Fatalf("doctor hook row: %v", doctor.Checks)
	}
	hooksCode, _, _, errs := gitAnswerRun(t, "ci", "--hooks", "--root", root)
	if hooksCode != 2 || errs != "leji: "+gitAnswerText["hooksError"][which]+"\n" {
		t.Fatalf("ci --hooks: exit %d, %q", hooksCode, errs)
	}
	code, r, _, _ = gitAnswerRun(t, "conformance", "--json", "--root", root)
	return code, r
}

func gitAnswerFiles(t *testing.T, root string) []string {
	t.Helper()
	var files []string
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if d != nil && d.Name() == ".git" {
			return filepath.SkipDir
		}
		files = append(files, p)
		return err
	})
	return files
}

func TestGitAnswerNoAnswerOutputs(t *testing.T) {
	for _, git := range []string{"none", "exit-1"} {
		t.Run(git, func(t *testing.T) {
			root := gitAnswerLayer(t, "committed", git)
			code, r := gitAnswerOutputs(t, root, 1)
			if status, detail := r.git(); status != "unknown" || detail != gitAnswerText["item"][1] {
				t.Fatalf("git item: %s %q", status, detail)
			}
			if code != 0 || r.VerifiedLevel != "none" || slices.Contains(r.rules(), "conformance-claim") {
				t.Fatalf("conformance: exit %d, verified %s, rules %v", code, r.VerifiedLevel, r.rules())
			}
			before := gitAnswerFiles(t, root)
			code, badge, _, _ := gitAnswerRun(t, "badge", "--json", "--root", root)
			if code != 1 || !slices.Contains(badge.rules(), "badge-unverified") || slices.Contains(badge.rules(), "conformance-claim") {
				t.Fatalf("badge: exit %d, rules %v", code, badge.rules())
			}
			if after := gitAnswerFiles(t, root); !slices.Equal(after, before) {
				t.Fatalf("badge wrote a file: %v", after)
			}
		})
	}
}

func TestGitAnswerGitfileNamingAMissingDirectoryFails(t *testing.T) {
	for _, git := range []string{"real", "none"} {
		t.Run(git, func(t *testing.T) {
			root := gitAnswerLayer(t, "gitfile", git)
			code, r, _, _ := gitAnswerRun(t, "conformance", "--json", "--root", root)
			if status, detail := r.git(); status != "fail" || detail != gitAnswerText["item"][0] {
				t.Fatalf("git item: %s %q", status, detail)
			}
			if code != 1 || !slices.Contains(r.rules(), "conformance-claim") {
				t.Fatalf("conformance: exit %d, rules %v", code, r.rules())
			}
		})
	}
}

func TestGitAnswerNoRepositoryOutputs(t *testing.T) {
	root := gitAnswerLayer(t, "plain", "none")
	code, r := gitAnswerOutputs(t, root, 0)
	if status, detail := r.git(); status != "fail" || detail != gitAnswerText["item"][0] {
		t.Fatalf("git item: %s %q", status, detail)
	}
	if code != 1 || !slices.Contains(r.rules(), "conformance-claim") {
		t.Fatalf("conformance: exit %d, rules %v", code, r.rules())
	}
}
