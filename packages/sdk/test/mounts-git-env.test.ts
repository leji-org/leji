import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { conformanceReport, loadManifest, updatePinRun } from '../dist/index.js';
import * as mounts from '../dist/lib/mounts.js';
import { copyTree } from './helpers/copytree.ts';

// Every git command the federation resolver runs gets this process's environment with
// each variable whose name begins `GIT_` removed, unless the name is on the resolver's
// kept list. Git reads the repository, its object store, its ref store and its index from
// such variables before it looks at `-C`, so one inherited from a parent would send a
// command that names the managed store to another repository. These tests set those
// variables on the process around one call each and check that the repository a variable
// names is left as it was, that the store is filled and read as with no variable set, and
// that each kept name still reaches git.

const {
   hydrateMounts,
   mountStatus,
   normalizeSource,
   objectSourceCandidates,
   pinRefFor,
   retainPinInStore,
   runGit,
   selectComparison,
   selfProjection,
   trackedCacheFiles,
   witnessRefFor,
} = mounts;

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..', '..');
const hostExample = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
const siblingExample = path.join(repoRoot, 'examples', 'multi-repo', 'product-context');

const WINDOWS = process.platform === 'win32';
const POSIX_ONLY = WINDOWS ? 'POSIX only: the stand-in for ssh is a POSIX program' : false;

const NAME = 'acme-product-context';
const SOURCE = 'https://github.com/acme/product-context';
const IDENTITY = normalizeSource(SOURCE)!;
const WITNESS = 'refs/heads/main';
const WITNESS_REF = witnessRefFor(IDENTITY, WITNESS);
const STORE_KEY = crypto.createHash('sha256').update(IDENTITY).digest('hex');

const NOT_INITIALIZED = 'the managed store could not be initialized';

const temps: string[] = [];

// Every fixture, configuration file, trace and verification staging lands under a
// temporary root of this file's own, so the leftover check another test file runs at the
// same time never sees them.
const ownTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-git-env-tmp-')));
temps.push(ownTmp);
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = ownTmp;

// A test sets the variables it is about around one call. Every `GIT_` variable the run
// inherited, in any letter case, is removed for the whole file and put back after it.
const inherited = Object.entries(process.env).filter(([name]) => name.toUpperCase().startsWith('GIT_'));
for (const [name] of inherited) delete process.env[name];

// Every git process of the file runs with no system configuration and an empty global
// file, unless a test gives its own global file for one call.
const EMPTY_FILE = path.join(ownTmp, 'empty.gitconfig');
fs.writeFileSync(EMPTY_FILE, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = EMPTY_FILE;

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
   delete process.env.GIT_CONFIG_NOSYSTEM;
   delete process.env.GIT_CONFIG_GLOBAL;
   for (const [name, value] of inherited) process.env[name] = value;
});

/** The environment the fixtures' own git runs in: fixed identities, no system or global
 * configuration, and none of the `GIT_` variables a test sets for the resolver's call. */
function fixtureEnv(): NodeJS.ProcessEnv {
   return {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_'))),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: EMPTY_FILE,
      GIT_AUTHOR_NAME: 'Leji Fixtures',
      GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
      GIT_COMMITTER_NAME: 'Leji Fixtures',
      GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
   };
}

function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      env: fixtureEnv(),
      encoding: 'utf8',
   }).trim();
}

/** The commit `ref` names in `repo`, or null when it names none. */
function resolves(repo: string, ref: string): string | null {
   const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: repo,
      env: fixtureEnv(),
      encoding: 'utf8',
   });
   return r.status === 0 ? r.stdout.trim() : null;
}

/** Every directory and file under a git directory, each file by its bytes. Lock files are
 * left out: git's maintenance makes them come and go. */
function snapshot(gitDir: string): string[] {
   const out: string[] = [];
   const walk = (abs: string, rel: string): void => {
      for (const name of fs.readdirSync(abs).sort()) {
         if (name.endsWith('.lock')) continue;
         const childAbs = path.join(abs, name);
         const childRel = rel === '' ? name : `${rel}/${name}`;
         const st = fs.lstatSync(childAbs);
         if (st.isSymbolicLink()) out.push(`${childRel} -> ${fs.readlinkSync(childAbs)}`);
         else if (st.isDirectory()) {
            out.push(`${childRel}/`);
            walk(childAbs, childRel);
         } else out.push(`${childRel} ${crypto.createHash('sha256').update(fs.readFileSync(childAbs)).digest('hex')}`);
      }
   };
   walk(gitDir, '');
   return out;
}

/** Set `vars` for one call and put back what was there, deleting an undefined one. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
   const saved = Object.keys(vars).map((name) => [name, process.env[name]] as const);
   for (const [name, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
   }
   try {
      return fn();
   } finally {
      for (const [name, value] of saved) {
         if (value === undefined) delete process.env[name];
         else process.env[name] = value;
      }
   }
}

// --- the fixtures -----------------------------------------------------------------

let siblingRepo: { dir: string; pin: string } | null = null;

/** The mounted source: the multi-repo example's product context layer, one commit on main. */
function sibling(): { dir: string; pin: string } {
   if (siblingRepo !== null) return siblingRepo;
   const dir = path.join(fs.realpathSync.native(fs.mkdtempSync(path.join(ownTmp, 'sib-'))), 'sibling');
   copyTree(siblingExample, dir);
   git(dir, 'init', '-q', '-b', 'main');
   git(dir, 'add', '-A');
   git(dir, 'commit', '-q', '-m', 'seed');
   siblingRepo = { dir, pin: git(dir, 'rev-parse', 'HEAD') };
   return siblingRepo;
}

