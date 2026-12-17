package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/leji-org/leji/packages/sdk-go/internal/mounts"
)

// A root spelled `x/../repo`, where `x` is a link to `other/deep`, names `repo` when its
// `..` is cleaned first and `other/repo` when the operating system follows `x` first. The
// context layer is read at the cleaned spelling, so every git read a command makes for its
// root has to judge that directory too: run with the spelling, each command gives what it
// gives with `--root repo`, with each of the two candidates in turn the only repository.
// The same holds for a `..` after a name the operating system cannot pass through (one
// that is missing, a regular file, or a directory that cannot be searched), where git
// could not enter the spelling at all. Spellings that name one directory either way keep
// their own reading. Mirrors the reference's test/root-git-reads.test.ts.
//
// Every command runs in process from the directory that holds both candidates, on a tree
// of its own, so one run never sees another's writes.

const (
	rootGitReadsDate   = "2020-01-02"
	rootGitReadsSource = "https://github.com/acme/product-context"
	rootGitReadsPin    = "0123456789abcdef0123456789abcdef01234567"
)

// rootGitReadsGitEnv is a fixed identity and dates, and no configuration from the machine.
var rootGitReadsGitEnv = map[string]string{
	"GIT_AUTHOR_NAME":     "Leji Fixtures",
	"GIT_AUTHOR_EMAIL":    "fixtures@leji.org",
	"GIT_COMMITTER_NAME":  "Leji Fixtures",
	"GIT_COMMITTER_EMAIL": "fixtures@leji.org",
	"GIT_AUTHOR_DATE":     rootGitReadsDate + "T00:00:00Z",
	"GIT_COMMITTER_DATE":  rootGitReadsDate + "T00:00:00Z",
	"GIT_CONFIG_NOSYSTEM": "1",
}

// rootGitReadsUnset are the variables that could point git at another repository.
var rootGitReadsUnset = []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"}

// rootGitReadsArranged names the candidates that are git repositories.
var rootGitReadsArranged = map[string]string{
	"repo":  "only repo is a repository",
	"other": "only other/repo is a repository",
	"both":  "both are repositories",
}

type rootGitReadsTree struct {
	T, repo, other, config string
}

type rootGitReadsRun struct {
	code     int
	out, err string
	// files is every file under `repo`, `.git` aside, by its path from `repo`.
	files map[string]string
	// todays are the dates the run could have taken for today.
	todays []string
}

type rootGitReadsRow struct {
	name string
	argv func(root string) []string
	// oneFile: the candidates hold one file of their own instead of the fixture.
	oneFile bool
	// prepare runs on every candidate before the repositories commit.
	prepare func(t *testing.T, dir, which string, repository bool)
	// after runs on every candidate after the repositories commit.
	after func(t *testing.T, tree rootGitReadsTree, dir, which string, repository bool)
	// expect is the literal result for `--root repo`; repository says whether `repo` is one.
	expect func(t *testing.T, r rootGitReadsRun, tree rootGitReadsTree, repository bool)
	// compared is the standard output as the two runs are compared, where another row
	// pins a part of it.
	compared func(t *testing.T, out string) string
}

// rootGitReadsEnv is the environment of every run and every git call that builds a tree:
// the identity, an empty global configuration, and a ceiling at the tree, so a candidate
// that is no repository reads as none wherever the temporary directory sits.
func rootGitReadsEnv(tree rootGitReadsTree) map[string]string {
	env := map[string]string{"GIT_CONFIG_GLOBAL": tree.config, "GIT_CEILING_DIRECTORIES": tree.T}
	for k, v := range rootGitReadsGitEnv {
		env[k] = v
	}
	return env
}

// rootGitReadsUse sets the tree's environment on this process for the rest of the test.
func rootGitReadsUse(t *testing.T, tree rootGitReadsTree) {
	t.Helper()
	for k, v := range rootGitReadsEnv(tree) {
		t.Setenv(k, v)
	}
	for _, k := range rootGitReadsUnset {
		t.Setenv(k, "")
		_ = os.Unsetenv(k)
	}
}

func rootGitReadsGit(t *testing.T, tree rootGitReadsTree, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...)
	cmd.Dir = dir
	env := []string{}
	for _, kv := range os.Environ() {
		if !slices.Contains(rootGitReadsUnset, strings.SplitN(kv, "=", 2)[0]) {
			env = append(env, kv)
		}
	}
	for k, v := range rootGitReadsEnv(tree) {
		env = append(env, k+"="+v)
	}
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

