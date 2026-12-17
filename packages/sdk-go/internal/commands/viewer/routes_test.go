package viewer_test

// The route list the viewer reads before each document fetch. What this file pins is
// the enumeration itself: that the export's list names exactly what the export
// carries, including the resolved profile pages the export writes after its walk, and
// that a name is listed only when it exists as a servable file where it was found, or,
// during a change to its directory, by its listing alone. The live list the local
// server answers adds every spelling the server places through a link that stays
// inside the content root; the server's answers are checked against it in
// serve/serve_more_test.go. Mirrors packages/sdk/test/routes.test.ts, plus the
// real-path call's own contract. An external test package, because the export case
// imports the export, which imports this package.

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/export"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// routesLayer is a scratch copy of the example layer, at its real path (on macOS the
// temp dir is a symlink, which the export resolves).
func routesLayer(t *testing.T) string {
	t.Helper()
	wd, _ := os.Getwd()
	src := filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo")
	dst, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(dst, os.DirFS(src)); err != nil {
		t.Fatalf("copy example: %v", err)
	}
	return dst
}

func routesWrite(t *testing.T, dir, rel, text string) {
	t.Helper()
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func routesSymlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

const reviewer = "---\nid: reviewer\nname: Reviewer\nrole: reviewer\npurpose: Reviews a change before it lands.\ninherits: core\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - the change deletes customer data\n---\n\n# Reviewer\n\nReads the diff.\n"

func TestRoutesBoundInheritingProfileThroughAnInRepositorySymlinkIsListedAndExported(t *testing.T) {
	dir := routesLayer(t)
	// The source lives outside the content root and outside agentProfilesPath; the
	// bound path under the content root is a symlink to it, which the content walk
	// skips and the profile reader accepts.
	routesWrite(t, dir, "shared/reviewer.md", reviewer)
	if err := os.MkdirAll(filepath.Join(dir, "docs", "roles"), 0o755); err != nil {
		t.Fatal(err)
	}
	routesSymlink(t, filepath.Join("..", "..", "shared", "reviewer.md"), filepath.Join(dir, "docs", "roles", "reviewer.md"))
	raw, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	data["agents"].(map[string]any)["reviewer"] = "docs/roles/reviewer.md"
	out, _ := json.MarshalIndent(data, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, "leji.json"), append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the manifest loads")
	}

	if slices.Contains(viewer.WalkRouteFiles(dir, m), "roles/reviewer.md") {
		t.Fatal("the walk itself skips the symlink")
	}
	routes := viewer.EnumerateRoutes(dir, m)
	if !slices.Contains(routes, "roles/reviewer.md") {
		t.Fatalf("the route list names the resolved page: %v", routes)
	}
	// The link leaves the content root, so the live walk does not list it either; the
	// bound spelling is listed through the profile pages, as in the export's list.
	entries, _ := viewer.WalkLiveRoutes(dir, m)
	if slices.ContainsFunc(entries, func(e viewer.RouteEntry) bool { return e.Rel == "roles/reviewer.md" }) {
		t.Fatal("the live walk itself does not list the symlink")
	}
	if live, ok := viewer.EnumerateLiveRoutes(dir, m); !ok || !slices.Contains(live, "roles/reviewer.md") {
		t.Fatalf("the live list names it too: %v", live)
	}

	res, err := export.BuildViewer(dir, m, "", export.Options{})
	if err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	outContent := filepath.Join(dir, filepath.FromSlash(res.Out), "content")
	page, err := os.ReadFile(filepath.Join(outContent, "roles", "reviewer.md"))
	if err != nil || !strings.Contains(string(page), "<!-- inherited from: core -->") {
		t.Fatalf("the export writes the resolved page at the bound path: %v", err)
	}
	generated, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_routes.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Routes []string `json:"routes"`
	}
	if err := json.Unmarshal(generated, &doc); err != nil || !slices.Equal(doc.Routes, routes) {
		t.Fatalf("the generated list is the enumeration: %v %v", doc.Routes, err)
	}
	exported, err := os.ReadFile(filepath.Join(outContent, "_routes.json"))
	if err != nil || string(exported) != string(generated) {
		t.Fatalf("the export carries the generated list: %v", err)
	}
}

