import { strict as assert } from 'node:assert';
import { execFile, execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../../dist/index.js';

// `leji doctor` end to end: the report `leji start` prints before it launches, as a
// command of its own. The central cases run both commands on the same inputs (the
// same context layer, the same stub PATH, a non-TTY so start launches nothing) and
// compare what they print. Everything outside the repository is a stub, as in
// start.test.ts.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(pkgRoot, 'dist', 'cli.js');

const temps: string[] = [];

function tmpdir(prefix: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The real `git` binary, the one program these runs cannot stub: the hook check asks
 * git where hooks live. */
function gitBin(): string {
   try {
      return execFileSync('bash', ['-lc', 'command -v git'], { encoding: 'utf8' }).trim();
   } catch {
      return '/usr/bin/git';
   }
}

/** A directory of executable stubs plus a link to the real git: the WHOLE PATH of
 * every run below, so detection finds exactly what a case declares. */
function stubs(spec: Record<string, string>): string {
   const dir = tmpdir('leji-doctor-stubs-');
   for (const [name, body] of Object.entries(spec)) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
   }
   fs.symlinkSync(gitBin(), path.join(dir, 'git'));
   return dir;
}

const VERSION_STUB = 'echo 1.4.0';
const LAUNCH_SENTENCE = ' The agent starts either way.';

interface CliResult {
   code: number;
   stdout: string;
   stderr: string;
}

async function runLeji(args: string[], cwd: string, env: Record<string, string>): Promise<CliResult> {
   return new Promise((resolve) => {
      execFile(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
         resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
      });
   });
}

/**
 * A committed context layer in its own repository, built as start.test.ts builds it:
 * `leji init --yes` plus `git init`. `declared` adds an npm declaration of the CLI
 * and the bin shim its install would have produced, which is what makes the `cli`
 * row `ok`: the probe executes that shim directly and it answers 1.4.0. `shim`
 * replaces the shim's body (a case that records the probe).
 */
