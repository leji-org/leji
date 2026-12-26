package initcmd

// The second adoption step leaves the context layer the one-step adoption leaves.
// Mirrors the block of the same name in packages/sdk/test/onboarding.test.ts, row for row.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/writeplan"
)

const (
	wlRedirect = "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n"
	wlArchive  = "docs/governance/imported-claude.md"
	wlIndex    = "docs/context/governance.md"
	// wlGovernanceMember is the `governance` member the second step writes, up to
	// the `decisions` key it precedes.
	wlGovernanceMember = "\"governance\": {\n      \"indexes\": [\n        \"docs/context/governance.md\"\n      ]\n    },\n    "
)

var wlClosing = []string{"", "The layer should now be core-conformant. Confirm with:", "", "   leji validate"}

// wlMappedMessage is what a run that archived CLAUDE.md and mapped governance prints.
var wlMappedMessage = strings.Join(append([]string{
	"Wired CLAUDE.md to redirect to docs/boot-profile.md.",
	"Listed CLAUDE.md in vendorAdapters in leji.json.",
	"",
	"Archived their previous content in docs/governance/; refine into the right categories.",
	"Mapped the governance category in leji.json (index file docs/context/governance.md): everything in docs/governance/ is now part of the context layer.",
}, wlClosing...), "\n")

// wlRepo is a throwaway repository. Git's automatic maintenance runs detached and
// writes under .git, so a fixture these tests commit in and then list turns it off
// first.
func wlRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	for _, args := range [][]string{{"init", "-q"}, {"config", "maintenance.auto", "false"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	return dir
}

func wlAdopt(t *testing.T, opts AdoptOptions) AdoptResult {
	t.Helper()
	res, err := AdoptLayer(opts)
	if err != nil {
		t.Fatalf("adopt %+v: %v", opts, err)
	}
	return res
}

// wlWire runs the second step on dir.
func wlWire(t *testing.T, dir string) AdoptResult {
	t.Helper()
	return wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
}

// wlAdoptedWithArchive is a first step that archived CLAUDE.md and mapped governance.
func wlAdoptedWithArchive(t *testing.T) string {
	t.Helper()
	dir := wlRepo(t)
	wlPut(t, dir, "CLAUDE.md", "Always run tests.\n")
	gitCommitAll(t, dir)
	wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, Name: "acme-context"})
	return dir
}

// wlReleased holds the layers the published 1.5.3 wrote, which map no governance where
// nothing was imported.
var wlReleased = filepath.Join("..", "..", "..", "..", "..", "fixtures", "scaffold-1.5.3")

// wlReleasedPage is the governance page 1.5.3 wrote, which the second step still writes.
func wlReleasedPage(t *testing.T) string {
	t.Helper()
	return wlRead(t, filepath.Join(wlReleased, "adopt"), wlIndex)
}

// wlAdoptedBeforeEntrypoint is the layer 1.5.3 left where nothing was imported, then
// CLAUDE.md written with content.
func wlAdoptedBeforeEntrypoint(t *testing.T, claude string) string {
	t.Helper()
	dir := wlRepo(t)
	if err := os.CopyFS(dir, os.DirFS(filepath.Join(wlReleased, "init"))); err != nil {
		t.Fatal(err)
	}
	mustRename(t, filepath.Join(dir, ".leji-seed"), filepath.Join(dir, ".leji"))
	mustRename(t, filepath.Join(dir, ".leji", "gitignore"), filepath.Join(dir, ".leji", ".gitignore"))
	wlPut(t, dir, "CLAUDE.md", claude)
	return dir
}

// wlAdoptedInOneStep is the one-step adoption of a tree holding CLAUDE.md.
func wlAdoptedInOneStep(t *testing.T) string {
	t.Helper()
	dir := wlRepo(t)
	wlPut(t, dir, "CLAUDE.md", "Always run tests.\n")
	gitCommitAll(t, dir)
	wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, Name: "acme-context"})
	return dir
}

func wlRead(t *testing.T, dir, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func wlPut(t *testing.T, dir, rel, data string) {
	t.Helper()
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
}

func wlExists(dir, rel string) bool {
	_, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(rel)))
	return err == nil
}

func wlQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// wlWithList is a manifest's text with a vendorAdapters member inserted after its last
// member.
func wlWithList(text string, entries ...string) string {
	at := strings.LastIndex(text, "\n}")
	lines := make([]string, len(entries))
	for i, e := range entries {
		lines[i] = "    " + wlQuote(e)
	}
	return text[:at] + ",\n  \"vendorAdapters\": [\n" + strings.Join(lines, ",\n") + "\n  ]" + text[at:]
}

// wlWithGovernance is a manifest's text with the one-step governance member inserted
// before decisions.
func wlWithGovernance(text string) string {
	return strings.Replace(text, "\"decisions\": {", wlGovernanceMember+"\"decisions\": {", 1)
}

// wlWithIndexPath is a manifest's text with a machine block declaring the generated
// index's path.
func wlWithIndexPath(text, indexPath string) string {
	return strings.Replace(text, "  \"owners\": {",
		"  \"machine\": {\n    \"indexPath\": "+wlQuote(indexPath)+"\n  },\n  \"owners\": {", 1)
}

func wlStoredCategory(t *testing.T, dir, rel, indexRel string) string {
	t.Helper()
	var stored struct {
		Entries []struct {
			Path     string `json:"path"`
			Category string `json:"category"`
		} `json:"entries"`
	}
	if err := json.Unmarshal([]byte(wlRead(t, dir, indexRel)), &stored); err != nil {
		t.Fatal(err)
	}
	for _, e := range stored.Entries {
		if e.Path == rel {
			return e.Category
		}
	}
	return ""
}

func wlErrors(fs []findings.Finding) []findings.Finding {
	var out []findings.Finding
	for _, f := range fs {
		if f.Severity == findings.Error {
			out = append(out, f)
		}
	}
	return out
}

func wlHas(fs []findings.Finding, rule string) bool {
	for _, f := range fs {
		if f.Rule == rule && f.Severity == findings.Error {
			return true
		}
	}
	return false
}