func TestRoutesSymlinksIntoAPrivateRoleContributeNoNames(t *testing.T) {
	dir := routesLayer(t)
	routesWrite(t, dir, ".leji/work/secret.md", "# Secret\n")
	routesWrite(t, dir, ".leji/work/notes/inside.md", "# Inside\n")
	routesSymlink(t, filepath.Join("..", ".leji", "work", "secret.md"), filepath.Join(dir, "docs", "secret.md"))
	routesSymlink(t, filepath.Join("..", ".leji", "work", "notes"), filepath.Join(dir, "docs", "notes"))
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the manifest loads")
	}
	live, _ := viewer.EnumerateLiveRoutes(dir, m)
	for scope, routes := range map[string][]string{"export": viewer.EnumerateRoutes(dir, m), "live": live} {
		for _, r := range routes {
			if strings.Contains(r, "secret") || strings.HasPrefix(r, "notes/") {
				t.Fatalf("%s: %s is listed through a link into a private role: %v", scope, r, routes)
			}
		}
		if !slices.Contains(routes, "domain/glossary.md") {
			t.Fatalf("%s: the walk still lists the layer: %v", scope, routes)
		}
	}
}

// contractLayer is the layer the two route lists are pinned on: the nested-root
// canary's manifest and content, a plain page, a file in a private role, and a link of
// every kind the live list judges: a linked overview, a file link, a directory alias,
// a cycle, and links out of the content root, into a private role and out of the
// repository.
func contractLayer(t *testing.T) string {
	t.Helper()
	wd, _ := os.Getwd()
	src := filepath.Join(wd, "..", "..", "..", "..", "..", "fixtures", "valid-trust-canary-nested-root")
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "contract")
	if err := os.CopyFS(filepath.Join(dir, "docs"), os.DirFS(filepath.Join(src, "docs"))); err != nil {
		t.Fatalf("copy the fixture: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(src, "leji.json"))
	if err != nil {
		t.Fatal(err)
	}
	routesWrite(t, dir, "leji.json", string(raw))
	routesWrite(t, dir, ".leji/work/proposal.md", "A proposal.\n")
	routesWrite(t, dir, "docs/start.md", "# Start\n")
	link := func(rel, target string) {
		routesSymlink(t, target, filepath.Join(dir, filepath.FromSlash(rel)))
	}
	link("docs/overview.md", "start.md")
	link("docs/domain/alias.md", "overview.md")
	link("docs/team", "domain")
	link("docs/domain/loop", "..")
	link("docs/escape.md", filepath.Join("..", "leji.json"))
	link("docs/private.md", filepath.Join("..", ".leji", "work", "proposal.md"))
	routesWrite(t, base, "away/away.md", "# Away\n")
	link("docs/away.md", filepath.Join(base, "away", "away.md"))
	return dir
}

// liveList is the live list's bytes on the contract layer.
const liveList = `{
  "routes": [
    "_404.md",
    "_decisions.md",
    "_manifest.md",
    "_sidebar.md",
    "boot-profile.md",
    "context/decisions.md",
    "context/domain.md",
    "decisions/0001-adopt-leji.md",
    "domain/alias.md",
    "domain/overview.md",
    "overview.md",
    "start.md",
    "team/alias.md",
    "team/overview.md"
  ]
}
`

// exportList is the export's list's bytes on the contract layer.
const exportList = `{
  "routes": [
    "_404.md",
    "_decisions.md",
    "_manifest.md",
    "_sidebar.md",
    "boot-profile.md",
    "context/decisions.md",
    "context/domain.md",
    "decisions/0001-adopt-leji.md",
    "domain/overview.md",
    "start.md"
  ]
}
`

func contractManifest(t *testing.T, dir string) *manifest.Manifest {
	t.Helper()
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the manifest loads")
	}
	return m
}

