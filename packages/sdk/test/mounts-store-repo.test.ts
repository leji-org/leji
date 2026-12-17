import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { conformanceReport, loadManifest, updatePinRun } from '../dist/index.js';
import {
   type MountDecl,
   checkPinReachability,
   federationEnforcement,
   hydrateMounts,
   locateMount,
   mountStatus,
   normalizeSource,
   objectSourceCandidates,
   pinRefFor,
   retainPinInStore,
   selectComparison,
   verifyProjection,
   witnessRefFor,
} from '../dist/lib/mounts.js';
import { copyTree } from './helpers/copytree.ts';

// The managed store under `.leji/mounts/store/` is a bare repository at its own path.
// Git searches upward for a repository, so a store directory that is not one is
// answered for by the repository whose work tree it sits in, and so is a `.gitmodules`
// path that is empty, that is that repository itself, or that is a worktree of it.
// These tests build the usual layout, a context layer inside a git repository, and
// check that no mounts command fetches into, writes a ref into, or reads an object
// from that repository through either path. The host's `.git` is snapshotted byte for
// byte around each command that could write there.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..', '..');
const hostExample = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
const siblingExample = path.join(repoRoot, 'examples', 'multi-repo', 'product-context');

const WINDOWS = process.platform === 'win32';
const POSIX_ONLY = WINDOWS ? 'POSIX only: the stand-in and the links here are POSIX programs and links' : false;

const NAME = 'acme-product-context';
const SOURCE = 'https://github.com/acme/product-context';
const IDENTITY = normalizeSource(SOURCE)!;
const WITNESS = 'refs/heads/main';
const WITNESS_REF = witnessRefFor(IDENTITY, WITNESS);
const STORE_KEY = crypto.createHash('sha256').update(IDENTITY).digest('hex');

const NOT_INITIALIZED = 'the managed store could not be initialized';
const NO_SOURCE = 'no reachable object store holds the pin (declare a hint, or pass --fetch)';
const NOT_VERIFIED =
   'projection present but not verified: it does not match its pin, or verification prerequisites are unavailable';

const temps: string[] = [];

// Every fixture, the stand-in git and any verification staging land under a temporary
// root of this file's own, so the leftover check another test file runs at the same
// time never sees them.
const ownTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-store-tmp-')));
temps.push(ownTmp);
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = ownTmp;

// The SDK hands the process environment to every git it runs, and these variables
// change which repository git finds. They are removed for the whole file and restored
// after it; a test that needs one sets it for its own call.
const LOCATION_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES'];
const inherited = LOCATION_VARIABLES.map((name) => [name, process.env[name]] as const);
for (const name of LOCATION_VARIABLES) delete process.env[name];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
   for (const [name, value] of inherited) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
   }
});

/** The environment the fixtures' own git runs in: fixed identities, no system
 * configuration, and none of the variables a test sets for the SDK's call. */
const fixtureEnv: NodeJS.ProcessEnv = {
   ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_CONFIG_'))),
   GIT_CONFIG_NOSYSTEM: '1',
   GIT_AUTHOR_NAME: 'Leji Fixtures',
   GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
   GIT_COMMITTER_NAME: 'Leji Fixtures',
   GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
};

function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      env: fixtureEnv,
      encoding: 'utf8',
   }).trim();
}

/** The commit `ref` names in `repo`, or null when it names none. */
function resolves(repo: string, ref: string): string | null {
   const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: repo,
      env: fixtureEnv,
      encoding: 'utf8',
   });
   return r.status === 0 ? r.stdout.trim() : null;
}

function refsOf(repo: string): string[] {
   return git(repo, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean);
}

/** What git, run in the store, reports: its git directory and whether it is bare. */
function storeAnswer(store: string): { gitDir: string; bare: string } {
   return { gitDir: git(store, 'rev-parse', '--git-dir'), bare: git(store, 'rev-parse', '--is-bare-repository') };
}

