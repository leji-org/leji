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
   selfProjection,
   verifyProjection,
   witnessRefFor,
} from '../dist/lib/mounts.js';
import { copyTree } from './helpers/copytree.ts';

// Git's `safe.bareRepository=explicit` makes git refuse a bare repository it finds by
// searching from a directory. The managed store under `.leji/mounts/store/` is a bare
// repository, and every mounts command reaches it with `git -C <store>`, which is such a
// search. The tool lifts that policy on its own commands on the store, and on no other
// command, once git has said, without opening any repository, that the store's directory
// is itself a git directory. These tests give git the setting through its global
// configuration, compare each outcome with the one git's default gives, and read git's
// own event trace to see which processes carried the lift.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..', '..');
const hostExample = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
const siblingExample = path.join(repoRoot, 'examples', 'multi-repo', 'product-context');

const NAME = 'acme-product-context';
const SOURCE = 'https://github.com/acme/product-context';
const IDENTITY = normalizeSource(SOURCE)!;
const WITNESS = 'refs/heads/main';
const WITNESS_REF = witnessRefFor(IDENTITY, WITNESS);
const STORE_KEY = crypto.createHash('sha256').update(IDENTITY).digest('hex');
const LIFT = 'safe.bareRepository=all';

const NOT_INITIALIZED = 'the managed store could not be initialized';

const temps: string[] = [];

// Every fixture, the configuration files, every trace and any verification staging land
// under a temporary root of this file's own, so the leftover check another test file
// runs at the same time never sees them.
const ownTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-mounts-bare-policy-tmp-')));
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

// Git reads the setting from its global configuration, as a user who chose it has it.
// The other file is empty, so a run under git's default reads nothing of the machine's.
const SETTING_FILE = path.join(ownTmp, 'bare-repository-explicit.gitconfig');
fs.writeFileSync(SETTING_FILE, '[safe]\n\tbareRepository = explicit\n');
const SETTING_BYTES = fs.readFileSync(SETTING_FILE);
const EMPTY_FILE = path.join(ownTmp, 'empty.gitconfig');
fs.writeFileSync(EMPTY_FILE, '');

/** The environment the fixtures' own git runs in: fixed identities, no system
 * configuration, the empty global file, and none of the variables a test sets for the
 * SDK's call. */
const fixtureEnv: NodeJS.ProcessEnv = {
   ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_CONFIG_') && !name.startsWith('GIT_TRACE2')),
   ),
   GIT_CONFIG_NOSYSTEM: '1',
   GIT_CONFIG_GLOBAL: EMPTY_FILE,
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

/** What git, run in the store under its default, reports: its git directory and whether
 * it is bare. */
function storeAnswer(store: string): { gitDir: string; bare: string } {
   return { gitDir: git(store, 'rev-parse', '--git-dir'), bare: git(store, 'rev-parse', '--is-bare-repository') };
}

/** Every directory and file under `dir`, each file by its bytes, leaving out the entry
 * `skip` at the top. */
function snapshot(dir: string, skip?: string): string[] {
   const out: string[] = [];
   const walk = (abs: string, rel: string): void => {
      for (const name of fs.readdirSync(abs).sort()) {
         if (rel === '' && name === skip) continue;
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
   walk(dir, '');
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

// --- the canary -----------------------------------------------------------------------

/** Plain git on a bare repository it finds by searching, under each global file, and
 * under git's default with its test switch that makes every repository look owned by
 * another user. */
const canary = (() => {
   const bare = path.join(ownTmp, 'canary.git');
   git(ownTmp, 'init', '--bare', '-q', bare);
   const ask = (vars: Record<string, string>) =>
      spawnSync('git', ['-C', bare, 'rev-parse', '--git-dir'], { env: { ...fixtureEnv, ...vars }, encoding: 'utf8' });
   return {
      setting: ask({ GIT_CONFIG_GLOBAL: SETTING_FILE }),
      default: ask({ GIT_CONFIG_GLOBAL: EMPTY_FILE }),
      otherOwner: ask({ GIT_CONFIG_GLOBAL: EMPTY_FILE, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }),
   };
})();
const SKIP =
   canary.setting.status === 0 ? 'the installed git does not know safe.bareRepository, which git 2.38 added' : false;
const OWNER_SKIP =
   SKIP || (canary.otherOwner.status === 0 ? 'git ignores its test switch for another owner here' : false);

test(
   'mounts store under safe.bareRepository: the canary: git refuses a bare repository it finds by searching under the setting, and not under its default',
   {
      skip: SKIP,
   },
   () => {
      assert.notEqual(canary.setting.status, 0, 'refused under the setting');
      assert.match(canary.setting.stderr, /safe\.bareRepository/);
      assert.equal(canary.default.status, 0, 'used under the default');
      assert.equal(canary.default.stdout, '.\n');
   },
);

// --- the fixtures ---------------------------------------------------------------------

let siblingRepo: { dir: string; pin: string } | null = null;

/** The mounted source: the multi-repo example's product context layer, one commit on main. */
function sibling(): { dir: string; pin: string } {
   if (siblingRepo !== null) return siblingRepo;
   const dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(ownTmp, 'sib-'))), 'sibling');
   copyTree(siblingExample, dir);
   git(dir, 'init', '-q', '-b', 'main');
   git(dir, 'add', '-A');
   git(dir, 'commit', '-q', '-m', 'seed');
   siblingRepo = { dir, pin: git(dir, 'rev-parse', 'HEAD') };
   return siblingRepo;
}

