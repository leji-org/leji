package git

import (
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// What a command can say about git for its root: git named a working tree
// (repository), there is nothing for git to find or git said there is none
// (no-repository), or a `.git` entry stands at or above the root and git did not
// confirm a repository (no-answer). Mirrors the reference's test/git-answer.test.ts.

// answerRealPath is the search path this process started with, where the real git is found.
var answerRealPath = os.Getenv("PATH")

// answerStubs are the shell stubs that stand in for git, by name.
var answerStubs = map[string]func(root string) string{
	"exit-1": func(string) string { return "exit 1\n" },
	"ownership": func(root string) string {
		return "printf '%s\\n' \"fatal: detected dubious ownership in repository at '" + root + "'\" >&2\nexit 128\n"
	},
	"quoted-path": func(string) string {
		return "printf '%s\\n' \"fatal: detected dubious ownership in repository at '/x/not a git repository/y'\" >&2\nexit 128\n"
	},
	"warning-first": func(string) string {
		return "printf '%s\\n' \"warning: x\" \"fatal: not a git repository\" >&2\nexit 128\n"
	},
}

// answerGit is the real git, building a tree: a fixed identity and no configuration from the machine.
func answerGit(t *testing.T, T, dir string, args ...string) {
	t.Helper()
	config := filepath.Join(T, "gitconfig")
	if err := os.WriteFile(config, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("git", append([]string{"-c", "commit.gpgsign=false"}, args...)...)
	cmd.Dir = dir
	env := []string{"PATH=" + answerRealPath, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + config,
		"GIT_CEILING_DIRECTORIES=" + T, "GIT_AUTHOR_NAME=Leji Fixtures", "GIT_AUTHOR_EMAIL=fixtures@leji.org",
		"GIT_COMMITTER_NAME=Leji Fixtures", "GIT_COMMITTER_EMAIL=fixtures@leji.org"}
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "GIT_") && !strings.HasPrefix(kv, "PATH=") {
			env = append(env, kv)
		}
	}
	cmd.Env = env
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
}

// answerUse leaves no GIT_* variable on this process but the ceiling and inherit, and
// puts the named git on the path, for the rest of the test.
func answerUse(t *testing.T, T, git, root string, inherit map[string]string) {
	t.Helper()
	if git != "real" && git != "none" && runtime.GOOS == "windows" {
		t.Skip("a shell stub cannot stand in for git.exe on Windows")
	}
	for _, kv := range os.Environ() {
		if name, _, _ := strings.Cut(kv, "="); strings.HasPrefix(name, "GIT_") {
			t.Setenv(name, "")
			_ = os.Unsetenv(name)
		}
	}
	path := answerRealPath
	if git != "real" {
		path = filepath.Join(T, "bin-"+git)
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
		if stub, ok := answerStubs[git]; ok {
			if err := os.WriteFile(filepath.Join(path, "git"), []byte("#!/bin/sh\n"+stub(root)), 0o755); err != nil {
				t.Fatal(err)
			}
		}
	}
	t.Setenv("PATH", path)
	t.Setenv("GIT_CEILING_DIRECTORIES", T)
	for k, v := range inherit {
		t.Setenv(k, v)
	}
}