function layer(opts: { declared?: boolean; hosts?: Record<string, string>; shim?: string } = {}): {
   dir: string;
   env: Record<string, string>;
} {
   const dir = tmpdir('leji-doctor-');
   const home = tmpdir('leji-doctor-home-');
   const bare = { PATH: stubs({}), HOME: home };
   execFileSync(process.execPath, [cli, 'init', '--yes', '--name', 'demo-context'], {
      cwd: dir,
      env: { ...process.env, ...bare },
      stdio: 'ignore',
   });
   if (opts.declared) {
      fs.writeFileSync(
         path.join(dir, 'package.json'),
         '{\n  "name": "demo",\n  "devDependencies": { "@leji-org/leji": "^1" }\n}\n',
      );
      fs.writeFileSync(path.join(dir, 'package-lock.json'), '{ "lockfileVersion": 3 }\n');
      const binDir = path.join(dir, 'node_modules', '.bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'leji'), `#!/bin/sh\n${opts.shim ?? VERSION_STUB}\n`, { mode: 0o755 });
   }
   execFileSync('git', ['init', '-q'], { cwd: dir, env: { ...process.env, ...bare } });
   const stubDir = stubs({ leji: VERSION_STUB, ...(opts.hosts ?? {}) });
   return { dir, env: { PATH: stubDir, HOME: home } };
}

/** The ready state start.test.ts uses: the CLI declared and answering, the host
 * reporting the server registered, `.mcp.json` present, and the clone hook installed. */
function readyLayer(): { dir: string; env: Record<string, string> } {
   const l = layer({ declared: true, hosts: { claude: 'exit 0' } });
   fs.writeFileSync(path.join(l.dir, '.mcp.json'), '{ "mcpServers": {} }\n');
   execFileSync(process.execPath, [cli, 'ci', '--hooks'], {
      cwd: l.dir,
      env: { ...process.env, ...l.env },
      stdio: 'ignore',
   });
   return l;
}

/** Start's output above its launch line: the Setup block, as start printed it. */
function aboveLaunch(stdout: string): string {
   const cut = stdout.indexOf('No coding agent was launched.');
   assert.ok(cut > 0, `start printed its entry instructions: ${stdout}`);
   return stdout.slice(0, cut).trimEnd() + '\n';
}

/** Doctor's block equals start's, line for line, except the closing line, which is
 * start's with the agent sentence removed. */
function assertSameBlock(doctor: string, start: string): void {
   const d = doctor.split('\n');
   const s = aboveLaunch(start).split('\n');
   assert.equal(d.length, s.length, `same number of lines:\n${doctor}\n---\n${start}`);
   const closing = d.length - 2; // the last element is the empty string after the final newline
   assert.deepEqual(d.slice(0, closing), s.slice(0, closing), 'every line above the closing line is identical');
   assert.ok(s[closing].endsWith(LAUNCH_SENTENCE), `start's closing line carries the sentence: ${s[closing]}`);
   assert.equal(d[closing], s[closing].slice(0, -LAUNCH_SENTENCE.length), 'the closing line drops only the sentence');
   assert.equal(d[closing + 1], '');
}

// --- doctor against start, on identical inputs ---------------------------------------

test('doctor prints the block start prints above its launch line, except the closing line', async () => {
   // One host reporting the server unregistered, no `.mcp.json`, no hook: a fix for this
   // user and one for a maintainer, so the closing line has both counts.
   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1' } });
   const start = await runLeji(['start'], dir, env);
   const doctor = await runLeji(['doctor'], dir, env);
   assert.equal(start.code, 0, start.stderr);
   assert.equal(doctor.code, 1, 'the clone is not ready');
   assertSameBlock(doctor.stdout, start.stdout);
   assert.match(doctor.stdout, /^ {2}2 fixes for you, 1 for a maintainer\.$/m);
});

test('doctor --json is start --json apart from `command`', async () => {
   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1' } });
   const start = await runLeji(['start', '--json'], dir, env);
   const doctor = await runLeji(['doctor', '--json'], dir, env);
   assert.equal(start.code, 0, start.stderr);
   assert.equal(doctor.code, 1, 'the exit status agrees with `ready`');
   assert.equal(doctor.stdout, start.stdout.replace('"command": "start"', '"command": "doctor"'));
   const doc = JSON.parse(doctor.stdout) as { command: string; ok: boolean; ready: boolean };
   assert.equal(doc.command, 'doctor');
   assert.equal(doc.ok, true, 'the report was produced');
   assert.equal(doc.ready, false);
});

test("with several hosts and no --agent, both comparisons hold and the unresolved fix is start's", async () => {
   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1', codex: 'exit 1' } });
   const start = await runLeji(['start'], dir, env);
   const doctor = await runLeji(['doctor'], dir, env);
   assert.equal(doctor.code, 1);
   assertSameBlock(doctor.stdout, start.stdout);
   assert.match(doctor.stdout, /^ {8}\$ leji start$/m);

   const startJson = await runLeji(['start', '--json'], dir, env);
   const doctorJson = await runLeji(['doctor', '--json'], dir, env);
   assert.equal(doctorJson.stdout, startJson.stdout.replace('"command": "start"', '"command": "doctor"'));
   const doc = JSON.parse(doctorJson.stdout) as { checks: { id: string; status: string; fix: string[] | null }[] };
   const mcp = doc.checks.find((c) => c.id === 'mcp');
   assert.equal(mcp?.status, 'unresolved');
   assert.deepEqual(mcp?.fix, ['leji start', 'leji doctor --agent claude-code', 'leji doctor --agent codex']);
});

test('doctor --root from another directory prints fixes that name that root', async () => {
   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1', codex: 'exit 1' } });
   const elsewhere = tmpdir('leji-doctor-elsewhere-');
   const fixes = [
      `leji start --root ${dir}`,
      `leji doctor --agent claude-code --root ${dir}`,
      `leji doctor --agent codex --root ${dir}`,
   ];
   const json = await runLeji(['doctor', '--json', '--root', dir], elsewhere, env);
   assert.equal(json.code, 1, json.stderr);
   const doc = JSON.parse(json.stdout) as { checks: { id: string; status: string; fix: string[] | null }[] };
   const mcp = doc.checks.find((c) => c.id === 'mcp');
   assert.equal(mcp?.status, 'unresolved');
   assert.deepEqual(mcp?.fix, fixes);
   const human = await runLeji(['doctor', '--root', dir], elsewhere, env);
   assert.equal(human.code, 1, human.stderr);
   for (const fix of fixes) assert.ok(human.stdout.includes(`$ ${fix}\n`), `${fix}\n${human.stdout}`);
});

test('doctor --root names a root holding a space in single quotes, so each fix runs as printed', async () => {
   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1', codex: 'exit 1' } });
   const root = path.join(tmpdir('leji-doctor-spaced-'), 'a b');
   fs.renameSync(dir, root);
   const elsewhere = tmpdir('leji-doctor-elsewhere-');
   const fixes = [
      `leji start --root '${root}'`,
      `leji doctor --agent claude-code --root '${root}'`,
      `leji doctor --agent codex --root '${root}'`,
   ];
   const json = await runLeji(['doctor', '--json', '--root', root], elsewhere, env);
   assert.equal(json.code, 1, json.stderr);
   const doc = JSON.parse(json.stdout) as { checks: { id: string; status: string; fix: string[] | null }[] };
   const mcp = doc.checks.find((c) => c.id === 'mcp');
   assert.equal(mcp?.status, 'unresolved');
   assert.deepEqual(mcp?.fix, fixes);
   const human = await runLeji(['doctor', '--root', root], elsewhere, env);
   assert.equal(human.code, 1, human.stderr);
   for (const fix of fixes) assert.ok(human.stdout.includes(`$ ${fix}\n`), `${fix}\n${human.stdout}`);
});

// --- what doctor does on its own ------------------------------------------------------

test('doctor offers nothing and launches nothing', async () => {
   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1' } });
   const r = await runLeji(['doctor'], dir, env);
   assert.ok(r.stdout.includes('Setup for this clone'), r.stdout);
   assert.ok(!r.stdout.includes('No coding agent was launched.'), 'no entry instructions');
   assert.ok(!r.stdout.includes('Starting '), 'no launch');
   assert.ok(!r.stdout.includes('Register the Leji MCP server'), 'no MCP offer');
   assert.ok(!r.stdout.includes('Install the pre-commit hook'), 'no hook offer');
   assert.ok(!r.stdout.includes('either way'), 'no promise about an agent');
});

test('doctor exits 1 on a fresh clone with no hook, in both modes', async () => {
   const { dir, env } = layer({ declared: true });
   const human = await runLeji(['doctor'], dir, env);
   assert.equal(human.code, 1, human.stderr);
   assert.match(human.stdout, /^ {2}you {3}Git hook {4}none yet \(per clone\)$/m);
   assert.match(human.stdout, /^ {2}1 fix for you\.$/m);
   const json = await runLeji(['doctor', '--json'], dir, env);
   assert.equal(json.code, 1);
   assert.equal((JSON.parse(json.stdout) as { ready: boolean }).ready, false);
});

test('doctor exits 0 on a ready clone, in both modes', async () => {
   const { dir, env } = readyLayer();
   const json = await runLeji(['doctor', '--json'], dir, env);
   assert.equal(json.code, 0, json.stderr);
   const doc = JSON.parse(json.stdout) as { ready: boolean; checks: { id: string; status: string; detail: string }[] };
   assert.equal(doc.ready, true);
   assert.deepEqual(
      doc.checks.map((c) => c.status),
      ['ok', 'ok', 'ok', 'ok'],
   );
   // The `cli` row is `ok` because the declared CLI resolves in this context layer: the probe
   // runs the installed shim, not whatever `leji` the machine has.
   assert.equal(doc.checks[0].detail, '1.4.0 (node_modules/.bin/leji)');
   const human = await runLeji(['doctor'], dir, env);
   assert.equal(human.code, 0, human.stderr);
   assert.match(human.stdout, /^ {2}Setup complete\.$/m);
});

// --- a pre-commit the repository already has ------------------------------------------

/** The block for the plain `leji` on PATH, from its committed golden. */
const BLOCK = fs.readFileSync(path.resolve(pkgRoot, '..', '..', 'fixtures', 'ci-goldens', 'husky-fallback.sh'), 'utf8');

/** A layer whose committed hooks directory (`core.hooksPath=.githooks`) holds this pre-commit. */
function layerWithHook(body: string): { dir: string; env: Record<string, string>; hook: string } {
   const l = layer();
   execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: l.dir });
   const hook = path.join(l.dir, '.githooks', 'pre-commit');
   fs.mkdirSync(path.dirname(hook), { recursive: true });
   fs.writeFileSync(hook, body, { mode: 0o755 });
   return { ...l, hook };
}

