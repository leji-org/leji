import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as Module from 'node:module';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as mounts from '../dist/lib/mounts.js';
import { loadManifest, run, writeIndex } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';

/**
 * A store or cache under `.leji/mounts` that the repository tracks, or whose tracking
 * git cannot list, is never read, written or run in; and no hook runs on any git
 * command the mounts role starts, wherever the hook was put.
 *
 * Every fixture is a throwaway repository under the test's own temporary directory.
 * The declared source is rewritten to a local sibling through git's environment
 * configuration and the transport is limited to `file`, so nothing reaches a network.
 * A planted hook appends one line to a marker file beside the fixture.
 */

const require = createRequire(import.meta.url);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');
const siblingExample = path.join(repoRoot, 'examples', 'multi-repo', 'product-context');
const hostExample = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
const WINDOWS = process.platform === 'win32';

const MOUNT = 'acme-product-context';
const SOURCE = 'https://github.com/acme/product-context';
const PLACEHOLDER_PIN = '7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1';
const IDENTITY = mounts.normalizeSource(SOURCE)!;
const STORE_KEY = crypto.createHash('sha256').update(IDENTITY).digest('hex');

/** The values every git process of the role is started with, in order. */
const ROLE_GIT_PREFIX = [
   '--no-replace-objects',
   '-c',
   'core.hooksPath=/dev/null/?',
   '-c',
   'protocol.ext.allow=never',
   '-c',
   'hook.reference-transaction.enabled=false',
   '-c',
   'hook.pre-auto-gc.enabled=false',
];
const PATHSPEC_VARIABLES = [
   'GIT_LITERAL_PATHSPECS',
   'GIT_GLOB_PATHSPECS',
   'GIT_NOGLOB_PATHSPECS',
   'GIT_ICASE_PATHSPECS',
];

const temps: string[] = [];
function tmpdir(prefix: string): string {
   const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
   temps.push(dir);
   return dir;
}
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

// One git environment for the whole file: no system or user configuration, a fixed
// identity and fixed dates (so every commit id, pin and cache key is the same on every
// run), and the file transport only. On Windows the user file lifts the path limit, which
// leji's refs under a temporary root pass.
const gitHome = tmpdir('leji-mounts-tracked-home-');
fs.writeFileSync(path.join(gitHome, 'gitconfig'), WINDOWS ? '[core]\n\tlongpaths = true\n' : '');
for (const name of Object.keys(process.env)) {
   if (name.startsWith('GIT_')) delete process.env[name];
}
Object.assign(process.env, {
   GIT_CONFIG_NOSYSTEM: '1',
   GIT_CONFIG_GLOBAL: path.join(gitHome, 'gitconfig'),
   GIT_ALLOW_PROTOCOL: 'file',
   GIT_AUTHOR_NAME: 'T',
   GIT_AUTHOR_EMAIL: 't@example.com',
   GIT_COMMITTER_NAME: 'T',
   GIT_COMMITTER_EMAIL: 't@example.com',
   GIT_AUTHOR_DATE: '2026-07-01T00:00:00 +0000',
   GIT_COMMITTER_DATE: '2026-07-01T00:00:00 +0000',
});

/** The git a stand-in hands its calls on to: the first `git` on PATH. */
const realGit = ((): string => {
   for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      for (const name of WINDOWS ? ['git.exe', 'git'] : ['git']) {
         const candidate = path.join(dir, name);
         try {
            fs.accessSync(candidate, fs.constants.X_OK);
            if (fs.statSync(candidate).isFile()) return candidate;
         } catch {
            // not here
         }
      }
   }
   throw new Error('no git on PATH');
})();

function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

type Env = Record<string, string | undefined>;

/** Apply `env` to this process; the returned function puts every value back. */
function setEnv(env: Env): () => void {
   const saved: Env = {};
   for (const [name, value] of Object.entries(env)) {
      saved[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
   }
   return () => {
      for (const [name, value] of Object.entries(saved)) {
         if (value === undefined) delete process.env[name];
         else process.env[name] = value;
      }
   };
}

function withEnv<T>(env: Env, fn: () => T): T {
   const restore = setEnv(env);
   try {
      return fn();
   } finally {
      restore();
   }
}

/** Git configuration given through the environment, as the role's commands read it. */
function configEnv(pairs: [string, string][]): Env {
   const env: Env = { GIT_CONFIG_COUNT: String(pairs.length) };
   pairs.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
   });
   return env;
}

/** The declared source, served by the local sibling; submodules may use the file transport. */
const sourceEnv = (sibling: string): Env =>
   configEnv([
      [`url.${sibling}.insteadOf`, SOURCE],
      ['protocol.file.allow', 'always'],
   ]);

interface Ran {
   code: number;
   stdout: string;
   stderr: string;
}

/** The CLI in this process, both output streams captured. */
async function cli(args: string[], env: Env = {}): Promise<Ran> {
   const out: string[] = [];
   const err: string[] = [];
   const log = console.log;
   const error = console.error;
   console.log = (...a: unknown[]) => out.push(a.join(' '));
   console.error = (...a: unknown[]) => err.push(a.join(' '));
   const restore = setEnv(env);
   try {
      const code = await run(args);
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
   } finally {
      restore();
      console.log = log;
      console.error = error;
   }
}

// --- The answers the module gives, read through its namespace -------------------

type Answer = { state: 'none' } | { state: 'tracked'; path: string } | { state: 'unknown'; cause: string };
type Folds = (dir: string, name: string) => boolean;

function exported<T>(name: string): T {
   const value = (mounts as unknown as Record<string, unknown>)[name];
   assert.equal(typeof value, 'function', `the mounts module exports ${name}`);
   return value as T;
}

function answerFor(root: string, folds?: Folds): Answer {
   const answer = (mounts.trackedCacheFiles as unknown as (root: string, folds?: Folds) => unknown)(root, folds);
   assert.ok(
      answer !== null && typeof answer === 'object' && !Array.isArray(answer) && 'state' in answer,
      'trackedCacheFiles answers none, tracked or unknown',
   );
   return answer as Answer;
}

const trackedRefusal = (p: string): string =>
   `leji: git-tracked files under .leji/mounts/ (${p}); the cache is never committed`;
const unlistedRefusal = (cause: string): string =>
   `leji: could not list git-tracked files under .leji/mounts/ (${cause}); the cache is never committed`;

/** The first path git lists under a pathspec, read as the refusal names it. */
function firstListed(repo: string, spec: string): string {
   const out = execFileSync('git', ['ls-files', '-z', '--', spec], { cwd: repo }).toString('utf8');
   const first = out.split('\0')[0] ?? '';
   assert.notEqual(first, '', `the fixture tracks something under ${spec}`);
   return first;
}

// --- Fixtures --------------------------------------------------------------------

/** The multi-repo example's sibling, committed, serving any commit by id. */
function makeSibling(dir: string): { sibling: string; pin: string } {
   const sibling = path.join(dir, 'sibling');
   copyTree(siblingExample, sibling);
   git(sibling, 'init', '-q', '-b', 'main');
   git(sibling, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
   git(sibling, 'add', '-A');
   git(sibling, 'commit', '-q', '-m', 'seed');
   return { sibling, pin: git(sibling, 'rev-parse', 'HEAD') };
}

/** The multi-repo example's host at `root`, pinned to `pin`, with a current index and,
 * given one, the review horizon `reviewAfter`. */
function makeLayer(root: string, pin: string, reviewAfter?: string): void {
   copyTree(hostExample, root);
   const mp = path.join(root, 'leji.json');
   fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace(PLACEHOLDER_PIN, pin));
   if (reviewAfter !== undefined) {
      const doc = path.join(root, 'docs', 'system', 'invariants.md');
      const before = fs.readFileSync(doc, 'utf8');
      const after = before.replace(/reviewAfter: [0-9-]+/, `reviewAfter: ${reviewAfter}`);
      assert.notEqual(after, before, 'the host declares a review horizon to move');
      fs.writeFileSync(doc, after);
   }
   const { manifest } = loadManifest(root);
   writeIndex(root, manifest!);
}

/** Hydrate the cache from a hint that is removed again, so only the cache remains. */
function hydrateByHint(root: string, sibling: string): void {
   const hint = path.join(root, '.leji', 'mounts.local.json');
   fs.mkdirSync(path.dirname(hint), { recursive: true });
   fs.writeFileSync(hint, JSON.stringify({ mounts: { [MOUNT]: { repo: sibling } } }) + '\n');
   const { manifest } = loadManifest(root);
   const r = mounts.hydrateMounts(root, manifest!, {});
   assert.equal(r.outcomes[0]?.status, 'hydrated', 'the fixture hydrates its cache');
   fs.rmSync(hint);
}

/** The managed store as `--fetch` leaves it, built with plain git. */
function plainStore(root: string, sibling: string, pin: string): string {
   const store = path.join(root, '.leji', 'mounts', 'store', STORE_KEY);
   fs.mkdirSync(store, { recursive: true });
   git(store, 'init', '--bare', '-q', store);
   git(store, 'fetch', '-q', sibling, '+refs/heads/main:refs/leji-test/pin-objects');
   git(store, 'update-ref', mounts.pinRefFor(IDENTITY, pin), pin);
   git(store, 'update-ref', '-d', 'refs/leji-test/pin-objects');
   git(store, 'fetch', '-q', sibling, `+refs/heads/main:${mounts.witnessRefFor(IDENTITY, 'refs/heads/main')}`);
   fs.rmSync(path.join(store, 'FETCH_HEAD'), { force: true });
   fs.rmSync(path.join(store, 'hooks'), { recursive: true, force: true });
   return store;
}

