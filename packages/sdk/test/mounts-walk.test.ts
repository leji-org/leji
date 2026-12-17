import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { mountProjectionDir } from '../dist/commands/validate.js';
import { loadManifest, validateLayer } from '../dist/index.js';
import {
   type MountDecl,
   cacheKeyFor,
   federationEnforcement,
   hydrateMounts,
   locateMount,
   mountStatus,
   normalizeSource,
   objectSourceCandidates,
   pinRefFor,
   selectComparison,
   verifyProjection,
   witnessRefFor,
} from '../dist/lib/mounts.js';
import { copyTree } from './helpers/copytree.ts';

// Every read the mounts commands make under `.leji/mounts` (the managed store, a cache
// entry's projection and sidecar, the completion marker) resolves its path by the
// containment walk from the layer root, and acts on the location the walk returns. Each
// site is driven here under a root reached through a link, with a link in the repository
// that climbs out of it, enters `outside/`, steps back and names the moved original. Each
// case runs twice, with `outside/` present and with it removed, and the outcome is the
// same both times: the one the site gives a store, an entry or a marker that is not there.
//
// A link at `.leji` is committed. A link at or below `.leji/mounts` is left untracked, as
// it stands in a working tree or an unpacked archive.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(testDir, '..');
const srcDir = path.join(pkgDir, 'src');
const repoRoot = path.resolve(pkgDir, '..', '..');
const hostExample = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
const siblingExample = path.join(repoRoot, 'examples', 'multi-repo', 'product-context');

const WINDOWS = process.platform === 'win32';
const POSIX_ONLY = WINDOWS ? 'POSIX only: the links here are POSIX symbolic links' : false;
const AS_ROOT = process.getuid?.() === 0 ? 'running as root: a directory closed to listing is still listed' : false;

const NAME = 'acme-product-context';
const SOURCE = 'https://github.com/acme/product-context';
const IDENTITY = normalizeSource(SOURCE)!;
const WITNESS = 'refs/heads/main';
const STORE_HASH = crypto.createHash('sha256').update(IDENTITY).digest('hex');

const NO_SOURCE = 'no reachable object store holds the pin (declare a hint, or pass --fetch)';
const NOT_HYDRATED = `mount "${NAME}" is required by --federation=available but is not hydrated; run \`leji mounts hydrate\``;
const NOT_VERIFIED =
   'projection present but not verified: it does not match its pin, or verification prerequisites are unavailable';

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

// Every verification here stages under a temporary root of this file's own, so the
// leftover check another test file runs at the same time never sees its staging.
const ownTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-walk-tmp-')));
temps.push(ownTmp);
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = ownTmp;

function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      env: {
         ...process.env,
         GIT_DIR: undefined,
         GIT_AUTHOR_NAME: 'Leji Fixtures',
         GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
         GIT_COMMITTER_NAME: 'Leji Fixtures',
         GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
         GIT_CONFIG_NOSYSTEM: '1',
      },
      encoding: 'utf8',
   }).trim();
}

/** Write `body` at `rel` under `dir`, its parents included. */
function put(dir: string, rel: string, body: string): void {
   const abs = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, body);
}

function manifestOf(root: string) {
   const { manifest } = loadManifest(root);
   assert.ok(manifest !== null, 'the fixture has a manifest');
   return manifest;
}

/** The value, or the error code it threw. */
function settle<T>(f: () => T): T | { threw: string } {
   try {
      return f();
   } catch (e) {
      return { threw: (e as NodeJS.ErrnoException).code ?? String(e) };
   }
}

// --- the fixture ----------------------------------------------------------------

/** The sibling repository and the hydrated host, built once and copied for each case:
 * the sibling's one commit, the host's mount pinned to it with a hint naming it, the
 * mount hydrated through the SDK, and a managed store built with plain git, as the
 * parity harness builds one. The sibling also pins a directory `sub/` holding `x`, a
 * file `f` beside it and a link `l` to `f`, for the comparison's cases. */
interface Template {
   dir: string;
   pin: string;
   key: string;
}

let template: Template | null = null;

function theTemplate(): Template {
   if (template !== null) return template;
   const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-walk-template-')));
   temps.push(dir);
   const sibling = path.join(dir, 'sibling');
   copyTree(siblingExample, sibling);
   put(sibling, 'sub/x', 'below a pinned directory\n');
   put(sibling, 'f', 'a pinned file\n');
   // A Windows checkout may hold a committed link as a file, so the pinned link is POSIX's.
   if (!WINDOWS) fs.symlinkSync('f', path.join(sibling, 'l'));
   git(sibling, 'init', '-q', '-b', 'main');
   git(sibling, 'add', '-A');
   git(sibling, 'commit', '-q', '-m', 'seed');
   const pin = git(sibling, 'rev-parse', 'HEAD');
   const R = path.join(dir, 'repo');
   copyTree(hostExample, R);
   const mp = path.join(R, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.federation.mounts[0].pin = pin;
   m.federation.mounts[0].trackingRef = WITNESS;
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   put(R, '.leji/mounts.local.json', JSON.stringify({ mounts: { [NAME]: { repo: '../sibling' } } }) + '\n');
   const hydrated = hydrateMounts(R, manifestOf(R));
   assert.deepEqual(
      hydrated.outcomes.map((o) => o.status),
      ['hydrated'],
      'the template hydrates from the hint',
   );
   const store = path.join(R, '.leji', 'mounts', 'store', STORE_HASH);
   fs.mkdirSync(store, { recursive: true });
   git(dir, 'init', '--bare', '-q', store);
   git(store, 'fetch', '-q', sibling, `+${WITNESS}:${witnessRefFor(IDENTITY, WITNESS)}`);
   git(store, 'update-ref', pinRefFor(IDENTITY, pin), pin);
   fs.rmSync(path.join(store, 'FETCH_HEAD'), { force: true });
   template = { dir, pin, key: cacheKeyFor(IDENTITY, pin) };
   return template;
}

/** One case: `base/` holding the layer `repo/`, the sibling, a link `via -> repo` that
 * every function is given as its root, and `outside/` with one file in it. */
interface Layer {
   base: string;
   /** The resolved root: the repository itself. */
   R: string;
   /** The root as the functions receive it. */
   via: string;
   outside: string;
   sibling: string;
   key: string;
   mount: MountDecl;
}

/** What a case plants: the paths left untracked, written to the repository's own
 * exclude file before its commit, and the paths committed. */
interface Planted {
   untracked?: string[];
   committed?: string[];
}

function layer(plant: (t: Layer) => Planted = () => ({})): Layer {
   const tpl = theTemplate();
   const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-walk-')));
   temps.push(base);
   fs.cpSync(tpl.dir, base, { recursive: true, verbatimSymlinks: true });
   const R = path.join(base, 'repo');
   // A junction on Windows, which needs no privilege to create.
   fs.symlinkSync(WINDOWS ? R : 'repo', path.join(base, 'via'), WINDOWS ? 'junction' : 'dir');
   const outside = path.join(base, 'outside');
   fs.mkdirSync(outside);
   fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'outside the repository\n');
   const t: Layer = {
      base,
      R,
      via: path.join(base, 'via'),
      outside,
      sibling: path.join(base, 'sibling'),
      key: tpl.key,
      mount: { name: NAME, source: SOURCE, pin: tpl.pin, trackingRef: WITNESS },
   };
   const { untracked = [], committed = [] } = plant(t);
   git(R, 'init', '-q', '-b', 'main');
   fs.mkdirSync(path.join(R, '.git', 'info'), { recursive: true });
   fs.appendFileSync(path.join(R, '.git', 'info', 'exclude'), untracked.map((rel) => `/${rel}\n`).join(''));
   git(R, 'add', '-A');
   if (committed.length > 0) git(R, 'add', '-f', '--', ...committed);
   git(R, 'commit', '-q', '-m', 'the layer');
   for (const rel of untracked) assert.equal(git(R, 'ls-files', '--', rel), '', `${rel} is not tracked`);
   for (const rel of committed) assert.equal(git(R, 'ls-files', '--', rel), rel, `${rel} is tracked`);
   return t;
}

