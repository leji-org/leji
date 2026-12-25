// Package serve is the viewer's local preview server: the virtual mounts, the
// route table, and the policy headers a browser sees. Every network import the CLI
// makes lives here and nowhere else: the static export is a separate package whose
// transitive imports carry none of them, which is what makes the export's
// no-network guarantee checkable rather than asserted.
package serve

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

const (
	// cspChrome is the SPA shell's policy, sent as a response header on every
	// chrome response so it holds for documents reached outside the shell too.
	// Mirrors the meta in templates/viewer/index.html; keep the two in step.
	cspChrome = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'none'"
	// cspContent is the policy for everything served out of the layer itself.
	// `sandbox` with no tokens puts a /content/ document in an opaque origin with
	// scripting off, so a governed file framed or opened directly is inert rather
	// than same-origin code.
	cspContent = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox"
)

// loopbackHosts are the host names the local preview answers to.
var loopbackHosts = map[string]bool{"localhost": true, "127.0.0.1": true, "[::1]": true}

// loopbackHost reports whether the Host header names the loopback interface:
// hostname only, since the port a request arrives on is already fixed by the
// loopback bind. A missing Host is accepted (an HTTP/1.0 client omits it).
func loopbackHost(host string) bool {
	if host == "" {
		return true
	}
	name := host
	if strings.HasPrefix(host, "[") {
		name = host[:strings.Index(host, "]")+1]
	} else if i := strings.Index(host, ":"); i >= 0 {
		name = host[:i]
	}
	return loopbackHosts[strings.ToLower(name)]
}

var contentTypes = map[string]string{
	".html":  "text/html; charset=utf-8",
	".md":    "text/markdown; charset=utf-8",
	".js":    "text/javascript; charset=utf-8",
	".mjs":   "text/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".json":  "application/json; charset=utf-8",
	".svg":   "image/svg+xml",
	".png":   "image/png",
	".jpg":   "image/jpeg",
	".jpeg":  "image/jpeg",
	".gif":   "image/gif",
	".ico":   "image/x-icon",
	".txt":   "text/plain; charset=utf-8",
	".woff":  "font/woff",
	".woff2": "font/woff2",
}