test('ci --hooks merges the block into the repository’s own pre-commit, and doctor then reads it ok', async () => {
   const { dir, env, hook } = layerWithHook('#!/bin/sh\necho mine\n');
   const first = await runLeji(['ci', '--hooks'], dir, env);
   assert.equal(first.code, 0, first.stderr);
   assert.ok(
      first.stdout.startsWith(
         'Merged leji hook block into .githooks/pre-commit (validate + index --check before every commit; remove the leji block to opt out).\n',
      ),
      first.stdout,
   );
   assert.equal(
      fs.readFileSync(hook, 'utf8'),
      `#!/bin/sh\n${BLOCK}\necho mine\n`,
      'the block first, its own lines after',
   );
   const second = await runLeji(['ci', '--hooks'], dir, env);
   assert.equal(second.code, 0, second.stderr);
   assert.ok(second.stdout.startsWith('Hook block already current in .githooks/pre-commit'), second.stdout);
   const doctor = await runLeji(['doctor'], dir, env);
   assert.match(doctor.stdout, /^ {2}ok {4}Git hook {4}runs leji checks before each commit: \.githooks\/pre-commit$/m);
});

test('ci --hooks leaves a Python pre-commit as it is and prints the block, and doctor prints it too', async () => {
   const own = '#!/usr/bin/env python3\nprint("mine")\n';
   const { dir, env, hook } = layerWithHook(own);
   const human = await runLeji(['ci', '--hooks'], dir, env);
   assert.equal(human.code, 0, human.stderr);
   const lead =
      '.githooks/pre-commit was not modified (its #! line runs python3, not a POSIX shell leji recognizes); have the hook run these two checks itself:';
   assert.ok(human.stdout.startsWith(`${lead}\n\n${BLOCK}\n`), human.stdout);
   assert.equal(fs.readFileSync(hook, 'utf8'), own, 'left byte for byte');
   const json = await runLeji(['ci', '--hooks', '--json'], dir, env);
   assert.equal(json.code, 0, json.stderr);
   const doc = JSON.parse(json.stdout) as Record<string, unknown>;
   assert.deepEqual(Object.keys(doc), [
      'command',
      'ok',
      'hook',
      'action',
      'reason',
      'interpreter',
      'snippet',
      'ecosystem',
   ]);
   assert.equal(doc.action, 'manual');
   assert.equal(doc.reason, 'non-shell-hook');
   assert.equal(doc.interpreter, 'python3');
   assert.equal(doc.snippet, BLOCK);
   assert.equal(fs.readFileSync(hook, 'utf8'), own);
   const doctor = await runLeji(['doctor'], dir, env);
   assert.match(doctor.stdout, /^ {2}team {2}Git hook {4}not leji-managed; add the block to \.githooks\/pre-commit$/m);
   const pasted = BLOCK.trimEnd()
      .split('\n')
      .map((l) => `        ${l}`)
      .join('\n');
   assert.ok(doctor.stdout.includes(pasted), `the row prints the block to paste:\n${doctor.stdout}`);
   assert.ok(!doctor.stdout.includes('$ leji ci --hooks'), 'never the command that declines this hook');
});

