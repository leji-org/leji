import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
   type PreflightResult,
   detectEcosystem,
   handoffOffer,
   offerApprovalGuard,
   offerDependency,
   offerMcpInstall,
   offerPreflightFixes,
} from '../dist/index.js';

// Every offer leji makes asks [y/N] and runs only on a typed `y` or `yes`: an empty
// line and the end of input both decline. Each test names the offers it holds:
// 1. the package manager's add, 2. the MCP registration before the hand-off, 3. the
// onboarding guard, 4. the hand-off to one host, 5. and 6. `leji start`'s repairs
// (the MCP registration for this user, and the clone's pre-commit hook).

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const pnpmRepo = path.join(repoRoot, 'fixtures', 'ecosystem', 'node-pnpm-lock');
const distIndex = new URL('../dist/index.js', import.meta.url).href;
const distInit = new URL('../dist/commands/init.js', import.meta.url).href;
const cliEntry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/** The bound on every child these tests start. */
const CHILD_DEADLINE_MS = 60_000;

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpdir(prefix: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   return dir;
}

// Nothing here may reach a program on this machine. The one binary an offer's code
// starts in this process is git, which the pre-commit hook's writer asks where the
// hooks live, so the PATH holds only a stub of it that answers for a clone whose hooks
// are `.git/hooks`. Every child gets an empty PATH and a home of its own.
const GIT_STUB = `#!/bin/sh
case "$*" in
   *"rev-parse --git-path hooks") echo .git/hooks ;;
   *"rev-parse --git-dir --git-common-dir") printf '.git\\n.git\\n' ;;
   *) exit 1 ;;
esac
`;
const stubs = tmpdir('leji-offers-stubs-');
fs.writeFileSync(path.join(stubs, 'git'), GIT_STUB, { mode: 0o755 });
process.env.PATH = stubs;
process.env.HOME = tmpdir('leji-offers-home-');
const emptyPath = tmpdir('leji-offers-empty-');

type SpawnResult = { error?: Error; status?: number | null; signal?: NodeJS.Signals | null };

/** A scripted offer I/O: the answers in turn (the last one repeats), with every
 * question, the hint it was asked with, every run and every launch recorded. */
function fakeIo(answers: string[], runResults: SpawnResult[] = []) {
   const queue = [...answers];
   const questions: string[] = [];
   const hints: string[] = [];
   const runs: { bin: string; args: string[] }[] = [];
   const launches: string[] = [];
   const io = {
      async readLine(question: string, hint: string): Promise<string> {
         questions.push(question);
         hints.push(hint);
         return queue.length > 1 ? (queue.shift() as string) : queue[0];
      },
      launch(bin: string): SpawnResult {
         launches.push(bin);
         return { status: 0 };
      },
      run(bin: string, args: string[]): SpawnResult {
         runs.push({ bin, args });
         return runResults[runs.length - 1] ?? { status: 0 };
      },
   };
   return { io, questions, hints, runs, launches };
}

/** Run `fn` with `console.log` captured. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> {
   const chunks: string[] = [];
   const log = console.log;
   console.log = (...args: unknown[]) => {
      chunks.push(args.join(' ') + '\n');
   };
   try {
      return { value: await fn(), out: chunks.join('') };
   } finally {
      console.log = log;
   }
}

const host = (id: string, name: string): never =>
   ({ id, name, strength: 'confirmed', onPath: true, inRepo: false, userConfig: false, adapter: null }) as never;
const CLAUDE = host('claude-code', 'Claude Code');
const CODEX = host('codex', 'Codex');
const CLAUDE_HOST = { id: 'claude-code', bin: 'claude', name: 'Claude Code' } as never;
const MANIFEST = { rootPath: 'docs/' } as never;
const MCP_CHECK = ['mcp', 'get', 'leji'];
const PROJECT_ADD = ['mcp', 'add', 'leji', '--scope', 'project', '--', 'npx', '-y', '@leji-org/mcp'];
const USER_ADD = ['mcp', 'add', 'leji', '--scope', 'user', '--', 'npx', '-y', '@leji-org/mcp'];
const GUARD_FILES = ['.claude/settings.json', '.leji/work/hooks/approval-guard.mjs'];
const HOOK_FILE = '.git/hooks/pre-commit';

/** Offer 1, the package manager's add, in a repository that pnpm manages. */
async function theAdd(answer: string) {
   const f = fakeIo([answer]);
   const { value, out } = await quietly(() =>
      offerDependency({ root: pnpmRepo, report: detectEcosystem(pnpmRepo), interactive: true, io: f.io }),
   );
   return { ...f, outcome: value, out, acted: f.runs.length > 0 };
}