let laterRepo: { dir: string; first: string; second: string } | null = null;

/** A source with the same context layer at two commits on main, so a pin at the first has
 * somewhere to move. It serves a commit by its id although no ref names it, which a
 * fetch of that pin by its id needs. */
function laterSibling(): { dir: string; first: string; second: string } {
   if (laterRepo !== null) return laterRepo;
   const dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(ownTmp, 'sib2-'))), 'sibling');
   copyTree(siblingExample, dir);
   git(dir, 'init', '-q', '-b', 'main');
   git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
   git(dir, 'add', '-A');
   git(dir, 'commit', '-q', '-m', 'seed');
   const first = git(dir, 'rev-parse', 'HEAD');
   fs.writeFileSync(path.join(dir, 'later.md'), '# later\n');
   git(dir, 'add', '-A');
   git(dir, 'commit', '-q', '-m', 'later');
   laterRepo = { dir, first, second: git(dir, 'rev-parse', 'HEAD') };
   return laterRepo;
}

const pinRef = (): string => pinRefFor(IDENTITY, sibling().pin);

function mountDecl(): MountDecl {
   return { name: NAME, source: SOURCE, pin: sibling().pin, trackingRef: WITNESS };
}

/** The declared source is a locator no test may reach, so git routes it to a sibling. */
function route(siblingDir: string = sibling().dir): Record<string, string> {
   return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${siblingDir}.insteadOf`, GIT_CONFIG_VALUE_0: SOURCE };
}

/** Run `fn` with git's global configuration the setting's file or the empty one, the
 * source routed, and `vars` on top. */
function under<T>(
   setting: boolean,
   fn: () => T,
   vars: Record<string, string | undefined> = {},
   siblingDir?: string,
): T {
   return withEnv(
      {
         GIT_CONFIG_NOSYSTEM: '1',
         GIT_CONFIG_GLOBAL: setting ? SETTING_FILE : EMPTY_FILE,
         ...route(siblingDir),
         ...vars,
      },
      fn,
   );
}

interface Layer {
   /** The fixture's own directory, beside the host. */
   dir: string;
   /** The host repository's top, or the context layer outside any repository. */
   top: string;
   /** The context layer's root. */
   root: string;
   /** The managed store's directory under the root. */
   store: string;
}

function writeLayer(root: string, pin: string): void {
   copyTree(hostExample, root);
   const manifestPath = path.join(root, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.federation.mounts[0].pin = pin;
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

function commitHost(top: string, message: string): void {
   git(top, 'add', '-A');
   git(top, 'commit', '-q', '-m', message);
}

/**
 * A context layer holding the multi-repo example's host, its mount pinned to `pin` and
 * no hint. `repo` is a context layer at the top of a git repository of its own, `plain`
 * one outside any repository.
 */
function layer(kind: 'repo' | 'plain', pin: string = sibling().pin): Layer {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(ownTmp, 'layer-')));
   const top = path.join(dir, 'host');
   writeLayer(top, pin);
   if (kind === 'plain') {
      const found = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: top, env: fixtureEnv });
      assert.notEqual(found.status, 0, 'git finds no repository from the context layer');
   } else {
      git(top, 'init', '-q', '-b', 'main');
      // The host's .git is compared byte for byte, and automatic maintenance would write there on its own.
      git(top, 'config', 'maintenance.auto', 'false');
      commitHost(top, 'host');
   }
   return { dir, top, root: top, store: path.join(top, '.leji', 'mounts', 'store', STORE_KEY) };
}

/** Writes an executable `reference-transaction` script into `repo` that appends a line
 * to `marker`. A test that writes one asserts afterwards that `marker` is absent. */
function hookTo(repo: string, marker: string): void {
   fs.mkdirSync(path.join(repo, 'hooks'), { recursive: true });
   const hook = path.join(repo, 'hooks', 'reference-transaction');
   fs.writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\n`);
   fs.chmodSync(hook, 0o755);
}

