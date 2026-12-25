import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
   type HandoffIo,
   defaultHandoffIo,
   handoffIoWithProbeGrace,
   offerMcpInstall,
   plainResult,
   resolveStartHost,
} from '../dist/commands/init.js';
import { checkDocument, colorDecision, shellQuote } from '../dist/commands/preflight.js';
import {
   type Check,
   type PreflightResult,
   detectEcosystem,
   ensureLocalHook,
   hookStatus,
   offerPreflightFixes,
   renderPreflight,
   runPreflight,
} from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';
import { withStubHosts } from './helpers/stub-host.ts';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const exampleDir = path.resolve(testDir, '..', '..', '..', 'examples', 'monorepo');

const temps: string[] = [];

function tmpdir(prefix = 'leji-preflight-'): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The bin shim a Node package manager's install puts in the tree. The probe executes
 * this file directly, so every Node case that expects a version has to have it. */
function installNodeBin(dir: string): string {
   const binDir = path.join(dir, 'node_modules', '.bin');
   fs.mkdirSync(binDir, { recursive: true });
   const abs = path.join(binDir, 'leji');
   fs.writeFileSync(abs, '#!/bin/sh\necho 1.4.0\n', { mode: 0o755 });
   return abs;
}

/** A committed example layer in its own git repository: the shape every hook class
 * is derived from. */
function gitLayer(prefix: string): string {
   const dir = tmpdir(prefix);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   copyTree(exampleDir, dir);
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: dir });
   return dir;
}

const MANIFEST = { leji: '1.0', bootProfilePath: 'docs/boot-profile.md' } as never;

const CLAUDE_HOST = { id: 'claude-code', bin: 'claude', name: 'Claude Code' };
const CODEX_HOST = { id: 'codex', bin: 'codex', name: 'Codex' };
const host = (id: string, name: string): never =>
   ({
      id,
      name,
      strength: 'confirmed',
      onPath: true,
      inRepo: false,
      userConfig: false,
      adapter: null,
   }) as never;
const DETECTED_CLAUDE = host('claude-code', 'Claude Code');
const DETECTED_CODEX = host('codex', 'Codex');
const DETECTED_CURSOR = host('cursor', 'Cursor');
const DETECTED_COPILOT = host('copilot', 'GitHub Copilot');

type RunResult = {
   error?: Error;
   status?: number | null;
   signal?: NodeJS.Signals | null;
   stdout?: string;
   timedOut?: boolean;
};
type RunOpts = {
   quiet: boolean;
   capture?: boolean;
   timeoutMs?: number;
   maxBytes?: number;
   env?: Record<string, string>;
};

/** A scripted IO: `results` answers each `run` in order (the last one repeats), and
 * every call is recorded so a probe's argv, cwd, and bounds can be asserted. */
function fakeIo(results: RunResult[] = [{ status: 0, stdout: '1.4.0\n' }], answers: string[] = ['y']) {
   const runs: { bin: string; args: string[]; cwd?: string; opts: RunOpts }[] = [];
   const questions: string[] = [];
   let i = 0;
   const io = {
      async readLine(q: string): Promise<string> {
         questions.push(q);
         return answers.length > 1 ? (answers.shift() as string) : answers[0];
      },
      launch(): RunResult {
         throw new Error('the preflight never launches');
      },
      run(bin: string, args: string[], cwd: string | undefined, opts: RunOpts): RunResult {
         runs.push({ bin, args, cwd, opts });
         const r = results[Math.min(i, results.length - 1)];
         i++;
         return r;
      },
   };
   return { io: io as never, runs, questions };
}

const byId = (checks: Check[], id: string): Check => {
   const c = checks.find((x) => x.id === id);
   assert.ok(c, `no ${id} check`);
   return c;
};

function preflight(dir: string, io: never, opts: { host?: unknown; detected?: unknown[] } = {}): PreflightResult {
   return runPreflight({
      root: dir,
      manifest: MANIFEST,
      host: (opts.host ?? null) as never,
      detected: (opts.detected ?? []) as never,
      report: detectEcosystem(dir),
      io,
   });
}

// --- hookStatus: one class per ownership -------------------------------------

test('hookStatus: an ordinary clone with no hook is personal and absent', () => {
   const dir = gitLayer('leji-preflight-hook-');
   const s = hookStatus(dir, ['leji']);
   assert.equal(s.ownership, 'personal');
   assert.equal(s.state, 'absent');
   assert.equal(s.path, '.git/hooks/pre-commit');
   assert.equal(s.managed, 'file');
});

test('hookStatus: leji-managed hook reads current; a foreign one reads foreign', () => {
   const dir = gitLayer('leji-preflight-hook-current-');
   ensureLocalHook(dir, ['leji']);
   assert.equal(hookStatus(dir, ['leji']).state, 'current');
   fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho mine\n');
   const foreign = hookStatus(dir, ['leji']);
   assert.equal(foreign.state, 'foreign');
   assert.equal(foreign.ownership, 'personal', 'still per clone, whoever wrote it');
});

test('hookStatus: husky is SHARED (committed), not personal', () => {
   const dir = gitLayer('leji-preflight-hook-husky-');
   execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: dir });
   const s = hookStatus(dir, ['leji']);
   assert.equal(s.ownership, 'shared');
   assert.equal(s.state, 'absent');
   assert.equal(s.path, '.husky/pre-commit');
   assert.equal(s.managed, 'block');
});

test('hookStatus: a core.hooksPath inside the worktree is shared', () => {
   const dir = gitLayer('leji-preflight-hook-githooks-');
   execFileSync('git', ['config', 'core.hooksPath', 'githooks'], { cwd: dir });
   const s = hookStatus(dir, ['leji']);
   assert.equal(s.ownership, 'shared');
   assert.equal(s.path, 'githooks/pre-commit');
});

test('hookStatus: a hooks path under $HOME is external and reported only', () => {
   const dir = gitLayer('leji-preflight-hook-global-');
   const outside = tmpdir('leji-preflight-globalhooks-');
   execFileSync('git', ['config', 'core.hooksPath', outside], { cwd: dir });
   const s = hookStatus(dir, ['leji']);
   assert.equal(s.ownership, 'external');
   const c = byId(preflight(dir, fakeIo().io).checks, 'hook');
   assert.equal(c.status, 'missing');
   assert.equal(c.fix?.[0], '# >>> leji hooks (managed) >>>', 'the block is the fix');
   assert.ok(!(c.fix ?? []).join('\n').includes('#!/bin/sh'), 'the block, not a whole hook file');
   assert.equal(fs.existsSync(path.join(outside, 'pre-commit')), false, 'nothing was written there');
});

test('hookStatus: a linked worktree resolves the shared hooks dir as personal', () => {
   const dir = tmpdir('leji-preflight-worktree-');
   const main = path.join(dir, 'main');
   fs.mkdirSync(main, { recursive: true });
   execFileSync('git', ['init', '-q'], { cwd: main });
   copyTree(exampleDir, main);
   execFileSync('git', ['add', '-A'], { cwd: main });
   execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: main });
   execFileSync('git', ['worktree', 'add', '-q', path.join(dir, 'wt')], { cwd: main });
   const wt = path.join(dir, 'wt');
   const s = hookStatus(wt, ['leji']);
   // The hooks git runs live in the COMMON dir, outside this worktree. It is still
   // per-clone state, but the writer refuses everything outside the repository root,
   // so it is reported rather than offered.
   assert.equal(s.ownership, 'outside-root');
   assert.equal(s.state, 'absent');
   const row = byId(preflight(wt, fakeIo().io).checks, 'hook');
   assert.equal(row.status, 'missing');
   assert.match(row.detail, /hooks dir is outside this worktree/);
   assert.equal(row.fix?.[0], '# >>> leji hooks (managed) >>>', 'the block is the fix');
   assert.ok(!(row.fix ?? []).join('\n').includes('#!/bin/sh'), 'the block, not a whole hook file');
});

test('a linked worktree is never offered the hook, and nothing is written for it', async () => {
   const dir = tmpdir('leji-preflight-worktree-offer-');
   const main = path.join(dir, 'main');
   fs.mkdirSync(main, { recursive: true });
   execFileSync('git', ['init', '-q'], { cwd: main });
   copyTree(exampleDir, main);
   execFileSync('git', ['add', '-A'], { cwd: main });
   execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: main });
   execFileSync('git', ['worktree', 'add', '-q', path.join(dir, 'wt')], { cwd: main });
   const wt = path.join(dir, 'wt');
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }], ['y']);
   const result = preflight(wt, f.io);
   assert.equal(result.hook.ownership, 'outside-root');
   await offerPreflightFixes({ root: wt, host: null, result, runner: ['leji'], interactive: true, io: f.io });
   assert.equal(f.questions.length, 0, 'a target outside the worktree is never offered');
   assert.equal(fs.existsSync(path.join(main, '.git', 'hooks', 'pre-commit')), false);
});

test('hookStatus: a directory that is not a git repository answers no-git', () => {
   const s = hookStatus(tmpdir('leji-preflight-nogit-'), ['leji']);
   assert.equal(s.ownership, 'no-git');
   assert.equal(s.path, '');
});

// --- hookStatus: what stands in a pre-commit that already exists -------------------

/** The block for the plain `leji` on PATH, from its committed golden. */
const BLOCK = fs.readFileSync(
   path.resolve(testDir, '..', '..', '..', 'fixtures', 'ci-goldens', 'husky-fallback.sh'),
   'utf8',
);
const PYTHON_HOOK = '#!/usr/bin/env python3\nprint("mine")\n';

/** A layer whose pre-commit at `rel` holds `body`, with `core.hooksPath` set when given. */
function layerWithHook(prefix: string, rel: string, body: string, hooksPath?: string): string {
   const dir = gitLayer(prefix);
   if (hooksPath !== undefined) execFileSync('git', ['config', 'core.hooksPath', hooksPath], { cwd: dir });
   fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
   fs.writeFileSync(path.join(dir, rel), body, { mode: 0o755 });
   return dir;
}

test('hookStatus: a hook carrying the block reads current, in a hooks-path directory and in .git/hooks', () => {
   for (const [rel, hooksPath] of [
      ['githooks/pre-commit', 'githooks'],
      ['.git/hooks/pre-commit', undefined],
   ] as const) {
      const dir = layerWithHook('leji-preflight-hook-block-', rel, `#!/bin/sh\n${BLOCK}\necho mine\n`, hooksPath);
      const s = hookStatus(dir, ['leji']);
      assert.equal(s.state, 'current', rel);
      assert.equal(s.managed, 'block', rel);
      assert.equal(s.nonShell, false, rel);
      assert.equal(byId(preflight(dir, fakeIo().io).checks, 'hook').status, 'ok', rel);
   }
});

test('hookStatus: a hook running the gates without the block reads current, personal and shared alike', () => {
   const gates = "#!/bin/sh\n'leji' validate || exit 1\n'leji' index --check || exit 1\n";
   for (const [rel, hooksPath, ownership] of [
      ['githooks/pre-commit', 'githooks', 'shared'],
      ['.git/hooks/pre-commit', undefined, 'personal'],
   ] as const) {
      const dir = layerWithHook('leji-preflight-hook-gates-', rel, gates, hooksPath);
      const s = hookStatus(dir, ['leji']);
      assert.deepEqual([s.ownership, s.state, s.managed, s.nonShell], [ownership, 'current', 'none', false], rel);
      const row = byId(preflight(dir, fakeIo().io).checks, 'hook');
      assert.equal(row.status, 'ok', rel);
      assert.equal(row.detail, `runs leji checks from its own lines: ${rel}`);
      assert.equal(row.fix, null, rel);
   }
});