func answerDir(t *testing.T, parts ...string) string {
	t.Helper()
	dir := filepath.Join(parts...)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func answerWrite(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func answerLink(t *testing.T, target, at string) {
	t.Helper()
	if err := os.Symlink(target, at); err != nil {
		t.Skipf("a link cannot be made here: %v", err)
	}
}

// answerArranged is a case's root and the variables its run inherits; "ceiling" names
// the ceiling when it is not the tree's top.
type answerArranged struct {
	root    string
	inherit map[string]string
}

func answerRepository(t *testing.T, T string) answerArranged {
	root := answerDir(t, T, "root")
	answerGit(t, T, root, "init", "-q", "-b", "main")
	return answerArranged{root: root}
}

func answerPlain(t *testing.T, T string) answerArranged {
	return answerArranged{root: answerDir(t, T, "root")}
}

func answerGitfile(body string) func(t *testing.T, T string) answerArranged {
	return func(t *testing.T, T string) answerArranged {
		root := answerDir(t, T, "root")
		answerWrite(t, filepath.Join(root, ".git"), strings.ReplaceAll(body, "<T>", T))
		return answerArranged{root: root}
	}
}

func answerWith(make func(*testing.T, string) answerArranged, k, v string) func(*testing.T, string) answerArranged {
	return func(t *testing.T, T string) answerArranged {
		a := make(t, T)
		a.inherit = map[string]string{k: strings.ReplaceAll(v, "<T>", T)}
		return a
	}
}

func answerNoDotDotThroughLinks(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("Windows takes a .. from the spelling before it reaches any link")
	}
}

// answerTwoUp is a repository at T/up and the root two levels below it.
func answerTwoUp(t *testing.T, T string) string {
	up := answerDir(t, T, "up")
	answerGit(t, T, up, "init", "-q", "-b", "main")
	return answerDir(t, up, "mid", "root")
}

// answerBesideFile is answerTwoUp with a regular file f at the level between, and the
// ceilings T and that level followed by names.
func answerBesideFile(names ...string) func(t *testing.T, T string) answerArranged {
	return func(t *testing.T, T string) answerArranged {
		root := answerTwoUp(t, T)
		mid := filepath.Join(T, "up", "mid")
		answerWrite(t, filepath.Join(mid, "f"), "")
		entry := strings.Join(append([]string{mid}, names...), string(filepath.Separator))
		ceiling := T + string(filepath.ListSeparator) + entry
		return answerArranged{root, map[string]string{"GIT_CEILING_DIRECTORIES": ceiling}}
	}
}

func TestGitAnswerCases(t *testing.T) {
	cases := []struct {
		id     string
		gits   []string
		expect Class
		make   func(t *testing.T, T string) answerArranged
	}{
		{"a", []string{"real"}, Repository, answerRepository},
		{"b", []string{"real"}, NoRepository, answerPlain},
		{"c", []string{"none"}, NoRepository, answerPlain},
		{"d", []string{"exit-1"}, NoRepository, answerPlain},
		{"e", []string{"none"}, NoAnswer, answerRepository},
		{"f", []string{"exit-1"}, NoAnswer, answerRepository},
		{"g", []string{"ownership"}, NoAnswer, answerRepository},
		{"h", []string{"real", "none"}, NoRepository, answerGitfile("gitdir: <T>/missing\n")},
		{"i", []string{"real", "none"}, NoRepository, func(t *testing.T, T string) answerArranged {
			up := answerDir(t, T, "up")
			answerGit(t, T, up, "init", "-q", "-b", "main")
			return answerArranged{answerDir(t, up, "root"), map[string]string{"GIT_CEILING_DIRECTORIES": up}}
		}},
		{"k", []string{"none"}, NoAnswer, func(t *testing.T, T string) answerArranged {
			if runtime.GOOS == "windows" {
				t.Skip("a mode does not make a directory unsearchable on Windows")
			}
			root := answerDir(t, T, "locked", "root")
			if err := os.Chmod(filepath.Join(T, "locked"), 0); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(filepath.Join(T, "locked"), 0o755) })
			if _, err := os.Lstat(filepath.Join(root, ".git")); errors.Is(err, fs.ErrNotExist) {
				t.Skip("this process can search a directory whose mode is 000 (a superuser)")
			}
			return answerArranged{root: root}
		}},
		{"l", []string{"quoted-path"}, NoAnswer, answerRepository},
		{"m", []string{"real"}, NoAnswer, answerWith(answerRepository, "GIT_DIR", "<T>/missing")},
		{"n", []string{"warning-first"}, NoAnswer, answerRepository},
		{"o", []string{"none"}, NoAnswer, func(t *testing.T, T string) answerArranged {
			other := answerDir(t, T, "other")
			answerGit(t, T, other, "init", "-q", "-b", "main")
			inherit := map[string]string{"GIT_DIR": filepath.Join(other, ".git"), "GIT_WORK_TREE": other}
			return answerArranged{answerDir(t, T, "root"), inherit}
		}},
		{"p", []string{"none"}, NoAnswer, answerGitfile("gitdir: <T>/meta\nsub\n")},
		{"q", []string{"none"}, NoAnswer, func(t *testing.T, T string) answerArranged {
			root := answerDir(t, T, "root")
			answerWrite(t, filepath.Join(T, "target-gitfile"), "gitdir: "+filepath.Join(T, "missing")+"\n")
			answerLink(t, filepath.Join(T, "target-gitfile"), filepath.Join(root, ".git"))
			return answerArranged{root: root}
		}},
		{"r", []string{"none"}, NoAnswer, func(t *testing.T, T string) answerArranged {
			answerLink(t, filepath.Join(T, "nowhere"), filepath.Join(T, "dangling"))
			return answerGitfile("gitdir: <T>/dangling\n")(t, T)
		}},
		{"s", []string{"real"}, NoRepository, answerWith(answerPlain, "GIT_EDITOR", "true")},
		{"t", []string{"real"}, NoAnswer, answerWith(answerPlain, "GIT_COMMON_DIR", "<T>/missing")},
		{"u", []string{"none"}, NoAnswer, func(t *testing.T, T string) answerArranged {
			answerNoDotDotThroughLinks(t)
			answerDir(t, T, "deep", "a")
			answerDir(t, T, "deep", "meta")
			answerLink(t, filepath.Join(T, "deep", "a"), filepath.Join(T, "l"))
			return answerGitfile("gitdir: ../l/../meta\n")(t, T)
		}},
		{"v", []string{"none"}, NoAnswer, func(t *testing.T, T string) answerArranged {
			root := answerTwoUp(t, T)
			answerLink(t, filepath.Join(T, "up", "mid"), filepath.Join(T, "alias"))
			ceiling := strings.Join([]string{T, "", filepath.Join(T, "alias")}, string(filepath.ListSeparator))
			return answerArranged{root, map[string]string{"GIT_CEILING_DIRECTORIES": ceiling}}
		}},
		{"w", []string{"real", "none"}, NoRepository, func(t *testing.T, T string) answerArranged {
			answerNoDotDotThroughLinks(t)
			root := answerTwoUp(t, T)
			answerDir(t, T, "deep", "a")
			answerLink(t, filepath.Join(T, "deep", "a"), filepath.Join(T, "l"))
			ceiling := T + string(filepath.ListSeparator) + filepath.Join(T, "l") + "/../../up/mid"
			return answerArranged{root, map[string]string{"GIT_CEILING_DIRECTORIES": ceiling}}
		}},
		{"x", []string{"none"}, NoAnswer, func(t *testing.T, T string) answerArranged {
			if runtime.GOOS == "windows" {
				t.Skip("a backslash separates names on Windows")
			}
			root := answerTwoUp(t, T)
			named := answerDir(t, T, `up\mid`)
			ceiling := T + string(filepath.ListSeparator) + named
			return answerArranged{root, map[string]string{"GIT_CEILING_DIRECTORIES": ceiling}}
		}},
		{"y", []string{"real", "none"}, NoRepository, answerBesideFile("f", "..")},
		{"y2", []string{"none"}, NoAnswer, answerBesideFile("f", "x", "..", "..")},
		{"y3", []string{"none"}, NoAnswer, answerBesideFile("missing", "..")},
	}
	for _, c := range cases {
		for _, git := range c.gits {
			t.Run(c.id+"-"+git, func(t *testing.T) {
				T, err := filepath.EvalSymlinks(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				a := c.make(t, T)
				answerUse(t, T, git, a.root, a.inherit)
				if got := Answer(a.root); got != c.expect {
					t.Fatalf("Answer = %q, want %q", got, c.expect)
				}
			})
		}
	}
}
