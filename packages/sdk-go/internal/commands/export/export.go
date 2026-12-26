// Package export is `leji export` (and `leji viewer build`, its co-equal name for
// the same operation): the static export pipeline, in its own package so its
// transitive import set can be checked. Nothing here (and nothing it imports)
// pulls in `net`, `net/http`, `net/url` or any other network package; the local
// preview server keeps all of that in `commands/serve`. The only subprocess the
// pipeline reaches is `git`, through the mount status the manifest page renders,
// with lazy fetch disabled. A `go list -deps` test pins the first claim.
package export

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
	"github.com/leji-org/leji/packages/sdk-go/internal/lejiignore"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/renderlint"
)

// ProtectWarning is the protect-your-context warning surfaced by `leji export`
// (stdout and a comment in the exported index.html).
const ProtectWarning = "This is your context layer (identity, invariants, decisions, sometimes sensitive internal knowledge). Host the exported folder behind internal authentication, not a public or shared bucket where it could be indexed or leaked. Active file types (.htm, .html, .js, .mjs, .xhtml) are left out of the exported content: a static host would serve them as same-origin documents that execute with no policy."

// exportMarker is the first bytes an export writes into its index.html, under
// either of the command's names. A target directory carrying this marker is a
// previous export and may be cleared; any other non-empty directory is somebody's
// content and is never removed. The marker is a byte contract shared with the Node
// and Python SDKs, so it reads as it has always read: an export written by any of
// the three, under either name, is clearable by any of the three.
const exportMarker = "<!--\n  Leji viewer (leji viewer build).\n"

// StrictLintRules are the lint-class rules `--strict` promotes to a failed run. The
// gate is rule-scoped rather than "any finding": ordinary viewer warnings (an
// unresolved `viewer.homepage`, say) stay warnings under `--strict`, and error
// findings fail the run with or without it. The rendering lint's `render-unsupported`
// is the class the flag exists for; a later lint rule joins it here.
var StrictLintRules = map[string]bool{renderlint.RenderUnsupportedRule: true}

// standingOut and listOut are the lookup of the output that its judgment makes and the
// listing that clearableExport makes. A test plants their answers; nothing else rebinds
// them.
var (
	standingOut = fsx.StandingEntry
	listOut     = os.ReadDir
)

// clearableExport reports whether the export may clear dir, where entry stands: nothing, an
// empty directory, or a previous export. Anything else (a file, a populated directory the
// exporter did not write) is content the tool must not delete. The lookup that gave entry is
// the only thing that shows absence: a listing that fails, for any reason, shows nothing
// about what the folder holds, so it is not clearable, and what it did list is not used.
//
// The marker decides a recursive delete, so it is read through the verified read: the
// bytes that authorize clearing the tree come from the descriptor the rule cleared,
// never from a pathname that a planted index.html link could point elsewhere. A
// marker file that cannot be verified is simply not a previous export, and neither is a
// link: the page it leads to marks the folder that page is in, not this one. An
// operational read failure on an allowed path is the filesystem failing rather than
// the boundary refusing: it travels out as an error, exactly as the reference lets it
// throw, rather than authorizing or denying a recursive delete on a guess.
func clearableExport(rootAbs, dir string, entry os.FileInfo) (bool, error) {
	if entry == nil {
		return true, nil
	}
	if !entry.IsDir() {
		return false, nil
	}
	entries, err := listOut(dir)
	if err != nil {
		return false, nil
	}
	if len(entries) == 0 {
		return true, nil
	}
	page := filepath.Join(dir, "index.html")
	pageEntry, err := fsx.StandingEntry(page)
	if err != nil || pageEntry == nil || pageEntry.Mode()&os.ModeSymlink != 0 {
		return false, nil
	}
	marker, err := fsx.VerifiedTargetRead(rootAbs, page, layout.DistRel)
	if err != nil {
		return false, err
	}
	if marker.Status != fsx.ReadRegular {
		return false, nil
	}
	return strings.HasPrefix(string(marker.Bytes), exportMarker), nil
}

// entryAt is the lookup of an entry, its link not followed, that standsIn makes. A test
// plants its answers; nothing else rebinds it.
var entryAt = os.Lstat

// standsIn reports whether folder is inner or stands above it, compared as entries: by
// device and file number, folder with inner and with each folder above it up to the
// repository root, the root itself aside. Both are locations the walk gave, so no link
// stands in either, and none is followed. An absent folder is passed over; a lookup that
// fails for another reason counts as true, since what it would show cannot be ruled out,
// and so do numbers that cannot be read: os.SameFile reads them on Windows when it
// compares, and answers false when it cannot.
func standsIn(rootAbs, inner, folder string) bool {
	held, err := entryAt(folder)
	if err != nil {
		return !os.IsNotExist(err)
	}
	for at := inner; at != rootAbs && at != filepath.Dir(at); at = filepath.Dir(at) {
		st, err := entryAt(at)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil || os.SameFile(st, held) || !os.SameFile(st, st) || !os.SameFile(held, held) {
			return true
		}
	}
	return false
}

// BuildResult is the result of BuildViewer: the relative output dir, the findings
// the run reports, and whether the tree was written. Wrote is false when a pre-write
// check stopped the run (an error finding, or a lint finding under `--strict`), in
// which case a pre-existing target is byte-untouched. A refusal never returns: it is
// an error.
type BuildResult struct {
	Out      string
	Findings []findings.Finding
	Wrote    bool
}

