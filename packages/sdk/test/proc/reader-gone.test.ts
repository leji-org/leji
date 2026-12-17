import { strict as assert } from 'node:assert';
import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { handoffIoWithProbeGrace, initLayer } from '../../dist/commands/init.js';
import { LEJI_IGNORE_NOTICE } from '../../dist/lib/leji-ignore.js';

// A reader that has gone before the CLI writes to it: a line written to a stream whose
// reader has gone is dropped and the command finishes with its own status, and a run
// ends at the first question it cannot show, reading no answer to it.
//
// "The reader has gone first" holds by construction. Every child loads a preload that
// holds the entry until a gate file exists; the test destroys its read end of the
// stream the case names and creates the gate file once that stream has closed. Every
// child is bounded by its own timer, never by the test runner's alone, and runs with
// LEJI_NO_LOCAL set, a scratch HOME and a PATH that holds only the case's stubs.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(pkgRoot, 'dist', 'cli.js');

/** A child still running past this is ended with SIGKILL, and its test fails. */
const SPAWN_BOUND_MS = 10_000;

/** What `run` prints, and returns 2 with, when a question cannot be written. */
const CANNOT_SHOW = /^leji: cannot show a question on standard output: [A-Z_]+\n$/;

const SKIP_STUB_HOSTS =
   'the stub package manager and agent hosts are shell scripts, which this platform does not run from PATH';

/**
 * Loaded with `--import` before the entry. It makes a piped standard input report a
 * terminal when asked to, which is what the CLI reads to decide it may make an offer,
 * and it waits for the gate file before the entry runs.
 */
const PRELOAD = `import { existsSync } from 'node:fs';
if (process.env.PRELOAD_TTY) Object.defineProperty(process.stdin, 'isTTY', { value: true });
const gate = process.env.PRELOAD_GATE;
if (gate) while (!existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 5));
`;

const PACKAGE = {
   'package.json': '{\n  "name": "reader-gone",\n  "version": "1.0.0"\n}\n',
   'package-lock.json':
      '{\n  "name": "reader-gone",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n  "packages": {}\n}\n',
};
/** A `.leji/.gitignore` someone else wrote: the CLI leaves it and writes its notice. */
const FOREIGN_IGNORE = 'someone else wrote this\n';

let scratch: string;
let preload: string;
let home: string;
let serial = 0;

before(() => {
   scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-reader-gone-'));
   preload = pathToFileURL(path.join(scratch, 'preload.mjs')).href;
   fs.writeFileSync(path.join(scratch, 'preload.mjs'), PRELOAD);
   home = path.join(scratch, 'home');
   fs.mkdirSync(home);
});

after(() => {
   fs.rmSync(scratch, { recursive: true, force: true });
});

function fresh(label: string): string {
   const dir = path.join(scratch, `${String(++serial).padStart(2, '0')}-${label}`);
   fs.mkdirSync(dir);
   return dir;
}

/** A directory of stubs that each append their own argv to the file `$MARK` names. */
function stubs(bins: string[]): string {
   const dir = fresh('stubs');
   for (const bin of bins)
      fs.writeFileSync(path.join(dir, bin), `#!/bin/sh\necho "${bin} $*" >> "$MARK"\n`, { mode: 0o755 });
   return dir;
}

function repo(label: string, files: Record<string, string>): string {
   const dir = fresh(label);
   for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
   }
   return dir;
}

function count(dir: string): number {
   if (!fs.existsSync(dir)) return 0;
   let total = 0;
   for (const e of fs.readdirSync(dir, { withFileTypes: true }))
      total += e.isDirectory() ? count(path.join(dir, e.name)) : 1;
   return total;
}

interface Ended {
   status: number | null;
   signal: NodeJS.Signals | null;
   timedOut: boolean;
   stdout: string;
   stderr: string;
   /** What the stubs recorded, one line per run, or null when none ran. */
   mark: string | null;
   /** How many questions standard output carried. */
   questions: number;
}

interface Run {
   stubs: string;
   /** The stream whose reader has gone before the command runs. */
   gone: 'stdout' | 'stderr' | null;
   tty?: boolean;
   /** Standard input: a line each time a question appears on standard output, a line
    * every 100 ms, or the whole input at once. */
   answers: { onQuestion: string } | { every: string } | { all: string };
}