func TestRoutesALinkedPageInsideTheContentRootIsInTheLiveListAndTheExportLeavesIt(t *testing.T) {
	dir := contractLayer(t)
	m := contractManifest(t, dir)
	live, ok := viewer.EnumerateLiveRoutes(dir, m)
	if !ok {
		t.Fatal("the contract layer stays within the alias budget")
	}
	if got := viewer.BuildRoutesJSON(live); got != liveList {
		t.Fatalf("the live list:\n%s", got)
	}
	if got := viewer.BuildRoutesJSON(viewer.EnumerateRoutes(dir, m)); got != exportList {
		t.Fatalf("the export's list:\n%s", got)
	}

	res, err := export.BuildViewer(dir, m, "", export.Options{})
	if err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	if !res.Wrote {
		t.Fatalf("the export wrote: %v", res.Findings)
	}
	for _, f := range res.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("generation and export raise no error: %v", res.Findings)
		}
	}
	if target, err := os.Readlink(filepath.Join(dir, "docs", "overview.md")); err != nil || target != "start.md" {
		t.Fatalf("the linked overview stays a link: %q %v", target, err)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "docs", "start.md")); err != nil || string(b) != "# Start\n" {
		t.Fatalf("nothing wrote through it: %q %v", b, err)
	}
	if b, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_routes.json")); err != nil || string(b) != exportList {
		t.Fatalf("the generated list is the export's: %v\n%s", err, b)
	}
	outContent := filepath.Join(dir, filepath.FromSlash(res.Out), "content")
	if b, err := os.ReadFile(filepath.Join(outContent, "_routes.json")); err != nil || string(b) != exportList {
		t.Fatalf("the exported list is the export's: %v\n%s", err, b)
	}
	for _, rel := range []string{"overview.md", "domain/alias.md", "team"} {
		if _, err := os.Lstat(filepath.Join(outContent, filepath.FromSlash(rel))); err == nil {
			t.Fatalf("the export does not carry %s", rel)
		}
	}
}

func TestRoutesALinkThatLeavesTheContentRootIsInNeitherList(t *testing.T) {
	dir := contractLayer(t)
	m := contractManifest(t, dir)
	live, _ := viewer.EnumerateLiveRoutes(dir, m)
	for scope, routes := range map[string][]string{"export": viewer.EnumerateRoutes(dir, m), "live": live} {
		for _, name := range []string{"escape.md", "private.md", "away.md"} {
			if slices.Contains(routes, name) {
				t.Fatalf("%s: %s is listed", scope, name)
			}
		}
	}
}

func TestRoutesTheLiveWalkDoesNotDescendADirectoryCycle(t *testing.T) {
	dir := contractLayer(t)
	entries, capped := viewer.WalkLiveRoutes(dir, contractManifest(t, dir))
	if capped {
		t.Fatal("the walk capped")
	}
	for _, e := range entries {
		if strings.Contains(e.Rel, "/loop/") {
			t.Fatalf("a spelling runs through the link back into its own parent: %s", e.Rel)
		}
	}
}

func TestRoutesADanglingLinkInsideTheContentRootIsLeftOutOnItsOwn(t *testing.T) {
	// The walk half; the served half is in serve/serve_more_test.go.
	dir := contractLayer(t)
	routesSymlink(t, "missing.md", filepath.Join(dir, "docs", "broken.md"))
	routesSymlink(t, "missing-dir", filepath.Join(dir, "docs", "gone"))
	m := contractManifest(t, dir)
	entries, _ := viewer.WalkLiveRoutes(dir, m)
	for _, e := range entries {
		if e.Rel == "broken.md" || strings.HasPrefix(e.Rel, "gone/") {
			t.Fatalf("the dangling link is listed: %s", e.Rel)
		}
	}
	live, ok := viewer.EnumerateLiveRoutes(dir, m)
	if !ok || viewer.BuildRoutesJSON(live) != liveList {
		t.Fatalf("the valid linked pages beside it are still listed: %v", live)
	}
}

func TestRoutesAPageUnderAJunctionIsInTheLiveList(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only: a junction is a Windows reparse point")
	}
	dir := routesLayer(t)
	routesWrite(t, dir, "docs/joined/deep.md", "# Deep\n")
	junction := filepath.Join(dir, "docs", "jn")
	// A junction, which needs no privilege to create.
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", junction, filepath.Join(dir, "docs", "joined")).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J: %v\n%s", err, out)
	}
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the manifest loads")
	}
	live, ok := viewer.EnumerateLiveRoutes(dir, m)
	if !ok || !slices.Contains(live, "jn/deep.md") {
		t.Fatalf("the live list names the page under the junction: %v", live)
	}
}

