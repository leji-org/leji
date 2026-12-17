package serve

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/export"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// exampleCopy is a scratch copy of the example layer, the fixture the serve legs
// answer requests against.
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

func TestServeServesViewerAndContent(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	ln, srv, err := Serve(dir, 0, m.RootPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	go func() { _ = srv.Serve(ln) }()

	base := "http://" + ln.Addr().String()
	get := func(p string) (int, string) {
		resp, err := http.Get(base + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp.StatusCode, string(body)
	}

	if code, body := get("/"); code != http.StatusOK || !strings.Contains(body, "viewer-boot.js") {
		t.Fatalf("GET /: status %d (want 200) body lacks boot script", code)
	}
	if code, _ := get("/assets/docsify.min.js"); code != http.StatusOK {
		t.Fatalf("GET /assets/docsify.min.js: status %d, want 200", code)
	}
	if code, _ := get("/content/domain/glossary.md"); code != http.StatusOK {
		t.Fatalf("GET /content/domain/glossary.md: status %d, want 200", code)
	}
	// The generated sidebar is served as if at the content root.
	if code, _ := get("/content/_sidebar.md"); code != http.StatusOK {
		t.Fatalf("GET /content/_sidebar.md: status %d, want 200", code)
	}
	// The internal .leji path is not reachable by a direct URL.
	if code, _ := get("/content/.leji/viewer/index.html"); code != http.StatusNotFound {
		t.Fatalf("GET /content/.leji/viewer/index.html: status %d, want 404", code)
	}
	if code, _ := get("/..%2f..%2fetc%2fpasswd"); code == http.StatusOK {
		t.Fatalf("GET traversal: status %d, want not 200", code)
	}
}

func TestServeSecurityBranches(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	ln, srv, err := Serve(dir, 0, m.RootPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	go func() { _ = srv.Serve(ln) }()

	// Send a raw request line so malformed/uncleaned paths reach the server intact
	// (the http.Client would normalize or reject them client-side first).
	status := func(rawPath string) int {
		conn, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		defer conn.Close()
		_, _ = conn.Write([]byte("GET " + rawPath + " HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"))
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("read response for %s: %v", rawPath, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		return resp.StatusCode
	}

	if code := status("/%E0%A4%A"); code != http.StatusBadRequest {
		t.Fatalf("GET /%%E0%%A4%%A: status %d, want 400", code)
	}
	if code := status("/.git/config"); code != http.StatusNotFound {
		t.Fatalf("GET /.git/config: status %d, want 404", code)
	}
	if code := status("/"); code != http.StatusOK {
		t.Fatalf("GET /: status %d, want 200", code)
	}
	if code := status("/content/.leji/viewer/index.html"); code != http.StatusNotFound {
		t.Fatalf("GET /content/.leji/viewer/index.html: status %d, want 404", code)
	}
	rootPath := strings.TrimRight(m.RootPath, "/")
	if os.Symlink("/etc/hosts", filepath.Join(dir, rootPath, "evil")) == nil {
		if code := status("/content/evil"); code != http.StatusForbidden {
			t.Fatalf("GET /content/evil: status %d, want 403", code)
		}
	}
}

// The served sidebar and context index are live: a document added after
// generation shows up on the next fetch without regenerating, and the index
// endpoint serves the freshly generated JSON (the classification chip's source).
func TestServeLiveSidebarAndIndex(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	ln, srv, err := Serve(dir, 0, m.RootPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	go func() { _ = srv.Serve(ln) }()

	base := "http://" + ln.Addr().String()
	get := func(p string) (int, string) {
		resp, err := http.Get(base + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp.StatusCode, string(body)
	}

	if code, body := get("/content/_sidebar.md"); code != http.StatusOK || !strings.Contains(body, "Glossary") {
		t.Fatalf("GET /content/_sidebar.md: status %d, body %q", code, body)
	}
	// A new ungoverned doc lands in the Reference drawer on the very next fetch,
	// without regenerating the viewer.
	rootPath := strings.TrimRight(m.RootPath, "/")
	extra := filepath.Join(dir, rootPath, "fresh-note.md")
	if err := os.WriteFile(extra, []byte("---\ntitle: Fresh Note\n---\n\n# Fresh Note\n"), 0o644); err != nil {
		t.Fatalf("write fresh-note.md: %v", err)
	}
	if code, body := get("/content/_sidebar.md"); code != http.StatusOK || !strings.Contains(body, "[Fresh Note](/fresh-note.md)") {
		t.Fatalf("expected the live sidebar to pick up the new doc, status %d, body %q", code, body)
	}
	if _, body := get("/content/_sidebar.md"); !strings.Contains(body, "- **Reference**") {
		t.Fatalf("expected the reference drawer around ungoverned docs, body %q", body)
	}
	// The stored index path serves the live index JSON.
	code, body := get("/content/context-index.json")
	if code != http.StatusOK || !strings.Contains(body, `"entries"`) {
		t.Fatalf("GET /content/context-index.json: status %d, body %q", code, body)
	}
}

// A direct SDK caller cannot mount content outside the layer root via an
// escaping rootRel (e.g. "..").
func TestServeRejectsEscapingRootRel(t *testing.T) {
	dir := exampleCopy(t)
	for _, rootRel := range []string{"..", "../.."} {
		ln, srv, err := Serve(dir, 0, rootRel, nil)
		if err == nil {
			if srv != nil {
				srv.Close()
			}
			if ln != nil {
				_ = ln.Close()
			}
			t.Fatalf("Serve(%q): expected an error, got nil", rootRel)
		}
		if !strings.Contains(err.Error(), "escapes the layer root") {
			t.Fatalf("Serve(%q): error %q, want it to mention escaping the layer root", rootRel, err)
		}
	}
}

// Every response carries the policy headers, and the layer's own files never come
// back with an active content type: same-origin execution of governed content was
// the reported blocker.
func TestServeSendsPolicyHeadersAndInertContentTypes(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	rootPath := strings.TrimRight(m.RootPath, "/")
	for name, body := range map[string]string{
		"evil.html": "<script>alert(1)</script>",
		"evil.svg":  `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
	} {
		if err := os.WriteFile(filepath.Join(dir, rootPath, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	ln, srv, err := Serve(dir, 0, m.RootPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	go func() { _ = srv.Serve(ln) }()

	base := "http://" + ln.Addr().String()
	get := func(p string) *http.Response {
		resp, err := http.Get(base + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		return resp
	}

	if ct := get("/content/evil.html").Header.Get("content-type"); ct != "text/plain; charset=utf-8" {
		t.Fatalf("GET /content/evil.html: content-type %q, want text/plain", ct)
	}
	// SVG keeps its real type so a configured logo/favicon still renders. Its
	// inertness is the policy's job, not the content type's: the sandbox puts a
	// navigated or framed SVG in an opaque origin with scripting off.
	svg := get("/content/evil.svg")
	if ct := svg.Header.Get("content-type"); ct != "image/svg+xml" {
		t.Fatalf("GET /content/evil.svg: content-type %q, want image/svg+xml", ct)
	}
	if csp := svg.Header.Get("content-security-policy"); !strings.Contains(csp, "sandbox") {
		t.Fatalf("GET /content/evil.svg: policy %q, want the sandbox", csp)
	}
	if got := svg.Header.Get("x-content-type-options"); got != "nosniff" {
		t.Fatalf("GET /content/evil.svg: x-content-type-options %q, want nosniff", got)
	}
	// The policy rides every route, 404s and chrome included.
	for _, p := range []string{"/", "/assets/docsify.min.js", "/content/domain/glossary.md", "/content/nope.md"} {
		resp := get(p)
		if got := resp.Header.Get("x-content-type-options"); got != "nosniff" {
			t.Fatalf("GET %s: x-content-type-options %q, want nosniff", p, got)
		}
		if resp.Header.Get("content-security-policy") == "" {
			t.Fatalf("GET %s: no content-security-policy", p)
		}
	}
	// The shell keeps its own policy; layer content gets the inert one.
	shell := get("/").Header.Get("content-security-policy")
	if !strings.Contains(shell, "script-src 'self'") || !strings.Contains(shell, "frame-src 'none'") {
		t.Fatalf("chrome policy = %q", shell)
	}
	if doc := get("/content/domain/glossary.md").Header.Get("content-security-policy"); !strings.Contains(doc, "sandbox") {
		t.Fatalf("content policy = %q", doc)
	}
}

// Loopback binding alone does not stop DNS rebinding: only the names the viewer is
// actually addressed by are answered.
func TestServeRejectsForeignHost(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	ln, srv, err := Serve(dir, 0, m.RootPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	go func() { _ = srv.Serve(ln) }()

	// A raw request line: the http.Client always sends the dialed authority.
	status := func(host string) int {
		conn, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		defer conn.Close()
		_, _ = conn.Write([]byte("GET / HTTP/1.1\r\nHost: " + host + "\r\nConnection: close\r\n\r\n"))
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("read response for %s: %v", host, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		return resp.StatusCode
	}

	for _, host := range []string{"localhost", "localhost:5354", "127.0.0.1", "[::1]:5354"} {
		if code := status(host); code != http.StatusOK {
			t.Fatalf("Host %q: status %d, want 200", host, code)
		}
	}
	for _, host := range []string{"evil.example", "rebound.example:5354"} {
		if code := status(host); code != http.StatusForbidden {
			t.Fatalf("Host %q: status %d, want 403", host, code)
		}
	}
}

// --- link classes stay inside the router (serve half) ---
// The generation half (sidebar destinations emitted app-root absolute) is pinned
// in viewer_more_test.go. These pin what the server answers: an untouched document
// body, the routing config in the shipped boot script, the click paths off a nested
// page, and the not-found contract.

// serveOnFreePort serves dir's viewer on a free loopback port, returning the base
// URL; the server is closed when the test ends.
func serveOnFreePort(t *testing.T, dir, rootRel string) string {
	t.Helper()
	ln, srv, err := Serve(dir, 0, rootRel, nil)
	if err != nil {
		t.Fatalf("Serve: %v", err)
	}
	t.Cleanup(func() { srv.Close() })
	go func() { _ = srv.Serve(ln) }()
	return "http://" + ln.Addr().String()
}

// fetch GETs url and returns the status and the full response body.
func fetch(t *testing.T, url string) (int, []byte) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body of %s: %v", url, err)
	}
	return resp.StatusCode, body
}

func TestServeLeavesDocumentBytesAlone(t *testing.T) {
	dir := exampleCopy(t)
	// One instance of every link class a real document mixes. Routing is config plus
	// the generated sidebar, never a transform over the author's markdown, so the
	// served bytes are the file's. How an image path resolves under relativePath is
	// out of scope here and is deliberately not asserted.
	body := strings.Join([]string{
		"# Links",
		"",
		"- [parent](../target.md)",
		"- [sibling](sibling.md)",
		"- [root](/root-target.md)",
		"- [fragment](#fragment)",
		"- [doc fragment](target.md#fragment)",
		"- [query](target.md?q=1)",
		"- [external](https://leji.org/spec)",
		"",
		"![x](assets/x.svg)",
		"",
		`<img src="assets/x.svg">`,
		"",
	}, "\n")
	writeUnder(t, dir, "docs/notes/deep/links.md", body)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	base := serveOnFreePort(t, dir, m.RootPath)

	code, served := fetch(t, base+"/content/notes/deep/links.md")
	if code != http.StatusOK {
		t.Fatalf("GET /content/notes/deep/links.md: status %d, want 200", code)
	}
	onDisk, err := os.ReadFile(filepath.Join(dir, "docs", "notes", "deep", "links.md"))
	if err != nil {
		t.Fatalf("read links.md: %v", err)
	}
	if !bytes.Equal(served, onDisk) {
		t.Fatalf("the viewer never rewrites document markdown:\n got=%q\nwant=%q", served, onDisk)
	}
}

func TestRoutingConfigShipsServedAndBuilt(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	// Both settings live in the boot script's static overlay, not the injected JSON
	// config block, so the assertion is on the asset text.
	assertRouting := func(boot, where string) {
		t.Helper()
		for _, want := range []*regexp.Regexp{
			regexp.MustCompile(`relativePath:\s*true`),
			regexp.MustCompile(`notFoundPage:\s*'_404\.md'`),
		} {
			if !want.MatchString(boot) {
				t.Fatalf("expected %s in the %s boot script", want, where)
			}
		}
	}
	base := serveOnFreePort(t, dir, m.RootPath)
	code, boot := fetch(t, base+"/assets/viewer-boot.js")
	if code != http.StatusOK {
		t.Fatalf("GET /assets/viewer-boot.js: status %d, want 200", code)
	}
	assertRouting(string(boot), "served")

	if _, err := export.BuildViewer(dir, m, "out", export.Options{}); err != nil {
		t.Fatalf("BuildViewer: %v", err)
	}
	built, err := os.ReadFile(filepath.Join(dir, "out", "assets", "viewer-boot.js"))
	if err != nil {
		t.Fatalf("read the built boot script: %v", err)
	}
	assertRouting(string(built), "built")
}

// resolveRoute resolves a markdown destination the way Docsify's relativePath
// routing does: against the linking document's own directory, except a
// leading-slash destination, which is app-root (content-root) absolute.
func resolveRoute(fromRel, dest string) string {
	if strings.HasPrefix(dest, "/") {
		return dest[1:]
	}
	return path.Join(path.Dir(fromRel), dest)
}

func TestServeAnswersTheLinksANestedPageCarries(t *testing.T) {
	dir := exampleCopy(t)
	writeUnder(t, dir, "docs/practice/feature-workflow.md", "# Feature workflow\n")
	writeUnder(t, dir, "docs/work/spec.md", "# Spec\n")
	writeUnder(t, dir, "docs/work/README.md", strings.Join([]string{
		"# Work",
		"",
		"- [workflow](../practice/feature-workflow.md)",
		"- [spec](spec.md)",
		"- [glossary](/domain/glossary.md)",
		"",
	}, "\n"))
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	base := serveOnFreePort(t, dir, m.RootPath)

	for _, dest := range []string{"../practice/feature-workflow.md", "spec.md", "/domain/glossary.md"} {
		target := resolveRoute("work/README.md", dest)
		if code, _ := fetch(t, base+"/content/"+target); code != http.StatusOK {
			t.Fatalf("%s routes to /content/%s: status %d, want 200", dest, target, code)
		}
	}
	// The pre-fix escape: the same `../` destination resolved against the server
	// root instead of the router. The server has no such route, which is exactly
	// why the link must stay in-app.
	if code, _ := fetch(t, base+"/practice/feature-workflow.md"); code != http.StatusNotFound {
		t.Fatalf("leaving the router lands on a URL the server cannot answer: status %d, want 404", code)
	}
}

// notFoundBytes is the generated not-found page, byte for byte: identical in every SDK.
const notFoundBytes = "# Not found\n\nThis context layer has no page at this address. The sidebar lists the pages this context layer has, and the search box finds one by its text.\n\n[Back to the start page](/)\n"

func TestServeGenerated404PageHasTheFixedBytesAndIsServed(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	res, err := viewer.GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	// The page the boot script renders for a route the route list does not name, and
	// the page Docsify's own not-found fallback fetches when the list cannot be read
	// (pinned by the routing config test above). That the browser never requests the
	// missing document is verified at the browser level, not here.
	got, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_404.md"))
	if err != nil || string(got) != notFoundBytes {
		t.Fatalf("generated _404.md = %q (%v), want the fixed bytes", got, err)
	}
	if !slices.Contains(res.Written, ".leji/viewer/_404.md") {
		t.Fatalf("expected _404.md among the written files, got %v", res.Written)
	}
	base := serveOnFreePort(t, dir, m.RootPath)
	if code, body := fetch(t, base+"/content/_404.md"); code != http.StatusOK || string(body) != notFoundBytes {
		t.Fatalf("GET /content/_404.md: status %d body %q, want 200 and the fixed bytes", code, body)
	}
	if code, _ := fetch(t, base+"/content/does-not-exist.md"); code != http.StatusNotFound {
		t.Fatalf("the server still answers a missing document with a 404: status %d", code)
	}
}

// servedRoutes is the live route list, parsed, after checking its status and type.
func servedRoutes(t *testing.T, base string) []string {
	t.Helper()
	resp, err := http.Get(base + "/content/_routes.json")
	if err != nil {
		t.Fatalf("GET /content/_routes.json: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /content/_routes.json: status %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("content-type"); ct != "application/json; charset=utf-8" {
		t.Fatalf("content-type = %q", ct)
	}
	var doc struct {
		Routes []string `json:"routes"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		t.Fatalf("parse _routes.json: %v", err)
	}
	return doc.Routes
}

func TestServeRoutesJSONOnALayerWithoutLinksIsGeneratedAndNamesALateDocument(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	generated, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_routes.json"))
	if err != nil {
		t.Fatalf("read the generated _routes.json: %v", err)
	}
	base := serveOnFreePort(t, dir, m.RootPath)
	if code, body := fetch(t, base+"/content/_routes.json"); code != http.StatusOK || !bytes.Equal(body, generated) {
		t.Fatalf("GET /content/_routes.json: status %d, want 200 and the generated bytes", code)
	}
	listed := servedRoutes(t, base)
	for _, chrome := range []string{"_sidebar.md", "_manifest.md", "_decisions.md", "_404.md", "overview.md"} {
		if !slices.Contains(listed, chrome) {
			t.Fatalf("%s is not listed: %v", chrome, listed)
		}
	}
	if slices.Contains(listed, "notes/late.md") {
		t.Fatal("notes/late.md listed before it exists")
	}
	writeUnder(t, dir, "docs/notes/late.md", "# Late\n")
	if !slices.Contains(servedRoutes(t, base), "notes/late.md") {
		t.Fatal("the next request lists the new document")
	}
}

func TestServeRoutesJSONNamesALateNodeModulesDocument(t *testing.T) {
	dir := exampleCopy(t)
	m := manifest.LoadManifest(dir).Manifest
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	base := serveOnFreePort(t, dir, m.RootPath)
	if slices.Contains(servedRoutes(t, base), "node_modules/pkg/README.md") {
		t.Fatal("listed before it exists")
	}
	// The export carries node_modules, and the sidebar walk does not: the cache key
	// has to cover the wider set or this request would answer from the old list.
	writeUnder(t, dir, "docs/node_modules/pkg/README.md", "# Package\n")
	if !slices.Contains(servedRoutes(t, base), "node_modules/pkg/README.md") {
		t.Fatal("the next request lists the node_modules document")
	}
}

// The live route list against the server's own answers, on the layer the two route
// lists are pinned on (viewer/routes_test.go builds the same layer for the walk's
// halves). Mirrors packages/sdk/test/routes.test.ts case for case.

// linkUnder plants a symlink at rel (forward-slashed, under dir) whose target is
// target as given.
func linkUnder(t *testing.T, dir, rel, target string) {
	t.Helper()
	if err := os.Symlink(target, filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
		t.Fatalf("symlink %s: %v", rel, err)
	}
}

// contractLayer is the nested-root canary's manifest and content, a plain page, a
// file in a private role, and a link of every kind the live list judges: a linked
// overview, a file link, a directory alias, a cycle, and links out of the content
// root, into a private role and out of the repository.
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
	writeUnder(t, dir, "leji.json", string(raw))
	writeUnder(t, dir, ".leji/work/proposal.md", "A proposal.\n")
	writeUnder(t, dir, "docs/start.md", "# Start\n")
	linkUnder(t, dir, "docs/overview.md", "start.md")
	linkUnder(t, dir, "docs/domain/alias.md", "overview.md")
	linkUnder(t, dir, "docs/team", "domain")
	linkUnder(t, dir, "docs/domain/loop", "..")
	linkUnder(t, dir, "docs/escape.md", filepath.Join("..", "leji.json"))
	linkUnder(t, dir, "docs/private.md", filepath.Join("..", ".leji", "work", "proposal.md"))
	writeUnder(t, base, "away/away.md", "# Away\n")
	linkUnder(t, dir, "docs/away.md", filepath.Join(base, "away", "away.md"))
	return dir
}

// contractLiveList is the live list's bytes on the contract layer.
const contractLiveList = `{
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

// contractExportList is the export's list's bytes on the contract layer.
const contractExportList = `{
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

// serveContract serves dir on a free port and returns the base URL of its content.
func serveContract(t *testing.T, dir string) string {
	t.Helper()
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the manifest loads")
	}
	return serveOnFreePort(t, dir, m.RootPath) + "/content/"
}

// fetchTyped GETs url and returns the status, the content type and the body.
func fetchTyped(t *testing.T, url string) (int, string, string) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body of %s: %v", url, err)
	}
	return resp.StatusCode, resp.Header.Get("content-type"), string(body)
}

// assertNoList checks the answer the live route gives when it has no list to serve.
func assertNoList(t *testing.T, url, why string) {
	t.Helper()
	code, ct, body := fetchTyped(t, url)
	if code != http.StatusServiceUnavailable || ct != "text/plain; charset=utf-8" || body != "unavailable" {
		t.Fatalf("%s: got %d %q %q, want 503 text/plain unavailable", why, code, ct, body)
	}
}

// insertIndexEntry adds `- path: entry` to the contract layer's domain index.
func insertIndexEntry(t *testing.T, dir, entry string) {
	t.Helper()
	index := filepath.Join(dir, "docs", "context", "domain.md")
	raw, err := os.ReadFile(index)
	if err != nil {
		t.Fatal(err)
	}
	text := strings.Replace(string(raw), "- path: docs/domain/\n", "- path: docs/domain/\n- path: "+entry+"\n", 1)
	if err := os.WriteFile(index, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestServeRoutesJSONEveryProbeServed200IsListedAndNothingElse(t *testing.T) {
	content := serveContract(t, contractLayer(t))
	code, _, body := fetchTyped(t, content+"_routes.json")
	if code != http.StatusOK || body != contractLiveList {
		t.Fatalf("the served list: %d\n%s", code, body)
	}
	var doc struct {
		Routes []string `json:"routes"`
	}
	if err := json.Unmarshal([]byte(body), &doc); err != nil {
		t.Fatal(err)
	}
	for _, probe := range []string{"overview.md", "start.md", "domain/alias.md", "domain/overview.md", "team/alias.md", "team/overview.md"} {
		if code, _ := fetch(t, content+probe); code != http.StatusOK {
			t.Fatalf("%s is served: %d", probe, code)
		}
		if !slices.Contains(doc.Routes, probe) {
			t.Fatalf("%s is listed", probe)
		}
	}
	for _, probe := range []string{"escape.md", "private.md", "away.md", "absent.md"} {
		if code, _ := fetch(t, content+probe); code == http.StatusOK {
			t.Fatalf("%s is not served", probe)
		}
		if slices.Contains(doc.Routes, probe) {
			t.Fatalf("%s is not listed", probe)
		}
	}
	// The one spelling the server answers that no finite list names: a path through a
	// link back into a directory already on its own path.
	if code, _ := fetch(t, content+"domain/loop/start.md"); code != http.StatusOK {
		t.Fatalf("the cycle spelling is served: %d", code)
	}
	if slices.Contains(doc.Routes, "domain/loop/start.md") {
		t.Fatal("the cycle spelling is not listed")
	}
}

func TestServeRoutesJSONListsALinkAddedAfterStartup(t *testing.T) {
	dir := contractLayer(t)
	content := serveContract(t, dir)
	if _, _, body := fetchTyped(t, content+"_routes.json"); body != contractLiveList {
		t.Fatalf("the first list:\n%s", body)
	}
	linkUnder(t, dir, "docs/domain/late.md", "overview.md")
	routes := servedRoutes(t, strings.TrimSuffix(content, "/content/"))
	for _, rel := range []string{"domain/late.md", "team/late.md"} {
		if !slices.Contains(routes, rel) {
			t.Fatalf("%s is listed: %v", rel, routes)
		}
	}
}

func TestServeRoutesJSONIsTheLiveListWhileTheTreeWillNotIndex(t *testing.T) {
	dir := contractLayer(t)
	if _, err := viewer.GenerateViewer(dir, manifest.LoadManifest(dir).Manifest); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	insertIndexEntry(t, dir, "docs/missing.md")
	content := serveContract(t, dir)
	if code, _, body := fetchTyped(t, content+"_routes.json"); code != http.StatusOK || body != contractLiveList {
		t.Fatalf("the served list: %d\n%s", code, body)
	}
	if b, err := os.ReadFile(filepath.Join(dir, ".leji", "viewer", "_routes.json")); err != nil || string(b) != contractExportList {
		t.Fatalf("the generated list stays the export's: %v\n%s", err, b)
	}
}

func TestServeRoutesJSONLeavesADanglingLinkOutOnItsOwn(t *testing.T) {
	// The served half; the walk half is in viewer/routes_test.go.
	dir := contractLayer(t)
	linkUnder(t, dir, "docs/broken.md", "missing.md")
	linkUnder(t, dir, "docs/gone", "missing-dir")
	content := serveContract(t, dir)
	if code, _, body := fetchTyped(t, content+"_routes.json"); code != http.StatusOK || body != contractLiveList {
		t.Fatalf("the server answers the list: %d\n%s", code, body)
	}
	if code, _ := fetch(t, content+"broken.md"); code != http.StatusNotFound {
		t.Fatalf("the dangling name answers %d, want 404", code)
	}
}

func TestServeRoutesJSONHasNoListWhileLejiJSONCannotBeRead(t *testing.T) {
	dir := contractLayer(t)
	manifestFile := filepath.Join(dir, "leji.json")
	original, err := os.ReadFile(manifestFile)
	if err != nil {
		t.Fatal(err)
	}
	content := serveContract(t, dir)
	if _, _, body := fetchTyped(t, content+"_routes.json"); body != contractLiveList {
		t.Fatalf("the first list:\n%s", body)
	}
	if err := os.WriteFile(manifestFile, []byte("{"), 0o644); err != nil {
		t.Fatal(err)
	}
	assertNoList(t, content+"_routes.json", "no list while the manifest is unreadable")
	for _, page := range []string{"overview.md", "domain/alias.md", "team/overview.md"} {
		if code, _ := fetch(t, content+page); code != http.StatusOK {
			t.Fatalf("%s is still served: %d", page, code)
		}
	}
	if err := os.WriteFile(manifestFile, original, 0o644); err != nil {
		t.Fatal(err)
	}
	if code, _, body := fetchTyped(t, content+"_routes.json"); code != http.StatusOK || body != contractLiveList {
		t.Fatalf("the list is back once the manifest reads: %d\n%s", code, body)
	}
}

func TestServeRoutesJSONHasNoListWhenTheLiveWalkCaps(t *testing.T) {
	// The served half of the alias budget; the walk half is in viewer/routes_test.go.
	n := 0
	examined := func(n int) int { return 1<<(n+3) - 6*n - 8 }
	for examined(n+1) <= viewer.LiveRouteAliasCap {
		n++
	}
	dir := exampleCopy(t)
	for i := 0; i <= n+1; i++ {
		writeUnder(t, dir, "docs/fan/l"+strconv.Itoa(i)+"/page.md", "# Level "+strconv.Itoa(i)+"\n")
	}
	for i := 0; i < n+1; i++ {
		for _, name := range []string{"a", "b"} {
			linkUnder(t, dir, "docs/fan/l"+strconv.Itoa(i)+"/"+name, filepath.Join("..", "l"+strconv.Itoa(i+1)))
		}
	}
	content := serveContract(t, dir)
	assertNoList(t, content+"_routes.json", "the route answers that it has no list")
	if code, _ := fetch(t, content+"_sidebar.md"); code != http.StatusOK {
		t.Fatalf("the sidebar is still served: %d", code)
	}
}

func TestServeSidebarFollowsALinkRetargetedBetweenFilesOfEqualSizeAndMtime(t *testing.T) {
	dir := contractLayer(t)
	fixed := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for name, title := range map[string]string{"alpha.md": "Alpha", "bravo.md": "Bravo"} {
		writeUnder(t, dir, "docs/domain/"+name, "---\ntitle: "+title+"\n---\n\n# Page\n")
		if err := os.Chtimes(filepath.Join(dir, "docs", "domain", name), fixed, fixed); err != nil {
			t.Fatal(err)
		}
	}
	pick := filepath.Join(dir, "docs", "domain", "pick.md")
	linkUnder(t, dir, "docs/domain/pick.md", "alpha.md")
	insertIndexEntry(t, dir, "docs/domain/pick.md")
	content := serveContract(t, dir)
	pickLine := func() string {
		_, body := fetch(t, content+"_sidebar.md")
		for _, line := range strings.Split(string(body), "\n") {
			if strings.Contains(line, "domain/pick.md") {
				return line
			}
		}
		return ""
	}
	if line := pickLine(); !strings.Contains(line, "Alpha") {
		t.Fatalf("the sidebar labels the link from its target: %q", line)
	}
	if err := os.Remove(pick); err != nil {
		t.Fatal(err)
	}
	linkUnder(t, dir, "docs/domain/pick.md", "bravo.md")
	if line := pickLine(); !strings.Contains(line, "Bravo") {
		t.Fatalf("the next sidebar follows the new target: %q", line)
	}
}

// aliasChain plants a directory alias at rel (under docs/) that reaches the hidden
// directory hidden through a chain of links in-root links in all: rel itself, then the
// rest under chain.
func aliasChain(t *testing.T, dir, rel, chain, hidden string, links int) {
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
		linkUnder(t, dir, "docs/"+chain+"/l"+strconv.Itoa(i), target)
	}
	up := strings.Repeat("../", strings.Count(rel, "/"))
	target := up + chain + "/l0"
	if rest == 0 {
		target = up + hidden
	}
	linkUnder(t, dir, "docs/"+rel, filepath.FromSlash(target))
}

func TestServeRoutesJSONListsANameUnderALinkDescentOnlyWhenTheServerPlacesIt(t *testing.T) {
	// The served half; the walk half is in viewer/routes_test.go.
	dir := contractLayer(t)
	aliasChain(t, dir, "entry", ".chain-a", ".hidden-a", 128)
	writeUnder(t, dir, "docs/.hidden-a/page.md", "# Shallow\n")
	aliasChain(t, dir, ".hidden-a/next", ".chain-b", ".hidden-b", 128)
	writeUnder(t, dir, "docs/.hidden-b/page.md", "# Deep\n")
	content := serveContract(t, dir)
	routes := servedRoutes(t, strings.TrimSuffix(content, "/content/"))
	if !slices.Contains(routes, "entry/page.md") || slices.Contains(routes, "entry/next/page.md") {
		t.Fatalf("the shallow spelling is listed and the deep one is not: %v", routes)
	}
	if code, _ := fetch(t, content+"entry/page.md"); code != http.StatusOK {
		t.Fatalf("the shallow spelling is served: %d", code)
	}
	if code, _ := fetch(t, content+"entry/next/page.md"); code != http.StatusForbidden {
		t.Fatalf("the deep spelling is refused: %d, want 403", code)
	}
}

func TestServeSidebarFollowsAFileLinkTheWalkMeetsPastTheCap(t *testing.T) {
	dir := contractLayer(t)
	n := 0
	examined := func(n int) int { return 1<<(n+3) - 6*n - 8 }
	for examined(n+1) <= viewer.LiveRouteAliasCap {
		n++
	}
	for i := 0; i <= n+1; i++ {
		writeUnder(t, dir, "docs/fan/l"+strconv.Itoa(i)+"/page.md", "# Level "+strconv.Itoa(i)+"\n")
	}
	for i := 0; i < n+1; i++ {
		for _, name := range []string{"a", "b"} {
			linkUnder(t, dir, "docs/fan/l"+strconv.Itoa(i)+"/"+name, filepath.Join("..", "l"+strconv.Itoa(i+1)))
		}
	}
	target := filepath.Join(dir, "docs", ".target.md")
	writeUnder(t, dir, "docs/.target.md", "---\ntitle: Before\n---\n\n# Target\n")
	// Named to list after the fan, so a walk in name order meets it once it is capped;
	// a walk that meets it first places it anyway, and the case holds either way.
	linkUnder(t, dir, "docs/y.md", ".target.md")
	insertIndexEntry(t, dir, "docs/y.md")
	if entries, capped := viewer.WalkLiveRoutes(dir, manifest.LoadManifest(dir).Manifest); !capped ||
		!slices.ContainsFunc(entries, func(e viewer.RouteEntry) bool { return e.Rel == "y.md" }) {
		t.Fatalf("the fan caps the walk (%v) and the file link is still listed past it", capped)
	}
	content := serveContract(t, dir)
	yLine := func() string {
		_, body := fetch(t, content+"_sidebar.md")
		for _, line := range strings.Split(string(body), "\n") {
			if strings.Contains(line, "/y.md") {
				return line
			}
		}
		return ""
	}
	if line := yLine(); !strings.Contains(line, "Before") {
		t.Fatalf("the sidebar labels the link from its target: %q", line)
	}
	writeUnder(t, dir, "docs/.target.md", "---\ntitle: Later!\n---\n\n# Target\n")
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(target, later, later); err != nil {
		t.Fatal(err)
	}
	if line := yLine(); !strings.Contains(line, "Later!") {
		t.Fatalf("the next sidebar follows the retouched target: %q", line)
	}
}

func TestServeRoutesJSONFollowsABoundProfileLinkRetargetedBetweenProfilesAlike(t *testing.T) {
	dir := exampleCopy(t)
	// Two profiles of one size and one mtime outside the content root, one inheriting
	// and one not; the bound path under the content root is a link to the first.
	fixed := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	plain := strings.Replace(reviewerProfile(true), "inherits: core\n", "# no inherits.\n", 1)
	if len(plain) != len(reviewerProfile(true)) {
		t.Fatal("the two profiles are one size")
	}
	for name, text := range map[string]string{"plain.md": plain, "inheriting.md": reviewerProfile(true)} {
		writeUnder(t, dir, "shared/"+name, text)
		if err := os.Chtimes(filepath.Join(dir, "shared", name), fixed, fixed); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(dir, "docs", "roles"), 0o755); err != nil {
		t.Fatal(err)
	}
	linkUnder(t, dir, "docs/roles/reviewer.md", filepath.Join("..", "..", "shared", "plain.md"))
	manifestFile := filepath.Join(dir, "leji.json")
	raw, err := os.ReadFile(manifestFile)
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	data["agents"].(map[string]any)["reviewer"] = "docs/roles/reviewer.md"
	out, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestFile, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	base := strings.TrimSuffix(serveContract(t, dir), "/content/")
	if slices.Contains(servedRoutes(t, base), "roles/reviewer.md") {
		t.Fatal("a profile that does not inherit is not listed")
	}
	if err := os.Remove(filepath.Join(dir, "docs", "roles", "reviewer.md")); err != nil {
		t.Fatal(err)
	}
	linkUnder(t, dir, "docs/roles/reviewer.md", filepath.Join("..", "..", "shared", "inheriting.md"))
	if !slices.Contains(servedRoutes(t, base), "roles/reviewer.md") {
		t.Fatal("the next list names the inheriting profile")
	}
}

func TestServeSidebarFollowsLejiJSONAsALinkRetargetedBetweenManifestsAlike(t *testing.T) {
	dir := contractLayer(t)
	// Two manifests of one size and one mtime: the layer's own, and the same without its
	// decisions category, padded to the same size; leji.json is a link to the first.
	fixed := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	manifestLink := filepath.Join(dir, "leji.json")
	original, err := os.ReadFile(manifestLink)
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(original, &parsed); err != nil {
		t.Fatal(err)
	}
	delete(parsed["categories"].(map[string]any), "decisions")
	trimmed, err := json.MarshalIndent(parsed, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	lean := string(trimmed) + strings.Repeat(" ", len(original)-len(trimmed)-1) + "\n"
	if len(lean) != len(original) {
		t.Fatal("the two manifests are one size")
	}
	for name, text := range map[string]string{"full.json": string(original), "lean.json": lean} {
		writeUnder(t, dir, "manifests/"+name, text)
		if err := os.Chtimes(filepath.Join(dir, "manifests", name), fixed, fixed); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Remove(manifestLink); err != nil {
		t.Fatal(err)
	}
	linkUnder(t, dir, "leji.json", filepath.Join("manifests", "full.json"))
	content := serveContract(t, dir)
	_, before := fetch(t, content+"_sidebar.md")
	if err := os.Remove(manifestLink); err != nil {
		t.Fatal(err)
	}
	linkUnder(t, dir, "leji.json", filepath.Join("manifests", "lean.json"))
	_, after := fetch(t, content+"_sidebar.md")
	if !strings.Contains(string(before), "Decisions context") {
		t.Fatalf("the first manifest declares decisions: %s", before)
	}
	if !strings.Contains(string(after), "Domain context") {
		t.Fatalf("the next sidebar is a live one: %s", after)
	}
	if strings.Contains(string(after), "Decisions context") {
		t.Fatalf("the next sidebar follows the new manifest: %s", after)
	}
}

// reviewerProfile is a bound profile outside agentProfilesPath, with or without
// `inherits`.
func reviewerProfile(inherits bool) string {
	lines := []string{"---", "id: reviewer", "name: Reviewer", "role: reviewer", "purpose: Reviews a change before it lands."}
	if inherits {
		lines = append(lines, "inherits: core")
	}
	lines = append(lines, "requiredRead:", "  - docs/boot-profile.md", "mustAskWhen:", "  - the change deletes customer data", "---", "", "# Reviewer", "")
	return strings.Join(lines, "\n")
}

func TestServeBoundSymlinkedProfileGainingInheritsIsListedNextRequest(t *testing.T) {
	dir := exampleCopy(t)
	// The bound path is under the content root; its target is outside it. Neither the
	// walk (which skips the symlink) nor leji.json moves when the target is edited.
	writeUnder(t, dir, "shared/reviewer.md", reviewerProfile(false))
	if err := os.MkdirAll(filepath.Join(dir, "docs", "roles"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("..", "..", "shared", "reviewer.md"), filepath.Join(dir, "docs", "roles", "reviewer.md")); err != nil {
		t.Fatal(err)
	}
	manifestFile := filepath.Join(dir, "leji.json")
	raw, err := os.ReadFile(manifestFile)
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	data["agents"].(map[string]any)["reviewer"] = "docs/roles/reviewer.md"
	out, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestFile, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	m := manifest.LoadManifest(dir).Manifest
	res, err := viewer.GenerateViewer(dir, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	for _, f := range res.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("generation reported an error: %+v", f)
		}
	}
	base := serveOnFreePort(t, dir, m.RootPath)
	if slices.Contains(servedRoutes(t, base), "roles/reviewer.md") {
		t.Fatal("a profile that inherits nothing is not listed")
	}
	if err := os.WriteFile(filepath.Join(dir, "shared", "reviewer.md"), []byte(reviewerProfile(true)), 0o644); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(servedRoutes(t, base), "roles/reviewer.md") {
		t.Fatal("the resolved page is listed on the next request")
	}
}

// --- an inheriting profile under every path that reaches its file ----------------

// inheritedMarker is the marker a resolved profile page keeps where its base's body
// begins.
const inheritedMarker = "<!-- inherited from: core -->"

// routesReviewer is the route tests' reviewer profile, which inherits core.
const routesReviewer = "---\nid: reviewer\nname: Reviewer\nrole: reviewer\npurpose: Reviews a change before it lands.\ninherits: core\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - the change deletes customer data\n---\n\n# Reviewer\n\nReads the diff.\n"

// profileText is the reviewer profile under another id.
func profileText(id string) string {
	return strings.Replace(routesReviewer, "id: reviewer\n", "id: "+id+"\n", 1)
}

// realCopy is a copy of the example layer at its real path.
func realCopy(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(exampleCopy(t))
	if err != nil {
		t.Fatal(err)
	}
	return dir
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
	linkUnder(t, dir, rel, filepath.FromSlash(target))
}

// profileLayer is the example layer with inheriting profiles reached under every kind
// of spelling. Bound profiles inside and outside the content root, under names that
// are not markdown and under the viewer's own directory; links to them by file, by
// directory, in a chain, through an ancestor, from a directory's index.html and from a
// reserved viewer name; files a binding or a link under the profiles directory reaches
// that the profile scan does not read; a profile whose fence ends in a lone CR; and
// links that leave the content root, enter a private role, leave the repository or
// dangle. Names holding a colon are made only off Windows. The viewer is generated
// before its two entries are written.
func profileLayer(t *testing.T) string {
	t.Helper()
	dir := realCopy(t)
	colons := runtime.GOOS != "windows"
	files := [][2]string{
		{"docs/agents/broken.md", strings.Replace(profileText("broken"), "inherits: core\n", "inherits: ghost\n", 1)},
		{"docs/library/reviewer.md", routesReviewer},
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
		writeUnder(t, dir, f[0], f[1])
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
	writeUnder(t, away, "away.md", profileText("away"))
	linkUnder(t, dir, "docs/away.md", filepath.Join(away, "away.md"))
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the profile layer's manifest loads")
	}
	if _, err := viewer.GenerateViewer(dir, m); err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	writeUnder(t, dir, ".leji/viewer/chrome.md", profileText("chrome"))
	if err := os.Remove(filepath.Join(dir, ".leji", "viewer", "_manifest.md")); err != nil {
		t.Fatal(err)
	}
	linkUnder(t, dir, ".leji/viewer/_manifest.md", "chrome.md")
	return dir
}

// expected is what a body must be: kind "page", byte-equal to the body of row n;
// "file", byte-equal to the layer file text names; "has", a page holding text (and,
// when bare, not opening with ---); "unreached", a findings page that says the profile
// scan did not reach the file and names the request's repository path; "" checks no
// body (a refusal).
type expected struct {
	kind string
	n    int
	text string
	bare bool
}

// profileRow is one path of the profile layer and its answer; listed is "yes", "no",
// or "" (outside /content/, or not pinned).
type profileRow struct {
	n      int
	path   string
	status int
	body   expected
	listed string
}

var (
	rowPage  = func(n int) expected { return expected{kind: "page", n: n} }
	rowFile  = func(rel string) expected { return expected{kind: "file", text: rel} }
	rowHolds = func(text string, bare bool) expected { return expected{kind: "has", text: text, bare: bare} }
	rowNone  = expected{}
	rowUnrch = expected{kind: "unreached"}
)

// profileRows is every path of the profile layer and its answer.
var profileRows = []profileRow{
	{1, "/content/agents/thought-partner.md", 200, rowHolds(inheritedMarker, true), "yes"},
	{2, "/content/partner.md", 200, rowPage(1), "yes"},
	{3, "/content/team/thought-partner.md", 200, rowPage(1), "yes"},
	{4, "/content/agents/alias.md", 200, rowPage(1), "yes"},
	{5, "/content/chain.md", 200, rowPage(1), "yes"},
	{6, "/content/P.MD", 200, rowPage(1), "yes"},
	{7, "/content/roles/reviewer.md", 200, rowHolds(inheritedMarker, false), "yes"},
	{8, "/content/library/reviewer.md", 200, rowPage(7), "yes"},
	{9, "/content/agents/broken.md", 200, rowHolds("unresolved profile", false), "yes"},
	{10, "/content/lost.md", 200, rowPage(9), "yes"},
	{11, "/content/agents/core.md", 200, rowFile("docs/agents/core.md"), "yes"},
	{12, "/content/base.md", 200, rowFile("docs/agents/core.md"), "yes"},
	{13, "/content/team/core.md", 200, rowFile("docs/agents/core.md"), "yes"},
	{14, "/content/domain/glossary.md", 200, rowFile("docs/domain/glossary.md"), "yes"},
	{15, "/content/outer.md", 403, rowNone, "no"},
	{16, "/content/private.md", 403, rowNone, "no"},
	{17, "/content/away.md", 403, rowNone, "no"},
	{18, "/content/gone.md", 404, rowNone, "no"},
	{19, "/content/notes.txt", 200, rowPage(1), "no"},
	{20, "/content/domain/loop/agents/thought-partner.md", 200, rowPage(1), "no"},
	{21, "/content/roles/far.md", 200, rowHolds(inheritedMarker, false), "yes"},
	{22, "/content/agents/lib.md", 200, rowUnrch, "yes"},
	{23, "/content/library/stray.md", 200, rowUnrch, "yes"},
	{24, "/content/stray.md", 200, rowUnrch, "yes"},
	{25, "/content/agents/ext.md", 200, rowUnrch, "yes"},
	{26, "/content/drafts/draft.md", 200, rowUnrch, "yes"},
	{27, "/content/extra/deep.md", 200, rowUnrch, "yes"},
	{28, "/content/agents/more/deep.md", 200, rowUnrch, "yes"},
	{29, "/content/notes/loose.md", 200, rowFile("docs/notes/loose.md"), "yes"},
	{30, "/content/page.md", 200, rowPage(1), "no"},
	{31, "/content/roles/notes.txt", 200, rowHolds(inheritedMarker, true), "yes"},
	{32, "/content/notes-alias.md", 200, rowPage(31), "yes"},
	{33, "/content/roles/far.txt", 200, rowHolds(inheritedMarker, true), "yes"},
	{34, "/content/roles/OUT.MD", 200, rowHolds(inheritedMarker, true), "yes"},
	{35, "/content/agents/cr.md", 200, rowFile("docs/agents/cr.md"), "yes"},
	{36, "/content/cr.md", 200, rowFile("docs/agents/cr.md"), "yes"},
	{37, "/chrome.md", 200, rowPage(38), ""},
	{38, "/content/roles/chrome.md", 200, rowHolds(inheritedMarker, false), "yes"},
	{39, "/content/_manifest.md", 200, rowPage(38), "yes"},
	{40, "/content/C:alias.md", 200, rowPage(1), ""},
	{41, "/content/C:bound.md", 200, rowHolds(inheritedMarker, false), "yes"},
}

// bodyProblem says why body is not what want names, or "" when it is.
func bodyProblem(dir string, body []byte, want expected, rel string, rows map[int][]byte) string {
	text := string(body)
	switch want.kind {
	case "":
		return ""
	case "page":
		if !bytes.Equal(body, rows[want.n]) {
			return fmt.Sprintf("is not row %d's", want.n)
		}
		return ""
	case "file":
		raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(want.text)))
		if err != nil || !bytes.Equal(body, raw) {
			return "is not the file " + want.text
		}
		return ""
	case "unreached":
		for _, s := range []string{"unresolved profile", "the profile scan did not reach this file", "docs/" + rel} {
			if !strings.Contains(text, s) {
				return "does not hold " + s
			}
		}
		if strings.HasPrefix(text, "---") {
			return "opens with ---"
		}
		if raw, err := os.ReadFile(filepath.Join(dir, "docs", filepath.FromSlash(rel))); err == nil && bytes.Equal(body, raw) {
			return "is the file"
		}
		return ""
	}
	if !strings.Contains(text, want.text) {
		return "does not hold " + want.text
	}
	if want.bare && strings.HasPrefix(text, "---") {
		return "opens with ---"
	}
	return ""
}

func TestServeEveryPathOfTheProfileLayerGetsTheFrozenAnswer(t *testing.T) {
	dir := profileLayer(t)
	base := serveOnFreePort(t, dir, "docs/")
	listed := servedRoutes(t, base)
	bodies := map[int][]byte{}
	codes := map[int]int{}
	var rows []profileRow
	for _, row := range profileRows {
		if runtime.GOOS == "windows" && (row.n == 40 || row.n == 41) {
			continue
		}
		rows = append(rows, row)
		codes[row.n], bodies[row.n] = fetch(t, base+row.path)
	}
	var problems []string
	for _, row := range rows {
		why := fmt.Sprintf("row %d (%s)", row.n, row.path)
		if codes[row.n] != row.status {
			problems = append(problems, fmt.Sprintf("%s: status %d, not %d", why, codes[row.n], row.status))
		}
		rel := strings.TrimPrefix(row.path, "/content/")
		if row.listed != "" && slices.Contains(listed, rel) != (row.listed == "yes") {
			problems = append(problems, why+": listed is "+strconv.FormatBool(row.listed != "yes"))
		}
		if p := bodyProblem(dir, bodies[row.n], row.body, rel, bodies); p != "" {
			problems = append(problems, why+": the body "+p)
		}
	}
	if len(problems) > 0 {
		t.Fatalf("answers off the table:\n  %s", strings.Join(problems, "\n  "))
	}
}

// homeCopy is an example copy whose docs/overview.md is replaced by what plant puts
// there.
func homeCopy(t *testing.T, plant func(dir string)) string {
	t.Helper()
	dir := realCopy(t)
	if err := os.Remove(filepath.Join(dir, "docs", "overview.md")); err != nil {
		t.Fatal(err)
	}
	plant(dir)
	return dir
}

// routesHolding is the served route list, or nil when it has no list.
func routesHolding(t *testing.T, base string) []string {
	t.Helper()
	code, body := fetch(t, base+"/content/_routes.json")
	if code != http.StatusOK {
		return nil
	}
	var doc struct {
		Routes []string `json:"routes"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		t.Fatal(err)
	}
	return doc.Routes
}

func TestServeTheStartPageIsJudgedAsTheFileItServes(t *testing.T) {
	var problems []string
	linkHome := func(dir string) { slashLink(t, dir, "docs/overview.md", "agents/thought-partner.md") }

	linked := serveOnFreePort(t, homeCopy(t, linkHome), "docs/")
	code, home := fetch(t, linked+"/content/overview.md")
	_, own := fetch(t, linked+"/content/agents/thought-partner.md")
	if code != 200 || !bytes.Equal(home, own) {
		problems = append(problems, fmt.Sprintf("link: %d, not the page", code))
	}
	if !slices.Contains(routesHolding(t, linked), "overview.md") {
		problems = append(problems, "link: not listed")
	}

	directory := serveOnFreePort(t, homeCopy(t, func(dir string) {
		if err := os.Mkdir(filepath.Join(dir, "docs", "overview.md"), 0o755); err != nil {
			t.Fatal(err)
		}
		slashLink(t, dir, "docs/overview.md/index.html", "../agents/thought-partner.md")
	}), "docs/")
	if code, _ := fetch(t, directory+"/content/overview.md"); code != 404 {
		problems = append(problems, fmt.Sprintf("directory: %d, not 404", code))
	}
	if routes := routesHolding(t, directory); routes == nil || slices.Contains(routes, "overview.md") {
		problems = append(problems, "directory: listed")
	}

	bound := serveOnFreePort(t, homeCopy(t, func(dir string) {
		writeUnder(t, dir, "docs/overview.md", profileText("home"))
		bindAgent(t, dir, "home", "docs/overview.md")
	}), "docs/")
	code, home = fetch(t, bound+"/content/overview.md")
	if code != 200 || !strings.Contains(string(home), inheritedMarker) || bytes.HasPrefix(home, []byte("---")) {
		problems = append(problems, fmt.Sprintf("bound: %d, not the page", code))
	}
	if !slices.Contains(routesHolding(t, bound), "overview.md") {
		problems = append(problems, "bound: not listed")
	}

	outside := serveOnFreePort(t, homeCopy(t, func(dir string) {
		writeUnder(t, dir, "shared/home.md", profileText("home"))
		slashLink(t, dir, "docs/overview.md", "../shared/home.md")
		bindAgent(t, dir, "home", "docs/overview.md")
	}), "docs/")
	if code, _ := fetch(t, outside+"/content/overview.md"); code != 403 {
		problems = append(problems, fmt.Sprintf("bound outside: %d, not 403", code))
	}
	if !slices.Contains(routesHolding(t, outside), "overview.md") {
		problems = append(problems, "bound outside: not listed")
	}

	unreadDir := homeCopy(t, linkHome)
	unread := serveOnFreePort(t, unreadDir, "docs/")
	writeUnder(t, unreadDir, "leji.json", "{")
	code, home = fetch(t, unread+"/content/overview.md")
	text := string(home)
	if code != 200 || !strings.Contains(text, "unresolved profile") ||
		!strings.Contains(text, "the layer manifest could not be read") || strings.HasPrefix(text, "---") {
		problems = append(problems, fmt.Sprintf("unreadable manifest: %d, not the findings page", code))
	}
	if code, _ := fetch(t, unread+"/content/_routes.json"); code != 503 {
		problems = append(problems, "unreadable manifest: a list")
	}

	if len(problems) > 0 {
		t.Fatalf("start page answers:\n  %s", strings.Join(problems, "\n  "))
	}
}

func TestServeALinkRetargetedToAnInheritingProfileIsAnsweredWithItsPageOnTheNextRequest(t *testing.T) {
	dir := realCopy(t)
	slashLink(t, dir, "docs/swap.md", "agents/core.md")
	base := serveOnFreePort(t, dir, "docs/")
	core, err := os.ReadFile(filepath.Join(dir, "docs", "agents", "core.md"))
	if err != nil {
		t.Fatal(err)
	}
	if _, before := fetch(t, base+"/content/swap.md"); !bytes.Equal(before, core) {
		t.Fatal("first, the file")
	}
	if err := os.Remove(filepath.Join(dir, "docs", "swap.md")); err != nil {
		t.Fatal(err)
	}
	slashLink(t, dir, "docs/swap.md", "agents/thought-partner.md")
	_, after := fetch(t, base+"/content/swap.md")
	_, own := fetch(t, base+"/content/agents/thought-partner.md")
	if !bytes.Equal(after, own) {
		t.Fatalf("the next fetch is the profile's page: %s", after)
	}
}

// caseInsensitiveTemp reports whether the temp volume reads a name in any letter case.
func caseInsensitiveTemp(t *testing.T) bool {
	t.Helper()
	dir := t.TempDir()
	writeUnder(t, dir, "probe", "")
	_, err := os.Stat(filepath.Join(dir, "PROBE"))
	return err == nil
}

func TestServeALetterCaseVariantTheVolumeResolvesGetsTheProfilesPage(t *testing.T) {
	if !caseInsensitiveTemp(t) {
		t.Skip("the temp volume is case-sensitive")
	}
	base := serveOnFreePort(t, realCopy(t), "docs/")
	code, variant := fetch(t, base+"/content/Agents/thought-partner.md")
	_, own := fetch(t, base+"/content/agents/thought-partner.md")
	if code != 200 || !bytes.Equal(variant, own) {
		t.Fatalf("%d: %s", code, variant)
	}
}

func TestServeWhileTheManifestCannotBeReadAFileThatInheritsGetsFindingsAndNothingOutsideIsAnswered(t *testing.T) {
	var problems []string
	findingsPage := func(code int, body []byte) bool {
		text := string(body)
		return code == 200 && strings.Contains(text, "unresolved profile") &&
			strings.Contains(text, "the layer manifest could not be read") && !strings.HasPrefix(text, "---")
	}

	dir := profileLayer(t)
	base := serveOnFreePort(t, dir, "docs/")
	writeUnder(t, dir, "leji.json", "{")
	for _, p := range []string{"/content/partner.md", "/content/notes/loose.md", "/content/page.md", "/content/roles/notes.txt", "/chrome.md"} {
		if code, body := fetch(t, base+p); !findingsPage(code, body) {
			problems = append(problems, fmt.Sprintf("%s: %d, not the findings page", p, code))
		}
	}
	core, err := os.ReadFile(filepath.Join(dir, "docs", "agents", "core.md"))
	if err != nil {
		t.Fatal(err)
	}
	if _, body := fetch(t, base+"/content/base.md"); !bytes.Equal(body, core) {
		problems = append(problems, "/content/base.md: not the file")
	}
	for _, p := range []string{"/content/private.md", "/content/outer.md", "/content/roles/far.md"} {
		if code, _ := fetch(t, base+p); code != 403 {
			problems = append(problems, fmt.Sprintf("%s: %d, not 403", p, code))
		}
	}

	top := realCopy(t)
	writeUnder(t, top, ".leji/work/role.md", profileText("role"))
	slashLink(t, top, "private.md", ".leji/work/role.md")
	topBase := serveOnFreePort(t, top, "")
	writeUnder(t, top, "leji.json", "{")
	if code, _ := fetch(t, topBase+"/content/private.md"); code != 404 {
		problems = append(problems, fmt.Sprintf("the repository root's private.md: %d, not 404", code))
	}

	if len(problems) > 0 {
		t.Fatalf("answers while the manifest cannot be read:\n  %s", strings.Join(problems, "\n  "))
	}
}

func TestServeALinkWhoseTextLeavesTheRepositoryAndReturnsIsRefusedWhateverStandsOutside(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "repo")
	wd, _ := os.Getwd()
	src := filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo")
	if err := os.CopyFS(dir, withoutLeji{os.DirFS(src)}); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(base, "outside"), 0o755); err != nil {
		t.Fatal(err)
	}
	// Spelled by hand: a joined path would fold the step out and back away.
	sep := string(filepath.Separator)
	linkUnder(t, dir, "docs/back.md", strings.Join([]string{"..", "..", "outside", "..", "repo", "docs", "agents", "thought-partner.md"}, sep))
	server := serveOnFreePort(t, dir, "docs/")
	if code, _ := fetch(t, server+"/content/back.md"); code != 403 {
		t.Fatalf("with the outside directory present: %d", code)
	}
	if err := os.Remove(filepath.Join(base, "outside")); err != nil {
		t.Fatal(err)
	}
	if code, _ := fetch(t, server+"/content/back.md"); code != 403 {
		t.Fatalf("with it removed: %d", code)
	}
}

func TestServeAFileThatInheritsGetsFindingsWhenTheProfilesDirectoryCannotBeWalkedInFull(t *testing.T) {
	dir := profileLayer(t)
	filler := filepath.Join(dir, "docs", "agents", "filler")
	if err := os.Mkdir(filler, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i <= 1000; i++ {
		writeUnder(t, filler, fmt.Sprintf("f%04d.txt", i), "")
	}
	base := serveOnFreePort(t, dir, "docs/")
	code, over := fetch(t, base+"/content/notes/loose.md")
	if code != 200 || !strings.Contains(string(over), "unresolved profile") || bytes.HasPrefix(over, []byte("---")) {
		t.Fatalf("%d: %s", code, over)
	}
	if err := os.RemoveAll(filler); err != nil {
		t.Fatal(err)
	}
	loose, err := os.ReadFile(filepath.Join(dir, "docs", "notes", "loose.md"))
	if err != nil {
		t.Fatal(err)
	}
	if _, under := fetch(t, base+"/content/notes/loose.md"); !bytes.Equal(under, loose) {
		t.Fatalf("then the file: %s", under)
	}
}

func TestServeAFileThatInheritsGetsFindingsWhenTheProfilesWalkEndsAtItsBudget(t *testing.T) {
	dir := realCopy(t)
	writeUnder(t, dir, "docs/notes/loose.md", profileText("loose"))
	agents := filepath.Join(dir, "docs", "agents")
	listed, err := os.ReadDir(agents)
	if err != nil {
		t.Fatal(err)
	}
	filler := filepath.Join(agents, "filler")
	if err := os.Mkdir(filler, 0o755); err != nil {
		t.Fatal(err)
	}
	// One entry short of the budget in all, the filler directory's own entry included.
	for i := len(listed) + 1; i < 999; i++ {
		writeUnder(t, filler, fmt.Sprintf("f%04d.txt", i), "")
	}
	loose, err := os.ReadFile(filepath.Join(dir, "docs", "notes", "loose.md"))
	if err != nil {
		t.Fatal(err)
	}
	base := serveOnFreePort(t, dir, "docs/")
	if code, under := fetch(t, base+"/content/notes/loose.md"); code != 200 || !bytes.Equal(under, loose) {
		t.Fatalf("999 entries: %d: %s", code, under)
	}
	writeUnder(t, filler, "f0999.txt", "")
	code, at := fetch(t, base+"/content/notes/loose.md")
	if code != 200 || !strings.Contains(string(at), "unresolved profile") || bytes.HasPrefix(at, []byte("---")) {
		t.Fatalf("1000 entries: %d: %s", code, at)
	}
}

// cannotLock reports why a mode cannot close a directory here, or "" when it can.
func cannotLock() string {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		return "Windows has no such mode, and the superuser reads through any mode"
	}
	return ""
}

func TestServeAPageGivenWhileAProfilesSubdirectoryCannotBeListedNamesNoLocation(t *testing.T) {
	if why := cannotLock(); why != "" {
		t.Skip(why)
	}
	dir := realCopy(t)
	sealed := filepath.Join(dir, "docs", "agents", "sealed")
	own := filepath.Join(dir, "docs", "agents", "thought-partner.md")
	if err := os.Mkdir(sealed, 0o755); err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile(own)
	if err != nil {
		t.Fatal(err)
	}
	base := serveOnFreePort(t, dir, "docs/")
	if err := os.Chmod(sealed, 0o000); err != nil {
		t.Fatal(err)
	}
	// Restored so the temp tree can be removed.
	defer func() { _ = os.Chmod(sealed, 0o755) }()
	code, body := fetch(t, base+"/content/agents/thought-partner.md")
	switch {
	case code != 200:
		t.Fatalf("the own path: %d, not 200", code)
	case strings.Contains(string(body), dir):
		t.Fatalf("names the root's location: %s", body)
	case strings.Contains(string(body), sealed):
		t.Fatalf("names the subdirectory's location: %s", body)
	case bytes.Equal(body, file):
		t.Fatal("the file")
	}
}

func TestServeAFileThatInheritsGetsFindingsWhenTheProfilesDirectoryCannotBePlaced(t *testing.T) {
	if why := cannotLock(); why != "" {
		t.Skip(why)
	}
	dir := realCopy(t)
	file := filepath.Join(dir, "leji.json")
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	data["machine"].(map[string]any)["agentProfilesPath"] = "docs/sealed/agents/"
	out, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	writeUnder(t, dir, "leji.json", string(out)+"\n")
	writeUnder(t, dir, "docs/library/stray.md", profileText("stray"))
	if err := os.MkdirAll(filepath.Join(dir, "docs", "sealed", "agents"), 0o755); err != nil {
		t.Fatal(err)
	}
	slashLink(t, dir, "docs/sealed/agents/away.md", "../../library/stray.md")
	stray, err := os.ReadFile(filepath.Join(dir, "docs", "library", "stray.md"))
	if err != nil {
		t.Fatal(err)
	}
	sealed := filepath.Join(dir, "docs", "sealed")
	base := serveOnFreePort(t, dir, "docs/")
	// Searchable, not listable.
	if err := os.Chmod(sealed, 0o111); err != nil {
		t.Fatal(err)
	}
	code, body := fetch(t, base+"/content/library/stray.md")
	if err := os.Chmod(sealed, 0o755); err != nil {
		t.Fatal(err)
	}
	if code != 200 || !strings.Contains(string(body), "unresolved profile") || bytes.HasPrefix(body, []byte("---")) {
		t.Fatalf("%d: %s", code, body)
	}
	if bytes.Equal(body, stray) {
		t.Fatal("the file")
	}
}

func TestServeAFileThatInheritsGetsFindingsWhenALinkUnderTheProfilesDirectoryCannotBeFollowedToItsEnd(t *testing.T) {
	if why := cannotLock(); why != "" {
		t.Skip(why)
	}
	dir := realCopy(t)
	writeUnder(t, dir, "docs/library/stray.md", profileText("stray"))
	shut := filepath.Join(dir, "docs", "shut")
	if err := os.Mkdir(shut, 0o755); err != nil {
		t.Fatal(err)
	}
	slashLink(t, dir, "docs/shut/hop.md", "../library/stray.md")
	slashLink(t, dir, "docs/agents/away.md", "../shut/hop.md")
	stray, err := os.ReadFile(filepath.Join(dir, "docs", "library", "stray.md"))
	if err != nil {
		t.Fatal(err)
	}
	base := serveOnFreePort(t, dir, "docs/")
	// Neither searchable nor listable.
	if err := os.Chmod(shut, 0o000); err != nil {
		t.Fatal(err)
	}
	code, body := fetch(t, base+"/content/library/stray.md")
	if err := os.Chmod(shut, 0o755); err != nil {
		t.Fatal(err)
	}
	if code != 200 || !strings.Contains(string(body), "unresolved profile") || bytes.HasPrefix(body, []byte("---")) {
		t.Fatalf("%d: %s", code, body)
	}
	if bytes.Equal(body, stray) {
		t.Fatal("the file")
	}
}

func TestServeAFileThatInheritsIsServedAsAuthoredWhenTheProfilesPathLeavesTheRepository(t *testing.T) {
	dir := realCopy(t)
	away, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	writeUnder(t, away, "far.md", profileText("far"))
	if err := os.Symlink(away, filepath.Join(dir, "docs", "elsewhere")); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	data["machine"].(map[string]any)["agentProfilesPath"] = "docs/elsewhere/"
	out, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	writeUnder(t, dir, "leji.json", string(out)+"\n")
	writeUnder(t, dir, "docs/notes/loose.md", profileText("loose"))
	loose, err := os.ReadFile(filepath.Join(dir, "docs", "notes", "loose.md"))
	if err != nil {
		t.Fatal(err)
	}
	base := serveOnFreePort(t, dir, "docs/")
	if code, body := fetch(t, base+"/content/notes/loose.md"); code != 200 || !bytes.Equal(body, loose) {
		t.Fatalf("%d: %s", code, body)
	}
}

func TestServeAFileThatInheritsIsServedAsAuthoredWhenALinkUnderTheProfilesDirectoryLoops(t *testing.T) {
	dir := realCopy(t)
	slashLink(t, dir, "docs/agents/one.md", "two.md")
	slashLink(t, dir, "docs/agents/two.md", "one.md")
	writeUnder(t, dir, "docs/notes/loose.md", profileText("loose"))
	loose, err := os.ReadFile(filepath.Join(dir, "docs", "notes", "loose.md"))
	if err != nil {
		t.Fatal(err)
	}
	base := serveOnFreePort(t, dir, "docs/")
	if code, body := fetch(t, base+"/content/notes/loose.md"); code != 200 || !bytes.Equal(body, loose) {
		t.Fatalf("%d: %s", code, body)
	}
}

func TestServeAFileThatInheritsIsServedAsAuthoredWhenABoundAgentsValueLoops(t *testing.T) {
	dir := realCopy(t)
	if err := os.Mkdir(filepath.Join(dir, "docs", "circle"), 0o755); err != nil {
		t.Fatal(err)
	}
	slashLink(t, dir, "docs/circle/one.md", "two.md")
	slashLink(t, dir, "docs/circle/two.md", "one.md")
	bindAgent(t, dir, "circle", "docs/circle/one.md")
	writeUnder(t, dir, "docs/notes/loose.md", profileText("loose"))
	loose, err := os.ReadFile(filepath.Join(dir, "docs", "notes", "loose.md"))
	if err != nil {
		t.Fatal(err)
	}
	base := serveOnFreePort(t, dir, "docs/")
	if code, body := fetch(t, base+"/content/notes/loose.md"); code != 200 || !bytes.Equal(body, loose) {
		t.Fatalf("%d: %s", code, body)
	}
}

func TestServeAJunctionUnderTheProfilesDirectoryIsFollowedAsALink(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only: a junction is a Windows reparse point")
	}
	dir := realCopy(t)
	writeUnder(t, dir, "docs/joined/deep.txt", profileText("joined"))
	junction := filepath.Join(dir, "docs", "agents", "jn")
	// A junction, which needs no privilege to create.
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", junction, filepath.Join(dir, "docs", "joined")).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J: %v\n%s", err, out)
	}
	base := serveOnFreePort(t, dir, "docs/")
	code, body := fetch(t, base+"/content/joined/deep.txt")
	if code != 200 {
		t.Fatalf("%d: %s", code, body)
	}
	if problem := bodyProblem(dir, body, rowUnrch, "joined/deep.txt", nil); problem != "" {
		t.Fatalf("the body %s: %s", problem, body)
	}
}

// openings is each opening of a profile's frontmatter, and whether this SDK's reader
// reads it as declaring `inherits`.
var openings = []struct {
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

func TestServeTheReaderAndTheServedAnswerAgreeOnEveryOpening(t *testing.T) {
	dir := realCopy(t)
	for _, o := range openings {
		writeUnder(t, dir, "docs/agents/"+o.id+".md", o.open(profileText(o.id)))
		slashLink(t, dir, "docs/"+o.id+"-link.md", "agents/"+o.id+".md")
	}
	base := serveOnFreePort(t, dir, "docs/")
	for _, o := range openings {
		t.Run(o.id, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(dir, "docs", "agents", o.id+".md"))
			if err != nil {
				t.Fatal(err)
			}
			if got := viewer.DeclaresInherits(dir, "docs/agents/"+o.id+".md"); got != o.declares {
				t.Fatalf("the reader says %v", got)
			}
			_, linked := fetch(t, base+"/content/"+o.id+"-link.md")
			if o.declares {
				_, own := fetch(t, base+"/content/agents/"+o.id+".md")
				if !bytes.Equal(linked, own) || bytes.HasPrefix(linked, []byte("---")) {
					t.Fatalf("the link answers with its own path's page: %s", linked)
				}
			} else if !bytes.Equal(linked, raw) {
				t.Fatalf("the link answers with the file: %s", linked)
			}
		})
	}
}
