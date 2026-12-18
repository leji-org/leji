package viewer

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// The viewer resolves every in-repository path it decides on by the containment walk
// from the root it judged. Each case runs under a root reached through a link, with a
// link in the repository that climbs out of it, enters outside/, steps back and names a
// target inside again, once with outside/ present and once with it removed: the answer
// is the same both times.

// linked is the fixture: base/ holding the layer repo/, a link via -> repo that the
// viewer is given as its root, and outside/ with one file in it.
type linked struct {
	base, R, via, outside string
}

func linkedLayer(t *testing.T) linked {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	l := linked{base: base, R: filepath.Join(base, "repo"), via: filepath.Join(base, "via"), outside: filepath.Join(base, "outside")}
	wd, _ := os.Getwd()
	if err := os.CopyFS(l.R, withoutLeji{os.DirFS(filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo"))}); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("repo", l.via); err != nil {
		t.Skipf("symbolic links are not available here: %v", err)
	}
	writeUnder(t, l.outside, "sentinel.txt", "outside the repository\n")
	return l
}

// outAndBack plants a link at rel in the repository whose text climbs out of it, enters
// outside/, steps back and names target in the repository again.
func outAndBack(t *testing.T, R, rel, target string) {
	t.Helper()
	abs := filepath.Join(R, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	text := strings.Repeat("../", strings.Count(rel, "/")+1) + "outside/../repo/" + target
	if err := os.Symlink(filepath.FromSlash(text), abs); err != nil {
		t.Fatal(err)
	}
}

// sameInBoth runs check on a fresh fixture with outside/ present, then on another with
// it removed, and requires the expected answer from both.
func sameInBoth[T any](t *testing.T, fresh func(t *testing.T) linked, check func(l linked) T, want T, what string) {
	t.Helper()
	got := check(fresh(t))
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s, with outside/ present: got %#v, want %#v", what, got, want)
	}
	absent := fresh(t)
	if err := os.RemoveAll(absent.outside); err != nil {
		t.Fatal(err)
	}
	got = check(absent)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s, with outside/ removed: got %#v, want %#v", what, got, want)
	}
}

func manifestOf(t *testing.T, root string) *manifest.Manifest {
	t.Helper()
	m := manifest.LoadManifest(root).Manifest
	if m == nil {
		t.Fatal("the fixture has a manifest")
	}
	return m
}

// generated is one generation's findings, for the rule and message a case reads.
func generated(t *testing.T, root string, m *manifest.Manifest) Result {
	t.Helper()
	r, err := GenerateViewer(root, m)
	if err != nil {
		t.Fatalf("GenerateViewer: %v", err)
	}
	return r
}

func TestCommandWalkViewerAProfileSourceLinkedOutAndBackIsNotServed(t *testing.T) {
	fresh := func(t *testing.T) linked {
		l := linkedLayer(t)
		bound := filepath.Join(l.R, "docs", "agents", "thought-partner.md")
		body, err := os.ReadFile(bound)
		if err != nil {
			t.Fatal(err)
		}
		writeUnder(t, l.R, "kept/thought-partner.md", string(body))
		if err := os.Remove(bound); err != nil {
			t.Fatal(err)
		}
		outAndBack(t, l.R, "docs/agents/thought-partner.md", "kept/thought-partner.md")
		return l
	}
	type served struct{ Listed, Page bool }
	sameInBoth(t, fresh, func(l linked) served {
		m := manifestOf(t, l.via)
		generated(t, l.via, m)
		sidebar, err := os.ReadFile(filepath.Join(l.R, ".leji", "viewer", "_sidebar.md"))
		if err != nil {
			t.Fatal(err)
		}
		_, page := ResolvedProfilePage(l.via, m, "docs/agents/thought-partner.md")
		return served{Listed: strings.Contains(string(sidebar), "agents/thought-partner.md"), Page: page}
	}, served{}, "the bound profile")
}

func TestCommandWalkViewerTheRouteWalkUnderAContextRootLinkedOutAndBackIsEmpty(t *testing.T) {
	fresh := func(t *testing.T) linked {
		l := linkedLayer(t)
		outAndBack(t, l.R, "ctx", "docs")
		return l
	}
	sameInBoth(t, fresh, func(l linked) int {
		m := manifestOf(t, l.via)
		m.RootPath = "ctx/"
		return len(WalkRouteFiles(l.via, m))
	}, 0, "the route walk")
}

func TestCommandWalkViewerTheLiveRouteWalkListsNothingThroughALinkOutOfTheRepositoryAndBack(t *testing.T) {
	// The live walk places each link with the server's own placement, which walks it
	// from the root: a link that climbs out and back is refused whatever stands outside.
	fresh := func(t *testing.T) linked {
		l := linkedLayer(t)
		outAndBack(t, l.R, "docs/linked-dir", "docs/domain")
		outAndBack(t, l.R, "docs/out-and-back.md", "docs/domain/glossary.md")
		return l
	}
	sameInBoth(t, fresh, func(l linked) []string {
		entries, capped := WalkLiveRoutes(l.via, manifestOf(t, l.via))
		got := []string{}
		for _, e := range entries {
			if strings.HasPrefix(e.Rel, "linked-dir/") || e.Rel == "out-and-back.md" {
				got = append(got, e.Rel)
			}
		}
		if capped {
			got = append(got, "capped")
		}
		return got
	}, []string{}, "the live route walk")
}

func TestCommandWalkViewerTheRouteWalkListsAFileInADirectoryTheRunCanListButNotSearch(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the case is a permission bit")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed directory is still searchable")
	}
	l := linkedLayer(t)
	writeUnder(t, l.R, "docs/locked/note.md", "# note\n")
	locked := filepath.Join(l.R, "docs", "locked")
	if err := os.Chmod(locked, 0o444); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(locked, 0o755) }()
	if routes := WalkRouteFiles(l.via, manifestOf(t, l.via)); !slices.Contains(routes, "locked/note.md") {
		t.Fatalf("the route list: %v", routes)
	}
}