test('hookStatus: a hook whose guarded read fails after the first one succeeded gets the answer of any other hook', () => {
   const gates = '#!/bin/sh\nleji validate\nleji index --check\n';
   const dir = layerWithHook('leji-preflight-hook-eio-', '.git/hooks/pre-commit', gates);
   assert.equal(hookStatus(dir, ['leji']).managed, 'none');
   // The guarded read is the only one made through a descriptor.
   const nodeFs = createRequire(import.meta.url)('node:fs') as Record<string, unknown>;
   const readFileSync = nodeFs.readFileSync as (...args: unknown[]) => unknown;
   nodeFs.readFileSync = (...args: unknown[]): unknown => {
      if (typeof args[0] === 'number') throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      return readFileSync(...args);
   };
   Module.syncBuiltinESMExports();
   try {
      const s = hookStatus(dir, ['leji']);
      assert.deepEqual([s.ownership, s.state, s.managed], ['personal', 'foreign', 'block']);
   } finally {
      nodeFs.readFileSync = readFileSync;
      Module.syncBuiltinESMExports();
   }
});

test("hookStatus: a personal shell hook of the clone's own names the command that adds the block", () => {
   const dir = layerWithHook('leji-preflight-hook-own-', '.git/hooks/pre-commit', '#!/bin/sh\necho mine\n');
   const row = byId(preflight(dir, fakeIo().io).checks, 'hook');
   assert.equal(row.status, 'missing');
   assert.equal(row.detail, 'not leji-managed; add the block to .git/hooks/pre-commit');
   assert.deepEqual(row.fix, ['leji ci --hooks']);
   assert.equal(row.fixKind, 'command');
});

test('hookStatus: a personal Python hook is not shell, and its row carries the block to paste', () => {
   const dir = layerWithHook('leji-preflight-hook-py-', '.git/hooks/pre-commit', PYTHON_HOOK);
   const s = hookStatus(dir, ['leji']);
   assert.equal(s.state, 'foreign');
   assert.equal(s.nonShell, true);
   assert.equal(s.snippet, BLOCK);
   const row = byId(preflight(dir, fakeIo().io).checks, 'hook');
   assert.equal(row.status, 'missing');
   assert.equal(row.detail, 'not leji-managed; add the block to .git/hooks/pre-commit');
   assert.deepEqual(row.fix, BLOCK.split('\n'));
   assert.equal(row.fixKind, 'snippet');
});

test('hookStatus: a shared Python hook is a shared gap whose fix is the block', () => {
   const dir = layerWithHook('leji-preflight-hook-shared-py-', 'githooks/pre-commit', PYTHON_HOOK, 'githooks');
   const row = byId(preflight(dir, fakeIo().io).checks, 'hook');
   assert.equal(row.status, 'shared-gap');
   assert.equal(row.detail, 'not leji-managed; add the block to githooks/pre-commit');
   assert.deepEqual(row.fix, BLOCK.split('\n'));
   assert.equal(row.fixKind, 'snippet');
});

test('hookStatus: a shared Python hook carrying both markers is never ok, since leji will not write it', () => {
   const body = `#!/usr/bin/env python3\n${BLOCK}print("mine")\n`;
   const dir = layerWithHook('leji-preflight-hook-shared-py-block-', 'githooks/pre-commit', body, 'githooks');
   const s = hookStatus(dir, ['leji']);
   assert.equal(s.state, 'foreign');
   assert.equal(s.nonShell, true);
   const row = byId(preflight(dir, fakeIo().io).checks, 'hook');
   assert.equal(row.status, 'shared-gap');
   assert.equal(row.detail, 'not leji-managed; add the block to githooks/pre-commit');
   assert.deepEqual(row.fix, BLOCK.split('\n'));
   assert.equal(row.fixKind, 'snippet');
});

test("hookStatus: managed is file for leji's standalone hook and block for a merged one", () => {
   const dir = gitLayer('leji-preflight-hook-managed-');
   ensureLocalHook(dir, ['leji']);
   const standalone = hookStatus(dir, ['leji']);
   assert.equal(standalone.state, 'current');
   assert.equal(standalone.managed, 'file');
   fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho mine\n');
   ensureLocalHook(dir, ['leji']);
   const merged = hookStatus(dir, ['leji']);
   assert.equal(merged.state, 'current');
   assert.equal(merged.managed, 'block');
});

test('hookStatus: under husky, a start marker with no end marker is not a block', () => {
   const body = '#!/bin/sh\n# >>> leji hooks (managed) >>>\nnpm test\n';
   const s = hookStatus(layerWithHook('leji-preflight-hook-husky-stray-', '.husky/pre-commit', body, '.husky/_'), [
      'leji',
   ]);
   assert.equal(s.state, 'foreign');
});

test('hookStatus: under husky, the #! line is never judged, since husky runs the hook through sh', () => {
   const s = hookStatus(layerWithHook('leji-preflight-hook-husky-py-', '.husky/pre-commit', PYTHON_HOOK, '.husky/_'), [
      'leji',
   ]);
   assert.equal(s.state, 'foreign');
   assert.equal(s.nonShell, false);
});

// --- the version probe --------------------------------------------------------

test('cli: an undeclared repository is a SHARED gap carrying the declare command', () => {
   const dir = gitLayer('leji-preflight-cli-undeclared-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","packageManager":"pnpm@9.0.0"}\n');
   const { checks, ready } = preflight(dir, fakeIo([{ error: new Error('spawn leji ENOENT') }]).io);
   const cli = byId(checks, 'cli');
   assert.equal(cli.status, 'shared-gap');
   assert.deepEqual(cli.fix, ['pnpm add -D @leji-org/leji']);
   assert.equal(ready, false, 'a shared cli gap still leaves the clone unready');
});

test('cli: an undeclared repository names an ambient leji as your own install', () => {
   const dir = gitLayer('leji-preflight-cli-ambient-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app"}\n');
   const { checks } = preflight(dir, fakeIo([{ status: 0, stdout: '1.4.0\n' }]).io);
   const cli = byId(checks, 'cli');
   assert.equal(cli.status, 'shared-gap');
   assert.match(cli.detail, /not declared here \(PATH has your own 1\.4\.0\)/);
});

test('cli: a declared Node CLI is probed by executing the installed shim, never through a manager', () => {
   const dir = gitLayer('leji-preflight-cli-ok-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
   fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
   const binAbs = installNodeBin(dir);
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }]);
   const { checks, ready } = preflight(dir, f.io);
   const cli = byId(checks, 'cli');
   assert.equal(cli.status, 'ok');
   assert.equal(cli.detail, '1.4.0 (node_modules/.bin/leji)');
   assert.equal(cli.fix, null);
   // The shim itself, by absolute path: no `pnpm exec`, no `npx`, no shell.
   assert.equal(f.runs[0].bin, binAbs);
   assert.deepEqual(f.runs[0].args, ['--version']);
   assert.equal(f.runs[0].cwd, path.resolve(dir), 'the probe runs in the repository root');
   assert.equal(f.runs[0].opts.capture, true);
   assert.equal(f.runs[0].opts.quiet, true);
   assert.equal(f.runs[0].opts.timeoutMs, 10000);
   assert.equal(f.runs[0].opts.maxBytes, 4096);
   // The environment REPLACES this process's: no inherited PATH, no HOME of the user's.
   const env = f.runs[0].opts.env as Record<string, string>;
   assert.ok(env, 'the probe passes an environment');
   assert.equal(env.PATH, path.dirname(process.execPath));
   assert.notEqual(env.HOME, process.env.HOME);
   for (const leaked of ['NODE_OPTIONS', 'npm_config_registry', 'LD_PRELOAD']) {
      assert.equal(env[leaked], undefined, `${leaked} must not reach the probe`);
   }
   // The clone still has no hook, so one ok row is not readiness.
   assert.equal(ready, false);
   assert.equal(byId(checks, 'hook').status, 'missing');
});

test('cli: a Node repository with no installed shim is missing, and no manager is ever run', () => {
   const dir = gitLayer('leji-preflight-cli-nobin-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
   fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }]);
   const cli = byId(preflight(dir, f.io).checks, 'cli');
   assert.equal(cli.status, 'missing');
   assert.equal(cli.detail, 'not installed yet (node_modules/.bin/leji)');
   assert.deepEqual(cli.fix, ['npm install', 'npx --no-install @leji-org/leji --version']);
   // Nothing was executed at all: a missing shim is answered from the filesystem.
   assert.equal(f.runs.length, 0, 'no probe runs when the shim is absent');
});

test('cli: a shim resolving outside the repository is refused rather than executed', () => {
   const dir = gitLayer('leji-preflight-cli-escape-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
   fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
   const outside = tmpdir('leji-preflight-outside-');
   const target = path.join(outside, 'leji');
   fs.writeFileSync(target, '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
   const binDir = path.join(dir, 'node_modules', '.bin');
   fs.mkdirSync(binDir, { recursive: true });
   fs.symlinkSync(target, path.join(binDir, 'leji'));
   const f = fakeIo([{ status: 0, stdout: '9.9.9\n' }]);
   const cli = byId(preflight(dir, f.io).checks, 'cli');
   assert.equal(cli.status, 'missing', 'a shim pointing out of the repository is not the declared CLI');
   assert.equal(f.runs.length, 0);
});

test('cli: uv probes with --no-sync and go probes with the offline, sanitized environment', () => {
   const uvDir = gitLayer('leji-preflight-cli-uv-');
   fs.writeFileSync(path.join(uvDir, 'pyproject.toml'), '[project]\nname = "app"\ndependencies = ["leji"]\n');
   fs.writeFileSync(path.join(uvDir, 'uv.lock'), 'version = 1\n');
   const uv = fakeIo([{ status: 0, stdout: '1.4.0\n' }]);
   preflight(uvDir, uv.io);
   assert.deepEqual(uv.runs[0].args, ['run', '--no-sync', 'leji', '--version'], 'uv never syncs to answer a probe');

   const goDir = gitLayer('leji-preflight-cli-go-');
   fs.writeFileSync(
      path.join(goDir, 'go.mod'),
      'module example.com/app\n\ngo 1.24\n\ntool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n',
   );
   const go = fakeIo([{ status: 0, stdout: '1.4.0\n' }]);
   preflight(goDir, go.io);
   assert.deepEqual(go.runs[0].args, ['tool', 'leji', '--version']);
   const goEnv = go.runs[0].opts.env as Record<string, string>;
   assert.equal(goEnv.GOFLAGS, '-mod=readonly');
   assert.equal(goEnv.GOTOOLCHAIN, 'local');
   assert.equal(goEnv.GOPROXY, 'off');
   assert.equal(goEnv.GOWORK, 'off', 'a workspace file must not redirect the probe');
   // A manager has to be found on PATH, so PATH and HOME survive; nothing else does.
   assert.equal(goEnv.PATH, process.env.PATH);
   for (const leaked of ['NODE_OPTIONS', 'LD_PRELOAD', 'GOPRIVATE']) {
      assert.equal(goEnv[leaked], undefined, `${leaked} must not reach the probe`);
   }
});

test('cli: every probe failure fails CLOSED, with the manager install line', () => {
   const dir = gitLayer('leji-preflight-cli-closed-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
   fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
   installNodeBin(dir);
   const failures: RunResult[] = [
      { error: new Error('spawn npx ENOENT') }, // never started
      { error: new Error('ETIMEDOUT'), status: null, signal: 'SIGTERM' }, // timed out
      { status: 1, stdout: '' }, // ran, failed
      { status: 0, stdout: 'leji version one\n' }, // malformed
      { status: 0, stdout: '\n' }, // empty
   ];
   for (const outcome of failures) {
      const cli = byId(preflight(dir, fakeIo([outcome]).io).checks, 'cli');
      assert.equal(cli.status, 'missing', JSON.stringify(outcome));
      assert.deepEqual(cli.fix, ['npm install', 'npx --no-install @leji-org/leji --version']);
   }
});

test('cli: a resolved CLI below the spec line minimum is missing, not ok', () => {
   const dir = gitLayer('leji-preflight-cli-old-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
   installNodeBin(dir);
   const cli = byId(preflight(dir, fakeIo([{ status: 0, stdout: '0.9.3\n' }]).io).checks, 'cli');
   assert.equal(cli.status, 'missing');
   assert.match(cli.detail, /is below 1\.0\.0 for spec 1\.0/);
});

// --- MCP rows -----------------------------------------------------------------

test('mcp: registered for the selected host is ok; unregistered offers the USER scope', () => {
   const dir = gitLayer('leji-preflight-mcp-');
   const ok = preflight(dir, fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 0 }]).io, {
      host: CLAUDE_HOST,
      detected: [DETECTED_CLAUDE],
   });
   assert.equal(byId(ok.checks, 'mcp').status, 'ok');

   const missing = preflight(dir, fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 1 }]).io, {
      host: CLAUDE_HOST,
      detected: [DETECTED_CLAUDE],
   });
   const row = byId(missing.checks, 'mcp');
   assert.equal(row.status, 'missing');
   assert.deepEqual(row.fix, ['claude mcp add leji --scope user -- npx -y @leji-org/mcp']);
});