/** A place in the layer, with the cache key and the store's hash filled in. */
function at(t: Layer, place: string): string {
   return place.replace('<key>', t.key).replace('<hash>', STORE_HASH);
}

/** Move what stands at `rel` to `kept` in the repository, and put a link at `rel` whose
 * text climbs out of the repository, enters `outside/`, steps back and names `kept`. */
function linkOutAndBack(t: Layer, rel: string): void {
   const abs = path.join(t.R, ...rel.split('/'));
   fs.renameSync(abs, path.join(t.R, 'kept'));
   fs.symlinkSync(`${'../'.repeat(rel.split('/').length)}outside/../repo/kept`, abs);
}

/** The link planted at `place`: committed at `.leji`, untracked anywhere below it. The
 * hint, or the whole cache, is removed first where a case asks. */
function linkedAt(place: string, opts: { noHint?: boolean; noCache?: boolean } = {}): (t: Layer) => Planted {
   return (t) => {
      if (opts.noHint) fs.rmSync(path.join(t.R, '.leji', 'mounts.local.json'));
      if (opts.noCache) fs.rmSync(path.join(t.R, '.leji', 'mounts', 'cache'), { recursive: true });
      const rel = at(t, place);
      linkOutAndBack(t, rel);
      return rel === '.leji' ? { committed: [rel], untracked: ['kept'] } : { untracked: [rel, 'kept'] };
   };
}

/** Run `check` on a fresh case with `outside/` present, then on another with it
 * removed. */
function bothStates<T>(make: () => Layer, check: (t: Layer) => T): { present: T; absent: T } {
   const present = check(make());
   const gone = make();
   fs.rmSync(gone.outside, { recursive: true, force: true });
   return { present, absent: check(gone) };
}

/** Assert, for each place, one outcome in both states. */
function samePerPlace<T>(places: string[], make: (place: string) => Layer, check: (t: Layer) => T, expected: T): void {
   const got: Record<string, { present: T; absent: T }> = {};
   const want: Record<string, { present: T; absent: T }> = {};
   for (const place of places) {
      got[place] = bothStates(() => make(place), check);
      want[place] = { present: expected, absent: expected };
   }
   assert.deepEqual(got, want);
}

/** Every path under `dir` with its kind and bytes, links by their text, following
 * nothing, so a write anywhere in the case (inside or outside) shows. */
function treeOf(dir: string): string[] {
   const out: string[] = [];
   const walk = (abs: string, rel: string): void => {
      for (const name of fs.readdirSync(abs).sort()) {
         const childAbs = path.join(abs, name);
         const childRel = rel === '' ? name : `${rel}/${name}`;
         const st = fs.lstatSync(childAbs);
         if (st.isSymbolicLink()) out.push(`${childRel} -> ${fs.readlinkSync(childAbs)}`);
         else if (st.isDirectory()) {
            out.push(`${childRel}/`);
            walk(childAbs, childRel);
         } else {
            out.push(`${childRel} ${crypto.createHash('sha256').update(fs.readFileSync(childAbs)).digest('hex')}`);
         }
      }
   };
   walk(dir, '');
   return out;
}

/** One hydration over the case: each mount's status and detail, and whether the case's
 * tree moved, inside or outside. */
function hydrateOutcome(t: Layer): { outcomes: { status: string; detail: string | null }[]; unchanged: boolean } {
   const before = treeOf(t.base);
   const r = hydrateMounts(t.via, manifestOf(t.via));
   assert.equal(r.fatal, undefined, 'hydration ran');
   return {
      outcomes: r.outcomes.map((o) => ({ status: o.status, detail: o.detail ?? null })),
      unchanged: JSON.stringify(before) === JSON.stringify(treeOf(t.base)),
   };
}

// --- the completion marker, and the validators ----------------------------------------

const MARKER_PLACES = [
   '.leji',
   '.leji/mounts',
   '.leji/mounts/cache',
   '.leji/mounts/cache/<key>',
   '.leji/mounts/cache/<key>/projection',
   '.leji/mounts/cache/<key>/projection/complete',
];

/** What every reader of the marker says of one case. */
function markerReads(t: Layer) {
   const manifest = manifestOf(t.via);
   const status = mountStatus(t.via, manifest)[0]!;
   const integrity = mountStatus(t.via, manifest, { checkIntegrity: true })[0]!;
   const located = locateMount(t.via, manifest, NAME);
   return {
      status: { present: status.present, verified: status.verified },
      integrity: { present: integrity.present, verified: integrity.verified },
      locate: {
         present: located.present,
         verified: located.verified,
         path: located.path,
         detail: located.detail ?? null,
      },
      enforcement: federationEnforcement(t.via, manifest, 'available', null).map((f) => f.message),
      projectionDir: mountProjectionDir(t.via, t.mount),
      unavailable: validateLayer(t.via)
         .findings.filter((f) => f.rule === 'mount-unavailable')
         .map((f) => f.severity),
   };
}

/** The readers' answers per marker place, read once and shared by the tests below. */
const markerCells = new Map<
   string,
   { present: ReturnType<typeof markerReads>; absent: ReturnType<typeof markerReads> }
>();

function markerRow<K extends keyof ReturnType<typeof markerReads>>(
   key: K,
   expected: ReturnType<typeof markerReads>[K],
): void {
   const got: Record<string, unknown> = {};
   const want: Record<string, unknown> = {};
   for (const place of MARKER_PLACES) {
      let cells = markerCells.get(place);
      if (cells === undefined) {
         cells = bothStates(() => layer(linkedAt(place)), markerReads);
         markerCells.set(place, cells);
      }
      got[place] = { present: cells.present[key], absent: cells.absent[key] };
      want[place] = { present: expected, absent: expected };
   }
   assert.deepEqual(got, want);
}