const toSh = (p: string): string => p.split(path.sep).join('/');

/** A program that appends one line to `marker`. A hook drains what git writes to it;
 * a transport program (`fail`) must not, since its input is git's side of the
 * conversation, and it exits 1 without answering. */
function markerProgram(file: string, marker: string, fail = false): string {
   fs.mkdirSync(path.dirname(file), { recursive: true });
   const body = fail ? `echo ran >> '${toSh(marker)}'\nexit 1\n` : `cat > /dev/null\necho ran >> '${toSh(marker)}'\n`;
   fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 });
   return file;
}

type HookCase = 'hooks directory' | 'core.hooksPath';
const HOOK_CASES: HookCase[] = ['hooks directory', 'core.hooksPath'];

/** A `reference-transaction` hook in the store's own hooks directory, or in one its
 * configuration names. */
function plantHook(store: string, marker: string, hookCase: HookCase): void {
   const dir = hookCase === 'hooks directory' ? 'hooks' : 'custom-hooks';
   markerProgram(path.join(store, dir, 'reference-transaction'), marker);
   if (hookCase === 'core.hooksPath') git(store, 'config', 'core.hooksPath', dir);
}

const hookRan = (marker: string): boolean => fs.existsSync(marker);

function commitAll(repo: string, force: string[]): void {
   if (!fs.existsSync(path.join(repo, '.git'))) git(repo, 'init', '-q', '-b', 'main');
   git(repo, 'add', '-A');
   for (const f of force) git(repo, 'add', '-f', f);
   git(repo, 'commit', '-q', '-m', 'the layer');
}

interface Origin {
   dir: string;
   origin: string;
   sibling: string;
   pin: string;
   marker: string;
   env: Env;
}

/**
 * A repository that commits its hydrated cache, and its store unless `commit` is
 * `cache`, with a hook in the store. `shape` lays the committed files out another way.
 */
function committedOrigin(commit: 'store and cache' | 'cache', hookCase: HookCase = 'hooks directory'): Origin {
   const dir = tmpdir('leji-mounts-tracked-');
   const { sibling, pin } = makeSibling(dir);
   const origin = path.join(dir, 'origin');
   makeLayer(origin, pin);
   hydrateByHint(origin, sibling);
   const marker = path.join(dir, 'hook-ran');
   if (commit === 'store and cache') plantHook(plainStore(origin, sibling, pin), marker, hookCase);
   commitAll(origin, ['.leji/mounts']);
   return { dir, origin, sibling, pin, marker, env: sourceEnv(sibling) };
}

let clones = 0;
function freshClone(o: Origin, ...flags: string[]): string {
   clones++;
   const clone = path.join(o.dir, `clone-${clones}`);
   withEnv(o.env, () => git(o.dir, 'clone', '-q', ...flags, o.origin, clone));
   return clone;
}

/** A committed layer with nothing under `.leji/` tracked, and an untracked store. */
function plantedLayer(): { dir: string; root: string; sibling: string; pin: string; store: string; marker: string } {
   const dir = tmpdir('leji-mounts-tracked-planted-');
   const { sibling, pin } = makeSibling(dir);
   const root = path.join(dir, 'host');
   makeLayer(root, pin);
   commitAll(root, []);
   const store = plainStore(root, sibling, pin);
   return { dir, root, sibling, pin, store, marker: path.join(dir, 'hook-ran') };
}

// --- Recorders -------------------------------------------------------------------

interface GitCall {
   cwd: string;
   env: string[];
   args: string[];
}

/** A stand-in `git` first on PATH that logs each call, its working directory and the
 * pathspec variables it was given, then runs the real git. POSIX only. */
function gitRecorder(): { env: Env; calls: () => GitCall[] } {
   const dir = tmpdir('leji-mounts-tracked-recorder-');
   const log = path.join(dir, 'calls.log');
   const vars = PATHSPEC_VARIABLES.map((v) => `"\${${v}-unset}"`).join(' ');
   fs.writeFileSync(
      path.join(dir, 'git'),
      [
         '#!/bin/sh',
         '{',
         `  printf '%s\\037' "$PWD"`,
         `  printf '%s,' ${vars}`,
         `  printf '\\037'`,
         `  for a in "$@"; do printf '%s\\037' "$a"; done`,
         `  printf '\\036'`,
         `} >> '${log}'`,
         `exec '${realGit}' "$@"`,
         '',
      ].join('\n'),
      { mode: 0o755 },
   );
   return {
      env: { PATH: `${dir}${path.delimiter}${process.env.PATH}` },
      calls: () => {
         if (!fs.existsSync(log)) return [];
         return fs
            .readFileSync(log, 'utf8')
            .split('\x1e')
            .filter((r) => r !== '')
            .map((r) => {
               const [cwd, env, ...args] = r.split('\x1f');
               args.pop();
               return { cwd: cwd!, env: env!.split(',').slice(0, -1), args };
            });
      },
   };
}

/** The repository a recorded call ran in: its `-C` operand after the role's values. */
function gitTarget(call: GitCall): string {
   const i = call.args.indexOf('-C');
   return i >= 0 ? call.args[i + 1]! : call.cwd;
}

const isListing = (call: GitCall): boolean => call.args.includes('ls-files');

interface FsCall {
   fn: string;
   path: string;
}

/** Every path this process hands the file system's read and stat calls while `fn` runs. */
function recordFs<T>(fn: () => T): { result: T; calls: FsCall[] } {
   const nodeFs = require('node:fs') as Record<string, unknown>;
   const names = ['lstatSync', 'statSync', 'readdirSync', 'readlinkSync', 'existsSync', 'accessSync', 'opendirSync'];
   const calls: FsCall[] = [];
   const note = (name: string, p: unknown): void => {
      if (typeof p === 'string') calls.push({ fn: name, path: path.resolve(p) });
      else if (Buffer.isBuffer(p)) calls.push({ fn: name, path: path.resolve(p.toString('utf8')) });
   };
   const originals = new Map<string, unknown>();
   for (const name of names) {
      const original = nodeFs[name] as (...a: unknown[]) => unknown;
      originals.set(name, original);
      nodeFs[name] = (...args: unknown[]): unknown => {
         note(name, args[0]);
         return original(...args);
      };
   }
   const realpath = nodeFs.realpathSync as ((...a: unknown[]) => unknown) & { native: (...a: unknown[]) => unknown };
   const wrapped = Object.assign(
      (...args: unknown[]): unknown => {
         note('realpathSync', args[0]);
         return realpath(...args);
      },
      {
         native: (...args: unknown[]): unknown => {
            note('realpathSync.native', args[0]);
            return realpath.native(...args);
         },
      },
   );
   nodeFs.realpathSync = wrapped;
   Module.syncBuiltinESMExports();
   try {
      return { result: fn(), calls };
   } finally {
      for (const [name, original] of originals) nodeFs[name] = original;
      nodeFs.realpathSync = realpath;
      Module.syncBuiltinESMExports();
   }
}

const isUnder = (p: string, dir: string): boolean => p.startsWith(dir + path.sep);
const ancestorsOf = (dir: string): string[] => {
   const out: string[] = [];
   for (let d = path.dirname(dir); ; d = path.dirname(d)) {
      out.push(d);
      if (path.dirname(d) === d) return out;
   }
};

/** Whether `dir` folds case, asked as the module asks: an entry's swapped spelling
 * finds it while the listing does not hold that spelling. */
function dirFolds(dir: string): boolean {
   const probe = path.join(dir, 'Case-Probe');
   fs.writeFileSync(probe, '');
   try {
      return !fs.readdirSync(dir).includes('cASE-pROBE') && fs.existsSync(path.join(dir, 'cASE-pROBE'));
   } finally {
      fs.rmSync(probe);
   }
}

// --- The outcomes ----------------------------------------------------------------

const findingRules = (r: Ran): string[] =>
   (JSON.parse(r.stdout) as { findings: { rule: string }[] }).findings.map((f) => f.rule);

/** `validate`, its availability mode and `conformance --federation=verify` treat the
 * mount as not hydrated, from outcomes they already have. */
async function assertNotHydrated(root: string, env: Env, label: string, storeDetail = true): Promise<void> {
   const v = await cli(['validate', '--json', '--root', root], env);
   assert.equal(v.code, 0, `${label}: validate exit\n${v.stdout}${v.stderr}`);
   assert.ok(findingRules(v).includes('mount-unavailable'), `${label}: validate reports mount-unavailable`);
   const f = await cli(['validate', '--federation=available', '--json', '--root', root], env);
   assert.equal(f.code, 1, `${label}: validate --federation=available exit`);
   const enforcement = (JSON.parse(f.stdout) as { findings: { rule: string; message: string }[] }).findings.find(
      (x) => x.rule === 'mount-enforcement',
   );
   assert.match(enforcement?.message ?? '', /is not hydrated/, `${label}: the mount is not hydrated`);
   const c = await cli(['conformance', '--federation=verify', '--json', '--root', root], env);
   const report = JSON.parse(c.stdout) as {
      verifiedLevel: string;
      items: { id: string; status: string; detail?: string }[];
   };
   const item = report.items.find((i) => i.id === 'pin-reachable');
   assert.equal(item?.status, 'unknown', `${label}: pin-reachable is unknown`);
   if (storeDetail) assert.match(item?.detail ?? '', /the managed store could not be initialized/, label);
   assert.notEqual(report.verifiedLevel, 'federated', `${label}: the federated level is not awarded`);
}