// wlTree is every entry under dir but .git, with each file's hash and each link's
// target.
func wlTree(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	err := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		rel = filepath.ToSlash(rel)
		switch {
		case rel == ".":
			return nil
		case rel == ".git":
			return filepath.SkipDir
		case info.Mode()&os.ModeSymlink != 0:
			target, _ := os.Readlink(p)
			out = append(out, rel+" -> "+target)
		case info.IsDir():
			out = append(out, rel+"/")
		default:
			b, rerr := os.ReadFile(p)
			if rerr != nil {
				return rerr
			}
			sum := sha256.Sum256(b)
			out = append(out, rel+" "+hex.EncodeToString(sum[:]))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func wlListing(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	return names
}

func wlLoad(t *testing.T, dir string) *manifest.Manifest {
	t.Helper()
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the manifest does not load")
	}
	return m
}

func wlWriteIndex(t *testing.T, dir string) {
	t.Helper()
	res, err := indexgen.WriteIndex(dir, wlLoad(t, dir))
	if err != nil {
		t.Fatal(err)
	}
	if errs := wlErrors(res.Findings); len(errs) > 0 {
		t.Fatalf("leji index: %v", errs)
	}
}

// wlCheckPasses is `leji index --check` passing.
func wlCheckPasses(t *testing.T, dir string) {
	t.Helper()
	res, err := indexgen.CheckIndex(dir, wlLoad(t, dir))
	if err != nil {
		t.Fatal(err)
	}
	if res.Stale == nil || *res.Stale || len(wlErrors(res.Findings)) > 0 {
		t.Fatalf("leji index --check: stale %v, findings %v", res.Stale, res.Findings)
	}
}

// wlStoppedAfterManifest is the state a run stopped after the manifest leaves on a
// first step that archived nothing: the archive, the index file and the edited
// manifest, CLAUDE.md not converted, the stored index not regenerated.
func wlStoppedAfterManifest(t *testing.T, dir, oneStep, first string) {
	t.Helper()
	wlPut(t, dir, wlArchive, wlRead(t, oneStep, wlArchive))
	wlPut(t, dir, wlIndex, wlReleasedPage(t))
	wlPut(t, dir, "leji.json", wlWithList(wlWithGovernance(first), "CLAUDE.md"))
}

func wlEqual(t *testing.T, got, want any, what string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s:\n got %#v\nwant %#v", what, got, want)
	}
}

func TestWireLayerTheManifestListsTheConvertedEntrypointAsTheOneStepAdoptionWritesIt(t *testing.T) {
	dir := wlAdoptedWithArchive(t)
	first := wlRead(t, dir, "leji.json")
	index := wlRead(t, dir, "docs/context-index.json")
	wired := wlWire(t, dir)

	after := wlRead(t, dir, "leji.json")
	wlEqual(t, after, wlWithList(first, "CLAUDE.md"), "the manifest")
	oneStep := wlAdoptedInOneStep(t)
	claimed := regexp.MustCompile(`"claimedAt": "[^"]*"`)
	wlEqual(t, claimed.ReplaceAllString(after, `"claimedAt": "<date>"`),
		claimed.ReplaceAllString(wlRead(t, oneStep, "leji.json"), `"claimedAt": "<date>"`), "the one-step manifest")
	wlEqual(t, wired.Written, []string{"CLAUDE.md", "leji.json"}, "written")
	wlEqual(t, wlRead(t, dir, "docs/context-index.json"), index, "the stored index is left as it was")
	wlEqual(t, wired.Recorded, []string{"CLAUDE.md"}, "recorded")
	wlEqual(t, EnteringAdopted(wired), strings.Join(append([]string{
		"Wired CLAUDE.md to redirect to docs/boot-profile.md.",
		"Listed CLAUDE.md in vendorAdapters in leji.json.",
	}, wlClosing...), "\n"), "the message")
	for _, layer := range []string{dir, oneStep} {
		if err := os.Remove(filepath.Join(layer, "CLAUDE.md")); err != nil {
			t.Fatal(err)
		}
		res, err := validate.ValidateLayer(layer, false)
		if err != nil {
			t.Fatal(err)
		}
		reported := false
		for _, f := range res.Findings {
			if f.Rule == "missing-declared-file" && f.Path == "CLAUDE.md" {
				reported = true
			}
		}
		if !reported {
			t.Fatalf("a listed entrypoint that is removed is reported: %v", res.Findings)
		}
	}
}

func TestWireLayerGovernanceIsMappedWhenTheFirstStepArchivedNothingAndTheArchiveIsIndexed(t *testing.T) {
	dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
	first := wlRead(t, dir, "leji.json")
	wired := wlWire(t, dir)

	wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(wlWithGovernance(first), "CLAUDE.md"), "the manifest")
	wlEqual(t, wlRead(t, dir, wlIndex), wlReleasedPage(t), "the index file")
	wlEqual(t, wlStoredCategory(t, dir, wlArchive, "docs/context-index.json"), "governance", "the archive's category")
	res, err := validate.ValidateLayer(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	wlEqual(t, len(wlErrors(res.Findings)), 0, "validate errors")
	wlEqual(t, wired.Written, []string{"CLAUDE.md", "docs/context-index.json", wlIndex, wlArchive, "leji.json"}, "written")
	wlEqual(t, wired.GovernanceIndex, wlIndex, "the governance index")
	wlEqual(t, EnteringAdopted(wired), wlMappedMessage, "the message")
}

func TestWireLayerOverALayerThatMapsGovernanceTheArchiveJoinsItAndItsPageIsUnchanged(t *testing.T) {
	const page = "docs/context/guardrails.md"
	for _, command := range []string{"init", "adopt"} {
		t.Run(command, func(t *testing.T) {
			dir := wlRepo(t)
			converted, written := []string{"CLAUDE.md"}, []string{"CLAUDE.md"}
			if command == "init" {
				if _, err := InitLayer(Options{Dir: dir, Yes: true, Name: "acme-context"}); err != nil {
					t.Fatal(err)
				}
			} else {
				converted, written = []string{"CLAUDE.md", "AGENTS.md"}, []string{"AGENTS.md", "CLAUDE.md"}
				wlPut(t, dir, "AGENTS.md", "Prefer small diffs.\n")
				gitCommitAll(t, dir)
				wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, Name: "acme-context"})
			}
			wlPut(t, dir, "CLAUDE.md", "Always run tests.\n")
			first, before := wlRead(t, dir, "leji.json"), wlRead(t, dir, page)
			wired := wlWire(t, dir)

			wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(first, converted...), "the manifest")
			wlEqual(t, wlRead(t, dir, page), before, "the page")
			wlEqual(t, wlExists(dir, wlIndex), false, "a second page")
			wlEqual(t, wlStoredCategory(t, dir, wlArchive, "docs/context-index.json"), "governance", "the archive's category")
			res, err := validate.ValidateLayer(dir, false)
			if err != nil {
				t.Fatal(err)
			}
			wlEqual(t, len(wlErrors(res.Findings)), 0, "validate errors")
			wlEqual(t, wired.Written, append(written, "docs/context-index.json", wlArchive, "leji.json"), "written")
			wlEqual(t, wired.GovernanceIndex, "", "the governance index")
		})
	}
}

func TestWireLayerANewlyConvertedEntrypointJoinsTheListedOnes(t *testing.T) {
	dir := wlAdoptedInOneStep(t)
	before := wlRead(t, dir, "leji.json")
	wlPut(t, dir, "GEMINI.md", "Prefer small diffs.\n")
	wired := wlWire(t, dir)

	after := wlRead(t, dir, "leji.json")
	wlEqual(t, wlLoad(t, dir).VendorAdapters, []string{"CLAUDE.md", "GEMINI.md"}, "the list")
	if !strings.HasSuffix(after, "  \"vendorAdapters\": [\n    \"CLAUDE.md\",\n    \"GEMINI.md\"\n  ]\n}\n") {
		t.Fatalf("the manifest's tail: %q", after)
	}
	wlEqual(t, after, strings.Replace(before, "    \"CLAUDE.md\"\n  ]", "    \"CLAUDE.md\",\n    \"GEMINI.md\"\n  ]", 1), "the manifest")
	wlEqual(t, wired.GovernanceIndex, "", "governance is left as it was")
}

