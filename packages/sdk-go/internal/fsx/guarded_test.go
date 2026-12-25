package fsx

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
)

// The write boundary at its own level: the strict within-root primitive, the rule
// GuardedWrite applies through every convenience, and the verified read that decides
// what is standing at a target before anything acts on it. The canary suite pins the
// same rule through the commands; these pin the mechanism, so a port has a per-case
// oracle rather than an end-to-end one. Mirrors the reference's test/fsx.test.ts.

// repo is a temp repository root, resolved (macOS hands out /var -> /private/var).
func repo(t *testing.T) string {
	t.Helper()
	real, ok := ResolvedPath(t.TempDir())
	if !ok {
		t.Fatal("the scratch directory must resolve")
	}
	return real
}

// outside is a destination outside any repository, for the escape cases.
func outside(t *testing.T) string {
	t.Helper()
	return repo(t)
}

func mustWrite(t *testing.T, abs, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func mustSymlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func mustBeEmpty(t *testing.T, dir, why string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("%s: %v", why, entries)
	}
}

// writeGuarded is WriteFileGuarded with the error channel asserted away, since these
// cases are about verdicts.
func writeGuarded(t *testing.T, root, target, role, body string, opts WriteOptions) layout.TargetVerdict {
	t.Helper()
	verdict, err := WriteFileGuarded(root, target, role, []byte(body), opts)
	if err != nil {
		t.Fatalf("WriteFileGuarded(%s): %v", target, err)
	}
	return verdict
}

// listing is every entry under dir, recursively and sorted: what shows that nothing
// changed there. WalkDir does not follow links, so a link out is listed, never walked.
func listing(t *testing.T, dir string) []string {
	t.Helper()
	out := []string{}
	err := filepath.WalkDir(dir, func(p string, _ fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p != dir {
			out = append(out, strings.TrimPrefix(p, dir+string(filepath.Separator)))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(out)
	return out
}

// spelled is rel under root by concatenation, so a ".." or a run of separators in it
// reaches the resolver as spelled: filepath.Join would clean both away.
func spelled(root, rel string) string {
	return root + string(filepath.Separator) + rel
}

// resolvedAt is the resolution the cases assert on, nil when it is refused.
func resolvedAt(abs string) *string {
	if real, ok := resolvedPath(asGiven, abs, nil, 0); ok {
		return &real
	}
	return nil
}

// childRequest and childAnswer cross the process boundary of resolveInChild: one
// answer per path, the resolution (nil when refused), containment, and the verified
// read of the same spelling.
type childRequest struct {
	Root  string   `json:"root"`
	Paths []string `json:"paths"`
}

type childRead struct {
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
	Err    string `json:"err,omitempty"`
}

type childAnswer struct {
	Resolved *string   `json:"resolved"`
	Within   bool      `json:"within"`
	Read     childRead `json:"read"`
}

const (
	childDeadline = 30 * time.Second
	childEnv      = "LEJI_FSX_CHILD"
	childMarker   = "leji-fsx-child: "
)

// resolveInChild resolves each of rels under root in a child process killed at a
// deadline. A resolution whose end rests on the resolver's own rules (the hop budget,
// the re-entry set) never yields, so a resolution that never returns would hang the
// run instead of failing it. The deadline turns that into a red test. The child is
// this test binary, running TestResolveInChildHelper alone.
func resolveInChild(t *testing.T, root string, rels []string) []childAnswer {
	t.Helper()
	request := childRequest{Root: root}
	for _, rel := range rels {
		request.Paths = append(request.Paths, spelled(root, rel))
	}
	encoded, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), childDeadline)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestResolveInChildHelper$")
	cmd.Env = append(os.Environ(), childEnv+"="+string(encoded))
	out, err := cmd.Output()
	if ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("the child was killed at the %v deadline: a resolution never returned", childDeadline)
	}
	if err != nil {
		t.Fatalf("the child failed: %v\n%s", err, out)
	}
	answers := []childAnswer{}
	for _, line := range strings.Split(string(out), "\n") {
		if body, ok := strings.CutPrefix(line, childMarker); ok {
			var a childAnswer
			if err := json.Unmarshal([]byte(body), &a); err != nil {
				t.Fatalf("the child's answer %q: %v", body, err)
			}
			answers = append(answers, a)
		}
	}
	if len(answers) != len(rels) {
		t.Fatalf("the child answered %d of %d paths:\n%s", len(answers), len(rels), out)
	}
	return answers
}

// TestResolveInChildHelper is the child resolveInChild runs; outside it, it skips.
func TestResolveInChildHelper(t *testing.T) {
	encoded := os.Getenv(childEnv)
	if encoded == "" {
		t.Skip("runs only as the child of resolveInChild")
	}
	var request childRequest
	if err := json.Unmarshal([]byte(encoded), &request); err != nil {
		t.Fatal(err)
	}
	for _, abs := range request.Paths {
		answer := childAnswer{Resolved: resolvedAt(abs), Within: ResolvedWithinRoot(request.Root, abs)}
		if read, err := VerifiedTargetRead(request.Root, abs, ""); err != nil {
			answer.Read = childRead{Err: err.Error()}
		} else {
			answer.Read = childRead{Status: string(read.Status), Reason: string(read.Reason)}
		}
		line, err := json.Marshal(answer)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Println(childMarker + string(line))
	}
}

// --- the strict within-root primitive ----------------------------------------

func TestResolvedWithinRootExistingAbsentDanglingEscapingCaseVariant(t *testing.T) {
	root := repo(t)
	mustWrite(t, filepath.Join(root, "file.md"), "x\n")
	if !ResolvedWithinRoot(root, filepath.Join(root, "file.md")) {
		t.Fatal("an existing file inside root is contained")
	}
	if !ResolvedWithinRoot(root, filepath.Join(root, "not-yet", "file.md")) {
		t.Fatal("a not-yet-created target is contained")
	}

	away := outside(t)
	mustSymlink(t, filepath.Join(away, "gone.md"), filepath.Join(root, "dangling.md"))
	if ResolvedWithinRoot(root, filepath.Join(root, "dangling.md")) {
		t.Fatal("a dangling link out of root is not contained")
	}

	mustWrite(t, filepath.Join(away, "real.md"), "x\n")
	mustSymlink(t, filepath.Join(away, "real.md"), filepath.Join(root, "escape.md"))
	if ResolvedWithinRoot(root, filepath.Join(root, "escape.md")) {
		t.Fatal("a link resolving out of root is not contained")
	}

	if err := os.Mkdir(filepath.Join(root, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	mustSymlink(t, away, filepath.Join(root, "dir", "up"))
	if ResolvedWithinRoot(root, filepath.Join(root, "dir", "up", "new.md")) {
		t.Fatal("a symlinked ancestor is not contained")
	}

	// A `.LEJI/` spelling on a case-insensitive filesystem resolves to the directory
	// the filesystem actually holds, which is what the `.leji/` rule then judges.
	if err := os.MkdirAll(layout.Abs(root, layout.DistRel), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, ".LEJI")); err == nil {
		verdict := writeGuarded(t, root, filepath.Join(root, ".LEJI", "dist", "x.html"), "", "x", WriteOptions{})
		if verdict.OK || verdict.Role != "dist" {
			t.Fatalf("a .LEJI/ spelling is judged as the .leji/ role it opens, got %+v", verdict)
		}
	}
}

func TestResolvedWithinRootFailsClosedOnAnUnresolvablePath(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("running as root: a 0o000 directory is still traversable")
	}
	root := repo(t)
	closed := filepath.Join(root, "closed")
	mustWrite(t, filepath.Join(closed, "target.md"), "x\n")
	if err := os.Chmod(closed, 0o000); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(closed, 0o700) }()
	if _, err := os.Stat(filepath.Join(closed, "target.md")); err == nil {
		t.Skip("this platform allows traversal of a 0o000 directory")
	}
	if ResolvedWithinRoot(root, filepath.Join(closed, "target.md")) {
		t.Fatal("unresolvable fails closed")
	}
	verdict := writeGuarded(t, root, filepath.Join(closed, "target.md"), "", "x", WriteOptions{})
	if verdict.OK || !verdict.Unresolvable {
		t.Fatalf("the chokepoint refuses it as unresolvable, got %+v", verdict)
	}
}

// A link whose target is missing is followed by hand, to where a write would land, and
// EvalSymlinks reports such a chain absent before it can see a loop in it. These are
// the shapes that would never settle that way: the resolver refuses them by its own
// rule, in the child, while the write side keeps following a dangling link to a
// genuinely absent target.
func TestResolvedWithinRootRefusesADanglingLinkThatLeadsBackToItself(t *testing.T) {
	root := repo(t)
	mustSymlink(t, "missing/../a.md", filepath.Join(root, "a.md"))
	mustSymlink(t, "missing/../x", filepath.Join(root, "x"))
	mustSymlink(t, "missing/../q.md", filepath.Join(root, "p.md"))
	mustSymlink(t, "missing/../p.md", filepath.Join(root, "q.md"))
	mustSymlink(t, "missing/../g/y", filepath.Join(root, "g"))
	answers := resolveInChild(t, root, []string{"a.md", filepath.Join("x", "a.md"), "x", "p.md", "q.md", "g"})
	if answers[0].Resolved != nil {
		t.Fatalf("a final component that cleans back to itself is refused, got %q", *answers[0].Resolved)
	}
	for i, what := range []string{
		"a final component that cleans back to itself",
		"a path under a self-linked directory",
		"the self-linked directory itself",
		"a two-link dangling cycle",
		"a two-link dangling cycle entered from its other end",
		"a target that grows a component per hop",
	} {
		if answers[i].Within {
			t.Fatalf("%s is not contained", what)
		}
	}

	mustSymlink(t, "missing.md", filepath.Join(root, "d.md"))
	if real, ok := resolvedPath(asGiven, filepath.Join(root, "d.md"), nil, 0); !ok || real != filepath.Join(root, "missing.md") {
		t.Fatalf("a dangling link to an absent target resolves to the target, got %q, %v", real, ok)
	}
	if !ResolvedWithinRoot(root, filepath.Join(root, "d.md")) {
		t.Fatal("a dangling link to an absent contained target is contained")
	}
	mustSymlink(t, "absent-dir", filepath.Join(root, "dir"))
	if real, ok := resolvedPath(asGiven, filepath.Join(root, "dir", "f.md"), nil, 0); !ok || real != filepath.Join(root, "absent-dir", "f.md") {
		t.Fatalf("a path under a dangling directory link resolves under its target, got %q, %v", real, ok)
	}
	if !ResolvedWithinRoot(root, filepath.Join(root, "dir", "f.md")) {
		t.Fatal("a path under a dangling directory link to an absent contained target is contained")
	}

	mustSymlink(t, "l", filepath.Join(root, "l"))
	if ResolvedWithinRoot(root, filepath.Join(root, "l")) {
		t.Fatal("a plain loop, refused natively, is not contained")
	}
}

// The loop rule compares the exact spelling each entry is given, seeded with the entry
// as given, never cleaned. EvalSymlinks reads `..` after the symlinked prefix
// (`alias/..` is `sub`), and so does the hand-follow: a link's target is appended to
// the spelling that reached it, so `alias/../a.md` is `sub/a.md` to both. Through
// `missing/../a.md` that is the kernel's self-loop via `sub/missing`, refused; through
// `../a.md` it is the root's `a.md`.
func TestResolvedPathKeepsTheEntrySpellingAsTheSeed(t *testing.T) {
	shape := func(target string) string {
		root := repo(t)
		if err := os.MkdirAll(filepath.Join(root, "sub", "dir"), 0o755); err != nil {
			t.Fatal(err)
		}
		mustSymlink(t, "sub/dir", filepath.Join(root, "alias"))
		mustSymlink(t, target, filepath.Join(root, "sub", "a.md"))
		return root
	}
	// Joined by hand: filepath.Join would clean the `..` away before the resolver saw it.
	sep := string(os.PathSeparator)
	rel := "alias" + sep + ".." + sep + "a.md"

	loop := shape("missing/../a.md")
	mustWrite(t, filepath.Join(loop, "a.md"), "x\n")
	if a := resolveInChild(t, loop, []string{rel})[0]; a.Resolved != nil || a.Within {
		t.Errorf("the self-loop the kernel reaches is refused with a.md present, got %+v", a)
	}
	if err := os.Remove(filepath.Join(loop, "a.md")); err != nil {
		t.Fatal(err)
	}
	if a := resolveInChild(t, loop, []string{rel})[0]; a.Resolved != nil || a.Within {
		t.Errorf("and with a.md absent, got %+v", a)
	}

	up := shape("../a.md")
	entry := spelled(up, rel)
	want := filepath.Join(up, "a.md")
	mustWrite(t, want, "x\n")
	if real, ok := resolvedPath(asGiven, entry, nil, 0); !ok || real != want {
		t.Errorf("the existing target the kernel reaches, got %q, %v", real, ok)
	}
	if !ResolvedWithinRoot(up, entry) {
		t.Error("the existing target the kernel reaches is contained")
	}
	if err := os.Remove(want); err != nil {
		t.Fatal(err)
	}
	if real, ok := resolvedPath(asGiven, entry, nil, 0); !ok || real != want {
		t.Errorf("a genuinely absent target, through its ancestor, got %q, %v", real, ok)
	}
	if !ResolvedWithinRoot(up, entry) {
		t.Error("a genuinely absent target, through its ancestor, is contained")
	}
}

// Every link in the `missing/../` form, so each native resolution stops at the missing
// component after one link: the count that refuses is the resolver's.
func TestResolvedPathHandFollowedChainBoundary(t *testing.T) {
	chain := func(links int) string {
		root := repo(t)
		mustWrite(t, filepath.Join(root, "end.md"), "x\n")
		for i := 1; i <= links; i++ {
			target := "missing/../c" + strconv.Itoa(i+1)
			if i == links {
				target = "missing/../end.md"
			}
			mustSymlink(t, target, filepath.Join(root, "c"+strconv.Itoa(i)))
		}
		return root
	}
	within := chain(255)
	if real, ok := resolvedPath(asGiven, filepath.Join(within, "c1"), nil, 0); !ok || real != filepath.Join(within, "end.md") {
		t.Fatalf("255 links followed by hand resolve, got %q, %v", real, ok)
	}
	if !ResolvedWithinRoot(within, filepath.Join(within, "c1")) {
		t.Fatal("255 links followed by hand are contained")
	}
	over := chain(256)
	if real, ok := resolvedPath(asGiven, filepath.Join(over, "c1"), nil, 0); ok {
		t.Fatalf("one link more is refused, got %q", real)
	}
	if ResolvedWithinRoot(over, filepath.Join(over, "c1")) {
		t.Fatal("one link more is not contained")
	}
}

// wantResolved reports, and carries on past, a resolution other than want; an empty
// want is a refusal. The cases below check one row per call, so a single run names
// every row that differs.
func wantResolved(t *testing.T, abs, want, what string) {
	t.Helper()
	got := resolvedAt(abs)
	switch {
	case want == "" && got != nil:
		t.Errorf("%s: want refused, got %q", what, *got)
	case want != "" && got == nil:
		t.Errorf("%s: want %q, got refused", what, want)
	case want != "" && *got != want:
		t.Errorf("%s: want %q, got %q", what, want, *got)
	}
}

func wantWithin(t *testing.T, root, abs string, want bool, what string) {
	t.Helper()
	if got := ResolvedWithinRoot(root, abs); got != want {
		t.Errorf("%s: contained %v, want %v", what, got, want)
	}
}

func wantContent(t *testing.T, abs, want, what string) {
	t.Helper()
	if got, err := os.ReadFile(abs); err != nil || string(got) != want {
		t.Errorf("%s: want %q at %s, got %q, %v", what, want, abs, got, err)
	}
}

// followingWrites are the guarded writes that follow a link to where it points, each
// reduced to its verdict.
var followingWrites = []struct {
	name  string
	write func(root, target string) (layout.TargetVerdict, error)
}{
	{"the plain write", func(root, target string) (layout.TargetVerdict, error) {
		return WriteFileGuarded(root, target, "", []byte("x"), WriteOptions{})
	}},
	{"the open write", func(root, target string) (layout.TargetVerdict, error) {
		opened, err := OpenWriteGuarded(root, target, "", 0)
		if opened.File != nil {
			_ = opened.File.Close()
		}
		return opened.Verdict, err
	}},
	{"the atomic write", func(root, target string) (layout.TargetVerdict, error) {
		return WriteFileAtomicGuarded(root, target, "", []byte("x"))
	}},
}

// wantRefusedOutside reports a write that was not refused as outside the repository,
// or that changed anything under away.
func wantRefusedOutside(t *testing.T, root, target, away string, write func(root, target string) (layout.TargetVerdict, error), what string) {
	t.Helper()
	before := listing(t, away)
	verdict, err := write(root, target)
	if err != nil || verdict.OK || !verdict.OutsideRoot {
		t.Errorf("%s: want refused as outside the repository, got %+v, %v", what, verdict, err)
	}
	if after := listing(t, away); !slices.Equal(after, before) {
		t.Errorf("%s: outside changed from %v to %v", what, before, after)
	}
}

// aliasRepo is a root whose `docs/domain/alias` links to a directory outside the
// repository, whose entries link onward, relatively and absolutely, out and back in,
// some through a further link in their own target text.
func aliasRepo(t *testing.T) (root, away string) {
	t.Helper()
	root, away = repo(t), outside(t)
	domain := filepath.Join(root, "docs", "domain")
	d := filepath.Join(away, "d")
	for _, dir := range []string{filepath.Join(domain, "deep"), filepath.Join(root, "inside", "dir"), d} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	home, err := filepath.Rel(d, filepath.Join(domain, "x.md"))
	if err != nil {
		t.Fatal(err)
	}
	sep := string(filepath.Separator)
	mustSymlink(t, d, filepath.Join(domain, "alias"))
	mustSymlink(t, "../absent.md", filepath.Join(d, "end"))
	mustSymlink(t, filepath.Join(domain, "missing.md"), filepath.Join(d, "back"))
	mustSymlink(t, home, filepath.Join(d, "home"))
	mustSymlink(t, "../x", filepath.Join(d, "sub"))
	mustSymlink(t, "../sub/../missing.md", filepath.Join(d, "end2"))
	mustSymlink(t, "../bridge/../x.md", filepath.Join(d, "end3"))
	mustSymlink(t, "../bridge/../nodir", filepath.Join(d, "sub3"))
	mustSymlink(t, filepath.Join(root, "inside", "dir"), filepath.Join(away, "sub"))
	mustSymlink(t, filepath.Join(domain, "deep"), filepath.Join(away, "bridge"))
	mustSymlink(t, filepath.Join(root, "inside", "dir"), filepath.Join(away, "sub2"))
	mustSymlink(t, away+sep+"sub2"+sep+".."+sep+"m.md", filepath.Join(domain, "abs"))
	return root, away
}

// The kernel reads a link's target from the directory the link really stands in,
// never the one it was spelled through. Through an alias to a directory outside the
// repository, `../absent.md` is outside too: the escape, never a missing file. The
// root-less resolver still follows the alias out; the within-root primitive stops at
// it, so every path through it is the escape, wherever its links lead back.
func TestResolvedPathReadsARelativeTargetFromTheLinksRealParent(t *testing.T) {
	root, away := aliasRepo(t)
	domain := filepath.Join(root, "docs", "domain")
	alias := func(rel ...string) string { return filepath.Join(append([]string{domain, "alias"}, rel...)...) }
	end, home, sub := filepath.Join(away, "absent.md"), filepath.Join(domain, "x.md"), filepath.Join(away, "x", "f.md")
	if windows {
		// Windows reads a relative target by text, from the link's path as reached: through
		// the alias, from the alias's own spelling.
		asReached := func(link string, rest ...string) string {
			text, err := os.Readlink(filepath.Join(away, "d", link))
			if err != nil {
				t.Fatal(err)
			}
			return alias(append([]string{text}, rest...)...)
		}
		end, home, sub = asReached("end"), asReached("home"), asReached("sub", "f.md")
	}
	wantResolved(t, alias("end"), end, "alias/end, where the kernel reads the target")
	wantWithin(t, root, alias("end"), false, "alias/end, the escape, never a missing file")
	wantResolved(t, alias("back"), filepath.Join(domain, "missing.md"), "alias/back, an absolute target inside")
	wantWithin(t, root, alias("back"), false, "alias/back, reached only by passing outside: the escape")
	wantResolved(t, alias("home"), home, "alias/home, a target back inside, where the link points")
	wantWithin(t, root, alias("home"), false, "alias/home, reached only by passing outside: the escape")
	wantResolved(t, alias("sub", "f.md"), sub, "alias/sub/f.md, under a dangling link in the alias")
	wantWithin(t, root, alias("sub", "f.md"), false, "alias/sub/f.md")

	for _, w := range followingWrites {
		fresh, freshAway := aliasRepo(t)
		wantRefusedOutside(t, fresh, filepath.Join(fresh, "docs", "domain", "alias", "end"), freshAway, w.write, "alias/end, "+w.name)
	}

	home, homeAway := aliasRepo(t)
	homeDomain := filepath.Join(home, "docs", "domain")
	wantRefusedOutside(t, home, filepath.Join(homeDomain, "alias", "home"), homeAway, followingWrites[0].write, "alias/home, the plain write")
	if _, err := os.Lstat(filepath.Join(homeDomain, "x.md")); err == nil {
		t.Error("alias/home: nothing lands where the link points")
	}
}

// Nothing in a target text is collapsed ahead of resolution: a `..` after a link in it
// is read past that link, as the kernel reads it, wherever that lands. The root-less
// resolver shows where; the within-root primitive refuses each one, since each passes
// outside the repository before it comes back.
func TestResolvedPathNeverCollapsesATargetTextAheadOfResolution(t *testing.T) {
	root, _ := aliasRepo(t)
	domain := filepath.Join(root, "docs", "domain")
	alias := func(rel ...string) string { return filepath.Join(append([]string{domain, "alias"}, rel...)...) }
	wantResolved(t, alias("end2"), filepath.Join(root, "inside", "missing.md"), "end2, back inside through a link")
	wantWithin(t, root, alias("end2"), false, "end2")
	wantResolved(t, alias("end3"), filepath.Join(domain, "x.md"), "end3, back inside through a link to a sibling")
	wantWithin(t, root, alias("end3"), false, "end3")
	wantResolved(t, alias("sub3", "f.md"), filepath.Join(domain, "nodir", "f.md"), "sub3/f.md, an intermediate link whose text crosses a link")
	wantWithin(t, root, alias("sub3", "f.md"), false, "sub3/f.md")
	wantResolved(t, filepath.Join(domain, "abs"), filepath.Join(root, "inside", "m.md"), "abs, an absolute target that crosses a link back in")
	wantWithin(t, root, filepath.Join(domain, "abs"), false, "abs, its target is spelled outside the root")

	fresh, freshAway := aliasRepo(t)
	wantRefusedOutside(t, fresh, filepath.Join(fresh, "docs", "domain", "abs"), freshAway, followingWrites[0].write, "abs, the plain write")
	if _, err := os.Lstat(filepath.Join(fresh, "inside", "m.md")); err == nil {
		t.Error("abs: nothing lands there")
	}
}

