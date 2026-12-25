package initcmd

import (
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
)

// hiddenRootSpellings are what joining "." and a name without JoinUnderRoot would
// write for a layer at the repository root: the hidden `.context/`, not `context/`.
var hiddenRootSpellings = regexp.MustCompile(`\.context-index\.json|\.context-changelog\.json|\.boot-profile\.md|\.agents/|\.product/|\.business/|\.engineering/|\.work/|\.governance/|\.decisions/|\.context/|\.\.leji/`)

// targetIn makes the directory init is pointed at as the only entry of a fresh
// parent, so a test can see that nothing was written beside it.
func targetIn(t *testing.T) (parent, dir string) {
	t.Helper()
	parent = t.TempDir()
	dir = filepath.Join(parent, "repo")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return parent, dir
}

func assertOnlyTheTarget(t *testing.T, parent string) {
	t.Helper()
	entries, err := os.ReadDir(parent)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "repo" {
		t.Fatalf("nothing may be written beside the target, got %v", entries)
	}
}

// Mirrors run.test.ts "init interactive with a "." context root yields context/
// (not ./ reject, not .context/)". The manifest schema admits "." as rootPath, and
// the layer lands at the top of the target directory.
func TestInitLayerTakesTheRepositoryRootAsItsContextRoot(t *testing.T) {
	base := []string{"leji.json", "boot-profile.md", "AGENTS.md", "agents/core.md", "context-index.json",
		"context/engineering.md", "context/decisions.md", "decisions/0001-adopt-leji.md", "engineering/invariants.md",
		".leji/work/onboarding-brief.md"}
	// Each mode has its own domain page and folder, and both have a page for work and one for
	// guardrails where the answers map them.
	rest := []string{"context/work.md", "context/guardrails.md", "work/conventions.md", "governance/operating-rules.md"}
	team := append([]string{"context/product.md", "product/glossary.md"}, rest...)
	solo := append([]string{"context/business.md", "business/glossary.md", "business/identity.md", "work/writing-style.md"}, rest...)
	for _, row := range []struct {
		name, mode, answers string
		also                []string
		requiredRead        string
	}{
		{"every other answer blank", "", "\n\n.\n\n\n\n\n\n\n\n", team, "  - boot-profile.md\n  - governance/\n"},
		{"the root typed as ./", "", "\n\n./\n\n\n\n\n\n\n\n", team, "  - boot-profile.md\n  - governance/\n"},
		{"every category at the indexed level", "", "acme\nA layer.\n.\nJo\njo@example.com\ny\ny\ny\ny\ny\n",
			append([]string{"context-changelog.json"}, team...),
			"  - boot-profile.md\n  - governance/\n"},
		{"solo mode", "solo", "acme\nA layer.\n.\nJo\n\n\n\n\n",
			solo,
			"  - boot-profile.md\n  - governance/\n"},
	} {
		t.Run(row.name, func(t *testing.T) {
			parent, dir := targetIn(t)
			res, err := InitLayer(Options{Dir: dir, Mode: row.mode, In: strings.NewReader(row.answers), Out: io.Discard})
			if err != nil {
				t.Fatalf("init with the root %q: %v", ".", err)
			}
			if res.Manifest.RootPath != "." || res.Manifest.BootProfilePath != "boot-profile.md" {
				t.Fatalf("rootPath = %q, bootProfilePath = %q, want . and boot-profile.md", res.Manifest.RootPath, res.Manifest.BootProfilePath)
			}
			raw, err := os.ReadFile(filepath.Join(dir, "leji.json"))
			if err != nil {
				t.Fatal(err)
			}
			var onDisk struct {
				RootPath   string `json:"rootPath"`
				Categories map[string]struct {
					Indexes []string `json:"indexes"`
				} `json:"categories"`
			}
			if err := json.Unmarshal(raw, &onDisk); err != nil {
				t.Fatal(err)
			}
			page := row.also[slices.IndexFunc(row.also, func(rel string) bool { return strings.HasPrefix(rel, "context/") })]
			if onDisk.RootPath != "." || !slices.Equal(onDisk.Categories["domain"].Indexes, []string{page}) {
				t.Fatalf("leji.json should declare the root . and %s, got %s", page, raw)
			}
			for _, rel := range append(append([]string{}, base...), row.also...) {
				info, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(rel)))
				if err != nil || !info.Mode().IsRegular() {
					t.Fatalf("%s should be a file at the top of the target: %v", rel, err)
				}
			}
			// Every file written names its paths from the repository root, never with
			// the root's dot stuck to the front of a name.
			err = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return err
				}
				text, rerr := os.ReadFile(p)
				if rerr != nil {
					return rerr
				}
				if hit := hiddenRootSpellings.Find(text); hit != nil {
					t.Errorf("%s holds the hidden spelling %q", p, hit)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			brief := readText(t, filepath.Join(dir, filepath.FromSlash(BriefPath)))
			if want := "by default one topic page each in `context/`"; !strings.Contains(brief, want) {
				t.Fatalf("the brief should hold %q", want)
			}
			core, err := os.ReadFile(filepath.Join(dir, "agents", "core.md"))
			if err != nil {
				t.Fatal(err)
			}
			if want := "requiredRead:\n" + row.requiredRead + "mustAskWhen:"; !strings.Contains(string(core), want) {
				t.Fatalf("the core profile should list %q, got:\n%s", row.requiredRead, core)
			}
			assertOnlyTheTarget(t, parent)
			for _, f := range validateLayer(t, dir, false).Findings {
				if f.Severity == findings.Error {
					t.Fatalf("the layer at the repository root should validate, got %v", f)
				}
			}
		})
	}
}

