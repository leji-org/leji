// Package fsx holds filesystem helpers; all returned repo-relative paths are
// POSIX (forward-slash), matching the Node and Python SDKs.
package fsx

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"

	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
)

// The filesystem as this package reads it. Every read goes through one of these, so a
// test can record each call, the path it names and the stack it was made from, and
// show that nothing outside the root is named or reached. Nothing else rebinds them.
var (
	lstat    = os.Lstat
	stat     = os.Stat
	readlink = os.Readlink
	readDir  = os.ReadDir
	// open is the verified read's open of the location the walk judged, and the
	// read-only open of a directory a name is asked of (heldAsGiven).
	open         = os.Open
	evalSymlinks = finalPath // the root's own resolution, the path the system reaches, per platform
	// getwd is the working directory the kernel resolves a relative path against:
	// syscall.Getwd asks the system for it, so it holds no link, while os.Getwd and
	// filepath.Abs may hand back $PWD, a spelling that can.
	getwd = syscall.Getwd
	// fullPath is Windows' full-path normalization, the reading every Win32 call makes
	// of a path (GetFullPathNameW, behind filepath.Abs there).
	fullPath = filepath.Abs
)

func ToPosix(p string) string {
	return filepath.ToSlash(p)
}

// GuardRoot is the repository root as every guard judges it: absolute and
// realpath-resolved, falling back to the absolute spelling when it cannot be
// resolved at all. Both sides of the containment rule must come through the same
// resolver, or a root reached through a symlinked ancestor (/tmp -> /private/tmp)
// compares unequal to its own children and every write under it reads as an escape.
func GuardRoot(root string) string {
	abs, err := Absolute(root)
	if err != nil {
		abs = root
	}
	if resolved, ok := resolveRoot(abs, true); ok {
		return resolved
	}
	return abs
}

// resolveRoot is the root's own resolution, the one place a native resolver is handed
// a path a containment check judges: the root's ancestors are the machine's, so
// resolving them natively reads nothing a repository controls. canonical asks for the
// filesystem's own case of every component, read by listing from the volume root;
// without it the result is EvalSymlinks' alone, which spells the components as given.
// Both name the same directory, so the walk asks for the canonical spelling only when
// a comparison needs it.
//
//go:noinline
func resolveRoot(root string, canonical bool) (string, bool) {
	abs, err := Absolute(root)
	if err != nil {
		return "", false
	}
	if canonical {
		return ResolvedPath(abs)
	}
	linked, err := evalSymlinks(abs)
	return linked, err == nil
}

// Absolute is path made absolute the way the kernel reads a relative path: joined to
// the working directory getwd returns, which holds no link, and cleaned. An absolute
// path is cleaned and calls nothing. Never filepath.Abs or os.Getwd, which may hand
// back $PWD, a spelling that can climb to another directory after a cd through a link,
// so the root, its held spellings and every candidate built under the root are all
// read from one directory. On Windows it is the platform's own full-path reading.
func Absolute(path string) (string, error) {
	if windows {
		return filepath.Abs(path)
	}
	if filepath.IsAbs(path) {
		return filepath.Clean(path), nil
	}
	cwd, err := getwd()
	if err != nil {
		return "", err
	}
	return filepath.Join(cwd, path), nil
}

// standingRoot is the resolved root an entry that is handed an unresolved one walks
// from, and false when the root cannot be resolved or nothing stands there: such a
// root was never entered, so nothing under it is judged inside.
func standingRoot(root string, canonical bool) (string, bool) {
	R, ok := resolveRoot(root, canonical)
	if !ok {
		return "", false
	}
	if _, err := lstat(R); err != nil {
		return "", false
	}
	return R, true
}

// ResolvedWithinRoot reports whether abs resolves within rootAbs, even when abs does
// not yet exist, so a link that escapes the root is caught before a write creates
// anything under it. The path is walked from the resolved root and each link is
// judged by its target text before it is followed (walkWithinRoot), so the answer
// depends only on what is inside the root. It fails CLOSED: a path the walk cannot
// settle is false. The caller then acts on its own spelling, which the walk read the
// way the kernel will.
func ResolvedWithinRoot(rootAbs, abs string) bool {
	R, ok := standingRoot(rootAbs, false)
	return ok && walkWithinRoot(rootAbs, R, true, abs, true).outcome == walkInside
}

// ResolvedUnderRoot is the link-free location abs resolves to under root, with each
// existing component spelled as the filesystem holds it, and false when the walk
// leaves the root or cannot settle. The location form for a caller that must act on
// the path the containment check judged rather than on its own spelling.
func ResolvedUnderRoot(root, abs string) (string, bool) {
	R, ok := standingRoot(root, true)
	if !ok {
		return "", false
	}
	walk := locatedWithinRoot(root, R, false, abs)
	return walk.location, walk.outcome == walkInside
}

// PlaceOutcome is how a placement ended: inside the root, or with no location.
type PlaceOutcome int

const (
	// PlacedInside is a location inside the root, standing or not.
	PlacedInside PlaceOutcome = iota
	// PlacedEscapes is a walk that leaves the root.
	PlacedEscapes
	// PlacedUnplaceable is a walk that loops or runs past the hop budget: it reaches no
	// file.
	PlacedUnplaceable
	// PlacedUnsettled is a walk that cannot finish because a step or a listing fails, or
	// the root cannot be resolved.
	PlacedUnsettled
)

// Placement is where a path resolves under a root, as PlacedUnderRoot reads it: inside,
// with the location ResolvedUnderRoot gives and whether nothing stands there; or, with
// no location, why there is none: the walk escapes, is unplaceable or is unsettled. A step
// below a file is unsettled too, and absent: nothing can stand there.
type Placement struct {
	Outcome  PlaceOutcome
	Location string
	Absent   bool
}

// unplaceableStops are the walk's stops that prove it reaches no file.
var unplaceableStops = map[string]bool{"a loop": true, "the hop budget": true}

// stopBelowFile is the walk's stop at a name below a file.
const stopBelowFile = "under a non-directory"

// lookupFailed reports whether the walk stopped because it could not look something up, so
// what stands at the path cannot be told: any stop but the ones that prove nothing can be
// reached there.
func (w walkResult) lookupFailed() bool {
	return w.outcome == walkUnsettled && w.stop != stopBelowFile && !unplaceableStops[w.stop]
}

// PlacedUnderRoot is ResolvedUnderRoot's walk, with the reason it gives no location
// when it gives none: the same location when it gives one. A walk that loops or runs
// past the hop budget is unplaceable; one with a step or a listing that fails, or from
// a root that cannot be resolved or at which nothing stands, is unsettled.
func PlacedUnderRoot(root, abs string) Placement {
	R, ok := standingRoot(root, true)
	if !ok {
		return Placement{Outcome: PlacedUnsettled}
	}
	walk := locatedWithinRoot(root, R, false, abs)
	switch {
	case walk.outcome == walkEscapes:
		return Placement{Outcome: PlacedEscapes}
	case walk.outcome == walkUnsettled && unplaceableStops[walk.stop]:
		return Placement{Outcome: PlacedUnplaceable}
	case walk.outcome == walkUnsettled:
		return Placement{Outcome: PlacedUnsettled, Absent: walk.stop == stopBelowFile}
	}
	return Placement{Outcome: PlacedInside, Location: walk.location, Absent: walk.kind == kindAbsent}
}

// EntryKind is what stands at a path's own name, a link there read as what it leads to.
type EntryKind int

const (
	// EntryNone is nothing at the name, or a name that cannot be looked at: its folder is
	// absent, leaves the root or cannot be settled.
	EntryNone EntryKind = iota
	// EntryFile is a regular file.
	EntryFile
	// EntryDir is a folder.
	EntryDir
	// EntryOther is an entry of another kind.
	EntryOther
	// EntryAbsent is a link at whose end nothing stands.
	EntryAbsent
	// EntryEscapes is a link that leaves the root.
	EntryEscapes
	// EntryUnreachable is a link that can reach nothing whatever is written under the root:
	// a loop, the hop budget, a name below a file, a target text the walk refuses.
	EntryUnreachable
	// EntryUnsettled is a link on whose way a lookup fails.
	EntryUnsettled
)

// EntryUnderRoot is what stands at abs's own name, a link there followed by the walk a
// guarded write resolves its target by, and its location, "" for a kind that has none.
// Nothing is opened to be read.
func EntryUnderRoot(root, abs string) (EntryKind, string) {
	R, ok := standingRoot(root, true)
	if !ok {
		return EntryNone, ""
	}
	walk := walkWithinRoot(root, R, false, abs, false)
	if walk.outcome != walkInside || walk.kind == kindAbsent {
		return EntryNone, ""
	}
	if walk.kind == kindLink {
		walk = locatedWithinRoot(root, R, false, abs)
	}
	switch {
	case walk.outcome == walkEscapes:
		return EntryEscapes, ""
	case walk.outcome == walkUnsettled && walk.lookupFailed() && walk.stop != stopReread && walk.stop != stopDotdotAfterName:
		return EntryUnsettled, ""
	case walk.outcome == walkUnsettled:
		return EntryUnreachable, ""
	case walk.kind == kindAbsent:
		return EntryAbsent, walk.location
	case walk.kind == kindFile:
		return EntryFile, walk.location
	case walk.kind == kindDir:
		return EntryDir, walk.location
	}
	return EntryOther, walk.location
}

// DiskPlace is where the disk takes a path: Known is false when a lookup on the way failed,
// so it cannot be told, and Location is the file or folder that stands there, "" when
// nothing does.
type DiskPlace struct {
	Known    bool
	Location string
}

// PlacedOnDisk is PlacedUnderRoot, and where a link leads out of the root, where the disk
// takes it (wayOnDisk). For a caller that asks which file a path is, and acts on no path it
// is given back outside the root.
func PlacedOnDisk(root, abs string) DiskPlace {
	placed := PlacedUnderRoot(root, abs)
	switch {
	case placed.Absent || placed.Outcome == PlacedUnplaceable:
		return DiskPlace{Known: true}
	case placed.Outcome == PlacedInside:
		return DiskPlace{Known: true, Location: placed.Location}
	case placed.Outcome == PlacedUnsettled:
		return DiskPlace{}
	}
	R, ok := standingRoot(root, true)
	if !ok {
		return DiskPlace{}
	}
	way := wayOnDisk(R, abs)
	return DiskPlace{Known: !way.failed, Location: way.location}
}

// SameFile reports whether the two locations are one file, by its device and number. A file
// that cannot be asked counts as the same: this decides what is withheld. The numbers are read
// here first, since os.SameFile answers false for a file whose numbers it cannot read.
func SameFile(a, b string) bool {
	at, err := lstat(a)
	if err != nil {
		return true
	}
	other, err := lstat(b)
	return err != nil || os.SameFile(at, other) || !os.SameFile(at, at) || !os.SameFile(other, other)
}

// windows is whether this build reads paths by Windows' rules (volumes, prefixes,
// device names, lexical normalization), so the walk applies them there and nowhere
// else.
const windows = filepath.Separator == '\\'

// onLinux is whether a lookup through /proc/self/fd/<fd>/ is made in the directory
// that descriptor holds open, so a name can be asked of one opened directory without
// listing it.
const onLinux = runtime.GOOS == "linux"

type walkOutcome int

const (
	walkEscapes walkOutcome = iota
	walkUnsettled
	walkInside
)

// walkKind is what the walk found standing at its location.
type walkKind int

const (
	kindAbsent walkKind = iota
	kindFile
	kindDir
	kindOther
	kindLink
	kindStop // a classification that cannot be judged: the walk is unsettled
)

// walkResult is one walk's outcome. Inside, it carries the link-free location, what
// stands there, and the facts the metadata exception reads: the candidate's components
// after the root spelling it began with, the links followed, the missing names at the
// end, and whether the candidate's own final component was a link. names and existing
// are the location's components below the root and how many of them stand. stop is
// the kind of an unsettled stop, for a reader of the record.
type walkResult struct {
	outcome   walkOutcome
	stop      string
	root      string
	location  string
	kind      walkKind
	remainder []string
	links     int
	missing   int
	finalLink bool
	names     []string
	existing  int
}

