package serve

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

// `leji serve` resolves every path it decides on by the containment walk from the root
// it judged, and serves the location the walk returns. Each case runs under a root
// reached through a link, with a link in the repository that climbs out of it, enters
// outside/, steps back and names a target inside again, once with outside/ present and
// once with it removed: the answer is the same both times.

// linked is the fixture: base/ holding the layer repo/, a link via -> repo that the
// server is given as its root, and outside/ with one file in it.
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

func symlink(t *testing.T, target, abs string) {
	t.Helper()
	if err := os.Symlink(filepath.FromSlash(target), abs); err != nil {
		t.Fatal(err)
	}
}

// bothStates runs check on a fresh fixture with outside/ present, then on another with
// it removed, and hands back both answers.
func bothStates[T any](t *testing.T, fresh func(t *testing.T) linked, check func(l linked) T) (T, T) {
	t.Helper()
	present := check(fresh(t))
	absent := fresh(t)
	if err := os.RemoveAll(absent.outside); err != nil {
		t.Fatal(err)
	}
	return present, check(absent)
}

func statusOf(t *testing.T, base, url string) int {
	t.Helper()
	code, _ := fetch(t, base+url)
	return code
}

// posixOnly skips a case whose permission bits Windows does not apply, or that a user
// who reads any file cannot observe.
func posixOnly(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the case is a permission bit")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed file or directory is still readable")
	}
}

func TestCommandWalkServeContentRootLinkedOutAndBackIsRefusedAtStart(t *testing.T) {
	fresh := func(t *testing.T) linked {
		l := linkedLayer(t)
		outAndBack(t, l.R, "ctx", "docs")
		return l
	}
	present, absent := bothStates(t, fresh, func(l linked) string {
		ln, srv, err := Serve(l.via, 0, "ctx", nil)
		if err != nil {
			return err.Error()
		}
		_ = srv.Close()
		_ = ln.Close()
		return "served"
	})
	want := `viewer root "ctx" escapes the layer root`
	if present != want || absent != want {
		t.Fatalf("present %q, absent %q, want %q", present, absent, want)
	}
}

func TestCommandWalkServeARootThatDoesNotExistReportsTheEscape(t *testing.T) {
	l := linkedLayer(t)
	_, _, err := Serve(filepath.Join(l.base, "missing"), 0, "docs", nil)
	if err == nil || err.Error() != `viewer root "docs" escapes the layer root` {
		t.Fatalf("got %v", err)
	}
}

// serveTree is the serve table's tree: one entry per row under the content mount.
func serveTree(t *testing.T) linked {
	l := linkedLayer(t)
	docs := filepath.Join(l.R, "docs")
	symlink(t, "domain/glossary.md", filepath.Join(docs, "inside-link.md"))
	outAndBack(t, l.R, "docs/out-and-back.md", "docs/domain/glossary.md")
	symlink(t, "../../outside/sentinel.txt", filepath.Join(docs, "outside-file.md"))
	symlink(t, "../../outside/missing.md", filepath.Join(docs, "dangling-out.md"))
	symlink(t, "loop-two.md", filepath.Join(docs, "loop-one.md"))
	symlink(t, "loop-one.md", filepath.Join(docs, "loop-two.md"))
	writeUnder(t, l.R, "docs/page/real.html", "<p>a page</p>\n")
	outAndBack(t, l.R, "docs/page/index.html", "docs/page/real.html")
	return l
}

func TestCommandWalkServeEveryPathTheWalkCannotPlaceInsideTheRootAnswers403(t *testing.T) {
	type row struct {
		URL    string
		Status int
	}
	rows := []row{
		{"/content/domain/glossary.md", 200},
		{"/content/inside-link.md", 200},
		{"/content/out-and-back.md", 403},
		{"/content/dangling-out.md", 403},
		{"/content/loop-one.md", 403},
		{"/content/page", 403},
		{"/content/nothing-here.md", 404},
		{"/content/overview.md", 200},
	}
	present, absent := bothStates(t, serveTree, func(l linked) []row {
		base := serveOnFreePort(t, l.via, "docs")
		var got []row
		for _, r := range rows {
			got = append(got, row{r.URL, statusOf(t, base, r.URL)})
		}
		return got
	})
	if !reflect.DeepEqual(present, rows) {
		t.Errorf("with outside/ present: %v", present)
	}
	if !reflect.DeepEqual(absent, rows) {
		t.Errorf("with outside/ removed: %v", absent)
	}
	l := serveTree(t)
	if got := statusOf(t, serveOnFreePort(t, l.via, "docs"), "/content/outside-file.md"); got != 403 {
		t.Errorf("a link to an existing file outside: %d", got)
	}
}