// serveFrom serves `sub` (clean relative path; "" -> index.html) from mountRoot.
// Lexically contains the target and applies the servable-roots whitelist by name;
// then the target is walked from the root and its location is contained under the
// mount's own location, so a symlink can't escape and nothing outside the root is
// followed to decide: a path the walk cannot place inside the root is forbidden. The
// location is judged by the whitelist too, a directory takes the same walk for its
// index.html, and the bytes are the location's. Mirrors Node: 200 ok, 403 containment
// violation, 404 on a denied name or any stat/read failure. mountRel is the mount's
// repository spelling. `inert` marks the layer's own content mount, whose files are
// never given an active content type however they are named.
//
// A file that declares `inherits` is never sent as authored unless it is no profile of
// the layer: after every check and selection here, the bytes about to be sent are
// judged by viewer.ServedProfilePage, and a page goes out in their place. `claimed`
// marks the content mount, where a spelling the manifest claims as a profile whose file
// lies outside the mount is answered with its own profile's page rather than refused;
// any route added later that sends a file makes the same judgment.
//
// `withheld` is asked of the bytes just read and the location they were read at, and those it
// says yes to are answered as a file that is not there.
func serveFrom(w http.ResponseWriter, rootAbs, mountRoot, mountRel, sub string, inert, claimed bool, withheld func(real string, body []byte) bool) {
	var abs string
	if sub == "" {
		abs = filepath.Join(mountRoot, "index.html")
	} else {
		abs = filepath.Join(mountRoot, sub)
	}
	if abs != mountRoot && !strings.HasPrefix(abs, mountRoot+string(filepath.Separator)) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte("forbidden"))
		return
	}
	// The servable-roots whitelist: under `.leji/`, only `viewer/` is servable.
	// Judged by name on the requested path and again on the resolved one, so a
	// symlink under the content root cannot reach a private role either.
	if !layout.ServablePath(rootAbs, abs) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("not found"))
		return
	}
	name := sub
	if name == "" {
		name = "index.html"
	}
	repoRel := name
	if mountRel != "" {
		repoRel = mountRel + "/" + name
	}
	load := func() *manifest.Manifest { return manifest.LoadManifest(rootAbs).Manifest }
	mount, mountFound := fsx.ResolvedUnderRoot(rootAbs, mountRoot)
	place := func(candidate string) (string, int) {
		return viewer.ServedLocation(rootAbs, mount, mountFound, candidate)
	}
	real, refused := place(abs)
	if refused == 0 {
		if info, err := os.Stat(real); err == nil && info.IsDir() {
			real, refused = place(filepath.Join(real, "index.html"))
		}
	}
	if refused == http.StatusForbidden && claimed {
		// A claimed spelling is judged by that spelling. A manifest that cannot be read
		// leaves the mount's refusal.
		if m := load(); m != nil {
			if page, ok := viewer.ResolvedProfilePage(rootAbs, m, repoRel); ok {
				sendPage(w, page)
				return
			}
		}
	}
	switch refused {
	case http.StatusForbidden:
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte("forbidden"))
		return
	case http.StatusNotFound:
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("not found"))
		return
	}
	body, err := os.ReadFile(real)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("not found"))
		return
	}
	if withheld(real, body) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("not found"))
		return
	}
	if page, ok := viewer.ServedProfilePage(rootAbs, load, real, body, repoRel); ok {
		sendPage(w, page)
		return
	}
	ext := strings.ToLower(path.Ext(real))
	ct := contentTypes[ext]
	if ct == "" {
		ct = "application/octet-stream"
	}
	if inert && viewer.ActiveExtensions[ext] {
		ct = "text/plain; charset=utf-8"
	}
	w.Header().Set("content-type", ct)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

