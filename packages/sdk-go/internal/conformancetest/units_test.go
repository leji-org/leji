package conformancetest

// Go equivalents of units.test.ts / sdk.test.ts / run.test.ts: the parts the
// shared fixtures do not exercise (index, freshness, conformance, changelog,
// viewer, init).

import (
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/changelog"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/export"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/freshness"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	initcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/init"
	statuscmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/status"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	wd, _ := os.Getwd()
	return filepath.Join(wd, "..", "..", "..", "..")
}

func exampleDir(t *testing.T) string {
	return filepath.Join(repoRoot(t), "examples", "monorepo")
}

func copyTree(t *testing.T, src string) string {
	t.Helper()
	dst := t.TempDir()
	if err := os.CopyFS(dst, withoutLeji{os.DirFS(src)}); err != nil {
		t.Fatalf("copy %s: %v", src, err)
	}
	// Conformance evaluates the directory it is given, so a layer outside a git
	// repository fails core's git requirement. Any test asserting a verified level
	// has to run somewhere git can answer.
	gitInit(t, dst)
	gitCommitAll(t, dst)
	return dst
}

// withoutLeji hides every entry named .leji. A local `leji view` leaves its
// gitignored viewer build in the working tree, and a test copy that carried it would
// change what the export, viewer, and conformance tests see.
type withoutLeji struct{ fs.FS }

func (f withoutLeji) ReadDir(name string) ([]fs.DirEntry, error) {
	entries, err := fs.ReadDir(f.FS, name)
	return slices.DeleteFunc(entries, func(e fs.DirEntry) bool { return e.Name() == ".leji" }), err
}

// ReadLink and Lstat pass through, so a symlink in the source copies as a symlink.
func (f withoutLeji) ReadLink(name string) (string, error)   { return fs.ReadLink(f.FS, name) }
func (f withoutLeji) Lstat(name string) (fs.FileInfo, error) { return fs.Lstat(f.FS, name) }

func TestCopyTreeLeavesOutStaleLeji(t *testing.T) {
	src := t.TempDir()
	if err := os.CopyFS(src, withoutLeji{os.DirFS(exampleDir(t))}); err != nil {
		t.Fatal(err)
	}
	viewer := filepath.Join(src, ".leji", "viewer")
	if err := os.MkdirAll(viewer, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(viewer, "x"), []byte("stale\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	dst := copyTree(t, src)
	if _, err := os.Stat(filepath.Join(dst, "leji.json")); err != nil {
		t.Fatalf("the example itself is copied: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dst, ".leji")); !os.IsNotExist(err) {
		t.Fatalf("the viewer build is left behind; stat .leji: %v", err)
	}
}

func gitInit(t *testing.T, dir string) {
	t.Helper()
	for _, args := range [][]string{
		{"init", "-q"},
		{"config", "user.email", "test@example.com"},
		{"config", "user.name", "Test"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v: %s", args, err, out)
		}
	}
}

func hasRule(fs []findings.Finding, rule string) bool {
	for _, f := range fs {
		if f.Rule == rule {
			return true
		}
	}
	return false
}

func loadM(t *testing.T, dir string) *manifest.Manifest {
	t.Helper()
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatalf("manifest failed to load in %s", dir)
	}
	return m
}

func mustWriteIndex(t *testing.T, dir string, m *manifest.Manifest) indexgen.Result {
	t.Helper()
	result, err := indexgen.WriteIndex(dir, m)
	if err != nil {
		t.Fatalf("WriteIndex: %v", err)
	}
	return result
}

func TestExampleValidatesClean(t *testing.T) {
	result := validateLayer(t, exampleDir(t), false)
	for _, f := range result.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("unexpected error finding: %s %s", f.Rule, f.Message)
		}
	}
}

func TestIndexRoundTripCurrent(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	m := loadM(t, dir)
	mustWriteIndex(t, dir, m)
	check := checkIndex(t, dir, m)
	if check.Stale == nil || *check.Stale {
		t.Fatalf("expected fresh index, stale=%v", check.Stale)
	}
}

func TestIndexGoesStaleOnEdit(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	m := loadM(t, dir)
	mustWriteIndex(t, dir, m)
	f := filepath.Join(dir, "docs", "domain", "glossary.md")
	b, _ := os.ReadFile(f)
	os.WriteFile(f, append(b, []byte("\n- **Refund**: a reversal.\n")...), 0o644)
	check := checkIndex(t, dir, m)
	if check.Stale == nil || !*check.Stale {
		t.Fatal("expected stale index")
	}
	if !hasRule(check.Findings, "index-stale") {
		t.Fatal("expected index-stale finding")
	}
}

func TestIndexIDStableAcrossMove(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	m := loadM(t, dir)
	mustWriteIndex(t, dir, m)
	os.Rename(filepath.Join(dir, "docs", "domain", "glossary.md"),
		filepath.Join(dir, "docs", "domain", "terms.md"))
	result := mustWriteIndex(t, dir, m)
	var moved *indexgen.IndexEntry
	for i := range result.Index.Entries {
		if result.Index.Entries[i].Path == "docs/domain/terms.md" {
			moved = &result.Index.Entries[i]
		}
	}
	if moved == nil || moved.ID != "glossary" {
		t.Fatalf("expected moved id glossary, got %v", moved)
	}
}

