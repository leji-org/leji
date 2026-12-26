package conformancetest

// Go equivalents of containment.test.ts: wherever an existence test and a
// containment test can disagree about a path, the containment answer wins. A link
// that leaves the root is reported as the escape, whatever stands at its target.
// Each case plants its link in a temp copy of the minimal layer, so no copy helper
// ever meets a symlink.

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"maps"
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

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/serve"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/status"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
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

// Leji publishes nothing it read from a file in its own private folder. Each case plants
// records there whose every field and file name holds one mark (`qq`), reaches them by a
// link or a path the layer itself writes (marked `ww`), and reads all that leji writes and
// serves: the first mark is nowhere, and the second stays.

const (
	privateFolder = ".leji/work/private"
	privateDate   = "1999-09-09"
	privateRecord = `---
id: qq-id
title: QQTITLE
status: accepted
date: ` + privateDate + `
summary: QQSUMMARY
tags: [QQTAG]
---

# QQHEADING

QQBODY
`
	privateLeftOut = "leji's private folder; its documents are left out"
	atDomain       = "warning index-entry-missing docs/context/domain.md: "
	atDecisions    = "warning index-entry-missing docs/context/decisions.md: "
	atManifest     = "warning index-entry-missing leji.json: decisionRecordsPath "
)

func privatePut(t *testing.T, dir, rel, text string) {
	t.Helper()
	at := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(at, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func privateRead(t *testing.T, dir, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// privateListing writes one category index file of the layer, listing entries.
func privateListing(t *testing.T, dir, category string, entries ...string) {
	t.Helper()
	privatePut(t, dir, "docs/context/"+category+".md",
		"# The "+category+" context\n\n```leji-index\n- path: "+strings.Join(entries, "\n- path: ")+"\n```\n")
}

// privateLayer is the minimal layer with two marked records in leji's private folder.
func privateLayer(t *testing.T) string {
	t.Helper()
	dir := containmentLayer(t)
	privatePut(t, dir, privateFolder+"/0002-qqname.md", privateRecord)
	privatePut(t, dir, privateFolder+"/qqsub/0003-qqdeep.md", privateRecord)
	return dir
}

// privateRun is what one run of the command prints, on both streams.
func privateRun(t *testing.T, dir string, want int, args ...string) string {
	t.Helper()
	var code int
	var out string
	errText := captureStderr(t, func() { code, out = runCLI(t, append(args, "--root", dir)) })
	if code != want {
		t.Fatalf("leji %s: exit %d, want %d\n%s", strings.Join(args, " "), code, want, errText)
	}
	return out + errText
}

func privateManifest(t *testing.T, dir string) *manifest.Manifest {
	t.Helper()
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the layer's manifest does not load")
	}
	return m
}

// privateFiles is every file below rel but the viewer's own assets, as its name and its
// text.
func privateFiles(t *testing.T, dir, rel string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(dir, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		below := rel + "/" + e.Name()
		if e.IsDir() && e.Name() != "assets" {
			out = append(out, privateFiles(t, dir, below)...)
		} else if e.Type().IsRegular() {
			out = append(out, below+"\n"+privateRead(t, dir, below))
		}
	}
	return out
}

// privatePublished is what `leji index`, `leji viewer`, `leji export` and a running
// viewer publish, and what the three commands print.
func privatePublished(t *testing.T, dir string) []string {
	t.Helper()
	out := []string{
		"printed by index\n" + privateRun(t, dir, 0, "index"),
		"printed by viewer\n" + privateRun(t, dir, 0, "viewer"),
		"printed by export\n" + privateRun(t, dir, 0, "export", "--out", "site"),
	}
	out = append(out, "docs/context-index.json\n"+privateRead(t, dir, "docs/context-index.json"))
	out = append(out, privateFiles(t, dir, ".leji/viewer")...)
	out = append(out, privateFiles(t, dir, "site")...)
	ln, srv, err := serve.Serve(dir, 0, "docs/", nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	defer func() { _ = srv.Close() }()
	for _, page := range []string{"_sidebar.md", "_decisions.md", "_routes.json", "context-index.json", "_manifest.md"} {
		res, err := http.Get("http://" + ln.Addr().String() + "/content/" + page)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if err != nil || res.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %d, %v", page, res.StatusCode, err)
		}
		out = append(out, "served "+page+"\n"+string(body))
	}
	return out
}

func privateMarked(t *testing.T, texts []string) {
	t.Helper()
	for _, text := range texts {
		if strings.Contains(strings.ToLower(text), "qq") || strings.Contains(text, privateDate) {
			t.Errorf("published from the private folder:\n%s", text)
		}
	}
}

func privateIndex(t *testing.T, dir string) indexgen.Result {
	t.Helper()
	res, err := indexgen.GenerateIndex(dir, privateManifest(t, dir))
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func privateFindings(t *testing.T, dir string, want ...string) {
	t.Helper()
	var got []string
	for _, f := range privateIndex(t, dir).Findings {
		if strings.HasPrefix(f.Rule, "index-entry-") {
			got = append(got, string(f.Severity)+" "+f.Rule+" "+f.Path+": "+f.Message)
		}
	}
	if !slices.Equal(got, want) {
		t.Errorf("findings:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestPrivateFolderNothingIsPublished(t *testing.T) {
	cases := []struct {
		name   string
		plant  func(t *testing.T, dir string)
		warned []string
		stays  string
	}{
		{
			name:   "the decisions folder linked there",
			plant:  func(t *testing.T, dir string) { containmentLink(t, dir, "docs/decisions", "../.leji/work/private") },
			warned: []string{atDecisions + `entry "docs/decisions/" leads into ` + privateLeftOut},
		},
		{
			name: "an entry that names one linked file",
			plant: func(t *testing.T, dir string) {
				containmentLink(t, dir, "docs/decisions/0002-ww.md", "../../.leji/work/private/0002-qqname.md")
				privateListing(t, dir, "decisions", "docs/decisions/", "docs/decisions/0002-ww.md")
			},
			warned: []string{atDecisions + `entry "docs/decisions/0002-ww.md" leads into ` + privateLeftOut},
		},
		{
			name: "an entry of another category that names a linked folder",
			plant: func(t *testing.T, dir string) {
				containmentLink(t, dir, "docs/ww-notes", "../.leji/work/private")
				privateListing(t, dir, "domain", "docs/domain/", "docs/ww-notes/")
			},
			warned: []string{atDomain + `entry "docs/ww-notes/" leads into ` + privateLeftOut},
		},
		{
			name: "an entry that names the private folder itself",
			plant: func(t *testing.T, dir string) {
				privateListing(t, dir, "domain", "docs/domain/", ".leji/work/private/")
			},
			warned: []string{atDomain + `entry ".leji/work/private/" leads into ` + privateLeftOut},
		},
		{
			name: "a decision records path that names a private folder",
			plant: func(t *testing.T, dir string) {
				containmentSetManifest(t, dir, func(m map[string]any) {
					m["machine"] = map[string]any{"decisionRecordsPath": ".leji/work/private/"}
				})
			},
			warned: []string{atManifest + `".leji/work/private/" leads into ` + privateLeftOut},
		},
		{
			name: "a decision records path that is a link there",
			plant: func(t *testing.T, dir string) {
				containmentLink(t, dir, "docs/ww-records", "../.leji/work/private")
				containmentSetManifest(t, dir, func(m map[string]any) {
					m["machine"] = map[string]any{"decisionRecordsPath": "docs/ww-records"}
				})
			},
			warned: []string{atManifest + `"docs/ww-records" leads into ` + privateLeftOut},
		},
		{
			name: "a pinned page",
			plant: func(t *testing.T, dir string) {
				containmentLink(t, dir, "docs/ww-pinned.md", "../.leji/work/private/0002-qqname.md")
				containmentSetManifest(t, dir, func(m map[string]any) {
					m["viewer"] = map[string]any{"pins": []any{"docs/ww-pinned.md"}}
				})
			},
			stays: "[Ww Pinned](",
		},
		{
			name: "a category index file",
			plant: func(t *testing.T, dir string) {
				privatePut(t, dir, privateFolder+"/domain.md", "# QQINDEX\n\n```leji-index\n- path: docs/domain/\n```\n")
				containmentLink(t, dir, "docs/context/ww-domain.md", "../../.leji/work/private/domain.md")
				containmentSetManifest(t, dir, func(m map[string]any) {
					m["categories"].(map[string]any)["domain"] = map[string]any{"indexes": []any{"docs/context/ww-domain.md"}}
				})
			},
			stays: "ww domain",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir := privateLayer(t)
			c.plant(t, dir)
			texts := privatePublished(t, dir)
			privateMarked(t, texts)
			privateFindings(t, dir, c.warned...)
			if c.stays == "" {
				return
			}
			for _, name := range []string{".leji/viewer/_sidebar.md", "site/content/_sidebar.md", "served _sidebar.md"} {
				if !slices.ContainsFunc(texts, func(s string) bool {
					return strings.HasPrefix(s, name+"\n") && strings.Contains(s, c.stays)
				}) {
					t.Errorf("%s does not label the page by its file name", name)
				}
			}
		})
	}
}

func TestPrivateFolderTheWarningsKeepTheirOrderBesideTheOtherFindings(t *testing.T) {
	dir := privateLayer(t)
	containmentLink(t, dir, "docs/decisions", "../.leji/work/private")
	containmentLink(t, dir, "docs/ww-one.md", "../.leji/work/private/0002-qqname.md")
	containmentLink(t, dir, "docs/ww-gone.md", "../.leji/work/private/never.md")
	privateListing(t, dir, "domain", "docs/ww-one.md", "docs/domain/")
	privateListing(t, dir, "decisions", "docs/nothing.md", "docs/decisions/", "docs/ww-gone.md")
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["machine"] = map[string]any{"decisionRecordsPath": "docs/decisions/"}
	})
	const missing = "error index-entry-missing docs/context/decisions.md: "
	privateFindings(t, dir,
		atDomain+`entry "docs/ww-one.md" leads into `+privateLeftOut,
		missing+`entry "docs/nothing.md" does not exist`,
		atDecisions+`entry "docs/decisions/" leads into `+privateLeftOut,
		missing+`entry "docs/ww-gone.md" does not exist`,
		atManifest+`"docs/decisions/" leads into `+privateLeftOut,
	)
}

func TestPrivateFolderAContextRootLinkedThereGivesNoFileName(t *testing.T) {
	dir := privateLayer(t)
	for _, text := range privateFiles(t, dir, "docs") {
		name, body, _ := strings.Cut(text, "\n")
		privatePut(t, dir, privateFolder+strings.TrimPrefix(name, "docs"), body)
	}
	containmentLink(t, dir, "docs", privateFolder)
	m := privateManifest(t, dir)
	var fs []findings.Finding
	sidebar, _ := viewer.AssembleSidebar(dir, m, nil, &fs)
	privateMarked(t, []string{sidebar})
	report, err := status.StatusReport(dir, m)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Unindexed) != 0 {
		t.Errorf("unindexed: %v", report.Unindexed)
	}
}

// privateStored is the stored index as its members, for a case that edits its entries.
func privateStored(t *testing.T, dir string) (map[string]any, []any) {
	t.Helper()
	var index map[string]any
	if err := json.Unmarshal([]byte(privateRead(t, dir, "docs/context-index.json")), &index); err != nil {
		t.Fatal(err)
	}
	return index, index["entries"].([]any)
}

func privateStore(t *testing.T, dir, rel string, index map[string]any, entries []any) {
	t.Helper()
	index["entries"] = entries
	b, err := json.Marshal(index)
	if err != nil {
		t.Fatal(err)
	}
	privatePut(t, dir, rel, string(b))
}

func TestPrivateFolderExportStopsAtAStoredIndexThatListsItsDocuments(t *testing.T) {
	dir := privateLayer(t)
	privateRun(t, dir, 0, "index")
	privateRun(t, dir, 0, "export", "--out", "site")
	containmentLink(t, dir, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
	index, entries := privateStored(t, dir)
	entry := maps.Clone(entries[0].(map[string]any))
	entry["id"], entry["path"], entry["title"] = "qq-id", "docs/ww.md", "QQTITLE"
	entries = append(entries, entry)
	privateStore(t, dir, "docs/context-index.json", index, entries)
	before := privateFiles(t, dir, "site")

	refusal := privateRun(t, dir, 2, "export", "--out", "site")
	if want := "docs/context-index.json lists documents in leji's private folder; run leji index, then export again"; !strings.Contains(refusal, want) {
		t.Errorf("printed: %s", refusal)
	}
	if !slices.Equal(privateFiles(t, dir, "site"), before) {
		t.Error("the stopped export changed its target")
	}

	privateRun(t, dir, 0, "index")
	privateRun(t, dir, 0, "export", "--out", "site")
	privateMarked(t, privateFiles(t, dir, "site"))

	// Another spelling of the same index is the same index.
	privateStore(t, dir, "docs/context-index.json", index, entries)
	spelled := []string{"docs/./context-index.json", "docs//context-index.json", "docs/context-index.json/"}
	if _, err := os.Stat(filepath.Join(dir, "docs", "CONTEXT-INDEX.json")); err == nil {
		spelled = append(spelled, "docs/CONTEXT-INDEX.json")
	}
	for _, indexPath := range spelled {
		containmentSetManifest(t, dir, func(m map[string]any) { m["machine"] = map[string]any{"indexPath": indexPath} })
		privateRun(t, dir, 2, "export", "--out", "site")
	}

	// An index that the export does not carry is not asked.
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["machine"] = map[string]any{"indexPath": "context-index.json"}
	})
	if err := os.Remove(filepath.Join(dir, "docs", "context-index.json")); err != nil {
		t.Fatal(err)
	}
	privateStore(t, dir, "context-index.json", index, entries)
	privateRun(t, dir, 0, "export", "--out", "site")
	privateMarked(t, privateFiles(t, dir, "site"))
}

