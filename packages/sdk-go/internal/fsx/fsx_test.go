package fsx

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

func TestConfirmingANameTheNameTableAndTheCharactersItRestsOn(t *testing.T) {
	for name, want := range map[string]string{"Note.md": "nOTE.MD", ".leji": ".LEJI", "README": "readme",
		"2026-12-15": "2026-12-15", "_": "_", ".123": ".123", "Kernel.md": "", "a;b": "", "a`b": "",
		"café.md": "", "Key.md": "", "": ""} {
		if got, ok := swappedSpelling(name); got != want || ok != (want != "") {
			t.Errorf("%q: %q, %v", name, got, ok)
		}
	}
	// Only `K`, `;` and the backtick are another code point's canonical decomposition, and
	// nothing outside ASCII folds to an ASCII non-letter: other tables fail here.
	decomposed, foldsToNonLetter := []string{}, []rune{}
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if d := norm.NFD.String(string(r)); d != string(r) && !strings.ContainsFunc(d, func(c rune) bool { return c >= 0x80 }) {
			decomposed = append(decomposed, d)
		}
		for f := unicode.SimpleFold(r); r >= 0x80 && f != r; f = unicode.SimpleFold(f) {
			if f < 0x80 && !unicode.IsLetter(f) {
				foldsToNonLetter = append(foldsToNonLetter, r)
			}
		}
	}
	slices.Sort(decomposed)
	if !slices.Equal(decomposed, []string{";", "K", "`"}) || len(foldsToNonLetter) > 0 {
		t.Errorf("decompositions %q, folds %U", decomposed, foldsToNonLetter)
	}
}

func TestConfirmingANameAFIFOAtADirectorysPathFailsTheHelpersOpenAtOnce(t *testing.T) {
	skipUnlessLinux(t)
	root := repo(t)
	fifo := filepath.Join(root, "docs")
	if err := exec.Command("mkfifo", fifo).Run(); err != nil {
		t.Fatal(err)
	}
	r := record(t, root)
	r.at(0)
	held := heldAsGiven(fifo, "Note.md", "nOTE.MD")
	r.quiet()
	if held || len(r.calls) != 1 || r.calls[0].fn != "open" || r.calls[0].path != opening(fifo) {
		t.Errorf("read the listing after the open alone: %v, %+v", held, r.calls)
	}
}

func TestUnderPathEdges(t *testing.T) {
	cases := []struct {
		rel, declared string
		want          bool
	}{
		{"docs/domain/x.md", "docs/", true},
		{"docs", "docs/", true},
		{"docsx/y.md", "docs/", false},
		{"anything", "", true},
		{"anything", ".", true},
	}
	for _, c := range cases {
		if got := UnderPath(c.rel, c.declared); got != c.want {
			t.Fatalf("UnderPath(%q,%q)=%v want %v", c.rel, c.declared, got, c.want)
		}
	}
}

func TestWalkMdFileAndDir(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "docs", "sub"), 0o755)
	os.WriteFile(filepath.Join(dir, "docs", "a.md"), []byte("# a"), 0o644)
	os.WriteFile(filepath.Join(dir, "docs", "sub", "b.md"), []byte("# b"), 0o644)
	os.WriteFile(filepath.Join(dir, "docs", "c.txt"), []byte("c"), 0o644)
	os.WriteFile(filepath.Join(dir, "leji.json"), []byte("{}"), 0o644)

	got := WalkMd(dir, "docs/", nil)
	want := []string{"docs/a.md", "docs/sub/b.md"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("walkMd dir got %v want %v", got, want)
	}
	if single := WalkMd(dir, "docs/a.md", nil); len(single) != 1 || single[0] != "docs/a.md" {
		t.Fatalf("walkMd file got %v", single)
	}
	if nonMd := WalkMd(dir, "leji.json", nil); len(nonMd) != 0 {
		t.Fatalf("walkMd on non-md file should be empty, got %v", nonMd)
	}
	if missing := WalkMd(dir, "docs/nonexistent/", nil); len(missing) != 0 {
		t.Fatalf("walkMd missing dir should be empty, got %v", missing)
	}
}