// plantFan builds the fan of depth n under docs/fan: real directories l0 to l<n>, each
// holding page.md, and in each l<i> below the last two links, a and b, to l<i+1>.
// l<j> then has 2^(j+1) - 2 spellings through a link, so the live walk examines
// fanExamined(n) entries under link descents and lists fanPages(n) spellings of
// page.md.
func plantFan(t *testing.T, dir string, n int) {
	t.Helper()
	for i := 0; i <= n; i++ {
		routesWrite(t, dir, "docs/fan/l"+strconv.Itoa(i)+"/page.md", "# Level "+strconv.Itoa(i)+"\n")
	}
	for i := 0; i < n; i++ {
		for _, name := range []string{"a", "b"} {
			routesSymlink(t, filepath.Join("..", "l"+strconv.Itoa(i+1)), filepath.Join(dir, "docs", "fan", "l"+strconv.Itoa(i), name))
		}
	}
}

func fanExamined(n int) int { return 1<<(n+3) - 6*n - 8 }

func fanPages(n int) int { return 1<<(n+2) - n - 3 }

// fanUnderCap is the deepest fan whose walk stays within the alias budget.
func fanUnderCap() int {
	n := 0
	for fanExamined(n+1) <= viewer.LiveRouteAliasCap {
		n++
	}
	return n
}

func TestRoutesTheLiveWalkIsBoundedByTheAliasBudget(t *testing.T) {
	// The walk half; the served half is in serve/serve_more_test.go.
	n := fanUnderCap()
	under := routesLayer(t)
	plantFan(t, under, n)
	over := routesLayer(t)
	plantFan(t, over, n+1)
	m := manifest.LoadManifest(under).Manifest
	if m == nil {
		t.Fatal("the manifest loads")
	}

	entries, capped := viewer.WalkLiveRoutes(under, m)
	if capped {
		t.Fatalf("the fan of depth %d (%d entries) is walked whole", n, fanExamined(n))
	}
	pages := 0
	for _, e := range entries {
		if strings.HasPrefix(e.Rel, "fan/") && strings.HasSuffix(e.Rel, "page.md") {
			pages++
		}
	}
	if pages != fanPages(n) {
		t.Fatalf("the fan of depth %d lists %d spellings of page.md, want %d", n, pages, fanPages(n))
	}

	entries, capped = viewer.WalkLiveRoutes(over, m)
	if !capped {
		t.Fatalf("the fan of depth %d (%d entries) reaches the cap", n+1, fanExamined(n+1))
	}
	rels := map[string]bool{}
	for _, e := range entries {
		rels[e.Rel] = true
	}
	for _, rel := range viewer.WalkRouteFiles(over, m) {
		if !rels[rel] {
			t.Fatalf("a capped walk still holds every name of the export's list: %s is missing", rel)
		}
	}
	if routes, ok := viewer.EnumerateLiveRoutes(over, m); ok {
		t.Fatalf("a capped walk yields no list: %d routes", len(routes))
	}
}