/**
 * A host with a bare repository `embedded` inside its work tree, the case git's policy
 * exists for, holding a script that appends to a marker file, and the context layer at
 * `embedded/layer`. Under the setting git refuses the context layer root's own lookup,
 * because the search from it ends at that bare repository.
 */
function embeddedLayer(): Layer & { embedded: string; marker: string } {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(ownTmp, 'embedded-')));
   const top = path.join(dir, 'host');
   fs.mkdirSync(top);
   git(top, 'init', '-q', '-b', 'main');
   git(top, 'config', 'maintenance.auto', 'false');
   const embedded = path.join(top, 'embedded');
   git(top, 'init', '--bare', '-q', embedded);
   const marker = path.join(dir, 'embedded-marker');
   hookTo(embedded, marker);
   const root = path.join(embedded, 'layer');
   writeLayer(root, sibling().pin);
   commitHost(top, 'host');
   return { dir, top, root, store: path.join(root, '.leji', 'mounts', 'store', STORE_KEY), embedded, marker };
}

/** A managed store built by plain git, as a writer leaves one: the pin retained by its
 * ref and the witness published. */
function withBareStore<L extends Layer>(l: L): L {
   fs.mkdirSync(path.dirname(l.store), { recursive: true });
   git(l.dir, 'init', '--bare', '-q', l.store);
   git(l.store, 'fetch', '-q', sibling().dir, '+refs/heads/main:refs/leji-fixture/pin-objects');
   git(l.store, 'update-ref', pinRef(), sibling().pin);
   git(l.store, 'update-ref', '-d', 'refs/leji-fixture/pin-objects');
   git(l.store, 'fetch', '-q', sibling().dir, `+refs/heads/main:${WITNESS_REF}`);
   fs.rmSync(path.join(l.store, 'FETCH_HEAD'), { force: true });
   return l;
}

/** A store directory under the context layer, holding a bare repository's configuration
 * and a script that appends to a marker file. Returns the marker file's path. */
function withStoreDirectory(l: Layer): string {
   const marker = path.join(l.dir, 'store-marker');
   fs.mkdirSync(l.store, { recursive: true });
   fs.writeFileSync(path.join(l.store, 'config'), '[core]\n\tbare = true\n');
   hookTo(l.store, marker);
   git(l.top, 'add', '-f', path.relative(l.top, path.join(l.root, '.leji', 'mounts')));
   git(l.top, 'commit', '-q', '-m', 'a store directory');
   return marker;
}

/** `.gitmodules` at the context layer's root with one entry for the source per path. */
function declareSubmodules(l: Layer, paths: string[]): void {
   const body = paths.map((p, i) => `[submodule "product-${i}"]\n\tpath = ${p}\n\turl = ${SOURCE}\n`).join('');
   fs.writeFileSync(path.join(l.root, '.gitmodules'), body);
}

/** An initialized submodule of the sibling at `rel`, added with plain git. */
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

const hostGit = (l: Layer): string[] => snapshot(path.join(l.top, '.git'));
const hasHost = (l: Layer): boolean => fs.existsSync(path.join(l.top, '.git'));

function kinds(root: string): string[] {
   return objectSourceCandidates(root, mountDecl(), IDENTITY).candidates.map((c) => c.kind);
}

// --- git's event trace ----------------------------------------------------------------