// slashRepo is a root holding the entries the trailing-separator cases spell: dangling
// links out of the repository, absolute and relative, one to a contained name and one
// back to itself, and a regular file.
func slashRepo(t *testing.T) (root, away string) {
	t.Helper()
	root, away = repo(t), outside(t)
	relative, err := filepath.Rel(root, filepath.Join(away, "none.md"))
	if err != nil {
		t.Fatal(err)
	}
	mustSymlink(t, filepath.Join(away, "none.md"), filepath.Join(root, "dl"))
	mustSymlink(t, relative, filepath.Join(root, "dlr"))
	mustSymlink(t, filepath.Join(root, "none.md"), filepath.Join(root, "dli"))
	mustSymlink(t, "missing/../sd.md", filepath.Join(root, "sd.md"))
	mustWrite(t, filepath.Join(root, "file"), "x\n")
	return root, away
}

// os.Lstat of `dl/` follows the link `dl`, so a resolver that asked it would see
// nothing standing and rebuild the link's own name, and a write there would follow the
// link out of the repository. The resolver reads the final link off the bare spelling.
func TestResolvedPathATrailingSeparatorDoesNotHideADanglingFinalLink(t *testing.T) {
	if windows {
		t.Skip("on Windows a dangling final link spelled with a trailing separator is refused, not rebuilt")
	}
	for _, rel := range []string{"dl/", "dl//", "dlr/"} {
		root, away := slashRepo(t)
		wantResolved(t, spelled(root, rel), filepath.Join(away, "none.md"), rel+", the link's target")
		wantWithin(t, root, spelled(root, rel), false, rel+", outside the repository")
		for _, w := range followingWrites {
			fresh, freshAway := slashRepo(t)
			wantRefusedOutside(t, fresh, spelled(fresh, rel), freshAway, w.write, rel+", "+w.name)
		}
	}

	root, _ := slashRepo(t)
	wantResolved(t, spelled(root, "dli/"), filepath.Join(root, "none.md"), "dli/, a dangling link to a contained name")
	if a := resolveInChild(t, root, []string{"sd.md/"})[0]; a.Resolved != nil || a.Within {
		t.Errorf("sd.md/, a link back to itself: want refused and not contained, got %+v", a)
	}
	wantResolved(t, spelled(root, "new/"), filepath.Join(root, "new"), "new/, nothing standing: a target not yet made")
	wantWithin(t, root, spelled(root, "new/"), true, "new/")

	fresh, _ := slashRepo(t)
	if verdict, err := WriteFileGuarded(fresh, spelled(fresh, "dli/"), "", []byte("y"), WriteOptions{}); err != nil || !verdict.OK {
		t.Errorf("dli/, the plain write: want allowed, got %+v, %v", verdict, err)
	}
	wantContent(t, filepath.Join(fresh, "none.md"), "y", "dli/, the plain write lands where it points")
}

// What stands at a target is read at the spelling the resolver reads, so a standing
// link is standing under every spelling of it: the exclusive create never writes
// through it, and the verified read gives it the verdict of its plain spelling.
func TestAStandingEntryBehindATrailingSeparatorIsAStandingEntry(t *testing.T) {
	for _, rel := range []string{"dli/", "dl/", "sd.md/", "file/"} {
		root, away := slashRepo(t)
		before := listing(t, root)
		verdict, err := WriteFileGuarded(root, spelled(root, rel), "", []byte("y"), WriteOptions{Exclusive: true})
		if err != nil || verdict.OK || !verdict.Exists {
			t.Errorf("%s, the exclusive create: want refused as existing, got %+v, %v", rel, verdict, err)
		}
		if after := listing(t, root); !slices.Equal(after, before) {
			t.Errorf("%s: the repository changed from %v to %v", rel, before, after)
		}
		wantContent(t, filepath.Join(root, "file"), "x\n", rel+": nothing overwritten")
		if after := listing(t, away); len(after) != 0 {
			t.Errorf("%s: created outside: %v", rel, after)
		}
	}

	root, _ := slashRepo(t)
	summary := func(r TargetRead, err error) string {
		return fmt.Sprintf("%s/%s at %q (resolved %v, err %v)", r.Status, r.Reason, r.Real, r.Resolved, err)
	}
	for _, c := range []struct {
		rel    string
		reason RefusalReason
	}{{"dli/", RefusedUnverifiable}, {"dl/", RefusedOutsideRoot}} {
		slashed, serr := VerifiedTargetRead(root, spelled(root, c.rel), "")
		plain, perr := VerifiedTargetRead(root, spelled(root, strings.TrimSuffix(c.rel, "/")), "")
		if serr != nil || slashed.Status != ReadRefused || slashed.Reason != c.reason {
			t.Errorf("%s, the verified read: want refused/%s, got %s", c.rel, c.reason, summary(slashed, serr))
		}
		if summary(slashed, serr) != summary(plain, perr) {
			t.Errorf("%s, the verified read: want the plain spelling's %s, got %s", c.rel, summary(plain, perr), summary(slashed, serr))
		}
	}
	answers := resolveInChild(t, root, []string{"sd.md/", "sd.md"})
	if want := (childRead{Status: string(ReadRefused), Reason: string(RefusedUnverifiable)}); answers[0].Read != want {
		t.Errorf("sd.md/, the verified read: want %+v, got %+v", want, answers[0].Read)
	}
	if answers[0].Read != answers[1].Read {
		t.Errorf("sd.md/, the verified read: want the plain spelling's %+v, got %+v", answers[1].Read, answers[0].Read)
	}
}