func TestGeneratedIndexContentExact(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	m := loadM(t, dir)
	result := mustWriteIndex(t, dir, m)
	got := result.Index.Entries
	if len(got) != 3 {
		t.Fatalf("expected 3 entries, got %d", len(got))
	}
	type want struct {
		id, path, title, category, kind, date, summary, fresh string
	}
	wants := []want{
		{"adopt-leji", "docs/decisions/0001-adopt-leji.md", "Adopt the Leji context layer", "decisions", "record", "2026-06-10", "", ""},
		{"glossary", "docs/domain/glossary.md", "Glossary", "domain", "intent", "", "What invoice, credit note, and settlement mean at Acme.", ""},
		{"system-invariants", "docs/system/invariants.md", "System Invariants", "system", "intent", "", "Money handling, ledger append-only rule, service boundaries.", "2999-01-01"},
	}
	for i, w := range wants {
		e := got[i]
		if e.ID != w.id || e.Path != w.path || e.Title != w.title || e.Category != w.category || e.Summary != w.summary {
			t.Fatalf("entry %d mismatch: %+v vs %+v", i, e, w)
		}
		if e.Kind != w.kind || e.Date != w.date {
			t.Fatalf("entry %d kind/date mismatch: got %s/%q want %s/%q", i, e.Kind, e.Date, w.kind, w.date)
		}
		if w.fresh != "" && (e.Freshness == nil || e.Freshness.ReviewAfter != w.fresh) {
			t.Fatalf("entry %d freshness mismatch: %+v", i, e.Freshness)
		}
	}
}

func TestFreshnessExpired(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	inv := filepath.Join(dir, "docs", "system", "invariants.md")
	b, _ := os.ReadFile(inv)
	os.WriteFile(inv, []byte(regexp.MustCompile(`reviewAfter: [0-9-]+`).ReplaceAllString(string(b), "reviewAfter: 2020-01-01")), 0o644)
	m := loadM(t, dir)
	report := freshness.FreshnessReport(dir, m, false)
	if len(report.Expired) != 1 {
		t.Fatalf("expected 1 expired, got %d", len(report.Expired))
	}
	if report.Findings[0].Rule != "freshness-expired" || report.Findings[0].Severity != findings.Warning {
		t.Fatalf("expected freshness-expired warning, got %+v", report.Findings[0])
	}
	strict := freshness.FreshnessReport(dir, m, true)
	if strict.Findings[0].Severity != findings.Error {
		t.Fatal("expected error under strict")
	}
}

func TestConformanceOverClaimFails(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	mp := filepath.Join(dir, "leji.json")
	b, _ := os.ReadFile(mp)
	os.WriteFile(mp, []byte(replace(string(b), `"claimedLevel": "indexed"`, `"claimedLevel": "governed"`)), 0o644)
	inv := filepath.Join(dir, "docs", "system", "invariants.md")
	ib, _ := os.ReadFile(inv)
	os.WriteFile(inv, []byte(regexp.MustCompile(`freshness:\n  reviewAfter: [0-9-]+\n`).ReplaceAllString(string(ib), "")), 0o644)
	m := loadM(t, dir)
	mustWriteIndex(t, dir, m)
	result, err := conformance.Report(dir, false)
	if err != nil {
		t.Fatalf("conformance: %v", err)
	}
	if result.VerifiedLevel != "indexed" {
		t.Fatalf("expected verified indexed, got %q", result.VerifiedLevel)
	}
	if !hasRule(result.Findings, "conformance-claim") {
		t.Fatal("expected conformance-claim finding")
	}
}

func TestGovernedVerifiesWithProfiles(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	mp := filepath.Join(dir, "leji.json")
	b, _ := os.ReadFile(mp)
	os.WriteFile(mp, []byte(replace(string(b), `"claimedLevel": "indexed"`, `"claimedLevel": "governed"`)), 0o644)
	m := loadM(t, dir)
	mustWriteIndex(t, dir, m)
	result, err := conformance.Report(dir, false)
	if err != nil {
		t.Fatalf("conformance: %v", err)
	}
	if result.VerifiedLevel != "governed" {
		t.Fatalf("expected governed, got %q", result.VerifiedLevel)
	}
	if len(result.Findings) != 0 {
		t.Fatalf("expected no findings, got %v", result.Findings)
	}
}

