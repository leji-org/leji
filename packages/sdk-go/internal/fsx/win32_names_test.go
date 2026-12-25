package fsx

import (
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
)

// Names Win32 reads as another, and letter case it can tell apart. The first tests run on
// every host: the text predicate as it is, and the Windows classification over a planted
// listing and planted lookups. The walk applies both only in a Windows build, so the tests
// named for Windows below, which the Windows job runs on real directories, are what shows
// where it does.

func TestWin32NamesPlantedAnEndingDotOrSpaceIsReread(t *testing.T) {
	for name, want := range map[string]bool{
		"kept.": true, "kept ": true, "kept. .": true, "...": true, " ": true, "NUL": true, "nul.txt": true,
		".": false, "..": false, "kept": false, ".x": false, "a. b": false, "a.b": false, " a": false,
	} {
		if got := rereadByWin32(name); got != want {
			t.Errorf("%q: %v, want %v", name, got, want)
		}
	}
	// The candidate is read before any normalizing, so a `..` after the name cancels
	// nothing, and the names that spell the root are the root's own.
	for _, row := range []struct {
		root, candidate string
		want            bool
	}{
		{"/srv/repo", "/srv/repo/docs/kept.", true},
		{"/srv/repo", "/srv/repo/docs./kept", true},
		{"/srv/repo", "/srv/repo/gone/new ", true},
		{"/srv/repo", "docs./../docs/kept", true},
		{"/srv/repo.", "/srv/repo./docs/kept", false},
		{"/srv/repo", "/srv/repo/./docs/../docs/kept", false},
	} {
		if got := reservedBeforeNormalizing(row.root, row.candidate); got != row.want {
			t.Errorf("%s under %s: %v, want %v", row.candidate, row.root, got, row.want)
		}
	}
}

// namedEntry is one listed name of the planted directory.
type namedEntry struct {
	fs.DirEntry
	name string
}

func (e namedEntry) Name() string { return e.name }

// plantedDir answers the classification's calls about one directory: its listing, the
// entry each lookup reaches, by the path of a real one or an error, and how a listed name
// is typed. looked holds the names asked.
type plantedDir struct {
	listed []string
	found  map[string]string
	fails  map[string]error
	typed  map[string]walkKind
	looked []string
}

// classify is classifyWindows' reading of name in the planted directory.
func (d *plantedDir) classify(t *testing.T, name string) classified {
	t.Helper()
	const dir = "planted"
	realLstat, realType := lstat, typeWindows
	defer func() { lstat, typeWindows = realLstat, realType }()
	lstat = func(p string) (os.FileInfo, error) {
		asked := strings.TrimPrefix(p, dir+string(filepath.Separator))
		d.looked = append(d.looked, asked)
		if err := d.fails[asked]; err != nil {
			return nil, err
		}
		at, ok := d.found[asked]
		if !ok {
			return nil, &fs.PathError{Op: "lstat", Path: p, Err: fs.ErrNotExist}
		}
		return realLstat(at)
	}
	typeWindows = func(_, name string) classified {
		kind, ok := d.typed[name]
		if !ok {
			kind = kindFile
		}
		return classified{kind: kind, name: name}
	}
	entries := make([]os.DirEntry, len(d.listed))
	for i, n := range d.listed {
		entries[i] = namedEntry{name: n}
	}
	return classifyWindows(dir, name, map[string][]os.DirEntry{dir: entries})
}

func TestWin32NamesPlantedAListedNameIsJudgedBeforeItIsUsed(t *testing.T) {
	for _, name := range []string{"kept.", "kept ", "NUL"} {
		d := &plantedDir{listed: []string{name}}
		if got := d.classify(t, name); got.kind != kindStop || len(d.looked) != 0 {
			t.Errorf("%q: %+v, asked %v", name, got, d.looked)
		}
	}
}

