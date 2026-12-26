import fs from '../lib/diskfs.js';
import * as path from 'node:path';
import { type Finding, sortFindings } from '../lib/findings.js';
import { withoutYamlWarnings } from '../lib/frontmatter.js';
import {
   type JudgedTarget,
   type StandingEntry,
   guardRoot,
   guardedWrite,
   joinUnderRoot,
   mkdirpGuarded,
   openVerifiedSource,
   openWriteGuarded,
   placedOnDisk,
   placedUnderRoot,
   reservedBeforeNormalizing,
   resolvedUnderRoot,
   resolvedWithinRoot,
   rmGuarded,
   sameFile,
   standingEntry,
   stripSlash,
   verifiedTargetRead,
   writeFileGuarded,
} from '../lib/fsx.js';
import {
   type TargetVerdict,
   DIST_REL,
   LEJI_DIR,
   LEJI_IGNORE_REL,
   VIEWER_REL,
   lejiRole,
   servablePath,
   writableTarget,
} from '../lib/layout.js';
import { type LejiIgnoreContext, ensureLejiIgnoreFile, newLejiIgnoreContext } from '../lib/leji-ignore.js';
import { type Manifest, effectiveIndexPath } from '../lib/manifest.js';
import { renderLintFindings } from '../lib/renderlint.js';
import { diskBytes } from '../lib/diskname.js';
import { storedIndexListsPrivate } from './indexgen.js';
import {
   ACTIVE_EXTENSIONS,
   DECISIONS_REL,
   NOT_FOUND_REL,
   OVERVIEW_REL,
   ROUTES_REL,
   buildIndexHtml,
   generateViewer,
   hasDecisionsPage,
   renderOverview,
   resolvedProfilePages,
   servedProfilePage,
} from './viewer.js';

/**
 * `leji export` (and `leji viewer build`, its co-equal name for the same
 * operation): the static export pipeline, in its own module so its transitive
 * import set can be checked. Nothing here (and nothing it imports) pulls in
 * `node:http`/`https`/`net`/`dgram` or calls `fetch`; the local preview server
 * keeps all of that in `serve.ts`. The only subprocess the pipeline reaches is
 * `git`, through the mount status the manifest page renders, with lazy fetch
 * disabled. A module-graph test and a subprocess spy pin both claims.
 */

/** Protect-your-context warning shown by `leji export` and embedded in the exported index.html. */
export const PROTECT_WARNING =
   'This is your context layer (identity, invariants, decisions, sometimes sensitive internal knowledge). Host the exported folder behind internal authentication, not a public or shared bucket where it could be indexed or leaked. Active file types (.htm, .html, .js, .mjs, .xhtml) are left out of the exported content: a static host would serve them as same-origin documents that execute with no policy.';

/** The first bytes an export writes into its index.html, under either of the
 * command's names. A target directory carrying this marker is a previous export
 * and may be cleared; any other non-empty directory is somebody's content and is
 * never removed. The marker is a byte contract shared with the Go and Python
 * SDKs, so it reads as it has always read: an export written by any of the three,
 * under either name, is clearable by any of the three. */
const EXPORT_MARKER = '<!--\n  Leji viewer (leji viewer build).\n';

/** True when the export may clear `dir`, where `entry` stands: nothing, an empty directory,
 * or a previous export. Anything else (a file, a populated directory the exporter did
 * not write) is content the tool has no business deleting. The lookup that gave `entry` is
 * the only thing that shows absence: a listing that fails, for any reason, shows nothing
 * about what the folder holds, so it is not clearable.
 *
 * The marker decides a recursive delete, so it is read through the verified read: the
 * bytes that authorize clearing the tree come from the descriptor the rule cleared,
 * never from a pathname that a planted `index.html` link could point elsewhere. A
 * marker file that cannot be verified is simply not a previous export, and neither is a
 * link: the page it leads to marks the folder that page is in, not this one. */
function clearableExport(rootAbs: string, dir: string, entry: StandingEntry | null): boolean {
   if (entry === null) return true;
   if (!entry.directory) return false;
   const page = path.join(dir, 'index.html');
   try {
      if (fs.readdirSync(dir).length === 0) return true;
      if (standingEntry(page)?.link !== false) return false;
   } catch {
      return false;
   }
   const marker = verifiedTargetRead(rootAbs, page, DIST_REL);
   return marker.status === 'regular' && marker.bytes.toString('utf8').startsWith(EXPORT_MARKER);
}

