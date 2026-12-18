package conformancetest

// Shared-fixture conformance: the Go SDK must report exactly what the fixture
// contract (and so the Node and Python SDKs) expects.

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

type expectedFinding struct {
	Rule     string `json:"rule"`
	Severity string `json:"severity"`
	Path     string `json:"path"`
	Message  string `json:"message"`
}

type expected struct {
	Seeds    []seed `json:"seeds"`
	Validate struct {
		Exit     int               `json:"exit"`
		Findings []expectedFinding `json:"findings"`
	} `json:"validate"`
	Conformance *struct {
		Exit          int    `json:"exit"`
		ClaimedLevel  string `json:"claimedLevel"`
		VerifiedLevel string `json:"verifiedLevel"`
	} `json:"conformance"`
	IndexCheck *struct {
		Exit  int  `json:"exit"`
		Stale bool `json:"stale"`
	} `json:"indexCheck"`
}

func fixturesDir(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	repoRoot := filepath.Join(wd, "..", "..", "..", "..")
	return filepath.Join(repoRoot, "fixtures")
}

func tripleFinding(f findings.Finding) string {
	return f.Path + "|" + f.Rule + "|" + f.Severity
}

func tripleExpected(f expectedFinding) string {
	return f.Path + "|" + f.Rule + "|" + f.Severity
}

func loadExpected(t *testing.T, dir string) expected {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "expected.json"))
	if err != nil {
		t.Fatal(err)
	}
	var e expected
	if err := json.Unmarshal(b, &e); err != nil {
		t.Fatal(err)
	}
	return e
}

func fixtureNames(t *testing.T) []string {
	t.Helper()
	fd := fixturesDir(t)
	entries, err := os.ReadDir(fd)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if _, err := os.Stat(filepath.Join(fd, e.Name(), "expected.json")); err == nil {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	return names
}

func TestFixtureValidate(t *testing.T) {
	fd := fixturesDir(t)
	for _, name := range fixtureNames(t) {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(fd, name)
			exp := loadExpected(t, dir)
			result := validateLayer(t, fixtureTree(t, name, exp.Seeds), false)

			var got []string
			for _, f := range result.Findings {
				got = append(got, tripleFinding(f))
			}
			sort.Strings(got)
			var want []string
			for _, f := range exp.Validate.Findings {
				want = append(want, tripleExpected(f))
			}
			sort.Strings(want)
			if !equalStrings(got, want) {
				t.Fatalf("findings mismatch for %s:\n got=%v\nwant=%v", name, got, want)
			}

			// An expected message must match the actual finding sharing its
			// (path, rule, severity) triple.
			messagesByTriple := map[string][]string{}
			for _, f := range result.Findings {
				k := tripleFinding(f)
				messagesByTriple[k] = append(messagesByTriple[k], f.Message)
			}
			for _, ef := range exp.Validate.Findings {
				if ef.Message == "" {
					continue
				}
				k := tripleExpected(ef)
				found := false
				for _, msg := range messagesByTriple[k] {
					if msg == ef.Message {
						found = true
						break
					}
				}
				if !found {
					t.Fatalf("message mismatch for %s [%s]: want %q, got %v",
						name, k, ef.Message, messagesByTriple[k])
				}
			}
			exit := 0
			if findings.HasErrors(result.Findings) {
				exit = 1
			}
			if exit != exp.Validate.Exit {
				t.Fatalf("exit code mismatch for %s: got %d want %d", name, exit, exp.Validate.Exit)
			}
		})
	}
}

func TestFixtureConformance(t *testing.T) {
	fd := fixturesDir(t)
	for _, name := range fixtureNames(t) {
		exp := loadExpected(t, filepath.Join(fd, name))
		if exp.Conformance == nil {
			continue
		}
		t.Run(name, func(t *testing.T) {
			result, err := conformance.Report(fixtureTree(t, name, exp.Seeds), false)
			if err != nil {
				t.Fatalf("conformance: %v", err)
			}
			claimed := result.ClaimedLevel
			if claimed == "" {
				claimed = "none"
			}
			verified := result.VerifiedLevel
			if verified == "" {
				verified = "none"
			}
			if claimed != exp.Conformance.ClaimedLevel {
				t.Fatalf("claimedLevel for %s: got %q want %q", name, claimed, exp.Conformance.ClaimedLevel)
			}
			if verified != exp.Conformance.VerifiedLevel {
				t.Fatalf("verifiedLevel for %s: got %q want %q", name, verified, exp.Conformance.VerifiedLevel)
			}
			exit := 0
			if findings.HasErrors(result.Findings) {
				exit = 1
			}
			if exit != exp.Conformance.Exit {
				t.Fatalf("conformance exit for %s: got %d want %d", name, exit, exp.Conformance.Exit)
			}
		})
	}
}