func TestWireLayerARunRepeatedAfterAnInterruptedOneMapsRecordsAndIndexesWithoutArchivingTwice(t *testing.T) {
	for _, state := range []string{
		"the archive on disk",
		"the archive and the index file",
		"the archive, the index file and the edited manifest",
	} {
		t.Run(state, func(t *testing.T) {
			oneStep := wlAdoptedInOneStep(t)
			dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
			first := wlRead(t, dir, "leji.json")
			switch state {
			case "the archive on disk":
				wlPut(t, dir, wlArchive, wlRead(t, oneStep, wlArchive))
			case "the archive and the index file":
				wlPut(t, dir, wlArchive, wlRead(t, oneStep, wlArchive))
				wlPut(t, dir, wlIndex, wlReleasedPage(t))
			default:
				wlStoppedAfterManifest(t, dir, oneStep, first)
			}
			wired := wlWire(t, dir)

			wlEqual(t, len(wired.Migrated), 0, "migrated")
			wlEqual(t, wlExists(dir, "docs/governance/imported-claude-2.md"), false, "a second archive")
			wlEqual(t, wlExists(dir, "docs/context/governance-2.md"), false, "a second index file")
			wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(wlWithGovernance(first), "CLAUDE.md"), "the manifest")
			wlEqual(t, wlStoredCategory(t, dir, wlArchive, "docs/context-index.json"), "governance", "the archive's category")
			if state == "the archive, the index file and the edited manifest" {
				wlEqual(t, wired.Written, []string{"CLAUDE.md", "docs/context-index.json"}, "written")
			}
		})
	}
}

func TestWireLayerARetryAfterTheFirstOfTwoEntrypointsWasConvertedIndexesBothArchives(t *testing.T) {
	oneStep := wlAdoptedInOneStep(t)
	dir := wlRepo(t)
	wlPut(t, dir, "GEMINI.md", "Prefer small diffs.\n")
	gitCommitAll(t, dir)
	wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, Name: "acme-context"})
	first := wlRead(t, dir, "leji.json")
	wlEqual(t, wlStoredCategory(t, dir, "docs/governance/imported-gemini.md", "docs/context-index.json"), "governance", "the first archive")
	// The state a run stopped after converting CLAUDE.md leaves.
	wlPut(t, dir, wlArchive, wlRead(t, oneStep, wlArchive))
	wlPut(t, dir, "leji.json", wlWithList(first, "CLAUDE.md", "GEMINI.md"))
	wlPut(t, dir, "CLAUDE.md", wlRedirect)

	wired := wlWire(t, dir)
	wlEqual(t, len(wired.Migrated), 0, "migrated")
	wlEqual(t, wired.Written, []string{"GEMINI.md", "docs/context-index.json"}, "written")
	wlEqual(t, wlStoredCategory(t, dir, wlArchive, "docs/context-index.json"), "governance", "the CLAUDE.md archive")
	wlEqual(t, wlStoredCategory(t, dir, "docs/governance/imported-gemini.md", "docs/context-index.json"), "governance", "the GEMINI.md archive")
}

func TestWireLayerAnArchiveAnotherCategoryIndexedMovesToGovernanceWhenTheRunCreatesIt(t *testing.T) {
	oneStep := wlAdoptedInOneStep(t)
	dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
	first := wlRead(t, dir, "leji.json")
	domain := "docs/context/domain.md"
	wlPut(t, dir, domain, strings.Replace(wlRead(t, dir, domain), "- path: docs/domain/", "- path: docs/", 1))
	wlPut(t, dir, wlArchive, wlRead(t, oneStep, wlArchive))
	wlWriteIndex(t, dir)
	wlEqual(t, wlStoredCategory(t, dir, wlArchive, "docs/context-index.json"), "domain", "the archive's category before")
	// The run stopped after the manifest: the index file and the manifest written.
	wlStoppedAfterManifest(t, dir, oneStep, first)

	wlWire(t, dir)
	wlEqual(t, wlStoredCategory(t, dir, wlArchive, "docs/context-index.json"), "governance", "the archive's category")
	wlCheckPasses(t, dir)
}

func TestWireLayerARetryOverALayerWhoseIndexCannotBeGeneratedReportsItAndExits1(t *testing.T) {
	oneStep := wlAdoptedInOneStep(t)
	dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
	wlStoppedAfterManifest(t, dir, oneStep, wlRead(t, dir, "leji.json"))
	wlPut(t, dir, "docs/domain/bad-kind.md", "---\nkind: nonsense\n---\n\n# Bad kind\n")
	index := wlRead(t, dir, "docs/context-index.json")

	wired := wlWire(t, dir)
	wlEqual(t, wlRead(t, dir, "CLAUDE.md"), wlRedirect, "CLAUDE.md")
	if !wlHas(wired.Findings, "kind-invalid") {
		t.Fatalf("the kind-invalid finding is returned: %v", wired.Findings)
	}
	wlEqual(t, wlRead(t, dir, "docs/context-index.json"), index, "the stored index is not written")
	for _, rel := range wired.Written {
		if rel == "docs/context-index.json" {
			t.Fatal("the stored index is not in written")
		}
	}

	wlPut(t, dir, "docs/domain/bad-kind.md", "---\nkind: intent\n---\n\n# Bad kind\n")
	wlWriteIndex(t, dir)
	wlCheckPasses(t, dir)
}

func TestWireLayerAWriteThatLeavesTheIndexStaleIsReported(t *testing.T) {
	// The declared index path is a markdown file a category's directory selects, so the
	// index lists itself and a write never leaves it current.
	oneStep := wlAdoptedInOneStep(t)
	dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
	stored := "docs/domain/context-index.md"
	if err := os.Rename(filepath.Join(dir, "docs", "context-index.json"), filepath.Join(dir, "docs", "domain", "context-index.md")); err != nil {
		t.Fatal(err)
	}
	first := wlWithIndexPath(wlRead(t, dir, "leji.json"), stored)
	wlStoppedAfterManifest(t, dir, oneStep, first)
	before := wlRead(t, dir, stored)

	wired := wlWire(t, dir)
	wlEqual(t, wlRead(t, dir, "CLAUDE.md"), wlRedirect, "CLAUDE.md")
	written := false
	for _, rel := range wired.Written {
		written = written || rel == stored
	}
	if !written {
		t.Fatalf("the stored index is written: %v", wired.Written)
	}
	if wlRead(t, dir, stored) == before {
		t.Fatal("the stored index's bytes moved")
	}
	if !wlHas(wired.Findings, "index-stale") {
		t.Fatalf("the post-write check's index-stale is returned: %v", wired.Findings)
	}
}

func TestWireLayerANewGovernanceIndexFileAnotherCategorySelectsIsIndexedOnTheRetry(t *testing.T) {
	oneStep := wlAdoptedInOneStep(t)
	dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
	first := wlRead(t, dir, "leji.json")
	domain := "docs/context/domain.md"
	wlPut(t, dir, domain, strings.Replace(wlRead(t, dir, domain), "- path: docs/domain/", "- path: docs/\n- path: "+wlArchive, 1))
	wlPut(t, dir, wlArchive, wlRead(t, oneStep, wlArchive))
	wlWriteIndex(t, dir)
	// The run stopped after the manifest: the index file and the manifest written.
	wlStoppedAfterManifest(t, dir, oneStep, first)

	wlWire(t, dir)
	if wlStoredCategory(t, dir, wlIndex, "docs/context-index.json") == "" {
		t.Fatal("the new index file is indexed")
	}
	wlCheckPasses(t, dir)
}