/** Every directory and file under a git directory, each file by its bytes. */
function gitDirSnapshot(gitDir: string): string[] {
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

/** The mounted source: the multi-repo example's product layer, one commit on main. */
function sibling(): { dir: string; pin: string } {
   if (siblingRepo !== null) return siblingRepo;
   const dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-store-sib-'))), 'sibling');
   copyTree(siblingExample, dir);
   git(dir, 'init', '-q', '-b', 'main');
   git(dir, 'add', '-A');
   git(dir, 'commit', '-q', '-m', 'seed');
   siblingRepo = { dir, pin: git(dir, 'rev-parse', 'HEAD') };
   return siblingRepo;
}

const pinRef = (): string => pinRefFor(IDENTITY, sibling().pin);

function mountDecl(): MountDecl {
   return { name: NAME, source: SOURCE, pin: sibling().pin, trackingRef: WITNESS };
}

/** The declared source is a locator no test may reach, so git routes it to the
 * sibling; `extra` adds configuration the same way, after the route. */
function route(extra: [string, string][] = []): Record<string, string> {
   const pairs: [string, string][] = [[`url.${sibling().dir}.insteadOf`, SOURCE], ...extra];
   const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
   pairs.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
   });
   return env;
}

interface Layer {
   /** The fixture's own directory, beside the host. */
   dir: string;
   /** The host repository's top, or the layer outside any repository. */
   top: string;
   /** The context layer's root. */
   root: string;
   /** The managed store's directory under the root. */
   store: string;
}

/**
 * A context layer holding the multi-repo example's host, its mount pinned to the
 * sibling and no hint. `repo` is a layer at the top of a git repository of its own,
 * `below` one a directory below that top, and `plain` a layer outside any repository.
 */
function layer(kind: 'repo' | 'below' | 'plain'): Layer {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-store-')));
   const top = path.join(dir, 'host');
   const root = kind === 'below' ? path.join(top, 'layer') : top;
   copyTree(hostExample, root);
   const manifestPath = path.join(root, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.federation.mounts[0].pin = sibling().pin;
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   if (kind === 'plain') {
      const found = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: root, env: fixtureEnv });
      assert.notEqual(found.status, 0, 'git finds no repository from the layer: the temporary directory is in none');
   } else {
      git(top, 'init', '-q', '-b', 'main');
      // The host's .git is compared byte for byte, and automatic maintenance would write there on its own.
      git(top, 'config', 'maintenance.auto', 'false');
      git(top, 'add', '-A');
      git(top, 'commit', '-q', '-m', 'host');
   }
   return { dir, top, root, store: path.join(root, '.leji', 'mounts', 'store', STORE_KEY) };
}

/** A managed store built by plain git, as the parity harness builds one: the pin
 * retained by its ref and the witness published. */
function withBareStore(l: Layer): Layer {
   fs.mkdirSync(path.dirname(l.store), { recursive: true });
   git(l.dir, 'init', '--bare', '-q', l.store);
   git(l.store, 'fetch', '-q', sibling().dir, '+refs/heads/main:refs/leji-fixture/pin-objects');
   git(l.store, 'update-ref', pinRef(), sibling().pin);
   git(l.store, 'update-ref', '-d', 'refs/leji-fixture/pin-objects');
   git(l.store, 'fetch', '-q', sibling().dir, `+refs/heads/main:${WITNESS_REF}`);
   fs.rmSync(path.join(l.store, 'FETCH_HEAD'), { force: true });
   return l;
}

/** The host holding the pin in its own repository, as earlier releases wrote it, by
 * plain git: the sibling's objects under the witness ref, the pin's ref, and an empty
 * store directory. */
function withHostPins(l: Layer): Layer {
   git(l.top, 'fetch', '-q', sibling().dir, `+refs/heads/main:${WITNESS_REF}`);
   git(l.top, 'update-ref', pinRef(), sibling().pin);
   fs.rmSync(path.join(l.top, '.git', 'FETCH_HEAD'), { force: true });
   fs.mkdirSync(l.store, { recursive: true });
   return l;
}