// sendPage sends a profile page, or a profile's findings page, in place of a file.
func sendPage(w http.ResponseWriter, page string) {
	w.Header().Set("content-type", "text/markdown; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(page))
}

// sidebarCache is the live-sidebar cache entry: the tree fingerprint it was built
// from, the assembled sidebar, (when the index generated cleanly) the serialized
// context index served live for the classification chip, and the manifest and entries
// that index projected, so the overview map is a projection of the same generation
// rather than a second one. hasRoutes is false when the live route walk reached its
// cap: the route then has no list.
type sidebarCache struct {
	key        string
	body       string
	indexJSON  string
	routesJSON string
	hasIndex   bool
	hasRoutes  bool
	index      *layerIndex
}

// layerIndex is one clean generation of the layer: the manifest and the entries the
// overview map is rendered from, and the names that generation's sidebar gives the
// categories. Kept as process state (the last one that generated cleanly), never as a file.
type layerIndex struct {
	manifest *manifest.Manifest
	entries  []indexgen.IndexEntry
	names    viewer.CategoryNames
}

// Options are what a direct caller already knows and the server would otherwise
// recompute. Entries is an index snapshot for the initial layer map: a caller that
// has just generated the viewer hands over what it projected, and a caller that
// passes none gets one live generation at startup instead.
//
// NIL is the only "no snapshot" spelling, standing for the reference's `undefined`;
// an EMPTY non-nil slice is a snapshot that says the layer governs nothing, and it
// suppresses the startup generation exactly as a full one does. `GenerateViewer`
// never returns a nil `IndexEntries`, so a caller that passes what it projected
// always passes a snapshot.
//
// Names are the category names of that same generation; Entries without Names give the
// initial map the fixed ones.
type Options struct {
	Entries []indexgen.IndexEntry
	Names   viewer.CategoryNames
}

// testHookAfterAuthorize, when set by a test in this package, runs inside the overview
// route's allow predicate once every check has passed on the resolved source and
// before its bytes are taken. It exists for the one canary that has to land a symlink
// swap in that window deterministically, and is nil in every other run.
var testHookAfterAuthorize func()

// testHookIndexGenerated, when set by a test in this package, runs once per live index
// generation this server performs. It exists so a test can prove a generation did NOT
// happen (the supplied snapshot suppressing the startup one), which no response can
// show, and is nil in every other run.
var testHookIndexGenerated func()

// opens reports whether the file at loc opens for reading now. Asked by opening it, the one
// question that answers alike for a mode, an access list and Windows; nothing is read.
func opens(loc string) bool {
	f, err := os.Open(loc)
	if err != nil {
		return false
	}
	_ = f.Close()
	return true
}

// statusWriter records the status code written so the access log can report it.
type statusWriter struct {
	http.ResponseWriter
	code int
}

func (w *statusWriter) WriteHeader(code int) {
	w.code = code
	w.ResponseWriter.WriteHeader(code)
}

// newHandler builds the virtual-mount handler and nothing else (the servable
// roots): viewer chrome (root `.leji/viewer/`) at "/", the layer's markdown
// (rootPath/) under "/content/"; "/content/_sidebar.md" maps to the generated
// sidebar in viewer/. Everything else under `.leji/` is denied by name, so the
// private roles are unreachable however the request is spelled and whatever a
// symlink under the content root points at.
// The generated sidebar and the stored context index are served live from the
// tree (fingerprint-cached), so a long-running viewer never shows a deleted or
// moved document. logf, when set, receives one terse access-log line per request.
//
// rootAbs is the judged root (GuardRoot), and contentReal the content mount as it
// really is on disk: the location the walk from the root gives contentAbs. The
// boundary a resolved source is judged against has to be a location itself, or a
// symlinked rootPath component would put every legitimate document outside its own
// mount.
func newHandler(rootAbs, base, contentAbs, contentReal, viewerAbs string, logf func(string), opts Options) http.Handler {
	// withinContent reports whether a RESOLVED path lies under the content mount.
	withinContent := func(resolved string) bool {
		return strings.HasPrefix(resolved, contentReal+string(filepath.Separator))
	}
	// contentRel is the content mount's repository spelling: "" when it is the
	// repository root.
	contentRel := base
	if base == "." {
		contentRel = ""
	}
	// Live-sidebar cache, invalidated by a tree fingerprint: one pass over leji.json, every
	// markdown file the live route list walks under the content root, the stored index, every
	// category index file and document the index is made from wherever it stands, and every
	// `agents`-bound profile path, each keyed by its location and by what stands there
	// (paths, mtimes, sizes, and whether the file opens). For that it reads leji.json and every
	// category index file, on each request, and no document. These are the inputs of the live
	// index, of the route list, whose walk is wider than the sidebar's, and of the sidebar with
	// it. The common unchanged-tree reload serves the cached string at that cost; a create, a
	// delete, or an edit lands on the very next fetch, and so does a change of permissions that
	// takes a file away from this process or gives it back. The key does not see an edit that
	// keeps a file's size and mtime, a commit that dates a document again, or any change behind
	// a path the walk cannot place, such as a link that leaves the root or one through a folder
	// that cannot be listed: that path is keyed as gone, whatever stands there. The route walk
	// skips dot entries, so the viewer's own artifacts never invalidate the cache.
	var mu sync.Mutex
	var cache *sidebarCache
	treeFingerprint := func() string {
		var parts []string
		// meta is the metadata of a location the route walk gave, read without following
		// anything, and whether the file there opens: closing one changes neither its mtime
		// nor its size.
		meta := func(loc string) string {
			st, err := os.Lstat(loc)
			if err != nil {
				return "gone"
			}
			return fmt.Sprintf("%d\x00%d\x00%t", st.ModTime().UnixNano(), st.Size(), st.Mode().IsRegular() && opens(loc))
		}
		// add keys a path the layer spells (the manifest, a bound profile), which may be a
		// link, as a listed name is keyed: by its spelling, the location the walk from the
		// root gives it, what stands there, and its own entry's metadata, so a link
		// retargeted between two files alike in size and mtime still changes the key. A
		// spelling the walk cannot place, such as a link that leaves the root, reads as
		// gone.
		add := func(rel string) {
			abs := filepath.Join(rootAbs, rel)
			loc, ok := fsx.ResolvedUnderRoot(rootAbs, abs)
			dir, dirOK := fsx.ResolvedUnderRoot(rootAbs, filepath.Dir(abs))
			if !ok || !dirOK {
				parts = append(parts, rel+"\x00gone")
				return
			}
			parts = append(parts, strings.Join([]string{rel, loc, meta(loc), meta(filepath.Join(dir, filepath.Base(abs)))}, "\x00"))
		}
		add("leji.json")
		if m := manifest.LoadManifest(rootAbs).Manifest; m != nil {
			// Each listed name is keyed by where it is served from as well as by what
			// stands there, and a link by its own metadata too, so a link retargeted
			// between two files alike in size and mtime still changes the key.
			entries, capped := viewer.WalkLiveRoutes(rootAbs, m)
			for _, e := range entries {
				part := []string{fsx.JoinUnderRoot(m.RootPath, e.Rel), e.Loc, meta(e.Loc)}
				if e.Link != "" {
					part = append(part, meta(e.Link))
				}
				parts = append(parts, strings.Join(part, "\x00"))
			}
			if capped {
				parts = append(parts, "capped")
			}
			// What the index is made from and the route walk does not list: the stored index,
			// whose ids and summaries are carried, and an index file or a document outside the
			// content root, or behind a link the server refuses. In a fixed order.
			listed := map[string]bool{}
			for _, e := range entries {
				listed[fsx.JoinUnderRoot(m.RootPath, e.Rel)] = true
			}
			inputs := []string{manifest.EffectiveIndexPath(m)}
			for _, mapping := range m.Categories {
				inputs = append(inputs, mapping.Indexes...)
			}
			for rel := range layer.ResolveCategoryAssignments(rootAbs, m, false).Assignments {
				inputs = append(inputs, rel)
			}
			sort.Strings(inputs)
			for _, rel := range inputs {
				if !listed[rel] {
					add(rel)
				}
			}
			// In a fixed order: a map's iteration order varies, and a key that moves
			// with it would never match the cache.
			bound := make([]string, 0, len(m.Agents))
			for _, rel := range m.Agents {
				bound = append(bound, rel)
			}
			sort.Strings(bound)
			for _, rel := range bound {
				add(rel)
			}
		}
		return strings.Join(parts, "\n")
	}
	// refresh rebuilds the cache for key from the live tree; returns nil when the
	// manifest is missing or the tree will not index cleanly (callers then fall
	// back to the generated artifact).
	refresh := func(key string) *sidebarCache {
		load := manifest.LoadManifest(rootAbs)
		if load.Manifest == nil {
			return nil
		}
		// An operational failure reading the stored index is the same "cannot refresh"
		// answer a tree that will not index cleanly gives: the served page falls back to
		// the generated artifact rather than taking down the preview server.
		if testHookIndexGenerated != nil {
			testHookIndexGenerated()
		}
		idx, ierr := indexgen.GenerateIndex(rootAbs, load.Manifest)
		if ierr != nil {
			return nil
		}
		for _, f := range idx.Findings {
			if f.Severity == findings.Error {
				return nil
			}
		}
		var entries []indexgen.IndexEntry
		if idx.Index != nil {
			entries = idx.Index.Entries
		}
		var discard []findings.Finding
		body, names := viewer.AssembleSidebar(rootAbs, load.Manifest, entries, &discard)
		c := &sidebarCache{
			key:   key,
			body:  body,
			index: &layerIndex{manifest: load.Manifest, entries: entries, names: names},
		}
		if idx.Index != nil {
			c.indexJSON = indexgen.SerializeIndex(idx.Index)
			c.hasIndex = true
		}
		if routes, listed := viewer.EnumerateLiveRoutes(rootAbs, load.Manifest); listed {
			c.routesJSON = viewer.BuildRoutesJSON(routes)
			c.hasRoutes = true
		}
		cache = c
		return c
	}
	// liveIndex is the one live index generation behind every generated route, cached
	// by the same fingerprint: the sidebar, the served context index, the route list,
	// and the overview map are projections of ONE tree state, never of four. Nil when the
	// layer cannot be indexed right now (no manifest, an error finding, or a generator
	// that failed), which is each route's cue to fall back.
	liveIndex := func() *sidebarCache {
		mu.Lock()
		defer mu.Unlock()
		key := treeFingerprint()
		c := cache
		if c == nil || c.key != key {
			c = refresh(key)
		}
		return c
	}
	// declaredIndex is the declared index, as the manifest names it: its repository path, and
	// its own route, "" when it is outside the content root. Both are cleaned, as a request's
	// path is. A manifest that cannot be read right now leaves what was last known, and before
	// the first one was read, the default.
	var indexMu sync.Mutex
	lastIndexRel, lastIndexRoute := path.Join(contentRel, "context-index.json"), "content/context-index.json"
	declaredIndex := func() (rel, route string) {
		indexMu.Lock()
		defer indexMu.Unlock()
		if m := manifest.LoadManifest(rootAbs).Manifest; m != nil {
			lastIndexRel, lastIndexRoute = path.Clean(manifest.EffectiveIndexPath(m)), ""
			if below, ok := viewer.RelativeToRoot(lastIndexRel, path.Clean(m.RootPath)); ok {
				lastIndexRoute = "content/" + below
			}
		}
		return lastIndexRel, lastIndexRoute
	}
	declaredIndex()
	// withheldIndex reports whether body, read at the location real, is the stored index and
	// it lists a document in leji's private folder: what an earlier release read there is not
	// sent, and the request is answered as one for a file that is not there. The file decides
	// it, by its place or its device and number, whatever spelling the request and the manifest
	// use. A declared path at which nothing stands, a link loop included, is no other file; one
	// that cannot be looked up for another reason cannot be told apart, and counts as this file.
	withheldIndex := func(real string, body []byte) bool {
		load := func() *manifest.Manifest { return manifest.LoadManifest(rootAbs).Manifest }
		if indexgen.IndexBytesListPrivate(rootAbs, body, load) == fsx.StoredElsewhere {
			return false
		}
		rel, _ := declaredIndex()
		declared := fsx.PlacedUnderRoot(rootAbs, filepath.Join(rootAbs, rel))
		if declared.Outcome == fsx.PlacedUnplaceable || declared.Absent {
			return false
		}
		return declared.Outcome != fsx.PlacedInside || declared.Location == real || fsx.SameFile(declared.Location, real)
	}
	// The layer map is process state, not a file. The overview route renders it into
	// the page's markers per fetch, from the live index above; the last index that
	// generated cleanly is kept, so a tree caught mid-edit still shows the map it last
	// had rather than a page with a hole in it. The initial one is computed here, by
	// the same generation the sidebar route makes per fetch, unless the caller handed
	// over the snapshot its own generation just produced.
	var lastGoodMu sync.Mutex
	var lastGoodMap *layerIndex
	if opts.Entries == nil {
		if c := liveIndex(); c != nil {
			lastGoodMap = c.index
		}
	} else if load := manifest.LoadManifest(rootAbs); load.Manifest != nil {
		lastGoodMap = &layerIndex{manifest: load.Manifest, entries: opts.Entries, names: opts.Names}
	}
	serveText := func(w http.ResponseWriter, contentType, body string) {
		w.Header().Set("content-type", contentType)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(body))
	}
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Policy headers ride every response, not just the SPA shell: a document
		// served straight out of /content/ is same-origin and would otherwise run
		// with no policy at all. Set before any write; the content mount downgrades
		// to the inert policy once the route is known.
		w.Header().Set("x-content-type-options", "nosniff")
		w.Header().Set("content-security-policy", cspChrome)
		// Loopback binding alone does not stop DNS rebinding: a hostile page whose
		// name resolves to 127.0.0.1 reaches this server with its own Host. Only the
		// loopback names the viewer is actually addressed by are answered. The port is
		// deliberately not part of the test: a rebound request carries the right port
		// anyway, so matching it adds nothing. Don't "fix" this by checking it.
		if !loopbackHost(r.Host) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("forbidden"))
			return
		}
		// A malformed percent-encoding leaves RawPath set but Path empty/wrong;
		// detect a decode error and answer 400 rather than crash.
		urlPath, err := decodePath(r.URL)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("bad request"))
			return
		}
		rel := urlPathToRel(urlPath)
		if rel == "content" || strings.HasPrefix(rel, "content/") {
			w.Header().Set("content-security-policy", cspContent)
		}
		// Refuse any dotfile or VCS-internal segment in the request path: the .leji
		// viewer dir is reached only through the mounts below.
		for _, seg := range strings.Split(rel, "/") {
			if seg == ".git" || (strings.HasPrefix(seg, ".") && seg != "." && seg != "") {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte("not found"))
				return
			}
		}
		// The generated sidebar lives in the viewer dir but is served as if at the
		// content root, so Docsify's basePath /content/ + _sidebar alias resolve it.
		// Docsify fetches it once per page load, so it is rebuilt from the live tree
		// on every request: a long-running server never shows a deleted or moved
		// document. When the tree is mid-edit and will not index cleanly, fall back
		// to the last generated artifact rather than failing the dashboard.
		if rel == "content/_sidebar.md" {
			if c := liveIndex(); c != nil {
				serveText(w, "text/markdown; charset=utf-8", c.body)
				return
			}
			serveFrom(w, rootAbs, viewerAbs, layout.ViewerRel, "_sidebar.md", false, false, withheldIndex)
			return
		}
		// The route list the boot script reads before each document fetch: the live list,
		// from the sidebar's own generation so the two never disagree about what exists,
		// or computed from the manifest when the tree will not index. Never the generated
		// file, which is the export's list and leaves out the pages this server serves
		// through a link. With no list to give (the manifest cannot be read, or the walk
		// reached its cap) the answer is 503, which the boot script reads as no list,
		// letting every route through for that navigation.
		if rel == "content/"+viewer.RoutesRel {
			body, listed := "", false
			if c := liveIndex(); c != nil {
				body, listed = c.routesJSON, c.hasRoutes
			} else if m := manifest.LoadManifest(rootAbs).Manifest; m != nil {
				if routes, ok := viewer.EnumerateLiveRoutes(rootAbs, m); ok {
					body, listed = viewer.BuildRoutesJSON(routes), true
				}
			}
			if !listed {
				w.Header().Set("content-type", "text/plain; charset=utf-8")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte("unavailable"))
				return
			}
			serveText(w, "application/json; charset=utf-8", body)
			return
		}
		// The stored context index is served live (same fingerprint cache as the
		// sidebar), so per-page classification badges never disagree with the tree. When
		// there is no live one, the stored artifact is sent below as any file is.
		if _, route := declaredIndex(); strings.HasPrefix(rel, "content/") && rel == route {
			if c := liveIndex(); c != nil && c.hasIndex {
				serveText(w, "application/json; charset=utf-8", c.indexJSON)
				return
			}
		}
		// The generated Manifest, Decisions, and not-found pages live in the viewer dir
		// (gitignored chrome) but are fetched under the content root, like _sidebar.md.
		// Reserved underscore names; served from the last generation, so a layer that
		// generated no Decisions page 404s here.
		if rel == "content/_manifest.md" || rel == "content/"+viewer.DecisionsRel || rel == "content/"+viewer.NotFoundRel {
			serveFrom(w, rootAbs, viewerAbs, layout.ViewerRel, rel[len("content/"):], false, false, withheldIndex)
			return
		}
		// The overview homepage is served RENDERED: the source bytes with the layer map
		// substituted between the author's markers, so the counts a reader sees are the
		// ones the tree has right now and the committed file is never rewritten to say
		// so. The route is a content route first: it makes every check serveFrom makes
		// on this path, with the same answers, plus the generation guards (repository
		// containment, no private `.leji/` role), because this is the one content path
		// the tool also writes.
		//
		// EVERY one of those checks is bound to the VERIFIED target, not to a path
		// resolved beforehand: the guarded read judges the resolved location, opens it,
		// proves the descriptor is that same regular file, and the bytes come from that
		// descriptor. A pre-read realpath plus a separate read leaves the window this
		// closes: a link swapped in between resolves somewhere else (inside the
		// repository, outside the content mount) and the read follows it past a check
		// that judged the old target.
		if rel == "content/"+viewer.OverviewRel {
			abs := filepath.Join(contentAbs, viewer.OverviewRel)
			// By name first, exactly as serveFrom does, before anything is resolved.
			if !layout.ServablePath(rootAbs, abs) {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte("not found"))
				return
			}
			// The overview is walked from the root before anything is opened: a path the
			// walk cannot place inside the root is forbidden, decided here and never by
			// the shape of the open's answer.
			if _, placed := fsx.ResolvedUnderRoot(rootAbs, abs); !placed {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte("forbidden"))
				return
			}
			src, err := fsx.OpenVerifiedSourceUnderRoot(rootAbs, abs, func(resolved string) bool {
				ok := withinContent(resolved) &&
					layout.ServablePath(rootAbs, resolved) &&
					layout.WritableTarget(rootAbs, resolved, "").OK
				if ok && testHookAfterAuthorize != nil {
					testHookAfterAuthorize()
				}
				return ok
			})
			var source []byte
			landed := ""
			if err == nil {
				if src.Resolved {
					landed = src.Real
				}
				if src.File != nil {
					body, rerr := io.ReadAll(src.File)
					_ = src.File.Close()
					if rerr == nil {
						source = body
					}
				}
			}
			if source == nil {
				// The refusal names where the source resolves NOW: outside the content
				// mount is the mount's own answer (403), and everything else (a private
				// role, a directory, an absent or unresolvable entry) is a plain miss.
				if landed != "" && !withinContent(landed) {
					w.WriteHeader(http.StatusForbidden)
					_, _ = w.Write([]byte("forbidden"))
					return
				}
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte("not found"))
				return
			}
			if withheldIndex(landed, source) {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte("not found"))
				return
			}
			// A start page that declares `inherits` is never sent as authored unless it is
			// no profile of the layer: the verified bytes are judged by
			// viewer.ServedProfilePage after every check and refusal here, before the map
			// is rendered.
			overviewRel := viewer.OverviewRel
			if contentRel != "" {
				overviewRel = contentRel + "/" + viewer.OverviewRel
			}
			load := func() *manifest.Manifest { return manifest.LoadManifest(rootAbs).Manifest }
			if page, ok := viewer.ServedProfilePage(rootAbs, load, landed, source, overviewRel); ok {
				sendPage(w, page)
				return
			}
			// A live generation that fails outright (an unreadable content root, an
			// invalid manifest, a document the walk cannot read) serves the last map that
			// did generate; before the first one ever did, the source bytes as they are.
			// A source without markers is served unchanged whatever the index says.
			var index *layerIndex
			if c := liveIndex(); c != nil {
				index = c.index
			}
			lastGoodMu.Lock()
			if index != nil {
				lastGoodMap = index
			}
			mapIndex := index
			if mapIndex == nil {
				mapIndex = lastGoodMap
			}
			lastGoodMu.Unlock()
			body := source
			if mapIndex != nil {
				// Decoded the way Node's Buffer.toString('utf8') decodes, so a source that
				// is not valid UTF-8 renders to the same bytes in all three SDKs. Only the
				// rendered branch decodes; a markerless page is served raw below.
				if text, markersFound := viewer.RenderOverview(viewer.DecodeUTF8(source), mapIndex.manifest, mapIndex.entries, mapIndex.names); markersFound {
					body = []byte(text)
				}
			}
			w.Header().Set("content-type", "text/markdown; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(body)
			return
		}
		if rel == "content" || strings.HasPrefix(rel, "content/") {
			sub := ""
			if rel != "content" {
				sub = rel[len("content/"):]
			}
			serveFrom(w, rootAbs, contentAbs, contentRel, sub, true, true, withheldIndex)
			return
		}
		// Everything else (`/`, /index.html, /assets/*) is viewer chrome.
		serveFrom(w, rootAbs, viewerAbs, layout.ViewerRel, rel, false, false, withheldIndex)
	})
	if logf == nil {
		return inner
	}
	// Access log: one terse line per request, after the status is known.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w, code: http.StatusOK}
		inner.ServeHTTP(sw, r)
		logf(r.Method + " " + r.URL.RequestURI() + " " + strconv.Itoa(sw.code))
	})
}