const pinRef = (): string => pinRefFor(IDENTITY, sibling().pin);

function mountDecl(): mounts.MountDecl {
   return { name: NAME, source: SOURCE, pin: sibling().pin, trackingRef: WITNESS };
}

/** The declared source is a locator no test may reach, so git routes it to the sibling
 * through `GIT_CONFIG_COUNT`; `extra` adds configuration the same way, after the route. */
function route(extra: [string, string][] = [], to = sibling().dir): Record<string, string> {
   const pairs: [string, string][] = [[`url.${to}.insteadOf`, SOURCE], ...extra];
   const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
   pairs.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
   });
   return env;
}

type Kind = 'repo' | 'below' | 'plain' | 'committed';

interface Host {
   /** The fixture's own directory, beside the host. */
   dir: string;
   /** The host repository's top, or the context layer outside any repository. */
   top: string;
   /** The context layer's root. */
   root: string;
   /** The managed store's directory under the root. */
   store: string;
}

/**
 * The multi-repo example's host, its mount pinned to the sibling, no hint and `.leji/`
 * ignored. `repo` is a context layer at the top of a git repository of its own, `below`
 * one a directory below that top, `plain` one outside any repository, and `committed` a
 * repository holding `.leji/mounts/NOTE.md` in a commit.
 */
function host(kind: Kind = 'repo'): Host {
   const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(ownTmp, 'host-')));
   const top = path.join(dir, 'host');
   const root = kind === 'below' ? path.join(top, 'layer') : top;
   copyTree(hostExample, root);
   const manifestPath = path.join(root, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.federation.mounts[0].pin = sibling().pin;
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   if (kind === 'plain') {
      const found = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: root, env: fixtureEnv() });
      assert.notEqual(found.status, 0, 'git finds no repository from the context layer');
   } else {
      git(top, 'init', '-q', '-b', 'main');
      // The host's .git is compared byte for byte, and automatic maintenance would write there on its own.
      git(top, 'config', 'maintenance.auto', 'false');
      fs.writeFileSync(path.join(root, '.gitignore'), '.leji/\n');
      if (kind === 'committed') {
         fs.mkdirSync(path.join(root, '.leji', 'mounts'), { recursive: true });
         fs.writeFileSync(path.join(root, '.leji', 'mounts', 'NOTE.md'), 'a note\n');
         git(top, 'add', '-f', '.leji/mounts/NOTE.md');
      }
      git(top, 'add', '-A');
      git(top, 'commit', '-q', '-m', 'host');
   }
   return { dir, top, root, store: path.join(root, '.leji', 'mounts', 'store', STORE_KEY) };
}

/** Repositories beside a host for a variable to name: `elsewhere`, with one commit of its
 * own, and `mirror`, a clone of the sibling that holds the source's commits. */
function others(h: Host): { elsewhere: string; mirror: string } {
   const elsewhere = path.join(h.dir, 'elsewhere');
   git(h.dir, 'init', '-q', '-b', 'main', elsewhere);
   git(elsewhere, 'config', 'maintenance.auto', 'false');
   fs.writeFileSync(path.join(elsewhere, 'elsewhere.md'), '# elsewhere\n');
   git(elsewhere, 'add', '-A');
   git(elsewhere, 'commit', '-q', '-m', 'elsewhere');
   const mirror = path.join(h.dir, 'mirror');
   git(h.dir, 'clone', '-q', sibling().dir, mirror);
   git(mirror, 'config', 'maintenance.auto', 'false');
   return { elsewhere, mirror };
}

/** The host holding the source's commits under the witness ref and the pin's ref, as
 * earlier releases wrote them. */
function withHostPins(h: Host): Host {
   git(h.top, 'fetch', '-q', sibling().dir, `+refs/heads/main:${WITNESS_REF}`);
   git(h.top, 'update-ref', pinRef(), sibling().pin);
   fs.rmSync(path.join(h.top, '.git', 'FETCH_HEAD'), { force: true });
   return h;
}

/** `.gitmodules` at the context layer's root with one entry for the source per path. */
function declareSubmodules(h: Host, paths: string[]): void {
   const body = paths.map((p, i) => `[submodule "product-${i}"]\n\tpath = ${p}\n\turl = ${SOURCE}\n`).join('');
   fs.writeFileSync(path.join(h.root, '.gitmodules'), body);
}

/** What git, run in the store with no variable set, says of it: whether it is a repository
 * of its own, and whether its own objects hold the pin's commit. */
function storeAnswer(store: string): { gitDir: string | null; pinInOwnObjects: boolean } {
   const r = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: store, env: fixtureEnv(), encoding: 'utf8' });
   const own = r.status === 0 && !fs.existsSync(path.join(store, 'objects', 'info', 'alternates'));
   return {
      gitDir: r.status === 0 ? r.stdout.trim() : null,
      pinInOwnObjects: own && resolves(store, sibling().pin) === sibling().pin,
   };
}

