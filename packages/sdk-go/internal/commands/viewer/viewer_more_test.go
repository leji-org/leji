package viewer

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

func exampleCopy(t *testing.T) string {
	t.Helper()
	wd, _ := os.Getwd()
	src := filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo")
	dst := t.TempDir()
	if err := os.CopyFS(dst, withoutLeji{os.DirFS(src)}); err != nil {
		t.Fatalf("copy example: %v", err)
	}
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

// writeUnder writes rel (forward-slashed, repo-relative) under dir, creating its
// parent directories.
func writeUnder(t *testing.T, dir, rel, text string) {
	t.Helper()
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("mkdir for %s: %v", rel, err)
	}
	if err := os.WriteFile(abs, []byte(text), 0o644); err != nil {
		t.Fatalf("write %s: %v", rel, err)
	}
}

func TestGenerateViewerProjectsViewer(t *testing.T) {
	dir := exampleCopy(t)
	os.Remove(filepath.Join(dir, "docs", "overview.md")) // drop the example's own overview so the seed runs
	m := manifest.LoadManifest(dir).Manifest
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	if res.Entries == 0 {
		t.Fatal("expected indexed entries, got 0")
	}
	for _, name := range []string{"index.html", "_sidebar.md"} {
		if _, err := os.Stat(filepath.Join(dir, ".leji", "viewer", name)); err != nil {
			t.Fatalf("expected generated %s under the viewer dir: %v", name, err)
		}
	}
	wantAssets := []string{
		"docsify-copy-code.min.js",
		"docsify-mermaid.js",
		"docsify-sidebar-collapse.min.css",
		"docsify-sidebar-collapse.min.js",
		"docsify.min.js",
		"leji-logo.svg",
		"mermaid.min.js",
		"prism-bash.min.js",
		"prism-json.min.js",
		"prism-markdown.min.js",
		"prism-typescript.min.js",
		"roboto-mono-400-latin-ext.woff2",
		"roboto-mono-400-latin.woff2",
		"roboto-mono-400-vietnamese.woff2",
		"search.min.js",
		"source-sans-pro-300-latin-ext.woff2",
		"source-sans-pro-300-latin.woff2",
		"source-sans-pro-300-vietnamese.woff2",
		"source-sans-pro-400-latin-ext.woff2",
		"source-sans-pro-400-latin.woff2",
		"source-sans-pro-400-vietnamese.woff2",
		"source-sans-pro-600-latin-ext.woff2",
		"source-sans-pro-600-latin.woff2",
		"source-sans-pro-600-vietnamese.woff2",
		"third-party-licenses.txt",
		"viewer-boot.js",
		"vue-dark.css",
		"vue.css",
		"zoom-image.min.js",
	}
	rootDir := strings.TrimRight(m.RootPath, "/")
	// The chrome lives in the unified root `.leji/`, whatever rootPath is.
	viewerRel := ".leji/viewer"
	want := []string{
		viewerRel + "/index.html",
		viewerRel + "/_sidebar.md",
	}
	for _, a := range wantAssets {
		want = append(want, viewerRel+"/assets/"+a)
	}
	want = append(want, rootDir+"/overview.md")
	want = append(want, viewerRel+"/_manifest.md")
	want = append(want, viewerRel+"/_decisions.md")
	want = append(want, viewerRel+"/_routes.json")
	want = append(want, viewerRel+"/_404.md")
	if len(res.Written) != len(want) {
		t.Fatalf("written = %v, want %v", res.Written, want)
	}
	for i := range want {
		if res.Written[i] != want[i] {
			t.Fatalf("written[%d] = %q, want %q", i, res.Written[i], want[i])
		}
	}
	viewer := filepath.Join(dir, ".leji", "viewer")
	html, err := os.ReadFile(filepath.Join(viewer, "index.html"))
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}
	if !strings.Contains(string(html), `"homepage":"overview.md"`) {
		t.Fatal("expected the overview to be the homepage")
	}
	// Mermaid is on by default: the two scripts + their assets are present.
	for _, s := range []string{"assets/mermaid.min.js", "assets/docsify-mermaid.js"} {
		if !strings.Contains(string(html), s) {
			t.Fatalf("expected %q wired into index.html by default", s)
		}
	}
	if _, err := os.Stat(filepath.Join(viewer, "assets", "mermaid.min.js")); err != nil {
		t.Fatalf("expected mermaid asset copied by default: %v", err)
	}
}

func TestGenerateViewerMermaidDisabled(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	disabled := false
	m.Viewer = &manifest.Viewer{Mermaid: &disabled}
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	viewer := filepath.Join(dir, ".leji", "viewer")
	html, err := os.ReadFile(filepath.Join(viewer, "index.html"))
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}
	if strings.Contains(string(html), "mermaid.min.js") {
		t.Fatal("expected no mermaid script when disabled")
	}
	if strings.Contains(string(html), "docsify-mermaid.js") {
		t.Fatal("expected no mermaid plugin when disabled")
	}
	if _, err := os.Stat(filepath.Join(viewer, "assets", "mermaid.min.js")); err == nil {
		t.Fatal("expected mermaid asset not copied when disabled")
	}
	for _, w := range res.Written {
		if strings.Contains(w, "mermaid") {
			t.Fatalf("expected no mermaid entry in written, got %q", w)
		}
	}
	if !strings.Contains(string(html), "docsify-copy-code.min.js") {
		t.Fatal("expected copy-code still wired when mermaid is off")
	}
}

func TestBuildSidebarProjection(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	idx, err := indexgen.WriteIndex(dir, m)
	if err != nil || idx.Index == nil {
		t.Fatalf("WriteIndex: %v", err)
	}
	sb := BuildSidebar(m, BuildSidebarGroups(dir, m, idx.Index.Entries), nil, nil, false)
	if !strings.Contains(sb, "](") {
		t.Fatalf("expected markdown links in the sidebar, got: %s", sb)
	}
	if !strings.Contains(sb, "glossary") {
		t.Fatalf("expected the glossary doc to appear in the sidebar, got: %s", sb)
	}
}

func TestBuildSidebarGroupsLabelsAGovernedProfileByName(t *testing.T) {
	wd, _ := os.Getwd()
	src := filepath.Join(wd, "..", "..", "..", "..", "..", "fixtures", "valid-sidebar-profile-label")
	// groupsOf builds the sidebar of a fixture copy whose governed profile's name is
	// rewritten to the YAML value given; an empty one keeps the fixture's.
	groupsOf := func(t *testing.T, name string) map[string][]SidebarEntry {
		t.Helper()
		dir := t.TempDir()
		if err := os.CopyFS(dir, withoutLeji{os.DirFS(src)}); err != nil {
			t.Fatalf("copy fixture: %v", err)
		}
		if name != "" {
			profile := filepath.Join(dir, "docs", "roles", "planner.md")
			text, err := os.ReadFile(profile)
			if err != nil {
				t.Fatalf("read profile: %v", err)
			}
			blanked := strings.Replace(string(text), "name: Plan Writer", "name: "+name, 1)
			if err := os.WriteFile(profile, []byte(blanked), 0o644); err != nil {
				t.Fatalf("write profile: %v", err)
			}
		}
		m := manifest.LoadManifest(dir).Manifest
		idx, err := indexgen.WriteIndex(dir, m)
		if err != nil || idx.Index == nil {
			t.Fatalf("WriteIndex: %v", err)
		}
		byLabel := map[string][]SidebarEntry{}
		for _, g := range BuildSidebarGroups(dir, m, idx.Index.Entries) {
			byLabel[g.Label] = g.Entries
		}
		return byLabel
	}

	groups := groupsOf(t, "")
	// docs/roles/planner.md is bound in `agents` and claimed by the governance
	// index; its frontmatter name labels it, as the Agents group labels a profile.
	// The plain document beside it keeps the filename label.
	wantRoles := []SidebarEntry{{Rel: "roles/planner.md", Title: "Plan Writer"}, {Rel: "roles/charter.md", Title: "Charter"}}
	if !slices.Equal(groups["Roles"], wantRoles) {
		t.Fatalf("Roles entries: got %v, want %v", groups["Roles"], wantRoles)
	}
	// The Agents group keeps its members, the bound profile outside the directory
	// not among them.
	wantAgents := []SidebarEntry{{Rel: "agents/reviewer.md", Title: "Release Reviewer"}}
	if !slices.Equal(groups["🤖 Agents"], wantAgents) {
		t.Fatalf("Agents entries: got %v, want %v", groups["🤖 Agents"], wantAgents)
	}
	// A governed profile whose name is blank falls back to the filename.
	if roles := groupsOf(t, `" "`)["Roles"]; len(roles) == 0 || roles[0].Title != "Planner" {
		t.Fatalf("blank name: got Roles entries %v, want the first titled Planner", roles)
	}
	// So does one whose name is a lone BOM: the reference blank-checks with JS
	// `.trim()`, which strips U+FEFF.
	if roles := groupsOf(t, "\ufeff")["Roles"]; len(roles) == 0 || roles[0].Title != "Planner" {
		t.Fatalf("BOM-only name: got Roles entries %q, want the first titled Planner", roles)
	}
}