test('mcp: Codex registers at user level, its only scope', () => {
   const dir = gitLayer('leji-preflight-mcp-codex-');
   const { checks } = preflight(dir, fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 1 }]).io, {
      host: CODEX_HOST,
      detected: [DETECTED_CODEX],
   });
   assert.deepEqual(byId(checks, 'mcp').fix, ['codex mcp add leji -- npx -y @leji-org/mcp']);
   assert.equal(byId(checks, 'mcp-shared').status, 'n/a', 'Codex has no shared form');
});

/** An IO whose host binaries answer the registration query with the status given for
 * their bin (an unlisted bin is not registered), and whose every other run is a
 * version probe answering 1.4.0. The queries are recorded in the order they ran. */
function queryIo(status: Record<string, number>): { io: never; queried: string[] } {
   const queried: string[] = [];
   const io = {
      async readLine(): Promise<string> {
         return 'n';
      },
      launch(): RunResult {
         throw new Error('the preflight never launches');
      },
      run(bin: string, args: string[]): RunResult {
         if (args.join(' ') !== 'mcp get leji') return { status: 0, stdout: '1.4.0\n' };
         queried.push(bin);
         return { status: status[bin] ?? 1 };
      },
   };
   return { io: io as never, queried };
}

const TWO_HOSTS = [DETECTED_CLAUDE, DETECTED_CODEX];
const LEJI_MCP_JSON = '{"mcpServers":{"leji":{"command":"npx","args":["-y","@leji-org/mcp"]}}}\n';
const rowOf = (c: Check): Pick<Check, 'status' | 'detail' | 'fix'> => ({
   status: c.status,
   detail: c.detail,
   fix: c.fix,
});

test('mcp: several hosts and none registered is unresolved, naming them and the commands that pick one', () => {
   const dir = gitLayer('leji-preflight-mcp-unresolved-');
   const { io, queried } = queryIo({});
   const { checks } = preflight(dir, io, { detected: TWO_HOSTS });
   // This root is not the working directory, so each command names it.
   assert.deepEqual(rowOf(byId(checks, 'mcp')), {
      status: 'unresolved',
      detail: 'pick one: Claude Code, Codex',
      fix: [
         `leji start --root ${dir}`,
         `leji doctor --agent claude-code --root ${dir}`,
         `leji doctor --agent codex --root ${dir}`,
      ],
   });
   assert.deepEqual(queried, ['claude', 'codex'], "each host's own query ran, in launch order");
   assert.deepEqual(rowOf(byId(checks, 'mcp-shared')), { status: 'n/a', detail: 'no host selected', fix: null });
});

test('shellQuote: a root of safe characters prints bare, any other is single-quoted for a POSIX shell', () => {
   for (const safe of ['/tmp/leji-x', 'a@b%c_d+e=f:g,h.i/j-k', 'Repo2']) assert.equal(shellQuote(safe), safe);
   assert.equal(shellQuote('a b'), "'a b'");
   assert.equal(shellQuote("it's"), "'it'\\''s'");
   for (const s of ['$HOME', 'a;b', '*', 'a\tb', 'café']) assert.equal(shellQuote(s), `'${s}'`);
   assert.equal(shellQuote(''), "''");
});

test('mcp: several hosts and no pick answers for the one registered here', () => {
   const dir = gitLayer('leji-preflight-mcp-one-');
   const claude = preflight(dir, queryIo({ claude: 0 }).io, { detected: TWO_HOSTS });
   assert.deepEqual(rowOf(byId(claude.checks, 'mcp')), {
      status: 'ok',
      detail: 'registered for Claude Code',
      fix: null,
   });
   // The shared row answers for the registered host that has a shared form.
   assert.equal(byId(claude.checks, 'mcp-shared').status, 'shared-gap');

   const codex = preflight(dir, queryIo({ codex: 0 }).io, { detected: TWO_HOSTS });
   assert.deepEqual(rowOf(byId(codex.checks, 'mcp')), { status: 'ok', detail: 'registered for Codex', fix: null });
   assert.deepEqual(rowOf(byId(codex.checks, 'mcp-shared')), {
      status: 'n/a',
      detail: 'none for this host',
      fix: null,
   });
});

test('mcp: both hosts registered is one ok row naming both, in launch order', () => {
   const dir = gitLayer('leji-preflight-mcp-both-');
   const { checks } = preflight(dir, queryIo({ claude: 0, codex: 0 }).io, { detected: TWO_HOSTS });
   assert.deepEqual(rowOf(byId(checks, 'mcp')), {
      status: 'ok',
      detail: 'registered for Claude Code, Codex',
      fix: null,
   });
   assert.deepEqual(
      checks.map((c) => c.id),
      ['cli', 'mcp', 'mcp-shared', 'hook'],
   );
});