function manifestOf(root: string) {
   const { manifest } = loadManifest(root);
   assert.ok(manifest !== null, 'the fixture has a manifest');
   return manifest;
}

function kinds(root: string): string[] {
   return objectSourceCandidates(root, mountDecl(), IDENTITY).candidates.map((c) => c.kind);
}

function pinReport(root: string) {
   const [status] = mountStatus(root, manifestOf(root));
   const r = status.pinReport;
   return [r.state, r.comparisonRepository, r.witnessProvenance, r.reason];
}

/** The pin's state and the reason it gives, for a pin no object source holds. */
function pinState(root: string) {
   const [state, , , reason] = pinReport(root);
   return [state, reason];
}

/** The store filled with no variable set, as a user's earlier run leaves it. */
function filled(h: Host): Host {
   const r = withEnv(route(), () => updatePinRun(h.root, manifestOf(h.root), { name: NAME, fetch: true }));
   assert.equal(r.pinReport?.state, 'up-to-date', 'the store is filled with no variable set');
   return h;
}

const WRITERS: { name: string; run: (root: string) => unknown; retains: boolean }[] = [
   {
      name: 'leji mounts update-pin --fetch',
      run: (root) => {
         const r = updatePinRun(root, manifestOf(root), { name: NAME, fetch: true });
         return {
            action: r.action,
            reason: r.reason,
            state: r.pinReport?.state,
            repository: r.pinReport?.comparisonRepository,
            provenance: r.pinReport?.witnessProvenance,
         };
      },
      retains: true,
   },
   {
      name: 'leji mounts hydrate --fetch',
      run: (root) => {
         const { outcomes, fatal } = hydrateMounts(root, manifestOf(root), { fetch: true });
         if (fatal !== undefined) return { fatal };
         const [o] = outcomes;
         return { status: o.status, objectSource: o.objectSource, storeFetched: o.storeFetched, detail: o.detail };
      },
      retains: true,
   },
   {
      name: 'leji conformance --federation=verify',
      run: (root) => {
         const item = conformanceReport(root, { federation: true }).items.find((i) => i.id === 'pin-reachable');
         return { status: item?.status, detail: item?.detail };
      },
      retains: false,
   },
];