/** The four mounts commands that refuse, with every flag form but `update-pin --fetch`,
 * which has a test of its own. */
const REFUSING: string[][] = [
   ['mounts', 'status', '--json'],
   ['mounts', 'status', '--check-integrity', '--json'],
   ['mounts', 'locate', MOUNT, '--json'],
   ['mounts', 'update-pin', MOUNT],
   ['mounts', 'hydrate'],
   ['mounts', 'hydrate', '--fetch'],
];

async function assertRefused(root: string, args: string[], env: Env, refusal: string, label: string): Promise<void> {
   const r = await cli([...args, '--root', root], env);
   assert.equal(r.code, 1, `${label}: \`${args.join(' ')}\` exit\n${r.stdout}${r.stderr}`);
   assert.equal(r.stderr, refusal, `${label}: \`${args.join(' ')}\` refuses`);
   assert.equal(r.stdout, '', `${label}: \`${args.join(' ')}\` prints no document`);
}

// --- A committed store and cache, each command in a fresh clone -------------------

test('mounts tracked: every command refuses a committed store and cache, or treats the mount as not hydrated', async () => {
   for (const hookCase of HOOK_CASES) {
      const o = committedOrigin('store and cache', hookCase);
      const label = `the store's ${hookCase}`;
      for (const args of REFUSING) {
         const clone = freshClone(o);
         await assertRefused(clone, args, o.env, trackedRefusal(firstListed(clone, '.leji/mounts')), label);
         assert.equal(hookRan(o.marker), false, `${label}: \`${args.join(' ')}\` runs no hook`);
      }
      for (const check of ['validate', 'validate --federation=available', 'conformance --federation=verify']) {
         const clone = freshClone(o);
         await assertNotHydrated(clone, o.env, `${label}, ${check}`);
         assert.equal(hookRan(o.marker), false, `${label}: ${check} runs no hook`);
      }
   }
});

test('mounts tracked: update-pin --fetch refuses a store the repository tracks', async () => {
   for (const hookCase of HOOK_CASES) {
      const o = committedOrigin('store and cache', hookCase);
      const clone = freshClone(o);
      const label = `the store's ${hookCase}`;
      const refusal = trackedRefusal(firstListed(clone, '.leji/mounts'));
      await assertRefused(clone, ['mounts', 'update-pin', MOUNT, '--fetch'], o.env, refusal, label);
      assert.equal(hookRan(o.marker), false, `${label}: no hook runs`);
   }
});

test('mounts tracked: a committed cache alone is refused, and is not hydration', async () => {
   const o = committedOrigin('cache');
   for (const args of [...REFUSING, ['mounts', 'update-pin', MOUNT, '--fetch']]) {
      const clone = freshClone(o);
      await assertRefused(clone, args, o.env, trackedRefusal(firstListed(clone, '.leji/mounts')), 'a committed cache');
   }
   await assertNotHydrated(freshClone(o), o.env, 'a committed cache');
});

// --- A repository git will not list ----------------------------------------------

/** A hydrated layer at `dir/host`, committed with nothing under `.leji/` tracked. */
function hydratedLayer(inRepository: boolean): { dir: string; root: string; env: Env } {
   const dir = tmpdir('leji-mounts-tracked-unlisted-');
   const { sibling, pin } = makeSibling(dir);
   const root = path.join(dir, 'host');
   makeLayer(root, pin);
   hydrateByHint(root, sibling);
   if (inRepository) commitAll(root, []);
   return { dir, root, env: sourceEnv(sibling) };
}