/** The real bin, with the reader of `gone` destroyed before the entry runs. */
function leji(cwd: string, args: string[], o: Run): Promise<Ended> {
   return new Promise((resolve) => {
      const n = ++serial;
      const mark = path.join(scratch, `mark-${n}`);
      const gate = path.join(scratch, `gate-${n}`);
      const env: NodeJS.ProcessEnv = {
         ...process.env,
         PATH: o.stubs,
         HOME: home,
         LEJI_NO_LOCAL: '1',
         NO_COLOR: '1',
         MARK: mark,
         PRELOAD_GATE: gate,
      };
      if (o.tty) env.PRELOAD_TTY = '1';
      const child: ChildProcess = spawn(process.execPath, ['--import', preload, cli, ...args], {
         cwd,
         env,
         stdio: ['pipe', 'pipe', 'pipe'],
      });
      const ended: Ended = {
         status: null,
         signal: null,
         timedOut: false,
         stdout: '',
         stderr: '',
         mark: null,
         questions: 0,
      };
      let ticker: ReturnType<typeof setInterval> | undefined;
      const timer = setTimeout(() => {
         ended.timedOut = true;
         child.kill('SIGKILL');
      }, SPAWN_BOUND_MS);
      const open = (): void => fs.writeFileSync(gate, '');
      child.stdin!.on('error', () => {});
      if (o.gone === 'stdout') {
         child.stdout!.once('close', open);
         child.stdout!.destroy();
      } else {
         child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
            ended.stdout += chunk;
            const seen = ended.stdout.split(']: ').length - 1;
            for (; ended.questions < seen; ended.questions += 1) {
               if ('onQuestion' in o.answers) child.stdin!.write(o.answers.onQuestion);
            }
         });
      }
      if (o.gone === 'stderr') {
         child.stderr!.once('close', open);
         child.stderr!.destroy();
      } else {
         child.stderr!.setEncoding('utf8').on('data', (chunk: string) => (ended.stderr += chunk));
      }
      if (o.gone === null) open();
      if ('every' in o.answers) {
         const line = o.answers.every;
         ticker = setInterval(() => child.stdin!.write(line), 100);
      } else if ('all' in o.answers) {
         child.stdin!.end(o.answers.all);
      }
      child.on('exit', (status, signal) => {
         clearTimeout(timer);
         if (ticker) clearInterval(ticker);
         child.stdin!.destroy();
         ended.status = status;
         ended.signal = signal;
      });
      // 'close' follows 'exit' once the read ends are drained or destroyed, so what the
      // child wrote is read whole before it is asserted.
      child.on('close', () => {
         ended.mark = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : null;
         resolve(ended);
      });
   });
}

/** A scaffolded context layer, written with every stream read. */
async function scaffolded(label: string): Promise<string> {
   const dir = fresh(label);
   const r = await leji(dir, ['init', '--yes', '--name', 'reader-gone'], {
      stubs: stubs([]),
      gone: null,
      answers: { all: '' },
   });
   assert.equal(r.status, 0, r.stderr);
   return dir;
}

test('a notice standard error cannot take does not stop a command that then asks', { timeout: 30_000 }, async (t) => {
   if (process.platform === 'win32') {
      t.skip(SKIP_STUB_HOSTS);
      return;
   }
   const dir = repo('notice-then-ask', { ...PACKAGE, '.leji/.gitignore': FOREIGN_IGNORE });
   const r = await leji(dir, ['adopt'], {
      stubs: stubs(['npm', 'claude']),
      gone: 'stderr',
      tty: true,
      answers: { onQuestion: 'y\n' },
   });
   assert.equal(r.timedOut, false, 'the run was ended by its timer');
   assert.equal(r.status, 0, r.stdout);
   assert.equal(r.signal, null);
   assert.ok(fs.existsSync(path.join(dir, '.claude', 'settings.json')), 'the onboarding guard hook entry is written');
   assert.ok(
      fs.existsSync(path.join(dir, '.leji', 'work', 'hooks', 'approval-guard.mjs')),
      'the onboarding guard script is written',
   );
   assert.equal(fs.readFileSync(path.join(dir, '.leji', '.gitignore'), 'utf8'), FOREIGN_IGNORE);
   assert.match(r.mark ?? '', /^npm .*@leji-org\/leji$/m, 'the package manager ran the add');
});