func escapesWalk() walkResult              { return walkResult{outcome: walkEscapes} }
func unsettledWalk(stop string) walkResult { return walkResult{outcome: walkUnsettled, stop: stop} }

// pathSpelling is a path as the walk compares it: its volume (empty on POSIX; a drive or a
// UNC server and share on Windows) and its components, `.` and `..` kept as written.
type pathSpelling struct {
	volume string
	names  []string
}

// componentsOf is a text's components, split at the platform's separators, empty ones
// dropped.
func componentsOf(text string) []string {
	return strings.FieldsFunc(text, func(c rune) bool { return c == '/' || (windows && c == '\\') })
}

// spellingOf is an absolute path as a spelling. On Windows the volume is set aside by
// splitRootWin, so a rooted path without one has an empty volume.
func spellingOf(abs string) pathSpelling {
	if !windows {
		return pathSpelling{names: componentsOf(abs)}
	}
	drive, _, tail := splitRootWin(abs)
	return pathSpelling{volume: strings.ReplaceAll(drive, "/", `\`), names: componentsOf(tail)}
}

// joinedUnder is R with names appended, one separator each.
func joinedUnder(R string, names []string) string {
	if len(names) == 0 {
		return R
	}
	sep := string(filepath.Separator)
	if strings.HasSuffix(R, sep) {
		return R + strings.Join(names, sep)
	}
	return R + sep + strings.Join(names, sep)
}

// enterRoot is the candidate's components after the held spelling it begins with, the
// longest of several, as spelled; false when it begins with none. Compared as text:
// nothing is read to decide it, so nothing above the root is touched. `.` components
// are ignored on both sides, a `..` before entry is leaving the root, and same decides
// what a name equal to a held one is: letter case counts, except in a Windows volume.
func enterRoot(candidate pathSpelling, held []pathSpelling, same func(a, b string) bool) ([]string, bool) {
	var best []string
	matchedBest := -1
	for _, h := range held {
		if windows && !strings.EqualFold(candidate.volume, h.volume) {
			continue
		}
		i, matched, ok := 0, 0, true
		for _, name := range h.names {
			if name == "." {
				continue
			}
			for i < len(candidate.names) && candidate.names[i] == "." {
				i++
			}
			if i >= len(candidate.names) || !same(candidate.names[i], name) {
				ok = false
				break
			}
			i++
			matched++
		}
		if ok && matched > matchedBest {
			best, matchedBest = candidate.names[i:], matched
		}
	}
	return best, matchedBest >= 0
}

func sameName(a, b string) bool { return a == b }

// heldSpellings is the two spellings of the root a walk enters by: the root argument
// as the entry received it, and R. On POSIX each is made absolute and cleaned by
// Absolute, from the working directory a relative candidate and R are read from, so the
// three are read from one directory and no call reads $PWD; the kernel reads such a
// spelling, and a candidate beginning with it, at R. On Windows each takes the
// candidate's own rules.
func heldSpellings(rootArg, R string) []pathSpelling {
	held := []pathSpelling{}
	for _, s := range []string{rootArg, R} {
		if !windows {
			if abs, err := Absolute(s); err == nil {
				held = append(held, spellingOf(abs))
			}
			continue
		}
		rewritten, ok := rewritePrefix(s)
		if !ok {
			continue
		}
		if abs, ok := oneSpelling(rewritten); ok {
			held = append(held, spellingOf(abs))
		}
	}
	return held
}

// oneSpelling is the candidate as one absolute spelling, by one rule per platform, the
// one the kernel reads it by. On POSIX an absolute candidate is kept as given; a
// relative one is joined to the working directory, which getwd returns with no link in
// it, so its leading run of `.` and `..` is reduced against that directory's
// components exactly as the kernel would climb them, and nothing after its first name
// is cleaned. On Windows it is the platform's full-path normalization, the reading
// every Win32 call makes.
func oneSpelling(candidate string) (string, bool) {
	if windows {
		abs, err := fullPath(candidate)
		return abs, err == nil
	}
	if filepath.IsAbs(candidate) {
		return candidate, true
	}
	cwd, err := getwd()
	if err != nil {
		return "", false
	}
	base := componentsOf(cwd)
	names := componentsOf(candidate)
	first := 0
	for ; first < len(names) && (names[first] == "." || names[first] == ".."); first++ {
		if names[first] == ".." && len(base) > 0 { // at the filesystem root, `..` stays there
			base = base[:len(base)-1]
		}
	}
	return "/" + strings.Join(append(base, names[first:]...), "/"), true
}

// reservedDeviceNames are the device names Win32 reserves in every directory.
var reservedDeviceNames = func() map[string]bool {
	set := map[string]bool{"CON": true, "PRN": true, "AUX": true, "NUL": true, "CONIN$": true, "CONOUT$": true}
	for _, d := range []string{"1", "2", "3", "4", "5", "6", "7", "8", "9", "\u00b9", "\u00b2", "\u00b3"} {
		set["COM"+d], set["LPT"+d] = true, true
	}
	return set
}()

// reservedDeviceName is whether Win32 would read name as a device: cut at its first `.`
// or `:`, its trailing spaces stripped, upper-cased, it is a reserved name. Whatever
// follows the cut does not matter, an extension included, so the answer does not
// depend on the Windows version. Text only, unlike filepathlite's, which asks the
// system about a name with an extension.
func reservedDeviceName(name string) bool {
	base := name
	if i := strings.IndexAny(name, ".:"); i >= 0 {
		base = name[:i]
	}
	return reservedDeviceNames[strings.ToUpper(strings.TrimRight(base, " "))]
}

// rereadByWin32 is whether Win32 would read name as something other than what is
// written: a device (reservedDeviceName), or, when it ends in a dot or a space, the name
// without that ending. `.` and `..` are read as written.
func rereadByWin32(name string) bool {
	ended := name != "." && name != ".." && (strings.HasSuffix(name, ".") || strings.HasSuffix(name, " "))
	return ended || reservedDeviceName(name)
}

// splitRootWin is a Windows path text split into its drive, its root and the rest, by
// text alone, as CPython's `ntpath.splitroot` splits it: a UNC or device drive up to
// the separator that ends its second component, a drive letter with its colon, the
// root separator when one follows. filepath.VolumeName is not used, since its reading
// is the host's.
func splitRootWin(text string) (drive, root, rest string) {
	norm := strings.ReplaceAll(text, "/", `\`)
	if strings.HasPrefix(norm, `\`) {
		if strings.HasPrefix(norm, `\\`) {
			start := 2
			if len(norm) >= 8 && strings.EqualFold(norm[:8], `\\?\UNC\`) {
				start = 8
			}
			index := strings.Index(norm[start:], `\`)
			if index < 0 {
				return text, "", ""
			}
			index += start
			index2 := strings.Index(norm[index+1:], `\`)
			if index2 < 0 {
				return text, "", ""
			}
			index2 += index + 1
			return text[:index2], text[index2 : index2+1], text[index2+1:]
		}
		return "", text[:1], text[1:]
	}
	if len(norm) >= 2 && norm[1] == ':' {
		if len(norm) >= 3 && norm[2] == '\\' {
			return text[:2], text[2:3], text[3:]
		}
		return text[:2], "", text[2:]
	}
	return "", "", text
}

// reservedBeforeNormalizing is whether the candidate holds a name Win32 would not read
// as written, tested before any call sees the candidate: what follows its drive or UNC
// root, except the leading names that spell the root argument itself, which are the
// root's own and resolved with it.
func reservedBeforeNormalizing(rootArg, candidate string) bool {
	drive, rooted, tail := splitRootWin(candidate)
	names := componentsOf(tail)
	rootDrive, rootRooted, rootTail := splitRootWin(rootArg)
	if strings.EqualFold(drive, rootDrive) && (rooted == "") == (rootRooted == "") {
		if rest, ok := enterRoot(pathSpelling{names: names}, []pathSpelling{{names: componentsOf(rootTail)}}, sameName); ok {
			names = rest
		}
	}
	return slices.ContainsFunc(names, rereadByWin32)
}

// ReservedBeforeNormalizing is reservedBeforeNormalizing for a caller outside this
// package that lists a directory itself. It tells such a caller which listed name
// the walk refuses on Windows, so the caller asks the walk about that name alone and
// the rule is written once, here.
func ReservedBeforeNormalizing(rootArg, candidate string) bool {
	return reservedBeforeNormalizing(rootArg, candidate)
}

// rewritePrefix is a Windows path with its extended-length or NT prefix rewritten to
// the plain form (`\\?\C:\x` and `\??\C:\x` to `C:\x`, their `UNC\server\share` forms
// to `\\server\share`), and false for any other device or volume form, which no root
// spelling can begin with: the escape, decided by text.
func rewritePrefix(text string) (string, bool) {
	norm := strings.ReplaceAll(text, "/", `\`)
	if strings.HasPrefix(norm, `\\?\`) || strings.HasPrefix(norm, `\??\`) {
		rest := norm[4:]
		if len(rest) >= 3 && rest[1] == ':' && rest[2] == '\\' && ('A' <= rest[0] && rest[0] <= 'Z' || 'a' <= rest[0] && rest[0] <= 'z') {
			return rest, true
		}
		if len(rest) >= 4 && strings.EqualFold(rest[:4], `UNC\`) {
			return `\\` + rest[4:], true
		}
		return "", false
	}
	if strings.HasPrefix(norm, `\\.\`) {
		return "", false
	}
	return text, true
}

// The stop at a name Win32 would not read as written, at a target text with a `..` after a
// name, and at a name that no single entry of its directory can be said to answer to.
const (
	stopReread          = "a name Win32 rereads"
	stopDotdotAfterName = "a .. after a name in a target text"
	stopNoSingleEntry   = "a name no single entry answers to"
)

// classified is how one name at the walk's location reads, without following it: its
// kind, the name as the directory holds it, or, for kindStop, the kind of stop.
type classified struct {
	kind walkKind
	name string
	stop string
}

// stopKind is the kind of stop an error from a non-following probe is.
func stopKind(err error) string {
	switch {
	case errors.Is(err, os.ErrPermission):
		return "permission"
	case errors.Is(err, syscall.ENAMETOOLONG):
		return "a name too long"
	}
	return "an input or output error"
}

// classifyPosix reads name at dir on POSIX with one lstat. A link's target is read
// only when the walk follows it.
func classifyPosix(dir, name string) classified {
	info, err := lstat(joinedUnder(dir, []string{name}))
	if err != nil {
		if os.IsNotExist(err) {
			return classified{kind: kindAbsent, name: name}
		}
		return classified{kind: kindStop, stop: stopKind(err)}
	}
	switch mode := info.Mode(); {
	case mode&os.ModeSymlink != 0:
		return classified{kind: kindLink, name: name}
	case mode.IsDir():
		return classified{kind: kindDir, name: name}
	case mode.IsRegular():
		return classified{kind: kindFile, name: name}
	}
	return classified{kind: kindOther, name: name}
}

// classifyWindows reads name at dir on Windows. Every name is first found in its
// directory's listing, exactly, else ignoring letter case, so the name the walk carries is
// the one the filesystem holds, and is then typed (typeWindows); a name the listing does
// not hold is absent only when a non-following lstat says so, and otherwise an alias the
// walk cannot judge, such as an 8.3 short name.
//
// A name the listing holds only in another letter case is judged by the one entry equal to
// it, and two or more are unsettled. A directory can tell letter case apart, so once that
// entry is typed the name itself is asked: absent when nothing stands there, that entry
// when entryReached finds it is the one reached, and otherwise unsettled.
func classifyWindows(dir, name string, listings map[string][]os.DirEntry) classified {
	listing, listed := listings[dir]
	if !listed {
		entries, err := readDir(dir)
		if err != nil {
			return classified{kind: kindStop, stop: "permission"}
		}
		listing = entries
		listings[dir] = listing
	}
	var equal []os.DirEntry
	exact := false
	for _, e := range listing {
		if e.Name() == name {
			equal, exact = []os.DirEntry{e}, true
			break
		}
		if strings.EqualFold(e.Name(), name) {
			equal = append(equal, e)
		}
	}
	if len(equal) > 1 {
		return classified{kind: kindStop, stop: stopNoSingleEntry}
	}
	if len(equal) == 0 {
		if _, err := lstat(joinedUnder(dir, []string{name})); os.IsNotExist(err) {
			return classified{kind: kindAbsent, name: name}
		}
		return classified{kind: kindStop, stop: "an alias the listing does not hold"}
	}
	held := equal[0].Name()
	if rereadByWin32(held) {
		return classified{kind: kindStop, stop: stopReread}
	}
	typed := typeWindows(dir, held)
	if typed.kind == kindStop || exact {
		return typed
	}
	_, err := entryReached(dir, name, equal, typed.kind == kindLink)
	switch {
	case err == nil:
		return typed
	case os.IsNotExist(err):
		return classified{kind: kindAbsent, name: name}
	}
	return classified{kind: kindStop, stop: stopNoSingleEntry}
}

// dotdotAfterName is, on Windows, a `..` with a name of its own text before it: Win32
// reads such a text lexically, cancelling the name unread, while the walk reads each
// name, so the two can reach different places. Only the text's leading run of `.` and
// `..` is safe.
func dotdotAfterName(names []string) bool {
	named := false
	for _, n := range names {
		if n == ".." && named {
			return true
		}
		named = named || (n != "." && n != "..")
	}
	return false
}

// walkWithinRoot resolves candidate by walking it from the resolved root R, with text,
// lstat and readlink (and, on Windows, a listing of a directory at or under R and the
// reparse tag of an entry there), never a native resolver. It reads nothing outside
// the root:
//
//   - Entry is by text: the candidate, made absolute by one rule, must begin with the
//     root argument as spelled or with R. Anything else is the escape, with no call. No
//     spelling remembered from another call is held. When R came from the root's own
//     resolution without its spelling read back (mayCanonicalize), the first candidate
//     or absolute link target that matches no held spelling asks for the canonical
//     spelling once, and enters by it or not at all. On Windows only one that matches a
//     held spelling in letters but not in case asks.
//   - Inside, each component is classified at the location without following it. A
//     `..` with a missing name stacked drops that name, else climbs, and at R it is the
//     escape. A name, `.` or `..` after a regular file is unsettled, as the kernel's
//     lookup fails there. A missing name starts the not-yet-created target, and every
//     name after it is stacked too.
//   - A link is judged by its target text before anything it names is touched: a
//     relative text is read from the link's directory, an absolute one must enter the
//     root by text again or it is the escape. At most 255 links are followed, and a
//     state the walk has already entered is a loop: both unsettled.
//   - On Windows, a name Win32 does not read as written (a device, or one ending in a
//     dot or a space) is unsettled before any call names it, one past a missing folder or
//     in a link's target text included; a target text with a `..` after one of its own
//     names is unsettled when read; and a prefix form no root spelling can begin with is
//     the escape.
//
// followFinal false stops at the candidate's own final component when it is a link,
// for the exclusive create, which is decided on the standing entry.
func walkWithinRoot(rootArg, R string, mayCanonicalize bool, candidate string, followFinal bool) walkResult {
	return walkNaming(rootArg, R, mayCanonicalize, candidate, followFinal, nil)
}

// walkNaming is walkWithinRoot, and onName, when set, is told each name's place before the
// name is read, as the names from the root to it.
func walkNaming(rootArg, R string, mayCanonicalize bool, candidate string, followFinal bool, onName func(names []string)) walkResult {
	var abs string
	var ok bool
	if windows {
		// Before any call sees the candidate: the normalization below would turn a
		// final device name into the device path, and drop a name's final dots and
		// spaces.
		if reservedBeforeNormalizing(rootArg, candidate) {
			return unsettledWalk(stopReread)
		}
		rewritten, plain := rewritePrefix(candidate)
		if !plain {
			return escapesWalk()
		}
		abs, ok = oneSpelling(rewritten)
	} else {
		abs, ok = oneSpelling(candidate)
	}
	if !ok {
		return unsettledWalk("a spelling the runtime refuses")
	}
	held := heldSpellings(rootArg, R)
	// enter is the text entry against the held spellings. A spelling that matches none
	// asks once for R's canonical spelling, whichever spelling it is, the candidate or a
	// link's absolute target, and enters by it or not at all: the canonical one can differ
	// in more than case, by the Unicode form a name is stored in. On Windows it is asked
	// for only when the letters match and the case does not.
	// R takes the canonical spelling; the location below it is rebuilt from entry, so
	// both spellings name the same directory.
	enter := func(spelled pathSpelling) ([]string, bool) {
		remainder, entered := enterRoot(spelled, held, sameName)
		if entered || !mayCanonicalize {
			return remainder, entered
		}
		if _, folded := enterRoot(spelled, held, strings.EqualFold); windows && !folded {
			return remainder, entered
		}
		mayCanonicalize = false
		canonical, resolved := resolveRoot(rootArg, true)
		if !resolved {
			return remainder, entered
		}
		R = canonical
		held = append(held, heldSpellings(rootArg, R)...)
		return enterRoot(spelled, held, sameName)
	}
	spelled := spellingOf(abs)
	remainder, entered := enter(spelled)
	if windows {
		tested := remainder
		if !entered {
			tested = spelled.names
		}
		if slices.ContainsFunc(tested, rereadByWin32) {
			return unsettledWalk(stopReread)
		}
	}
	if !entered {
		return escapesWalk()
	}

	var names, missing []string
	locKind := kindDir
	finalKind := kindStop // none yet
	// A stack, consumed from its end: a link's target text goes on top of what is left.
	pending := slices.Clone(remainder)
	slices.Reverse(pending)
	own := len(pending)
	hops := 0
	finalLink := false
	listings := map[string][]os.DirEntry{}
	// Each name is quoted, so no byte a name may hold can stand for the separators
	// between names or between the three lists, and two states share a key only when
	// they are the same state.
	state := func() string {
		key := []string{}
		for _, list := range [][]string{names, pending, missing} {
			quoted := make([]string, len(list))
			for i, n := range list {
				quoted[i] = strconv.Quote(n)
			}
			key = append(key, strings.Join(quoted, ","))
		}
		return strings.Join(key, "|")
	}
	seen := map[string]bool{state(): true}

walk:
	for len(pending) > 0 {
		name := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		ownFinal := len(pending) < own && len(pending) == 0
		own = min(own, len(pending))
		if len(missing) == 0 && locKind != kindDir {
			return unsettledWalk(stopBelowFile)
		}
		switch {
		case name == ".":
			continue
		case name == "..":
			switch {
			case len(missing) > 0:
				missing = missing[:len(missing)-1]
			case len(names) == 0:
				return escapesWalk()
			default:
				names = names[:len(names)-1]
				locKind = kindDir
			}
			continue
		case len(missing) > 0:
			missing = append(missing, name)
			continue
		}
		dir := joinedUnder(R, names)
		if onName != nil {
			onName(append(slices.Clone(names), name))
		}
		var found classified
		if windows {
			found = classifyWindows(dir, name, listings)
		} else {
			found = classifyPosix(dir, name)
		}
		switch found.kind {
		case kindStop:
			return unsettledWalk(found.stop)
		case kindAbsent:
			missing = append(missing, name)
			continue
		case kindLink:
		default:
			names = append(names, found.name)
			locKind = found.kind
			continue
		}
		if ownFinal {
			finalLink = true
			if !followFinal {
				names = append(names, found.name)
				finalKind = kindLink
				break walk
			}
		}
		if hops >= maxLinkHops {
			return unsettledWalk("the hop budget")
		}
		hops++
		target, err := readlink(joinedUnder(dir, []string{found.name}))
		if err != nil {
			return unsettledWalk("an unreadable link")
		}
		var next []string
		switch {
		case windows:
			rewritten, plain := rewritePrefix(target)
			if !plain {
				return escapesWalk()
			}
			drive, rooted, tail := splitRootWin(rewritten)
			if drive != "" && rooted == "" {
				return escapesWalk() // `C:x`: another drive's working directory
			}
			if drive == "" && rooted == "" {
				next = componentsOf(rewritten)
				if slices.ContainsFunc(next, rereadByWin32) {
					return unsettledWalk(stopReread)
				}
			} else {
				volume := drive
				if volume == "" {
					volume = spellingOf(R).volume
				}
				spelledTarget := pathSpelling{volume: strings.ReplaceAll(volume, "/", `\`), names: componentsOf(tail)}
				inside, enters := enter(spelledTarget)
				tested := inside
				if !enters {
					tested = spelledTarget.names
				}
				if slices.ContainsFunc(tested, rereadByWin32) {
					return unsettledWalk(stopReread)
				}
				if !enters {
					return escapesWalk()
				}
				next, names, locKind = inside, nil, kindDir
			}
			if dotdotAfterName(next) {
				return unsettledWalk(stopDotdotAfterName)
			}
		case filepath.IsAbs(target):
			inside, enters := enter(spellingOf(target))
			if !enters {
				return escapesWalk()
			}
			next, names, locKind = inside, nil, kindDir
		default:
			next = componentsOf(target)
		}
		for i := len(next) - 1; i >= 0; i-- {
			pending = append(pending, next[i])
		}
		key := state()
		if seen[key] {
			return unsettledWalk("a loop")
		}
		seen[key] = true
	}
	kind := locKind
	switch {
	case len(missing) > 0:
		kind = kindAbsent
	case finalKind == kindLink:
		kind = kindLink
	case len(names) == 0:
		kind = kindDir
	}
	all := append(slices.Clone(names), missing...)
	return walkResult{
		outcome:   walkInside,
		root:      R,
		location:  joinedUnder(R, all),
		kind:      kind,
		remainder: remainder,
		links:     hops,
		missing:   len(missing),
		finalLink: finalLink,
		names:     all,
		existing:  len(names),
	}
}

// locatedWithinRoot is the walk with each existing component of the location below R
// spelled as its directory holds it (canonicalBelow). On Windows the walk's own
// listing has already given each name.
func locatedWithinRoot(rootArg, R string, mayCanonicalize bool, candidate string) walkResult {
	walk := walkWithinRoot(rootArg, R, mayCanonicalize, candidate, true)
	if walk.outcome != walkInside || windows {
		return walk
	}
	names, err := canonicalBelow(walk.root, walk.names, walk.existing)
	if err != nil {
		return unsettledWalk("an unlistable directory, or a name no single entry answers to")
	}
	walk.names = names
	walk.location = joinedUnder(walk.root, names)
	return walk
}

// PrivatePaths is the question whether a path under root leads into leji's private folder:
// yes where layout.ServablePath refuses the path as asked, or at the place it is located. A
// reader whose result leji publishes asks it before it takes anything from the path. A path
// that leaves the root or that the walk cannot settle is not private: its reader refuses it
// for its own reason. The walk is the readers' own, handed the root as they are handed it,
// so a link that names the root by that spelling is followed here as it is there. The root
// is resolved once, so one answer costs a walk.
//
// The walk's own location decides first, and one that ServablePath allows is not private:
// no directory is listed for it, so a folder that cannot be listed reads as it did. It can
// differ from the located one only in the spelling of a name. `.leji` is known under any
// spelling, and where a disk takes another letter case of `.leji/viewer` for that name, the
// two are one folder, leji's viewer. A refused location is located by listing, since
// `.leji/viewer` may be spelled another way there. Where that listing fails, the refusal
// stands.
func PrivatePaths(root string) func(relPath string) bool {
	asked := privatePlaces(root)
	return func(relPath string) bool {
		private, _ := asked(relPath)
		return private
	}
}

// PrivateStoredPaths is PrivatePaths asked of a path that a stored index holds and the layer
// does not index today, where an earlier run may have read a private document. It is private
// when the walk read any name in the private folder, however the walk went on and whatever
// stands at its end, and when a lookup failed, since what the path leads to cannot be told
// then. Where a link leads out of the root, both are asked of the way the disk takes from
// there (wayOnDisk), since an earlier release followed it: so a link that names the root by
// any spelling gives one answer, whichever spelling the root is asked by. Each name is judged
// by the spelling the disk holds, the path as asked included. Nothing at the path is opened.
// StoredPlaces says which of the two it was.
func PrivateStoredPaths(root string) func(relPath string) bool {
	placed := StoredPlaces(root)
	return func(relPath string) bool { return placed(relPath) != StoredElsewhere }
}

// PrivatePlace is PrivatePaths asked of one path, and whether there was a place to judge:
// none where the root cannot be resolved, or the walk leaves it or cannot settle, a failed
// lookup included. For a reader that refuses such a path rather than leave that to a later
// read, whose lookups may work.
func PrivatePlace(root, relPath string) (private, placed bool) {
	return privatePlaces(root)(relPath)
}

func privatePlaces(root string) func(relPath string) (private, placed bool) {
	R, ok := standingRoot(root, false)
	return func(relPath string) (private, placed bool) {
		if !ok {
			return false, false
		}
		abs := filepath.Join(R, relPath)
		if !layout.ServablePath(R, abs) {
			return true, true
		}
		walk := walkWithinRoot(root, R, true, abs, true)
		if walk.outcome != walkInside {
			return false, false
		}
		if layout.ServablePath(walk.root, walk.location) {
			return false, true
		}
		located := locatedWithinRoot(root, R, true, abs)
		return located.outcome != walkInside || !layout.ServablePath(located.root, located.location), true
	}
}

// StoredPlace is why a stored path counts as private, or that it does not.
type StoredPlace int

const (
	// StoredElsewhere is a path that is not private.
	StoredElsewhere StoredPlace = iota
	// StoredPrivate is a path that leads into leji's private folder.
	StoredPrivate
	// StoredUnknown is a path on whose way a lookup failed.
	StoredUnknown
)

// walkedPlace is a place the walk read: its names below the root, the first known of which
// stand and are no links. The next one, when there is one, may be a link or nothing.
type walkedPlace struct {
	names []string
	known int
}

// spelledBelow is a walked place below R, spelled as its directories hold it, or an error
// when a spelling cannot be told.
func spelledBelow(R string, place walkedPlace) (string, error) {
	names, err := canonicalBelow(R, place.names, place.known)
	if err != nil {
		return "", err
	}
	if place.known < len(names) {
		name := names[place.known]
		held, err := realName(joinedUnder(R, names[:place.known]), name, true)
		if err != nil {
			return "", err
		}
		if !strings.EqualFold(held, name) {
			return "", errors.New("the name is reached under other letters")
		}
		names[place.known] = held
	}
	return joinedUnder(R, names), nil
}

// diskWay is wayOnDisk's answer: the places read in the root, as walkNaming names them to its
// onName, and its last one; whether a lookup failed for another reason than absence; and the
// location, "" where nothing stands, a name below a file, a loop and a way past the hop budget
// included.
type diskWay struct {
	places   []walkedPlace
	failed   bool
	location string
}

// wayOnDisk is the way the disk takes from the root R to candidate, for the one question the
// walk cannot answer: where a link that leads out of the root goes. Each name is looked up
// where it stands, outside the root too, and each link is followed by its text, as the kernel
// does; at the top of a volume a `..` stays there. A folder is the root when it has the root's
// device and number, so a way back in is seen under any spelling.
//
// Nothing is opened to be read and no folder is listed: a name outside the root is only looked
// up, and the answer is for a comparison, never to be read, written or named.
func wayOnDisk(R, candidate string) diskWay {
	var places []walkedPlace
	failed := func() diskWay { return diskWay{places: places, failed: true} }
	nothing := func() diskWay { return diskWay{places: places} }
	abs, ok := oneSpelling(candidate)
	if !ok {
		return failed()
	}
	rest, entered := enterRoot(spellingOf(abs), []pathSpelling{spellingOf(R)}, sameName)
	if !entered {
		return nothing()
	}
	own, err := lstat(R)
	if err != nil {
		return failed()
	}
	top := spellingOf(R)
	volume, names := top.volume, top.names
	// dir is the folder the way stands in, from the top of the volume.
	dir := func() string { return joinedUnder(volume+string(filepath.Separator), names) }
	// roots holds the depths at which the root stands, as counts of names from the top.
	roots := []int{len(names)}
	place := func(extra ...string) {
		if len(roots) > 0 {
			below := names[roots[len(roots)-1]:]
			places = append(places, walkedPlace{slices.Concat(below, extra), len(below)})
		}
	}
	isDir := true
	var missing []string
	pending := slices.Clone(rest)
	slices.Reverse(pending)
	hops := 0
	seen := map[string]bool{}
	for len(pending) > 0 {
		name := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if len(missing) == 0 && !isDir {
			return nothing()
		}
		switch {
		case name == ".":
			continue
		case name == ".." && len(missing) > 0:
			missing = missing[:len(missing)-1]
			continue
		case name == "..":
			names = names[:max(len(names)-1, 0)]
			roots = slices.DeleteFunc(roots, func(depth int) bool { return depth > len(names) })
			isDir = true
			continue
		case len(missing) > 0:
			missing = append(missing, name)
			continue
		}
		place(name)
		info, err := lstat(joinedUnder(dir(), []string{name}))
		if os.IsNotExist(err) {
			missing = append(missing, name)
			continue
		}
		if err != nil {
			return failed()
		}
		link := info.Mode()&os.ModeSymlink != 0
		if windows && !link {
			// A junction is a link too, which only its reparse tag tells.
			typed := typeWindows(dir(), name)
			if typed.kind == kindStop {
				return failed()
			}
			link = typed.kind == kindLink
		}
		if !link {
			names = append(slices.Clone(names), name)
			isDir = info.IsDir()
			if os.SameFile(info, own) {
				roots = append(roots, len(names))
			}
			continue
		}
		if hops++; hops > maxLinkHops {
			return nothing()
		}
		text, err := readlink(joinedUnder(dir(), []string{name}))
		if err != nil {
			return failed()
		}
		rooted, tail := filepath.IsAbs(text), text
		if windows {
			// A volume named by its identifier is kept so; every other prefix is rewritten.
			if plain, ok := rewritePrefix(text); ok {
				text = plain
			} else if norm := strings.ReplaceAll(text, "/", `\`); strings.HasPrefix(norm, `\??\`) {
				text = `\\?\` + norm[4:]
			}
			drive, separator, below := splitRootWin(text)
			rooted, tail = drive != "" || separator != "", below
			// Where the working directory of a drive decides, or Win32 would not read the
			// text as written, the walk cannot tell the way.
			following := componentsOf(tail)
			if len(drive) == 2 && drive[1] == ':' && separator == "" || slices.ContainsFunc(following, rereadByWin32) || dotdotAfterName(following) {
				return failed()
			}
			if drive != "" {
				volume = strings.ReplaceAll(drive, "/", `\`)
			}
		}
		if rooted {
			names, roots = nil, nil
			info, err := lstat(dir())
			if err != nil {
				return failed()
			}
			if os.SameFile(info, own) {
				roots = []int{0}
			}
		}
		next := componentsOf(tail)
		slices.Reverse(next)
		pending = append(pending, next...)
		state := fmt.Sprintf("%q %q %q", volume, names, pending)
		if seen[state] {
			return nothing()
		}
		seen[state] = true
	}
	place(missing...)
	if len(missing) > 0 {
		return nothing()
	}
	return diskWay{places: places, location: dir()}
}

// StoredPlaces is PrivateStoredPaths with the reason.
func StoredPlaces(root string) func(relPath string) StoredPlace {
	R, ok := standingRoot(root, false)
	entered := func(places []walkedPlace) bool {
		for i, place := range places {
			// A folder the walk only went through is judged by the next name, which stands
			// below it: `.leji` holds the viewer too.
			next := ""
			if i+1 < len(places) {
				next = joinedUnder(R, places[i+1].names)
			}
			open := func(at string) bool {
				return layout.ServablePath(R, at) || strings.HasPrefix(next, at+string(filepath.Separator))
			}
			if open(joinedUnder(R, place.names)) {
				continue
			}
			if spelled, err := spelledBelow(R, place); err != nil || !open(spelled) {
				return true
			}
		}
		return false
	}
	return func(relPath string) StoredPlace {
		if !ok {
			return StoredElsewhere
		}
		abs := filepath.Join(R, relPath)
		var places []walkedPlace
		walk := walkNaming(root, R, true, abs, true, func(names []string) {
			places = append(places, walkedPlace{names, len(names) - 1})
		})
		if walk.outcome == walkInside {
			places = append(places, walkedPlace{walk.names, walk.existing})
		}
		private := entered(places)
		if len(places) == 0 {
			private = !layout.ServablePath(R, abs)
		}
		switch {
		case private:
			return StoredPrivate
		case walk.lookupFailed():
			return StoredUnknown
		case walk.outcome != walkEscapes || len(places) == 0:
			return StoredElsewhere
		}
		way := wayOnDisk(R, abs)
		switch {
		case entered(way.places):
			return StoredPrivate
		case way.failed:
			return StoredUnknown
		}
		return StoredElsewhere
	}
}

// canonicalBelow is names, the first existing of which stand below R, with each of
// those spelled as its directory holds it: the name itself when the listing holds it
// exactly, or when no entry is equal to it ignoring letter case; else the one entry the
// walk reached (entryReached), and an error when that cannot be told or the one is not so
// equal. Only R and directories under it are listed, and a listing that fails is an error:
// a spelling that cannot be known is not one to decide on. On Linux a name swappedSpelling
// accepts is first asked of its directory (heldAsGiven), and a name held as given needs no
// listing; after the first answer that does not confirm a name, every later name of this
// call is listed.
func canonicalBelow(R string, names []string, existing int) ([]string, error) {
	out := slices.Clone(names)
	asking := onLinux
	for i := 0; i < existing; i++ {
		if asking {
			if swapped, ok := swappedSpelling(out[i]); ok {
				if heldAsGiven(joinedUnder(R, out[:i]), out[i], swapped) {
					continue
				}
				asking = false
			}
		}
		real, err := realName(joinedUnder(R, out[:i]), out[i], false)
		if err != nil {
			return nil, err
		}
		if !strings.EqualFold(real, out[i]) {
			return nil, errors.New("the name is reached under other letters")
		}
		out[i] = real
	}
	return out, nil
}

// entryReached is the entry of entries, which dir holds, that the system reaches at
// name: every entry is asked, without following it, and exactly one may be no link and be
// the file name is, since two that look the same cannot be told apart. link lets that one
// be a link, for a caller that has typed it as one. It is an error when none or several
// are, or when a lookup fails. An entry gone since the listing is passed over.
func entryReached(dir, name string, entries []os.DirEntry, link bool) (string, error) {
	at, err := lstat(joinedUnder(dir, []string{name}))
	if err != nil {
		return "", err
	}
	held, same := "", 0
	for _, e := range entries {
		st, err := lstat(joinedUnder(dir, []string{e.Name()}))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return "", err
		}
		if (link || st.Mode()&os.ModeSymlink == 0) && os.SameFile(st, at) {
			held = e.Name()
			same++
		}
	}
	if same != 1 {
		return "", errors.New("no single entry answers to the name")
	}
	return held, nil
}

// realName returns the filesystem's own spelling of name inside dir: name itself
// when the directory holds it verbatim or holds no entry that differs from it only in
// case, otherwise the entry the system reaches at it (entryReached): an entry equal only
// in letters can be another one, a link elsewhere included. On Windows it is the first
// entry that differs only in case.
//
// Reading the directory is what closes case-variant role aliasing, which Node closes
// with `realpathSync.native`: on a case-insensitive volume `.LEJI/mounts` opens the
// very directory `.leji/mounts` names, yet compares unequal to it as a string, so a
// decision made on the spelling is not a decision about the file. filepath.EvalSymlinks
// hands back the spelling it was given, so the canonical name is read from the
// directory itself. A directory that denies enumeration (permission or I/O) makes the
// canonical spelling unknowable, so the error propagates and the whole path is
// unresolvable: a directory can refuse to be listed while still allowing traversal
// and writes through it, and falling back to the caller's spelling would let a
// `.LEJI/` alias be judged as a location outside the roles it actually opens. Mere
// nonexistence is not a failure: that is the not-yet-created target the caller
// rebuilds lexically.
func realName(dir, name string, link bool) (string, error) {
	entries, err := readDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return name, nil
		}
		return "", err
	}
	folded := ""
	for _, e := range entries {
		if e.Name() == name {
			return name, nil // the volume holds this exact spelling
		}
		if folded == "" && strings.EqualFold(e.Name(), name) {
			folded = e.Name()
		}
	}
	if folded == "" {
		return name, nil
	}
	if windows {
		return folded, nil
	}
	return entryReached(dir, name, entries, link)
}

// swappedSpelling is name with each ASCII letter's case swapped, and false when a
// lookup cannot confirm the name's spelling: it is empty, holds a byte outside ASCII,
// or holds `K`, `;` or a backtick, the ASCII characters another code point decomposes
// to canonically.
func swappedSpelling(name string) (string, bool) {
	if name == "" || strings.ContainsAny(name, "K;`") {
		return "", false
	}
	b := []byte(name)
	for i, c := range b {
		switch {
		case c >= 0x80:
			return "", false
		case 'a' <= c && c <= 'z', 'A' <= c && c <= 'Z':
			b[i] = c ^ 0x20
		}
	}
	return string(b), true
}

// heldAsGiven reports whether the directory at dir, opened for reading and asked
// through its descriptor, holds name and holds nothing under swapped, the name with its
// letters' case swapped; a name with no letter is held once the directory opens. False
// means "read the listing". `<dir>/.` opens only a directory, and the file stays open
// across both lookups until its deferred Close.
func heldAsGiven(dir, name, swapped string) bool {
	f, err := open(joinedUnder(dir, []string{"."}))
	if err != nil {
		return false
	}
	defer f.Close()
	if swapped == name {
		return true
	}
	at := "/proc/self/fd/" + strconv.Itoa(int(f.Fd())) + "/"
	if _, err := lstat(at + name); err != nil {
		return false
	}
	_, err = lstat(at + swapped)
	return os.IsNotExist(err)
}

// canonicalCase rewrites an existing, symlink-free absolute path with each
// component below `base` spelled as the filesystem holds it. `base` is a prefix
// already known to be canonical (the resolved repository root at every check-before-act call
// site), so the walk stays inside the tree the decision is about instead of reading
// every directory from the filesystem root down. An empty base, or a path outside
// it, canonicalizes from the volume root. The error a component's directory raises
// travels out: a spelling that cannot be read back is not a spelling to decide on.
func canonicalCase(base, abs string) (string, error) {
	cur := base
	rest := ""
	switch {
	case base != "" && abs == base:
		return base, nil
	case base != "" && strings.HasPrefix(abs, base+string(filepath.Separator)):
		rest = abs[len(base)+1:]
	default:
		vol := filepath.VolumeName(abs)
		cur = vol + string(filepath.Separator)
		rest = strings.TrimPrefix(abs[len(vol):], string(filepath.Separator))
	}
	if rest == "" {
		return cur, nil
	}
	asking := onLinux
	for _, seg := range strings.Split(rest, string(filepath.Separator)) {
		if seg == "" {
			continue
		}
		if asking {
			if swapped, ok := swappedSpelling(seg); ok {
				if heldAsGiven(cur, seg, swapped) {
					cur = filepath.Join(cur, seg)
					continue
				}
				asking = false
			}
		}
		real, err := realName(cur, seg, false)
		if err != nil {
			return "", err
		}
		cur = filepath.Join(cur, real)
	}
	return cur, nil
}

// spelling is how a resolver spells an existing, symlink-free absolute path: the
// filesystem's own casing (Node's `realpathSync.native`, which every decision about
// a `.leji/` ROLE needs), or the path as given, for the one question whose answer
// cannot depend on a component's spelling.
type spelling func(abs string) (string, error)

// canonicalUnder is the case-canonical spelling below a prefix already known to be
// canonical.
func canonicalUnder(base string) spelling {
	return func(abs string) (string, error) { return canonicalCase(base, abs) }
}

// asGiven is the spelling the caller supplied: the root-less resolution with no
// component read back from its directory, so a directory that refuses enumeration does
// not make every path beneath it unresolvable. The resolver's own tests ask for it;
// containment is the walk's.
func asGiven(abs string) (string, error) { return abs, nil }

// nativeRealpath resolves every symlink in abs AND applies spell to the result, the
// two halves of Node's `realpathSync.native`. Either half failing fails the whole
// resolution.
func nativeRealpath(spell spelling, abs string) (string, error) {
	resolved, err := evalSymlinks(abs)
	if err != nil {
		return "", err
	}
	return spell(resolved)
}

// ResolvedPath is abs with every symlink in it resolved, and with the filesystem's
// own spelling of each existing component, so a case-variant path on a
// case-insensitive filesystem comes back canonical. A path that does not exist yet
// resolves through its nearest existing ancestor, with the remainder re-appended,
// so a caller can judge a write target before anything is created under it. ok is
// false when even the ancestor cannot be resolved.
//
// Judge with this whenever a decision and the write it guards must be about the
// same path: a lexical comparison answers for the spelling, not for the file.
func ResolvedPath(abs string) (string, bool) {
	return ResolvedPathUnder("", abs)
}

// ResolvedPathUnder is ResolvedPath with a prefix already known to be canonical
// (the resolved repository root, which every check-before-act call site holds), so only the
// components below it are read back from the filesystem. Semantics are identical;
// a path that resolves outside base is canonicalized in full.
func ResolvedPathUnder(base, abs string) (string, bool) {
	return resolvedPath(canonicalUnder(base), abs, nil, 0)
}

// maxLinkHops is the most links one resolution follows by hand: EvalSymlinks' own
// budget, the largest finite one among the three SDKs' native resolvers, the same in
// all three, and far inside every runtime's stack.
const maxLinkHops = 255

// resolvedPath is ResolvedPathUnder over one spelling of the resolved components.
//
// Where EvalSymlinks stops at a missing component, the hand-follow below does only
// what it cannot: it follows a link whose target is missing, and rebuilds what lies
// below the nearest existing ancestor. A link's target text is never interpreted
// here, only appended, unresolved, to the link's directory as spelled, so the next
// EvalSymlinks reads it the way the kernel does, each link in it before the ".."
// after it: filepath.Dir, filepath.Join and filepath.Rel all clean, which would
// collapse a ".." before the links it crosses are resolved, so none of them touches
// a spelling that still holds an unresolved link. Every component the hand-follow
// inspects is read at its bare spelling (bareSpelling), because os.Lstat of a
// spelling that ends in a separator follows the final link it names, and a run of
// separators is no component. It is one loop, not a recursion.
//
// seen and hops carry one resolution's state across the links it follows by hand;
// every caller passes nil, 0.
func resolvedPath(spell spelling, abs string, seen map[string]struct{}, hops int) (string, bool) {
	// Node's `realpathSync.native` returns an absolute path whatever it is handed, so
	// the TS resolver absolutizes inherently; filepath.EvalSymlinks hands a relative
	// path back relative, and the canonical-case walk would then re-root it at the
	// volume root (`docs/overview.md` → `/docs/overview.md`): a decision, and the
	// write it guards, about a location nobody named. Absolutize against the working
	// directory on entry so every caller gets the same contract as TS. An already
	// absolute path is left exactly as given (filepath.Abs would also Clean it); when
	// there is no working directory to resolve against, the path names no location
	// that can be judged, so the check fails rather than guessing.
	if !filepath.IsAbs(abs) {
		a, err := filepath.Abs(abs)
		if err != nil {
			return "", false
		}
		abs = a
	}
	at := abs
	// EvalSymlinks refuses a loop it can follow to its end (unresolvable, below), but a
	// chain with a missing component is reported absent before any loop in it is seen,
	// so each spelling this resolution enters is tracked exactly as produced: one that
	// leads back to a spelling already entered is refused as the loop it is, and a
	// chain that never repeats but never settles (a component added per hop) is
	// refused once the hops reach maxLinkHops.
	enter := func(next string) bool {
		if seen == nil {
			seen = map[string]struct{}{abs: {}}
		}
		if _, hit := seen[next]; hit {
			return false
		}
		seen[next] = struct{}{}
		at = next
		return true
	}
	for {
		real, err := nativeRealpath(spell, at)
		if err == nil {
			return real, true // path exists (e.g. overwrite target / vendor file)
		}
		// Only genuine nonexistence is rebuilt from the nearest existing ancestor. A
		// permission or I/O error (EACCES, EIO, ELOOP, ENOTDIR, …) means the path
		// exists but cannot be resolved: it FAILS the check rather than being
		// reconstructed as if it were an absent write target: a resolved decision and
		// the write it guards must be about the same real path.
		if !os.IsNotExist(err) {
			return "", false
		}
		bare := bareSpelling(at)
		// A dangling symlink at the final component: EvalSymlinks cannot follow it to a
		// missing target, but a write WOULD follow it there, so follow the link rather
		// than treating its own name as the location. The location checked is then the
		// location a write through this path reaches. A missing final component that
		// is not a symlink falls through to the ancestor walk, the normal
		// not-yet-created write target.
		if st, lerr := lstat(bare); lerr == nil && st.Mode()&os.ModeSymlink != 0 {
			if hops >= maxLinkHops {
				return "", false
			}
			next, ok := linkNext(bare)
			if !ok || !enter(next) {
				return "", false
			}
			hops++
			continue
		}
		// Walk to the nearest existing ancestor. A dangling symlink in an INTERMEDIATE
		// component is not "absent": a write would follow it, so the walk follows it
		// too and re-roots the remainder onto the link's target, rather than climbing
		// past it and rebuilding the link's own name. The location checked is then the
		// location a write through this path reaches.
		p := dirOf(bare)
		below := []string{baseOf(bare)}
		relinked := ""
		for !Exists(p) && dirOf(p) != p {
			st, lerr := lstat(p)
			if lerr != nil && !os.IsNotExist(lerr) {
				return "", false // p is present but cannot be lstat'd (permission/I/O)
			}
			if lerr == nil && st.Mode()&os.ModeSymlink != 0 {
				if hops >= maxLinkHops {
					return "", false
				}
				next, ok := linkNext(p)
				if !ok {
					return "", false
				}
				relinked = spelledUnder(next, below)
				break
			}
			below = append([]string{baseOf(p)}, below...)
			p = dirOf(p)
		}
		if relinked != "" {
			if !enter(relinked) {
				return "", false
			}
			hops++
			continue
		}
		ancestor, err := nativeRealpath(spell, p)
		if err != nil {
			return "", false
		}
		// Every name kept lies below the first missing component, which is not a link,
		// so nothing can stand under it and a ".." there drops the name before it, as
		// the kernel would. A ".." that climbs back to the ancestor is in a directory
		// where links can stand, so the rest is handed to EvalSymlinks again: no link
		// is followed, so no hop is counted, and every such entry consumes a name.
		names := []string{}
		var rest []string
		for i, name := range below {
			if name == "" || name == "." {
				continue
			}
			if name != ".." {
				names = append(names, name)
				continue
			}
			if len(names) == 0 {
				rest = below[i:]
				break
			}
			names = names[:len(names)-1]
			if len(names) == 0 {
				rest = below[i+1:]
				break
			}
		}
		if len(rest) == 0 {
			// Joined over names alone, so the join cleans nothing a link could stand in.
			return filepath.Join(append([]string{ancestor}, names...)...), true
		}
		if !enter(spelledUnder(ancestor, rest)) {
			return "", false
		}
	}
}

// bareSpelling is abs as the kernel reads its components: every run of separators
// after the volume folded to one, then a trailing separator dropped, the volume root
// kept. A run names no component, so the fold never adds, removes or reorders a "."
// or a "..".
func bareSpelling(abs string) string {
	vol := filepath.VolumeName(abs)
	b := make([]byte, 0, len(abs))
	b = append(b, vol...)
	for i := len(vol); i < len(abs); i++ {
		if !os.IsPathSeparator(abs[i]) {
			b = append(b, abs[i])
		} else if len(b) == len(vol) || b[len(b)-1] != filepath.Separator {
			b = append(b, filepath.Separator)
		}
	}
	if len(b) > len(vol)+1 && b[len(b)-1] == filepath.Separator {
		b = b[:len(b)-1]
	}
	return string(b)
}

// dirOf is abs's directory as spelled, the volume root kept: filepath.Dir cleans its
// result, which would collapse a ".." before the components it crosses are resolved.
func dirOf(abs string) string {
	vol := len(filepath.VolumeName(abs))
	i := len(abs) - 1
	for i >= vol && !os.IsPathSeparator(abs[i]) {
		i--
	}
	if i < vol {
		return abs[:vol]
	}
	for i > vol && os.IsPathSeparator(abs[i-1]) {
		i--
	}
	if i == vol {
		return abs[:vol+1]
	}
	return abs[:i]
}

// baseOf is abs's final component as spelled.
func baseOf(abs string) string {
	i := len(abs) - 1
	for i >= 0 && !os.IsPathSeparator(abs[i]) {
		i--
	}
	return abs[i+1:]
}

// spelledUnder is dir with names appended by separator and never cleaned, so what
// they spell is left to the next EvalSymlinks.
func spelledUnder(dir string, names []string) string {
	tail := strings.Join(names, string(filepath.Separator))
	if strings.HasSuffix(dir, string(filepath.Separator)) {
		return dir + tail
	}
	return dir + string(filepath.Separator) + tail
}

// linkNext is where a write through the link at link goes next: its target text as
// written when it is absolute, else appended unresolved to the link's directory as
// spelled. ok is false when the link cannot be read.
func linkNext(link string) (string, bool) {
	target, err := readlink(link)
	if err != nil {
		return "", false
	}
	if filepath.IsAbs(target) {
		return target, true
	}
	return spelledUnder(dirOf(link), []string{target}), true
}

// metadataFileVerdict is the ONE declared exception to the role rule, and the only
// place a MetadataFile verdict is constructed: `<root>/.leji/.gitignore`, the ignore
// file the tool keeps for its own tree. It belongs to no role, so
// layout.WritableTarget refuses it and cannot be the judge here: the rule it needs
// is about the REQUESTED entry, which WritableTarget never sees.
//
// ok false means "not this path": every other target falls through to the rule
// unchanged. Otherwise the verdict is allowed on all three conditions, each read off
// the walk that resolved the target, so the exception makes no filesystem call and
// reads the path no second way:
//
//  1. the requested path is exactly `<root>/.leji/.gitignore`: the candidate's
//     components after the root are `.leji` and `.gitignore`, spelled so (a `.LEJI/`
//     spelling is not this path);
//  2. it resolves to itself through a real `<root>/.leji` directory: no link was
//     followed, at most the final name is missing, and the location is that path;
//  3. the entry is absent or a regular file.
//
// When a condition fails the exception REFUSES rather than falling back to an
// allowance: the rule's verdict stands when it already refuses (a `.leji` symlinked
// out of the repository never reaches here, since the walk is the escape), and a
// redirect that happens to land on ordinary content is refused as the requested
// path's own role, never written through. The exception can only narrow, never widen.
func metadataFileVerdict(rootAbs string, walk walkResult, ownRoleRel string) (layout.TargetVerdict, bool) {
	requested := slices.DeleteFunc(slices.Clone(walk.remainder), func(n string) bool { return n == "." })
	if !slices.Equal(requested, strings.Split(layout.LejiIgnoreRel, "/")) {
		return layout.TargetVerdict{}, false
	}
	expected := layout.Abs(rootAbs, layout.LejiIgnoreRel)
	itself := walk.links == 0 && walk.missing <= 1 && walk.location == expected
	if itself && (walk.kind == kindAbsent || walk.kind == kindFile) {
		return layout.TargetVerdict{OK: true, MetadataFile: true}, true
	}
	verdict := layout.WritableTarget(rootAbs, walk.location, ownRoleRel)
	if verdict.OK {
		return layout.TargetVerdict{Role: layout.LejiRole(rootAbs, expected)}, true
	}
	return verdict, true
}

// judgeTarget is one judged target: the verdict the rule returned for the location
// the walk resolved, which is layout.WritableTarget's except at the one declared
// exception above, and that location. The root is the one handed, which every caller
// has from GuardRoot. resolved is "" (and ok false) when the walk left the root or
// could not settle; leaving it is the verdict the rule gives any path outside the root.
func judgeTarget(rootAbs, targetAbs, ownRoleRel string) (verdict layout.TargetVerdict, resolved string, ok bool) {
	walk := locatedWithinRoot(rootAbs, rootAbs, false, targetAbs)
	switch walk.outcome {
	case walkEscapes:
		return layout.TargetVerdict{OutsideRoot: true}, "", false
	case walkUnsettled:
		return layout.TargetVerdict{Unresolvable: true}, "", false
	}
	if exception, isException := metadataFileVerdict(walk.root, walk, ownRoleRel); isException {
		return exception, walk.location, true
	}
	return layout.WritableTarget(walk.root, walk.location, ownRoleRel), walk.location, true
}

// GuardedWrite is the single guarded-write chokepoint (check-before-act).
// Realpath-resolve targetAbs, run layout.WritableTarget on the resolved path, and
// perform the write or clear (through op, on that resolved path) ONLY when the
// target is allowed to land there, which means all of: it resolves at all; it
// resolves INSIDE the repository root, with no exceptions; and it lands outside root
// `.leji/` or inside the one role ownRoleRel names. On refusal nothing is touched:
// the verdict is returned (unresolvable, outside the repository, or the private
// `.leji/` role the target crossed into) so the caller renders the mandated hard
// refusal in its own channel (a generation finding, or a build error) before any
// byte is written.
//
// rootAbs must already be realpath-resolved (GuardRoot). ownRoleRel names the one
// `.leji/` role this write may legitimately land in, or "" when the target has no
// `.leji/` role at all (user content such as overview.md). One home for every write
// whose target derives from user-influenceable input, so a new write site is guarded
// by construction rather than by remembering to guard it, and the guarded
// conveniences below are how command packages reach it, so no command spells a raw
// write primitive of its own.
func GuardedWrite(rootAbs, targetAbs, ownRoleRel string, op func(resolved string) error) (layout.TargetVerdict, error) {
	verdict, resolved, ok := judgeTarget(rootAbs, targetAbs, ownRoleRel)
	if !verdict.OK || !ok {
		return verdict, nil
	}
	return verdict, op(resolved)
}

// WriteOptions tunes WriteFileGuarded. Mode is the mode set at creation (0 means
// the ordinary 0o644 every written file carries); Exclusive creates with O_EXCL, so
// a target that already exists comes back as the Exists verdict rather than being
// overwritten or followed through a planted symlink. Location, when not empty, is
// where a verified read found the target: a target this write's own walk resolves
// anywhere else is refused before anything is created or opened, so bytes decided from
// one file never replace another. Within, when not empty, is a resolved directory: a
// target that resolves anywhere but below it is refused the same way, for a caller that
// writes only in a directory of its own, where the rule alone would let a link inside it
// lead to ordinary content.
type WriteOptions struct {
	Mode      fs.FileMode
	Exclusive bool
	Location  string
	Within    string
}

// WriteFileGuarded writes bytes to a guarded target, creating its parent directories
// only when the write itself happens (a refused run establishes nothing).
//
// An exclusive create is decided on the ORIGINAL directory entry before anything is
// resolved: ANY standing entry (a regular file, a directory, a symlink whether it
// dangles or not) is Exists. Resolving first would defeat the point, because a
// dangling symlink resolves to its missing destination, and O_EXCL on that
// destination would happily create the file the link points at. Nothing stands there
// ⇒ the resolved path is judged (its parents included) and O_EXCL makes the create
// fail if anything stands at the name when it runs. The entry is read by the walk up to the
// final component, which it does not follow, so a trailing separator never makes a
// standing link read as nothing standing, and a target under a link out of the root
// is the escape, whatever stands where that link leads. A walk that cannot settle is
// refused before anything else is called.
func WriteFileGuarded(rootAbs, targetAbs, ownRoleRel string, bytes []byte, opts WriteOptions) (layout.TargetVerdict, error) {
	if opts.Exclusive {
		standing := walkWithinRoot(rootAbs, rootAbs, false, targetAbs, false)
		switch {
		case standing.outcome == walkEscapes:
			return layout.TargetVerdict{OutsideRoot: true}, nil
		case standing.outcome == walkUnsettled:
			return layout.TargetVerdict{Unresolvable: true}, nil
		case standing.kind != kindAbsent:
			return layout.TargetVerdict{Exists: true}, nil
		}
	}
	mode := opts.Mode
	if mode == 0 {
		mode = 0o644
	}
	exists, moved := false, false
	verdict, err := GuardedWrite(rootAbs, targetAbs, ownRoleRel, func(resolved string) error {
		if opts.Location != "" && resolved != opts.Location {
			moved = true
			return nil
		}
		if opts.Within != "" && !strings.HasPrefix(resolved, opts.Within+string(filepath.Separator)) {
			moved = true
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(resolved), 0o755); err != nil {
			return err
		}
		if !opts.Exclusive {
			return os.WriteFile(resolved, bytes, mode)
		}
		f, err := os.OpenFile(resolved, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
		if err != nil {
			if os.IsExist(err) {
				exists = true
				return nil
			}
			return err
		}
		if _, werr := f.Write(bytes); werr != nil {
			_ = f.Close()
			return werr
		}
		return f.Close()
	})
	if moved {
		return layout.TargetVerdict{Unresolvable: true}, nil
	}
	if exists {
		return layout.TargetVerdict{Exists: true}, nil
	}
	return verdict, err
}

// MkdirpGuarded creates a guarded directory and every missing parent, and hands back
// the RESOLVED path it was created at, so every act that follows works from the path
// the rule judged rather than re-joining its own. real is "" when the verdict refuses.
func MkdirpGuarded(rootAbs, targetAbs, ownRoleRel string) (verdict layout.TargetVerdict, real string, err error) {
	verdict, resolved, ok := judgeTarget(rootAbs, targetAbs, ownRoleRel)
	if !verdict.OK || !ok {
		return verdict, "", nil
	}
	if err := os.MkdirAll(resolved, 0o755); err != nil {
		return verdict, "", err
	}
	return verdict, resolved, nil
}

// clearableBelow reports whether everything below target can be cleared without
// following anything. Each entry is read as the walk reads a path component, and only a
// plain directory is listed: a reparse point that presents a directory is not one, and
// neither it nor an entry the walk cannot classify is this clear's to list or to remove.
// On Windows a name the platform's path rules would rewrite (a trailing dot or space, a
// device name) may address another entry than the one listed, so it cannot be classified.
func clearableBelow(target string) bool {
	info, err := lstat(target)
	if err != nil {
		return os.IsNotExist(err)
	}
	if !info.IsDir() {
		return true
	}
	pending := []string{target}
	for len(pending) > 0 {
		dir := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		entries, err := readDir(dir)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return false
		}
		for _, e := range entries {
			name := e.Name()
			var found classified
			if windows {
				if rereadByWin32(name) {
					return false
				}
				found = classifyWindows(dir, name, map[string][]os.DirEntry{dir: {e}})
			} else {
				found = classifyPosix(dir, name)
			}
			switch found.kind {
			case kindStop:
				return false
			case kindDir:
				// The listing's own type, which reads nothing more: a reparse point that
				// presents a directory carries another type bit beside the directory bit.
				if windows && e.Type() != os.ModeDir {
					return false
				}
				pending = append(pending, joinedUnder(dir, []string{found.name}))
			}
		}
	}
	return true
}

// StandingEntry is the entry at abs, its link not followed, or nil when nothing stands
// there, which only "no such file" shows. A lookup that fails for another reason is an
// error, since what stands there is not known, and so are numbers that cannot be read.
// os.SameFile reads them on Windows when it first compares, by the path, so they are read
// here, and a later comparison is with the entry found now.
func StandingEntry(abs string) (os.FileInfo, error) {
	st, err := lstat(abs)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !os.SameFile(st, st) {
		return nil, errors.New("no file number for " + strconv.Quote(abs))
	}
	return st, nil
}

// JudgedTarget is a target a caller has judged by a rule of its own: where it was, and what
// stood there, nil for nothing.
type JudgedTarget struct {
	Location string
	Entry    os.FileInfo
}

// asJudged reports whether a clear at resolved would meet what judged names: the same
// location, and the entry that stood there or nothing.
func asJudged(judged JudgedTarget, resolved string) bool {
	if resolved != judged.Location {
		return false
	}
	found, err := StandingEntry(resolved)
	if err != nil {
		return false
	}
	return found == nil || judged.Entry != nil && os.SameFile(found, judged.Entry)
}

// RmGuarded clears a guarded target: recursive, and absent is success (the
// clean-rebuild form every generator uses). Nothing below the target is followed: an
// entry that cannot be classified refuses the clear before anything is removed, and the
// removal deletes each entry as itself, opening a directory only without following it.
//
// judged, at most one, is the target as a caller has already judged it by a rule of its
// own. Where the walk lands elsewhere, or another entry stands there, or one where there was
// none, that rule did not allow what stands at the target now, so the clear is refused
// before anything is listed or removed.
func RmGuarded(rootAbs, targetAbs, ownRoleRel string, judged ...JudgedTarget) (layout.TargetVerdict, error) {
	refused := false
	verdict, err := GuardedWrite(rootAbs, targetAbs, ownRoleRel, func(resolved string) error {
		if len(judged) > 0 && !asJudged(judged[0], resolved) || !clearableBelow(resolved) {
			refused = true
			return nil
		}
		return os.RemoveAll(resolved)
	})
	if refused {
		return layout.TargetVerdict{Unresolvable: true}, nil
	}
	return verdict, err
}

// RenameGuarded renames with BOTH ends judged before either is touched, so neither
// the source nor the destination can be redirected out of the rule by a planted
// symlink.
func RenameGuarded(rootAbs, fromAbs, toAbs, ownRoleRel string) (layout.TargetVerdict, error) {
	fromVerdict, from, ok := judgeTarget(rootAbs, fromAbs, ownRoleRel)
	if !fromVerdict.OK || !ok {
		return fromVerdict, nil
	}
	toVerdict, to, ok := judgeTarget(rootAbs, toAbs, ownRoleRel)
	if !toVerdict.OK || !ok {
		return toVerdict, nil
	}
	return toVerdict, os.Rename(from, to)
}

// ChmodGuarded sets the mode of a guarded target.
func ChmodGuarded(rootAbs, targetAbs, ownRoleRel string, mode fs.FileMode) (layout.TargetVerdict, error) {
	return GuardedWrite(rootAbs, targetAbs, ownRoleRel, func(resolved string) error {
		return os.Chmod(resolved, mode)
	})
}

// GuardedOpen is a guarded destination opened for writing: the file and the resolved
// path it is bound to, or the refusal verdict. The caller writes into File and closes
// it; the bytes then land in the file the rule judged, never in a path reopened
// afterwards. File is nil exactly when Verdict refuses.
type GuardedOpen struct {
	File    *os.File
	Real    string
	Verdict layout.TargetVerdict
}

// OpenWriteGuarded opens a guarded destination for writing (truncating), creating its
// parent directories only when the open actually happens. mode is the creation mode
// (0 means 0o644).
func OpenWriteGuarded(rootAbs, targetAbs, ownRoleRel string, mode fs.FileMode) (GuardedOpen, error) {
	verdict, resolved, ok := judgeTarget(rootAbs, targetAbs, ownRoleRel)
	if !verdict.OK || !ok {
		return GuardedOpen{Verdict: verdict}, nil
	}
	if mode == 0 {
		mode = 0o644
	}
	if err := os.MkdirAll(filepath.Dir(resolved), 0o755); err != nil {
		return GuardedOpen{Verdict: verdict}, err
	}
	f, err := os.OpenFile(resolved, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return GuardedOpen{Verdict: verdict}, err
	}
	return GuardedOpen{File: f, Real: resolved, Verdict: verdict}, nil
}

// WriteFileAtomicGuarded writes a guarded target atomically: a new file in the
// destination's directory, then a rename onto the destination, so an interrupted write
// never leaves a partial file.
//
// The new file is this call's own. Its name is a dot and nine hexadecimal digits from
// the system's random source: the same length whatever the destination is called, and
// never longer than the destination's name with `.leji-tmp` after it, so a path the
// filesystem held before still fits. It is created exclusively, so an entry already
// standing at that name is an error and is never opened. The bytes go through the
// descriptor that create returned, and a failure removes that one name and nothing
// else: one unlink, never a path reached through a link and never a directory. No other
// entry beside the destination is followed, written, renamed or removed, whatever
// stands there.
//
// The role rule is read for this write at `<target>.leji-tmp` in the destination's
// directory, without following anything standing there, and that verdict allows or
// refuses the destination. It is also read at the new file's own place, so that file never lands outside
// the caller's role. The destination itself is judged as every guarded write is.
func WriteFileAtomicGuarded(rootAbs, targetAbs, ownRoleRel string, bytes []byte) (layout.TargetVerdict, error) {
	sibling := targetAbs + ".leji-tmp"
	standing := walkWithinRoot(rootAbs, rootAbs, false, sibling, false)
	switch standing.outcome {
	case walkEscapes:
		return layout.TargetVerdict{OutsideRoot: true}, nil
	case walkUnsettled:
		return layout.TargetVerdict{Unresolvable: true}, nil
	}
	dirVerdict, dir, ok := judgeTarget(rootAbs, dirOf(sibling), ownRoleRel)
	if !ok {
		return dirVerdict, nil
	}
	if place := layout.WritableTarget(rootAbs, joinedUnder(dir, []string{baseOf(sibling)}), ownRoleRel); !place.OK {
		return place, nil
	}
	destVerdict, dest, ok := judgeTarget(rootAbs, targetAbs, ownRoleRel)
	if !destVerdict.OK || !ok {
		return destVerdict, nil
	}
	// The name is never the destination: a destination reached through a link can name a
	// missing entry spelled like this one in the same directory, and creating it there
	// would write the destination in place. Letter case is folded, as a case-insensitive
	// volume folds it, and only for ASCII letters, as the other SDKs fold it.
	fold := func(p string) string {
		b := []byte(p)
		for i, c := range b {
			if 'A' <= c && c <= 'Z' {
				b[i] = c + ('a' - 'A')
			}
		}
		return string(b)
	}
	draw := func() (string, error) {
		var token [5]byte
		if _, err := rand.Read(token[:]); err != nil {
			return "", err
		}
		return joinedUnder(dir, []string{"." + hex.EncodeToString(token[:])[:9]}), nil
	}
	tmp, err := draw()
	if err != nil {
		return destVerdict, err
	}
	if fold(tmp) == fold(dest) {
		if tmp, err = draw(); err != nil {
			return destVerdict, err
		}
	}
	if fold(tmp) == fold(dest) {
		return destVerdict, &fs.PathError{Op: "open", Path: tmp, Err: syscall.EEXIST}
	}
	if own := layout.WritableTarget(rootAbs, tmp, ownRoleRel); !own.OK {
		return own, nil
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return destVerdict, err
	}
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return destVerdict, err
	}
	write := func() error {
		_, err := f.Write(bytes)
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return err
		}
		if err := maybeInjectWriteFailure(); err != nil {
			return err
		}
		return os.Rename(tmp, dest)
	}
	if err := write(); err != nil {
		// Best-effort cleanup; the caller reports the original failure. One unlink of the
		// name this call created, not os.Remove, which falls back to removing a directory.
		_ = syscall.Unlink(tmp)
		return destVerdict, err
	}
	return destVerdict, nil
}