test('mcp: a .mcp.json at the repository root carrying leji registers Claude Code whatever its query answers', () => {
   const dir = gitLayer('leji-preflight-mcp-file-');
   fs.writeFileSync(path.join(dir, '.mcp.json'), LEJI_MCP_JSON);
   const inferred = preflight(dir, queryIo({}).io, { detected: TWO_HOSTS });
   assert.deepEqual(rowOf(byId(inferred.checks, 'mcp')), {
      status: 'ok',
      detail: 'registered for Claude Code',
      fix: null,
   });
   assert.deepEqual(rowOf(byId(inferred.checks, 'mcp-shared')), {
      status: 'ok',
      detail: 'found at the repository root: .mcp.json',
      fix: null,
   });
   // The same definition holds when the host was selected.
   const pinned = preflight(dir, queryIo({}).io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   assert.deepEqual(rowOf(byId(pinned.checks, 'mcp')), {
      status: 'ok',
      detail: 'registered for Claude Code',
      fix: null,
   });
});

test('mcp: a .mcp.json without the leji key, or not JSON at all, registers nothing and adds no finding', () => {
   const dir = gitLayer('leji-preflight-mcp-keyless-');
   for (const body of [
      '{"mcpServers":{}}\n',
      '{"mcpServers":{"other":{}}}\n',
      '{"leji":{}}\n',
      '{"mcpServers":["leji"]}\n',
      '{ not json\n',
   ]) {
      fs.writeFileSync(path.join(dir, '.mcp.json'), body);
      const inferred = preflight(dir, queryIo({}).io, { detected: TWO_HOSTS });
      assert.equal(byId(inferred.checks, 'mcp').status, 'unresolved', body);
      assert.deepEqual(
         inferred.checks.map((c) => c.id),
         ['cli', 'mcp', 'mcp-shared', 'hook'],
         body,
      );
      const pinned = preflight(dir, queryIo({}).io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
      assert.deepEqual(
         rowOf(byId(pinned.checks, 'mcp')),
         {
            status: 'missing',
            detail: 'not registered for Claude Code',
            fix: ['claude mcp add leji --scope user -- npx -y @leji-org/mcp'],
         },
         body,
      );
      // The Team MCP row asks only whether the file is present at the root, so it is unchanged.
      assert.equal(byId(pinned.checks, 'mcp-shared').status, 'ok', body);
   }
});

test('mcp: a .mcp.json carrying leji registers only within the size cap and as strict UTF-8', () => {
   const dir = gitLayer('leji-preflight-mcp-bounds-');
   const cap = 1024 * 1024;
   const head = '{"mcpServers":{"leji":{}},"note":"';
   const tail = '"}\n';
   const padded = (size: number): Buffer => Buffer.from(head + 'x'.repeat(size - head.length - tail.length) + tail);
   const cases: [string, Buffer, string][] = [
      [
         'an invalid byte in an unrelated string',
         Buffer.concat([Buffer.from(head), Buffer.from([0xff]), Buffer.from(tail)]),
         'unresolved',
      ],
      ['a leading byte-order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), padded(64)]), 'unresolved'],
      ['one byte past 1 MiB', padded(cap + 1), 'unresolved'],
      ['exactly 1 MiB', padded(cap), 'ok'],
   ];
   for (const [label, bytes, status] of cases) {
      fs.writeFileSync(path.join(dir, '.mcp.json'), bytes);
      const inferred = preflight(dir, queryIo({}).io, { detected: TWO_HOSTS });
      assert.equal(byId(inferred.checks, 'mcp').status, status, label);
      assert.deepEqual(
         inferred.checks.map((c) => c.id),
         ['cli', 'mcp', 'mcp-shared', 'hook'],
         label,
      );
   }
});

test('mcp: a .mcp.json symlinked outside the repository is never read', () => {
   const dir = gitLayer('leji-preflight-mcp-escape-');
   const outside = path.join(tmpdir('leji-preflight-outside-'), 'mcp.json');
   fs.writeFileSync(outside, LEJI_MCP_JSON);
   fs.symlinkSync(outside, path.join(dir, '.mcp.json'));
   const inferred = preflight(dir, queryIo({}).io, { detected: TWO_HOSTS });
   assert.equal(byId(inferred.checks, 'mcp').status, 'unresolved');
   const pinned = preflight(dir, queryIo({}).io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   assert.equal(byId(pinned.checks, 'mcp').status, 'missing');
});

test('mcp: --agent still pins the host the rows answer for, and an unknown one is a usage error', async () => {
   const dir = gitLayer('leji-preflight-mcp-pinned-');
   fs.writeFileSync(path.join(dir, '.mcp.json'), LEJI_MCP_JSON);
   const pinned = await resolveStartHost({ detected: TWO_HOSTS, agent: 'codex', interactive: false });
   assert.deepEqual(pinned, CODEX_HOST);
   // Claude Code is registered twice over here, and the rows still answer for Codex alone.
   const { io, queried } = queryIo({ claude: 0 });
   const { checks } = preflight(dir, io, { host: pinned, detected: TWO_HOSTS });
   assert.deepEqual(rowOf(byId(checks, 'mcp')), {
      status: 'missing',
      detail: 'not registered for Codex',
      fix: ['codex mcp add leji -- npx -y @leji-org/mcp'],
   });
   assert.deepEqual(queried, ['codex'], 'no other host is asked');
   assert.equal(byId(checks, 'mcp-shared').status, 'n/a');
   await assert.rejects(
      resolveStartHost({ detected: TWO_HOSTS, agent: 'nosuchhost', interactive: false }),
      /--agent must be a launchable host/,
   );
});

// --- a host whose registration query does not answer --------------------------

/** What the real run returns when the query's deadline ended it. */
const NO_ANSWER: RunResult = {
   error: Object.assign(new Error('spawnSync claude ETIMEDOUT'), { code: 'ETIMEDOUT' }),
   status: null,
   signal: 'SIGKILL',
   timedOut: true,
};
const CLAUDE_SILENT = 'claude mcp get leji did not answer within 10 s';
const CODEX_SILENT = 'codex mcp get leji did not answer within 10 s';
const BOTH_SILENT = 'claude mcp get leji, codex mcp get leji did not answer within 10 s';

/** An IO that answers each host's query as given, and any other run as a version probe;
 * every query is recorded with its options. */
function answeringIo(answers: { claude: RunResult; codex: RunResult }, reply = 'n') {
   const queries: { bin: string; cwd?: string; opts: RunOpts }[] = [];
   const questions: string[] = [];
   const io: HandoffIo = {
      async readLine(q) {
         questions.push(q);
         return reply;
      },
      launch() {
         throw new Error('nothing here launches');
      },
      run(bin, args, cwd, opts) {
         if (args.join(' ') !== 'mcp get leji') return { status: 0, stdout: '1.4.0\n' };
         queries.push({ bin, cwd, opts });
         return answers[bin as 'claude' | 'codex'];
      },
   };
   return { io: io as never, queries, questions };
}

/** Everything `fn` prints with console.log. */
async function printed(fn: () => Promise<unknown>): Promise<string> {
   const lines: string[] = [];
   const log = console.log;
   console.log = (...a: unknown[]) => void lines.push(a.join(' '));
   try {
      await fn();
   } finally {
      console.log = log;
   }
   return lines.join('\n');
}

test('a registration query is bounded, captures nothing and inherits the environment, from the report and from the offer', async () => {
   const bounded = { quiet: true, timeoutMs: 10_000 };
   const dir = gitLayer('leji-preflight-query-opts-');
   const report = answeringIo({ claude: { status: 1 }, codex: { status: 1 } });
   preflight(dir, report.io, { detected: TWO_HOSTS });
   preflight(dir, report.io, { host: CODEX_HOST, detected: TWO_HOSTS });
   assert.deepEqual(
      report.queries,
      ['claude', 'codex', 'codex'].map((bin) => ({ bin, cwd: dir, opts: bounded })),
   );
   const offer = answeringIo({ claude: { status: 1 }, codex: { status: 1 } });
   await printed(() =>
      offerMcpInstall({ root: '/repo', detected: [DETECTED_CLAUDE], interactive: true, io: offer.io }),
   );
   assert.deepEqual(offer.queries, [{ bin: 'claude', cwd: '/repo', opts: bounded }]);
   assert.equal(offer.questions.length, 1, 'a query that answered no is followed by the offer');
});

test('mcp: a query that did not answer is unresolved with no fix, unless the shared file or another host registers', () => {
   const no = { status: 1 };
   const yes = { status: 0 };
   const cases: {
      name: string;
      host?: unknown;
      claude?: RunResult;
      codex?: RunResult;
      file?: boolean;
      status: string;
      detail: string;
   }[] = [
      { name: 'claude alone', host: CLAUDE_HOST, status: 'unresolved', detail: CLAUDE_SILENT },
      {
         name: 'claude alone, the shared file naming the server',
         host: CLAUDE_HOST,
         file: true,
         status: 'ok',
         detail: `registered for Claude Code; ${CLAUDE_SILENT}`,
      },
      {
         name: 'codex pinned: the shared file is not its registration',
         host: CODEX_HOST,
         file: true,
         status: 'unresolved',
         detail: CODEX_SILENT,
      },
      { name: 'neither answered', status: 'unresolved', detail: BOTH_SILENT },
      { name: 'claude silent, codex not registered', codex: no, status: 'unresolved', detail: CLAUDE_SILENT },
      { name: 'claude not registered, codex silent', claude: no, status: 'unresolved', detail: CODEX_SILENT },
      {
         name: 'claude silent, codex registered',
         codex: yes,
         status: 'ok',
         detail: `registered for Codex; ${CLAUDE_SILENT}`,
      },
      {
         name: 'claude registered, codex silent',
         claude: yes,
         status: 'ok',
         detail: `registered for Claude Code; ${CODEX_SILENT}`,
      },
      {
         name: 'neither answered, the shared file naming the server',
         file: true,
         status: 'ok',
         detail: `registered for Claude Code; ${BOTH_SILENT}`,
      },
   ];
   for (const c of cases) {
      const dir = gitLayer('leji-preflight-silent-');
      if (c.file) fs.writeFileSync(path.join(dir, '.mcp.json'), LEJI_MCP_JSON);
      const { io } = answeringIo({ claude: c.claude ?? NO_ANSWER, codex: c.codex ?? NO_ANSWER });
      const { checks, ready } = preflight(dir, io, { host: c.host, detected: TWO_HOSTS });
      const mcp = byId(checks, 'mcp');
      assert.deepEqual(rowOf(mcp), { status: c.status, detail: c.detail, fix: null }, c.name);
      if (c.status !== 'unresolved') continue;
      assert.equal(ready, false, c.name);
      // The row counts for the reader, so a run holding it never reads as complete.
      assert.match(renderPreflight([mcp], { launch: false }), /\n {2}1 fix for you\.$/, c.name);
   }
});

test('mcp-shared: a query that did not answer leaves the Team MCP row as it is', () => {
   const dir = gitLayer('leji-preflight-silent-shared-');
   const row = (claude: RunResult): Check => {
      const { io } = answeringIo({ claude, codex: { status: 1 } });
      return byId(preflight(dir, io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] }).checks, 'mcp-shared');
   };
   assert.deepEqual(row(NO_ANSWER), row({ status: 1 }));
   assert.equal(row(NO_ANSWER).status, 'shared-gap');
});

test('the offers: a query that did not answer skips the registration, and the init one says so', async () => {
   const init = answeringIo({ claude: NO_ANSWER, codex: NO_ANSWER }, 'y');
   let outcome: unknown;
   const out = await printed(async () => {
      outcome = await offerMcpInstall({
         root: '/repo',
         detected: [DETECTED_CLAUDE],
         interactive: true,
         io: init.io,
      });
   });
   assert.equal(out, CLAUDE_SILENT);
   assert.deepEqual(outcome, { next: 'default' });
   assert.equal(init.questions.length, 0);
   // The repair `start` offers is for a missing registration, which this is not.
   const dir = gitLayer('leji-preflight-silent-offer-');
   ensureLocalHook(dir, ['leji']);
   const start = answeringIo({ claude: NO_ANSWER, codex: NO_ANSWER }, 'y');
   const result = preflight(dir, start.io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   await offerPreflightFixes({
      root: dir,
      host: CLAUDE_HOST as never,
      result,
      runner: ['leji'],
      interactive: true,
      io: start.io,
   });
   assert.equal(start.questions.length, 0);
});

test('mcp: a host leji cannot register for gets the standard config and its path', () => {
   const dir = gitLayer('leji-preflight-mcp-other-');
   const { checks } = preflight(dir, fakeIo().io, { detected: [DETECTED_CURSOR] });
   const row = byId(checks, 'mcp');
   assert.equal(row.status, 'missing');
   assert.equal(row.fix?.[0], '.cursor/mcp.json (project scope)');
   assert.ok(row.fix?.join('\n').includes('"@leji-org/mcp"'));
});

test("mcp: the printed block takes the shape the host's own config file uses", () => {
   const dir = gitLayer('leji-preflight-mcp-shape-');
   // VS Code, which is how GitHub Copilot reads MCP servers, spells the map
   // `servers`; pasting the common `mcpServers` block into .vscode/mcp.json leaves
   // the editor with a file it ignores.
   const copilot = byId(preflight(dir, fakeIo().io, { detected: [DETECTED_COPILOT] }).checks, 'mcp');
   assert.equal(copilot.status, 'missing');
   assert.deepEqual(copilot.fix, [
      '.vscode/mcp.json (project scope)',
      '{',
      '  "servers": {',
      '    "leji": { "command": "npx", "args": ["-y", "@leji-org/mcp"] }',
      '  }',
      '}',
   ]);
   // Every other host Leji cannot register for takes the common shape.
   const cursor = byId(preflight(dir, fakeIo().io, { detected: [DETECTED_CURSOR] }).checks, 'mcp');
   assert.ok(cursor.fix?.includes('  "mcpServers": {'), cursor.fix?.join('\n'));
});

test('mcp: no detected host at all is skipped and never counts against ready', () => {
   const dir = gitLayer('leji-preflight-mcp-none-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
   installNodeBin(dir);
   ensureLocalHook(dir, ['leji']);
   const { checks, ready } = preflight(dir, fakeIo([{ status: 0, stdout: '1.4.0\n' }]).io);
   assert.equal(byId(checks, 'mcp').status, 'skipped');
   assert.equal(ready, true);
});

test('mcp-shared: a .mcp.json at the repository root is ok, its absence a shared gap for a maintainer', () => {
   const dir = gitLayer('leji-preflight-mcp-shared-');
   const absent = preflight(dir, fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 0 }]).io, {
      host: CLAUDE_HOST,
      detected: [DETECTED_CLAUDE],
   });
   const gap = byId(absent.checks, 'mcp-shared');
   assert.equal(gap.status, 'shared-gap');
   assert.equal(gap.detail, 'not found at the repository root: .mcp.json');
   assert.deepEqual(gap.fix, ['claude mcp add leji --scope project -- npx -y @leji-org/mcp']);
   assert.equal(absent.ready, false, 'ready is decided by cli, mcp and hook');

   fs.writeFileSync(path.join(dir, '.mcp.json'), '{"mcpServers":{}}\n');
   const present = preflight(dir, fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 0 }]).io, {
      host: CLAUDE_HOST,
      detected: [DETECTED_CLAUDE],
   });
   assert.equal(byId(present.checks, 'mcp-shared').status, 'ok');
   assert.equal(byId(present.checks, 'mcp-shared').detail, 'found at the repository root: .mcp.json');
});

test('mcp-shared never decides ready on its own', () => {
   const dir = gitLayer('leji-preflight-ready-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
   installNodeBin(dir);
   ensureLocalHook(dir, ['npx', '--no-install', '@leji-org/leji']);
   const { checks, ready } = preflight(dir, fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 0 }]).io, {
      host: CLAUDE_HOST,
      detected: [DETECTED_CLAUDE],
   });
   assert.equal(byId(checks, 'mcp-shared').status, 'shared-gap');
   assert.equal(ready, true, 'cli, mcp and hook are all ok');
});

// --- the report ---------------------------------------------------------------

