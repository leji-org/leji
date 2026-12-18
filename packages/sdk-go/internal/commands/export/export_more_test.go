package export

// The export's own legs, moved here with the pipeline they exercise: containment
// and the role reservation, the marker-verified clearing, the active-type exclusion,
// the default output role, and the relative-base export flavor. The generation half
// of each pairing stays with the generator.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/serve"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// exampleCopy is a scratch copy of the example layer, the fixture these legs export.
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

// Mirrors the Node test: viewer build exports a self-contained static folder
// carrying the protect warning, and refuses an escaping, root, or absolute --out.
func TestBuildViewerExportsAndRejects(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	r, err := BuildViewer(dir, m, "out", Options{})
	if err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	if r.Out != "out" {
		t.Fatalf("out = %q, want %q", r.Out, "out")
	}
	out := filepath.Join(dir, "out")
	// Chrome at the web root; the layer's markdown under /content/.
	for _, rel := range []string{
		"index.html",
		"assets/docsify.min.js",
		"content/boot-profile.md",
		"content/overview.md",
		"content/_sidebar.md",
		"content/domain/glossary.md",
	} {
		if _, err := os.Stat(filepath.Join(out, rel)); err != nil {
			t.Fatalf("expected exported %s: %v", rel, err)
		}
	}
	// The contained, regenerable .leji/ is never exported into the content.
	if _, err := os.Stat(filepath.Join(out, "content", ".leji")); err == nil {
		t.Fatal("expected .leji to be excluded from the export")
	}
	html, err := os.ReadFile(filepath.Join(out, "index.html"))
	if err != nil {
		t.Fatalf("read exported index.html: %v", err)
	}
	if !strings.HasPrefix(string(html), "<!--") {
		t.Fatal("expected the warning comment prepended")
	}
	if !strings.Contains(string(html), "Host the exported folder behind internal authentication") {
		t.Fatal("expected the protect-your-context warning in the exported index.html")
	}
	// Escaping, repo-root, and absolute outputs are refused before any removal.
	for _, bad := range []string{"../escape", ".", t.TempDir()} {
		if _, err := BuildViewer(dir, m, bad, Options{}); err == nil || !strings.Contains(err.Error(), "refusing to build the viewer") {
			t.Fatalf("BuildViewer(%q, Options{}): expected the containment refusal, got %v", bad, err)
		}
	}
}

// The reported reproduction: exporting into a governed directory used to rm -rf it
// and then recurse into its own output until the paths grew too long. The context
// root, anything inside it, and anything containing it are all refused.
func TestBuildViewerRefusesOutInsideTheContextRoot(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	glossary := filepath.Join(dir, "docs", "domain", "glossary.md")
	before, err := os.ReadFile(glossary)
	if err != nil {
		t.Fatalf("read glossary: %v", err)
	}
	for _, bad := range []string{"docs/domain", "docs"} {
		if _, err := BuildViewer(dir, m, bad, Options{}); err == nil || !strings.Contains(err.Error(), "refusing to build the viewer") {
			t.Fatalf("BuildViewer(%q, Options{}): expected the containment refusal, got %v", bad, err)
		}
	}
	after, err := os.ReadFile(glossary)
	if err != nil {
		t.Fatalf("glossary gone after the refusal: %v", err)
	}
	if string(after) != string(before) {
		t.Fatal("governed content changed despite the refusal")
	}
}