// maybeInjectWriteFailure is test-only fault injection for WriteFileAtomicGuarded:
// with LEJI_TEST_FAIL_RENAME set, fail after the temp file exists but before the
// rename, to exercise the cleanup and the caller's normalized-error path.
func maybeInjectWriteFailure() error {
	if os.Getenv("LEJI_TEST_FAIL_RENAME") != "" {
		return errors.New("injected write failure")
	}
	return nil
}

// VerifiedSource is an opened source: the file when it passed every check (the
// caller closes it), else nil, with the resolved path, when it could be resolved
// at all, so a refusal can name where the source actually landed.
type VerifiedSource struct {
	File *os.File
	Real string
	// Resolved is false when the path could not be resolved at all.
	Resolved bool
}

// OpenVerifiedSource is the guarded-READ counterpart of GuardedWrite
// (check-before-act), for every source whose bytes are about to be served, linted, or
// exported. Resolve abs, judge the RESOLVED path with allow, then open that path and
// prove the DESCRIPTOR is a regular file with fstat, so the file the check judged is
// the file the read gets. A path-based check leaves two windows open: an ancestor
// directory swapped to a symlink after enumeration (an lstat of the final component
// follows it and reports an ordinary file), and the gap between any check and a later
// read or copy by path. Reading from the descriptor closes both: the inode is pinned
// by the open.
//
// The open itself is by path, so one window survives that: a swap landing between the
// resolve above and the open makes the open follow the new link, and fstat sees only an
// ordinary regular file. So the source is resolved ONCE MORE after the open and the
// descriptor is required to be that same location and that same file identity (os.SameFile,
// the portable (dev, ino) comparison): the bytes about to be read are then provably the
// ones allow judged. What remains is the recorded check-before-act limit
// (docs/practice/trust-boundary.md): an attacker must swap AND revert within the
// open→recheck span to pass both resolutions. The reference
// implementation states the same limit for the same reason, so this port keeps the
// resolve→open→fstat→recheck order rather than reaching for a platform openat: the
// observable behavior is the contract, and it must be identical in all three SDKs.
//
// The caller closes File when it is non-nil, and owns the refusal semantics (a silent
// drop, a boundary warning, or an error), since only it knows which the source deserves.
// A source that vanished between the check and the open is one such refusal; any other
// I/O error on an allowed path is the filesystem failing rather than the boundary
// refusing, so it is returned as an error, as a read by path always has been.
func OpenVerifiedSource(abs string, allow func(resolved string) bool) (VerifiedSource, error) {
	return openVerifiedSourceUnder("", abs, allow, nil)
}