/** `.gitmodules` at the layer's root with one entry for the source per path. */
function declareSubmodules(l: Layer, paths: string[]): void {
   const body = paths.map((p, i) => `[submodule "product-${i}"]\n\tpath = ${p}\n\turl = ${SOURCE}\n`).join('');
   fs.writeFileSync(path.join(l.root, '.gitmodules'), body);
}

/** An initialized submodule of the sibling at `rel`, added with plain git. The layer's
 * `.gitmodules` is written by the test afterwards, so its entries name the source. */
function addSubmodule(l: Layer, rel: string): string {
   git(l.top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sibling().dir, rel);
   return path.join(l.top, rel);
}

function hint(l: Layer, repo: string): void {
   fs.mkdirSync(path.join(l.root, '.leji'), { recursive: true });
   fs.writeFileSync(
      path.join(l.root, '.leji', 'mounts.local.json'),
      JSON.stringify({ mounts: { [NAME]: { repo } } }) + '\n',
   );
}

function manifestOf(root: string) {
   const { manifest } = loadManifest(root);
   assert.ok(manifest !== null, 'the fixture has a manifest');
   return manifest;
}

const hostGit = (l: Layer): string[] => gitDirSnapshot(path.join(l.top, '.git'));

function candidates(root: string) {
   return objectSourceCandidates(root, mountDecl(), IDENTITY);
}

function kinds(root: string): string[] {
   return candidates(root).candidates.map((c) => c.kind);
}

function pinReport(root: string) {
   const [status] = mountStatus(root, manifestOf(root));
   return status.pinReport;
}

function hydrated(root: string, fetch = false) {
   const [outcome] = hydrateMounts(root, manifestOf(root), { fetch }).outcomes;
   return { status: outcome.status, objectSource: outcome.objectSource, detail: outcome.detail };
}

// --- no host writes -----------------------------------------------------------------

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
         const [o] = hydrateMounts(root, manifestOf(root), { fetch: true }).outcomes;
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