// The export clears a previous export (recognized by its own marker comment) and
// refuses any other occupied directory.
func TestBuildViewerClearsOnlyItsOwnExport(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := BuildViewer(dir, m, "out", Options{}); err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	stale := filepath.Join(dir, "out", "stale.txt")
	if err := os.WriteFile(stale, []byte("from the previous export"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := BuildViewer(dir, m, "out", Options{}); err != nil {
		t.Fatalf("rebuild into a previous export: %v", err)
	}
	if _, err := os.Stat(stale); err == nil {
		t.Fatal("expected a previous export to be rebuilt clean")
	}
	// An occupied directory that is not an export is somebody's content.
	occupied := filepath.Join(dir, "notes")
	if err := os.MkdirAll(occupied, 0o755); err != nil {
		t.Fatal(err)
	}
	keep := filepath.Join(occupied, "keep.md")
	if err := os.WriteFile(keep, []byte("# keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := BuildViewer(dir, m, "notes", Options{}); err == nil ||
		!strings.Contains(err.Error(), "neither empty nor a previous viewer export") {
		t.Fatalf("BuildViewer(notes, Options{}): expected the occupied-target refusal, got %v", err)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("the occupied target was touched: %v", err)
	}
	// An empty directory is a fine target.
	if err := os.MkdirAll(filepath.Join(dir, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := BuildViewer(dir, m, "empty", Options{}); err != nil {
		t.Fatalf("BuildViewer(empty, Options{}): %v", err)
	}
}

// Active file types never ride into the export: a static host would serve them as
// same-origin documents. The viewer's own vendored assets are unaffected.
func TestBuildViewerExcludesActiveContentTypes(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	for name, body := range map[string]string{
		"evil.html": "<script>alert(1)</script>",
		"evil.svg":  `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
	} {
		if err := os.WriteFile(filepath.Join(dir, "docs", name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := BuildViewer(dir, m, "out", Options{}); err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	out := filepath.Join(dir, "out")
	if _, err := os.Stat(filepath.Join(out, "content", "evil.html")); err == nil {
		t.Fatal("expected content/evil.html to be excluded from the export")
	}
	// SVG stays a first-class asset: viewer.logo/viewer.favicon may point at one
	// under the context root, and an SVG in an <img> never executes script.
	if _, err := os.Stat(filepath.Join(out, "content", "evil.svg")); err != nil {
		t.Fatalf("expected content/evil.svg to still be exported: %v", err)
	}
	for _, rel := range []string{"index.html", "assets/docsify.min.js"} {
		if _, err := os.Stat(filepath.Join(out, rel)); err != nil {
			t.Fatalf("expected the chrome's %s to survive: %v", rel, err)
		}
	}
	html, err := os.ReadFile(filepath.Join(out, "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	// Only the prepended warning comment, not the page below it (whose favicon
	// link legitimately names the vendored leji-logo.svg).
	warning, _, _ := strings.Cut(string(html), "-->")
	if !strings.Contains(warning, "Active file types") {
		t.Fatal("expected the export warning to name the exclusion")
	}
	if strings.Contains(warning, ".svg") {
		t.Fatal("the warning must not claim SVG is excluded")
	}
}

func TestBuildViewerDefaultOutputIsTheDistRole(t *testing.T) {
	dir := exampleCopy(t)
	// exampleCopy copies the working tree, which may carry a gitignored pre-1.4
	// `docs/.leji/` left by a local run; clear it so the absence asserted below is
	// this run's doing and not a checkout's history.
	if err := os.RemoveAll(filepath.Join(dir, "docs", ".leji")); err != nil {
		t.Fatal(err)
	}
	m := manifest.LoadManifest(dir).Manifest
	r, err := BuildViewer(dir, m, "", Options{})
	if err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	if got := filepath.ToSlash(r.Out); got != ".leji/dist" {
		t.Fatalf("default output = %q, want %q", got, ".leji/dist")
	}
	for _, rel := range []string{".leji/dist/index.html", ".leji/dist/content/boot-profile.md"} {
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("expected %s: %v", rel, err)
		}
	}
	// The pre-1.4 locations are never created, and nothing reads or writes a tree
	// under the context root: a run leaves rootPath/.leji/ absent.
	if _, err := os.Stat(filepath.Join(dir, "docs", ".leji")); err == nil {
		t.Fatal("no tree must be created under the context root")
	}
	if _, err := os.Stat(filepath.Join(dir, ".leji", "viewer-dist")); err == nil {
		t.Fatal("the old output name must not be used")
	}
}

func TestBuildViewerOutNeverResolvesInsideALejiRoleButDist(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	// The roles are the tool's own: an export target inside any of them is refused,
	// including a role this version has never heard of, because the rule denies by name
	// rather than listing what to protect.
	for _, target := range []string{".leji", ".leji/mounts", ".leji/mounts/cache", ".leji/viewer", ".leji/work", ".leji/future"} {
		if _, err := BuildViewer(dir, m, target, Options{}); err == nil ||
			!strings.Contains(err.Error(), "reserved for the tool's own roles") {
			t.Fatalf("--out %s must be refused, got %v", target, err)
		}
	}
	// The canary bytes a refusal must never have touched: the private roles are still
	// exactly as planted.
	writeUnder(t, dir, ".leji/mounts/store/keep", "private\n")
	if _, err := BuildViewer(dir, m, ".leji/mounts", Options{}); err == nil {
		t.Fatal("--out .leji/mounts must be refused")
	}
	body, err := os.ReadFile(filepath.Join(dir, ".leji", "mounts", "store", "keep"))
	if err != nil || string(body) != "private\n" {
		t.Fatal("the private role must be intact")
	}
	// The reserved role itself is the one accepted spelling.
	if _, err := BuildViewer(dir, m, ".leji/dist", Options{}); err != nil {
		t.Fatalf(".leji/dist must be accepted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".leji", "dist", "index.html")); err != nil {
		t.Fatalf("expected the export at the dist role: %v", err)
	}
	// EXACT: the reservation names the directory the role is, never a path underneath
	// it, relative or absolute, since a caller may spell either.
	for _, target := range []string{".leji/dist/site", filepath.Join(dir, ".leji", "dist", "site")} {
		if _, err := BuildViewer(dir, m, target, Options{}); err == nil ||
			!strings.Contains(err.Error(), "is the reserved export target itself, never a path inside it") {
			t.Fatalf("--out %s must be refused, got %v", target, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, ".leji", "dist", "site")); err == nil {
		t.Fatal("nothing must be written inside the reserved target")
	}
}

// caseInsensitiveFs reports whether this directory sits on a filesystem that cannot
// tell `.leji` from `.LEJI`. Asked of the volume rather than inferred from the
// platform: a case-sensitive volume on macOS and a case-insensitive one on Linux
// both exist.
func caseInsensitiveFs(t *testing.T, dir string) bool {
	t.Helper()
	probe := filepath.Join(dir, "leji-case-probe")
	if err := os.MkdirAll(probe, 0o755); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.RemoveAll(probe) }()
	_, err := os.Stat(filepath.Join(dir, "LEJI-CASE-PROBE"))
	return err == nil
}

func TestBuildViewerOutIsJudgedInResolvedForm(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	writeUnder(t, dir, ".leji/mounts/store/keep", "private\n")
	// A symlink is a spelling, not an exemption: what the write would land in is what
	// the reservation judges, so an ordinary-looking --out that redirects into a private
	// role is refused exactly as the literal path is.
	if err := os.Symlink(filepath.Join(".leji", "mounts"), filepath.Join(dir, "redirect")); err != nil {
		t.Fatal(err)
	}
	if _, err := BuildViewer(dir, m, "redirect/export", Options{}); err == nil ||
		!strings.Contains(err.Error(), "reserved for the tool's own roles") {
		t.Fatalf("a redirected --out must be refused, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".leji", "mounts", "export")); err == nil {
		t.Fatal("nothing must be written through it")
	}
	if body, err := os.ReadFile(filepath.Join(dir, ".leji", "mounts", "store", "keep")); err != nil || string(body) != "private\n" {
		t.Fatal("the private role must be intact")
	}
	// Where the filesystem cannot tell the two spellings apart, `.LEJI/` names the
	// reserved role and is refused as one. Where it can, `.LEJI/` is an ordinary
	// directory name and there is nothing to assert, so the volume decides.
	if caseInsensitiveFs(t, dir) {
		if _, err := BuildViewer(dir, m, ".LEJI/mounts/export", Options{}); err == nil ||
			!strings.Contains(err.Error(), "reserved for the tool's own roles") {
			t.Fatalf("a case-variant spelling of a reserved role is the reserved role, got %v", err)
		}
		if _, err := os.Stat(filepath.Join(dir, ".leji", "mounts", "export")); err == nil {
			t.Fatal("nothing must be written under the case variant")
		}
	}
	// The redirection rule is about the destination, not about symlinks: one that lands
	// somewhere ordinary still exports.
	if err := os.MkdirAll(filepath.Join(dir, "real-out"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real-out", filepath.Join(dir, "link-out")); err != nil {
		t.Fatal(err)
	}
	if _, err := BuildViewer(dir, m, "link-out", Options{}); err != nil {
		t.Fatalf("an ordinary redirected --out must export: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "real-out", "index.html")); err != nil {
		t.Fatalf("the export must land in the resolved target: %v", err)
	}
}

func TestBuildViewerExportFlavorCarriesNoRootAbsoluteURL(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := BuildViewer(dir, m, "", Options{}); err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	served, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	exported, err := os.ReadFile(filepath.Join(dir, ".leji", "dist", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	// One code path, two flavors: the servable area holds the app-root base, the export
	// holds the relative one. index.html is the only file that differs.
	if !strings.Contains(string(served), `"basePath":"/content/"`) {
		t.Fatal("the served flavor must mount content at the app root")
	}
	if !strings.Contains(string(served), `href="/assets/leji-logo.svg"`) {
		t.Fatal("the served favicon must be app-root absolute")
	}
	if !strings.Contains(string(exported), `"basePath":"content/"`) {
		t.Fatal("the exported flavor must mount content relative to the page")
	}
	if strings.Contains(string(exported), `"basePath":"/content/"`) {
		t.Fatal("no export-flavored page may keep the app-root base")
	}
	// The machine-checkable proxy gate for subpath hosting: nothing in the exported
	// shell (attributes or config) addresses the server root. (Sidebar link
	// destinations are route strings resolved against basePath, not fetch paths, and
	// live in _sidebar.md, not here.)
	body := string(exported)
	if i := strings.Index(body, "-->"); i >= 0 {
		body = body[i+3:]
	}
	if hits := rootAbsoluteAttrRe.FindAllString(body, -1); len(hits) > 0 {
		t.Fatalf("root-absolute href/src in the exported shell: %v", hits)
	}
	if hits := rootAbsoluteConfigRe.FindAllString(body, -1); len(hits) > 0 {
		t.Fatalf("root-absolute URL inside the exported config block: %v", hits)
	}
	// The servable area never holds export-flavored bytes, and the two trees agree on
	// everything else the chrome ships.
	for _, rel := range []string{"assets/viewer-boot.js", "assets/docsify.min.js"} {
		a, err := os.ReadFile(filepath.Join(dir, ".leji", "dist", filepath.FromSlash(rel)))
		if err != nil {
			t.Fatal(err)
		}
		b, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", filepath.FromSlash(rel)))
		if err != nil {
			t.Fatal(err)
		}
		if string(a) != string(b) {
			t.Fatalf("%s must be flavor-neutral", rel)
		}
	}
}

// The export flavor's proxy gate: no URL the exported chrome emits may be
// root-absolute, or the tree breaks the moment it is hosted under a subpath.
var (
	rootAbsoluteAttrRe   = regexp.MustCompile(`(?:href|src)="/[^"]*"`)
	rootAbsoluteConfigRe = regexp.MustCompile(`\\"/(?:content|assets)/[^\\"]*\\"`)
)

func TestClearableExportPropagatesAnOperationalReadFailure(t *testing.T) {
	// The marker that authorizes clearing a previous export is read through the
	// verified read. A refusal is "not a previous export"; an operational failure on
	// an allowed path is the filesystem failing, and the reference lets it throw, so
	// it travels out as an error rather than deciding the delete either way. Mutation
	// that reddens: swallow the error in clearableExport: the run reports the
	// occupied-target refusal instead of the read failure.
	if os.Geteuid() == 0 {
		t.Skip("running as root bypasses permission bits; the read cannot be made to fail")
	}
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	marker := filepath.Join(dir, "out", "index.html")
	writeUnder(t, dir, "out/index.html", exportMarker+"previous export\n")
	if err := os.Chmod(marker, 0o000); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(marker, 0o644) }()
	if f, oerr := os.Open(marker); oerr == nil {
		_ = f.Close()
		t.Skip("this platform ignores the mode; the read cannot be made to fail")
	}

	_, err := BuildViewer(dir, m, "out", Options{})
	if err == nil {
		t.Fatal("an unreadable marker must fail the run, not decide the clear")
	}
	if strings.Contains(err.Error(), "neither empty nor a previous viewer export") {
		t.Fatalf("the read failure must not be reported as an occupied target: %v", err)
	}
	if !strings.Contains(err.Error(), "permission denied") {
		t.Fatalf("the operational failure must surface: %v", err)
	}
}

// A layer with no decisions category generates no decisions page, so the export's
// copy is conditional on the same predicate. An unconditional copyChrome would
// refuse the missing chrome file and fail the whole build. Mirrors the Node test.
func TestBuildViewerCarriesNoDecisionsPageWithoutTheCategory(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	delete(m.Categories, "decisions")
	res, err := BuildViewer(dir, m, "", Options{})
	if err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	if !res.Wrote {
		t.Fatal("the export still runs")
	}
	if _, err := os.Stat(filepath.Join(dir, ".leji", "viewer", "_decisions.md")); !os.IsNotExist(err) {
		t.Fatalf("no decisions page should be generated: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(res.Out), "content", "_decisions.md")); !os.IsNotExist(err) {
		t.Fatalf("the export should carry no decisions page: %v", err)
	}
}

// The route list and the not-found page read identically from the local server and
// from the export: the two generated files route-equivalence covers in the
// reference suite, whose crawl of every other route the byte-identical tree carries.
func TestBuildViewerRouteListAndNotFoundPageMatchTheServedOnes(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	res, err := BuildViewer(dir, m, "", Options{})
	if err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	ln, srv, err := serve.Serve(dir, 0, m.RootPath, nil)
	if err != nil {
		t.Fatalf("Serve: %v", err)
	}
	t.Cleanup(func() { srv.Close() })
	go func() { _ = srv.Serve(ln) }()
	for _, rel := range []string{viewer.RoutesRel, viewer.NotFoundRel} {
		resp, err := http.Get("http://" + ln.Addr().String() + "/content/" + rel)
		if err != nil {
			t.Fatalf("GET /content/%s: %v", rel, err)
		}
		served, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /content/%s: status %d (%v), want 200", rel, resp.StatusCode, err)
		}
		exported, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(res.Out), "content", rel))
		if err != nil {
			t.Fatalf("the export carries %s: %v", rel, err)
		}
		if !bytes.Equal(served, exported) {
			t.Fatalf("served and exported bytes differ for %s:\n%s\n---\n%s", rel, served, exported)
		}
	}
}

// --- a carried file of a profile that inherits is exported as the server answers it --

const onWindows = runtime.GOOS == "windows"

// inheritedMarker is the marker a resolved profile page keeps where its base's body
// begins.
const inheritedMarker = "<!-- inherited from: core -->"

const reviewerProfile = "---\n" +
	"id: reviewer\n" +
	"name: Reviewer\n" +
	"role: reviewer\n" +
	"purpose: Reviews a change before it lands.\n" +
	"inherits: core\n" +
	"requiredRead:\n" +
	"  - docs/boot-profile.md\n" +
	"mustAskWhen:\n" +
	"  - the change deletes customer data\n" +
	"---\n" +
	"\n" +
	"# Reviewer\n" +
	"\n" +
	"Reads the diff.\n"

// profileText is the reviewer profile under another id.
func profileText(id string) string {
	return strings.Replace(reviewerProfile, "id: reviewer\n", "id: "+id+"\n", 1)
}

// plantLink plants a symlink at rel under dir whose target is target, a relative path
// written with "/", or an absolute one.
func plantLink(t *testing.T, dir, rel, target string) {
	t.Helper()
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("mkdir for %s: %v", rel, err)
	}
	if !filepath.IsAbs(target) {
		target = filepath.FromSlash(target)
	}
	if err := os.Symlink(target, abs); err != nil {
		t.Fatalf("link %s: %v", rel, err)
	}
}

func bindAgent(t *testing.T, dir, name, rel string) {
	t.Helper()
	file := filepath.Join(dir, "leji.json")
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatalf("read leji.json: %v", err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatalf("parse leji.json: %v", err)
	}
	agents, _ := data["agents"].(map[string]any)
	if agents == nil {
		agents = map[string]any{}
	}
	agents[name] = rel
	data["agents"] = agents
	out, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		t.Fatalf("encode leji.json: %v", err)
	}
	if err := os.WriteFile(file, append(out, '\n'), 0o644); err != nil {
		t.Fatalf("write leji.json: %v", err)
	}
}

// realExampleCopy is exampleCopy at its real path: on macOS the temp dir is a symlink,
// which the export resolves.
func realExampleCopy(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(exampleCopy(t))
	if err != nil {
		t.Fatalf("resolve the copy: %v", err)
	}
	return dir
}

// openings are the openings of a profile's frontmatter, by the id of the file that
// carries it.
var openings = []struct {
	id   string
	open func(string) string
}{
	{"o1", func(s string) string { return s }},
	{"o2", func(s string) string { return strings.ReplaceAll(s, "\n", "\r\n") }},
	{"o3", func(s string) string { return strings.ReplaceAll(s, "\n", "\r") }},
	{"o4", func(s string) string { return "\uFEFF" + s }},
	{"o5", func(s string) string { return " " + s }},
	{"o6", func(s string) string { return "\n" + s }},
	{"o7", func(s string) string { return "-" + s }},
}

// profileLayer is the example layer with inheriting profiles reached under every
// spelling the export carries or leaves out. Bound profiles inside and outside the
// content root and under names that are not markdown; links to them by file, by
// directory, in a chain, through an ancestor and from a directory's index.html; files a
// binding or a link under the profiles directory reaches that the profile scan does not
// read; a profile whose fence ends in a lone CR; the openings of a frontmatter block
// under a name that is not markdown; a file that is not markdown and opens a block that
// declares nothing, executable where the platform has the bits; and links that leave
// the content root, enter a private role, leave the repository or dangle.
func profileLayer(t *testing.T) string {
	t.Helper()
	dir := realExampleCopy(t)
	files := [][2]string{
		{"docs/agents/broken.md", strings.Replace(profileText("broken"), "inherits: core\n", "inherits: ghost\n", 1)},
		{"docs/library/reviewer.md", reviewerProfile},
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
		{"docs/library/plain.txt", profileText("plain")},
		{"docs/library/inward.md", profileText("inward")},
		{"docs/notes/run.txt", "---\nkind: note\n---\nbody\n"},
	}
	for _, o := range openings {
		files = append(files, [2]string{"docs/agents/" + o.id + ".txt", o.open(profileText(o.id))})
	}
	for _, f := range files {
		writeUnder(t, dir, f[0], f[1])
	}
	if err := os.Chmod(filepath.Join(dir, "docs", "notes", "run.txt"), 0o755); err != nil {
		t.Fatalf("chmod run.txt: %v", err)
	}
	for _, a := range [][2]string{
		{"reviewer", "docs/roles/reviewer.md"},
		{"outer", "shared/outer.md"},
		{"far", "docs/roles/far.md"},
		{"lib", "docs/agents/lib.md"},
		{"notes", "docs/roles/notes.txt"},
		{"farx", "docs/roles/far.txt"},
		{"outmd", "docs/roles/OUT.MD"},
		{"plain", "docs/roles/plain.md"},
		{"inward", "shared/inward.md"},
	} {
		bindAgent(t, dir, a[0], a[1])
	}
	for _, l := range [][2]string{
		{"docs/roles/reviewer.md", "../library/reviewer.md"},
		{"docs/roles/far.md", "../../shared/far.md"},
		{"docs/roles/far.txt", "../../shared/farx.md"},
		{"docs/roles/OUT.MD", "../../shared/outmd.md"},
		{"docs/roles/plain.md", "../library/plain.txt"},
		{"shared/inward.md", "../docs/library/inward.md"},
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
		{"docs/page.md/index.html", "../agents/thought-partner.md"},
	} {
		plantLink(t, dir, l[0], l[1])
	}
	away, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("resolve the outside dir: %v", err)
	}
	writeUnder(t, away, "away.md", profileText("away"))
	plantLink(t, dir, "docs/away.md", filepath.Join(away, "away.md"))
	return dir
}