test('mounts tracked: a repository git will not list is refused with a sentence of its own', async () => {
   const kinds: { name: string; make: () => { root: string; env: Env } }[] = [
      {
         name: 'another owner',
         make: () => {
            const l = hydratedLayer(true);
            return { root: l.root, env: { ...l.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' } };
         },
      },
      {
         name: 'a damaged index',
         make: () => {
            const l = hydratedLayer(true);
            const index = path.join(l.root, '.git', 'index');
            const fd = fs.openSync(index, 'r+');
            fs.writeSync(fd, Buffer.from('XXXX'), 0, 4, 0);
            fs.closeSync(fd);
            return l;
         },
      },
      {
         name: 'a .git that is not a repository',
         make: () => {
            const l = hydratedLayer(false);
            fs.mkdirSync(path.join(l.root, '.git'));
            return { root: l.root, env: { ...l.env, GIT_CEILING_DIRECTORIES: l.dir } };
         },
      },
   ];
   for (const kind of kinds) {
      const { root, env } = kind.make();
      const refusal = unlistedRefusal('git ls-files exited 128');
      for (const args of [...REFUSING, ['mounts', 'update-pin', MOUNT, '--fetch']]) {
         await assertRefused(root, args, env, refusal, kind.name);
      }
      // Another owner's checkout also refuses the local source's upload-pack, so the
      // reachability check stops at the source there.
      await assertNotHydrated(root, env, kind.name, kind.name !== 'another owner');
   }
});

test('mounts tracked: a listing past the runner limit, or one that does not finish, is unknown with its cause', (t) => {
   if (WINDOWS) return t.skip('the stand-in git is a POSIX shell script');
   const { root } = hydratedLayer(true);
   const refusal = exported<(root: string, answer?: Answer) => string | null>('trackedMountsRefusal');
   const cases: [string, string, string][] = [
      ['printed more than 64 MiB', 'head -c 67108865 /dev/zero; exit 0', 'git ls-files printed more than 64 MiB'],
      ['did not finish', 'kill -KILL $$', 'git ls-files did not finish'],
   ];
   for (const [name, body, cause] of cases) {
      const dir = tmpdir('leji-mounts-tracked-standin-');
      fs.writeFileSync(
         path.join(dir, 'git'),
         `#!/bin/sh\nfor a in "$@"; do if [ "$a" = ls-files ]; then ${body}; fi; done\nexec '${realGit}' "$@"\n`,
         { mode: 0o755 },
      );
      const env = { PATH: `${dir}${path.delimiter}${process.env.PATH}` };
      const answer = withEnv(env, () => answerFor(root));
      assert.deepEqual(answer, { state: 'unknown', cause }, name);
      assert.equal(`leji: ${refusal(root, answer)}`, unlistedRefusal(cause), name);
   }
});

test('mounts tracked: with no git to run the answer is none, and a committed cache is present but unverified', async () => {
   const o = committedOrigin('cache');
   const clone = freshClone(o);
   const empty = tmpdir('leji-mounts-tracked-nogit-');
   assert.deepEqual(
      withEnv({ PATH: empty }, () => answerFor(clone)),
      { state: 'none' },
   );
   const r = await cli(['mounts', 'locate', MOUNT, '--json', '--root', clone], { PATH: empty });
   const located = JSON.parse(r.stdout) as { present: boolean; verified: boolean; detail?: string };
   assert.equal(located.present, true);
   assert.equal(located.verified, false);
   assert.match(located.detail ?? '', /^projection present but not verified/);
});

test('mounts tracked: no listing starts outside any repository, or where a ceiling above the root stops the search', async (t) => {
   if (WINDOWS) return t.skip('the git recorder is a POSIX shell script');
   const outside = tmpdir('leji-mounts-tracked-outside-');
   const { pin } = makeSibling(outside);
   const alone = path.join(outside, 'host');
   makeLayer(alone, pin);
   const enclosing = tmpdir('leji-mounts-tracked-enclosing-');
   git(enclosing, 'init', '-q', '-b', 'main');
   const below = path.join(enclosing, 'a', 'host');
   makeLayer(below, pin);
   for (const [label, root, ceiling] of [
      ['outside any repository', alone, outside],
      ['below a ceiling between the layer and an enclosing repository', below, path.join(enclosing, 'a')],
   ] as const) {
      const recorder = gitRecorder();
      const env = { ...recorder.env, GIT_CEILING_DIRECTORIES: ceiling };
      assert.deepEqual(
         withEnv(env, () => answerFor(root)),
         { state: 'none' },
         label,
      );
      await cli(['mounts', 'hydrate', '--json', '--root', root], env);
      await cli(['mounts', 'status', '--json', '--root', root], env);
      assert.deepEqual(recorder.calls().filter(isListing), [], `${label}: no git ls-files starts`);
   }
});

test("mounts tracked: a ceiling at the layer root or inside it never hides the root's own repository", async () => {
   // A guard on the rule that the search looks at every directory up to the root: git
   // never excludes the directory it starts in, so a ceiling there hides nothing.
   const { root } = hydratedLayer(true);
   fs.mkdirSync(path.join(root, '.leji', 'mounts', 'cache'), { recursive: true });
   fs.writeFileSync(path.join(root, '.leji', 'mounts', 'cache', 'x'), 'x\n');
   git(root, 'add', '-f', '.leji/mounts/cache/x');
   for (const ceiling of [root, path.join(root, '.leji')]) {
      const r = await cli(['mounts', 'hydrate', '--root', root], { GIT_CEILING_DIRECTORIES: ceiling });
      assert.equal(r.code, 1, `a ceiling at ${path.relative(root, ceiling) || 'the root'}`);
      assert.equal(r.stderr, trackedRefusal('.leji/mounts/cache/x'));
   }
});

test('mounts tracked: an inherited GIT_LITERAL_PATHSPECS does not hide a tracked file', async () => {
   // A guard: the role writes each pathspec's magic itself, and a variable that would
   // have git read that magic as part of the name is not passed on.
   const { root } = hydratedLayer(true);
   fs.mkdirSync(path.join(root, '.leji', 'mounts', 'cache'), { recursive: true });
   fs.writeFileSync(path.join(root, '.leji', 'mounts', 'cache', 'x'), 'x\n');
   git(root, 'add', '-f', '.leji/mounts/cache/x');
   const r = await cli(['mounts', 'hydrate', '--root', root], { GIT_LITERAL_PATHSPECS: '1' });
   assert.equal(r.code, 1);
   assert.equal(r.stderr, trackedRefusal('.leji/mounts/cache/x'));
});

// --- An untracked store carrying a hook ------------------------------------------

/** Whether this git runs hooks configuration defines, and whether the event switch
 * stops them, measured in a throwaway repository. A case that needs both runs only
 * where both hold; otherwise it is skipped with the one that is missing. */
const configHookGate = ((): string | null => {
   const dir = tmpdir('leji-mounts-tracked-gate-');
   const repo = path.join(dir, 'repo');
   git(dir, 'init', '-q', '-b', 'main', repo);
   git(repo, 'commit', '-q', '--allow-empty', '-m', 'seed');
   const marker = path.join(dir, 'ran');
   git(repo, 'config', 'hook.gate.command', toSh(markerProgram(path.join(dir, 'prog'), marker)));
   git(repo, 'config', 'hook.gate.event', 'reference-transaction');
   git(repo, 'update-ref', 'refs/heads/a', 'HEAD');
   const runsThem = hookRan(marker);
   fs.rmSync(marker, { force: true });
   git(repo, '-c', 'hook.reference-transaction.enabled=false', 'update-ref', 'refs/heads/b', 'HEAD');
   const switchStops = !hookRan(marker);
   if (!runsThem) return 'this git does not run configuration-defined hooks';
   if (!switchStops) return 'this git runs configuration-defined hooks and has no command-line switch for them';
   return null;
})();

/** Loose objects in the store past `gc.auto=1`, so a fetch's automatic maintenance
 * decides to collect garbage and raises `pre-auto-gc`. Git counts the loose objects
 * in one fan-out directory, so the objects are chosen to land there. */
function looseObjectsPastAutoGc(store: string): void {
   let written = 0;
   for (let n = 0; written < 3; n++) {
      const body = Buffer.from(`loose ${n}\n`);
      const raw = Buffer.concat([Buffer.from(`blob ${body.length}\0`), body]);
      const oid = crypto.createHash('sha1').update(raw).digest('hex');
      if (!oid.startsWith('17')) continue;
      fs.mkdirSync(path.join(store, 'objects', '17'), { recursive: true });
      fs.writeFileSync(path.join(store, 'objects', '17', oid.slice(2)), zlib.deflateSync(raw));
      written++;
   }
}

function autoGcConfig(store: string): void {
   for (const [key, value] of [
      ['maintenance.auto', 'true'],
      ['maintenance.strategy', 'gc'],
      ['maintenance.autoDetach', 'false'],
      ['gc.auto', '1'],
      ['gc.autoDetach', 'false'],
   ]) {
      git(store, 'config', key!, value!);
   }
   looseObjectsPastAutoGc(store);
}

/** A plain fetch into a copy of `store`, with `values` ahead of its configuration:
 * what the role's fetch would do without the rest of its values. */
function fetchCopy(store: string, sibling: string, values: string[]): void {
   const copy = `${store}-copy`;
   fs.rmSync(copy, { recursive: true, force: true });
   fs.cpSync(store, copy, { recursive: true });
   execFileSync('git', [...values, '-C', copy, 'fetch', '-q', sibling, '+refs/heads/main:refs/leji-test/copy'], {
      stdio: 'ignore',
   });
   fs.rmSync(copy, { recursive: true, force: true });
}

interface Planting {
   name: string;
   plant: (store: string, marker: string, sibling: string) => void;
   skip?: string | null;
}

const PLANTINGS: Planting[] = [
   ...HOOK_CASES.map((hookCase) => ({
      name: `the store's ${hookCase}`,
      plant: (store: string, marker: string) => plantHook(store, marker, hookCase),
   })),
   {
      name: 'a reference-transaction hook the store configuration defines',
      skip: configHookGate,
      plant: (store, marker, sibling) => {
         git(store, 'config', 'hook.leji-test.command', toSh(markerProgram(`${store}-prog`, marker)));
         git(store, 'config', 'hook.leji-test.event', 'reference-transaction');
         // The setup is live: without the switch, this git runs the hook on a fetch.
         fetchCopy(store, sibling, []);
         assert.ok(hookRan(marker), 'without the switch, the configuration-defined hook runs on a fetch');
         fs.rmSync(marker);
      },
   },
   {
      name: "a pre-auto-gc hook in the store's hooks directory",
      plant: (store, marker, sibling) => {
         autoGcConfig(store);
         markerProgram(path.join(store, 'hooks', 'pre-auto-gc'), marker);
         // The setup raises the event: the hook runs on a plain fetch into a copy.
         fetchCopy(store, sibling, []);
         assert.ok(hookRan(marker), "a fetch's automatic maintenance raises pre-auto-gc in this setup");
         fs.rmSync(marker);
      },
   },
   {
      name: 'a pre-auto-gc hook the store configuration defines',
      skip: configHookGate,
      plant: (store, marker, sibling) => {
         autoGcConfig(store);
         git(store, 'config', 'hook.leji-test.command', toSh(markerProgram(`${store}-prog`, marker)));
         git(store, 'config', 'hook.leji-test.event', 'pre-auto-gc');
         // Without this event's own switch, the role's other values do not stop it.
         fetchCopy(
            store,
            sibling,
            ROLE_GIT_PREFIX.slice(0, -2).filter((v) => v !== '--no-replace-objects'),
         );
         assert.ok(hookRan(marker), 'without its switch, the pre-auto-gc hook runs');
         fs.rmSync(marker);
      },
   },
];

/** The three commands that fetch, each succeeding as it does on an untracked store. */
const FETCHING: { args: string[]; check: (r: Ran) => void }[] = [
   { args: ['mounts', 'update-pin', MOUNT, '--fetch'], check: (r) => assert.equal(r.code, 0, r.stdout + r.stderr) },
   {
      args: ['mounts', 'hydrate', '--fetch', '--json'],
      check: (r) => {
         assert.equal(r.code, 0, r.stdout + r.stderr);
         assert.equal((JSON.parse(r.stdout) as { outcomes: { status: string }[] }).outcomes[0]?.status, 'hydrated');
      },
   },
   {
      args: ['conformance', '--federation=verify', '--json'],
      check: (r) => {
         const items = (JSON.parse(r.stdout) as { items: { id: string; status: string }[] }).items;
         assert.equal(items.find((i) => i.id === 'pin-reachable')?.status, 'pass', r.stdout);
      },
   },
];

test('mounts tracked: no hook runs in an untracked store', async (t) => {
   for (const planting of PLANTINGS) {
      if (planting.skip) {
         t.diagnostic(`skipped, ${planting.name}: ${planting.skip}`);
         continue;
      }
      for (const command of FETCHING) {
         const p = plantedLayer();
         planting.plant(p.store, p.marker, p.sibling);
         const r = await cli([...command.args, '--root', p.root], sourceEnv(p.sibling));
         command.check(r);
         assert.equal(hookRan(p.marker), false, `${planting.name}: \`${command.args.join(' ')}\` runs no hook`);
      }
   }
   // The hooks path names a place no file can stand under: below a device on POSIX,
   // and through a name Windows does not allow on Windows.
   const p = plantedLayer();
   const hooksPath = WINDOWS ? path.join(path.parse(p.store).root, 'dev', 'null', '?') : '/dev/null/?';
   assert.throws(() => {
      fs.mkdirSync(hooksPath, { recursive: true });
      fs.writeFileSync(path.join(hooksPath, 'reference-transaction'), '');
   }, 'nothing can be created at the hooks path');
   if (WINDOWS && process.env.CI) {
      // Plain `/dev/null` names this ordinary path on Windows, which any user can make.
      const plain = path.join(path.parse(p.store).root, 'dev', 'null');
      const made = !fs.existsSync(plain);
      markerProgram(path.join(plain, 'reference-transaction'), p.marker);
      try {
         const r = await cli(['mounts', 'update-pin', MOUNT, '--fetch', '--root', p.root], sourceEnv(p.sibling));
         assert.equal(r.code, 0, r.stdout + r.stderr);
         assert.equal(hookRan(p.marker), false, 'a hook where plain /dev/null points does not run');
      } finally {
         fs.rmSync(path.join(plain, 'reference-transaction'), { force: true });
         if (made) fs.rmSync(path.join(path.parse(p.store).root, 'dev'), { recursive: true, force: true });
      }
   }
});

test('mounts tracked: the ext transport is refused', async () => {
   const p = plantedLayer();
   git(p.store, 'config', `url.ext::${toSh(markerProgram(`${p.store}-prog`, p.marker, true))} .insteadOf`, SOURCE);
   git(p.store, 'config', 'protocol.ext.allow', 'always');
   // The store's own configuration is the only route to the source: the web and ssh
   // transports are closed, so nothing can reach a network either way.
   const env = {
      GIT_ALLOW_PROTOCOL: undefined,
      ...configEnv([
         ['protocol.https.allow', 'never'],
         ['protocol.ssh.allow', 'never'],
      ]),
   };
   const r = await cli(['mounts', 'hydrate', '--fetch', '--json', '--root', p.root], env);
   assert.equal(r.code, 0, r.stdout + r.stderr);
   const findings = (JSON.parse(r.stdout) as { findings: { rule: string; detail?: string }[] }).findings;
   assert.deepEqual(
      findings.map((f) => [f.rule, f.detail]),
      [['mount-witness-refresh-failed', 'witness: the tracking ref could not be fetched from the source']],
   );
   assert.equal(hookRan(p.marker), false, 'the program the ext address names does not run');
});

// --- The layouts a check from the layer root misses ------------------------------

/** Rewrite every index path under `from` to begin with `to` instead. */
function moveInIndex(repo: string, from: string, to: string): void {
   const entries = execFileSync('git', ['ls-files', '-s', '-z', '--', from], { cwd: repo })
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
   git(repo, 'rm', '-r', '-q', '--cached', from);
   const info = entries.map((e) => e.replace(`\t${from}/`, `\t${to}/`) + '\0').join('');
   execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: repo, input: info });
}