/** Offer 2, the MCP registration before the hand-off, for one host whose presence
 * check reports the server absent. */
async function theRegistration(answer: string) {
   const f = fakeIo([answer], [{ status: 1 }, { status: 0 }]);
   await quietly(() => offerMcpInstall({ root: '/repo', detected: [CLAUDE], interactive: true, io: f.io }));
   return { ...f, acted: f.runs.length > 1 };
}

/** Offer 3, the onboarding guard, for a Claude Code hand-off in a new repository. */
async function theGuard(answer: string) {
   const root = tmpdir('leji-offers-guard-');
   const f = fakeIo([answer]);
   const { out } = await quietly(() =>
      offerApprovalGuard({ root, rootPath: 'docs/', detected: [CLAUDE], interactive: true, io: f.io }),
   );
   const written = GUARD_FILES.filter((rel) => fs.existsSync(path.join(root, rel)));
   return { ...f, out, written, acted: written.length > 0 };
}

/** Offer 4, the hand-off to the one detected host. */
async function theHandoff(answer: string) {
   const f = fakeIo([answer]);
   const launched = await handoffOffer(MANIFEST, [CLAUDE], true, f.io, undefined, '/repo');
   return { ...f, launched, acted: f.launches.length > 0 };
}

/** Offers 5 and 6, `leji start`'s repairs, in a clone whose report found the user's
 * registration missing and the clone's own hook absent. */
async function theRepairs(answers: string[]) {
   const root = tmpdir('leji-offers-clone-');
   fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
   const result: PreflightResult = {
      ready: false,
      checks: [{ id: 'mcp', status: 'missing', detail: '', fix: null }],
      hook: { ownership: 'personal', state: 'absent', path: HOOK_FILE, managed: 'file', snippet: '', nonShell: false },
   };
   const f = fakeIo(answers);
   await quietly(() =>
      offerPreflightFixes({ root, host: CLAUDE_HOST, result, runner: ['leji'], interactive: true, io: f.io as never }),
   );
   const registered = f.runs.some((r) => r.bin === 'claude' && r.args.join(' ') === USER_ADD.join(' '));
   const hooked = fs.existsSync(path.join(root, HOOK_FILE));
   return { ...f, registered, hooked };
}

test('the add declines on an empty answer', async () => {
   const r = await theAdd('');
   assert.deepEqual(r.runs, [], 'the manager did not run');
   assert.equal(r.outcome.ran, false);
   assert.match(r.out, /Skipped; declare it later with:\n {3}pnpm add -D @leji-org\/leji\n/);
   assert.deepEqual(r.hints, ['y/N']);
});

test('the hand-off to one host declines on an empty answer', async () => {
   const r = await theHandoff('');
   assert.equal(r.launched, false, 'the caller falls back to the printed commands');
   assert.deepEqual(r.launches, []);
   assert.deepEqual(r.hints, ['y/N']);
});

test('the MCP registration before the hand-off declines on an empty answer', async () => {
   const r = await theRegistration('');
   assert.deepEqual(r.runs, [{ bin: 'claude', args: MCP_CHECK }], 'only the presence check ran');
   assert.deepEqual(r.hints, ['y/N']);
});