/** Three hooks of fixtures/hook-detect that run both checks from their own lines. */
const OWN_CHECK_HOOKS = ['or-exit.sh', 'joined.sh', 'quoted-runner.sh'].map((name) =>
   fs.readFileSync(path.resolve(pkgRoot, '..', '..', 'fixtures', 'hook-detect', name), 'utf8'),
);

/** The hook row doctor and start both report. */
async function hookRow(command: string, dir: string, env: Record<string, string>): Promise<Record<string, unknown>> {
   const r = await runLeji([command, '--json'], dir, env);
   const doc = JSON.parse(r.stdout) as { checks: Record<string, unknown>[] };
   return doc.checks.find((c) => c.id === 'hook')!;
}

/** The `pre-commit` husky writes in `.husky/_`, which git runs and which runs the user's own. */
const HUSKY_DISPATCHER = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';

function plant(hook: string, body: string, mode: number): void {
   fs.mkdirSync(path.dirname(hook), { recursive: true });
   fs.writeFileSync(hook, body);
   fs.chmodSync(hook, mode);
}

test('ci --hooks leaves a pre-commit that already runs both checks, and doctor and start read it ok', async () => {
   for (const [rel, hooksPath, mode] of [
      ['.git/hooks/pre-commit', undefined, 0o755],
      ['.githooks/pre-commit', '.githooks', 0o755],
      ['.husky/pre-commit', '.husky', 0o755],
      // Husky's dispatcher runs this one through `sh`, so it needs no execute bit.
      ['.husky/pre-commit', '.husky/_', 0o644],
   ] as const) {
      const { dir, env } = layer();
      if (hooksPath !== undefined) execFileSync('git', ['config', 'core.hooksPath', hooksPath], { cwd: dir });
      if (hooksPath === '.husky/_') plant(path.join(dir, hooksPath, 'pre-commit'), HUSKY_DISPATCHER, 0o755);
      const hook = path.join(dir, rel);
      for (const own of OWN_CHECK_HOOKS) {
         const label = `${hooksPath}: ${own}`;
         plant(hook, own, mode);
         for (let turn = 0; turn < 2; turn++) {
            const human = await runLeji(['ci', '--hooks'], dir, env);
            assert.equal(human.code, 0, human.stderr);
            const line = `${rel} already runs \`leji validate\` and \`leji index --check\`; no leji block added.\n`;
            assert.ok(human.stdout.startsWith(line), `${label}\n${human.stdout}`);
         }
         const json = await runLeji(['ci', '--hooks', '--json'], dir, env);
         const doc = JSON.parse(json.stdout) as Record<string, unknown>;
         assert.deepEqual(Object.keys(doc), ['command', 'ok', 'hook', 'action', 'managed', 'reason', 'ecosystem']);
         assert.deepEqual([doc.hook, doc.action, doc.managed, doc.reason], [rel, 'unchanged', 'none', 'runs-checks']);
         assert.equal(fs.readFileSync(hook, 'utf8'), own, label);
         if (process.platform !== 'win32') assert.equal(fs.statSync(hook).mode & 0o777, mode, label);
         const row = { id: 'hook', status: 'ok', detail: `runs leji checks from its own lines: ${rel}`, fix: null };
         assert.deepEqual(await hookRow('doctor', dir, env), row, label);
         assert.deepEqual(await hookRow('start', dir, env), row, label);
      }
   }
});