// A root other than "." that is not a safe relative path is refused, in these words,
// with nothing written. "." is accepted because it is a root the schema admits.
func TestInitLayerStillRefusesAnUnsafeContextRoot(t *testing.T) {
	for _, row := range []struct{ answer, want string }{
		{"./x", `context root "./x/" is not a safe relative path: path "./x" must not start with "./"`},
		{".//", `context root ".//" is not a safe relative path: path "./" must not start with "./"`},
		{"../x", `context root "../x/" is not a safe relative path: path "../x" escapes the layer root via ".."`},
		{"..", `context root "../" is not a safe relative path: path ".." escapes the layer root via ".."`},
		{"x/../y", `context root "x/../y/" is not a safe relative path: path "x/../y" escapes the layer root via ".."`},
		{`a\b`, `context root "a\\b/" is not a safe relative path: path "a\\b" contains a backslash; only forward-slash relative paths are allowed`},
		{"/abs", `context root "/abs/" is not a safe relative path: path "/abs" is absolute; write paths must be relative to the layer root`},
	} {
		t.Run(row.answer, func(t *testing.T) {
			parent, dir := targetIn(t)
			_, err := InitLayer(Options{Dir: dir, In: strings.NewReader("\n\n" + row.answer + "\n\n\n\n\n\n\n\n"), Out: io.Discard})
			if err == nil || err.Error() != row.want {
				t.Fatalf("root %q: err = %v, want %s", row.answer, err, row.want)
			}
			entries, rerr := os.ReadDir(dir)
			if rerr != nil {
				t.Fatal(rerr)
			}
			if len(entries) != 0 {
				t.Fatalf("a refused root writes nothing, got %v", entries)
			}
			assertOnlyTheTarget(t, parent)
		})
	}
}

// Under a "." root the scaffold's directories sit at the top of the target, so a
// link standing at one of their names is what a write would go through. It is an entry
// like any other: the name is passed over, the next one is used, the link stays, and
// nothing lands outside.
func TestInitAtTheRepositoryRootPassesOverADirectoryLinkedOutside(t *testing.T) {
	parent, dir := targetIn(t)
	outside := t.TempDir()
	link := filepath.Join(dir, "context")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if _, err := InitLayer(Options{Dir: dir, In: strings.NewReader("\n\n.\n\n\n\n\n\n\n\n"), Out: io.Discard}); err != nil {
		t.Fatalf("init: %v", err)
	}
	if target, err := os.Readlink(link); err != nil || target != outside {
		t.Fatalf("the link should stand as it was, got %q, %v", target, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "leji-context", "product.md")); err != nil {
		t.Fatalf("the index pages should be in the next folder: %v", err)
	}
	entries, rerr := os.ReadDir(outside)
	if rerr != nil {
		t.Fatal(rerr)
	}
	if len(entries) != 0 {
		t.Fatalf("no file may be written outside the target, got %d", len(entries))
	}
	assertOnlyTheTarget(t, parent)
}