// The four label trims are the reference's JS `.trim()`, which strips U+FEFF where
// strings.TrimSpace keeps it.
func TestSidebarLabelTrimsMatchTheReference(t *testing.T) {
	wd, _ := os.Getwd()
	src := filepath.Join(wd, "..", "..", "..", "..", "..", "fixtures", "valid-sidebar-profile-label")
	// groupsOf builds the sidebar of a fixture copy with one file rewritten.
	groupsOf := func(t *testing.T, rel string, rewrite func(string) string) map[string][]SidebarEntry {
		t.Helper()
		dir := t.TempDir()
		if err := os.CopyFS(dir, withoutLeji{os.DirFS(src)}); err != nil {
			t.Fatalf("copy fixture: %v", err)
		}
		target := filepath.Join(dir, filepath.FromSlash(rel))
		text, err := os.ReadFile(target)
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		if err := os.WriteFile(target, []byte(rewrite(string(text))), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
		m := manifest.LoadManifest(dir).Manifest
		idx, err := indexgen.WriteIndex(dir, m)
		if err != nil || idx.Index == nil {
			t.Fatalf("WriteIndex: %v", err)
		}
		byLabel := map[string][]SidebarEntry{}
		for _, g := range BuildSidebarGroups(dir, m, idx.Index.Entries) {
			byLabel[g.Label] = g.Entries
		}
		return byLabel
	}
	m := &manifest.Manifest{RootPath: "docs/", BootProfilePath: "docs/boot-profile.md"}
	linesOf := func(g SidebarGroup) []string {
		return strings.Split(BuildSidebar(m, []SidebarGroup{g}, nil, nil, false), "\n")
	}

	t.Run("a governed document whose title is a lone BOM falls back to the filename", func(t *testing.T) {
		roles := groupsOf(t, "docs/roles/charter.md", func(s string) string { return "---\ntitle: \ufeff\n---\n" + s })["Roles"]
		want := SidebarEntry{Rel: "roles/charter.md", Title: "Charter"}
		if len(roles) < 2 || roles[1] != want {
			t.Fatalf("got Roles entries %q, want the second %q", roles, want)
		}
	})
	t.Run("an index file's H1 ending in a BOM labels its group without it", func(t *testing.T) {
		groups := groupsOf(t, "docs/context/governance.md", func(s string) string {
			return strings.Replace(s, "# Roles\n", "# Roles\ufeff\n", 1)
		})
		want := []SidebarEntry{{Rel: "roles/planner.md", Title: "Plan Writer"}, {Rel: "roles/charter.md", Title: "Charter"}}
		if !slices.Equal(groups["Roles"], want) {
			t.Fatalf("got groups %q, want Roles holding %q", groups, want)
		}
	})
	t.Run("an index file's H1 is matched as the reference's regex matches it", func(t *testing.T) {
		// JS `\s` matches U+00A0 and not U+0085, where RE2's `\s` matches neither:
		// `#` then U+00A0 is an H1, and the U+0085 after `# ` stays in the label.
		want := []SidebarEntry{{Rel: "roles/planner.md", Title: "Plan Writer"}, {Rel: "roles/charter.md", Title: "Charter"}}
		for _, c := range []struct{ h1, label string }{{"#\u00a0Roles\n", "Roles"}, {"# \u0085Roles\n", "\u0085Roles"}} {
			groups := groupsOf(t, "docs/context/governance.md", func(s string) string {
				return strings.Replace(s, "# Roles\n", c.h1, 1)
			})
			if !slices.Equal(groups[c.label], want) {
				t.Errorf("H1 %q: got groups %q, want %q holding %q", c.h1, groups, c.label, want)
			}
		}
	})
	t.Run("a group directory ending in a BOM prettifies without it", func(t *testing.T) {
		lines := linesOf(SidebarGroup{Label: "Roles", Entries: []SidebarEntry{
			{Rel: "roles/a.md", Title: "A"},
			{Rel: "roles/sub\ufeff/b.md", Title: "B"},
		}})
		if !slices.Contains(lines, "  - **Sub**") || slices.ContainsFunc(lines, func(l string) bool { return strings.Contains(l, "Sub\ufeff") }) {
			t.Fatalf("want the directory labeled Sub without the BOM, got %q", lines)
		}
	})
	t.Run("a group label ending in a BOM still hoists its matching directory", func(t *testing.T) {
		// A pin: the label key drops every character but letters, digits and spaces
		// before it trims, so the BOM is gone either way.
		lines := linesOf(SidebarGroup{Label: "Roles\ufeff", Entries: []SidebarEntry{
			{Rel: "roles/roles/a.md", Title: "A"},
			{Rel: "roles/b.md", Title: "B"},
		}})
		if slices.Contains(lines, "  - **Roles**") || !slices.Contains(lines, "  - [A](/roles/roles/a.md)") {
			t.Fatalf("want the roles level hoisted and A at the first indent, got %q", lines)
		}
	})
	t.Run("an index file's `#` line with nothing after it is no heading", func(t *testing.T) {
		members := []string{"roles/planner.md", "roles/charter.md"}
		label := func(entries map[string][]SidebarEntry) (string, bool) {
			for l, es := range entries {
				var rels []string
				for _, e := range es {
					rels = append(rels, e.Rel)
				}
				if slices.Equal(rels, members) {
					return l, true
				}
			}
			return "", false
		}
		governance := "docs/context/governance.md"
		for _, c := range []struct {
			input   string
			rewrite func(string) string
			want    string
		}{
			{"#   , then prose", func(s string) string { return strings.Replace(s, "# Roles\n", "#   \n", 1) }, "governance"},
			{`#   \n# Roles`, func(s string) string { return strings.Replace(s, "# Roles\n", "#   \n# Roles\n", 1) }, "Roles"},
			{`#\nRoles`, func(s string) string { return strings.Replace(s, "# Roles\n", "#\nRoles\n", 1) }, "governance"},
			{"the body ends in #   ", func(s string) string { return strings.Replace(s, "# Roles\n", "", 1) + "#   " }, "governance"},
		} {
			if got, ok := label(groupsOf(t, governance, c.rewrite)); !ok || got != c.want {
				t.Errorf("%s: got label %q (found %v), want %q", c.input, got, ok, c.want)
			}
		}
		// An index file moved to a name that prettifies to nothing labels its group with the name.
		for _, c := range []struct{ name, want string }{{"--.md", "--"}, {".md", ".md"}} {
			dir := t.TempDir()
			if err := os.CopyFS(dir, withoutLeji{os.DirFS(src)}); err != nil {
				t.Fatalf("copy fixture: %v", err)
			}
			moved := "docs/context/" + c.name
			text, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(governance)))
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, filepath.FromSlash(moved)), []byte(strings.Replace(string(text), "# Roles\n", "#   \n", 1)), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(filepath.Join(dir, filepath.FromSlash(governance))); err != nil {
				t.Fatal(err)
			}
			manifestPath := filepath.Join(dir, "leji.json")
			raw, err := os.ReadFile(manifestPath)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(manifestPath, []byte(strings.Replace(string(raw), `"`+governance+`"`, `"`+moved+`"`, 1)), 0o644); err != nil {
				t.Fatal(err)
			}
			mm := manifest.LoadManifest(dir).Manifest
			if mm == nil {
				t.Fatalf("the manifest naming %s must load", moved)
			}
			idx, err := indexgen.WriteIndex(dir, mm)
			if err != nil || idx.Index == nil {
				t.Fatalf("WriteIndex: %v", err)
			}
			byLabel := map[string][]SidebarEntry{}
			for _, g := range BuildSidebarGroups(dir, mm, idx.Index.Entries) {
				byLabel[g.Label] = g.Entries
			}
			if got, ok := label(byLabel); !ok || got != c.want {
				t.Errorf("%s: #   , then prose: got label %q (found %v), want %q", moved, got, ok, c.want)
			}
		}
	})
}

func TestGenerateViewerSeedsOverviewWithEmptyMarkers(t *testing.T) {
	dir := exampleCopy(t)
	os.Remove(filepath.Join(dir, "docs", "overview.md")) // drop the example's own overview so the seed runs
	m := manifest.LoadManifest(dir).Manifest
	if _, err := GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	overview := filepath.Join(dir, m.RootPath, "overview.md")
	text, err := os.ReadFile(overview)
	if err != nil {
		t.Fatalf("expected overview.md seeded at the content root: %v", err)
	}
	s := string(text)
	if !strings.Contains(s, "# "+m.Name) {
		t.Fatalf("expected the overview titled with the layer name, got: %s", s)
	}
	if !strings.Contains(s, "<!-- leji:generated-map:start -->") {
		t.Fatal("expected the map markers")
	}
	// The map is derived from the index, so the seed carries the placement mark and
	// one line saying where the map comes from, never a copy of the map itself.
	between := strings.SplitN(s, "<!-- leji:generated-map:start -->\n", 2)[1]
	between = strings.SplitN(between, "\n<!-- leji:generated-map:end -->", 2)[0]
	if between != "<!-- the layer map is rendered here by the viewer and by leji export -->" {
		t.Fatalf("expected the markers to wrap exactly the rendering note, got: %q", between)
	}
	if strings.Contains(s, "```mermaid\nflowchart LR") {
		t.Fatal("expected no map written into the source file")
	}
	if !strings.Contains(s, "this file is never rewritten") {
		t.Fatal("expected the seed to say so in its own prose")
	}
}