interface GitProcess {
   argv: string[];
   /** Started by git itself, not by the SDK: git gives a child a session id under its
    * parent's. */
   child: boolean;
}

let traces = 0;

/** Run `fn` with git writing its event trace to a file of its own, and read back every
 * git process the run started, with its whole argument list. Every traced call runs under
 * the setting's file, and git reads the trace target from that global configuration for
 * these commands, since the trace variable does not reach them. */
function traced<T>(fn: () => T): { result: T; procs: GitProcess[] } {
   const file = path.join(ownTmp, `trace-${++traces}.json`);
   const target = file.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
   const written = Buffer.concat([SETTING_BYTES, Buffer.from(`[trace2]\n\teventTarget = "${target}"\n`)]);
   fs.writeFileSync(SETTING_FILE, written);
   let result: T;
   try {
      result = fn();
      assert.deepEqual(fs.readFileSync(SETTING_FILE), written, 'the run leaves the configuration file as it was given');
   } finally {
      fs.writeFileSync(SETTING_FILE, SETTING_BYTES);
   }
   const procs = fs.existsSync(file)
      ? fs
           .readFileSync(file, 'utf8')
           .split('\n')
           .filter((line) => line !== '')
           .map((line) => JSON.parse(line) as { event: string; sid: string; argv?: string[] })
           .filter((e) => e.event === 'start')
           .map((e) => ({ argv: e.argv ?? [], child: e.sid.includes('/') }))
      : [];
   return { result, procs };
}

function real(p: string): string {
   try {
      return fs.realpathSync.native(p);
   } catch {
      return path.resolve(p);
   }
}

/** The directory a process's `-C` names, resolved from the context layer's root, or
 * null for a process without one. */
function operandOf(p: GitProcess, root: string): string | null {
   const i = p.argv.indexOf('-C');
   return i < 0 ? null : real(path.resolve(root, p.argv[i + 1]));
}

/** The pair directly after the operand. */
function lifted(p: GitProcess): boolean {
   const i = p.argv.indexOf('-C');
   return i >= 0 && p.argv[i + 2] === '-c' && p.argv[i + 3] === LIFT;
}

/** The question that opens no repository: `rev-parse --resolve-git-dir .`. */
function shapeQuestion(p: GitProcess): boolean {
   const i = p.argv.indexOf('-C');
   return i >= 0 && p.argv.slice(i + 2, i + 5).join(' ') === 'rev-parse --resolve-git-dir .';
}

/** The subcommand: the first word after git's own options. */
function subcommand(p: GitProcess): string | undefined {
   for (let i = 1; i < p.argv.length; i++) {
      if (p.argv[i] === '-c' || p.argv[i] === '-C') i++;
      else if (!p.argv[i].startsWith('-')) return p.argv[i];
   }
   return undefined;
}

/**
 * The rule the trace must keep: every process the SDK starts on the store carries the
 * lift directly after its operand, or is the question that opens no repository; no other
 * process carries the setting at all; and none is `git config`. Returns what it saw.
 */
function liftOnTheStoreAlone(procs: GitProcess[], root: string, store: string) {
   const storeReal = real(store);
   const seen = { onStore: 0, lifted: 0, shape: 0, operands: new Set<string>() };
   for (const p of procs) assert.notEqual(subcommand(p), 'config', `no process is git config: ${p.argv.join(' ')}`);
   for (const p of procs.filter((q) => !q.child)) {
      const operand = operandOf(p, root);
      if (operand !== null) seen.operands.add(operand);
      if (operand === storeReal) {
         seen.onStore++;
         if (shapeQuestion(p)) seen.shape++;
         else {
            assert.ok(lifted(p), `a process on the store carries the lift after its operand: ${p.argv.join(' ')}`);
            seen.lifted++;
         }
      } else {
         assert.ok(
            !p.argv.some((arg) => arg.includes('safe.bareRepository')),
            `a process on anything but the store keeps git's policy: ${p.argv.join(' ')}`,
         );
      }
   }
   return seen;
}

// --- it works under the setting -------------------------------------------------------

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

const LAYOUTS: [string, () => Layer][] = [
   ['a context layer inside a git repository', () => layer('repo')],
   ['a context layer outside any repository', () => layer('plain')],
   ['a context layer inside a git repository with a bare store', () => withBareStore(layer('repo'))],
];

