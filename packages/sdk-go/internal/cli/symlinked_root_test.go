package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	initcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/init"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/serve"
)

// Every command that writes or reads a layer file pairs the root it resolved with a
// candidate it built. Spelled under the root as the command was given it, the
// candidate would be a spelling of the root the containment walk does not hold, and a
// legitimate write would be refused as an escape. This runs the commands on a root
// reached through a symlinked ancestor and on a twin at its resolved spelling, and
// requires the same exits, no refusal, the same trees, and the same output once each
// run's own root spelling is replaced by one placeholder. Mirrors the reference's
// test/symlinked-root.test.ts.
//
// The raw spelling is one component shallower than its resolution, as macOS reaches
// `/private/var` through `/var`: a candidate rebased twice then lands one level deeper,
// where the walk refuses it, instead of coming back right by accident.

// censusStep is one in-process run of the CLI, its standard output and error captured.
type censusStep struct {
	name string
	code int
	out  string
	err  string
}

// censusGit runs git with no signing and no line-ending conversion, so the two trees
// are made by the same git.
func censusGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

// censusCommit is one recipe commit in the mount's source repository.
func censusCommit(t *testing.T, repo, file string) string {
	t.Helper()
	if err := os.WriteFile(filepath.Join(repo, file), []byte("# "+strings.TrimSuffix(file, ".md")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	censusGit(t, repo, "add", "-A")
	censusGit(t, repo, "commit", "-q", "-m", strings.TrimSuffix(file, ".md"))
	return censusGit(t, repo, "rev-parse", "HEAD")
}

// censusWithEnv sets vars on this process for the length of fn, then puts back what
// was there. Tests in this package never run in parallel, so the environment is safe.
func censusWithEnv(vars map[string]string, fn func()) {
	saved := map[string]*string{}
	for k, v := range vars {
		if old, ok := os.LookupEnv(k); ok {
			saved[k] = &old
		} else {
			saved[k] = nil
		}
		_ = os.Setenv(k, v)
	}
	defer func() {
		for k, v := range saved {
			if v == nil {
				_ = os.Unsetenv(k)
			} else {
				_ = os.Setenv(k, *v)
			}
		}
	}()
	fn()
}

const censusMountSource = "https://github.com/acme/product-context"

// censusSequence is the command sequence on one root, and on two more roots for
// `adopt`, each spelled as the caller gives it. sibling is the mount's source
// repository, reached through git's own URL rewriting so no network is involved.
func censusSequence(t *testing.T, root, adopted, wired, sibling, pin string) []censusStep {
	t.Helper()
	steps := []censusStep{}
	step := func(name string, argv ...string) {
		code, out, errs := captureRun(t, argv)
		steps = append(steps, censusStep{name, code, out, errs})
	}
	// A file the sequence reads back must stand; when it does not, the steps so far say why.
	readJSON := func(path string, into any) {
		t.Helper()
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("%v; the steps so far: %+v", err, steps)
		}
		readJSON(t, path, into)
	}
	censusGit(t, root, "init", "-q", "-b", "main", ".")
	step("init", "init", "--yes", "--level", "indexed", "--name", "demo", "--dir", root)
	step("ci --hooks", "ci", "--hooks", "--root", root)
	for _, provider := range []string{"github", "gitlab"} {
		step("ci "+provider+", create", "ci", "--provider", provider, "--root", root)
		step("ci "+provider+", re-run", "ci", "--provider", provider, "--root", root)
	}
	if action, err := initcmd.EnsureApprovalGuard(root, "docs/"); err != nil {
		steps = append(steps, censusStep{name: "the approval guard", code: 1, err: err.Error()})
	} else {
		steps = append(steps, censusStep{name: "the approval guard", out: string(action)})
	}
	step("agent", "agent", "--name", "reviewer", "--root", root)
	// The seed runs only where no changelog stands, so the one init wrote goes first.
	manifestPath := filepath.Join(root, "leji.json")
	var manifest map[string]any
	readJSON(manifestPath, &manifest)
	changelogRel := "docs/context-changelog.json"
	if machine, ok := manifest["machine"].(map[string]any); ok {
		if rel, ok := machine["changelogPath"].(string); ok {
			changelogRel = rel
		}
	}
	changelog := filepath.Join(root, filepath.FromSlash(changelogRel))
	if err := os.Remove(changelog); err != nil {
		t.Fatal(err)
	}
	step("index, seeding the changelog", "index", "--root", root)
	var log map[string]any
	readJSON(changelog, &log)
	entries := log["entries"].([]any)
	second := map[string]any{}
	for k, v := range entries[0].(map[string]any) {
		second[k] = v
	}
	second["id"], second["summary"] = "second-entry", "A second entry, for the compaction."
	log["entries"] = append(entries, second)
	writeJSON(t, changelog, log)
	step("changelog compact", "changelog", "compact", "--keep", "1", "--root", root)
	step("viewer", "viewer", "--root", root)
	var current map[string]any
	readJSON(manifestPath, &current)
	current["federation"] = map[string]any{"mounts": []any{map[string]any{
		"name":        "product-context",
		"source":      censusMountSource,
		"pin":         pin,
		"trackingRef": "refs/heads/main",
		"owner":       map[string]any{"name": "Product Owner"},
	}}}
	writeJSON(t, manifestPath, current)
	censusWithEnv(map[string]string{
		"GIT_CONFIG_COUNT":   "1",
		"GIT_CONFIG_KEY_0":   "url." + sibling + ".insteadOf",
		"GIT_CONFIG_VALUE_0": censusMountSource,
	}, func() {
		step("mounts hydrate", "mounts", "hydrate", "--fetch", "--root", root)
		step("mounts update-pin", "mounts", "update-pin", "product-context", "--fetch", "--root", root)
	})
	step("validate", "validate", "--root", root)
	// A direct husky hooks directory holding a hook of its own without its execute bit:
	// the managed block is merged into it and the bit is given.
	censusGit(t, root, "config", "core.hooksPath", ".husky")
	if err := os.MkdirAll(filepath.Join(root, ".husky"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".husky", "pre-commit"), []byte("#!/bin/sh\necho mine\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	step("ci --hooks, husky", "ci", "--hooks", "--root", root)
	// An existing repository with a vendor entrypoint, adopted and then wired, and
	// another adopted and wired in one run. Adoption refuses a dirty tree, so each is
	// committed first.
	for _, dir := range []string{adopted, wired} {
		censusGit(t, dir, "init", "-q", "-b", "main", ".")
		if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "docs", "notes.md"), []byte("# Notes\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("Always run tests.\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		censusGit(t, dir, "add", "-A")
		censusGit(t, dir, "commit", "-q", "-m", "existing")
	}
	step("adopt", "adopt", "--yes", "--dir", adopted)
	step("adopt --wire-adapters, after adopt", "adopt", "--wire-adapters", "--yes", "--dir", adopted)
	step("adopt --wire-adapters, in one run", "adopt", "--wire-adapters", "--yes", "--dir", wired)
	return steps
}

func readJSON(t *testing.T, path string, into any) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, into); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
}

func writeJSON(t *testing.T, path string, value any) {
	t.Helper()
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(data, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

var (
	censusVolatile = regexp.MustCompile(`("(?:generatedAt|hydratedAt|observedAt)": ")[^"]*"`)
	censusTime     = regexp.MustCompile(`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z`)
	censusRefusal  = regexp.MustCompile(`(?i)refus|escapes|outside the|resolves outside`)
)

// censusTree is every file, link and empty directory under dir, with the volatile
// fields normalized and git's own directories left out: what "byte-identical" compares.
func censusTree(t *testing.T, dir string) []string {
	t.Helper()
	entries := []string{}
	var walk func(d string)
	walk = func(d string) {
		items, err := os.ReadDir(d)
		if err != nil {
			t.Fatal(err)
		}
		if len(items) == 0 && d != dir {
			rel, _ := filepath.Rel(dir, d)
			entries = append(entries, rel+"/ (empty)")
		}
		for _, it := range items {
			abs := filepath.Join(d, it.Name())
			rel, _ := filepath.Rel(dir, abs)
			if it.Name() == ".git" || rel == filepath.Join(".leji", "mounts", "store") {
				continue
			}
			switch {
			case it.Type()&os.ModeSymlink != 0:
				target, _ := os.Readlink(abs)
				entries = append(entries, rel+" -> "+target)
			case it.IsDir():
				walk(abs)
			default:
				info, err := os.Stat(abs)
				if err != nil {
					t.Fatal(err)
				}
				mode := "-"
				if info.Mode()&0o111 != 0 {
					mode = "x"
				}
				data, err := os.ReadFile(abs)
				if err != nil {
					t.Fatal(err)
				}
				entries = append(entries, fmt.Sprintf("%s [%s]\n%s", rel, mode, censusVolatile.ReplaceAllString(string(data), `${1}<TIME>"`)))
			}
		}
	}
	walk(dir)
	return entries
}

// censusNormalized is a step's output with its own run's root spellings replaced by
// placeholders.
func censusNormalized(s censusStep, spellings [][2]string) censusStep {
	swap := func(text string) string {
		for _, sp := range spellings {
			text = strings.ReplaceAll(text, sp[0], sp[1])
		}
		return censusTime.ReplaceAllString(text, "<TIME>")
	}
	return censusStep{name: s.name, code: s.code, out: swap(s.out), err: swap(s.err)}
}

func TestCensusRootThroughSymlinkedAncestor(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the Windows job covers an 8.3 temporary root")
	}
	T, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dirs := []string{"repo", "adopted", "wired"}
	for _, d := range dirs {
		for _, base := range []string{filepath.Join(T, "nested", "real"), filepath.Join(T, "twin")} {
			if err := os.MkdirAll(filepath.Join(base, d), 0o755); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := os.Symlink(filepath.Join("nested", "real"), filepath.Join(T, "alias")); err != nil {
		t.Fatal(err)
	}
	emptyConfig := filepath.Join(T, "gitconfig")
	if err := os.WriteFile(emptyConfig, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	// Fixed identity and dates, and no configuration from the machine.
	for k, v := range map[string]string{
		"GIT_AUTHOR_NAME":     "Leji Fixtures",
		"GIT_AUTHOR_EMAIL":    "fixtures@leji.org",
		"GIT_COMMITTER_NAME":  "Leji Fixtures",
		"GIT_COMMITTER_EMAIL": "fixtures@leji.org",
		"GIT_AUTHOR_DATE":     "2026-01-01T00:00:00 +0000",
		"GIT_COMMITTER_DATE":  "2026-01-01T00:00:00 +0000",
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_CONFIG_GLOBAL":   emptyConfig,
	} {
		t.Setenv(k, v)
	}
	sibling := filepath.Join(T, "sibling")
	if err := os.Mkdir(sibling, 0o755); err != nil {
		t.Fatal(err)
	}
	censusGit(t, sibling, "init", "-q", "-b", "main", ".")
	pin := censusCommit(t, sibling, "a.md")
	censusCommit(t, sibling, "b.md")
	censusGit(t, sibling, "config", "uploadpack.allowAnySHA1InWant", "true")

	at := func(base string) []string {
		out := []string{}
		for _, d := range dirs {
			out = append(out, filepath.Join(base, d))
		}
		return out
	}
	raw, twin := at(filepath.Join(T, "alias")), at(filepath.Join(T, "twin"))
	rawSteps := censusSequence(t, raw[0], raw[1], raw[2], sibling, pin)
	twinSteps := censusSequence(t, twin[0], twin[1], twin[2], sibling, pin)
	placeholders := func(spelled []string) [][2]string {
		out := [][2]string{}
		for i, s := range spelled {
			out = append(out, [2]string{s, "<" + dirs[i] + ">"})
		}
		return out
	}

	summary := []string{}
	for _, s := range rawSteps {
		summary = append(summary, fmt.Sprintf("%s: %d", s.name, s.code))
	}
	t.Log(strings.Join(summary, "; "))
	// Every step does its work: a sequence that failed early on both trees alike would
	// compare equal and prove nothing. `validate` reports the template's own findings,
	// so its exit is only compared with the twin's.
	for _, s := range rawSteps {
		if s.name != "validate" && s.code != 0 {
			t.Errorf("%s: exit %d (%s%s)", s.name, s.code, s.err, s.out)
		}
	}
	for _, s := range rawSteps {
		if s.name == "mounts update-pin" && !regexp.MustCompile(`(?i)updated|moved|->`).MatchString(s.out) {
			t.Errorf("mounts update-pin moves the pin: %q", s.out)
		}
	}
	for i, s := range rawSteps {
		twinStep := twinSteps[i]
		if s.code != twinStep.code {
			t.Errorf("%s: the exit status the twin gets: %d, twin %d (%s%s)", s.name, s.code, twinStep.code, s.err, s.out)
		}
		if censusRefusal.MatchString(s.out + s.err) {
			t.Errorf("%s: no refusal: %s%s", s.name, s.out, s.err)
		}
		if got, want := censusNormalized(s, placeholders(raw)), censusNormalized(twinStep, placeholders(twin)); got != want {
			t.Errorf("%s: the same output once each run's own root spelling is replaced:\n%+v\n%+v", s.name, got, want)
		}
	}
	for i, d := range dirs {
		if got, want := censusTree(t, filepath.Join(T, "nested", "real", d)), censusTree(t, twin[i]); !slices.Equal(got, want) {
			t.Errorf("%s: byte-identical to its twin:\n%v\n%v", d, got, want)
		}
	}
	if _, err := os.Lstat(filepath.Join(T, "nested", "nested")); err == nil {
		t.Error("nothing was rebased twice")
	}

	// The hook step with an absolute `core.hooksPath` git reports under the resolved
	// root: handed on unchanged, never rebased a second time.
	hooked := filepath.Join(T, "nested", "real", "hooked")
	if err := os.Mkdir(hooked, 0o755); err != nil {
		t.Fatal(err)
	}
	censusGit(t, hooked, "init", "-q", "-b", "main", ".")
	censusGit(t, hooked, "config", "core.hooksPath", filepath.Join(hooked, "githooks"))
	spelledRaw := filepath.Join(T, "alias", "hooked")
	first, err := initcmd.EnsureLocalHook(spelledRaw, []string{"leji"})
	if err != nil || first.Action != "created" {
		t.Errorf("the hook is written, not handed back: %+v (%v)", first, err)
	}
	if again, err := initcmd.EnsureLocalHook(spelledRaw, []string{"leji"}); err != nil || again.Action != "unchanged" {
		t.Errorf("and it is current on the re-run: %+v (%v)", again, err)
	}
	hook := filepath.Join(hooked, "githooks", "pre-commit")
	if info, err := os.Stat(hook); err != nil || info.Mode()&0o100 == 0 {
		t.Errorf("the managed hook is executable: %v", err)
	}
	if body, err := os.ReadFile(hook); err != nil || !strings.Contains(string(body), "leji") {
		t.Errorf("the managed hook: %q (%v)", body, err)
	}
	if _, err := os.Lstat(filepath.Join(T, "nested", "nested")); err == nil {
		t.Error("nothing under a double rebase")
	}

	// A relative root that climbs, from a sibling directory entered through the link:
	// the same exit and output as the root's absolute spelling.
	if err := os.Mkdir(filepath.Join(T, "nested", "real", "sibling"), 0o755); err != nil {
		t.Fatal(err)
	}
	absCode, absOut, absErr := captureRun(t, []string{"validate", "--root", raw[0]})
	// t.Chdir sets $PWD to the spelling through the link, as a shell entering it would.
	t.Chdir(filepath.Join(T, "alias", "sibling"))
	relCode, relOut, relErr := captureRun(t, []string{"validate", "--root", filepath.Join("..", "repo")})
	if relCode != absCode || relOut != absOut || relErr != absErr {
		t.Errorf("validate --root ../repo reads the layer as its absolute spelling does:\n%d %q %q\n%d %q %q", relCode, relOut, relErr, absCode, absOut, absErr)
	}
}

// After a cd through a link, the working directory the kernel holds and the $PWD the
// shell keeps can climb to different directories: from inside `<T>/repo/cwd ->
// ../outside/deep`, the kernel reads `..` as `<T>/outside` and $PWD as `<T>/repo`. A
// command reads its relative root as the kernel does, as the other two SDKs read it, so
// one run reads and writes one directory: `outside`. `outside` lacks its boot profile,
// so a run that reads it reports so, and nothing else.
type cdThroughALinkCase struct {
	name  string
	build func(t *testing.T, dir string, kernels bool)
	argv  []string
	check func(t *testing.T, T string, code int, out, errs string)
}

func cdLayer(t *testing.T, dir string, kernels bool) {
	t.Helper()
	if err := os.CopyFS(dir, withoutLeji{os.DirFS(fixture(t, "valid-minimal-core"))}); err != nil {
		t.Fatal(err)
	}
	if kernels {
		if err := os.Remove(filepath.Join(dir, "docs", "boot-profile.md")); err != nil {
			t.Fatal(err)
		}
	}
	censusGit(t, dir, "init", "-q", "-b", "main", ".")
}

func cdEmpty(t *testing.T, dir string, _ bool) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	censusGit(t, dir, "init", "-q", "-b", "main", ".")
}

func cdExisting(t *testing.T, dir string, _ bool) {
	t.Helper()
	cdEmpty(t, dir, false)
	for rel, text := range map[string]string{"docs/notes.md": "# Notes\n", "CLAUDE.md": "Always run tests.\n"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, rel)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	censusGit(t, dir, "add", "-A")
	censusGit(t, dir, "commit", "-q", "-m", "existing")
}

// cdAgented binds an agent to a profile outside the profiles tree, which the layer
// reads by its own path; only the kernel's directory carries the profile.
func cdAgented(t *testing.T, dir string, kernels bool) {
	t.Helper()
	cdLayer(t, dir, false)
	var m map[string]any
	readJSON(t, filepath.Join(dir, "leji.json"), &m)
	agents, _ := m["agents"].(map[string]any)
	if agents == nil {
		agents = map[string]any{}
	}
	agents["extra"] = "docs/extra-agent.md"
	m["agents"] = agents
	writeJSON(t, filepath.Join(dir, "leji.json"), m)
	if kernels {
		if err := os.WriteFile(filepath.Join(dir, "docs", "extra-agent.md"), []byte("---\nid: extra\nrole: reviewer\n---\n\n# Extra\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// cdHooked gives both their boot profile, and the kernel's directory alone the local hook.
func cdHooked(t *testing.T, dir string, kernels bool) {
	t.Helper()
	cdLayer(t, dir, false)
	if kernels {
		if code, out, errs := captureRun(t, []string{"ci", "--hooks", "--root", dir}); code != 0 {
			t.Fatalf("the hook is installed: exit %d (%s%s)", code, errs, out)
		}
	}
}

// cdLogged commits a changelog in both, and gives the kernel's directory alone a HEAD
// entry its working copy dropped, so only a run that reads that history reports it.
func cdLogged(t *testing.T, dir string, kernels bool) {
	t.Helper()
	cdLayer(t, dir, false)
	changelog := filepath.Join(dir, "docs", "context-changelog.json")
	entries := func(e ...any) map[string]any {
		return map[string]any{
			"$schema":       "https://leji.org/schemas/v1.0/context-changelog.schema.json",
			"schemaVersion": "1.0",
			"entries":       append([]any{}, e...),
		}
	}
	if kernels {
		writeJSON(t, changelog, entries(map[string]any{"id": "first", "date": "2026-01-01", "summary": "the first entry"}))
	} else {
		writeJSON(t, changelog, entries())
	}
	censusGit(t, dir, "add", "-A")
	censusGit(t, dir, "commit", "-q", "-m", "layer")
	writeJSON(t, changelog, entries())
}

// cdNoded makes the kernel's directory alone a Node project, declaring the Leji CLI
// when declared is set, so only a run that reads that directory detects it.
func cdNoded(declared bool) func(t *testing.T, dir string, kernels bool) {
	return func(t *testing.T, dir string, kernels bool) {
		t.Helper()
		cdLayer(t, dir, false)
		if !kernels {
			return
		}
		pkg := map[string]any{"name": "outside", "scripts": map[string]any{"test": "true"}}
		if declared {
			pkg["devDependencies"] = map[string]any{"@leji-org/leji": "^1.5.0"}
		}
		writeJSON(t, filepath.Join(dir, "package.json"), pkg)
	}
}

// writtenUnderTheKernels requires rel under `outside` alone, and the command to succeed.
func writtenUnderTheKernels(rel string) func(t *testing.T, T string, code int, out, errs string) {
	return func(t *testing.T, T string, code int, out, errs string) {
		t.Helper()
		if code != 0 {
			t.Errorf("exit %d (%s%s)", code, errs, out)
		}
		if _, err := os.Stat(filepath.Join(T, "outside", filepath.FromSlash(rel))); err != nil {
			t.Errorf("%s under outside: %v", rel, err)
		}
		if _, err := os.Lstat(filepath.Join(T, "repo", filepath.FromSlash(rel))); !os.IsNotExist(err) {
			t.Errorf("%s under repo: %v", rel, err)
		}
	}
}

// noRefusal requires no line naming an escape, the mark of a run that read two directories.
func noRefusal(t *testing.T, out, errs string) {
	t.Helper()
	if strings.Contains(out+errs, "escapes the layer root") || strings.Contains(out+errs, "category-empty") {
		t.Errorf("a refusal: %s%s", errs, out)
	}
}

func TestARelativeRootAfterACdThroughALinkIsReadAsTheKernelReadsIt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: Windows keeps no logical working directory")
	}
	cases := []cdThroughALinkCase{
		{"validate", cdLayer, []string{"validate", "--root", ".."}, func(t *testing.T, _ string, code int, out, errs string) {
			noRefusal(t, out, errs)
			if code != 1 || !strings.Contains(out, "missing-declared-file docs/boot-profile.md") || !strings.Contains(out, "failed (1 error, 0 warnings)") {
				t.Errorf("outside's missing boot profile alone: exit %d (%s%s)", code, errs, out)
			}
		}},
		{"the layer reads", cdAgented, []string{"validate", "--root", ".."}, func(t *testing.T, _ string, _ int, out, errs string) {
			noRefusal(t, out, errs)
			if !strings.Contains(out, "profile-frontmatter docs/extra-agent.md") || !strings.Contains(out, "failed (3 errors, 0 warnings)") {
				t.Errorf("the agent profile outside carries is read, and nothing else is reported: %s%s", errs, out)
			}
		}},
		{"doctor", cdLayer, []string{"doctor", "--json", "--root", ".."}, func(t *testing.T, _ string, code int, out, errs string) {
			// outside has no boot profile, so the report is not ready and not ok.
			if code != 1 || !strings.Contains(out, `"ok": false`) {
				t.Errorf("outside's missing boot profile stops the report: exit %d (%s%s)", code, errs, out)
			}
		}},
		{"doctor's hook", cdHooked, []string{"doctor", "--json", "--root", ".."}, func(t *testing.T, _ string, _ int, out, errs string) {
			// Both have their boot profile, so the preflight runs; outside alone has the hook.
			if !regexp.MustCompile(`"id": "hook",\s*"status": "ok"`).MatchString(out) {
				t.Errorf("outside's local hook is found: %s%s", errs, out)
			}
		}},
		{"index", cdLayer, []string{"index", "--root", ".."}, func(t *testing.T, T string, code int, out, errs string) {
			noRefusal(t, out, errs)
			writtenUnderTheKernels("docs/context-index.json")(t, T, code, out, errs)
		}},
		{"viewer", cdLayer, []string{"viewer", "--root", ".."}, writtenUnderTheKernels(".leji/viewer/index.html")},
		{"export", cdLayer, []string{"export", "--root", ".."}, writtenUnderTheKernels(".leji/dist/index.html")},
		{"ci", cdLayer, []string{"ci", "--provider", "github", "--root", ".."}, writtenUnderTheKernels(".github/workflows/leji.yml")},
		{"ci --hooks", cdLayer, []string{"ci", "--hooks", "--root", ".."}, writtenUnderTheKernels(".git/hooks/pre-commit")},
		{"agent", cdLayer, []string{"agent", "--name", "reviewer", "--root", ".."}, writtenUnderTheKernels("docs/agents/reviewer.md")},
		{"init", cdEmpty, []string{"init", "--yes", "--level", "indexed", "--name", "demo", "--dir", ".."}, writtenUnderTheKernels("leji.json")},
		{"adopt", cdExisting, []string{"adopt", "--yes", "--dir", ".."}, writtenUnderTheKernels("leji.json")},
		{"changelog head", cdLogged, []string{"changelog", "check", "--root", ".."}, func(t *testing.T, _ string, code int, out, errs string) {
			// The history compared is outside's, so the entry its working copy dropped is reported.
			if code != 1 || !strings.Contains(out, "changelog-append-only docs/context-changelog.json: changelog compacted to empty") || !strings.Contains(out, "failed (2 errors, 0 warnings)") {
				t.Errorf("outside's dropped entry is reported: exit %d (%s%s)", code, errs, out)
			}
		}},
		{"ecosystem", cdNoded(false), []string{"doctor", "--json", "--root", ".."}, func(t *testing.T, _ string, _ int, out, errs string) {
			var report struct {
				Ecosystem struct {
					Selected *struct{ Ecosystem, Manager string }
					All      []any
				}
			}
			if err := json.Unmarshal([]byte(out), &report); err != nil {
				t.Fatalf("%v: %s%s", err, errs, out)
			}
			if s := report.Ecosystem.Selected; s == nil || s.Ecosystem != "node" || s.Manager != "npm" || len(report.Ecosystem.All) != 1 {
				t.Errorf("outside's Node project is the one ecosystem: %s%s", errs, out)
			}
		}},
		{"the hook's runner", cdNoded(true), []string{"ci", "--hooks", "--root", ".."}, func(t *testing.T, T string, code int, out, errs string) {
			writtenUnderTheKernels(".git/hooks/pre-commit")(t, T, code, out, errs)
			// The runner is chosen from the ecosystem detected, so it is the one outside declares.
			body, err := os.ReadFile(filepath.Join(T, "outside", ".git", "hooks", "pre-commit"))
			if err != nil || !strings.Contains(string(body), "'npx' '--no-install' '@leji-org/leji' validate") {
				t.Errorf("the hook runs the CLI outside declares: %v\n%s", err, body)
			}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			T := cdThroughALink(t, c.build)
			code, out, errs := captureRun(t, c.argv)
			c.check(t, T, code, out, errs)
		})
	}
	t.Run("serve", func(t *testing.T) {
		T := cdThroughALink(t, cdLayer)
		for dir, text := range map[string]string{"repo": "repo\n", "outside": "outside\n"} {
			if err := os.WriteFile(filepath.Join(T, dir, "docs", "where.md"), []byte(text), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		ln, srv, err := serve.Serve("..", 0, "docs", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = srv.Close() }()
		go func() { _ = srv.Serve(ln) }()
		client := &http.Client{Timeout: 10 * time.Second}
		resp, err := client.Get("http://" + ln.Addr().String() + "/content/where.md")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK || string(body) != "outside\n" {
			t.Errorf("the served content is outside's: %d %q", resp.StatusCode, body)
		}
	})
}

// cdThroughALink builds `<T>/repo` and `<T>/outside` with build, links
// `<T>/repo/cwd -> ../outside/deep`, and enters the link with $PWD its logical spelling,
// as a shell does.
func cdThroughALink(t *testing.T, build func(t *testing.T, dir string, kernels bool)) string {
	t.Helper()
	T, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	emptyConfig := filepath.Join(T, "gitconfig")
	if err := os.WriteFile(emptyConfig, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for k, v := range map[string]string{
		"GIT_AUTHOR_NAME":     "Leji Fixtures",
		"GIT_AUTHOR_EMAIL":    "fixtures@leji.org",
		"GIT_COMMITTER_NAME":  "Leji Fixtures",
		"GIT_COMMITTER_EMAIL": "fixtures@leji.org",
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_CONFIG_GLOBAL":   emptyConfig,
		// The one host is a stub that answers at once, never one this machine has.
		"PATH": startStubs(t, map[string]string{"claude": "exit 1"}),
		"HOME": t.TempDir(),
	} {
		t.Setenv(k, v)
	}
	build(t, filepath.Join(T, "repo"), false)
	build(t, filepath.Join(T, "outside"), true)
	if err := os.MkdirAll(filepath.Join(T, "outside", "deep"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("..", "outside", "deep"), filepath.Join(T, "repo", "cwd")); err != nil {
		t.Fatal(err)
	}
	logical := filepath.Join(T, "repo", "cwd")
	t.Chdir(logical)
	t.Setenv("PWD", logical)
	return T
}