// Options is how one export run is driven. Strict is the gate: a lint finding fails
// the run before the target is cleared, mirroring `status --strict`. IgnoreContext is
// the invocation's notice state for the self-managed `.leji/.gitignore`, passed
// through to the generation pass this run nests so one invocation notices once; a
// direct SDK call that omits it notices at most once for that call.
type Options struct {
	Strict        bool
	IgnoreContext *lejiignore.Context
	// PrintLine writes one line the export reports on standard error, a source it did
	// not carry. Without it the line is written to standard error as it is.
	PrintLine func(line string)
}

// carriedItem is one entry the content walk enumerated: a rootPath-relative POSIX
// path, and whether it is a directory.
type carriedItem struct {
	rel string
	dir bool
}

// testHookAfterEnumerate, when set by a test in this package, runs once the content
// walk has enumerated the carried set and before any of it is used. It exists for
// the one canary that cannot be planted statically: an ancestor directory swapped to
// a symlink in exactly that window, which is what binds each source's check to the
// descriptor its bytes come from. Nil in every shipped path.
var testHookAfterEnumerate func()

// BuildViewer exports a self-contained static viewer into outRel with the same URL
// contract the local server serves (chrome at the web root, layer markdown under
// /content/), so any static host serves it as-is. The pipeline is fixed: judge the
// output path, regenerate the chrome (server flavor, always), run the pre-write
// checks, and only on a clean result judge the output path again, then clear and write
// the target. An export refused by the first judgment writes nothing anywhere. One
// refused by the second, which reads what generation or anything else changed since,
// leaves the generated viewer and an `overview.md` it created, and clears nothing. A
// failing check leaves a pre-existing export byte-untouched. The exported index.html carries the protect-your-context warning as a comment.
func BuildViewer(root string, m *manifest.Manifest, outRel string, opts Options) (BuildResult, error) {
	// One context for the whole run, whether the caller supplied it or not: this
	// command establishes two roles (the chrome it regenerates and its own output),
	// and a caller that passes none is still one call.
	ignoreContext := opts.IgnoreContext
	if ignoreContext == nil {
		ignoreContext = lejiignore.NewContext()
	}
	// Every path below is resolved by the containment walk from the root, so the path a
	// check judges is the location the write lands on, and nothing outside the root
	// decides it: a symlinked component (or a case-variant spelling of a reserved role
	// on a case-insensitive filesystem) resolves to its real name here, before the
	// reservation and containment rules are applied to it.
	rootAbs := fsx.GuardRoot(root)
	rootDir := fsx.StripSlash(m.RootPath)
	if rootDir == "" {
		rootDir = "."
	}
	contentAbs := rootAbs
	if rootDir != "." {
		contentAbs = filepath.Join(rootAbs, rootDir)
	}
	// contentFound is false when the content root's walk leaves the root or cannot
	// settle: such a content root carries nothing into the export.
	contentLoc, contentFound := fsx.ResolvedUnderRoot(rootAbs, contentAbs)
	distAbs := layout.Abs(rootAbs, layout.DistRel)
	// `--out` is read by its text: joined under the root and cleaned, so a `..` cancels
	// the name before it, whatever stands at that name. A path spelled through the root
	// as the command received it (an absolute `--out`, or a relative one that climbs out
	// and back in by the root's own name) is then rebased onto the resolved root, the one
	// spelling of the root the walk below is handed.
	received, err := fsx.Absolute(root)
	if err != nil {
		return BuildResult{}, err
	}
	var requested string
	switch {
	case outRel == "":
		requested = distAbs
	case filepath.IsAbs(outRel), os.IsPathSeparator(outRel[0]):
		requested = rootedOut(rootAbs, outRel)
	default:
		requested = relativeOut(rootAbs, outRel)
	}
	sep := string(filepath.Separator)
	requestedOut := requested
	if requested == received || strings.HasPrefix(requested, received+sep) {
		requestedOut = filepath.Join(rootAbs, requested[len(received):])
	}
	ref := outRel
	if ref == "" {
		ref = layout.DistRel
	}
	unresolvedRefusal := errors.New(`refusing to build the viewer into "` + ref +
		`": the output path cannot be resolved (permission or I/O error)`)
	// On Windows a name can open another entry than it spells, one ending in a dot or a space
	// among them, and the cleaning above drops such a name where a `..` follows it. So the
	// text is asked as it was given, as the walk asks any path it is handed.
	if filepath.Separator == '\\' && outRel != "" &&
		fsx.ReservedBeforeNormalizing(received, outRel) && fsx.ReservedBeforeNormalizing(rootAbs, outRel) {
		return BuildResult{}, unresolvedRefusal
	}
	outsideRefusal := errors.New(`refusing to build the viewer into "` + ref +
		`": it resolves outside the repository; every write stays inside the repository root, ` +
		`so copy the exported folder to your host instead`)
	// displayed is a location in the output as a run reports it, from the root.
	displayed := func(abs string) string {
		rel, err := filepath.Rel(rootAbs, abs)
		if err != nil {
			return abs
		}
		return rel
	}
	// judgeOutput is every check of the output path, whole: the location it resolves to
	// now with what stands there, or the refusal. It runs before anything is generated and
	// again before the clear.
	judgeOutput := func() (fsx.JudgedTarget, error) {
		refuse := func(message string) (fsx.JudgedTarget, error) {
			return fsx.JudgedTarget{}, errors.New(message)
		}
		// Check-before-act: the output target is walked from the root BEFORE it is judged or
		// written. A walk that leaves the root or cannot settle has no location, and the
		// guarded write, handed the same root and the same path, says which of the two it
		// was; its operation never runs, since the walk refused. An unresolvable path
		// (permission/I/O error, a loop, not mere absence) fails the check rather than being
		// rebuilt lexically and written to.
		outAbs, located := fsx.ResolvedUnderRoot(rootAbs, requestedOut)
		if !located {
			verdict, _ := fsx.GuardedWrite(rootAbs, requestedOut, layout.DistRel, func(string) error { return nil })
			if verdict.OutsideRoot {
				return fsx.JudgedTarget{}, outsideRefusal
			}
			return fsx.JudgedTarget{}, unresolvedRefusal
		}
		// What stands at that location, read once and before every check below, so the entry
		// they allow is the entry the clear is handed. A lookup that fails for another reason
		// than absence says nothing about it, and refuses.
		entry, err := standingOut(outAbs)
		if err != nil {
			return fsx.JudgedTarget{}, unresolvedRefusal
		}
		requestedEntry, err := standingOut(requestedOut)
		if err != nil {
			return fsx.JudgedTarget{}, unresolvedRefusal
		}
		// Placed only now, after the output's entry is read: documents moved to the output
		// before that are found there by this, and ones moved there later are another entry to
		// the clear.
		//
		// Every folder of the repository is inside a context root that is the repository, and
		// none can be compared with one that cannot be placed. There no `--out` is left to
		// pass, so a refusal advises one only elsewhere; with the repository as the context
		// root, what is left is the default output, with no link in its place.
		content := fsx.PlacedUnderRoot(rootAbs, contentAbs)
		inside := content.Outcome == fsx.PlacedInside
		contentAt := contentAbs
		if inside {
			contentAt = content.Location
		}
		placed := inside || content.Outcome == fsx.PlacedEscapes
		defaultOnly := outRel != "" && contentAt == rootAbs
		advice := func(undo, other string) string {
			switch {
			case defaultOnly && requestedOut == distAbs:
				return undo + " and leave out --out"
			case defaultOnly:
				return "leave out --out"
			case placed && contentAt != rootAbs:
				return undo + " or " + other
			}
			return undo
		}
		// The ORIGINAL entry is judged as well as its location, because a dangling symlink is
		// a standing entry and never an absence: judged by its location alone,
		// `.leji/dist -> missing` hands every check below the link's MISSING destination,
		// which reads as an unoccupied target the export then clears and creates: a write
		// through the link.
		if entry == nil && requestedEntry != nil && requestedEntry.Mode()&os.ModeSymlink != 0 {
			return refuse(`refusing to build the viewer into "` + ref +
				`": it is a dangling symlink; ` + advice("remove the symlink", "pass --out"))
		}

		// Check-before-act: the output target is validated against the write rule
		// BEFORE any clean or write, UNCONDITIONALLY: the default `.leji/dist` and a
		// caller `--out` alike, with no empty-outRel fast path around it. It must resolve
		// INSIDE the repository (a `.leji/dist` symlinked out of the tree is refused, not
		// followed: the export folder is yours to copy wherever your host reads it from),
		// and either to its own role (`.leji/dist/`) or clear of `.leji/` altogether; a
		// DIFFERENT private role (`mounts`, `work`, `viewer`, a future one) is refused.
		// Resolved-vs-resolved, so neither a redirecting symlink nor a `.LEJI/` spelling
		// reaches a private role by looking like something else.
		if outVerdict := layout.WritableTarget(rootAbs, outAbs, layout.DistRel); !outVerdict.OK {
			if outVerdict.OutsideRoot {
				return fsx.JudgedTarget{}, outsideRefusal
			}
			return refuse(`refusing to build the viewer into "` + ref + `": it resolves into ` +
				layout.LejiDir + "/" + outVerdict.Role +
				` (private), reserved for the tool's own roles; ` + advice("remove the symlink", "pass --out"))
		}
		// The role reservation is EXACT for a caller-supplied `--out`: `.leji/dist` is the
		// one reserved name it may resolve to, never a path underneath it. (The check-before-act check
		// above allows a target anywhere inside its own role, which is what a generation
		// target needs; an export target is the single directory the role names.)
		if outRel != "" && strings.HasPrefix(outAbs, distAbs+sep) {
			return refuse(`refusing to build the viewer into "` + outRel + `": ` +
				layout.DistRel + ` is the reserved export target itself, never a path inside it`)
		}
		// The output must stay clear of the context root in BOTH directions, so an export
		// never deletes governed content or the layer that contains it, and it says so as a
		// usage error before work starts. The default `.leji/dist` is held to it as a `--out`
		// is, since a link can put it anywhere in the repository; where it stands at its own
		// place, it may stand inside the context root, as it does in a layer whose root is the
		// repository. A location is compared with a location: the content root's, or its
		// spelling when its walk left the repository. A context root that cannot be placed
		// refuses, since nothing can be compared with it; and two locations spelled apart are
		// compared as entries, since the disk can take one for the other.
		ownPlace := outRel == "" && outAbs == distAbs
		collides := outAbs == rootAbs || outAbs == contentAt || !fsx.ResolvedWithinRoot(rootAbs, outAbs) ||
			!ownPlace && strings.HasPrefix(outAbs, contentAt+sep) || strings.HasPrefix(contentAt, outAbs+sep)
		if !collides && inside {
			collides = standsIn(rootAbs, contentAt, outAbs) || !ownPlace && standsIn(rootAbs, outAbs, contentAt)
		}
		if collides || !placed {
			const rule = `must be a path inside the repository, and must not be the repository root, the context root, inside the context root, or a directory containing the context root`
			if outRel == "" {
				return refuse(`refusing to build the viewer into "` + layout.DistRel + `": it ` + rule + `; ` +
					advice("remove the symlink", "pass --out"))
			}
			message := `refusing to build the viewer into "` + outRel + `": --out ` + rule
			if defaultOnly {
				message += "; leave out --out"
			}
			return refuse(message)
		}
		// Never remove a directory this command did not write: the export clears a previous
		// export, and refuses anything else that is already occupied.
		clearable, cerr := clearableExport(rootAbs, outAbs, entry)
		if cerr != nil {
			return fsx.JudgedTarget{}, cerr
		}
		if !clearable {
			displayRef := outRel
			if outRel == "" {
				displayRef = displayed(outAbs)
			}
			return refuse(`refusing to build the viewer into "` + displayRef + `": the target exists and is neither empty nor a previous viewer export; ` +
				advice("remove it", "pick another --out"))
		}
		return fsx.JudgedTarget{Location: outAbs, Entry: entry}, nil
	}
	judgedOut, err := judgeOutput()
	if err != nil {
		return BuildResult{}, err
	}
	outAbs := judgedOut.Location
	outDisplay := displayed(outAbs)

	// The output path has passed every check, so the chrome is regenerated only now: an
	// export refused above has written nothing, the viewer included.
	gen, err := viewer.GenerateViewer(root, m, ignoreContext)
	if err != nil {
		return BuildResult{}, err
	}
	// Never run the destructive export when generation failed: the viewer was not
	// written, so there is nothing to export.
	if findings.HasErrors(gen.Findings) {
		return BuildResult{Out: outDisplay, Findings: gen.Findings}, nil
	}
	// The export reads the chrome by name, at the viewer directory's location; each file
	// is checked against the servable whitelist in copyChrome below, and the generation
	// pass above has already refused a `.leji/viewer/` that does not resolve inside its
	// own role.
	viewerLoc, viewerFound := fsx.ResolvedUnderRoot(rootAbs, layout.Abs(rootAbs, layout.ViewerRel))
	outContent := filepath.Join(outAbs, "content")

	// Every destination act below goes through the write chokepoint with the export's
	// own role, one resolved check per act rather than one verdict inherited by a whole
	// tree: a descendant of the output directory swapped to a symlink after the target
	// was judged is caught at the file it would have redirected. A refusal is a hard
	// stop mid-run, since it can only mean the tree moved under the export.
	refusedDest := func(destAbs string, verdict layout.TargetVerdict) error {
		var why string
		switch {
		case verdict.Unresolvable:
			why = "cannot be resolved (permission or I/O error)"
		case verdict.OutsideRoot:
			why = "resolves outside the repository"
		default:
			why = "resolves into " + layout.LejiDir + "/" + verdict.Role + " (private)"
		}
		rel, relErr := filepath.Rel(rootAbs, destAbs)
		if relErr != nil {
			rel = destAbs
		}
		return errors.New(`refusing to write "` + rel + `": it ` + why + `; the export is incomplete`)
	}
	mkdirDest := func(destAbs string) error {
		verdict, _, err := fsx.MkdirpGuarded(rootAbs, destAbs, layout.DistRel)
		if err != nil {
			return err
		}
		if !verdict.OK {
			return refusedDest(destAbs, verdict)
		}
		return nil
	}
	writeDest := func(destAbs string, bytes []byte) error {
		verdict, err := fsx.WriteFileGuarded(rootAbs, destAbs, layout.DistRel, bytes, fsx.WriteOptions{})
		if err != nil {
			return err
		}
		if !verdict.OK {
			return refusedDest(destAbs, verdict)
		}
		return nil
	}

	// Check-before-act level-2 (boundary skip): a real, otherwise-servable read source withheld
	// because its RESOLVED path lands in a private role says why exactly once (on
	// stderr, never on stdout, never in the `--json` object), so the boundary answers
	// the "why isn't my doc showing?" question instead of dropping silently. A routine
	// dot-entry or ordinary symlink stays silent (a clean build has dozens of those);
	// this speaks only when the whitelist actually withheld something servable-looking.
	boundarySkipped := map[string]bool{}
	boundarySkip := func(childRel, real string) {
		if boundarySkipped[childRel] {
			return
		}
		boundarySkipped[childRel] = true
		line := fmt.Sprintf("skipped %s: resolves into %s/%s (private); not served or exported",
			childRel, layout.LejiDir, layout.LejiRole(rootAbs, real))
		if opts.PrintLine != nil {
			opts.PrintLine(line)
		} else {
			fmt.Fprintln(os.Stderr, line)
		}
	}
	// Enumerate the content root (every file and directory /content will carry),
	// skipping ALL dotfiles/dot-dirs and symlinks: an export is a self-contained
	// snapshot, and a symlink or dot-path (.git, .secret.md) must never leak into it.
	// Explicit walk, not a blanket tree copy, so the default output dir under the
	// content root isn't copied into itself. Enumerating BEFORE the clean below is what
	// lets the rendering lint read exactly the set the export will carry while the
	// target is still untouched; the copy then replays this list. Each directory is
	// listed at the location the walk gave it, so a child is that location plus its
	// name, with no link above it.
	var carried []carriedItem
	var walkContent func(rel, srcDir string) error
	walkContent = func(rel, srcDir string) error {
		entries, err := os.ReadDir(srcDir)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasPrefix(name, ".") {
				continue
			}
			childRel := name
			if rel != "" {
				childRel = rel + "/" + name
			}
			childAbs := filepath.Join(srcDir, name)
			// A symlink is never exported (snapshot semantics). An ordinary one is a
			// routine, silent exclusion; one resolving into a private role is a boundary
			// skip: a servable-looking source withheld, named once on stderr. One whose
			// walk leaves the root has no location and is left out silently.
			if entry.Type()&os.ModeSymlink != 0 {
				if real, ok := fsx.ResolvedUnderRoot(rootAbs, childAbs); ok && !layout.ServablePath(rootAbs, real) {
					boundarySkip(childRel, real)
				}
				continue
			}
			// Second line of defense behind the --out containment above: the export never
			// walks into itself, whatever the output path turns out to be.
			if childAbs == outAbs {
				continue
			}
			// The servable-roots whitelist, mirrored on the export side: the only
			// `.leji/` content an export may read is `viewer/`, and it reads that by name
			// below. Independent of the dot-skip above, which also covers it; a withheld
			// servable-looking source is named once, exactly as a boundary skip.
			if !layout.ServablePath(rootAbs, childAbs) {
				if real, ok := fsx.ResolvedUnderRoot(rootAbs, childAbs); ok && !layout.ServablePath(rootAbs, real) {
					boundarySkip(childRel, real)
				}
				continue
			}
			if entry.IsDir() {
				// Entering a directory follows it, so it is walked before it is listed; one
				// the walk refuses contributes nothing.
				childLoc, ok := fsx.ResolvedUnderRoot(rootAbs, childAbs)
				if !ok {
					continue
				}
				carried = append(carried, carriedItem{rel: childRel, dir: true})
				if err := walkContent(childRel, childLoc); err != nil {
					return err
				}
				continue
			}
			if !entry.Type().IsRegular() {
				continue
			}
			// Active types never ride along: the export is meant to be hosted, and a
			// static host would serve them as same-origin documents with no policy.
			if viewer.ActiveExtensions[strings.ToLower(path.Ext(name))] {
				continue
			}
			carried = append(carried, carriedItem{rel: childRel, dir: false})
		}
		return nil
	}
	if contentFound {
		if err := walkContent("", contentLoc); err != nil {
			return BuildResult{}, err
		}
	}

	// The stored index is copied as it stands, so one that lists a document in leji's
	// private folder would publish what an earlier run read there. It is refused before
	// anything is cleared; an index the export does not carry is not asked. Which carried file
	// is the index is asked of the disk, by device and number, so any spelling the disk takes
	// for the file is that file; on Windows the numbers are the volume's serial number and the
	// file's index on it. A file whose numbers cannot be read counts as the index. When the
	// declared path cannot be looked up, no carried file can be told from the index, so the
	// export stops.
	indexRel := manifest.EffectiveIndexPath(m)
	declared := fsx.PlacedOnDisk(rootAbs, filepath.Join(rootAbs, indexRel))
	if contentFound && !declared.Known {
		return BuildResult{}, errors.New(indexRel + " cannot be looked up; check the permissions on its path, then export again")
	}
	if contentFound && declared.Location != "" {
		for _, item := range carried {
			if item.dir || !fsx.SameFile(declared.Location, filepath.Join(contentLoc, item.rel)) {
				continue
			}
			listed, err := indexgen.StoredIndexListsPrivate(root, fsx.JoinUnderRoot(rootDir, item.rel), m)
			switch {
			case err != nil:
				return BuildResult{}, err
			case listed == fsx.StoredPrivate:
				return BuildResult{}, errors.New(indexRel + " lists documents in leji's private folder; run leji index, then export again")
			case listed == fsx.StoredUnknown:
				return BuildResult{}, errors.New(indexRel + " lists documents that cannot be looked up; check the permissions on their paths, run leji index, then export again")
			}
		}
	}

	if testHookAfterEnumerate != nil {
		testHookAfterEnumerate()
	}

	// A carried source is BOUND to its bytes at the moment it is used, not trusted from
	// the walk: between enumeration and use, the file (or any directory above it) can
	// become a symlink, and a read or copy by path then follows it past every check the
	// walk made. So each source is resolved by the walk from the root, the RESOLVED path
	// is judged against the content root's location and the servable whitelist, and its
	// bytes come from the descriptor fstat proved a regular file: check and use hold the
	// same inode. A source that fails is dropped from the export with the same
	// check-before-act semantics the walk applies: silent for an ordinary redirect, a
	// vanished file or a path whose walk leaves the root, named once on stderr when it
	// resolves into a private role.
	carriedSource := func(real string) bool {
		return contentFound && layout.ServablePath(rootAbs, real) &&
			(real == contentLoc || strings.HasPrefix(real, contentLoc+sep))
	}
	openCarried := func(childRel string) (*os.File, string, error) {
		src, err := fsx.OpenVerifiedSourceUnderRoot(rootAbs, filepath.Join(contentAbs, filepath.FromSlash(childRel)), carriedSource)
		if err != nil {
			return nil, "", err
		}
		if src.File == nil && src.Resolved && !layout.ServablePath(rootAbs, src.Real) {
			boundarySkip(childRel, src.Real)
		}
		return src.File, src.Real, nil
	}

	// The rendering lint (`adoption/rendering.md`): every markdown document the export
	// will carry under content/, governed and reference alike, since anything served
	// can diverge across renderers. It reads the layer's own files (the author's bytes
	// at the author's line numbers, which is what a finding must point at), never the
	// generated chrome pages, which no one edits and every run rewrites. Each document
	// is read EXACTLY ONCE, and the bytes read are the bytes exported below: the lint's
	// verdict and the exported file are then the same document, with no window in which
	// one is judged and the other written. Only markdown is held here (the set the lint
	// reads), with the location it was read from; every other file goes through the
	// copy.
	type snapshot struct {
		bytes []byte
		real  string
	}
	var lint []findings.Finding
	linted := map[string]snapshot{}
	for _, item := range carried {
		if item.dir || strings.ToLower(path.Ext(item.rel)) != ".md" {
			continue
		}
		f, real, err := openCarried(item.rel)
		if err != nil {
			return BuildResult{}, err
		}
		if f == nil {
			continue
		}
		bytes, rerr := io.ReadAll(f)
		_ = f.Close()
		if rerr != nil {
			return BuildResult{}, rerr
		}
		linted[item.rel] = snapshot{bytes, real}
		repoRel := item.rel
		if rootDir != "." {
			repoRel = rootDir + "/" + item.rel
		}
		lint = append(lint, renderlint.Findings(repoRel, string(bytes))...)
	}
	// Canonical order for the whole result: (path, line, rule, construct). The walk is
	// directory order, so the sort is what makes two runs (and three SDKs) report the
	// same sequence.
	all := findings.Sort(append(append([]findings.Finding{}, gen.Findings...), lint...))

	// The `--strict` gate, and the last thing before the first byte moves: the refusals
	// above are about the destination (exit 2, whatever the flags say), while strict is
	// about the layer: a lint finding fails the run, and because the gate sits ahead of
	// the clean below, a pre-existing export is left exactly as it was. The pipeline is
	// regenerate -> check -> clear-and-write, in that order, so the promise holds for
	// every check that lands in it later.
	if opts.Strict {
		for _, f := range all {
			if StrictLintRules[f.Rule] {
				return BuildResult{Out: outDisplay, Findings: all}, nil
			}
		}
	}

	// The output is judged again, whole, directly before the clear: generation can create
	// the context root, and what stands at either place can change while it runs. Both
	// locations are found afresh, and the clear is handed the output judged here with what
	// stood there, so it refuses where its own walk finds another. A refusal here clears
	// nothing; the generated viewer, and an `overview.md` generation created, stay.
	if judgedOut, err = judgeOutput(); err != nil {
		return BuildResult{}, err
	}
	outAbs = judgedOut.Location
	outContent = filepath.Join(outAbs, "content")
	// Clean rebuild so a removed source file never lingers in the export.
	cleared, err := fsx.RmGuarded(rootAbs, outAbs, layout.DistRel, judgedOut)
	if err != nil {
		return BuildResult{}, err
	}
	if !cleared.OK {
		return BuildResult{}, refusedDest(outAbs, cleared)
	}
	if err := mkdirDest(outContent); err != nil {
		return BuildResult{}, err
	}
	// The output role exists: ensure the tool's own ignore file, as every role
	// establisher does. The generation pass above shares this run's context, so an
	// existing file is noticed once for the whole invocation rather than per role.
	ignored, err := lejiignore.EnsureFile(rootAbs, ignoreContext)
	if err != nil {
		return BuildResult{}, err
	}
	if ignored == lejiignore.Refused {
		return BuildResult{}, errors.New(`refusing to write "` + layout.LejiIgnoreRel +
			`": it does not resolve to a regular file inside ` + layout.LejiDir + `/; remove the symlink`)
	}
	// Each inheriting profile's resolved page, by its own path under the content root.
	ownPages := viewer.ResolvedProfilePages(rootAbs, m)
	ownPage := make(map[string]string, len(ownPages))
	for _, rp := range ownPages {
		ownPage[rp.Rel] = rp.Page
	}
	judged := func(rel, real string, body []byte) (string, bool) {
		repoRel := rel
		if rootDir != "." {
			repoRel = rootDir + "/" + rel
		}
		return viewer.ServedProfilePage(rootAbs, func() *manifest.Manifest { return m }, real, body, repoRel)
	}
	// Only a file that opens with `---` can declare `inherits`, so any other streams. One
	// that does is held, judged like a markdown file, written with its source's mode, and
	// released before the next file. The three bytes are read at offset 0, which leaves
	// the descriptor where the stream or the whole read that follows begins.
	heldBytes := func(rel string, f *os.File, real string) ([]byte, error) {
		if page, ok := ownPage[rel]; ok {
			return []byte(page), nil
		}
		head := make([]byte, 3)
		if n, _ := f.ReadAt(head, 0); n < 3 || string(head) != "---" {
			return nil, nil
		}
		body, err := readHeld(f)
		if err != nil {
			return nil, err
		}
		if page, ok := judged(rel, real, body); ok {
			return []byte(page), nil
		}
		return body, nil
	}
	// A carried file that declares `inherits` is written as authored only when it is no
	// profile of the layer. Otherwise it is written as the page the local server answers
	// for it: the resolved profile, or its findings. A file at a path a resolved profile
	// page is written for takes that page. Every other file is judged on the bytes about
	// to be written, by the function the server calls before it sends a file.
	for _, item := range carried {
		dest := filepath.Join(outContent, filepath.FromSlash(item.rel))
		if item.dir {
			if err := mkdirDest(dest); err != nil {
				return BuildResult{}, err
			}
			continue
		}
		// Markdown was read once already: the exported file is that snapshot, so what
		// the lint judged is what the export carries. A document the re-check dropped
		// has no snapshot and is not exported.
		//
		// The overview homepage, when it is no page, is the one path whose exported copy
		// is not its source: the layer map is substituted between its markers here, after
		// the lint has judged the source bytes, from the entries the generation above
		// already projected. The layer's own file is not touched, and the map an export
		// carries is the map the local server renders from the same function.
		if strings.ToLower(path.Ext(item.rel)) == ".md" {
			if held, ok := linted[item.rel]; ok {
				page, isPage := ownPage[item.rel]
				if !isPage {
					page, isPage = judged(item.rel, held.real, held.bytes)
				}
				if isPage {
					if err := writeDest(dest, []byte(page)); err != nil {
						return BuildResult{}, err
					}
					continue
				}
				bytes := held.bytes
				if item.rel == viewer.OverviewRel {
					// Decoded the way Node's Buffer.toString('utf8') decodes, so a source
					// that is not valid UTF-8 exports as the same bytes in all three SDKs.
					// Only the rendered branch decodes; a markerless page keeps its own.
					if text, markersFound := viewer.RenderOverview(viewer.DecodeUTF8(bytes), m, gen.IndexEntries, gen.CategoryNames); markersFound {
						bytes = []byte(text)
					}
				}
				if err := writeDest(dest, bytes); err != nil {
					return BuildResult{}, err
				}
			}
			continue
		}
		f, real, err := openCarried(item.rel)
		if err != nil {
			return BuildResult{}, err
		}
		if f == nil {
			continue
		}
		held, herr := heldBytes(item.rel, f, real)
		cerr := herr
		if cerr == nil {
			cerr = copyFromDescriptor(rootAbs, f, dest, refusedDest, held)
		}
		_ = f.Close()
		if cerr != nil {
			return BuildResult{}, cerr
		}
	}
	// Every inheriting profile's page is also written at its own path, exactly as the
	// local server renders it, a path the walk does not carry (a link, or one behind a
	// link) included. Each page is judged as a location under the root and kept only
	// inside the export's own content directory, itself a location: the output location
	// plus the directory this run created after clearing it.
	for _, rp := range ownPages {
		target, ok := fsx.ResolvedUnderRoot(rootAbs, filepath.Join(outContent, filepath.FromSlash(rp.Rel)))
		if !ok || !strings.HasPrefix(target, outContent+sep) {
			continue
		}
		if err := writeDest(target, []byte(rp.Page)); err != nil {
			return BuildResult{}, err
		}
	}
	// One generated chrome file into the export, by its directory's location plus its
	// name, so no link stands above it; srcRel names it in a refusal, and an empty
	// srcAbs is a file with no location. A symlink is not a generated file: lstat refuses
	// it without following it, and the bytes come from the same guarded open the content
	// copy uses (the location the walk resolves judged by the whitelist, the descriptor
	// proved to be that file), so nothing planted inside the chrome tree can pull a
	// private role's bytes along, and no copy reopens a checked path. A file with no
	// location is refused the same way.
	copyChrome := func(srcAbs, srcRel, destAbs string) error {
		refuse := errors.New(`refusing to export "` + srcRel +
			`": the export carries only generated files from ` + layout.ViewerRel + "/")
		if srcAbs == "" {
			return refuse
		}
		st, lerr := os.Lstat(srcAbs)
		if lerr != nil || !st.Mode().IsRegular() {
			return refuse
		}
		src, err := fsx.OpenVerifiedSourceUnderRoot(rootAbs, srcAbs, func(real string) bool { return layout.ServablePath(rootAbs, real) })
		if err != nil {
			return err
		}
		if src.File == nil {
			return refuse
		}
		cerr := copyFromDescriptor(rootAbs, src.File, destAbs, refusedDest, nil)
		_ = src.File.Close()
		return cerr
	}
	// The chrome asset tree, entry by entry rather than a blanket tree copy: dot-entries
	// and symlinks are skipped exactly as the content walk skips them. Entering a
	// directory follows it, so each is walked before it is listed and is listed at its
	// location; one the walk refuses contributes nothing.
	var copyChromeTree func(srcAbs, srcRel, destAbs string) error
	copyChromeTree = func(srcAbs, srcRel, destAbs string) error {
		if srcAbs == "" {
			return nil
		}
		dirLoc, ok := fsx.ResolvedUnderRoot(rootAbs, srcAbs)
		if !ok {
			return nil
		}
		if err := mkdirDest(destAbs); err != nil {
			return err
		}
		entries, err := os.ReadDir(dirLoc)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			childSrc := filepath.Join(dirLoc, entry.Name())
			childRel := path.Join(srcRel, entry.Name())
			childDest := filepath.Join(destAbs, entry.Name())
			if entry.IsDir() {
				if err := copyChromeTree(childSrc, childRel, childDest); err != nil {
					return err
				}
			} else if entry.Type().IsRegular() {
				if err := copyChrome(childSrc, childRel, childDest); err != nil {
					return err
				}
			}
		}
		return nil
	}
	// chromeFile is a generated file's location, the viewer directory's location plus its
	// name, or "" when the viewer directory has no location.
	chromeFile := func(name string) string {
		if !viewerFound {
			return ""
		}
		return filepath.Join(viewerLoc, filepath.FromSlash(name))
	}
	copyNamed := func(name, destAbs string) error {
		return copyChrome(chromeFile(name), layout.ViewerRel+"/"+name, destAbs)
	}
	// The generated sidebar and Manifest page are served as if at the content root.
	if err := copyNamed("_sidebar.md", filepath.Join(outContent, "_sidebar.md")); err != nil {
		return BuildResult{}, err
	}
	if err := copyNamed("_manifest.md", filepath.Join(outContent, "_manifest.md")); err != nil {
		return BuildResult{}, err
	}
	// The route list and the not-found page the boot script reads, frozen with the tree.
	for _, rel := range []string{viewer.RoutesRel, viewer.NotFoundRel} {
		if err := copyNamed(rel, filepath.Join(outContent, rel)); err != nil {
			return BuildResult{}, err
		}
	}
	// The Decisions page exists only where the layer declares a decisions category,
	// so the copy is conditional on the same predicate the generation used.
	if viewer.HasDecisionsPage(m) {
		if err := copyNamed(viewer.DecisionsRel, filepath.Join(outContent, viewer.DecisionsRel)); err != nil {
			return BuildResult{}, err
		}
	}
	// The viewer assets at the web root.
	if err := copyChromeTree(chromeFile("assets"), layout.ViewerRel+"/assets", filepath.Join(outAbs, "assets")); err != nil {
		return BuildResult{}, err
	}
	// index.html at the web root, with the protect-your-context warning prepended. The
	// export flavor is GENERATED here, by the same code path that wrote the served one,
	// with the base that lets the tree host under a subpath: the servable area never
	// holds export-flavored bytes, and no emitted HTML is rewritten after the fact. Its
	// resolution warnings were reported by the generation run above, so this pass
	// discards them; its category names are that run's too.
	var discard []findings.Finding
	indexHTML, err := viewer.BuildIndexHTML(root, m, viewer.ExportBase, gen.CategoryNames, &discard)
	if err != nil {
		return BuildResult{}, err
	}
	prepended := "<!--\n  Leji viewer (leji viewer build).\n  " + ProtectWarning + "\n-->\n" + indexHTML
	if err := writeDest(filepath.Join(outAbs, "index.html"), []byte(prepended)); err != nil {
		return BuildResult{}, err
	}

	return BuildResult{Out: displayed(outAbs), Findings: all, Wrote: true}, nil
}