func TestGenerateViewerRendersTheMapAndNeverWritesTheSource(t *testing.T) {
	dir := exampleCopy(t)
	os.Remove(filepath.Join(dir, "docs", "overview.md")) // drop the example's own overview so the seed runs
	m := manifest.LoadManifest(dir).Manifest
	if _, err := GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	overview := filepath.Join(dir, m.RootPath, "overview.md")
	seeded, err := os.ReadFile(overview)
	if err != nil {
		t.Fatalf("read overview: %v", err)
	}
	// A second run over the same tree writes nothing: the seed happens once.
	if _, err := GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	again, err := os.ReadFile(overview)
	if err != nil {
		t.Fatalf("read overview: %v", err)
	}
	if !bytes.Equal(again, seeded) {
		t.Fatal("expected a second run to leave the seeded page byte-identical")
	}
	// The owner rewrites the prose, keeps the markers, and leaves a stale map inside
	// them. Adding a document changes the counts the map would show.
	edited := "# My own title\n\nHand-written intro.\n\n<!-- leji:generated-map:start -->\nstale\n<!-- leji:generated-map:end -->\n\nMore prose.\n"
	if err := os.WriteFile(overview, []byte(edited), 0o644); err != nil {
		t.Fatalf("write overview: %v", err)
	}
	writeUnder(t, dir, "docs/domain/pricing.md", "# Pricing\n\nHow we price.\n")
	before := sha256.Sum256([]byte(edited))
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	after, err := os.ReadFile(overview)
	if err != nil {
		t.Fatalf("read overview: %v", err)
	}
	if sha256.Sum256(after) != before {
		t.Fatal("expected a reindex that changes the map to leave overview.md byte-identical")
	}
	for _, f := range res.Findings {
		if f.Rule == "overview-markers-missing" {
			t.Fatal("expected no warning when the markers are intact")
		}
	}
	// The map exists at render time, from the same entries the run projected.
	rendered, markersFound := RenderOverview(edited, m, res.IndexEntries)
	if !markersFound {
		t.Fatal("expected the markers to be the placement mark")
	}
	if !strings.Contains(rendered, "# My own title") {
		t.Fatal("expected owner prose preserved around the map")
	}
	if !strings.Contains(rendered, "More prose.") {
		t.Fatal("expected trailing prose preserved")
	}
	if strings.Contains(rendered, "\nstale\n") {
		t.Fatal("expected the stale block ignored, not merged")
	}
	if !strings.Contains(rendered, "cat_domain[\"📖 Domain · 2 docs\"]") {
		t.Fatal("expected the rendered counts to be the tree of today")
	}
	if !strings.Contains(rendered, "```mermaid\n"+buildLayerMap(m, res.IndexEntries)+"\n```") {
		t.Fatal("expected the map block to be buildLayerMap between fences")
	}
}

// Mirrors the Node test: homepage, favicon, and pins accept repo-relative and
// root-relative forms, and an unresolvable homepage warns (viewer-path-missing).
func TestViewerPathFormsAndMissingHomepageWarns(t *testing.T) {
	dir := exampleCopy(t)
	if err := os.WriteFile(filepath.Join(dir, "docs", "HOME.md"), []byte("# Home\n"), 0o644); err != nil {
		t.Fatalf("write HOME.md: %v", err)
	}
	m := manifest.LoadManifest(dir).Manifest
	disabled := false
	m.Viewer = &manifest.Viewer{
		Mermaid:  &disabled,
		Homepage: "docs/HOME.md",                                     // repo-relative: normalized to HOME.md
		Favicon:  "docs/HOME.md",                                     // repo-relative: content URL must not double the root
		Pins:     []manifest.ViewerPin{{Path: "domain/glossary.md"}}, // rootPath-relative pin (canonical form is repo-relative)
	}
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	for _, f := range res.Findings {
		if f.Rule == "viewer-path-missing" {
			t.Fatalf("expected no viewer-path-missing finding, got: %v", f)
		}
	}
	html, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}
	if !strings.Contains(string(html), `"homepage":"HOME.md"`) {
		t.Fatal("expected the repo-relative homepage normalized")
	}
	if !strings.Contains(string(html), "/content/HOME.md") {
		t.Fatal("expected the favicon URL normalized under the content mount")
	}
	sidebar, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_sidebar.md"))
	if err != nil {
		t.Fatalf("read _sidebar.md: %v", err)
	}
	top := strings.SplitN(string(sidebar), "---", 2)[0]
	if !strings.Contains(top, "](/domain/glossary.md)") {
		t.Fatalf("expected the rootPath-relative pin resolved into the top zone, got: %q", top)
	}
	// An unresolvable homepage is kept as authored and warned about, never silent.
	m.Viewer = &manifest.Viewer{Mermaid: &disabled, Homepage: "docs/NOPE.md"}
	bad, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	warned := false
	for _, f := range bad.Findings {
		if f.Rule == "viewer-path-missing" {
			warned = true
		}
	}
	if !warned {
		t.Fatal("expected a viewer-path-missing warning for an unresolvable homepage")
	}
}

// Pinning the boot profile replaces its default sidebar line with the pin's own
// label and position (the team's to curate).
func TestViewerBootPinReplacesDefaultLine(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	disabled := false
	m.Viewer = &manifest.Viewer{
		Mermaid: &disabled,
		Pins:    []manifest.ViewerPin{{Path: "docs/boot-profile.md", Label: "🚀 Start here"}},
	}
	if _, err := GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	sidebar, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_sidebar.md"))
	if err != nil {
		t.Fatalf("read _sidebar.md: %v", err)
	}
	if strings.Contains(string(sidebar), "🤖 Boot profile") {
		t.Fatalf("expected the default boot line replaced by the pin, got: %q", sidebar)
	}
	if !strings.Contains(string(sidebar), "- [🚀 Start here](/boot-profile.md)") {
		t.Fatalf("expected the curated boot pin label, got: %q", sidebar)
	}
}

func TestGenerateViewerOverviewWithoutMarkersWarns(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	overview := filepath.Join(dir, m.RootPath, "overview.md")
	custom := "# Fully custom\n\nNo markers here at all.\n"
	if err := os.WriteFile(overview, []byte(custom), 0o644); err != nil {
		t.Fatalf("write overview: %v", err)
	}
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	after, err := os.ReadFile(overview)
	if err != nil {
		t.Fatalf("read overview: %v", err)
	}
	if string(after) != custom {
		t.Fatal("a marker-less overview is never modified")
	}
	warned := false
	for _, f := range res.Findings {
		if f.Rule == "overview-markers-missing" && f.Severity == findings.Warning &&
			f.Message == "overview.md has no generated-map markers; the map is not rendered" {
			warned = true
		}
	}
	if !warned {
		t.Fatalf("expected a warning that the map has nowhere to render, got: %v", res.Findings)
	}
	// With nowhere to put it, the page renders as its own source bytes.
	if text, markersFound := RenderOverview(custom, m, res.IndexEntries); text != custom || markersFound {
		t.Fatalf("expected a marker-less page to render as its source, got %q / %v", text, markersFound)
	}
}

// Both values name other placeholders: with sequential substitution passes they
// were expanded a second time, injecting a literal </script> into the JSON island
// and breaking out of the favicon's href attribute.
func TestGenerateViewerHostileManifestCannotBreakOut(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if m.Viewer == nil {
		m.Viewer = &manifest.Viewer{}
	}
	hostileTitle := "{{MERMAID_SCRIPTS}}"
	m.Viewer.Title = &hostileTitle
	m.Viewer.Favicon = "{{DOCSIFY_CONFIG}}"
	if _, err := GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	html := string(page)
	if !strings.Contains(html, "<title>{{MERMAID_SCRIPTS}}</title>") {
		t.Fatal("expected the hostile title to stay a literal")
	}
	if !strings.Contains(html, `href="/content/{{DOCSIFY_CONFIG}}"`) {
		t.Fatal("expected the hostile favicon to stay inside its attribute")
	}
	if got, want := strings.Count(html, "<script"), 14; got != want {
		t.Fatalf("script tags = %d, want %d (nothing injected)", got, want)
	}
}

// themeWarning is the one message a rejected accent produces, spelled out here so
// a change to the contract's wording fails the suite rather than shipping.
func themeWarning(value string) string {
	return `viewer.theme.primary "` + value + `" is not a hex color (#RGB, #RGBA, #RRGGBB, or #RRGGBBAA); using #009F71`
}

// themeWarnings collects the accent findings of one generation run.
func themeWarnings(fnds []findings.Finding) []findings.Finding {
	var out []findings.Finding
	for _, f := range fnds {
		if f.Rule == "viewer-theme-invalid" && f.Severity == findings.Warning {
			out = append(out, f)
		}
	}
	return out
}

// An unusable accent is refused with a warning rather than interpolated into a
// stylesheet; a plain color is kept as authored.
func TestGenerateViewerRejectsUnsafeThemeColor(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if m.Viewer == nil {
		m.Viewer = &manifest.Viewer{}
	}
	injection := "red; } body { display: none } /*"
	m.Viewer.Theme = &manifest.Theme{Primary: &injection}
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(page), `"themeColor":"#009F71"`) {
		t.Fatal("expected the accent to fall back to the default")
	}
	warnings := themeWarnings(res.Findings)
	if len(warnings) != 1 {
		t.Fatalf("expected the rejected accent to be surfaced once, got %d", len(warnings))
	}
	if warnings[0].Message != themeWarning(injection) {
		t.Errorf("message = %q, want %q", warnings[0].Message, themeWarning(injection))
	}
	plain := "#ff0000"
	m.Viewer.Theme = &manifest.Theme{Primary: &plain}
	if _, err := GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	page, err = os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(page), `"themeColor":"#ff0000"`) {
		t.Fatal("expected a plain color to be kept as authored")
	}
}