test(
   'mounts walk: a marker reached through a link out of the repository and back is not present, in status',
   { skip: POSIX_ONLY },
   () => {
      markerRow('status', { present: false, verified: null });
      markerRow('integrity', { present: false, verified: null });
   },
);

test(
   'mounts walk: a marker reached through a link out of the repository and back is not present, in locate',
   { skip: POSIX_ONLY },
   () => {
      markerRow('locate', { present: false, verified: false, path: null, detail: null });
   },
);

test(
   'mounts walk: a marker reached through a link out of the repository and back is not hydrated, under --federation=available',
   { skip: POSIX_ONLY },
   () => {
      markerRow('enforcement', [NOT_HYDRATED]);
   },
);

test(
   'mounts walk: a marker reached through a link out of the repository and back is unavailable to validate',
   { skip: POSIX_ONLY },
   () => {
      markerRow('projectionDir', null);
      markerRow('unavailable', ['warning']);
   },
);

test(
   'mounts walk: hydrate over a .leji linked out of the repository and back finds no object store, and writes nothing',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(['.leji'], (place) => layer(linkedAt(place)), hydrateOutcome, {
         outcomes: [{ status: 'unavailable', detail: NO_SOURCE }],
         unchanged: true,
      });
   },
);

// The entry reads as not there, so hydration goes on to establish its staging directory
// there, which the guarded creation refuses as it refuses any destination through such
// a link.
test(
   'mounts walk: hydrate over a cache directory linked out of the repository and back cannot establish the entry, and writes nothing',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(
         ['.leji/mounts', '.leji/mounts/cache', '.leji/mounts/cache/<key>'],
         (place) => layer(linkedAt(place)),
         hydrateOutcome,
         {
            outcomes: [{ status: 'error', detail: 'the cache entry destination could not be established' }],
            unchanged: true,
         },
      );
   },
);

// The staging directory stands in the real entry directory, and the publish's rename of a
// directory onto the link fails as no destination standing would.
test(
   'mounts walk: hydrate over a projection linked out of the repository and back cannot publish it, and writes nothing',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(['.leji/mounts/cache/<key>/projection'], (place) => layer(linkedAt(place)), hydrateOutcome, {
         outcomes: [{ status: 'error', detail: 'the projection could not be published into the cache' }],
         unchanged: true,
      });
   },
);

test(
   'mounts walk: hydrate over a marker linked out of the repository and back reports the entry incomplete, and writes nothing',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(
         ['.leji/mounts/cache/<key>/projection/complete'],
         (place) => layer(linkedAt(place)),
         hydrateOutcome,
         {
            outcomes: [{ status: 'error', detail: 'the cache entry is incomplete and is not repaired automatically' }],
            unchanged: true,
         },
      );
   },
);

// --- the managed store ------------------------------------------------------------

const STORE_PLACES = ['.leji/mounts/store', '.leji/mounts/store/<hash>'];

test(
   'mounts walk: a store reached through a link out of the repository and back is not an object source',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(
         [...STORE_PLACES, '.leji/mounts'],
         (place) => layer(linkedAt(place, { noHint: true })),
         (t) => objectSourceCandidates(t.via, t.mount, IDENTITY).candidates.map((c) => c.kind),
         [],
      );
   },
);

test(
   'mounts walk: a store reached through a link out of the repository and back leaves the plain cache unverifiable',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(
         STORE_PLACES,
         (place) => layer(linkedAt(place, { noHint: true })),
         (t) => verifyProjection(t.via, t.mount),
         null,
      );
   },
);

test(
   'mounts walk: hydrate with no cache entry finds no object store through a link out of the repository and back',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(
         STORE_PLACES,
         (place) => layer(linkedAt(place, { noHint: true, noCache: true })),
         (t) => hydrateOutcome(t).outcomes,
         [{ status: 'unavailable', detail: NO_SOURCE }],
      );
   },
);

test(
   'mounts walk: a store reached through a link out of the repository and back holds no managed witness',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(
         [...STORE_PLACES, '.leji/mounts'],
         (place) => layer(linkedAt(place, { noHint: true })),
         (t) => {
            const report = mountStatus(t.via, manifestOf(t.via))[0]!.pinReport;
            return {
               selection: selectComparison(t.via, t.mount, WITNESS),
               report: { state: report.state, reason: report.reason ?? null },
            };
         },
         {
            selection: { reason: 'mount-pin-unavailable' },
            report: { state: 'unknown', reason: 'mount-pin-unavailable' },
         },
      );
   },
);

test(
   'mounts walk: a store reached through a link out of the repository and back gives way to the hint',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(
         ['.leji/mounts/store'],
         (place) => layer(linkedAt(place)),
         (t) => {
            const s = selectComparison(t.via, t.mount, WITNESS);
            return 'reason' in s
               ? s
               : { comparisonRepository: s.comparisonRepository, witnessProvenance: s.witnessProvenance };
         },
         { comparisonRepository: 'hint', witnessProvenance: 'unmanaged' },
      );
   },
);

// --- the sidecar ------------------------------------------------------------------

test(
   'mounts walk: a sidecar reached through a link out of the repository and back does not match the pin',
   { skip: POSIX_ONLY },
   () => {
      samePerPlace(
         ['.leji/mounts/cache/<key>/projection/metadata.json'],
         (place) => layer(linkedAt(place)),
         (t) => ({
            verified: settle(() => verifyProjection(t.via, t.mount)),
            locate: settle(() => {
               const r = locateMount(t.via, manifestOf(t.via), NAME);
               return { ...r, path: r.path === null ? null : r.path.replace(t.via, '<via>') };
            }),
         }),
         {
            verified: false,
            locate: {
               name: NAME,
               sourceIdentity: IDENTITY,
               pin: theTemplate().pin,
               present: true,
               verified: false,
               path: path.join('<via>', '.leji', 'mounts', 'cache', theTemplate().key, 'projection'),
               detail: NOT_VERIFIED,
            },
         },
      );
   },
);

// --- a plain .leji/mounts reads as up to date ---------------------------------------

/** What the readers say of a layer whose `.leji/mounts` is plain, under `root` as given. */
function plainReads(root: string, mount: MountDecl) {
   const manifest = manifestOf(root);
   const status = mountStatus(root, manifest, { checkIntegrity: true })[0]!;
   const located = locateMount(root, manifest, NAME);
   const selection = selectComparison(root, mount, WITNESS);
   return {
      status: {
         present: status.present,
         verified: status.verified,
         state: status.pinReport.state,
         comparisonRepository: status.pinReport.comparisonRepository,
         witnessProvenance: status.pinReport.witnessProvenance,
      },
      locate: { present: located.present, verified: located.verified, path: located.path },
      selection:
         'reason' in selection
            ? selection
            : { comparisonRepository: selection.comparisonRepository, witnessProvenance: selection.witnessProvenance },
      projectionDir: mountProjectionDir(root, mount),
      enforcement: federationEnforcement(root, manifest, 'available', null).map((f) => f.message),
      hydrate: hydrateMounts(root, manifest).outcomes.map((o) => o.status),
   };
}