// realTempDir is a temp directory at its real path (macOS hands out /var ->
// /private/var).
func realTempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestLocationFormThePlacementSaysWhyAPathHasNoLocation(t *testing.T) {
	root := realTempDir(t)
	away := realTempDir(t)
	if err := os.MkdirAll(filepath.Join(root, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "docs", "a.md"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(away, filepath.Join(root, "out")); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		rel  string
		want Placement
	}{
		{"docs/a.md", Placement{Outcome: PlacedInside, Location: filepath.Join(root, "docs", "a.md")}},
		{"docs/gone.md", Placement{Outcome: PlacedInside, Location: filepath.Join(root, "docs", "gone.md"), Absent: true}},
		{"out/x.md", Placement{Outcome: PlacedEscapes}},
	}
	for _, c := range cases {
		abs := filepath.Join(root, filepath.FromSlash(c.rel))
		if got := PlacedUnderRoot(root, abs); got != c.want {
			t.Fatalf("%s: %+v, want %+v", c.rel, got, c.want)
		}
		if loc, ok := ResolvedUnderRoot(root, abs); ok != (c.want.Outcome == PlacedInside) || ok && loc != c.want.Location {
			t.Fatalf("%s: the location form gives %q, %v", c.rel, loc, ok)
		}
	}
}

func TestLocationFormAStepTheWalkCannotTakeIsUnsettled(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX, and not as the superuser")
	}
	root := realTempDir(t)
	shut := filepath.Join(root, "shut")
	if err := os.Mkdir(shut, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("shut", "hop.md"), filepath.Join(root, "via.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shut, 0o000); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(shut, 0o700) }()
	abs := filepath.Join(root, "via.md")
	if got := PlacedUnderRoot(root, abs); got != (Placement{Outcome: PlacedUnsettled}) {
		t.Fatalf("%+v, want unsettled", got)
	}
	if _, ok := ResolvedUnderRoot(root, abs); ok {
		t.Fatal("the location form gives one")
	}
}

func TestLocationFormWhatStandsAtAPathsOwnNameALinkThereFollowed(t *testing.T) {
	root, away := realTempDir(t), realTempDir(t)
	docs := filepath.Join(root, "docs")
	if err := os.Mkdir(docs, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(docs, "a.md"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for rel, target := range map[string]string{
		"out":             away,
		"to-file.md":      filepath.Join("docs", "a.md"),
		"to-folder.md":    "docs",
		"to-nothing.md":   filepath.Join("docs", "gone.md"),
		"to-outside.md":   filepath.Join(away, "gone.md"),
		"to-itself.md":    "to-itself.md",
		"below-a-file.md": filepath.Join("docs", "a.md", "b.md"),
	} {
		if err := os.Symlink(target, filepath.Join(root, rel)); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		rel      string
		kind     EntryKind
		location string
	}{
		{"docs/gone.md", EntryNone, ""},
		{"gone/a.md", EntryNone, ""},
		{"out/a.md", EntryNone, ""},
		{"docs/a.md", EntryFile, filepath.Join(docs, "a.md")},
		{"docs", EntryDir, docs},
		{"to-file.md", EntryFile, filepath.Join(docs, "a.md")},
		{"to-folder.md", EntryDir, docs},
		{"to-nothing.md", EntryAbsent, filepath.Join(docs, "gone.md")},
		{"to-outside.md", EntryEscapes, ""},
		{"to-itself.md", EntryUnreachable, ""},
		{"below-a-file.md", EntryUnreachable, ""},
	} {
		kind, location := EntryUnderRoot(root, filepath.Join(root, filepath.FromSlash(c.rel)))
		if kind != c.kind || location != c.location {
			t.Errorf("%s: %d at %q, want %d at %q", c.rel, kind, location, c.kind, c.location)
		}
	}
	nowhere := filepath.Join(root, "nowhere")
	if kind, _ := EntryUnderRoot(nowhere, filepath.Join(nowhere, "a.md")); kind != EntryNone {
		t.Errorf("a root that does not stand: %d", kind)
	}
}

func TestLocationFormALinkThatAFailedLookupStopsIsToldApartFromOneThatCanReachNothing(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX, and not as the superuser")
	}
	root := realTempDir(t)
	shut := filepath.Join(root, "shut")
	if err := os.Mkdir(shut, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("shut", "hop.md"), filepath.Join(root, "via.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shut, 0o000); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(shut, 0o700) }()
	if kind, _ := EntryUnderRoot(root, filepath.Join(root, "via.md")); kind != EntryUnsettled {
		t.Errorf("the link: %d, want unsettled", kind)
	}
	if kind, _ := EntryUnderRoot(root, filepath.Join(shut, "hop.md")); kind != EntryNone {
		t.Errorf("a name in the folder: %d, want none", kind)
	}
}

func TestLocationFormALoopOrAChainPastTheHopBudgetIsUnplaceable(t *testing.T) {
	root := realTempDir(t)
	link := func(target, name string) {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	link("two.md", "one.md")
	link("one.md", "two.md")
	// 256 links, one more than the walk follows, ending at a file.
	if err := os.WriteFile(filepath.Join(root, "end.md"), []byte("end\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	hop := func(i int) string { return fmt.Sprintf("l%03d.md", i) }
	for i := 0; i < 256; i++ {
		if i == 255 {
			link("end.md", hop(i))
		} else {
			link(hop(i+1), hop(i))
		}
	}
	for _, rel := range []string{"one.md", hop(0)} {
		abs := filepath.Join(root, rel)
		if got := PlacedUnderRoot(root, abs); got != (Placement{Outcome: PlacedUnplaceable}) {
			t.Fatalf("%s: %+v, want unplaceable", rel, got)
		}
		if _, ok := ResolvedUnderRoot(root, abs); ok {
			t.Fatalf("%s: the location form gives one", rel)
		}
	}
	want := Placement{Outcome: PlacedInside, Location: filepath.Join(root, "end.md")}
	if got := PlacedUnderRoot(root, filepath.Join(root, hop(1))); got != want {
		t.Fatalf("a chain of 255 links: %+v, want %+v", got, want)
	}
}

// failingReads makes one read of the disk that this package makes fail: number failing, from 1,
// of those made since made was 0.
func failingReads(t *testing.T) (made, failing *int) {
	t.Helper()
	made, failing = new(int), new(int)
	fails := func() error {
		if *made++; *made == *failing {
			return fmt.Errorf("planted")
		}
		return nil
	}
	realLstat, realStat, realReadlink, realReadDir, realOpen, realEval := lstat, stat, readlink, readDir, open, evalSymlinks
	t.Cleanup(func() {
		lstat, stat, readlink, readDir, open, evalSymlinks = realLstat, realStat, realReadlink, realReadDir, realOpen, realEval
	})
	lstat = planted(fails, realLstat)
	stat = planted(fails, realStat)
	readlink = planted(fails, realReadlink)
	readDir = planted(fails, realReadDir)
	open = planted(fails, realOpen)
	evalSymlinks = planted(fails, realEval)
	return made, failing
}

func planted[T any](fails func() error, read func(string) (T, error)) func(string) (T, error) {
	return func(p string) (T, error) {
		if err := fails(); err != nil {
			var none T
			return none, err
		}
		return read(p)
	}
}

// A path with no place to judge is told apart from an ordinary one, and is private for no
// reader that asks PrivatePaths.
func TestPrivatePlaceAPathWithNoPlaceIsToldApartFromAnOrdinaryOne(t *testing.T) {
	dir := t.TempDir()
	at := filepath.Join(dir, "leji.json")
	for _, c := range []struct {
		target          string
		private, placed bool
	}{
		{"config/leji.json", false, true},
		{".leji/work/leji.json", true, true},
		{"leji.json", false, false},
		{filepath.Join(t.TempDir(), "leji.json"), false, false},
	} {
		_ = os.Remove(at)
		if err := os.Symlink(filepath.FromSlash(c.target), at); err != nil {
			t.Fatal(err)
		}
		if private, placed := PrivatePlace(dir, "leji.json"); private != c.private || placed != c.placed {
			t.Errorf("%s: private %v, placed %v", c.target, private, placed)
		}
		if got := PrivatePaths(dir)("leji.json"); got != c.private {
			t.Errorf("%s: PrivatePaths %v", c.target, got)
		}
	}
}

func TestPrivatePlaceNoOneReadThatFailsMakesAPrivatePlaceAnOrdinaryOne(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, ".leji", "work"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".leji", "work", "leji.json"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for at, target := range map[string]string{
		"direct.json":   ".leji/work/leji.json",
		"absolute.json": filepath.Join(dir, ".leji", "work", "leji.json"),
		"shared":        ".leji/work",
		"folder.json":   "shared/leji.json",
		"chain.json":    "direct.json",
	} {
		if err := os.Symlink(filepath.FromSlash(target), filepath.Join(dir, at)); err != nil {
			t.Fatal(err)
		}
	}
	made, failing := failingReads(t)
	for _, rel := range []string{"direct.json", "absolute.json", "folder.json", "chain.json"} {
		*made, *failing = 0, 0
		if private, placed := PrivatePlace(dir, rel); !private || !placed {
			t.Fatalf("%s: private %v, placed %v", rel, private, placed)
		}
		reads := *made
		if reads < 10 {
			t.Fatalf("%s: %d reads", rel, reads)
		}
		for nth := 1; nth <= reads; nth++ {
			*made, *failing = 0, nth
			if private, placed := PrivatePlace(dir, rel); !private && placed {
				t.Errorf("%s, read %d of %d fails: an ordinary place", rel, nth, reads)
			}
		}
	}
}