for (const writer of WRITERS) {
   for (const [layout, make] of LAYOUTS) {
      test(
         `mounts store under safe.bareRepository: ${writer.name} fills the store in ${layout}, as under git's default`,
         {
            skip: SKIP,
         },
         () => {
            const l = make();
            const before = hasHost(l) ? hostGit(l) : null;
            const { result, procs } = traced(() => under(true, () => writer.run(l.root)));
            const twin = make();
            assert.deepEqual(
               result,
               under(false, () => writer.run(twin.root)),
               "the result the same fixture gives under git's default",
            );
            assert.deepEqual(storeAnswer(l.store), { gitDir: '.', bare: 'true' }, 'the store is a bare repository');
            if (writer.retains) {
               assert.equal(resolves(l.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
               assert.equal(resolves(l.store, WITNESS_REF), sibling().pin, 'the witness resolves in the store');
            }
            if (before !== null) assert.deepEqual(hostGit(l), before, "the host's .git is unchanged");
            assert.ok(liftOnTheStoreAlone(procs, l.root, l.store).lifted > 0, "the store's commands ran with the lift");
         },
      );
   }
}

/** Every reader, in the order a user runs them, as values that name no path. */
function readers(root: string) {
   const manifest = manifestOf(root);
   const selection = selectComparison(root, mountDecl(), WITNESS);
   const [status] = mountStatus(root, manifest);
   const [hydrated] = hydrateMounts(root, manifest).outcomes;
   const located = locateMount(root, manifest, NAME);
   const offline = updatePinRun(root, manifest, { name: NAME });
   return {
      candidates: kinds(root),
      selection:
         'reason' in selection
            ? selection.reason
            : [selection.comparisonRepository, selection.witnessProvenance, selection.tipOid],
      status: [status.pinReport.state, status.pinReport.comparisonRepository, status.pinReport.witnessProvenance],
      hydrate: { status: hydrated.status, objectSource: hydrated.objectSource },
      verify: verifyProjection(root, mountDecl()),
      locate: { present: located.present, verified: located.verified },
      federation: federationEnforcement(root, manifest, 'available', null).map((f) => f.message),
      updatePin: { action: offline.action, reason: offline.reason },
   };
}

test(
   "mounts store under safe.bareRepository: every reader reads a store that is there, as under git's default",
   {
      skip: SKIP,
   },
   async (t) => {
      const s = withBareStore(layer('repo'));
      const { result: got, procs } = traced(() => under(true, () => readers(s.root)));
      const twin = withBareStore(layer('repo'));
      const byDefault = under(false, () => readers(twin.root));
      const expected: typeof got = {
         candidates: ['store'],
         selection: ['managed-store', 'managed', sibling().pin],
         status: ['up-to-date', 'managed-store', 'managed'],
         hydrate: { status: 'hydrated', objectSource: 'store' },
         verify: true,
         locate: { present: true, verified: true },
         federation: [],
         updatePin: { action: 'unchanged', reason: undefined },
      };
      const cells: [string, keyof typeof got][] = [
         ['objectSourceCandidates: a store candidate', 'candidates'],
         ['selectComparison: the managed store and its own witness', 'selection'],
         ['mountStatus: up to date', 'status'],
         ['hydrateMounts without --fetch: hydrated from the store', 'hydrate'],
         ['verifyProjection: verified', 'verify'],
         ['locateMount: present and verified', 'locate'],
         ['federationEnforcement: no finding', 'federation'],
         ['updatePinRun without --fetch: unchanged', 'updatePin'],
      ];
      for (const [name, key] of cells) {
         await t.test(name, () => {
            assert.deepEqual(got[key], expected[key]);
            assert.deepEqual(got[key], byDefault[key], "as under git's default");
         });
      }
      await t.test('the trace: the lift on the store alone', () => {
         assert.ok(liftOnTheStoreAlone(procs, s.root, s.store).lifted > 0);
      });
   },
);

// --- the protection holds elsewhere ---------------------------------------------------

test(
   "mounts store under safe.bareRepository: the lift is on the store's commands alone, beside a hint, a submodule and the host's own repository, and no configuration is changed",
   {
      skip: SKIP,
   },
   () => {
      const s = withBareStore(layer('repo'));
      const checkout = path.join(s.dir, 'hint');
      git(s.dir, 'clone', '-q', sibling().dir, checkout);
      hint(s, checkout);
      const sub = addSubmodule(s, 'vendor/sub');
      declareSubmodules(s, ['vendor/sub']);
      const { procs } = traced(() =>
         under(true, () => {
            for (const writer of WRITERS) writer.run(s.root);
            readers(s.root);
            selfProjection(s.root);
         }),
      );
      const seen = liftOnTheStoreAlone(procs, s.root, s.store);
      assert.ok(seen.lifted > 0, "the store's commands ran with the lift");
      for (const [what, dir] of [
         ['the hint', checkout],
         ['the submodule', sub],
         ["the host's own repository", s.root],
      ]) {
         assert.ok(seen.operands.has(real(dir)), `git ran on ${what}`);
      }
      assert.deepEqual(fs.readFileSync(SETTING_FILE), SETTING_BYTES, 'the configuration file is unchanged');
   },
);

test(
   "mounts store under safe.bareRepository: a hint naming a bare repository keeps git's policy",
   { skip: SKIP },
   () => {
      const g = layer('repo');
      const bareHint = path.join(g.dir, 'hint.git');
      git(g.dir, 'clone', '-q', '--bare', sibling().dir, bareHint);
      hint(g, bareHint);
      assert.deepEqual(
         under(true, () => kinds(g.root)),
         [],
         'under the setting git refuses the hint, so it is no candidate',
      );
      const report = under(true, () => mountStatus(g.root, manifestOf(g.root))[0].pinReport);
      assert.deepEqual([report.state, report.reason], ['unknown', 'mount-pin-unavailable']);
      assert.deepEqual(
         under(false, () => kinds(g.root)),
         ['hint'],
         "under git's default the hint is a candidate",
      );
   },
);

test(
   'mounts store under safe.bareRepository: no lifted search starts outside a git directory, inside an embedded bare repository',
   {
      skip: SKIP,
   },
   () => {
      const e = embeddedLayer();
      fs.mkdirSync(e.store, { recursive: true });
      const embeddedBefore = snapshot(e.embedded, 'layer');
      const read = traced(() => under(true, () => objectSourceCandidates(e.root, mountDecl(), IDENTITY)));
      assert.deepEqual(read.result, { candidates: [], ambiguous: false }, 'the empty store directory is no store');
      const onStore = read.procs.filter((p) => !p.child && operandOf(p, e.root) === real(e.store));
      assert.equal(onStore.length, 1, 'the reader starts one process on the store');
      assert.ok(!lifted(onStore[0]), 'and it does not lift the policy');
      const write = traced(() => under(true, () => retainPinInStore(e.root, mountDecl(), IDENTITY, sibling().pin)));
      assert.deepEqual(write.result, { repo: e.store }, 'the writer fills the store');
      assert.equal(resolves(e.store, pinRef()), sibling().pin, "the pin's ref resolves in the store");
      liftOnTheStoreAlone(write.procs, e.root, e.store);
      assert.deepEqual(snapshot(e.embedded, 'layer'), embeddedBefore, "the embedded repository's files are unchanged");
      assert.ok(!fs.existsSync(e.marker), "the embedded repository's marker file is absent");
   },
);

test(
   "mounts store under safe.bareRepository: git's ownership check stays, under the setting as under its default",
   {
      skip: OWNER_SKIP,
   },
   () => {
      const p = layer('plain');
      fs.mkdirSync(path.dirname(p.store), { recursive: true });
      git(p.dir, 'init', '--bare', '-q', p.store);
      git(p.store, 'fetch', '-q', sibling().dir, '+refs/heads/main:refs/leji-fixture/objects');
      fs.rmSync(path.join(p.store, 'FETCH_HEAD'), { force: true });
      const otherOwner = { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
      const run = (setting: boolean) =>
         under(
            setting,
            () => ({
               candidates: kinds(p.root),
               retained: retainPinInStore(p.root, mountDecl(), IDENTITY, sibling().pin),
            }),
            otherOwner,
         );
      const got = run(true);
      assert.deepEqual(got.candidates, [], 'no store candidate');
      assert.deepEqual(got.retained, { repo: null, error: NOT_INITIALIZED }, 'refused');
      assert.deepEqual(got, run(false), "as under git's default");
      assert.equal(resolves(p.store, pinRef()), null, "the store holds no pin's ref");
      assert.deepEqual(
         under(false, () => kinds(p.root)),
         ['store'],
         "under git's default, the same store owned by this user is used",
      );
   },
);

test(
   "mounts store under safe.bareRepository: a store directory holding a bare repository's configuration and a script: the writers give the initialization detail, the directory is not initialized, and no marker file is written",
   {
      skip: SKIP,
   },
   async (t) => {
      const cases: [string, () => { l: Layer; markers: string[] }][] = [
         [
            'a context layer inside a git repository',
            () => {
               const l = layer('repo');
               return { l, markers: [withStoreDirectory(l)] };
            },
         ],
         [
            'a context layer inside a bare repository embedded in the host',
            () => {
               const e = embeddedLayer();
               return { l: e, markers: [withStoreDirectory(e), e.marker] };
            },
         ],
      ];
      for (const [name, make] of cases) {
         await t.test(name, () => {
            const { l, markers } = make();
            assert.deepEqual(
               under(true, () => retainPinInStore(l.root, mountDecl(), IDENTITY, sibling().pin)),
               { repo: null, error: NOT_INITIALIZED },
            );
            const reach = under(true, () => checkPinReachability(l.root, mountDecl()));
            assert.deepEqual([reach.state, reach.detail], ['unknown', NOT_INITIALIZED]);
            assert.ok(!fs.existsSync(path.join(l.store, 'HEAD')), 'the store directory was not initialized');
            for (const marker of markers) assert.ok(!fs.existsSync(marker), 'the marker file is absent');
         });
      }
   },
);

test(
   "mounts store under safe.bareRepository: update-pin --fetch moves the pin forward through the store, as under git's default",
   {
      skip: SKIP,
   },
   () => {
      const later = laterSibling();
      const run = (root: string) => {
         const r = updatePinRun(root, manifestOf(root), { name: NAME, fetch: true });
         return { action: r.action, reason: r.reason, from: r.mount.from, to: r.mount.to, state: r.pinReport?.state };
      };
      const g = layer('repo', later.first);
      const { result, procs } = traced(() => under(true, () => run(g.root), {}, later.dir));
      const twin = layer('repo', later.first);
      assert.deepEqual(
         result,
         under(false, () => run(twin.root), {}, later.dir),
         "as under git's default",
      );
      assert.deepEqual([result.action, result.to], ['updated', later.second]);
      liftOnTheStoreAlone(procs, g.root, g.store);
      assert.ok(
         procs.some((p) => operandOf(p, g.root) === real(g.store) && subcommand(p) === 'merge-base' && lifted(p)),
         'the gate asked the store, with the lift',
      );
   },
);

test(
   "mounts store under safe.bareRepository: update-pin --fetch --to a commit the store holds moves the pin, as under git's default",
   {
      skip: SKIP,
   },
   () => {
      const later = laterSibling();
      const run = (root: string) => {
         const r = updatePinRun(root, manifestOf(root), { name: NAME, fetch: true, to: later.second });
         return { action: r.action, reason: r.reason, from: r.mount.from, to: r.mount.to, state: r.pinReport?.state };
      };
      const g = layer('repo', later.first);
      const { result, procs } = traced(() => under(true, () => run(g.root), {}, later.dir));
      const twin = layer('repo', later.first);
      assert.deepEqual(
         result,
         under(false, () => run(twin.root), {}, later.dir),
         "as under git's default",
      );
      assert.deepEqual([result.action, result.to], ['updated', later.second]);
      liftOnTheStoreAlone(procs, g.root, g.store);
      for (const word of ['cat-file', 'merge-base']) {
         assert.ok(
            procs.some((p) => operandOf(p, g.root) === real(g.store) && subcommand(p) === word && lifted(p)),
            `a ${word} ran on the store, with the lift`,
         );
      }
   },
);

// --- each store state gives what it gives under git's default -------------------------

const STATES: {
   name: string;
   make: () => Layer;
   vars?: (l: Layer) => Record<string, string>;
   repaired: boolean;
   /** The fetch fills the store it finds there. */
   fills?: true;
   /** The refs of a repository the state places inside the store, read after the run. */
   inner?: string;
}[] = [
   {
      name: 'an inherited GIT_DIR naming the store',
      make: () => withBareStore(layer('repo')),
      vars: (l) => ({ GIT_DIR: l.store }),
      repaired: false,
      fills: true,
   },
   {
      name: 'an inherited GIT_DIR of .',
      make: () => withBareStore(layer('repo')),
      vars: () => ({ GIT_DIR: '.' }),
      repaired: false,
      fills: true,
   },
   {
      name: 'an inherited GIT_DIR of " . " naming a repository inside the store',
      make: () => {
         const s = withBareStore(layer('repo'));
         git(s.dir, 'init', '--bare', '-q', path.join(s.store, ' . '));
         return s;
      },
      vars: () => ({ GIT_DIR: ' . ' }),
      repaired: false,
      fills: true,
      inner: ' . ',
   },
   {
      name: "a HEAD file that is not git's in the store's directory",
      make: () => {
         const g = layer('repo');
         fs.mkdirSync(g.store, { recursive: true });
         fs.writeFileSync(path.join(g.store, 'HEAD'), 'not a ref\n');
         return g;
      },
      repaired: false,
   },
   {
      name: 'a non-bare repository at the store path, outside any repository',
      make: () => {
         const p = layer('plain');
         fs.mkdirSync(path.dirname(p.store), { recursive: true });
         git(p.dir, 'clone', '-q', sibling().dir, p.store);
         return p;
      },
      repaired: false,
   },
   {
      name: 'a store whose HEAD was removed',
      make: () => {
         const s = withBareStore(layer('repo'));
         fs.rmSync(path.join(s.store, 'HEAD'));
         return s;
      },
      repaired: true,
   },
   {
      name: 'a .git repository inside the store',
      make: () => {
         const s = withBareStore(layer('repo'));
         git(s.dir, 'init', '--bare', '-q', path.join(s.store, '.git'));
         return s;
      },
      repaired: false,
   },
];

for (const state of STATES) {
   test(
      `mounts store under safe.bareRepository: ${state.name}: --fetch ${state.fills ? 'fills the store' : state.repaired ? 'repairs the store' : 'is refused'}, as under git's default`,
      {
         skip: SKIP,
      },
      () => {
         const run = (setting: boolean) => {
            const l = state.make();
            const seen = under(
               setting,
               () => {
                  const before = kinds(l.root);
                  const r = retainPinInStore(l.root, mountDecl(), IDENTITY, sibling().pin);
                  return {
                     before,
                     retained: { repo: r.repo === l.store ? 'the store' : r.repo, error: r.error },
                     after: kinds(l.root),
                  };
               },
               state.vars?.(l) ?? {},
            );
            return { ...seen, inner: state.inner === undefined ? null : refsOf(path.join(l.store, state.inner)) };
         };
         const got = run(true);
         assert.deepEqual(got, run(false), "the results git's default gives");
         assert.deepEqual(
            got.retained,
            state.repaired || state.fills
               ? { repo: 'the store', error: undefined }
               : { repo: null, error: NOT_INITIALIZED },
         );
         if (state.inner !== undefined) {
            assert.deepEqual(got.inner, [], 'the repository inside the store holds no ref');
         }
      },
   );
}

test(
   'mounts store under safe.bareRepository: an inherited GIT_DIR of " . " naming a repository inside the store that holds the pin: the store is the candidate, as under git\'s default',
   {
      skip: SKIP,
   },
   () => {
      const s = withBareStore(layer('repo'));
      const child = path.join(s.store, ' . ');
      git(s.dir, 'init', '--bare', '-q', child);
      git(child, 'fetch', '-q', sibling().dir, '+refs/heads/main:refs/leji-fixture/pin-objects');
      assert.equal(resolves(child, sibling().pin), sibling().pin, 'the repository inside the store holds the pin');
      for (const setting of [true, false]) {
         assert.deepEqual(
            under(setting, () => objectSourceCandidates(s.root, mountDecl(), IDENTITY, false), { GIT_DIR: ' . ' }),
            { candidates: [{ repo: s.store, kind: 'store' }], ambiguous: false },
            setting ? 'the store candidate under the setting' : "the store candidate under git's default",
         );
      }
   },
);
