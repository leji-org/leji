package fsx

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
)

// The atomic writer replaces only the file it names. Its temporary file is a name of
// its own, created exclusively in the destination's directory, so whatever a
// repository carries at `<target>.leji-tmp`, or anywhere else beside the destination,
// is never opened, followed, written, renamed or removed. These tests read the
// destination's directory listing and the whole tree, never `<destination>.leji-tmp`
// alone, since the writer never creates that name. A row named a pin fixes an outcome
// the writer keeps. Mirrors the reference's test/atomic-writer.test.ts; the tests through
// the commands are in internal/cli.

const (
	atomicWriterNew  = "new\n"
	atomicWriterOld  = "OLD\n"
	atomicWriterKeep = "KEEP\n"
)

// atomicWriterFileMode is the mode a new file gets under this process's umask, the
// mode the writer creates with.
func atomicWriterFileMode(t *testing.T) string {
	t.Helper()
	probe := filepath.Join(t.TempDir(), "f")
	if err := os.WriteFile(probe, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(probe)
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("%o", info.Mode().Perm())
}

// atomicWriterTree is every entry under dir, recursively and sorted: a link's text, a
// directory, or a file's bytes and mode. Equal snapshots mean nothing under dir changed.
func atomicWriterTree(t *testing.T, dir string) []string {
	t.Helper()
	out := []string{}
	var walk func(rel string)
	walk = func(rel string) {
		entries, err := os.ReadDir(filepath.Join(dir, rel))
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			r := e.Name()
			if rel != "" {
				r = rel + "/" + e.Name()
			}
			abs := filepath.Join(dir, r)
			info, err := os.Lstat(abs)
			if err != nil {
				t.Fatal(err)
			}
			switch {
			case info.Mode()&fs.ModeSymlink != 0:
				text, err := os.Readlink(abs)
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, r+" -> "+text)
			case info.IsDir():
				out = append(out, r+"/")
				walk(r)
			default:
				body, err := os.ReadFile(abs)
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, fmt.Sprintf("%s = %s %o", r, strconv.Quote(string(body)), info.Mode().Perm()))
			}
		}
	}
	walk("")
	return out
}

// atomicWriterFileLine is one file as atomicWriterTree lists it.
func atomicWriterFileLine(rel, text, mode string) string {
	return rel + " = " + strconv.Quote(text) + " " + mode
}

// atomicWriterRewritten is before with the file at rel now holding text, its mode
// unchanged.
func atomicWriterRewritten(before []string, rel, text string) []string {
	out := make([]string, len(before))
	for i, line := range before {
		if strings.HasPrefix(line, rel+" = ") {
			line = atomicWriterFileLine(rel, text, line[strings.LastIndex(line, " ")+1:])
		}
		out[i] = line
	}
	return out
}