// The accent is hex and nothing else: 5 and 7 digits are no CSS color at all, and
// used to reach the page as an unusable accent with no warning while the mermaid
// text color silently defaulted. Keywords are not the contract either, however real
// the name: that acceptance fell out of the injection guard, never design.
func TestGenerateViewerAccentIsHexOnly(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if m.Viewer == nil {
		m.Viewer = &manifest.Viewer{}
	}
	for _, tc := range []struct {
		accent   string
		accepted bool
	}{
		// The four lengths CSS defines, alpha forms included, case-insensitive.
		{"#0f7", true},
		{"#1234", true},
		{"#009F71", true},
		{"#AABBCCDD", true},
		{"#12345", false},
		{"#1234567", false},
		{"navy", false},
		{"notacolor", false},
		{"transparent", false},
		// A trailing newline does not sneak a hex past the predicate, in any SDK:
		// Go's `$` is end of text without multiline mode, which is what makes it
		// true here.
		{"#009F71\n", false},
		// Only a missing key is absent: an empty or blank string is present and not
		// a color, so it warns like any other, as viewer.theme.link does.
		{"", false},
		{"   ", false},
	} {
		accent := tc.accent
		m.Viewer.Theme = &manifest.Theme{Primary: &accent}
		res, err := GenerateViewer(dir, m)
		if err != nil {
			t.Fatalf("GenerateViewer(%q): %v", tc.accent, err)
		}
		page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
		if err != nil {
			t.Fatal(err)
		}
		warnings := themeWarnings(res.Findings)
		if tc.accepted {
			if len(warnings) != 0 {
				t.Errorf("%q: warned, want accepted silently", tc.accent)
			}
			if !strings.Contains(string(page), `"themeColor":"`+tc.accent+`"`) {
				t.Errorf("%q: expected it kept as authored", tc.accent)
			}
			continue
		}
		if len(warnings) != 1 {
			t.Errorf("%q: warnings = %d, want 1", tc.accent, len(warnings))
			continue
		}
		if warnings[0].Message != themeWarning(tc.accent) {
			t.Errorf("%q: message = %q, want %q", tc.accent, warnings[0].Message, themeWarning(tc.accent))
		}
		if !strings.Contains(string(page), `"themeColor":"#009F71"`) {
			t.Errorf("%q: expected the default accent", tc.accent)
		}
	}
}

// wcagContrast is the contrast ratio between two #rrggbb colors, computed here
// rather than through the code under test, so the numeric assertions below are
// derived independently of the implementation they judge.
func wcagContrast(a, b string) float64 {
	luminance := func(hex string) float64 {
		channel := func(i int) float64 {
			v, _ := strconv.ParseUint(hex[1+i*2:3+i*2], 16, 16)
			c := float64(v) / 255
			if c <= 0.03928 {
				return c / 12.92
			}
			return math.Pow((c+0.055)/1.055, 2.4)
		}
		return 0.2126*channel(0) + 0.7152*channel(1) + 0.0722*channel(2)
	}
	x, y := luminance(a), luminance(b)
	return (math.Max(x, y) + 0.05) / (math.Min(x, y) + 0.05)
}

// The mermaid node-text color is computed from the accent over every form
// viewer.theme.primary accepts: the generator resolves what the boot script's
// fallback cannot: the alpha forms, composited over the viewer's white content
// ground. Mirrors the Node SDK's vectors.
func TestMermaidTextColorOverEveryAcceptedForm(t *testing.T) {
	for _, tc := range []struct{ accent, want string }{
		// The two brand accents, and the mid-gray class where neither #1a1a1a nor
		// #ffffff clears 4.5:1 and black buys the last half-stop.
		{"#009F71", "#1a1a1a"},
		{"#223F93", "#ffffff"},
		{"#777777", "#000000"},
		// #RGB expands like the boot script's fallback does.
		{"#0f7", "#1a1a1a"},
		// Alpha composites over white, which lightens: the same accent at half alpha
		// takes dark text, and a black at 47% is light enough for it too.
		{"#009F7180", "#1a1a1a"},
		{"#0007", "#1a1a1a"},
		// Named resolution is gone: navy would take white text if any keyword path
		// survived, so the dark default here is the proof it does not.
		{"navy", "#1a1a1a"},
		// Unresolvable by nature or by typo: the dark default, never a guess.
		{"currentColor", "#1a1a1a"},
		{"notacolor", "#1a1a1a"},
		{"#12345", "#1a1a1a"},
		// A dark accent takes white; the case of the authored hex does not matter.
		{"#1A1A1A", "#ffffff"},
		{"#000080", "#ffffff"},
	} {
		if got := mermaidTextColor(tc.accent); got != tc.want {
			t.Errorf("mermaidTextColor(%q) = %q, want %q", tc.accent, got, tc.want)
		}
	}
	// The default accent's choice is not merely dark, it is accessible: the numeric
	// ratio is what the rule is about, so it is asserted as a number.
	if r := wcagContrast("#009F71", "#1a1a1a"); r < 4.5 {
		t.Errorf("the default accent misses WCAG AA against its text color: %.2f", r)
	}
	if r := wcagContrast("#223F93", "#ffffff"); r < 4.5 {
		t.Errorf("a dark accent misses WCAG AA against white: %.2f", r)
	}
	// The #777777 class: black is chosen because both candidates miss, not because
	// it wins outright over a passing option.
	if wcagContrast("#777777", "#1a1a1a") >= 4.5 || wcagContrast("#777777", "#ffffff") >= 4.5 {
		t.Error("expected both #1a1a1a and #ffffff to miss 4.5:1 against #777777")
	}
}

// linkTheme is a viewer.theme carrying just the body-link value, as a pointer so an
// authored empty string stays distinguishable from an absent key.
func linkTheme(link string) *manifest.Theme {
	return &manifest.Theme{Link: &link}
}

// linkWarnings collects the body-link guard's findings of one generation run.
func linkWarnings(fnds []findings.Finding) []findings.Finding {
	var out []findings.Finding
	for _, f := range fnds {
		if f.Rule == "viewer-theme-link-contrast" {
			out = append(out, f)
		}
	}
	return out
}

// The guard checks the inline-code ground only, because that ground is the narrower
// one. #767676 is the counterexample both halves of that claim need: AA on white,
// below AA on inline code, so a white-only check would ship it.
func TestLinkGuardMeasuresTheNarrowerGround(t *testing.T) {
	const white, codeBG = "#FFFFFF", "#E8F4EE"
	if r := wcagContrast("#767676", white); math.Abs(r-4.54) >= 0.01 || r < 4.5 {
		t.Errorf("#767676 on white = %.2f, want 4.54 and at least 4.5", r)
	}
	if r := wcagContrast("#767676", codeBG); math.Abs(r-4.02) >= 0.01 || r >= 4.5 {
		t.Errorf("#767676 on the code ground = %.2f, want 4.02 and below 4.5", r)
	}
	// The hex fixtures/valid-viewer-link-pass configures clears the narrower ground,
	// so it clears both.
	if r := wcagContrast("#5A50F9", codeBG); r < 4.5 {
		t.Errorf("#5A50F9 on the code ground = %.2f, below the guard's floor", r)
	}
	if r := wcagContrast("#5A50F9", white); r < 4.5 {
		t.Errorf("#5A50F9 on white = %.2f, below AA", r)
	}
}

// The guard measures the authored color against the light grounds and nothing else,
// so what the page may do with an accepted color follows from the scheme it renders
// in: a page that follows the reader's system keeps the tone behind the light media
// query, a page that names light needs no query to hold it there, and a page that
// names dark declares nothing, its link tone being fixed. The guard itself runs on
// every page, so a refused value is reported whatever the scheme.
func TestLinkDeclarationTakesTheShapeThePageCanCarry(t *testing.T) {
	const brandLink = "#5A50F9"
	declared := func(v string) *string { return &v }
	cases := []struct {
		appearance  *string
		label       string
		declaration string
	}{
		{nil, "absent", "@media (prefers-color-scheme: light) { :root { --leji-link: " + brandLink + "; } }"},
		{declared("system"), "system", "@media (prefers-color-scheme: light) { :root { --leji-link: " + brandLink + "; } }"},
		{declared("light"), "light", ":root { --leji-link: " + brandLink + "; }"},
		{declared("dark"), "dark", ""},
	}
	dir := exampleCopy(t)
	for _, c := range cases {
		m := manifest.LoadManifest(dir).Manifest
		if m.Viewer == nil {
			m.Viewer = &manifest.Viewer{}
		}
		link := brandLink
		m.Viewer.Theme = &manifest.Theme{Link: &link, Appearance: c.appearance}
		res, err := GenerateViewer(dir, m)
		if err != nil {
			t.Fatalf("%s: GenerateViewer: %v", c.label, err)
		}
		if w := linkWarnings(res.Findings); len(w) != 0 {
			t.Fatalf("%s: a passing value warned %d times", c.label, len(w))
		}
		page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
		if err != nil {
			t.Fatal(err)
		}
		if c.declaration == "" {
			if strings.Contains(string(page), "--leji-link:") {
				t.Fatalf("%s: expected the page to declare nothing", c.label)
			}
		} else if !strings.Contains(string(page), c.declaration) {
			t.Fatalf("%s: expected the page to carry %q", c.label, c.declaration)
		}

		// The finding is about the value the author wrote, not about whether this
		// particular page would have had a use for it.
		refused := "#767676"
		m.Viewer.Theme = &manifest.Theme{Link: &refused, Appearance: c.appearance}
		res, err = GenerateViewer(dir, m)
		if err != nil {
			t.Fatalf("%s: GenerateViewer: %v", c.label, err)
		}
		if w := linkWarnings(res.Findings); len(w) != 1 {
			t.Fatalf("%s: the refusal was surfaced %d times, want once", c.label, len(w))
		}
		page, err = os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(page), "--leji-link:") {
			t.Fatalf("%s: a refused value declared something", c.label)
		}
	}
}

