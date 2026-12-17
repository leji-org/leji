package conformancetest

// Go equivalents of containment.test.ts: wherever an existence test and a
// containment test can disagree about a path, the containment answer wins. A link
// that leaves the root is reported as the escape, whatever stands at its target.
// Each case plants its link in a temp copy of the minimal layer, so no copy helper
// ever meets a symlink.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

func containmentLayer(t *testing.T) string {
	t.Helper()
	return copyTree(t, filepath.Join(repoRoot(t), "fixtures", "valid-minimal-core"))
}

// containmentLink replaces whatever stands at rel with a symlink to target.
func containmentLink(t *testing.T, dir, rel, target string) {
	t.Helper()
	at := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.RemoveAll(at); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, at); err != nil {
		t.Fatal(err)
	}
}

// containmentMissingOutside is a target outside the layer root that is never created.
func containmentMissingOutside(t *testing.T, name string) string {
	t.Helper()
	return filepath.Join(t.TempDir(), name)
}

func containmentSetManifest(t *testing.T, dir string, edit func(map[string]any)) {
	t.Helper()
	p := filepath.Join(dir, "leji.json")
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	edit(m)
	out, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

func containmentRules(fs []findings.Finding) []string {
	out := []string{}
	for _, f := range fs {
		out = append(out, f.Rule)
	}
	return out
}

func containmentRulesAt(fs []findings.Finding, rel string) []string {
	out := []string{}
	for _, f := range fs {
		if f.Path == rel {
			out = append(out, f.Rule)
		}
	}
	return out
}

func containmentIndexed(m map[string]any) {
	m["conformance"] = map[string]any{"claimedLevel": "indexed"}
}

func TestContainmentFirstADanglingLejiJSONOutsideTheRootIsManifestParseInsideIsManifestMissing(t *testing.T) {
	out := containmentLayer(t)
	containmentLink(t, out, "leji.json", containmentMissingOutside(t, "leji.json"))
	if got := containmentRules(manifest.LoadManifest(out).Findings); !slices.Equal(got, []string{"manifest-parse"}) {
		t.Fatalf("outside: got %v", got)
	}

	inside := containmentLayer(t)
	containmentLink(t, inside, "leji.json", "never-created.json")
	if got := containmentRules(manifest.LoadManifest(inside).Findings); !slices.Equal(got, []string{"manifest-missing"}) {
		t.Fatalf("inside: got %v", got)
	}
}

func TestContainmentFirstADanglingStoredIndexOutsideTheRootIsArtifactParseAndStaleInsideIsIndexRequired(t *testing.T) {
	out := containmentLayer(t)
	containmentLink(t, out, "docs/context-index.json", containmentMissingOutside(t, "context-index.json"))
	outCheck := checkIndex(t, out, manifest.LoadManifest(out).Manifest)
	if got := containmentRules(outCheck.Findings); !slices.Equal(got, []string{"artifact-parse"}) {
		t.Fatalf("outside: got %v", got)
	}
	if outCheck.Stale == nil || !*outCheck.Stale {
		t.Fatal("outside: want stale")
	}

	inside := containmentLayer(t)
	containmentLink(t, inside, "docs/context-index.json", "never-created.json")
	insideCheck := checkIndex(t, inside, manifest.LoadManifest(inside).Manifest)
	if got := containmentRules(insideCheck.Findings); !slices.Equal(got, []string{"index-required"}) {
		t.Fatalf("inside: got %v", got)
	}
	if insideCheck.Stale == nil || !*insideCheck.Stale {
		t.Fatal("inside: want stale")
	}
}

func TestContainmentFirstABootProfileDanglingInsideTheRootStaysMissingDeclaredFile(t *testing.T) {
	dir := containmentLayer(t)
	containmentLink(t, dir, "docs/boot-profile.md", "never-created.md")
	rules := containmentRulesAt(validateLayer(t, dir, false).Findings, "docs/boot-profile.md")
	if !slices.Contains(rules, "missing-declared-file") || slices.Contains(rules, "path-escapes-root") {
		t.Fatalf("got %v", rules)
	}
}

func TestContainmentFirstAtIndexedADanglingChangelogOutsideTheRootIsArtifactParseInsideIsChangelogRequired(t *testing.T) {
	const rel = "docs/context-changelog.json"

	out := containmentLayer(t)
	containmentSetManifest(t, out, containmentIndexed)
	containmentLink(t, out, rel, containmentMissingOutside(t, "context-changelog.json"))
	outRules := containmentRulesAt(validateLayer(t, out, false).Findings, rel)
	if !slices.Contains(outRules, "artifact-parse") || slices.Contains(outRules, "changelog-required") {
		t.Fatalf("outside: got %v", outRules)
	}

	inside := containmentLayer(t)
	containmentSetManifest(t, inside, containmentIndexed)
	containmentLink(t, inside, rel, "never-created.json")
	insideRules := containmentRulesAt(validateLayer(t, inside, false).Findings, rel)
	if !slices.Contains(insideRules, "changelog-required") || slices.Contains(insideRules, "artifact-parse") {
		t.Fatalf("inside: got %v", insideRules)
	}
}

func TestContainmentFirstADirectoryIndexEntryLinkedOutsideTheRootIsIndexEntryMissingNotIndexEntryEmpty(t *testing.T) {
	dir := containmentLayer(t)
	outsideDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideDir, "overview.md"), []byte("# Overview\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	containmentLink(t, dir, "docs/domain", outsideDir)
	var atIndex, missing []findings.Finding
	for _, f := range validateLayer(t, dir, false).Findings {
		if f.Path == "docs/context/domain.md" {
			atIndex = append(atIndex, f)
			if f.Rule == "index-entry-missing" {
				missing = append(missing, f)
			}
		}
	}
	if len(missing) != 1 {
		t.Fatalf("got %v", containmentRules(atIndex))
	}
	if missing[0].Severity != findings.Error || !strings.Contains(missing[0].Message, "escapes the layer root") {
		t.Fatalf("got %+v", missing[0])
	}
	if slices.Contains(containmentRules(atIndex), "index-entry-empty") {
		t.Fatalf("got %v", containmentRules(atIndex))
	}
}

func TestContainmentFirstLoadManifestOnANonexistentRootIsManifestMissing(t *testing.T) {
	root := filepath.Join(t.TempDir(), "no-such-root")
	if got := containmentRules(manifest.LoadManifest(root).Findings); !slices.Equal(got, []string{"manifest-missing"}) {
		t.Fatalf("got %v", got)
	}
}

func TestContainmentFirstAnAgentsDefaultProfileUnderDocsAgentsLinkedToAnExistingOutsideFileIsPathEscapesRoot(t *testing.T) {
	dir := containmentLayer(t)
	outsideFile := filepath.Join(t.TempDir(), "core.md")
	profile := "---\nid: core\nname: Core\nrole: core\npurpose: Outside the root.\n---\n\n# Core\n"
	if err := os.WriteFile(outsideFile, []byte(profile), 0o644); err != nil {
		t.Fatal(err)
	}
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["agents"] = map[string]any{"default": "docs/agents/core.md"}
	})
	containmentLink(t, dir, "docs/agents/core.md", outsideFile)
	rules := containmentRulesAt(validateLayer(t, dir, false).Findings, "docs/agents/core.md")
	if !slices.Contains(rules, "path-escapes-root") || slices.Contains(rules, "missing-declared-file") {
		t.Fatalf("got %v", rules)
	}
}