test('a command that does not wait keeps its status over the same notice', { timeout: 30_000 }, async () => {
   const dir = await scaffolded('notice-export');
   fs.writeFileSync(path.join(dir, '.leji', '.gitignore'), FOREIGN_IGNORE);
   const read = await leji(dir, ['export'], { stubs: stubs([]), gone: null, answers: { all: '' } });
   assert.equal(read.timedOut, false, 'standard error read: the run was ended by its timer');
   assert.equal(read.status, 0, read.stderr);
   assert.equal(read.stderr, `${LEJI_IGNORE_NOTICE}\n`);
   const files = count(path.join(dir, '.leji', 'dist'));
   assert.ok(files > 0, 'the export wrote files');
   const gone = await leji(dir, ['export'], { stubs: stubs([]), gone: 'stderr', answers: { all: '' } });
   assert.equal(gone.timedOut, false, "standard error's reader gone: the run was ended by its timer");
   assert.equal(gone.status, 0);
   assert.equal(gone.signal, null);
   assert.equal(count(path.join(dir, '.leji', 'dist')), files);
});

test('init ends at a question it cannot show', { timeout: 30_000 }, async () => {
   const dir = fresh('init');
   const r = await leji(dir, ['init', '--name', 'reader-gone'], {
      stubs: stubs([]),
      gone: 'stdout',
      answers: { all: '\n'.repeat(12) },
   });
   assert.equal(r.timedOut, false, 'the run was ended by its timer');
   assert.equal(r.status, 2, r.stderr);
   assert.equal(r.signal, null);
   assert.match(r.stderr, CANNOT_SHOW);
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false, 'nothing is scaffolded');
});

test('adopt ends at an offer it cannot show, and the package manager does not run', { timeout: 30_000 }, async (t) => {
   if (process.platform === 'win32') {
      t.skip(SKIP_STUB_HOSTS);
      return;
   }
   const dir = repo('adopt', PACKAGE);
   const r = await leji(dir, ['adopt'], {
      stubs: stubs(['npm', 'claude']),
      gone: 'stdout',
      tty: true,
      answers: { every: 'y\n' },
   });
   assert.equal(r.timedOut, false, 'the run was ended by its timer');
   assert.equal(r.status, 2, r.stderr);
   assert.equal(r.signal, null);
   assert.match(r.stderr, CANNOT_SHOW);
   assert.equal(r.mark, null, 'no stub ran');
   assert.ok(fs.existsSync(path.join(dir, 'leji.json')), 'adopt writes its scaffold before it asks');
});

test('start ends at its question, and no agent starts', { timeout: 30_000 }, async (t) => {
   if (process.platform === 'win32') {
      t.skip(SKIP_STUB_HOSTS);
      return;
   }
   const dir = await scaffolded('start');
   const r = await leji(dir, ['start'], {
      stubs: stubs(['claude', 'codex']),
      gone: 'stdout',
      tty: true,
      answers: { every: '1\n' },
   });
   assert.equal(r.timedOut, false, 'the run was ended by its timer');
   assert.equal(r.status, 2, r.stderr);
   assert.equal(r.signal, null);
   assert.match(r.stderr, CANNOT_SHOW);
   assert.equal(r.mark, null, 'no stub ran');
});

/** An error a write reports when the stream's reader has gone. */
function epipe(): NodeJS.ErrnoException {
   return Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
}

type Written = (err?: Error | null) => void;

/**
 * Run `body` in process with `process.stdout.write` replaced for the CLI's questions (a
 * string ending in `: `), which `onQuestion` handles, and standard input replaced by
 * `input`. Anything else passes through, as the test runner's own reports must. PATH
 * holds no program and HOME is the scratch home for the duration, so nothing the
 * command looks up is the machine's.
 */