func TestViewerGeneratesSidebar(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	os.Remove(filepath.Join(dir, "docs", "overview.md")) // drop the example's own overview so the seed runs
	m := loadM(t, dir)
	result, err := viewer.GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	wantWritten := []string{
		".leji/viewer/index.html",
		".leji/viewer/_sidebar.md",
		".leji/viewer/assets/docsify-copy-code.min.js",
		".leji/viewer/assets/docsify-mermaid.js",
		".leji/viewer/assets/docsify-sidebar-collapse.min.css",
		".leji/viewer/assets/docsify-sidebar-collapse.min.js",
		".leji/viewer/assets/docsify.min.js",
		".leji/viewer/assets/leji-logo.svg",
		".leji/viewer/assets/mermaid.min.js",
		".leji/viewer/assets/prism-bash.min.js",
		".leji/viewer/assets/prism-json.min.js",
		".leji/viewer/assets/prism-markdown.min.js",
		".leji/viewer/assets/prism-typescript.min.js",
		".leji/viewer/assets/roboto-mono-400-latin-ext.woff2",
		".leji/viewer/assets/roboto-mono-400-latin.woff2",
		".leji/viewer/assets/roboto-mono-400-vietnamese.woff2",
		".leji/viewer/assets/search.min.js",
		".leji/viewer/assets/source-sans-pro-300-latin-ext.woff2",
		".leji/viewer/assets/source-sans-pro-300-latin.woff2",
		".leji/viewer/assets/source-sans-pro-300-vietnamese.woff2",
		".leji/viewer/assets/source-sans-pro-400-latin-ext.woff2",
		".leji/viewer/assets/source-sans-pro-400-latin.woff2",
		".leji/viewer/assets/source-sans-pro-400-vietnamese.woff2",
		".leji/viewer/assets/source-sans-pro-600-latin-ext.woff2",
		".leji/viewer/assets/source-sans-pro-600-latin.woff2",
		".leji/viewer/assets/source-sans-pro-600-vietnamese.woff2",
		".leji/viewer/assets/third-party-licenses.txt",
		".leji/viewer/assets/viewer-boot.js",
		".leji/viewer/assets/vue-dark.css",
		".leji/viewer/assets/vue.css",
		".leji/viewer/assets/zoom-image.min.js",
		"docs/overview.md",
		".leji/viewer/_manifest.md",
		".leji/viewer/_decisions.md",
		".leji/viewer/_routes.json",
		".leji/viewer/_404.md",
	}
	if len(result.Written) != len(wantWritten) {
		t.Fatalf("unexpected written: %v", result.Written)
	}
	for i, w := range wantWritten {
		if result.Written[i] != w {
			t.Fatalf("unexpected written: %v", result.Written)
		}
	}
	// Mermaid is on by default: the two scripts + their assets are present.
	page0, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	for _, want := range []string{"assets/mermaid.min.js", "assets/docsify-mermaid.js"} {
		if !strings.Contains(string(page0), want) {
			t.Fatalf("expected mermaid wired into index.html by default: %q", want)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, ".leji", "viewer", "assets", "mermaid.min.js")); err != nil {
		t.Fatalf("expected mermaid asset copied by default: %v", err)
	}
	// The content mount is the SDK's value, carried in the config block; the boot
	// script routes from it instead of hardcoding a root, which is what lets the
	// export flavor be relative.
	bootJS, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "assets", "viewer-boot.js"))
	if !strings.Contains(string(bootJS), "basePath: lejiContentBase") {
		t.Fatalf("expected the boot script to route from the generated base, got: %q", bootJS)
	}
	if !strings.Contains(string(page0), `"basePath":"/content/"`) {
		t.Fatal("expected the served flavor to mount content at the app root")
	}
	// Default theming: the Leji mark (in the name HTML, served relative to the page
	// so basePath does not break it), brand green with the mermaid node-text color
	// the SDK computed for it (dark, at 5.14:1 against the accent), and the layer
	// name/title.
	page, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	for _, want := range []string{
		"/assets/leji-logo.svg",
		"\"themeColor\":\"#009F71\"",
		"\"lejiMermaidTextColor\":\"#1a1a1a\"",
		"acme-billing-context",
		"<title>acme-billing-context</title>",
	} {
		if !strings.Contains(string(page), want) {
			t.Fatalf("expected index.html to contain %q", want)
		}
	}
	// A configured accent is computed over too, not just the default: a dark accent
	// flips the mermaid node text to white, end to end through the generator.
	darkDir := copyTree(t, exampleDir(t))
	darkM := loadM(t, darkDir)
	darkAccent := "#164E42"
	darkM.Viewer = &manifest.Viewer{Theme: &manifest.Theme{Primary: &darkAccent}}
	if _, err := viewer.GenerateViewer(darkDir, darkM); err != nil {
		t.Fatalf("GenerateViewer (configured accent): %v", err)
	}
	darkPage, _ := os.ReadFile(filepath.Join(darkDir, ".leji", "viewer", "index.html"))
	for _, want := range []string{
		"\"themeColor\":\"#164E42\"",
		"\"lejiMermaidTextColor\":\"#ffffff\"",
	} {
		if !strings.Contains(string(darkPage), want) {
			t.Fatalf("expected index.html to contain %q", want)
		}
	}
	sidebar, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_sidebar.md"))
	want := "- [🤖 Boot profile](/boot-profile.md)\n- [📄 Manifest](/_manifest.md)\n\n---\n\n" +
		"- **🤖 Agents**\n  - [Agent Core](/agents/core.md)\n  - [Thought Partner (Codex)](/agents/thought-partner.md)\n" +
		"- **📖 Domain**\n  - [Glossary](/domain/glossary.md)\n" +
		"- **⚙️ System**\n  - [Invariants](/system/invariants.md)\n" +
		"- **🧭 Decisions**\n  - [Decisions index](/_decisions.md)\n  - [0001. Adopt the Leji context layer](/decisions/0001-adopt-leji.md)\n"
	if string(sidebar) != want {
		t.Fatalf("sidebar mismatch:\n got=%q\nwant=%q", sidebar, want)
	}
	// Deterministic: regeneration is byte-identical.
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer (regen): %v", err)
	}
	again, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_sidebar.md"))
	if string(again) != want {
		t.Fatalf("regenerated sidebar diverged:\n got=%q\nwant=%q", again, want)
	}
}

func TestViewerBrandConfig(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	m := loadM(t, dir)
	brandTitle := "Acme Billing"
	brandAccent := "#FF6600"
	m.Viewer = &manifest.Viewer{
		Logo:    "assets/brand.svg",
		Theme:   &manifest.Theme{Primary: &brandAccent},
		Title:   &brandTitle,
		Favicon: "assets/icon.svg",
		Pins:    []manifest.ViewerPin{{Path: "docs/domain/glossary.md"}, {Path: "docs/nope.md"}},
	}
	result, err := viewer.GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	page, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	// A relative logo path is served from the content mount; absolute/url is used as-is.
	for _, want := range []string{
		"/content/assets/brand.svg",
		"\"themeColor\":\"#FF6600\"",
		"<title>Acme Billing</title>",
		"href=\"/content/assets/icon.svg\"",
	} {
		if !strings.Contains(string(page), want) {
			t.Fatalf("expected index.html to contain %q", want)
		}
	}
	sidebar, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_sidebar.md"))
	top := strings.SplitN(string(sidebar), "---", 2)[0]
	if !strings.Contains(top, "- [Glossary](/domain/glossary.md)") {
		t.Fatalf("expected the pinned page in the top zone, got: %q", top)
	}
	pinMissing := false
	for _, f := range result.Findings {
		if f.Rule == "viewer-pin-missing" && f.Path == "docs/nope.md" {
			pinMissing = true
		}
	}
	if !pinMissing {
		t.Fatal("expected a missing pin to be surfaced, not silently dropped")
	}
}