async function assertLayoutRefused(root: string, o: Origin, named: string, label: string): Promise<void> {
   await assertRefused(root, ['mounts', 'hydrate'], o.env, trackedRefusal(named), label);
   await assertRefused(root, ['mounts', 'locate', MOUNT, '--json'], o.env, trackedRefusal(named), label);
   for (const args of [
      ['mounts', 'update-pin', MOUNT, '--fetch'],
      ['mounts', 'hydrate', '--fetch'],
   ]) {
      await cli([...args, '--root', root], o.env);
      assert.equal(hookRan(o.marker), false, `${label}: \`${args.join(' ')}\` runs no hook`);
   }
}

test('mounts tracked: a tracked path that differs only by case is refused where the directory folds case', async (t) => {
   const o = committedOrigin('store and cache');
   if (!dirFolds(o.dir)) return t.skip('this directory keeps letter case apart');
   moveInIndex(o.origin, '.leji/mounts', '.Leji/Mounts');
   git(o.origin, 'commit', '-q', '-m', 'case');
   // The machine's own `.leji/mounts` exists first, and the checkout writes the tracked
   // case variant into it, so the directory and the index spell it differently.
   const clone = freshClone(o, '--no-checkout');
   fs.mkdirSync(path.join(clone, '.leji', 'mounts'), { recursive: true });
   git(clone, 'reset', '-q', '--hard');
   assert.ok(fs.readdirSync(clone).includes('.leji') && !fs.readdirSync(clone).includes('.Leji'));
   assert.ok(fs.readdirSync(path.join(clone, '.leji')).includes('mounts'));
   const named = firstListed(clone, '.Leji/Mounts');
   assert.ok(fs.existsSync(path.join(clone, '.leji', 'mounts', named.slice('.Leji/Mounts/'.length))));
   assert.deepEqual(answerFor(clone), { state: 'tracked', path: named });
   // The probe is what finds it: answered as a directory that keeps case apart, the
   // same layout reads as nothing tracked.
   assert.deepEqual(
      answerFor(clone, () => false),
      { state: 'none' },
   );
   await assertLayoutRefused(clone, o, named, 'a case-folded path');
});

test("mounts tracked: a case variant beside the machine's own mounts directory refuses nothing where case is kept apart", async (t) => {
   // A guard: where case is kept apart, a tracked `.Leji/Mounts` is another directory.
   const o = committedOrigin('cache');
   if (dirFolds(o.dir)) return t.skip('this directory folds letter case');
   moveInIndex(o.origin, '.leji/mounts', '.Leji/Mounts');
   git(o.origin, 'commit', '-q', '-m', 'case');
   await assertPlainPins(freshClone(o), o.env, {});
});

test('mounts tracked: an inherited GIT_ICASE_PATHSPECS does not fold a query where case is kept apart', async (t) => {
   const o = committedOrigin('cache');
   if (dirFolds(o.dir)) return t.skip('this directory folds letter case');
   moveInIndex(o.origin, '.leji/mounts', '.Leji/Mounts');
   git(o.origin, 'commit', '-q', '-m', 'case');
   await assertPlainPins(freshClone(o), o.env, { GIT_ICASE_PATHSPECS: '1' });
});

test('mounts tracked: .leji as a tracked link to a tracked directory is refused, naming the target', async (t) => {
   if (WINDOWS) return t.skip('the fixture commits a symbolic link');
   const dir = tmpdir('leji-mounts-tracked-link-');
   const { sibling, pin } = makeSibling(dir);
   const origin = path.join(dir, 'origin');
   makeLayer(origin, pin);
   hydrateByHint(origin, sibling);
   const marker = path.join(dir, 'hook-ran');
   plantHook(plainStore(origin, sibling, pin), marker, 'hooks directory');
   fs.renameSync(path.join(origin, '.leji'), path.join(origin, 'inner'));
   fs.symlinkSync('inner', path.join(origin, '.leji'));
   commitAll(origin, ['inner/mounts', '.leji']);
   const o: Origin = { dir, origin, sibling, pin, marker, env: sourceEnv(sibling) };
   const clone = freshClone(o);
   await assertLayoutRefused(clone, o, firstListed(clone, 'inner/mounts'), 'a link inside the root');
});

test('mounts tracked: a layer root shaped as a bare repository is refused', async () => {
   const dir = tmpdir('leji-mounts-tracked-shaped-');
   const { sibling, pin } = makeSibling(dir);
   const origin = path.join(dir, 'origin');
   const layer = path.join(origin, 'layer');
   makeLayer(layer, pin);
   hydrateByHint(layer, sibling);
   const marker = path.join(dir, 'hook-ran');
   plantHook(plainStore(layer, sibling, pin), marker, 'hooks directory');
   fs.mkdirSync(path.join(layer, 'objects'));
   fs.mkdirSync(path.join(layer, 'refs'));
   fs.writeFileSync(path.join(layer, 'HEAD'), 'ref: refs/heads/main\n');
   fs.writeFileSync(path.join(layer, 'objects', 'keep'), '');
   fs.writeFileSync(path.join(layer, 'refs', 'keep'), '');
   commitAll(origin, ['layer/.leji/mounts']);
   const o: Origin = { dir, origin, sibling, pin, marker, env: sourceEnv(sibling) };
   const clone = freshClone(o);
   const named = firstListed(clone, 'layer/.leji/mounts').slice('layer/'.length);
   await assertLayoutRefused(path.join(clone, 'layer'), o, named, 'a shaped layer root');
});

test('mounts tracked: a submodule at .leji that tracks the files is refused', async () => {
   const dir = tmpdir('leji-mounts-tracked-submodule-');
   const { sibling, pin } = makeSibling(dir);
   const origin = path.join(dir, 'origin');
   makeLayer(origin, pin);
   hydrateByHint(origin, sibling);
   const marker = path.join(dir, 'hook-ran');
   plantHook(plainStore(origin, sibling, pin), marker, 'hooks directory');
   const inner = path.join(dir, 'leji-dir');
   fs.renameSync(path.join(origin, '.leji'), inner);
   commitAll(inner, ['mounts']);
   const env = sourceEnv(sibling);
   git(origin, 'init', '-q', '-b', 'main');
   withEnv(env, () => git(origin, 'submodule', 'add', '-q', inner, '.leji'));
   commitAll(origin, []);
   const o: Origin = { dir, origin, sibling, pin, marker, env };
   const clone = freshClone(o, '--recurse-submodules');
   const named = `.leji/${firstListed(path.join(clone, '.leji'), 'mounts')}`;
   await assertLayoutRefused(clone, o, named, 'a submodule at .leji');
});

test('mounts tracked: a tracked name outside ASCII is named as it is', async () => {
   const { root } = hydratedLayer(true);
   const name = 'x-\u00e9.txt';
   fs.mkdirSync(path.join(root, '.leji', 'mounts'), { recursive: true });
   fs.writeFileSync(path.join(root, '.leji', 'mounts', name), 'x\n');
   git(root, 'add', '-f', `.leji/mounts/${name}`);
   const r = await cli(['mounts', 'hydrate', '--root', root]);
   assert.equal(r.code, 1);
   assert.equal(r.stderr, trackedRefusal(`.leji/mounts/${name}`));
});