for (const writer of WRITERS) {
   test(`mounts store: ${writer.name}, in a layer inside a git repository, leaves the host's .git unchanged`, () => {
      const g = layer('repo');
      const before = hostGit(g);
      const got = withEnv(route(), () => writer.run(g.root));
      assert.deepEqual(hostGit(g), before, "the host's .git is unchanged: no object, no ref and no FETCH_HEAD");
      assert.deepEqual(storeAnswer(g.store), { gitDir: '.', bare: 'true' }, 'the store is a bare repository');
      if (writer.retains) {
         assert.equal(resolves(g.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
         assert.equal(resolves(g.store, WITNESS_REF), sibling().pin, 'the witness resolves in the store');
      }
      const p = layer('plain');
      assert.deepEqual(
         got,
         withEnv(route(), () => writer.run(p.root)),
         'the result a layer outside any repository gives',
      );
   });
}

// --- no host reads ------------------------------------------------------------------

test('mounts store: with pins already in the host and an empty store directory, no reader takes the host for the store', () => {
   const l = withHostPins(layer('repo'));
   assert.deepEqual(candidates(l.root), { candidates: [], ambiguous: false }, 'no object source, the store none');
   assert.deepEqual(selectComparison(l.root, mountDecl(), WITNESS), { reason: 'mount-pin-unavailable' });
   const report = pinReport(l.root);
   assert.deepEqual([report.state, report.reason], ['unknown', 'mount-pin-unavailable']);
   assert.deepEqual(hydrated(l.root), { status: 'unavailable', objectSource: undefined, detail: NO_SOURCE });
});

test('mounts store: a cache entry hydrated through a hint that is gone is not verified against the host', () => {
   const l = withHostPins(layer('repo'));
   hint(l, sibling().dir);
   assert.equal(hydrated(l.root).objectSource, 'hint', 'the entry is hydrated through the hint');
   fs.rmSync(path.join(l.root, '.leji', 'mounts.local.json'));
   assert.equal(verifyProjection(l.root, mountDecl()), null, 'unverifiable: no object source holds the pin');
   const located = locateMount(l.root, manifestOf(l.root), NAME);
   assert.deepEqual([located.present, located.verified, located.detail], [true, false, NOT_VERIFIED]);
   const findings = federationEnforcement(l.root, manifestOf(l.root), 'available', null);
   assert.equal(findings.length, 1);
   assert.match(findings[0].message, /projection cannot be verified/);
   assert.equal(hydrated(l.root).status, 'cached', 'the entry stays published');
});

test('mounts store: a declared submodule that is not initialized is not an object source', () => {
   const g = layer('repo');
   git(g.top, 'fetch', '-q', sibling().dir, '+refs/heads/main:refs/remotes/sibling/main');
   fs.mkdirSync(path.join(g.root, 'vendor', 'product'), { recursive: true });
   declareSubmodules(g, ['vendor/product']);
   assert.deepEqual(candidates(g.root), { candidates: [], ambiguous: false }, 'the empty directory is not the host');
   const report = pinReport(g.root);
   assert.deepEqual([report.state, report.reason], ['unknown', 'mount-pin-unavailable']);
});

test('mounts store: a submodule path that is the host, at its top or above the layer, is not an object source', async (t) => {
   for (const [kind, declared] of [
      ['repo', '.'],
      ['below', '..'],
   ] as const) {
      await t.test(`path = ${declared}`, () => {
         const l = withHostPins(layer(kind));
         declareSubmodules(l, [declared]);
         assert.ok(!kinds(l.root).includes('submodule'), 'no submodule candidate');
         const report = pinReport(l.root);
         assert.deepEqual([report.state, report.reason], ['unknown', 'mount-pin-unavailable']);
         assert.equal(hydrated(l.root).status, 'unavailable');
      });
   }
});

test("mounts store: a linked worktree of the host, or a directory whose .git file names the host's, is not an object source", async (t) => {
   const cases: [string, (l: Layer) => void][] = [
      [
         'a linked worktree',
         (l) => git(l.top, 'worktree', 'add', '-q', '--detach', path.join(l.root, 'vendor', 'product')),
      ],
      [
         "a .git file naming the host's .git",
         (l) => {
            fs.mkdirSync(path.join(l.root, 'vendor', 'product'), { recursive: true });
            fs.writeFileSync(path.join(l.root, 'vendor', 'product', '.git'), `gitdir: ${path.join(l.top, '.git')}\n`);
         },
      ],
   ];
   for (const [name, place] of cases) {
      await t.test(name, () => {
         const l = withHostPins(layer('repo'));
         place(l);
         declareSubmodules(l, ['vendor/product']);
         assert.ok(!kinds(l.root).includes('submodule'), 'no submodule candidate');
         const report = pinReport(l.root);
         assert.deepEqual([report.state, report.reason], ['unknown', 'mount-pin-unavailable']);
         assert.equal(hydrated(l.root).status, 'unavailable');
      });
   }
});

test('mounts store: the host and its worktree are refused however the root is spelled, and an initialized submodule beside them counts', async (t) => {
   const l = withHostPins(layer('repo'));
   const sub = addSubmodule(l, 'vendor/sub');
   git(l.top, 'worktree', 'add', '-q', '--detach', path.join(l.root, 'vendor', 'wt'));
   declareSubmodules(l, ['.', 'vendor/wt', 'vendor/sub']);
   const real = (p: string): string => fs.realpathSync.native(p);
   const check = (root: string): void => {
      const found = candidates(root);
      assert.equal(found.ambiguous, false, 'one submodule path passes');
      assert.deepEqual(
         found.candidates.filter((c) => c.kind === 'submodule').map((c) => real(c.repo)),
         [real(sub)],
         'the initialized submodule is the one submodule candidate',
      );
      for (const c of found.candidates) {
         assert.notEqual(real(c.repo), real(l.top), 'the host is no candidate');
         assert.notEqual(real(c.repo), real(path.join(l.root, 'vendor', 'wt')), 'its worktree is no candidate');
      }
   };
   await t.test('the root as created', () => check(l.root));
   await t.test('the root through a symbolic link', { skip: POSIX_ONLY }, () => {
      const link = path.join(l.dir, 'via-link');
      fs.symlinkSync(l.top, link);
      check(link);
   });
   const folded = path.join(l.dir, 'HOST');
   const folds = fs.existsSync(folded) && fs.statSync(folded).ino === fs.statSync(l.top).ino;
   await t.test(
      'the root in another letter case',
      { skip: folds ? false : 'the temporary directory is on a filesystem that does not fold letter case' },
      () => check(folded),
   );
});

test('mounts store: a submodule path counts under an inherited GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR, as with none set', async (t) => {
   const cells: [string, () => Layer, (l: Layer) => Record<string, string>][] = [
      ['GIT_DIR naming the host', () => withHostPins(layer('repo')), (l) => ({ GIT_DIR: path.join(l.top, '.git') })],
      ['GIT_WORK_TREE=.', () => layer('repo'), () => ({ GIT_WORK_TREE: '.' })],
      [
         'GIT_COMMON_DIR naming the host',
         () => withHostPins(layer('repo')),
         (l) => ({ GIT_COMMON_DIR: path.join(l.top, '.git') }),
      ],
   ];
   for (const [name, make, vars] of cells) {
      await t.test(`${name}, an initialized submodule declared`, () => {
         const l = make();
         addSubmodule(l, 'vendor/sub');
         declareSubmodules(l, ['vendor/sub']);
         assert.ok(kinds(l.root).includes('submodule'), 'with no variable set, the submodule counts');
         assert.ok(withEnv(vars(l), () => kinds(l.root)).includes('submodule'), 'a submodule candidate');
      });
   }
   await t.test('a relative GIT_DIR that names the host from the declared path alone', () => {
      const l = withHostPins(layer('repo'));
      fs.mkdirSync(path.join(l.root, 'vendor', 'empty'), { recursive: true });
      declareSubmodules(l, ['vendor/empty']);
      withEnv({ GIT_DIR: '../../.git' }, () => {
         assert.ok(!kinds(l.root).includes('submodule'), 'no submodule candidate');
         const report = pinReport(l.root);
         assert.deepEqual([report.state, report.reason], ['unknown', 'mount-pin-unavailable']);
      });
   });
});

test('mounts store: under an inherited GIT_CEILING_DIRECTORIES, a worktree of the host is no object source for a layer git finds in no repository', () => {
   const l = withHostPins(layer('below'));
   git(l.top, 'worktree', 'add', '-q', '--detach', path.join(l.root, 'vendor', 'product'));
   declareSubmodules(l, ['vendor/product']);
   assert.ok(
      !withEnv({ GIT_CEILING_DIRECTORIES: l.top }, () => kinds(l.root)).includes('submodule'),
      'no submodule candidate',
   );
});

/** Where the real git is, found before any test puts a stand-in in front of it. */
function realGit(): string {
   for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      const candidate = path.join(dir, 'git');
      try {
         fs.accessSync(candidate, fs.constants.X_OK);
         if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
         // not this directory
      }
   }
   throw new Error('no git on PATH');
}

test(
   'mounts store: no submodule path counts on a git that cannot print an absolute common directory',
   { skip: POSIX_ONLY },
   () => {
      const g = layer('repo');
      addSubmodule(g, 'vendor/sub');
      declareSubmodules(g, ['vendor/sub']);
      // A git before 2.31 does not know `--path-format`, prints the option back and exits 0.
      // The stand-in gives the real git an option it does not know in its place.
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-store-git-'));
      const program = path.join(bin, 'git');
      fs.writeFileSync(
         program,
         [
            '#!/bin/sh',
            'for arg do',
            '  shift',
            '  if [ "$arg" = "--path-format=absolute" ]; then set -- "$@" "--path-formatx=absolute"; else set -- "$@" "$arg"; fi',
            'done',
            `exec '${realGit()}' "$@"`,
            '',
         ].join('\n'),
      );
      fs.chmodSync(program, 0o755);
      assert.ok(kinds(g.root).includes('submodule'), 'on this git, the submodule counts');
      const viaStandIn = withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` }, () => kinds(g.root));
      assert.ok(!viaStandIn.includes('submodule'), 'no submodule candidate');
   },
);

// --- pins already in a host ---------------------------------------------------------

test('mounts store: pins already in the host are not read until --fetch builds the store, and the fetch leaves the host as it was', () => {
   const l = withHostPins(layer('repo'));
   const before = hostGit(l);
   const report = pinReport(l.root);
   assert.deepEqual([report.state, report.reason], ['unknown', 'mount-pin-unavailable']);
   assert.deepEqual(hydrated(l.root), { status: 'unavailable', objectSource: undefined, detail: NO_SOURCE });
   const offline = updatePinRun(l.root, manifestOf(l.root), { name: NAME });
   assert.deepEqual([offline.action, offline.reason], ['refused', 'mount-pin-unavailable']);
   assert.deepEqual(
      withEnv(route(), () => hydrated(l.root, true)),
      { status: 'hydrated', objectSource: 'store', detail: undefined },
      '--fetch builds the store and hydrates from it',
   );
   assert.deepEqual(storeAnswer(l.store), { gitDir: '.', bare: 'true' });
   assert.equal(resolves(l.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
   assert.equal(resolves(l.store, WITNESS_REF), sibling().pin, 'the witness resolves in the store');
   assert.deepEqual(hostGit(l), before, "the host's .git is unchanged");
   const after = pinReport(l.root);
   assert.deepEqual(
      [after.state, after.comparisonRepository, after.witnessProvenance],
      ['up-to-date', 'managed-store', 'managed'],
   );
});

// --- unchanged ----------------------------------------------------------------------

/** Every writer and reader on a layer, from the store it ends with. */
function writersAndReaders(l: Layer): void {
   const pin = withEnv(route(), () => updatePinRun(l.root, manifestOf(l.root), { name: NAME, fetch: true }));
   assert.deepEqual(
      [pin.action, pin.pinReport?.state, pin.pinReport?.comparisonRepository, pin.pinReport?.witnessProvenance],
      ['unchanged', 'up-to-date', 'managed-store', 'managed'],
   );
   assert.deepEqual(storeAnswer(l.store), { gitDir: '.', bare: 'true' }, 'the store is a bare repository');
   assert.deepEqual(
      withEnv(route(), () => hydrated(l.root, true)),
      {
         status: 'hydrated',
         objectSource: 'store',
         detail: undefined,
      },
   );
   const reach = withEnv(route(), () =>
      conformanceReport(l.root, { federation: true }).items.find((i) => i.id === 'pin-reachable'),
   );
   assert.equal(reach?.status, 'pass');
   const report = pinReport(l.root);
   assert.deepEqual(
      [report.state, report.comparisonRepository, report.witnessProvenance],
      ['up-to-date', 'managed-store', 'managed'],
   );
   assert.deepEqual(kinds(l.root), ['store']);
}

test('mounts store: a layer outside any git repository fetches into a bare store at its own path', () => {
   writersAndReaders(layer('plain'));
});

test('mounts store: a layer inside a git repository with a bare store uses that store and leaves the host as it was', () => {
   const s = withBareStore(layer('repo'));
   const before = hostGit(s);
   writersAndReaders(s);
   assert.deepEqual(hostGit(s), before, "the host's .git is unchanged");
});

test('mounts store: an initialized submodule, a clone below a layer outside any repository, and a hint inside a checkout still count', async (t) => {
   await t.test('an initialized submodule', () => {
      const g = layer('repo');
      addSubmodule(g, 'vendor/sub');
      declareSubmodules(g, ['vendor/sub']);
      assert.deepEqual(kinds(g.root), ['submodule']);
   });
   await t.test('a clone below a layer outside any repository', () => {
      const p = layer('plain');
      git(p.dir, 'clone', '-q', sibling().dir, path.join(p.root, 'vendor', 'product'));
      declareSubmodules(p, ['vendor/product']);
      assert.deepEqual(kinds(p.root), ['submodule']);
   });
   await t.test("a hint naming a directory inside the sibling's checkout", () => {
      const g = layer('repo');
      hint(g, path.join(sibling().dir, 'context'));
      assert.deepEqual(kinds(g.root), ['hint']);
   });
});

test('mounts store: under a GIT_DIR of ., --fetch uses the bare store and the host is not written', () => {
   const s = withBareStore(layer('repo'));
   const refs = refsOf(s.store);
   const before = hostGit(s);
   const retained = withEnv({ ...route(), GIT_DIR: '.' }, () =>
      retainPinInStore(s.root, mountDecl(), IDENTITY, sibling().pin),
   );
   assert.deepEqual(retained, { repo: s.store });
   assert.deepEqual(refsOf(s.store), refs, "the store's refs are as they were");
   assert.deepEqual(hostGit(s), before, "the host's .git is unchanged");
});

// --- the moved behaviours beyond the rows -------------------------------------------

function retain(l: Layer, vars: Record<string, string> = {}) {
   return withEnv({ ...route(), ...vars }, () => retainPinInStore(l.root, mountDecl(), IDENTITY, sibling().pin));
}

function reachability(l: Layer, vars: Record<string, string> = {}) {
   const r = withEnv({ ...route(), ...vars }, () => checkPinReachability(l.root, mountDecl()));
   return { state: r.state, detail: r.detail };
}

test("mounts store: --fetch stops at a store directory holding a HEAD file that is not git's, and the host is not written", () => {
   const g = layer('repo');
   fs.mkdirSync(g.store, { recursive: true });
   fs.writeFileSync(path.join(g.store, 'HEAD'), 'not a ref\n');
   const before = hostGit(g);
   assert.deepEqual(retain(g), { repo: null, error: NOT_INITIALIZED });
   assert.deepEqual(hostGit(g), before, "the host's .git is unchanged");
});

test('mounts store: --fetch uses the store under a GIT_DIR naming the store itself', () => {
   const s = withBareStore(layer('repo'));
   const refs = refsOf(s.store);
   const vars = { GIT_DIR: s.store };
   assert.deepEqual(retain(s, vars), { repo: s.store });
   assert.equal(reachability(s, vars).state, 'reachable');
   assert.deepEqual(refsOf(s.store), refs, "the store's refs are as they were");
});

test('mounts store: --fetch uses the store under a GIT_DIR of " . " naming a repository inside the store', () => {
   const s = withBareStore(layer('repo'));
   const child = path.join(s.store, ' . ');
   git(s.dir, 'init', '--bare', '-q', child);
   const refs = refsOf(s.store);
   const before = hostGit(s);
   assert.deepEqual(retain(s, { GIT_DIR: ' . ' }), { repo: s.store });
   assert.deepEqual(refsOf(s.store), refs, "the store's refs are as they were");
   assert.deepEqual(refsOf(child), [], 'the repository inside the store holds no ref');
   assert.deepEqual(hostGit(s), before, "the host's .git is unchanged");
});

test('mounts store: under safe.bareRepository=explicit in the environment, --fetch uses the bare store and leaves the host as it was', () => {
   const s = withBareStore(layer('repo'));
   const before = hostGit(s);
   const r = withEnv(route([['safe.bareRepository', 'explicit']]), () =>
      retainPinInStore(s.root, mountDecl(), IDENTITY, sibling().pin),
   );
   assert.deepEqual(r, { repo: s.store });
   assert.equal(resolves(s.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
   assert.deepEqual(hostGit(s), before, "the host's .git is unchanged");
});

test('mounts store: a store directory the host tracks is refused before any init, and its hook never runs', () => {
   const g = layer('repo');
   const marker = path.join(g.dir, 'hook-ran');
   fs.mkdirSync(path.join(g.store, 'hooks'), { recursive: true });
   fs.writeFileSync(path.join(g.store, 'config'), '[core]\n\tbare = true\n');
   const hook = path.join(g.store, 'hooks', 'reference-transaction');
   fs.writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\n`);
   fs.chmodSync(hook, 0o755);
   git(g.top, 'add', '-f', '.leji/mounts');
   git(g.top, 'commit', '-q', '-m', 'a store directory, committed');
   const before = hostGit(g);
   assert.deepEqual(retain(g), { repo: null, error: NOT_INITIALIZED });
   assert.deepEqual(reachability(g), { state: 'unknown', detail: NOT_INITIALIZED });
   assert.ok(!fs.existsSync(path.join(g.store, 'HEAD')), 'the store directory was not initialized');
   assert.ok(!fs.existsSync(marker), 'the hook did not run');
   assert.deepEqual(hostGit(g), before, "the host's .git is unchanged");
});

