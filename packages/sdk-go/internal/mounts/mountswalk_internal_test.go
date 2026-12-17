package mounts

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The comparison types each entry of a projection without following it. No POSIX
// filesystem holds a junction, so these tests make the comparison's own entry points
// report one for a real directory or file of the projection, exactly as the toolchain
// types it on Windows: a junction, and every other name-surrogate reparse point, has
// ModeIrregular and no ModeDir; os.Readlink reads a junction and fails on any other
// tag. The projection's entries are left real, with the pinned bytes, so a comparison
// that followed them would find a match.

// walkTrees builds a staging tree and a projection tree with the same content: a
// directory `sub` holding `x`, a file `f` beside it and a link `l` to `f`.
func walkTrees(t *testing.T) (staging, projection string) {
	t.Helper()
	base := t.TempDir()
	staging = filepath.Join(base, "staging")
	projection = filepath.Join(base, "projection")
	for _, dir := range []string{staging, projection} {
		if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "sub", "x"), []byte("below a pinned directory\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "f"), []byte("a pinned file\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" {
			if err := os.Symlink("f", filepath.Join(dir, "l")); err != nil {
				t.Fatal(err)
			}
		}
	}
	return staging, projection
}

// irregular is a real entry's file info with its type replaced by ModeIrregular, as
// the toolchain types a reparse point on Windows.
type irregular struct{ fs.FileInfo }

func (i irregular) Mode() fs.FileMode { return i.FileInfo.Mode().Perm() | fs.ModeIrregular }
func (i irregular) IsDir() bool       { return false }

// walkStub retypes entries of the projection by path and records every call the
// comparison makes on an entry under it.
type walkStub struct {
	projection string
	irregular  map[string]bool
	readlink   map[string]string // a text, or "" for a failure
	resolved   map[string]bool   // false for a refusal
	calls      []string
}