/** The same readers on a plain layer today. `locate` and the validators report the
 * projection as spelled under the root as given, never as the location. */
function plainAsToday(root: string, key: string): ReturnType<typeof plainReads> {
   const projection = path.join(root, '.leji', 'mounts', 'cache', key, 'projection');
   return {
      status: {
         present: true,
         verified: true,
         state: 'up-to-date',
         comparisonRepository: 'managed-store',
         witnessProvenance: 'managed',
      },
      locate: { present: true, verified: true, path: projection },
      selection: { comparisonRepository: 'managed-store', witnessProvenance: 'managed' },
      projectionDir: projection,
      enforcement: [],
      hydrate: ['cached'],
   };
}

/** Run `f` with the working directory at `dir`, for a root given relative to it. */
function inDir<T>(dir: string, f: () => T): T {
   const cwd = process.cwd();
   process.chdir(dir);
   try {
      return f();
   } finally {
      process.chdir(cwd);
   }
}

test(
   'mounts walk: a plain .leji/mounts reads as up to date, under a root reached through a link and under a relative root',
   { skip: POSIX_ONLY },
   () => {
      const t = layer();
      assert.deepEqual(plainReads(t.via, t.mount), plainAsToday(t.via, t.key), 'under the linked root');
      assert.deepEqual(
         inDir(t.base, () => plainReads('via', t.mount)),
         plainAsToday('via', t.key),
         'under a relative root',
      );
   },
);

test(
   'mounts walk: a .leji/mounts linked to a directory inside the repository reads as a plain one',
   { skip: POSIX_ONLY },
   () => {
      const t = layer((t) => {
         fs.renameSync(path.join(t.R, '.leji', 'mounts'), path.join(t.R, 'kept'));
         fs.symlinkSync('../kept', path.join(t.R, '.leji', 'mounts'));
         return { untracked: ['.leji/mounts', 'kept'] };
      });
      assert.deepEqual(plainReads(t.via, t.mount), plainAsToday(t.via, t.key));
   },
);

// A path the walk accepts and finds missing is a location like any other, so a layer
// with nothing hydrated and no store reads as it does today, with no error.
test(
   'mounts walk: an unhydrated layer with no store reads as not present, with no store candidate',
   { skip: POSIX_ONLY },
   () => {
      const t = layer((t) => {
         fs.rmSync(path.join(t.R, '.leji', 'mounts'), { recursive: true });
         return {};
      });
      const manifest = manifestOf(t.via);
      assert.deepEqual(
         {
            present: mountStatus(t.via, manifest)[0]!.present,
            sources: objectSourceCandidates(t.via, t.mount, IDENTITY).candidates.map((c) => c.kind),
            projectionDir: mountProjectionDir(t.via, t.mount),
            verified: verifyProjection(t.via, t.mount),
         },
         { present: false, sources: ['hint'], projectionDir: null, verified: false },
      );
   },
);

// A missing sidecar is not a refused walk: its location is read, and the read's error is
// the caller's, as it is today.
test('mounts walk: a published entry with no sidecar is still a file error', { skip: POSIX_ONLY }, () => {
   const t = layer((t) => {
      fs.rmSync(path.join(t.R, '.leji', 'mounts', 'cache', t.key, 'projection', 'metadata.json'));
      return {};
   });
   assert.deepEqual(
      settle(() => verifyProjection(t.via, t.mount)),
      { threw: 'ENOENT' },
   );
});

// The walk follows up to 255 links, each judged before it is followed, where the
// platform's own limit is 32 or 40.
test(
   'mounts walk: a .leji/mounts reached through a chain of 64 links inside the repository is found',
   { skip: POSIX_ONLY },
   () => {
      const t = layer((t) => {
         fs.renameSync(path.join(t.R, '.leji', 'mounts'), path.join(t.R, 'kept'));
         fs.mkdirSync(path.join(t.R, 'chain'));
         for (let i = 1; i < 64; i++) {
            fs.symlinkSync(i === 63 ? '../kept' : String(i + 1), path.join(t.R, 'chain', String(i)));
         }
         fs.symlinkSync('../chain/1', path.join(t.R, '.leji', 'mounts'));
         return { untracked: ['.leji/mounts', 'chain', 'kept'] };
      });
      const status = mountStatus(t.via, manifestOf(t.via), { checkIntegrity: true })[0]!;
      assert.deepEqual(
         {
            present: status.present,
            verified: status.verified,
            projectionDir: mountProjectionDir(t.via, t.mount),
         },
         {
            present: true,
            verified: true,
            projectionDir: path.join(t.via, '.leji', 'mounts', 'cache', t.key, 'projection'),
         },
      );
   },
);

// The walk lists each directory it passes to spell the location, so a directory the run
// can enter but not list leaves the location unsettled.
test(
   'mounts walk: a cache directory the run can enter but not list reads as not there',
   { skip: POSIX_ONLY || AS_ROOT },
   () => {
      const t = layer();
      const cache = path.join(t.R, '.leji', 'mounts', 'cache');
      fs.chmodSync(cache, 0o111);
      try {
         assert.deepEqual(
            {
               present: mountStatus(t.via, manifestOf(t.via))[0]!.present,
               projectionDir: mountProjectionDir(t.via, t.mount),
            },
            { present: false, projectionDir: null },
         );
      } finally {
         fs.chmodSync(cache, 0o755);
      }
   },
);

// --- the comparison types each entry of the projection without following it -----------

/** How a case retypes an entry directly under the projection, by its name: what the
 * listing says it is, what `lstat` says it is, and what `readlink` gives or throws. */
interface Stub {
   list?: Record<string, 'link'>;
   lstat?: Record<string, 'link' | 'file'>;
   readlink?: Record<string, { throws: string } | { text: string }>;
}

/** One call the stub saw on an entry under the projection, by its path there. */
interface Touched {
   fn: string;
   entry: string;
}