// captured runs fn with the process's standard output and standard error read into
// the two strings it hands back.
func captured(t *testing.T, fn func()) (string, string) {
	t.Helper()
	origOut, origErr := os.Stdout, os.Stderr
	rOut, wOut, _ := os.Pipe()
	rErr, wErr, _ := os.Pipe()
	os.Stdout, os.Stderr = wOut, wErr
	outc, errc := make(chan []byte), make(chan []byte)
	go func() { b, _ := io.ReadAll(rOut); outc <- b }()
	go func() { b, _ := io.ReadAll(rErr); errc <- b }()
	func() {
		defer func() {
			wOut.Close()
			wErr.Close()
			os.Stdout, os.Stderr = origOut, origErr
		}()
		fn()
	}()
	return string(<-outc), string(<-errc)
}

// exportLayer exports dir and hands back the run's result and what it wrote to
// standard output and standard error.
func exportLayer(t *testing.T, dir string) (BuildResult, string, string) {
	t.Helper()
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the layer's manifest reads")
	}
	var res BuildResult
	var err error
	stdout, stderr := captured(t, func() { res, err = BuildViewer(dir, m, "", Options{}) })
	if err != nil || !res.Wrote {
		t.Fatalf("the layer exports: %v %v", err, res.Findings)
	}
	return res, stdout, stderr
}