// decodePath returns the percent-decoded request path, or an error when the
// encoding is malformed (mirrors Node's decodeURIComponent throwing -> 400).
func decodePath(u *url.URL) (string, error) {
	if u.RawPath != "" {
		return url.PathUnescape(u.RawPath)
	}
	return u.Path, nil
}

// urlPathToRel turns a request URL path into a clean relative route key.
// Separators fold to "/" and the path is cleaned against a root, so one request
// has one route key on any platform. filepath.Clean follows the host and
// answered differently on Windows, missing every "content/" route test.
// Canonicalization only; serveFrom enforces containment.
func urlPathToRel(urlPath string) string {
	return strings.TrimLeft(path.Clean("/"+strings.ReplaceAll(urlPath, "\\", "/")), "/")
}

// Serve serves the viewer at the web root on 127.0.0.1, returning the listener and
// http.Server. Port 0 picks a free port. rootRel is the context root (e.g. "docs");
// the viewer is served at "/" and content docs under "/content/". logf, when set,
// receives one access-log line per request. A caller that has just generated the
// viewer may hand over the index snapshot it projected as the initial layer map;
// one that passes none gets a live generation at startup instead.
func Serve(root string, port int, rootRel string, logf func(string), opts ...Options) (net.Listener, *http.Server, error) {
	rootAbs := fsx.GuardRoot(root)
	base := fsx.StripSlash(rootRel)
	contentAbs := rootAbs
	if base != "" && base != "." {
		contentAbs = filepath.Join(rootAbs, base)
	}
	// The content mount as it really is on disk, once: the location the walk from the
	// root gives it. A direct SDK caller could pass an escaping rootRel (e.g. ".."), and
	// a context root linked out of the repository has no location; refuse to mount
	// content outside the layer root.
	contentReal, ok := fsx.ResolvedUnderRoot(rootAbs, contentAbs)
	if !ok {
		return nil, nil, fmt.Errorf("viewer root %q escapes the layer root", rootRel)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		return nil, nil, err
	}
	viewerAbs := layout.Abs(rootAbs, layout.ViewerRel)
	options := Options{}
	if len(opts) > 0 {
		options = opts[0]
	}
	srv := &http.Server{Handler: newHandler(rootAbs, base, contentAbs, contentReal, viewerAbs, logf, options)}
	return ln, srv, nil
}

// OpenBrowser best-effort opens url in the default browser. Never blocks or fails
// the caller: a missing opener is a silent no-op.
func OpenBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("cmd", "/c", "start", "", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	// Start (don't Wait): spawn detached and ignore any error.
	_ = cmd.Start()
}