test('mounts store: a store directory holding an unrelated file, untracked, is initialized beside it', () => {
   const g = layer('repo');
   fs.mkdirSync(g.store, { recursive: true });
   fs.writeFileSync(path.join(g.store, 'notes.txt'), 'kept\n');
   const before = hostGit(g);
   assert.deepEqual(retain(g), { repo: g.store });
   assert.deepEqual(storeAnswer(g.store), { gitDir: '.', bare: 'true' });
   assert.equal(resolves(g.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
   assert.equal(fs.readFileSync(path.join(g.store, 'notes.txt'), 'utf8'), 'kept\n', 'the file is kept');
   assert.deepEqual(hostGit(g), before, "the host's .git is unchanged");
});

test('mounts store: a store whose HEAD is gone is no store until --fetch repairs it, keeping its refs', () => {
   const s = withBareStore(layer('repo'));
   const refs = refsOf(s.store);
   fs.rmSync(path.join(s.store, 'HEAD'));
   const before = hostGit(s);
   assert.ok(!kinds(s.root).includes('store'), 'no store candidate');
   assert.deepEqual(retain(s), { repo: s.store });
   assert.equal(storeAnswer(s.store).gitDir, '.', 'the store is repaired');
   assert.deepEqual(refsOf(s.store), refs, 'and holds its earlier refs');
   assert.ok(kinds(s.root).includes('store'), 'a store candidate');
   assert.deepEqual(hostGit(s), before, "the host's .git is unchanged");
});

test('mounts store: a non-bare repository at the store path is not the store', () => {
   const p = layer('plain');
   fs.mkdirSync(path.dirname(p.store), { recursive: true });
   git(p.dir, 'clone', '-q', sibling().dir, p.store);
   assert.ok(!kinds(p.root).includes('store'), 'no store candidate');
   assert.deepEqual(retain(p), { repo: null, error: NOT_INITIALIZED });
});

test('mounts store: of two submodule paths for the source, the one that is its own repository is used', () => {
   const g = layer('repo');
   addSubmodule(g, 'vendor/sub');
   fs.mkdirSync(path.join(g.root, 'vendor', 'empty'), { recursive: true });
   declareSubmodules(g, ['vendor/sub', 'vendor/empty']);
   const found = candidates(g.root);
   assert.equal(found.ambiguous, false, 'not ambiguous');
   assert.deepEqual(
      found.candidates.map((c) => c.kind),
      ['submodule'],
   );
});