func wlMapped(t *testing.T, dir string) []string {
	t.Helper()
	m := wlLoad(t, dir)
	g, ok := m.Categories["governance"]
	if !ok {
		return nil
	}
	return g.Indexes
}

func TestWireLayerAnOccupiedOrDeclaredGovernanceIndexNameIsLeftAloneAndTheNextIsMapped(t *testing.T) {
	indexFile := wlReleasedPage(t)

	t.Run("a standing file with other bytes", func(t *testing.T) {
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		wlPut(t, dir, wlIndex, "Our own governance notes.\n")
		wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, wlIndex), "Our own governance notes.\n", "the standing file")
		wlEqual(t, wlMapped(t, dir), []string{"docs/context/governance-2.md"}, "the mapping")
	})
	for _, declared := range []string{"docs/context/governance.md", "docs/context/Governance.md"} {
		t.Run("the generated index declared at "+declared+", absent", func(t *testing.T) {
			dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
			wlPut(t, dir, "leji.json", wlWithIndexPath(wlRead(t, dir, "leji.json"), declared))
			wlWire(t, dir)
			wlEqual(t, wlMapped(t, dir), []string{"docs/context/governance-2.md"}, "the mapping")
			wlEqual(t, wlRead(t, dir, "docs/context/governance-2.md"), indexFile, "the index file")
			var stored struct {
				Entries []any `json:"entries"`
			}
			if err := json.Unmarshal([]byte(wlRead(t, dir, declared)), &stored); err != nil || stored.Entries == nil {
				t.Fatalf("the generated index is written there: %v", err)
			}
		})
	}
	t.Run("a declared destination in a directory that differs by the case of a non-ASCII letter", func(t *testing.T) {
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		wlPut(t, dir, "docs/\u00e9/domain.md", wlRead(t, dir, "docs/context/domain.md"))
		if err := os.Remove(filepath.Join(dir, "docs", "context", "domain.md")); err != nil {
			t.Fatal(err)
		}
		text := strings.Replace(wlRead(t, dir, "leji.json"), "\"docs/context/domain.md\"", "\"docs/\u00e9/domain.md\"", 1)
		wlPut(t, dir, "leji.json", wlWithIndexPath(text, "docs/\u00c9/governance.md"))
		wlWire(t, dir)
		wlEqual(t, wlMapped(t, dir), []string{"docs/\u00e9/governance-2.md"}, "the mapping")
	})
	t.Run("a standing copy of the index file with CRLF line endings is reused", func(t *testing.T) {
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		crlf := strings.ReplaceAll(indexFile, "\n", "\r\n")
		wlPut(t, dir, wlIndex, crlf)
		wired := wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, wlIndex), crlf, "left as it is, CRLF kept")
		wlEqual(t, wlMapped(t, dir), []string{wlIndex}, "the mapping")
		wlEqual(t, wlExists(dir, "docs/context/governance-2.md"), false, "a second index file")
		for _, rel := range wired.Written {
			if rel == wlIndex {
				t.Fatal("the reused index file is not in written")
			}
		}
	})
	t.Run("a standing file with a byte that is not UTF-8 where the index file holds U+FFFD", func(t *testing.T) {
		// The first step's context layer with its root renamed to one holding U+FFFD, and
		// every path that names the root rewritten, so the index file names it too.
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		root := "docs\ufffd/"
		if err := os.Rename(filepath.Join(dir, "docs"), filepath.Join(dir, strings.TrimSuffix(root, "/"))); err != nil {
			t.Fatal(err)
		}
		err := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			if info.IsDir() && p == filepath.Join(dir, ".git") {
				return filepath.SkipDir
			}
			if !info.Mode().IsRegular() {
				return nil
			}
			b, rerr := os.ReadFile(p)
			if rerr != nil || !strings.Contains(string(b), "docs/") {
				return rerr
			}
			return os.WriteFile(p, []byte(strings.ReplaceAll(string(b), "docs/", root)), info.Mode())
		})
		if err != nil {
			t.Fatal(err)
		}
		want := strings.Replace(indexFile, "docs/", root, 1)
		standing := strings.Replace(want, "\ufffd", "\xff", 1)
		wlPut(t, dir, root+"context/governance.md", standing)
		wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, root+"context/governance.md"), standing, "left as it is")
		wlEqual(t, wlMapped(t, dir), []string{root + "context/governance-2.md"}, "the mapping")
		wlEqual(t, wlRead(t, dir, root+"context/governance-2.md"), want, "the index file")
	})
}

func TestWireLayerAManifestTheEditCannotBeMadeOnIsRefusedWithNothingWritten(t *testing.T) {
	repeated := func(member string) func(string) string {
		return func(text string) string {
			key := "  \"" + member + "\": {"
			return strings.Replace(text, key, key+"\n    \"domain\": {\n      \"name\": \"Ada\"\n    }\n  },\n"+key, 1)
		}
	}
	refusal := func(key string) string {
		return "leji.json: the key \"" + key + "\" appears more than once in the manifest root, so the manifest cannot be edited in place to record this run; nothing was written"
	}
	withArchive := func(t *testing.T) string { return wlAdoptedWithArchive(t) }
	beforeEntrypoint := func(t *testing.T) string { return wlAdoptedBeforeEntrypoint(t, "Always run tests.\n") }
	rows := []struct {
		name    string
		layer   func(*testing.T) string
		edit    func(string) string
		message string
	}{
		{"categories repeated, the last mapping governance", withArchive, repeated("categories"), refusal("categories")},
		{"categories repeated, the last not mapping governance", beforeEntrypoint, repeated("categories"), refusal("categories")},
		{"owners repeated", withArchive, repeated("owners"), refusal("owners")},
		{"a byte that is not UTF-8 in the description", beforeEntrypoint,
			func(text string) string { return strings.Replace(text, "Shared context", "Shared\xffcontext", 1) },
			"leji.json is not valid UTF-8, so it cannot be edited in place to record this run; nothing was written"},
	}
	for _, row := range rows {
		for _, dryRun := range []bool{false, true} {
			name := row.name
			if dryRun {
				name += ", --dry-run"
			}
			t.Run(name, func(t *testing.T) {
				dir := row.layer(t)
				wlPut(t, dir, "leji.json", row.edit(wlRead(t, dir, "leji.json")))
				before := wlTree(t, dir)
				_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: dryRun})
				if err == nil || err.Error() != row.message {
					t.Fatalf("the refusal: got %v, want %q", err, row.message)
				}
				wlEqual(t, wlTree(t, dir), before, "the tree")
			})
		}
	}
}

const (
	wlIndexes = "\"governance\": {\n      \"indexes\": [\n        \"docs/context/governance.md\"\n      ]\n    },"
	wlList    = ",\n  \"vendorAdapters\": [\n    \"CLAUDE.md\"\n  ]"
)

type wlEdit struct{ anchor, inserted, where string }