// OpenVerifiedSourceUnderRoot is OpenVerifiedSource with the containment walk from root
// as its resolver, at the check and at the recheck alike, as the reference's
// openVerifiedSource and the Python open_verified_source accept one: abs is located by
// ResolvedUnderRoot, so a path whose walk leaves root or cannot settle is refused before
// anything is opened, and no path below root reaches a native resolver. root is the
// spelling abs was joined from. The open, the fstat and the recheck are the verified
// open's own, unchanged.
func OpenVerifiedSourceUnderRoot(root, abs string, allow func(resolved string) bool) (VerifiedSource, error) {
	return openVerifiedSourceUnder("", abs, allow, func(p string) (string, bool) { return ResolvedUnderRoot(root, p) })
}

// openVerifiedSourceUnder is OpenVerifiedSource with a prefix already known to be
// canonical (the resolved repository root the write rule is about), so only the
// components below it are read back from the filesystem. Semantics are identical.
//
// resolve is how the source is located, at the check and at the recheck. nil is the
// root-less resolution under base; the root-carrying verified read hands it the
// containment walk, so no path below the root reaches a native resolver.
func openVerifiedSourceUnder(base, abs string, allow func(resolved string) bool, resolve func(abs string) (string, bool)) (VerifiedSource, error) {
	if resolve == nil {
		resolve = func(abs string) (string, bool) { return ResolvedPathUnder(base, abs) }
	}
	real, ok := resolve(abs)
	if !ok {
		return VerifiedSource{}, nil
	}
	if !allow(real) {
		return VerifiedSource{Real: real, Resolved: true}, nil
	}
	f, err := open(real)
	if err != nil {
		if os.IsNotExist(err) {
			return VerifiedSource{Real: real, Resolved: true}, nil // gone between the check and the open
		}
		return VerifiedSource{Real: real, Resolved: true}, err
	}
	opened, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return VerifiedSource{Real: real, Resolved: true}, nil
	}
	if !opened.Mode().IsRegular() {
		_ = f.Close()
		return VerifiedSource{Real: real, Resolved: true}, nil
	}
	// The recheck. A refusal names where the source resolves NOW, not where it resolved
	// before the swap, so the caller's boundary message points at the role the bytes
	// would actually have come from, but only where that is a place at all. The
	// recheck path is stat'd FIRST, exactly as the reference implementation does: a
	// path that cannot be resolved, or that resolves to a dangling target no stat can
	// reach, names no location for a refusal to carry, so the originally allowed path
	// comes back and the caller drops the source as silently as it drops a redirect.
	// Only a stat that succeeded is compared, on location and on file identity alike.
	recheck, ok := resolve(abs)
	if !ok {
		_ = f.Close()
		return VerifiedSource{Real: real, Resolved: true}, nil
	}
	landed, lerr := stat(recheck)
	if lerr != nil {
		_ = f.Close()
		return VerifiedSource{Real: real, Resolved: true}, nil
	}
	if recheck != real || !os.SameFile(opened, landed) {
		_ = f.Close()
		return VerifiedSource{Real: recheck, Resolved: true}, nil
	}
	return VerifiedSource{File: f, Real: real, Resolved: true}, nil
}