func TestCommandWalkServeTheOverviewWalkRefusedBeforeTheOpenAnswers403(t *testing.T) {
	docs := func(l linked, name string) string { return filepath.Join(l.R, "docs", name) }
	remove := func(t *testing.T, abs string) {
		if err := os.Remove(abs); err != nil {
			t.Fatal(err)
		}
	}
	shapes := []struct {
		name   string
		plant  func(t *testing.T, l linked)
		status int
	}{
		{"out and back", func(t *testing.T, l linked) {
			if err := os.Rename(docs(l, "overview.md"), docs(l, "overview-real.md")); err != nil {
				t.Fatal(err)
			}
			outAndBack(t, l.R, "docs/overview.md", "docs/overview-real.md")
		}, 403},
		{"dangling out", func(t *testing.T, l linked) {
			remove(t, docs(l, "overview.md"))
			symlink(t, "../../outside/overview.md", docs(l, "overview.md"))
		}, 403},
		{"a loop", func(t *testing.T, l linked) {
			remove(t, docs(l, "overview.md"))
			symlink(t, "overview-loop.md", docs(l, "overview.md"))
			symlink(t, "overview.md", docs(l, "overview-loop.md"))
		}, 403},
		{"nothing there", func(t *testing.T, l linked) { remove(t, docs(l, "overview.md")) }, 404},
	}
	for _, shape := range shapes {
		fresh := func(t *testing.T) linked {
			l := linkedLayer(t)
			shape.plant(t, l)
			return l
		}
		present, absent := bothStates(t, fresh, func(l linked) int {
			return statusOf(t, serveOnFreePort(t, l.via, "docs"), "/content/overview.md")
		})
		if present != shape.status || absent != shape.status {
			t.Errorf("%s: present %d, absent %d, want %d", shape.name, present, absent, shape.status)
		}
	}
}

func TestCommandWalkServeTheOverviewOperationalFailureOfTheOpenAnswers404(t *testing.T) {
	posixOnly(t)
	l := linkedLayer(t)
	overview := filepath.Join(l.R, "docs", "overview.md")
	if err := os.Chmod(overview, 0o000); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(overview, 0o644) }()
	if got := statusOf(t, serveOnFreePort(t, l.via, "docs"), "/content/overview.md"); got != 404 {
		t.Fatalf("got %d", got)
	}
}

func TestCommandWalkServeAContextRootThatIsALinkInsideTheRepositoryServesItsDocuments(t *testing.T) {
	l := linkedLayer(t)
	if err := os.Rename(filepath.Join(l.R, "docs"), filepath.Join(l.R, "content")); err != nil {
		t.Fatal(err)
	}
	symlink(t, "content", filepath.Join(l.R, "docs"))
	if got := statusOf(t, serveOnFreePort(t, l.via, "docs"), "/content/domain/glossary.md"); got != 200 {
		t.Fatalf("got %d", got)
	}
}

func TestCommandWalkServeADocumentUnderADirectoryTheRunCanTraverseButNotListIsRefused(t *testing.T) {
	posixOnly(t)
	l := linkedLayer(t)
	writeUnder(t, l.R, "docs/closed/note.md", "# note\n")
	closed := filepath.Join(l.R, "docs", "closed")
	if err := os.Chmod(closed, 0o311); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(closed, 0o755) }()
	if got := statusOf(t, serveOnFreePort(t, l.via, "docs"), "/content/closed/note.md"); got != 403 {
		t.Fatalf("got %d", got)
	}
}

func TestCommandWalkServeTheFingerprintAnAgentsBoundPathLinkedOutsideDoesNotMoveTheCacheKey(t *testing.T) {
	l := linkedLayer(t)
	manifestPath := filepath.Join(l.R, "leji.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	agents, _ := m["agents"].(map[string]any)
	agents["outside"] = "docs/agents/outside.md"
	rewritten, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestPath, append(rewritten, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	writeUnder(t, l.outside, "outside.md", "# outside\n")
	symlink(t, "../../../outside/outside.md", filepath.Join(l.R, "docs", "agents", "outside.md"))
	glossary := filepath.Join(l.R, "docs", "domain", "glossary.md")
	original, err := os.ReadFile(glossary)
	if err != nil {
		t.Fatal(err)
	}
	// The sidebar labels a document by its frontmatter title, else by its file name, so
	// the glossary gains a title in the bytes its summary held: the same size, and a
	// label only a refreshed sidebar carries.
	summary := "summary: What invoice, credit note, and settlement mean at Acme."
	retitled := "summary: Terms.\ntitle: "
	retitled += strings.Repeat("Z", len(summary)-len(retitled))
	changed := strings.Replace(string(original), summary, retitled, 1)
	if len(changed) != len(original) || changed == string(original) {
		t.Fatal("the glossary has a summary to retitle in place")
	}
	label := regexp.MustCompile(`Z{20,}`).FindString(retitled)
	base := serveOnFreePort(t, l.via, "docs")
	_, first := fetch(t, base+"/content/_sidebar.md")
	if !strings.Contains(string(first), "Glossary") || strings.Contains(string(first), label) {
		t.Fatal("the sidebar labels the glossary by its file name")
	}
	// The same size and time, other bytes: only a moved cache key would show them.
	st, err := os.Stat(glossary)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(glossary, []byte(changed), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(glossary, st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(filepath.Join(l.outside, "outside.md"), later, later); err != nil {
		t.Fatal(err)
	}
	_, second := fetch(t, base+"/content/_sidebar.md")
	if string(second) != string(first) {
		t.Fatal("the cached sidebar is served")
	}
}