const (
	privateStoredAt = "docs/ww-notes/qq-page.md"
	privateMovedTo  = "docs/domain/page-moved.md"
)

var (
	privateHanded        = [2]string{"qq-stored", "QQ stored summary."}
	privateNothingHanded = [2]string{"page-moved", ""}
)

// privateMovedPage is the id and the summary `leji index` gives a page at a new path, when the
// stored index holds an entry at storedAt for the same content, or for another when moved is
// false. docs/ww-notes leads into the private folder, and plant makes what stands there now.
// Unless the entry is handed on, nothing the three commands print may hold its mark, and the
// export stops until the index is written again and never carries the mark. The runs are given
// a time, since one that opened a FIFO would never end.
func privateMovedPage(t *testing.T, storedAt string, moved bool, plant func(dir string)) [2]string {
	t.Helper()
	const same = "# Same\n\nThe same content.\n"
	dir := containmentLayer(t)
	if err := os.MkdirAll(filepath.Join(dir, filepath.FromSlash(privateFolder)), 0o755); err != nil {
		t.Fatal(err)
	}
	containmentLink(t, dir, "docs/ww-notes", "../.leji/work/private")
	privatePut(t, dir, privateMovedTo, same)
	privateRun(t, dir, 0, "index")
	index, entries := privateStored(t, dir)
	at := slices.IndexFunc(entries, func(e any) bool { return e.(map[string]any)["path"] == privateMovedTo })
	entry := entries[at].(map[string]any)
	if entry["contentHash"] != fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(same)))[:len("sha256:")+16] {
		t.Fatalf("the stored hash is %v", entry["contentHash"])
	}
	entry["id"], entry["path"], entry["title"], entry["summary"] = privateHanded[0], storedAt, "QQTITLE", privateHanded[1]
	if !moved {
		entry["contentHash"] = "sha256:0000000000000000"
	}
	privateStore(t, dir, "docs/context-index.json", index, entries)
	plant(dir)
	type run struct {
		code    int
		printed string
	}
	done := make(chan []run, 1)
	go func() {
		var runs []run
		// The index is written last, so each of the others meets the stored entry too.
		for _, args := range [][]string{{"viewer"}, {"export", "--out", "site"}, {"index", "--json"}, {"index"}} {
			var code int
			var out string
			errText := captureStderr(t, func() { code, out = runCLI(t, append(args, "--root", dir)) })
			if code != 0 && args[0] != "export" {
				t.Errorf("leji %s: exit %d\n%s", args[0], code, errText)
			}
			runs = append(runs, run{code, args[0] + " printed\n" + out + errText})
		}
		done <- runs
	}()
	var runs []run
	select {
	case runs = <-done:
	case <-time.After(60 * time.Second):
		t.Fatal("a run did not end")
	}
	_, entries = privateStored(t, dir)
	for _, e := range entries {
		page := e.(map[string]any)
		if page["path"] != privateMovedTo {
			continue
		}
		id, _ := page["id"].(string)
		summary, _ := page["summary"].(string)
		if id != privateHanded[0] {
			if _, err := os.Stat(filepath.Join(dir, "site")); err == nil {
				privateMarked(t, privateFiles(t, dir, "site"))
			}
			if runs[1].code != 2 {
				t.Errorf("the export before the index: exit %d\n%s", runs[1].code, runs[1].printed)
			}
			for _, r := range runs {
				privateMarked(t, []string{r.printed})
			}
			privateMarked(t, []string{privateRun(t, dir, 0, "export", "--out", "site")})
			exported := privateFiles(t, dir, "site")
			if len(exported) == 0 {
				t.Error("nothing was exported")
			}
			privateMarked(t, exported)
		} else {
			if runs[1].code != 0 {
				t.Errorf("the export before the index: exit %d\n%s", runs[1].code, runs[1].printed)
			}
			if privateRead(t, dir, "site/content/domain/page-moved.md") != same {
				t.Error("the export does not hold the page")
			}
		}
		return [2]string{id, summary}
	}
	t.Fatal("the page is not in the index")
	return [2]string{}
}

func TestPrivateFolderAStoredEntryWhosePathLeadsThereHandsNothingToAnyPage(t *testing.T) {
	for name, text := range map[string]string{
		"the same content stands there": "# Same\n\nThe same content.\n",
		"another content stands there":  "# Another\n",
		"nothing stands there":          "",
		"no page holds its content":     "",
	} {
		moved := name != "no page holds its content"
		page := privateMovedPage(t, privateStoredAt, moved, func(dir string) {
			if text != "" {
				privatePut(t, dir, privateFolder+"/qq-page.md", text)
			}
		})
		if page != privateNothingHanded {
			t.Errorf("%s: the page got %q", name, page)
		}
	}
}

func TestPrivateFolderWhatStandsAtThePathOfAStoredEntryThereIsNeverOpened(t *testing.T) {
	mkfifo, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("no mkfifo here")
	}
	fifo := func(at string) string {
		if out, err := exec.Command(mkfifo, at).CombinedOutput(); err != nil {
			t.Fatalf("mkfifo: %v %s", err, out)
		}
		return at
	}
	leaves := func(dir string) {
		containmentLink(t, dir, privateFolder+"/qq-page.md", fifo(filepath.Join(t.TempDir(), "page.md")))
	}
	cases := []struct {
		name, storedAt string
		plant          func(dir string)
		want           [2]string
	}{
		{"a FIFO", privateStoredAt, func(dir string) {
			fifo(filepath.Join(dir, filepath.FromSlash(privateFolder), "qq-page.md"))
		}, privateNothingHanded},
		{"a link that leaves the repository", privateStoredAt, leaves, privateNothingHanded},
		{"a link that leaves the repository, named directly", privateFolder + "/qq-page.md", leaves, privateNothingHanded},
		{"a link that leaves the repository, reached by a link to it", "docs/ww-one.md", func(dir string) {
			leaves(dir)
			containmentLink(t, dir, "docs/ww-one.md", "../.leji/work/private/qq-page.md")
		}, privateNothingHanded},
		{"a stored path that leaves the repository by no private place hands on as before", "docs/ww-out.md", func(dir string) {
			containmentLink(t, dir, "docs/ww-out.md", fifo(filepath.Join(t.TempDir(), "page.md")))
		}, privateHanded},
	}
	for _, c := range cases {
		if got := privateMovedPage(t, c.storedAt, true, c.plant); got != c.want {
			t.Errorf("%s: the page got %q, want %q", c.name, got, c.want)
		}
	}
}

func TestPrivateFolderAStoredEntryCountsAsPrivateWhereverTheWalkGoesOnFromThere(t *testing.T) {
	for name, plant := range map[string]func(dir string){
		"a link out of the repository": func(dir string) {
			containmentLink(t, dir, "docs/ww-next.md", filepath.Join(t.TempDir(), "x.md"))
		},
		"a loop":                       func(dir string) { containmentLink(t, dir, "docs/ww-next.md", "ww-next.md") },
		"nothing":                      func(string) {},
		"a document of the repository": func(dir string) { privatePut(t, dir, "docs/ww-next.md", "# Next\n") },
	} {
		for _, storedAt := range []string{privateStoredAt, "docs/ww-one.md"} {
			page := privateMovedPage(t, storedAt, true, func(dir string) {
				// The private document has become a link to an ordinary path of the repository.
				containmentLink(t, dir, privateFolder+"/qq-page.md", "../../../docs/ww-next.md")
				plant(dir)
				containmentLink(t, dir, "docs/ww-one.md", "../.leji/work/private/qq-page.md")
			})
			if page != privateNothingHanded {
				t.Errorf("%s, from %s: the page got %q", name, storedAt, page)
			}
		}
	}
	// The generated viewer is not private, and a path through it hands on as before.
	page := privateMovedPage(t, "docs/ww-viewer.md", true, func(dir string) {
		containmentLink(t, dir, "docs/ww-viewer.md", "../.leji/viewer/gone.md")
	})
	if page != privateHanded {
		t.Errorf("a path through the viewer: the page got %q", page)
	}
}

