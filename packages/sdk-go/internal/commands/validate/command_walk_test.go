package validate_test

import (
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
)

// `leji validate` judges each in-repository path it tests by the containment walk from
// the root, under a root reached through a link (base/via -> base/repo), with a link in
// the repository that climbs out of it, enters outside/, steps back and names a target
// inside again: the findings are the same with outside/ present and with it removed.

// walkLayer copies the example layer to base/repo, links base/via to it, plants
// base/outside, runs plant, and removes outside/ when it should be absent.
func walkLayer(t *testing.T, outsidePresent bool, plant func(R string)) string {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	R := filepath.Join(base, "repo")
	if err := os.CopyFS(R, withoutLeji{os.DirFS(filepath.Join(repoRoot2(t), "examples", "monorepo"))}); err != nil {
		t.Fatal(err)
	}
	via := filepath.Join(base, "via")
	if err := os.Symlink("repo", via); err != nil {
		t.Skipf("symbolic links are not available here: %v", err)
	}
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	plant(R)
	if !outsidePresent {
		if err := os.RemoveAll(outside); err != nil {
			t.Fatal(err)
		}
	}
	return via
}

// walkOutAndBack plants a link at rel in R whose text climbs out of the repository,
// enters outside/, steps back and names target in the repository again.
func walkOutAndBack(t *testing.T, R, rel, target string) {
	t.Helper()
	abs := filepath.Join(R, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	text := strings.Repeat("../", strings.Count(rel, "/")+1) + "outside/../repo/" + target
	if err := os.Symlink(filepath.FromSlash(text), abs); err != nil {
		t.Fatal(err)
	}
}

func walkValidate(t *testing.T, via string) []findings.Finding {
	t.Helper()
	r, err := validate.ValidateLayer(via, false)
	if err != nil {
		t.Fatal(err)
	}
	return r.Findings
}

func TestCommandWalkValidateALegacyLejiLinkedOutAndBackIsNotReported(t *testing.T) {
	for _, outsidePresent := range []bool{true, false} {
		via := walkLayer(t, outsidePresent, func(R string) {
			if err := os.Mkdir(filepath.Join(R, "kept-tree"), 0o755); err != nil {
				t.Fatal(err)
			}
			walkOutAndBack(t, R, "docs/.leji", "kept-tree")
		})
		for _, f := range walkValidate(t, via) {
			if f.Rule == "legacy-leji-dir" {
				t.Fatalf("outside/ present %v: %s", outsidePresent, f.Message)
			}
		}
	}
}

func TestCommandWalkValidateTheIndexAndChangelogLinkedOutAndBackAreTheEscape(t *testing.T) {
	for _, outsidePresent := range []bool{true, false} {
		via := walkLayer(t, outsidePresent, func(R string) {
			for _, rel := range []string{"docs/context-index.json", "docs/context-changelog.json"} {
				kept := strings.Replace(rel, "docs/", "kept/", 1)
				body, err := os.ReadFile(filepath.Join(R, rel))
				if err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(R, "kept"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(R, filepath.FromSlash(kept)), body, 0o644); err != nil {
					t.Fatal(err)
				}
				if err := os.Remove(filepath.Join(R, filepath.FromSlash(rel))); err != nil {
					t.Fatal(err)
				}
				walkOutAndBack(t, R, rel, kept)
			}
		})
		var paths []string
		for _, f := range walkValidate(t, via) {
			if f.Severity == findings.Error && (f.Path == "docs/context-index.json" || f.Path == "docs/context-changelog.json") {
				paths = append(paths, f.Path)
			}
		}
		sort.Strings(paths)
		if want := []string{"docs/context-changelog.json", "docs/context-index.json"}; !reflect.DeepEqual(paths, want) {
			t.Fatalf("outside/ present %v: error paths %v, want %v", outsidePresent, paths, want)
		}
	}
}