// wlLayoutRow runs the second step over original and checks the result against the
// original with each edit's text inserted at its anchor.
func wlLayoutRow(t *testing.T, dir, original string, edits []wlEdit) {
	t.Helper()
	wlPut(t, dir, "leji.json", original)
	expected := original
	for _, e := range edits {
		if strings.Count(expected, e.anchor) != 1 {
			t.Fatalf("the anchor %q is unique", e.anchor)
		}
		if e.where == "before" {
			expected = strings.Replace(expected, e.anchor, e.inserted+e.anchor, 1)
		} else {
			expected = strings.Replace(expected, e.anchor, e.anchor+e.inserted, 1)
		}
	}
	wlWire(t, dir)
	after := wlRead(t, dir, "leji.json")
	wlEqual(t, after, expected, "the manifest")
	removed := after
	for _, e := range edits {
		if e.where == "before" {
			removed = strings.Replace(removed, e.inserted+e.anchor, e.anchor, 1)
		} else {
			removed = strings.Replace(removed, e.anchor+e.inserted, e.anchor, 1)
		}
	}
	wlEqual(t, removed, original, "deleting the inserted text gives the original bytes")
}

func TestWireLayerAManifestInAnotherLayoutParsesToTheIntendedChangeAndKeepsEveryByte(t *testing.T) {
	t.Run("minified", func(t *testing.T) {
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		var value map[string]any
		if err := json.Unmarshal([]byte(wlRead(t, dir, "leji.json")), &value); err != nil {
			t.Fatal(err)
		}
		// The form JSON.stringify gives, key order kept: no whitespace.
		original := regexp.MustCompile(`\n *`).ReplaceAllString(strings.ReplaceAll(wlRead(t, dir, "leji.json"), "\": ", "\":"), "")
		claimedAt := value["conformance"].(map[string]any)["claimedAt"].(string)
		wlLayoutRow(t, dir, original, []wlEdit{
			{"\"decisions\":", wlIndexes, "before"},
			{"\"claimedAt\":\"" + claimedAt + "\"}", wlList, "after"},
		})
		m := wlLoad(t, dir)
		wlEqual(t, m.VendorAdapters, []string{"CLAUDE.md"}, "the list")
		wlEqual(t, m.Categories["governance"].Indexes, []string{wlIndex}, "the mapping")
	})
	t.Run("keys spelled with escapes", func(t *testing.T) {
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		original := wlWithList(wlRead(t, dir, "leji.json"), "AGENTS.md")
		original = strings.Replace(original, "\"categories\"", "\"\\u0063ategories\"", 1)
		original = strings.Replace(original, "\"decisions\"", "\"\\u0064ecisions\"", 1)
		original = strings.Replace(original, "\"vendorAdapters\"", "\"\\u0076endorAdapters\"", 1)
		wlLayoutRow(t, dir, original, []wlEdit{
			{"\"\\u0064ecisions\"", wlIndexes + "\n    ", "before"},
			{"    \"AGENTS.md\"", ",\n    \"CLAUDE.md\"", "after"},
		})
		wlEqual(t, wlLoad(t, dir).VendorAdapters, []string{"AGENTS.md", "CLAUDE.md"}, "the list")
	})
	t.Run("index files under a directory whose name holds a quote", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("a Windows file name cannot hold a quote")
		}
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		if err := os.Rename(filepath.Join(dir, "docs", "context"), filepath.Join(dir, "docs", "a\"b")); err != nil {
			t.Fatal(err)
		}
		original := strings.ReplaceAll(wlRead(t, dir, "leji.json"), "\"docs/context/", "\"docs/a\\\"b/")
		wlLayoutRow(t, dir, original, []wlEdit{
			{"\"decisions\": {", strings.Replace(wlIndexes, "docs/context/", "docs/a\\\"b/", 1) + "\n    ", "before"},
			{"\n}\n", wlList, "before"},
		})
		wlEqual(t, wlLoad(t, dir).Categories["governance"].Indexes, []string{"docs/a\"b/governance.md"}, "the mapping")
	})
	t.Run("the first-step manifest with CRLF line endings", func(t *testing.T) {
		dir := wlAdoptedWithArchive(t)
		crlf := func(s string) string { return strings.ReplaceAll(s, "\n", "\r\n") }
		original := crlf(wlRead(t, dir, "leji.json"))
		wlLayoutRow(t, dir, original, []wlEdit{{"\r\n}\r\n", crlf(wlList), "before"}})
		oneStep := wlAdoptedInOneStep(t)
		wlEqual(t, wlRead(t, dir, "leji.json"), crlf(wlRead(t, oneStep, "leji.json")), "the CRLF one-step manifest")
	})
	t.Run("an empty list holding a space and a tab", func(t *testing.T) {
		dir := wlAdoptedInOneStep(t)
		original := strings.Replace(wlRead(t, dir, "leji.json"), "\"vendorAdapters\": [\n    \"CLAUDE.md\"\n  ]", "\"vendorAdapters\": [ \t ]", 1)
		wlPut(t, dir, "GEMINI.md", "Prefer small diffs.\n")
		wlLayoutRow(t, dir, original, []wlEdit{{"\"vendorAdapters\": [", "\n    \"GEMINI.md\"\n  ", "after"}})
		if !strings.HasSuffix(wlRead(t, dir, "leji.json"), "\"vendorAdapters\": [\n    \"GEMINI.md\"\n   \t ]\n}\n") {
			t.Fatalf("the tail: %q", wlRead(t, dir, "leji.json"))
		}
	})
}

func TestWireLayerDryRunPlansTheIndexFileAndTheManifestAndWritesNothing(t *testing.T) {
	dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
	before := wlTree(t, dir)
	result := wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: true})

	wlEqual(t, wlTree(t, dir), before, "the tree")
	wlEqual(t, len(result.Written), 0, "written")
	wlEqual(t, result.Plan, []writeplan.PlanEntry{
		{Rel: wlArchive, Status: "create"},
		{Rel: wlIndex, Status: "create"},
		{Rel: "leji.json", Status: "overwrite", Note: "list the converted entrypoints in vendorAdapters and map docs/governance/ into the governance category"},
		{Rel: "CLAUDE.md", Status: "overwrite", Note: "convert to a boot-profile redirect (content migrated first)"},
		{Rel: "AGENTS.md", Status: "wont-modify", Note: "existing file, read-only input; Leji will not modify it"},
	}, "the plan")
	wlEqual(t, result.Manifest.VendorAdapters, []string{"CLAUDE.md"}, "the result's list")
	wlEqual(t, result.Manifest.Categories["governance"].Indexes, []string{wlIndex}, "the result's mapping")
}

func TestWireLayerAnEmptyEntrypointIsConvertedAndListedAndNoCategoryIsMapped(t *testing.T) {
	dir := wlAdoptedBeforeEntrypoint(t, "")
	wired := wlWire(t, dir)

	m := wlLoad(t, dir)
	wlEqual(t, m.VendorAdapters, []string{"CLAUDE.md"}, "the list")
	if _, ok := m.Categories["governance"]; ok {
		t.Fatal("no category is mapped")
	}
	wlEqual(t, wlExists(dir, wlIndex), false, "the index file")
	wlEqual(t, wlRead(t, dir, "CLAUDE.md"), wlRedirect, "CLAUDE.md")
	wlEqual(t, wired.Written, []string{"CLAUDE.md", "leji.json"}, "written")
}