func TestPrivateFolderAStoredEntryThereHandsNothingOnWhenItsPathCannotBeRead(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the case is a permission bit")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed folder can still be entered")
	}
	closed := func(at string) {
		if err := os.Chmod(at, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(at, 0o755) })
	}
	page := privateMovedPage(t, privateStoredAt, true, func(dir string) {
		closed(filepath.Join(dir, filepath.FromSlash(privateFolder)))
	})
	if page != privateNothingHanded {
		t.Errorf("the private folder: the page got %q", page)
	}
	page = privateMovedPage(t, privateStoredAt, true, func(dir string) {
		containmentLink(t, dir, privateFolder+"/qq-page.md", "../../../shared/page.md")
		privatePut(t, dir, "shared/page.md", "# Shared\n")
		closed(filepath.Join(dir, "shared"))
	})
	if page != privateNothingHanded {
		t.Errorf("an ordinary folder it leads on to: the page got %q", page)
	}
	page = privateMovedPage(t, "shared/ww.md", true, func(dir string) {
		privatePut(t, dir, "shared/page.md", "# Shared\n")
		containmentLink(t, dir, "shared/ww.md", "../.leji/work/private/qq-page.md")
		closed(filepath.Join(dir, "shared"))
	})
	if page != privateNothingHanded {
		t.Errorf("a folder that hides where it leads: the page got %q", page)
	}
}

// privateDamaged are shapes of a stored index that hold no entry with a path.
var privateDamaged = []string{
	`""`, `"qq"`, `{}`, `null`, `7`, `[]`, `[null]`, `["docs/ww.md"]`, `[["docs/ww.md"]]`, `[{"path":7}]`,
}

func TestPrivateFolderADamagedStoredIndexListsNothing(t *testing.T) {
	dir := privateLayer(t)
	m := privateManifest(t, dir)
	containmentLink(t, dir, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
	lists := func(entries string) bool {
		privatePut(t, dir, "docs/context-index.json", `{"entries":`+entries+`}`)
		listed, err := indexgen.StoredIndexListsPrivate(dir, manifest.EffectiveIndexPath(m), m)
		if err != nil {
			t.Fatal(err)
		}
		return listed != fsx.StoredElsewhere
	}
	for _, entries := range privateDamaged {
		if lists(entries) {
			t.Errorf("%s lists a private document", entries)
		}
	}
	if !lists(`[null,"x",{"path":"docs/ww.md"}]`) {
		t.Error("a good entry beside a bad one does not count")
	}
	// A private place whose document has since become a link to another path.
	for name, target := range map[string]string{
		"out": filepath.Join(t.TempDir(), "out.md"), "loop": "../../../docs/ww-loop.md", "own": "../../../docs/domain/overview.md",
	} {
		containmentLink(t, dir, privateFolder+"/"+name+".md", target)
		containmentLink(t, dir, "docs/ww-"+name+".md", "../.leji/work/private/"+name+".md")
	}
	// A folder link, for a spelling no file can have below the private folder.
	containmentLink(t, dir, "docs/ww-notes", "../.leji/work/private")
	// beside is an index with value beside a good entry.
	beside := func(value string) string { return "[" + value + `,{"path":"docs/ww.md"}]` }
	for _, c := range []struct {
		name, entries string
		want          bool
	}{
		{"a private place that is a link out of the repository", `[{"path":"docs/ww-out.md"}]`, true},
		{"a private place that is a loop", `[{"path":"docs/ww-loop.md"}]`, true},
		{"a private place that is a link to a document, at a path the layer does not index", `[{"path":"docs/ww-own.md"}]`, true},
		{"a NUL below the private folder", `[{"path":"docs/ww-notes/\u0000.md"}]`, true},
		{"a lone surrogate below the private folder", `[{"path":"docs/ww-notes/\ud800.md"}]`, true},
		{"a number out of range", beside("1e999"), true},
		{"a negative number out of range", beside("-1e999"), true},
		{"a long integer", beside(strings.Repeat("9", 5000)), true},
		{"a deep value", beside(strings.Repeat("[", 20_000) + strings.Repeat("]", 20_000)), true},
		{"NaN", beside("NaN"), false},
		{"Infinity", beside("Infinity"), false},
		{"minus Infinity", beside("-Infinity"), false},
		{"a leading zero", beside("01"), false},
		{"the last of two members counts", `[{"path":"docs/ww.md","path":"docs/x.md"}]`, false},
	} {
		if got := lists(c.entries); got != c.want {
			t.Errorf("%s: lists a private document: %v, want %v", c.name, got, c.want)
		}
	}
	if indexgen.IndexBytesListPrivate(dir, []byte(`{"entries":[{"path":"docs/ww.md"}]} x`), func() *manifest.Manifest { return m }) != fsx.StoredElsewhere {
		t.Error("a text after the index is no JSON")
	}
	domainListing := privateRead(t, dir, "docs/context/domain.md")
	privateListing(t, dir, "domain", "docs/domain/", "docs/ww-own.md")
	if lists(`[{"path":"docs/ww-own.md"}]`) {
		t.Error("a path the layer indexes counts as private")
	}
	if !lists(`[{"path":"docs/ww-own.md"},{"path":"docs/ww-out.md"}]`) {
		t.Error("a path the layer indexes hides another one")
	}
	privateRun(t, dir, 0, "index")
	if !strings.Contains(privateRead(t, dir, "docs/context-index.json"), "docs/ww-own.md") {
		t.Error("the layer does not index the document")
	}
	privateRun(t, dir, 0, "export", "--out", "site")
	privatePut(t, dir, "docs/context/domain.md", domainListing)
	if !lists("[{\"title\":\"\xff\",\"path\":\"docs/ww.md\"}]") {
		t.Error("a byte that is no UTF-8 hides a private document")
	}
	privatePut(t, dir, "docs/context-index.json", `{"entries":""}`)
	privateRun(t, dir, 0, "export", "--out", "site")
}

func TestPrivateFolderTheServerGivesNoStoredIndexThatListsItsDocuments(t *testing.T) {
	dir := privateLayer(t)
	containmentLink(t, dir, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
	privateRun(t, dir, 0, "index")
	clean := privateRead(t, dir, "docs/context-index.json")
	index, entries := privateStored(t, dir)
	entry := maps.Clone(entries[0].(map[string]any))
	entry["id"], entry["path"], entry["title"] = "qq-id", "docs/ww.md", "QQTITLE"
	privateStore(t, dir, "docs/context-index.json", index, append(entries, entry))
	listed := privateRead(t, dir, "docs/context-index.json")
	manifestText := privateRead(t, dir, "leji.json")
	address := ""
	start := func() {
		ln, srv, err := serve.Serve(dir, 0, "docs/", nil)
		if err != nil {
			t.Fatal(err)
		}
		go func() { _ = srv.Serve(ln) }()
		t.Cleanup(func() { _ = srv.Close() })
		address = ln.Addr().String()
	}
	start()
	// get is what the server started last answers.
	get := func(page string) string {
		res, err := http.Get("http://" + address + "/content/" + page)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Body.Close() }()
		body, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%d %s", res.StatusCode, body)
	}
	check := func(what, page, want string) {
		t.Helper()
		if got := get(page); got != want {
			t.Errorf("%s: got %s\nwant %s", what, got, want)
		}
	}
	missing := get("never.json")
	if missing != "404 not found" {
		t.Fatalf("a file that is not there: %s", missing)
	}
	live := get("context-index.json")
	if !strings.HasPrefix(live, "200 ") {
		t.Errorf("the live index: %s", live)
	}
	privateMarked(t, []string{live})

	// No live index: a listed document is gone, then the manifest cannot be read.
	privateListing(t, dir, "domain", "docs/domain/", "docs/nothing.md")
	check("no live index", "context-index.json", missing)
	for _, entries := range append(slices.Clone(privateDamaged), `[{"path":"docs/domain/overview.md"}]`) {
		text := `{"entries":` + entries + `}`
		privatePut(t, dir, "docs/context-index.json", text)
		check("any other stored index is sent as it stands", "context-index.json", "200 "+text)
	}
	privatePut(t, dir, "docs/context-index.json", clean)
	check("a clean stored index", "context-index.json", "200 "+clean)

	privatePut(t, dir, "docs/context-index.json", listed)
	privatePut(t, dir, "leji.json", "{")
	check("the route is the one last known", "context-index.json", missing)
	privatePut(t, dir, "docs/context-index.json", clean)
	check("a clean stored index at that route", "context-index.json", "200 "+clean)
	privatePut(t, dir, "leji.json", manifestText)

	// The file decides it, whatever spelling the request and the manifest use.
	declare := func(indexPath string) {
		containmentSetManifest(t, dir, func(m map[string]any) {
			m["machine"] = map[string]any{"indexPath": indexPath}
		})
	}
	remove := func(rel string) {
		if err := os.Remove(filepath.Join(dir, filepath.FromSlash(rel))); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
	}
	privatePut(t, dir, "docs/context-index.json", listed)
	privatePut(t, dir, "docs/ww-copy.json", listed)
	containmentLink(t, dir, "docs/ww-link.json", "context-index.json")
	overview, noOverview := os.ReadFile(filepath.Join(dir, "docs", "overview.md"))
	remove("docs/overview.md")
	containmentLink(t, dir, "docs/overview.md", "context-index.json")
	asked := []string{"context-index.json", "/context-index.json", "ww-link.json", "overview.md"}
	declared := []string{
		"docs/context-index.json", "docs/./context-index.json", "docs//context-index.json", "docs/context-index.json/",
	}
	if _, err := os.Stat(filepath.Join(dir, "docs", "CONTEXT-INDEX.json")); err == nil {
		asked, declared = append(asked, "CONTEXT-INDEX.json"), append(declared, "docs/CONTEXT-INDEX.json")
	}
	for _, indexPath := range declared {
		declare(indexPath)
		for _, page := range asked {
			check(page+" for "+indexPath, page, missing)
		}
	}
	check("a copy is a file of its own", "ww-copy.json", "200 "+listed)
	declare("docs/context-index.json")
	if err := os.Link(filepath.Join(dir, "docs", "context-index.json"), filepath.Join(dir, "docs", "ww-hard.json")); err != nil {
		t.Fatal(err)
	}
	check("a second name of the file", "ww-hard.json", missing)
	remove("docs/ww-hard.json")
	// Another file is withheld only when the declared index cannot be looked up.
	containmentLink(t, dir, "docs/ww-loop.json", "ww-loop.json")
	for _, rel := range []string{"ww-loop.json", "ww-none.json", "ww-none/x.json", "ww-copy.json/x.json"} {
		declare("docs/" + rel)
		check(rel+" is not that file", "ww-copy.json", "200 "+listed)
	}
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		privatePut(t, dir, "docs/ww-shut/index.json", listed)
		declare("docs/ww-shut/index.json")
		shut := filepath.Join(dir, "docs", "ww-shut")
		if err := os.Chmod(shut, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(shut, 0o755) })
		check("an index that cannot be looked up", "ww-copy.json", missing)
		if err := os.Chmod(shut, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	remove("docs/ww-loop.json")
	remove("docs/overview.md")
	if noOverview == nil {
		privatePut(t, dir, "docs/overview.md", string(overview))
	}
	// The live index is given at the cleaned route.
	domainListing := privateRead(t, dir, "docs/context/domain.md")
	privateListing(t, dir, "domain", "docs/domain/")
	for _, indexPath := range []string{"docs/./context-index.json", "docs/context-index.json/"} {
		declare(indexPath)
		live = get("context-index.json")
		if !strings.HasPrefix(live, "200 ") {
			t.Errorf("the live index at the cleaned route for %s: %s", indexPath, live)
		}
		privateMarked(t, []string{live})
	}
	privatePut(t, dir, "docs/context/domain.md", domainListing)

	// An index the manifest names elsewhere has its own route, and a link to it is followed.
	privatePut(t, dir, "docs/other/kept.json", listed)
	containmentLink(t, dir, "docs/ww-index.json", "other/kept.json")
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["machine"] = map[string]any{"indexPath": "docs/ww-index.json"}
	})
	check("an index named elsewhere", "ww-index.json", missing)
	start()
	privatePut(t, dir, "leji.json", "{")
	check("the route named elsewhere, known from the start", "ww-index.json", missing)
}