func rootGitReadsWrite(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// rootGitReadsLink makes a link; one that cannot be made skips the cell on Windows.
func rootGitReadsLink(t *testing.T, target, at string) {
	t.Helper()
	if err := os.Symlink(target, at); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("a link cannot be made here: %v", err)
		}
		t.Fatal(err)
	}
}

// rootGitReadsSkeleton is the tree every check runs in: `repo`, `other/repo`,
// `other/deep`, the link `x -> other/deep`, the regular file `file` and the directory
// `noperm`, with no `missing`. `noperm` is made unsearchable last, by rootGitReadsLock.
func rootGitReadsSkeleton(t *testing.T, parent, name string) rootGitReadsTree {
	t.Helper()
	T := filepath.Join(parent, name)
	tree := rootGitReadsTree{T, filepath.Join(T, "repo"), filepath.Join(T, "other", "repo"), filepath.Join(parent, "gitconfig")}
	for _, dir := range []string{tree.repo, tree.other, filepath.Join(T, "other", "deep"), filepath.Join(T, "noperm")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	rootGitReadsWrite(t, filepath.Join(T, "file"), "a regular file\n")
	if _, err := os.Stat(tree.config); err != nil {
		rootGitReadsWrite(t, tree.config, "")
	}
	rootGitReadsLink(t, filepath.Join("other", "deep"), filepath.Join(T, "x"))
	return tree
}

// rootGitReadsLock makes `noperm` unsearchable; its mode goes back before the tree is
// removed, since a directory left unsearchable could not be.
func rootGitReadsLock(t *testing.T, tree rootGitReadsTree) {
	t.Helper()
	if runtime.GOOS == "windows" {
		return
	}
	noperm := filepath.Join(tree.T, "noperm")
	if err := os.Chmod(noperm, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(noperm, 0o755) })
}

// rootGitReadsMake is the tree with the row's candidates in it, and the arrangement's
// repositories committed.
func rootGitReadsMake(t *testing.T, parent, name string, row rootGitReadsRow, arrangement string) rootGitReadsTree {
	t.Helper()
	tree := rootGitReadsSkeleton(t, parent, name)
	candidates := [][2]string{{"repo", tree.repo}, {"other", tree.other}}
	isRepository := func(which string) bool { return arrangement == "both" || arrangement == which }
	for _, c := range candidates {
		if row.oneFile {
			rootGitReadsWrite(t, filepath.Join(c[1], "notes.md"), "# Notes\n")
		} else {
			copyFixture(t, "valid-badge-indexed", c[1])
		}
		if row.prepare != nil {
			row.prepare(t, c[1], c[0], isRepository(c[0]))
		}
	}
	for _, c := range candidates {
		if !isRepository(c[0]) {
			continue
		}
		rootGitReadsGit(t, tree, c[1], "init", "-q", "-b", "main")
		rootGitReadsGit(t, tree, c[1], "add", "-A")
		rootGitReadsGit(t, tree, c[1], "commit", "-q", "-m", "seed")
		rootGitReadsGit(t, tree, c[1], "remote", "add", "origin", "https://gitlab.com/acme/"+c[0]+".git")
	}
	if row.after != nil {
		for _, c := range candidates {
			row.after(t, tree, c[1], c[0], isRepository(c[0]))
		}
	}
	rootGitReadsLock(t, tree)
	return tree
}