func TestBuildSidebarSkipsOutOfRootBootAndRendersPlainEntries(t *testing.T) {
	m := loadM(t, exampleDir(t))
	// Boot profile outside rootPath: relativeToRoot fails, so no boot line.
	m.BootProfilePath = "README.md"
	m.RootPath = "docs/"
	sidebar := viewer.BuildSidebar(m, []viewer.SidebarGroup{
		{
			Label: "💰 Finance",
			Entries: []viewer.SidebarEntry{
				{Rel: "domain/glossary.md", Title: "Glossary"},
				{Rel: "records/status.md", Title: "Status"},
			},
		},
		{Label: "Empty group"},
	}, nil, nil, false)
	if strings.Contains(sidebar, "Boot profile") {
		t.Fatal("expected the out-of-root boot profile to be omitted")
	}
	if !strings.Contains(sidebar, "- **💰 Finance**") {
		t.Fatalf("expected the group label to be the index-file H1, verbatim, bold, got: %q", sidebar)
	}
	if !strings.Contains(sidebar, "  - [Glossary](/domain/glossary.md)") {
		t.Fatalf("expected entries to render as plain links, got: %q", sidebar)
	}
	if strings.Contains(sidebar, "lj-rec") {
		t.Fatalf("expected no record badges in the sidebar (kind and date are page-chip metadata now), got: %q", sidebar)
	}
	if strings.Contains(sidebar, "Empty group") {
		t.Fatal("expected empty groups to be skipped")
	}
}

func TestViewerMermaidDisabled(t *testing.T) {
	dir := copyTree(t, exampleDir(t))
	m := loadM(t, dir)
	disabled := false
	m.Viewer = &manifest.Viewer{Mermaid: &disabled}
	result, err := viewer.GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	page, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if strings.Contains(string(page), "mermaid.min.js") {
		t.Fatal("expected no mermaid script when disabled")
	}
	if strings.Contains(string(page), "docsify-mermaid.js") {
		t.Fatal("expected no mermaid plugin when disabled")
	}
	if _, err := os.Stat(filepath.Join(dir, ".leji", "viewer", "assets", "mermaid.min.js")); err == nil {
		t.Fatal("expected mermaid asset not copied when disabled")
	}
	for _, w := range result.Written {
		if strings.Contains(w, "mermaid") {
			t.Fatalf("expected no mermaid entry in written, got %q", w)
		}
	}
	// The non-mermaid polish plugins still ship.
	if !strings.Contains(string(page), "docsify-copy-code.min.js") {
		t.Fatal("expected copy-code still wired when mermaid is off")
	}
}

func TestInitYesValidatesCleanCore(t *testing.T) {
	dir := t.TempDir()
	result, err := initcmd.InitLayer(initcmd.Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatal(err)
	}
	if !containsStr(result.Written, "leji.json") {
		t.Fatal("leji.json not written")
	}
	// init does not `git init`, so a freshly scaffolded layer in a bare temp dir
	// carries exactly the not-in-git warning; its content is otherwise clean.
	v := validateLayer(t, dir, false)
	for _, f := range v.Findings {
		if f.Rule != "git-required" {
			t.Fatalf("expected only git-required, got %v", v.Findings)
		}
	}
	if len(v.Findings) != 1 {
		t.Fatalf("expected exactly one git-required finding, got %v", v.Findings)
	}
}

func TestInitIndexedVerifiesImmediately(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if _, err := initcmd.InitLayer(initcmd.Options{Dir: dir, Yes: true, Level: "indexed", Name: "acme-context"}); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)
	v := validateLayer(t, dir, false)
	for _, f := range v.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("unexpected error: %s", f.Rule)
		}
	}
	c, cerr := conformance.Report(dir, false)
	if cerr != nil {
		t.Fatalf("conformance: %v", cerr)
	}
	if c.ClaimedLevel != "indexed" || c.VerifiedLevel != "indexed" {
		t.Fatalf("expected indexed/indexed, got %s/%s", c.ClaimedLevel, c.VerifiedLevel)
	}
}

func TestInitRefusesOverwrite(t *testing.T) {
	dir := t.TempDir()
	if _, err := initcmd.InitLayer(initcmd.Options{Dir: dir, Yes: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := initcmd.InitLayer(initcmd.Options{Dir: dir, Yes: true}); err == nil {
		t.Fatal("expected refusal error")
	}
}

func TestChangelogAppendOnlyModifiedEntry(t *testing.T) {
	dir := gitSeedExample(t)
	rel := filepath.Join("docs", "context-changelog.json")
	abs := filepath.Join(dir, rel)
	b, _ := os.ReadFile(abs)
	mod := replace(string(b), "Seeded the billing context layer.", "Rewritten history.")
	if mod == string(b) {
		// Fall back: just change the first summary value if exact text differs.
		mod = replaceFirstSummary(string(b))
	}
	os.WriteFile(abs, []byte(mod), 0o644)
	result := validate.CheckChangelogAppendOnly(dir, "docs/context-changelog.json", false)
	if !hasRule(result.Findings, "changelog-append-only") {
		t.Fatalf("expected changelog-append-only, got %v", result.Findings)
	}
}

func TestChangelogCompactionPasses(t *testing.T) {
	dir := gitSeedExample(t)
	abs := filepath.Join(dir, "docs", "context-changelog.json")
	dropOldestWithCompaction(t, abs)
	result := validate.CheckChangelogAppendOnly(dir, "docs/context-changelog.json", false)
	for _, f := range result.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("unexpected error after valid compaction: %s %s", f.Rule, f.Message)
		}
	}
}

