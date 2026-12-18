import * as crypto from 'node:crypto';
import fs from './diskfs.js';
import * as path from 'node:path';
import { type TargetVerdict, LEJI_DIR, LEJI_IGNORE_REL, lejiRole, writableTarget } from './layout.js';
import { byteCompare } from './text.js';

export function toPosix(p: string): string {
   return p.split(path.sep).join('/');
}

export function exists(abs: string): boolean {
   return fs.existsSync(abs);
}

export function isDir(abs: string): boolean {
   try {
      return fs.statSync(abs).isDirectory();
   } catch {
      return false;
   }
}

export function isFile(abs: string): boolean {
   try {
      return fs.statSync(abs).isFile();
   } catch {
      return false;
   }
}

export function readText(abs: string): string {
   return fs.readFileSync(abs, 'utf8');
}

/**
 * Read a declared file's text, only if it is a regular file whose real path stays
 * within `rootAbs`. Returns null when missing, not a regular file, symlinked out of
 * root, or unresolvable. Use for every manifest-declared path so a hostile layer
 * cannot use a symlink to redirect a reader (CLI, or MCP exposing reads to an agent)
 * out.
 */
export function readTextWithin(rootAbs: string, abs: string): string | null {
   if (!resolvedWithinRoot(rootAbs, abs) || !isFile(abs)) return null;
   return readText(abs);
}

/** The most links one resolution follows by hand: the largest finite budget of the
 * three SDKs' native resolvers (Go's `filepath.EvalSymlinks`), the same in all three,
 * and far inside every runtime's stack. */
const MAX_LINK_HOPS = 255;

/**
 * `abs` with every symlink in it resolved, and with the filesystem's own spelling
 * of each existing component, so a case-variant path on a case-insensitive
 * filesystem comes back canonical. A path that does not exist yet resolves through
 * its nearest existing ancestor, with the remainder re-appended, so a caller can
 * judge a write target before anything is created under it. Null when even the
 * ancestor cannot be resolved.
 *
 * Judge with this whenever a decision and the write it guards must be about the
 * same path: a lexical comparison answers for the spelling, not for the file.
 *
 * `realpathSync.native`, deliberately: the JavaScript implementation hands back the
 * spelling it was given, so on a case-insensitive filesystem `.LEJI/x` stays
 * `.LEJI/x` and compares unequal to the very directory it opens. Only the platform
 * call reports the name the filesystem actually holds.
 *
 * Where native resolution stops at a missing component, the hand-follow below does
 * only what it cannot: it follows a link whose target is missing, and rebuilds what
 * lies below the nearest existing ancestor. A link's target text is never
 * interpreted here, only appended, unresolved, to the link's directory as spelled,
 * so the next native call reads it the way the kernel does, each link in it before
 * the `..` after it: collapsing it lexically first judges a path no write would
 * reach. Every component the hand-follow inspects is read at its bare spelling
 * ({@link bareSpelling}), because `lstat` of a spelling that ends in a separator
 * follows the final link it names and `path.dirname` keeps a run of separators,
 * and either would let a dangling link read as absent. It is one loop, not a
 * recursion, so the stack is never what bounds it.
 *
 * `seen` and `hops` carry one resolution's state across the links it follows by
 * hand; every caller passes `abs` alone.
 */