func TestContainmentFirstAtCoreADanglingStoredIndexOutsideTheRootIsArtifactParseInsideIsSilent(t *testing.T) {
	const rel = "docs/context-index.json"

	out := containmentLayer(t)
	containmentLink(t, out, rel, containmentMissingOutside(t, "context-index.json"))
	if got := containmentRulesAt(validateLayer(t, out, false).Findings, rel); !slices.Equal(got, []string{"artifact-parse"}) {
		t.Fatalf("outside: got %v", got)
	}

	inside := containmentLayer(t)
	containmentLink(t, inside, rel, "never-created.json")
	if got := containmentRulesAt(validateLayer(t, inside, false).Findings, rel); len(got) != 0 {
		t.Fatalf("inside: got %v", got)
	}
}

func TestContainmentFirstACategoryIndexLinkedOutsideTheRootIsPathEscapesRootNotCategoryIndexMissing(t *testing.T) {
	const rel = "docs/context/domain.md"

	out := containmentLayer(t)
	containmentLink(t, out, rel, containmentMissingOutside(t, "domain.md"))
	outRules := containmentRulesAt(validateLayer(t, out, false).Findings, rel)
	if !slices.Contains(outRules, "path-escapes-root") || slices.Contains(outRules, "category-index-missing") {
		t.Fatalf("outside: got %v", outRules)
	}

	inside := containmentLayer(t)
	containmentLink(t, inside, rel, "never-created.md")
	insideRules := containmentRulesAt(validateLayer(t, inside, false).Findings, rel)
	if !slices.Contains(insideRules, "category-index-missing") || slices.Contains(insideRules, "path-escapes-root") {
		t.Fatalf("inside: got %v", insideRules)
	}
}

func TestContainmentFirstConformancesChangelogItemFailsAsAnEscapeOnADanglingChangelogOutsideTheRoot(t *testing.T) {
	dir := containmentLayer(t)
	containmentSetManifest(t, dir, containmentIndexed)
	containmentLink(t, dir, "docs/context-changelog.json", containmentMissingOutside(t, "context-changelog.json"))
	result, err := conformance.Report(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range result.Items {
		if it.ID != "changelog" {
			continue
		}
		if it.Status != conformance.Fail || !strings.Contains(it.Detail, "resolves outside the layer root") {
			t.Fatalf("got %+v", it)
		}
		return
	}
	t.Fatal("changelog item missing")
}