func rootGitReadsSnapshot(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Name() == ".git" {
			return filepath.SkipDir
		}
		rel, _ := filepath.Rel(dir, p)
		rel = filepath.ToSlash(rel)
		switch {
		case d.Type()&os.ModeSymlink != 0:
			target, _ := os.Readlink(p)
			out[rel] = "-> " + target
		case !d.IsDir():
			body, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			out[rel] = string(body)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func rootGitReadsToday() string { return time.Now().UTC().Format("2006-01-02") }

// rootGitReadsRunIn is one run of the CLI from the tree's top, with nothing written under
// `other/repo`.
func rootGitReadsRunIn(t *testing.T, tree rootGitReadsTree, argv []string) rootGitReadsRun {
	t.Helper()
	elsewhere := rootGitReadsSnapshot(t, tree.other)
	todays := []string{rootGitReadsToday()}
	rootGitReadsUse(t, tree)
	prev, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(tree.T); err != nil {
		t.Fatal(err)
	}
	code, out, errs := captureRun(t, argv)
	if err := os.Chdir(prev); err != nil {
		t.Fatal(err)
	}
	todays = append(todays, rootGitReadsToday())
	if diff := rootGitReadsFirstDiff(rootGitReadsSnapshot(t, tree.other), elsewhere); diff != "" {
		t.Fatalf("something was written under other/repo: %s", diff)
	}
	return rootGitReadsRun{code, out, errs, rootGitReadsSnapshot(t, tree.repo), todays}
}

var rootGitReadsGeneratedAt = regexp.MustCompile(`("generatedAt": ")[^"]*"`)

// rootGitReadsComparable is a run as two runs are compared: each tree's own top and
// today's date replaced by one placeholder, and the index's `generatedAt` left out.
func rootGitReadsComparable(r rootGitReadsRun, tree rootGitReadsTree) map[string]string {
	quoted, _ := json.Marshal(tree.T)
	norm := func(s string) string {
		s = strings.ReplaceAll(s, tree.T, "<T>")
		s = strings.ReplaceAll(s, string(quoted[1:len(quoted)-1]), "<T>")
		for _, day := range r.todays {
			s = strings.ReplaceAll(s, day, "<today>")
		}
		return s
	}
	out := map[string]string{"(exit)": fmt.Sprint(r.code), "(stdout)": norm(r.out), "(stderr)": norm(r.err)}
	for rel, body := range r.files {
		out[rel] = rootGitReadsGeneratedAt.ReplaceAllString(norm(body), `$1<generatedAt>"`)
	}
	return out
}

// rootGitReadsFirstDiff names the first entry where two snapshots differ, or "".
func rootGitReadsFirstDiff(got, want map[string]string) string {
	keys := []string{}
	for k := range got {
		keys = append(keys, k)
	}
	for k := range want {
		if _, ok := got[k]; !ok {
			keys = append(keys, k)
		}
	}
	slices.Sort(keys)
	for _, k := range keys {
		g, gok := got[k]
		w, wok := want[k]
		if gok != wok || g != w {
			return fmt.Sprintf("%s:\n  got:  %q\n  want: %q", k, g, w)
		}
	}
	return ""
}

func rootGitReadsLastLine(s string) string {
	lines := strings.Split(strings.TrimRight(s, " \n"), "\n")
	return lines[len(lines)-1]
}

type rootGitReadsFinding struct {
	Rule     string `json:"rule"`
	Severity string `json:"severity"`
	Path     string `json:"path"`
}

func rootGitReadsFindings(t *testing.T, r rootGitReadsRun) []rootGitReadsFinding {
	t.Helper()
	var report struct {
		Findings []rootGitReadsFinding `json:"findings"`
	}
	if err := json.Unmarshal([]byte(r.out), &report); err != nil {
		t.Fatalf("%v: %s", err, r.out)
	}
	return report.Findings
}

func rootGitReadsRules(t *testing.T, r rootGitReadsRun) []string {
	t.Helper()
	rules := []string{}
	for _, f := range rootGitReadsFindings(t, r) {
		rules = append(rules, f.Rule)
	}
	slices.Sort(rules)
	return rules
}

func rootGitReadsExit(t *testing.T, r rootGitReadsRun, want int) {
	t.Helper()
	if r.code != want {
		t.Fatalf("exit %d, want %d\nstdout: %s\nstderr: %s", r.code, want, r.out, r.err)
	}
}

// --- the caller classes ---

var rootGitReadsValidateGit = rootGitReadsRow{
	name: "validate's git check",
	argv: func(root string) []string { return []string{"validate", "--json", "--root", root} },
	expect: func(t *testing.T, r rootGitReadsRun, _ rootGitReadsTree, repository bool) {
		rootGitReadsExit(t, r, 0)
		want := []string{}
		if !repository {
			want = []string{"changelog-unverifiable", "git-required"}
		}
		if got := rootGitReadsRules(t, r); !slices.Equal(got, want) {
			t.Fatalf("rules %v, want %v", got, want)
		}
	},
}

var rootGitReadsAppendOnly = rootGitReadsRow{
	name: "the append-only check",
	argv: func(root string) []string { return []string{"changelog", "check", "--root", root} },
	expect: func(t *testing.T, r rootGitReadsRun, _ rootGitReadsTree, repository bool) {
		rootGitReadsExit(t, r, 0)
		if repository {
			if got := rootGitReadsLastLine(r.out); got != "ok (0 errors, 0 warnings)" {
				t.Fatalf("last line %q", got)
			}
			return
		}
		if !regexp.MustCompile(`(?m)^warning +changelog-unverifiable docs/context-changelog\.json: not a git repository`).MatchString(r.out) {
			t.Fatalf("no changelog-unverifiable warning: %s", r.out)
		}
		if got := rootGitReadsLastLine(r.out); got != "ok (0 errors, 1 warning)" {
			t.Fatalf("last line %q", got)
		}
	},
}

// rootGitReadsAppendOnlyHead: `repo`'s HEAD holds the fixture's entries and its working
// copy none; `other/repo`, where it is a repository, has a HEAD equal to its working copy.
var rootGitReadsAppendOnlyHead = rootGitReadsRow{
	name: "the append-only check against HEAD",
	argv: func(root string) []string { return []string{"changelog", "check", "--root", root} },
	after: func(t *testing.T, _ rootGitReadsTree, dir, which string, _ bool) {
		if which != "repo" {
			return
		}
		file := filepath.Join(dir, "docs", "context-changelog.json")
		var log map[string]any
		readJSON(t, file, &log)
		log["entries"] = []any{}
		writeJSON(t, file, log)
	},
	expect: func(t *testing.T, r rootGitReadsRun, _ rootGitReadsTree, _ bool) {
		rootGitReadsExit(t, r, 1)
		for _, rule := range []string{"artifact-schema", "changelog-append-only"} {
			if !regexp.MustCompile(`(?m)^error +` + rule + ` `).MatchString(r.out) {
				t.Fatalf("no %s error: %s", rule, r.out)
			}
		}
		if got := rootGitReadsLastLine(r.out); got != "failed (2 errors, 0 warnings)" {
			t.Fatalf("last line %q", got)
		}
	},
}

var rootGitReadsConformanceGit = rootGitReadsRow{
	name: "conformance's git check",
	argv: func(root string) []string { return []string{"conformance", "--json", "--root", root} },
	expect: func(t *testing.T, r rootGitReadsRun, _ rootGitReadsTree, repository bool) {
		var report struct {
			Items []struct {
				ID     string `json:"id"`
				Status string `json:"status"`
			} `json:"items"`
		}
		if err := json.Unmarshal([]byte(r.out), &report); err != nil {
			t.Fatalf("%v: %s", err, r.out)
		}
		status := ""
		for _, item := range report.Items {
			if item.ID == "git" {
				status = item.Status
			}
		}
		want, code := "pass", 0
		if !repository {
			want, code = "fail", 1
		}
		rootGitReadsExit(t, r, code)
		if status != want {
			t.Fatalf("git item %q, want %q", status, want)
		}
		if claim := slices.Contains(rootGitReadsRules(t, r), "conformance-claim"); claim == repository {
			t.Fatalf("conformance-claim %v, want %v", claim, !repository)
		}
	},
}

var rootGitReadsIndexDates = rootGitReadsRow{
	name: "the index dates",
	argv: func(root string) []string { return []string{"index", "--root", root} },
	expect: func(t *testing.T, r rootGitReadsRun, tree rootGitReadsTree, repository bool) {
		rootGitReadsExit(t, r, 0)
		var index struct {
			Entries []struct {
				LastModified *string `json:"lastModified"`
			} `json:"entries"`
		}
		readJSON(t, filepath.Join(tree.repo, "docs", "context-index.json"), &index)
		dates := []string{}
		for _, e := range index.Entries {
			if e.LastModified != nil {
				dates = append(dates, *e.LastModified)
			}
		}
		if len(dates) == 0 {
			t.Fatal("the index carries no dates")
		}
		// Membership only, never today's date, so a run across midnight cannot fail it.
		for _, d := range dates {
			if (d == rootGitReadsDate) != repository {
				t.Fatalf("dates %v, with repo a repository: %v", dates, repository)
			}
		}
	},
}

var rootGitReadsCiProvider = rootGitReadsRow{
	name: "ci's provider",
	argv: func(root string) []string { return []string{"ci", "--root", root} },
	expect: func(t *testing.T, r rootGitReadsRun, tree rootGitReadsTree, repository bool) {
		want := "No --provider given and no recognizable origin remote; defaulting to github."
		if repository {
			want = "No --provider given; origin remote (https://gitlab.com/acme/repo.git) → gitlab."
		}
		if got := strings.SplitN(r.out, "\n", 2)[0]; got != want {
			t.Fatalf("first line %q, want %q", got, want)
		}
		gitlab := fileExists(filepath.Join(tree.repo, ".gitlab-ci.yml"))
		github := fileExists(filepath.Join(tree.repo, ".github", "workflows", "leji.yml"))
		if gitlab != repository || github != !repository {
			t.Fatalf("gitlab %v, github %v", gitlab, github)
		}
	},
}

var rootGitReadsSelfProjection = rootGitReadsRow{
	name: "the self projection",
	argv: func(root string) []string { return []string{"status", "--json", "--root", root} },
	expect: func(t *testing.T, r rootGitReadsRun, tree rootGitReadsTree, repository bool) {
		var report struct {
			Projection struct {
				State  string `json:"state"`
				Commit string `json:"commit"`
				Files  int    `json:"files"`
			} `json:"projection"`
		}
		if err := json.Unmarshal([]byte(r.out), &report); err != nil {
			t.Fatalf("%v: %s", err, r.out)
		}
		p := report.Projection
		if !repository {
			if p.State != "no-commit" {
				t.Fatalf("projection %+v, want no-commit", p)
			}
			return
		}
		if head := rootGitReadsGit(t, tree, tree.repo, "rev-parse", "HEAD"); p.State != "ok" || p.Commit != head || p.Files != 8 {
			t.Fatalf("projection %+v, want ok at %s with 8 files", p, head)
		}
	},
}

var rootGitReadsTracked = filepath.Join(".leji", "mounts", "tracked.txt")

func rootGitReadsTrackCache(t *testing.T, dir, _ string, repository bool) {
	if repository {
		rootGitReadsWrite(t, filepath.Join(dir, rootGitReadsTracked), "a cache file a checkout carries\n")
	}
}

var rootGitReadsTrackedCache = rootGitReadsRow{
	name:    "the tracked-cache check",
	argv:    func(root string) []string { return []string{"mounts", "hydrate", "--root", root} },
	prepare: rootGitReadsTrackCache,
	expect: func(t *testing.T, r rootGitReadsRun, _ rootGitReadsTree, repository bool) {
		if repository {
			rootGitReadsExit(t, r, 1)
			refusal := "leji: git-tracked files under .leji/mounts/ (.leji/mounts/tracked.txt); the cache is never committed"
			if !slices.Contains(strings.Split(r.err, "\n"), refusal) {
				t.Fatalf("no refusal: %s", r.err)
			}
			return
		}
		rootGitReadsExit(t, r, 0)
		if got := rootGitReadsLastLine(r.out); got != "ok (0/0 mounts available)" {
			t.Fatalf("last line %q", got)
		}
	},
}

// rootGitReadsTrackedThroughValidator declares one mount whose projection is hydrated, its
// marker at the cache key the SDK's own key function gives, and written after the commit,
// so only the cache file named by rootGitReadsTracked is tracked.
var rootGitReadsTrackedThroughValidator = rootGitReadsRow{
	name: "the tracked-cache check through the validator",
	argv: func(root string) []string { return []string{"validate", "--json", "--root", root} },
	prepare: func(t *testing.T, dir, which string, repository bool) {
		manifestPath := filepath.Join(dir, "leji.json")
		var manifest map[string]any
		readJSON(t, manifestPath, &manifest)
		manifest["federation"] = map[string]any{"mounts": []any{map[string]any{
			"name": "product-context", "source": rootGitReadsSource, "pin": rootGitReadsPin,
			"owner": map[string]any{"name": "Product Owner"},
		}}}
		writeJSON(t, manifestPath, manifest)
		rootGitReadsTrackCache(t, dir, which, repository)
	},
	after: func(t *testing.T, _ rootGitReadsTree, dir, _ string, _ bool) {
		identity, ok := mounts.NormalizeSource(rootGitReadsSource)
		if !ok {
			t.Fatal("the source does not normalize")
		}
		key := mounts.CacheKeyFor(identity, rootGitReadsPin)
		rootGitReadsWrite(t, filepath.Join(dir, ".leji", "mounts", "cache", key, "projection", "complete"), "")
	},
	expect: func(t *testing.T, r rootGitReadsRun, _ rootGitReadsTree, repository bool) {
		unavailable := slices.ContainsFunc(rootGitReadsFindings(t, r), func(f rootGitReadsFinding) bool {
			return f.Rule == "mount-unavailable" && f.Path == "product-context"
		})
		if unavailable != repository {
			t.Fatalf("mount-unavailable %v, want %v: %s", unavailable, repository, r.out)
		}
	},
	// Validate's own git findings, and the warning count they add, are pinned by the
	// validate git row; this row compares the rest.
	compared: func(t *testing.T, out string) string {
		var report map[string]any
		if err := json.Unmarshal([]byte(out), &report); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		kept, warnings := []any{}, 0.0
		for _, f := range report["findings"].([]any) {
			finding := f.(map[string]any)
			if rule := finding["rule"]; rule == "changelog-unverifiable" || rule == "git-required" {
				if finding["severity"] == "warning" {
					warnings++
				}
				continue
			}
			kept = append(kept, f)
		}
		report["findings"] = kept
		summary := report["summary"].(map[string]any)
		summary["warnings"] = summary["warnings"].(float64) - warnings
		data, _ := json.MarshalIndent(report, "", "  ")
		return string(data)
	},
}

func rootGitReadsInitArgv(root string) []string {
	return []string{"init", "--yes", "--level", "indexed", "--name", "demo", "--dir", root}
}

func rootGitReadsInitWrote(t *testing.T, r rootGitReadsRun, tree rootGitReadsTree, repository bool, refusal string) {
	t.Helper()
	repo := fileExists(filepath.Join(tree.repo, "leji.json"))
	other := fileExists(filepath.Join(tree.other, "leji.json"))
	if repository {
		rootGitReadsExit(t, r, 2)
		if !strings.HasPrefix(r.err, refusal) {
			t.Fatalf("stderr %q, want the refusal %q", r.err, refusal)
		}
		if repo || other {
			t.Fatalf("leji.json under repo %v, under other/repo %v", repo, other)
		}
		return
	}
	rootGitReadsExit(t, r, 0)
	if !repo || other {
		t.Fatalf("leji.json under repo %v, under other/repo %v", repo, other)
	}
}

var rootGitReadsInitCleanTree = rootGitReadsRow{
	name:    "init's clean-tree check",
	argv:    rootGitReadsInitArgv,
	oneFile: true,
	after: func(t *testing.T, _ rootGitReadsTree, dir, _ string, repository bool) {
		if repository {
			rootGitReadsWrite(t, filepath.Join(dir, "untracked.md"), "# Untracked\n")
		}
	},
	expect: func(t *testing.T, r rootGitReadsRun, tree rootGitReadsTree, repository bool) {
		rootGitReadsInitWrote(t, r, tree, repository, "leji: the working tree has uncommitted changes")
	},
}

var rootGitReadsInitTrackedLeji = rootGitReadsRow{
	name:    "init's tracked .leji preflight",
	argv:    rootGitReadsInitArgv,
	oneFile: true,
	prepare: func(t *testing.T, dir, _ string, repository bool) {
		if repository {
			rootGitReadsWrite(t, filepath.Join(dir, ".leji", "keep.txt"), "tracked\n")
		}
	},
	expect: func(t *testing.T, r rootGitReadsRun, tree rootGitReadsTree, repository bool) {
		rootGitReadsInitWrote(t, r, tree, repository, "leji: 1 file(s) under .leji/ are tracked by git")
	},
}

var rootGitReadsHooksPath = rootGitReadsRow{
	name: "the hooks path read",
	argv: func(root string) []string { return []string{"ci", "--hooks", "--root", root} },
	after: func(t *testing.T, tree rootGitReadsTree, dir, _ string, repository bool) {
		if repository {
			rootGitReadsGit(t, tree, dir, "config", "core.hooksPath", ".husky/_")
		}
	},
	expect: func(t *testing.T, r rootGitReadsRun, tree rootGitReadsTree, repository bool) {
		if !repository {
			rootGitReadsExit(t, r, 2)
			if !strings.Contains(r.err, "leji: not a git repository; hooks need one") {
				t.Fatalf("stderr %q", r.err)
			}
			return
		}
		rootGitReadsExit(t, r, 0)
		if !strings.Contains(r.out, "Wrote leji hook block to .husky/pre-commit") {
			t.Fatalf("stdout %q", r.out)
		}
		if !fileExists(filepath.Join(tree.repo, ".husky", "pre-commit")) {
			t.Fatal("no .husky/pre-commit under repo")
		}
	},
}

// --- the platform's own reading of each spelling, asserted before the cell runs ---

var rootGitReadsErrno = map[string]syscall.Errno{"missing": syscall.ENOENT, "file": syscall.ENOTDIR, "noperm": syscall.EACCES}

// rootGitReadsReading asserts how this platform reads the spelling, so a cell cannot pass
// without testing anything, or skips the cell. The branch is on the platform, never on what
// a resolver answers. On POSIX the kernel reads `x/../repo` through the link and cannot
// traverse a `..` after `missing`, `file` or `noperm`; Windows is inferred to clean every
// `..` before the file system sees the path, so each spelling names `repo` there.
func rootGitReadsReading(t *testing.T, tree rootGitReadsTree, parts []string) {
	t.Helper()
	sep := string(filepath.Separator)
	spelled := tree.T + sep + strings.Join(parts, sep)
	first := parts[0]
	if first == "noperm" && runtime.GOOS == "windows" {
		t.Skip("a mode does not make a directory unsearchable on Windows")
	}
	if runtime.GOOS == "windows" {
		got, err := os.Stat(spelled)
		if err != nil {
			t.Fatalf("Windows is inferred to read %s lexically, as repo: %v", strings.Join(parts, sep), err)
		}
		want, err := os.Stat(tree.repo)
		if err != nil {
			t.Fatal(err)
		}
		if !os.SameFile(got, want) {
			t.Fatalf("Windows is inferred to read %s lexically, as repo", strings.Join(parts, sep))
		}
		return
	}
	if first == "x" {
		got, err := filepath.EvalSymlinks(spelled)
		want, err2 := filepath.EvalSymlinks(tree.other)
		if err != nil || err2 != nil || got != want {
			t.Fatalf("the kernel reads x/../repo through the link, as other/repo: %q, %v, %v", got, err, err2)
		}
		return
	}
	if _, err := os.Lstat(filepath.Join(tree.T, "missing")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing is absent: %v", err)
	}
	if info, err := os.Stat(filepath.Join(tree.T, "file")); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("file is a regular file: %v", err)
	}
	_, err := os.Stat(spelled)
	if first == "noperm" && err == nil {
		t.Skip("this process can search noperm despite its mode (a superuser), so noperm/../repo reads as repo here")
	}
	if !errors.Is(err, rootGitReadsErrno[first]) {
		t.Fatalf("the kernel cannot traverse %s: %v", strings.Join(parts, "/"), err)
	}
}

// rootGitReadsParent is the cell's temporary directory, read without links.
func rootGitReadsParent(t *testing.T) string {
	t.Helper()
	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return parent
}

// rootGitReadsMoves is the cell: the literal result for `--root repo`, then the same exit,
// output, error and files under `repo` for the spelling, each on a tree of its own.
func rootGitReadsMoves(t *testing.T, row rootGitReadsRow, arrangement string, parts []string) {
	t.Run(row.name+", "+rootGitReadsArranged[arrangement], func(t *testing.T) {
		parent := rootGitReadsParent(t)
		spelled := rootGitReadsMake(t, parent, "b", row, arrangement)
		rootGitReadsReading(t, spelled, parts)
		plain := rootGitReadsMake(t, parent, "a", row, arrangement)
		before := rootGitReadsRunIn(t, plain, row.argv("repo"))
		row.expect(t, before, plain, arrangement != "other")
		after := rootGitReadsRunIn(t, spelled, row.argv(strings.Join(parts, string(filepath.Separator))))
		if row.compared != nil {
			before.out, after.out = row.compared(t, before.out), row.compared(t, after.out)
		}
		if diff := rootGitReadsFirstDiff(rootGitReadsComparable(after, spelled), rootGitReadsComparable(before, plain)); diff != "" {
			t.Fatalf("%s does not give what repo gives: %s", strings.Join(parts, "/"), diff)
		}
	})
}

var rootGitReadsMoving = []rootGitReadsRow{
	rootGitReadsValidateGit,
	rootGitReadsAppendOnly,
	rootGitReadsConformanceGit,
	rootGitReadsIndexDates,
	rootGitReadsCiProvider,
	rootGitReadsSelfProjection,
}

// TestRootGitReadsShape runs the shape, per caller class, with each candidate in turn the
// only repository.
func TestRootGitReadsShape(t *testing.T) {
	shape := []string{"x", "..", "repo"}
	for _, row := range rootGitReadsMoving {
		rootGitReadsMoves(t, row, "repo", shape)
		rootGitReadsMoves(t, row, "other", shape)
	}
	rootGitReadsMoves(t, rootGitReadsAppendOnlyHead, "both", shape)
	for _, row := range []rootGitReadsRow{
		rootGitReadsTrackedCache,
		rootGitReadsTrackedThroughValidator,
		rootGitReadsInitCleanTree,
		rootGitReadsInitTrackedLeji,
		rootGitReadsHooksPath,
	} {
		rootGitReadsMoves(t, row, "repo", shape)
		rootGitReadsMoves(t, row, "other", shape)
	}
}

// rootGitReadsWithoutALink runs the nine rows on a spelling whose `..` follows a name the
// kernel cannot pass, with `repo` the only repository.
func rootGitReadsWithoutALink(t *testing.T, first string) {
	for _, row := range []rootGitReadsRow{
		rootGitReadsValidateGit,
		rootGitReadsAppendOnly,
		rootGitReadsAppendOnlyHead,
		rootGitReadsConformanceGit,
		rootGitReadsIndexDates,
		rootGitReadsCiProvider,
		rootGitReadsSelfProjection,
		rootGitReadsTrackedCache,
		rootGitReadsTrackedThroughValidator,
	} {
		rootGitReadsMoves(t, row, "repo", []string{first, "..", "repo"})
	}
}

func TestRootGitReadsAfterAMissingName(t *testing.T) { rootGitReadsWithoutALink(t, "missing") }

func TestRootGitReadsAfterARegularFile(t *testing.T) { rootGitReadsWithoutALink(t, "file") }

func TestRootGitReadsAfterAnUnsearchableDirectory(t *testing.T) {
	rootGitReadsWithoutALink(t, "noperm")
}

// TestRootGitReadsSpellingsThatNameOneDirectory: spellings that name one directory for the
// context layer and for git alike keep their own reading, the literal of the directory each
// names.
func TestRootGitReadsSpellingsThatNameOneDirectory(t *testing.T) {
	sep := string(filepath.Separator)
	stills := []struct {
		name  string
		spell func(tree rootGitReadsTree) string
		names string
	}{
		{"other/repo", func(rootGitReadsTree) string { return "other" + sep + "repo" }, "other"},
		{"the absolute path of repo", func(tree rootGitReadsTree) string { return tree.repo }, "repo"},
		{"via, a link to repo", func(rootGitReadsTree) string { return "via" }, "repo"},
		{"y/repo, y a link to other", func(rootGitReadsTree) string { return "y" + sep + "repo" }, "other"},
	}
	for _, still := range stills {
		for _, row := range []rootGitReadsRow{rootGitReadsValidateGit, rootGitReadsConformanceGit} {
			for _, arrangement := range []string{"repo", "other"} {
				t.Run(still.name+", "+row.name+", "+rootGitReadsArranged[arrangement], func(t *testing.T) {
					tree := rootGitReadsMake(t, rootGitReadsParent(t), "a", row, arrangement)
					rootGitReadsLink(t, "repo", filepath.Join(tree.T, "via"))
					rootGitReadsLink(t, "other", filepath.Join(tree.T, "y"))
					spelling := still.spell(tree)
					named := tree.repo
					if still.names == "other" {
						named = tree.other
					}
					if !filepath.IsAbs(spelling) {
						spelling = strings.Join([]string{tree.T, spelling}, sep)
					}
					got, err := os.Stat(spelling)
					want, err2 := os.Stat(named)
					if err != nil || err2 != nil || !os.SameFile(got, want) {
						t.Fatalf("%s names %s: %v, %v", still.name, still.names, err, err2)
					}
					row.expect(t, rootGitReadsRunIn(t, tree, row.argv(still.spell(tree))), tree, still.names == arrangement)
				})
			}
		}
	}
}
