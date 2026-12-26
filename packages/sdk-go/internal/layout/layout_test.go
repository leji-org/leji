package layout

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The role rule under another name for the private tree: which entry a name is, and what
// every guard answers for it. The disk's answers are planted, so each case is decided the
// same way on every host. Mirrors packages/sdk/test/layout.test.ts; the case that asks the
// host's own disk through the guarded write is in internal/fsx, which this package cannot
// import.

// unread is an entry whose numbers cannot be read, as os.Lstat gives one on Windows for an
// entry it cannot open: os.SameFile answers false for it, itself included.
type unread struct{}

func (unread) Name() string       { return "unread" }
func (unread) Size() int64        { return 0 }
func (unread) Mode() fs.FileMode  { return 0 }
func (unread) ModTime() time.Time { return time.Time{} }
func (unread) IsDir() bool        { return false }
func (unread) Sys() any           { return nil }

// answer is what a lookup of one name gives: an entry, or the error it fails with.
type answer struct {
	info fs.FileInfo
	err  error
}

// entries are two entries of the disk that are not one.
func entries(t *testing.T) (one, other answer) {
	t.Helper()
	dir := t.TempDir()
	var infos []answer
	for _, name := range []string{"one", "other"} {
		at := filepath.Join(dir, name)
		if err := os.Mkdir(at, 0o755); err != nil {
			t.Fatal(err)
		}
		info, err := os.Lstat(at)
		if err != nil {
			t.Fatal(err)
		}
		infos = append(infos, answer{info: info})
	}
	return infos[0], infos[1]
}

type verdicts struct {
	own, plain TargetVerdict
	served     bool
	role       string
}

// judged is the three guards' answers for rel under a planted root, each name of the root
// answered from held and absent when it is not there.
func judged(t *testing.T, held map[string]answer, rel ...string) verdicts {
	t.Helper()
	root := filepath.Join(t.TempDir(), "repo")
	real := lstat
	defer func() { lstat = real }()
	lstat = func(asked string) (fs.FileInfo, error) {
		name, err := filepath.Rel(root, asked)
		if err != nil {
			t.Fatal(err)
		}
		if a, ok := held[name]; ok {
			return a.info, a.err
		}
		return nil, &fs.PathError{Op: "lstat", Path: asked, Err: fs.ErrNotExist}
	}
	at := filepath.Join(append([]string{root}, rel...)...)
	return verdicts{WritableTarget(root, at, DistRel), WritableTarget(root, at, ""), ServablePath(root, at), LejiRole(root, at)}
}

func wantPrivate(t *testing.T, got verdicts, role, what string) {
	t.Helper()
	refused := TargetVerdict{Role: role}
	if want := (verdicts{refused, refused, false, role}); got != want {
		t.Errorf("%s: %+v, want %+v", what, got, want)
	}
}

func wantOrdinary(t *testing.T, got verdicts, what string) {
	t.Helper()
	allowed := TargetVerdict{OK: true}
	if got.own != allowed || got.plain != allowed || !got.served {
		t.Errorf("%s: %+v, want a folder of its own", what, got)
	}
}

func TestRoleRuleANameThatIsTheSameEntryAsLejiIsThePrivateTree(t *testing.T) {
	one, _ := entries(t)
	for _, row := range []struct {
		rel  []string
		role string
	}{
		{[]string{".LEJI"}, ""},
		{[]string{".LEJI", "dist"}, "dist"},
		{[]string{".LEJI", "dist", "index.html"}, "dist"},
		{[]string{".LEJI", "viewer", "index.html"}, "viewer"},
		{[]string{".LEJI", "mounts", "other", "a.md"}, "mounts"},
	} {
		got := judged(t, map[string]answer{".leji": one, ".LEJI": one}, row.rel...)
		wantPrivate(t, got, row.role, filepath.Join(row.rel...))
	}
	// The disk decides, not the letters.
	wantPrivate(t, judged(t, map[string]answer{".leji": one, "other": one}, "other", "work", "x"), "work", "any other name")
}

func TestRoleRuleANameThatIsAnotherEntryIsAFolderOfItsOwn(t *testing.T) {
	one, other := entries(t)
	for _, row := range []struct {
		what string
		held map[string]answer
	}{
		{"another entry", map[string]answer{".leji": one, ".LEJI": other}},
		{".leji absent", map[string]answer{".LEJI": one}},
		{"the name absent", map[string]answer{".leji": one}},
	} {
		wantOrdinary(t, judged(t, row.held, ".LEJI", "dist", "x"), row.what)
	}
}