func atomicWriterWrite(t *testing.T, abs, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func atomicWriterLink(t *testing.T, text, at string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(text, at); err != nil {
		t.Fatal(err)
	}
}

func atomicWriterListing(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

// atomicWriterRowName names a row as the reference names it: a pin's row says so.
func atomicWriterRowName(name string, pins map[string]bool) string {
	if pins[name] {
		return "pin: " + name
	}
	return name
}

// --- the writer alone --------------------------------------------------------

// atomicWriterBesideAway is a repository beside a directory of its own, `away/`,
// outside it. The destination `d/x.txt` holds `OLD`; `KEEP.md` and
// `keepdir/inside.md` are the files a link can name.
func atomicWriterBesideAway(t *testing.T) (parent, root, dest string) {
	t.Helper()
	parent = repo(t)
	root = filepath.Join(parent, "repo")
	dest = filepath.Join(root, "d", "x.txt")
	atomicWriterWrite(t, dest, atomicWriterOld)
	atomicWriterWrite(t, filepath.Join(root, "KEEP.md"), atomicWriterKeep)
	atomicWriterWrite(t, filepath.Join(root, "keepdir", "inside.md"), atomicWriterKeep)
	atomicWriterWrite(t, filepath.Join(parent, "away", "outside.md"), atomicWriterKeep)
	return parent, root, dest
}

type atomicWriterStanding struct {
	name  string
	plant func(t *testing.T, at string)
}

// atomicWriterStandingEntries are the eight entries a repository can carry at
// `<destination>.leji-tmp`, `d/x.txt.leji-tmp`.
var atomicWriterStandingEntries = []atomicWriterStanding{
	{"a link to another file inside the repository", func(t *testing.T, at string) { atomicWriterLink(t, "../KEEP.md", at) }},
	{"a link to a directory", func(t *testing.T, at string) { atomicWriterLink(t, "../keepdir", at) }},
	{"a link to the destination", func(t *testing.T, at string) { atomicWriterLink(t, "x.txt", at) }},
	{"a dangling link", func(t *testing.T, at string) { atomicWriterLink(t, "never-made", at) }},
	{"a link out of the repository", func(t *testing.T, at string) { atomicWriterLink(t, "../../away", at) }},
	{"a link loop", func(t *testing.T, at string) { atomicWriterLink(t, "x.txt.leji-tmp", at) }},
	{"a regular file", func(t *testing.T, at string) { atomicWriterWrite(t, at, "STALE\n") }},
	{"a directory holding a file", func(t *testing.T, at string) {
		atomicWriterWrite(t, filepath.Join(at, "inside"), atomicWriterKeep)
	}},
}

// Mirrors atomic-writer.test.ts "the atomic writer leaves whatever stands at
// <destination>.leji-tmp as it was".
func TestAtomicWriterLeavesWhateverStandsAtTheDestinationLejiTmpAsItWas(t *testing.T) {
	// The dangling link and the link to the destination already end this way: a pin each.
	pins := map[string]bool{"a dangling link": true, "a link to the destination": true}
	for _, standing := range atomicWriterStandingEntries {
		t.Run(atomicWriterRowName(standing.name, pins), func(t *testing.T) {
			parent, root, dest := atomicWriterBesideAway(t)
			standing.plant(t, dest+".leji-tmp")
			before := atomicWriterTree(t, parent)
			verdict, err := WriteFileAtomicGuarded(root, dest, "", []byte(atomicWriterNew))
			if err != nil || verdict != (layout.TargetVerdict{OK: true}) {
				t.Fatalf("the write succeeds, got %+v (%v)", verdict, err)
			}
			if got := atomicWriterListing(t, filepath.Dir(dest)); !slices.Equal(got, []string{"x.txt", "x.txt.leji-tmp"}) {
				t.Fatalf("the destination's directory lists %q", got)
			}
			if body, err := os.ReadFile(dest); err != nil || string(body) != atomicWriterNew {
				t.Fatalf("the destination holds the new bytes, got %q (%v)", body, err)
			}
			want := atomicWriterRewritten(before, "repo/d/x.txt", atomicWriterNew)
			if got := atomicWriterTree(t, parent); !slices.Equal(got, want) {
				t.Fatalf("nothing else changed:\n got %q\nwant %q", got, want)
			}
		})
	}
}

// Mirrors atomic-writer.test.ts "a failed atomic write removes only its own file".
func TestAtomicWriterAFailedAtomicWriteRemovesOnlyItsOwnFile(t *testing.T) {
	// The dangling link and nothing standing already end this way: a pin each.
	pins := map[string]bool{"a dangling link": true, "nothing": true}
	rows := append(slices.Clone(atomicWriterStandingEntries), atomicWriterStanding{"nothing", func(*testing.T, string) {}})
	for _, standing := range rows {
		t.Run(atomicWriterRowName(standing.name, pins), func(t *testing.T) {
			parent, root, dest := atomicWriterBesideAway(t)
			standing.plant(t, dest+".leji-tmp")
			before := atomicWriterTree(t, parent)
			// The failure hook: the write fails after its temporary file is written and
			// before the rename.
			t.Setenv("LEJI_TEST_FAIL_RENAME", "1")
			if _, err := WriteFileAtomicGuarded(root, dest, "", []byte(atomicWriterNew)); err == nil || err.Error() != "injected write failure" {
				t.Fatalf("the call raises the injected failure, got %v", err)
			}
			if got := atomicWriterTree(t, parent); !slices.Equal(got, before) {
				t.Fatalf("the whole tree is identical, bytes and listing:\n got %q\nwant %q", got, before)
			}
		})
	}
}

// --- the role rule and the long names -----------------------------------------

type atomicWriterRow struct {
	name   string
	plant  func(t *testing.T, root string)
	target string
	role   string
	// expect is the verdict, unless raises names the error the call returns or
	// refusedAsCreatedName says the refusal names the created file.
	expect               layout.TargetVerdict
	raises               syscall.Errno
	refusedAsCreatedName bool
	// after is the tree after a write, as atomicWriterTree lists it; nil, the tree is
	// unchanged.
	after []string
}

var atomicWriterCreatedName = regexp.MustCompile(`^\.[0-9a-f]{9}$`)

// atomicWriterRunRow is one call of the writer, in a fresh repository.
func atomicWriterRunRow(t *testing.T, row atomicWriterRow) {
	t.Helper()
	root := repo(t)
	if row.plant != nil {
		row.plant(t, root)
	}
	before := atomicWriterTree(t, root)
	target := filepath.Join(root, filepath.FromSlash(row.target))
	verdict, err := WriteFileAtomicGuarded(root, target, row.role, []byte(atomicWriterNew))
	switch {
	case row.raises != 0:
		if !errors.Is(err, row.raises) {
			t.Fatalf("raises %v, got %+v (%v)", row.raises, verdict, err)
		}
	case row.refusedAsCreatedName:
		if err != nil || verdict.OK {
			t.Fatalf("refused, got %+v (%v)", verdict, err)
		}
		if !atomicWriterCreatedName.MatchString(verdict.Role) {
			t.Fatalf("refused as the created name's own role, got %q", verdict.Role)
		}
	default:
		if err != nil || verdict != row.expect {
			t.Fatalf("verdict %+v, got %+v (%v)", row.expect, verdict, err)
		}
	}
	want, what := before, "nothing changed"
	if row.after != nil {
		want, what = row.after, "the tree the write leaves"
	}
	if got := atomicWriterTree(t, root); !slices.Equal(got, want) {
		t.Fatalf("%s:\n got %q\nwant %q", what, got, want)
	}
}

var (
	atomicWriterLong246 = strings.Repeat("q", 242) + ".txt"
	atomicWriterLong247 = strings.Repeat("q", 243) + ".txt"
	atomicWriterLong250 = strings.Repeat("r", 246) + ".txt"
)

func atomicWriterRoleRows(mode string) []atomicWriterRow {
	return []atomicWriterRow{
		{
			name:   "pin: a target under two missing directories",
			target: "a/b/c.txt",
			expect: layout.TargetVerdict{OK: true},
			after:  []string{"a/", "a/b/", atomicWriterFileLine("a/b/c.txt", atomicWriterNew, mode)},
		},
		{
			name:   "pin: a target inside its own role",
			target: ".leji/work/hooks/g.mjs",
			role:   layout.WorkRel,
			expect: layout.TargetVerdict{OK: true},
			after:  []string{".leji/", ".leji/work/", ".leji/work/hooks/", atomicWriterFileLine(".leji/work/hooks/g.mjs", atomicWriterNew, mode)},
		},
		{
			name:   "pin: another role's tree",
			target: ".leji/dist/x.txt",
			expect: layout.TargetVerdict{Role: "dist"},
		},
		{
			name: "pin: the metadata file, .leji/ standing",
			plant: func(t *testing.T, r string) {
				if err := os.Mkdir(filepath.Join(r, ".leji"), 0o755); err != nil {
					t.Fatal(err)
				}
			},
			target: ".leji/.gitignore",
			expect: layout.TargetVerdict{Role: ".gitignore.leji-tmp"},
		},
		{
			name:   "pin: a role's root, as requested",
			target: ".leji/work",
			role:   layout.WorkRel,
			expect: layout.TargetVerdict{Role: "work.leji-tmp"},
		},
		{
			name: "pin: a target directly under .leji/, .leji/ standing",
			plant: func(t *testing.T, r string) {
				if err := os.Mkdir(filepath.Join(r, ".leji"), 0o755); err != nil {
					t.Fatal(err)
				}
			},
			target: ".leji/x.txt",
			expect: layout.TargetVerdict{Role: "x.txt.leji-tmp"},
		},
		{
			name: "pin: the guard's script, a link resolving to its own role's root by name",
			plant: func(t *testing.T, r string) {
				atomicWriterLink(t, "../../work", filepath.Join(r, ".leji", "work", "hooks", "approval-guard.mjs"))
			},
			target: ".leji/work/hooks/approval-guard.mjs",
			role:   layout.WorkRel,
			// The rename onto a directory, which Go's rename reports as EEXIST.
			raises: syscall.EEXIST,
		},
		{
			name: "pin: a destination outside .leji/ that links into its own role",
			plant: func(t *testing.T, r string) {
				atomicWriterWrite(t, filepath.Join(r, ".leji", "work", "n.md"), atomicWriterOld)
				atomicWriterLink(t, ".leji/work/n.md", filepath.Join(r, "notes.md"))
			},
			target: "notes.md",
			role:   layout.WorkRel,
			expect: layout.TargetVerdict{OK: true},
			after:  []string{".leji/", ".leji/work/", atomicWriterFileLine(".leji/work/n.md", atomicWriterNew, mode), "notes.md -> .leji/work/n.md"},
		},
		{
			name: "pin: a destination inside its own role that links out of .leji/",
			plant: func(t *testing.T, r string) {
				atomicWriterWrite(t, filepath.Join(r, "b.md"), atomicWriterOld)
				atomicWriterLink(t, "../../b.md", filepath.Join(r, ".leji", "work", "a.md"))
			},
			target: ".leji/work/a.md",
			role:   layout.WorkRel,
			expect: layout.TargetVerdict{OK: true},
			after:  []string{".leji/", ".leji/work/", ".leji/work/a.md -> ../../b.md", atomicWriterFileLine("b.md", atomicWriterNew, mode)},
		},
		{
			name: "pin: the destination's directory is a link into another role",
			plant: func(t *testing.T, r string) {
				if err := os.MkdirAll(filepath.Join(r, ".leji", "dist"), 0o755); err != nil {
					t.Fatal(err)
				}
				atomicWriterLink(t, "../dist", filepath.Join(r, ".leji", "work", "hooks"))
			},
			target: ".leji/work/hooks/g.mjs",
			role:   layout.WorkRel,
			expect: layout.TargetVerdict{Role: "dist"},
		},
		{
			name: "pin: a destination outside .leji/ that links to .leji/.gitignore",
			plant: func(t *testing.T, r string) {
				atomicWriterWrite(t, filepath.Join(r, ".leji", ".gitignore"), "*\n")
				atomicWriterLink(t, ".leji/.gitignore", filepath.Join(r, "x.txt"))
			},
			target: "x.txt",
			expect: layout.TargetVerdict{Role: ".gitignore"},
		},
		{
			name: "pin: a destination inside its own role that links to a file directly under .leji/",
			plant: func(t *testing.T, r string) {
				atomicWriterWrite(t, filepath.Join(r, ".leji", "x.txt"), atomicWriterOld)
				atomicWriterLink(t, "../../x.txt", filepath.Join(r, ".leji", "work", "hooks", "g.mjs"))
			},
			target: ".leji/work/hooks/g.mjs",
			role:   layout.WorkRel,
			expect: layout.TargetVerdict{Role: "x.txt"},
		},
		atomicWriterLinkToSub(mode),
		{
			name: "pin: a destination that is a directory",
			plant: func(t *testing.T, r string) {
				if err := os.Mkdir(filepath.Join(r, "d"), 0o755); err != nil {
					t.Fatal(err)
				}
			},
			target: "d",
			// The rename onto a directory, which Go's rename reports as EEXIST.
			raises: syscall.EEXIST,
		},
		{
			// The writer's own file would land in .leji/ outside the caller's role, so the
			// call is refused before anything is created.
			name: "a role whose own root is <destination>.leji-tmp, the destination a link out of .leji/",
			plant: func(t *testing.T, r string) {
				atomicWriterWrite(t, filepath.Join(r, "notes.md"), atomicWriterOld)
				atomicWriterLink(t, "../notes.md", filepath.Join(r, ".leji", "r"))
			},
			target:               ".leji/r",
			role:                 ".leji/r.leji-tmp",
			refusedAsCreatedName: true,
		},
		{
			// The writer's own name is short, so a name the filesystem holds is written
			// under a parent the write creates.
			name:   "a requested name of 247 bytes under a parent that does not exist yet",
			target: "m/" + atomicWriterLong247,
			expect: layout.TargetVerdict{OK: true},
			after:  []string{"m/", atomicWriterFileLine("m/"+atomicWriterLong247, atomicWriterNew, mode)},
		},
	}
}

func atomicWriterLinkToSub(mode string) atomicWriterRow {
	return atomicWriterRow{
		name: "pin: a destination that is a link to a file in another directory",
		plant: func(t *testing.T, r string) {
			atomicWriterWrite(t, filepath.Join(r, "sub", "real.txt"), atomicWriterOld)
			atomicWriterLink(t, "sub/real.txt", filepath.Join(r, "link.txt"))
		},
		target: "link.txt",
		expect: layout.TargetVerdict{OK: true},
		after:  []string{"link.txt -> sub/real.txt", "sub/", atomicWriterFileLine("sub/real.txt", atomicWriterNew, mode)},
	}
}

// Mirrors atomic-writer.test.ts "the atomic writer judges each write by the role rule".
// Its row through the guard is in internal/cli, which can reach the guard.
func TestAtomicWriterJudgesEachWriteByTheRoleRule(t *testing.T) {
	for _, row := range atomicWriterRoleRows(atomicWriterFileMode(t)) {
		t.Run(row.name, func(t *testing.T) { atomicWriterRunRow(t, row) })
	}
}

// Mirrors atomic-writer.test.ts "an atomic write through a link lands where the link
// leads, and no name the writer accepted fails on length".
func TestAtomicWriterAnAtomicWriteThroughALinkLandsWhereTheLinkLeadsAndNoNameTheWriterAcceptedFailsOnLength(t *testing.T) {
	mode := atomicWriterFileMode(t)
	rows := []atomicWriterRow{
		atomicWriterLinkToSub(mode),
		{
			name: "pin: a destination that is a link to a file with a 250-byte base name",
			plant: func(t *testing.T, r string) {
				atomicWriterWrite(t, filepath.Join(r, "sub", atomicWriterLong250), atomicWriterOld)
				atomicWriterLink(t, "sub/"+atomicWriterLong250, filepath.Join(r, "link.txt"))
			},
			target: "link.txt",
			expect: layout.TargetVerdict{OK: true},
			after:  []string{"link.txt -> sub/" + atomicWriterLong250, "sub/", atomicWriterFileLine("sub/"+atomicWriterLong250, atomicWriterNew, mode)},
		},
		{
			name:   "pin: a requested name of 246 bytes",
			target: atomicWriterLong246,
			expect: layout.TargetVerdict{OK: true},
			after:  []string{atomicWriterFileLine(atomicWriterLong246, atomicWriterNew, mode)},
		},
		{
			name:   "pin: a requested name of 247 bytes",
			target: atomicWriterLong247,
			expect: layout.TargetVerdict{Unresolvable: true},
		},
	}
	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) { atomicWriterRunRow(t, row) })
	}
}