// aliasThroughChain plants a directory alias at rel (under docs/) that reaches the
// hidden directory hidden through a chain of links in-root links in all: rel itself,
// then the rest under chain. Both are dot names under the content root, which the walk
// never lists on its own.
func aliasThroughChain(t *testing.T, dir, rel, chain, hidden string, links int) {
	t.Helper()
	for _, d := range []string{chain, hidden} {
		if err := os.MkdirAll(filepath.Join(dir, "docs", d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	rest := links - 1
	for i := 0; i < rest; i++ {
		target := "l" + strconv.Itoa(i+1)
		if i == rest-1 {
			target = filepath.Join("..", hidden)
		}
		routesSymlink(t, target, filepath.Join(dir, "docs", chain, "l"+strconv.Itoa(i)))
	}
	up := strings.Repeat("../", strings.Count(rel, "/"))
	target := up + chain + "/l0"
	if rest == 0 {
		target = up + hidden
	}
	routesSymlink(t, filepath.FromSlash(target), filepath.Join(dir, "docs", filepath.FromSlash(rel)))
}

func TestRoutesANameUnderALinkDescentIsListedOnlyWhenTheServerPlacesItsWholeSpelling(t *testing.T) {
	// The walk half; the served half is in serve/serve_more_test.go.
	dir := contractLayer(t)
	// Two directory aliases in succession, each resolving through 128 links: either one
	// alone places, but their spelling together runs past the walk's 255-link budget.
	aliasThroughChain(t, dir, "entry", ".chain-a", ".hidden-a", 128)
	routesWrite(t, dir, "docs/.hidden-a/page.md", "# Shallow\n")
	aliasThroughChain(t, dir, ".hidden-a/next", ".chain-b", ".hidden-b", 128)
	routesWrite(t, dir, "docs/.hidden-b/page.md", "# Deep\n")
	live, ok := viewer.EnumerateLiveRoutes(dir, contractManifest(t, dir))
	if !ok {
		t.Fatal("the walk capped")
	}
	if !slices.Contains(live, "entry/page.md") {
		t.Fatalf("the shallow spelling is listed: %v", live)
	}
	for _, r := range live {
		if strings.HasPrefix(r, "entry/next/") {
			t.Fatalf("the deep spelling is not listed: %v", live)
		}
	}
}

func TestRoutesTheRealPathCallFailsOnAMissingPath(t *testing.T) {
	// What this pins is the platform call's own behaviour: resolving a name that does
	// not exist fails, as Node's native realpath does, rather than rebuilding the path.
	missing := filepath.Join(t.TempDir(), "absent", "ghost.md")
	if _, err := filepath.EvalSymlinks(missing); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("EvalSymlinks(missing) = %v, want an error that is fs.ErrNotExist", err)
	}
}

// --- an inheriting profile under every path that reaches its file ----------------
// The served answers are pinned in serve/serve_more_test.go; the calls below are the
// decision's own.

// inheritedMarker is the marker a resolved profile page keeps where its base's body
// begins.
const inheritedMarker = "<!-- inherited from: core -->"

// profileText is the reviewer profile under another id.
func profileText(id string) string {
	return strings.Replace(reviewer, "id: reviewer\n", "id: "+id+"\n", 1)
}

// bindAgent binds name to rel in the layer's `agents` map.
func bindAgent(t *testing.T, dir, name, rel string) {
	t.Helper()
	file := filepath.Join(dir, "leji.json")
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	agents, _ := data["agents"].(map[string]any)
	if agents == nil {
		agents = map[string]any{}
	}
	agents[name] = rel
	data["agents"] = agents
	out, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

// slashLink plants a symlink at rel whose target is target with its separators made
// the host's.
func slashLink(t *testing.T, dir, rel, target string) {
	t.Helper()
	routesSymlink(t, filepath.FromSlash(target), filepath.Join(dir, filepath.FromSlash(rel)))
}

// profileLayer is the layer serve/serve_more_test.go builds for the served answers:
// the example layer with inheriting profiles reached under every kind of spelling.
// Names holding a colon are made only off Windows. The viewer is generated before its
// two entries are written.
func profileLayer(t *testing.T) string {
	t.Helper()
	dir := routesLayer(t)
	colons := runtime.GOOS != "windows"
	files := [][2]string{
		{"docs/agents/broken.md", strings.Replace(profileText("broken"), "inherits: core\n", "inherits: ghost\n", 1)},
		{"docs/library/reviewer.md", reviewer},
		{"shared/outer.md", profileText("outer")},
		{"shared/far.md", profileText("far")},
		{"shared/farx.md", profileText("farx")},
		{"shared/outmd.md", profileText("outmd")},
		{"docs/library/stray.md", profileText("stray")},
		{"docs/drafts/draft.md", profileText("draft")},
		{"docs/extra/deep.md", profileText("deep")},
		{"docs/notes/loose.md", profileText("loose")},
		{"docs/roles/notes.txt", profileText("notes")},
		{"docs/agents/cr.md", strings.ReplaceAll(profileText("cr"), "\n", "\r")},
		{".leji/work/role.md", profileText("role")},
	}
	if colons {
		files = append(files, [2]string{"docs/C:bound.md", profileText("cbound")})
	}
	for _, f := range files {
		routesWrite(t, dir, f[0], f[1])
	}
	agents := [][2]string{
		{"reviewer", "docs/roles/reviewer.md"},
		{"outer", "shared/outer.md"},
		{"far", "docs/roles/far.md"},
		{"lib", "docs/agents/lib.md"},
		{"notes", "docs/roles/notes.txt"},
		{"farx", "docs/roles/far.txt"},
		{"outmd", "docs/roles/OUT.MD"},
		{"chrome", "docs/roles/chrome.md"},
	}
	if colons {
		agents = append(agents, [2]string{"cbound", "docs/C:bound.md"})
	}
	for _, a := range agents {
		bindAgent(t, dir, a[0], a[1])
	}
	links := [][2]string{
		{"docs/roles/reviewer.md", "../library/reviewer.md"},
		{"docs/roles/far.md", "../../shared/far.md"},
		{"docs/roles/far.txt", "../../shared/farx.md"},
		{"docs/roles/OUT.MD", "../../shared/outmd.md"},
		{"docs/roles/chrome.md", "../../.leji/viewer/chrome.md"},
		{"docs/partner.md", "agents/thought-partner.md"},
		{"docs/team", "agents"},
		{"docs/agents/alias.md", "thought-partner.md"},
		{"docs/hop.md", "partner.md"},
		{"docs/chain.md", "hop.md"},
		{"docs/P.MD", "agents/thought-partner.md"},
		{"docs/lost.md", "agents/broken.md"},
		{"docs/base.md", "agents/core.md"},
		{"docs/outer.md", "../shared/outer.md"},
		{"docs/private.md", "../.leji/work/role.md"},
		{"docs/gone.md", "agents/missing.md"},
		{"docs/notes.txt", "agents/thought-partner.md"},
		{"docs/domain/loop", ".."},
		{"docs/agents/lib.md", "../library/stray.md"},
		{"docs/stray.md", "library/stray.md"},
		{"docs/agents/ext.md", "../drafts/draft.md"},
		{"docs/agents/more", "../extra"},
		{"docs/notes-alias.md", "roles/notes.txt"},
		{"docs/cr.md", "agents/cr.md"},
	}
	if colons {
		links = append(links, [2]string{"docs/C:alias.md", "agents/thought-partner.md"})
	}
	for _, l := range links {
		slashLink(t, dir, l[0], l[1])
	}
	if err := os.Mkdir(filepath.Join(dir, "docs", "page.md"), 0o755); err != nil {
		t.Fatal(err)
	}
	slashLink(t, dir, "docs/page.md/index.html", "../agents/thought-partner.md")
	away, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	routesWrite(t, away, "away.md", profileText("away"))
	routesSymlink(t, filepath.Join(away, "away.md"), filepath.Join(dir, "docs", "away.md"))
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the profile layer's manifest loads")
	}
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	routesWrite(t, dir, ".leji/viewer/chrome.md", profileText("chrome"))
	if err := os.Remove(filepath.Join(dir, ".leji", "viewer", "_manifest.md")); err != nil {
		t.Fatal(err)
	}
	routesSymlink(t, "chrome.md", filepath.Join(dir, ".leji", "viewer", "_manifest.md"))
	return dir
}

func TestRoutesThePageFollowsTheBytesAboutToBeSent(t *testing.T) {
	dir := profileLayer(t)
	m := manifest.LoadManifest(dir).Manifest
	load := func() *manifest.Manifest { return manifest.LoadManifest(dir).Manifest }
	at := func(rel string) string { return filepath.Join(dir, filepath.FromSlash(rel)) }
	body := func(rel string) []byte {
		raw, err := os.ReadFile(at(rel))
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	tp := "docs/agents/thought-partner.md"
	own, ok := viewer.ResolvedProfilePage(dir, m, tp)
	if !ok || !strings.Contains(own, inheritedMarker) {
		t.Fatalf("the profile's own page: %v %s", ok, own)
	}
	if got, ok := viewer.ServedProfilePage(dir, load, at(tp), body(tp), "docs/partner.md"); !ok || got != own {
		t.Fatalf("a link's spelling gets the member's page: %v %s", ok, got)
	}
	for _, rel := range []string{"docs/agents/core.md", "docs/notes/loose.md"} {
		if got, ok := viewer.ServedProfilePage(dir, load, at(rel), body(rel), rel); ok {
			t.Fatalf("%s is sent as authored: %s", rel, got)
		}
	}
	stray := "docs/library/stray.md"
	if got, ok := viewer.ServedProfilePage(dir, load, at(stray), body(stray), stray); !ok || !strings.Contains(got, "the profile scan did not reach this file") {
		t.Fatalf("a file the scan does not reach gets its findings: %v %s", ok, got)
	}
	if got, ok := viewer.ServedProfilePage(dir, load, at(tp), body("docs/agents/core.md"), "docs/partner.md"); ok {
		t.Fatalf("the bytes decide, not the location: %s", got)
	}
	if got, ok := viewer.ResolvedProfilePage(dir, m, "docs/agents/alias.md"); !ok || got != own {
		t.Fatalf("a link inside the profiles directory gets the member's page: %v %s", ok, got)
	}
	if got, ok := viewer.ResolvedProfilePage(dir, m, "docs/partner.md"); ok {
		t.Fatalf("an unclaimed spelling is not judged by its spelling: %s", got)
	}
}

func TestRoutesAFileWithTwoDeclaredPathsIsAnsweredUnderAThirdWithTheFirstOnesPage(t *testing.T) {
	dir := routesLayer(t)
	if err := os.MkdirAll(filepath.Join(dir, "docs", "roles"), 0o755); err != nil {
		t.Fatal(err)
	}
	slashLink(t, dir, "docs/roles/tp.md", "../agents/thought-partner.md")
	bindAgent(t, dir, "tp", "docs/roles/tp.md")
	slashLink(t, dir, "docs/third.md", "agents/thought-partner.md")
	m := manifest.LoadManifest(dir).Manifest
	load := func() *manifest.Manifest { return manifest.LoadManifest(dir).Manifest }
	loc := filepath.Join(dir, "docs", "agents", "thought-partner.md")
	raw, err := os.ReadFile(loc)
	if err != nil {
		t.Fatal(err)
	}
	third, ok := viewer.ServedProfilePage(dir, load, loc, raw, "docs/third.md")
	first, _ := viewer.ResolvedProfilePage(dir, m, "docs/agents/thought-partner.md")
	second, _ := viewer.ResolvedProfilePage(dir, m, "docs/roles/tp.md")
	if !ok || third != first {
		t.Fatalf("the page of the first declared path: %v %s", ok, third)
	}
	if third == second {
		t.Fatal("not the page of the second")
	}
}

func TestRoutesTheInheritsCheckReadsNothingInAPrivateRole(t *testing.T) {
	dir := profileLayer(t)
	if viewer.DeclaresInherits(dir, "docs/private.md") {
		t.Fatal("a link into a private role is not read")
	}
	if !viewer.DeclaresInherits(dir, "docs/partner.md") {
		t.Fatal("a link to an inheriting profile declares it")
	}
}

func TestRoutesTheReaderAndTheBytesClassifierAgreeOnEveryOpening(t *testing.T) {
	dir := routesLayer(t)
	openings := []struct {
		id       string
		open     func(string) string
		declares bool
	}{
		{"o1", func(s string) string { return s }, true},
		{"o2", func(s string) string { return strings.ReplaceAll(s, "\n", "\r\n") }, true},
		{"o3", func(s string) string { return strings.ReplaceAll(s, "\n", "\r") }, false},
		{"o4", func(s string) string { return "\xef\xbb\xbf" + s }, false},
		{"o5", func(s string) string { return " " + s }, false},
		{"o6", func(s string) string { return "\n" + s }, false},
		{"o7", func(s string) string { return "-" + s }, false},
	}
	for _, o := range openings {
		t.Run(o.id, func(t *testing.T) {
			rel := "docs/agents/" + o.id + ".md"
			routesWrite(t, dir, rel, o.open(profileText(o.id)))
			raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
			if err != nil {
				t.Fatal(err)
			}
			if got := viewer.DeclaresInherits(dir, rel); got != o.declares {
				t.Fatalf("the reader says %v", got)
			}
			if got := viewer.DeclaresInheritsBytes(raw); got != o.declares {
				t.Fatalf("the bytes classifier says %v", got)
			}
		})
	}
}