func TestRoleRuleALookupThatFailsOtherwiseIsThePrivateTree(t *testing.T) {
	one, _ := entries(t)
	failed := answer{err: errors.New("planted")}
	for _, row := range []struct {
		what string
		held map[string]answer
	}{
		{".leji fails", map[string]answer{".leji": failed, ".LEJI": one}},
		{"the name fails", map[string]answer{".leji": one, ".LEJI": failed}},
		{".leji fails, the name absent", map[string]answer{".leji": failed}},
		{"the name fails, .leji absent", map[string]answer{".LEJI": failed}},
		{"the numbers of .leji cannot be read", map[string]answer{".leji": {info: unread{}}, ".LEJI": one}},
		{"the numbers of the name cannot be read", map[string]answer{".leji": one, ".LEJI": {info: unread{}}}},
	} {
		wantPrivate(t, judged(t, row.held, ".LEJI", "dist", "x"), "dist", row.what)
	}
}

// ignorableRanges is Unicode's Default_Ignorable_Code_Point as its ranges, the same rows in
// the three SDKs.
var ignorableRanges = [][2]rune{
	{0xad, 0xad},
	{0x34f, 0x34f},
	{0x61c, 0x61c},
	{0x115f, 0x1160},
	{0x17b4, 0x17b5},
	{0x180b, 0x180f},
	{0x200b, 0x200f},
	{0x202a, 0x202e},
	{0x2060, 0x206f},
	{0x3164, 0x3164},
	{0xfe00, 0xfe0f},
	{0xfeff, 0xfeff},
	{0xffa0, 0xffa0},
	{0xfff0, 0xfff8},
	{0x1bca0, 0x1bca3},
	{0x1d173, 0x1d17a},
	{0xe0000, 0xe0fff},
}

func TestRoleRuleWhereNeitherStandsTheNameDecides(t *testing.T) {
	private := []string{".LEJI", ".Leji", ".lejI"}
	ordinary := []string{"leji", ".lejis", ".lej", ".lej\u0130", ".lej\u0131", "docs"}
	all := ""
	// Each range by its ends and its middle, and by the characters on either side of it.
	for _, span := range ignorableRanges {
		for _, r := range []rune{span[0], (span[0] + span[1]) / 2, span[1]} {
			private = append(private, ".le"+string(r)+"ji")
			all += string(r)
		}
		for _, r := range []rune{span[0] - 1, span[1] + 1} {
			ordinary = append(ordinary, ".le"+string(r)+"ji")
		}
	}
	for _, c := range []string{"\u200b", "\u00ad", "\ufe0f"} {
		if !strings.Contains(all, c) {
			t.Fatalf("%+q is in the planted list", c)
		}
	}
	for _, name := range append(private, all+".LEJI") {
		wantPrivate(t, judged(t, nil, name, "dist", "x"), "dist", name)
	}
	for _, name := range ordinary {
		wantOrdinary(t, judged(t, nil, name, "dist", "x"), name)
	}
}

func TestRoleRuleTheExactNameKeepsItsRolesAndOnlyTheFirstNameIsAsked(t *testing.T) {
	one, _ := entries(t)
	held := map[string]answer{".leji": one, ".LEJI": one}
	want := verdicts{TargetVerdict{OK: true}, TargetVerdict{Role: "dist"}, false, "dist"}
	if got := judged(t, held, ".leji", "dist", "x"); got != want {
		t.Errorf("its own role: %+v", got)
	}
	if !judged(t, held, ".leji", "viewer", "x").served {
		t.Error("the viewer is served")
	}
	if got := judged(t, held, ".leji", "DIST").own; got != (TargetVerdict{Role: "DIST"}) {
		t.Errorf("a role is compared exactly: %+v", got)
	}
	wantOrdinary(t, judged(t, held, "docs", ".LEJI", "dist"), "a folder further down")
	if got := judged(t, held, "..", ".LEJI").own; got != (TargetVerdict{OutsideRoot: true}) {
		t.Errorf("outside the root: %+v", got)
	}
}