// The stub replaces the `node:fs` entry points on the default export and publishes them to
// the built modules' imports. Each case retypes entries of the projection as a runtime
// types them on Windows, and records every call made under the projection.
const STUB = String.raw`
import * as fs from 'node:fs';
import * as path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const spec = JSON.parse(process.env.LEJI_MOUNTS_WALK_STUB);
const entry = (p) => {
   if (typeof p !== 'string') return null;
   const q = p === spec.via || p.startsWith(spec.via + path.sep) ? spec.R + p.slice(spec.via.length) : p;
   const rel = path.relative(spec.projection, q);
   if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
   return rel.split(path.sep).join('/');
};
let stub = null;
const calls = [];
const record = (fn, p) => {
   const e = entry(p);
   if (stub !== null && e !== null) calls.push({ fn, entry: e });
};
const typed = (kind) => ({
   isSymbolicLink: () => kind === 'link',
   isDirectory: () => false,
   isFile: () => kind === 'file',
   isCharacterDevice: () => false,
   isBlockDevice: () => false,
   isFIFO: () => false,
   isSocket: () => false,
});
const real = {
   readdirSync: fs.default.readdirSync,
   lstatSync: fs.default.lstatSync,
   readlinkSync: fs.default.readlinkSync,
   readFileSync: fs.default.readFileSync,
   openSync: fs.default.openSync,
};
fs.default.readdirSync = function (p, opts) {
   record('readdirSync', p);
   const listed = real.readdirSync.call(this, p, opts);
   if (stub === null || entry(p) !== '' || !opts?.withFileTypes) return listed;
   return listed.map((d) =>
      stub.list?.[d.name] === 'link' ? { name: d.name, parentPath: d.parentPath, path: d.path, ...typed('link') } : d,
   );
};
fs.default.lstatSync = function (p, opts) {
   record('lstatSync', p);
   const kind = stub?.lstat?.[entry(p)];
   if (kind === undefined) return real.lstatSync.call(this, p, opts);
   return { ...typed(kind), mode: kind === 'link' ? 0o120777 : 0o100644 };
};
fs.default.readlinkSync = function (p, opts) {
   record('readlinkSync', p);
   const how = stub?.readlink?.[entry(p)];
   if (how === undefined) return real.readlinkSync.call(this, p, opts);
   if ('throws' in how) throw Object.assign(new Error(how.throws + ', readlink ' + p), { code: how.throws });
   const encoding = typeof opts === 'string' ? opts : opts?.encoding;
   return encoding === 'buffer' ? Buffer.from(how.text) : how.text;
};
fs.default.readFileSync = function (p, ...rest) {
   record('readFileSync', p);
   return real.readFileSync.call(this, p, ...rest);
};
fs.default.openSync = function (p, ...rest) {
   record('openSync', p);
   return real.openSync.call(this, p, ...rest);
};
syncBuiltinESMExports();
const mounts = await import(spec.module);
const out = {};
for (const [name, c] of Object.entries(spec.cases)) {
   stub = c;
   calls.length = 0;
   let result;
   try {
      result = mounts.verifyProjection(spec.root, spec.mount);
   } catch (e) {
      result = { threw: e.code ?? String(e) };
   }
   stub = null;
   out[name] = { result, calls: [...calls] };
}
console.log(JSON.stringify(out));
`;

/** Verify the case's projection once per stub, in a child that sees the stub. */
function compared(t: Layer, cases: Record<string, Stub>): Record<string, { result: unknown; calls: Touched[] }> {
   const spec = {
      root: t.via,
      via: t.via,
      R: t.R,
      projection: path.join(t.R, '.leji', 'mounts', 'cache', t.key, 'projection'),
      mount: t.mount,
      module: new URL('../dist/lib/mounts.js', import.meta.url).href,
      cases,
   };
   const r = spawnSync(process.execPath, ['--input-type=module', '-e', STUB], {
      env: { ...process.env, LEJI_MOUNTS_WALK_STUB: JSON.stringify(spec) },
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
   });
   assert.equal(r.error, undefined, 'the stub was killed at its deadline');
   assert.equal(r.status, 0, `the stub failed: ${r.stderr}`);
   return JSON.parse(r.stdout.trim().split('\n').pop()!);
}

/** The calls that list or read below an entry, or read the entry itself. */
function through(calls: Touched[], entries: string[]): Touched[] {
   return calls.filter(
      (c) =>
         (c.fn === 'readdirSync' && entries.includes(c.entry)) ||
         ((c.fn === 'readFileSync' || c.fn === 'openSync') &&
            entries.some((e) => c.entry === e || c.entry.startsWith(`${e}/`))),
   );
}

const COMPARISON_CASES: Record<string, Stub> = {
   // libuv's typing of a reparse point it cannot read as a link: the listing types it a
   // link, `readlink` fails, and `lstat` retries following it, typing what it leads to.
   'a pinned directory': { list: { sub: 'link' }, readlink: { sub: { throws: 'UNKNOWN' } } },
   'a pinned file': { list: { f: 'link' }, readlink: { f: { throws: 'UNKNOWN' } } },
   'a pinned link': { lstat: { l: 'file' }, readlink: { l: { throws: 'UNKNOWN' } } },
   // A junction to a drive path, which Node reads as a link.
   'a junction': { list: { sub: 'link' }, lstat: { sub: 'link' }, readlink: { sub: { text: 'C:\\outside\\sub' } } },
   // An ordinary link that fails to read.
   'an unreadable link': { readlink: { l: { throws: 'EIO' } } },
};

let comparisons: ReturnType<typeof compared> | null = null;

function comparison(name: string): { result: unknown; calls: Touched[] } {
   comparisons ??= compared(layer(), COMPARISON_CASES);
   return comparisons[name]!;
}

test(
   'mounts walk: a reparse point Node cannot read as a link, at a pinned directory, is a mismatch and is not descended',
   { skip: POSIX_ONLY },
   () => {
      const r = comparison('a pinned directory');
      assert.ok(
         r.calls.some((c) => c.fn === 'readdirSync' && c.entry === ''),
         'the stub saw the projection listed',
      );
      assert.deepEqual({ result: r.result, through: through(r.calls, ['sub']) }, { result: false, through: [] });
   },
);

test(
   'mounts walk: a reparse point Node cannot read as a link, at a pinned file, is a mismatch and is not read',
   { skip: POSIX_ONLY },
   () => {
      const r = comparison('a pinned file');
      assert.deepEqual({ result: r.result, through: through(r.calls, ['f']) }, { result: false, through: [] });
   },
);

test(
   'mounts walk: a reparse point Node cannot read as a link, at a pinned link, is a mismatch and not an error',
   { skip: POSIX_ONLY },
   () => {
      const r = comparison('a pinned link');
      assert.deepEqual({ result: r.result, through: through(r.calls, ['l']) }, { result: false, through: [] });
   },
);

test('mounts walk: a junction to a drive path at a pinned directory is a mismatch', { skip: POSIX_ONLY }, () => {
   const r = comparison('a junction');
   assert.deepEqual({ result: r.result, through: through(r.calls, ['sub']) }, { result: false, through: [] });
});

test('mounts walk: a link whose text cannot be read is an error', { skip: POSIX_ONLY }, () => {
   assert.deepEqual(comparison('an unreadable link').result, { threw: 'EIO' });
});