// wlFailing runs the second step with the atomic writer's failure hook set.
func wlFailing(t *testing.T, dir string) {
	t.Helper()
	if err := os.Setenv("LEJI_TEST_FAIL_RENAME", "1"); err != nil {
		t.Fatal(err)
	}
	_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	if uerr := os.Unsetenv("LEJI_TEST_FAIL_RENAME"); uerr != nil {
		t.Fatal(uerr)
	}
	if err == nil || err.Error() != "injected write failure" {
		t.Fatalf("the injected failure: got %v", err)
	}
}

func TestWireLayerAnInterruptedManifestOrIndexFileWriteLeavesTheFilesAsTheyWereAndTheNextRunFinishes(t *testing.T) {
	t.Run("the manifest write", func(t *testing.T) {
		dir := wlAdoptedWithArchive(t)
		first := wlRead(t, dir, "leji.json")
		listing := wlListing(t, dir)
		wlFailing(t, dir)
		wlEqual(t, wlRead(t, dir, "leji.json"), first, "the manifest")
		wlEqual(t, wlRead(t, dir, "CLAUDE.md"), "Always run tests.\n", "CLAUDE.md")
		wlEqual(t, wlListing(t, dir), listing, "no entry is left beside the manifest")

		wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(first, "CLAUDE.md"), "the manifest after the retry")
		wlEqual(t, wlRead(t, dir, "CLAUDE.md"), wlRedirect, "CLAUDE.md after the retry")
		wlEqual(t, wlExists(dir, "docs/governance/imported-claude-2.md"), false, "a second archive")
	})
	t.Run("the index file write", func(t *testing.T) {
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		first := wlRead(t, dir, "leji.json")
		wlFailing(t, dir)
		wlEqual(t, wlExists(dir, wlArchive), true, "the archive stands")
		wlEqual(t, wlListing(t, filepath.Join(dir, "docs", "context")), []string{"decisions.md", "domain.md", "system.md"}, "docs/context")
		wlEqual(t, wlRead(t, dir, "leji.json"), first, "the manifest")
		wlEqual(t, wlRead(t, dir, "CLAUDE.md"), "Always run tests.\n", "CLAUDE.md")

		wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(wlWithGovernance(first), "CLAUDE.md"), "the manifest after the retry")
		wlEqual(t, wlRead(t, dir, "CLAUDE.md"), wlRedirect, "CLAUDE.md after the retry")
		wlEqual(t, wlExists(dir, "docs/governance/imported-claude-2.md"), false, "a second archive")
	})
}

func TestWireLayerALinkStandingAtATempSiblingMovesNothingElse(t *testing.T) {
	rows := []struct {
		name, link, target string
		layer              func(*testing.T) string
		end                func(string) string
	}{
		{"beside the manifest", "leji.json.leji-tmp", "KEEP.md", wlAdoptedWithArchive,
			func(f string) string { return wlWithList(f, "CLAUDE.md") }},
		{"beside the index file", wlIndex + ".leji-tmp", "../../KEEP.md",
			func(t *testing.T) string { return wlAdoptedBeforeEntrypoint(t, "Always run tests.\n") },
			func(f string) string { return wlWithList(wlWithGovernance(f), "CLAUDE.md") }},
	}
	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			dir := row.layer(t)
			wlPut(t, dir, "KEEP.md", "keep these bytes\n")
			gitCommitAll(t, dir)
			first := wlRead(t, dir, "leji.json")
			if err := os.Symlink(row.target, filepath.Join(dir, filepath.FromSlash(row.link))); err != nil {
				t.Fatal(err)
			}

			wlWire(t, dir)
			wlEqual(t, wlRead(t, dir, "KEEP.md"), "keep these bytes\n", "KEEP.md")
			target, err := os.Readlink(filepath.Join(dir, filepath.FromSlash(row.link)))
			if err != nil || target != row.target {
				t.Fatalf("the link stands as it was: %q %v", target, err)
			}
			wlEqual(t, wlRead(t, dir, "leji.json"), row.end(first), "the manifest")
			wlEqual(t, wlRead(t, dir, "CLAUDE.md"), wlRedirect, "CLAUDE.md")
		})
	}
}

func wlOutside(archive, governance string) string {
	return archive + " outside the context layer: no category in leji.json selects them. To include them, add them, or " + governance + ", to an index file of a category, then run leji index."
}

// wlCurated is a first step that archived nothing, its governance then mapped by the
// team to an index file of its own.
func wlCurated(t *testing.T, indexText string) (string, string) {
	t.Helper()
	dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
	before := strings.Replace(wlRead(t, dir, "leji.json"), "\"decisions\": {",
		"\"governance\": {\n      \"indexes\": [\n        \"docs/context/policies.md\"\n      ]\n    },\n    \"decisions\": {", 1)
	wlPut(t, dir, "leji.json", before)
	wlPut(t, dir, "docs/context/policies.md", "# Policies\n\n```leji-index\n"+indexText+"```\n")
	wlPut(t, dir, "docs/policies/review.md", "---\nsummary: Review rules.\n---\n\n# Review\n\nTwo approvals.\n")
	return dir, before
}

func TestWireLayerAGovernanceTheLayerAlreadyMapsIsLeftAsCuratedAndTheMessageNamesTheArchiveOutsideTheLayer(t *testing.T) {
	t.Run("a governance index selecting another directory", func(t *testing.T) {
		dir, before := wlCurated(t, "- path: docs/policies/\n")
		wlWriteIndex(t, dir)
		policies := wlRead(t, dir, "docs/context/policies.md")
		wired := wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(before, "CLAUDE.md"), "categories are left as they were")
		wlEqual(t, wlRead(t, dir, "docs/context/policies.md"), policies, "policies.md")
		wlEqual(t, wlExists(dir, wlIndex), false, "a new index file")
		wlEqual(t, wlExists(dir, wlArchive), true, "the archive")
		wlEqual(t, wlStoredCategory(t, dir, wlArchive, "docs/context-index.json"), "", "the archive's category")
		wlEqual(t, EnteringAdopted(wired), strings.Join(append([]string{
			"Wired CLAUDE.md to redirect to docs/boot-profile.md.",
			"Listed CLAUDE.md in vendorAdapters in leji.json.",
			"",
			"Archived their previous content in docs/governance/; refine into the right categories.",
			"",
			wlOutside(wlArchive, "docs/governance/"),
		}, wlClosing...), "\n"), "the message")
	})
	t.Run("pin: an index entry naming the archive with a trailing slash", func(t *testing.T) {
		dir, before := wlCurated(t, "- path: "+wlArchive+"/\n")
		wired := wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(before, "CLAUDE.md"), "the manifest")
		if !strings.Contains(EnteringAdopted(wired), wlOutside(wlArchive, "docs/governance/")) {
			t.Fatalf("the outside line: %s", EnteringAdopted(wired))
		}
		if !wlHas(wired.Findings, "index-entry-not-markdown") {
			t.Fatalf("index-entry-not-markdown is returned: %v", wired.Findings)
		}
	})
	t.Run("pin: a dot-directory root whose governance index selects the repository root", func(t *testing.T) {
		dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
		if err := os.Rename(filepath.Join(dir, "docs"), filepath.Join(dir, ".context")); err != nil {
			t.Fatal(err)
		}
		for _, rel := range []string{"leji.json", "AGENTS.md", ".context/context/domain.md", ".context/context/system.md", ".context/context/decisions.md"} {
			wlPut(t, dir, rel, strings.ReplaceAll(wlRead(t, dir, rel), "docs/", ".context/"))
		}
		before := strings.Replace(wlRead(t, dir, "leji.json"), "\"decisions\": {",
			"\"governance\": {\n      \"indexes\": [\n        \".context/context/governance.md\"\n      ]\n    },\n    \"decisions\": {", 1)
		wlPut(t, dir, "leji.json", before)
		wlPut(t, dir, ".context/context/governance.md", "# Governance\n\n```leji-index\n- path: .\n```\n")
		wired := wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(before, "CLAUDE.md"), "the manifest")
		if !strings.Contains(EnteringAdopted(wired), wlOutside(".context/governance/imported-claude.md", ".context/governance/")) {
			t.Fatalf("the outside line: %s", EnteringAdopted(wired))
		}
	})
	t.Run("pin: a domain index selecting the archive directory", func(t *testing.T) {
		dir, before := wlCurated(t, "- path: docs/policies/\n")
		domain := "docs/context/domain.md"
		wlPut(t, dir, domain, strings.Replace(wlRead(t, dir, domain), "- path: docs/domain/", "- path: docs/", 1))
		wired := wlWire(t, dir)
		wlEqual(t, wlRead(t, dir, "leji.json"), wlWithList(before, "CLAUDE.md"), "the manifest")
		wlEqual(t, wlStoredCategory(t, dir, wlArchive, "docs/context-index.json"), "domain", "the archive's category")
		if strings.Contains(EnteringAdopted(wired), "outside the context layer") {
			t.Fatalf("no outside line: %s", EnteringAdopted(wired))
		}
	})
}

