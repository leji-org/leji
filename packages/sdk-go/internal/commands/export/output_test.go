package export

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The export clears its output folder, so the folder may never be the context root, hold
// it, or stand inside it. The two are compared as spelled and as entries, for `--out` and
// for the default, before anything is generated and again directly before the clear.
// Mirrors the output tests of packages/sdk/test/export.test.ts.

const outRule = `must be a path inside the repository, and must not be the repository root, the context root, inside the context root, or a directory containing the context root`

const (
	noOtherOut     = `refusing to build the viewer into ".leji/dist": it ` + outRule + `; remove the symlink`
	defaultRefusal = noOtherOut + ` or pass --out`
	unresolvedOut  = `the output path cannot be resolved (permission or I/O error)`
	notClearable   = `the target exists and is neither empty nor a previous viewer export`
)

func outRefusal(out string) string {
	return `refusing to build the viewer into "` + out + `": --out ` + outRule
}

// smallLayer is a layer whose context root is rootPath, with one page, and a previous
// export's index.html in each of exported.
func smallLayer(t *testing.T, rootPath string, exported ...string) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	under, declared := rootPath+"/", rootPath+"/"
	if rootPath == "." {
		under, declared = "", "."
	}
	m, err := json.Marshal(map[string]any{
		"leji": "1.0", "name": "demo", "rootPath": declared, "bootProfilePath": under + "boot-profile.md",
		"categories": map[string]any{"domain": map[string]any{"indexes": []string{under + "map.md"}}},
		"owners":     map[string]any{"primary": map[string]any{"name": "Team"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	writeUnder(t, dir, "leji.json", string(m))
	writeUnder(t, dir, under+"boot-profile.md", "# Boot\n")
	writeUnder(t, dir, under+"map.md", "# Map\n\n```leji-index\n- path: "+under+"boot-profile.md\n```\n")
	for _, folder := range exported {
		writeUnder(t, dir, folder+"/index.html", exportMarker)
	}
	return dir
}

// linkDefault makes the default output of dir a link to target, named from the root.
func linkDefault(t *testing.T, dir, target string) {
	t.Helper()
	at := filepath.Join(dir, ".leji", "dist")
	if err := os.Remove(at); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	plantLink(t, dir, ".leji/dist", filepath.Join("..", filepath.FromSlash(target)))
}

// exported is the export's refusal, or the output it wrote, once its page is found there.
// A run that neither refuses nor says it wrote fails the test.
func exported(t *testing.T, dir, out string) string {
	t.Helper()
	got, err := BuildViewer(dir, manifestOf(t, dir), out, Options{})
	if err != nil {
		return err.Error()
	}
	if !got.Wrote {
		t.Fatalf("the export says it wrote: %+v", got)
	}
	read := func(rel ...string) string {
		body, err := os.ReadFile(filepath.Join(append([]string{dir, got.Out}, rel...)...))
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}
	if page := read("content", "boot-profile.md"); page != "# Boot\n" {
		t.Errorf("the exported page: %q", page)
	}
	if index := read("index.html"); index == exportMarker || !strings.HasPrefix(index, exportMarker) {
		t.Errorf("the exported index.html: %.80q", index)
	}
	return "wrote " + filepath.ToSlash(got.Out)
}

func wantExported(t *testing.T, dir, out, want, what string) {
	t.Helper()
	if got := exported(t, dir, out); got != want {
		t.Errorf("%s: %s\nwant: %s", what, got, want)
	}
}

// refusedUntouched is an export refused with message, its tree unchanged.
func refusedUntouched(t *testing.T, dir, out, message, what string) {
	t.Helper()
	before := treeOf(t, dir)
	wantExported(t, dir, out, message, what)
	if after := treeOf(t, dir); !slices.Equal(after, before) {
		t.Errorf("%s: nothing is written or cleared: %v", what, after)
	}
}

func TestOutputASpellingTheDiskTakesForTheContextRootIsRefused(t *testing.T) {
	const composed, decomposed = "d\u00f3cs", "do\u0301cs"
	plain := smallLayer(t, "docs", "docs")
	refusedUntouched(t, plain, "docs", outRefusal("docs"), "the plain spelling")
	probe := smallLayer(t, composed, composed)
	oneForm := exists(filepath.Join(probe, decomposed))
	oneFold := exists(filepath.Join(plain, "doc\u017f"))
	if oneFold {
		refusedUntouched(t, plain, "doc\u017f", outRefusal("doc\u017f"), "another letter case of the root")
	}
	if oneForm {
		refusedUntouched(t, probe, decomposed, outRefusal(decomposed), "another Unicode form of the root")
		refusedUntouched(t, smallLayer(t, composed+"/in", composed), decomposed, outRefusal(decomposed), "the folder above")
		inside := decomposed + "/site"
		refusedUntouched(t, smallLayer(t, composed, composed+"/site"), inside, outRefusal(inside), "a folder inside")
	}
	if !oneFold && !oneForm {
		t.Skip("this disk takes no two of these spellings for one entry")
	}
}

// unread is an entry whose numbers cannot be read, as os.Lstat gives one on Windows for an
// entry it cannot open: os.SameFile answers false for it, itself included.
type unread struct{}

func (unread) Name() string       { return "unread" }
func (unread) Size() int64        { return 0 }
func (unread) Mode() fs.FileMode  { return 0 }
func (unread) ModTime() time.Time { return time.Time{} }
func (unread) IsDir() bool        { return false }
func (unread) Sys() any           { return nil }

// comparing runs the export with each lookup the comparison makes answered by answer, by
// the path from the root; an answer with neither entry nor error is the disk's own.
func comparing(t *testing.T, dir, out string, answer func(rel string) (fs.FileInfo, error)) string {
	t.Helper()
	real := entryAt
	defer func() { entryAt = real }()
	entryAt = func(p string) (fs.FileInfo, error) {
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			t.Fatal(err)
		}
		if info, err := answer(filepath.ToSlash(rel)); info != nil || err != nil {
			return info, err
		}
		return real(p)
	}
	return exported(t, dir, out)
}

func TestOutputTheEntriesDecideAboveAndBelow(t *testing.T) {
	one, err := os.Lstat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	layer := func() string { return smallLayer(t, "docs/in", "site/a") }
	// judged is the refusal or the output, with same one entry and every other path the
	// disk's own.
	judged := func(dir, out string, same ...string) string {
		return comparing(t, dir, out, func(rel string) (fs.FileInfo, error) {
			if slices.Contains(same, rel) {
				return one, nil
			}
			return nil, nil
		})
	}
	linked := layer()
	linkDefault(t, linked, "site/a")
	for _, row := range []struct {
		what, dir, out string
		same           []string
		want           string
	}{
		{"the context root", layer(), "site/a", []string{"site/a", "docs/in"}, outRefusal("site/a")},
		{"a folder above it", layer(), "site/a", []string{"site/a", "docs"}, outRefusal("site/a")},
		{"a folder inside it", layer(), "site/a", []string{"site", "docs/in"}, outRefusal("site/a")},
		{"two parents alone", layer(), "site/a", []string{"site", "docs"}, "wrote site/a"},
		// The default output is held to the same comparison, but where it stands at its
		// own place inside the context root.
		{"the default, linked", linked, "", []string{"site", "docs/in"}, defaultRefusal},
		{"its own place", layer(), "", []string{".leji", "docs/in"}, "wrote .leji/dist"},
		{"holding the context root", layer(), "", []string{".leji/dist", "docs"}, defaultRefusal},
	} {
		if got := judged(row.dir, row.out, row.same...); got != row.want {
			t.Errorf("%s: %s", row.what, got)
		}
	}
	// Numbers that cannot be read rule nothing out.
	for _, name := range []string{"site/a", "docs/in"} {
		got := comparing(t, layer(), "site/a", func(rel string) (fs.FileInfo, error) {
			if rel == name {
				return unread{}, nil
			}
			return nil, nil
		})
		if got != outRefusal("site/a") {
			t.Errorf("%s cannot be told: %s", name, got)
		}
	}
	// At its own place the default is compared one way alone, so each side counts there,
	// and so does a lookup of it that fails.
	for _, row := range []struct {
		name string
		info fs.FileInfo
		err  error
	}{{".leji/dist", unread{}, nil}, {"docs/in", unread{}, nil}, {".leji/dist", nil, errors.New("planted")}} {
		got := comparing(t, layer(), "", func(rel string) (fs.FileInfo, error) {
			switch rel {
			case row.name:
				return row.info, row.err
			case ".leji/dist":
				return one, nil
			}
			return nil, nil
		})
		if got != defaultRefusal {
			t.Errorf("the default, %s cannot be told: %s", row.name, got)
		}
	}
}

func TestOutputAnAbsentFolderIsPassedOverAndAFailedLookupRefuses(t *testing.T) {
	failing := func(err error, names ...string) func(string) (fs.FileInfo, error) {
		return func(rel string) (fs.FileInfo, error) {
			if slices.Contains(names, rel) {
				return nil, err
			}
			return nil, nil
		}
	}
	for _, name := range []string{"a/b/site", "docs/in", "a/b"} {
		dir := smallLayer(t, "docs/in", "a/b/site")
		before := treeOf(t, dir)
		if got := comparing(t, dir, "a/b/site", failing(errors.New("planted"), name)); got != outRefusal("a/b/site") {
			t.Errorf("%s: %s", name, got)
		}
		if after := treeOf(t, dir); !slices.Equal(after, before) {
			t.Errorf("%s: nothing is written or cleared: %v", name, after)
		}
	}
	dir := smallLayer(t, "docs/in", "a/b/site")
	wantExported(t, dir, "new/site", "wrote new/site", "a new folder")
	if got := comparing(t, dir, "a/b/site", failing(fs.ErrNotExist, "a", "a/b", "docs")); got != "wrote a/b/site" {
		t.Errorf("folders gone since the walk: %s", got)
	}
}

func TestOutputAContextRootThatCannotBeSettledIsRefused(t *testing.T) {
	loop := smallLayer(t, "docs")
	if err := os.Rename(filepath.Join(loop, "docs"), filepath.Join(loop, "kept")); err != nil {
		t.Fatal(err)
	}
	plantLink(t, loop, "docs", "docs")
	wantExported(t, loop, "site", outRefusal("site"), "--out")
	wantExported(t, loop, "", noOtherOut, "the default: no --out could be placed clear of it either")
	if exists(filepath.Join(loop, ".leji", "viewer")) {
		t.Error("nothing is generated")
	}
	// One outside the repository is compared as spelled.
	away, elsewhere := smallLayer(t, "box/docs"), smallLayer(t, "docs")
	if err := os.RemoveAll(filepath.Join(away, "box", "docs")); err != nil {
		t.Fatal(err)
	}
	plantLink(t, away, "box/docs", filepath.Join(elsewhere, "docs"))
	wantExported(t, away, "box", outRefusal("box"), "the folder that holds its spelling")
	// A folder beside it passes the output checks. The export then ends at the finding for
	// the content it cannot reach, and writes nothing there.
	beside, err := BuildViewer(away, manifestOf(t, away), "site", Options{})
	if err != nil || beside.Wrote || len(beside.Findings) != 1 || beside.Findings[0].Rule != "index-file-missing" {
		t.Errorf("a folder beside it: %+v, %v", beside, err)
	}
	if exists(filepath.Join(away, "site")) {
		t.Error("a folder beside it: nothing is written there")
	}
}

func TestOutputADefaultLinkedToTheContextRootAboveItOrInsideItIsRefused(t *testing.T) {
	layer := smallLayer(t, "docs/in", "docs", "docs/in", "docs/in/site", "public")
	for _, target := range []string{"docs/in", "docs", "docs/in/site"} {
		linkDefault(t, layer, target)
		refusedUntouched(t, layer, "", defaultRefusal, target)
	}
	linkDefault(t, layer, "public")
	wantExported(t, layer, "", "wrote public", "a folder clear of the context root")

	whole := smallLayer(t, ".", "notes")
	linkDefault(t, whole, "notes")
	refusedUntouched(t, whole, "", noOtherOut, "a folder of a layer that is the whole repository")
	if err := os.Remove(filepath.Join(whole, ".leji", "dist")); err != nil {
		t.Fatal(err)
	}
	wantExported(t, whole, "", "wrote .leji/dist", "and with the link removed")
	own := smallLayer(t, ".")
	for i := range 2 {
		wantExported(t, own, "", "wrote .leji/dist", "its own place in such a layer, run "+strconv.Itoa(i+1))
	}
}

func TestOutputIsJudgedAgainBeforeTheClear(t *testing.T) {
	// duringTheRun is the export with act run once the viewer has been generated.
	duringTheRun := func(dir, out string, act func()) string {
		testHookAfterEnumerate = act
		defer func() { testHookAfterEnumerate = nil }()
		return exported(t, dir, out)
	}
	index := func(dir, folder string) string {
		body, err := os.ReadFile(filepath.Join(dir, folder, "index.html"))
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}
	// The default output, moved onto the documents while the export runs.
	moved := smallLayer(t, "docs", "docs", "public", "other")
	linkDefault(t, moved, "public")
	before := treeOf(t, filepath.Join(moved, "docs"))
	if got := duringTheRun(moved, "", func() { linkDefault(t, moved, "docs") }); got != defaultRefusal {
		t.Errorf("moved onto the documents: %s", got)
	}
	after := treeOf(t, filepath.Join(moved, "docs"))
	for _, line := range before {
		if !slices.Contains(after, line) {
			t.Errorf("the documents stand: %s", line)
		}
	}
	if index(moved, "public") != exportMarker {
		t.Error("the first folder is not cleared")
	}
	if !exists(filepath.Join(moved, ".leji", "viewer", "index.html")) {
		t.Error("the generated viewer stays")
	}
	// Moved to another folder it may take: that one is written, and the first is left.
	linkDefault(t, moved, "public")
	if got := duringTheRun(moved, "", func() { linkDefault(t, moved, "other") }); got != "wrote other" {
		t.Errorf("moved to another folder: %s", got)
	}
	if index(moved, "public") != exportMarker || index(moved, "other") == exportMarker {
		t.Error("the folder judged last is the one cleared and written")
	}
	if !exists(filepath.Join(moved, "other", "content", "boot-profile.md")) {
		t.Error("every file lands in one folder")
	}
	// Occupied by the time it would be cleared: the whole judgment runs again.
	filled := smallLayer(t, "docs")
	got := duringTheRun(filled, "site", func() { writeUnder(t, filled, "site/mine.txt", "mine\n") })
	if !strings.Contains(got, notClearable) {
		t.Errorf("occupied: %s", got)
	}
	if !exists(filepath.Join(filled, "site", "mine.txt")) {
		t.Error("the file that occupies it stands")
	}
}

func TestOutputAFolderWhoseIndexHTMLIsALinkToAPreviousExportIsNotOne(t *testing.T) {
	for _, out := range []string{"site", ""} {
		dir := smallLayer(t, "docs", "old")
		folder := out
		if folder == "" {
			folder = ".leji/dist"
		}
		writeUnder(t, dir, folder+"/mine.txt", "mine\n")
		plantLink(t, dir, folder+"/index.html", filepath.Join(dir, "old", "index.html"))
		before := treeOf(t, dir)
		if got := exported(t, dir, out); !strings.Contains(got, notClearable) {
			t.Errorf("%s: %s", folder, got)
		}
		if after := treeOf(t, dir); !slices.Equal(after, before) {
			t.Errorf("%s: nothing is written or cleared: %v", folder, after)
		}
	}
}

func TestOutputThatIsALinkToTheDocumentsOrIsThemAfterItWasJudgedIsNotCleared(t *testing.T) {
	real := listOut
	defer func() { listOut = real }()
	for _, moved := range []bool{false, true} {
		dir := smallLayer(t, "docs", "docs")
		docs, site := filepath.Join(dir, "docs"), filepath.Join(dir, "site")
		if err := os.Mkdir(site, 0o755); err != nil {
			t.Fatal(err)
		}
		documents := treeOf(t, docs)
		link, target := "site", "docs"
		if moved {
			link, target = "docs", "site"
		}
		// An empty output's listing is the last thing the judgment asks, so what is done
		// after the second one is done between the judgment and the clear.
		listed := 0
		listOut = func(p string) ([]os.DirEntry, error) {
			entries, err := real(p)
			if listed++; listed == 2 {
				if err := os.Remove(site); err != nil {
					t.Fatal(err)
				}
				if moved {
					if err := os.Rename(docs, site); err != nil {
						t.Fatal(err)
					}
				}
				plantLink(t, dir, link, target)
			}
			return entries, err
		}
		const want = `refusing to write "site": it cannot be resolved (permission or I/O error); the export is incomplete`
		wantExported(t, dir, "site", want, "swapped after its second judgment")
		if got, err := os.Readlink(filepath.Join(dir, link)); err != nil || got != target {
			t.Errorf("the folder was swapped: %q, %v", got, err)
		}
		held := docs
		if moved {
			held = site
		}
		after := treeOf(t, held)
		for _, line := range documents {
			if !slices.Contains(after, line) {
				t.Errorf("the documents stand: %s", line)
			}
		}
	}
}

func TestOutputTheDocumentsMovedToItWhileItIsJudgedAgainAreNotCleared(t *testing.T) {
	real := standingOut
	defer func() { standingOut = real }()
	dir := smallLayer(t, "docs", "docs")
	docs, site := filepath.Join(dir, "docs"), filepath.Join(dir, "site")
	if err := os.Mkdir(site, 0o755); err != nil {
		t.Fatal(err)
	}
	documents := treeOf(t, docs)
	// The second judgment is the first one made with the viewer generated. Its lookup of the
	// output finds the documents, which carry the page of an earlier export.
	moved := false
	standingOut = func(p string) (os.FileInfo, error) {
		if !moved && p == site && exists(filepath.Join(dir, ".leji", "viewer", "index.html")) {
			moved = true
			if err := os.Remove(site); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(docs, site); err != nil {
				t.Fatal(err)
			}
			plantLink(t, dir, "docs", "site")
		}
		return real(p)
	}
	wantExported(t, dir, "site", outRefusal("site"), "moved at its second judgment")
	if !moved {
		t.Error("moved at its second judgment")
	}
	after := treeOf(t, site)
	for _, line := range documents {
		if !slices.Contains(after, line) {
			t.Errorf("the documents stand: %s", line)
		}
	}
}

func TestOutputOnlyALookupThatFindsNoSuchFileIsAbsence(t *testing.T) {
	realStanding, realList := standingOut, listOut
	defer func() { standingOut, listOut = realStanding, realList }()
	for _, call := range []string{"the lookup", "the listing"} {
		standingOut, listOut = realStanding, realList
		failures, want := []error{errors.New("planted"), fs.ErrPermission}, unresolvedOut
		if call == "the listing" {
			// Its own "no such file" is a failure like the others: the lookup found the folder.
			failures, want = append(failures, fs.ErrNotExist), notClearable
		}
		for _, failure := range failures {
			dir := smallLayer(t, "docs", "site")
			writeUnder(t, dir, "site/mine.txt", "mine\n")
			before := treeOf(t, dir)
			if call == "the lookup" {
				standingOut = func(string) (os.FileInfo, error) { return nil, failure }
			} else {
				listOut = func(string) ([]os.DirEntry, error) { return nil, failure }
			}
			if got := exported(t, dir, "site"); !strings.Contains(got, want) {
				t.Errorf("%s, %v: %s", call, failure, got)
			}
			if after := treeOf(t, dir); !slices.Equal(after, before) {
				t.Errorf("%s, %v: nothing is written or cleared: %v", call, failure, after)
			}
		}
	}
	listOut = realList
	// A folder gone by the lookup is absent, and the export creates it.
	dir := smallLayer(t, "docs")
	site := filepath.Join(dir, "site")
	if err := os.Mkdir(site, 0o755); err != nil {
		t.Fatal(err)
	}
	standingOut = func(p string) (os.FileInfo, error) {
		if err := os.Remove(site); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		return realStanding(p)
	}
	wantExported(t, dir, "site", "wrote site", "a folder gone since the walk")
	// A link whose own lookup, or whose target's, fails is not taken for one that leads
	// somewhere.
	for _, rel := range []string{".leji/dist", "missing"} {
		linked := smallLayer(t, "docs")
		linkDefault(t, linked, "missing")
		standingOut = func(p string) (os.FileInfo, error) {
			if p == filepath.Join(linked, filepath.FromSlash(rel)) {
				return nil, errors.New("planted")
			}
			return realStanding(p)
		}
		if got := exported(t, linked, ""); !strings.Contains(got, unresolvedOut) {
			t.Errorf("%s cannot be read: %s", rel, got)
		}
		if exists(filepath.Join(linked, "missing")) {
			t.Errorf("%s: nothing is written through the link", rel)
		}
	}
}

func TestOutputARefusalAdvisesOutOnlyWhereAFolderCouldBePassed(t *testing.T) {
	const private = `it resolves into .leji/work (private), reserved for the tool's own roles; `
	const dangling = "it is a dangling symlink; "
	refused := func(out, why string) string {
		return `refusing to build the viewer into "` + out + `": ` + why
	}
	for _, row := range []struct{ rootPath, remove, other, withOut, inside string }{
		{"docs", "remove the symlink or pass --out", "remove it or pick another --out", "remove the symlink or pass --out", ""},
		{".", "remove the symlink", "remove it", "leave out --out", outRefusal("site") + "; leave out --out"},
	} {
		dir := smallLayer(t, row.rootPath)
		linkDefault(t, dir, "missing")
		plantLink(t, dir, "link", "missing")
		if err := os.Mkdir(filepath.Join(dir, ".leji", "work"), 0o755); err != nil {
			t.Fatal(err)
		}
		refusedUntouched(t, dir, "", refused(".leji/dist", dangling+row.remove), row.rootPath+": dangling")
		both := row.remove
		if row.inside != "" {
			both += " and " + row.withOut
		}
		refusedUntouched(t, dir, ".leji/dist", refused(".leji/dist", dangling+both), row.rootPath+": --out the default, dangling")
		refusedUntouched(t, dir, "link", refused("link", dangling+row.withOut), row.rootPath+": --out dangling")
		refusedUntouched(t, dir, ".leji/work", refused(".leji/work", private+row.withOut), row.rootPath+": --out private")
		if row.inside != "" {
			refusedUntouched(t, dir, "site", row.inside, row.rootPath+": --out inside")
		}
		linkDefault(t, dir, ".leji/work")
		refusedUntouched(t, dir, "", refused(".leji/dist", private+row.remove), row.rootPath+": private")
		if err := os.Remove(filepath.Join(dir, ".leji", "dist")); err != nil {
			t.Fatal(err)
		}
		writeUnder(t, dir, ".leji/dist/mine.txt", "mine\n")
		at := filepath.Join(".leji", "dist")
		refusedUntouched(t, dir, "", refused(at, notClearable+"; "+row.other), row.rootPath+": occupied")
	}
}