/** True when `folder` is `inner` or stands above it, compared as entries: by device and
 * file number, `folder` with `inner` and with each folder above it up to the repository
 * root, the root itself aside. Both are locations the walk gave, so no link stands in
 * either, and none is followed. An absent folder is passed over; a lookup that fails for
 * another reason, or gives no file number, counts as true, since what it would show cannot
 * be ruled out. */
function standsIn(rootAbs: string, inner: string, folder: string): boolean {
   try {
      const held = standingEntry(folder);
      if (held === null) return false;
      for (let at = inner; at !== rootAbs && at !== path.dirname(at); at = path.dirname(at)) {
         const st = standingEntry(at);
         if (st !== null && st.dev === held.dev && st.ino === held.ino) return true;
      }
      return false;
   } catch {
      return true;
   }
}

export interface BuildResult {
   out: string;
   findings: Finding[];
   /** True when the export tree was written. False when a pre-write check stopped
    * the run (an error finding, or a lint finding under `--strict`), in which case a
    * pre-existing target is byte-untouched. A refusal never returns: it throws. */
   wrote: boolean;
}

/** How one export run is driven. `strict` is the gate: a lint finding fails the run
 * before the target is cleared, mirroring `status --strict`. `ignoreContext` is the
 * invocation's notice state for the self-managed `.leji/.gitignore`, passed through
 * to the generation pass this run nests so one invocation notices once; a direct
 * SDK call that omits it notices at most once for that call. */
export interface BuildOptions {
   strict?: boolean;
   ignoreContext?: LejiIgnoreContext;
   /** Writes one line the export reports on standard error, a source it did not carry.
    * Without it the line is written to standard error as it is. */
   printLine?: (line: string) => void;
}

/**
 * The lint-class rules `--strict` promotes to a failed run. The gate is rule-scoped
 * rather than "any finding": ordinary viewer warnings (an unresolved
 * `viewer.homepage`, say) stay warnings under `--strict`, and error findings fail
 * the run with or without it. The rendering lint's `render-unsupported` is the class
 * the flag exists for; a later lint rule joins it here.
 */
export const STRICT_LINT_RULES: ReadonlySet<string> = new Set(['render-unsupported']);

/**
 * Export a self-contained static viewer into `outRel` with the same URL contract
 * the local server serves (chrome at the web root, layer markdown under /content/),
 * so any static host serves it as-is. The pipeline is fixed: judge the output path,
 * regenerate the chrome (server flavor, always), run the pre-write checks, and only
 * on a clean result judge the output path again, then clear and write the target. An
 * export refused by the first judgment writes nothing anywhere. One refused by the
 * second, which reads what generation or anything else changed since, leaves the
 * generated viewer and an `overview.md` it created, and clears nothing. A failing check
 * leaves a pre-existing export byte-untouched. The exported index.html carries the
 * protect-your-context warning as a comment.
 */