test(
   'a pre-commit with both checks that git cannot run, or leji may not write, or that is no shell script is handled as before',
   { skip: process.platform === 'win32' },
   async () => {
      const own = OWN_CHECK_HOOKS[0];
      const own1 = own.slice('#!/bin/sh\n'.length);
      const ci = async (dir: string, env: Record<string, string>): Promise<Record<string, unknown>> =>
         JSON.parse((await runLeji(['ci', '--hooks', '--json'], dir, env)).stdout) as Record<string, unknown>;

      // In .git/hooks with no execute bit, or none for its owner: the block, and the
      // execute bits where there were none at all.
      const plain = layer();
      const hook = path.join(plain.dir, '.git', 'hooks', 'pre-commit');
      for (const [before, after] of [
         [0o644, 0o755],
         [0o655, 0o655],
      ]) {
         plant(hook, own, before);
         const row = await hookRow('doctor', plain.dir, plain.env);
         assert.equal(row.detail, 'not leji-managed; add the block to .git/hooks/pre-commit');
         assert.deepEqual([row.status, row.fix], ['missing', ['leji ci --hooks']]);
         assert.equal((await ci(plain.dir, plain.env)).action, 'updated');
         assert.equal(fs.readFileSync(hook, 'utf8'), `#!/bin/sh\n${BLOCK}\n${own1}`);
         assert.equal(fs.statSync(hook).mode & 0o777, after);
      }

      // Husky's hook with its dispatcher missing, or one git cannot run: git runs nothing.
      for (const dispatcher of [undefined, 0o644]) {
         const v9 = layer();
         execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: v9.dir });
         if (dispatcher !== undefined) {
            plant(path.join(v9.dir, '.husky', '_', 'pre-commit'), HUSKY_DISPATCHER, dispatcher);
         }
         const userHook = path.join(v9.dir, '.husky', 'pre-commit');
         plant(userHook, own, 0o755);
         const gap = await hookRow('doctor', v9.dir, v9.env);
         assert.equal(gap.detail, 'no leji block in .husky/pre-commit');
         assert.deepEqual([gap.status, gap.fix], ['shared-gap', ['leji ci --hooks']]);
         assert.equal((await ci(v9.dir, v9.env)).action, 'updated');
         assert.equal(fs.readFileSync(userHook, 'utf8'), `${own}\n${BLOCK}`);
      }

      // A linked worktree, whose hook is in the common git directory, and a hooks
      // directory outside the repository: the block to add by hand, the hook as it was.
      const main = layer();
      const identity = ['-c', 'user.email=t@e.com', '-c', 'user.name=T'];
      execFileSync('git', ['add', '-A'], { cwd: main.dir });
      execFileSync('git', [...identity, 'commit', '-qm', 'seed'], { cwd: main.dir });
      const worktree = path.join(tmpdir('leji-doctor-wt-'), 'wt');
      execFileSync('git', ['worktree', 'add', '-q', worktree], { cwd: main.dir, stdio: 'ignore' });
      const common = path.join(main.dir, '.git', 'hooks', 'pre-commit');
      const external = layer();
      const outside = path.join(tmpdir('leji-doctor-external-'), 'pre-commit');
      execFileSync('git', ['config', 'core.hooksPath', path.dirname(outside)], { cwd: external.dir });
      for (const [dir, env, target, detail] of [
         [worktree, main.env, common, 'hooks dir is outside this worktree: '],
         [external.dir, external.env, outside, 'add it yourself; hooks run from '],
      ] as const) {
         plant(target, own, 0o755);
         const doc = await ci(dir, env);
         assert.deepEqual([doc.action, doc.reason, doc.snippet], ['manual', 'outside-root', BLOCK], detail);
         assert.equal(fs.readFileSync(target, 'utf8'), own, detail);
         const manual = await hookRow('doctor', dir, env);
         assert.ok((manual.detail as string).startsWith(detail), manual.detail as string);
         assert.deepEqual([manual.status, manual.fix], ['missing', BLOCK.split('\n')]);
      }

      // A Python hook git runs itself, in husky's direct layout, with both lines in a string.
      const husky = layer();
      execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: husky.dir });
      const python = `#!/usr/bin/env python3\nprint("""\n${own1}""")\n`;
      const direct = path.join(husky.dir, '.husky', 'pre-commit');
      plant(direct, python, 0o755);
      const gap = await hookRow('doctor', husky.dir, husky.env);
      assert.equal(gap.detail, 'no leji block in .husky/pre-commit');
      assert.deepEqual([gap.status, gap.fix], ['shared-gap', ['leji ci --hooks']]);
      assert.equal((await ci(husky.dir, husky.env)).action, 'updated');
      assert.equal(fs.readFileSync(direct, 'utf8'), `${python}\n${BLOCK}`);
   },
);

test('doctor --agent bogus is a usage error in both modes, before any output', async () => {
   const { dir, env } = layer({ declared: true });
   for (const args of [
      ['doctor', '--agent', 'bogus'],
      ['doctor', '--agent', 'bogus', '--json'],
   ]) {
      const r = await runLeji(args, dir, env);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.stderr, /--agent must be a launchable host/);
      assert.equal(r.stdout.trim(), '', 'nothing is reported for a rejected argument');
   }
});

test('doctor on a missing boot profile exits 1 in both modes', async () => {
   const { dir, env } = layer({ declared: true });
   fs.rmSync(path.join(dir, 'docs', 'boot-profile.md'));
   const json = await runLeji(['doctor', '--json'], dir, env);
   assert.equal(json.code, 1);
   const doc = JSON.parse(json.stdout) as Record<string, unknown>;
   assert.deepEqual(Object.keys(doc), ['command', 'ok', 'ready', 'error', 'checks', 'ecosystem']);
   assert.equal(doc.command, 'doctor');
   assert.equal(doc.ok, false);
   assert.equal(doc.ready, false);
   assert.equal(doc.error, 'boot-missing');
   assert.deepEqual(doc.checks, []);
   const human = await runLeji(['doctor'], dir, env);
   assert.equal(human.code, 1);
   assert.match(human.stderr, /boot profile docs\/boot-profile\.md is missing or invalid; run leji validate/);
   assert.equal(human.stdout, '', 'no block for a context layer with nothing to enter');
});

test('doctor on a repository with no leji.json is the findings envelope, exit 1', async () => {
   const dir = tmpdir('leji-doctor-bare-');
   const r = await runLeji(['doctor', '--json'], dir, { PATH: stubs({}), HOME: tmpdir('leji-doctor-home-') });
   assert.equal(r.code, 1);
   const doc = JSON.parse(r.stdout) as { command: string; ok: boolean; findings: unknown[] };
   assert.equal(doc.command, 'doctor');
   assert.equal(doc.ok, false);
   assert.ok(Array.isArray(doc.findings));
});