test('the onboarding guard declines on an empty answer', async () => {
   const r = await theGuard('');
   assert.deepEqual(r.written, [], 'neither file was written');
   assert.equal(r.out, '', 'nothing is printed');
   assert.deepEqual(r.hints, ['y/N']);
});

test("start's repairs decline on an empty answer", async () => {
   const r = await theRepairs(['', '']);
   assert.deepEqual(r.runs, [], 'nothing ran');
   assert.equal(r.hooked, false, 'no hook file');
   assert.equal(r.questions.length, 2, 'both repairs were asked');
   assert.match(r.questions[0], /Register the Leji MCP server for Claude Code/);
   assert.match(r.questions[1], /Install the pre-commit hook/);
   assert.deepEqual(r.hints, ['y/N', 'y/N']);
});

test('every offer runs on y and yes, in any letter case', async () => {
   for (const answer of ['y', 'yes', 'Y', 'YES']) {
      const add = await theAdd(answer);
      assert.deepEqual(add.runs, [{ bin: 'pnpm', args: ['add', '-D', '@leji-org/leji'] }], `the add, "${answer}"`);
      const registration = await theRegistration(answer);
      assert.deepEqual(registration.runs[1], { bin: 'claude', args: PROJECT_ADD }, `the registration, "${answer}"`);
      const guard = await theGuard(answer);
      assert.deepEqual(guard.written, GUARD_FILES, `the guard, "${answer}"`);
      const handoff = await theHandoff(answer);
      assert.deepEqual(handoff.launches, ['claude'], `the hand-off, "${answer}"`);
      const repairs = await theRepairs([answer]);
      assert.equal(repairs.registered, true, `start's registration, "${answer}"`);
      assert.equal(repairs.hooked, true, `start's hook, "${answer}"`);
   }
});

test('an answer that is not y or yes declines', async () => {
   for (const answer of ['n', 'no', 'yep', '1']) {
      assert.equal((await theAdd(answer)).acted, false, `the add, "${answer}"`);
      assert.equal((await theRegistration(answer)).acted, false, `the registration, "${answer}"`);
      assert.equal((await theGuard(answer)).acted, false, `the guard, "${answer}"`);
      assert.equal((await theHandoff(answer)).acted, false, `the hand-off, "${answer}"`);
      const repairs = await theRepairs([answer]);
      assert.equal(repairs.questions.length, 2, `start's repairs were both asked, "${answer}"`);
      assert.deepEqual(repairs.runs, [], `start's registration, "${answer}"`);
      assert.equal(repairs.hooked, false, `start's hook, "${answer}"`);
   }
});

test("the numbered choice and leji init's own questions keep their defaults", async () => {
   // The numbered choice between several hosts skips on an empty answer.
   const menu = fakeIo(['']);
   assert.equal(await handoffOffer(MANIFEST, [CLAUDE, CODEX], true, menu.io, undefined, '/repo'), false);
   assert.deepEqual(menu.launches, []);
   assert.deepEqual(menu.hints, ['skip']);

   // `leji init`'s own questions take their defaults on empty lines: every
   // category is mapped, and each of those questions shows [Y/n].
   const dir = path.join(tmpdir('leji-offers-init-'), 'repo');
   const r = spawnSync(process.execPath, [cliEntry, 'init', '--dir', dir], {
      input: '\n'.repeat(10),
      env: { PATH: emptyPath, HOME: tmpdir('leji-offers-home-'), LEJI_NO_LOCAL: '1' },
      encoding: 'utf8',
      timeout: CHILD_DEADLINE_MS,
   });
   assert.equal(r.error, undefined, `the child was killed at the ${CHILD_DEADLINE_MS / 1000}-second deadline`);
   assert.equal(r.status, 0, r.stderr);
   assert.ok(r.stdout.includes('Map domain (business language, product semantics)? [Y/n]: '), r.stdout);
   assert.ok(r.stdout.includes('Map system (architecture, invariants)? [Y/n]: '), r.stdout);
   assert.ok(r.stdout.includes('Map practice (conventions, proven patterns)? [Y/n]: '), r.stdout);
   assert.ok(r.stdout.includes('Map governance (agent guardrails, operating rules)? [Y/n]: '), r.stdout);
   const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
   assert.deepEqual(Object.keys(manifest.categories), ['domain', 'system', 'practice', 'governance', 'decisions']);
});