func (s *walkStub) rel(p string) (string, bool) {
	r, err := filepath.Rel(s.projection, p)
	if err != nil || r == ".." || strings.HasPrefix(r, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(r), true
}

// install replaces the four entry points for the test and restores them after it.
func (s *walkStub) install(t *testing.T) {
	t.Helper()
	lstat, readlink, readFile, resolved := entryLstat, entryReadlink, entryReadFile, entryResolved
	t.Cleanup(func() {
		entryLstat, entryReadlink, entryReadFile, entryResolved = lstat, readlink, readFile, resolved
	})
	entryLstat = func(p string) (os.FileInfo, error) {
		info, err := lstat(p)
		if r, ok := s.rel(p); ok {
			s.calls = append(s.calls, "lstat "+r)
			if err == nil && s.irregular[r] {
				return irregular{info}, nil
			}
		}
		return info, err
	}
	entryReadlink = func(p string) (string, error) {
		if r, ok := s.rel(p); ok {
			s.calls = append(s.calls, "readlink "+r)
			if text, stubbed := s.readlink[r]; stubbed {
				if text == "" {
					return "", errors.New("not a link the runtime reads")
				}
				return text, nil
			}
		}
		return readlink(p)
	}
	entryReadFile = func(p string) ([]byte, error) {
		if r, ok := s.rel(p); ok {
			s.calls = append(s.calls, "read "+r)
		}
		return readFile(p)
	}
	entryResolved = func(root, p string) (string, bool) {
		if r, ok := s.rel(p); ok {
			s.calls = append(s.calls, "resolve "+r)
			if inside, stubbed := s.resolved[r]; stubbed {
				if !inside {
					return "", false
				}
				return p, true
			}
		}
		return resolved(root, p)
	}
}

// touched is the recorded calls that name `entry` or a path below it, for the given
// kinds of call.
func (s *walkStub) touched(entry string, kinds ...string) []string {
	var out []string
	for _, c := range s.calls {
		kind, r, _ := strings.Cut(c, " ")
		if (r == entry || strings.HasPrefix(r, entry+"/")) && containsString(kinds, kind) {
			out = append(out, c)
		}
	}
	return out
}

func containsString(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func compareStubbed(t *testing.T, s *walkStub, staging string) bool {
	t.Helper()
	s.install(t)
	eq, err := treesEqual(staging, s.projection)
	if err != nil {
		t.Fatalf("treesEqual: %v", err)
	}
	return eq
}

// (a) A junction at a pinned directory: never descended, so the two path lists differ.
func TestMountsWalkJunctionAtAPinnedDirectoryIsNotDescended(t *testing.T) {
	staging, projection := walkTrees(t)
	s := &walkStub{
		projection: projection,
		irregular:  map[string]bool{"sub": true},
		readlink:   map[string]string{"sub": `C:\outside\sub`},
	}
	if compareStubbed(t, s, staging) {
		t.Fatal("a junction at a pinned directory matched")
	}
	if got := s.touched("sub/x", "lstat", "read"); len(got) > 0 {
		t.Fatalf("the comparison went below the junction: %v", got)
	}
}

// (b) A reparse point os.Readlink cannot read, which the walk's classifier refuses:
// another location, a mismatch before anything is read.
func TestMountsWalkAnotherLocationAtAPinnedFileIsAMismatchAndIsNotRead(t *testing.T) {
	staging, projection := walkTrees(t)
	s := &walkStub{
		projection: projection,
		irregular:  map[string]bool{"f": true},
		readlink:   map[string]string{"f": ""},
		resolved:   map[string]bool{"f": false},
	}
	if compareStubbed(t, s, staging) {
		t.Fatal("an entry that names another location matched")
	}
	if got := s.touched("f", "read"); len(got) > 0 {
		t.Fatalf("the entry was read: %v", got)
	}
}

// (c) A reparse point that names no location, which the classifier presents as the file
// it is: read and compared as today.
func TestMountsWalkAReparsePointThatNamesNoLocationIsReadAsAFile(t *testing.T) {
	staging, projection := walkTrees(t)
	s := &walkStub{
		projection: projection,
		irregular:  map[string]bool{"f": true},
		readlink:   map[string]string{"f": ""},
		resolved:   map[string]bool{"f": true},
	}
	if !compareStubbed(t, s, staging) {
		t.Fatal("a reparse point that names no location did not match its pinned bytes")
	}
	if got := s.touched("f", "read"); len(got) != 1 {
		t.Fatalf("the entry was not read once: %v", s.calls)
	}
}

// (d) A junction os.Readlink reads, at a pinned file's place: a link, so it does not
// match the file, and its target is not read, even where the walk would place it inside.
func TestMountsWalkJunctionAtAPinnedFileIsALinkAndIsNotRead(t *testing.T) {
	staging, projection := walkTrees(t)
	s := &walkStub{
		projection: projection,
		irregular:  map[string]bool{"f": true},
		readlink:   map[string]string{"f": `C:\outside\f`},
		resolved:   map[string]bool{"f": true},
	}
	if compareStubbed(t, s, staging) {
		t.Fatal("a junction at a pinned file matched")
	}
	if got := s.touched("f", "read"); len(got) > 0 {
		t.Fatalf("the junction's target was read: %v", got)
	}
}

// With nothing retyped, the trees match, and a pinned link is compared by its text.
func TestMountsWalkATreeAsPinnedMatchesAndALinkComparesByItsText(t *testing.T) {
	staging, projection := walkTrees(t)
	eq, err := treesEqual(staging, projection)
	if err != nil || !eq {
		t.Fatalf("the trees as pinned: %v, %v", eq, err)
	}
	if runtime.GOOS == "windows" {
		return
	}
	link := filepath.Join(projection, "l")
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("sub/x", link); err != nil {
		t.Fatal(err)
	}
	eq, err = treesEqual(staging, projection)
	if err != nil || eq {
		t.Fatalf("with the link retargeted: %v, %v", eq, err)
	}
}