// A run of separators names no component, so it is one separator to the kernel and to
// the hand-follow alike: after each shape of intermediate link, `//` and `///` resolve
// as `/` does, whether the path is handed in or reached through a link's target text.
func TestResolvedPathARunOfSeparatorsIsOneSeparatorToTheHandFollow(t *testing.T) {
	runs := []string{"/", "//", "///"}
	spellings := []string{}
	for i, run := range runs {
		spellings = append(spellings, "hop"+run+"f.md", "start"+strconv.Itoa(i+1)+".md")
	}
	plant := func(root, hop string) {
		mustSymlink(t, hop, filepath.Join(root, "hop"))
		for i, run := range runs {
			mustSymlink(t, "hop"+run+"f.md", filepath.Join(root, "start"+strconv.Itoa(i+1)+".md"))
		}
	}
	// Each shape names the directory `hop` links to; the live ones make it first.
	shapes := []struct {
		name   string
		target func(root, away string) string
		live   bool
	}{
		{"a dangling link out of the repository", func(_, away string) string { return filepath.Join(away, "absent-dir") }, false},
		{"a dangling link inside it", func(root, _ string) string { return filepath.Join(root, "absent-dir") }, false},
		{"a live link out of it", func(_, away string) string { return filepath.Join(away, "dir") }, true},
		{"a live link inside it", func(root, _ string) string { return filepath.Join(root, "dir") }, true},
	}
	for _, s := range shapes {
		root, away := repo(t), outside(t)
		dir := s.target(root, away)
		if s.live {
			if err := os.Mkdir(dir, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		plant(root, dir)
		within := strings.HasPrefix(dir, root+string(filepath.Separator))
		for _, rel := range spellings {
			wantResolved(t, spelled(root, rel), filepath.Join(dir, "f.md"), s.name+", "+rel)
			wantWithin(t, root, spelled(root, rel), within, s.name+", "+rel+", contained as `/` is")
		}
	}

	loop := repo(t)
	plant(loop, "missing/../hop")
	for i, a := range resolveInChild(t, loop, spellings) {
		if a.Resolved != nil || a.Within {
			t.Errorf("a link back to itself, %s: want refused and not contained, got %+v", spellings[i], a)
		}
	}

	// After a dangling link out of the repository, reached through a link's target
	// text, a run is outside like `/`: the write is refused and nothing lands.
	root, away := repo(t), outside(t)
	plant(root, filepath.Join(away, "absent-dir"))
	wantRefusedOutside(t, root, spelled(root, "start2.md"), away, followingWrites[0].write, "hop//f.md, the plain write")

	// A leading run in an absolute target text is the filesystem root.
	lead, leadAway := repo(t), outside(t)
	mustSymlink(t, string(filepath.Separator)+filepath.Join(leadAway, "none.md"), filepath.Join(lead, "lead.md"))
	wantResolved(t, filepath.Join(lead, "lead.md"), filepath.Join(leadAway, "none.md"), "a leading run, resolved")
	wantWithin(t, lead, filepath.Join(lead, "lead.md"), false, "a leading run")
}

// --- the rule, through the conveniences ---------------------------------------

func TestTheWriteRuleRefusesOutsideTheRepositoryWhateverTheRole(t *testing.T) {
	root := repo(t)
	away := outside(t)
	if err := os.MkdirAll(layout.Abs(root, layout.LejiDir), 0o755); err != nil {
		t.Fatal(err)
	}
	mustSymlink(t, away, layout.Abs(root, layout.DistRel))

	verdict := writeGuarded(t, root, filepath.Join(layout.Abs(root, layout.DistRel), "index.html"),
		layout.DistRel, "x", WriteOptions{})
	if verdict.OK || !verdict.OutsideRoot {
		t.Fatalf("an own-role target relocated out of the repository is refused, got %+v", verdict)
	}
	mustBeEmpty(t, away, "nothing may be written outside")

	cleared, err := RmGuarded(root, layout.Abs(root, layout.DistRel), layout.DistRel)
	if err != nil {
		t.Fatal(err)
	}
	if !cleared.OutsideRoot {
		t.Fatalf("the clear is refused the same way, got %+v", cleared)
	}
	if _, err := os.Stat(away); err != nil {
		t.Fatalf("the out-of-tree directory still stands: %v", err)
	}
}

func TestTheWriteRuleRefusesAnotherRoleAndPassesItsOwn(t *testing.T) {
	root := repo(t)
	if err := os.MkdirAll(layout.Abs(root, layout.WorkRel), 0o755); err != nil {
		t.Fatal(err)
	}

	crossed := writeGuarded(t, root, filepath.Join(layout.Abs(root, layout.WorkRel), "stolen.md"),
		layout.DistRel, "x", WriteOptions{})
	if crossed.OK || crossed.Role != "work" {
		t.Fatalf("the export role may not write into the work role, got %+v", crossed)
	}
	if _, err := os.Lstat(filepath.Join(layout.Abs(root, layout.WorkRel), "stolen.md")); err == nil {
		t.Fatal("nothing may be written")
	}

	own := writeGuarded(t, root, filepath.Join(layout.Abs(root, layout.DistRel), "index.html"),
		layout.DistRel, "x", WriteOptions{})
	if !own.OK {
		t.Fatalf("its own role passes, got %+v", own)
	}
	if content := writeGuarded(t, root, filepath.Join(root, "overview.md"), "", "x", WriteOptions{}); !content.OK {
		t.Fatalf("ordinary content passes, got %+v", content)
	}

	roleless := writeGuarded(t, root, filepath.Join(layout.Abs(root, layout.DistRel), "other.html"), "", "x", WriteOptions{})
	if roleless.OK || roleless.Role != "dist" {
		t.Fatalf("content has no legitimate .leji/ landing, got %+v", roleless)
	}

	bare := writeGuarded(t, root, filepath.Join(layout.Abs(root, layout.LejiDir), "loose.md"),
		layout.DistRel, "x", WriteOptions{})
	if bare.OK || bare.Role != "loose.md" {
		t.Fatalf("the role is the first segment under .leji/, got %+v", bare)
	}
	lejiItself, err := RmGuarded(root, layout.Abs(root, layout.LejiDir), layout.DistRel)
	if err != nil {
		t.Fatal(err)
	}
	if lejiItself.OK || lejiItself.Role != "" {
		t.Fatalf(".leji/ itself is never the export role, got %+v", lejiItself)
	}
	if _, err := os.Stat(layout.Abs(root, layout.WorkRel)); err != nil {
		t.Fatalf("the trust domain still stands: %v", err)
	}
}

func TestTheWriteRuleCatchesAParentSymlinkedOutOfRoot(t *testing.T) {
	root := repo(t)
	away := outside(t)
	mustSymlink(t, away, filepath.Join(root, "redirect"))
	verdict := writeGuarded(t, root, filepath.Join(root, "redirect", "planted.md"), "", "x", WriteOptions{})
	if verdict.OK || !verdict.OutsideRoot {
		t.Fatalf("a parent symlinked out of root is refused, got %+v", verdict)
	}
	mustBeEmpty(t, away, "the parent was not written through")
}

func TestTheConveniencesExclusiveMkdirpRenameAtomicAndGuardedOpen(t *testing.T) {
	root := repo(t)
	away := outside(t)

	created := writeGuarded(t, root, filepath.Join(root, "leji.json"), "", "{}\n", WriteOptions{Exclusive: true})
	if !created.OK {
		t.Fatalf("an exclusive create of a free name succeeds, got %+v", created)
	}
	again := writeGuarded(t, root, filepath.Join(root, "leji.json"), "", `{"other":1}`+"\n", WriteOptions{Exclusive: true})
	if again.OK || !again.Exists {
		t.Fatalf("an existing target is its own verdict, never an overwrite, got %+v", again)
	}
	if body, err := os.ReadFile(filepath.Join(root, "leji.json")); err != nil || string(body) != "{}\n" {
		t.Fatalf("the bytes are untouched, got %q (%v)", body, err)
	}

	madeVerdict, real, err := MkdirpGuarded(root, filepath.Join(layout.Abs(root, layout.DistRel), "content"), layout.DistRel)
	if err != nil || !madeVerdict.OK {
		t.Fatalf("mkdirp of its own role succeeds, got %+v (%v)", madeVerdict, err)
	}
	if want := filepath.Join(layout.Abs(root, layout.DistRel), "content"); real != want {
		t.Fatalf("the checked resolved path comes back: %q want %q", real, want)
	}

	mustSymlink(t, away, filepath.Join(root, "out"))
	escaped, _, err := MkdirpGuarded(root, filepath.Join(root, "out", "deep"), "")
	if err != nil || escaped.OK {
		t.Fatalf("mkdirp is guarded too, got %+v (%v)", escaped, err)
	}
	mustBeEmpty(t, away, "mkdirp wrote outside the repository")

	renamed, err := RenameGuarded(root, filepath.Join(root, "leji.json"), filepath.Join(root, "out", "leji.json"), "")
	if err != nil || renamed.OK {
		t.Fatalf("a rename with an escaping destination is refused, got %+v (%v)", renamed, err)
	}
	if _, err := os.Stat(filepath.Join(root, "leji.json")); err != nil {
		t.Fatalf("and the source is still there: %v", err)
	}
	moved, err := RenameGuarded(root, filepath.Join(root, "leji.json"), filepath.Join(root, "moved.json"), "")
	if err != nil || !moved.OK {
		t.Fatalf("a contained rename succeeds, got %+v (%v)", moved, err)
	}

	atomic, err := WriteFileAtomicGuarded(root, filepath.Join(root, "ci.yml"), "", []byte("jobs:\n"))
	if err != nil || !atomic.OK {
		t.Fatalf("the atomic write succeeds, got %+v (%v)", atomic, err)
	}
	if body, err := os.ReadFile(filepath.Join(root, "ci.yml")); err != nil || string(body) != "jobs:\n" {
		t.Fatalf("the atomic write landed: %q (%v)", body, err)
	}
	if _, err := os.Lstat(filepath.Join(root, "ci.yml.leji-tmp")); err == nil {
		t.Fatal("the temp sibling is gone")
	}
	escapedAtomic, err := WriteFileAtomicGuarded(root, filepath.Join(root, "out", "ci.yml"), "", []byte("x"))
	if err != nil || escapedAtomic.OK {
		t.Fatalf("an escaping atomic destination is refused, got %+v (%v)", escapedAtomic, err)
	}

	opened, err := OpenWriteGuarded(root, filepath.Join(layout.Abs(root, layout.DistRel), "assets", "app.css"),
		layout.DistRel, 0o644)
	if err != nil || opened.File == nil {
		t.Fatalf("a guarded open of its own role succeeds, got %+v (%v)", opened.Verdict, err)
	}
	if _, err := opened.File.WriteString("body{}\n"); err != nil {
		t.Fatal(err)
	}
	if err := opened.File.Close(); err != nil {
		t.Fatal(err)
	}
	if body, err := os.ReadFile(opened.Real); err != nil || string(body) != "body{}\n" {
		t.Fatalf("the bytes land in the judged file: %q (%v)", body, err)
	}
	refusedOpen, err := OpenWriteGuarded(root, filepath.Join(root, "out", "app.css"), "", 0)
	if err != nil || refusedOpen.File != nil {
		t.Fatalf("an escaping open is refused, got %+v (%v)", refusedOpen.Verdict, err)
	}
	mustBeEmpty(t, away, "nothing landed outside the repository")
}

func TestAnExclusiveCreateIsDecidedOnTheStandingEntry(t *testing.T) {
	// O_EXCL on the RESOLVED path is not enough: a dangling symlink resolves to its
	// missing destination, so resolving first would let `leji.json -> nowhere` create
	// the file the link points at. ANY standing entry is Exists, and nothing anywhere
	// is created. Mutation that reddens: resolve before the lstat: the dangling cases
	// create the link's destination.
	root := repo(t)
	away := outside(t)
	work := layout.Abs(root, layout.WorkRel)
	mustWrite(t, filepath.Join(work, "private.json"), "private\n")
	target := filepath.Join(root, "leji.json")
	const bytes = `{"schemaVersion":"1.0"}` + "\n"

	cases := []struct {
		name    string
		plant   func()
		landing string
	}{
		{"a dangling link to a contained path", func() {
			mustSymlink(t, filepath.Join(root, "missing.json"), target)
		}, filepath.Join(root, "missing.json")},
		{"a dangling link out of the repository", func() {
			mustSymlink(t, filepath.Join(away, "missing.json"), target)
		}, filepath.Join(away, "missing.json")},
		{"a link into another role", func() {
			mustSymlink(t, filepath.Join(work, "planted.json"), target)
		}, filepath.Join(work, "planted.json")},
		{"a link to a standing file in another role", func() {
			mustSymlink(t, filepath.Join(work, "private.json"), target)
		}, target},
		{"a directory", func() {
			if err := os.Mkdir(target, 0o755); err != nil {
				t.Fatal(err)
			}
		}, target},
	}
	for _, c := range cases {
		c.plant()
		verdict := writeGuarded(t, root, target, "", bytes, WriteOptions{Exclusive: true})
		if verdict.OK || !verdict.Exists {
			t.Fatalf("%s: must be reported as an existing target, got %+v", c.name, verdict)
		}
		if c.landing != target {
			if _, err := os.Lstat(c.landing); err == nil {
				t.Fatalf("%s: the link's destination was created", c.name)
			}
		}
		if err := os.RemoveAll(target); err != nil {
			t.Fatal(err)
		}
	}
	if body, err := os.ReadFile(filepath.Join(work, "private.json")); err != nil || string(body) != "private\n" {
		t.Fatalf("the other role's file was never written through: %q (%v)", body, err)
	}

	// A standing regular file is the ordinary case, and its bytes stay as they were.
	mustWrite(t, target, "original\n")
	overExisting := writeGuarded(t, root, target, "", bytes, WriteOptions{Exclusive: true})
	if !overExisting.Exists {
		t.Fatalf("an existing regular file is never overwritten, got %+v", overExisting)
	}
	if body, err := os.ReadFile(target); err != nil || string(body) != "original\n" {
		t.Fatalf("its bytes stand: %q (%v)", body, err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}

	// Nothing standing: the resolved path is judged, its parents included, and created.
	if free := writeGuarded(t, root, target, "", bytes, WriteOptions{Exclusive: true}); !free.OK {
		t.Fatalf("a free name is created, got %+v", free)
	}
	if body, err := os.ReadFile(target); err != nil || string(body) != bytes {
		t.Fatalf("the bytes landed: %q (%v)", body, err)
	}
	mustBeEmpty(t, away, "nothing was created outside the repository at any point")
	entries, err := os.ReadDir(work)
	if err != nil || len(entries) != 1 || entries[0].Name() != "private.json" {
		t.Fatalf("nor in another role: %v (%v)", entries, err)
	}
}

func TestARefusedWriteEstablishesNoDirectory(t *testing.T) {
	root := repo(t)
	if err := os.MkdirAll(layout.Abs(root, layout.WorkRel), 0o755); err != nil {
		t.Fatal(err)
	}
	verdict := writeGuarded(t, root, filepath.Join(layout.Abs(root, layout.WorkRel), "deep", "nested", "x.md"),
		layout.DistRel, "x", WriteOptions{})
	if verdict.OK {
		t.Fatalf("the crossing write is refused, got %+v", verdict)
	}
	if _, err := os.Stat(filepath.Join(layout.Abs(root, layout.WorkRel), "deep")); err == nil {
		t.Fatal("no parent may be created for a refused write")
	}
}

// --- the verified read ---------------------------------------------------------

func TestGuardedWriteWithAnExpectedLocationRefusesATargetThatResolvesElsewhere(t *testing.T) {
	root := repo(t)
	at, file, other := filepath.Join(root, "entry.md"), filepath.Join(root, "file.md"), filepath.Join(root, "other.md")
	mustWrite(t, file, "file\n")
	mustWrite(t, other, "other\n")
	if err := os.Symlink("file.md", at); err != nil {
		t.Fatal(err)
	}
	read, err := VerifiedTargetRead(root, at, "")
	if err != nil || read.Status != ReadRegular || !read.Linked {
		t.Fatalf("the walk followed a link, got %+v (%v)", read, err)
	}
	plain, err := VerifiedTargetRead(root, file, "")
	if err != nil || plain.Status != ReadRegular || plain.Linked || plain.Real != read.Real {
		t.Fatalf("the same location through no link, got %+v (%v)", plain, err)
	}

	if verdict := writeGuarded(t, root, at, "", "new\n", WriteOptions{Location: read.Real}); !verdict.OK {
		t.Fatalf("written where it was read, got %+v", verdict)
	}
	stays := listing(t, root)
	for _, target := range []string{"other.md", filepath.Join("made", "none.md")} {
		if err := os.Remove(at); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, at); err != nil {
			t.Fatal(err)
		}
		verdict := writeGuarded(t, root, at, "", "x", WriteOptions{Location: read.Real})
		if want := (layout.TargetVerdict{Unresolvable: true}); verdict != want {
			t.Fatalf("%s: got %+v, want %+v", target, verdict, want)
		}
	}
	for path, want := range map[string]string{file: "new\n", other: "other\n"} {
		if got, err := os.ReadFile(path); err != nil || string(got) != want {
			t.Fatalf("%s holds %q (%v), want %q", path, got, err, want)
		}
	}
	if now := listing(t, root); !slices.Equal(now, stays) {
		t.Fatalf("a folder was made for the refused write: %q", now)
	}
}

func TestVerifiedTargetReadALinkedFolderIsALinkAndTheRootsOwnIsNot(t *testing.T) {
	root := repo(t)
	mustWrite(t, filepath.Join(root, "real", "a.md"), "a\n")
	if err := os.Symlink("real", filepath.Join(root, "folder")); err != nil {
		t.Fatal(err)
	}
	through, err := VerifiedTargetRead(root, filepath.Join(root, "folder", "a.md"), "")
	if err != nil || through.Status != ReadRegular || !through.Linked {
		t.Fatalf("a linked folder is a link, got %+v (%v)", through, err)
	}
	link := filepath.Join(t.TempDir(), "root")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	base := GuardRoot(link)
	under, err := VerifiedTargetRead(base, filepath.Join(base, "real", "a.md"), "")
	if err != nil || under.Status != ReadRegular || under.Linked {
		t.Fatalf("the root's own link is not counted, got %+v (%v)", under, err)
	}
}

func TestVerifiedTargetReadAbsentRegularDanglingSocketDirectory(t *testing.T) {
	root := repo(t)
	target := filepath.Join(root, "leji-badge.svg")

	read, err := VerifiedTargetRead(root, target, "")
	if err != nil || read.Status != ReadAbsent {
		t.Fatalf("nothing standing there is absent, got %+v (%v)", read, err)
	}

	mustWrite(t, target, "svg\n")
	read, err = VerifiedTargetRead(root, target, "")
	if err != nil || read.Status != ReadRegular || string(read.Bytes) != "svg\n" {
		t.Fatalf("a regular file comes back with its bytes, got %+v (%v)", read, err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}

	mustSymlink(t, filepath.Join(root, "missing.svg"), target)
	read, err = VerifiedTargetRead(root, target, "")
	if err != nil || read.Status != ReadRefused || read.Reason != RefusedUnverifiable {
		t.Fatalf("a standing dangling link is never read as absent, got %+v (%v)", read, err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}

	sock := filepath.Join(root, "sock")
	listener, err := net.Listen("unix", sock)
	if err != nil {
		t.Skipf("unix sockets unavailable here: %v", err)
	}
	read, err = VerifiedTargetRead(root, sock, "")
	if err != nil || read.Status != ReadRefused || read.Reason != RefusedNotRegular {
		t.Fatalf("a socket is refused on its own kind, got %+v (%v)", read, err)
	}
	mustSymlink(t, sock, target)
	read, err = VerifiedTargetRead(root, target, "")
	if err != nil || read.Status != ReadRefused || read.Reason != RefusedNotRegular {
		t.Fatalf("a link to a socket is settled on what it resolves to, got %+v (%v)", read, err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	_ = listener.Close()
	_ = os.Remove(sock)

	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	read, err = VerifiedTargetRead(root, target, "")
	if err != nil || read.Status != ReadRefused || read.Reason != RefusedNotRegular {
		t.Fatalf("a directory is refused, got %+v (%v)", read, err)
	}
}

func TestVerifiedTargetReadOutsideRootAnotherRoleAndASymlinkedParent(t *testing.T) {
	root := repo(t)
	away := outside(t)
	mustWrite(t, filepath.Join(away, "real.svg"), "svg\n")

	escaping := filepath.Join(root, "escape.svg")
	mustSymlink(t, filepath.Join(away, "real.svg"), escaping)
	read, err := VerifiedTargetRead(root, escaping, "")
	if err != nil || read.Status != ReadRefused || read.Reason != RefusedOutsideRoot {
		t.Fatalf("a source resolving out of the repository is refused, got %+v (%v)", read, err)
	}

	work := layout.Abs(root, layout.WorkRel)
	mustWrite(t, filepath.Join(work, "private.svg"), "svg\n")
	crossing := filepath.Join(root, "crossing.svg")
	mustSymlink(t, filepath.Join(work, "private.svg"), crossing)
	read, err = VerifiedTargetRead(root, crossing, "")
	if err != nil || read.Status != ReadRefused || read.Reason != RefusedOtherRole {
		t.Fatalf("a source resolving into another role is refused, got %+v (%v)", read, err)
	}
	read, err = VerifiedTargetRead(root, crossing, layout.WorkRel)
	if err != nil || read.Status != ReadRegular {
		t.Fatalf("its own role reads through, got %+v (%v)", read, err)
	}

	mustSymlink(t, away, filepath.Join(root, "redirect"))
	read, err = VerifiedTargetRead(root, filepath.Join(root, "redirect", "real.svg"), "")
	if err != nil || read.Status != ReadRefused || read.Reason != RefusedOutsideRoot {
		t.Fatalf("a parent symlinked out of root is refused, got %+v (%v)", read, err)
	}
}

func TestGuardRootResolvesARootReachedThroughASymlinkedAncestor(t *testing.T) {
	root := repo(t)
	parent := repo(t)
	link := filepath.Join(parent, "repo")
	mustSymlink(t, root, link)
	if got := GuardRoot(link); got != root {
		t.Fatalf("both sides of the rule come through one resolver: %q want %q", got, root)
	}
	if verdict := writeGuarded(t, GuardRoot(link), filepath.Join(GuardRoot(link), "x.md"), "", "x", WriteOptions{}); !verdict.OK {
		t.Fatalf("a write spelled under the root it is handed is allowed, got %+v", verdict)
	}
	if body, err := os.ReadFile(filepath.Join(root, "x.md")); err != nil || string(body) != "x" {
		t.Fatalf("and it lands in the resolved root: %q (%v)", body, err)
	}
	// The write is handed the resolved root and nothing else, so a candidate spelled
	// through the link is a spelling of the root this call was not handed: the escape.
	if verdict := writeGuarded(t, GuardRoot(link), filepath.Join(link, "y.md"), "", "y", WriteOptions{}); verdict != (layout.TargetVerdict{OutsideRoot: true}) {
		t.Fatalf("spelled under the raw link: want refused as outside the root, got %+v", verdict)
	}
	if _, err := os.Lstat(filepath.Join(root, "y.md")); err == nil {
		t.Fatal("and nothing is written")
	}
}

func TestVerifiedTargetReadOnALinkThroughSomethingThatIsNotADirectory(t *testing.T) {
	// `link -> somefile/child`, where `somefile` is a regular file: the link stands,
	// but following it hits ENOTDIR, so there is no entry to have a kind. The
	// reference's following stat returns undefined for that exactly as it does for a
	// missing entry, so the read continues and the resolver (which refuses any
	// non-ENOENT failure) makes it a standing entry this run could not verify.
	// Mutation that reddens: propagate the follow-stat's ENOTDIR: the command reports
	// an OS error instead of its own refusal.
	root := repo(t)
	mustWrite(t, filepath.Join(root, "somefile"), "x\n")
	target := filepath.Join(root, "link")
	mustSymlink(t, filepath.Join("somefile", "child"), target)

	read, err := VerifiedTargetRead(root, target, "")
	if err != nil {
		t.Fatalf("a link through a non-directory must not fail the run: %v", err)
	}
	if read.Status != ReadRefused || read.Reason != RefusedUnverifiable {
		t.Fatalf("want refused/unverifiable, got %+v", read)
	}

	// A TARGET PATH that itself runs through a file is a walk that cannot settle (a name
	// under a regular file), so it is refused as unverifiable before anything is opened,
	// never a failure of the run.
	direct, derr := VerifiedTargetRead(root, filepath.Join(root, "somefile", "child"), "")
	if derr != nil || direct.Status != ReadRefused || direct.Reason != RefusedUnverifiable {
		t.Fatalf("a target path running through a file: want refused/unverifiable, got %+v, %v", direct, derr)
	}
}

// --- the containment walk -------------------------------------------------------
//
// Every root-carrying entry resolves its path by walking it from the root, reading
// each link's target text before following it, so a verdict depends only on what is
// inside the root. These tests share one prefix so a platform's run can select them by
// name; a test that does not apply on the host is skipped through the runner. Mirrors
// the reference's `containment walk:` tests.

var (
	outsideVerdict      = layout.TargetVerdict{OutsideRoot: true}
	unresolvableVerdict = layout.TargetVerdict{Unresolvable: true}
	existsVerdict       = layout.TargetVerdict{Exists: true}
	okVerdict           = layout.TargetVerdict{OK: true}
	readOutside         = readSummary{Status: "refused", Reason: "outside-root"}
	readUnverifiable    = readSummary{Status: "refused", Reason: "unverifiable"}
)

// The write and read verdicts of a relative link that climbs out of the root and back.
// On POSIX the climb leaves the root: the escape. Windows resolves a relative target's
// `..` by text, never by disk, so the link never leaves the root, and the walk refuses
// the `..` after a name in its text as unsettled.
var outAndBackVerdict, readOutAndBack = func() (layout.TargetVerdict, readSummary) {
	if windows {
		return unresolvableVerdict, readUnverifiable
	}
	return outsideVerdict, readOutside
}()

func skipUnlessWindows(t *testing.T) {
	t.Helper()
	if !windows {
		t.Skip("Windows only")
	}
}

// recordedCall is one call the recorder saw: the operation it belongs to, which entry
// point, the path it named, whether the root's own resolution or the metadata
// exception was on its stack, and every location a kernel following the links in that
// path by hand from the root would reach; fd marks a lookup through a descriptor.
type recordedCall struct {
	op   int
	fn   string
	path string
	root bool
	meta bool
	sim  []string
	fd   bool
}

// recorder rebinds the package's filesystem variables for one test, attributing each
// call to the operation that made it. Its kernel simulator follows each recorded
// path's links by hand from the root with the os functions themselves, so what it
// reaches is what a following call would reach; it judges nothing. /proc/self/fd/<fd>/
// <name> reads as the opened directory plus the name; fold and noFd make such lookups
// ignore case or answer ENOENT; hooks fire in order, each once.
type recorder struct {
	R          string
	op         int
	calls      []recordedCall
	fail       map[string]error
	opened     map[int]string
	files      []*os.File
	fold, noFd bool
	hooks      []hook
	fired      []int
	events     map[string]int
}

// hook acts at the nth (by default the first) open, question or listing at dir.
type hook struct {
	at, dir string
	n       int
	after   bool
	act     func()
}

var procPath = regexp.MustCompile(`^/proc/self/fd/(\d+)/([^/]+)$`)

// reading is p as recorded, and the directory a descriptor lookup asks.
func (r *recorder) reading(p string) (string, string) {
	if m := procPath.FindStringSubmatch(p); m != nil {
		fd, _ := strconv.Atoi(m[1])
		if dir, ok := r.opened[fd]; ok {
			return dir + "/" + m[2], dir
		}
	}
	return p, ""
}

func (r *recorder) hook(at, dir string, after bool) {
	if r.op < 0 || dir == "" || len(r.fired) == len(r.hooks) {
		return
	}
	key := at + "\x00" + dir
	if !after {
		r.events[key]++
	}
	if h := r.hooks[len(r.fired)]; h.at == at && h.dir == dir && h.after == after && max(h.n, 1) == r.events[key] {
		r.fired = append(r.fired, len(r.fired))
		h.act()
	}
}

func (r *recorder) folded(p string) string {
	m := procPath.FindStringSubmatch(p)
	if !r.fold || (m == nil && !isUnder(p, r.R)) {
		return p
	}
	at, rest := r.R, splitNames(strings.TrimPrefix(p, r.R))
	if m != nil {
		at, rest = "/proc/self/fd/"+m[1], m[2:]
	}
	for _, name := range rest {
		entries, _ := os.ReadDir(at)
		if i := slices.IndexFunc(entries, func(e os.DirEntry) bool { return strings.EqualFold(e.Name(), name) }); i >= 0 && !slices.ContainsFunc(entries, func(e os.DirEntry) bool { return e.Name() == name }) {
			name = entries[i].Name()
		}
		at += "/" + name
	}
	return at
}

func record(t *testing.T, R string) *recorder {
	t.Helper()
	r := &recorder{R: R, op: -1, fail: map[string]error{}, opened: map[int]string{}, events: map[string]int{}}
	origLstat, origStat, origReadlink, origReadDir := lstat, stat, readlink, readDir
	origEval, origFind, origFull, origOpen := evalSymlinks, findFirstFile, fullPath, open
	t.Cleanup(func() {
		lstat, stat, readlink, readDir = origLstat, origStat, origReadlink, origReadDir
		evalSymlinks, findFirstFile, fullPath, open = origEval, origFind, origFull, origOpen
	})
	open = func(p string) (*os.File, error) {
		if err := r.note("open", p, true); err != nil {
			return nil, err
		}
		dir := strings.TrimSuffix(p, "/.")
		r.hook("open", dir, false)
		f, err := origOpen(r.folded(p))
		if err == nil {
			r.opened[int(f.Fd())], r.files = dir, append(r.files, f)
		}
		r.hook("open", dir, true)
		return f, err
	}
	lstat = func(p string) (os.FileInfo, error) {
		named, asked := r.reading(p)
		err := r.note("lstat", named, false)
		if asked != "" && r.op >= 0 {
			r.calls[len(r.calls)-1].fd = true
		}
		if err != nil {
			return nil, err
		}
		r.hook("question", asked, false)
		if asked != "" && r.noFd {
			return nil, &os.PathError{Op: "lstat", Path: p, Err: syscall.ENOENT}
		}
		fi, err := origLstat(r.folded(p))
		r.hook("question", asked, true)
		return fi, err
	}
	stat = func(p string) (os.FileInfo, error) {
		if err := r.note("stat", p, true); err != nil {
			return nil, err
		}
		return origStat(p)
	}
	readlink = func(p string) (string, error) {
		if err := r.note("readlink", p, false); err != nil {
			return "", err
		}
		return origReadlink(p)
	}
	readDir = func(p string) ([]os.DirEntry, error) {
		if err := r.note("readDir", p, true); err != nil {
			return nil, err
		}
		r.hook("listing", p, false)
		return origReadDir(r.folded(p))
	}
	evalSymlinks = func(p string) (string, error) {
		if err := r.note("evalSymlinks", p, true); err != nil {
			return "", err
		}
		return origEval(p)
	}
	findFirstFile = func(p string) (uint32, error) {
		if err := r.note("findFirstFile", p, false); err != nil {
			return 0, err
		}
		return origFind(p)
	}
	fullPath = func(p string) (string, error) {
		_ = r.note("fullPath", p, false)
		return origFull(p)
	}
	return r
}

// at attributes the calls that follow to operation i; quiet records none.
func (r *recorder) at(i int) { r.op = i }
func (r *recorder) quiet()   { r.op = -1 }

// failOn makes fn fail on path with the error given, while recording.
func (r *recorder) failOn(fn, path string, errno syscall.Errno) {
	r.fail[fn+"\x00"+path] = &os.PathError{Op: fn, Path: path, Err: errno}
}

func (r *recorder) note(fn, p string, follows bool) error {
	if r.op < 0 {
		return nil
	}
	call := recordedCall{op: r.op, fn: fn, path: p, sim: r.simulate(p, follows)}
	pcs := make([]uintptr, 256)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(3, pcs)])
	for {
		frame, more := frames.Next()
		call.root = call.root || strings.HasSuffix(frame.Function, ".resolveRoot")
		call.meta = call.meta || strings.HasSuffix(frame.Function, ".metadataFileVerdict")
		if !more {
			break
		}
	}
	r.calls = append(r.calls, call)
	return r.fail[fn+"\x00"+p]
}

// splitNames is a path's components, empty ones dropped.
func splitNames(p string) []string {
	return strings.FieldsFunc(p, func(c rune) bool { return c == '/' || (windows && c == '\\') })
}

func (r *recorder) simulate(p string, followFinal bool) []string {
	if !isUnder(p, r.R) {
		return []string{p}
	}
	out := []string{}
	rest := splitNames(p[len(r.R):])
	loc := r.R
	hops := 0
	for len(rest) > 0 {
		name := rest[0]
		rest = rest[1:]
		if name == "." {
			continue
		}
		if name == ".." {
			loc = filepath.Dir(loc)
			out = append(out, loc)
			if !isUnder(loc, r.R) {
				return out
			}
			continue
		}
		next := filepath.Join(loc, name)
		out = append(out, next)
		st, err := os.Lstat(next)
		if err == nil && st.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 && (len(rest) > 0 || followFinal) && hops < 64 {
			if target, rerr := os.Readlink(next); rerr == nil {
				hops++
				if filepath.IsAbs(target) {
					if !isUnder(target, r.R) {
						return append(out, target)
					}
					rest = append(splitNames(target[len(r.R):]), rest...)
					loc = r.R
				} else {
					rest = append(splitNames(target), rest...)
				}
				continue
			} else if st.Mode()&os.ModeSymlink != 0 {
				return out
			}
		}
		loc = next
	}
	return out
}

// isUnder reports whether p is dir or a path under it.
func isUnder(p, dir string) bool {
	if strings.HasSuffix(dir, string(filepath.Separator)) {
		return p == dir || strings.HasPrefix(p, dir)
	}
	return p == dir || strings.HasPrefix(p, dir+string(filepath.Separator))
}

// opCalls is the calls operations lo to hi-1 made.
func opCalls(calls []recordedCall, lo, hi int) []recordedCall {
	out := []recordedCall{}
	for _, c := range calls {
		if c.op >= lo && c.op < hi {
			out = append(out, c)
		}
	}
	return out
}

// assertContained is the proof's predicates over every recorded call. Every call made
// outside the root's own resolution names the root or a path under it, and every
// location a kernel would reach from it is under the root; nothing named or reached
// lies in the outside directory; no native resolution runs below the root. Rule 1's
// normalization reads no filesystem, so it is held to the device-name rule alone.
func assertContained(t *testing.T, calls []recordedCall, R, away, what string) {
	t.Helper()
	for _, c := range calls {
		if c.fn == "fullPath" {
			continue
		}
		if away != "" {
			if isUnder(c.path, away) {
				t.Errorf("%s: %s names the outside directory: %s", what, c.fn, c.path)
			}
			for _, s := range c.sim {
				if isUnder(s, away) {
					t.Errorf("%s: %s(%s) reaches %s", what, c.fn, c.path, s)
				}
			}
		}
		if c.root {
			continue
		}
		if !isUnder(c.path, R) {
			t.Errorf("%s: %s names a path outside the root: %s", what, c.fn, c.path)
		}
		for _, s := range c.sim {
			if !isUnder(s, R) {
				t.Errorf("%s: %s(%s) would reach %s", what, c.fn, c.path, s)
			}
		}
		if c.fn == "evalSymlinks" {
			t.Errorf("%s: a native resolution below the root: %s", what, c.path)
		}
	}
}

// assertNoLaterCall holds a refusal to the calls it may make before it decides: the
// walk's non-following probes and the root's own resolution.
func assertNoLaterCall(t *testing.T, calls []recordedCall, what string) {
	t.Helper()
	for _, c := range calls {
		if c.root || c.fn == "lstat" || c.fn == "readlink" || c.fn == "readDir" || c.fn == "findFirstFile" || c.fn == "fullPath" {
			continue
		}
		t.Errorf("%s: %s(%s) after the walk", what, c.fn, c.path)
	}
}

// readSummary is a verified read reduced to what the cases compare; an error is its
// own status, so a thrown error never reads as a refusal.
type readSummary struct {
	Status string
	Reason string
	Real   string
}

func readOf(root, target string) readSummary {
	r, err := VerifiedTargetRead(root, target, "")
	if err != nil {
		return readSummary{Status: "error: " + err.Error()}
	}
	s := readSummary{Status: string(r.Status), Reason: string(r.Reason)}
	if r.Resolved {
		s.Real = r.Real
	}
	return s
}

func writeOf(t *testing.T, root, target, body string) layout.TargetVerdict {
	t.Helper()
	verdict, err := WriteFileGuarded(root, target, "", []byte(body), WriteOptions{})
	if err != nil {
		t.Errorf("WriteFileGuarded(%s): %v", target, err)
	}
	return verdict
}

func exclusiveOf(t *testing.T, root, target string) layout.TargetVerdict {
	t.Helper()
	verdict, err := WriteFileGuarded(root, target, "", []byte("x"), WriteOptions{Exclusive: true})
	if err != nil {
		t.Errorf("WriteFileGuarded(%s, exclusive): %v", target, err)
	}
	return verdict
}

// locate is the location form, "" when it refuses.
func locate(root, abs string) string {
	if real, ok := ResolvedUnderRoot(root, abs); ok {
		return real
	}
	return ""
}

func mustSymlinkText(t *testing.T, text, link string) {
	t.Helper()
	if err := os.Symlink(text, link); err != nil {
		t.Fatal(err)
	}
}

// mustLinkAsWritten makes a symbolic link at link that stores text as written. On POSIX
// the plain call does, and on Windows it does for a relative text: the stored target is
// read back and must be the text exactly. On Windows the plain call folds an absolute
// target's `..`, and stores a final device name as the device, so an absolute text is
// handed over in its extended-length form, which the system stores as given. The stored
// target is then the text, a leading `\\?\` or `\??\` aside on both, its `..` included.
func mustLinkAsWritten(t *testing.T, text, link string) {
	t.Helper()
	if !windows || !filepath.IsAbs(text) {
		mustSymlinkText(t, text, link)
		if got, err := os.Readlink(link); err != nil || got != text {
			t.Fatalf("%s: the stored target is the text as written: %q, %v, want %q", link, got, err, text)
		}
		return
	}
	bare := func(p string) string {
		for _, prefix := range []string{`\\?\`, `\??\`} {
			if rest, ok := strings.CutPrefix(p, prefix); ok {
				return rest
			}
		}
		return p
	}
	stored := text
	if bare(text) == text {
		stored = verbatim(text)
	}
	mustSymlinkText(t, stored, link)
	if got, err := os.Readlink(link); err != nil || bare(got) != bare(text) {
		t.Fatalf("%s: the stored target is the text as written: %q, %v, want %q", link, got, err, text)
	}
}

func mustMkdir(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
}

func joinSep(names ...string) string { return strings.Join(names, string(filepath.Separator)) }

// besideRepo is a repository `repo` beside a directory `elsewhere` under one resolved
// parent, so a relative link can climb out of the repository and name it again.
// `docs/probe.md` and `docs/abs.md` lead out and back to `docs/real.md`, relatively and
// absolutely; `docs/probedir` and `docs/absdir` lead out and back to `docs/sub`.
func besideRepo(t *testing.T) (parent, root, away string) {
	t.Helper()
	parent = repo(t)
	root = filepath.Join(parent, "repo")
	away = filepath.Join(parent, "elsewhere")
	mustMkdir(t, filepath.Join(root, "docs", "sub"))
	mustMkdir(t, away)
	mustWrite(t, filepath.Join(root, "docs", "real.md"), "real\n")
	mustWrite(t, filepath.Join(root, "docs", "sub", "existing.md"), "existing\n")
	mustWrite(t, filepath.Join(away, "x.md"), "outside\n")
	back := func(rel string) string { return joinSep("..", "..", "elsewhere", "..", "repo", "docs", rel) }
	absBack := func(rel string) string { return joinSep(away, "..", "repo", "docs", rel) }
	mustSymlinkText(t, back("real.md"), filepath.Join(root, "docs", "probe.md"))
	mustLinkAsWritten(t, absBack("real.md"), filepath.Join(root, "docs", "abs.md"))
	mustSymlinkText(t, back("sub"), filepath.Join(root, "docs", "probedir"))
	mustLinkAsWritten(t, absBack("sub"), filepath.Join(root, "docs", "absdir"))
	return parent, root, away
}

// judgeOutsideAndBack judges the outside-and-back links through every entry, in one
// state of the tree. The escape is the verdict the rule gives any path outside the root.
func judgeOutsideAndBack(t *testing.T, root, state string) {
	t.Helper()
	for _, rel := range []string{"probe.md", "abs.md"} {
		target := filepath.Join(root, "docs", rel)
		what := rel + ", " + state
		if ResolvedWithinRoot(root, target) {
			t.Errorf("%s: the within-root primitive", what)
		}
		want, wantRead := layout.WritableTarget(root, filepath.Dir(root), ""), readOutside
		if rel == "probe.md" {
			want, wantRead = outAndBackVerdict, readOutAndBack
		}
		if got := writeOf(t, root, target, "x"); got != want {
			t.Errorf("%s: the plain write: got %+v, want %+v", what, got, want)
		}
		if got := readOf(root, target); got != wantRead {
			t.Errorf("%s: the verified read: %+v", what, got)
		}
		if got := locate(root, target); got != "" {
			t.Errorf("%s: the location form: %q", what, got)
		}
		wantContent(t, filepath.Join(root, "docs", "real.md"), "real\n", what+": untouched")
	}
}

func TestContainmentWalkALinkThatLeavesTheRootAndComesBackIsTheEscape(t *testing.T) {
	_, present, _ := besideRepo(t)
	judgeOutsideAndBack(t, present, "the outside directory present")
	_, absent, absentAway := besideRepo(t)
	if err := os.RemoveAll(absentAway); err != nil {
		t.Fatal(err)
	}
	judgeOutsideAndBack(t, absent, "the outside directory absent")
	_, removed, removedAway := besideRepo(t)
	judgeOutsideAndBack(t, removed, "before the outside directory is removed")
	if err := os.RemoveAll(removedAway); err != nil {
		t.Fatal(err)
	}
	judgeOutsideAndBack(t, removed, "after it is removed, on the same tree")
}

func TestContainmentWalkNothingOutsideTheRootIsNamedOrReached(t *testing.T) {
	_, root, away := besideRepo(t)
	docs := filepath.Join(root, "docs")
	mustSymlinkText(t, filepath.Join(away, "none.md"), filepath.Join(docs, "dl-abs.md"))
	mustSymlinkText(t, joinSep("..", "..", "elsewhere", "none.md"), filepath.Join(docs, "dl-rel.md"))
	mustSymlinkText(t, joinSep("..", "..", "elsewhere"), filepath.Join(docs, "outdir"))
	finals := []string{"probe.md", "abs.md", "dl-abs.md", "dl-rel.md"}
	shapes := append(slices.Clone(finals), filepath.Join("outdir", "x.md"))
	r := record(t, root)
	for i, rel := range shapes {
		target := filepath.Join(docs, rel)
		r.at(i*5 + 0)
		if ResolvedWithinRoot(root, target) {
			t.Errorf("%s: the within-root primitive", rel)
		}
		refusal, readRefusal := outsideVerdict, readOutside
		if rel == "probe.md" {
			refusal, readRefusal = outAndBackVerdict, readOutAndBack
		}
		r.at(i*5 + 1)
		if got := writeOf(t, root, target, "x"); got != refusal {
			t.Errorf("%s: the plain write: %+v", rel, got)
		}
		r.at(i*5 + 2)
		want := outsideVerdict
		if slices.Contains(finals, rel) {
			want = existsVerdict
		}
		if got := exclusiveOf(t, root, target); got != want {
			t.Errorf("%s: the exclusive write: %+v, want %+v", rel, got, want)
		}
		r.at(i*5 + 3)
		if got := readOf(root, target); got != readRefusal {
			t.Errorf("%s: the verified read: %+v", rel, got)
		}
		r.at(i*5 + 4)
		if got := locate(root, target); got != "" {
			t.Errorf("%s: the location form: %q", rel, got)
		}
	}
	r.at(len(shapes) * 5)
	if got := WalkMd(root, "docs/outdir", nil); len(got) != 0 {
		t.Errorf("the declared-path walk lists nothing through outdir: %v", got)
	}
	if got := WalkMd(root, "docs/probedir", nil); len(got) != 0 {
		t.Errorf("the declared-path walk lists nothing through probedir: %v", got)
	}
	r.quiet()
	assertContained(t, r.calls, root, away, "the five shapes")
	if got := listing(t, away); !slices.Equal(got, []string{"x.md"}) {
		t.Errorf("nothing was created outside: %v", got)
	}
}

// writesUnder is every guarded write, handed a candidate under a link that leaves the
// root and comes back, reduced to its verdict.
var writesUnder = []struct {
	name  string
	write func(root, link string) (layout.TargetVerdict, error)
}{
	{"the plain write", func(root, link string) (layout.TargetVerdict, error) {
		return WriteFileGuarded(root, filepath.Join(link, "new.md"), "", []byte("x"), WriteOptions{})
	}},
	{"MkdirpGuarded", func(root, link string) (layout.TargetVerdict, error) {
		verdict, _, err := MkdirpGuarded(root, filepath.Join(link, "newdir"), "")
		return verdict, err
	}},
	{"RmGuarded", func(root, link string) (layout.TargetVerdict, error) {
		return RmGuarded(root, filepath.Join(link, "existing.md"), "")
	}},
	{"RenameGuarded, as the source", func(root, link string) (layout.TargetVerdict, error) {
		return RenameGuarded(root, filepath.Join(link, "existing.md"), filepath.Join(root, "docs", "moved.md"), "")
	}},
	{"RenameGuarded, as the destination", func(root, link string) (layout.TargetVerdict, error) {
		return RenameGuarded(root, filepath.Join(root, "docs", "real.md"), filepath.Join(link, "moved.md"), "")
	}},
	{"ChmodGuarded", func(root, link string) (layout.TargetVerdict, error) {
		return ChmodGuarded(root, filepath.Join(link, "existing.md"), "", 0o600)
	}},
	{"OpenWriteGuarded", func(root, link string) (layout.TargetVerdict, error) {
		opened, err := OpenWriteGuarded(root, filepath.Join(link, "new.md"), "", 0)
		if opened.File != nil {
			_ = opened.File.Close()
		}
		return opened.Verdict, err
	}},
	{"WriteFileAtomicGuarded", func(root, link string) (layout.TargetVerdict, error) {
		return WriteFileAtomicGuarded(root, filepath.Join(link, "new.md"), "", []byte("x"))
	}},
	{"the exclusive write, the link a parent", func(root, link string) (layout.TargetVerdict, error) {
		return WriteFileGuarded(root, filepath.Join(link, "new.md"), "", []byte("x"), WriteOptions{Exclusive: true})
	}},
}

func TestContainmentWalkEveryGuardedWriteThroughTheOutsideAndBackLinkIsRefused(t *testing.T) {
	state := func(root, away string) string {
		info, err := os.Stat(filepath.Join(root, "docs", "sub", "existing.md"))
		if err != nil {
			t.Fatal(err)
		}
		return fmt.Sprint(listing(t, root), listing(t, away), info.Mode())
	}
	for _, name := range []string{"probedir", "absdir"} {
		refusal := outsideVerdict
		if name == "probedir" {
			refusal = outAndBackVerdict
		}
		for _, w := range writesUnder {
			_, root, away := besideRepo(t)
			before := state(root, away)
			verdict, err := w.write(root, filepath.Join(root, "docs", name))
			if err != nil || verdict != refusal {
				t.Errorf("%s, %s: want refused as %+v, got %+v, %v", name, w.name, refusal, verdict, err)
			}
			if after := state(root, away); after != before {
				t.Errorf("%s, %s: nothing changed, the mode included: %s, then %s", name, w.name, before, after)
			}
		}
		// Something standing where the link leads back: still the escape, never Exists.
		_, root, away := besideRepo(t)
		mustWrite(t, filepath.Join(root, "docs", "sub", "new.md"), "standing\n")
		before := fmt.Sprint(listing(t, root), listing(t, away))
		if got := exclusiveOf(t, root, filepath.Join(root, "docs", name, "new.md")); got != refusal {
			t.Errorf("%s: the exclusive write, an entry standing where it leads: %+v", name, got)
		}
		if after := fmt.Sprint(listing(t, root), listing(t, away)); after != before {
			t.Errorf("%s: nothing changed: %s, then %s", name, before, after)
		}
		wantContent(t, filepath.Join(root, "docs", "sub", "new.md"), "standing\n", name+": the standing entry")
	}
	// The link as the final component is the standing entry an exclusive create refuses.
	_, root, _ := besideRepo(t)
	for _, name := range []string{"probe.md", "abs.md"} {
		if got := exclusiveOf(t, root, filepath.Join(root, "docs", name)); got != existsVerdict {
			t.Errorf("%s: the exclusive write of the final link: %+v", name, got)
		}
	}
	wantContent(t, filepath.Join(root, "docs", "real.md"), "real\n", "real.md")
}

func TestContainmentWalkAChainInsideTheRootResolvesToItsLocation(t *testing.T) {
	root := repo(t)
	mustMkdir(t, filepath.Join(root, "sub"))
	mustWrite(t, filepath.Join(root, "file.md"), "f\n")
	mustSymlinkText(t, "l2", filepath.Join(root, "l1"))
	mustSymlinkText(t, joinSep("sub", "l3"), filepath.Join(root, "l2"))
	mustSymlinkText(t, joinSep("..", "file.md"), filepath.Join(root, "sub", "l3"))
	// The root handed through a symlinked ancestor: `handed` is a link to the root.
	handed := filepath.Join(repo(t), "handed")
	mustSymlinkText(t, root, handed)
	mustSymlinkText(t, filepath.Join(handed, "file.md"), filepath.Join(root, "abs-handed"))
	mustSymlinkText(t, filepath.Join(root, "file.md"), filepath.Join(root, "abs-real"))
	mustSymlinkText(t, "missing.md", filepath.Join(root, "dl"))
	mustSymlinkText(t, joinSep("missing", "..", "file.md"), filepath.Join(root, "md"))
	_, foldErr := os.Stat(filepath.Join(root, "SUB"))
	type row struct {
		what, rootArg, candidate, location string
		write                              layout.TargetVerdict
	}
	rows := []row{
		{"a relative chain", root, filepath.Join(root, "l1"), filepath.Join(root, "file.md"), okVerdict},
		{"an absolute target under R", handed, filepath.Join(handed, "abs-real"), filepath.Join(root, "file.md"), okVerdict},
		// The write is handed the resolved root alone, so a target spelled through the
		// root as the command was given it is a spelling that call does not hold.
		{"an absolute target under the handed root", handed, filepath.Join(handed, "abs-handed"), filepath.Join(root, "file.md"), outsideVerdict},
		{"a dangling link to a contained name", root, filepath.Join(root, "dl"), filepath.Join(root, "missing.md"), okVerdict},
		{"a not-yet-created target", root, filepath.Join(root, "new", "deep.md"), filepath.Join(root, "new", "deep.md"), okVerdict},
		{"the root itself a link", handed, filepath.Join(handed, "file.md"), filepath.Join(root, "file.md"), okVerdict},
	}
	if !windows {
		rows = append(rows, row{"a missing/.. target", root, filepath.Join(root, "md"), filepath.Join(root, "file.md"), okVerdict})
	}
	if foldErr == nil {
		rows = append(rows, row{"another case below the root", root, filepath.Join(root, "SUB", "x.md"), filepath.Join(root, "sub", "x.md"), okVerdict})
	}
	for _, c := range rows {
		if got := locate(c.rootArg, c.candidate); got != c.location {
			t.Errorf("%s: the location form: %q, want %q", c.what, got, c.location)
		}
		if !ResolvedWithinRoot(c.rootArg, c.candidate) {
			t.Errorf("%s: the within-root primitive", c.what)
		}
		// The write family is handed GuardRoot's result, so its candidate is spelled under it.
		writeRoot := GuardRoot(c.rootArg)
		rel, err := filepath.Rel(c.rootArg, c.candidate)
		if err != nil {
			t.Fatal(err)
		}
		if got := writeOf(t, writeRoot, filepath.Join(writeRoot, rel), c.what); got != c.write {
			t.Errorf("%s: the plain write: %+v, want %+v", c.what, got, c.write)
		}
		if c.write.OK {
			wantContent(t, c.location, c.what, c.what+": it lands at the location")
		}
	}
}

func TestContainmentWalkEntryAndAbsoluteTargetsAreTextAgainstTheTwoHeldSpellings(t *testing.T) {
	// The test's own temporary names hold no letter to swap, so the root gets one.
	root := filepath.Join(repo(t), "leji-repo")
	mustWrite(t, filepath.Join(root, "x.md"), "x\n")
	handed := filepath.Join(repo(t), "handed")
	mustSymlinkText(t, root, handed)
	second := repo(t)
	mustWrite(t, filepath.Join(second, "x.md"), "second\n")
	base := filepath.Base(root)
	swapped := strings.Map(func(c rune) rune {
		if u := strings.ToUpper(string(c)); u != string(c) {
			return []rune(u)[0]
		}
		return []rune(strings.ToLower(string(c)))[0]
	}, base)
	variant := filepath.Join(filepath.Dir(root), swapped, "x.md")
	climbing := joinSep(root, "..", base, "x.md")
	x := filepath.Join(root, "x.md")
	r := record(t, root)
	r.at(0)
	inHanded := ResolvedWithinRoot(handed, filepath.Join(handed, "x.md"))
	r.at(1)
	inR := ResolvedWithinRoot(handed, x)
	r.at(2)
	locHanded := locate(handed, filepath.Join(handed, "x.md"))
	r.at(3)
	locR := locate(handed, x)
	if !inHanded || !inR || locHanded != x || locR != x {
		t.Errorf("inside under the handed spelling and under R: %v %v %q %q", inHanded, inR, locHanded, locR)
	}
	// 4 on: the escapes, each decided with no call but the root's own resolution.
	r.at(4)
	if ResolvedWithinRoot(root, variant) {
		t.Error("another case of the root's own spelling: the escape")
	}
	r.at(5)
	if got := writeOf(t, root, variant, "x"); got != outsideVerdict {
		t.Errorf("another case, the write: %+v", got)
	}
	// A climb before entry is the escape on POSIX. Windows reads a candidate by its
	// full-path normalization first, which cancels the climb lexically, so there it is
	// R/x.md, inside, and the write lands there.
	climbWrite := outsideVerdict
	if windows {
		climbWrite = okVerdict
	}
	r.at(6)
	if got := ResolvedWithinRoot(root, climbing); got != windows {
		t.Errorf("a climb before entry: inside only on Windows: %v", got)
	}
	r.at(7)
	if got := writeOf(t, root, climbing, "x"); got != climbWrite {
		t.Errorf("a climb, the write: %+v", got)
	}
	// The handed spelling resolved earlier in this process, then judged from the root.
	r.quiet()
	if got := GuardRoot(handed); got != root {
		t.Errorf("GuardRoot(handed): %q", got)
	}
	if got := locate(handed, filepath.Join(handed, "x.md")); got != x {
		t.Errorf("locate(handed): %q", got)
	}
	r.at(10)
	if ResolvedWithinRoot(root, filepath.Join(handed, "x.md")) {
		t.Error("a spelling this call was not handed: the within-root primitive")
	}
	r.at(11)
	if got := writeOf(t, root, filepath.Join(handed, "x.md"), "x"); got != outsideVerdict {
		t.Errorf("a spelling this call was not handed: the write: %+v", got)
	}
	r.at(12)
	if got := locate(root, filepath.Join(handed, "x.md")); got != "" {
		t.Errorf("a spelling this call was not handed: the location form: %q", got)
	}
	// A second root resolved earlier, then a target under it judged from the first.
	r.quiet()
	if got := locate(second, filepath.Join(second, "x.md")); got != filepath.Join(second, "x.md") {
		t.Errorf("locate(second): %q", got)
	}
	r.at(14)
	if ResolvedWithinRoot(root, filepath.Join(second, "x.md")) {
		t.Error("a root resolved earlier is not held: the within-root primitive")
	}
	r.at(15)
	if got := writeOf(t, root, filepath.Join(second, "x.md"), "x"); got != outsideVerdict {
		t.Errorf("a root resolved earlier is not held: the write: %+v", got)
	}
	r.quiet()
	for _, c := range opCalls(r.calls, 4, 16) {
		// The normalization reads nothing, and on Windows the climb is inside, so its
		// walk makes the calls any inside walk makes.
		if c.fn == "fullPath" || (windows && (c.op == 6 || c.op == 7)) {
			continue
		}
		if !(c.root || (c.fn == "lstat" && c.path == root)) {
			t.Errorf("an escape made a call: %s(%s)", c.fn, c.path)
		}
		if slices.Contains([]int{5, 7, 11, 15}, c.op) {
			t.Errorf("the write family made a call deciding an escape: %s(%s)", c.fn, c.path)
		}
	}
	xContent := "x\n"
	if windows {
		xContent = "x" // the climb's write landed at R/x.md
	}
	wantContent(t, x, xContent, "x.md")
	wantContent(t, filepath.Join(second, "x.md"), "second\n", "the second root's x.md")
}

// walkChildOp is one operation the walk child runs: the within-root primitive, the
// location form, or the plain write, on one root and one path.
type walkChildOp struct {
	Op   string `json:"op"`
	Root string `json:"root"`
	Path string `json:"path"`
}

const walkChildEnv = "LEJI_FSX_WALK_CHILD"

// walkInChild runs ops in a child process killed at the deadline, so a call that
// never returns turns into a red test instead of a hung run. The child is this
// test binary, running TestWalkInChildHelper alone.
func walkInChild(t *testing.T, ops []walkChildOp) []string {
	t.Helper()
	encoded, err := json.Marshal(ops)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), childDeadline)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestWalkInChildHelper$")
	cmd.Env = append(os.Environ(), walkChildEnv+"="+string(encoded))
	out, err := cmd.Output()
	if ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("the child was killed at the %v deadline: a walk never returned", childDeadline)
	}
	if err != nil {
		t.Fatalf("the child failed: %v\n%s", err, out)
	}
	results := []string{}
	for _, line := range strings.Split(string(out), "\n") {
		if body, ok := strings.CutPrefix(line, childMarker); ok {
			results = append(results, body)
		}
	}
	if len(results) != len(ops) {
		t.Fatalf("the child answered %d of %d operations:\n%s", len(results), len(ops), out)
	}
	return results
}

// TestWalkInChildHelper is the child walkInChild runs; outside it, it skips.
func TestWalkInChildHelper(t *testing.T) {
	encoded := os.Getenv(walkChildEnv)
	if encoded == "" {
		t.Skip("runs only as the child of walkInChild")
	}
	var ops []walkChildOp
	if err := json.Unmarshal([]byte(encoded), &ops); err != nil {
		t.Fatal(err)
	}
	for _, o := range ops {
		var answer string
		switch o.Op {
		case "within":
			answer = strconv.FormatBool(ResolvedWithinRoot(o.Root, o.Path))
		case "locate":
			answer = locate(o.Root, o.Path)
		case "write":
			verdict, err := WriteFileGuarded(o.Root, o.Path, "", []byte("x"), WriteOptions{})
			answer = fmt.Sprintf("%+v %v", verdict, err)
		}
		fmt.Println(childMarker + answer)
	}
}

func TestContainmentWalkTheWalkOwnsTheLinkLimits(t *testing.T) {
	chain := func(links int, end string, exists bool) string {
		root := repo(t)
		if exists {
			mustWrite(t, filepath.Join(root, end), "end\n")
		}
		for i := 1; i <= links; i++ {
			target := "c" + strconv.Itoa(i+1)
			if i == links {
				target = end
			}
			mustSymlinkText(t, target, filepath.Join(root, "c"+strconv.Itoa(i)))
		}
		return root
	}
	at := func(root string) []walkChildOp {
		return []walkChildOp{{"locate", root, filepath.Join(root, "c1")}, {"within", root, filepath.Join(root, "c1")}}
	}
	existing := chain(64, "end.md", true)
	if got := walkInChild(t, at(existing)); !slices.Equal(got, []string{filepath.Join(existing, "end.md"), "true"}) {
		t.Errorf("an existing chain of 64: %v", got)
	}
	dangling := chain(255, "missing.md", false)
	if got := walkInChild(t, at(dangling)); !slices.Equal(got, []string{filepath.Join(dangling, "missing.md"), "true"}) {
		t.Errorf("a dangling chain of 255: %v", got)
	}
	over := chain(256, "missing.md", false)
	if got := walkInChild(t, at(over)); !slices.Equal(got, []string{"", "false"}) {
		t.Errorf("a dangling chain of 256: %v", got)
	}
	loops := repo(t)
	mustWrite(t, filepath.Join(loops, "f.md"), "f\n")
	mustSymlinkText(t, "q", filepath.Join(loops, "p"))
	mustSymlinkText(t, "p", filepath.Join(loops, "q"))
	mustSymlinkText(t, joinSep("missing", "..", "a.md"), filepath.Join(loops, "a.md"))
	mustSymlinkText(t, joinSep("missing", "..", "g", "y"), filepath.Join(loops, "g"))
	ops := []walkChildOp{}
	want := []string{}
	refused := fmt.Sprintf("%+v %v", unresolvableVerdict, nil)
	for _, rel := range []string{"p", "a.md", "g", filepath.Join("g", "z.md")} {
		ops = append(ops, walkChildOp{"within", loops, filepath.Join(loops, rel)}, walkChildOp{"write", loops, filepath.Join(loops, rel)})
		want = append(want, "false", refused)
	}
	if got := walkInChild(t, ops); !slices.Equal(got, want) {
		t.Errorf("a loop of existing links and the self-referential dangling shapes are refused: %v", got)
	}
}

func TestContainmentWalkTheExclusiveCreateAndTheVerifiedReadUnderALinkOutOfTheRoot(t *testing.T) {
	root := repo(t)
	away := outside(t)
	mustWrite(t, filepath.Join(away, "x.md"), "outside\n")
	mustSymlinkText(t, away, filepath.Join(root, "out"))
	if got := exclusiveOf(t, root, filepath.Join(root, "out", "x.md")); got != outsideVerdict {
		t.Errorf("something stands at the outside location: the escape, not exists: %+v", got)
	}
	if got := readOf(root, filepath.Join(root, "out")); got != readOutside {
		t.Errorf("a link to an outside directory: %+v", got)
	}
	wantContent(t, filepath.Join(away, "x.md"), "outside\n", "outside")
}

func TestContainmentWalkTheDirectoryWalksClassifyBeforeFollowing(t *testing.T) {
	root := repo(t)
	away := outside(t)
	mustWrite(t, filepath.Join(away, "a.md"), "a\n")
	docs := filepath.Join(root, "docs")
	mustWrite(t, filepath.Join(docs, "tree", "own.md"), "own\n")
	mustWrite(t, filepath.Join(docs, "inner", "b.md"), "b\n")
	mustWrite(t, filepath.Join(docs, "inner", "sub", "c.md"), "c\n")
	mustSymlinkText(t, away, filepath.Join(docs, "outdir"))
	mustSymlinkText(t, away, filepath.Join(docs, "tree", "linkout"))
	mustSymlinkText(t, joinSep("..", "inner"), filepath.Join(docs, "tree", "linkin"))
	mustSymlinkText(t, "inner", filepath.Join(docs, "alias"))
	r := record(t, root)
	r.at(0)
	outdir := WalkMd(root, "docs/outdir", nil)
	r.at(1)
	tree := WalkMd(root, "docs/tree", nil)
	r.at(2)
	alias := WalkMd(root, "docs/alias", nil)
	r.quiet()
	if len(outdir) != 0 {
		t.Errorf("a declared path linked to an outside directory: %v", outdir)
	}
	if !slices.Equal(tree, []string{"docs/tree/own.md"}) {
		t.Errorf("link children are neither listed nor descended: %v", tree)
	}
	if !slices.Equal(alias, []string{"docs/alias/b.md", "docs/alias/sub/c.md"}) {
		t.Errorf("a contained link: its files, as declared: %v", alias)
	}
	assertContained(t, r.calls, root, away, "the directory walks")
}

func TestContainmentWalkAnUnsettledWalkWithholdsEveryLaterCall(t *testing.T) {
	root := repo(t)
	mustWrite(t, filepath.Join(root, "real.md"), "real\n")
	mustWrite(t, filepath.Join(root, "regular"), "regular\n")
	mustWrite(t, filepath.Join(root, "victim.md"), "victim\n")
	mustSymlinkText(t, "real.md", filepath.Join(root, "flaky"))
	mustSymlinkText(t, "loop", filepath.Join(root, "loop"))
	mustSymlinkText(t, joinSep("regular", "..", "victim.md"), filepath.Join(root, "probe"))
	mustSymlinkText(t, joinSep("regular", "."), filepath.Join(root, "probe2"))
	closed := filepath.Join(root, "closed")
	mustWrite(t, filepath.Join(closed, "x.md"), "x\n")
	type shape struct {
		what, candidate string
		finalLink       bool
	}
	shapes := []shape{
		{"an unreadable link", filepath.Join(root, "flaky"), true},
		{"under an unreadable link", filepath.Join(root, "flaky", "new.md"), false},
		{"a loop", filepath.Join(root, "loop"), true},
		{"under a loop", filepath.Join(root, "loop", "new.md"), false},
		{"a name under a regular file", joinSep(root, "real.md", "child.md"), false},
		{"a link stepping back out of a file", filepath.Join(root, "probe"), true},
		{"under it", filepath.Join(root, "probe", "new.md"), false},
		{"a link to a file and a dot", filepath.Join(root, "probe2"), true},
		{"under it", filepath.Join(root, "probe2", "new.md"), false},
	}
	if !windows {
		// Raw text candidates, absolute and relative to the working directory: Windows
		// normalizes both before any call, so there they are ordinary paths.
		for _, text := range []string{"regular/../victim.md", "regular/."} {
			shapes = append(shapes, shape{"the raw " + text, root + "/" + text, false}, shape{"the relative " + text, text, false})
		}
	}
	closedSkip := windows || os.Geteuid() == 0
	if !closedSkip {
		shapes = append(shapes, shape{"under a directory the run cannot search", filepath.Join(closed, "x.md"), false})
		if err := os.Chmod(closed, 0o000); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(closed, 0o700) }()
	}
	t.Chdir(root)
	r := record(t, root)
	r.failOn("readlink", filepath.Join(root, "flaky"), syscall.EIO)
	for i, s := range shapes {
		r.at(i*5 + 0)
		if ResolvedWithinRoot(root, s.candidate) {
			t.Errorf("%s: the within-root primitive", s.what)
		}
		r.at(i*5 + 1)
		if got := writeOf(t, root, s.candidate, "x"); got != unresolvableVerdict {
			t.Errorf("%s: the plain write: %+v", s.what, got)
		}
		r.at(i*5 + 2)
		want := unresolvableVerdict
		if s.finalLink {
			want = existsVerdict
		}
		if got := exclusiveOf(t, root, s.candidate); got != want {
			t.Errorf("%s: the exclusive write: %+v, want %+v", s.what, got, want)
		}
		r.at(i*5 + 3)
		if got := readOf(root, s.candidate); got != readUnverifiable {
			t.Errorf("%s: the verified read, never a thrown error: %+v", s.what, got)
		}
		r.at(i*5 + 4)
		if got := locate(root, s.candidate); got != "" {
			t.Errorf("%s: the location form: %q", s.what, got)
		}
		r.quiet()
		assertNoLaterCall(t, opCalls(r.calls, i*5, i*5+5), s.what)
	}
	for _, c := range r.calls {
		if strings.HasSuffix(c.path, "victim.md") {
			t.Errorf("a call named victim.md: %s(%s)", c.fn, c.path)
		}
	}
	wantContent(t, filepath.Join(root, "victim.md"), "victim\n", "victim.md is unchanged")
	wantContent(t, filepath.Join(root, "regular"), "regular\n", "regular is unchanged")
	if closedSkip {
		t.Log("the closed-directory row did not run: Windows denies by ACE, and root traverses a closed directory")
	}
}

func TestContainmentWalkOneCandidateSpellingReadAsThePlatformReadsIt(t *testing.T) {
	root := repo(t)
	away := outside(t)
	mustMkdir(t, filepath.Join(root, "sub", "deep"))
	mustWrite(t, filepath.Join(root, "sub", "target"), "t\n")
	mustSymlinkText(t, joinSep("sub", "deep"), filepath.Join(root, "alias"))
	mustSymlinkText(t, away, filepath.Join(root, "target"))
	rel := joinSep("alias", "..", "target")
	raw := root + string(filepath.Separator) + rel
	t.Chdir(root)
	r := record(t, root)
	r.at(0)
	relWithin := ResolvedWithinRoot(root, rel)
	r.at(1)
	rawWithin := ResolvedWithinRoot(root, raw)
	r.at(2)
	relAt := locate(root, rel)
	r.at(3)
	rawAt := locate(root, raw)
	r.quiet()
	if windows {
		if relWithin || rawWithin || relAt != "" || rawAt != "" {
			t.Errorf("normalized to the root-level link out: the escape: %v %v %q %q", relWithin, rawWithin, relAt, rawAt)
		}
		for _, c := range r.calls {
			if isUnder(c.path, filepath.Join(root, "sub")) {
				t.Errorf("%s names %s", c.fn, c.path)
			}
		}
		assertContained(t, r.calls, root, away, "the Windows reading")
		return
	}
	inside := filepath.Join(root, "sub", "target")
	if !relWithin || !rawWithin || relAt != inside || rawAt != inside {
		t.Errorf("read through the link, as the kernel reads it: %v %v %q %q", relWithin, rawWithin, relAt, rawAt)
	}
	for op, how := range []string{"relative", "absolute"} {
		seen := []string{}
		for _, c := range opCalls(r.calls, op, op+1) {
			if !c.root && !(c.fn == "lstat" && c.path == root) {
				seen = append(seen, c.fn+" "+c.path)
			}
		}
		want := []string{
			"lstat " + filepath.Join(root, "alias"),
			"readlink " + filepath.Join(root, "alias"),
			"lstat " + filepath.Join(root, "sub"),
			"lstat " + filepath.Join(root, "sub", "deep"),
			"lstat " + filepath.Join(root, "sub", "target"),
		}
		if !slices.Equal(seen, want) {
			t.Errorf("the walk's own calls, in order (%s): %v", how, seen)
		}
	}
	for _, c := range r.calls {
		if isUnder(c.path, filepath.Join(root, "target")) {
			t.Errorf("a call names the root-level target: %s(%s)", c.fn, c.path)
		}
	}
}

// Go's fsx tests cannot import the links package (it imports fsx), so this hands the
// within-root primitive the candidate the link resolver builds: the cleaned join of the
// document's directory and the target.
func TestContainmentWalkAMarkdownLinkSpelledOutsideTheRootNamesNothingOutside(t *testing.T) {
	parent := repo(t)
	root := filepath.Join(parent, "repo")
	away := filepath.Join(parent, "outside")
	mustWrite(t, filepath.Join(root, "docs", "x.md"), "x\n")
	mustWrite(t, filepath.Join(away, "x.md"), "outside\n")
	docs := filepath.Join(root, "docs")
	r := record(t, root)
	r.at(0)
	out := ResolvedWithinRoot(root, filepath.Join(docs, "../../outside/x.md"))
	r.at(1)
	back := ResolvedWithinRoot(root, filepath.Join(docs, "../../outside/../repo/docs/x.md"))
	r.quiet()
	if out || !back {
		t.Errorf("the first is the escape, the second under the root: %v %v", out, back)
	}
	assertContained(t, r.calls, root, away, "the link scan")
}

func TestContainmentWalkCaseRecoveryListsOnlyUnderTheRoot(t *testing.T) {
	root := repo(t)
	target := filepath.Join(root, "a", "b", "c", "d", "e.md")
	mustWrite(t, target, "e\n")
	r := record(t, root)
	r.at(0)
	within := ResolvedWithinRoot(root, target)
	r.at(1)
	written := writeOf(t, root, target, "f\n")
	r.at(2)
	read := readOf(root, target)
	r.at(3)
	at := locate(root, target)
	r.quiet()
	if !within || written != okVerdict || read != (readSummary{Status: "regular", Real: target}) || at != target {
		t.Errorf("five levels deep: %v %+v %+v %q", within, written, read, at)
	}
	for _, c := range r.calls {
		if c.fn == "readDir" && !c.root && !isUnder(c.path, root) {
			t.Errorf("a listing outside the root's own resolution: %s", c.path)
		}
	}
	// The verified read's own open is among the recorded calls, so the predicates below
	// hold over it too.
	if !slices.ContainsFunc(opCalls(r.calls, 2, 3), func(c recordedCall) bool { return c.fn == "open" && c.path == target }) {
		t.Error("the verified read's open is recorded")
	}
	assertContained(t, r.calls, root, "", "five levels deep")
}

func TestContainmentWalkAnUnsearchableOutsideDirectoryChangesNothing(t *testing.T) {
	if windows {
		t.Skip("POSIX only")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: a closed directory is still traversable")
	}
	_, root, away := besideRepo(t)
	if err := os.Chmod(away, 0o000); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(away, 0o700) }()
	judgeOutsideAndBack(t, root, "the outside directory unsearchable")
}

// mklinkJunction makes a Windows junction at link to target.
func mklinkJunction(t *testing.T, target, link string) {
	t.Helper()
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J %s %s: %v\n%s", link, target, err, out)
	}
}

func TestContainmentWalkWindowsVolumesAndPrefixes(t *testing.T) {
	skipUnlessWindows(t)
	root := repo(t)
	mustWrite(t, filepath.Join(root, "x.md"), "x\n")
	drive := root[:2]
	other := "C:"
	if strings.EqualFold(drive, "C:") {
		other = "D:"
	}
	escapes := []string{
		other + `\x.md`,
		`\\server\share\x.md`,
		drive + "x.md",
		`\\?\UNC\server\share\x`,
		`\\.\` + drive + `\x`,
		`\\?\Volume{00000000-0000-0000-0000-000000000000}\x`,
	}
	// The plain call stores the last row's absolute target with its `..` folded: the link
	// is the in-root link the folded text names.
	inside := []string{root[2:] + `\x.md`, `\\?\` + root + `\x.md`, `\??\` + root + `\x.md`, root + `\gone\..\x.md`}
	for i, text := range append(slices.Clone(escapes), inside...) {
		at := filepath.Join(root, "l"+strconv.Itoa(i))
		mustSymlinkText(t, text, at)
		want := ""
		if i >= len(escapes) {
			want = filepath.Join(root, "x.md")
		}
		if got := locate(root, at); got != want {
			t.Errorf("%s: the location form: %q, want %q", text, got, want)
		}
		if got := ResolvedWithinRoot(root, at); got != (want != "") {
			t.Errorf("%s: the within-root primitive: %v", text, got)
		}
	}
}

func TestContainmentWalkWindowsJunctionsAreLinks(t *testing.T) {
	skipUnlessWindows(t)
	root := repo(t)
	away := outside(t)
	mustMkdir(t, filepath.Join(root, "docs"))
	mustWrite(t, filepath.Join(root, "sub", "a.md"), "a\n")
	mklinkJunction(t, filepath.Join(root, "docs"), filepath.Join(away, "back"))
	mklinkJunction(t, away, filepath.Join(root, "docs", "probe"))
	mklinkJunction(t, away, filepath.Join(root, "docs", "out"))
	mklinkJunction(t, filepath.Join(root, "sub"), filepath.Join(root, "j"))
	through := filepath.Join(root, "docs", "probe", "back", "x.md")
	if ResolvedWithinRoot(root, through) {
		t.Error("out through a junction and back")
	}
	if got := writeOf(t, root, through, "x"); got != outsideVerdict {
		t.Errorf("the write out and back: %+v", got)
	}
	if got := WalkMd(root, "docs/probe", nil); len(got) != 0 {
		t.Errorf("the declared-path walk lists nothing through it: %v", got)
	}
	if ResolvedWithinRoot(root, filepath.Join(root, "docs", "out")) {
		t.Error("a final junction out")
	}
	if got, err := RmGuarded(root, filepath.Join(root, "docs", "out"), ""); err != nil || got != outsideVerdict {
		t.Errorf("and its clear: %+v, %v", got, err)
	}
	if _, err := os.Stat(away); err != nil {
		t.Errorf("the outside directory stands: %v", err)
	}
	if got := locate(root, filepath.Join(root, "j", "a.md")); got != filepath.Join(root, "sub", "a.md") {
		t.Errorf("a contained junction: %q", got)
	}
	if got := writeOf(t, root, filepath.Join(root, "j", "new.md"), "n"); got != okVerdict {
		t.Errorf("the write through a contained junction: %+v", got)
	}
	wantContent(t, filepath.Join(root, "sub", "new.md"), "n", "the write lands at its target")
	if got := WalkMd(root, "j", nil); !slices.Equal(got, []string{"j/a.md", "j/new.md"}) {
		t.Errorf("the declared junction yields its files as declared: %v", got)
	}
	// A root reached through a junction, or below one, resolves to where it leads.
	via := filepath.Join(away, "via")
	mustMkdir(t, filepath.Join(root, "sub", "deep"))
	mklinkJunction(t, root, via)
	if got := GuardRoot(via); got != root {
		t.Errorf("a root given as a junction: %q, want %q", got, root)
	}
	if got, want := GuardRoot(filepath.Join(via, "sub", "deep")), filepath.Join(root, "sub", "deep"); got != want {
		t.Errorf("a root below a junction: %q, want %q", got, want)
	}
	logRootResolution(t, root, via, away)
}

// logRootResolution logs what the root's own resolution answers on this machine, and
// asserts nothing: a plain root and a junction root, each resolved and its answer
// resolved again; the fixture roots beside the resolved root; a path that does not
// exist; a root past 260 characters; and a directory link to a directory whose name ends
// in a dot, beside a sibling without the dot, resolved three times and written under, with
// the spellings the walk holds for it. Each line carries every answer the resolution
// gave and every spelling the full-path reading was handed since the line before.
func logRootResolution(t *testing.T, root, via, away string) {
	t.Helper()
	base, fixture := outside(t), realTempDir(t)
	resolve, full := evalSymlinks, fullPath
	t.Cleanup(func() { evalSymlinks, fullPath = resolve, full })
	var answers, spellings []string
	evalSymlinks = func(p string) (string, error) {
		got, err := resolve(p)
		answers = append(answers, fmt.Sprintf("%s: %q, %v", p, got, err))
		return got, err
	}
	fullPath = func(p string) (string, error) {
		spellings = append(spellings, p)
		return full(p)
	}
	logged := func(format string, args ...any) {
		t.Logf(format+"\n\tresolutions: %q\n\tfull-path readings: %q", append(args, answers, spellings)...)
		answers, spellings = nil, nil
	}
	for _, given := range []string{root, via} {
		once, _ := evalSymlinks(given)
		_, _ = evalSymlinks(once)
		guarded := GuardRoot(given)
		logged("%s: GuardRoot %q, and of that %q", given, guarded, GuardRoot(guarded))
	}
	logged("fixture roots: filepath.EvalSymlinks %q, GuardRoot of it %q; repo %q, GuardRoot of it %q", fixture, GuardRoot(fixture), root, GuardRoot(root))
	_, err := evalSymlinks(filepath.Join(root, "missing", "x.md"))
	logged("a missing path: %v; os.IsNotExist: %v", err, os.IsNotExist(err))

	long := filepath.Join(away, strings.Repeat("l", 100), strings.Repeat("o", 100), strings.Repeat("n", 100))
	if err := os.MkdirAll(long, 0o755); err != nil {
		t.Logf("the root past 260 characters was not made: %v", err)
	} else {
		guarded := GuardRoot(long)
		verdict, err := WriteFileGuarded(guarded, filepath.Join(guarded, "x.md"), "", []byte("x"), WriteOptions{})
		_, landed := os.Stat(filepath.Join(long, "x.md"))
		logged("a root of %d bytes: GuardRoot %q, the plain spelling %v; a write under it %+v, %v; landed under it %v", len(long), guarded, guarded == long, verdict, err, landed == nil)
	}

	dotted, sibling, link := filepath.Join(base, "repo."), filepath.Join(base, "repo"), filepath.Join(away, "dotted")
	if err := os.Mkdir(verbatim(dotted), 0o755); err != nil {
		t.Logf("the directory %s was not made: %v", dotted, err)
		return
	}
	t.Cleanup(func() { _ = os.RemoveAll(verbatim(dotted)) })
	mustMkdir(t, sibling)
	if err := os.WriteFile(verbatim(filepath.Join(dotted, "marker")), []byte("dotted\n"), 0o644); err != nil {
		t.Logf("the marker in %s was not written: %v", dotted, err)
		return
	}
	// A directory link whose target keeps its trailing dot: the runtime's call stores
	// an extended-length target as written.
	if err := os.Symlink(verbatim(dotted), link); err != nil {
		t.Logf("the link %s to %s was not made: %v", link, verbatim(dotted), err)
		return
	}
	stored, err := os.Readlink(link)
	_, reached := os.Stat(filepath.Join(link, "marker"))
	t.Logf("the link %s stores %q (%v); it reaches the dotted directory's marker: %v", link, stored, err, reached == nil)
	if reached != nil {
		return
	}
	for i := 1; i <= 3; i++ {
		_, standing := standingRoot(link, false)
		logged("%s: standingRoot, call %d: %v", link, i, standing)
	}
	held := GuardRoot(link)
	logged("%s: GuardRoot %q; the walk holds %+v", link, held, heldSpellings(held, held))
	verdict, err := WriteFileGuarded(held, filepath.Join(held, "x.md"), "", []byte("x"), WriteOptions{})
	logged("a write under the root as given: %+v, %v", verdict, err)
	verdict, err = WriteFileGuarded(held, filepath.Join(sibling, "y.md"), "", []byte("y"), WriteOptions{})
	logged("a write spelled through the sibling: %+v, %v", verdict, err)
	within := ResolvedWithinRoot(link, filepath.Join(link, "x.md"))
	logged("ResolvedWithinRoot under the root as given: %v", within)
	t.Logf("the dotted directory holds %v; the sibling %v; their parent %v; the link's parent %v",
		namesIn(t, verbatim(dotted)), namesIn(t, sibling), namesIn(t, base), namesIn(t, away))
}

func TestContainmentWalkWindowsRefusesADotDotAfterANameInATargetText(t *testing.T) {
	skipUnlessWindows(t)
	tree := func(m string) string {
		root := repo(t)
		away := outside(t)
		docs := filepath.Join(root, "docs")
		mustMkdir(t, filepath.Join(docs, "sub", "deep", "b"))
		mustWrite(t, filepath.Join(docs, "sub", "escape", "secret.md"), "inside\n")
		mustWrite(t, filepath.Join(docs, "regular"), "r\n")
		mustWrite(t, filepath.Join(docs, "x.md"), "x\n")
		mustSymlinkText(t, filepath.Join("sub", "deep"), filepath.Join(docs, "a"))
		mustSymlinkText(t, away, filepath.Join(docs, "escape"))
		switch m {
		case "junction":
			mklinkJunction(t, filepath.Join(docs, "sub"), filepath.Join(docs, "m"))
		case "symlink":
			mustSymlinkText(t, "sub", filepath.Join(docs, "m"))
		case "dir":
			mustMkdir(t, filepath.Join(docs, "m"))
		}
		return root
	}
	refused := [][2]string{
		{"junction", `m\..\x.md`},
		{"symlink", `m\..\x.md`},
		{"dir", `m\..\x.md`},
		{"missing", `m\..\x.md`},
		{"dir", `regular\..\x.md`},
		{"dir", `a\b\..\..\escape\secret.md`},
		{"dir", `a\.\..\escape\secret.md`},
		{"dir", `regular\child\..\..\escape\x`},
		{"dir", strings.Repeat("t", 300) + `\..\escape\x`},
		{"dir", `..\docs\a\..\x.md`},
	}
	for _, c := range refused {
		root := tree(c[0])
		l := filepath.Join(root, "docs", "l")
		mustSymlinkText(t, c[1], l)
		r := record(t, root)
		for i, candidate := range []string{l, filepath.Join(l, "new.md")} {
			what := fmt.Sprintf("%s (%s), %s", c[1], c[0], candidate)
			r.at(i)
			if ResolvedWithinRoot(root, candidate) {
				t.Errorf("%s: the within-root primitive", what)
			}
			if got := writeOf(t, root, candidate, "x"); got != unresolvableVerdict {
				t.Errorf("%s: the plain write: %+v", what, got)
			}
			want := existsVerdict
			if i == 1 {
				want = unresolvableVerdict
			}
			if got := exclusiveOf(t, root, candidate); got != want {
				t.Errorf("%s: the exclusive write: %+v", what, got)
			}
			if got := readOf(root, candidate); got != readUnverifiable {
				t.Errorf("%s: the verified read: %+v", what, got)
			}
			if got := locate(root, candidate); got != "" {
				t.Errorf("%s: the location form: %q", what, got)
			}
		}
		r.quiet()
		docs := filepath.Join(root, "docs")
		for _, call := range r.calls {
			if call.root || call.fn == "fullPath" || !isUnder(call.path, docs) {
				continue
			}
			below := strings.TrimPrefix(call.path, docs)
			below = strings.TrimPrefix(below, `\`)
			if below != "" && below != "l" && !strings.HasPrefix(below, `l\`) {
				t.Errorf("%s: a call after the text was read: %s(%s)", c[1], call.fn, call.path)
			}
		}
		if _, err := os.Lstat(filepath.Join(root, "docs", "sub", "escape", "new.md")); err == nil {
			t.Errorf("%s: written through the refused text", c[1])
		}
	}
	for _, text := range []string{`..\x.md`, `.\..\x.md`, `..\.\x.md`} {
		root := tree("dir")
		l := filepath.Join(root, "docs", "sub", "up")
		mustSymlinkText(t, text, l)
		if got := locate(root, l); got != filepath.Join(root, "docs", "x.md") {
			t.Errorf("%s: a leading run climbs: %q", text, got)
		}
		if got := writeOf(t, root, l, "w"); got != okVerdict {
			t.Errorf("%s: the write: %+v", text, got)
		}
		wantContent(t, filepath.Join(root, "docs", "x.md"), "w", text+": the write lands")
	}
}

func TestContainmentWalkALinkRetargetedBetweenTwoCallsCannotReachOutside(t *testing.T) {
	for _, retarget := range []string{"out and back", "dangling out"} {
		_, root, away := besideRepo(t)
		alias := filepath.Join(root, "docs", "alias")
		mustSymlinkText(t, "sub", alias)
		target := filepath.Join(alias, "existing.md")
		second := joinSep("..", "..", "elsewhere", "..", "repo", "docs", "sub")
		if retarget == "dangling out" {
			second = joinSep("..", "..", "elsewhere", "gone")
		}
		r := record(t, root)
		r.at(0)
		first := ResolvedWithinRoot(root, target)
		r.at(1)
		firstWrite := writeOf(t, root, target, "first\n")
		r.quiet()
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
		mustSymlinkText(t, second, alias)
		r.at(3)
		then := ResolvedWithinRoot(root, target)
		r.at(4)
		thenWrite := writeOf(t, root, target, "second\n")
		r.at(5)
		thenRead := readOf(root, target)
		r.at(6)
		thenAt := locate(root, target)
		r.quiet()
		if !first || firstWrite != okVerdict {
			t.Errorf("%s: judged inside and written through: %v %+v", retarget, first, firstWrite)
		}
		refusal, readRefusal := outsideVerdict, readOutside
		if retarget == "out and back" {
			refusal, readRefusal = outAndBackVerdict, readOutAndBack
		}
		if then || thenWrite != refusal || thenRead != readRefusal || thenAt != "" {
			t.Errorf("%s: then refused: %v %+v %+v %q", retarget, then, thenWrite, thenRead, thenAt)
		}
		wantContent(t, filepath.Join(root, "docs", "sub", "existing.md"), "first\n", retarget)
		assertContained(t, opCalls(r.calls, 3, 7), root, away, retarget+": the second round")
	}
}

func TestContainmentWalkTheWalkOwnsTheTrailingSeparator(t *testing.T) {
	root := repo(t)
	away := outside(t)
	sep := string(filepath.Separator)
	mustWrite(t, filepath.Join(root, "file"), "x\n")
	mustSymlinkText(t, filepath.Join(away, "none.md"), filepath.Join(root, "dl"))
	if !ResolvedWithinRoot(root, spelled(root, "file"+sep)) {
		t.Error("file/: inside")
	}
	if got := locate(root, spelled(root, "file"+sep)); got != filepath.Join(root, "file") {
		t.Errorf("file/: its location: %q", got)
	}
	if got := writeOf(t, root, spelled(root, "file"+sep), "y"); got != okVerdict {
		t.Errorf("file/: the plain write: %+v", got)
	}
	wantContent(t, filepath.Join(root, "file"), "y", "file/: the plain write writes the file")
	if ResolvedWithinRoot(root, spelled(root, "dl"+sep)) {
		t.Error("dl/: the escape")
	}
	if got := writeOf(t, root, spelled(root, "dl"+sep), "y"); got != outsideVerdict {
		t.Errorf("dl/: the plain write: %+v", got)
	}
	if got := locate(root, spelled(root, "new"+sep)); got != filepath.Join(root, "new") {
		t.Errorf("new/: not yet created: %q", got)
	}
	for _, rel := range []string{"file" + sep, "dl" + sep} {
		if got := exclusiveOf(t, root, spelled(root, rel)); got != existsVerdict {
			t.Errorf("%s: the exclusive create: %+v", rel, got)
		}
	}
	mustBeEmpty(t, away, "nothing outside")
}

func TestContainmentWalkWindowsClassifiesByTheDirectoryListing(t *testing.T) {
	skipUnlessWindows(t)
	root := repo(t)
	mustWrite(t, filepath.Join(root, "longdirectoryname", "a.md"), "a\n")
	mustWrite(t, filepath.Join(root, "sub", "a.md"), "a\n")
	mklinkJunction(t, filepath.Join(root, "sub"), filepath.Join(root, "j"))
	mustSymlinkText(t, "sub", filepath.Join(root, "s"))
	r := record(t, root)
	r.at(0)
	j := locate(root, filepath.Join(root, "j", "a.md"))
	r.at(1)
	s := locate(root, filepath.Join(root, "s", "a.md"))
	r.quiet()
	if want := filepath.Join(root, "sub", "a.md"); j != want || s != want {
		t.Errorf("a junction and a symbolic link are followed: %q %q", j, s)
	}
	readJunction := false
	for _, c := range r.calls {
		if c.fn == "findFirstFile" && c.path != filepath.Join(root, "j") && c.path != filepath.Join(root, "s") {
			t.Errorf("findFirstFile names an entry without the reparse attribute: %s", c.path)
		}
		readJunction = readJunction || (c.fn == "readlink" && c.path == filepath.Join(root, "j"))
	}
	if !readJunction {
		t.Error("the junction is read")
	}
	// An 8.3 spelling of a directory below the root is an alias the listing does not hold.
	// The name is given relative to the root and unquoted: a quote the runtime escapes for
	// cmd comes back as the answer.
	shortCmd := exec.Command("cmd", "/c", "for %I in (longdirectoryname) do @echo %~sI")
	shortCmd.Dir = root
	out, _ := shortCmd.Output()
	short := filepath.Base(strings.TrimSpace(string(out)))
	// An answer with no short form (the long name, or nothing) means this volume makes none.
	if !strings.Contains(short, "~") {
		t.Log("the short-name row did not run: this volume makes no short names")
	} else {
		if got := locate(root, filepath.Join(root, short, "a.md")); got != "" {
			t.Errorf("an 8.3 alias is unsettled: %q", got)
		}
		if ResolvedWithinRoot(root, filepath.Join(root, short, "a.md")) {
			t.Error("an 8.3 alias: the within-root primitive")
		}
	}
	// A directory the run can traverse but not list.
	closed := filepath.Join(root, "closed")
	mustWrite(t, filepath.Join(closed, "x.md"), "x\n")
	deny, err := exec.Command("icacls", closed, "/deny", "*S-1-1-0:(RD)").CombinedOutput()
	defer func() { _ = exec.Command("icacls", closed, "/remove:d", "*S-1-1-0").Run() }()
	if err != nil {
		t.Skipf("icacls refused the deny entry: %s", deny)
	}
	if listsAnyway(closed) {
		t.Log("the unlistable-directory row did not run: " + denyIgnored)
		return
	}
	if ResolvedWithinRoot(root, filepath.Join(closed, "x.md")) {
		t.Error("an unlistable directory")
	}
	if got := writeOf(t, root, filepath.Join(closed, "x.md"), "y"); got != unresolvableVerdict {
		t.Errorf("an unlistable directory, the write: %+v", got)
	}
}

func TestContainmentWalkWindowsRefusesAReservedDeviceNameByText(t *testing.T) {
	skipUnlessWindows(t)
	names := []string{"NUL", "nul.txt", "Con", "AUX .md", "prn.", "COM1", "com9.log", "COM\u00b3", "LPT\u00b9", "CONIN$", "conout$", "NUL:x", "CON\u0131N$"}
	root := repo(t)
	docs := filepath.Join(root, "docs")
	mustWrite(t, filepath.Join(docs, "regular"), "r\n")
	candidates := []string{}
	for i, name := range names {
		mustSymlinkText(t, name, filepath.Join(docs, "dev"+strconv.Itoa(i)))
		candidates = append(candidates, filepath.Join(docs, "dev"+strconv.Itoa(i)), docs+`\`+name, docs+`\new\`+name)
	}
	mustSymlinkText(t, `regular\NUL`, filepath.Join(docs, "devr"))
	mustLinkAsWritten(t, docs+`\NUL`, filepath.Join(docs, "deva"))
	candidates = append(candidates, docs+`\regular\NUL`, docs+`\regular\con.txt`, filepath.Join(docs, "devr"), filepath.Join(docs, "deva"),
		strings.ToUpper(root[:1])+":NUL", strings.ToLower(root[:1])+":con.txt")
	r := record(t, root)
	for i, candidate := range candidates {
		r.at(i)
		if ResolvedWithinRoot(root, candidate) {
			t.Errorf("%s: the within-root primitive", candidate)
		}
		if got := writeOf(t, root, candidate, "x"); got != unresolvableVerdict {
			t.Errorf("%s: the plain write: %+v", candidate, got)
		}
		if got := readOf(root, candidate); got != readUnverifiable {
			t.Errorf("%s: the verified read: %+v", candidate, got)
		}
		if got := locate(root, candidate); got != "" {
			t.Errorf("%s: the location form: %q", candidate, got)
		}
	}
	r.quiet()
	reserved := func(path string) bool {
		_, _, tail := splitRootWin(path)
		for _, n := range splitNames(tail) {
			if reservedDeviceName(n) {
				return true
			}
		}
		return false
	}
	for _, c := range r.calls {
		if c.root {
			continue
		}
		if c.fn == "fullPath" {
			// Rule 1's normalization would turn a final device name into the device path,
			// so it never sees one.
			if reserved(c.path) {
				t.Errorf("the normalization was handed a reserved device name: %s", c.path)
			}
			continue
		}
		if isUnder(c.path, root) && reserved(c.path[len(root):]) {
			t.Errorf("%s names a reserved device name: %s", c.fn, c.path)
		}
	}
	// The device root on its own is the escape by its prefix, before any normalization.
	device := `\\.\NUL`
	r.at(len(candidates))
	if ResolvedWithinRoot(root, device) {
		t.Error(`\\.\NUL: the within-root primitive`)
	}
	if got := writeOf(t, root, device, "x"); got != outsideVerdict {
		t.Errorf(`\\.\NUL: the plain write: %+v`, got)
	}
	if got := readOf(root, device); got != readOutside {
		t.Errorf(`\\.\NUL: the verified read: %+v`, got)
	}
	if got := locate(root, device); got != "" {
		t.Errorf(`\\.\NUL: the location form: %q`, got)
	}
	r.quiet()
	for _, c := range opCalls(r.calls, len(candidates), len(candidates)+1) {
		if c.fn == "fullPath" && c.path == device {
			t.Errorf(`\\.\NUL reached the normalization`)
		}
	}
	// A link stored as the device leaves the root for it: the escape.
	stored := filepath.Join(docs, "device")
	mustSymlinkText(t, device, stored)
	if ResolvedWithinRoot(root, stored) {
		t.Error("a link stored as a device")
	}
	if got := writeOf(t, root, stored, "x"); got != outsideVerdict {
		t.Errorf("a link stored as a device: the write: %+v", got)
	}
	if got := readOf(root, stored); got != readOutside {
		t.Errorf("a link stored as a device: the read: %+v", got)
	}
	if got := locate(root, stored); got != "" {
		t.Errorf("a link stored as a device: the location form: %q", got)
	}
	// Names the rule does not reserve are ordinary not-yet-created targets.
	for _, name := range []string{"COM10", "CONSOLE", "nul_", ".nul", "LPT"} {
		if !ResolvedWithinRoot(root, filepath.Join(docs, name)) {
			t.Errorf("%s: inside", name)
		}
		if got := writeOf(t, root, filepath.Join(docs, name), name); got != okVerdict {
			t.Errorf("%s: the write: %+v", name, got)
		}
		wantContent(t, filepath.Join(docs, name), name, name)
	}
}

func TestContainmentWalkTheMetadataExceptionReadsOnlyTheWalk(t *testing.T) {
	root := repo(t)
	away := outside(t)
	mustMkdir(t, filepath.Join(root, "sub", "deep"))
	mustWrite(t, filepath.Join(root, "sub", ".leji", ".gitignore"), "inner\n")
	mustWrite(t, filepath.Join(away, ".gitignore"), "outside\n")
	mustSymlinkText(t, joinSep("sub", "deep"), filepath.Join(root, "alias"))
	mustSymlinkText(t, away, filepath.Join(root, ".leji"))
	candidate := joinSep(root, "alias", "..", ".leji", ".gitignore")
	r := record(t, root)
	r.at(0)
	written := writeOf(t, root, candidate, "written\n")
	r.at(1)
	read := readOf(root, candidate)
	r.quiet()
	lejiDir := filepath.Join(root, ".leji")
	if windows {
		if written != outsideVerdict || read != readOutside {
			t.Errorf("normalized to the root .leji, linked out: the escape: %+v %+v", written, read)
		}
	} else {
		inner := filepath.Join(root, "sub", ".leji", ".gitignore")
		if written != okVerdict || read != (readSummary{Status: "regular", Real: inner}) {
			t.Errorf("judged where it leads: %+v %+v", written, read)
		}
		wantContent(t, inner, "written\n", "the write lands at the walk location")
		for _, c := range r.calls {
			if c.path == lejiDir {
				t.Errorf("nothing names the root .leji: %s(%s)", c.fn, c.path)
			}
		}
	}
	for _, c := range r.calls {
		if c.meta {
			t.Errorf("a call from the metadata exception: %s(%s)", c.fn, c.path)
		}
		if isUnder(c.path, lejiDir) && c.path != lejiDir {
			t.Errorf("a call below the root .leji: %s(%s)", c.fn, c.path)
		}
	}
	assertContained(t, r.calls, root, away, "the metadata exception")
	wantContent(t, filepath.Join(away, ".gitignore"), "outside\n", "outside")

	// The helper's own cases, through the plain write and the verified read.
	helper := func(plant func(r string), rel string) (layout.TargetVerdict, readSummary) {
		r := repo(t)
		plant(r)
		target := r + string(filepath.Separator) + rel
		read := readOf(r, target)
		read.Real = ""
		return writeOf(t, r, target, "w\n"), read
	}
	own := filepath.FromSlash(layout.LejiIgnoreRel)
	role := layout.TargetVerdict{Role: ".gitignore"}
	metadata := layout.TargetVerdict{OK: true, MetadataFile: true}
	if w, rd := helper(func(r string) { mustMkdir(t, filepath.Join(r, ".leji")) }, own); w != metadata || rd != (readSummary{Status: "absent"}) {
		t.Errorf("a plain .leji, the entry absent: %+v %+v", w, rd)
	}
	if w, rd := helper(func(r string) { mustWrite(t, filepath.Join(r, ".leji", ".gitignore"), "g\n") }, own); w != metadata || rd != (readSummary{Status: "regular"}) {
		t.Errorf("a plain .leji, the entry a regular file: %+v %+v", w, rd)
	}
	if w, _ := helper(func(string) {}, own); w != role {
		t.Errorf(".leji absent: %+v", w)
	}
	if w, _ := helper(func(r string) {
		mustMkdir(t, filepath.Join(r, "realdir"))
		mustSymlinkText(t, "realdir", filepath.Join(r, ".leji"))
	}, own); w != role {
		t.Errorf(".leji linked to a contained directory: %+v", w)
	}
	if w, rd := helper(func(r string) {
		mustMkdir(t, filepath.Join(r, ".leji"))
		mustWrite(t, filepath.Join(r, "plain.txt"), "p\n")
		mustSymlinkText(t, joinSep("..", "plain.txt"), filepath.Join(r, ".leji", ".gitignore"))
	}, own); w != role || rd != (readSummary{Status: "refused", Reason: "other-role"}) {
		t.Errorf(".gitignore linked to a contained file: %+v %+v", w, rd)
	}
	// A case-insensitive volume, where `.LEJI` opens the `.leji` the filesystem holds.
	if _, err := os.Stat(filepath.Join(root, "SUB")); err == nil {
		if w, _ := helper(func(r string) { mustMkdir(t, filepath.Join(r, ".leji")) }, joinSep(".LEJI", ".gitignore")); w != role {
			t.Errorf(".LEJI/.gitignore: refused by the role rule: %+v", w)
		}
	}
	if !windows {
		if w, _ := helper(func(r string) {
			mustMkdir(t, filepath.Join(r, "x"))
			mustMkdir(t, filepath.Join(r, ".leji"))
		}, joinSep("x", "..", ".leji", ".gitignore")); w != role {
			t.Errorf("x/../.leji/.gitignore: refused by the role rule: %+v", w)
		}
	}
}

// The probe rows the Windows root split was measured on against CPython's
// `ntpath.splitroot`; the split is text only, so the table runs on every host.
func TestTheWindowsRootSplitAgreesWithNtpathSplitroot(t *testing.T) {
	rows := []struct {
		text string
		want [3]string
	}{
		{`C:NUL`, [3]string{`C:`, ``, `NUL`}},
		{`c:con.txt`, [3]string{`c:`, ``, `con.txt`}},
		{`C:docs\NUL`, [3]string{`C:`, ``, `docs\NUL`}},
		{`C:\NUL`, [3]string{`C:`, `\`, `NUL`}},
		{`C:\repo\docs\nul.txt`, [3]string{`C:`, `\`, `repo\docs\nul.txt`}},
		{`docs\NUL`, [3]string{``, ``, `docs\NUL`}},
		{`NUL`, [3]string{``, ``, `NUL`}},
		{`\NUL`, [3]string{``, `\`, `NUL`}},
		{`\\server\share\NUL`, [3]string{`\\server\share`, `\`, `NUL`}},
		{`\\server\NUL\x`, [3]string{`\\server\NUL`, `\`, `x`}},
		{`//server/share/aux.md`, [3]string{`//server/share`, `/`, `aux.md`}},
		{`\\?\C:\repo\NUL`, [3]string{`\\?\C:`, `\`, `repo\NUL`}},
		{`\\?\UNC\server\share\NUL`, [3]string{`\\?\UNC\server\share`, `\`, `NUL`}},
		{`\\.\NUL`, [3]string{`\\.\NUL`, ``, ``}},
		{`\??\C:\repo\NUL`, [3]string{``, `\`, `??\C:\repo\NUL`}},
		{`C:`, [3]string{`C:`, ``, ``}},
		{`C:\`, [3]string{`C:`, `\`, ``}},
		{`\\server`, [3]string{`\\server`, ``, ``}},
		{`\\server\share`, [3]string{`\\server\share`, ``, ``}},
		{`docs\C:NUL`, [3]string{``, ``, `docs\C:NUL`}},
	}
	for _, row := range rows {
		drive, root, rest := splitRootWin(row.text)
		if got := [3]string{drive, root, rest}; got != row.want {
			t.Errorf("%s: %q, want %q", row.text, got, row.want)
		}
	}
}

// A relative path is read from the working directory the kernel holds, which has no
// link in it, so a leading run of `.` and `..` climbs exactly as its spelling says. A
// `..` after a name is still read past that name, as the walk reads every other one.
func TestARelativeRootOrCandidateThatClimbsFromTheWorkingDirectoryIsReadAsTheKernelReadsIt(t *testing.T) {
	// The working directory entered through a symlinked ancestor reads as its
	// resolution. t.Chdir sets $PWD to the spelling it is handed, which holds the link,
	// so this also shows the read is not $PWD's.
	outer := repo(t)
	mustMkdir(t, filepath.Join(outer, "real", "inner"))
	mustSymlinkText(t, "real", filepath.Join(outer, "alias"))
	t.Chdir(filepath.Join(outer, "alias", "inner"))
	cwd, err := getwd()
	if err != nil {
		t.Fatal(err)
	}
	if linked, err := filepath.EvalSymlinks(cwd); err != nil || linked != cwd {
		t.Errorf("the working directory holds no link: %q, resolved %q (%v)", cwd, linked, err)
	}
	if cwd != filepath.Join(outer, "real", "inner") {
		t.Errorf("the working directory: %q", cwd)
	}

	// From a sibling directory, a root spelled `../repo` and a candidate joined under it.
	parent := repo(t)
	root := filepath.Join(parent, "repo")
	mustWrite(t, filepath.Join(root, "docs", "a.md"), "a\n")
	mustMkdir(t, filepath.Join(parent, "sibling"))
	t.Chdir(filepath.Join(parent, "sibling"))
	rel := filepath.Join("..", "repo")
	if !ResolvedWithinRoot(rel, filepath.Join(rel, "docs", "a.md")) {
		t.Error("../repo/docs/a.md: inside")
	}
	if got := locate(rel, filepath.Join(rel, "docs", "a.md")); got != filepath.Join(root, "docs", "a.md") {
		t.Errorf("../repo/docs/a.md: the location form: %q", got)
	}
	if got := writeOf(t, GuardRoot(rel), filepath.Join(rel, "docs", "b.md"), "b\n"); got != okVerdict {
		t.Errorf("../repo/docs/b.md: the guarded write is allowed: %+v", got)
	}
	wantContent(t, filepath.Join(root, "docs", "b.md"), "b\n", "and lands under the root")
	if read, err := VerifiedTargetRead(GuardRoot(rel), filepath.Join(rel, "docs", "b.md"), ""); err != nil || read.Status != ReadRegular || string(read.Bytes) != "b\n" {
		t.Errorf("and the verified read reads it: %+v (%v)", read, err)
	}

	// A root argument `x/../repo`, `x` a link elsewhere: the root is the cleaned
	// spelling the root's own resolution starts from, and nothing under the link's
	// target is looked at.
	elsewhere := outside(t)
	mustWrite(t, filepath.Join(elsewhere, "repo", "docs", "a.md"), "elsewhere\n")
	mustMkdir(t, filepath.Join(elsewhere, "down"))
	mustSymlinkText(t, filepath.Join(elsewhere, "down"), filepath.Join(parent, "x"))
	climbing := joinSep("x", "..", "repo")
	joined := filepath.Join(climbing, "docs", "a.md")
	raw := joinSep(climbing, "docs", "a.md") // uncleaned: enters by no held spelling on POSIX
	t.Chdir(parent)
	r := record(t, root)
	r.at(0)
	joinedWithin := ResolvedWithinRoot(climbing, joined)
	r.at(1)
	joinedAt := locate(climbing, joined)
	r.at(2)
	rawWithin := ResolvedWithinRoot(climbing, raw)
	r.quiet()
	if !joinedWithin || joinedAt != filepath.Join(root, "docs", "a.md") || rawWithin != windows {
		t.Errorf("x/../repo: inside at the resolved root; raw, not held: %v %q %v", joinedWithin, joinedAt, rawWithin)
	}
	assertContained(t, r.calls, root, elsewhere, "x/../repo")

	// A `..` after a name of the candidate is read past that name: after a regular
	// file, the walk cannot settle.
	t.Chdir(root)
	afterFile := joinSep("docs", "a.md", "..", "b.md")
	if got := ResolvedWithinRoot(root, afterFile); got != windows {
		t.Errorf("docs/a.md/../b.md: the within-root primitive: %v", got)
	}
	if !windows {
		if got := writeOf(t, root, afterFile, "x"); got != unresolvableVerdict {
			t.Errorf("docs/a.md/../b.md: unsettled: %+v", got)
		}
		wantContent(t, filepath.Join(root, "docs", "b.md"), "b\n", "b.md is unchanged")
	}
}

// A root typed in another letter case, on a volume that folds case, names the
// directory R names. An absolute link target spelled under R's own case enters, as it
// does under the typed spelling, whichever spelling the candidate itself entered by.
func TestAnAbsoluteTargetSpelledUnderTheResolvedRootEntersUnderARootTypedInAnotherCase(t *testing.T) {
	base := repo(t)
	root := filepath.Join(base, "casedrepo")
	mustWrite(t, filepath.Join(root, "docs", "domain", "overview.md"), "o\n")
	if _, err := os.Stat(filepath.Join(base, "CASEDREPO")); err != nil {
		t.Skip("the scratch volume is case-sensitive")
	}
	mustSymlinkText(t, filepath.Join(root, "docs", "domain", "overview.md"), filepath.Join(root, "docs", "probe.md"))
	typed := filepath.Join(base, "CASEDREPO")
	if !ResolvedWithinRoot(typed, filepath.Join(typed, "docs", "probe.md")) {
		t.Error("the within-root primitive: inside")
	}
	if got := WalkMd(typed, "docs/probe.md", nil); !slices.Equal(got, []string{"docs/probe.md"}) {
		t.Errorf("the declared-path walk lists the file: %q", got)
	}
}

// The walk's loop detection keys each state by its names; a name may hold any byte but
// a separator and NUL, so no byte the key uses to separate them may stand unescaped.
func TestAContainedChainWhoseNamesHoldAControlCharacterResolves(t *testing.T) {
	if windows {
		t.Skip("POSIX only: a Windows name holds no control character")
	}
	root := repo(t)
	mustWrite(t, filepath.Join(root, "a\x01b", "c"), "c\n")
	mustMkdir(t, filepath.Join(root, "a"))
	mustSymlinkText(t, "b\x01c", filepath.Join(root, "a", "start"))
	mustSymlinkText(t, "../a\x01b/next", filepath.Join(root, "a", "b\x01c"))
	mustSymlinkText(t, "c", filepath.Join(root, "a\x01b", "next"))
	start := filepath.Join(root, "a", "start")
	if !ResolvedWithinRoot(root, start) {
		t.Error("a contained, terminating chain: inside")
	}
	if got := locate(root, start); got != filepath.Join(root, "a\x01b", "c") {
		t.Errorf("a contained, terminating chain: the location form: %q", got)
	}
}

// Held spelling a of a relative root is read from the working directory the kernel
// holds, as a relative candidate is, never from $PWD. t.Chdir sets $PWD to the link
// spelling it is handed, as a shell does, so here the two differ.
func TestARelativeRootIsHeldAsTheKernelReadsItWhateverPWDSays(t *testing.T) {
	if windows {
		t.Skip("POSIX only: Windows reads a relative root by its own normalization")
	}
	T := repo(t)
	mustMkdir(t, filepath.Join(T, "base", "real", "sub"))
	mustMkdir(t, filepath.Join(T, "z"))
	mustSymlinkText(t, "real", filepath.Join(T, "base", "alias"))
	mustSymlinkText(t, filepath.Join(T, "z"), filepath.Join(T, "base", "real", "y"))
	t.Chdir(filepath.Join(T, "base", "alias", "sub"))
	rootArg := filepath.Join("..", "y")
	held := heldSpellings(rootArg, filepath.Join(T, "z"))
	if want := spellingOf(filepath.Join(T, "base", "real", "y")); len(held) == 0 || !slices.Equal(held[0].names, want.names) {
		t.Errorf("held spelling a: the physical working directory's: %+v", held)
	}
	if !ResolvedWithinRoot(rootArg, filepath.Join(rootArg, "f.md")) {
		t.Error("../y/f.md under ../y: inside")
	}
}

// After a cd through a link, the working directory the kernel holds and the $PWD the
// shell keeps can climb to different directories. A relative root is read from the
// one the kernel holds, for R and for held spelling a alike, so a candidate entering
// by either is judged at the directory both name, and the read is of the file there.
func TestARelativeRootAfterACdThroughALinkIsOneDirectory(t *testing.T) {
	if windows {
		t.Skip("POSIX only: Windows keeps no logical working directory")
	}
	T := repo(t)
	mustWrite(t, filepath.Join(T, "repo", "f.md"), "inside\n")
	mustWrite(t, filepath.Join(T, "outside", "f.md"), "outside\n")
	mustMkdir(t, filepath.Join(T, "outside", "deep"))
	mustSymlinkText(t, filepath.Join("..", "outside", "deep"), filepath.Join(T, "repo", "cwd"))
	logical := filepath.Join(T, "repo", "cwd")
	t.Chdir(logical)
	t.Setenv("PWD", logical)
	physical := filepath.Join(T, "outside")
	R := GuardRoot("..")
	if R != physical {
		t.Errorf("GuardRoot(..): the physical directory's resolution: %q", R)
	}
	candidate := filepath.Join("..", "f.md")
	if got := locate("..", candidate); got != filepath.Join(R, "f.md") {
		t.Errorf("../f.md: judged at the directory both spellings name: %q", got)
	}
	want, err := os.ReadFile(filepath.Join(R, "f.md"))
	if err != nil {
		t.Fatal(err)
	}
	if text, ok := ReadTextWithin("..", candidate); !ok || text != string(want) {
		t.Errorf("../f.md: the read is of the file at R/f.md (%q), got %q, %v", want, text, ok)
	}
}

// --- the guarded clear ---------------------------------------------------------
//
// A clear removes what lies under its judged target without following anything there:
// a link is removed as the entry itself, only a plain directory is entered, and an
// entry that cannot be classified refuses the clear before anything is removed. These
// tests share one prefix so a platform's run can select them by name; a test that does
// not apply on the host is skipped through the runner. Each tree that holds a link
// leads it to an outside directory and sentinel of its own, so one removal that reached
// outside could not hide behind another.

// sentinelDir is a fresh directory outside any repository, holding only sentinel.txt.
func sentinelDir(t *testing.T) string {
	t.Helper()
	away := outside(t)
	mustWrite(t, filepath.Join(away, "sentinel.txt"), "sentinel\n")
	return away
}

// assertSentinel is that away still holds its sentinel and nothing else, unchanged.
func assertSentinel(t *testing.T, away, what string) {
	t.Helper()
	if got := listing(t, away); !slices.Equal(got, []string{"sentinel.txt"}) {
		t.Errorf("%s: the outside directory changed: %v", what, got)
	}
	wantContent(t, filepath.Join(away, "sentinel.txt"), "sentinel\n", what+": the sentinel")
}

// clearOf is RmGuarded with its error channel asserted away, since these cases are
// about verdicts.
func clearOf(t *testing.T, root, target string) layout.TargetVerdict {
	t.Helper()
	verdict, err := RmGuarded(root, target, "")
	if err != nil {
		t.Fatalf("RmGuarded(%s): %v", target, err)
	}
	return verdict
}

// namesIn is the names dir lists, sorted, read without descending into any of them.
func namesIn(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	slices.Sort(names)
	return names
}

// leadsToSentinel is that the link at link reaches its outside directory's sentinel.
func leadsToSentinel(t *testing.T, link string) {
	t.Helper()
	if got := namesIn(t, link); !slices.Equal(got, []string{"sentinel.txt"}) {
		t.Fatalf("%s leads to its sentinel: %v", link, got)
	}
}

// verbatim is abs as an extended-length path, which Win32 takes without normalizing
// its names.
func verbatim(abs string) string { return `\\?\` + abs }

// guidJunction makes a junction at link to target, spelled through the GUID path of
// the target's volume.
func guidJunction(t *testing.T, target, link string) {
	t.Helper()
	drive := filepath.VolumeName(target) + `\`
	out, err := exec.Command("mountvol", drive, "/L").Output()
	volume := strings.TrimSpace(string(out))
	if err != nil || !strings.HasPrefix(volume, `\\?\Volume{`) || !strings.HasSuffix(volume, `}\`) {
		t.Fatalf("mountvol %s /L names the volume: %q, %v", drive, volume, err)
	}
	mklinkJunction(t, volume+target[len(drive):], link)
}

// skipAsRoot skips a test whose closed directory root could still read.
func skipAsRoot(t *testing.T) {
	t.Helper()
	if !windows && os.Geteuid() == 0 {
		t.Skip("running as root: a closed directory is still traversable")
	}
}

// denyIgnored is why a directory closed by a deny entry was not: an account that may
// bypass the entry, as an administrator may, still lists it.
const denyIgnored = "this account lists a directory its deny entry closes"

// listsAnyway reports whether this run can still list dir.
func listsAnyway(dir string) bool {
	_, err := os.ReadDir(dir)
	return err == nil
}

// closeToListing closes dir to listing for this run (no permission bits on POSIX, a
// deny entry on Windows) and hands back what reopens it, which also runs at the test's
// end so the scratch directory can be removed. A platform that refuses, or an account
// that lists the directory through the entry, skips the test.
func closeToListing(t *testing.T, dir string) func() {
	t.Helper()
	var reopen func()
	if windows {
		reopen = func() { _ = exec.Command("icacls", dir, "/remove:d", "*S-1-1-0").Run() }
		t.Cleanup(reopen)
		if deny, err := exec.Command("icacls", dir, "/deny", "*S-1-1-0:(RD)").CombinedOutput(); err != nil {
			t.Skipf("icacls refused the deny entry: %s", deny)
		}
		if listsAnyway(dir) {
			t.Skip(denyIgnored)
		}
		return reopen
	}
	info, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	reopen = func() { _ = os.Chmod(dir, info.Mode().Perm()) }
	t.Cleanup(reopen)
	if err := os.Chmod(dir, 0o000); err != nil {
		t.Fatal(err)
	}
	return reopen
}

func TestGuardedClearRemovesASymbolicLinkBelowTheTargetAsItself(t *testing.T) {
	root := repo(t)
	if got := clearOf(t, root, filepath.Join(root, "absent")); got != okVerdict {
		t.Errorf("an absent target: %+v", got)
	}
	file := filepath.Join(root, "file.txt")
	mustWrite(t, file, "file\n")
	if got := clearOf(t, root, file); got != okVerdict {
		t.Errorf("a file target: %+v", got)
	}
	if _, err := os.Lstat(file); !os.IsNotExist(err) {
		t.Errorf("the file target is removed: %v", err)
	}
	away := sentinelDir(t)
	target := filepath.Join(root, "out")
	for _, dir := range []string{target, filepath.Join(target, "sub")} {
		mustWrite(t, filepath.Join(dir, "plain.txt"), "plain\n")
		mustSymlink(t, away, filepath.Join(dir, "to-dir"))
		mustSymlink(t, filepath.Join(away, "sentinel.txt"), filepath.Join(dir, "to-file"))
		mustSymlink(t, filepath.Join(away, "none"), filepath.Join(dir, "dangling"))
	}
	if got := clearOf(t, root, target); got != okVerdict {
		t.Errorf("a target holding links: %+v", got)
	}
	if _, err := os.Lstat(target); !os.IsNotExist(err) {
		t.Errorf("the target is gone: %v", err)
	}
	assertSentinel(t, away, "the links")
}

// unread is an entry whose numbers cannot be read, as os.Lstat gives one on Windows for an
// entry it cannot open: os.SameFile answers false for it, itself included.
type unread struct{ os.FileInfo }

func TestGuardedClearATargetThatIsNotTheLocationAndTheEntryJudgedIsNotCleared(t *testing.T) {
	root := repo(t)
	docs, out, link := filepath.Join(root, "docs"), filepath.Join(root, "out"), filepath.Join(root, "link")
	for _, dir := range []string{docs, out} {
		mustWrite(t, filepath.Join(dir, "kept.txt"), "kept\n")
	}
	mustSymlink(t, "docs", link)
	stands := func(dir string) bool {
		_, err := os.Lstat(filepath.Join(dir, "kept.txt"))
		return err == nil
	}
	at := func(location string) JudgedTarget {
		t.Helper()
		entry, err := StandingEntry(location)
		if err != nil {
			t.Fatal(err)
		}
		return JudgedTarget{location, entry}
	}
	clearJudged := func(what, target string, judged JudgedTarget, want layout.TargetVerdict) {
		t.Helper()
		if got, err := RmGuarded(root, target, "", judged); err != nil || got != want {
			t.Errorf("%s: %+v, %v", what, got, err)
		}
	}
	own := at(out)
	for _, row := range []struct {
		what, target string
		judged       JudgedTarget
	}{
		{"a link to another location", link, own},
		{"another location", docs, own},
		{"another location with the entry judged", out, JudgedTarget{docs, own.Entry}},
		{"another entry", out, JudgedTarget{out, at(docs).Entry}},
		{"an entry where there was none", out, JudgedTarget{out, nil}},
	} {
		clearJudged(row.what, row.target, row.judged, unresolvableVerdict)
		if !stands(docs) || !stands(out) {
			t.Fatalf("%s: both stand", row.what)
		}
	}
	// A lookup of the entry that fails, or gives no number, leaves what stands there unread.
	real := lstat
	defer func() { lstat = real }()
	for _, failure := range []error{errors.New("planted"), nil} {
		lstat = func(p string) (os.FileInfo, error) {
			info, err := real(p)
			if p != out || err != nil {
				return info, err
			}
			return unread{info}, failure
		}
		if _, err := StandingEntry(out); err == nil {
			t.Error("the lookup says so")
		}
		if asJudged(own, out) {
			t.Error("what cannot be read is not what was judged")
		}
	}
	lstat = real
	clearJudged("the location and the entry judged", out, own, okVerdict)
	if stands(out) {
		t.Error("it is cleared")
	}
	clearJudged("an entry gone since", out, own, okVerdict)
	clearJudged("nothing, then and now", out, at(out), okVerdict)
	clearJudged("reached through a link", link, at(docs), okVerdict)
	if stands(docs) {
		t.Error("and it is cleared there")
	}
}

func TestGuardedClearRemovesAJunctionBelowTheTargetAsItself(t *testing.T) {
	skipUnlessWindows(t)
	root := repo(t)
	target := filepath.Join(root, "out")
	mustMkdir(t, target)
	byDrive, byVolume := sentinelDir(t), sentinelDir(t)
	mklinkJunction(t, byDrive, filepath.Join(target, "drive"))
	guidJunction(t, byVolume, filepath.Join(target, "guid"))
	leadsToSentinel(t, filepath.Join(target, "drive"))
	leadsToSentinel(t, filepath.Join(target, "guid"))
	if got := clearOf(t, root, target); got != okVerdict {
		t.Errorf("a target holding junctions: %+v", got)
	}
	if _, err := os.Lstat(target); !os.IsNotExist(err) {
		t.Errorf("the target is gone: %v", err)
	}
	assertSentinel(t, byDrive, "the drive-letter junction")
	assertSentinel(t, byVolume, "the volume-GUID junction")
}

func TestGuardedClearRefusesADirectoryThatCannotBeListed(t *testing.T) {
	skipAsRoot(t)
	root := repo(t)
	target := filepath.Join(root, "out")
	mustWrite(t, filepath.Join(target, "shut", "inner.txt"), "inner\n")
	mustWrite(t, filepath.Join(target, "keep.txt"), "keep\n")
	before := listing(t, target)
	reopen := closeToListing(t, filepath.Join(target, "shut"))
	verdict, err := RmGuarded(root, target, "")
	reopen()
	if err != nil || verdict != unresolvableVerdict {
		t.Errorf("the clear: %+v, %v", verdict, err)
	}
	if got := listing(t, target); !slices.Equal(got, before) {
		t.Errorf("nothing was removed: %v, want %v", got, before)
	}
}

func TestGuardedClearRefusesAReparsePointItCannotClassify(t *testing.T) {
	skipUnlessWindows(t)
	// A real junction, read by the listing as the runner makes it, with the tag the
	// classifier reads replaced for that one path: no runner can make these tags.
	for _, row := range []struct {
		what string
		tag  uint32
	}{
		{"another tag that names a location", 0xA000001D},
		{"a tag that names nothing, on a directory", 0x9000001A},
	} {
		root := repo(t)
		away := sentinelDir(t)
		target := filepath.Join(root, "out")
		mustWrite(t, filepath.Join(target, "keep.txt"), "keep\n")
		junction := filepath.Join(target, "j")
		mklinkJunction(t, away, junction)
		entries, err := os.ReadDir(target)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.Name() == "j" && e.Type() == os.ModeDir {
				t.Fatalf("%s: the junction lists as a plain directory", row.what)
			}
		}
		original := findFirstFile
		findFirstFile = func(p string) (uint32, error) {
			if p == junction {
				return row.tag, nil
			}
			return original(p)
		}
		before := namesIn(t, target)
		verdict, err := RmGuarded(root, target, "")
		findFirstFile = original
		if err != nil || verdict != unresolvableVerdict {
			t.Errorf("%s: the clear: %+v, %v", row.what, verdict, err)
		}
		if got := namesIn(t, target); !slices.Equal(got, before) {
			t.Errorf("%s: nothing was removed: %v", row.what, got)
		}
		assertSentinel(t, away, row.what)
	}
}

func TestGuardedClearRefusesANameWindowsWouldRewrite(t *testing.T) {
	skipUnlessWindows(t)
	root := repo(t)
	away := sentinelDir(t)
	// Each name is made, and removed afterwards, through an extended-length path: an
	// ordinary path to it names another entry, or a device.
	for i, row := range []struct {
		what, name string
		dir        bool
	}{
		{"a directory beside a junction of its name less the dot", "d.", true},
		{"a file whose name ends in a space", "f ", false},
		{"a file named as a device", "CON", false},
	} {
		target := filepath.Join(root, "t"+strconv.Itoa(i))
		mustWrite(t, filepath.Join(target, "keep.txt"), "keep\n")
		if row.name == "d." {
			mklinkJunction(t, away, filepath.Join(target, "d"))
		}
		at := verbatim(filepath.Join(target, row.name))
		var err error
		if row.dir {
			err = os.Mkdir(at, 0o755)
		} else {
			err = os.WriteFile(at, []byte("x\n"), 0o644)
		}
		if err != nil {
			t.Fatalf("%s: %v", row.what, err)
		}
		t.Cleanup(func() { _ = os.Remove(at) })
		before := namesIn(t, target)
		if got := clearOf(t, root, target); got != unresolvableVerdict {
			t.Errorf("%s: %+v", row.what, got)
		}
		if got := namesIn(t, target); !slices.Equal(got, before) {
			t.Errorf("%s: nothing was removed: %v", row.what, got)
		}
	}
	assertSentinel(t, away, "the junction beside the dotted name")
}

func TestGuardedClearScanListsNothingThroughALink(t *testing.T) {
	root := repo(t)
	away := sentinelDir(t)
	target := filepath.Join(root, "out")
	plain := filepath.Join(target, "plain")
	mustWrite(t, filepath.Join(plain, "a.txt"), "a\n")
	mustSymlink(t, away, filepath.Join(target, "link"))
	// The scan alone, so every listing recorded is its own.
	r := record(t, root)
	r.at(0)
	clearable := clearableBelow(target)
	r.quiet()
	if !clearable {
		t.Error("a target holding a link and a plain directory is clearable")
	}
	listed := []string{}
	for _, c := range r.calls {
		if c.fn == "readDir" {
			listed = append(listed, c.path)
		}
	}
	slices.Sort(listed)
	if want := []string{target, plain}; !slices.Equal(listed, want) {
		t.Errorf("the scan lists the target and its plain directory, and nothing else: %v", listed)
	}
	assertContained(t, r.calls, root, away, "the scan")
	assertSentinel(t, away, "the link")
}

func TestGuardedClearReportsARemovalThatFails(t *testing.T) {
	if windows {
		t.Skip("POSIX only")
	}
	skipAsRoot(t)
	root := repo(t)
	target := filepath.Join(root, "out")
	closed := filepath.Join(target, "closed")
	mustWrite(t, filepath.Join(closed, "f.txt"), "f\n")
	if err := os.Chmod(closed, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(closed, 0o755) })
	if _, err := RmGuarded(root, target, ""); err == nil {
		t.Error("a removal that fails returns no error")
	}
	wantContent(t, filepath.Join(closed, "f.txt"), "f\n", "the entry it could not remove stands")
}

func TestGuardedClearExportRefusesWithExit2AndLeavesItsPreviousExportAsFound(t *testing.T) {
	skipAsRoot(t)
	// The command imports this package, so the test runs it as a built binary.
	module, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(t.TempDir(), "leji")
	if windows {
		bin += ".exe"
	}
	build := exec.Command("go", "build", "-buildvcs=false", "-o", bin, "./cmd/leji")
	build.Dir = module
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build ./cmd/leji: %v\n%s", err, out)
	}
	root := repo(t)
	if err := os.CopyFS(root, os.DirFS(filepath.Join(module, "..", "..", "examples", "monorepo"))); err != nil {
		t.Fatal(err)
	}
	// A local `leji view` leaves its viewer build in the example; the copy starts without it.
	if err := os.RemoveAll(filepath.Join(root, ".leji")); err != nil {
		t.Fatal(err)
	}
	export := func() (int, string) {
		cmd := exec.Command(bin, "export", "--root", root)
		var stderr strings.Builder
		cmd.Stderr = &stderr
		err := cmd.Run()
		if cmd.ProcessState == nil {
			t.Fatalf("running the built CLI: %v", err)
		}
		return cmd.ProcessState.ExitCode(), stderr.String()
	}
	if code, stderr := export(); code != 0 {
		t.Fatalf("the first export: exit %d\n%s", code, stderr)
	}
	dist := filepath.Join(root, ".leji", "dist")
	before := listing(t, dist)
	reopen := closeToListing(t, filepath.Join(dist, "content"))
	code, stderr := export()
	reopen()
	if code != 2 {
		t.Errorf("the exit status: %d", code)
	}
	want := `leji: refusing to write "` + filepath.Join(".leji", "dist") +
		`": it cannot be resolved (permission or I/O error); the export is incomplete` + "\n"
	if stderr != want {
		t.Errorf("standard error: %q, want %q", stderr, want)
	}
	if got := listing(t, dist); !slices.Equal(got, before) {
		t.Errorf("the previous export is as found: %v, want %v", got, before)
	}
}

func TestGuardedClearANameNotValidUTF8IsReadByItsBytes(t *testing.T) {
	if windows {
		t.Skip("POSIX only")
	}
	skipAsRoot(t)
	root := repo(t)
	target := filepath.Join(root, "closed")
	mustMkdir(t, target)
	// A listed name is its bytes, so every call made with it names the entry listed.
	shut := filepath.Join(target, "\xff")
	if err := os.Mkdir(shut, 0o755); err != nil {
		if pe, ok := err.(*os.PathError); ok && pe.Err == syscall.EILSEQ {
			t.Skipf("the platform refuses a name that is not valid UTF-8: %v", err)
		}
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(shut, "inner.txt"), "inner\n")
	mustWrite(t, filepath.Join(target, "keep.txt"), "keep\n")
	before := listing(t, target)
	reopen := closeToListing(t, shut)
	verdict, err := RmGuarded(root, target, "")
	reopen()
	if err != nil || verdict != unresolvableVerdict {
		t.Errorf("the clear: %+v, %v", verdict, err)
	}
	if got := listing(t, target); !slices.Equal(got, before) {
		t.Errorf("nothing was removed: %v, want %v", got, before)
	}
}

// --- confirming a name through the open directory ---------------------------------
//
// On Linux an existing name is asked of its opened directory, for itself and for its
// letters' case swapped; a name held as given costs no listing, and any other answer
// reads the listing. The root's own resolution and the names below it are two passes.
// Mirrors the reference's `confirming a name:` tests.

func skipUnlessLinux(t *testing.T) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
}

// asked is what one operation's pass asked through descriptors, opened and listed.
type asked struct{ questions, opens, listings []string }

func confirmations(calls []recordedCall, op int, rootPass bool) asked {
	var a asked
	for _, c := range calls {
		switch {
		case c.op != op || c.root != rootPass:
		case c.fd:
			a.questions = append(a.questions, c.path)
		case c.fn == "open":
			a.opens = append(a.opens, c.path)
		case c.fn == "readDir":
			a.listings = append(a.listings, c.path)
		}
	}
	return a
}

func holding(t *testing.T, rels ...string) string {
	root := repo(t)
	for _, rel := range rels {
		mustWrite(t, filepath.Join(root, rel), "x\n")
	}
	return root
}

func opening(dir string) string { return strings.TrimSuffix(dir, "/") + "/." }

func wantNames(t *testing.T, got, want []string, what string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("%s: %q, want %q", what, got, want)
	}
}

func (r *recorder) locateEach(root string, targets ...string) []string {
	out := []string{}
	for i, target := range targets {
		r.at(i)
		out = append(out, locate(root, target))
	}
	r.quiet()
	return out
}

func renaming(from, to string) func() { return func() { _ = os.Rename(from, to) } }

func TestConfirmingANameHeldAsGivenIsConfirmedWithNoListingWhateverTheDirectorySize(t *testing.T) {
	skipUnlessLinux(t)
	parent := repo(t)
	root := filepath.Join(parent, "repo")
	docs, sub := filepath.Join(root, "docs"), filepath.Join(root, "docs", "sub")
	for i := range 2000 {
		if i > 0 {
			mustWrite(t, filepath.Join(parent, fmt.Sprintf("Wide-%d.md", i)), "")
			mustWrite(t, filepath.Join(docs, fmt.Sprintf("Page-%d.md", i)), "")
		}
		mustWrite(t, filepath.Join(sub, fmt.Sprintf("Note-%d.md", i)), "")
	}
	target := filepath.Join(sub, "Note-5.md")
	r := record(t, root)
	wantNames(t, r.locateEach(root, target), []string{target}, "the location as given")
	if slices.ContainsFunc(r.calls, func(c recordedCall) bool { return c.fn == "readDir" }) {
		t.Error("a listing, above the root or below it")
	}
	if slices.ContainsFunc(r.files, func(f *os.File) bool { return f.Fd() != ^uintptr(0) }) {
		t.Error("an opened directory was left open")
	}
	seen := confirmations(r.calls, 0, false)
	wantNames(t, seen.opens, []string{opening(root), opening(docs), opening(sub)}, "each directory opened once")
	swaps := []string{filepath.Join(root, "DOCS"), filepath.Join(docs, "SUB"), filepath.Join(sub, "nOTE-5.MD")}
	wantNames(t, seen.questions, []string{docs, swaps[0], sub, swaps[1], target, swaps[2]}, "two in each opened directory")
	assertContained(t, r.calls, root, "", "the wide layer")
}

// The path moved away and back, swapped for one holding the swapped spelling, or removed;
// or no descriptor lookup answers: the opened directory, the vanished rule or the listing.
func TestConfirmingANameWhileThePathChangesOrNoDescriptorAnswersTheOpenOrTheListingDecides(t *testing.T) {
	skipUnlessLinux(t)
	for _, c := range []struct {
		name     string
		hooks    func(root, docs string) []hook
		noFd     bool
		opens    int
		listings []string
	}{
		{"moved away and back", func(root, docs string) []hook {
			return []hook{{at: "question", dir: docs, act: renaming(docs, root+"/away")},
				{at: "question", dir: docs, n: 2, after: true, act: renaming(root+"/away", docs)}}
		}, false, 2, nil},
		{"swapped", func(root, docs string) []hook {
			return []hook{{at: "question", dir: docs, act: func() {
				renaming(docs, root+"/away")()
				_ = os.Mkdir(docs, 0o755)
				_ = os.WriteFile(docs+"/nOTE.MD", nil, 0o644)
			}}}
		}, false, 2, nil},
		{"removed", func(_, docs string) []hook {
			return []hook{{at: "question", dir: docs, act: func() { _ = os.RemoveAll(docs) }}}
		}, false, 2, []string{"/docs"}},
		{"no descriptor", func(string, string) []hook { return nil }, true, 1, []string{"", "/docs"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := holding(t, "docs/Note.md")
			docs, target := root+"/docs", root+"/docs/Note.md"
			r := record(t, root)
			r.hooks, r.noFd = c.hooks(root, docs), c.noFd
			wantNames(t, r.locateEach(root, target), []string{target}, "the location as given")
			seen := confirmations(r.calls, 0, false)
			got := fmt.Sprint(len(seen.opens), " opened, listed ", strings.ReplaceAll(fmt.Sprint(seen.listings), root, ""), ", hooks ", len(r.fired))
			if want := fmt.Sprint(c.opens, " opened, listed ", c.listings, ", hooks ", len(r.hooks)); got != want {
				t.Errorf("%s, want %s", got, want)
			}
		})
	}
}

func TestConfirmingANameInAFoldingDirectoryTheListingDecidesAndTheAliasIsStillRefused(t *testing.T) {
	skipUnlessLinux(t)
	// A directory whose name has no letter is held unasked, so the name under it is asked.
	root := holding(t, "2026/name.md", ".leji/dist/kept")
	year := root + "/2026"
	r := record(t, root)
	r.fold = true
	r.hooks = []hook{{at: "open", dir: year, after: true, act: renaming(year, root+"/away")},
		{at: "listing", dir: year, act: renaming(root+"/away", year)}}
	wantNames(t, r.locateEach(root, year+"/NAME.md"), []string{year + "/name.md"}, "the spelling held")
	fired := r.fired
	// The root itself in the same history: `.LEJI/` is judged as the `.leji/` it opens. A
	// directory that answers to both spellings is listed, and the alias is still refused.
	r = record(t, root)
	r.fold = true
	r.hooks = []hook{{at: "open", dir: root, after: true, act: renaming(root, root+"-away")},
		{at: "listing", dir: root, act: renaming(root+"-away", root)}}
	for i, c := range []struct{ rel, role string }{{".LEJI/dist/x.html", "dist"}, {".LEJI/.gitignore", ".gitignore"}} {
		r.at(i)
		verdict := writeGuarded(t, root, root+"/"+c.rel, "", "x", WriteOptions{})
		r.quiet()
		if verdict != (layout.TargetVerdict{Role: c.role}) || !slices.Contains(confirmations(r.calls, i, false).listings, root) {
			t.Errorf("%s: %+v, refused and listed", c.rel, verdict)
		}
	}
	if len(fired) != 2 || len(r.fired) != 2 {
		t.Errorf("moved away after the open and back before the listing: %v, %v", fired, r.fired)
	}
	wantNames(t, listing(t, root+"/.leji"), []string{"dist", "dist/kept"}, "nothing was written")
}

func TestConfirmingANameAskingStopsWithinEachPassAfterTheFirstUnconfirmedAnswer(t *testing.T) {
	skipUnlessLinux(t)
	root := holding(t, "a/b/c/d.md", "café/b/c.md", "2026/b/c.md")
	targets := []string{root + "/a/b/c/d.md", root + "/café/b/c.md", root + "/2026/b/c.md"}
	r := record(t, root)
	r.fold = true
	wantNames(t, r.locateEach(root, targets...), targets, "the locations as given")
	wantNames(t, confirmations(r.calls, 0, true).opens, []string{"/."}, "the root's own pass stops asking at once")
	a, b, c := confirmations(r.calls, 0, false), confirmations(r.calls, 1, false), confirmations(r.calls, 2, false)
	wantNames(t, a.opens, []string{opening(root)}, "and the pass below the root asks again, once")
	wantNames(t, a.questions, []string{root + "/a", root + "/A"}, "four components")
	wantNames(t, a.listings, []string{root, root + "/a", root + "/a/b", root + "/a/b/c"}, "every listing read")
	wantNames(t, b.opens, []string{opening(root + "/café")}, "a name outside ASCII is listed, and asking stays on")
	wantNames(t, b.questions, []string{root + "/café/b", root + "/café/B"}, "after it")
	wantNames(t, c.opens, []string{opening(root), opening(root + "/2026")}, "a name with no letter costs one open")
	wantNames(t, c.questions, []string{root + "/2026/b", root + "/2026/B"}, "after it")
}

func TestConfirmingANameInADirectoryTheRunCannotListANameIsUnsettledAndNeverAsked(t *testing.T) {
	skipUnlessLinux(t)
	if os.Getuid() == 0 {
		t.Skip("not as root")
	}
	root := holding(t, "closed/x.md", "closed/2026")
	closed := root + "/closed"
	_ = os.Chmod(closed, 0o311)
	r := record(t, root)
	got := r.locateEach(root, closed+"/x.md", closed+"/2026")
	_ = os.Chmod(closed, 0o700)
	wantNames(t, got, []string{"", ""}, "a name with letters and one without: unsettled")
	for op := range 2 {
		seen := confirmations(r.calls, op, false)
		if !slices.Contains(seen.opens, opening(closed)) || slices.ContainsFunc(seen.questions, func(q string) bool { return filepath.Dir(q) == closed }) {
			t.Errorf("its open tried, nothing asked in it: %+v", seen)
		}
		wantNames(t, seen.listings, []string{closed}, "its listing decided")
	}
}

func TestConfirmingANameElsewhereThanLinuxTheLocationFormOpensNothingAndListsEachDirectoryCallForCall(t *testing.T) {
	if runtime.GOOS == "linux" || windows {
		t.Skip("POSIX other than Linux")
	}
	root := holding(t, "docs/sub/Note.md")
	r := record(t, root)
	wantNames(t, r.locateEach(root, root+"/docs/sub/Note.md"), []string{root + "/docs/sub/Note.md"}, "as given")
	seen := []string{}
	for _, c := range r.calls {
		if !c.root {
			seen = append(seen, c.fn+" "+strings.TrimPrefix(c.path, root))
		}
	}
	wantNames(t, seen, []string{"lstat ", "lstat /docs", "lstat /docs/sub", "lstat /docs/sub/Note.md",
		"readDir ", "readDir /docs", "readDir /docs/sub"}, "each name walked, each directory listed")
}

// --- spelling a name its directory does not hold exactly ----------------------------
//
// A name whose directory holds only an entry equal to it ignoring letter case is spelled
// as the one entry the walk reached, and is unsettled when that cannot be told. The
// listing and the lookups are stood in for: each row says what the directory lists and
// which file behind it each name reads as, so no row depends on how the disk reads names.
// Mirrors the reference's `spelling a name:` tests.

// lists is what a directory lists, in order: each name, and what it reads as, a file made
// for the row or an error its lookup fails with.
type (
	lists []reads
	reads struct {
		name   string
		behind any
	}
)

// listed is an entry of a stood-in listing; only its name is read.
type listed struct {
	os.DirEntry
	name string
}

func (l listed) Name() string { return l.name }

// standIns makes box list held, each lookup of a name there read what held puts behind
// it, and NAME read the walked ones in turn, the last one from then on. lookups is the
// names looked up.
type standIns struct {
	root, box, behind string
	held              lists
	walked            []any
	turn              int
	lookups           []string
}

func (s *standIns) set(walked []any, held lists) {
	s.walked, s.held, s.turn, s.lookups = walked, held, 0, nil
}

// boxed is a root holding an empty directory box, and beside the root what names can read
// as: two files, a second name of the first, two directories and a link.
func boxed(t *testing.T) *standIns {
	t.Helper()
	root, behind := repo(t), outside(t)
	s := &standIns{root: root, box: filepath.Join(root, "box"), behind: behind}
	for _, dir := range []string{s.box, filepath.Join(behind, "dir"), filepath.Join(behind, "otherdir")} {
		mustMkdir(t, dir)
	}
	mustWrite(t, filepath.Join(behind, "file"), "file")
	mustWrite(t, filepath.Join(behind, "another"), "another")
	if err := os.Link(filepath.Join(behind, "file"), filepath.Join(behind, "second")); err != nil {
		t.Fatal(err)
	}
	mustSymlink(t, "dir", filepath.Join(behind, "link"))
	origLstat, origReadDir := lstat, readDir
	t.Cleanup(func() { lstat, readDir = origLstat, origReadDir })
	lstat = func(p string) (os.FileInfo, error) {
		var at any
		if name := filepath.Base(p); filepath.Dir(p) != s.box {
			return origLstat(p)
		} else if name == "NAME" {
			at = s.walked[min(s.turn, len(s.walked)-1)]
			s.turn++
		} else if i := slices.IndexFunc(s.held, func(e reads) bool { return e.name == name }); i >= 0 {
			at = s.held[i].behind
		}
		switch at := at.(type) {
		case string:
			s.lookups = append(s.lookups, filepath.Base(p))
			return origLstat(filepath.Join(behind, at))
		case syscall.Errno:
			s.lookups = append(s.lookups, filepath.Base(p))
			return nil, &os.PathError{Op: "lstat", Path: p, Err: at}
		}
		return origLstat(p)
	}
	readDir = func(p string) ([]os.DirEntry, error) {
		if p != s.box {
			return origReadDir(p)
		}
		entries := []os.DirEntry{}
		for _, e := range s.held {
			entries = append(entries, listed{name: e.name})
		}
		return entries, nil
	}
	return s
}

func TestSpellingANameTheOneEntryTheWalkReachedIsTakenAndAnythingElseIsUnsettled(t *testing.T) {
	if windows {
		t.Skip("POSIX only")
	}
	s := boxed(t)
	target := filepath.Join(s.box, "NAME")
	for _, c := range []struct {
		what   string
		walked []any
		held   lists
		want   string
	}{
		{"one entry, its file named elsewhere too", []any{"file"}, lists{{"name", "file"}}, "name"},
		{"after another equal one", []any{"file"}, lists{{"Name", "another"}, {"name", "file"}}, "name"},
		{"a directory beside a link", []any{"dir"}, lists{{"Name", "link"}, {"name", "dir"}}, "name"},
		{"an entry gone since the listing", []any{"file"}, lists{{"left", syscall.ENOENT}, {"name", "file"}}, "name"},
		{"a link", []any{"dir"}, lists{{"name", "link"}}, ""},
		{"another directory", []any{"dir"}, lists{{"name", "otherdir"}}, ""},
		{"reached under other letters", []any{"dir"}, lists{{"name", "otherdir"}, {"other", "dir"}}, ""},
		{"a link beside other letters", []any{"dir"}, lists{{"name", "link"}, {"other", "dir"}}, ""},
		{"two names of one file", []any{"file"}, lists{{"name", "file"}, {"other", "second"}}, ""},
		{"two equal names of one file", []any{"file"}, lists{{"Name", "file"}, {"name", "second"}}, ""},
		{"two that read as one directory", []any{"dir"}, lists{{"name", "dir"}, {"other", "dir"}}, ""},
		{"an entry whose lookup fails", []any{"file"}, lists{{"name", "file"}, {"other", syscall.EIO}}, ""},
		{"the name failing after the walk", []any{"file", syscall.EIO}, lists{{"name", "file"}}, ""},
		{"the name gone after the walk", []any{"file", syscall.ENOENT}, lists{{"name", "file"}}, ""},
		{"a link put at the name after the walk", []any{"dir", "link"}, lists{{"name", "link"}}, ""},
	} {
		want := ""
		if c.want != "" {
			want = filepath.Join(s.box, c.want)
		}
		s.set(c.walked, c.held)
		if got := locate(s.root, target); got != want {
			t.Errorf("%s: %q, want %q", c.what, got, want)
		}
		if c.want != "" {
			continue
		}
		s.set(c.walked, c.held)
		if got := writeOf(t, s.root, target, "x"); got != unresolvableVerdict {
			t.Errorf("%s: the write: %+v", c.what, got)
		}
		s.set(c.walked, c.held)
		if got := readOf(s.root, target); got != readUnverifiable {
			t.Errorf("%s: the read: %+v", c.what, got)
		}
	}
	mustBeEmpty(t, s.box, "nothing was written")

	// A name held exactly, or with no entry equal to it, is taken with no lookup more.
	for _, held := range []lists{{{"name", syscall.EIO}, {"NAME", "file"}}, {{"other", syscall.EIO}}} {
		s.set([]any{"file"}, held)
		if got := locate(s.root, target); got != target {
			t.Errorf("as given, %v: %q", held, got)
		}
		wantNames(t, s.lookups, []string{"NAME"}, "as given: the names looked up")
	}
}

// A root is spelled by every folder from the volume root down. Its entry may have any
// letters: it is where the system goes. A root that is not resolved keeps the path as
// typed, and nothing under it is located.
func TestSpellingANameOfARootTheOneEntryReachedIsTakenAndAnythingElseIsUnresolved(t *testing.T) {
	if windows {
		t.Skip("POSIX only")
	}
	s := boxed(t)
	typed := filepath.Join(s.box, "NAME")
	origLinks, listing := evalSymlinks, readDir
	t.Cleanup(func() { evalSymlinks = origLinks })
	evalSymlinks = func(p string) (string, error) {
		if p == typed {
			return p, nil
		}
		return origLinks(p)
	}
	for _, c := range []struct {
		what string
		held lists
		want string
	}{
		{"beside a link equal only in letters", lists{{"Name", "link"}, {"name", "dir"}}, "name"},
		{"under other letters, a link", lists{{"name", "link"}, {"other", "dir"}}, "other"},
		{"under other letters, a directory", lists{{"name", "otherdir"}, {"other", "dir"}}, "other"},
		{"two that read as one directory", lists{{"name", "dir"}, {"other", "dir"}}, ""},
		{"a link alone", lists{{"name", "link"}}, ""},
		{"another directory alone", lists{{"name", "otherdir"}}, ""},
		{"an entry whose lookup fails", lists{{"name", "dir"}, {"other", syscall.EIO}}, ""},
		{"held exactly", lists{{"name", syscall.EIO}, {"NAME", "dir"}}, "NAME"},
		{"no entry equal", lists{{"other", syscall.EIO}}, "NAME"},
	} {
		s.set([]any{"dir"}, c.held)
		want := typed
		if c.want != "" {
			want = filepath.Join(s.box, c.want)
		}
		if got := GuardRoot(typed); got != want {
			t.Errorf("%s: %q, want %q", c.what, got, want)
		}
		if asked := len(s.lookups) > 0; asked != (c.want != "NAME") {
			t.Errorf("%s: the names looked up: %v", c.what, s.lookups)
		}
		s.set([]any{"dir"}, c.held)
		if got := locate(typed, typed); (got != "") != (c.want != "") {
			t.Errorf("%s: located at %q", c.what, got)
		}
		s.set([]any{"dir"}, c.held)
		if c.want != "" && !ResolvedWithinRoot(typed, want) {
			t.Errorf("%s: the root's own spelling is not judged inside", c.what)
		}
	}

	s.set([]any{"dir"}, lists{{"name", "dir"}})
	readDir = func(p string) ([]os.DirEntry, error) {
		if p == s.box {
			return nil, &os.PathError{Op: "open", Path: p, Err: syscall.EACCES}
		}
		return listing(p)
	}
	if got := GuardRoot(typed); got != typed {
		t.Errorf("a parent that cannot be listed: %q", got)
	}
	if got := locate(typed, typed); got != "" {
		t.Errorf("a parent that cannot be listed: located at %q", got)
	}
	wantNames(t, s.lookups, nil, "a parent that cannot be listed: the names looked up")
}

func TestSpellingANameOfARootInAnotherLetterCaseGivesTheStoredOne(t *testing.T) {
	root := repo(t)
	stored := filepath.Join(root, "Up", "Layer")
	mustMkdir(t, stored)
	if _, err := os.Lstat(filepath.Join(root, "uP")); err != nil {
		t.Skip("needs a disk that ignores letter case")
	}
	held := GuardRoot(filepath.Join(root, "uP", "LAYER"))
	if held != stored {
		t.Errorf("%q, want %q", held, stored)
	}
	if got := writeOf(t, held, filepath.Join(held, "x.md"), "x"); got != okVerdict {
		t.Errorf("a write under it: %+v", got)
	}
	if !Exists(filepath.Join(stored, "x.md")) {
		t.Error("a write under it landed elsewhere")
	}
}

func TestSpellingANameALinkOutOfTheRootEqualOnlyInLettersIsNeverWrittenOrReadThrough(t *testing.T) {
	// docs leads to a directory stored in decomposed form through its composed spelling;
	// the entry equal to that spelling ignoring letter case leads out of the root.
	root, away := repo(t), sentinelDir(t)
	mustMkdir(t, filepath.Join(root, "e\u0301"))
	err := os.Symlink(away, filepath.Join(root, "\u00c9"))
	info, lerr := os.Lstat(filepath.Join(root, "\u00e9"))
	if err != nil || lerr != nil || !info.IsDir() {
		t.Skip("needs a disk that tells letter case apart and Unicode forms alike")
	}
	mustSymlink(t, "\u00e9", filepath.Join(root, "docs"))
	fresh := filepath.Join(root, "docs", "x.md")
	if got := locate(root, fresh); got != "" {
		t.Errorf("the location form: %q", got)
	}
	if got := writeOf(t, root, fresh, "x"); got != unresolvableVerdict {
		t.Errorf("the plain write: %+v", got)
	}
	if got, err := WriteFileAtomicGuarded(root, fresh, "", []byte("x")); got != unresolvableVerdict || err != nil {
		t.Errorf("the atomic write: %+v, %v", got, err)
	}
	if got := clearOf(t, root, filepath.Join(root, "docs")); got != unresolvableVerdict {
		t.Errorf("the clear: %+v", got)
	}
	if got := readOf(root, filepath.Join(root, "docs", "sentinel.txt")); got != readUnverifiable {
		t.Errorf("the verified read: %+v", got)
	}
	// As a root, the same path is the directory the system reaches.
	real := filepath.Join(root, "e\u0301")
	held := GuardRoot(filepath.Join(root, "docs"))
	if held != real {
		t.Errorf("the root: %q, want %q", held, real)
	}
	if got := writeOf(t, held, filepath.Join(held, "x.md"), "x"); got != okVerdict || !Exists(filepath.Join(real, "x.md")) {
		t.Errorf("under the root: %+v", got)
	}
	if !ResolvedWithinRoot(filepath.Join(root, "docs"), filepath.Join(real, "x.md")) {
		t.Error("the root's own spelling is not judged inside")
	}
	assertSentinel(t, away, "the link out of the root")
}

// BenchmarkLocationForm times one location-form resolution: through docs/ and
// docs/sub/ of n entries under a root of twelve, through directories of k entries, and
// under a root seven directories below a directory of 10,000 entries.
func BenchmarkLocationForm(b *testing.B) {
	base := b.TempDir()
	touch := func(dir, format string, count int) {
		_ = os.MkdirAll(dir, 0o755)
		for i := range count {
			_ = os.WriteFile(filepath.Join(dir, fmt.Sprintf(format, i)), nil, 0o644)
		}
	}
	run := func(name, dir string, top, n int, rel string) {
		if _, err := os.Lstat(dir); err != nil {
			touch(dir, "top-%d.md", top-1)
			touch(filepath.Join(dir, "docs"), "Page-%d.md", n-1)
			touch(filepath.Join(dir, "docs", "sub"), "Note-%d.md", n)
		}
		root := GuardRoot(dir)
		target := filepath.Join(root, filepath.FromSlash(rel))
		b.Run(name, func(b *testing.B) {
			for b.Loop() {
				ResolvedUnderRoot(root, target)
			}
		})
	}
	for _, n := range []int{10, 100, 1000, 10000, 50000} {
		dir := filepath.Join(base, fmt.Sprintf("bench-%d", n))
		run(fmt.Sprintf("n=%d/standing", n), dir, 12, n, fmt.Sprintf("docs/sub/Note-%d.md", n/2))
		run(fmt.Sprintf("n=%d/absent", n), dir, 12, n, "docs/sub/not-yet-written.md")
	}
	for _, k := range []int{1, 2, 3, 5, 8, 10, 20} {
		run(fmt.Sprintf("small=%d", k), filepath.Join(base, fmt.Sprintf("small-%d", k)), k, k, "docs/sub/Note-0.md")
	}
	touch(filepath.Join(base, "big"), "Wide-%d.md", 10000)
	run("deep", filepath.Join(base, "big", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "root"), 12, 10, "docs/sub/Note-5.md")
}