test(
   'mounts walk: a projection as pinned verifies, and a pinned link is compared by its text',
   { skip: POSIX_ONLY },
   () => {
      const t = layer();
      assert.equal(verifyProjection(t.via, t.mount), true, 'as pinned');
      const link = path.join(t.R, '.leji', 'mounts', 'cache', t.key, 'projection', 'l');
      fs.rmSync(link);
      fs.symlinkSync('sub/x', link);
      assert.equal(verifyProjection(t.via, t.mount), false, 'with the link retargeted');
   },
);

test(
   'mounts walk: a junction in a projection is not followed, on Windows',
   { skip: WINDOWS ? false : 'Windows only: a junction is a Windows reparse point' },
   () => {
      const t = layer();
      const projection = path.join(t.R, '.leji', 'mounts', 'cache', t.key, 'projection');
      fs.cpSync(path.join(projection, 'sub'), path.join(t.outside, 'sub'), { recursive: true });
      fs.rmSync(path.join(projection, 'sub'), { recursive: true });
      fs.symlinkSync(path.join(t.outside, 'sub'), path.join(projection, 'sub'), 'junction');
      const r = compared(t, { 'a real junction': {} })['a real junction']!;
      assert.deepEqual({ result: r.result, through: through(r.calls, ['sub']) }, { result: false, through: [] });
   },
);

// --- nothing outside is read --------------------------------------------------------

/** One filesystem call the recorder saw: the case and the operation that made it, the
 * entry point, the path it named, whether the root's own resolution was on its stack,
 * and whether the entry point follows a final link. */
interface Recorded {
   at: number;
   op: string;
   fn: string;
   path: string;
   root: boolean;
   follows: boolean;
}

/** One git process the recorder saw, with its argument list. */
interface GitRun {
   at: number;
   op: string;
   args: string[];
   cwd: string | null;
}

// The recorder replaces the `node:fs` entry points and `execFileSync` on the default
// exports and publishes them to the built modules' imports, then drives each reader over
// each case, attributing each call to the case and the operation that made it.
const RECORDER = String.raw`
import * as fs from 'node:fs';
import * as cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
Error.stackTraceLimit = 200;
const spec = JSON.parse(process.env.LEJI_MOUNTS_WALK_RECORD);
process.chdir(spec.cwd);
const FOLLOWS = {
   lstatSync: false,
   readlinkSync: false,
   symlinkSync: false,
   statSync: true,
   existsSync: true,
   accessSync: true,
   openSync: true,
   readFileSync: true,
   readdirSync: true,
   opendirSync: true,
   mkdirSync: true,
   mkdtempSync: true,
   writeFileSync: true,
   renameSync: true,
   rmSync: true,
   chmodSync: true,
};
const calls = [];
const gits = [];
let at = null;
let op = null;
const record = (fn, p, follows) => {
   if (op === null || typeof p !== 'string') return;
   calls.push({ at, op, fn, path: p, root: /\bresolveRoot\b/.test(new Error().stack ?? ''), follows });
};
for (const [fn, follows] of Object.entries(FOLLOWS)) {
   const orig = fs.default[fn];
   fs.default[fn] = function (...args) {
      // A link is made at its second argument; the first is its text.
      record(fn, fn === 'symlinkSync' ? args[1] : args[0], follows);
      if (fn === 'renameSync') record(fn, args[1], follows);
      return orig.apply(this, args);
   };
}
const realpath = fs.default.realpathSync;
const native = realpath.native;
const wrapped = function (...args) {
   record('realpathSync', args[0], true);
   return realpath.apply(this, args);
};
wrapped.native = function (...args) {
   record('realpathSync.native', args[0], true);
   return native.apply(this, args);
};
fs.default.realpathSync = wrapped;
const execFileSync = cp.default.execFileSync;
cp.default.execFileSync = function (file, args, opts) {
   if (op !== null && file === 'git') gits.push({ at, op, args: [...(args ?? [])], cwd: opts?.cwd ?? null });
   return execFileSync.apply(this, arguments);
};
syncBuiltinESMExports();
const sdk = await import(spec.modules.index);
const validate = await import(spec.modules.validate);
const mounts = await import(spec.modules.mounts);
const settle = (f) => {
   try {
      const r = f();
      return r === undefined ? null : r;
   } catch (e) {
      return { threw: String(e) };
   }
};
const results = [];
for (const [i, c] of spec.cases.entries()) {
   const manifest = sdk.loadManifest(c.root).manifest;
   const OPS = {
      'mounts status --check-integrity': () =>
         mounts.mountStatus(c.root, manifest, { checkIntegrity: true }).map((s) => [s.present, s.verified]),
      'mounts locate': () => mounts.locateMount(c.root, manifest, c.mount.name).present,
      'validate --federation=available': () => mounts.federationEnforcement(c.root, manifest, 'available', null).length,
      'the validators': () => validate.mountProjectionDir(c.root, c.mount),
      'validate': () => sdk.validateLayer(c.root).findings.length,
      'the object sources': () => mounts.objectSourceCandidates(c.root, c.mount, spec.identity).candidates.length,
      'the managed witness': () => mounts.selectComparison(c.root, c.mount, c.mount.trackingRef),
      'the integrity check': () => mounts.verifyProjection(c.root, c.mount),
      'hydrate': () => mounts.hydrateMounts(c.root, manifest).outcomes.map((o) => o.status),
   };
   const got = {};
   for (const name of c.ops) {
      at = i;
      op = name;
      got[name] = settle(OPS[name]);
      op = null;
      at = null;
   }
   results.push(got);
}
console.log(JSON.stringify({ results, calls, gits }));
`;

const READERS = [
   'mounts status --check-integrity',
   'mounts locate',
   'validate --federation=available',
   'the validators',
   'validate',
   'the object sources',
   'the managed witness',
   'the integrity check',
];