func TestPrivateFolderTheServerWithholdsAListedIndexWhenTheLayerCannotBeRead(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the case is a permission bit")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed file can still be opened")
	}
	dir := privateLayer(t)
	// A path the layer indexes, which passes through the private folder to an ordinary document.
	privatePut(t, dir, "shared/page.md", "# Shared\n")
	containmentLink(t, dir, privateFolder+"/own.md", "../../../shared/page.md")
	containmentLink(t, dir, "docs/ww-own.md", "../.leji/work/private/own.md")
	privateListing(t, dir, "domain", "docs/domain/", "docs/ww-own.md")
	privateRun(t, dir, 0, "index")
	index, entries := privateStored(t, dir)
	privateEntry(t, entries, "docs/ww-own.md")["summary"] = privateHanded[1]
	privateStore(t, dir, "docs/context-index.json", index, entries)
	if err := os.Remove(filepath.Join(dir, "docs", "overview.md")); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	containmentLink(t, dir, "docs/overview.md", "context-index.json")
	containmentLink(t, dir, "docs/ww-link.json", "context-index.json")
	privatePut(t, dir, "docs/ww-plain.txt", "plain")
	get := privateServed(t, dir)
	for _, rel := range []string{
		"leji.json", "docs/context/domain.md", "docs/context-index.json", "docs/domain/overview.md",
		"shared/page.md", "shared", privateFolder,
	} {
		// The server keeps a live index, and closing the file is all that happens to it.
		if got := get("context-index.json"); !strings.HasPrefix(got, "200 ") || !strings.Contains(got, privateHanded[1]) {
			t.Fatalf("before %s closes: %s", rel, got)
		}
		at := filepath.Join(dir, filepath.FromSlash(rel))
		info, err := os.Stat(at)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(at, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(at, info.Mode()) })
		for _, c := range [][2]string{
			{"context-index.json", "404 not found"},
			{"ww-link.json", "404 not found"},
			{"overview.md", "404 not found"},
			{"ww-plain.txt", "200 plain"},
		} {
			if got := get(c[0]); got != c[1] {
				t.Errorf("%s closed, %s: got %s", rel, c[0], got)
			}
		}
		if err := os.Chmod(at, info.Mode()); err != nil {
			t.Fatal(err)
		}
	}
}

// privateServed starts a viewer, and is what it answers for a page under the content root.
func privateServed(t *testing.T, dir string) func(page string) string {
	t.Helper()
	ln, srv, err := serve.Serve(dir, 0, "docs/", nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return func(page string) string {
		t.Helper()
		res, err := http.Get("http://" + ln.Addr().String() + "/content/" + page)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Body.Close() }()
		body, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%d %s", res.StatusCode, body)
	}
}

// privateEntry is the entry of a stored index at rel.
func privateEntry(t *testing.T, entries []any, rel string) map[string]any {
	t.Helper()
	for _, e := range entries {
		if entry := e.(map[string]any); entry["path"] == rel {
			return entry
		}
	}
	t.Fatalf("no entry at %s", rel)
	return nil
}

