package viewer_test

// The names the route walk hands to the containment walk. A plain file is kept by its
// listing type, except a name Win32 reads as a device: the walk is asked about that
// name, and the file is left out when the walk refuses it. So on Windows such a file is
// not a route, as the server refuses it by its name, and the three SDKs list the same
// routes. Mirrors packages/sdk/test/route-device-names.test.ts; the predicate's table is
// in internal/fsx.

import (
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/serve"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// deviceFiles are the device-named files of the Windows fixture, under the content root.
var deviceFiles = []string{
	"NUL.md",
	"aux.md",
	"COM1.md",
	"COM\u00b9.md",
	"CONIN$.md",
	"NUL .md",
	"NUL.tar.md",
	"x/NUL.md",
	"y/nul.MD",
}

func deviceManifest(t *testing.T, dir string) *manifest.Manifest {
	t.Helper()
	m := manifest.LoadManifest(dir).Manifest
	if m == nil {
		t.Fatal("the fixture has a manifest")
	}
	return m
}

// sortedWith is the list with the names added, in the walk's byte order.
func sortedWith(list []string, added ...string) []string {
	out := append(slices.Clone(list), added...)
	slices.Sort(out)
	return out
}

// deviceStatuses is the status the layer's own server answers for each content path.
func deviceStatuses(t *testing.T, dir string, m *manifest.Manifest, rels []string) map[string]int {
	t.Helper()
	ln, srv, err := serve.Serve(dir, 0, m.RootPath, nil)
	if err != nil {
		t.Fatalf("Serve: %v", err)
	}
	defer srv.Close()
	go func() { _ = srv.Serve(ln) }()
	out := map[string]int{}
	for _, rel := range rels {
		segments := strings.Split(rel, "/")
		for i, segment := range segments {
			segments[i] = url.PathEscape(segment)
		}
		resp, err := http.Get("http://" + ln.Addr().String() + "/content/" + strings.Join(segments, "/"))
		if err != nil {
			t.Fatalf("GET /content/%s: %v", rel, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		out[rel] = resp.StatusCode
	}
	return out
}

// extendedPath is the extended-namespace spelling of an absolute Windows path, through
// which a name Win32 reads as a device can be made and removed. A path on a drive takes
// the prefix as it is. A path on a share has a prefix of its own, which replaces the
// path's two leading backslashes: the drive form put in front of a share spells nothing
// Windows can open.
func extendedPath(abs string) string {
	if strings.HasPrefix(abs, `\\`) {
		return `\\?\UNC\` + abs[2:]
	}
	return `\\?\` + abs
}

// allServed is every name with a 200.
func allServed(rels []string) map[string]int {
	out := map[string]int{}
	for _, rel := range rels {
		out[rel] = http.StatusOK
	}
	return out
}

func TestRouteDeviceNamesExtendedPath(t *testing.T) {
	for abs, want := range map[string]string{
		`C:\temp\layer\docs\NUL.md`:           `\\?\C:\temp\layer\docs\NUL.md`,
		`\\host\share\temp\layer\docs\NUL.md`: `\\?\UNC\host\share\temp\layer\docs\NUL.md`,
	} {
		if got := extendedPath(abs); got != want {
			t.Errorf("extendedPath(%q) = %q, want %q", abs, got, want)
		}
	}
}

func TestRouteDeviceNamesListedOffWindows(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows reads such a name as a device")
	}
	dir := routesLayer(t)
	m := deviceManifest(t, dir)
	before := viewer.WalkRouteFiles(dir, m)
	added := []string{"NUL.md", "aux.md", "x/NUL.md", "aux/inner.md", "NULL.md"}
	for _, rel := range added {
		routesWrite(t, filepath.Join(dir, "docs"), rel, "# a document\n")
	}
	// Off Windows the walk applies no device rule, so each is kept as at the base.
	walked := viewer.WalkRouteFiles(dir, m)
	if want := sortedWith(before, added...); !slices.Equal(walked, want) {
		t.Fatalf("the route walk:\n got  %v\n want %v", walked, want)
	}
	// The loop the Windows test runs, proven here first.
	if served := deviceStatuses(t, dir, m, walked); !maps.Equal(served, allServed(walked)) {
		t.Fatalf("every listed file is served: %v", served)
	}
}

func TestRouteDeviceNamesClosedDeviceNamedDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows reads such a name as a device")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed directory is still searchable")
	}
	dir := routesLayer(t)
	m := deviceManifest(t, dir)
	before := viewer.WalkRouteFiles(dir, m)
	closed := filepath.Join(dir, "docs", "aux")
	routesWrite(t, closed, "inner.md", "# a plain name\n")
	routesWrite(t, closed, "NUL.md", "# a device name\n")
	// Listed, not searched: the walk's own look at a child is refused.
	if err := os.Chmod(closed, 0o444); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(closed, 0o755) }()
	typed := map[string]bool{}
	if entries, err := os.ReadDir(closed); err == nil {
		for _, entry := range entries {
			typed[entry.Name()] = entry.Type().IsRegular()
		}
	}
	if len(typed) != 2 || !typed["inner.md"] || !typed["NUL.md"] {
		t.Skip("this platform does not type an entry of a directory it cannot search")
	}
	walked := viewer.WalkRouteFiles(dir, m)
	// The device name is handed to the walk, which cannot settle it, so it is left out;
	// the plain name is read on its own, not with its directory's, and kept.
	if want := sortedWith(before, "aux/inner.md"); !slices.Equal(walked, want) {
		t.Fatalf("the route walk:\n got  %v\n want %v", walked, want)
	}
}

func TestRouteDeviceNamesWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows device names")
	}
	dir := routesLayer(t)
	m := deviceManifest(t, dir)
	before := viewer.WalkRouteFiles(dir, m)
	docs := filepath.Join(dir, "docs")
	for _, sub := range []string{"x", "y"} {
		if err := os.Mkdir(filepath.Join(docs, sub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// The plain spelling names the device, so each file is made and removed through the
	// extended namespace. Registered after the scratch directory, so it runs first.
	var made []string
	t.Cleanup(func() {
		for _, target := range made {
			if err := os.Remove(target); err != nil {
				t.Errorf("remove %s: %v", target, err)
			}
		}
	})
	for _, rel := range deviceFiles {
		target := extendedPath(filepath.Join(docs, filepath.FromSlash(rel)))
		if err := os.WriteFile(target, []byte("# a device name\n"), 0o644); err != nil {
			t.Fatalf("make %s: %v", target, err)
		}
		made = append(made, target)
	}
	routesWrite(t, docs, "NULL.md", "# a plain name\n")
	typed := map[string]bool{}
	for _, rel := range deviceFiles {
		parent, name := filepath.Split(filepath.Join(docs, filepath.FromSlash(rel)))
		entries, err := os.ReadDir(parent)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if entry.Name() == name {
				typed[rel] = entry.Type().IsRegular()
			}
		}
	}
	walked := viewer.WalkRouteFiles(dir, m)
	routes := viewer.EnumerateRoutes(dir, m)
	served := deviceStatuses(t, dir, m, append(slices.Clone(walked), "NUL.md"))
	native, err := filepath.EvalSymlinks(filepath.Join(docs, "NUL.md"))
	if err != nil {
		native = err.Error()
	}
	listed, _ := json.Marshal(routes)
	t.Logf("windows route list: %s", listed)
	t.Logf("windows serve /content/NUL.md: %d", served["NUL.md"])
	t.Logf("windows native resolver, NUL.md: %s", native)
	for _, rel := range deviceFiles {
		if !typed[rel] {
			t.Fatalf("each is a plain file: %v", typed)
		}
	}
	if want := sortedWith(before, "NULL.md"); !slices.Equal(walked, want) {
		t.Fatalf("only the plain sibling is added:\n got  %v\n want %v", walked, want)
	}
	for _, rel := range deviceFiles {
		if slices.Contains(routes, rel) {
			t.Fatalf("no such name is a route: %s in %v", rel, routes)
		}
	}
	if !slices.Contains(routes, "NULL.md") {
		t.Fatalf("the plain sibling is a route: %v", routes)
	}
	status := served["NUL.md"]
	delete(served, "NUL.md")
	if !maps.Equal(served, allServed(walked)) {
		t.Fatalf("every listed file is served: %v", served)
	}
	if status != http.StatusForbidden {
		t.Fatalf("the server refuses such a name: status %d, want 403", status)
	}
}