export function buildViewer(root: string, manifest: Manifest, outRel?: string, opts: BuildOptions = {}): BuildResult {
   // One context for the whole run, whether the caller supplied it or not: this
   // command establishes two roles (the chrome it regenerates and its own output),
   // and a caller that passes none is still one call.
   const ignoreContext = opts.ignoreContext ?? newLejiIgnoreContext();
   // Every path below is resolved by the containment walk from the root, so the path a
   // check judges is the location the write lands on, and nothing outside the root
   // decides it: a symlinked component (or a case-variant spelling of a reserved role
   // on a case-insensitive filesystem) resolves to its real name here, before the
   // reservation and containment rules are applied to it.
   const rootAbs = guardRoot(root);
   const rootDir = stripSlash(manifest.rootPath) || '.';
   const contentAbs = rootDir === '.' ? rootAbs : path.join(rootAbs, rootDir);
   // Null when the content root's walk leaves the root or cannot settle: such a
   // content root carries nothing into the export.
   const contentLoc = resolvedUnderRoot(rootAbs, contentAbs);
   const distAbs = path.join(rootAbs, DIST_REL);
   // `--out` is read by its text: joined under the root and cleaned, so a `..` cancels
   // the name before it, whatever stands at that name. A path spelled through the root
   // as the command received it (an absolute `--out`, or a relative one that climbs out
   // and back in by the root's own name) is then rebased onto the resolved root, the
   // one spelling of the root the walk below is handed.
   const received = path.resolve(root);
   const requested = outRel === undefined ? distAbs : path.resolve(rootAbs, outRel);
   const requestedOut =
      requested === received || requested.startsWith(received + path.sep)
         ? path.join(rootAbs, requested.slice(received.length))
         : requested;
   const unresolvedRefusal = `refusing to build the viewer into "${outRel ?? DIST_REL}": the output path cannot be resolved (permission or I/O error)`;
   // On Windows a name can open another entry than it spells, one ending in a dot or a space
   // among them, and the cleaning above drops such a name where a `..` follows it. So the
   // text is asked as it was given, as the walk asks any path it is handed.
   if (
      path.sep === '\\' &&
      outRel !== undefined &&
      [received, rootAbs].every((spelling) => reservedBeforeNormalizing(spelling, outRel))
   ) {
      throw new Error(unresolvedRefusal);
   }
   const outsideRefusal = `refusing to build the viewer into "${outRel ?? DIST_REL}": it resolves outside the repository; every write stays inside the repository root, so copy the exported folder to your host instead`;
   // Every check of the output path, whole: the location it resolves to now with what stands
   // there, or the refusal it throws. It runs before anything is generated and again before
   // the clear.
   const judgeOutput = (): JudgedTarget => {
      // Check-before-act: the output target is walked from the root BEFORE it is judged
      // or written. A walk that leaves the root or cannot settle has no location, and the
      // guarded write, handed the same root and the same path, says which of the two it
      // was; its operation never runs, since the walk refused. An unresolvable path
      // (permission/I/O error, a loop, not mere absence) fails the check rather than being
      // rebuilt lexically and written to.
      const outAbs = resolvedUnderRoot(rootAbs, requestedOut);
      if (outAbs === null) {
         const verdict = guardedWrite(rootAbs, requestedOut, DIST_REL, () => {});
         throw new Error(verdict.outsideRoot === true ? outsideRefusal : unresolvedRefusal);
      }
      // What stands at that location, read once and before every check below, so the entry
      // they allow is the entry the clear is handed. A lookup that fails for another reason
      // than absence says nothing about it, and refuses.
      let entry: StandingEntry | null;
      let link: boolean;
      try {
         entry = standingEntry(outAbs);
         link = standingEntry(requestedOut)?.link === true;
      } catch {
         throw new Error(unresolvedRefusal);
      }
      // Placed only now, after the output's entry is read: documents moved to the output
      // before that are found there by this, and ones moved there later are another entry to
      // the clear.
      //
      // Every folder of the repository is inside a context root that is the repository, and
      // none can be compared with one that cannot be placed. There no `--out` is left to
      // pass, so a refusal advises one only elsewhere; with the repository as the context
      // root, what is left is the default output, with no link in its place.
      const content = placedUnderRoot(rootAbs, contentAbs);
      const contentAt = content.outcome === 'inside' ? content.location : contentAbs;
      const placed = content.outcome === 'inside' || content.outcome === 'escapes';
      const defaultOnly = outRel !== undefined && contentAt === rootAbs;
      const advice = (undo: string, other: string): string => {
         if (defaultOnly) return requestedOut === distAbs ? `${undo} and leave out --out` : 'leave out --out';
         return placed && contentAt !== rootAbs ? `${undo} or ${other}` : undo;
      };
      // The ORIGINAL entry is judged as well as its location, because a dangling symlink is
      // a standing entry and never an absence: judged by its location alone,
      // `.leji/dist -> missing` hands every check below the link's MISSING destination,
      // which reads as an unoccupied target the export then clears and creates: a write
      // through the link.
      if (link && entry === null) {
         throw new Error(
            `refusing to build the viewer into "${outRel ?? DIST_REL}": it is a dangling symlink; ${advice('remove the symlink', 'pass --out')}`,
         );
      }

      // Check-before-act: the output target is validated against the write rule
      // BEFORE any clean or write, UNCONDITIONALLY: the default `.leji/dist` and a
      // caller `--out` alike, with no `outRel === undefined` fast path around it. It must
      // resolve INSIDE the repository (a `.leji/dist` symlinked out of the tree is
      // refused, not followed: the export folder is yours to copy wherever your host
      // reads it from), and either to its own role (`.leji/dist/`) or clear of `.leji/`
      // altogether; a DIFFERENT private role (`mounts`, `work`, `viewer`, a future one)
      // is refused. Resolved-vs-resolved, so neither a redirecting symlink nor a
      // `.LEJI/` spelling reaches a private role by looking like something else.
      const insideContent = (child: string, parent: string): boolean => child.startsWith(parent + path.sep);
      const outVerdict = writableTarget(rootAbs, outAbs, DIST_REL);
      if (!outVerdict.ok) {
         throw new Error(
            outVerdict.outsideRoot === true
               ? outsideRefusal
               : `refusing to build the viewer into "${outRel ?? DIST_REL}": it resolves into ${LEJI_DIR}/${outVerdict.role} (private), reserved for the tool's own roles; ${advice('remove the symlink', 'pass --out')}`,
         );
      }
      // The role reservation is EXACT for a caller-supplied `--out`: `.leji/dist` is the
      // one reserved name it may resolve to, never a path underneath it. (The check-before-act check
      // above allows a target anywhere inside its own role, which is what a generation
      // target needs; an export target is the single directory the role names.)
      if (outRel !== undefined && insideContent(outAbs, distAbs)) {
         throw new Error(
            `refusing to build the viewer into "${outRel}": ${DIST_REL} is the reserved export target itself, never a path inside it`,
         );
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
      const ownPlace = outRel === undefined && outAbs === distAbs;
      if (
         outAbs === rootAbs ||
         outAbs === contentAt ||
         !resolvedWithinRoot(rootAbs, outAbs) ||
         (!ownPlace && insideContent(outAbs, contentAt)) ||
         insideContent(contentAt, outAbs) ||
         (content.outcome === 'inside'
            ? standsIn(rootAbs, contentAt, outAbs) || (!ownPlace && standsIn(rootAbs, outAbs, contentAt))
            : !placed)
      ) {
         const rule =
            'must be a path inside the repository, and must not be the repository root, the context root, inside the context root, or a directory containing the context root';
         throw new Error(
            outRel === undefined
               ? `refusing to build the viewer into "${DIST_REL}": it ${rule}; ${advice('remove the symlink', 'pass --out')}`
               : `refusing to build the viewer into "${outRel}": --out ${rule}${defaultOnly ? '; leave out --out' : ''}`,
         );
      }
      // Never remove a directory this command did not write: the export clears a
      // previous export, and refuses anything else that is already occupied.
      if (!clearableExport(rootAbs, outAbs, entry)) {
         throw new Error(
            `refusing to build the viewer into "${outRel ?? path.relative(rootAbs, outAbs)}": the target exists and is neither empty nor a previous viewer export; ${advice('remove it', 'pick another --out')}`,
         );
      }
      return { location: outAbs, entry };
   };
   let outAbs = judgeOutput().location;
   const outDisplay = path.relative(rootAbs, outAbs);

   // The output path has passed every check, so the chrome is regenerated only now: an
   // export refused above has written nothing, the viewer included.
   const gen = generateViewer(root, manifest, ignoreContext);
   // Never run the destructive export when generation failed: the viewer was not
   // written, so there is nothing to export.
   if (gen.findings.some((f) => f.severity === 'error')) {
      return { out: outDisplay, findings: gen.findings, wrote: false };
   }
   // The export reads the chrome by name, at the viewer directory's location; each file
   // is checked against the servable whitelist in `copyChrome` below, and the generation
   // pass above has already refused a `.leji/viewer/` that does not resolve inside its
   // own role.
   const viewerLoc = resolvedUnderRoot(rootAbs, path.join(rootAbs, VIEWER_REL));
   let outContent = path.join(outAbs, 'content');

   // Every destination act below goes through the write chokepoint with the export's
   // own role, one resolved check per act rather than one verdict inherited by a whole
   // tree: a descendant of the output directory swapped to a symlink after the target
   // was judged is caught at the file it would have redirected. A refusal is a hard
   // stop mid-run, since it can only mean the tree moved under the export.
   const refusedDest = (destAbs: string, verdict: TargetVerdict): Error => {
      const why =
         verdict.unresolvable === true
            ? 'cannot be resolved (permission or I/O error)'
            : verdict.outsideRoot === true
              ? 'resolves outside the repository'
              : `resolves into ${LEJI_DIR}/${verdict.role} (private)`;
      return new Error(`refusing to write "${path.relative(rootAbs, destAbs)}": it ${why}; the export is incomplete`);
   };
   const mkdirDest = (destAbs: string): void => {
      const made = mkdirpGuarded(rootAbs, destAbs, DIST_REL);
      if (!made.ok) throw refusedDest(destAbs, made);
   };
   const writeDest = (destAbs: string, bytes: string | Buffer): void => {
      const verdict = writeFileGuarded(rootAbs, destAbs, DIST_REL, bytes);
      if (!verdict.ok) throw refusedDest(destAbs, verdict);
   };

   // Check-before-act level-2 (boundary skip): a real, otherwise-servable read source withheld
   // because its RESOLVED path lands in a private role says why exactly once (on
   // stderr, never on stdout, never in the `--json` object), so the boundary answers
   // the "why isn't my doc showing?" question instead of dropping silently. A routine
   // dot-entry or ordinary symlink stays silent (a clean build has none of these);
   // this speaks only when the whitelist actually withheld something servable-looking.
   const boundarySkipped = new Set<string>();
   const boundarySkip = (childRel: string, real: string): void => {
      if (boundarySkipped.has(childRel)) return;
      boundarySkipped.add(childRel);
      const line = `skipped ${childRel}: resolves into ${LEJI_DIR}/${lejiRole(rootAbs, real)} (private); not served or exported`;
      if (opts.printLine) opts.printLine(line);
      else process.stderr.write(`${line}\n`);
   };
   // Enumerate the content root (every file and directory /content will carry),
   // skipping ALL dotfiles/dot-dirs and symlinks: an export is a self-contained
   // snapshot, and a symlink or dot-path (.git, .secret.md) must never leak into
   // it. Explicit walk, not fs.cpSync, so the default output dir under the content
   // root isn't copied into itself. Enumerating BEFORE the clean below is what lets
   // the rendering lint read exactly the set the export will carry while the target
   // is still untouched; the copy then replays this list. Each directory is listed at
   // the location the walk gave it, so a child is that location plus its name, with
   // no link above it.
   const carried: { rel: string; dir: boolean }[] = [];
   const walkContent = (rel: string, srcDir: string): void => {
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
         if (entry.name.startsWith('.')) continue;
         const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
         const childAbs = path.join(srcDir, entry.name);
         // A symlink is never exported (snapshot semantics). An ordinary one is a
         // routine, silent exclusion; one resolving into a private role is a boundary
         // skip: a servable-looking source withheld, named once on stderr. One whose
         // walk leaves the root has no location and is left out silently.
         if (entry.isSymbolicLink()) {
            const real = resolvedUnderRoot(rootAbs, childAbs);
            if (real !== null && !servablePath(rootAbs, real)) boundarySkip(childRel, real);
            continue;
         }
         // Second line of defense behind the --out containment above: the export
         // never walks into itself, whatever the output path turns out to be.
         if (childAbs === outAbs) continue;
         // The servable-roots whitelist, mirrored on the export side: the only
         // `.leji/` content an export may read is `viewer/`, and it reads that by
         // name below. Independent of the dot-skip above, which also covers it; a
         // withheld servable-looking source is named once, exactly as a boundary skip.
         if (!servablePath(rootAbs, childAbs)) {
            const real = resolvedUnderRoot(rootAbs, childAbs);
            if (real !== null && !servablePath(rootAbs, real)) boundarySkip(childRel, real);
            continue;
         }
         if (entry.isDirectory()) {
            // Entering a directory follows it, so it is walked before it is listed; one
            // the walk refuses contributes nothing.
            const childLoc = resolvedUnderRoot(rootAbs, childAbs);
            if (childLoc === null) continue;
            carried.push({ rel: childRel, dir: true });
            walkContent(childRel, childLoc);
         } else if (entry.isFile()) {
            // Active types never ride along: the export is meant to be hosted, and
            // a static host would serve them as same-origin documents with no policy.
            if (ACTIVE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
            carried.push({ rel: childRel, dir: false });
         }
      }
   };
   if (contentLoc !== null) walkContent('', contentLoc);

   // The stored index is copied as it stands, so one that lists a document in leji's
   // private folder would publish what an earlier run read there. It is refused before
   // anything is cleared; an index the export does not carry is not asked. Which carried file
   // is the index is asked of the disk, by device and number, so any spelling the disk takes
   // for the file is that file; on Windows the numbers are the volume's serial number and the
   // file's index on it. A file whose numbers cannot be read counts as the index. When the
   // declared path cannot be looked up, no carried file can be told from the index, so the
   // export stops.
   const indexRel = effectiveIndexPath(manifest);
   const declared = placedOnDisk(rootAbs, path.join(rootAbs, indexRel));
   if (contentLoc !== null && declared.outcome === 'unknown') {
      throw new Error(`${indexRel} cannot be looked up; check the permissions on its path, then export again`);
   }
   if (contentLoc !== null && declared.outcome === 'stands') {
      for (const item of carried) {
         if (item.dir || !sameFile(declared.location, path.join(contentLoc, item.rel))) continue;
         const listed = storedIndexListsPrivate(root, manifest, joinUnderRoot(rootDir, item.rel));
         if (listed === null) continue;
         throw new Error(
            listed === 'private'
               ? `${indexRel} lists documents in leji's private folder; run leji index, then export again`
               : `${indexRel} lists documents that cannot be looked up; check the permissions on their paths, run leji index, then export again`,
         );
      }
   }

   // A carried source is BOUND to its bytes at the moment it is used, not trusted from
   // the walk: between enumeration and use, the file (or any directory above it) can
   // become a symlink, and a read or copy by path then follows it past every check the
   // walk made. So each source is resolved by the walk from the root, the RESOLVED path
   // is judged against the content root's location and the servable whitelist, and its
   // bytes come from the descriptor `fstat` proved a regular file: check and use hold
   // the same inode. A source that fails is dropped from the export with the same
   // check-before-act semantics the walk applies: silent for an ordinary redirect, a
   // vanished file or a path whose walk leaves the root, named once on stderr when it
   // resolves into a private role.
   const carriedSource = (real: string): boolean =>
      contentLoc !== null &&
      servablePath(rootAbs, real) &&
      (real === contentLoc || real.startsWith(contentLoc + path.sep));
   const openCarried = (childRel: string): { fd: number; real: string } | null => {
      const { fd, real } = openVerifiedSource(path.join(contentAbs, childRel), carriedSource, (p) =>
         resolvedUnderRoot(rootAbs, p),
      );
      if (fd === null && real !== null && !servablePath(rootAbs, real)) boundarySkip(childRel, real);
      return fd === null || real === null ? null : { fd, real };
   };
   // The copy streams from that descriptor in bounded chunks rather than buffering the
   // file: only the linted markdown is held in memory, with one file at a time that
   // opens with `---`, and the bytes still come from the checked inode instead of from
   // the path. `held`, when given, is written in place of the stream.
   const copyFromDescriptor = (fd: number, dest: string, held?: string | Buffer): void => {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      // The destination is judged and opened by the chokepoint; the bytes then go
      // into that descriptor, so the copy can never reopen (or redirect to) a path.
      const opened = openWriteGuarded(rootAbs, dest, DIST_REL, { mode: fs.fstatSync(fd).mode & 0o777 });
      if (!opened.ok) throw refusedDest(dest, opened);
      const out = opened.fd;
      try {
         if (held !== undefined) {
            const bytes = typeof held === 'string' ? diskBytes(held) : held;
            let written = 0;
            while (written < bytes.length) written += fs.writeSync(out, bytes, written, bytes.length - written);
            return;
         }
         let read = fs.readSync(fd, buffer, 0, buffer.length, null);
         while (read > 0) {
            // A write may be short (a pipe-backed or unusual destination): the chunk is
            // written to completion, or the copy would silently truncate the file.
            let written = 0;
            while (written < read) written += fs.writeSync(out, buffer, written, read - written);
            read = fs.readSync(fd, buffer, 0, buffer.length, null);
         }
      } finally {
         fs.closeSync(out);
      }
   };

   // The rendering lint (`adoption/rendering.md`): every markdown document the
   // export will carry under content/, governed and reference alike, since anything
   // served can diverge across renderers. It reads the layer's own files (the
   // author's bytes at the author's line numbers, which is what a finding must point
   // at), never the generated chrome pages, which no one edits and every run rewrites.
   // Each document is read EXACTLY ONCE, and the bytes read are the bytes exported
   // below: the lint's verdict and the exported file are then the same document, with
   // no window in which one is judged and the other written. Only markdown is held
   // here (the set the lint reads), with the location it was read from; every other
   // file goes through the copy.
   const lint: Finding[] = [];
   const linted = new Map<string, { bytes: Buffer; real: string }>();
   for (const item of carried) {
      if (item.dir || path.extname(item.rel).toLowerCase() !== '.md') continue;
      const opened = openCarried(item.rel);
      if (opened === null) continue;
      let bytes: Buffer;
      try {
         bytes = fs.readFileSync(opened.fd);
      } finally {
         fs.closeSync(opened.fd);
      }
      linted.set(item.rel, { bytes, real: opened.real });
      const repoRel = rootDir === '.' ? item.rel : `${rootDir}/${item.rel}`;
      lint.push(...renderLintFindings(repoRel, bytes.toString('utf8')));
   }
   // Canonical order for the whole result: (path, line, rule, construct). The walk
   // is directory order, so the sort is what makes two runs (and three SDKs)
   // report the same sequence.
   const findings = sortFindings([...gen.findings, ...lint]);

   // The `--strict` gate, and the last thing before the first byte moves: the
   // refusals above are about the destination (exit 2, whatever the flags say),
   // while strict is about the layer: a lint finding fails the run, and because the
   // gate sits ahead of the clean below, a pre-existing export is left exactly as
   // it was. The pipeline is regenerate -> check -> clear-and-write, in that order,
   // so the promise holds for every check that lands in it later.
   if (opts.strict === true && findings.some((f) => STRICT_LINT_RULES.has(f.rule))) {
      return { out: outDisplay, findings, wrote: false };
   }

   // The output is judged again, whole, directly before the clear: generation can create
   // the context root, and what stands at either place can change while it runs. Both
   // locations are found afresh, and the clear is handed the output judged here with what
   // stood there, so it refuses where its own walk finds another. A refusal here clears
   // nothing; the generated viewer, and an `overview.md` generation created, stay.
   const judgedOut = judgeOutput();
   outAbs = judgedOut.location;
   outContent = path.join(outAbs, 'content');
   // Clean rebuild so a removed source file never lingers in the export.
   const cleared = rmGuarded(rootAbs, outAbs, DIST_REL, judgedOut);
   if (!cleared.ok) throw refusedDest(outAbs, cleared);
   mkdirDest(outContent);
   // The output role exists: ensure the tool's own ignore file, as every role
   // establisher does. The generation pass above shares this run's context, so an
   // existing file is noticed once for the whole invocation rather than per role.
   if (ensureLejiIgnoreFile(rootAbs, ignoreContext) === 'refused') {
      throw new Error(
         `refusing to write "${LEJI_IGNORE_REL}": it does not resolve to a regular file inside ${LEJI_DIR}/; remove the symlink`,
      );
   }
   // Each inheriting profile's resolved page, by its own path under the content root.
   const ownPages = resolvedProfilePages(rootAbs, manifest);
   const ownPage = new Map(ownPages.map(({ rel, page }) => [rel, page]));
   // The judgment runs with the frontmatter reader's warnings off. A block that draws a
   // warning is reported by the reads the export already makes, so judging a file adds
   // nothing to the output.
   const judged = (rel: string, real: string, bytes: Uint8Array): string | null =>
      withoutYamlWarnings(() =>
         servedProfilePage(rootAbs, () => manifest, real, bytes, rootDir === '.' ? rel : `${rootDir}/${rel}`),
      );
   // Only a file that opens with `---` can declare `inherits`, so any other streams. One
   // that does is held, judged like a markdown file, written with its source's mode,
   // and released before the next file.
   const heldBytes = (rel: string, fd: number, real: string): string | Buffer | undefined => {
      const own = ownPage.get(rel);
      if (own !== undefined) return own;
      const head = Buffer.alloc(3);
      if (fs.readSync(fd, head, 0, 3, 0) < 3 || head.toString('latin1') !== '---') return undefined;
      const bytes = fs.readFileSync(fd);
      return judged(rel, real, bytes) ?? bytes;
   };
   // A carried file that declares `inherits` is written as authored only when it is no
   // profile of the layer. Otherwise it is written as the page the local server answers
   // for it: the resolved profile, or its findings. A file at a path a resolved profile
   // page is written for takes that page. Every other file is judged on the bytes about
   // to be written, by the function the server calls before it sends a file.
   for (const item of carried) {
      const dest = path.join(outContent, item.rel);
      if (item.dir) {
         mkdirDest(dest);
         continue;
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
      if (path.extname(item.rel).toLowerCase() === '.md') {
         const held = linted.get(item.rel);
         if (held === undefined) continue;
         const page = ownPage.get(item.rel) ?? judged(item.rel, held.real, held.bytes);
         if (page !== null) {
            writeDest(dest, page);
            continue;
         }
         if (item.rel === OVERVIEW_REL) {
            const rendered = renderOverview(held.bytes.toString('utf8'), manifest, gen.indexEntries, gen.categoryNames);
            writeDest(dest, rendered.markersFound ? rendered.text : held.bytes);
            continue;
         }
         writeDest(dest, held.bytes);
         continue;
      }
      const opened = openCarried(item.rel);
      if (opened === null) continue;
      try {
         copyFromDescriptor(opened.fd, dest, heldBytes(item.rel, opened.fd, opened.real));
      } finally {
         fs.closeSync(opened.fd);
      }
   }
   // Every inheriting profile's page is also written at its own path, exactly as the
   // local server renders it, a path the walk does not carry (a link, or one behind a
   // link) included.
   // Each page is judged as a location under the root and kept only inside the export's
   // own content directory, itself a location: the output location plus the directory
   // this run created after clearing it.
   for (const { rel, page } of ownPages) {
      const target = resolvedUnderRoot(rootAbs, path.join(outContent, rel));
      if (target === null || !target.startsWith(outContent + path.sep)) continue;
      writeDest(target, page);
   }
   // One generated chrome file into the export, by its directory's location plus its
   // name, so no link stands above it; `srcRel` names it in a refusal. A symlink is not
   // a generated file: `lstat` refuses it without following it, and the bytes come from
   // the same guarded open the content copy uses (the location the walk resolves judged
   // by the whitelist, the descriptor proved to be that file), so nothing planted inside
   // the chrome tree can pull a private role's bytes along, and no copy reopens a
   // checked path. A file with no location is refused the same way.
   const copyChrome = (srcAbs: string | null, srcRel: string, destAbs: string): void => {
      const st = srcAbs === null ? undefined : fs.lstatSync(srcAbs, { throwIfNoEntry: false });
      const { fd } =
         srcAbs !== null && st !== undefined && st.isFile()
            ? openVerifiedSource(
                 srcAbs,
                 (real) => servablePath(rootAbs, real),
                 (p) => resolvedUnderRoot(rootAbs, p),
              )
            : { fd: null };
      if (fd === null) {
         throw new Error(`refusing to export "${srcRel}": the export carries only generated files from ${VIEWER_REL}/`);
      }
      try {
         copyFromDescriptor(fd, destAbs);
      } finally {
         fs.closeSync(fd);
      }
   };
   // The chrome asset tree, entry by entry rather than fs.cpSync: dot-entries and
   // symlinks are skipped exactly as the content walk skips them. Entering a directory
   // follows it, so each is walked before it is listed and is listed at its location;
   // one the walk refuses contributes nothing.
   const copyChromeTree = (srcAbs: string | null, srcRel: string, destAbs: string): void => {
      const dirLoc = srcAbs === null ? null : resolvedUnderRoot(rootAbs, srcAbs);
      if (dirLoc === null) return;
      mkdirDest(destAbs);
      for (const entry of fs.readdirSync(dirLoc, { withFileTypes: true })) {
         if (entry.name.startsWith('.')) continue;
         if (entry.isSymbolicLink()) continue;
         const childSrc = path.join(dirLoc, entry.name);
         const childRel = path.join(srcRel, entry.name);
         const childDest = path.join(destAbs, entry.name);
         if (entry.isDirectory()) copyChromeTree(childSrc, childRel, childDest);
         else if (entry.isFile()) copyChrome(childSrc, childRel, childDest);
      }
   };
   const chromeFile = (name: string): string | null => (viewerLoc === null ? null : path.join(viewerLoc, name));
   const copyNamed = (name: string, destAbs: string): void =>
      copyChrome(chromeFile(name), path.join(VIEWER_REL, name), destAbs);
   // The generated sidebar is served as if at the content root.
   copyNamed('_sidebar.md', path.join(outContent, '_sidebar.md'));
   copyNamed('_manifest.md', path.join(outContent, '_manifest.md'));
   // The route list and the not-found page the boot script reads, frozen with the tree.
   copyNamed(ROUTES_REL, path.join(outContent, ROUTES_REL));
   copyNamed(NOT_FOUND_REL, path.join(outContent, NOT_FOUND_REL));
   // The Decisions page exists only where the layer declares a decisions category,
   // so the copy is conditional on the same predicate the generation used.
   if (hasDecisionsPage(manifest)) {
      copyNamed(DECISIONS_REL, path.join(outContent, DECISIONS_REL));
   }
   // The viewer assets at the web root.
   copyChromeTree(chromeFile('assets'), path.join(VIEWER_REL, 'assets'), path.join(outAbs, 'assets'));
   // index.html at the web root, with the protect-your-context warning prepended.
   // The export flavor is GENERATED here, by the same code path that wrote the
   // served one, with the base that lets the tree host under a subpath: the
   // servable area never holds export-flavored bytes, and no emitted HTML is
   // rewritten after the fact. Its resolution warnings were reported by the
   // generation run above, so this pass discards them; its category names are that
   // run's too.
   const indexHtml = buildIndexHtml(root, manifest, '', [], gen.categoryNames);
   writeDest(
      path.join(outAbs, 'index.html'),
      `<!--\n  Leji viewer (leji viewer build).\n  ${PROTECT_WARNING}\n-->\n${indexHtml}`,
   );

   return { out: path.relative(rootAbs, outAbs), findings, wrote: true };
}
