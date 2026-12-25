// Package layout holds the unified `.leji/` layout: one tree at the repository
// root holding every role the tool owns, whatever `rootPath` the layer declares.
// Roles are repository-root-relative by construction: a generated artifact never
// lives inside the context root, so the content walk and the served content mount
// carry nothing of the tool's own.
//
//   - `mounts/` + `mounts.local.json`: the private federation domain (owned by
//     internal/mounts, which spells the paths inside it; never servable, never
//     exportable).
//   - `viewer/`: generated chrome, the ONE servable role.
//   - `dist/`: the default export output.
//   - `work/`: the transient onboarding workspace.
package layout

import (
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

// LejiDir is the unified tree at the repository root.
const LejiDir = ".leji"

// ViewerRel is the generated viewer chrome (index.html, _sidebar.md,
// _manifest.md, assets/).
const ViewerRel = LejiDir + "/viewer"

// DistRel is the default export output; the only role a caller-supplied `--out`
// may name.
const DistRel = LejiDir + "/dist"

// WorkRel is the transient onboarding workspace (brief, proposal, hooks).
const WorkRel = LejiDir + "/work"

// MountsRel is the private federation domain: managed object stores, projection
// cache, staging.
const MountsRel = LejiDir + "/mounts"

// LejiIgnoreRel is the one metadata file the tool keeps directly under root
// `.leji/`, outside every role: the ignore file that keeps the tool's own tree out
// of the repository even when the root `.gitignore` never received the `.leji/`
// line. It belongs to no role, so the role rule below refuses it; the single named
// exception that allows it lives in internal/fsx, where the REQUESTED entry is
// still visible.
const LejiIgnoreRel = LejiDir + "/.gitignore"

// Abs joins a repository-root-relative role path (POSIX, as the constants above
// spell it) onto an absolute root, in the host's own separator.
func Abs(rootAbs, rel string) string {
	return filepath.Join(rootAbs, filepath.FromSlash(rel))
}

// under reports whether abs is dir or sits underneath it.
func under(dir, abs string) bool {
	return abs == dir || strings.HasPrefix(abs, dir+string(filepath.Separator))
}

// lstat is the lookup of an entry, its link not followed, that lejiAlias makes. A test
// plants its answers; nothing else rebinds it.
var lstat = os.Lstat

// ignorable is the characters a lookup can ignore in a name: Unicode's
// Default_Ignorable_Code_Point, which a Linux folder that folds letter case ignores. HFS+
// ignores fewer: the list git's core.protectHFS uses is a subset.
var ignorable = &unicode.RangeTable{
	R16: []unicode.Range16{
		{Lo: 0x00ad, Hi: 0x00ad, Stride: 1},
		{Lo: 0x034f, Hi: 0x034f, Stride: 1},
		{Lo: 0x061c, Hi: 0x061c, Stride: 1},
		{Lo: 0x115f, Hi: 0x1160, Stride: 1},
		{Lo: 0x17b4, Hi: 0x17b5, Stride: 1},
		{Lo: 0x180b, Hi: 0x180f, Stride: 1},
		{Lo: 0x200b, Hi: 0x200f, Stride: 1},
		{Lo: 0x202a, Hi: 0x202e, Stride: 1},
		{Lo: 0x2060, Hi: 0x206f, Stride: 1},
		{Lo: 0x3164, Hi: 0x3164, Stride: 1},
		{Lo: 0xfe00, Hi: 0xfe0f, Stride: 1},
		{Lo: 0xfeff, Hi: 0xfeff, Stride: 1},
		{Lo: 0xffa0, Hi: 0xffa0, Stride: 1},
		{Lo: 0xfff0, Hi: 0xfff8, Stride: 1},
	},
	R32: []unicode.Range32{
		{Lo: 0x1bca0, Hi: 0x1bca3, Stride: 1},
		{Lo: 0x1d173, Hi: 0x1d17a, Stride: 1},
		{Lo: 0xe0000, Hi: 0xe0fff, Stride: 1},
	},
	LatinOffset: 1,
}

// lejiAlias is the first name of abs under the root when it is another name for the
// tool's private tree, otherwise "". The exact name `.leji` is judged by the exact
// comparisons below, so it is "" here.
//
// The disk decides: a name that is the same entry as `.leji`, by device and file number
// with neither link followed, is that tree, and one that is another entry, or that stands
// where no `.leji` does, is a folder of its own. A lookup that fails for another reason
// than absence counts as the private tree, one whose numbers cannot be read included:
// os.SameFile reads them on Windows when it compares, and answers false when it cannot.
// Where neither stands, the name is the private tree when it equals `.leji` without
// letter case and without the characters a lookup can ignore, so a first write cannot make
// the tree under another name.
func lejiAlias(rootAbs, abs string) string {
	sep := string(filepath.Separator)
	base := rootAbs
	if !strings.HasSuffix(base, sep) {
		base += sep
	}
	rest, below := strings.CutPrefix(abs, base)
	if !below {
		return ""
	}
	name, _, _ := strings.Cut(rest, sep)
	if name == "" || name == LejiDir {
		return ""
	}
	own, ownErr := lstat(base + LejiDir)
	named, namedErr := lstat(base + name)
	if ownErr != nil && !os.IsNotExist(ownErr) || namedErr != nil && !os.IsNotExist(namedErr) {
		return name
	}
	switch {
	case ownErr == nil && namedErr == nil:
		if os.SameFile(own, named) || !os.SameFile(own, own) || !os.SameFile(named, named) {
			return name
		}
		return ""
	case ownErr == nil || namedErr == nil:
		return ""
	}
	plain := strings.Map(func(r rune) rune {
		if unicode.Is(ignorable, r) {
			return -1
		}
		return r
	}, name)
	if strings.EqualFold(plain, LejiDir) {
		return name
	}
	return ""
}

// ServablePath is the servable-roots whitelist: a path may be served or exported
// only when it lies outside root `.leji/` entirely, or inside `.leji/viewer/`.
// Every other role under `.leji/` (the private mounts domain, the export output,
// the onboarding workspace, and any role added later) is denied by name, so a
// new role is born unservable and no relaxation of the dot-segment refusal (kept
// as defense in depth) can open the trust domain as a side effect. The tree reached
// under another name (lejiAlias) is denied whole.
//
// rootAbs must be a resolved (realpath'd) repository root, and abs is judged both
// as requested and after symlink resolution: the name is what decides, not how the
// caller spelled it.
func ServablePath(rootAbs, abs string) bool {
	if lejiAlias(rootAbs, abs) != "" {
		return false
	}
	leji := Abs(rootAbs, LejiDir)
	if !under(leji, abs) {
		return true
	}
	return under(Abs(rootAbs, ViewerRel), abs)
}

// LejiRole is the private `.leji/` role a resolved path falls into: the first path
// segment under `.leji/` (`mounts`, `work`, `dist`, `viewer`, or any future role
// name), or "" when the path is `.leji/` itself. Callers establish that abs is
// under `.leji/`, under that name or another (lejiAlias), before asking; used to name
// the role in a boundary message.
func LejiRole(rootAbs, abs string) string {
	tree := LejiDir
	if alias := lejiAlias(rootAbs, abs); alias != "" {
		tree = alias
	}
	rest, err := filepath.Rel(filepath.Join(rootAbs, tree), abs)
	if err != nil || rest == "." {
		return ""
	}
	return strings.Split(rest, string(filepath.Separator))[0]
}

// TargetVerdict is the verdict of WritableTarget: whether a tool-owned target may
// be written or cleared, and (when refused) that it landed outside the
// repository, the private role it crossed into, that the path could not be resolved
// at all (permission/I/O, not mere absence), or that an exclusive create found the
// file already there.
//
// MetadataFile marks the one allowed target that belongs to no role, LejiIgnoreRel.
// It is never produced here: only the named exception in internal/fsx constructs it,
// on the requested entry, and a source-audit test pins that single constructor site.
type TargetVerdict struct {
	OK           bool
	Role         string
	Unresolvable bool
	OutsideRoot  bool
	Exists       bool
	MetadataFile bool
}

// WritableTarget is the check-before-act rule for a WRITE or CLEAR target,
// judged on the RESOLVED path immediately before the act, in this order:
//
//  1. The target must resolve INSIDE the repository root. Every write this tool
//     makes lands in the repository it was pointed at, with no exceptions: a
//     `.leji/` role symlinked out of the tree is refused rather than followed. A
//     user who wants the export somewhere else copies the finished folder there.
//  2. A target under root `.leji/` is refused (that tree is the tool's own trust
//     domain) UNLESS ownRoleRel is given and the target lies under that one role. A
//     target in that tree under another name (lejiAlias) is refused whatever role is
//     given.
//  3. Anything else inside the repository is ordinary content and is allowed.
//
// Both rootAbs and resolvedAbs must be realpath-resolved, so a redirecting symlink
// or a case-variant spelling is judged by where it lands, not by how it was
// written. One home for the rule, called before every write and clear.
//
// ownRoleRel names the ONE `.leji/` role the target may land in, as a lexical path
// under the resolved root; pass "" when the target has no legitimate `.leji/` role
// at all (user content such as overview.md, which lives under the content root,
// never inside `.leji/`). Then any `.leji/` landing is refused.
func WritableTarget(rootAbs, resolvedAbs, ownRoleRel string) TargetVerdict {
	if !under(rootAbs, resolvedAbs) {
		return TargetVerdict{OutsideRoot: true}
	}
	if lejiAlias(rootAbs, resolvedAbs) != "" {
		return TargetVerdict{Role: LejiRole(rootAbs, resolvedAbs)}
	}
	if !under(Abs(rootAbs, LejiDir), resolvedAbs) {
		return TargetVerdict{OK: true} // inside the repository, outside .leji/
	}
	if ownRoleRel != "" && under(Abs(rootAbs, ownRoleRel), resolvedAbs) {
		return TargetVerdict{OK: true} // its own role
	}
	return TargetVerdict{Role: LejiRole(rootAbs, resolvedAbs)}
}