test('doctor rejects undeclared flags, --yes included, with exit 2', async () => {
   const { dir, env } = layer({ declared: true });
   for (const flag of ['--yes', '-y', '--dry-run', '--strict', '--', '--frobnicate']) {
      const r = await runLeji(['doctor', flag], dir, env);
      assert.equal(r.code, 2, `${flag}: ${r.stdout}${r.stderr}`);
      assert.ok(!r.stdout.includes('Setup for this clone'), `${flag} runs nothing`);
   }
});

// --- a terminal: never a prompt, never a write ----------------------------------------

/** A snapshot of every file under dir, `.git` included (the clone hook lives there):
 * relpath -> sha256. */
function snapshot(dir: string): [string, string][] {
   const out: [string, string][] = [];
   const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
         const p = path.join(d, e.name);
         if (e.isDirectory()) walk(p);
         else out.push([path.relative(dir, p), crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')]);
      }
   };
   walk(dir);
   return out;
}

/** How every question the CLI asks ends: `<question> [<default>]: `. */
const PROMPT = /\[[^\]\n]*\]: /;

/**
 * Run doctor in process with stdin reporting a terminal: the one input `start` reads
 * to decide it may prompt, offer, and launch. PATH and HOME are the case's for the
 * duration. Everything the command writes to stdout is captured, `process.stdout.write`
 * included, which is where a prompt's question would go.
 */
async function runOnTerminal(args: string[], env: Record<string, string>): Promise<CliResult> {
   const out: string[] = [];
   const err: string[] = [];
   const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
   const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
   const log = console.log;
   const error = console.error;
   const write = process.stdout.write;
   console.log = (...a: unknown[]) => void out.push(a.map(String).join(' ') + '\n');
   console.error = (...a: unknown[]) => void err.push(a.map(String).join(' ') + '\n');
   process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      // The CLI writes text; the test runner's own reports are binary and pass through.
      if (typeof chunk !== 'string')
         return (write as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
      out.push(chunk);
      // A question is answered with Enter (its default), so a regression that asks
      // one fails on the assertions below instead of waiting on input forever.
      if (PROMPT.test(chunk)) setImmediate(() => process.stdin.push('\n'));
      const written = rest.find((r) => typeof r === 'function') as (() => void) | undefined;
      if (written) process.nextTick(written);
      return true;
   }) as typeof process.stdout.write;
   Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
   Object.assign(process.env, env);
   try {
      const code = await run(args);
      return { code, stdout: out.join(''), stderr: err.join('') };
   } finally {
      console.log = log;
      console.error = error;
      process.stdout.write = write;
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
      if (saved.PATH === undefined) delete process.env.PATH;
      else process.env.PATH = saved.PATH;
      if (saved.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = saved.HOME;
   }
}

/** Stub bodies that append their own argv to `log` before answering. */
function recording(log: string, name: string, then: string): string {
   return `echo "${name} $*" >> '${log}'\n${then}`;
}

test('on a terminal with two hosts and no --agent, doctor prompts for nothing', async () => {
   const log = path.join(tmpdir('leji-doctor-log-'), 'calls');
   const { dir, env } = layer({
      declared: true,
      shim: recording(log, 'shim', VERSION_STUB),
      hosts: { claude: recording(log, 'claude', 'exit 1'), codex: recording(log, 'codex', 'exit 1') },
   });
   const r = await runOnTerminal(['doctor', '--root', dir], env);
   assert.equal(r.code, 1, r.stderr);
   // A host prompt would print its question and then resolve a host; neither happened.
   assert.doesNotMatch(r.stdout, PROMPT, 'no prompt was printed');
   assert.match(r.stdout, /^ {2}you {3}MCP server {2}pick one: Claude Code, Codex$/m);
   // With no host selected, each launchable host's own registration query runs
   // after the version probe, and nothing is registered or launched.
   assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
      'shim --version',
      'claude mcp get leji',
      'codex mcp get leji',
   ]);
});

test('on a terminal with one host, doctor queries and offers nothing more, and writes nothing', async () => {
   // The state where `start` on a terminal offers both personal fixes: the host
   // registration and the clone hook.
   const log = path.join(tmpdir('leji-doctor-log-'), 'calls');
   const { dir, env } = layer({
      declared: true,
      shim: recording(log, 'shim', VERSION_STUB),
      hosts: { claude: recording(log, 'claude', 'exit 1') },
   });
   const before = snapshot(dir);
   const r = await runOnTerminal(['doctor', '--root', dir], env);
   assert.equal(r.code, 1, r.stderr);
   assert.doesNotMatch(r.stdout, PROMPT, 'no offer was printed');
   assert.match(r.stdout, /^ {2}you {3}MCP server {2}not registered for Claude Code$/m);
   // The version probe and the host's registration query, and nothing else: no
   // `claude mcp add`, and no launch.
   assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['shim --version', 'claude mcp get leji']);
   assert.deepEqual(snapshot(dir), before, 'the tree, .git included, is byte-identical');
});

// --- text from the repository, and the printed commands --------------------------------
// The boot profile's name and git's report of the hooks path reach the terminal with
// every control character written as an escape, and each printed command passes each
// word as one argument to the shell of the platform it runs on.