func TestFixtureIndexCheck(t *testing.T) {
	fd := fixturesDir(t)
	for _, name := range fixtureNames(t) {
		exp := loadExpected(t, filepath.Join(fd, name))
		if exp.IndexCheck == nil {
			continue
		}
		t.Run(name, func(t *testing.T) {
			dir := fixtureTree(t, name, exp.Seeds)
			m := manifest.LoadManifest(dir).Manifest
			if m == nil {
				t.Fatalf("manifest must load for indexCheck fixtures: %s", name)
			}
			result := checkIndex(t, dir, m)
			stale := true
			if result.Stale != nil {
				stale = *result.Stale
			}
			if stale != exp.IndexCheck.Stale {
				t.Fatalf("stale for %s: got %v want %v", name, stale, exp.IndexCheck.Stale)
			}
			exit := 0
			if findings.HasErrors(result.Findings) {
				exit = 1
			}
			if exit != exp.IndexCheck.Exit {
				t.Fatalf("indexCheck exit for %s: got %d want %d", name, exit, exp.IndexCheck.Exit)
			}
		})
	}
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// seededRefusal is the harness error for a fixture that declares seeds and carries
// anything but regular files and directories, or a .git at its root; "" when it carries
// neither. No copy in a temp directory reads every link as the fixture in place does: a
// link kept as written resolves a relative target that leaves the fixture against the
// temp directory, a link rewritten to an absolute target reads the unseeded source, and
// a link followed is no longer a link. A root .git stands where a working copy's own
// repository goes, and the snapshot walk skips it as scaffolding, so it is looked up by
// name. materialize calls it on the source fixture before anything is copied.
func seededRefusal(t *testing.T, root string) string {
	t.Helper()
	var refused []string
	if _, err := os.Lstat(filepath.Join(root, ".git")); err == nil {
		refused = append(refused, ".git")
	}
	for _, line := range snapshotTree(t, root, "") {
		if rel, ok := strings.CutSuffix(line, "\tnon-regular"); ok {
			refused = append(refused, rel)
		}
	}
	if len(refused) == 0 {
		return ""
	}
	return "a fixture that declares seeds carries regular files and directories only, and no .git at its root; refused: " +
		strings.Join(refused, ", ")
}

// fixtureTree is the tree a fixture's blocks are matched against: the fixture in place
// when it declares no seeds, otherwise a working copy with every seed applied, which
// belongs to the calling subtest. validate and conformance both ask whether the layer is
// in a git repository, and a copy under the temp directory is in none, so the copy is
// made a repository of its own. Nothing in it is committed: no fixture outcome may rest
// on a commit.
func fixtureTree(t *testing.T, name string, seeds []seed) string {
	t.Helper()
	if len(seeds) == 0 {
		return filepath.Join(fixturesDir(t), name)
	}
	dir := materialize(t, name, seeds)
	cmd := exec.Command("git", "init", "-q")
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	return dir
}

// The two runner refusal tests each build a fixture beside a file and a directory
// outside it, so a link can point out of the fixture as well as within it.
func TestFixtureSeededCopyRefusesLinks(t *testing.T) {
	root := t.TempDir()
	fixture := filepath.Join(root, "fixture")
	for _, rel := range []string{"outside-dir", "fixture/d/.leji", "fixture/.leji-seed"} {
		if err := os.MkdirAll(fixtureAbs(root, rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, rel := range []string{"outside.md", "outside-dir/x.md", "fixture/a.md", "fixture/d/b.md", "fixture/.leji-seed/s.md"} {
		if err := os.WriteFile(fixtureAbs(root, rel), []byte(filepath.Base(rel)+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, link := range [][2]string{
		{".git", "../outside-dir"},
		{"rel-file", "a.md"},
		{"rel-dir", "d"},
		{"d/up", ".."},
		{"rel-out-file", "../outside.md"},
		{"rel-out-dir", "../outside-dir"},
		{"abs-file", filepath.Join(fixture, "a.md")},
		{"abs-out-dir", filepath.Join(root, "outside-dir")},
		{"dangling", "missing.md"},
		{"d/.leji/inner", "../b.md"},
	} {
		if err := os.Symlink(link[1], fixtureAbs(fixture, link[0])); err != nil {
			t.Fatal(err)
		}
	}
	want := "a fixture that declares seeds carries regular files and directories only, and no .git at its root; refused: .git, abs-file, abs-out-dir, d/.leji/inner, d/up, dangling, rel-dir, rel-file, rel-out-dir, rel-out-file"
	if got := seededRefusal(t, fixture); got != want {
		t.Fatalf("refusal:\n got %q\nwant %q", got, want)
	}
}

func TestFixtureSeededCopyRefusesItsOwnGit(t *testing.T) {
	root := t.TempDir()
	fixture := filepath.Join(root, "fixture")
	for _, rel := range []string{"outside-dir", "fixture/d", "fixture/.leji-seed", "fixture/.git", "fixture/sub/.git"} {
		if err := os.MkdirAll(fixtureAbs(root, rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, rel := range []string{"outside.md", "outside-dir/x.md", "fixture/a.md", "fixture/d/b.md", "fixture/.leji-seed/s.md"} {
		if err := os.WriteFile(fixtureAbs(root, rel), []byte(filepath.Base(rel)+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(fixtureAbs(fixture, ".git/HEAD"), []byte("ref: refs/heads/main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../outside-dir", fixtureAbs(fixture, ".git/hooks")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../a.md", fixtureAbs(fixture, "sub/.git/link")); err != nil {
		t.Fatal(err)
	}
	want := "a fixture that declares seeds carries regular files and directories only, and no .git at its root; refused: .git, sub/.git/link"
	if got := seededRefusal(t, fixture); got != want {
		t.Fatalf("refusal:\n got %q\nwant %q", got, want)
	}
}

// seededRefusalChild, when set, names the tree a suite refusal case's child process
// copies: the case is then that child.
const seededRefusalChild = "LEJI_SEEDED_REFUSAL_FIXTURE"

// seedCarryingALink is the suite refusal cases' fixture, under a temp directory of its
// own: a seed `.leji-seed` holding `s.md` and a dangling link `link -> missing.md`. The
// link dangles so that a copier that copied before refusing fails another way.
func seedCarryingALink(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, ".leji-seed")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "s.md"), []byte("s\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("missing.md", filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	return root
}

// fixtureName names a tree outside fixtures/ the way materialize takes a fixture:
// relative to fixtures/, which the join there cleans back to the tree.
func fixtureName(t *testing.T, dir string) string {
	t.Helper()
	rel, err := filepath.Rel(fixturesDir(t), dir)
	if err != nil {
		t.Fatal(err)
	}
	return rel
}

// refusedInChild runs one test of this binary alone in a child process, with the tree
// in seededRefusalChild, and returns what the child printed. The copier under test
// fails through t.Fatal, which a test cannot observe on its own t, so the child holds
// the failure and the parent reads it.
func refusedInChild(t *testing.T, test, fixture string) string {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^"+test+"$")
	cmd.Env = append(os.Environ(), seededRefusalChild+"="+fixture)
	out, err := cmd.CombinedOutput()
	if _, failed := err.(*exec.ExitError); !failed {
		t.Fatalf("the child must fail on the refusal; it returned %v:\n%s", err, out)
	}
	return string(out)
}

// The seeded copy leaves out every entry named .leji, as the TypeScript and Python copies
// do: a local viewer run leaves one in a fixture, and copied, it stands where a root
// seed goes.
func TestFixtureSeededCopyLeavesOutAStaleLeji(t *testing.T) {
	src := t.TempDir()
	for rel, body := range map[string]string{
		"leji.json":       "{}\n",
		".leji-seed/s.md": "s\n",
		".leji/viewer/x":  "stale\n",
		"docs/.leji/y":    "stale\n",
		"notes/.leji":     "a regular file named .leji\n",
	} {
		abs := fixtureAbs(src, rel)
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(abs, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	dir := materialize(t, fixtureName(t, src), []seed{{From: ".leji-seed", To: ".leji"}})
	for _, rel := range []string{"leji.json", ".leji/s.md"} {
		if _, err := os.Lstat(fixtureAbs(dir, rel)); err != nil {
			t.Fatalf("copied or seeded: %s: %v", rel, err)
		}
	}
	for _, rel := range []string{".leji/viewer", "docs/.leji", "notes/.leji"} {
		if _, err := os.Lstat(fixtureAbs(dir, rel)); !os.IsNotExist(err) {
			t.Fatalf("left behind: %s (lstat: %v)", rel, err)
		}
	}
}