// rootedOut is a typed --out that has a root, read the way the platform reads it. An
// absolute one is cleaned. One that starts with a separator and names no volume, which
// only Windows reads that way, takes the root's volume first, as the Node and Python
// CLIs read it. Either is then rebased like any absolute --out.
func rootedOut(rootAbs, outRel string) string {
	if filepath.IsAbs(outRel) {
		return filepath.Clean(outRel)
	}
	return filepath.Clean(filepath.VolumeName(rootAbs) + outRel)
}

// relativeOut is a typed --out with no root, read under rootAbs. filepath.Join appends a
// drive-relative operand (`C:site`) as a name holding a colon; the platform reads it on
// its drive instead. On the root's drive it is joined under the root, with the drive
// spelled as typed; on another drive it keeps its own text, which names another volume
// and is refused as outside the repository by the checks that follow. Off Windows no
// text has a volume, so every operand takes the plain join.
func relativeOut(rootAbs, outRel string) string {
	if len(outRel) >= 2 && outRel[1] == ':' && asciiLetter(outRel[0]) && filepath.VolumeName(outRel) == outRel[:2] {
		rootVol := filepath.VolumeName(rootAbs)
		if !strings.EqualFold(outRel[:2], rootVol) {
			return filepath.Clean(outRel)
		}
		return filepath.Join(outRel[:2]+rootAbs[len(rootVol):], outRel[2:])
	}
	return filepath.Join(rootAbs, outRel)
}