const WINDOWS = process.platform === 'win32';
/** U+0000 to U+001F, U+007F and U+0080 to U+009F, the line feed excepted. */
const CONTROL_BUT_LF = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const BOOT_PROMPT = "Read ./docs/boot-profile.md, follow it, and tell me when you're ready.";
const MISSING_BOOT = 'docs/boot\u001b[2J\t\u007f\u009bprofile.md';
const HOOKS_PATH = 'git\u001b[31mhooks\u007f\u009b';
const HOOK_ROW = '  team  Git hook    no leji block in git\\u001b[31mhooks\\u007f\\u009b/pre-commit';
/** A name holding a command substitution, a backtick pair, a double quote and a single quote. */
const SHELL_NAME = 'docs/a$(touch marker)b`touch marker`c"d\'e.md';
/** A trailing backslash, and a single quote, a double quote, a `;` and a command substitution. */
const HOST_ARGS = ['--model', 'opus', 'x\\', 'a\'b"c; $(touch marker)'];

/** The manifest's bootProfilePath set to `name`; `present` renames the boot profile to it. */
function bootProfileAt(dir: string, name: string, present: boolean): void {
   const at = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(at, 'utf8')) as Record<string, unknown>;
   manifest.bootProfilePath = name;
   fs.writeFileSync(at, JSON.stringify(manifest, null, 2) + '\n');
   if (present) fs.renameSync(path.join(dir, 'docs', 'boot-profile.md'), path.join(dir, name));
}

/** The two entry commands, each printed as `shown` writes it for its host. */
function entryCommands(shown: (bin: string) => string): string {
   return `   ${shown('claude')}\n   ${shown('codex')}\n`;
}

test('the boot profile line: a path holding control characters prints them as escapes', async () => {
   const { dir, env } = layer({ declared: true });
   bootProfileAt(dir, MISSING_BOOT, false);
   for (const command of ['start', 'doctor']) {
      const r = await runLeji([command], dir, env);
      assert.equal(
         r.stderr,
         'leji: boot profile docs/boot\\u001b[2J\\t\\u007f\\u009bprofile.md is missing or invalid; run leji validate\n',
         command,
      );
      assert.equal(r.stdout, '', command);
      assert.equal(r.code, 1, command);
   }
});

test('the boot profile line: --json is unchanged', async () => {
   const { dir, env } = layer({ declared: true });
   bootProfileAt(dir, MISSING_BOOT, false);
   for (const command of ['start', 'doctor']) {
      const r = await runLeji([command, '--json'], dir, env);
      assert.equal(r.code, 1, command);
      const doc = JSON.parse(r.stdout) as { command: string; error: string };
      assert.equal(doc.command, command);
      assert.equal(doc.error, 'boot-missing');
      assert.ok(!r.stdout.includes('docs/boot'), 'the document holds no path');
   }
});

test('the Setup rows: a hooks path holding control characters prints them as escapes', async () => {
   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1' } });
   execFileSync('git', ['config', 'core.hooksPath', HOOKS_PATH], { cwd: dir });
   const doctor = await runLeji(['doctor'], dir, env);
   assert.equal(doctor.code, 1, doctor.stderr);
   assert.ok(doctor.stdout.split('\n').includes(HOOK_ROW), doctor.stdout);
   assert.doesNotMatch(doctor.stdout, CONTROL_BUT_LF);
   const start = await runLeji(['start'], dir, env);
   assert.equal(start.code, 0, start.stderr);
   assertSameBlock(doctor.stdout, start.stdout);
   assert.doesNotMatch(start.stdout, CONTROL_BUT_LF);
   // The fixture's boot profile name is printed in double quotes on every platform.
   assert.ok(start.stdout.includes(entryCommands((bin) => `${bin} "${BOOT_PROMPT}"`)), start.stdout);
});

test('the Setup rows: a root holding a control character prints it as an escape in each fix line', async () => {
   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1', codex: 'exit 1' } });
   const root = path.join(tmpdir('leji-doctor-control-'), 'a\u007fb');
   fs.renameSync(dir, root);
   const elsewhere = tmpdir('leji-doctor-elsewhere-');
   const shown = `'${root.replace('\u007f', '\\u007f')}'`;
   const human = await runLeji(['doctor', '--root', root], elsewhere, env);
   assert.equal(human.code, 1, human.stderr);
   for (const fix of [
      `leji start --root ${shown}`,
      `leji doctor --agent claude-code --root ${shown}`,
      `leji doctor --agent codex --root ${shown}`,
   ]) {
      assert.ok(human.stdout.includes(`        $ ${fix}\n`), `${fix}\n${human.stdout}`);
   }
   assert.doesNotMatch(human.stdout, CONTROL_BUT_LF);
});