test('the error line of a refused mounts command: a tracked file name holding control characters prints them as escapes', async (t) => {
   // U+007F and U+009B, and U+001B with them where the platform accepts it in a name.
   for (const [name, shown] of [
      ['x-\u007f\u009b.txt', 'x-\\u007f\\u009b.txt'],
      ['x-\u001b\u007f\u009b.txt', 'x-\\u001b\\u007f\\u009b.txt'],
   ]) {
      const { root } = hydratedLayer(true);
      fs.mkdirSync(path.join(root, '.leji', 'mounts'), { recursive: true });
      try {
         fs.writeFileSync(path.join(root, '.leji', 'mounts', name), 'x\n');
      } catch {
         t.diagnostic(`this platform refuses ${JSON.stringify(name)} as a name`);
         continue;
      }
      git(root, 'add', '-f', `.leji/mounts/${name}`);
      for (const args of [
         ['mounts', 'status'],
         ['mounts', 'locate', 'x'],
         ['mounts', 'update-pin', 'x'],
         ['mounts', 'hydrate'],
      ]) {
         const r = await cli([...args, '--root', root]);
         assert.equal(r.code, 1, args.join(' '));
         assert.equal(r.stderr, trackedRefusal(`.leji/mounts/${shown}`), args.join(' '));
         assert.doesNotMatch(r.stderr, /[\u0000-\u001f\u007f-\u009f]/, args.join(' '));
         assert.equal(r.stdout, '', args.join(' '));
      }
   }
});

// --- The search stays inside what the walk accepted -------------------------------

interface Containment {
   name: string;
   /** Lays the fixture out under `dir`; returns the layer root. */
   make: (dir: string) => string;
   answer: (root: string) => Answer;
   /** Directories inside the root whose `.git` entry may be looked at. */
   gitEntriesInside: (root: string) => string[];
   /** Paths no file-system call may name, nor anything beneath them. */
   never: (root: string, dir: string) => string[];
   /** Where git may run. */
   gitRunsIn: (root: string, dir: string) => string[];
}

function repoWith(dir: string, files: Record<string, string>, links: Record<string, string> = {}): void {
   fs.mkdirSync(dir, { recursive: true });
   git(dir, 'init', '-q', '-b', 'main');
   for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
   }
   for (const [rel, target] of Object.entries(links)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.symlinkSync(target, path.join(dir, rel));
   }
   for (const rel of [...Object.keys(files), ...Object.keys(links)]) git(dir, 'add', '-f', rel);
   git(dir, 'commit', '-q', '--allow-empty', '-m', 'seed');
}

const CONTAINMENT: Containment[] = [
   {
      name: '.leji a link out of the root, to a repository tracking mounts/',
      make: (dir) => {
         repoWith(path.join(dir, 'outside'), { 'mounts/cache/x': 'x\n' });
         repoWith(path.join(dir, 'host'), {}, { '.leji': '../outside' });
         return path.join(dir, 'host');
      },
      answer: () => ({ state: 'none' }),
      gitEntriesInside: (root) => [root],
      never: (root, dir) => [path.join(root, '.leji'), path.join(dir, 'outside')],
      gitRunsIn: (root) => [root],
   },
   {
      name: '.leji a link loop',
      make: (dir) => {
         repoWith(path.join(dir, 'host'), {}, { '.leji': '.leji' });
         return path.join(dir, 'host');
      },
      answer: () => ({ state: 'none' }),
      gitEntriesInside: (root) => [root],
      never: (root) => [path.join(root, '.leji')],
      gitRunsIn: (root) => [root],
   },
   {
      name: '.leji a link inside the root',
      make: (dir) => {
         repoWith(path.join(dir, 'host'), { 'inner/mounts/cache/x': 'x\n' }, { '.leji': 'inner' });
         return path.join(dir, 'host');
      },
      answer: () => ({ state: 'tracked', path: 'inner/mounts/cache/x' }),
      gitEntriesInside: (root) => [root, path.join(root, 'inner')],
      never: (root) => [path.join(root, '.leji')],
      gitRunsIn: (root) => [root],
   },
   {
      name: 'a submodule at .leji',
      make: (dir) => {
         repoWith(path.join(dir, 'sub'), { 'mounts/cache/x': 'x\n' });
         repoWith(path.join(dir, 'host'), {});
         withEnv(configEnv([['protocol.file.allow', 'always']]), () =>
            git(path.join(dir, 'host'), 'submodule', 'add', '-q', path.join(dir, 'sub'), '.leji'),
         );
         return path.join(dir, 'host');
      },
      answer: () => ({ state: 'tracked', path: '.leji/mounts/cache/x' }),
      gitEntriesInside: (root) => [root, path.join(root, '.leji')],
      never: (_root, dir) => [path.join(dir, 'sub')],
      gitRunsIn: (root) => [path.join(root, '.leji')],
   },
   {
      name: '.leji and mounts links that name the root itself',
      make: (dir) => {
         repoWith(path.join(dir, 'host'), {}, { '.leji': '.', mounts: '.' });
         return path.join(dir, 'host');
      },
      answer: () => ({ state: 'tracked', path: '.leji' }),
      gitEntriesInside: (root) => [root],
      never: () => [],
      gitRunsIn: (root) => [root],
   },
   {
      name: 'the same links in a layer below its repository top, tracked there',
      make: (dir) => {
         repoWith(path.join(dir, 'top'), { 'other/x': 'x\n' }, { 'sub/.leji': '.', 'sub/mounts': '.' });
         return path.join(dir, 'top', 'sub');
      },
      answer: () => ({ state: 'tracked', path: '.leji' }),
      gitEntriesInside: (root) => [root],
      never: () => [],
      gitRunsIn: (root) => [path.dirname(root)],
   },
   {
      name: 'the same links, untracked, below a top that tracks a file outside the layer',
      make: (dir) => {
         repoWith(path.join(dir, 'top'), { 'other/x': 'x\n' });
         fs.mkdirSync(path.join(dir, 'top', 'sub'));
         fs.symlinkSync('.', path.join(dir, 'top', 'sub', '.leji'));
         fs.symlinkSync('.', path.join(dir, 'top', 'sub', 'mounts'));
         return path.join(dir, 'top', 'sub');
      },
      answer: () => ({ state: 'none' }),
      gitEntriesInside: (root) => [root],
      never: () => [],
      gitRunsIn: (root) => [path.dirname(root)],
   },
];

test('mounts tracked: the search for the repository stays inside what the containment walk accepted', (t) => {
   if (WINDOWS) return t.skip('the fixtures commit symbolic links and the git recorder is a POSIX shell script');
   for (const c of CONTAINMENT) {
      const dir = tmpdir('leji-mounts-tracked-contain-');
      const root = c.make(dir);
      const recorder = gitRecorder();
      const { result, calls } = withEnv(recorder.env, () => recordFs(() => answerFor(root)));
      assert.deepEqual(result, c.answer(root), c.name);
      assert.ok(calls.length > 0, `${c.name}: the recorder saw the module's calls`);
      for (const { path: p } of calls) {
         for (const barred of c.never(root, dir)) {
            assert.ok(!isUnder(p, barred), `${c.name}: nothing beneath ${barred} is looked at (${p})`);
            if (!barred.startsWith(root + path.sep)) assert.notEqual(p, barred, `${c.name}: ${p} is not looked at`);
         }
      }
      // The one exception, the host's own repository: a `.git` entry is looked for in
      // the root's own ancestors, which are the machine's directories.
      const allowedGitDirs = new Set([...c.gitEntriesInside(root), ...ancestorsOf(root)]);
      for (const { path: p } of calls.filter((c) => path.basename(c.path) === '.git')) {
         assert.ok(
            allowedGitDirs.has(path.dirname(p)),
            `${c.name}: a .git entry is looked for only where allowed (${p})`,
         );
      }
      // A directory above the root is listed only on the path down from a repository top
      // above it, to learn whether it folds case.
      const top = c.gitRunsIn(root, dir)[0]!;
      for (const { path: p } of calls.filter((c) => c.fn === 'readdirSync' && ancestorsOf(root).includes(c.path))) {
         assert.ok(top !== root && (p === top || isUnder(p, top)), `${c.name}: ${p}, above the root, is not listed`);
      }
      const listings = recorder.calls().filter(isListing);
      assert.equal(listings.length, 1, `${c.name}: one listing`);
      assert.ok(
         c.gitRunsIn(root, dir).includes(gitTarget(listings[0]!)),
         `${c.name}: git runs in ${gitTarget(listings[0]!)}`,
      );
   }
});

// --- Folding, then filtering -----------------------------------------------------

test('mounts tracked: a listed path is kept only where each differing component is held by a directory that folds', () => {
   const kept = exported<(listed: string, queried: string[], folds: boolean[]) => boolean>('keptByFold');
   const q = ['sub', '.leji', 'mounts'];
   assert.equal(
      kept('Sub/.leji/mounts/cache/x', q, [false, true, true]),
      false,
      'a variant above the folding role directory',
   );
   assert.equal(kept('sub/.Leji/mounts/cache/x', q, [false, true, true]), true, 'a variant at a folding directory');
   assert.equal(kept('sub/.leji/mounts/Cache/X', q, [false, false, false]), true, 'a variant below the role directory');
   assert.equal(kept('sub/.leji/Mounts/cache/x', q, [false, false, false]), false, 'no folding directory');
   assert.equal(kept('sub/.leji/mounts/cache/x', q, [false, false, false]), true, 'the exact path');
   assert.equal(kept('SUB/.LEJI/MOUNTS/cache/x', q, [true, true, true]), true, 'every directory folding');
});