// --- the writer's own name ----------------------------------------------------

const atomicWriterForcedName = ".abcdef012"

// atomicWriterForcedReader is the system's random source forced to the bytes
// `ab cd ef 01 23`, from the start of every read, so each name the writer draws is
// `.abcdef012`.
type atomicWriterForcedReader struct{}

func (atomicWriterForcedReader) Read(p []byte) (int, error) {
	forced := []byte{0xab, 0xcd, 0xef, 0x01, 0x23}
	for i := range p {
		p[i] = forced[i%len(forced)]
	}
	return len(p), nil
}

// Mirrors atomic-writer.test.ts "an entry standing at the writer's own name is never
// touched". The random source is the process's, so this test is not parallel.
func TestAtomicWriterAnEntryStandingAtTheWritersOwnNameIsNeverTouched(t *testing.T) {
	rows := []struct {
		name  string
		plant func(t *testing.T, root string)
	}{
		{"a regular file", func(t *testing.T, r string) {
			atomicWriterWrite(t, filepath.Join(r, atomicWriterForcedName), "STALE\n")
		}},
		{"a link to a committed file", func(t *testing.T, r string) {
			atomicWriterLink(t, "KEEP.md", filepath.Join(r, atomicWriterForcedName))
		}},
		{"a dangling link", func(t *testing.T, r string) {
			atomicWriterLink(t, "never-made", filepath.Join(r, atomicWriterForcedName))
		}},
		{"a directory holding a file", func(t *testing.T, r string) {
			atomicWriterWrite(t, filepath.Join(r, atomicWriterForcedName, "inside"), atomicWriterKeep)
		}},
		{
			// The name is never the destination: drawn twice, and both times the missing
			// entry the destination's link names, the call fails before creating anything.
			"nothing there, the destination a link to the missing name in the same directory",
			func(t *testing.T, r string) {
				if err := os.Remove(filepath.Join(r, "x.txt")); err != nil {
					t.Fatal(err)
				}
				atomicWriterLink(t, atomicWriterForcedName, filepath.Join(r, "x.txt"))
			},
		},
	}
	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			root := repo(t)
			atomicWriterWrite(t, filepath.Join(root, "x.txt"), atomicWriterOld)
			atomicWriterWrite(t, filepath.Join(root, "KEEP.md"), atomicWriterKeep)
			row.plant(t, root)
			before := atomicWriterTree(t, root)
			original := rand.Reader
			rand.Reader = atomicWriterForcedReader{}
			t.Cleanup(func() { rand.Reader = original })
			verdict, err := WriteFileAtomicGuarded(root, filepath.Join(root, "x.txt"), "", []byte(atomicWriterNew))
			rand.Reader = original
			if !errors.Is(err, fs.ErrExist) {
				t.Fatalf("the exclusive create's error, got %+v (%v)", verdict, err)
			}
			if got := atomicWriterTree(t, root); !slices.Equal(got, before) {
				t.Fatalf("the whole tree is identical, the entry and the destination included:\n got %q\nwant %q", got, before)
			}
		})
	}
}