/** True when `p` is `dir` or a path under it. */
function isUnder(p: string, dir: string): boolean {
   return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

/** `p` spelled from the resolved root when it is spelled through the root as the
 * functions received it, else as is. */
function onRoot(t: Layer, p: string): string {
   return isUnder(p, t.via) ? t.R + p.slice(t.via.length) : p;
}

/**
 * Every location a kernel following the links in `p` by hand from the root would
 * reach. A path spelled through the root as the functions received it starts at the
 * resolved root, since that link is the root's own; any other path is reached as is.
 */
function simulate(t: Layer, p: string, followFinal: boolean): string[] {
   const start = onRoot(t, p);
   if (!isUnder(start, t.R)) return [p];
   const split = (q: string): string[] => q.split(path.sep).filter((n) => n !== '');
   const out: string[] = [];
   const rest = split(start.slice(t.R.length));
   let loc = t.R;
   let hops = 0;
   while (rest.length > 0) {
      const name = rest.shift()!;
      if (name === '.') continue;
      if (name === '..') {
         loc = path.dirname(loc);
         out.push(loc);
         if (!isUnder(loc, t.R)) return out;
         continue;
      }
      const next = path.join(loc, name);
      out.push(next);
      const st = fs.lstatSync(next, { throwIfNoEntry: false });
      if (st !== undefined && st.isSymbolicLink() && (rest.length > 0 || followFinal) && hops < 300) {
         hops++;
         const target = fs.readlinkSync(next);
         if (path.isAbsolute(target)) {
            const entered = onRoot(t, target);
            if (!isUnder(entered, t.R)) {
               out.push(target);
               return out;
            }
            rest.unshift(...split(entered.slice(t.R.length)));
            loc = t.R;
         } else {
            rest.unshift(...split(target));
         }
         continue;
      }
      loc = next;
   }
   return out;
}

/** True when `p` lies inside the root and no name on its way down from the root is a
 * link. */
function linkFreeInside(t: Layer, p: string): boolean {
   const start = onRoot(t, path.resolve(p));
   if (!isUnder(start, t.R)) return false;
   let loc = t.R;
   for (const name of start
      .slice(t.R.length)
      .split(path.sep)
      .filter((n) => n !== '')) {
      loc = path.join(loc, name);
      if (fs.lstatSync(loc, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
   }
   return true;
}

/** `name` with every ASCII letter in the other case. */
function swapCase(name: string): string {
   return name.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
}

/**
 * The recorder's named exceptions, each with its reason. Each is a call the readers make
 * before any read under the role.
 */
function namedException(t: Layer, top: string, c: Recorded): string | null {
   if (c.fn === 'lstatSync' && path.basename(c.path) === '.git' && isUnder(t.R, path.dirname(c.path))) {
      if (path.dirname(c.path) !== t.R) {
         return 'an lstat of a .git entry in a directory above the root, made before any read under the role';
      }
   }
   // The root, a directory on the way down to it from the repository's top, or a
   // link-free directory inside it.
   const askable = (dir: string): boolean => (isUnder(dir, top) && isUnder(t.R, dir)) || linkFreeInside(t, dir);
   if (c.fn === 'readdirSync' && askable(c.path)) {
      return 'a listing of the root, of a directory above it, or of a link-free directory inside it, made before any read under the role';
   }
   if (c.fn === 'lstatSync' && askable(path.dirname(c.path))) {
      const swapped = swapCase(path.basename(c.path));
      if (swapped !== path.basename(c.path) && fs.readdirSync(path.dirname(c.path)).includes(swapped)) {
         return 'an lstat of a name in the other letter case in such a directory, made before any read under the role';
      }
   }
   return null;
}

interface RecorderCase {
   t: Layer;
   /** The planted link, spelled under the resolved root; null for the plain case. */
   link: string | null;
   ops: string[];
}

function recorderCases(): RecorderCase[] {
   const cases: RecorderCase[] = [{ t: layer(), link: null, ops: [...READERS, 'hydrate'] }];
   const linked = (place: string, opts: { noHint?: boolean; noCache?: boolean; ops?: string[] } = {}): void => {
      const t = layer(linkedAt(place, opts));
      // Hydration over a projection that is a link is left out: its publish renames the
      // staging directory onto that name, which names the link itself, follows nothing and
      // fails, and is the publish's own write, not a read.
      const ops = opts.ops ?? (place.endsWith('/projection') ? READERS : [...READERS, 'hydrate']);
      cases.push({ t, link: path.join(t.R, ...at(t, place).split('/')), ops });
   };
   for (const place of MARKER_PLACES) linked(place);
   linked('.leji/mounts/cache/<key>/projection/metadata.json');
   for (const place of STORE_PLACES) linked(place, { noHint: true });
   // With no cache entry, hydration looks the store up as an object source.
   for (const place of STORE_PLACES) linked(place, { noHint: true, noCache: true, ops: ['hydrate'] });
   return cases;
}

test(
   'mounts walk: no read under the role goes through a link out of the repository, and git runs only in judged directories',
   { skip: POSIX_ONLY },
   () => {
      const cases = recorderCases();
      const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-walk-cwd-')));
      temps.push(cwd);
      const dist = (rel: string): string => new URL(`../dist/${rel}`, import.meta.url).href;
      const spec = {
         cwd,
         identity: IDENTITY,
         cases: cases.map((c) => ({ root: c.t.via, mount: c.t.mount, ops: c.ops })),
         modules: { index: dist('index.js'), validate: dist('commands/validate.js'), mounts: dist('lib/mounts.js') },
      };
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', RECORDER], {
         env: { ...process.env, LEJI_MOUNTS_WALK_RECORD: JSON.stringify(spec) },
         encoding: 'utf8',
         timeout: 120_000,
         maxBuffer: 256 * 1024 * 1024,
      });
      assert.equal(r.error, undefined, 'the recorder was killed at its deadline');
      assert.equal(r.status, 0, `the recorder failed: ${r.stderr}`);
      const { results, calls, gits } = JSON.parse(r.stdout.trim().split('\n').pop()!) as {
         results: Record<string, unknown>[];
         calls: Recorded[];
         gits: GitRun[];
      };
      // The canary: the plain case is seen, so a recorder the modules do not see fails here.
      assert.ok(
         calls.some((c) => c.at === 0),
         'the recorder saw a filesystem call',
      );
      assert.ok(
         gits.some((g) => g.at === 0),
         'the recorder saw a git process',
      );
      assert.deepEqual(results[0]!['mounts status --check-integrity'], [[true, true]], 'the plain case verifies');
      // Each case's repository top: the root itself, in every case here.
      const tops = cases.map((c) => fs.realpathSync(git(c.t.R, 'rev-parse', '--show-toplevel')));
      const problems: string[] = [];
      for (const c of calls) {
         const { t, link } = cases[c.at]!;
         const top = tops[c.at]!;
         if (!path.isAbsolute(c.path) || !isUnder(c.path, t.base)) continue;
         const where = `case ${c.at}, ${c.op}: ${c.fn}(${path.relative(t.base, c.path)})`;
         // 1. Nothing is named through the link, and the link itself only by the walk.
         if (link !== null) {
            const spelled = onRoot(t, c.path);
            if (isUnder(spelled, link) && spelled !== link) problems.push(`${where} goes through the link`);
            if (spelled === link && c.fn !== 'lstatSync' && c.fn !== 'readlinkSync') {
               problems.push(`${where} names the link`);
            }
         }
         // 2. Nothing outside is named or reached. The declared hint names a repository
         // that may stand outside the root by design.
         if (isUnder(c.path, t.outside)) problems.push(`${where} names the outside directory`);
         if (c.root || isUnder(c.path, t.sibling)) continue;
         if (namedException(t, top, c) !== null) continue;
         for (const reached of simulate(t, c.path, c.follows)) {
            if (!isUnder(reached, t.R)) {
               problems.push(`${where} reaches ${path.relative(t.base, reached) || 'the case directory'}`);
               break;
            }
         }
      }
      // 3. Git runs in the root as the functions received it, in the declared hint, in the
      // repository's top directory (a git process made before any read under the role),
      // or in a directory the walk reached with no link.
      for (const g of gits) {
         const { t } = cases[g.at]!;
         const i = g.args.indexOf('-C');
         const dir = i >= 0 ? g.args[i + 1]! : g.cwd;
         if (dir === null) continue;
         const top = tops[g.at]!;
         const judged = dir === t.via || isUnder(path.resolve(dir), t.sibling) || dir === top || linkFreeInside(t, dir);
         if (!judged) problems.push(`case ${g.at}, ${g.op}: git ${g.args.slice(i).join(' ')} runs in ${dir}`);
      }
      assert.deepEqual([...new Set(problems)], []);
   },
);

// --- the role's paths are spelled only where the reads take the walk -------------------

/** A source file of this SDK, parsed. */
function parsed(rel: string): ts.SourceFile {
   const abs = path.join(srcDir, ...rel.split('/'));
   return ts.createSourceFile(abs, fs.readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true);
}

/** The name of the function a node sits in. */
function enclosing(node: ts.Node): string {
   for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
      if (ts.isFunctionDeclaration(n) && n.name !== undefined) return n.name.getText();
   }
   return '<module>';
}