func TestWireLayerPinAdoptYesWireAdaptersInOneStepWritesVendorAdaptersLastInThePinnedBytes(t *testing.T) {
	dir := wlAdoptedInOneStep(t)
	text := wlRead(t, dir, "leji.json")
	claimedAt := wlLoad(t, dir).Conformance.ClaimedAt
	if !strings.HasSuffix(text, "  \"conformance\": {\n    \"claimedLevel\": \"core\",\n    \"claimedAt\": \""+claimedAt+"\"\n  },\n  \"vendorAdapters\": [\n    \"CLAUDE.md\"\n  ]\n}\n") {
		t.Fatalf("the tail: %s", text)
	}
	var members []string
	for _, m := range [][2]string{
		{"domain", "product"}, {"system", "engineering"}, {"practice", "work"}, {"governance", "guardrails"}, {"decisions", "decisions"},
	} {
		members = append(members, "    \""+m[0]+"\": {\n      \"indexes\": [\n        \"docs/context/"+m[1]+".md\"\n      ]\n    }")
	}
	if !strings.Contains(text, "  \"categories\": {\n"+strings.Join(members, ",\n")+"\n  },\n") {
		t.Fatalf("the categories: %s", text)
	}
}

func TestWireLayerPinAdoptWireAdaptersWithNothingToWireWritesNothingOnALayerFinishedInTwoStepsByAnEarlierRelease(t *testing.T) {
	dir := wlAdoptedInOneStep(t)
	// A manifest with no list and owners repeated, as earlier releases' second step wrote it.
	text := strings.Replace(wlRead(t, dir, "leji.json"), ",\n  \"vendorAdapters\": [\n    \"CLAUDE.md\"\n  ]", "", 1)
	text = strings.Replace(text, "  \"owners\": {", "  \"owners\": {\n    \"primary\": {\n      \"name\": \"Ada\"\n    }\n  },\n  \"owners\": {", 1)
	wlPut(t, dir, "leji.json", text)
	wired := wlWire(t, dir)
	wlEqual(t, len(wired.Written), 0, "written")
	wlEqual(t, wlRead(t, dir, "leji.json"), text, "the manifest")
	wlEqual(t, EnteringAdopted(wired), "Every vendor entrypoint already redirects to the boot profile; nothing to wire.", "the message")
}

func TestWireLayerPinAMemberRepeatedBelowTheRootAndCategoriesTheOneDroppedHoldingAnUnpairedSurrogateEscapeIsEditedAsTheManifestLoads(t *testing.T) {
	dir := wlAdoptedBeforeEntrypoint(t, "Always run tests.\n")
	text := strings.Replace(wlRead(t, dir, "leji.json"), "    \"primary\": {\n", "    \"primary\": {\n      \"name\": \"\\udc00\",\n", 1)
	wlPut(t, dir, "leji.json", text)
	wlLoad(t, dir)
	wlWire(t, dir)
	wlEqual(t, wlRead(t, dir, "CLAUDE.md"), wlRedirect, "CLAUDE.md")
}

// --- The redirect names the resuming section wherever its boot profile carries it ---
// Mirrors the block of the same name in packages/sdk/test/onboarding.test.ts, row for
// row; the init and adopt cases are in onboarding_test.go.

const (
	// rsFullPointer is the redirect to a boot profile that carries the resuming
	// section, byte for byte.
	rsFullPointer = "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n"
	// rsShortPointer is the redirect to a boot profile that does not: its first
	// sentence alone.
	rsShortPointer = "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository.\n"
	rsRewriteNote  = "update Leji's boot-profile redirect (nothing to migrate)"
	rsConvertNote  = "convert to a boot-profile redirect (content migrated first)"
	rsHeading      = "## Resuming from a summary"
)

var (
	rsBOM          = string(rune(0xfeff))
	rsNoBreakSpace = string(rune(0xa0))
)

// rsBootProfileWith is a boot profile of an existing layer, with middle between
// Loading and Posture.
func rsBootProfileWith(middle string) string {
	return "# Boot Profile\n\n## Identity\n\nA fixture layer.\n\n## Loading\n\n- `docs/system/invariants.md`\n\n" +
		middle + "## Posture\n\n- Never: guess.\n\n## Maintenance\n\nRecord decisions in `docs/decisions/`.\n"
}

var (
	rsBootWithSection    = rsBootProfileWith(rsHeading + "\n\nRead Posture again.\n\n")
	rsBootWithoutSection = rsBootProfileWith("")
)

// rsImported is the archives under docs/governance/.
func rsImported(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(dir, "docs", "governance"))
	if os.IsNotExist(err) {
		return []string{}
	}
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "imported-") {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out
}

// rsExistingLayer is an existing layer whose boot profile holds boot and whose one
// vendor entrypoint is CLAUDE.md.
func rsExistingLayer(t *testing.T, boot, claude string) string {
	t.Helper()
	dir := wlAdoptedBeforeEntrypoint(t, claude)
	if err := os.Remove(filepath.Join(dir, "AGENTS.md")); err != nil {
		t.Fatal(err)
	}
	wlPut(t, dir, "docs/boot-profile.md", boot)
	return dir
}