// The production line reader, in a child whose standard input has already ended: the
// add (offer 1), then the hand-off (offer 4), with recording stand-ins for the runner
// and the launcher. The child ends on its own; its last line is what was recorded.
const READER_CHILD = `
const { detectEcosystem } = await import(process.env.LEJI_OFFERS_INDEX);
const { defaultHandoffIo, handoffOffer, offerDependency } = await import(process.env.LEJI_OFFERS_INIT);
const root = process.env.LEJI_OFFERS_ROOT;
const runs = [];
const launches = [];
const io = {
   readLine: defaultHandoffIo().readLine,
   run(bin, args) {
      runs.push([bin, ...args].join(' '));
      return { status: 0 };
   },
   launch(bin) {
      launches.push(bin);
      return { status: 0 };
   },
};
const claude = { id: 'claude-code', name: 'Claude Code', strength: 'confirmed', onPath: true, inRepo: false, userConfig: false, adapter: null };
const dependency = await offerDependency({ root, report: detectEcosystem(root), interactive: true, io });
const launched = await handoffOffer({ rootPath: 'docs/' }, [claude], true, io, undefined, root);
process.stdout.write('\\n' + JSON.stringify({ ran: dependency.ran, launched, runs, launches }) + '\\n');
`;

test('the real line reader ends an answer at LF alone, and trims it as String.trim does', () => {
   for (const [input, answer] of [
      ['\ufeffy\n', 'y'],
      ['\u0085y\n', '\u0085y'],
      ['\ry\n', 'y'],
      ['\u2028y\n', 'y'],
      ['n\u2029y\n', 'n\u2029y'],
      ['y\r\nn\n', 'y'],
      ['y', 'y'],
   ]) {
      const read = `const { defaultHandoffIo } = await import(process.env.LEJI_OFFERS_INIT);
process.stderr.write(JSON.stringify(await defaultHandoffIo().readLine('Which?', 'skip')));`;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', read], {
         input,
         env: { PATH: emptyPath, LEJI_OFFERS_INIT: distInit },
         encoding: 'utf8',
         timeout: CHILD_DEADLINE_MS,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stderr), answer, JSON.stringify(input));
   }
});

test('the real line reader gives an offer no answer at the end of input, and the next offer too', () => {
   const r = spawnSync(process.execPath, ['--input-type=module', '-e', READER_CHILD], {
      input: '',
      env: {
         PATH: emptyPath,
         HOME: tmpdir('leji-offers-home-'),
         LEJI_OFFERS_INDEX: distIndex,
         LEJI_OFFERS_INIT: distInit,
         LEJI_OFFERS_ROOT: pnpmRepo,
      },
      encoding: 'utf8',
      timeout: CHILD_DEADLINE_MS,
   });
   assert.equal(r.error, undefined, `the child was killed at the ${CHILD_DEADLINE_MS / 1000}-second deadline`);
   assert.equal(r.status, 0, `the child ended with ${r.status}: ${r.stderr}`);
   const lines = r.stdout.trimEnd().split('\n');
   assert.deepEqual(JSON.parse(lines[lines.length - 1]), { ran: false, launched: false, runs: [], launches: [] });
   assert.ok(r.stdout.includes('Run it now? [y/N]: '), r.stdout);
   assert.ok(r.stdout.includes('Hand the scaffold to Claude Code now ('), r.stdout);
});