// ReadStatus is which of the three outcomes a TargetRead carries.
type ReadStatus string

const (
	// ReadAbsent is nothing standing at the target: the create path.
	ReadAbsent ReadStatus = "absent"
	// ReadRegular is a verified regular file, its bytes carried along.
	ReadRegular ReadStatus = "regular"
	// ReadRefused is a standing entry this run refuses to act through.
	ReadRefused ReadStatus = "refused"
)

// RefusalReason is why a TargetRead refused: the resolved target left the
// repository, crossed into another `.leji/` role, is not a regular file, or is a
// standing entry this run could not verify.
type RefusalReason string

const (
	// RefusedOutsideRoot is a target resolving outside the repository root.
	RefusedOutsideRoot RefusalReason = "outside-root"
	// RefusedOtherRole is a target resolving into a `.leji/` role this act does not own.
	RefusedOtherRole RefusalReason = "other-role"
	// RefusedNotRegular is a directory, socket, FIFO, device node, or a link to one.
	RefusedNotRegular RefusalReason = "not-regular"
	// RefusedUnverifiable is a standing entry no verified descriptor could be proved for.
	RefusedUnverifiable RefusalReason = "unverifiable"
)

// TargetRead is what stood at a read-then-act target, judged by the same rule the
// write will be: nothing (ReadAbsent), a regular file whose verified bytes are
// carried along with, in Linked, whether the walk followed a link to it (ReadRegular),
// or a standing entry this run refuses to act through (ReadRefused, with the reason and,
// when it resolved at all, Resolved: where it resolved).
type TargetRead struct {
	Status   ReadStatus
	Real     string
	Resolved bool
	Linked   bool
	Bytes    []byte
	Reason   RefusalReason
}