test('the checks are always the same four ids, in the same order', () => {
   const dir = gitLayer('leji-preflight-order-');
   const { checks } = preflight(dir, fakeIo().io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   assert.deepEqual(
      checks.map((c) => c.id),
      ['cli', 'mcp', 'mcp-shared', 'hook'],
   );
   // Every check carries the render-only fix kind; the document projection drops it.
   for (const c of checks) assert.deepEqual(Object.keys(c), ['id', 'status', 'detail', 'fix', 'fixKind']);
});

test('the document projection publishes exactly the four keys, whatever the check carries', () => {
   const dir = gitLayer('leji-preflight-json-');
   const { checks } = preflight(dir, fakeIo().io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   for (const c of checks) {
      const doc = checkDocument(c);
      assert.deepEqual(Object.keys(doc), ['id', 'status', 'detail', 'fix']);
      assert.deepEqual(doc, { id: c.id, status: c.status, detail: c.detail, fix: c.fix });
      assert.equal(JSON.stringify(doc).includes('fixKind'), false);
   }
});

// --- the Setup block ------------------------------------------------------------
// The three scenarios the layout was cut against, as exact bytes: every other SDK
// prints these same strings, so the render is pinned here rather than described.

/** A check exactly as the internal constructors build it. */
function checkRow(
   id: Check['id'],
   status: Check['status'],
   detail: string,
   fix: string[] | null = null,
   fixKind: 'command' | 'snippet' = 'command',
): Check {
   return { id, status, detail, fix, fixKind };
}

const MCP_USER = 'claude mcp add leji --scope user -- npx -y @leji-org/mcp';
const MCP_PROJECT = 'claude mcp add leji --scope project -- npx -y @leji-org/mcp';

/** Nothing is this clone's to fix: the CLI, the shared server and the hook are all the
 * repository's own state. */
const ALL_TEAM: Check[] = [
   checkRow('cli', 'shared-gap', 'not declared in this repository', ['npm i -D @leji-org/leji']),
   checkRow('mcp', 'ok', 'registered for Claude Code'),
   checkRow('mcp-shared', 'shared-gap', 'not found at the repository root: .mcp.json', [MCP_PROJECT]),
   checkRow('hook', 'shared-gap', 'no leji block in .husky/pre-commit', ['leji ci --hooks']),
];

/** The CLI and the hook are the maintainer's; both MCP registrations are already there. */
const TEAM_CLI_AND_HOOK: Check[] = [
   checkRow('cli', 'shared-gap', 'not declared here (PATH has your own 1.4.0)', ['npm i -D @leji-org/leji']),
   checkRow('mcp', 'ok', 'registered for Claude Code'),
   checkRow('mcp-shared', 'ok', 'found at the repository root: .mcp.json'),
   checkRow('hook', 'shared-gap', 'no leji block in .husky/pre-commit', ['leji ci --hooks']),
];

/** One fix each: this user's own registration, and the one a maintainer commits. */
const PERSONAL_AND_TEAM_MCP: Check[] = [
   checkRow('cli', 'ok', '1.4.0 (node_modules/.bin/leji)'),
   checkRow('mcp', 'missing', 'not registered for Claude Code', [MCP_USER]),
   checkRow('mcp-shared', 'shared-gap', 'not found at the repository root: .mcp.json', [MCP_PROJECT]),
   checkRow('hook', 'ok', 'runs leji checks before each commit: .git/hooks/pre-commit'),
];

const SCENARIOS: [string, Check[], string][] = [
   [
      'every gap belongs to a maintainer',
      ALL_TEAM,
      [
         'Setup for this clone',
         '',
         '  team  Leji CLI    not declared in this repository',
         '        $ npm i -D @leji-org/leji',
         '  ok    MCP server  registered for Claude Code',
         '  team  Team MCP    not found at the repository root: .mcp.json',
         `        $ ${MCP_PROJECT}`,
         '  team  Git hook    no leji block in .husky/pre-commit',
         '        $ leji ci --hooks',
         '',
         '  3 fixes for a maintainer. The agent starts either way.',
      ].join('\n'),
   ],
   [
      "the CLI and the hook are a maintainer's, both MCP rows ok",
      TEAM_CLI_AND_HOOK,
      [
         'Setup for this clone',
         '',
         '  team  Leji CLI    not declared here (PATH has your own 1.4.0)',
         '        $ npm i -D @leji-org/leji',
         '  ok    MCP server  registered for Claude Code',
         '  ok    Team MCP    found at the repository root: .mcp.json',
         '  team  Git hook    no leji block in .husky/pre-commit',
         '        $ leji ci --hooks',
         '',
         '  2 fixes for a maintainer. The agent starts either way.',
      ].join('\n'),
   ],
   [
      'one fix for this user and one for a maintainer',
      PERSONAL_AND_TEAM_MCP,
      [
         'Setup for this clone',
         '',
         '  ok    Leji CLI    1.4.0 (node_modules/.bin/leji)',
         '  you   MCP server  not registered for Claude Code',
         `        $ ${MCP_USER}`,
         '  team  Team MCP    not found at the repository root: .mcp.json',
         `        $ ${MCP_PROJECT}`,
         '  ok    Git hook    runs leji checks before each commit: .git/hooks/pre-commit',
         '',
         '  1 fix for you, 1 for a maintainer. The agent starts either way.',
      ].join('\n'),
   ],
];

for (const [name, checks, expected] of SCENARIOS) {
   test(`renderPreflight: ${name}`, () => {
      const block = renderPreflight(checks);
      assert.equal(block, expected);
      assert.doesNotMatch(block, /[\u2013\u2014]/, 'no en or em dash reaches the terminal');
   });
}

/** Only this clone's own gaps: the user's registration and the per-clone hook. */
const PERSONAL_ONLY: Check[] = [
   checkRow('cli', 'ok', '1.4.0 (node_modules/.bin/leji)'),
   checkRow('mcp', 'missing', 'not registered for Claude Code', [MCP_USER]),
   checkRow('mcp-shared', 'ok', 'found at the repository root: .mcp.json'),
   checkRow('hook', 'missing', 'none yet (per clone)', ['leji ci --hooks']),
];

/** Nothing owed by anyone. */
const COMPLETE: Check[] = [
   checkRow('cli', 'ok', '1.4.0 (node_modules/.bin/leji)'),
   checkRow('mcp', 'ok', 'registered for Claude Code'),
   checkRow('mcp-shared', 'ok', 'found at the repository root: .mcp.json'),
   checkRow('hook', 'ok', 'runs leji checks before each commit: .git/hooks/pre-commit'),
];

/** `leji doctor`'s closing line in each of the four summary branches: the counts alone,
 * because doctor launches nothing. */
const DOCTOR_CLOSING: [string, Check[], string][] = [
   ['personal only', PERSONAL_ONLY, '  2 fixes for you.'],
   ['maintainer only', ALL_TEAM, '  3 fixes for a maintainer.'],
   ['mixed', PERSONAL_AND_TEAM_MCP, '  1 fix for you, 1 for a maintainer.'],
   ['complete', COMPLETE, '  Setup complete.'],
];

for (const [name, checks, closing] of DOCTOR_CLOSING) {
   test(`renderPreflight with launch off: ${name}`, () => {
      const doctor = renderPreflight(checks, { launch: false }).split('\n');
      const start = renderPreflight(checks).split('\n');
      assert.equal(doctor.at(-1), closing);
      // Every other line is start's, and start's closing line is this one plus the
      // agent sentence (none when nothing is owed).
      assert.deepEqual(doctor.slice(0, -1), start.slice(0, -1));
      assert.equal(start.at(-1), name === 'complete' ? closing : `${closing} The agent starts either way.`);
      // The default is start's block.
      assert.deepEqual(renderPreflight(checks, { launch: true }).split('\n'), start);
   });
}

test('no row of any scenario wraps at 80 columns', () => {
   for (const [name, checks] of SCENARIOS) {
      for (const l of renderPreflight(checks).split('\n')) {
         // Commands and snippets are exact and exempt: they are what a person pastes.
         if (l.startsWith('        ')) continue;
         assert.ok(l.length <= 80, `${name}: ${l.length} columns: ${l}`);
      }
   }
});

test('renderPreflight: a snippet fix is pasted as it stands, a command carries the prompt', () => {
   const snippet = renderPreflight([
      checkRow('hook', 'missing', 'add it yourself; hooks run from /etc/hooks', ['#!/bin/sh', 'leji ci'], 'snippet'),
   ]);
   assert.ok(snippet.includes('\n        #!/bin/sh\n        leji ci\n'), snippet);
   // A four-field check, the shape an older caller passes, still renders as a command.
   const legacy = renderPreflight([
      { id: 'hook', status: 'missing', detail: 'none yet (per clone)', fix: ['leji ci --hooks'] },
   ]);
   assert.ok(legacy.includes('\n        $ leji ci --hooks\n'), legacy);
});

test('renderPreflight: nothing owed is one closing line', () => {
   const block = renderPreflight([
      checkRow('cli', 'ok', '1.4.0 (node_modules/.bin/leji)'),
      checkRow('mcp', 'skipped', 'no coding agent detected'),
   ]);
   assert.equal(block.split('\n').pop(), '  Setup complete.');
});

// --- the color convention -------------------------------------------------------

test('color off is the default, and leaves not one escape byte', () => {
   for (const [, checks] of SCENARIOS) {
      assert.equal(renderPreflight(checks).includes('\x1b'), false);
      assert.equal(renderPreflight(checks, {}).includes('\x1b'), false);
      assert.equal(renderPreflight(checks, { color: false }).includes('\x1b'), false);
   }
});

test('color on wraps the status word only, and the columns do not move', () => {
   const block = renderPreflight(
      [
         checkRow('cli', 'ok', '1.4.0 (node_modules/.bin/leji)'),
         checkRow('mcp', 'missing', 'not registered for Claude Code'),
         checkRow('mcp-shared', 'shared-gap', 'not found at the repository root: .mcp.json'),
         checkRow('hook', 'n/a', 'not a git repository'),
      ],
      { color: true },
   );
   assert.equal(
      block,
      [
         'Setup for this clone',
         '',
         '  \x1b[32mok\x1b[0m    Leji CLI    1.4.0 (node_modules/.bin/leji)',
         '  \x1b[33myou\x1b[0m   MCP server  not registered for Claude Code',
         '  \x1b[36mteam\x1b[0m  Team MCP    not found at the repository root: .mcp.json',
         '  \x1b[2mn/a\x1b[0m   Git hook    not a git repository',
         '',
         '  1 fix for you, 1 for a maintainer. The agent starts either way.',
      ].join('\n'),
   );
});

test('colorDecision: a terminal that has not asked for plain text, and nothing else', () => {
   const cases: [boolean, NodeJS.ProcessEnv, boolean][] = [
      [true, {}, true],
      [false, {}, false],
      [true, { NO_COLOR: '1' }, false],
      [true, { NO_COLOR: '' }, false],
      [false, { NO_COLOR: '' }, false],
      [true, { TERM: 'dumb' }, false],
      [true, { TERM: 'xterm-256color' }, true],
      [false, { TERM: 'xterm-256color' }, false],
   ];
   for (const [isTTY, env, expected] of cases) {
      assert.equal(colorDecision(isTTY, env), expected, `${isTTY} ${JSON.stringify(env)}`);
   }
});

// --- the consented repairs ----------------------------------------------------

test('offerPreflightFixes writes nothing non-interactively, however many gaps there are', async () => {
   const dir = gitLayer('leji-preflight-offer-none-');
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 1 }]);
   const result = preflight(dir, f.io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   const before = f.runs.length;
   await offerPreflightFixes({
      root: dir,
      host: CLAUDE_HOST as never,
      result,
      runner: ['leji'],
      interactive: false,
      io: f.io,
   });
   assert.equal(f.questions.length, 0, 'nothing is asked');
   assert.equal(f.runs.length, before, 'nothing is run');
   assert.equal(fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit')), false);
});

test('offerPreflightFixes registers the personal MCP scope and installs the clone hook, in that order', async () => {
   const dir = gitLayer('leji-preflight-offer-yes-');
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 1 }, { status: 0 }], ['y']);
   const result = preflight(dir, f.io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   await offerPreflightFixes({
      root: dir,
      host: CLAUDE_HOST as never,
      result,
      runner: ['leji'],
      interactive: true,
      io: f.io,
   });
   assert.equal(f.questions.length, 2, 'the MCP registration, then the hook');
   assert.match(f.questions[0], /Register the Leji MCP server for Claude Code/);
   assert.match(f.questions[1], /Install the pre-commit hook/);
   const registration = f.runs[f.runs.length - 1];
   assert.deepEqual(registration.args, ['mcp', 'add', 'leji', '--scope', 'user', '--', 'npx', '-y', '@leji-org/mcp']);
   assert.ok(fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit')), 'the clone hook was written');
});

test('offerPreflightFixes never offers a SHARED gap: a husky repo is reported only', async () => {
   const dir = gitLayer('leji-preflight-offer-shared-');
   execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: dir });
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }], ['y']);
   const result = preflight(dir, f.io, { detected: [] });
   assert.equal(byId(result.checks, 'hook').status, 'shared-gap');
   await offerPreflightFixes({ root: dir, host: null, result, runner: ['leji'], interactive: true, io: f.io });
   assert.equal(f.questions.length, 0, 'a committed hook is a maintainer decision');
   assert.equal(fs.existsSync(path.join(dir, '.husky', 'pre-commit')), false);
});

test('offerPreflightFixes declines cleanly and writes nothing', async () => {
   const dir = gitLayer('leji-preflight-offer-no-');
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 1 }], ['n']);
   const result = preflight(dir, f.io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   await offerPreflightFixes({
      root: dir,
      host: CLAUDE_HOST as never,
      result,
      runner: ['leji'],
      interactive: true,
      io: f.io,
   });
   assert.equal(f.questions.length, 2);
   assert.equal(fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit')), false);
});