test('the Setup rows: --json keeps the exact strings', async () => {
   type Doc = { ready: boolean; checks: { id: string; detail: string; fix: string[] | null }[] };
   const hooks = layer({ declared: true, hosts: { claude: 'exit 1' } });
   execFileSync('git', ['config', 'core.hooksPath', HOOKS_PATH], { cwd: hooks.dir });
   const json = await runLeji(['doctor', '--json'], hooks.dir, hooks.env);
   assert.equal(json.code, 1, json.stderr);
   assert.ok(!json.stdout.includes('\u001b'), 'the JSON text holds no U+001B itself');
   const doc = JSON.parse(json.stdout) as Doc;
   assert.equal(doc.ready, false);
   const hook = doc.checks.find((c) => c.id === 'hook');
   assert.equal(hook?.detail, `no leji block in ${HOOKS_PATH}/pre-commit`);
   assert.deepEqual(hook?.fix, ['leji ci --hooks']);

   const { dir, env } = layer({ declared: true, hosts: { claude: 'exit 1', codex: 'exit 1' } });
   const root = path.join(tmpdir('leji-doctor-control-'), 'a\u007fb');
   fs.renameSync(dir, root);
   const rooted = await runLeji(['doctor', '--json', '--root', root], tmpdir('leji-doctor-elsewhere-'), env);
   assert.equal(rooted.code, 1, rooted.stderr);
   const mcp = (JSON.parse(rooted.stdout) as Doc).checks.find((c) => c.id === 'mcp');
   assert.deepEqual(mcp?.fix, [
      `leji start --root '${root}'`,
      `leji doctor --agent claude-code --root '${root}'`,
      `leji doctor --agent codex --root '${root}'`,
   ]);
});

test('the entry commands: a boot profile named with control characters prints them as escapes', async () => {
   const first = layer({ declared: true });
   bootProfileAt(first.dir, 'docs/boot\u007f\u009bprofile.md', true);
   const plain = await runLeji(['start', '--', 'x\u007fy'], first.dir, first.env);
   assert.equal(plain.code, 0, plain.stderr);
   // Escapes alone keep the double quotes, on Windows as elsewhere.
   const prompt = '"Read ./docs/boot\\u007f\\u009bprofile.md, follow it, and tell me when you\'re ready."';
   assert.ok(plain.stdout.includes(entryCommands((bin) => `${bin} "x\\u007fy" ${prompt}`)), plain.stdout);
   assert.doesNotMatch(plain.stdout, CONTROL_BUT_LF);

   const second = layer({ declared: true });
   bootProfileAt(second.dir, 'docs/boot\u007f\u009b$x-profile.md', true);
   const quoted = await runLeji(['start'], second.dir, second.env);
   assert.equal(quoted.code, 0, quoted.stderr);
   const shown = WINDOWS
      ? '"Read ./docs/boot\\u007f\\u009b`$x-profile.md, follow it, and tell me when you\'re ready."'
      : "'Read ./docs/boot\\u007f\\u009b$x-profile.md, follow it, and tell me when you'\\''re ready.'";
   assert.ok(quoted.stdout.includes(entryCommands((bin) => `${bin} ${shown}`)), quoted.stdout);
   assert.doesNotMatch(quoted.stdout, CONTROL_BUT_LF);
});

test('the entry commands: a boot profile named with U+001B prints it as an escape', async (t) => {
   const { dir, env } = layer({ declared: true });
   try {
      bootProfileAt(dir, 'docs/boot\u001b[31m\u007f\u009bprofile.md', true);
   } catch {
      // Windows refuses a control character in a file name.
      t.skip('this platform refuses U+001B in a file name');
      return;
   }
   const r = await runLeji(['start'], dir, env);
   assert.equal(r.code, 0, r.stderr);
   const prompt = '"Read ./docs/boot\\u001b[31m\\u007f\\u009bprofile.md, follow it, and tell me when you\'re ready."';
   assert.ok(r.stdout.includes(entryCommands((bin) => `${bin} ${prompt}`)), r.stdout);
   assert.doesNotMatch(r.stdout, CONTROL_BUT_LF);
});

test('the entry commands: pasted into sh, each runs the host with the arguments given after -- and the prompt, each as one argument', async (t) => {
   if (WINDOWS) {
      t.skip('on Windows the printed commands are written for PowerShell');
      return;
   }
   const { dir, env } = layer({ declared: true });
   bootProfileAt(dir, SHELL_NAME, true);
   const r = await runLeji(['start', '--', ...HOST_ARGS], dir, env);
   assert.equal(r.code, 0, r.stderr);
   const words =
      "--model opus 'x'\\\\'' 'a'\\''b\"c; $(touch marker)' " +
      "'Read ./docs/a$(touch marker)b`touch marker`c\"d'\\''e.md, follow it, and tell me when you'\\''re ready.'";
   assert.ok(r.stdout.includes(entryCommands((bin) => `${bin} ${words}`)), r.stdout);
   for (const bin of ['claude', 'codex']) {
      const line = r.stdout.split('\n').find((l) => l.startsWith(`   ${bin} `));
      assert.ok(line, `start printed the ${bin} command`);
      // A stub host that records how many arguments it was given, then each one.
      const log = path.join(tmpdir('leji-doctor-paste-log-'), 'args');
      const hosts = tmpdir('leji-doctor-paste-hosts-');
      fs.writeFileSync(
         path.join(hosts, bin),
         `#!/bin/sh\necho "$#" >> '${log}'\nfor a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done\n`,
         { mode: 0o755 },
      );
      const work = tmpdir('leji-doctor-paste-');
      execFileSync('sh', ['-c', line.trimStart()], {
         cwd: work,
         env: { ...process.env, PATH: `${hosts}${path.delimiter}${process.env.PATH}` },
      });
      const prompt = `Read ./${SHELL_NAME}, follow it, and tell me when you're ready.`;
      assert.deepEqual(fs.readFileSync(log, 'utf8').split('\n'), ['5', ...HOST_ARGS, prompt, ''], bin);
      assert.deepEqual(fs.readdirSync(work), [], 'nothing but the host ran');
   }
});