// VerifiedTargetRead reads a target that is about to be written, under the write rule
// itself: the shape every "look at what is there, then act on it" command needs, so
// none of them re-composes it.
//
// The walk decides first, before anything is opened or stat'd: a target that leaves
// the root is RefusedOutsideRoot, and one the walk cannot settle is
// RefusedUnverifiable, with no location and no further call. Then the kind of what
// stands at the walk's location: a socket, a FIFO, a device node or a directory is
// refused rather than opened. A regular file is judged against layout.WritableTarget
// for this role, then the verified open opens the location, proves the descriptor is
// a regular file, walks the target again and requires the same location and the same
// file, so the bytes come back from the inode the rule cleared.
//
// ReadAbsent is nothing standing at the location, unless the target itself is a link:
// a dangling link resolves to a missing destination while the link is still standing,
// and a standing entry this run could not verify is ReadRefused/RefusedUnverifiable,
// never a write through it. Operational I/O failures on an allowed path PROPAGATE as
// errors, as a read by path always has; only containment, entry kind, and
// verification become refusals.
func VerifiedTargetRead(rootAbs, targetAbs, ownRoleRel string) (TargetRead, error) {
	walk := locatedWithinRoot(rootAbs, rootAbs, false, targetAbs)
	switch walk.outcome {
	case walkEscapes:
		return TargetRead{Status: ReadRefused, Reason: RefusedOutsideRoot}, nil
	case walkUnsettled:
		return TargetRead{Status: ReadRefused, Reason: RefusedUnverifiable}, nil
	}
	refused := func(reason RefusalReason) (TargetRead, error) {
		return TargetRead{Status: ReadRefused, Real: walk.location, Resolved: true, Reason: reason}, nil
	}
	switch {
	case walk.kind == kindAbsent && walk.finalLink:
		return refused(RefusedUnverifiable)
	case walk.kind == kindAbsent:
		return TargetRead{Status: ReadAbsent, Real: walk.location, Resolved: true}, nil
	case walk.kind != kindFile:
		return refused(RefusedNotRegular)
	}
	// The same rule the write will be judged by, the declared exception included: the
	// read-then-act pair must agree, or the one target that belongs to no role could be
	// read here and refused at the write (or the reverse).
	verdict, isException := metadataFileVerdict(walk.root, walk, ownRoleRel)
	if !isException {
		verdict = layout.WritableTarget(walk.root, walk.location, ownRoleRel)
	}
	if verdict.OutsideRoot {
		return refused(RefusedOutsideRoot)
	}
	if !verdict.OK {
		return refused(RefusedOtherRole)
	}
	src, err := openVerifiedSourceUnder(rootAbs, targetAbs, func(resolved string) bool {
		return resolved == walk.location
	}, func(abs string) (string, bool) {
		again := locatedWithinRoot(rootAbs, rootAbs, false, abs)
		return again.location, again.outcome == walkInside && again.kind == kindFile
	})
	if err != nil {
		return TargetRead{}, err
	}
	if src.File != nil {
		bytes, rerr := io.ReadAll(src.File)
		_ = src.File.Close()
		if rerr != nil {
			return TargetRead{}, rerr
		}
		return TargetRead{Status: ReadRegular, Real: src.Real, Resolved: true, Linked: walk.links > 0, Bytes: bytes}, nil
	}
	// What the walk judged did not stay put long enough to be read: a refusal, never a
	// read of whatever stands there now.
	if src.Resolved {
		return TargetRead{Status: ReadRefused, Real: src.Real, Resolved: true, Reason: RefusedUnverifiable}, nil
	}
	return refused(RefusedUnverifiable)
}