test('a second run of an all-ok clone reports ok and offers nothing', async () => {
   const dir = gitLayer('leji-preflight-idempotent-');
   fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
   fs.writeFileSync(path.join(dir, '.mcp.json'), '{"mcpServers":{}}\n');
   installNodeBin(dir);
   ensureLocalHook(dir, ['npx', '--no-install', '@leji-org/leji']);
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }, { status: 0 }], ['y']);
   const result = preflight(dir, f.io, { host: CLAUDE_HOST, detected: [DETECTED_CLAUDE] });
   assert.deepEqual(
      result.checks.map((c) => c.status),
      ['ok', 'ok', 'ok', 'ok'],
   );
   assert.equal(result.ready, true);
   await offerPreflightFixes({
      root: dir,
      host: CLAUDE_HOST as never,
      result,
      runner: ['leji'],
      interactive: true,
      io: f.io,
   });
   assert.equal(f.questions.length, 0);
});

/** The clone's hook written under a hooks path holding control characters, the offer
 * accepted: each line the run prints, and each line it hands to the IO's line printer
 * when `withPrinter` gives it one. */
async function acceptHookOffer(withPrinter: boolean): Promise<{ logged: string[]; printed: string[]; hooks: string }> {
   const hooks = '.git/git\u001b[31mhooks\u007f\u009b';
   const dir = gitLayer('leji-preflight-hook-line-');
   execFileSync('git', ['config', 'core.hooksPath', hooks], { cwd: dir });
   const f = fakeIo([{ status: 0, stdout: '1.4.0\n' }], ['y']);
   const printed: string[] = [];
   const io = (
      withPrinter ? { ...(f.io as object), printLine: (line: string) => void printed.push(line) } : f.io
   ) as never;
   const result = preflight(dir, io);
   const logged: string[] = [];
   const log = console.log;
   console.log = (...a: unknown[]) => void logged.push(a.join(' '));
   try {
      await offerPreflightFixes({ root: dir, host: null, result, runner: ['leji'], interactive: true, io });
   } finally {
      console.log = log;
   }
   assert.ok(fs.existsSync(path.join(dir, hooks, 'pre-commit')), 'the clone hook was written');
   return { logged, printed, hooks };
}

test('the hook line: a hooks path holding control characters prints them as escapes', async () => {
   // The library hands the line to the caller's printer, which escapes it, and prints
   // nothing of it itself.
   const withPrinter = await acceptHookOffer(true);
   const line = `Wrote ${withPrinter.hooks}/pre-commit; it runs before every commit in this clone.`;
   assert.deepEqual(withPrinter.printed, [line]);
   assert.deepEqual(withPrinter.logged, []);
   // Without a printer the line is printed as it is.
   const without = await acceptHookOffer(false);
   assert.deepEqual(without.logged, [line]);
});

test("the library's Setup block is unchanged: renderPreflight returns a detail as it is", () => {
   const dir = gitLayer('leji-preflight-render-');
   execFileSync('git', ['config', 'core.hooksPath', 'git\u001b[31mhooks\u007f\u009b'], { cwd: dir });
   const text = renderPreflight(preflight(dir, fakeIo().io).checks);
   assert.ok(text.includes('no leji block in git\u001b[31mhooks\u007f\u009b/pre-commit'), text);
});

// --- the capture bounds, against a real child ---------------------------------
// The probe's two guarantees are about THIS process: nothing of its environment
// reaches the child, and nothing the child prints can grow past the cap or outlast
// the deadline. Both are exercised against real programs, not fakes.

const CAPTURE_CANARY = 'LEJI_PROBE_CANARY';