// A malformed value has no measurable ratio, so the guard's other message says what
// is wrong with it and names what the viewer does instead.
func TestGenerateViewerRefusesALinkThatNamesNoColor(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if m.Viewer == nil {
		m.Viewer = &manifest.Viewer{}
	}
	m.Viewer.Theme = linkTheme("rebeccapurple")
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	warnings := linkWarnings(res.Findings)
	if len(warnings) != 1 {
		t.Fatalf("expected the refusal to be surfaced once, got %d", len(warnings))
	}
	if warnings[0].Severity != findings.Warning {
		t.Errorf("severity = %q, want warning", warnings[0].Severity)
	}
	const want = `viewer.theme.link "rebeccapurple" is not a hex color; body links keep the fixed accessible tone`
	if warnings[0].Message != want {
		t.Errorf("message = %q, want %q", warnings[0].Message, want)
	}
	page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(page), "--leji-link:") {
		t.Error("a refused value must declare nothing at all")
	}
}

// The schema accepts `link: ""`, so it is a present value the guard must judge:
// reading it as "unset" would let the one input most likely to arrive from a
// half-filled manifest pass without the warning the design promises.
func TestGenerateViewerTreatsABlankLinkAsABadValue(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if m.Viewer == nil {
		m.Viewer = &manifest.Viewer{}
	}
	for _, blank := range []string{"", "   ", "\t", "\n"} {
		m.Viewer.Theme = linkTheme(blank)
		res, err := GenerateViewer(dir, m)
		if err != nil {
			t.Fatalf("GenerateViewer(%q): %v", blank, err)
		}
		warnings := linkWarnings(res.Findings)
		if len(warnings) != 1 {
			t.Fatalf("%q must warn exactly once, got %d", blank, len(warnings))
		}
		if warnings[0].Severity != findings.Warning {
			t.Errorf("%q severity = %q, want warning", blank, warnings[0].Severity)
		}
		want := `viewer.theme.link "` + blank + `" is not a hex color; body links keep the fixed accessible tone`
		if warnings[0].Message != want {
			t.Errorf("%q message = %q, want %q", blank, warnings[0].Message, want)
		}
		page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(page), "--leji-link:") {
			t.Errorf("%q must declare nothing", blank)
		}
	}

	// The absent case is the only silent one: no key, no finding, no declaration.
	m.Viewer.Theme = &manifest.Theme{}
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	if got := linkWarnings(res.Findings); len(got) != 0 {
		t.Fatalf("a missing key is absent, and absent is silent; got %d warnings", len(got))
	}
	page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(page), "--leji-link:") {
		t.Error("an absent key must declare nothing")
	}
}

// A passing value is accepted silently and lands in the generated style block; a
// failing one warns with its measured ratio and declares nothing.
func TestGenerateViewerAcceptsALinkThatClearsTheFloor(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if m.Viewer == nil {
		m.Viewer = &manifest.Viewer{}
	}
	m.Viewer.Theme = linkTheme("#5A50F9")
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	if got := linkWarnings(res.Findings); len(got) != 0 {
		t.Fatalf("a passing value is accepted silently, got %d warnings", len(got))
	}
	page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	// Scoped to the light scheme, and asserted whole: the wrapper is the contract,
	// because the guard measures the authored color against the light grounds only.
	if !strings.Contains(string(page), "@media (prefers-color-scheme: light) { :root { --leji-link: #5A50F9; } }") {
		t.Error("expected the declaration to carry the authored hex, scoped to the light scheme")
	}

	m.Viewer.Theme = linkTheme("#9ad0c0")
	res, err = GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	warnings := linkWarnings(res.Findings)
	if len(warnings) != 1 {
		t.Fatalf("expected one contrast warning, got %d", len(warnings))
	}
	const want = `viewer.theme.link "#9ad0c0" reaches 1.53:1 against the inline-code ground; body links keep the fixed accessible tone`
	if warnings[0].Message != want {
		t.Errorf("message = %q, want %q", warnings[0].Message, want)
	}
	page, err = os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(page), "--leji-link:") {
		t.Error("a refused value must declare nothing at all")
	}
}

// The tones a context layer's primary derives. A context layer that sets viewer.theme.primary gets
// its link, inline-code and heading tones from that color's hue: shaded toward black
// in the light scheme and tinted toward white in the dark one, at the smallest step
// that reaches 4.5:1 on every ground the tone lands on. These cases hold the
// derivation to that sentence; the contrast arithmetic is wcagContrast, this file's
// own. Mirrors packages/sdk/test/viewer-tones.test.ts.

var (
	toneLightGrounds = []string{"#ffffff", "#f8f8f8"}
	toneDarkGrounds  = []string{"#161e1d", "#1b2422"}
)

func clearsAll(tone string, grounds []string) bool {
	for _, g := range grounds {
		if wcagContrast(tone, g) < 4.5 {
			return false
		}
	}
	return true
}

// assertSmallestStep finds the step that produced tone from base and proves it is
// the smallest: the tone clears every ground, and the step below it does not.
func assertSmallestStep(t *testing.T, label string, base srgb, step func(srgb, int) srgb, tone string, grounds []string) {
	t.Helper()
	if !regexp.MustCompile(`^#[0-9a-f]{6}$`).MatchString(tone) {
		t.Fatalf("%s: %q is not a lowercase #rrggbb value", label, tone)
	}
	n := 0
	for n <= 100 && toHex(step(base, n)) != tone {
		n++
	}
	if n > 100 {
		t.Fatalf("%s: %s is not a step of the primary's own hue", label, tone)
	}
	for _, g := range grounds {
		if r := wcagContrast(tone, g); r < 4.5 {
			t.Errorf("%s: %s is %.2f:1 on %s, below 4.5:1", label, tone, r, g)
		}
	}
	if clearsAll(toHex(base), grounds) {
		if tone != toHex(base) {
			t.Errorf("%s: a primary that clears is used unshaded, got %s", label, tone)
		}
	} else if clearsAll(toHex(step(base, n-1)), grounds) {
		t.Errorf("%s: step %d already cleared", label, n-1)
	}
}

// Orange, a dark blue, the Leji green, yellow, and a 4-digit hex with alpha, which
// the derivation reads composited over white.
func TestDerivedTonesClearTheFloorAtTheSmallestStep(t *testing.T) {
	for _, primary := range []string{"#F97316", "#2244AA", "#009F71", "#FFFF00", "#F978"} {
		base, ok := parseAccentColor(primary)
		if !ok {
			t.Fatalf("%s does not resolve", primary)
		}
		tones, ok := deriveTones(primary)
		if !ok {
			t.Fatalf("%s derives no tones", primary)
		}
		// The light code ground is the primary tinted 90 steps toward white.
		if want := toHex(tint(base, 90)); tones.lightCodeBg != want {
			t.Errorf("%s: code ground %s, want the 90-step tint %s", primary, tones.lightCodeBg, want)
		}
		assertSmallestStep(t, primary+" light", base, shade, tones.lightLink, append([]string{tones.lightCodeBg}, toneLightGrounds...))
		assertSmallestStep(t, primary+" dark", base, tint, tones.darkLink, toneDarkGrounds)
	}
}

// Each scheme has a primary that clears unshaded. The dark blue has to be lightened
// for the dark scheme, and the sidebar ground is the lighter of the two it lands on,
// so it is the one the step is set by.
func TestDerivedTonesExerciseBothBranchesInEachScheme(t *testing.T) {
	blue, _ := deriveTones("#2244AA")
	yellow, _ := deriveTones("#FFFF00")
	if blue.lightLink != "#2244aa" {
		t.Errorf("a dark blue reads on the light grounds as it is, got %s", blue.lightLink)
	}
	if yellow.darkLink != "#ffff00" {
		t.Errorf("yellow reads on the dark grounds as it is, got %s", yellow.darkLink)
	}
	if blue.darkLink != "#7287c9" {
		t.Errorf("#2244AA dark tone = %s, want #7287c9", blue.darkLink)
	}
	for _, g := range toneDarkGrounds {
		if r := wcagContrast(blue.darkLink, g); r < 4.5 {
			t.Errorf("%s is %.2f:1 on %s, below 4.5:1", blue.darkLink, r, g)
		}
	}
	// The derived values the three SDKs share.
	if orange, _ := deriveTones("#F97316"); orange != (themeTones{lightLink: "#b35310", lightCodeBg: "#fef1e8", darkLink: "#f97316"}) {
		t.Errorf("#F97316 derives %+v", orange)
	}
}