func Exists(abs string) bool {
	_, err := stat(abs)
	return err == nil
}

func IsDir(abs string) bool {
	info, err := stat(abs)
	return err == nil && info.IsDir()
}

func IsFile(abs string) bool {
	info, err := stat(abs)
	return err == nil && info.Mode().IsRegular()
}

func ReadText(abs string) (string, error) {
	b, err := os.ReadFile(abs)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// ReadTextWithin mirrors Node's readTextWithin: ok is false unless abs is a regular
// file that resolves inside root and reads cleanly.
//
// Containment is judged first and existence second, the order the link resolver
// already uses, so the trust-boundary idiom reads the same way everywhere. Both
// must pass, so the returned value is unchanged either way.
func ReadTextWithin(root, abs string) (string, bool) {
	if !ResolvedWithinRoot(root, abs) || !IsFile(abs) {
		return "", false
	}
	text, err := ReadText(abs)
	if err != nil {
		return "", false
	}
	return text, true
}

// WalkMd collects markdown under a declared path (file or directory), as sorted
// repo-relative POSIX paths.
//
// The declared path is judged by the walk before anything is listed, and a directory
// is listed at the location the walk resolved, never at its spelling, so a declared
// path that links out of the root lists nothing. Each child is judged by the walk
// before its kind decides descent or collection. Output paths are the declared path
// plus each child's place below it, so they read as declared.
//
// leaveOut, when it is not nil, is asked the declared path and then each directory before
// it is entered, by its output path; what it says yes to contributes nothing. A collected
// file below them is a plain file in its directory, so it leads nowhere else and is not
// asked.
func WalkMd(root, relPath string, leaveOut func(relPath string) bool) []string {
	abs := filepath.Join(root, relPath)
	R, ok := standingRoot(root, false)
	if !ok {
		return []string{}
	}
	declared := walkWithinRoot(root, R, true, abs, true)
	if declared.outcome != walkInside {
		return []string{}
	}
	if declared.kind != kindFile && declared.kind != kindDir {
		return []string{}
	}
	if leaveOut != nil && leaveOut(relPath) {
		return []string{}
	}
	if declared.kind == kindFile {
		if strings.HasSuffix(relPath, ".md") {
			return []string{ToPosix(relPath)}
		}
		return []string{}
	}
	placed := func(below []string) (string, bool) {
		rel, err := filepath.Rel(root, filepath.Join(append([]string{abs}, below...)...))
		return ToPosix(rel), err == nil
	}
	type listed struct {
		dir   string   // the location it is listed at
		below []string // its place below the declared path
	}
	out := []string{}
	stack := []listed{{dir: declared.location}}
	for len(stack) > 0 {
		at := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, err := readDir(at.dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasPrefix(name, ".") {
				continue
			}
			// Exclude entries the walk does not keep inside the repository root, so a
			// walk cannot follow a link out of the tree.
			full := filepath.Join(at.dir, name)
			if walkWithinRoot(root, declared.root, true, full, true).outcome != walkInside {
				continue
			}
			below := append(slices.Clone(at.below), name)
			if entry.IsDir() {
				if name == "node_modules" {
					continue
				}
				if leaveOut != nil {
					if rel, ok := placed(below); ok && leaveOut(rel) {
						continue
					}
				}
				stack = append(stack, listed{dir: full, below: below})
			} else if entry.Type().IsRegular() && strings.HasSuffix(name, ".md") {
				if rel, ok := placed(below); ok {
					out = append(out, rel)
				}
			}
		}
	}
	sort.Strings(out)
	return out
}

// WalkTree is the viewer's sidebar browse walk; an alias for WalkMd, so it
// inherits the dotfile/node_modules skip and symlink containment.
func WalkTree(root, relPath string, leaveOut func(relPath string) bool) []string {
	return WalkMd(root, relPath, leaveOut)
}

func StripSlash(p string) string {
	return strings.TrimSuffix(p, "/")
}

// JoinUnderRoot joins sub under a context root (POSIX), treating "." or "" as the
// repository root, so JoinUnderRoot(".", "context/") is "context/", never the
// hidden ".context/" a bare concatenation would produce.
func JoinUnderRoot(rootPath, sub string) string {
	base := StripSlash(rootPath)
	if base == "" || base == "." {
		return sub
	}
	return base + "/" + sub
}

// UnderPath is true when relPath is the declared path itself or falls under it.
func UnderPath(relPath, declared string) bool {
	base := StripSlash(declared)
	if base == "" || base == "." {
		return true
	}
	return relPath == base || strings.HasPrefix(relPath, base+"/")
}