async function withQuestions<T>(
   input: string,
   onQuestion: (text: string, written: Written | undefined) => void,
   body: () => Promise<T>,
): Promise<T> {
   const write = process.stdout.write;
   const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
   const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
   const fed = new PassThrough();
   fed.end(input);
   process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (typeof chunk !== 'string' || !chunk.endsWith(': '))
         return (write as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
      onQuestion(chunk, rest.find((r) => typeof r === 'function') as Written | undefined);
      return true;
   }) as typeof process.stdout.write;
   Object.defineProperty(process, 'stdin', { value: fed, configurable: true, enumerable: true, writable: true });
   Object.assign(process.env, { PATH: stubs([]), HOME: home });
   try {
      return await body();
   } finally {
      process.stdout.write = write;
      Object.defineProperty(process, 'stdin', stdin);
      if (saved.PATH === undefined) delete process.env.PATH;
      else process.env.PATH = saved.PATH;
      if (saved.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = saved.HOME;
   }
}

/** Settles to the outcome, or to 'pending' when `promise` has not settled within `ms`. */
function within(promise: Promise<unknown>, ms: number): Promise<string> {
   return Promise.race([
      promise.then(
         (v) => (typeof v === 'string' ? `answered ${JSON.stringify(v)}` : 'answered'),
         (e: Error) => `refused: ${e.message}`,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), ms)),
   ]);
}

test('an answer is read only once standard output has taken the question', { timeout: 30_000 }, async () => {
   let held: Written | undefined;
   const [early, late] = await withQuestions(
      'y\n',
      (_text, written) => (held = written),
      async () => {
         const answer = handoffIoWithProbeGrace(0).readLine('Proceed?', 'Y/n');
         const early = await within(answer, 100);
         held?.(epipe());
         return [early, await within(answer, 1_000)];
      },
   );
   assert.equal(early, 'pending', 'no answer is read while the question waits');
   assert.equal(late, 'refused: cannot show a question on standard output: EPIPE');
});

test('a question that is shown is answered as before', { timeout: 30_000 }, async (t) => {
   if (process.platform === 'win32') {
      t.skip(SKIP_STUB_HOSTS);
      return;
   }
   const dir = repo('shown', PACKAGE);
   const r = await leji(dir, ['adopt'], {
      stubs: stubs(['npm', 'claude']),
      gone: null,
      tty: true,
      answers: { onQuestion: 'n\n' },
   });
   assert.equal(r.timedOut, false, 'the run was ended by its timer');
   assert.equal(r.status, 0, r.stderr);
   assert.equal(r.stderr, '');
   assert.equal(r.questions, 3, r.stdout);
   assert.doesNotMatch(r.mark ?? '', /^npm /m, 'the package manager did not run');
});

test('a text question that cannot be written takes no answer', { timeout: 30_000 }, async () => {
   const asked: string[] = [];
   const outcome = await withQuestions(
      '\n'.repeat(12),
      (text, written) => {
         asked.push(text);
         if (written) process.nextTick(written, epipe());
      },
      () => within(initLayer({ dir: fresh('ask'), yes: false, dryRun: true, name: 'reader-gone' }), 5_000),
   );
   assert.equal(outcome, 'refused: cannot show a question on standard output: EPIPE');
   assert.deepEqual(asked, ['Layer name (reader-gone): '], 'no question follows the one that failed');
});

test('a yes or no question that cannot be written takes no answer', { timeout: 30_000 }, async () => {
   const asked: string[] = [];
   const outcome = await withQuestions(
      '\n'.repeat(12),
      (text, written) => {
         asked.push(text);
         if (written) process.nextTick(written, /\[[Yy]\/[Nn]\]: $/.test(text) ? epipe() : null);
      },
      () => within(initLayer({ dir: fresh('ask-yes-no'), yes: false, dryRun: true, name: 'reader-gone' }), 5_000),
   );
   assert.equal(outcome, 'refused: cannot show a question on standard output: EPIPE');
   assert.match(asked.at(-1) ?? '', /\[[Yy]\/[Nn]\]: $/, 'no question follows the first yes or no question');
   assert.equal(asked.filter((q) => /\[[Yy]\/[Nn]\]: $/.test(q)).length, 1);
});

test('an offer whose question cannot be written takes no answer', { timeout: 30_000 }, async () => {
   const outcome = await withQuestions(
      'y\n',
      (_text, written) => {
         if (written) process.nextTick(written, epipe());
      },
      () => within(handoffIoWithProbeGrace(0).readLine('Proceed?', 'Y/n'), 5_000),
   );
   assert.equal(outcome, 'refused: cannot show a question on standard output: EPIPE');
});