// rsPlanEntry is the plan's entry for rel, or the zero entry when it has none.
func rsPlanEntry(plan []writeplan.PlanEntry, rel string) writeplan.PlanEntry {
	for _, e := range plan {
		if e.Rel == rel {
			return e
		}
	}
	return writeplan.PlanEntry{}
}

// rsNone fails unless list is empty.
func rsNone(t *testing.T, list []string, what string) {
	t.Helper()
	if len(list) != 0 {
		t.Fatalf("%s: got %v, want none", what, list)
	}
}

// rsFindingKeys is the severity, rule and path of each finding validate reports,
// without and with the content lint.
func rsFindingKeys(t *testing.T, dir string) [][]string {
	t.Helper()
	var out [][]string
	for _, content := range []bool{false, true} {
		keys := []string{}
		for _, f := range validateLayer(t, dir, content).Findings {
			keys = append(keys, f.Severity+" "+f.Rule+" "+f.Path)
		}
		sort.Strings(keys)
		out = append(out, keys)
	}
	return out
}

func TestAdoptWireAdaptersOnAnExistingLayerWhoseBootProfileHasTheResumingSectionRewritesTheOneSentencePointerToTheFullOneWithNoArchive(t *testing.T) {
	dir := rsExistingLayer(t, rsBootWithSection, rsShortPointer)
	planned := wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: true})
	want := writeplan.PlanEntry{Rel: "CLAUDE.md", Status: writeplan.Overwrite, Note: rsRewriteNote}
	wlEqual(t, rsPlanEntry(planned.Plan, "CLAUDE.md"), want, "the dry run's plan entry")

	res := wlWire(t, dir)
	wlEqual(t, res.Wired, []string{"CLAUDE.md"}, "wired")
	rsNone(t, res.Migrated, "migrated")
	rsNone(t, rsImported(t, dir), "archives")
	wlEqual(t, wlRead(t, dir, "CLAUDE.md"), rsFullPointer, "CLAUDE.md")
	if errs := wlErrors(validateLayer(t, dir, false).Findings); len(errs) != 0 {
		t.Fatalf("validate errors: %v", errs)
	}
}

func TestAdoptWireAdaptersOnAnExistingLayerWhoseBootProfileLacksTheResumingSectionKeepsTheOneSentencePointerAndRewritesTheFullOneToItWithNoArchive(t *testing.T) {
	kept := rsExistingLayer(t, rsBootWithoutSection, rsShortPointer)
	left := wlWire(t, kept)
	rsNone(t, left.Wired, "wired")
	rsNone(t, left.Written, "written")
	wlEqual(t, wlRead(t, kept, "CLAUDE.md"), rsShortPointer, "the kept CLAUDE.md")

	dir := rsExistingLayer(t, rsBootWithoutSection, rsFullPointer)
	res := wlWire(t, dir)
	wlEqual(t, res.Wired, []string{"CLAUDE.md"}, "wired")
	rsNone(t, res.Migrated, "migrated")
	rsNone(t, rsImported(t, dir), "archives")
	wlEqual(t, wlRead(t, dir, "CLAUDE.md"), rsShortPointer, "CLAUDE.md")
	want := writeplan.PlanEntry{Rel: "CLAUDE.md", Status: writeplan.Overwrite, Note: rsRewriteNote}
	wlEqual(t, rsPlanEntry(res.Plan, "CLAUDE.md"), want, "the plan entry")
}

func TestAdoptWireAdaptersReadsTheResumingHeadingLineAsTheLineGrammarsReadALine(t *testing.T) {
	rows := []struct{ label, boot, want string }{
		{"the heading line", rsBootWithSection, rsFullPointer},
		{"a byte order mark, then the heading as the first line", rsBOM + rsHeading + "\n\nRead Posture again.\n", rsFullPointer},
		{"CRLF on every line", strings.ReplaceAll(rsBootWithSection, "\n", "\r\n"), rsFullPointer},
		{"a trailing space", rsBootProfileWith(rsHeading + " \n\n"), rsFullPointer},
		{"a trailing tab", rsBootProfileWith(rsHeading + "\t\n\n"), rsFullPointer},
		{"trailing spaces and tabs, then CRLF", rsBootProfileWith(rsHeading + " \t \r\n\n"), rsFullPointer},
		{"the heading line inside a fenced block", rsBootProfileWith("```text\n" + rsHeading + "\n```\n\n"), rsFullPointer},
		{"a byte that is not UTF-8 elsewhere in the file", rsBootWithSection + string([]byte{0xff, '\n'}), rsFullPointer},
		{"no such heading", rsBootWithoutSection, rsShortPointer},
		{"a byte order mark before the heading on a later line", rsBootProfileWith(rsBOM + rsHeading + "\n\n"), rsShortPointer},
		{"two byte order marks before the heading as the first line", rsBOM + rsBOM + rsHeading + "\n", rsShortPointer},
		{"an indent before the heading", rsBootProfileWith(" " + rsHeading + "\n\n"), rsShortPointer},
		{"a third-level heading", rsBootProfileWith("#" + rsHeading + "\n\n"), rsShortPointer},
		{"another case", rsBootProfileWith("## Resuming From A Summary\n\n"), rsShortPointer},
		{"more words after the title", rsBootProfileWith(rsHeading + " again\n\n"), rsShortPointer},
		{"a no-break space after the title", rsBootProfileWith(rsHeading + rsNoBreakSpace + "\n\n"), rsShortPointer},
		{"a CR alone after the title, which ends no line", rsBootProfileWith(rsHeading + "\rmore\n\n"), rsShortPointer},
		{"a space after the CR", rsBootProfileWith(rsHeading + "\r \n\n"), rsShortPointer},
	}
	for _, row := range rows {
		t.Run(row.label, func(t *testing.T) {
			dir := rsExistingLayer(t, row.boot, rsShortPointer)
			wlWire(t, dir)
			wlEqual(t, wlRead(t, dir, "CLAUDE.md"), row.want, "CLAUDE.md")
			rsNone(t, rsImported(t, dir), "archives")
		})
	}
}

func TestAdoptWireAdaptersABootProfileThatCannotBeReadCallsForTheOneSentencePointerAndTheFullOneIsRewrittenToItWithNoArchive(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "boot-profile.md")
	wlPut(t, filepath.Dir(outside), "boot-profile.md", rsBootWithSection)
	rows := []struct {
		label string
		make  func(p string) error
	}{
		{"nothing at the path", os.Remove},
		{"a directory at the path", func(p string) error {
			if err := os.Remove(p); err != nil {
				return err
			}
			return os.Mkdir(p, 0o755)
		}},
		{"a link to a boot profile outside the repository", func(p string) error {
			if err := os.Remove(p); err != nil {
				return err
			}
			return os.Symlink(outside, p)
		}},
	}
	for _, row := range rows {
		t.Run(row.label, func(t *testing.T) {
			dir := rsExistingLayer(t, rsBootWithSection, rsFullPointer)
			if err := row.make(filepath.Join(dir, "docs", "boot-profile.md")); err != nil {
				t.Fatal(err)
			}
			res := wlWire(t, dir)
			rsNone(t, res.Migrated, "migrated")
			rsNone(t, rsImported(t, dir), "archives")
			wlEqual(t, wlRead(t, dir, "CLAUDE.md"), rsShortPointer, "CLAUDE.md")
		})
	}
}