export function resolvedPath(abs: string, seen?: Set<string>, hops = 0): string | null {
   let at = abs;
   // realpath refuses a loop it can follow to its end (ELOOP, below), but a chain with
   // a missing component is reported absent before any loop in it is seen, so each
   // spelling this resolution enters is tracked exactly as produced: one that leads
   // back to a spelling already entered is refused as the loop it is, and a chain that
   // never repeats but never settles (a component added per hop) is refused once the
   // hops reach MAX_LINK_HOPS.
   const enter = (next: string): boolean => {
      seen ??= new Set([abs]);
      if (seen.has(next)) return false;
      seen.add(next);
      at = next;
      return true;
   };
   for (;;) {
      try {
         return fs.realpathSync.native(at); // path exists (e.g. overwrite target / vendor file)
      } catch (e) {
         // Only genuine nonexistence is rebuilt from the nearest existing ancestor. A
         // permission or I/O error (EACCES, EIO, ELOOP, ENOTDIR, …) means the path
         // exists but cannot be resolved: it FAILS the check (null) rather than being
         // reconstructed as if it were an absent write target: a resolved decision and
         // the write it guards must be about the same real path.
         if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
      const bare = bareSpelling(at);
      // A dangling symlink at the final component: realpath cannot follow it to a
      // missing target, but a write WOULD follow it there, so follow the link rather
      // than treating its own name as the location. The location checked is then the
      // location a write through this path reaches. A missing final component that is
      // not a symlink falls through to the ancestor walk, the normal not-yet-created
      // write target.
      let st: fs.Stats | undefined;
      try {
         st = fs.lstatSync(bare);
      } catch {
         st = undefined;
      }
      if (st?.isSymbolicLink()) {
         if (hops >= MAX_LINK_HOPS) return null;
         const next = linkNext(bare);
         if (next === null || !enter(next)) return null;
         hops++;
         continue;
      }
      // Walk to the nearest existing ancestor. A dangling symlink in an INTERMEDIATE
      // component is not "absent": a write would follow it, so the walk follows it too
      // and re-roots the remainder onto the link's target, rather than climbing past it
      // and rebuilding the link's own name. The location checked is then the location a
      // write through this path reaches.
      let p = path.dirname(bare);
      const below = [path.basename(bare)];
      let relinked: string | null = null;
      while (!fs.existsSync(p) && path.dirname(p) !== p) {
         let linkStat: fs.Stats | undefined;
         try {
            linkStat = fs.lstatSync(p, { throwIfNoEntry: false });
         } catch {
            return null; // p is present but cannot be lstat'd (permission/I/O): unresolvable
         }
         if (linkStat?.isSymbolicLink()) {
            if (hops >= MAX_LINK_HOPS) return null;
            const next = linkNext(p);
            if (next === null) return null;
            relinked = spelledUnder(next, below);
            break;
         }
         below.unshift(path.basename(p));
         p = path.dirname(p);
      }
      if (relinked !== null) {
         if (!enter(relinked)) return null;
         hops++;
         continue;
      }
      let real: string;
      try {
         real = fs.realpathSync.native(p);
      } catch {
         return null;
      }
      // Every name kept lies below the first missing component, which is not a link,
      // so nothing can stand under it and a `..` there drops the name before it, as
      // the kernel would. A `..` that climbs back to `real` is in a directory where
      // links can stand, so the rest is handed to native resolution again: no link is
      // followed, so no hop is counted, and every such entry consumes a name.
      const names: string[] = [];
      let rest: string[] | null = null;
      for (const [i, name] of below.entries()) {
         if (name === '' || name === '.') continue;
         if (name !== '..') {
            names.push(name);
         } else if (names.length === 0) {
            rest = below.slice(i);
            break;
         } else {
            names.pop();
            if (names.length === 0) {
               rest = below.slice(i + 1);
               break;
            }
         }
      }
      if (rest === null || rest.length === 0) return path.join(real, ...names);
      if (!enter(spelledUnder(real, rest))) return null;
   }
}

/** `abs` as the kernel reads its components: every run of separators after the
 * volume folded to one, then a trailing separator dropped, the filesystem root kept.
 * A run names no component, so the fold never adds, removes or reorders a `.` or a
 * `..`. Only `/` separates on POSIX, where `\` is a name character. */
function bareSpelling(abs: string): string {
   const windows = path.sep === '\\';
   const volume = windows ? path.parse(abs).root.replace(/[\\/]+$/, '') : '';
   const folded = volume + abs.slice(volume.length).replace(windows ? /[\\/]+/g : /\/+/g, path.sep);
   return folded.length > volume.length + 1 && folded.endsWith(path.sep) ? folded.slice(0, -1) : folded;
}

/** `dir` with `names` appended by separator and never cleaned, so what they spell is
 * left to the next native resolution. */
function spelledUnder(dir: string, names: string[]): string {
   const tail = names.join(path.sep);
   return dir.endsWith(path.sep) ? dir + tail : dir + path.sep + tail;
}

/** Where a write through the link at `link` goes next: its target text as written
 * when it is absolute, else appended unresolved to the link's directory as spelled.
 * Null when the link cannot be read. */
function linkNext(link: string): string | null {
   let target: string;
   try {
      target = fs.readlinkSync(link);
   } catch {
      return null;
   }
   return path.isAbsolute(target) ? target : spelledUnder(path.dirname(link), [target]);
}

/**
 * The repository root as every guard judges it: absolute and realpath-resolved,
 * falling back to the absolute spelling when it cannot be resolved at all. Both
 * sides of the containment rule must come through the same resolver, or a root
 * reached through a symlinked ancestor (`/tmp` -> `/private/tmp`) compares unequal
 * to its own children and every write under it reads as an escape.
 */
export function guardRoot(root: string): string {
   const abs = path.resolve(root);
   return resolveRoot(abs) ?? abs;
}

/** The root's own resolution, the one place a native resolver is handed a path a
 * containment check judges: the root's ancestors are the machine's, so resolving them
 * natively reads nothing a repository controls. Every path below the root is resolved
 * by {@link walkWithinRoot} instead. */
function resolveRoot(root: string): string | null {
   return resolvedPath(path.resolve(root));
}

/** The resolved root an entry that is handed an unresolved one walks from, or null
 * when the root cannot be resolved or nothing stands there: such a root was never
 * entered, so nothing under it is judged inside. */
function standingRoot(root: string): string | null {
   const R = resolveRoot(root);
   if (R === null) return null;
   try {
      return fs.lstatSync(R, { throwIfNoEntry: false }) === undefined ? null : R;
   } catch {
      return null;
   }
}

/**
 * True when `abs` resolves within `rootAbs`, even when it does not yet exist, so a
 * link that escapes the root is caught before a write creates anything under it. The
 * path is walked from the resolved root and each link is judged by its target text
 * before it is followed ({@link walkWithinRoot}), so the answer depends only on what
 * is inside the root. The caller then acts on its own spelling, which the walk read
 * the way the kernel will.
 */
export function resolvedWithinRoot(rootAbs: string, abs: string): boolean {
   const R = standingRoot(rootAbs);
   return R !== null && walkWithinRoot(rootAbs, R, abs, true).outcome === 'inside';
}

/**
 * The link-free location `abs` resolves to under `root`, with each existing
 * component spelled as the filesystem holds it, or null when the walk leaves the root
 * or cannot settle. The location form for a caller that must act on the path the
 * containment check judged rather than on its own spelling.
 */
export function resolvedUnderRoot(root: string, abs: string): string | null {
   const R = standingRoot(root);
   if (R === null) return null;
   const walk = locatedWithinRoot(root, R, abs);
   return walk.outcome === 'inside' ? walk.location : null;
}

/** Where a path resolves under a root, as {@link placedUnderRoot} reads it: inside,
 * with the location {@link resolvedUnderRoot} gives and whether nothing stands there;
 * or, with no location, `escapes` when the walk leaves the root, `unplaceable` when it
 * loops or runs past the hop budget (it reaches no file), and `unsettled` when a step
 * or a listing fails or the root cannot be resolved. */
export type Placement =
   | { outcome: 'inside'; location: string; absent: boolean }
   | { outcome: 'escapes' }
   | { outcome: 'unplaceable' }
   | { outcome: 'unsettled' };

/** The walk's stops that prove it reaches no file. */
const UNPLACEABLE_STOPS = new Set(['a loop', 'the hop budget']);

/**
 * {@link resolvedUnderRoot}'s walk, with the reason it gives no location when it gives
 * none: the same location when it gives one. A walk that loops or runs past the hop
 * budget is unplaceable; one with a step or a listing that fails, or from a root that
 * cannot be resolved or at which nothing stands, is unsettled.
 */
export function placedUnderRoot(root: string, abs: string): Placement {
   const R = standingRoot(root);
   if (R === null) return { outcome: 'unsettled' };
   const walk = locatedWithinRoot(root, R, abs);
   if (walk.outcome === 'escapes') return { outcome: 'escapes' };
   if (walk.outcome === 'unsettled') return { outcome: UNPLACEABLE_STOPS.has(walk.stop) ? 'unplaceable' : 'unsettled' };
   return { outcome: 'inside', location: walk.location, absent: walk.kind === 'absent' };
}

/** Windows reads paths by its own rules (volumes, prefixes, device names, lexical
 * normalization), so the walk applies them there and nowhere else. */
const WINDOWS = path.sep === '\\';

/** Linux reads a lookup through `/proc/self/fd/<fd>/` in the directory that descriptor
 * holds open, so a name can be asked of one opened directory without listing it. */
const LINUX = process.platform === 'linux';

/** What the walk found standing at its location. */
type WalkKind = 'absent' | 'file' | 'dir' | 'other' | 'link';

/** A walk that stayed inside the root: the link-free location, what stands there, and
 * the facts the metadata exception reads: the candidate's components after the root
 * spelling it began with, the links followed, the missing names at the end, and
 * whether the candidate's own final component was a link. `names` and `existing` are
 * the location's components below the root and how many of them stand. */
interface WalkInside {
   outcome: 'inside';
   root: string;
   location: string;
   kind: WalkKind;
   remainder: string[];
   links: number;
   missing: number;
   finalLink: boolean;
   names: string[];
   existing: number;
}

/** The walk's three outcomes: a step left the root, the walk could not finish (with
 * the kind of stop, for a reader of the record), or the path is inside. */
type Walk = { outcome: 'escapes' } | { outcome: 'unsettled'; stop: string } | WalkInside;

const ESCAPES: Walk = { outcome: 'escapes' };
const unsettled = (stop: string): Walk => ({ outcome: 'unsettled', stop });

/** A path as the walk compares it: its volume (empty on POSIX; a drive or a UNC
 * server and share on Windows) and its components, `.` and `..` kept as written. */
interface Spelling {
   volume: string;
   names: string[];
}

/** The components of a text, split at the platform's separators, empty ones dropped. */
function componentsOf(text: string): string[] {
   return text.split(WINDOWS ? /[\\/]/ : /\//).filter((n) => n !== '');
}

/** An absolute path as a spelling. On Windows the volume is set aside by
 * {@link splitRootWin}, so a rooted path without one has an empty volume. */
function spellingOf(abs: string): Spelling {
   if (!WINDOWS) return { volume: '', names: componentsOf(abs) };
   const [drive, , tail] = splitRootWin(abs);
   return { volume: drive.replace(/\//g, '\\'), names: componentsOf(tail) };
}

/** `R` with `names` appended, one separator each. */
function under(R: string, names: string[]): string {
   if (names.length === 0) return R;
   return (R.endsWith(path.sep) ? R : R + path.sep) + names.join(path.sep);
}

/**
 * The candidate's components after the held spelling it begins with, the longest of
 * several, as spelled; null when it begins with none. Compared as text: nothing is
 * read to decide it, so nothing above the root is touched. `.` components are ignored
 * on both sides, a `..` before entry is leaving the root, and letter case counts,
 * except in a Windows volume.
 */
function enterRoot(candidate: Spelling, held: Spelling[]): string[] | null {
   let best: { matched: number; rest: string[] } | null = null;
   for (const h of held) {
      const sameVolume = WINDOWS ? candidate.volume.toLowerCase() === h.volume.toLowerCase() : true;
      if (!sameVolume) continue;
      let i = 0;
      let matched = 0;
      let ok = true;
      for (const name of h.names) {
         if (name === '.') continue;
         while (i < candidate.names.length && candidate.names[i] === '.') i++;
         if (i >= candidate.names.length || candidate.names[i] !== name) {
            ok = false;
            break;
         }
         i++;
         matched++;
      }
      if (ok && (best === null || matched > best.matched)) best = { matched, rest: candidate.names.slice(i) };
   }
   return best === null ? null : best.rest;
}

/** The candidate as one absolute spelling, by one rule per platform, the one the
 * kernel reads it by. On POSIX an absolute candidate is kept as given; a relative one
 * is joined to the working directory, which `getcwd` returns with no link in it, so
 * its leading run of `.` and `..` is reduced against that directory's components
 * exactly as the kernel would climb them, and nothing after its first name is
 * cleaned. On Windows it is the platform's full-path normalization, the reading every
 * Win32 call makes. */
function oneSpelling(candidate: string): string {
   if (WINDOWS) return path.win32.resolve(candidate);
   if (path.isAbsolute(candidate)) return candidate;
   const base = componentsOf(process.cwd());
   const names = componentsOf(candidate);
   let first = 0;
   for (; first < names.length && (names[first] === '.' || names[first] === '..'); first++) {
      if (names[first] === '..') base.pop(); // at the filesystem root, `..` stays there
   }
   return path.sep + [...base, ...names.slice(first)].join(path.sep);
}

/** The device names Win32 reserves in every directory. */
const RESERVED_DEVICE_NAMES: ReadonlySet<string> = new Set([
   'CON',
   'PRN',
   'AUX',
   'NUL',
   ...['1', '2', '3', '4', '5', '6', '7', '8', '9', '\u00b9', '\u00b2', '\u00b3'].flatMap((d) => [
      `COM${d}`,
      `LPT${d}`,
   ]),
   'CONIN$',
   'CONOUT$',
]);

/** True when Win32 would read `name` as a device: cut at its first `.` or `:`, its
 * trailing spaces stripped, upper-cased, it is a reserved name. Whatever follows the
 * cut does not matter, an extension included, so the answer does not depend on the
 * Windows version. */
function reservedDeviceName(name: string): boolean {
   const cut = name.search(/[.:]/);
   const base = (cut === -1 ? name : name.slice(0, cut)).replace(/ +$/, '');
   return RESERVED_DEVICE_NAMES.has(base.toUpperCase());
}

/**
 * A Windows path text split into its drive, its root and the rest, by text alone, as
 * CPython's `ntpath.splitroot` splits it: a UNC or device drive up to the separator
 * that ends its second component, a drive letter with its colon, the root separator
 * when one follows. Exported for its table test; nothing outside this module calls it.
 */
export function splitRootWin(text: string): [string, string, string] {
   const norm = text.replace(/\//g, '\\');
   if (norm.startsWith('\\')) {
      if (norm.startsWith('\\\\')) {
         const start = norm.slice(0, 8).toUpperCase() === '\\\\?\\UNC\\' ? 8 : 2;
         const index = norm.indexOf('\\', start);
         if (index === -1) return [text, '', ''];
         const index2 = norm.indexOf('\\', index + 1);
         if (index2 === -1) return [text, '', ''];
         return [text.slice(0, index2), text.slice(index2, index2 + 1), text.slice(index2 + 1)];
      }
      return ['', text.slice(0, 1), text.slice(1)];
   }
   if (norm.slice(1, 2) === ':') {
      return norm.slice(2, 3) === '\\'
         ? [text.slice(0, 2), text.slice(2, 3), text.slice(3)]
         : [text.slice(0, 2), '', text.slice(2)];
   }
   return ['', '', text];
}

/** The candidate's names Win32 would read as devices, tested before any call sees
 * the candidate: what follows its drive or UNC root, except the leading names that
 * spell the root argument itself, which are the root's own and resolved with it. */
export function reservedBeforeNormalizing(rootArg: string, candidate: string): boolean {
   const [drive, rooted, tail] = splitRootWin(candidate);
   let names = componentsOf(tail);
   const [rootDrive, rootRooted, rootTail] = splitRootWin(rootArg);
   if (drive.toLowerCase() === rootDrive.toLowerCase() && (rooted === '') === (rootRooted === '')) {
      const rest = enterRoot({ volume: '', names }, [{ volume: '', names: componentsOf(rootTail) }]);
      if (rest !== null) names = rest;
   }
   return names.some(reservedDeviceName);
}

/** A Windows path with its extended-length or NT prefix rewritten to the plain form
 * (`\\?\C:\x` and `\??\C:\x` to `C:\x`, their `UNC\server\share` forms to
 * `\\server\share`), or null for any other device or volume form, which no root
 * spelling can begin with: the escape, decided by text. */
function rewritePrefix(text: string): string | null {
   const norm = text.replace(/\//g, '\\');
   if (norm.startsWith('\\\\?\\') || norm.startsWith('\\??\\')) {
      const rest = norm.slice(4);
      if (/^[A-Za-z]:\\/.test(rest)) return rest;
      if (/^UNC\\/i.test(rest)) return `\\\\${rest.slice(4)}`;
      return null;
   }
   return norm.startsWith('\\\\.\\') ? null : text;
}

/** How one name at the walk's location reads, without following it. */
type Classified =
   | { kind: 'absent' | 'dir' | 'file' | 'other'; name: string }
   | { kind: 'link'; name: string; target?: string }
   | { kind: 'stop'; stop: string };

/** The kind of stop an error from a non-following probe is. */
function stopKind(e: unknown): string {
   const code = (e as NodeJS.ErrnoException).code;
   if (code === 'EACCES' || code === 'EPERM') return 'permission';
   if (code === 'ENAMETOOLONG') return 'a name too long';
   return code === undefined ? 'a spelling the runtime refuses' : 'an input or output error';
}

/** `name` at `dir` on POSIX: one `lstat`. A link's target is read only when the
 * walk follows it. */
function classifyPosix(dir: string, name: string): Classified {
   let st: fs.Stats | undefined;
   try {
      st = fs.lstatSync(under(dir, [name]), { throwIfNoEntry: false });
   } catch (e) {
      return { kind: 'stop', stop: stopKind(e) };
   }
   if (st === undefined) return { kind: 'absent', name };
   if (st.isSymbolicLink()) return { kind: 'link', name };
   if (st.isDirectory()) return { kind: 'dir', name };
   return { kind: st.isFile() ? 'file' : 'other', name };
}

/**
 * `name` at `dir` on Windows, from the directory's listing, which types an entry from
 * its attributes without opening it. `lstat` of a reparse point libuv cannot read as a
 * link follows it, so it is never called here: an entry the listing types as a link
 * is read with `readlink`, and one that cannot be read is refused. A name the listing
 * does not hold is absent only when a non-following probe says so; otherwise it is an
 * alias the walk cannot judge, such as an 8.3 short name.
 */
function classifyWindows(dir: string, name: string, listings: Map<string, fs.Dirent[]>): Classified {
   let listing = listings.get(dir);
   if (listing === undefined) {
      try {
         listing = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
         return { kind: 'stop', stop: 'permission' };
      }
      listings.set(dir, listing);
   }
   const lower = name.toLowerCase();
   const entry = listing.find((d) => d.name === name) ?? listing.find((d) => d.name.toLowerCase() === lower);
   if (entry === undefined) {
      try {
         fs.readlinkSync(under(dir, [name]));
      } catch (e) {
         if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent', name };
      }
      return { kind: 'stop', stop: 'an alias the listing does not hold' };
   }
   if (entry.isSymbolicLink()) {
      try {
         return { kind: 'link', name: entry.name, target: fs.readlinkSync(under(dir, [entry.name])) };
      } catch {
         return { kind: 'stop', stop: 'unclassifiable' };
      }
   }
   if (entry.isDirectory()) return { kind: 'dir', name: entry.name };
   if (entry.isFile()) return { kind: 'file', name: entry.name };
   return entry.isCharacterDevice() ? { kind: 'other', name: entry.name } : { kind: 'stop', stop: 'unclassifiable' };
}

/** On Windows, a `..` with a name of its own text before it: Win32 reads such a text
 * lexically, cancelling the name unread, while the walk reads each name, so the two
 * can reach different places. Only the text's leading run of `.` and `..` is safe. */
function dotdotAfterName(names: string[]): boolean {
   let named = false;
   for (const n of names) {
      if (n === '..') {
         if (named) return true;
      } else if (n !== '.') {
         named = true;
      }
   }
   return false;
}

/**
 * Resolve `candidate` by walking it from the resolved root `R`, with text, `lstat`
 * and `readlink` (and, on Windows, a listing of a directory at or under `R`), never a
 * native resolver. It reads nothing outside the root:
 *
 * - **Entry** is by text: the candidate, made absolute by one rule, must begin with
 *   the root argument as spelled or with `R`. Anything else is the escape, with no
 *   call. No spelling remembered from another call is held.
 * - **Inside**, each component is classified at the location without following it.
 *   A `..` with a missing name stacked drops that name, else climbs, and at `R` it is
 *   the escape. A name, `.` or `..` after a regular file is unsettled, as the kernel's
 *   lookup fails there. A missing name starts the not-yet-created target, and every
 *   name after it is stacked too.
 * - **A link** is judged by its target text before anything it names is touched: a
 *   relative text is read from the link's directory, an absolute one must enter the
 *   root by text again or it is the escape. At most 255 links are followed, and a
 *   state the walk has already entered is a loop: both unsettled.
 * - **On Windows**, a name Win32 reads as a device is unsettled before any call names
 *   it, a target text with a `..` after one of its own names is unsettled when read,
 *   and a prefix form no root spelling can begin with is the escape.
 *
 * `followFinal` false stops at the candidate's own final component when it is a link,
 * for the exclusive create, which is decided on the standing entry.
 */
function walkWithinRoot(rootArg: string, R: string, candidate: string, followFinal: boolean): Walk {
   let abs: string;
   if (WINDOWS) {
      // Before any call sees the candidate: the normalization below would turn a final
      // device name into the device path.
      if (reservedBeforeNormalizing(rootArg, candidate)) return unsettled('a reserved device name');
      const rewritten = rewritePrefix(candidate);
      if (rewritten === null) return ESCAPES;
      abs = oneSpelling(rewritten);
   } else {
      abs = oneSpelling(candidate);
   }
   // On POSIX each held spelling is the root made absolute and cleaned, the spelling the
   // root's own resolution starts from: the kernel reads it, and a candidate beginning
   // with it, at `R`.
   const heldSpelling = (spelling: string): Spelling | null => {
      if (!WINDOWS) return spellingOf(path.resolve(spelling));
      const rewritten = rewritePrefix(spelling);
      return rewritten === null ? null : spellingOf(oneSpelling(rewritten));
   };
   const held = [heldSpelling(rootArg), heldSpelling(R)].filter((h): h is Spelling => h !== null);
   const spelled = spellingOf(abs);
   const remainder = enterRoot(spelled, held);
   if (WINDOWS && (remainder ?? spelled.names).some(reservedDeviceName)) return unsettled('a reserved device name');
   if (remainder === null) return ESCAPES;

   const names: string[] = [];
   let locKind: 'dir' | 'file' | 'other' = 'dir';
   const missing: string[] = [];
   // A stack, consumed from its end: a link's target text goes on top of what is left.
   const pending = [...remainder].reverse();
   let own = pending.length;
   let hops = 0;
   let finalLink = false;
   let finalKind: WalkKind | null = null;
   const listings = new Map<string, fs.Dirent[]>();
   const seen = new Set<string>();
   const state = (): string => JSON.stringify([names, pending, missing]);
   seen.add(state());

   while (pending.length > 0) {
      const name = pending.pop()!;
      const ownFinal = pending.length < own && pending.length === 0;
      if (pending.length < own) own = pending.length;
      if (missing.length === 0 && locKind !== 'dir') return unsettled('under a non-directory');
      if (name === '.') continue;
      if (name === '..') {
         if (missing.length > 0) missing.pop();
         else if (names.length === 0) return ESCAPES;
         else {
            names.pop();
            locKind = 'dir';
         }
         continue;
      }
      if (missing.length > 0) {
         missing.push(name);
         continue;
      }
      const dir = under(R, names);
      const found = WINDOWS ? classifyWindows(dir, name, listings) : classifyPosix(dir, name);
      if (found.kind === 'stop') return unsettled(found.stop);
      if (found.kind === 'absent') {
         missing.push(name);
         continue;
      }
      if (found.kind !== 'link') {
         names.push(found.name);
         locKind = found.kind;
         continue;
      }
      if (ownFinal) finalLink = true;
      if (ownFinal && !followFinal) {
         names.push(found.name);
         finalKind = 'link';
         break;
      }
      if (hops >= MAX_LINK_HOPS) return unsettled('the hop budget');
      hops++;
      let target: string;
      try {
         target = found.target ?? fs.readlinkSync(under(dir, [found.name]));
      } catch {
         return unsettled('an unreadable link');
      }
      let next: string[];
      if (WINDOWS) {
         const rewritten = rewritePrefix(target);
         if (rewritten === null) return ESCAPES;
         const [drive, rooted, tail] = splitRootWin(rewritten);
         if (drive !== '' && rooted === '') return ESCAPES; // `C:x`: another drive's working directory
         if (drive === '' && rooted === '') {
            next = componentsOf(rewritten);
            if (next.some(reservedDeviceName)) return unsettled('a reserved device name');
         } else {
            const volume = drive === '' ? spellingOf(R).volume : drive;
            const spelledTarget = { volume: volume.replace(/\//g, '\\'), names: componentsOf(tail) };
            const entered = enterRoot(spelledTarget, held);
            if ((entered ?? spelledTarget.names).some(reservedDeviceName)) return unsettled('a reserved device name');
            if (entered === null) return ESCAPES;
            next = entered;
            names.length = 0;
            locKind = 'dir';
         }
         if (dotdotAfterName(next)) return unsettled('a .. after a name in a target text');
      } else if (path.isAbsolute(target)) {
         const entered = enterRoot(spellingOf(target), held);
         if (entered === null) return ESCAPES;
         next = entered;
         names.length = 0;
         locKind = 'dir';
      } else {
         next = componentsOf(target);
      }
      for (let i = next.length - 1; i >= 0; i--) pending.push(next[i]!);
      const key = state();
      if (seen.has(key)) return unsettled('a loop');
      seen.add(key);
   }
   const kind: WalkKind = missing.length > 0 ? 'absent' : (finalKind ?? (names.length === 0 ? 'dir' : locKind));
   const all = [...names, ...missing];
   return {
      outcome: 'inside',
      root: R,
      location: under(R, all),
      kind,
      remainder,
      links: hops,
      missing: missing.length,
      finalLink,
      names: all,
      existing: names.length,
   };
}

/**
 * `name` with each ASCII letter's case swapped, or null when a lookup cannot confirm
 * the name's spelling: it is empty, holds a character outside ASCII, or holds `K`, `;`
 * or a backtick, the ASCII characters another code point decomposes to canonically.
 * Exported for its table test; nothing outside this module calls it.
 */
export function swappedSpelling(name: string): string | null {
   if (name === '' || [...name].some((c) => c > '\x7f' || c === 'K' || c === ';' || c === '`')) return null;
   return name.replace(/[a-z]/gi, (c) => (c < 'a' ? c.toLowerCase() : c.toUpperCase()));
}

/** True when the directory at `dir`, opened for reading and asked through its
 * descriptor, holds `name` and holds nothing under `swapped`, the name with its
 * letters' case swapped; a name with no letter is held once the directory opens. False
 * means "read the listing". `<dir>/.` opens only a directory, and the descriptor is
 * closed before this returns. */
function heldAsGiven(dir: string, name: string, swapped: string): boolean {
   let fd: number;
   try {
      fd = fs.openSync(under(dir, ['.']), 'r');
   } catch {
      return false;
   }
   try {
      if (swapped === name) return true;
      const asked = `/proc/self/fd/${fd}/`;
      return (
         fs.lstatSync(asked + name, { throwIfNoEntry: false }) !== undefined &&
         fs.lstatSync(asked + swapped, { throwIfNoEntry: false }) === undefined
      );
   } catch {
      return false;
   } finally {
      try {
         fs.closeSync(fd);
      } catch {
         /* the answer is already decided; closing cannot change it */
      }
   }
}

/**
 * The walk, with each existing component of the location below `R` spelled as its
 * directory holds it: the name itself when the listing holds it exactly, else the
 * first entry equal to it ignoring letter case, else the name as given. Only `R` and
 * directories under it are listed, and a listing that fails is unsettled: a spelling
 * that cannot be known is not one to decide on. On Windows the walk's own listing has
 * already given each name.
 *
 * On Linux a name {@link swappedSpelling} accepts is first asked of its directory
 * ({@link heldAsGiven}), and a name held as given needs no listing. After the first
 * answer that does not confirm a name, every later name of this location is listed.
 */
function locatedWithinRoot(rootArg: string, R: string, candidate: string): Walk {
   const walk = walkWithinRoot(rootArg, R, candidate, true);
   if (walk.outcome !== 'inside' || WINDOWS) return walk;
   const names = [...walk.names];
   let asking = LINUX;
   for (let i = 0; i < walk.existing; i++) {
      if (asking) {
         const swapped = swappedSpelling(names[i]!);
         if (swapped !== null) {
            if (heldAsGiven(under(R, names.slice(0, i)), names[i]!, swapped)) continue;
            asking = false;
         }
      }
      let listing: string[];
      try {
         listing = fs.readdirSync(under(R, names.slice(0, i)));
      } catch {
         return unsettled('an unlistable directory');
      }
      const name = names[i]!;
      if (listing.includes(name)) continue;
      const lower = name.toLowerCase();
      names[i] = listing.find((n) => n.toLowerCase() === lower) ?? name;
   }
   return { ...walk, names, location: under(R, names) };
}

/**
 * The ONE declared exception to the role rule, and the only place a `metadataFile`
 * verdict is constructed: `<root>/.leji/.gitignore`, the ignore file the tool keeps
 * for its own tree. It belongs to no role, so {@link writableTarget} refuses it and
 * cannot be the judge here: the rule it needs is about the REQUESTED entry, which
 * `writableTarget` never sees.
 *
 * Null means "not this path": every other target falls through to the rule
 * unchanged. Otherwise the verdict is allowed on all three conditions, each read off
 * the walk that resolved the target, so the exception makes no filesystem call and
 * reads the path no second way:
 *
 * 1. the requested path is exactly `<root>/.leji/.gitignore`: the candidate's
 *    components after the root are `.leji` and `.gitignore`, spelled so (a `.LEJI/`
 *    spelling is not this path);
 * 2. it resolves to itself through a real `<root>/.leji` directory: no link was
 *    followed, at most the final name is missing, and the location is that path;
 * 3. the entry is absent or a regular file.
 *
 * When a condition fails the exception REFUSES rather than falling back to an
 * allowance: the rule's verdict stands when it already refuses (a `.leji` symlinked
 * out of the repository never reaches here, since the walk is the escape), and a
 * redirect that happens to land on ordinary content is refused as the requested
 * path's own role, never written through. The exception can only narrow, never widen.
 */
function metadataFileVerdict(rootAbs: string, walk: WalkInside, ownRoleRel: string | null): TargetVerdict | null {
   const requested = walk.remainder.filter((n) => n !== '.');
   const own = LEJI_IGNORE_REL.split('/');
   if (requested.length !== own.length || requested.some((n, i) => n !== own[i])) return null;
   const expected = path.join(rootAbs, LEJI_IGNORE_REL);
   const itself = walk.links === 0 && walk.missing <= 1 && walk.location === expected;
   if (itself && (walk.kind === 'absent' || walk.kind === 'file')) return { ok: true, metadataFile: true };
   const verdict = writableTarget(rootAbs, walk.location, ownRoleRel);
   return verdict.ok ? { ok: false, role: lejiRole(rootAbs, expected) } : verdict;
}

/** One judged target: the location the walk resolved plus the verdict the rule
 * returned for it, which is {@link writableTarget}'s except at the one declared
 * exception above. The root is the one handed, which every caller has from
 * {@link guardRoot}. `resolved` is null when the walk left the root or could not
 * settle; leaving it is the verdict the rule gives any path outside the root. */
function judgeTarget(
   rootAbs: string,
   targetAbs: string,
   ownRoleRel: string | null,
): { verdict: TargetVerdict; resolved: string | null } {
   const walk = locatedWithinRoot(rootAbs, rootAbs, targetAbs);
   if (walk.outcome === 'escapes') return { verdict: { ok: false, outsideRoot: true }, resolved: null };
   if (walk.outcome === 'unsettled') return { verdict: { ok: false, unresolvable: true }, resolved: null };
   const exception = metadataFileVerdict(walk.root, walk, ownRoleRel);
   return { verdict: exception ?? writableTarget(walk.root, walk.location, ownRoleRel), resolved: walk.location };
}

/**
 * The single guarded-write chokepoint (check-before-act). Realpath-resolve
 * `targetAbs`, run {@link writableTarget} on the resolved path, and perform the
 * write or clear (through `op`, on that resolved path) ONLY when the target is
 * allowed to land there, which means all of: it resolves at all; it resolves INSIDE
 * the repository root, with no exceptions; and it lands outside root `.leji/` or
 * inside the one role `ownRoleRel` names. On refusal nothing is touched: the verdict
 * is returned (unresolvable, outside the repository, or the private `.leji/` role the
 * target crossed into) so the caller renders the mandated hard refusal in its own
 * channel (a generation `finding`, or a thrown build error) before any byte is
 * written.
 *
 * `rootAbs` must already be realpath-resolved ({@link guardRoot}). `ownRoleRel` names
 * the one `.leji/` role this write may legitimately land in, or `null` when the target
 * has no `.leji/` role at all (user content such as overview.md). One home for every
 * write whose target derives from user-influenceable input, so a new write site is
 * guarded by construction rather than by remembering to guard it, and the guarded
 * conveniences below are how command modules reach it, so no command spells a raw
 * write primitive of its own.
 */
export function guardedWrite(
   rootAbs: string,
   targetAbs: string,
   ownRoleRel: string | null,
   op: (resolved: string) => void,
): TargetVerdict {
   const { verdict, resolved } = judgeTarget(rootAbs, targetAbs, ownRoleRel);
   if (verdict.ok && resolved !== null) op(resolved);
   return verdict;
}

/**
 * Write `bytes` to a guarded target, creating its parent directories only when the
 * write itself happens (a refused run establishes nothing). `opts.mode` sets the
 * mode at creation; `opts.exclusive` creates with O_EXCL, so a target that already
 * exists comes back as the `exists` verdict rather than being overwritten or
 * followed through a planted symlink.
 *
 * An exclusive create is decided on the ORIGINAL directory entry before anything is
 * resolved: ANY standing entry (a regular file, a directory, a symlink whether it
 * dangles or not) is `exists`. Resolving first would defeat the point, because a
 * dangling symlink resolves to its missing destination, and `O_EXCL` on that
 * destination would happily create the file the link points at. Nothing stands there
 * ⇒ the resolved path is judged (its parents included) and `O_EXCL` makes the create
 * fail if anything stands at the name when it runs. The entry is read by the walk up to the
 * final component, which it does not follow, so a trailing separator never makes a
 * standing link read as nothing standing, and a target under a link out of the root
 * is the escape, whatever stands where that link leads. A walk that cannot settle is
 * refused before anything else is called.
 */
export function writeFileGuarded(
   rootAbs: string,
   targetAbs: string,
   ownRoleRel: string | null,
   bytes: string | Buffer,
   opts: { mode?: number; exclusive?: boolean } = {},
): TargetVerdict {
   if (opts.exclusive === true) {
      const standing = walkWithinRoot(rootAbs, rootAbs, targetAbs, false);
      if (standing.outcome === 'escapes') return { ok: false, outsideRoot: true };
      if (standing.outcome === 'unsettled') return { ok: false, unresolvable: true };
      if (standing.kind !== 'absent') return { ok: false, exists: true };
   }
   let exists = false;
   const verdict = guardedWrite(rootAbs, targetAbs, ownRoleRel, (resolved) => {
      const options: { mode?: number; flag?: string } = {};
      if (opts.mode !== undefined) options.mode = opts.mode;
      if (opts.exclusive === true) options.flag = 'wx';
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      try {
         fs.writeFileSync(resolved, bytes, options);
      } catch (e) {
         if (opts.exclusive === true && (e as NodeJS.ErrnoException).code === 'EEXIST') {
            exists = true;
            return;
         }
         throw e;
      }
   });
   return exists ? { ok: false, exists: true } : verdict;
}

/** A guarded directory: the RESOLVED directory the rule judged, so every act that
 * follows works from the path that was checked rather than re-joining its own. */
export type GuardedDir = { ok: true; real: string } | ({ ok: false } & TargetVerdict);

/** Create a guarded directory and every missing parent, and hand back the resolved
 * path it was created at. */
export function mkdirpGuarded(rootAbs: string, targetAbs: string, ownRoleRel: string | null): GuardedDir {
   const { verdict, resolved } = judgeTarget(rootAbs, targetAbs, ownRoleRel);
   if (!verdict.ok || resolved === null) return { ...verdict, ok: false };
   fs.mkdirSync(resolved, { recursive: true });
   return { ok: true, real: resolved };
}

/** What a clear of `target` must handle itself: null when an entry below it cannot be
 * classified, otherwise the links standing directly in it on Windows, where the clear
 * removes each one itself (none elsewhere, where the runtime's recursion removes a link
 * as itself). Each entry is read as the walk reads a path component, without following
 * it, and only a plain directory is listed. An entry that is not where its listing put
 * it refuses the clear too, since what stands there is unread: on Windows a name holding
 * the replacement character, which the runtime leaves in a name it cannot decode, one
 * name listed twice, or an entry gone since; so does a listing of the target that fails
 * while the target stands. Elsewhere a name is listed as its bytes, so a name holding the
 * replacement character is the name on disk. On Windows a link deeper down refuses the clear, so no directory
 * stands between the target and a link the clear removes; and a name the platform's
 * path rules would rewrite (a trailing dot or space, a device name) may address another
 * entry than the one listed, so it cannot be classified either. */
function linksBelow(target: string): string[] | null {
   let top: fs.Stats | undefined;
   try {
      top = fs.lstatSync(target, { throwIfNoEntry: false });
   } catch {
      return null;
   }
   if (top === undefined || !top.isDirectory()) return [];
   const links: string[] = [];
   const pending = [target];
   while (pending.length > 0) {
      const dir = pending.pop()!;
      let listing: fs.Dirent[];
      try {
         listing = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
         // The target gone is a clear already done. A directory below it was just listed
         // by its parent, so reading it as gone means it changed since, or stands under a
         // name the runtime cannot read back.
         if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || dir !== target) return null;
         // The runtime's listing also reads ENOENT from its own lstat of an entry whose
         // type the directory does not report, while the target stands, so only a target
         // found gone is the clear done.
         let still: fs.Stats | undefined;
         try {
            still = fs.lstatSync(target, { throwIfNoEntry: false });
         } catch {
            return null;
         }
         if (still !== undefined) return null;
         continue;
      }
      const seen = new Set<string>();
      for (const entry of listing) {
         // On Windows the runtime leaves the replacement character in each name it cannot
         // decode, so a name holding it may address another entry than the one listed, or none.
         if (WINDOWS && entry.name.includes('\uFFFD')) return null;
         // Two listed names that read back as one string leave one of the two unread.
         if (seen.has(entry.name)) return null;
         seen.add(entry.name);
         if (WINDOWS && (/[. ]$/.test(entry.name) || reservedDeviceName(entry.name))) return null;
         const found = WINDOWS
            ? classifyWindows(dir, entry.name, new Map([[dir, [entry]]]))
            : classifyPosix(dir, entry.name);
         if (found.kind === 'stop' || found.kind === 'absent') return null;
         if (found.kind === 'dir') pending.push(under(dir, [found.name]));
         else if (found.kind === 'link' && WINDOWS) {
            if (dir !== target) return null;
            links.push(under(dir, [found.name]));
         }
      }
   }
   return links;
}

/** Clear a guarded target: recursive, and absent is success (the clean-rebuild
 * form every generator uses). Nothing below the target is followed: an entry that
 * cannot be classified, or one that is not where its listing put it, refuses the clear
 * before anything is removed, and on Windows each link directly in the target goes as
 * itself first, judged again as it goes, while a link deeper down refuses the clear, so
 * the recursion that follows meets none. */
export function rmGuarded(rootAbs: string, targetAbs: string, ownRoleRel: string | null): TargetVerdict {
   let refused = false;
   const verdict = guardedWrite(rootAbs, targetAbs, ownRoleRel, (resolved) => {
      const links = linksBelow(resolved);
      if (links === null) {
         refused = true;
         return;
      }
      for (const link of links) {
         // Judged again at its own removal, as every guarded write is judged at its act.
         const standing = walkWithinRoot(rootAbs, rootAbs, link, false);
         if (standing.outcome === 'inside' && standing.kind === 'absent') continue;
         if (standing.outcome !== 'inside' || standing.kind !== 'link' || standing.links !== 0) {
            refused = true;
            return;
         }
         try {
            fs.unlinkSync(standing.location);
         } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
         }
      }
      fs.rmSync(resolved, { recursive: true, force: true });
   });
   return refused ? { ok: false, unresolvable: true } : verdict;
}

/** Rename with BOTH ends judged before either is touched, so neither the source
 * nor the destination can be redirected out of the rule by a planted symlink. */
export function renameGuarded(
   rootAbs: string,
   fromAbs: string,
   toAbs: string,
   ownRoleRel: string | null,
): TargetVerdict {
   const from = judgeTarget(rootAbs, fromAbs, ownRoleRel);
   if (!from.verdict.ok || from.resolved === null) return from.verdict;
   const to = judgeTarget(rootAbs, toAbs, ownRoleRel);
   if (!to.verdict.ok || to.resolved === null) return to.verdict;
   fs.renameSync(from.resolved, to.resolved);
   return { ok: true };
}

/** Set the mode of a guarded target. */
export function chmodGuarded(
   rootAbs: string,
   targetAbs: string,
   ownRoleRel: string | null,
   mode: number,
): TargetVerdict {
   return guardedWrite(rootAbs, targetAbs, ownRoleRel, (resolved) => {
      fs.chmodSync(resolved, mode);
   });
}

/** A guarded destination opened for writing: the descriptor and the resolved path
 * it is bound to, or the refusal verdict. The caller writes into `fd` and closes
 * it; the bytes then land in the file the rule judged, never in a path re-opened
 * afterwards. */
export type GuardedOpen = { ok: true; fd: number; real: string } | ({ ok: false } & TargetVerdict);

/** Open a guarded destination for writing (truncating), creating its parent
 * directories only when the open actually happens. */
export function openWriteGuarded(
   rootAbs: string,
   targetAbs: string,
   ownRoleRel: string | null,
   opts: { mode?: number } = {},
): GuardedOpen {
   const { verdict, resolved } = judgeTarget(rootAbs, targetAbs, ownRoleRel);
   if (!verdict.ok || resolved === null) return { ...verdict, ok: false };
   fs.mkdirSync(path.dirname(resolved), { recursive: true });
   const fd = opts.mode === undefined ? fs.openSync(resolved, 'w') : fs.openSync(resolved, 'w', opts.mode);
   return { ok: true, fd, real: resolved };
}

/**
 * Write a guarded target atomically: a new file in the destination's directory, then a
 * rename onto the destination, so an interrupted write never leaves a partial file.
 *
 * The new file is this call's own. Its name is a dot and nine hexadecimal digits from the
 * system's random source: the same length whatever the destination is called, and never
 * longer than the destination's name with `.leji-tmp` after it, so a path the filesystem
 * held before still fits. It is created exclusively, so an entry already standing at that
 * name is an error and is never opened. The bytes go through the descriptor that create
 * returned, and a failure removes that one name and nothing else: one unlink, never a
 * path reached through a link and never a directory. No other entry beside the
 * destination is followed, written, renamed or removed, whatever stands there.
 *
 * The role rule is read for this write at `<target>.leji-tmp` in the destination's
 * directory, without following anything standing there, and that verdict allows or
 * refuses the destination. It is also read at the new file's own place, so that file never lands outside the caller's
 * role. The destination itself is judged as every guarded write is.
 */
export function writeFileAtomicGuarded(
   rootAbs: string,
   targetAbs: string,
   ownRoleRel: string | null,
   bytes: string | Buffer,
): TargetVerdict {
   const sibling = `${targetAbs}.leji-tmp`;
   const standing = walkWithinRoot(rootAbs, rootAbs, sibling, false);
   if (standing.outcome === 'escapes') return { ok: false, outsideRoot: true };
   if (standing.outcome === 'unsettled') return { ok: false, unresolvable: true };
   const dir = judgeTarget(rootAbs, path.dirname(sibling), ownRoleRel);
   if (dir.resolved === null) return dir.verdict;
   const dirAbs = dir.resolved;
   const place = writableTarget(rootAbs, path.join(dirAbs, path.basename(sibling)), ownRoleRel);
   if (!place.ok) return place;
   const dest = judgeTarget(rootAbs, targetAbs, ownRoleRel);
   if (!dest.verdict.ok || dest.resolved === null) return dest.verdict;
   // The name is never the destination: a destination reached through a link can name a
   // missing entry spelled like this one in the same directory, and creating it there
   // would write the destination in place. Letter case is folded, as a case-insensitive
   // volume folds it.
   const fold = (p: string): string => p.replace(/[A-Z]/g, (c) => c.toLowerCase());
   const draw = (): string => path.join(dirAbs, `.${crypto.randomBytes(5).toString('hex').slice(0, 9)}`);
   let tmp = draw();
   if (fold(tmp) === fold(dest.resolved)) tmp = draw();
   if (fold(tmp) === fold(dest.resolved)) {
      throw Object.assign(new Error(`EEXIST: file already exists, open '${tmp}'`), { code: 'EEXIST' });
   }
   const own = writableTarget(rootAbs, tmp, ownRoleRel);
   if (!own.ok) return own;
   fs.mkdirSync(path.dirname(dest.resolved), { recursive: true });
   const fd = fs.openSync(tmp, 'wx', 0o666);
   try {
      try {
         fs.writeFileSync(fd, bytes);
      } finally {
         fs.closeSync(fd);
      }
      maybeInjectWriteFailure();
      fs.renameSync(tmp, dest.resolved);
   } catch (e) {
      try {
         fs.unlinkSync(tmp);
      } catch {
         /* best-effort cleanup; the caller reports the original failure */
      }
      throw e;
   }
   return { ok: true };
}

/** Test-only fault injection for {@link writeFileAtomicGuarded}: with
 * LEJI_TEST_FAIL_RENAME set, fail after the temp file exists but before the rename,
 * to exercise the cleanup and the caller's normalized-error path. */
function maybeInjectWriteFailure(): void {
   if (process.env.LEJI_TEST_FAIL_RENAME) throw new Error('injected write failure');
}

/** An opened source: the descriptor when the source passed every check (the caller
 * closes it), else null, with the resolved path, when it could be resolved at all,
 * so a refusal can name where the source actually landed. */
export interface VerifiedSource {
   fd: number | null;
   real: string | null;
}

/**
 * The guarded-READ counterpart of {@link guardedWrite} (check-before-act), for
 * every source whose bytes are about to be served, linted, or exported. Resolve
 * `abs` natively, judge the RESOLVED path with `allow`, then open that path and
 * prove the DESCRIPTOR is a regular file with `fstat`, so the file the check
 * judged is the file the read gets. A path-based check leaves two windows open: an
 * ancestor directory swapped to a symlink after enumeration (an `lstat` of the final
 * component follows it and reports an ordinary file), and the gap between any check
 * and a later read or copy by path. Reading from the descriptor closes both: the
 * inode is pinned by the open.
 *
 * The open itself is by path, so one window survives that: a swap landing between the
 * resolve above and the open makes the open follow the new link, and `fstat` sees only
 * an ordinary regular file. So the source is resolved ONCE MORE after the open and the
 * descriptor is required to be that same location and that same (dev, ino): the bytes
 * about to be read are then provably the ones `allow` judged. What remains is the
 * recorded check-before-act limit (`docs/practice/trust-boundary.md`): an attacker must
 * swap AND revert within the open→recheck span to pass both resolutions, since portable
 * Node offers no `openat` to walk the path once.
 *
 * The caller closes `fd` when it is non-null, and owns the refusal semantics (a
 * silent drop, a boundary warning, or an error), since only it knows which the
 * source deserves. A source that vanished between the check and the open is one such
 * refusal; any other I/O error on an allowed path is the filesystem failing rather
 * than the boundary refusing, so it throws as a read by path always has.
 *
 * `resolve` is how the source is located, at the check and at the recheck. Root-less
 * callers leave it to {@link resolvedPath}; the root-carrying verified read hands it the
 * containment walk, so no path below the root reaches a native resolver.
 */
export function openVerifiedSource(
   abs: string,
   allow: (resolved: string) => boolean,
   resolve: (abs: string) => string | null = resolvedPath,
): VerifiedSource {
   const real = resolve(abs);
   if (real === null || !allow(real)) return { fd: null, real };
   let fd: number;
   try {
      fd = fs.openSync(real, 'r');
   } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return { fd: null, real }; // gone between the check and the open
   }
   try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile()) {
         fs.closeSync(fd);
         return { fd: null, real };
      }
      // The recheck. A refusal names where the source resolves NOW, not where it
      // resolved before the swap, so the caller's boundary message points at the role
      // the bytes would actually have come from.
      const recheck = resolve(abs);
      const landed = recheck === null ? null : fs.statSync(recheck);
      if (recheck !== real || landed === null || landed.dev !== opened.dev || landed.ino !== opened.ino) {
         fs.closeSync(fd);
         return { fd: null, real: recheck ?? real };
      }
   } catch {
      fs.closeSync(fd);
      return { fd: null, real };
   }
   return { fd, real };
}

/** What stood at a read-then-act target, judged by the same rule the write will be:
 * nothing (`absent`), a regular file whose verified bytes are carried along
 * (`regular`), or a standing entry this run refuses to act through (`refused`, with
 * the reason and where it resolved, when it resolved at all). */
export type VerifiedTargetRead =
   | { status: 'absent'; real: string }
   | { status: 'regular'; real: string; bytes: Buffer }
   | {
        status: 'refused';
        real: string | null;
        reason: 'outside-root' | 'other-role' | 'not-regular' | 'unverifiable';
     };

/**
 * Read a target that is about to be written, under the write rule itself: the
 * shape every "look at what is there, then act on it" command needs, so none of
 * them re-composes it.
 *
 * The walk decides first, before anything is opened or stat'd: a target that leaves
 * the root is `outside-root`, and one the walk cannot settle is `unverifiable`, with
 * no location and no further call. Then the kind of what stands at the walk's
 * location: a socket, a FIFO, a device node or a directory is refused rather than
 * opened. A regular file is judged against {@link writableTarget} for this role, then
 * {@link openVerifiedSource} opens the location, proves the descriptor is a regular
 * file, walks the target again and requires the same location and the same file, so
 * the bytes come back from the inode the rule cleared.
 *
 * `absent` is nothing standing at the location, unless the target itself is a link:
 * a dangling link resolves to a missing destination while the link is still standing,
 * and a standing entry this run could not verify is `refused/unverifiable`, never a
 * write through it. Operational I/O failures on an allowed path PROPAGATE, as a read
 * by path always has; only containment, entry kind, and verification become refusals.
 */
export function verifiedTargetRead(rootAbs: string, targetAbs: string, ownRoleRel: string | null): VerifiedTargetRead {
   const walk = locatedWithinRoot(rootAbs, rootAbs, targetAbs);
   if (walk.outcome === 'escapes') return { status: 'refused', real: null, reason: 'outside-root' };
   if (walk.outcome === 'unsettled') return { status: 'refused', real: null, reason: 'unverifiable' };
   if (walk.kind === 'absent') {
      return walk.finalLink
         ? { status: 'refused', real: walk.location, reason: 'unverifiable' }
         : { status: 'absent', real: walk.location };
   }
   if (walk.kind !== 'file') return { status: 'refused', real: walk.location, reason: 'not-regular' };
   // The same rule the write will be judged by, the declared exception included: the
   // read-then-act pair must agree, or the one target that belongs to no role could be
   // read here and refused at the write (or the reverse).
   const verdict =
      metadataFileVerdict(walk.root, walk, ownRoleRel) ?? writableTarget(walk.root, walk.location, ownRoleRel);
   if (!verdict.ok) {
      return {
         status: 'refused',
         real: walk.location,
         reason: verdict.outsideRoot === true ? 'outside-root' : 'other-role',
      };
   }
   const { fd, real } = openVerifiedSource(
      targetAbs,
      (resolved) => resolved === walk.location,
      (abs) => {
         const again = locatedWithinRoot(rootAbs, rootAbs, abs);
         return again.outcome === 'inside' && again.kind === 'file' ? again.location : null;
      },
   );
   if (fd !== null && real !== null) {
      try {
         return { status: 'regular', real, bytes: fs.readFileSync(fd) };
      } finally {
         fs.closeSync(fd);
      }
   }
   // What the walk judged did not stay put long enough to be read: a refusal, never a
   // read of whatever stands there now.
   return { status: 'refused', real: real ?? walk.location, reason: 'unverifiable' };
}

/**
 * Recursively collect markdown files under a declared path (file or directory) as
 * repo-root-relative POSIX paths, in byte order. Symlink-escaping entries are
 * excluded.
 *
 * The declared path is judged by the walk before anything is listed, and a
 * directory is listed at the location the walk resolved, never at its spelling, so a
 * declared path that links out of the root lists nothing. Each kept child is judged
 * by the walk too; a link child is neither collected nor descended. Output paths are
 * the declared path plus each child's place below it, so they read as declared.
 *
 * Byte order, never `sort()`'s UTF-16 code units: this order reaches generated
 * output (the agent-profile scan hands it straight to the viewer's Agents group),
 * and the Python and Go walks sort by code point and by bytes, which agree with each
 * other and disagree with UTF-16 above the BMP.
 */
export function walkMd(root: string, relPath: string): string[] {
   const rootAbs = path.resolve(root);
   const abs = path.join(root, relPath);
   const R = standingRoot(rootAbs);
   if (R === null) return [];
   const declared = walkWithinRoot(rootAbs, R, abs, true);
   if (declared.outcome !== 'inside') return [];
   if (declared.kind === 'file') return relPath.endsWith('.md') ? [toPosix(relPath)] : [];
   if (declared.kind !== 'dir') return [];
   const within = (full: string): boolean => walkWithinRoot(rootAbs, R, full, true).outcome === 'inside';
   const out: string[] = [];
   // Each directory as the location it is listed at and its place below the declared path.
   const stack: [string, string[]][] = [[declared.location, []]];
   while (stack.length > 0) {
      const [dir, below] = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
         if (entry.name.startsWith('.')) continue;
         const full = path.join(dir, entry.name);
         if (entry.isDirectory()) {
            if (entry.name === 'node_modules') continue;
            if (!within(full)) continue;
            stack.push([full, [...below, entry.name]]);
         } else if (entry.isFile() && entry.name.endsWith('.md')) {
            if (!within(full)) continue;
            out.push(toPosix(path.relative(root, path.join(abs, ...below, entry.name))));
         }
      }
   }
   return out.sort(byteCompare);
}

/**
 * All markdown files under a context path, repo-relative POSIX, sorted. Used by
 * the viewer sidebar; shares walkMd's dotfile/node_modules skip and symlink
 * containment, so the `.leji` viewer dir is never traversed.
 */
export function walkTree(root: string, relPath: string): string[] {
   return walkMd(root, relPath);
}

/** Normalize a declared directory path for prefix comparison: no trailing slash. */
export function stripSlash(p: string): string {
   return p.endsWith('/') ? p.slice(0, -1) : p;
}

/**
 * Join a sub-path under a context root with POSIX semantics, treating `.` or
 * empty root as the repo root: `joinUnderRoot('.', 'context/')` is `context/`,
 * never the hidden `.context/` a bare concatenation would produce.
 */
export function joinUnderRoot(rootPath: string, sub: string): string {
   const base = stripSlash(rootPath);
   return base === '' || base === '.' ? sub : `${base}/${sub}`;
}

/** True when relPath is the declared path itself or falls under it (POSIX). */
export function underPath(relPath: string, declared: string): boolean {
   const base = stripSlash(declared);
   if (base === '' || base === '.') return true; // root: everything is under it
   return relPath === base || relPath.startsWith(base + '/');
}