/** The writer's run, then the store as git sees it with no variable set. */
function assertFilled(h: Host, writer: (typeof WRITERS)[number]): void {
   assert.deepEqual(
      storeAnswer(h.store),
      { gitDir: '.', pinInOwnObjects: true },
      "the store is a repository of its own and its own objects hold the pin's commit",
   );
   if (writer.retains) {
      assert.equal(resolves(h.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
      assert.equal(resolves(h.store, WITNESS_REF), sibling().pin, 'the witness resolves in the store');
   }
}

// --- the named repository only --------------------------------------------------------

/** The location variables these tests set, each naming a repository beside the host. */
const LOCATIONS: {
   name: string;
   vars: (o: ReturnType<typeof others>) => Record<string, string>;
   named: (o: ReturnType<typeof others>) => string;
}[] = [
   {
      name: "GIT_COMMON_DIR naming another repository's .git",
      vars: (o) => ({ GIT_COMMON_DIR: path.join(o.elsewhere, '.git') }),
      named: (o) => path.join(o.elsewhere, '.git'),
   },
   {
      name: "GIT_DIR naming another repository's .git",
      vars: (o) => ({ GIT_DIR: path.join(o.elsewhere, '.git') }),
      named: (o) => path.join(o.elsewhere, '.git'),
   },
   {
      name: "GIT_OBJECT_DIRECTORY naming another repository's objects",
      vars: (o) => ({ GIT_OBJECT_DIRECTORY: path.join(o.elsewhere, '.git', 'objects') }),
      named: (o) => path.join(o.elsewhere, '.git'),
   },
   {
      name: "GIT_ALTERNATE_OBJECT_DIRECTORIES naming objects that hold the source's commits",
      vars: (o) => ({ GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(o.mirror, '.git', 'objects') }),
      named: (o) => path.join(o.mirror, '.git'),
   },
];

for (const location of LOCATIONS) {
   for (const writer of WRITERS) {
      test(`mounts git env: under an inherited ${location.name}, ${writer.name} fills the store and leaves that repository as it was`, () => {
         const h = host();
         const o = others(h);
         const named = snapshot(location.named(o));
         const before = snapshot(path.join(h.top, '.git'));
         const got = withEnv({ ...route(), ...location.vars(o) }, () => writer.run(h.root));
         assert.deepEqual(snapshot(location.named(o)), named, 'that repository is unchanged');
         assert.deepEqual(snapshot(path.join(h.top, '.git')), before, "the host's .git is unchanged");
         assertFilled(h, writer);
         const twin = host();
         assert.deepEqual(
            got,
            withEnv(route(), () => writer.run(twin.root)),
            'the result the same call gives with no variable set',
         );
      });
   }
}

/** Every reader a user runs after a fetch, as values that name no path. */
function readers(root: string) {
   const selection = selectComparison(root, mountDecl(), WITNESS);
   const { outcomes, fatal } = hydrateMounts(root, manifestOf(root));
   const [hydrated] = outcomes;
   return {
      candidates: kinds(root),
      selection:
         'reason' in selection ? selection.reason : [selection.comparisonRepository, selection.witnessProvenance],
      status: pinReport(root),
      hydrate: fatal ?? { status: hydrated.status, objectSource: hydrated.objectSource },
   };
}

for (const location of LOCATIONS) {
   test(`mounts git env: under an inherited ${location.name}, the readers read the store`, () => {
      const h = filled(host());
      fs.rmSync(path.join(h.root, '.leji', 'mounts', 'cache'), { recursive: true, force: true });
      const o = others(h);
      const named = snapshot(location.named(o));
      const got = withEnv(location.vars(o), () => readers(h.root));
      assert.deepEqual(
         got,
         {
            candidates: ['store'],
            selection: ['managed-store', 'managed'],
            status: ['up-to-date', 'managed-store', 'managed', undefined],
            hydrate: { status: 'hydrated', objectSource: 'store' },
         },
         'every reader reads the store',
      );
      assert.deepEqual(snapshot(location.named(o)), named, 'that repository is unchanged');
   });
}

const KIND_NAMES: Record<Kind, string> = {
   repo: 'a context layer at the top of a git repository',
   below: 'a context layer below the top of a git repository',
   plain: 'a context layer outside any repository',
   committed: 'a repository holding .leji/mounts/NOTE.md in a commit',
};

/** trackedCacheFiles' answer, then retainPinInStore's result and the store it leaves. */
function answerAndRetain(h: Host) {
   const answer = trackedCacheFiles(h.root);
   const r = retainPinInStore(h.root, mountDecl(), IDENTITY, sibling().pin);
   const store = !fs.existsSync(h.store)
      ? 'no store'
      : resolves(h.store, pinRef()) === sibling().pin
        ? 'the store holds the pin'
        : 'a store without the pin';
   return { answer, retained: r.repo === h.store ? { repo: 'the store' } : { repo: r.repo, error: r.error }, store };
}

test('mounts git env: under an inherited GIT_DIR, trackedCacheFiles and retainPinInStore give in each layout what they give with none set', async (t) => {
   const values: [string, (h: Host, o: ReturnType<typeof others>) => string][] = [
      ['.', () => '.'],
      ['" . "', () => ' . '],
      ["the store's path", (h) => h.store],
      ["another repository's .git", (_h, o) => path.join(o.elsewhere, '.git')],
   ];
   for (const kind of ['repo', 'plain', 'committed'] as const) {
      for (const [value, gitDir] of values) {
         await t.test(`${KIND_NAMES[kind]}, GIT_DIR of ${value}`, () => {
            const h = host(kind);
            const o = others(h);
            const named = snapshot(path.join(o.elsewhere, '.git'));
            const got = withEnv({ ...route(), GIT_DIR: gitDir(h, o) }, () => answerAndRetain(h));
            const twin = host(kind);
            assert.deepEqual(
               got,
               withEnv(route(), () => answerAndRetain(twin)),
               'the answer and the store with no variable set',
            );
            assert.deepEqual(
               got,
               kind === 'committed'
                  ? {
                       answer: { state: 'tracked', path: '.leji/mounts/NOTE.md' },
                       retained: { repo: null, error: NOT_INITIALIZED },
                       store: 'no store',
                    }
                  : { answer: { state: 'none' }, retained: { repo: 'the store' }, store: 'the store holds the pin' },
            );
            assert.deepEqual(snapshot(path.join(o.elsewhere, '.git')), named, 'that repository is unchanged');
         });
      }
   }
});

/** Further location variables, and the shape git gives a program it starts while it
 * receives a push. */
const FURTHER: { name: string; vars: (o: ReturnType<typeof others>) => Record<string, string> }[] = [
   {
      name: "GIT_REFERENCE_BACKEND naming another repository's ref store",
      vars: (o) => ({ GIT_REFERENCE_BACKEND: `files://${path.join(o.elsewhere, '.git')}` }),
   },
   { name: 'GIT_NAMESPACE', vars: () => ({ GIT_NAMESPACE: 'leji-test' }) },
   {
      name: "GIT_DIR=. with GIT_OBJECT_DIRECTORY and GIT_ALTERNATE_OBJECT_DIRECTORIES naming another repository's objects",
      vars: (o) => ({
         GIT_DIR: '.',
         GIT_OBJECT_DIRECTORY: path.join(o.elsewhere, '.git', 'objects', 'incoming'),
         GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(o.elsewhere, '.git', 'objects'),
      }),
   },
];

/** `others`, with the directory a receiving git would give for its incoming objects. */
function othersWithIncoming(h: Host): ReturnType<typeof others> {
   const o = others(h);
   fs.mkdirSync(path.join(o.elsewhere, '.git', 'objects', 'incoming'), { recursive: true });
   return o;
}

for (const further of FURTHER) {
   test(`mounts git env: under an inherited ${further.name}, the writers and the status read give what they give with none`, async (t) => {
      for (const writer of WRITERS) {
         await t.test(writer.name, () => {
            const h = host();
            const o = othersWithIncoming(h);
            const named = snapshot(path.join(o.elsewhere, '.git'));
            const got = withEnv({ ...route(), ...further.vars(o) }, () => writer.run(h.root));
            assert.deepEqual(snapshot(path.join(o.elsewhere, '.git')), named, 'that repository is unchanged');
            const twin = host();
            assert.deepEqual(
               got,
               withEnv(route(), () => writer.run(twin.root)),
               'the result the same call gives with no variable set',
            );
         });
      }
      await t.test('leji mounts status', () => {
         const h = filled(host());
         const o = othersWithIncoming(h);
         const named = snapshot(path.join(o.elsewhere, '.git'));
         assert.deepEqual(
            withEnv(further.vars(o), () => pinReport(h.root)),
            ['up-to-date', 'managed-store', 'managed', undefined],
            'the pin is up to date against the store',
         );
         assert.deepEqual(snapshot(path.join(o.elsewhere, '.git')), named, 'that repository is unchanged');
      });
   });
}

test("mounts git env: under an inherited GIT_INDEX_FILE naming another repository's index, trackedCacheFiles and selfProjection read the context layer's own repository", () => {
   const h = host();
   const elsewhere = path.join(h.dir, 'elsewhere-index');
   git(h.dir, 'init', '-q', '-b', 'main', elsewhere);
   fs.mkdirSync(path.join(elsewhere, '.leji', 'mounts'), { recursive: true });
   fs.writeFileSync(path.join(elsewhere, '.leji', 'mounts', 'NOTE.md'), 'elsewhere\n');
   git(elsewhere, 'add', '-A');
   git(elsewhere, 'commit', '-q', '-m', 'elsewhere');
   const named = snapshot(path.join(elsewhere, '.git'));
   const vars = { GIT_INDEX_FILE: path.join(elsewhere, '.git', 'index') };
   assert.deepEqual(
      withEnv(vars, () => trackedCacheFiles(h.root)),
      { state: 'none' },
      'the answer is none',
   );
   const own = selfProjection(h.root);
   assert.equal(own.state, 'ok');
   assert.deepEqual(
      withEnv(vars, () => selfProjection(h.root)),
      own,
      "the context layer's own commit",
   );
   assert.deepEqual(snapshot(path.join(elsewhere, '.git')), named, 'that repository is unchanged');
});

/** An initialized submodule of the sibling at `rel`, added with plain git. */
function addSubmodule(h: Host, rel: string): string {
   git(h.top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sibling().dir, rel);
   return path.join(h.top, rel);
}

test('mounts git env: an initialized submodule counts under an inherited GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR, as with none set', async (t) => {
   const cells: [string, (h: Host) => Record<string, string>][] = [
      ["GIT_DIR naming the host's .git", (h) => ({ GIT_DIR: path.join(h.top, '.git') })],
      ['GIT_WORK_TREE=.', () => ({ GIT_WORK_TREE: '.' })],
      ["GIT_COMMON_DIR naming the host's .git", (h) => ({ GIT_COMMON_DIR: path.join(h.top, '.git') })],
   ];
   for (const [name, vars] of cells) {
      await t.test(name, () => {
         const h = host();
         addSubmodule(h, 'vendor/sub');
         declareSubmodules(h, ['vendor/sub']);
         const expected = { candidates: kinds(h.root), status: pinReport(h.root) };
         assert.ok(expected.candidates.includes('submodule'), 'with no variable set, the submodule counts');
         assert.deepEqual(
            withEnv(vars(h), () => ({ candidates: kinds(h.root), status: pinReport(h.root) })),
            expected,
            'the candidates and the status with no variable set',
         );
         assert.deepEqual(expected.status.slice(0, 2), ['up-to-date', 'submodule']);
      });
   }
});

/** A ceiling at the host's top, the context layer below it, and a linked worktree of the
 * host at the declared path, the host holding the source's commits. */
function ceilingState(): Host {
   const h = withHostPins(host('below'));
   git(h.top, 'worktree', 'add', '-q', '--detach', path.join(h.root, 'vendor', 'product'));
   declareSubmodules(h, ['vendor/product']);
   return h;
}

test('mounts git env: a relative GIT_DIR that names the host from the declared path alone still gives no submodule', () => {
   const h = withHostPins(host());
   fs.mkdirSync(path.join(h.root, 'vendor', 'empty'), { recursive: true });
   declareSubmodules(h, ['vendor/empty']);
   withEnv({ GIT_DIR: '../../.git' }, () => {
      assert.ok(!kinds(h.root).includes('submodule'), 'no submodule candidate');
      assert.deepEqual(pinState(h.root), ['unknown', 'mount-pin-unavailable']);
   });
});

test('mounts git env: an inherited GIT_CEILING_DIRECTORIES still bounds the submodule test for a context layer git finds in no repository', () => {
   const h = ceilingState();
   withEnv({ GIT_CEILING_DIRECTORIES: h.top }, () => {
      assert.ok(!kinds(h.root).includes('submodule'), 'no submodule candidate');
      assert.deepEqual(pinState(h.root), ['unknown', 'mount-pin-unavailable']);
   });
});

test(
   'mounts git env: a ceiling inherited in another letter case still bounds the submodule test',
   { skip: WINDOWS ? false : 'Windows only: elsewhere a name in another letter case is another variable' },
   () => {
      const h = ceilingState();
      const top = git(h.top, 'rev-parse', '--show-toplevel');
      withEnv({ Git_Ceiling_Directories: top }, () => {
         assert.equal(process.env.GIT_CEILING_DIRECTORIES, top, "the runtime's lookup by the upper-case name");
         const entries = Object.entries(mounts.inheritedEnvForGit()).filter(
            ([name]) => name.toUpperCase() === 'GIT_CEILING_DIRECTORIES',
         );
         assert.deepEqual(entries, [['GIT_CEILING_DIRECTORIES', top]], 'git is handed one entry, in upper case');
         assert.ok(!kinds(h.root).includes('submodule'), 'no submodule candidate');
         assert.deepEqual(pinState(h.root), ['unknown', 'mount-pin-unavailable']);
      });
   },
);

// --- the kept variables still reach git -----------------------------------------------

/** Each kept name with a value that is harmless for a command that contacts no remote. */
function keptValues(): Record<string, string> {
   return {
      GIT_CEILING_DIRECTORIES: ownTmp,
      GIT_DISCOVERY_ACROSS_FILESYSTEM: '0',
      GIT_EXEC_PATH: execFileSync('git', ['--exec-path'], { env: fixtureEnv(), encoding: 'utf8' }).trim(),
      GIT_SSH: 'leji-test-ssh',
      GIT_SSH_COMMAND: 'leji-test-ssh-command',
      GIT_SSH_VARIANT: 'simple',
      GIT_ASKPASS: 'leji-test-askpass',
      GIT_PROXY_COMMAND: 'leji-test-proxy-command',
      GIT_ALLOW_PROTOCOL: 'file:https',
      GIT_PROTOCOL_FROM_USER: '1',
      GIT_SSL_NO_VERIFY: '',
      GIT_SSL_CAINFO: 'leji-test-cainfo',
      GIT_SSL_CAPATH: 'leji-test-capath',
      GIT_SSL_CERT: 'leji-test-cert',
      GIT_SSL_KEY: 'leji-test-key',
      GIT_SSL_CERT_PASSWORD_PROTECTED: '0',
      GIT_SSL_CERT_TYPE: 'PEM',
      GIT_SSL_KEY_TYPE: 'PEM',
      GIT_SSL_VERSION: 'tlsv1.2',
      GIT_SSL_CIPHER_LIST: 'leji-test-ciphers',
      GIT_HTTP_PROXY_AUTHMETHOD: 'anyauth',
      GIT_PROXY_SSL_CAINFO: 'leji-test-proxy-cainfo',
      GIT_PROXY_SSL_CERT: 'leji-test-proxy-cert',
      GIT_PROXY_SSL_KEY: 'leji-test-proxy-key',
      GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED: '0',
      GIT_HTTP_USER_AGENT: 'leji-test-agent',
      GIT_HTTP_LOW_SPEED_LIMIT: '1',
      GIT_HTTP_LOW_SPEED_TIME: '60',
      GIT_HTTP_MAX_REQUESTS: '2',
      GIT_HTTP_KEEPALIVE_IDLE: '30',
      GIT_HTTP_KEEPALIVE_INTERVAL: '5',
      GIT_HTTP_KEEPALIVE_COUNT: '3',
      GIT_HTTP_RETRY_AFTER: '1',
      GIT_HTTP_MAX_RETRIES: '1',
      GIT_HTTP_MAX_RETRY_TIME: '10',
      GIT_CURL_FTP_NO_EPSV: '0',
      GIT_CONFIG_GLOBAL: EMPTY_FILE,
      GIT_CONFIG_SYSTEM: EMPTY_FILE,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_TEST_ASSUME_DIFFERENT_OWNER: '0',
   };
}

/** Names that begin `GIT_` and are not kept: the location names, the template, the
 * parent's `-c` options, the quarantine, a trace and a name git does not have. */
const DROPPED_NAMES = [
   'GIT_DIR',
   'GIT_WORK_TREE',
   'GIT_COMMON_DIR',
   'GIT_OBJECT_DIRECTORY',
   'GIT_ALTERNATE_OBJECT_DIRECTORIES',
   'GIT_INDEX_FILE',
   'GIT_NAMESPACE',
   'GIT_REFERENCE_BACKEND',
   'GIT_TEMPLATE_DIR',
   'GIT_CONFIG_PARAMETERS',
   'GIT_QUARANTINE_PATH',
   'GIT_TRACE',
   'GIT_NOT_A_GIT_VARIABLE',
];

test('mounts git env: the inherited environment keeps each listed name and drops every other GIT_ name', async (t) => {
   const keep = mounts.inheritedEnvForGit;
   assert.equal(typeof keep, 'function', 'the module has the function');
   const kept = { ...keptValues(), GIT_CONFIG_KEY_12: 'alias.x', GIT_CONFIG_VALUE_12: '!true' };
   assert.deepEqual(
      [...mounts.MOUNTS_KEPT_GIT_ENV].sort(),
      Object.keys(keptValues()).sort(),
      'the kept list is the 41 names',
   );
   const input: NodeJS.ProcessEnv = {
      ...kept,
      GIT_CONFIG_KEY_X: 'a',
      GIT_CONFIG_VALUE_: 'b',
      GIT_CONFIG_KEY_1X: 'c',
      ...Object.fromEntries(DROPPED_NAMES.map((name) => [name, 'dropped'])),
      HOME: '/home/leji',
      PATH: '/usr/bin',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      https_proxy: 'http://proxy.invalid:3128',
      LEJI_UNSET: undefined,
   };
   const copy = { ...input };
   for (const platform of ['linux', 'darwin', 'win32'] as const) {
      await t.test(
         `${platform}: the kept names and both families, with their values; nothing else that begins GIT_`,
         () => {
            assert.deepEqual(keep(input, platform), {
               ...kept,
               HOME: '/home/leji',
               PATH: '/usr/bin',
               SSH_AUTH_SOCK: '/tmp/agent.sock',
               https_proxy: 'http://proxy.invalid:3128',
            });
            assert.deepEqual(input, copy, 'the input is not changed');
         },
      );
   }

   /** Windows' `process.env` as Node gives it: the names list as given, and every
    * spelling of a name reads the first entry so spelled in any letter case. */
   const windowsEnv = (entries: [string, string][]): NodeJS.ProcessEnv =>
      new Proxy(Object.fromEntries(entries), {
         get: (_target, name) =>
            typeof name === 'string'
               ? entries.find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1]
               : undefined,
      });
   const rows: [string, [string, string][], Record<string, string>, Record<string, string>][] = [
      [
         'a kept name in another letter case',
         [['Git_Ceiling_Directories', 'C:\\host']],
         { GIT_CEILING_DIRECTORIES: 'C:\\host' },
         { Git_Ceiling_Directories: 'C:\\host' },
      ],
      [
         'two spellings of a kept name',
         [
            ['git_ceiling_directories', 'C:\\first'],
            ['GIT_CEILING_DIRECTORIES', 'C:\\second'],
         ],
         { GIT_CEILING_DIRECTORIES: 'C:\\first' },
         { git_ceiling_directories: 'C:\\first', GIT_CEILING_DIRECTORIES: 'C:\\second' },
      ],
      [
         'a transport name in lower case',
         [['git_ssh_command', 'ssh -i key']],
         { GIT_SSH_COMMAND: 'ssh -i key' },
         { git_ssh_command: 'ssh -i key' },
      ],
      [
         'a configuration pair in lower case',
         [['git_config_key_3', 'core.x']],
         { GIT_CONFIG_KEY_3: 'core.x' },
         { git_config_key_3: 'core.x' },
      ],
      ['a location name in another letter case', [['Git_Dir', 'C:\\other']], {}, { Git_Dir: 'C:\\other' }],
      [
         "names that do not begin GIT_, and Windows' own drive entry",
         [
            ['Path', 'C:\\bin'],
            ['=C:', 'C:\\work'],
         ],
         { Path: 'C:\\bin', '=C:': 'C:\\work' },
         { Path: 'C:\\bin', '=C:': 'C:\\work' },
      ],
      [
         'a name that does not begin GIT_: __proto__',
         [['__proto__', 'value']],
         Object.fromEntries([['__proto__', 'value']]),
         Object.fromEntries([['__proto__', 'value']]),
      ],
   ];
   for (const [name, entries, onWindows, elsewhere] of rows) {
      await t.test(`win32, on a stand-in for its environment: ${name}`, () => {
         assert.deepEqual({ ...keep(windowsEnv(entries), 'win32') }, onWindows);
      });
      await t.test(`linux: ${name}`, () => {
         assert.deepEqual(keep(Object.fromEntries(entries), 'linux'), elsewhere);
      });
   }
});

test('mounts git env: every kept name reaches git, and no other GIT_ name or inherited -c option does', async (t) => {
   const nowhere = fs.mkdtempSync(path.join(ownTmp, 'nowhere-'));
   const h = host();
   const o = others(h);
   const kept = { ...keptValues(), GIT_CONFIG_KEY_0: 'alias.lejienv', GIT_CONFIG_VALUE_0: '!env' };
   const sentinel = "'leji-test.inherited'='sentinel'";
   const dropped: Record<string, string> = {
      GIT_DIR: path.join(o.elsewhere, '.git'),
      GIT_WORK_TREE: o.elsewhere,
      GIT_COMMON_DIR: path.join(o.elsewhere, '.git'),
      GIT_OBJECT_DIRECTORY: path.join(o.elsewhere, '.git', 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(o.mirror, '.git', 'objects'),
      GIT_INDEX_FILE: path.join(o.elsewhere, '.git', 'index'),
      GIT_NAMESPACE: 'leji-test',
      GIT_REFERENCE_BACKEND: 'files',
      GIT_QUARANTINE_PATH: path.join(ownTmp, 'quarantine'),
      GIT_CONFIG_PARAMETERS: sentinel,
   };
   const r = withEnv({ ...kept, ...dropped }, () => runGit(['lejienv'], { cwd: nowhere }));
   assert.ok(r.ok, `the alias ran: ${r.error ?? ''}`);
   const seen = new Map<string, string>();
   for (const line of r.stdout.toString('utf8').split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) seen.set(line.slice(0, eq), line.slice(eq + 1).replace(/\r$/, ''));
   }
   await t.test("the kept names, with their values, and the resolver's own entries", () => {
      for (const [name, value] of Object.entries(kept)) assert.equal(seen.get(name), value, name);
      for (const [name, value] of [
         ['LC_ALL', 'C'],
         ['GIT_PAGER', 'cat'],
         ['GIT_TERMINAL_PROMPT', '0'],
         ['GIT_OPTIONAL_LOCKS', '0'],
         ['GIT_NO_LAZY_FETCH', '1'],
      ]) {
         assert.equal(seen.get(name), value, name);
      }
   });
   await t.test('no dropped name, and no option the parent gave git', () => {
      assert.ok(!(seen.get('GIT_CONFIG_PARAMETERS') ?? '').includes(sentinel), 'no inherited -c option');
      for (const name of Object.keys(dropped)) {
         if (name !== 'GIT_CONFIG_PARAMETERS') assert.equal(seen.get(name), undefined, name);
      }
   });
});

test('mounts git env: a fetch over ssh through GIT_SSH_COMMAND still fills the store', { skip: POSIX_ONLY }, () => {
   const h = host();
   const bin = fs.mkdtempSync(path.join(ownTmp, 'ssh-'));
   const marker = path.join(bin, 'ran');
   const program = path.join(bin, 'ssh');
   const exec = execFileSync('git', ['--exec-path'], { env: fixtureEnv(), encoding: 'utf8' }).trim();
   // A stand-in for ssh: it records that it ran and runs the remote command it is handed,
   // which is its last argument, here, with git's own programs on its path.
   fs.writeFileSync(
      program,
      [
         '#!/bin/sh',
         `echo ran >> '${marker}'`,
         'while [ "$#" -gt 1 ]; do shift; done',
         `PATH='${exec}':"$PATH"; export PATH`,
         'exec sh -c "$1"',
         '',
      ].join('\n'),
   );
   fs.chmodSync(program, 0o755);
   const vars = {
      ...route([], `ssh://leji-test.invalid${sibling().dir}`),
      GIT_ALLOW_PROTOCOL: 'file:ssh',
      GIT_SSH_VARIANT: 'simple',
      GIT_SSH_COMMAND: program,
   };
   const r = withEnv(vars, () => retainPinInStore(h.root, mountDecl(), IDENTITY, sibling().pin));
   assert.deepEqual(r.repo, h.store, 'the store holds the pin');
   assert.equal(resolves(h.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
   assert.ok(fs.existsSync(marker), 'the stand-in ran');
});

// --- what does not reach git ----------------------------------------------------------

test('mounts git env: a restrictive -c option of the git that started the run, in GIT_CONFIG_PARAMETERS, does not apply to the fetch', () => {
   // The routing set allows the file transport alone, and GIT_ALLOW_PROTOCOL is not set.
   const restriction: [string, string][] = [
      ['protocol.allow', 'never'],
      ['protocol.file.allow', 'always'],
   ];
   const run = (root: string) => {
      const r = updatePinRun(root, manifestOf(root), { name: NAME, fetch: true });
      return { action: r.action, reason: r.reason, state: r.pinReport?.state };
   };
   const h = host();
   const got = withEnv({ ...route(restriction), GIT_CONFIG_PARAMETERS: "'protocol.file.allow'='never'" }, () =>
      run(h.root),
   );
   const twin = host();
   assert.deepEqual(
      got,
      withEnv(route(restriction), () => run(twin.root)),
      'the result with no variable set',
   );
   assert.equal(resolves(h.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
   assert.equal(resolves(h.store, WITNESS_REF), sibling().pin, 'the witness resolves in the store');
});

test('mounts git env: the store is created from git defaults, not from an inherited GIT_TEMPLATE_DIR', () => {
   const template = fs.mkdtempSync(path.join(ownTmp, 'template-'));
   fs.mkdirSync(path.join(template, 'info'));
   fs.writeFileSync(path.join(template, 'info', 'template-marker'), 'from the template\n');
   const h = host();
   const r = withEnv({ ...route(), GIT_TEMPLATE_DIR: template }, () =>
      retainPinInStore(h.root, mountDecl(), IDENTITY, sibling().pin),
   );
   assert.deepEqual(r.repo, h.store, 'the store holds the pin');
   assert.ok(
      !fs.existsSync(path.join(h.store, 'info', 'template-marker')),
      'the store holds no file the template held',
   );
});

for (const writer of WRITERS) {
   test(`mounts git env: ${writer.name} writes the trace the global configuration names, under an inherited GIT_TRACE2_EVENT of 0`, () => {
      const h = host();
      const trace = path.join(h.dir, 'trace.json');
      const global = path.join(h.dir, 'global.gitconfig');
      fs.writeFileSync(global, `[trace2]\n\teventTarget = "${trace.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`);
      withEnv({ ...route(), GIT_CONFIG_GLOBAL: global, GIT_TRACE2_EVENT: '0' }, () => writer.run(h.root));
      assert.ok(fs.existsSync(trace) && fs.statSync(trace).size > 0, 'the trace file is written');
   });
}

// --- unchanged ------------------------------------------------------------------------

for (const writer of WRITERS) {
   test(`mounts git env: with no GIT_ variable but the routing set, no system configuration and an empty global file, ${writer.name} fills the store and leaves the host as it was`, () => {
      const h = host();
      const before = snapshot(path.join(h.top, '.git'));
      withEnv(route(), () => writer.run(h.root));
      assert.deepEqual(snapshot(path.join(h.top, '.git')), before, "the host's .git is unchanged");
      assertFilled(h, writer);
   });
}