test('mounts tracked: where only some directories fold, a case variant is refused only below a folding one', () => {
   const forms: [string, string[], string, Answer][] = [
      // `Sub` is held by the top, which keeps case apart.
      ['Sub/.leji/mounts/cache/x', ['sub', 'sub/.leji'], 'folding at the root and at .leji', { state: 'none' }],
      // A guard: `.Leji` is held by the root and `Mounts` by `.leji`, and both fold.
      [
         'sub/.Leji/Mounts/cache/x',
         ['sub', 'sub/.leji'],
         'folding at the root and at .leji',
         { state: 'tracked', path: '.Leji/Mounts/cache/x' },
      ],
      // A guard: `Mounts` is held by `.leji`, which folds.
      [
         'sub/.leji/Mounts/cache/x',
         ['sub/.leji'],
         'folding at .leji',
         { state: 'tracked', path: '.leji/Mounts/cache/x' },
      ],
      // `.Leji` is held by the root, which keeps case apart.
      ['sub/.Leji/mounts/cache/x', ['sub/.leji'], 'folding at .leji', { state: 'none' }],
   ];
   for (const [listed, folding, label, expected] of forms) {
      const top = tmpdir('leji-mounts-tracked-mixed-');
      git(top, 'init', '-q', '-b', 'main');
      fs.mkdirSync(path.join(top, 'sub'));
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: top, input: 'x\n' }).toString().trim();
      git(top, 'update-index', '--add', '--cacheinfo', `100644,${blob},${listed}`);
      const foldingDirs = new Set(folding.map((d) => path.join(top, d)));
      const answer = answerFor(path.join(top, 'sub'), (d) => foldingDirs.has(d));
      assert.deepEqual(answer, expected, `${listed}, ${label}`);
   }
});

// --- The module, called directly -------------------------------------------------

test('mounts tracked: every reader and writer of the store and the cache gives its outcome for files that are not there', (t) => {
   if (WINDOWS) return t.skip('the git recorder is a POSIX shell script');
   const o = committedOrigin('store and cache');
   const root = freshClone(o);
   const { manifest } = loadManifest(root);
   const mount = manifest!.federation!.mounts![0]!;
   const store = path.join(root, '.leji', 'mounts', 'store', STORE_KEY);
   const recorder = gitRecorder();
   withEnv({ ...recorder.env, ...o.env }, () => {
      const rows = mounts.mountStatus(root, manifest!, { checkIntegrity: true });
      assert.equal(rows[0]!.present, false);
      assert.equal(rows[0]!.verified, null);
      assert.equal(rows[0]!.pinReport.reason, 'mount-pin-unavailable');
      const located = mounts.locateMount(root, manifest!, MOUNT);
      assert.equal(located.present, false);
      assert.equal(located.path, null);
      assert.equal(mounts.verifyProjection(root, mount), false);
      assert.deepEqual(mounts.selectComparison(root, mount, 'refs/heads/main'), { reason: 'mount-pin-unavailable' });
      assert.deepEqual(mounts.objectSourceCandidates(root, mount, IDENTITY), { candidates: [], ambiguous: false });
      assert.deepEqual(mounts.retainPinInStore(root, mount, IDENTITY, o.pin), {
         repo: null,
         error: 'the managed store could not be initialized',
      });
      assert.deepEqual(mounts.checkPinReachability(root, mount), {
         state: 'unknown',
         witnessRef: 'refs/heads/main',
         detail: 'the managed store could not be initialized',
      });
   });
   for (const call of recorder.calls()) {
      const target = gitTarget(call);
      assert.ok(
         target !== store && !isUnder(target, store),
         `no git runs in the tracked store: ${call.args.join(' ')}`,
      );
   }
   // Asked once per operation: three mounts, one listing.
   const three = {
      ...manifest!,
      federation: { mounts: ['a', 'b', 'c'].map((name) => ({ ...mount, name })) },
   };
   const counted = gitRecorder();
   withEnv(counted.env, () => mounts.mountStatus(root, three as NonNullable<typeof manifest>));
   assert.equal(counted.calls().filter(isListing).length, 1);
});

test('mounts tracked: every git process of the role starts with the role values and without the pathspec variables', async (t) => {
   if (WINDOWS) return t.skip('the git recorder is a POSIX shell script');
   const recorder = gitRecorder();
   const inherited = Object.fromEntries(PATHSPEC_VARIABLES.map((v) => [v, '1']));
   await plainRun({ ...recorder.env, ...inherited });
   // The role's runner is the one that starts git with `--no-replace-objects`; the host
   // repository's own queries (`lib/git.ts`) are another module's.
   const calls = recorder.calls().filter((c) => c.args[0] === '--no-replace-objects');
   assert.ok(calls.length > 10, 'the plain run starts the role git');
   for (const act of ['ls-files', 'fetch', 'update-ref', 'merge-base']) {
      assert.ok(
         calls.some((c) => c.args.includes(act)),
         `the run covers \`git ${act}\``,
      );
   }
   for (const call of calls) {
      assert.deepEqual(call.args.slice(0, ROLE_GIT_PREFIX.length), ROLE_GIT_PREFIX, call.args.join(' '));
      assert.deepEqual(call.env, ['unset', 'unset', 'unset', 'unset'], call.args.join(' '));
   }
});

test('mounts tracked: an inherited pathspec variable in any case is removed on Windows', () => {
   const without =
      exported<(env: Record<string, string>, platform: string) => Record<string, string>>('withoutPathspecVariables');
   const inherited = { git_literal_pathspecs: '1', Git_Icase_Pathspecs: '1', GIT_GLOB_PATHSPECS: '1', Path: 'p' };
   assert.deepEqual(without(inherited, 'win32'), { Path: 'p' }, 'Windows reads a name without regard to case');
   assert.deepEqual(
      without(inherited, 'linux'),
      { git_literal_pathspecs: '1', Git_Icase_Pathspecs: '1', Path: 'p' },
      'elsewhere a name in another case is another variable, which git does not read',
   );
});

test('mounts tracked: an inherited GIT_ALLOW_PROTOCOL reaches git without ext', () => {
   // Git reads this list in place of the protocol configuration, so an `ext` entry in it
   // would reopen the transport the role's values close. What git would be started with
   // is read where the runner starts it, and no git runs.
   const childProcess = require('node:child_process') as Record<string, unknown>;
   const original = childProcess.execFileSync;
   const reached: (string | undefined)[] = [];
   childProcess.execFileSync = (_file: unknown, _args: unknown, opts: { env: NodeJS.ProcessEnv }): Buffer => {
      reached.push(opts.env.GIT_ALLOW_PROTOCOL);
      return Buffer.alloc(0);
   };
   Module.syncBuiltinESMExports();
   try {
      for (const inherited of ['file:ext:https', 'ext']) {
         withEnv({ GIT_ALLOW_PROTOCOL: inherited }, () => mounts.runGit(['version']));
      }
   } finally {
      childProcess.execFileSync = original;
      Module.syncBuiltinESMExports();
   }
   assert.deepEqual(
      reached,
      ['file:https', ''],
      'the other entries stay in order, and a list of ext alone allows nothing',
   );
});

// --- A layer whose mounts directory the machine made ----------------------------

/** Every command, in order, on a clone whose store and cache the first one makes. */
const PLAIN_COMMANDS: string[][] = [
   ['mounts', 'hydrate', '--fetch', '--json'],
   ['mounts', 'status', '--json'],
   ['mounts', 'status', '--check-integrity', '--json'],
   ['mounts', 'locate', MOUNT, '--json'],
   ['mounts', 'update-pin', MOUNT, '--json'],
   ['mounts', 'update-pin', MOUNT, '--fetch', '--json'],
   ['mounts', 'hydrate', '--json'],
   ['validate', '--json'],
   ['validate', '--federation=available', '--json'],
   ['conformance', '--federation=verify', '--json'],
];

/** A plain clone of the committed host, given one with the review horizon `reviewAfter`,
 * and the variables that serve its source. */
function plainClone(reviewAfter?: string): { root: string; env: Env } {
   const dir = tmpdir('leji-mounts-tracked-plain-');
   const { sibling, pin } = makeSibling(dir);
   const origin = path.join(dir, 'origin');
   makeLayer(origin, pin, reviewAfter);
   commitAll(origin, []);
   const root = path.join(dir, 'clone');
   git(dir, 'clone', '-q', origin, root);
   return { root, env: sourceEnv(sibling) };
}

/** The plain clone and the outputs of every command on it, with the per-run root, the
 * times and the count of passed review horizons written as placeholders. */
async function plainRun(extra: Env, root?: string, env?: Env): Promise<Record<string, Ran>> {
   let sourceVars = env;
   if (root === undefined) ({ root, env: sourceVars } = plainClone());
   const out: Record<string, Ran> = {};
   const scrub = (s: string): string =>
      s
         .split(root!)
         .join('<ROOT>')
         .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<TIME>')
         .replace(/(\d+ horizon\(s\) declared, )\d+( expired)/g, '$1<EXPIRED>$2');
   for (const args of PLAIN_COMMANDS) {
      const r = await cli([...args, '--root', root], { ...sourceVars, ...extra });
      out[args.join(' ')] = { code: r.code, stdout: scrub(r.stdout), stderr: scrub(r.stderr) };
   }
   return out;
}