func TestDerivedTonesFromAValueThatNamesNoColor(t *testing.T) {
	for _, value := range []string{"rebeccapurple", "#12345", "", "currentColor"} {
		if _, ok := deriveTones(value); ok {
			t.Errorf("%q derives tones", value)
		}
	}
}

// 150 shaded one step is 148.5. Truncating it gives 148 and rounding it gives 149;
// the three SDKs have to agree, so the step is integer arithmetic that rounds half
// up, and this is the case that tells the two readings apart.
func TestToneStepRoundsHalfUpInIntegers(t *testing.T) {
	grey := srgb{150, 150, 150}
	for _, tc := range []struct {
		label     string
		got, want srgb
	}{
		{"the shade rounds 148.5 up to 149, never 148", shade(grey, 1), srgb{149, 149, 149}},
		{"the tint of 150 by one step is 151.05, so 151", tint(grey, 1), srgb{151, 151, 151}},
		{"step 0 is the color itself", shade(grey, 0), grey},
		{"step 100 is black", shade(grey, 100), srgb{0, 0, 0}},
		{"and white", tint(grey, 100), srgb{255, 255, 255}},
	} {
		if tc.got != tc.want {
			t.Errorf("%s: got %+v", tc.label, tc.got)
		}
	}
}

// #6E6E6E reaches 4.52:1 on the fixed mint ground, which a context layer without a primary
// paints, and 4.32:1 on the tint #2244AA derives, which this context layer paints. A guard
// that kept measuring on the mint would admit a link its own inline code cannot
// carry; this one refuses it, and the derived tone stands.
func TestLinkGuardMeasuresOnTheTintAPrimaryDerives(t *testing.T) {
	primary, gray := "#2244AA", "#6E6E6E"
	tones, _ := deriveTones(primary)
	if r := wcagContrast(gray, "#E8F4EE"); math.Abs(r-4.52) >= 0.01 {
		t.Errorf("%s on the mint ground = %.2f, want 4.52", gray, r)
	}
	if r := wcagContrast(gray, tones.lightCodeBg); math.Abs(r-4.32) >= 0.01 {
		t.Errorf("%s on %s = %.2f, want 4.32", gray, tones.lightCodeBg, r)
	}

	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	m.Viewer = &manifest.Viewer{Theme: &manifest.Theme{Primary: &primary, Link: &gray}}
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	warnings := linkWarnings(res.Findings)
	if len(warnings) != 1 || warnings[0].Severity != findings.Warning {
		t.Fatalf("expected one contrast warning, got %+v", warnings)
	}
	const want = `viewer.theme.link "#6E6E6E" reaches 4.32:1 against the inline-code ground; body links keep the tone the primary derives`
	if warnings[0].Message != want {
		t.Errorf("message = %q, want %q", warnings[0].Message, want)
	}
	page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(page), "--leji-link: "+tones.lightLink+";") {
		t.Error("the derived tone stands")
	}
	if strings.Contains(string(page), gray) {
		t.Error("the refused link is emitted nowhere")
	}
}

// A context layer that sets no viewer.theme keeps the stylesheets' fixed tones: the page
// declares none of its own and the config block carries no lejiTones.
func TestGenerateViewerWithNoThemeEmitsNoTones(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	m.Viewer = nil
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	for _, f := range res.Findings {
		if strings.HasPrefix(f.Rule, "viewer-theme") {
			t.Errorf("unexpected finding %s: %s", f.Rule, f.Message)
		}
	}
	page, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{"--leji-link:", "--leji-heading:", "--leji-code-bg:", "lejiTones"} {
		if strings.Contains(string(page), token) {
			t.Errorf("the page carries %s", token)
		}
	}
}

// A manifest label carrying HTML reaches the generated sidebar verbatim, so the
// angle brackets are escaped there.
func TestGenerateViewerEscapesHTMLInSidebarLabels(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if m.Viewer == nil {
		m.Viewer = &manifest.Viewer{}
	}
	m.Viewer.AgentsLabel = "<img src=x onerror=alert(1)>"
	if _, err := GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	sidebar, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_sidebar.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(sidebar), `\<img src=x onerror=alert(1)\>`) {
		t.Fatalf("expected the angle brackets escaped, got %q", string(sidebar))
	}
}

// --- link classes stay inside the router ---
// A relative link on a nested page used to be resolved by the browser against the
// server root, leaving the SPA for a URL the server has no route for. The fix has
// two halves: Docsify's relativePath routing (so a link resolves against the
// document carrying it, exactly as the same file reads on disk) and generated
// sidebar destinations emitted app-root absolute (exempt from that resolution).
// The generation half is pinned here; the serve half lives in serve_more_test.go.

var sidebarDestRe = regexp.MustCompile(`\]\(([^)]*)\)`)

func TestSidebarDestinationsAreAppRootAbsolute(t *testing.T) {
	dir := exampleCopy(t)
	// One layer carrying every sidebar entry class at once: a pinned boot profile,
	// the always-pinned Manifest chrome, a user pin, grouped index entries, and
	// documents nested two directories deep in both the governed and browse zones.
	writeUnder(t, dir, "docs/domain/billing/settlement/netting.md", "# Netting\n")
	writeUnder(t, dir, "docs/notes/team/onboarding/day-one.md", "# Day one\n")
	m := manifest.LoadManifest(dir).Manifest
	m.Viewer = &manifest.Viewer{Pins: []manifest.ViewerPin{
		{Path: "docs/boot-profile.md"},
		{Path: "docs/domain/glossary.md"},
	}}
	res, err := GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	for _, f := range res.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("unexpected error finding: %v", f)
		}
	}
	sidebar, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_sidebar.md"))
	if err != nil {
		t.Fatalf("read _sidebar.md: %v", err)
	}
	// Each class is present, so the sweep below is not vacuous.
	for _, dest := range []string{
		"/boot-profile.md",                      // the pinned boot profile
		"/_manifest.md",                         // generated Manifest chrome
		"/domain/glossary.md",                   // a user pin in the top zone
		"/system/invariants.md",                 // a grouped index entry
		"/domain/billing/settlement/netting.md", // grouped, nested two deep
		"/notes/team/onboarding/day-one.md",     // browse zone, nested two deep
	} {
		if !strings.Contains(string(sidebar), "]("+dest+")") {
			t.Fatalf("expected %s in the sidebar, got: %q", dest, sidebar)
		}
	}
	// Every emitted destination, parsed rather than sampled: one bare rel anywhere
	// in the sidebar re-resolves against whatever nested route is current.
	dests := sidebarDestRe.FindAllStringSubmatch(string(sidebar), -1)
	if len(dests) < 6 {
		t.Fatalf("expected the matrix to produce links to sweep, got %d", len(dests))
	}
	for _, d := range dests {
		if !strings.HasPrefix(d[1], "/") {
			t.Fatalf("sidebar destination %q is not app-root absolute", d[1])
		}
	}
}