type getter func(rel string) (int, []byte)

// exportedAndServed exports dir, then hands body the exported content directory and a
// GET of the same layer's local server.
func exportedAndServed(t *testing.T, dir string, body func(outContent string, get getter)) {
	t.Helper()
	exportLayer(t, dir)
	m := manifest.LoadManifest(dir).Manifest
	ln, srv, err := serve.Serve(dir, 0, m.RootPath, nil)
	if err != nil {
		t.Fatalf("Serve: %v", err)
	}
	defer srv.Close()
	go func() { _ = srv.Serve(ln) }()
	body(filepath.Join(dir, ".leji", "dist", "content"), func(rel string) (int, []byte) {
		resp, err := http.Get("http://" + ln.Addr().String() + "/content/" + rel)
		if err != nil {
			t.Fatalf("GET /content/%s: %v", rel, err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("read /content/%s: %v", rel, err)
		}
		return resp.StatusCode, b
	})
}

// exportedProblem says why the exported rel is not what expected and the server's
// answer say, with sameAs another exported path whose bytes it must equal; "" when it
// is. expected is a profile's page ("page"), the findings page for a file the profile
// scan did not reach, naming its repository path ("unreached"), a profile's findings
// page ("unresolved"), the source file's bytes ("file"), or the server's answer alone
// ("served"); "absent": the export carries nothing at the path.
func exportedProblem(dir, outContent string, get getter, rel, expected, sameAs string) string {
	at := filepath.Join(outContent, filepath.FromSlash(rel))
	if expected == "absent" {
		if _, err := os.Lstat(at); err == nil {
			return "is exported"
		}
		return ""
	}
	data, err := os.ReadFile(at)
	if err != nil {
		return "is not exported"
	}
	text := string(data)
	status, served := get(rel)
	if status != http.StatusOK {
		return fmt.Sprintf("the server answers %d", status)
	}
	if !bytes.Equal(data, served) {
		return "is not the server's answer"
	}
	if sameAs != "" {
		other, err := os.ReadFile(filepath.Join(outContent, filepath.FromSlash(sameAs)))
		if err != nil || !bytes.Equal(data, other) {
			return "is not the exported " + sameAs
		}
	}
	repoRel := "docs/" + rel
	source := func() []byte {
		b, _ := os.ReadFile(filepath.Join(dir, filepath.FromSlash(repoRel)))
		return b
	}
	switch expected {
	case "page":
		if !strings.Contains(text, inheritedMarker) {
			return "does not hold " + inheritedMarker
		}
		if strings.HasPrefix(text, "---") {
			return "opens with ---"
		}
	case "unreached":
		for _, words := range []string{"unresolved profile", "the profile scan did not reach this file", repoRel} {
			if !strings.Contains(text, words) {
				return "does not hold " + words
			}
		}
		if strings.HasPrefix(text, "---") {
			return "opens with ---"
		}
		if bytes.Equal(data, source()) {
			return "is the file"
		}
	case "unresolved":
		if !strings.Contains(text, "unresolved profile") {
			return "does not hold unresolved profile"
		}
		if strings.HasPrefix(text, "---") {
			return "opens with ---"
		}
	case "file":
		if !bytes.Equal(data, source()) {
			return "is not the file"
		}
	}
	return ""
}

type exportedRow struct {
	rels     []string
	expected string
	sameAs   string
}

// exportedRows are every path the profile layer's export is pinned at, under
// content/: what the exported bytes are, and another exported path they equal.
var exportedRows = []exportedRow{
	{[]string{"library/reviewer.md"}, "page", "roles/reviewer.md"},
	{[]string{"library/stray.md"}, "unreached", ""},
	{[]string{"drafts/draft.md"}, "unreached", ""},
	{[]string{"extra/deep.md"}, "unreached", ""},
	{[]string{"agents/thought-partner.md"}, "page", ""},
	{[]string{"roles/reviewer.md"}, "page", ""},
	{[]string{"agents/broken.md"}, "unresolved", ""},
	{[]string{"agents/core.md"}, "file", ""},
	{[]string{"domain/glossary.md"}, "file", ""},
	{[]string{"notes/loose.md"}, "file", ""},
	{[]string{"roles/notes.txt"}, "page", ""},
	{[]string{"roles/far.md", "roles/far.txt", "roles/OUT.MD"}, "page", ""},
	{[]string{"agents/cr.md"}, "served", ""},
	{[]string{"library/plain.txt"}, "page", "roles/plain.md"},
	{[]string{"library/inward.md"}, "page", ""},
	{[]string{"notes/run.txt"}, "file", ""},
	{[]string{
		"partner.md",
		"team",
		"agents/alias.md",
		"hop.md",
		"chain.md",
		"P.MD",
		"lost.md",
		"base.md",
		"outer.md",
		"private.md",
		"gone.md",
		"away.md",
		"notes.txt",
		"domain/loop",
		"agents/lib.md",
		"stray.md",
		"agents/ext.md",
		"agents/more",
		"notes-alias.md",
		"cr.md",
		"page.md/index.html",
	}, "absent", ""},
}

// openingRows are the openings of a frontmatter block under a name that is not
// markdown.
var openingRows = []exportedRow{
	{[]string{"agents/o1.txt", "agents/o2.txt"}, "unreached", ""},
	{[]string{"agents/o3.txt"}, "served", ""},
	{[]string{"agents/o4.txt", "agents/o5.txt", "agents/o6.txt", "agents/o7.txt"}, "file", ""},
}

// exportedProblems are the problems of every path of rows in the export of dir.
func exportedProblems(t *testing.T, dir string, rows []exportedRow) []string {
	t.Helper()
	var problems []string
	exportedAndServed(t, dir, func(outContent string, get getter) {
		for _, row := range rows {
			for _, rel := range row.rels {
				if p := exportedProblem(dir, outContent, get, rel, row.expected, row.sameAs); p != "" {
					problems = append(problems, rel+": "+p)
				}
			}
		}
	})
	return problems
}

func TestAnExportWritesEveryCarriedFileAsTheLocalServerAnswersIt(t *testing.T) {
	dir := profileLayer(t)
	if problems := exportedProblems(t, dir, exportedRows); len(problems) > 0 {
		t.Fatalf("%d paths differ:\n%s", len(problems), strings.Join(problems, "\n"))
	}
}

func TestAFileUnderANameThatIsNotMarkdownIsJudgedByItsBytes(t *testing.T) {
	dir := profileLayer(t)
	if problems := exportedProblems(t, dir, openingRows); len(problems) > 0 {
		t.Fatalf("%d paths differ:\n%s", len(problems), strings.Join(problems, "\n"))
	}
	if !onWindows {
		info, err := os.Stat(filepath.Join(dir, ".leji", "dist", "content", "notes", "run.txt"))
		if err != nil || info.Mode().Perm() != 0o755 {
			t.Fatalf("the executable bits are kept: %v %v", info, err)
		}
	}
}

// startPages are each start page: how docs/overview.md is planted on a copy of the
// example layer, and what its export must be. "map": it opens with --- and carries the
// rendered map between its markers.
var startPages = []struct {
	name     string
	plant    func(t *testing.T, dir string)
	expected string
	sameAs   string
}{
	{"the file behind a bound link", func(t *testing.T, dir string) {
		writeUnder(t, dir, "docs/overview.md", profileText("home"))
		bindAgent(t, dir, "home", "docs/roles/home.md")
		plantLink(t, dir, "docs/roles/home.md", "../overview.md")
	}, "page", "roles/home.md"},
	{"a file a bound link the profile scan does not read names", func(t *testing.T, dir string) {
		writeUnder(t, dir, "docs/overview.md", profileText("home"))
		bindAgent(t, dir, "home", "docs/agents/home.md")
		plantLink(t, dir, "docs/agents/home.md", "../overview.md")
	}, "unreached", ""},
	{"a bound profile at its own path", func(t *testing.T, dir string) {
		writeUnder(t, dir, "docs/overview.md", profileText("home"))
		bindAgent(t, dir, "home", "docs/overview.md")
	}, "page", ""},
	{"a page that declares inherits and is no profile", func(t *testing.T, dir string) {
		writeUnder(t, dir, "docs/overview.md",
			"---\ninherits: core\n---\n# Home\n\n<!-- leji:generated-map:start -->\n<!-- leji:generated-map:end -->\n")
	}, "map", ""},
}

func TestAStartPageThatInheritsIsWrittenAsThePageTheLocalServerAnswers(t *testing.T) {
	var problems []string
	for _, sp := range startPages {
		dir := realExampleCopy(t)
		if err := os.Remove(filepath.Join(dir, "docs", "overview.md")); err != nil {
			t.Fatalf("remove the overview: %v", err)
		}
		sp.plant(t, dir)
		exportedAndServed(t, dir, func(outContent string, get getter) {
			if sp.expected != "map" {
				if p := exportedProblem(dir, outContent, get, "overview.md", sp.expected, sp.sameAs); p != "" {
					problems = append(problems, sp.name+": "+p)
				}
				return
			}
			exported, _ := os.ReadFile(filepath.Join(outContent, "overview.md"))
			status, served := get("overview.md")
			if status != http.StatusOK || !bytes.Equal(exported, served) {
				problems = append(problems, sp.name+": not the server's answer")
			}
			m := manifest.LoadManifest(dir).Manifest
			gen, err := viewer.GenerateViewer(dir, m)
			if err != nil {
				t.Fatalf("GenerateViewer: %v", err)
			}
			source, _ := os.ReadFile(filepath.Join(dir, "docs", "overview.md"))
			want, markersFound := viewer.RenderOverview(string(source), m, gen.IndexEntries)
			text := string(exported)
			if !strings.HasPrefix(text, "---\ninherits: core\n---\n") {
				problems = append(problems, sp.name+": does not open with its block")
			}
			if !markersFound || !strings.Contains(want, "```mermaid\n") || text != want {
				problems = append(problems, sp.name+": does not carry the map between its markers")
			}
		})
	}
	if len(problems) > 0 {
		t.Fatalf("%d start pages differ:\n%s", len(problems), strings.Join(problems, "\n"))
	}
}

func TestAnExportThatWritesAFindingsPageReportsNothingMore(t *testing.T) {
	dir := profileLayer(t)
	res, stdout, _ := exportLayer(t, dir)
	found, err := json.Marshal(res.Findings)
	if err != nil {
		t.Fatalf("encode the findings: %v", err)
	}
	for _, words := range []string{"unresolved profile", "the profile scan did not reach this file"} {
		if strings.Contains(stdout, words) || strings.Contains(string(found), words) {
			t.Fatalf("the output or the findings hold %s: %s %s", words, stdout, found)
		}
	}
	exported, err := os.ReadFile(filepath.Join(dir, ".leji", "dist", "content", viewer.RoutesRel))
	if err != nil {
		t.Fatalf("the export carries the route list: %v", err)
	}
	generated, _ := os.ReadFile(filepath.Join(dir, ".leji", "viewer", viewer.RoutesRel))
	if !bytes.Equal(exported, generated) {
		t.Fatal("the exported route list is the generated one")
	}
	var list struct{ Routes []string }
	if err := json.Unmarshal(exported, &list); err != nil {
		t.Fatalf("parse the route list: %v", err)
	}
	for _, rel := range []string{"library/reviewer.md", "library/stray.md"} {
		if !slices.Contains(list.Routes, rel) {
			t.Fatalf("%s is listed: %v", rel, list.Routes)
		}
	}
}

// warnedBlock is a frontmatter block that declares no inherits, read without error, for
// which the TypeScript reader reports a YAML warning: an unknown tag, read as text.
const warnedBlock = "---\ntitle: !custom Tagged\n---\nbody\n"

// layerStderr is what an export of each warning layer writes to standard error.
var layerStderr = map[string]string{"plain": "", "scanned": ""}

// warnedLayer is the example layer plus a markdown file and a file that is not
// markdown, each opening with the block that draws a warning; with scanned, also a
// profile whose block draws the same warning and a profile behind a bound link, so the
// file behind the link is judged with the profile set read.
func warnedLayer(t *testing.T, scanned bool) string {
	t.Helper()
	dir := realExampleCopy(t)
	writeUnder(t, dir, "docs/notes/warn.md", warnedBlock)
	writeUnder(t, dir, "docs/notes/warn.txt", warnedBlock)
	if err := os.Chmod(filepath.Join(dir, "docs", "notes", "warn.txt"), 0o600); err != nil {
		t.Fatalf("chmod warn.txt: %v", err)
	}
	if scanned {
		writeUnder(t, dir, "docs/agents/noisy.md",
			strings.Replace(profileText("noisy"), "inherits: core\n", "title: !custom Tagged\n", 1))
		writeUnder(t, dir, "docs/library/reviewer.md", reviewerProfile)
		bindAgent(t, dir, "reviewer", "docs/roles/reviewer.md")
		plantLink(t, dir, "docs/roles/reviewer.md", "../library/reviewer.md")
	}
	return dir
}

func TestAnExportPrintsNothingMoreForAFileWhoseFrontmatterDrawsAWarning(t *testing.T) {
	plain := warnedLayer(t, false)
	if _, _, stderr := exportLayer(t, plain); stderr != layerStderr["plain"] {
		t.Fatalf("the standard error is the same: %q", stderr)
	}
	content := filepath.Join(plain, ".leji", "dist", "content", "notes")
	for _, name := range []string{"warn.md", "warn.txt"} {
		if got, _ := os.ReadFile(filepath.Join(content, name)); string(got) != warnedBlock {
			t.Fatalf("%s is the file: %q", name, got)
		}
	}
	if !onWindows {
		if info, err := os.Stat(filepath.Join(content, "warn.txt")); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("with its mode: %v %v", info, err)
		}
	}

	scanned := warnedLayer(t, true)
	if _, _, stderr := exportLayer(t, scanned); stderr != layerStderr["scanned"] {
		t.Fatalf("the standard error is the same: %q", stderr)
	}
	exported := filepath.Join(scanned, ".leji", "dist", "content")
	page, _ := os.ReadFile(filepath.Join(exported, "library", "reviewer.md"))
	if !strings.Contains(string(page), inheritedMarker) {
		t.Fatalf("the file behind the bound link is a page: %s", page)
	}
	own, _ := os.ReadFile(filepath.Join(exported, "roles", "reviewer.md"))
	if !bytes.Equal(page, own) {
		t.Fatal("and its member's page")
	}
}