// asciiLetter reports whether c is a letter a drive can be named by, as Node reads one.
func asciiLetter(c byte) bool { return 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' }

// readHeld reads f from its offset to its end into one buffer sized from Stat, with a
// byte to spare so the end is seen without a second buffer; the buffer grows only if
// the file grew since.
func readHeld(f *os.File) ([]byte, error) {
	size := 0
	if info, err := f.Stat(); err == nil && int64(int(info.Size())) == info.Size() {
		size = int(info.Size())
	}
	body := make([]byte, 0, size+1)
	for {
		n, err := f.Read(body[len(body):cap(body)])
		body = body[:len(body)+n]
		if err == io.EOF {
			return body, nil
		}
		if err != nil {
			return nil, err
		}
		if len(body) == cap(body) {
			body = append(body, 0)[:len(body)]
		}
	}
}

// copyFromDescriptor streams a source's bytes from the descriptor a check already
// judged, rather than reopening its path: only the linted markdown is held in
// memory, with one file at a time that opens with `---`, and the bytes still come
// from the checked inode. held, when not nil, is written in place of the stream. The
// destination is judged and opened by the chokepoint, so the copy can never reopen (or
// redirect to) a path. io.Copy and Write write each chunk to completion, so a short
// write on an unusual destination cannot truncate the file (the reference
// implementation loops its writeSync for the same reason).
func copyFromDescriptor(rootAbs string, f *os.File, dest string, refused func(string, layout.TargetVerdict) error, held []byte) error {
	info, err := f.Stat()
	if err != nil {
		return err
	}
	opened, err := fsx.OpenWriteGuarded(rootAbs, dest, layout.DistRel, info.Mode().Perm())
	if err != nil {
		return err
	}
	if opened.File == nil {
		return refused(dest, opened.Verdict)
	}
	var cerr error
	if held != nil {
		_, cerr = opened.File.Write(held)
	} else {
		_, cerr = io.Copy(opened.File, f)
	}
	if cerr != nil {
		_ = opened.File.Close()
		return cerr
	}
	return opened.File.Close()
}