/** Every call in the tree, with the name it calls by. */
function callsIn(file: ts.SourceFile): { name: string; call: ts.CallExpression }[] {
   const out: { name: string; call: ts.CallExpression }[] = [];
   const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
         const e = n.expression;
         if (ts.isIdentifier(e)) out.push({ name: e.text, call: n });
         else if (ts.isPropertyAccessExpression(e)) {
            const owner = ts.isIdentifier(e.expression) ? `${e.expression.text}.` : '';
            out.push({ name: `${owner}${e.name.text}`, call: n });
         }
      }
      ts.forEachChild(n, visit);
   };
   visit(file);
   return out;
}

/** The nearest call `node` is an argument of, by the name it calls. */
function handedTo(node: ts.Node): string | null {
   for (let n: ts.Node = node; n.parent !== undefined; n = n.parent) {
      const p = n.parent;
      if (ts.isCallExpression(p) && p.arguments.some((a) => a === n)) {
         const e = p.expression;
         const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : '';
         if (name !== 'join') return name;
      }
      if (ts.isStatement(p)) return null;
   }
   return null;
}

/** True when a `path.join` call joins `.leji` and `mounts` as literal names. */
function literalRoleJoin(name: string, call: ts.CallExpression): boolean {
   if (name !== 'path.join') return false;
   const texts = call.arguments.map((a) => (ts.isStringLiteral(a) ? a.text : null));
   return texts.some((s, i) => s === '.leji' && texts[i + 1] === 'mounts');
}

const BUILDERS = new Set(['storeDir', 'projectionDir', 'mountsDir']);

/** Each spelling of a role path in a module: where it is, and what it is handed to. */
function roleSpellings(rel: string): string[] {
   const out: string[] = [];
   for (const { name, call } of callsIn(parsed(rel))) {
      const builder = BUILDERS.has(name) ? name : literalRoleJoin(name, call) ? "'.leji', 'mounts'" : null;
      if (builder === null) continue;
      out.push(`${enclosing(call)}: ${builder} -> ${handedTo(call) ?? 'spelled'}`);
   }
   return out.sort();
}

test('mounts walk: a role path is spelled only to be walked, created through the chokepoint, or reported', () => {
   assert.deepEqual(roleSpellings('lib/mounts.ts'), [
      // The marker's test, which takes the location form.
      'cacheEntryPublished: projectionDir -> markerPublished',
      // The guarded creation, which judges its own destination.
      'checkPinReachability: mountsDir -> establishMountsDir',
      // The cache directory, handed only to the guarded creation of its staging directory.
      'hydrateMounts: mountsDir -> spelled',
      // The path `locate` reports, never read.
      'locateMount: mountsDir -> spelled',
      // The builders' own definitions, and the store's guarded creation.
      'projectionDir: mountsDir -> spelled',
      'retainPinInStore: storeDir -> establishMountsDir',
      'storeDir: mountsDir -> spelled',
      // The store's location.
      'storeLocation: storeDir -> resolvedUnderRoot',
      // A pathspec handed to git, never opened; and the location form.
      "trackedCacheFiles: '.leji', 'mounts' -> spelled",
      'trackedCacheFiles: mountsDir -> resolvedUnderRoot',
      // The projection's location and the sidecar's.
      'verifyProjection: projectionDir -> resolvedUnderRoot',
      'verifyProjection: projectionDir -> resolvedUnderRoot',
   ]);
   // The one file test of the role's paths is the marker's, on its location.
   assert.deepEqual(
      callsIn(parsed('lib/mounts.ts'))
         .filter((c) => c.name === 'isFile')
         .map((c) => enclosing(c.call)),
      ['markerPublished'],
   );
   // The hydration's cache directory goes nowhere but the guarded creation.
   const hydrate = parsed('lib/mounts.ts');
   const uses: string[] = [];
   const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && n.text === 'cacheDir' && enclosing(n) === 'hydrateMounts') {
         if (!ts.isVariableDeclaration(n.parent)) {
            let to: string | null = null;
            for (let p: ts.Node = n; p.parent !== undefined && to === null; p = p.parent) {
               if (ts.isCallExpression(p.parent) && ts.isIdentifier(p.parent.expression)) to = p.parent.expression.text;
            }
            uses.push(to ?? 'spelled');
         }
      }
      ts.forEachChild(n, visit);
   };
   visit(hydrate);
   assert.deepEqual(uses, ['establishMountsDir']);
});

test("mounts walk: the validators' marker test takes the marker's location", () => {
   assert.deepEqual(roleSpellings('commands/validate.ts'), ["mountProjectionDir: '.leji', 'mounts' -> spelled"]);
   const file = parsed('commands/validate.ts');
   const tested = callsIn(file)
      .filter((c) => c.name === 'isFile' && enclosing(c.call) === 'mountProjectionDir')
      .map((c) => c.call.arguments[0]!);
   assert.equal(tested.length, 1, 'one file test in mountProjectionDir');
   const arg = tested[0]!;
   assert.ok(ts.isIdentifier(arg), 'the file test is handed a name');
   const declared: string[] = [];
   for (const { name, call } of callsIn(file)) {
      if (enclosing(call) !== 'mountProjectionDir' || name !== 'resolvedUnderRoot') continue;
      if (ts.isVariableDeclaration(call.parent)) declared.push(call.parent.name.getText());
   }
   assert.deepEqual(declared, [arg.text], 'that name holds the location form');
});