func TestChangelogReorderNotViolation(t *testing.T) {
	dir := gitSeedExample(t)
	abs := filepath.Join(dir, "docs", "context-changelog.json")
	reverseEntries(t, abs)
	result := validate.CheckChangelogAppendOnly(dir, "docs/context-changelog.json", false)
	if hasRule(result.Findings, "changelog-append-only") {
		t.Fatalf("reordering should not violate append-only: %v", result.Findings)
	}
}

// --- intent/records ---

func recordsFixtureDir(t *testing.T) string {
	t.Helper()
	return filepath.Join(repoRoot(t), "fixtures", "valid-records")
}

func kindsByPath(scan layer.CategoryScan) map[string]string {
	out := map[string]string{}
	for _, d := range scan.Docs {
		out[d.RelPath] = d.Kind
	}
	return out
}

func TestRecordsFixtureResolvesKindsByBlockAndFileSelectorOverride(t *testing.T) {
	dir := recordsFixtureDir(t)
	m := loadM(t, dir)
	kinds := kindsByPath(layer.ScanCategories(dir, m))
	if kinds["docs/domain/overview.md"] != "intent" {
		t.Fatalf("overview.md: got %q want intent", kinds["docs/domain/overview.md"])
	}
	if kinds["docs/records/2026-07-03-status.md"] != "record" {
		t.Fatalf("2026-07-03-status.md: got %q want record", kinds["docs/records/2026-07-03-status.md"])
	}
	if kinds["docs/records/ledger.md"] != "record" {
		t.Fatalf("ledger.md: got %q want record", kinds["docs/records/ledger.md"])
	}
	// The file selector beats the record directory selector.
	if kinds["docs/records/escalation-policy.md"] != "intent" {
		t.Fatalf("rates.md: got %q want intent", kinds["docs/records/escalation-policy.md"])
	}
	// Decision-category documents are inherently records.
	if kinds["docs/decisions/0001-adopt-leji.md"] != "record" {
		t.Fatalf("0001-adopt-leji.md: got %q want record", kinds["docs/decisions/0001-adopt-leji.md"])
	}
}