/** An executable `/bin/sh` stub, and its path. */
function captureStub(dir: string, name: string, body: string): string {
   const abs = path.join(dir, name);
   fs.writeFileSync(abs, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
   return abs;
}

const capture = (bin: string, cwd: string, maxBytes: number, env?: Record<string, string>, timeoutMs = 10_000) =>
   defaultHandoffIo().run(bin, [], cwd, { quiet: true, capture: true, timeoutMs, maxBytes, env });

/**
 * The deadline a run that must NOT reach it is given: generous enough that a loaded
 * runner cannot trip it, so finishing early can only mean the cap cut the child off.
 */
const OVERFLOW_TIMEOUT_MS = 30_000;
/**
 * The bound a terminated run has to finish inside: far below the deadline above, and
 * far above anything scheduling delay on a busy machine can add. What it proves is
 * which mechanism ended the run, not how fast the machine is.
 */
const PROMPT_MS = 15_000;
/**
 * The most a capped run can hold beyond its cap. Node reads a child's stdout stream in
 * reads of at most 65536 bytes, libuv's suggested read size, and the capture stops at
 * the read that crossed the cap, so one whole read is the worst case.
 */
const PIPE_READ_MAX = 64 * 1024;
/**
 * How long a stub holds stdout open after it has said its piece: longer than every
 * deadline in this file, so a run that ended early ended because leji ended it and
 * not because the child happened to exit.
 */
const STUB_HOLD = 'sleep 60';

test('capture replaces the environment rather than extending it', () => {
   const dir = tmpdir('leji-capture-env-');
   const stub = captureStub(dir, 'echo-canary', `printf '%s' "\${${CAPTURE_CANARY}:-}"`);
   const before = process.env[CAPTURE_CANARY];
   process.env[CAPTURE_CANARY] = 'leaked';
   try {
      const res = capture(stub, dir, 4096, { PATH: '/usr/bin:/bin' });
      assert.equal(res.error, undefined);
      assert.equal(res.stdout, '', `the parent's ${CAPTURE_CANARY} reached the probe`);
      // The positive control: what the caller names IS present, so the empty result
      // above is replacement rather than a stub that cannot see any environment.
      const kept = capture(stub, dir, 4096, { PATH: '/usr/bin:/bin', [CAPTURE_CANARY]: 'named' });
      assert.equal(kept.stdout, 'named');
   } finally {
      if (before === undefined) delete process.env[CAPTURE_CANARY];
      else process.env[CAPTURE_CANARY] = before;
   }
});

test('capture kills a child that streams past the cap', () => {
   const dir = tmpdir('leji-capture-cap-');
   const cap = 4096;
   // 1 MiB in 1 KiB writes, far past the cap, then a slow tail: a run that did not cut
   // the child off at the cap would still be holding the pipe when the deadline arrives,
   // and the deadline is the harness safety net rather than the thing under test.
   const stub = captureStub(
      dir,
      'flood',
      `i=0\nwhile [ $i -lt 1024 ]; do printf '%1024s' ''; i=$((i+1)); done\nexec ${STUB_HOLD}`,
   );
   const res = capture(stub, dir, cap, { PATH: '/usr/bin:/bin' }, OVERFLOW_TIMEOUT_MS);
   // What Node does at the cap: ENOBUFS, the child terminated by signal, and the bytes
   // already read kept. The child printed a megabyte; what is held is bounded by the cap
   // plus one pipe read, because the runtime stops after the READ that crossed the cap
   // where the other two SDKs refuse the write that would cross it. Those overflow bytes
   // are never parsed either way: a capped run is a failed probe.
   assert.equal((res.error as NodeJS.ErrnoException | undefined)?.code, 'ENOBUFS');
   assert.notEqual(res.signal, null, 'the child is terminated, not left running');
   const held = Buffer.byteLength(res.stdout ?? '');
   assert.ok(held <= cap + PIPE_READ_MAX, `held ${held} bytes against a ${cap}-byte cap`);
});

test('capture ends a sparse overflow promptly', () => {
   // One byte past the cap, then a child that holds stdout open and does nothing. The
   // overflow has to be decided from that single byte, not from a full buffer or from
   // EOF, or the run would sit until the deadline.
   const dir = tmpdir('leji-capture-sparse-');
   const cap = 64;
   const stub = captureStub(dir, 'trickle', `printf '%${cap + 1}s' ''\nexec ${STUB_HOLD}`);
   const started = Date.now();
   const res = capture(stub, dir, cap, { PATH: '/usr/bin:/bin' }, OVERFLOW_TIMEOUT_MS);
   const elapsed = Date.now() - started;
   // What Node actually does here: ENOBUFS, the child terminated by signal, and the
   // bytes it had already read kept. It stops at the read that crossed the cap, so the
   // held output is bounded by the cap plus at most one read rather than by the cap
   // exactly; the run is a failed probe either way and those bytes are never parsed.
   assert.equal((res.error as NodeJS.ErrnoException | undefined)?.code, 'ENOBUFS');
   assert.notEqual(res.signal, null, 'the child is terminated, not left running');
   assert.ok((res.stdout ?? '').length <= cap + 4096, `held ${(res.stdout ?? '').length} bytes`);
   assert.ok(
      elapsed < PROMPT_MS,
      `a sparse overflow waited for the deadline: ${elapsed}ms, against a ${OVERFLOW_TIMEOUT_MS}ms deadline`,
   );
});

test('capture cap boundary: exactly the cap is not overflow, one past it is', () => {
   const dir = tmpdir('leji-capture-boundary-');
   const cap = 64;
   for (const [size, capped] of [
      [cap - 1, false],
      [cap, false],
      [cap + 1, true],
   ] as const) {
      const stub = captureStub(dir, `size-${size}`, `printf '%${size}s' ''`);
      const res = capture(stub, dir, cap, { PATH: '/usr/bin:/bin' });
      assert.equal(Boolean(res.error), capped, `${size} bytes: error=${res.error?.message}`);
      if (!capped) assert.equal((res.stdout ?? '').length, size, `${size} bytes held`);
   }
});

test('capture times out a child that never finishes', () => {
   const dir = tmpdir('leji-capture-timeout-');
   const stub = captureStub(dir, 'hang', `exec ${STUB_HOLD}`);
   const started = Date.now();
   const res = capture(stub, dir, 4096, { PATH: '/usr/bin:/bin' }, 500);
   const elapsed = Date.now() - started;
   assert.ok(res.error || res.signal != null, 'the deadline ends the run');
   // Here the deadline IS the mechanism under test; the bound only has to separate it
   // from the child's own 60s, with room for a loaded runner.
   assert.ok(elapsed < PROMPT_MS, `the timeout did not end the run (${elapsed}ms)`);
});

test('capture ends a child that ignores SIGTERM at the deadline', () => {
   // A probe may ignore SIGTERM, and the deadline has to hold anyway. The stub replaces
   // itself with its hold, so it is the only process there is to end.
   const dir = tmpdir('leji-capture-ignores-term-');
   const stub = captureStub(dir, 'ignores-term', `trap '' TERM\nexec ${STUB_HOLD}`);
   const started = Date.now();
   const res = capture(stub, dir, 4096, { PATH: '/usr/bin:/bin' }, 500);
   const elapsed = Date.now() - started;
   assert.equal((res.error as NodeJS.ErrnoException | undefined)?.code, 'ETIMEDOUT', 'the deadline ends the run');
   assert.equal(res.signal, 'SIGKILL', 'the child is ended by a signal it cannot ignore');
   assert.ok(elapsed < PROMPT_MS, `the deadline did not hold: ${elapsed}ms, against a 500ms deadline`);
});

// --- a probe that leaves a process holding its stdout -------------------------
// The run's result is the direct child's own exit. Once it has exited, the capture
// reads on for a short grace and then lets go of the pipe, whatever still holds the
// other end; a bound while the child runs ends it with no grace at all.

/**
 * The holder a probe leaves behind: it writes a newline a second to the stdout it
 * inherited. It ignores SIGPIPE, so the first write after leji has let go of the pipe
 * fails, creates `<stub>.released` beside the stub and ends it, which lets a test see
 * the release without a process id. The first write comes a second in, past the grace,
 * so a healthy run captures none of it, and after 30 turns it gives up, so a capture
 * that never lets go fails an assertion instead of leaving it behind.
 */
const HOLDER = `( trap '' PIPE; i=0; while [ $i -lt 30 ] && /bin/sleep 1; do echo 2>/dev/null || { : > "$0.released"; exit 0; }; i=$((i+1)); done ) &`;

/** A stub that runs `body`, starts the holder, and ends with `tail`. */
function holderStub(dir: string, name: string, body: string, tail: string): string {
   return captureStub(dir, name, `${body}\n${HOLDER}\n${tail}`);
}

/** Whether the holder saw the pipe released within `PROMPT_MS`. */
async function pipeReleased(stub: string): Promise<boolean> {
   const until = Date.now() + PROMPT_MS;
   while (Date.now() < until) {
      if (fs.existsSync(`${stub}.released`)) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
   }
   return false;
}

/**
 * A grace far longer than every other time in these tests, so that what ends a run
 * inside it can only be the deadline or the cap, never the grace.
 */
const longGrace = () => handoffIoWithProbeGrace(20_000);

/**
 * One captured run in a fresh Node process started with `flags`, for what this process
 * cannot observe: the capture's own thread writes its warnings to stderr, inherits the
 * process's flags, and is reached by a preload Node gives every thread it starts. The
 * script loads its modules by `import()`, so it runs as a script and as a module alike.
 * The run reports what it got back, how long it took, and whether the direct child,
 * which writes its pid beside the stub, was still alive when the run returned.
 */
function freshRun(
   bin: string,
   cwd: string,
   opts: { timeoutMs: number; maxBytes: number },
   flags: string[] = [],
): { got: Record<string, unknown>; stderr: string } {
   const script = `
const [init, bin, cwd, opts] = process.argv.slice(1);
Promise.all([import('node:fs'), import('node:url')]).then(async ([fs, url]) => {
   const { defaultHandoffIo } = await import(url.pathToFileURL(init).href);
   const started = Date.now();
   const r = defaultHandoffIo().run(bin, [], cwd, { quiet: true, capture: true, env: { PATH: '/usr/bin:/bin' }, ...JSON.parse(opts) });
   const elapsed = Date.now() - started;
   let alive = null;
   if (fs.existsSync(bin + '.pid')) {
      try { process.kill(Number(fs.readFileSync(bin + '.pid', 'utf8')), 0); alive = true; } catch { alive = false; }
   }
   const { code = null, message = null } = r.error ?? {};
   console.log(JSON.stringify({ elapsed, code, message, status: r.status, signal: r.signal, stdout: r.stdout, alive }));
});`;
   const init = path.resolve(testDir, '..', 'dist', 'commands', 'init.js');
   const res = spawnSync(process.execPath, [...flags, '-e', script, init, bin, cwd, JSON.stringify(opts)], {
      encoding: 'utf8',
      timeout: 30_000,
   });
   assert.equal(res.status, 0, `the fresh run failed: ${res.stderr}`);
   return { got: JSON.parse(res.stdout), stderr: res.stderr };
}

/**
 * A preload that puts one fault into the capture's thread, which no input to the run
 * can raise, after the spawn: `throw` an exception 200 ms in; `kill` every SIGKILL
 * failing as Node reports a failed delivery; `vanish` the thread ending 200 ms in with
 * no report, which nothing inside it can catch. `emfile` instead returns, in place of
 * the spawn, what Node returns on EMFILE: a child with no stdio and no pid, whose spawn
 * error follows on the next tick. `listen` returns a child with no pid whose `error`
 * listener cannot be added: the add throws, in the thread's own code after the spawn.
 * It marks `<preload>.ran` when it acts.
 */
function faultPreload(dir: string, fault: 'throw' | 'kill' | 'vanish' | 'emfile' | 'listen'): string {
   const file = path.join(dir, `${fault}.cjs`);
   const act = {
      throw: `setTimeout(() => { throw new Error('injected fault'); }, 200);`,
      kill: `child.kill = () => { child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', errno: -1, syscall: 'kill' })); return false; };`,
      // In a worker thread process.exit ends the thread, not the process.
      vanish: `setTimeout(() => process.exit(0), 200);`,
      emfile: `const bare = new cp.ChildProcess();
      process.nextTick(() => bare.emit('error', Object.assign(new Error('spawn ' + a[0] + ' EMFILE'), { code: 'EMFILE', errno: -24, syscall: 'spawn ' + a[0], path: a[0], spawnargs: a[1] })));
      return bare;`,
      listen: `const bare = new cp.ChildProcess();
      bare.on = function (event, ...rest) {
         if (event === 'error') throw new Error('injected fault');
         return cp.ChildProcess.prototype.on.call(this, event, ...rest);
      };
      return bare;`,
   }[fault];
   fs.writeFileSync(
      file,
      `const { isMainThread } = require('node:worker_threads');
const cp = require('node:child_process');
const fs = require('node:fs');
if (!isMainThread) {
   const spawn = cp.spawn;
   cp.spawn = function (...a) {
      const child = ${fault === 'emfile' || fault === 'listen' ? 'null' : 'spawn.apply(this, a)'};
      fs.writeFileSync(${JSON.stringify(`${file}.ran`)}, '');
      ${act}
      return child;
   };
}
`,
   );
   return file;
}

test('capture: a probe that leaves a holder returns its own exit', async () => {
   const dir = tmpdir('leji-capture-holder-');
   const stub = holderStub(dir, 'holder', 'echo 1.4.0', 'exit 0');
   const started = Date.now();
   const res = capture(stub, dir, 4096, { PATH: '/usr/bin:/bin' }, OVERFLOW_TIMEOUT_MS);
   const elapsed = Date.now() - started;
   assert.equal(res.error, undefined, `the run failed: ${res.error?.message}`);
   assert.equal(res.status, 0);
   assert.equal((res.stdout ?? '').split('\n')[0], '1.4.0');
   assert.ok(elapsed < PROMPT_MS, `the run waited on the holder: ${elapsed}ms`);
   assert.ok(await pipeReleased(stub), 'the run never let go of the pipe');
});

test('capture: a failing probe that leaves a holder is its exit', () => {
   const dir = tmpdir('leji-capture-holder-fails-');
   const stub = holderStub(dir, 'holder', 'echo 1.4.0', 'exit 3');
   const started = Date.now();
   const res = capture(stub, dir, 4096, { PATH: '/usr/bin:/bin' }, OVERFLOW_TIMEOUT_MS);
   const elapsed = Date.now() - started;
   assert.equal(res.error, undefined, `the run failed before the exit: ${res.error?.message}`);
   assert.equal(res.status, 3);
   assert.ok(elapsed < PROMPT_MS, `the run waited on the holder: ${elapsed}ms`);
});

test('capture: a deadline inside the grace ends the reading', () => {
   // The child exits at once and the holder keeps the pipe; the deadline then falls
   // inside the grace. It ends the reading there, and the result is still the exit.
   const dir = tmpdir('leji-capture-deadline-in-grace-');
   const stub = holderStub(dir, 'holder', 'echo 1.4.0', 'exit 0');
   const started = Date.now();
   const res = longGrace().run(stub, [], dir, {
      quiet: true,
      capture: true,
      timeoutMs: 2_000,
      maxBytes: 4096,
      env: { PATH: '/usr/bin:/bin' },
   });
   const elapsed = Date.now() - started;
   assert.equal(res.error, undefined, `the deadline made the answer a failure: ${res.error?.message}`);
   assert.equal(res.status, 0);
   assert.equal((res.stdout ?? '').split('\n')[0], '1.4.0');
   assert.ok(elapsed < PROMPT_MS, `the grace outlasted the deadline: ${elapsed}ms`);
});

test('capture: bytes past the cap inside the grace are the cap failure', () => {
   // The child exits at once; a second later what it left behind writes past the cap.
   const dir = tmpdir('leji-capture-cap-in-grace-');
   const cap = 64;
   const stub = captureStub(dir, 'late-flood', `echo 1.4.0\n( /bin/sleep 1; printf '%${cap * 2}s' '' ) &\nexit 0`);
   const started = Date.now();
   const res = longGrace().run(stub, [], dir, {
      quiet: true,
      capture: true,
      timeoutMs: OVERFLOW_TIMEOUT_MS,
      maxBytes: cap,
      env: { PATH: '/usr/bin:/bin' },
   });
   const elapsed = Date.now() - started;
   assert.equal((res.error as NodeJS.ErrnoException | undefined)?.code, 'ENOBUFS');
   assert.ok(elapsed < PROMPT_MS, `the cap was not checked inside the grace: ${elapsed}ms`);
});

test('capture: a bound with a holder on the pipe returns at the bound', async () => {
   // The child itself hangs, so the deadline ends it, and no grace follows a bound:
   // the pipe is let go at once although the holder still has it.
   const dir = tmpdir('leji-capture-bound-holder-');
   const stub = holderStub(dir, 'holder', ':', 'exec /bin/sleep 60');
   const started = Date.now();
   const res = capture(stub, dir, 4096, { PATH: '/usr/bin:/bin' }, 500);
   const elapsed = Date.now() - started;
   assert.equal((res.error as NodeJS.ErrnoException | undefined)?.code, 'ETIMEDOUT');
   assert.ok(elapsed < PROMPT_MS, `the deadline did not hold: ${elapsed}ms, against a 500ms deadline`);
   assert.ok(await pipeReleased(stub), 'the run never let go of the pipe');
});

test('cli: the row for a shim that leaves a holder is its own exit', () => {
   for (const [exit, status, detail] of [
      [0, 'ok', '1.4.0 (node_modules/.bin/leji)'],
      [3, 'missing', 'node_modules/.bin/leji reported no version here'],
   ] as const) {
      const dir = gitLayer(`leji-preflight-cli-holder-${exit}-`);
      fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n');
      fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
      fs.writeFileSync(installNodeBin(dir), `#!/bin/sh\necho 1.4.0\n${HOLDER}\nexit ${exit}\n`);
      const cli = byId(preflight(dir, defaultHandoffIo() as never).checks, 'cli');
      assert.equal(cli.status, status, `exit ${exit}: ${cli.detail}`);
      assert.equal(cli.detail, detail);
      if (exit === 0) assert.equal(cli.fix, null);
   }
});

test('capture: a deadline longer than a timer can hold is still the deadline', () => {
   // Node accepts any safe integer here, and a single timer holds at most 2 ** 31 - 1
   // ms: a longer one fires at once, with a warning on stderr.
   const dir = tmpdir('leji-capture-long-deadline-');
   const stub = captureStub(dir, 'plain', 'echo 1.4.0');
   const { got, stderr } = freshRun(stub, dir, { timeoutMs: 2 ** 31, maxBytes: 4096 });
   assert.equal(got.code, null, `the run failed: ${String(got.message)}`);
   assert.equal(got.status, 0);
   assert.equal(got.stdout, '1.4.0\n');
   assert.doesNotMatch(stderr, /TimeoutOverflowWarning/);
});

test('capture: a fault in the capture returns only once the child has exited, or at the deadline', () => {
   // Neither fault can be raised through the run's inputs, so a preload puts each into
   // the capture's thread.
   const dir = tmpdir('leji-capture-fault-');
   // The stub records its pid and becomes the child to end; it ends itself in 5 s.
   const pid = `echo $$ > "$0.pid"`;

   // An exception while the child runs: the child is ended and waited on, so the run
   // returns with it gone, well before the deadline.
   const throwing = faultPreload(dir, 'throw');
   const hung = captureStub(dir, 'hung', `${pid}\nexec /bin/sleep 5`);
   const a = freshRun(hung, dir, { timeoutMs: 3_000, maxBytes: 4096 }, ['--require', throwing]).got;
   assert.ok(fs.existsSync(`${throwing}.ran`), 'the fault never reached the capture');
   assert.equal(a.message, 'injected fault');
   assert.equal(a.signal, 'SIGKILL', 'the child was ended');
   assert.equal(a.alive, false, 'the run returned with its child running');
   assert.ok((a.elapsed as number) < 3_000, `the run waited for the deadline: ${a.elapsed}ms`);

   // A kill that fails at the cap: no exit can come, so the run waits for the deadline
   // and reports the failed kill there, never as the cap is passed.
   const killing = faultPreload(dir, 'kill');
   const flood = captureStub(
      dir,
      'flood',
      `${pid}\ni=0\nwhile [ $i -lt 64 ]; do printf '%1024s' ''; i=$((i+1)); done\nexec /bin/sleep 5`,
   );
   const b = freshRun(flood, dir, { timeoutMs: 2_000, maxBytes: 4096 }, ['--require', killing]).got;
   assert.ok(fs.existsSync(`${killing}.ran`), 'the fault never reached the capture');
   assert.equal(b.code, 'EPERM');
   // The timer's own granularity is the only slack.
   assert.ok((b.elapsed as number) >= 1_900, `the run returned before the deadline: ${b.elapsed}ms`);
});

test('capture: a capture thread that ends without a report is given up past its own bounds', () => {
   // With the thread gone nothing will ever report, so the run gives up once the
   // deadline, the grace and the start bound have all passed (500 + 500 + 5,000 ms
   // here), and the deadline's failure is the result.
   const dir = tmpdir('leji-capture-vanish-');
   const vanishing = faultPreload(dir, 'vanish');
   const hung = captureStub(dir, 'hung', 'exec /bin/sleep 3');
   const { got } = freshRun(hung, dir, { timeoutMs: 500, maxBytes: 4096 }, ['--require', vanishing]);
   assert.ok(fs.existsSync(`${vanishing}.ran`), 'the fault never reached the capture');
   assert.equal(got.code, 'ETIMEDOUT');
   assert.equal(got.message, `spawn ${hung} ETIMEDOUT`);
   assert.ok((got.elapsed as number) >= 5_900, `the run gave up before its bounds: ${got.elapsed}ms`);
   assert.ok((got.elapsed as number) < PROMPT_MS, `the run was not given up: ${got.elapsed}ms`);
});

test('capture: a child returned with no stdout reports its spawn error at once', () => {
   // On EMFILE or ENFILE Node returns the child before its stdio exists, and the spawn's
   // error follows; the run is one that never started, with or without a deadline.
   const dir = tmpdir('leji-capture-no-stdout-');
   const emfile = faultPreload(dir, 'emfile');
   const stub = captureStub(dir, 'plain', 'echo 1.4.0');
   for (const timeoutMs of [2_000, 0]) {
      // With no deadline nothing in the run bounds its wait, so the fresh process's own
      // guard is what turns a run that never reports into a failure here.
      const { got } = freshRun(stub, dir, { timeoutMs, maxBytes: 4096 }, ['--require', emfile]);
      assert.equal(got.code, 'EMFILE', `deadline ${timeoutMs}: ${String(got.message)}`);
      assert.equal(got.message, `spawn ${stub} EMFILE`);
      assert.equal(got.status, null);
      assert.ok((got.elapsed as number) < 1_000, `deadline ${timeoutMs}: the error waited ${got.elapsed}ms`);
   }
   assert.ok(fs.existsSync(`${emfile}.ran`), 'the fault never reached the capture');
});

test('capture: a throw after the spawn is the run error under --unhandled-rejections=warn', () => {
   // The capture's thread runs an async body, so the throw is a rejection there, and
   // the thread inherits this mode, under which a rejection never becomes an exception.
   const dir = tmpdir('leji-capture-warn-rejection-');
   const listen = faultPreload(dir, 'listen');
   const stub = captureStub(dir, 'plain', 'echo 1.4.0');
   for (const timeoutMs of [2_000, 0]) {
      // With no deadline nothing in the run bounds its wait, so the fresh process's own
      // guard is what turns a run that never reports into a failure here.
      const flags = ['--unhandled-rejections=warn', '--require', listen];
      const { got } = freshRun(stub, dir, { timeoutMs, maxBytes: 4096 }, flags);
      assert.equal(got.message, 'injected fault', `deadline ${timeoutMs}`);
      assert.equal(got.status, null);
      assert.ok((got.elapsed as number) < 1_000, `deadline ${timeoutMs}: the error waited ${got.elapsed}ms`);
   }
   assert.ok(fs.existsSync(`${listen}.ran`), 'the fault never reached the capture');
});

// Node accepts a flag such as --max-old-space-size for a thread only by inheritance, and
// refuses it in a list handed to the thread, so these hosts get the answer only while
// the capture's thread inherits its flags untouched.
for (const flags of [['--max-old-space-size=200'], ['--max-old-space-size=200', '--input-type=module']]) {
   test(`capture: a host started with ${flags.join(' ')} still gets the probe answer`, () => {
      const dir = tmpdir('leji-capture-flags-host-');
      const stub = captureStub(dir, 'plain', 'echo 1.4.0');
      const { got } = freshRun(stub, dir, { timeoutMs: 10_000, maxBytes: 4096 }, flags);
      assert.equal(got.code, null, `the run failed: ${String(got.message)}`);
      assert.equal(got.status, 0);
      assert.equal(got.stdout, '1.4.0\n');
   });
}

test('capture: a host started with --input-type=module still gets the probe answer', () => {
   // The capture's thread inherits that flag, which makes its body a module.
   const dir = tmpdir('leji-capture-module-host-');
   const stub = captureStub(dir, 'plain', 'echo 1.4.0');
   const { got } = freshRun(stub, dir, { timeoutMs: 10_000, maxBytes: 4096 }, ['--input-type=module']);
   assert.equal(got.code, null, `the run failed: ${String(got.message)}`);
   assert.equal(got.status, 0);
   assert.equal(got.stdout, '1.4.0\n');
});

// --- the quiet run's deadline, against a real child ---------------------------
// A registration query is read for its exit alone, so nothing it prints is held, and
// what ends it at the deadline is told apart from every other failure.

/** Whether the process a stub recorded in `<stub>.pid` is still there. */
function stillRunning(stub: string): boolean {
   try {
      process.kill(Number(fs.readFileSync(`${stub}.pid`, 'utf8')), 0);
      return true;
   } catch {
      return false;
   }
}

/** A stub that records its pid, ignores SIGTERM, and becomes a sleep that ends by itself. */
const HANG = `echo $$ > "$0.pid"\ntrap '' TERM\nexec /bin/sleep 60`;

test('a quiet run returns the exit of a child that answered, and tells its deadline from every other failure', () => {
   const dir = tmpdir('leji-quiet-run-');
   const quiet = (bin: string, timeoutMs = OVERFLOW_TIMEOUT_MS) =>
      defaultHandoffIo().run(bin, [], dir, { quiet: true, timeoutMs });

   const ok = quiet(captureStub(dir, 'ok', 'exit 0'));
   assert.deepEqual([ok.error, ok.status, ok.timedOut], [undefined, 0, false]);
   const failing = quiet(captureStub(dir, 'failing', 'exit 3'));
   assert.deepEqual([failing.error, failing.status, failing.timedOut], [undefined, 3, false]);
   const absent = quiet(path.join(dir, 'absent'));
   assert.equal((absent.error as NodeJS.ErrnoException).code, 'ENOENT');
   assert.equal(absent.timedOut, false);
   // Ended by the same signal the deadline uses, before the deadline.
   const killed = quiet(captureStub(dir, 'killed', 'kill -KILL $$'));
   assert.deepEqual([killed.error, killed.signal, killed.timedOut], [undefined, 'SIGKILL', false]);

   const hung = captureStub(dir, 'hung', HANG);
   const started = Date.now();
   const late = quiet(hung, 1_000);
   const elapsed = Date.now() - started;
   assert.equal(late.timedOut, true);
   assert.notEqual(late.status, 0);
   assert.ok(elapsed < PROMPT_MS, `the deadline did not hold: ${elapsed}ms`);
   assert.equal(stillRunning(hung), false, 'the child was left running');
});

test('a quiet run holds nothing a child prints, and gives it the whole environment', async () => {
   const dir = tmpdir('leji-quiet-run-output-');
   const quiet = (bin: string) => defaultHandoffIo().run(bin, [], dir, { quiet: true, timeoutMs: OVERFLOW_TIMEOUT_MS });
   const flood = quiet(
      captureStub(dir, 'flood', `i=0\nwhile [ $i -lt 1024 ]; do printf '%1024s' ''; i=$((i+1)); done\nexit 0`),
   );
   assert.deepEqual([flood.error, flood.status, flood.stdout], [undefined, 0, undefined]);
   // A host finds its configuration through HOME.
   await withStubHosts(() => {
      const needsHome = captureStub(dir, 'needs-home', `[ -f "$HOME/registered" ]`);
      assert.equal(quiet(needsHome).status, 1);
      fs.writeFileSync(path.join(process.env.HOME as string, 'registered'), '');
      assert.equal(quiet(needsHome).status, 0);
   });
});

test('a quiet run of a native child keeps its exit, and its deadline ends one that outlives it', () => {
   // Node itself is the child, so this runs on every platform.
   const node = (program: string, timeoutMs: number) =>
      defaultHandoffIo().run(process.execPath, ['-e', program], undefined, { quiet: true, timeoutMs });
   const ok = node('process.exit(0)', OVERFLOW_TIMEOUT_MS);
   assert.deepEqual([ok.error, ok.status, ok.timedOut], [undefined, 0, false]);
   const failing = node('process.exit(3)', OVERFLOW_TIMEOUT_MS);
   assert.deepEqual([failing.error, failing.status, failing.timedOut], [undefined, 3, false]);
   const started = Date.now();
   const late = node('setTimeout(() => {}, 45_000)', 1_000);
   const elapsed = Date.now() - started;
   assert.equal(late.timedOut, true);
   assert.notEqual(late.status, 0);
   assert.ok(elapsed < PROMPT_MS, `the deadline did not hold: ${elapsed}ms`);
});

test('a run past its deadline is a timeout only when the signal that ended the child is the one the deadline sends', () => {
   // The runtime reports the deadline for every one of these.
   const error = Object.assign(new Error('spawnSync claude ETIMEDOUT'), { code: 'ETIMEDOUT' });
   const ended = (status: number | null, signal: NodeJS.Signals | null) => plainResult({ error, status, signal });
   assert.deepEqual(ended(null, 'SIGKILL'), { error, status: null, signal: 'SIGKILL', timedOut: true });
   assert.deepEqual(ended(null, 'SIGTERM'), { error: undefined, status: null, signal: 'SIGTERM', timedOut: false });
   assert.deepEqual(ended(0, null), { error: undefined, status: 0, signal: null, timedOut: false });
   assert.deepEqual(ended(null, null), { error, status: null, signal: null, timedOut: false });
   // The same signal with no deadline reported came from elsewhere.
   assert.equal(plainResult({ status: null, signal: 'SIGKILL' }).timedOut, false);
});

/** The real IO with the registration query's deadline shortened, so a test does not wait
 * for the real one. A question is answered with the first choice. */
function shortDeadlineIo(): HandoffIo {
   const io = defaultHandoffIo();
   return {
      ...io,
      readLine: async () => '1',
      run: (bin, args, cwd, opts) => io.run(bin, args, cwd, opts.capture ? opts : { ...opts, timeoutMs: 500 }),
   };
}

test('a host that never answers holds up neither the report nor the offer', async () => {
   const dir = gitLayer('leji-hung-host-');
   const started = Date.now();
   await withStubHosts(
      async (bin) => {
         for (const [detected, detail, asked] of [
            [[DETECTED_CLAUDE], CLAUDE_SILENT, ['claude']],
            [TWO_HOSTS, BOTH_SILENT, ['claude', 'codex']],
         ] as const) {
            const host = await resolveStartHost({ detected: [...detected], interactive: false });
            const { checks, ready } = preflight(dir, shortDeadlineIo() as never, { host, detected: [...detected] });
            assert.equal(ready, false);
            // The row, and right after it the next row: no fix line under it.
            const block = renderPreflight(checks, { launch: false });
            assert.match(block, new RegExp(`\\n {2}you {3}MCP server {2}${detail}\\n {2}\\S+ +Team MCP`));
            for (const name of asked)
               assert.equal(stillRunning(path.join(bin, name)), false, `${name} was left running`);
            // The offer asks the one host picked.
            const out = await printed(() =>
               offerMcpInstall({ root: dir, detected: [...detected], interactive: true, io: shortDeadlineIo() }),
            );
            assert.equal(out.split('\n').at(-1), CLAUDE_SILENT);
            assert.equal(stillRunning(path.join(bin, 'claude')), false, 'claude was left running');
         }
      },
      { claude: HANG, codex: HANG },
   );
   assert.ok(Date.now() - started < PROMPT_MS, `the hosts held the run: ${Date.now() - started}ms`);
});