func TestPrivateFolderTheServerMakesItsIndexAgainWhenAnythingItIsMadeFromChanges(t *testing.T) {
	dir := privateLayer(t)
	more := func(kind string) {
		privatePut(t, dir, "shared/more.md", "# More\n\n```leji-index"+kind+"\n- path: shared/page.md\n```\n")
	}
	privatePut(t, dir, "shared/page.md", "# Shared\n")
	more("")
	containmentSetManifest(t, dir, func(m map[string]any) {
		domain := m["categories"].(map[string]any)["domain"].(map[string]any)
		domain["indexes"] = append(domain["indexes"].([]any), "shared/more.md")
	})
	privateRun(t, dir, 0, "index")
	index, entries := privateStored(t, dir)
	privateEntry(t, entries, "shared/page.md")["summary"] = privateHanded[1]
	privateStore(t, dir, "docs/context-index.json", index, entries)
	get := privateServed(t, dir)
	check := func(what, rel, member string, want any) {
		t.Helper()
		var live struct {
			Entries []any `json:"entries"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(get("context-index.json"), "200 ")), &live); err != nil {
			t.Fatal(err)
		}
		if got := privateEntry(t, live.Entries, rel)[member]; got != want {
			t.Errorf("%s: the %s of %s is %v, want %v", what, member, rel, got, want)
		}
	}
	check("the start", "shared/page.md", "summary", privateHanded[1])
	if err := os.Remove(filepath.Join(dir, "docs", "context-index.json")); err != nil {
		t.Fatal(err)
	}
	check("the stored index is gone", "shared/page.md", "summary", nil)
	privatePut(t, dir, "shared/page.md", "# Shared again\n")
	check("a document outside the content root", "shared/page.md", "title", "Shared again")
	more(" record")
	check("an index file outside the content root", "shared/page.md", "kind", "record")
}

func TestPrivateFolderAStoredEntryWhosePlaceCannotBeLookedUpCountsAsPrivate(t *testing.T) {
	dir := privateLayer(t)
	m := manifest.LoadManifest(dir).Manifest
	privatePut(t, dir, "docs/sub/page.md", "# Page\n")
	containmentLink(t, dir, "docs/sub/ww.md", "../../.leji/work/private/0002-qqname.md")
	containmentLink(t, dir, "docs/sub/out.md", filepath.Join(t.TempDir(), "out.md"))
	containmentLink(t, dir, "docs/sub/loop.md", "loop.md")
	privateRun(t, dir, 0, "index")
	index, entries := privateStored(t, dir)
	check := func(what string, want bool, paths ...string) {
		t.Helper()
		for _, at := range paths {
			entry := maps.Clone(entries[0].(map[string]any))
			entry["id"], entry["path"], entry["title"] = "qq-id", at, "QQTITLE"
			privateStore(t, dir, "docs/context-index.json", index, append(slices.Clone(entries), entry))
			got, err := indexgen.StoredIndexListsPrivate(dir, manifest.EffectiveIndexPath(m), m)
			if err != nil || (got != fsx.StoredElsewhere) != want {
				t.Errorf("%s, %q: got %v, %v", what, at, got, err)
			}
		}
	}
	sub := []string{"docs/sub/page.md", "docs/sub/none.md", "docs/sub/out.md", "docs/sub/loop.md"}
	check("an answered lookup changes nothing", false, append(slices.Clone(sub), "docs/none/x.md", "docs/sub/page.md/x.md")...)
	check("a lookup the runtime refuses", true, "docs/\x00.md")
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		return
	}
	check("a lookup the system refuses", true, "docs/"+strings.Repeat("x", 300)+".md")
	get := privateServed(t, dir)
	shut := filepath.Join(dir, "docs", "sub")
	if err := os.Chmod(shut, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(shut, 0o755) })
	check("beside the closed folder", false, "docs/none/x.md")
	check("in the closed folder", true, append(sub, "docs/sub/ww.md")...)
	// No live index: a listed document is gone.
	privateListing(t, dir, "domain", "docs/domain/", "docs/nothing.md")
	if got := get("context-index.json"); got != "404 not found" {
		t.Errorf("the stored index: %s", got)
	}
	if code, _ := runCLI(t, []string{"export", "--out", "site", "--root", dir}); code == 0 {
		t.Error("the export succeeded")
	}
	if _, err := os.Stat(filepath.Join(dir, "site")); !os.IsNotExist(err) {
		t.Errorf("the export left a site: %v", err)
	}
}

func TestPrivateFolderAnExportStopsWhenItsStoredIndexCannotBeLookedUp(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the case is a permission bit")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed folder can still be entered")
	}
	dir := privateLayer(t)
	containmentLink(t, dir, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
	privateRun(t, dir, 0, "index")
	index, entries := privateStored(t, dir)
	entry := maps.Clone(entries[0].(map[string]any))
	entry["id"], entry["path"], entry["title"] = "qq-id", "docs/ww.md", "QQTITLE"
	privateStore(t, dir, "docs/context-index.json", index, append(entries, entry))
	at := filepath.Join(dir, "ww-at")
	if err := os.Mkdir(at, 0o755); err != nil {
		t.Fatal(err)
	}
	containmentLink(t, dir, "ww-at/index.json", "../docs/context-index.json")
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["machine"] = map[string]any{"indexPath": "ww-at/index.json"}
	})
	stopped := func(why string) {
		t.Helper()
		var code int
		errText := captureStderr(t, func() { code, _ = runCLI(t, []string{"export", "--out", "site", "--root", dir}) })
		if want := "ww-at/index.json " + why + ", then export again"; code != 2 || !strings.Contains(errText, want) {
			t.Errorf("exit %d: %s\nwant %s", code, errText, want)
		}
		if _, err := os.Stat(filepath.Join(dir, "site")); !os.IsNotExist(err) {
			t.Errorf("the export left a site: %v", err)
		}
	}
	stopped("lists documents in leji's private folder; run leji index")
	if err := os.Chmod(at, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(at, 0o755) })
	stopped("cannot be looked up; check the permissions on its path")
	// The same behind a link out of the repository.
	if err := os.Chmod(at, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(at, "index.json")); err != nil {
		t.Fatal(err)
	}
	shut := filepath.Join(t.TempDir(), "shut")
	if err := os.Mkdir(shut, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(shut, 0o755) })
	containmentLink(t, dir, "ww-at/index.json", filepath.Join(shut, "index.json"))
	stopped("cannot be looked up; check the permissions on its path")
	if err := os.Chmod(shut, 0o755); err != nil {
		t.Fatal(err)
	}
	if code, errText, _ := privateExport(t, dir, dir); code != 0 {
		t.Errorf("nothing stands there: exit %d\n%s", code, errText)
	}
}

// privateStoreEntry adds an entry for at, with a private title, to the index stored at rel.
func privateStoreEntry(t *testing.T, dir, at, rel string) {
	t.Helper()
	var index map[string]any
	if err := json.Unmarshal([]byte(privateRead(t, dir, rel)), &index); err != nil {
		t.Fatal(err)
	}
	entries := index["entries"].([]any)
	entry := maps.Clone(entries[0].(map[string]any))
	entry["id"], entry["path"], entry["title"] = "qq-id", at, "QQTITLE"
	privateStore(t, dir, rel, index, append(entries, entry))
}

// privateExport is one export into site: its exit code, what it printed on stderr, and
// whether it left a site, which it removes.
func privateExport(t *testing.T, root, dir string) (code int, errText string, left bool) {
	t.Helper()
	errText = captureStderr(t, func() { code, _ = runCLI(t, []string{"export", "--out", "site", "--root", root}) })
	site := filepath.Join(dir, "site")
	_, err := os.Stat(site)
	if rerr := os.RemoveAll(site); rerr != nil {
		t.Fatal(rerr)
	}
	return code, errText, err == nil
}

func TestPrivateFolderAStoredEntryBehindALinkOutCountsByWhereTheDiskTakesIt(t *testing.T) {
	dir, err := filepath.EvalSymlinks(privateLayer(t))
	if err != nil {
		t.Fatal(err)
	}
	beside, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	privatePut(t, beside, "page.md", "# Outside\n")
	via, private := filepath.Join(beside, "via"), filepath.FromSlash(privateFolder)
	containmentLink(t, beside, "via", dir)
	containmentLink(t, beside, "hop", filepath.Join(dir, ".leji", "work"))
	containmentLink(t, beside, "ring", "ring")
	containmentLink(t, dir, privateFolder+"/own.md", "../../../docs/domain/overview.md")
	fromTop := strings.TrimPrefix(dir, filepath.VolumeName(dir))[1:]
	type storedCase struct {
		name, target, below string
		want                fsx.StoredPlace
	}
	cases := []storedCase{
		{"the root under another name", filepath.Join(via, private), "0002-qqname.md", fsx.StoredPrivate},
		{"its own parent", "../../" + filepath.Base(dir) + "/" + privateFolder, "0002-qqname.md", fsx.StoredPrivate},
		{"past the top", strings.Repeat("../", 64) + filepath.ToSlash(filepath.Join(fromTop, private)), "0002-qqname.md", fsx.StoredPrivate},
		{"a link that comes back", filepath.Join(beside, "hop"), "private/0002-qqname.md", fsx.StoredPrivate},
		{"on to an ordinary page", filepath.Join(via, private), "own.md", fsx.StoredPrivate},
		{"a private document that is gone", filepath.Join(via, private), "never.md", fsx.StoredPrivate},
		{"an ordinary folder", filepath.Join(via, "docs", "domain"), "overview.md", fsx.StoredElsewhere},
		{"the generated viewer", filepath.Join(via, ".leji", "viewer"), "gone.md", fsx.StoredElsewhere},
		{"a place outside", beside, "page.md", fsx.StoredElsewhere},
		{"nothing", filepath.Join(beside, "never"), "x.md", fsx.StoredElsewhere},
		{"a loop", filepath.Join(beside, "ring"), "x.md", fsx.StoredElsewhere},
		{"below a file", filepath.Join(beside, "page.md"), "x.md", fsx.StoredElsewhere},
	}
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		shut := filepath.Join(beside, "shut")
		if err := os.Mkdir(shut, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(shut, 0o755) })
		cases = append(cases, storedCase{"a closed folder", filepath.Join(shut, "in"), "x.md", fsx.StoredUnknown})
	}
	stored := make([]string, len(cases))
	for i, c := range cases {
		containmentLink(t, dir, fmt.Sprintf("docs/ww-%d", i), c.target)
		stored[i] = fmt.Sprintf("docs/ww-%d/%s", i, c.below)
	}
	for _, root := range []string{dir, via} {
		placed := fsx.StoredPlaces(root)
		for i, c := range cases {
			if got := placed(stored[i]); got != c.want {
				t.Errorf("%s, from %s: got %v, want %v", c.name, root, got, c.want)
			}
		}
	}
	if slices.ContainsFunc(stored, fsx.PrivatePaths(dir)) {
		t.Error("what the layer indexes today is asked as before")
	}

	domainListing := privateRead(t, dir, "docs/context/domain.md")
	says := map[fsx.StoredPlace]string{
		fsx.StoredPrivate: "lists documents in leji's private folder; run leji index",
		fsx.StoredUnknown: "lists documents that cannot be looked up; check the permissions on their paths, run leji index",
	}
	for _, i := range []int{0, 8, 12} {
		if i >= len(cases) {
			continue
		}
		c := cases[i]
		wantCode, wantServed := 2, "404 "
		if c.want == fsx.StoredElsewhere {
			wantCode, wantServed = 0, "200 "
		}
		privateRun(t, dir, 0, "index")
		privateStoreEntry(t, dir, stored[i], "docs/context-index.json")
		for _, root := range []string{dir, via} {
			code, errText, left := privateExport(t, root, dir)
			if code != wantCode || left != (wantCode == 0) {
				t.Errorf("%s, from %s: exit %d, site %v\n%s", c.name, root, code, left, errText)
			}
			if want := "docs/context-index.json " + says[c.want] + ", then export again"; wantCode == 2 && !strings.Contains(errText, want) {
				t.Errorf("%s: %s\nwant %s", c.name, errText, want)
			}
			get := privateServed(t, root)
			// No live index: a listed document is gone.
			privateListing(t, dir, "domain", "docs/nothing.md")
			if got := get("context-index.json"); !strings.HasPrefix(got, wantServed) {
				t.Errorf("%s, from %s: served %.60s", c.name, root, got)
			}
			privatePut(t, dir, "docs/context/domain.md", domainListing)
		}
		privateRun(t, dir, 0, "index")
		if code, errText, _ := privateExport(t, dir, dir); code != 0 {
			t.Errorf("%s: after what the export says to run: exit %d\n%s", c.name, code, errText)
		}
	}
}

func TestPrivateFolderAnExportKnowsItsIndexByTheFile(t *testing.T) {
	composed, decomposed := "caf\u00e9", "cafe\u0301"
	at := func(dir string) (string, string) {
		return filepath.Join(dir, "docs", "ix.json"), filepath.Join(dir, "ix.json")
	}
	cases := []struct {
		name, stands, declared string
		other                  bool
		plant                  func(dir string) error
	}{
		{name: "one Unicode form", stands: "docs/" + composed + "/ix.json", declared: "docs/" + decomposed + "/ix.json"},
		{name: "the other", stands: "docs/" + decomposed + "/ix.json", declared: "docs/" + composed + "/ix.json"},
		{name: "a long s", stands: "docs/ix.json", declared: "doc\u017f/ix.json"},
		{name: "a second name of the file", stands: "docs/ix.json", declared: "ix.json", plant: func(dir string) error {
			from, to := at(dir)
			return os.Link(from, to)
		}},
		{name: "a link out and back", stands: "docs/ix.json", declared: "ix.json", plant: func(dir string) error {
			_, to := at(dir)
			return os.Symlink("../"+filepath.Base(dir)+"/docs/ix.json", to)
		}},
		{name: "another file", stands: "docs/ix.json", declared: "ix.json", other: true, plant: func(dir string) error {
			from, to := at(dir)
			b, err := os.ReadFile(from)
			if err != nil {
				return err
			}
			return os.WriteFile(to, b, 0o644)
		}},
		{name: "no file", stands: "docs/ix.json", declared: "docs/none.json"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir := privateLayer(t)
			containmentLink(t, dir, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
			privateRun(t, dir, 0, "index")
			privatePut(t, dir, c.stands, privateRead(t, dir, "docs/context-index.json"))
			if c.plant != nil {
				if err := c.plant(dir); err != nil {
					t.Fatal(err)
				}
			}
			containmentSetManifest(t, dir, func(m map[string]any) {
				m["machine"] = map[string]any{"indexPath": c.declared}
			})
			if code, errText, _ := privateExport(t, dir, dir); code != 0 {
				t.Fatalf("an index that lists nothing private: exit %d\n%s", code, errText)
			}
			privateStoreEntry(t, dir, "docs/ww.md", c.stands)
			// The disk says which it is: where it tells two spellings apart, no index stands
			// at the declared one.
			_, err := os.Stat(filepath.Join(dir, filepath.FromSlash(c.declared)))
			want := 0
			if err == nil && !c.other {
				want = 2
			}
			code, errText, left := privateExport(t, dir, dir)
			if code != want || left != (want == 0) {
				t.Errorf("exit %d, want %d, site %v\n%s", code, want, left, errText)
			}
			if want == 2 && !strings.Contains(errText, c.declared+" lists documents in leji's private folder") {
				t.Errorf("the export says %s", errText)
			}
		})
	}
}

func TestPrivateFolderAReadmeLeftOutGovernsNoDirectoryEntry(t *testing.T) {
	dir := privateLayer(t)
	privatePut(t, dir, privateFolder+"/README.md", "# QQREADME\n")
	containmentLink(t, dir, "docs/plain/README.md", "../../.leji/work/private/README.md")
	privateListing(t, dir, "domain", "docs/domain/", "docs/plain/", "docs/plain/README.md")
	privateFindings(t, dir,
		`warning index-entry-empty docs/context/domain.md: directory entry "docs/plain/" contains no markdown`,
		atDomain+`entry "docs/plain/README.md" leads into `+privateLeftOut,
	)
}

func TestPrivateFolderAFolderThatCanBeEnteredButNotListedChangesNoAnswer(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the case is a permission bit")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed folder can still be listed")
	}
	dir := privateLayer(t)
	containmentLink(t, dir, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
	privatePut(t, dir, "shared/page.md", "---\ntitle: A closed page\n---\n")
	containmentLink(t, dir, "docs/closed.md", "../shared/page.md")
	privateListing(t, dir, "domain", "docs/domain/", "docs/ww.md", "docs/closed.md")
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["viewer"] = map[string]any{"pins": []any{"docs/closed.md", "docs/ww.md"}}
	})
	for _, rel := range []string{privateFolder, "shared"} {
		at := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.Chmod(at, 0o311); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(at, 0o755) }()
	}
	entries := privateIndex(t, dir).Index.Entries
	kept := false
	for _, e := range entries {
		privateMarked(t, []string{e.ID + "\n" + e.Path + "\n" + e.Title + "\n" + e.Summary})
		kept = kept || (e.Path == "docs/closed.md" && e.Title == "A closed page")
	}
	if !kept {
		t.Errorf("a public page lost its title: %v", entries)
	}
	var fs []findings.Finding
	sidebar, _ := viewer.AssembleSidebar(dir, privateManifest(t, dir), entries, &fs)
	privateMarked(t, []string{sidebar})
	if !strings.Contains(sidebar, "[A closed page](") {
		t.Errorf("the pin lost its title:\n%s", sidebar)
	}
}

func TestPrivateFolderTheQuestionAnswersByWhereAPathLeads(t *testing.T) {
	dir, err := filepath.EvalSymlinks(privateLayer(t))
	if err != nil {
		t.Fatal(err)
	}
	privatePut(t, dir, ".leji/viewer/page.md", "# Generated\n")
	privatePut(t, dir, "docs/other/page.md", "# Other\n")
	via := filepath.Join(t.TempDir(), "via")
	if err := os.Symlink(dir, via); err != nil {
		t.Fatal(err)
	}
	containmentLink(t, dir, "docs/to-other", "other")
	containmentLink(t, dir, "docs/to-viewer.md", "../.leji/viewer/page.md")
	containmentLink(t, dir, "docs/to-missing.md", "../.leji/work/private/never.md")
	containmentLink(t, dir, "docs/to-private", "../.leji/work/private")
	containmentLink(t, dir, "docs/twice", "to-private")
	containmentLink(t, dir, privateFolder+"/to-public.md", "../../../docs/domain/overview.md")
	containmentLink(t, dir, "docs/by-root", filepath.Join(via, filepath.FromSlash(privateFolder)))
	containmentLink(t, dir, "docs/out", t.TempDir())
	check := func(root string, paths, want []string) {
		t.Helper()
		var got []string
		isPrivate := fsx.PrivatePaths(root)
		for _, p := range paths {
			if isPrivate(p) {
				got = append(got, p)
			}
		}
		if !slices.Equal(got, want) {
			t.Errorf("private under %s: %v, want %v", root, got, want)
		}
	}
	no := []string{"docs/", "docs/domain/overview.md", "docs/nothing.md", "docs/to-other/page.md", "docs/to-viewer.md"}
	yes := []string{
		".leji/",
		".leji/work/private/0002-qqname.md",
		".leji/work/private/to-public.md",
		"docs/to-missing.md",
		"docs/to-private/",
		"docs/to-private/0002-qqname.md",
		"docs/twice/0002-qqname.md",
	}
	check(dir, slices.Concat(no, []string{".leji/viewer/page.md", "docs/out/x.md"}, yes), yes)
	// A link that names the root by the spelling a command was given leads inside it.
	byRoot := []string{"docs/by-root/0002-qqname.md"}
	check(via, slices.Concat(no, byRoot), byRoot)
	check(filepath.Join(dir, "never"), []string{"docs/x.md"}, nil)
}

func TestPrivateFolderAnotherLetterCaseOfTheFolderIsTheSameFolder(t *testing.T) {
	dir := privateLayer(t)
	if !foldsCase(t, dir) {
		t.Skip("this volume tells letter case apart")
	}
	privatePut(t, dir, ".leji/viewer/page.md", "# Generated\n")
	containmentLink(t, dir, "docs/ww-notes", "../.LEJI/work/private")
	containmentLink(t, dir, "docs/ww-viewer.md", "../.leji/VIEWER/page.md")
	privateListing(t, dir, "domain", "docs/domain/", "docs/ww-notes/", ".LEJI/work/private/")
	privateFindings(t, dir,
		atDomain+`entry "docs/ww-notes/" leads into `+privateLeftOut,
		atDomain+`entry ".LEJI/work/private/" leads into `+privateLeftOut,
	)
	if fsx.PrivatePaths(dir)("docs/ww-viewer.md") {
		t.Error("the generated viewer is not private")
	}

	// A stored entry's path is judged by the disk's own spelling, wherever it leads on to.
	check := func(what string, want bool, paths ...string) {
		t.Helper()
		isPrivate := fsx.PrivateStoredPaths(dir)
		for _, p := range paths {
			if isPrivate(p) != want {
				t.Errorf("%s: %s: private is %v", what, p, !want)
			}
		}
	}
	containmentLink(t, dir, ".leji/viewer/on.md", "../../docs/ww-next.md")
	containmentLink(t, dir, ".leji/work/on.md", "../../docs/ww-next.md")
	for name, at := range map[string]string{"on": "VIEWER/on.md", "gone": "VIEWER/gone.md", "folder": "VIEWER"} {
		containmentLink(t, dir, "docs/ww-"+name+".md", "../.leji/"+at)
	}
	containmentLink(t, dir, "docs/ww-other.md", "../.LEJI/WORK/on.md")
	for _, what := range []string{"nothing stands there", "a document stands there"} {
		if what == "a document stands there" {
			privatePut(t, dir, "docs/ww-next.md", "# Next\n")
		}
		check(what, false, "docs/ww-on.md", "docs/ww-gone.md", "docs/ww-folder.md", ".leji/VIEWER/on.md", ".LEJI/VIEWER/gone.md")
		check(what, true, "docs/ww-other.md", ".leji/WORK/on.md", ".LEJI/work/gone.md")
	}
	if err := os.RemoveAll(filepath.Join(dir, ".leji", "viewer")); err != nil {
		t.Fatal(err)
	}
	containmentLink(t, dir, ".leji/viewer", "../docs/domain")
	check("the viewer is itself a link", false, ".leji/VIEWER/gone.md")
	page := privateMovedPage(t, "docs/ww-viewer.md", true, func(dir string) {
		containmentLink(t, dir, "docs/ww-viewer.md", "../.leji/VIEWER/gone.md")
	})
	if page != privateHanded {
		t.Errorf("a path through the viewer: the page got %q", page)
	}
}

func TestPrivateFolderTheWalkAsksTheDeclaredPathThenEachFolder(t *testing.T) {
	dir := containmentLayer(t)
	privatePut(t, dir, "docs/tree/a/one.md", "# One\n")
	privatePut(t, dir, "docs/tree/b/two.md", "# Two\n")
	privatePut(t, dir, "docs/tree/top.md", "# Top\n")
	var asked []string
	walk := func(rel, no string) []string {
		return fsx.WalkMd(dir, rel, func(p string) bool {
			asked = append(asked, p)
			return p == no
		})
	}
	if got := walk("docs/tree/", "docs/tree/a"); !slices.Equal(got, []string{"docs/tree/b/two.md", "docs/tree/top.md"}) {
		t.Errorf("one folder left out: %v", got)
	}
	if asked[0] != "docs/tree/" {
		t.Errorf("asked first: %v", asked)
	}
	slices.Sort(asked[1:])
	if !slices.Equal(asked[1:], []string{"docs/tree/a", "docs/tree/b"}) {
		t.Errorf("asked: %v", asked)
	}
	if got := walk("docs/tree/", "docs/tree/"); len(got) != 0 {
		t.Errorf("the declared folder left out: %v", got)
	}
	if got := walk("docs/tree/top.md", "docs/tree/top.md"); len(got) != 0 {
		t.Errorf("the declared file left out: %v", got)
	}
}

func TestPrivateFolderProfilesAndLinksBetweenOrdinaryFoldersReadAsBefore(t *testing.T) {
	dir := containmentLayer(t)
	privatePut(t, dir, privateFolder+"/core.md", "---\nid: core\nname: Core\nrole: core\npurpose: The core profile.\n---\n\n# Core\n")
	containmentLink(t, dir, "docs/agents", "../.leji/work/private")
	profiles := layer.ScanAgentProfiles(dir, privateManifest(t, dir))
	if len(profiles) != 1 || profiles[0].RelPath != "docs/agents/core.md" || profiles[0].Frontmatter["name"] != "Core" {
		t.Errorf("profiles: %v", profiles)
	}

	privatePut(t, dir, "docs/records/0002-linked.md", strings.Replace(privateRecord, "id: qq-id", "id: linked", 1))
	containmentLink(t, dir, "docs/decisions", "records")
	privateFindings(t, dir)
	found := false
	for _, e := range privateIndex(t, dir).Index.Entries {
		if e.Path == "docs/decisions/0002-linked.md" {
			found = e.ID == "linked" && e.Title == "QQTITLE" && e.Summary == "QQSUMMARY"
		}
	}
	if !found {
		t.Error("the record behind an ordinary link lost its entry")
	}
}

func TestPrivateFolderAJunctionThereGivesNothingOnWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only: a junction is a Windows reparse point")
	}
	dir := privateLayer(t)
	target := filepath.Join(dir, ".leji", "work", "private")
	for _, at := range []string{filepath.Join(dir, "docs", "domain", "ww-inside"), filepath.Join(dir, "docs", "ww-notes")} {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", at, target).CombinedOutput(); err != nil {
			t.Fatalf("mklink /J: %v\n%s", err, out)
		}
	}
	privateListing(t, dir, "domain", "docs/domain/", "docs/ww-notes/")
	privateMarked(t, privatePublished(t, dir))
	// No warning for the junction inside: the listing types it as a link, which no walk enters.
	privateFindings(t, dir, atDomain+`entry "docs/ww-notes/" leads into `+privateLeftOut)
}

// --- a leji.json that links there -------------------------------------------
//
// Every field of the manifest can reach a page, so a leji.json that leads into the private
// folder is refused, as one that leads out of the repository is. Each layer here keeps a
// valid manifest, marked `qq`, in that folder.

const (
	leadsThere = "leji.json leads into leji's private folder"
	leadsOut   = "leji.json resolves outside the layer root"
	refused    = "manifest-parse: " + leadsThere
	// What `adopt --wire-adapters` says of a manifest that does not load, whatever the reason.
	unreadable = "leji.json is not a readable layer manifest; run `leji validate` for detail"
	noManifest = "manifest-missing: no leji.json at the repository root"
	qqLoaded   = "loaded qq-name"
)

// movedManifest is the private layer with its manifest, marked, moved to at. No leji.json
// stands.
func movedManifest(t *testing.T, at string) string {
	t.Helper()
	dir := privateLayer(t)
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["name"] = "qq-name"
		m["description"] = "QQDESCRIPTION"
		m["owners"] = map[string]any{"primary": map[string]any{"name": "QQOWNER"}}
		m["viewer"] = map[string]any{
			"title": "QQVIEWER",
			"pins":  []any{map[string]any{"path": "docs/domain/overview.md", "label": "QQPIN"}},
		}
	})
	to := filepath.Join(dir, filepath.FromSlash(at))
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "leji.json"), to); err != nil {
		t.Fatal(err)
	}
	return dir
}

// loadedAs is what the loader says of the manifest of root: its one finding, or its name.
func loadedAs(t *testing.T, root string) string {
	t.Helper()
	load := manifest.LoadManifest(root)
	if load.Manifest != nil {
		return "loaded " + load.Manifest.Name
	}
	if len(load.Findings) != 1 || load.Findings[0].Severity != findings.Error || load.Findings[0].Path != "leji.json" {
		t.Fatalf("one error at leji.json, got %v", load.Findings)
	}
	return load.Findings[0].Rule + ": " + load.Findings[0].Message
}

// layerEntries is every entry below dir: a link by its target, a file by its bytes.
func layerEntries(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(at string, e os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		var what []byte
		switch {
		case e.Type()&os.ModeSymlink != 0:
			target, lerr := os.Readlink(at)
			what, err = []byte(target), lerr
		case !e.IsDir():
			what, err = os.ReadFile(at)
		}
		out[at[len(dir):]] = string(what)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// loadingCommands is every command that loads the manifest, with arguments that bring it to
// the loader.
var loadingCommands = []string{
	"validate",
	"validate --json",
	"index",
	"index --check",
	"viewer",
	"viewer serve --port 0",
	"view --port 0",
	"export --out site",
	"viewer build --out site",
	"status",
	"conformance",
	"freshness",
	"badge",
	"route --paths docs/domain/overview.md",
	"changelog check",
	"changelog compact --before 2020-01-01",
	"mounts status",
	"mounts hydrate",
	"mounts locate other",
	"mounts update-pin other --to " + strings.Repeat("a", 40),
	"agent --name helper",
	"adopt --yes --wire-adapters",
	"adopt --yes --wire-adapters --dry-run",
	"ci --provider github",
	"ci --hooks",
	"doctor",
	"start --json",
}

// outsideManifest is a copy of the marked manifest of dir outside it.
func outsideManifest(t *testing.T, dir string) string {
	t.Helper()
	outside := containmentMissingOutside(t, "leji.json")
	if err := os.WriteFile(outside, []byte(privateRead(t, dir, privateFolder+"/leji.json")), 0o644); err != nil {
		t.Fatal(err)
	}
	return outside
}

// leading is the ways a leji.json leads to the manifest at to, or, for the last, to a file
// beside it that does not stand.
var leading = []struct {
	name  string
	plant func(t *testing.T, dir, to string)
}{
	{"a direct link", func(t *testing.T, dir, to string) { containmentLink(t, dir, "leji.json", to) }},
	{"a linked folder on the way", func(t *testing.T, dir, to string) {
		containmentLink(t, dir, "shared", filepath.Dir(to))
		containmentLink(t, dir, "leji.json", "shared/leji.json")
	}},
	{"a chain of links", func(t *testing.T, dir, to string) {
		if !filepath.IsAbs(to) {
			to = "../" + to
		}
		containmentLink(t, dir, "docs/two.json", to)
		containmentLink(t, dir, "one.json", "docs/two.json")
		containmentLink(t, dir, "leji.json", "one.json")
	}},
	{missingTarget, func(t *testing.T, dir, to string) {
		containmentLink(t, dir, "leji.json", filepath.Join(filepath.Dir(to), "never.json"))
	}},
}

const missingTarget = "a missing target"

// wordsOf is what a command must print to show that it asked for the manifest, which a usage
// error, alike in both layers, would not. `adopt --wire-adapters` never asks for one whose
// target is missing: it takes the repository for one with no layer, and stops when it comes to
// write a leji.json there.
func wordsOf(command, shape string) string {
	switch {
	case !strings.Contains(command, "--wire-adapters"):
		return leadsThere
	case shape != missingTarget:
		return unreadable
	case strings.Contains(command, "--dry-run"):
		return "No files written (--dry-run)."
	}
	return "leji.json already exists here;"
}

func TestLinkedManifestEveryCommandEndsAsOverALinkOutOfTheRepository(t *testing.T) {
	for _, c := range leading {
		t.Run(c.name, func(t *testing.T) { everyCommandEndsAlike(t, c.name, "", c.plant) })
	}
	for _, c := range typedRoots {
		name := "the root typed through " + c.name
		t.Run(name, func(t *testing.T) { everyCommandEndsAlike(t, name, c.tail, leading[0].plant) })
	}
}

// typedRoots is spellings of the root of a layer whose `..` the system cannot pass, or passes
// to another folder. The path is cleaned by its text before anything is read, so each names
// the layer.
var typedRoots = []struct{ name, tail string }{
	{"a missing name", "/nosuch/.."},
	{"a file", "/afile/.."},
	{"a link to a missing folder", "/lnk/.."},
	{"a link that stands", "/to/../docs/.."},
}

// plantTyped plants what the spellings go through.
func plantTyped(t *testing.T, dir string) {
	t.Helper()
	privatePut(t, dir, "afile", "a file\n")
	containmentLink(t, dir, "lnk", "nowhere")
	containmentLink(t, dir, "to", privateFolder)
}

func TestLinkedManifestARootIsJudgedByThePathItIsReadByHoweverItIsTyped(t *testing.T) {
	const held = privateFolder + "/leji.json"
	ran := func(root, command string) string {
		var code int
		var text string
		errText := captureStderr(t, func() { code, text = runCLI(t, append(strings.Split(command, " "), "--root", root)) })
		return fmt.Sprintf("exit %d\n%s%s", code, text, errText)
	}
	for _, c := range []struct{ target, want string }{
		{held, refused},
		{"", "manifest-parse: " + leadsOut},
		{"config/leji.json", qqLoaded},
		{"leji.json", qqLoaded},
	} {
		at, target := c.target, c.target
		if target == "" {
			at = held
		}
		dir := movedManifest(t, at)
		if target == "" {
			target = outsideManifest(t, dir)
		}
		if target != "leji.json" {
			containmentLink(t, dir, "leji.json", target)
		}
		plantTyped(t, dir)
		for _, root := range typedRoots {
			if got := loadedAs(t, dir+root.tail); got != c.want {
				t.Errorf("%s, the root through %s: %s, want %s", target, root.name, got, c.want)
			}
			if got := loadedAs(t, dir+root.tail+"/never"); got != noManifest {
				t.Errorf("a missing root through %s: %s", root.name, got)
			}
			if c.want != qqLoaded {
				continue
			}
			for _, command := range []string{"validate", "status", "export --out site"} {
				own := ran(dir, command)
				if !strings.HasPrefix(own, "exit 0\n") {
					t.Fatalf("%s: %s", command, own)
				}
				if got := ran(dir+root.tail, command); got != own {
					t.Errorf("%s, the root through %s:\n%s\nwant\n%s", command, root.name, got, own)
				}
			}
		}
	}
}

func everyCommandEndsAlike(t *testing.T, shape, tail string, plant func(t *testing.T, dir, to string)) {
	t.Helper()
	there, out := movedManifest(t, privateFolder+"/leji.json"), movedManifest(t, privateFolder+"/leji.json")
	plant(t, there, privateFolder+"/leji.json")
	plant(t, out, outsideManifest(t, out))
	layers := []string{there, out}
	stood := make([]map[string]string, 2)
	for i, dir := range layers {
		plantTyped(t, dir)
		privatePut(t, dir, "CLAUDE.md", "Ask before a deploy.\n")
		// As leji leaves a repository: `adopt` adds this line where it is missing, before it stops.
		privatePut(t, dir, ".gitignore", ".leji/\n")
		// Nothing here is committed, and in a repository `adopt` would stop at that first.
		if err := os.RemoveAll(filepath.Join(dir, ".git")); err != nil {
			t.Fatal(err)
		}
		stood[i] = layerEntries(t, dir)
	}
	for _, command := range loadingCommands {
		var codes [2]int
		var printed [2]string
		for i, dir := range layers {
			var text string
			errText := captureStderr(t, func() {
				codes[i], text = runCLI(t, append(strings.Split(command, " "), "--root", dir+tail))
			})
			printed[i] = text + "\n-- stderr\n" + errText
		}
		words := wordsOf(command, shape)
		if !strings.Contains(printed[0], words) {
			t.Fatalf("%s: exit %d\n%s\nwant the words %q", command, codes[0], printed[0], words)
		}
		want := strings.ReplaceAll(printed[1], leadsOut, leadsThere)
		if (codes[0] == 0) != strings.Contains(words, "(--dry-run)") || codes[0] != codes[1] || printed[0] != want {
			// Not only an error: a viewer that starts here would never return.
			t.Fatalf("%s: exit %d\n%s\nwant exit %d\n%s", command, codes[0], printed[0], codes[1], want)
		}
		privateMarked(t, printed[:1])
		for i, dir := range layers {
			if !maps.Equal(layerEntries(t, dir), stood[i]) {
				t.Errorf("%s changed the tree of layer %d", command, i)
			}
		}
	}
}

func TestLinkedManifestWhatCountsIsWhereTheLinkLeads(t *testing.T) {
	const held = privateFolder + "/leji.json"
	direct := func(target string) func(string) {
		return func(dir string) { containmentLink(t, dir, "leji.json", target) }
	}
	inRole := func(role string) func(string) {
		return func(dir string) {
			privatePut(t, dir, ".leji/"+role+"/leji.json", privateRead(t, dir, held))
			containmentLink(t, dir, "leji.json", ".leji/"+role+"/leji.json")
		}
	}
	type linkCase struct {
		name  string
		plant func(dir string)
		want  string
	}
	cases := []linkCase{
		{"an absolute target", func(dir string) { direct(filepath.Join(dir, filepath.FromSlash(held)))(dir) }, refused},
		{"a missing folder", direct(".leji/never/leji.json"), refused},
		{"the private folder itself", direct(privateFolder), refused},
		{".leji/mounts/", inRole("mounts"), refused},
		{".leji/dist/", inRole("dist"), refused},
		{"a later role", inRole("later-role"), refused},
		{"the public role", inRole("viewer"), qqLoaded},
		{"a private name that is itself a link to an ordinary file", func(dir string) {
			privatePut(t, dir, "config/leji.json", privateRead(t, dir, held))
			containmentLink(t, dir, privateFolder+"/on.json", "../../../config/leji.json")
			containmentLink(t, dir, "leji.json", privateFolder+"/on.json")
		}, qqLoaded},
		{"a loop", func(dir string) {
			containmentLink(t, dir, "one.json", "leji.json")
			containmentLink(t, dir, "leji.json", "one.json")
		}, "manifest-parse: " + leadsOut},
		{"a missing ordinary target", direct("config/never.json"), noManifest},
	}
	for _, l := range leading {
		cases = append(cases, linkCase{l.name, func(dir string) { l.plant(t, dir, held) }, refused})
	}
	for _, c := range cases {
		dir, err := filepath.EvalSymlinks(movedManifest(t, held))
		if err != nil {
			t.Fatal(err)
		}
		c.plant(dir)
		if got := loadedAs(t, dir); got != c.want {
			t.Errorf("%s: %s, want %s", c.name, got, c.want)
		}
	}
}

func TestLinkedManifestThePrivateFolderIsKnownUnderAnotherLetterCase(t *testing.T) {
	for _, c := range [][2]string{{".leji", ".LEJI"}, {".LEJI", ".leji"}, {".LEJI", ".LEJI"}} {
		stored, spelled := c[0], c[1]
		dir := movedManifest(t, "held.json")
		if err := os.RemoveAll(filepath.Join(dir, ".leji")); err != nil {
			t.Fatal(err)
		}
		privatePut(t, dir, stored+"/work/leji.json", privateRead(t, dir, "held.json"))
		containmentLink(t, dir, "leji.json", spelled+"/work/leji.json")
		want := refused
		if !foldsCase(t, dir) && spelled != ".leji" {
			// Where the disk holds the two apart, `.LEJI` is a folder of the team's.
			want = noManifest
			if stored == spelled {
				want = qqLoaded
			}
		}
		if got := loadedAs(t, dir); got != want {
			t.Errorf("%s over %s: %s, want %s", spelled, stored, got, want)
		}
	}
}

func TestLinkedManifestARootThatIsAFileHasNoManifestAndNoneWhosePlaceIsInDoubt(t *testing.T) {
	root := filepath.Join(t.TempDir(), "root")
	if err := os.WriteFile(root, []byte("a file\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := loadedAs(t, root); got != noManifest {
		t.Errorf("%s, want %s", got, noManifest)
	}
}

func TestLinkedManifestAFolderThatCanBeEnteredButNotListedChangesNoAnswer(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the case is a permission bit")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed folder can still be listed")
	}
	dir := movedManifest(t, privateFolder+"/leji.json")
	privatePut(t, dir, "config/leji.json", privateRead(t, dir, privateFolder+"/leji.json"))
	for _, rel := range []string{privateFolder, "config"} {
		at := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.Chmod(at, 0o311); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(at, 0o755) }()
	}
	for target, want := range map[string]string{"config/leji.json": qqLoaded, privateFolder + "/leji.json": refused} {
		containmentLink(t, dir, "leji.json", target)
		if got := loadedAs(t, dir); got != want {
			t.Errorf("%s: %s, want %s", target, got, want)
		}
	}
}

func TestLinkedManifestARootReachedThroughALinkReadsAnAbsoluteTargetByTheSpellingItHolds(t *testing.T) {
	dir, err := filepath.EvalSymlinks(movedManifest(t, privateFolder+"/leji.json"))
	if err != nil {
		t.Fatal(err)
	}
	privatePut(t, dir, "config/leji.json", privateRead(t, dir, privateFolder+"/leji.json"))
	via := filepath.Join(t.TempDir(), "via")
	if err := os.Symlink(dir, via); err != nil {
		t.Fatal(err)
	}
	// The root given as dir does not hold the spelling via: that target is outside.
	for target, inside := range map[string]string{privateFolder + "/leji.json": refused, "config/leji.json": qqLoaded} {
		for _, c := range []struct{ spelled, root, want string }{
			{dir, dir, inside},
			{dir, via, inside},
			{via, dir, "manifest-parse: " + leadsOut},
			{via, via, inside},
		} {
			containmentLink(t, dir, "leji.json", filepath.Join(c.spelled, filepath.FromSlash(target)))
			if got := loadedAs(t, c.root); got != c.want {
				t.Errorf("%s spelled under %s, root %s: %s, want %s", target, c.spelled, c.root, got, c.want)
			}
		}
	}
}

func TestLinkedManifestAServerAnswersAsOverALinkOutOfTheRepository(t *testing.T) {
	pages := []string{"", "content/_sidebar.md", "content/_decisions.md", "content/_manifest.md", "content/overview.md",
		"content/_routes.json", "content/context-index.json", "content/leji.json"}
	plain := privateRead(t, containmentLayer(t), "leji.json")
	for _, running := range []bool{false, true} {
		var seen [2][]string
		for i, relink := range []func(dir string){
			func(dir string) { containmentLink(t, dir, "leji.json", privateFolder+"/leji.json") },
			func(dir string) { containmentLink(t, dir, "leji.json", outsideManifest(t, dir)) },
		} {
			dir := movedManifest(t, privateFolder+"/leji.json")
			privatePut(t, dir, "leji.json", plain)
			privateRun(t, dir, 0, "viewer")
			if !running {
				relink(dir)
			}
			ln, srv, err := serve.Serve(dir, 0, "docs/", nil)
			if err != nil {
				t.Fatal(err)
			}
			go func() { _ = srv.Serve(ln) }()
			t.Cleanup(func() { _ = srv.Close() })
			answers := func() []string {
				var out []string
				for _, page := range pages {
					res, err := http.Get("http://" + ln.Addr().String() + "/" + page)
					if err != nil {
						t.Fatal(err)
					}
					body, err := io.ReadAll(res.Body)
					_ = res.Body.Close()
					if err != nil {
						t.Fatal(err)
					}
					out = append(out, fmt.Sprintf("/%s %d\n%s", page, res.StatusCode, body))
				}
				return out
			}
			if running {
				answers()
				relink(dir)
			}
			seen[i] = answers()
		}
		for i := range pages {
			if seen[0][i] != seen[1][i] {
				t.Errorf("running %v: %s\nwant %s", running, seen[0][i], seen[1][i])
			}
		}
		privateMarked(t, seen[0])
	}
}

func TestLinkedManifestALinkToAnOrdinaryFileGivesWhatTheFileItselfGives(t *testing.T) {
	// The time of a run, and the commit each copy was made with.
	varies := regexp.MustCompile(`"generatedAt": ?"[^"]*"|mounted sibling, at [0-9a-f]+`)
	var given [2][]string
	for i, at := range []string{"leji.json", "config/leji.json"} {
		dir := movedManifest(t, at)
		if i == 1 {
			containmentLink(t, dir, "leji.json", at)
		}
		var texts []string
		for _, command := range []string{"validate", "status", "conformance", "freshness"} {
			var code int
			var text string
			errText := captureStderr(t, func() { code, text = runCLI(t, []string{command, "--root", dir}) })
			texts = append(texts, fmt.Sprintf("%s %d\n%s%s", command, code, text, errText))
		}
		for _, text := range append(texts, privatePublished(t, dir)...) {
			given[i] = append(given[i], varies.ReplaceAllString(strings.ReplaceAll(text, dir, "<root>"), ""))
		}
	}
	if len(given[1]) != len(given[0]) {
		t.Fatalf("%d texts through the link, %d from the file itself", len(given[1]), len(given[0]))
	}
	for i := range given[0] {
		if given[1][i] != given[0][i] {
			t.Errorf("through the link:\n%s\nthe file itself:\n%s", given[1][i], given[0][i])
		}
	}
	if !strings.Contains(strings.Join(given[1], "\n"), "QQDESCRIPTION") {
		t.Error("the manifest's description is on no page")
	}
}

func TestLinkedManifestAProjectionIsJudgedFromItsOwnRoot(t *testing.T) {
	host, err := filepath.EvalSymlinks(containmentLayer(t))
	if err != nil {
		t.Fatal(err)
	}
	want := loadedAs(t, host)
	root := filepath.Join(host, ".leji", "mounts", "cache", "other")
	privatePut(t, root, "leji.json", privateRead(t, host, "leji.json"))
	privatePut(t, root, "config/leji.json", privateRead(t, host, "leji.json"))
	if got := loadedAs(t, root); got != want {
		t.Errorf("a plain file: %s, want %s", got, want)
	}
	for _, target := range []string{"config/leji.json", filepath.Join(root, "config", "leji.json")} {
		containmentLink(t, root, "leji.json", target)
		if got := loadedAs(t, root); got != want {
			t.Errorf("a link to %s: %s, want %s", target, got, want)
		}
	}
}

func TestLinkedManifestAJunctionOnTheWayThereIsRefusedOnWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only: a junction is a Windows reparse point")
	}
	junction := func(at, target string) {
		t.Helper()
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", at, target).CombinedOutput(); err != nil {
			t.Fatalf("mklink /J: %v\n%s", err, out)
		}
	}
	check := func(what, dir, want string) {
		t.Helper()
		if got := loadedAs(t, dir); got != want {
			t.Errorf("%s: %s, want %s", what, got, want)
		}
	}
	dir := movedManifest(t, privateFolder+"/leji.json")
	target := filepath.Join(dir, ".leji", "work", "private")
	junction(filepath.Join(dir, "shared"), target)
	containmentLink(t, dir, "leji.json", filepath.Join("shared", "leji.json"))
	check("a junction on the way", dir, refused)
	// A leji.json that is a junction is a link as well.
	if err := os.Remove(filepath.Join(dir, "leji.json")); err != nil {
		t.Fatal(err)
	}
	junction(filepath.Join(dir, "leji.json"), target)
	check("a leji.json that is a junction", dir, refused)
	// A junction to a folder of the team's changes nothing.
	own := movedManifest(t, "config/leji.json")
	junction(filepath.Join(own, "shared"), filepath.Join(own, "config"))
	containmentLink(t, own, "leji.json", filepath.Join("shared", "leji.json"))
	check("a junction to an ordinary folder", own, qqLoaded)
}