func TestRecordsFrontmatterKindOverridesBlockKindAndInvalidKindErrors(t *testing.T) {
	dir := copyTree(t, recordsFixtureDir(t))
	os.WriteFile(filepath.Join(dir, "docs", "records", "pinned.md"),
		[]byte("---\nkind: intent\n---\n\n# Pinned\n\nA record-directory file declaring itself intent.\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "docs", "domain", "bad.md"),
		[]byte("---\nkind: sometimes\n---\n\n# Bad\n\nInvalid kind value.\n"), 0o644)
	m := loadM(t, dir)
	scan := layer.ScanCategories(dir, m)
	if kinds := kindsByPath(scan); kinds["docs/records/pinned.md"] != "intent" {
		t.Fatalf("pinned.md: got %q want intent", kinds["docs/records/pinned.md"])
	}
	found := false
	for _, f := range scan.Findings {
		if f.Rule == "kind-invalid" && f.Path == "docs/domain/bad.md" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected kind-invalid for docs/domain/bad.md, got %v", scan.Findings)
	}
}

func TestRecordsRouteSeparatesIntentDocumentsFromRecordCandidates(t *testing.T) {
	dir := recordsFixtureDir(t)
	m := loadM(t, dir)
	result, _ := layer.Route(dir, m, layer.RouteInput{
		Paths:      []string{"docs/records/ledger.md"},
		Categories: []string{"domain"},
	})
	docPaths := map[string]bool{}
	for _, d := range result.Documents {
		docPaths[d.Path] = true
		if strings.HasPrefix(d.Path, "docs/records/2") {
			t.Fatalf("records never route as documents: %s", d.Path)
		}
	}
	if !docPaths["docs/domain/overview.md"] {
		t.Fatal("expected docs/domain/overview.md in documents")
	}
	if !docPaths["docs/records/escalation-policy.md"] {
		t.Fatal("the intent-overridden file routes as required context")
	}
	byPath := map[string]layer.RoutedRecord{}
	for _, r := range result.Records {
		byPath[r.Path] = r
	}
	statusDate := "2026-07-03"
	wantStatus := layer.RoutedRecord{Path: "docs/records/2026-07-03-status.md", Category: "domain", Date: &statusDate, Required: false}
	if got, ok := byPath["docs/records/2026-07-03-status.md"]; !ok || !reflect.DeepEqual(got, wantStatus) {
		t.Fatalf("status record mismatch: got %+v want %+v", got, wantStatus)
	}
	wantLedger := layer.RoutedRecord{Path: "docs/records/ledger.md", Category: "domain", Date: nil, Required: true}
	if got, ok := byPath["docs/records/ledger.md"]; !ok || !reflect.DeepEqual(got, wantLedger) {
		t.Fatalf("ledger record mismatch: got %+v want %+v", got, wantLedger)
	}
	// Decision records route via `decisions`, never as generic records.
	if _, ok := byPath["docs/decisions/0001-adopt-leji.md"]; ok {
		t.Fatal("decision record must not appear in records")
	}
}

func TestRecordsFreshnessSkipsRecordsAndIndexCarriesKindAndDates(t *testing.T) {
	dir := recordsFixtureDir(t)
	m := loadM(t, dir)
	report := freshness.FreshnessReport(dir, m, false)
	if report.Declared != 0 {
		t.Fatalf("no intent doc in the fixture declares a horizon; declared=%d", report.Declared)
	}
	// Generate on a copy so the fixture stays pristine.
	copyDir := copyTree(t, dir)
	result := mustWriteIndex(t, copyDir, loadM(t, copyDir))
	entries := map[string]indexgen.IndexEntry{}
	for _, e := range result.Index.Entries {
		entries[e.Path] = e
	}
	if e := entries["docs/records/2026-07-03-status.md"]; e.Kind != "record" || e.Date != "2026-07-03" {
		t.Fatalf("status entry: got kind %q date %q", e.Kind, e.Date)
	}
	if e := entries["docs/records/ledger.md"]; e.Kind != "record" || e.Date != "" {
		t.Fatalf("ledger entry: got kind %q date %q", e.Kind, e.Date)
	}
	if e := entries["docs/records/escalation-policy.md"]; e.Kind != "intent" {
		t.Fatalf("rates entry: got kind %q", e.Kind)
	}
}

func TestRecordsFullyDisplacedBroadSelectorReportedAsShadowed(t *testing.T) {
	dir := copyTree(t, recordsFixtureDir(t))
	// Shrink the record directory to only the file the intent selector steals.
	os.Remove(filepath.Join(dir, "docs", "records", "2026-07-03-status.md"))
	os.Remove(filepath.Join(dir, "docs", "records", "ledger.md"))
	m := loadM(t, dir)
	report := statusReport(t, dir, m)
	want := []statuscmd.ShadowedSelector{{IndexFile: "docs/context/domain.md", Path: "docs/records/"}}
	if !reflect.DeepEqual(report.Shadowed, want) {
		t.Fatalf("shadowed mismatch: got %+v want %+v", report.Shadowed, want)
	}
}

func replace(s, old, new string) string {
	out := ""
	i := 0
	for {
		j := indexOfStr(s[i:], old)
		if j < 0 {
			out += s[i:]
			break
		}
		out += s[i:i+j] + new
		i += j + len(old)
	}
	return out
}

func indexOfStr(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

func containsStr(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// --- gate helpers -------------------------------------------------------------
// These commands now carry an error channel, because an operational read failure on
// an allowed path propagates instead of being swallowed (the reference throws it).
// A test that does not construct such a failure asserts there is none.

func validateLayer(t *testing.T, root string, content bool) validate.Result {
	t.Helper()
	res, err := validate.ValidateLayer(root, content)
	if err != nil {
		t.Fatalf("ValidateLayer(%s): %v", root, err)
	}
	return res
}

func checkIndex(t *testing.T, root string, m *manifest.Manifest) indexgen.Result {
	t.Helper()
	res, err := indexgen.CheckIndex(root, m)
	if err != nil {
		t.Fatalf("CheckIndex(%s): %v", root, err)
	}
	return res
}

func statusReport(t *testing.T, root string, m *manifest.Manifest) statuscmd.Report {
	t.Helper()
	res, err := statuscmd.StatusReport(root, m)
	if err != nil {
		t.Fatalf("StatusReport(%s): %v", root, err)
	}
	return res
}

func compactChangelog(t *testing.T, root string, m *manifest.Manifest, opts changelog.CompactOptions) changelog.CompactResult {
	t.Helper()
	res, err := changelog.CompactChangelog(root, m, opts)
	if err != nil {
		t.Fatalf("CompactChangelog(%s): %v", root, err)
	}
	return res
}

// fixtureSidebarGroups builds a fixture layer's spine groups the way a
// generation pass builds them: every governed document handed over as an index
// entry. Read-only, so the fixture stays pristine.
func fixtureSidebarGroups(t *testing.T, name string) (*manifest.Manifest, []viewer.SidebarGroup) {
	t.Helper()
	dir := filepath.Join(repoRoot(t), "fixtures", name)
	m := loadM(t, dir)
	var entries []indexgen.IndexEntry
	for _, d := range layer.ScanCategories(dir, m).Docs {
		entries = append(entries, indexgen.IndexEntry{Path: d.RelPath, Title: d.RelPath})
	}
	return m, viewer.BuildSidebarGroups(dir, m, entries)
}

func groupRels(t *testing.T, groups []viewer.SidebarGroup, label string) []string {
	t.Helper()
	for _, g := range groups {
		if g.Label == label {
			rels := make([]string, 0, len(g.Entries))
			for _, e := range g.Entries {
				rels = append(rels, e.Rel)
			}
			return rels
		}
	}
	t.Fatalf("no group labeled %q", label)
	return nil
}

func TestSidebarOrderFollowsTheIndexFile(t *testing.T) {
	_, groups := fixtureSidebarGroups(t, "valid-sidebar-order")
	// docs/context/domain.md declares zebra.md, then docs/domain/nested/, then
	// apple.md. The directory entry holds one position and the two documents it
	// expands to fill that position in path byte order.
	want := []string{"domain/zebra.md", "domain/nested/alpha.md", "domain/nested/beta.md", "domain/apple.md"}
	if got := groupRels(t, groups, "Domain context"); !reflect.DeepEqual(got, want) {
		t.Fatalf("declared order: got %v, want %v", got, want)
	}
}

func TestSidebarOrderMergesWholeContributions(t *testing.T) {
	_, groups := fixtureSidebarGroups(t, "valid-sidebar-order")
	// The system index (canonically the earlier category) declares rules, limits
	// and naming at positions 0, 1 and 2; the governance index declares approvals
	// at position 0. Positions are numbered per index file, so approvals still
	// renders last: contributions concatenate and nothing sorts across them.
	want := []string{"shared/rules.md", "shared/limits.md", "shared/naming.md", "shared/approvals.md"}
	if got := groupRels(t, groups, "Shared context"); !reflect.DeepEqual(got, want) {
		t.Fatalf("cross-category merge: got %v, want %v", got, want)
	}
}

func TestSidebarOrderSubgroupAtFirstMemberAndBrowseZoneAlphabetical(t *testing.T) {
	m, groups := fixtureSidebarGroups(t, "valid-sidebar-order")
	sidebar := viewer.BuildSidebar(m, groups, []viewer.TreeNode{
		{Rel: "zeta.md", Title: "Zeta"},
		{Rel: "alpha.md", Title: "Alpha"},
	}, nil, false)
	want := strings.Join([]string{
		"- **Domain context**",
		"  - [Zebra](/domain/zebra.md)",
		"  - **Nested**",
		"    - [Alpha](/domain/nested/alpha.md)",
		"    - [Beta](/domain/nested/beta.md)",
		"  - [Apple](/domain/apple.md)",
	}, "\n")
	if !strings.Contains(sidebar, want) {
		t.Fatalf("expected the nested directory between the two files, where its first member was declared, got: %q", sidebar)
	}
	// The reference tree is nobody's curated order, so it keeps sorting by name:
	// fed zeta before alpha, it still renders alpha first.
	browse := strings.Join([]string{"- **Reference**", "  - [Alpha](/alpha.md)", "  - [Zeta](/zeta.md)"}, "\n")
	if !strings.Contains(sidebar, browse) {
		t.Fatalf("expected the browse zone untouched by the curated ordering, got: %q", sidebar)
	}
}

func TestSidebarOrderHoistedDirectoryKeepsItsDeclaredPlace(t *testing.T) {
	m, groups := fixtureSidebarGroups(t, "valid-sidebar-order")
	sidebar := viewer.BuildSidebar(m, groups, nil, nil, false)
	// docs/context/practice.md is labeled "Business" and declares
	// docs/business/pricing.md, then the root-level docs/middle.md, then
	// docs/business/accounts.md. The label hoists the business/ level away, so its
	// two documents become siblings of middle.md and hold the places the index gave
	// them around it. Merging that level in after the fact and sorting by name
	// would render Accounts, Middle, Pricing: the exact reversal.
	want := strings.Join([]string{
		"- **Business**",
		"  - [Pricing](/business/pricing.md)",
		"  - [Middle](/middle.md)",
		"  - [Accounts](/business/accounts.md)",
	}, "\n")
	if !strings.Contains(sidebar, want) {
		t.Fatalf("expected the hoisted members to interleave with the root-level one at their declared positions, got: %q", sidebar)
	}
}

func TestSidebarOrderTakesTheWinningSelectorPosition(t *testing.T) {
	_, groups := fixtureSidebarGroups(t, "valid-records")
	// valid-records declares docs/domain/ (position 0), docs/records/ (position 1)
	// and then docs/records/escalation-policy.md (position 2) to override that
	// file's kind. The file selector wins the document, so its position is the
	// file selector's and the override renders after the directory it carved out of.
	want := []string{
		"domain/overview.md",
		"records/2026-07-03-status.md",
		"records/ledger.md",
		"records/escalation-policy.md",
	}
	if got := groupRels(t, groups, "Domain context"); !reflect.DeepEqual(got, want) {
		t.Fatalf("winning-selector position: got %v, want %v", got, want)
	}
}

func TestAssignmentOrderSpendsFailedExpansionsAndCompactsBadLines(t *testing.T) {
	// The convention _sidebar.md parity cannot observe, pinned directly: positions
	// enumerate PARSED entries, so a malformed, invalid or duplicate line spends no
	// place, while an entry that parsed and then failed to expand does spend its
	// own. The index below parses to four entries, and good3 lands at 3 rather than
	// at its sixth line: the three rejected lines cost nothing, the missing file costs one.
	dir := t.TempDir()
	writeFixtureFile(t, dir, "leji.json", `{"leji":"1.0","name":"fixture","rootPath":"docs/","bootProfilePath":"docs/boot-profile.md","categories":{"domain":{"indexes":["docs/context/domain.md"]}},"owners":{"primary":{"name":"Fixture Owner"}}}`)
	writeFixtureFile(t, dir, "docs/boot-profile.md", "# Boot Profile\n\n## Identity\n\nA fixture.\n")
	for _, n := range []string{"good1", "good2", "good3"} {
		writeFixtureFile(t, dir, "docs/domain/"+n+".md", "# "+n+"\n\nbody\n")
	}
	writeFixtureFile(t, dir, "docs/context/domain.md", strings.Join([]string{
		"# Domain context",
		"",
		"```leji-index",
		"- path: docs/domain/good1.md",   // parsed, expands         -> pos 0
		"- path: docs/domain/missing.md", // parsed, expansion fails -> spends pos 1
		"- path: docs/domain/good2.md",   // parsed, expands         -> pos 2
		"- path: docs/domain/good1.md",   // duplicate: no entry, spends nothing
		"- path: ",                       // no path: no entry, spends nothing
		"not an entry line",              // malformed: no entry, spends nothing
		"- path: docs/domain/good3.md",   // parsed, expands         -> pos 3
		"```",
		"",
	}, "\n"))
	m := loadM(t, dir)
	res := layer.ResolveCategoryAssignments(dir, m, false)
	for path, wantOrder := range map[string]int{
		"docs/domain/good1.md": 0,
		"docs/domain/good2.md": 2,
		"docs/domain/good3.md": 3,
	} {
		a, ok := res.Assignments[path]
		if !ok {
			t.Fatalf("%s is not governed", path)
		}
		if a.Order != wantOrder {
			t.Fatalf("%s: Order = %d, want %d", path, a.Order, wantOrder)
		}
	}
}

func writeFixtureFile(t *testing.T, dir, rel, content string) {
	t.Helper()
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", abs, err)
	}
	if err := os.WriteFile(abs, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", abs, err)
	}
}

// --- viewer.theme.appearance ------------------------------------------------
//
// The scheme a layer names reaches the reader through three places in one page:
// the stamp on the root element (which the boot script reads and the reader's
// system cannot move), the color-scheme meta (the browser's own canvas, form
// controls, and scrollbars), and the link that loads the dark half of the
// palette. All three are asserted together, for every value the field takes and
// for one it does not, because a page carrying two of the three is a page whose
// chrome and content disagree.

// appearanceCase is what one value of `viewer.theme.appearance` puts on the page.
// darkSheet is the `media` attribute the dark stylesheet is linked with, and the
// empty string means a page that links no dark sheet at all.
type appearanceCase struct {
	// declared is the manifest's value; nil for a layer carrying no such key. One
	// case declares a value the schema's enum refuses, which is the point of it: a
	// value that reaches the generator anyway takes the system route.
	declared    *string
	label       string
	stamp       string
	colorScheme string
	darkSheet   string
}

// appearanceSurfaces reads the three surfaces back off a generated page, so a case
// states what it expects rather than matching substrings one at a time.
func appearanceSurfaces(t *testing.T, page string) (stamp, colorScheme, darkSheet string) {
	t.Helper()
	if m := regexp.MustCompile(`<html[^>]*\sdata-appearance="([^"]*)"`).FindStringSubmatch(page); m != nil {
		stamp = m[1]
	}
	m := regexp.MustCompile(`<meta name="color-scheme" content="([^"]*)" />`).FindStringSubmatch(page)
	if m == nil {
		t.Fatal("the page declares no color-scheme meta")
	}
	colorScheme = m[1]
	if !strings.Contains(page, `<link rel="stylesheet" href="assets/vue.css" />`) {
		t.Fatal("the page links no light stylesheet")
	}
	// Matched as the pair it is: the dark sheet's link immediately follows the light
	// sheet's, which is the cascade position keeping their compensations at the weight
	// the shell expects.
	pair := regexp.MustCompile(`<link rel="stylesheet" href="assets/vue\.css" />\n` +
		`      <link rel="stylesheet" href="assets/vue-dark\.css" media="([^"]*)" />\n`)
	if m := pair.FindStringSubmatch(page); m != nil {
		darkSheet = m[1]
	}
	return stamp, colorScheme, darkSheet
}

// A layer that names a color scheme stamps the page it names, in both flavors; one
// that names none, or names a value the schema refuses, renders a page that follows
// the reader's system.
func TestViewerAppearanceStampsThePage(t *testing.T) {
	declared := func(v string) *string { return &v }
	cases := []appearanceCase{
		// Absent and `system` are the same page: identical markup, which follows
		// the reader's system rather than naming a scheme of its own.
		{declared: nil, label: "absent", stamp: "", colorScheme: "light dark", darkSheet: "(prefers-color-scheme: dark)"},
		{declared: declared("system"), label: "system", stamp: "", colorScheme: "light dark", darkSheet: "(prefers-color-scheme: dark)"},
		// A named scheme is rendered on every system: light links no dark sheet, and
		// dark links it unconditionally.
		{declared: declared("light"), label: "light", stamp: "light", colorScheme: "light", darkSheet: ""},
		{declared: declared("dark"), label: "dark", stamp: "dark", colorScheme: "dark", darkSheet: "all"},
		// The enum refuses this one, and every CLI path validates before it
		// generates. Reaching the generator anyway (a direct SDK call) is the system
		// route, and is not a finding of the generator's own: the schema is the
		// validation.
		{declared: declared("midnight"), label: "midnight", stamp: "", colorScheme: "light dark", darkSheet: "(prefers-color-scheme: dark)"},
	}
	dir := copyTree(t, exampleDir(t))
	for _, c := range cases {
		m := loadM(t, dir)
		if m.Viewer == nil {
			m.Viewer = &manifest.Viewer{}
		}
		m.Viewer.Theme = &manifest.Theme{Appearance: c.declared}

		// Both flavors come from one page builder, so both are read: an export that
		// lost the stamp would be a viewer nobody could see through the served one.
		res, err := viewer.GenerateViewer(dir, m)
		if err != nil {
			t.Fatalf("%s: GenerateViewer: %v", c.label, err)
		}
		for _, f := range res.Findings {
			if strings.HasPrefix(f.Rule, "viewer-theme") {
				t.Fatalf("%s: raised %s, want no theme finding of its own", c.label, f.Rule)
			}
		}
		if _, err := export.BuildViewer(dir, m, "", export.Options{}); err != nil {
			t.Fatalf("%s: BuildViewer: %v", c.label, err)
		}
		for _, flavor := range []struct{ name, path string }{
			{"served", filepath.Join(dir, ".leji", "viewer", "index.html")},
			{"exported", filepath.Join(dir, ".leji", "dist", "index.html")},
		} {
			bytes, err := os.ReadFile(flavor.path)
			if err != nil {
				t.Fatalf("%s, %s: %v", c.label, flavor.name, err)
			}
			stamp, colorScheme, darkSheet := appearanceSurfaces(t, string(bytes))
			if stamp != c.stamp || colorScheme != c.colorScheme || darkSheet != c.darkSheet {
				t.Fatalf("%s, %s: stamp %q, meta %q, dark sheet %q; want %q, %q, %q",
					c.label, flavor.name, stamp, colorScheme, darkSheet, c.stamp, c.colorScheme, c.darkSheet)
			}
		}
	}
}