func TestCommandWalkViewerTheGenerationTargetLinkedOutAndBackIsRefusedAsOutside(t *testing.T) {
	fresh := func(t *testing.T) linked {
		l := linkedLayer(t)
		if err := os.Mkdir(filepath.Join(l.R, "kept-viewer"), 0o755); err != nil {
			t.Fatal(err)
		}
		outAndBack(t, l.R, ".leji/viewer", "kept-viewer")
		return l
	}
	sameInBoth(t, fresh, func(l linked) []string {
		var messages []string
		for _, f := range generated(t, l.via, manifestOf(t, l.via)).Findings {
			if f.Rule == "viewer-target-refused" {
				messages = append(messages, f.Message)
			}
		}
		return messages
	}, []string{"refusing to generate the viewer: .leji/viewer/ resolves outside the repository; remove the symlink"},
		"the generation target")
}

func TestCommandWalkViewerAnOverviewLinkedOutAndBackResolvesOutsideTheLayerRoot(t *testing.T) {
	fresh := func(t *testing.T) linked {
		l := linkedLayer(t)
		docs := filepath.Join(l.R, "docs")
		if err := os.Rename(filepath.Join(docs, "overview.md"), filepath.Join(docs, "overview-real.md")); err != nil {
			t.Fatal(err)
		}
		outAndBack(t, l.R, "docs/overview.md", "docs/overview-real.md")
		return l
	}
	sameInBoth(t, fresh, func(l linked) []string {
		var rules []string
		for _, f := range generated(t, l.via, manifestOf(t, l.via)).Findings {
			if f.Message == "overview.md resolves outside the layer root" {
				rules = append(rules, f.Rule)
			}
		}
		return rules
	}, []string{"artifact-parse"}, "the overview")
}

func TestCommandWalkViewerAPinAndAHomepageLinkedOutAndBackAreUnresolved(t *testing.T) {
	fresh := func(t *testing.T) linked {
		l := linkedLayer(t)
		outAndBack(t, l.R, "docs/pinned.md", "docs/domain/glossary.md")
		return l
	}
	sameInBoth(t, fresh, func(l linked) []string {
		m := manifestOf(t, l.via)
		m.Viewer = &manifest.Viewer{Pins: []manifest.ViewerPin{{Path: "docs/pinned.md"}}, Homepage: "pinned.md"}
		var rules []string
		for _, f := range generated(t, l.via, m).Findings {
			if f.Rule == "viewer-pin-missing" || f.Rule == "viewer-path-missing" {
				rules = append(rules, f.Rule)
			}
		}
		sort.Strings(rules)
		return rules
	}, []string{"viewer-path-missing", "viewer-pin-missing"}, "the pin and the homepage")
}

func TestCommandWalkViewerAnUnresolvableRootServesNothing(t *testing.T) {
	// The root's own resolution goes through GuardRoot, which hands back the absolute
	// spelling of a root it cannot resolve (here a loop of links); the first walk then
	// refuses it, so each of these returns the same empty answer it gave when the
	// resolution of the root failed.
	dir := t.TempDir()
	loop := filepath.Join(dir, "loop")
	if err := os.Symlink("loop", loop); err != nil {
		t.Skipf("symbolic links are not available here: %v", err)
	}
	m := &manifest.Manifest{RootPath: "docs/", Agents: map[string]string{"thought-partner": "docs/agents/thought-partner.md"}}
	if servableSource(loop, "docs/overview.md") {
		t.Fatal("servableSource")
	}
	if got := servableProfileSet(loop, m); len(got) != 0 {
		t.Fatalf("servableProfileSet: %v", got)
	}
	if got := WalkRouteFiles(loop, m); len(got) != 0 {
		t.Fatalf("WalkRouteFiles: %v", got)
	}
}