// TestMdLinkDest pins the escape-and-prefix contract on the helper itself. The
// vectors are shared verbatim with the Node and Python SDKs (test/units.test.ts,
// tests/test_units.py): the three must agree byte for byte.
func TestMdLinkDest(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"a.md", "/a.md"},
		{"dir/b.md", "/dir/b.md"},
		// Already absolute: `//…` would be a protocol-relative external URL to Docsify.
		{"/a.md", "/a.md"},
		{"//a.md", "/a.md"},
		// Degenerate input passes through rather than becoming a bare `/`.
		{"", ""},
		{"a(b).md", `/a\(b\).md`},
		{"(x).md", `/\(x\).md`},
		{`a\b.md`, `/a\\b.md`},
		// A bare CommonMark destination may hold neither an ASCII control character
		// nor a space: either ENDS it, so an unencoded one in a file name (both are
		// legal POSIX bytes) puts everything after it into the page as markdown.
		// Percent-encoded, uppercase hex, two digits, and they still route.
		{"with space.md", "/with%20space.md"},
		{"a\nb.md", "/a%0Ab.md"},
		{"a\rb.md", "/a%0Db.md"},
		{"a\tb.md", "/a%09b.md"},
		{"a\x00b.md", "/a%00b.md"},
		{"a\x7fb.md", "/a%7Fb.md"},
		// The two neutralizations compose: the space encoded, the paren escaped.
		{"a (b).md", `/a%20\(b\).md`},
		// Injection vector in full: the newline cannot close the destination, so the
		// forged row never becomes a row.
		{"x.md)\n| forged | row |\n[y](z.md", `/x.md\)%0A|%20forged%20|%20row%20|%0A[y]\(z.md`},
	} {
		if got := mdLinkDest(tc.in); got != tc.want {
			t.Fatalf("mdLinkDest(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// --- the rendered page decodes the way the reference decodes ---
// The overview is rendered from a STRING, and the three SDKs must turn the same bytes
// into the same string or the rendered page diverges on any source that is not valid
// UTF-8. Node substitutes U+FFFD per maximal subpart; Go's own conversions do not.
// Every expectation below was captured from Node (`Buffer.from(bytes).toString('utf8')`)
// and is pinned here, so a change to DecodeUTF8 that drifts from the reference reddens.

func TestDecodeUTF8MatchesNodeBufferToString(t *testing.T) {
	cases := []struct {
		name  string
		in    []byte
		want  string // the exact bytes Node produced, as UTF-8
		nodeH string // and their hex, so a failure names the reference directly
	}{
		{"valid ascii", []byte("hello"), "hello", "68656c6c6f"},
		{"valid emoji", []byte{0xF0, 0x9F, 0x98, 0x80}, "\U0001F600", "f09f9880"},
		{"lone FF between ascii", []byte{0x61, 0xFF, 0x62}, "a�b", "61efbfbd62"},
		{"lone continuation", []byte{0x80}, "�", "efbfbd"},
		{"truncated 3-byte at eof", []byte{0xE2, 0x82}, "�", "efbfbd"},
		{"truncated 3-byte then ascii", []byte{0xE2, 0x82, 0x41}, "�A", "efbfbd41"},
		{"overlong 2-byte", []byte{0xC0, 0x80}, "��", "efbfbdefbfbd"},
		{"surrogate", []byte{0xED, 0xA0, 0x80}, "���", "efbfbdefbfbdefbfbd"},
		{"past U+10FFFF", []byte{0xF4, 0x90, 0x80, 0x80}, "����", "efbfbdefbfbdefbfbdefbfbd"},
		{"overlong 4-byte", []byte{0xF0, 0x82, 0x82, 0xAC}, "����", "efbfbdefbfbdefbfbdefbfbd"},
		{"E0 80 80", []byte{0xE0, 0x80, 0x80}, "���", "efbfbdefbfbdefbfbd"},
		{"truncated 4-byte, two bytes", []byte{0xF0, 0x9F}, "�", "efbfbd"},
		{"truncated 4-byte, three bytes", []byte{0xF0, 0x9F, 0x98}, "�", "efbfbd"},
		{"FE FF", []byte{0xFE, 0xFF}, "��", "efbfbdefbfbd"},
		{"lead then ascii", []byte{0xC2, 0x41}, "�A", "efbfbd41"},
	}
	for _, c := range cases {
		got := DecodeUTF8(c.in)
		if hex.EncodeToString([]byte(got)) != c.nodeH {
			t.Errorf("%s: DecodeUTF8(% x) = %q (%s), Node gives %q (%s)",
				c.name, c.in, got, hex.EncodeToString([]byte(got)), c.want, c.nodeH)
		}
	}
}

func TestRenderOverviewOnInvalidUTF8IsByteIdenticalToTheReference(t *testing.T) {
	// The whole rendered document, pinned against the reference. Source and expectation
	// were captured by running the TypeScript SDK's own `renderOverview` over these
	// bytes (packages/sdk/dist/index.js), with the invalid sequences deliberately placed
	// OUTSIDE the marker span (a lone 0xFF before it and an overlong C0 80 after it),
	// so what this pins is the decode and not the substitution. The truncated E2 82
	// inside the span is dropped with the span, as it is in every SDK.
	const srcHex = "232054ff746c650a0a3c212d2d206c656a693a67656e6572617465642d6d61703a73" +
		"7461727420" + "2d2d3e0a7374616c6520e282206d61700a3c212d2d206c656a693a67656e657261" +
		"7465642d6d61703a656e64202d2d3e0a0a5461c080696c0a"
	const wantHex = "232054efbfbd746c650a0a3c212d2d206c656a693a67656e6572617465642d6d61703a" +
		"7374617274202d2d3e0a6060606d65726d6169640a666c6f776368617274204c520a2020626f6f" +
		"745b22f09fa49620426f6f742070726f66696c65225d0a20206361745f646f6d61696e5b22f09f" +
		"939620446f6d61696e20c2b7203120646f63225d0a2020626f6f74202d2d3e206361745f646f6d" +
		"61696e0a6060600a3c212d2d206c656a693a67656e6572617465642d6d61703a656e64202d2d3e" +
		"0a0a5461efbfbdefbfbd696c0a"
	src, err := hex.DecodeString(srcHex)
	if err != nil {
		t.Fatalf("decode the pinned source: %v", err)
	}
	entries := []indexgen.IndexEntry{{ID: "a", Path: "docs/domain/a.md", Title: "A", Category: "domain"}}
	got, markersFound := RenderOverview(DecodeUTF8(src), &manifest.Manifest{Name: "fixture"}, entries)
	if !markersFound {
		t.Fatal("the pinned source carries the marker pair")
	}
	if hex.EncodeToString([]byte(got)) != wantHex {
		t.Fatalf("rendered bytes differ from the reference's\n got: %s\nwant: %s\n\ngot text:\n%s",
			hex.EncodeToString([]byte(got)), wantHex, got)
	}
	// The invalid bytes are gone and the replacement stands where the reference put it.
	if bytes.ContainsRune([]byte(got), 0xFF) {
		t.Fatal("no raw invalid byte may survive the render")
	}
	if !strings.Contains(got, "# T�tle") || !strings.Contains(got, "Ta��il") {
		t.Fatalf("the replacements are not where the reference puts them:\n%s", got)
	}
}

// The decisions page is built from records handed in as DATA, so these mirror the
// TS reference's pure unit tests one for one (test/units.test.ts): same vectors,
// same expected bytes. The fixture family pins the end-to-end bytes separately.
func decisionsManifest(name string) *manifest.Manifest {
	return &manifest.Manifest{
		Leji:            "1.0",
		Name:            name,
		RootPath:        "docs/",
		BootProfilePath: "docs/boot-profile.md",
		Categories: map[string]manifest.CategoryMapping{
			"decisions": {Indexes: []string{"docs/context/decisions.md"}},
		},
	}
}

func decisionRecord(relPath string, fm map[string]any) layer.ScannedProfile {
	return layer.ScannedProfile{RelPath: relPath, Frontmatter: fm}
}

func TestBuildDecisionsPageOrderNumbersSupersessionAndEscaping(t *testing.T) {
	records := []layer.ScannedProfile{
		decisionRecord("docs/decisions/0017-later.md", map[string]any{
			"id": "later", "title": "Later", "status": "accepted", "date": "2026-07-01",
		}),
		decisionRecord("outside/0003-elsewhere.md", map[string]any{
			"id": "elsewhere", "title": "Elsewhere", "status": "accepted", "date": "2026-03-01",
		}),
		decisionRecord("docs/decisions/0006-gap.md", map[string]any{
			"id": "gap", "title": "Gap `tick` | pipe [b] <i>", "status": "superseded",
			"date": "2026-06-01", "supersededBy": "later",
		}),
		decisionRecord("docs/decisions/no-number.md", map[string]any{
			"id": "no-number", "title": "No number", "status": "proposed", "date": "2026-04-01",
		}),
		decisionRecord("docs/decisions/0002-dangling.md", map[string]any{
			"id": "dangling", "title": "Dangling", "status": "superseded",
			"date": "2026-05-01", "supersededBy": "nobody",
		}),
		decisionRecord("docs/decisions/0009-mangled.md", nil),
	}
	page := buildDecisionsPage(decisionsManifest("demo | layer"), records)

	if !strings.HasPrefix(page, "# demo \\| layer: Decisions\n") {
		t.Fatalf("title line: %q", strings.SplitN(page, "\n", 2)[0])
	}
	if !strings.Contains(page, "Generated from the decision records' frontmatter") {
		t.Fatal("the page does not say where it comes from")
	}
	if !strings.Contains(page, "| Number | Decision | Status | Date | Supersedes | Superseded by |") {
		t.Fatal("declared columns missing")
	}
	at := func(needle string) int {
		i := strings.Index(page, needle)
		if i < 0 {
			t.Fatalf("row missing: %s", needle)
		}
		return i
	}
	if !(at("| 0002 |") < at("| 0006 |") && at("| 0006 |") < at("| 0009 |") && at("| 0009 |") < at("| 0017 |")) {
		t.Fatal("rows do not follow the file name in byte order")
	}
	if at("| 0017 |") > at("| 0003 |") {
		t.Fatal("an out-of-root record must sort by its path, not its number")
	}
	// Presentation, not identity: the validation key would render these 2, 6, 9, 17.
	for _, stripped := range []string{"| 2 |", "| 6 |", "| 9 |", "| 17 |"} {
		if strings.Contains(page, stripped) {
			t.Fatalf("leading zeros were stripped: %s", stripped)
		}
	}
	if !strings.Contains(page, "|  | [No number](/decisions/no-number.md) | proposed | 2026-04-01 |  |  |") {
		t.Fatal("a file name without the number convention must leave the column blank")
	}
	if !strings.Contains(page, "[later](/decisions/0017-later.md)") {
		t.Fatal("a resolving supersession pointer must link to the record")
	}
	if !strings.Contains(page, "| nobody |") || strings.Contains(page, "[nobody](") {
		t.Fatal("a pointer at no record must be text, never a link")
	}
	if !strings.Contains(page, "| 0009 | [0009-mangled.md](/decisions/0009-mangled.md) |  |  |  |  |") {
		t.Fatal("unreadable frontmatter: file name then blank cells")
	}
	if !strings.Contains(page, "[Gap \\`tick\\` \\| pipe \\[b\\] &lt;i&gt;](/decisions/0006-gap.md)") {
		t.Fatal("a title must not break the row, close the link, or land as live HTML")
	}
	if !strings.Contains(page, "| 0003 | Elsewhere | accepted |") {
		t.Fatal("an unservable record must be named, not linked")
	}
	if strings.Contains(page, "](/0003-elsewhere.md)") {
		t.Fatal("nothing may link outside the context root")
	}
	if !strings.HasSuffix(page, "|\n") {
		t.Fatal("trailing newline after the last row")
	}
}

func TestBuildDecisionsPageHostileFileNameCannotBreakOut(t *testing.T) {
	// A newline is a legal POSIX file-name byte, and a bare CommonMark destination
	// ends at one, so an unencoded name closes the link and injects everything after
	// it into the page as markdown.
	hostile := "docs/decisions/0001-a.md)\n| 9999 | [pwned](/evil.md) | forged | row |  |  |\n[x](y.md"
	page := buildDecisionsPage(decisionsManifest("fixture"), []layer.ScannedProfile{
		decisionRecord(hostile, map[string]any{
			"id": "a", "title": "A", "status": "accepted", "date": "2026-01-01",
		}),
	})
	rows := 0
	for _, line := range strings.Split(page, "\n") {
		if strings.HasPrefix(line, "| ") && !strings.HasPrefix(line, "| Number") && !strings.HasPrefix(line, "| ---") {
			rows++
		}
	}
	if rows != 1 {
		t.Fatalf("one record must render exactly one row, got %d", rows)
	}
	if strings.Contains(page, "| 9999 |") || strings.Contains(page, "[pwned](") {
		t.Fatal("the forged row or link became real")
	}
	if !strings.Contains(page, "%0A") || !strings.Contains(page, "%20") {
		t.Fatal("the newline and the space must be percent-encoded into the destination")
	}
}

func TestBuildDecisionsPagePlainCellsStayPlain(t *testing.T) {
	records := []layer.ScannedProfile{
		decisionRecord("docs/decisions/0001-a.md", map[string]any{
			"id": "a", "title": "A",
			// Status is plain text by design, so it must not be able to render as
			// anything else; the date cell takes the same escape.
			"status": "[accepted](/evil.md)", "date": "[2026-01-01](/evil.md)",
			"supersededBy": "[gone](/evil.md)",
		}),
		// Outside rootPath: named, never linked. Its own title must not smuggle a
		// link back in through the very cell that exists to keep it unlinked.
		decisionRecord("elsewhere/0002-b.md", map[string]any{
			"id": "b", "title": "[B](/evil.md)", "status": "accepted", "date": "2026-01-02",
		}),
	}
	page := buildDecisionsPage(decisionsManifest("[layer](/evil.md)"), records)

	// The escaped forms still CONTAIN "](/evil.md)"; what makes them inert is the
	// backslash on the opening bracket. So the blanket check is about an ACTIVE link.
	if activeEvilLinkRe.MatchString(page) {
		t.Fatal("an interpolated value rendered as an active link")
	}
	for _, want := range []string{
		"\\[accepted\\](/evil.md)",
		"\\[2026-01-01\\](/evil.md)",
		"\\[gone\\](/evil.md)",
		"\\[B\\](/evil.md)",
	} {
		if !strings.Contains(page, want) {
			t.Fatalf("value not shown inert: %s", want)
		}
	}
	if !strings.HasPrefix(page, "# \\[layer\\](/evil.md): Decisions") {
		t.Fatal("the heading must be inert too")
	}
}

var activeEvilLinkRe = regexp.MustCompile(`(^|[^\\])\[[^\]]*\]\(/evil\.md\)`)

func TestBuildDecisionsPageFirstListedRecordReservesItsID(t *testing.T) {
	// Two records share an id (a validation error this page does not adjudicate) and
	// the FIRST in byte order is outside rootPath, so it has no route. Reserving on
	// route rather than on listing would skip it and hand the link to the second.
	records := []layer.ScannedProfile{
		decisionRecord("docs/decisions/0002-in-root.md", map[string]any{
			"id": "dup", "title": "In root", "status": "accepted", "date": "2026-01-02",
		}),
		decisionRecord("docs/decisions/0003-pointer.md", map[string]any{
			"id": "ptr", "title": "Pointer", "status": "superseded",
			"date": "2026-01-03", "supersededBy": "dup",
		}),
		decisionRecord("archive/0001-out-of-root.md", map[string]any{
			"id": "dup", "title": "Out of root", "status": "accepted", "date": "2026-01-01",
		}),
	}
	page := buildDecisionsPage(decisionsManifest("fixture"), records)

	if strings.Index(page, "Out of root") > strings.Index(page, "In root") {
		t.Fatal("the out-of-root record sorts first in byte order")
	}
	if strings.Contains(page, "[dup](/decisions/0002-in-root.md)") {
		t.Fatal("the later duplicate took the reserved id")
	}
	if !strings.Contains(page, "| dup |") {
		t.Fatal("the pointer must render as plain text, the reservation carrying no route")
	}
}

func TestHasDecisionsPage(t *testing.T) {
	if !HasDecisionsPage(decisionsManifest("fixture")) {
		t.Fatal("a declared decisions category means the page exists")
	}
	m := decisionsManifest("fixture")
	m.Categories = map[string]manifest.CategoryMapping{
		"domain": {Indexes: []string{"docs/context/domain.md"}},
	}
	if HasDecisionsPage(m) {
		t.Fatal("a layer without a decisions category gets no page")
	}
	m.Categories["decisions"] = manifest.CategoryMapping{}
	if HasDecisionsPage(m) {
		t.Fatal("a decisions category declaring no index file gets no page either")
	}
}

// Both vectors below are the frozen TS reference's own output, read off a scratch
// run of packages/sdk/dist buildDecisionsPage rather than reasoned about.

// A DECLARED but empty viewer.title is a declared title: the reference resolves it
// with `?? name`, which falls back only on null/undefined, so the header renders
// with an empty title rather than the layer name. Truthiness would silently
// substitute the name and the three SDKs would disagree on the bytes.
func TestBuildDecisionsPageEmptyViewerTitle(t *testing.T) {
	records := []layer.ScannedProfile{
		decisionRecord("docs/decisions/0001-a.md", map[string]any{
			"id": "a", "title": "A", "status": "accepted", "date": "2026-01-01",
		}),
	}

	empty := ""
	m := decisionsManifest("fixture")
	m.Viewer = &manifest.Viewer{Title: &empty}
	if got := strings.SplitN(buildDecisionsPage(m, records), "\n", 2)[0]; got != "# : Decisions" {
		t.Fatalf("declared-empty title: got %q, want %q", got, "# : Decisions")
	}

	// Absent title, and no viewer block at all, both fall back to the layer name.
	absent := decisionsManifest("fixture")
	absent.Viewer = &manifest.Viewer{}
	if got := strings.SplitN(buildDecisionsPage(absent, records), "\n", 2)[0]; got != "# fixture: Decisions" {
		t.Fatalf("absent title: got %q, want %q", got, "# fixture: Decisions")
	}
	if got := strings.SplitN(buildDecisionsPage(decisionsManifest("fixture"), records), "\n", 2)[0]; got != "# fixture: Decisions" {
		t.Fatalf("no viewer block: got %q, want %q", got, "# fixture: Decisions")
	}

	// The same read feeds the other generated surfaces, so they resolve it the same way.
	if got := strings.SplitN(buildManifestPage(m, nil), "\n", 2)[0]; got != "# : Manifest" {
		t.Fatalf("manifest page, declared-empty title: got %q, want %q", got, "# : Manifest")
	}
}

// JS `.trim()` counts U+FEFF as whitespace; Go's strings.TrimSpace does not. The
// reference blank-checks the decision title and the
// supersession pointer with `.trim()`, so a BOM-only value is blank to it: the title
// falls back to the file name and the pointer cell renders empty.
func TestBuildDecisionsPageBlankChecksUseJSTrim(t *testing.T) {
	bom := "\ufeff"

	titleOnly := []layer.ScannedProfile{
		decisionRecord("docs/decisions/0001-a.md", map[string]any{
			"id": "a", "title": bom, "status": "accepted", "date": "2026-01-01",
		}),
	}
	page := buildDecisionsPage(decisionsManifest("fixture"), titleOnly)
	want := "| 0001 | [0001-a.md](/decisions/0001-a.md) | accepted | 2026-01-01 |  |  |"
	if !strings.Contains(page, want) {
		t.Fatalf("a BOM-only title must fall back to the file name;\n got %q\nwant %q", page, want)
	}

	pointer := []layer.ScannedProfile{
		decisionRecord("docs/decisions/0001-a.md", map[string]any{
			"id": "a", "title": "A", "status": "superseded", "date": "2026-01-01",
			"supersededBy": bom,
		}),
	}
	page = buildDecisionsPage(decisionsManifest("fixture"), pointer)
	want = "| 0001 | [A](/decisions/0001-a.md) | superseded | 2026-01-01 |  |  |"
	if !strings.Contains(page, want) {
		t.Fatalf("a BOM-only pointer must render blank;\n got %q\nwant %q", page, want)
	}

	// Not blank either way: the BOM is stripped by esc's own jsTrim, leaving "x".
	mixed := []layer.ScannedProfile{
		decisionRecord("docs/decisions/0001-a.md", map[string]any{
			"id": "a", "title": bom + " x", "status": "accepted", "date": "2026-01-01",
		}),
	}
	if !strings.Contains(buildDecisionsPage(decisionsManifest("fixture"), mixed), "| 0001 | [x](/decisions/0001-a.md) |") {
		t.Fatal("a BOM-prefixed title renders its trimmed text")
	}
}