async function assertPlainPins(root: string | undefined, env: Env | undefined, extra: Env): Promise<void> {
   const got = await plainRun(extra, root, env);
   assert.deepEqual(Object.keys(got), Object.keys(PLAIN_PINS));
   for (const [command, ran] of Object.entries(got)) assert.deepEqual(ran, PLAIN_PINS[command], command);
}

test('mounts tracked: a layer whose mounts directory the machine made gives every pinned outcome', async () => {
   await assertPlainPins(undefined, undefined, {});
});

test('mounts tracked: a review horizon that has passed changes no pinned outcome', async () => {
   const { root, env } = plainClone('2020-01-01');
   await assertPlainPins(root, env, {});
});

/** Each command's exit and output on the plain clone: the outcomes the guard leaves as
 * they are. */
const PLAIN_PINS: Record<string, Ran> = {
   'mounts hydrate --fetch --json': {
      code: 0,
      stdout:
         '{\n  "command": "mounts hydrate",\n  "ok": true,\n  "outcomes": [\n    {\n      "name": "acme-product-context",\n      "status": "hydrated",\n      "cacheKey": "0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68",\n      "objectSource": "store",\n      "storeFetched": true\n    }\n  ],\n  "findings": []\n}',
      stderr: '',
   },
   'mounts status --json': {
      code: 0,
      stdout:
         '{\n  "command": "mounts status",\n  "mounts": [\n    {\n      "name": "acme-product-context",\n      "sourceIdentity": "https://github.com/acme/product-context",\n      "pin": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n      "trackingRef": "refs/heads/main",\n      "present": true,\n      "verified": null,\n      "pinReport": {\n        "state": "up-to-date",\n        "behind": 0,\n        "ahead": 0,\n        "comparedRef": "refs/heads/main",\n        "comparisonRepository": "managed-store",\n        "witnessProvenance": "managed",\n        "ancestryComplete": true,\n        "observedAt": "<TIME>"\n      }\n    }\n  ],\n  "findings": []\n}',
      stderr: '',
   },
   'mounts status --check-integrity --json': {
      code: 0,
      stdout:
         '{\n  "command": "mounts status",\n  "mounts": [\n    {\n      "name": "acme-product-context",\n      "sourceIdentity": "https://github.com/acme/product-context",\n      "pin": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n      "trackingRef": "refs/heads/main",\n      "present": true,\n      "verified": true,\n      "pinReport": {\n        "state": "up-to-date",\n        "behind": 0,\n        "ahead": 0,\n        "comparedRef": "refs/heads/main",\n        "comparisonRepository": "managed-store",\n        "witnessProvenance": "managed",\n        "ancestryComplete": true,\n        "observedAt": "<TIME>"\n      }\n    }\n  ],\n  "findings": []\n}',
      stderr: '',
   },
   'mounts locate acme-product-context --json': {
      code: 0,
      stdout:
         '{\n  "command": "mounts locate",\n  "name": "acme-product-context",\n  "sourceIdentity": "https://github.com/acme/product-context",\n  "pin": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n  "present": true,\n  "verified": true,\n  "path": "<ROOT>/.leji/mounts/cache/0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68/projection"\n}',
      stderr: '',
   },
   'mounts update-pin acme-product-context --json': {
      code: 0,
      stdout:
         '{\n  "command": "mounts update-pin",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  },\n  "mount": {\n    "name": "acme-product-context",\n    "sourceIdentity": "https://github.com/acme/product-context",\n    "trackingRef": "refs/heads/main",\n    "from": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n    "to": "320b0d9ba09c517b35975ae431fbd32847dfd023"\n  },\n  "pinReport": {\n    "state": "up-to-date",\n    "behind": 0,\n    "ahead": 0,\n    "comparedRef": "refs/heads/main",\n    "comparisonRepository": "managed-store",\n    "witnessProvenance": "managed",\n    "ancestryComplete": true,\n    "observedAt": "<TIME>"\n  },\n  "action": "unchanged",\n  "override": false\n}',
      stderr: '',
   },
   'mounts update-pin acme-product-context --fetch --json': {
      code: 0,
      stdout:
         '{\n  "command": "mounts update-pin",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  },\n  "mount": {\n    "name": "acme-product-context",\n    "sourceIdentity": "https://github.com/acme/product-context",\n    "trackingRef": "refs/heads/main",\n    "from": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n    "to": "320b0d9ba09c517b35975ae431fbd32847dfd023"\n  },\n  "pinReport": {\n    "state": "up-to-date",\n    "behind": 0,\n    "ahead": 0,\n    "comparedRef": "refs/heads/main",\n    "comparisonRepository": "managed-store",\n    "witnessProvenance": "managed",\n    "ancestryComplete": true,\n    "observedAt": "<TIME>"\n  },\n  "action": "unchanged",\n  "override": false\n}',
      stderr: '',
   },
   'mounts hydrate --json': {
      code: 0,
      stdout:
         '{\n  "command": "mounts hydrate",\n  "ok": true,\n  "outcomes": [\n    {\n      "name": "acme-product-context",\n      "status": "cached",\n      "cacheKey": "0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68"\n    }\n  ],\n  "findings": []\n}',
      stderr: '',
   },
   'validate --json': {
      code: 0,
      stdout:
         '{\n  "command": "validate",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  }\n}',
      stderr: '',
   },
   'validate --federation=available --json': {
      code: 0,
      stdout:
         '{\n  "command": "validate --federation=available",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  }\n}',
      stderr: '',
   },
   'conformance --federation=verify --json': {
      code: 0,
      stdout:
         '{\n  "command": "conformance",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  },\n  "claimedLevel": "federated",\n  "verifiedLevel": "federated",\n  "processAttested": 4,\n  "items": [\n    {\n      "id": "manifest-valid",\n      "level": "core",\n      "description": "leji.json at the repository root, valid against the manifest schema",\n      "status": "pass"\n    },\n    {\n      "id": "git",\n      "level": "core",\n      "description": "the context layer lives in a git repository, versioned with the work it describes",\n      "status": "pass"\n    },\n    {\n      "id": "boot-profile",\n      "level": "core",\n      "description": "a boot profile at the declared path covering identity, loading, and posture",\n      "status": "pass"\n    },\n    {\n      "id": "categories",\n      "level": "core",\n      "description": "at least domain or system mapped and populated with at least one intent document, plus decisions with a real record",\n      "status": "pass"\n    },\n    {\n      "id": "owner",\n      "level": "core",\n      "description": "a named primary owner",\n      "status": "pass"\n    },\n    {\n      "id": "vendor-redirects",\n      "level": "core",\n      "description": "vendor entrypoint files, if present, redirect to the boot profile",\n      "status": "pass"\n    },\n    {\n      "id": "index-current",\n      "level": "indexed",\n      "description": "a generated context index, current with the tree",\n      "status": "pass"\n    },\n    {\n      "id": "changelog",\n      "level": "indexed",\n      "description": "a machine-readable changelog; layer changes append entries",\n      "status": "pass"\n    },\n    {\n      "id": "review-gate",\n      "level": "governed",\n      "description": "layer changes ride the repository\'s review gate; people approve",\n      "status": "manual"\n    },\n    {\n      "id": "agent-profiles",\n      "level": "governed",\n      "description": "agent profiles (at least a core profile) valid against the profile schema",\n      "status": "pass"\n    },\n    {\n      "id": "ci-validates",\n      "level": "governed",\n      "description": "CI validates the surface: manifest, index currency, changelog discipline, profiles",\n      "status": "manual"\n    },\n    {\n      "id": "freshness-declared",\n      "level": "governed",\n      "description": "freshness horizons are declared and checked (report-only is acceptable)",\n      "status": "pass",\n      "detail": "1 horizon(s) declared, <EXPIRED> expired"\n    },\n    {\n      "id": "consumed-externally",\n      "level": "federated",\n      "description": "the context layer is consumed by at least one other repository as a pinned mount",\n      "status": "manual"\n    },\n    {\n      "id": "stale-pin-reporting",\n      "level": "federated",\n      "description": "stale-pin reporting is in place",\n      "status": "manual"\n    },\n    {\n      "id": "sibling-mounts",\n      "level": "federated",\n      "description": "sibling layers are declared as pinned mounts: a normalized source and a full commit pin, ownership intact",\n      "status": "pass"\n    },\n    {\n      "id": "pin-reachable",\n      "level": "federated",\n      "description": "each mount\'s pin is reachable from an advertised ref of its source",\n      "status": "pass"\n    },\n    {\n      "id": "mount-routing",\n      "level": "federated",\n      "description": "each mount carries routing metadata: categories, plus topics or requiredWhen",\n      "status": "pass"\n    },\n    {\n      "id": "mount-discovery",\n      "level": "federated",\n      "description": "the boot profile carries a mount-surfacing block entry for every declared sibling, and the generated index carries the `mounts` routing array (enforced by index currency); what each sibling carries and when to read it are authored task language, whose fidelity to the declaration is the team\'s to attest",\n      "status": "pass"\n    }\n  ]\n}',
      stderr: '',
   },
};