func TestWin32NamesPlantedAnotherLetterCaseIsThatEntryAbsentOrUnsettled(t *testing.T) {
	root := repo(t)
	one, other, link := filepath.Join(root, "one"), filepath.Join(root, "other"), filepath.Join(root, "link")
	mustWrite(t, one, "one\n")
	mustWrite(t, other, "other\n")
	mustSymlinkText(t, "one", link)
	refused := &fs.PathError{Op: "lstat", Path: "name", Err: fs.ErrPermission}
	for _, row := range []struct {
		what string
		dir  plantedDir
		kind walkKind
		name string
	}{
		{"one entry, reached under the name", plantedDir{listed: []string{"NAME"}, found: map[string]string{"NAME": one, "name": one}}, kindFile, "NAME"},
		{"one entry, the name absent", plantedDir{listed: []string{"NAME"}, found: map[string]string{"NAME": one}}, kindAbsent, "name"},
		{"a link", plantedDir{listed: []string{"NAME"}, found: map[string]string{"NAME": link, "name": link}, typed: map[string]walkKind{"NAME": kindLink}}, kindLink, "NAME"},
		{"another entry reached", plantedDir{listed: []string{"NAME"}, found: map[string]string{"NAME": one, "name": other}}, kindStop, ""},
		{"the lookup refused", plantedDir{listed: []string{"NAME"}, found: map[string]string{"NAME": one}, fails: map[string]error{"name": refused}}, kindStop, ""},
		{"the lookup failing", plantedDir{listed: []string{"NAME"}, found: map[string]string{"NAME": one}, fails: map[string]error{"name": errors.New("planted")}}, kindStop, ""},
		{"an entry that cannot be typed", plantedDir{listed: []string{"NAME"}, found: map[string]string{"NAME": one}, typed: map[string]walkKind{"NAME": kindStop}}, kindStop, ""},
		{"two entries equal to it", plantedDir{listed: []string{"NAME", "Name"}, found: map[string]string{"NAME": one, "Name": other}}, kindStop, ""},
		{"the exact one among equals", plantedDir{listed: []string{"NAME", "name", "Name"}, found: map[string]string{"name": one}}, kindFile, "name"},
		{"no entry equal to it", plantedDir{listed: []string{"other"}}, kindAbsent, "name"},
	} {
		got := row.dir.classify(t, "name")
		if got.kind != row.kind || row.kind != kindStop && got.name != row.name {
			t.Errorf("%s: %+v", row.what, got)
		}
	}
}

func TestContainmentWalkWindowsRefusesANameEndingInADotOrASpace(t *testing.T) {
	skipUnlessWindows(t)
	root := repo(t)
	docs := filepath.Join(root, "docs")
	plain := filepath.Join(docs, "kept.md")
	mustWrite(t, plain, "plain\n")
	ended := []string{"kept.md.", "kept.md "}
	for _, name := range ended {
		at := verbatim(docs + `\` + name)
		if err := os.WriteFile(at, []byte("ended\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(at) })
	}
	dotted := verbatim(root + `\docs.`)
	if err := os.Mkdir(dotted, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(dotted) })
	// The tree is what the test needs: each name is an entry of its own, and an ordinary
	// path to it opens the plain name's file.
	held := append([]string{"kept.md"}, ended...)
	slices.Sort(held)
	if got := namesIn(t, docs); !slices.Equal(got, held) {
		t.Fatalf("the entries stand apart: %q", got)
	}
	if got := namesIn(t, root); !slices.Equal(got, []string{"docs", "docs."}) {
		t.Fatalf("the directories stand apart: %q", got)
	}
	for _, name := range ended {
		wantContent(t, docs+`\`+name, "plain\n", name+": opened as the plain name")
	}
	// Two links made the same way, whose target texts differ in the final dot alone.
	mustLinkAsWritten(t, "kept.md.", filepath.Join(docs, "link"))
	plainLink := filepath.Join(docs, "plain-link")
	mustLinkAsWritten(t, "kept.md", plainLink)
	if got := locate(root, plainLink); got != plain {
		t.Errorf("the link to the plain name: the location form: %q", got)
	}
	read, err := VerifiedTargetRead(root, plainLink, "")
	if err != nil || read.Status != ReadRegular || read.Real != plain || string(read.Bytes) != "plain\n" {
		t.Errorf("the link to the plain name: the read: %+v, %v", read, err)
	}
	for _, target := range []string{docs + `\` + ended[0], docs + `\` + ended[1], root + `\docs.\kept.md`, docs + `\gone\new.`, docs + `\link`} {
		if got := locate(root, target); got != "" {
			t.Errorf("%q: the location form: %q", target, got)
		}
		if got := writeOf(t, root, target, "x"); got != unresolvableVerdict {
			t.Errorf("%q: the write: %+v", target, got)
		}
		if got := readOf(root, target); got != readUnverifiable {
			t.Errorf("%q: the read: %+v", target, got)
		}
	}
	wantContent(t, plain, "plain\n", "the plain file is unchanged")
	for _, name := range ended {
		wantContent(t, verbatim(docs+`\`+name), "ended\n", name)
	}
	if got := writeOf(t, root, plain, "written\n"); got != okVerdict {
		t.Errorf("the plain name is written: %+v", got)
	}
}

func TestContainmentWalkWindowsCreatesAnAbsentNameBesideOneInAnotherLetterCase(t *testing.T) {
	skipUnlessWindows(t)
	root := repo(t)
	apart, plain := filepath.Join(root, "apart"), filepath.Join(root, "plain")
	mustMkdir(t, apart)
	mustMkdir(t, plain)
	if out, err := exec.Command("fsutil", "file", "setCaseSensitiveInfo", apart, "enable").CombinedOutput(); err != nil {
		t.Fatalf("fsutil tells letter case apart: %v: %s", err, out)
	}
	for _, dir := range []string{apart, plain} {
		mustWrite(t, filepath.Join(dir, ".GITIGNORE"), "upper\n")
	}
	// The tree is what the test needs: the name is absent in one directory only.
	own, same := filepath.Join(apart, ".gitignore"), filepath.Join(plain, ".gitignore")
	if _, err := os.Lstat(own); !os.IsNotExist(err) {
		t.Fatalf("letter case is told apart: %v", err)
	}
	if _, err := os.Lstat(same); err != nil {
		t.Fatalf("letter case is ignored: %v", err)
	}

	if got := locate(root, own); got != own {
		t.Errorf("the name as asked: %q", got)
	}
	if got := readOf(root, own); got.Status != "absent" {
		t.Errorf("the name is absent: %+v", got)
	}
	if got := writeOf(t, root, own, "lower\n"); got != okVerdict {
		t.Errorf("the write: %+v", got)
	}
	if got := namesIn(t, apart); !slices.Equal(got, []string{".GITIGNORE", ".gitignore"}) {
		t.Errorf("a file of its own: %q", got)
	}
	wantContent(t, own, "lower\n", "its own bytes")
	wantContent(t, filepath.Join(apart, ".GITIGNORE"), "upper\n", "the other keeps its bytes")
	if got := locate(root, filepath.Join(apart, ".GitIgnore")); got != "" {
		t.Errorf("two entries equal to a third spelling: %q", got)
	}

	if got := locate(root, same); got != filepath.Join(plain, ".GITIGNORE") {
		t.Errorf("the one entry, as the folder holds it: %q", got)
	}
	if got := writeOf(t, root, same, "lower\n"); got != okVerdict {
		t.Errorf("the write: %+v", got)
	}
	if got := namesIn(t, plain); !slices.Equal(got, []string{".GITIGNORE"}) {
		t.Errorf("no second file: %q", got)
	}
	wantContent(t, filepath.Join(plain, ".GITIGNORE"), "lower\n", "the file's new bytes")
}

// The role rule on this disk: a stored .LEJI is private where the disk takes it for .leji,
// and ordinary where it does not.
func TestRoleRuleOnThisDisk(t *testing.T) {
	root := repo(t)
	held := filepath.Join(root, ".LEJI", "mounts", "other", "held.md")
	mustWrite(t, held, "held\n")
	mustSymlinkText(t, joinSep(".LEJI", "mounts", "other"), filepath.Join(root, "docs"))
	_, err := os.Lstat(filepath.Join(root, ".leji"))
	one := err == nil
	want := okVerdict
	if one {
		want = layout.TargetVerdict{Role: "mounts"}
	}
	page := filepath.Join(root, "docs", "new.md")
	if got := writeOf(t, root, page, "x"); got != want {
		t.Errorf("the write through the link: %+v", got)
	}
	if _, err := os.Lstat(page); os.IsNotExist(err) != one {
		t.Errorf("the page: %v", err)
	}
	got, err := RmGuarded(root, filepath.Join(root, ".LEJI", "mounts"), layout.MountsRel)
	if err != nil || got != want {
		t.Errorf("the clear: %+v %v", got, err)
	}
	if _, err := os.Lstat(held); (err == nil) != one {
		t.Errorf("the file below: %v", err)
	}
	// The first write cannot make the tree under another name.
	fresh := repo(t)
	if got := writeGuarded(t, fresh, filepath.Join(fresh, ".Leji", "x"), layout.DistRel, "x", WriteOptions{}); got.OK {
		t.Errorf("a first .Leji: %+v", got)
	}
	mustBeEmpty(t, fresh, "nothing is created")
}
