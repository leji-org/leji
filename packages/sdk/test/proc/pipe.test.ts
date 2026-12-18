import { strict as assert } from 'node:assert';
import { type SpawnSyncReturns, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// How the real bin ends when its output goes to a pipe. On Linux and macOS Node writes
// to a pipe asynchronously, so a process that ends while a write is still queued drops
// it: these tests read the built entry point through pipes, with outputs well past what
// a pipe holds, and pin the exit status when the reader goes away early.
//
// Every child is bounded by its own timer, never by the test runner's alone: a test's
// `timeout` cancels the test and leaves a spawned child and its pipes alive.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(pkgRoot, 'dist', 'cli.js');

const MIB = 1_048_576;

/** A `spawnSync` run is ended with SIGKILL past this, and the test then fails naming
 * ETIMEDOUT; every run here takes under a second when it works. */
const SYNC_BOUND_MS = 20_000;

/** The same bound for a `spawn` run, enforced by the runner below. */
const SPAWN_BOUND_MS = 10_000;

/**
 * A direct write of 1 MiB, queued on one stream before the entry point runs, with no
 * callback. It stands in for the commands' own direct writes (a prompt, a notice, the
 * `skipped` lines of an export), none of which writes this much on its own; the
 * console's writes are not this kind, since the console ignores a write error itself.
 * Before the hand-off it stands in for an earlier writer of a grouped pipeline: it
 * fills the pipe and leaves the rest queued.
 */
function queued(stream: 'stdout' | 'stderr'): string[] {
   return ['--import', `data:text/javascript,process.${stream}.write("x".repeat(${MIB}))`];
}

let scratch: string;
/** A context layer whose `validate --json` report is over 1 MiB and returns 0: warnings
 * only, so an uncaught error's exit 1 cannot pass for the command's status. */
let layer: string;

before(
   () => {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-pipe-'));
      layer = path.join(scratch, 'layer');
      fs.mkdirSync(layer);
      const init = runSync(['init', '--yes', '--name', 'pipe-fixture'], { cwd: layer, stdout: 'pipe' });
      assert.equal(init.status, 0, init.stderr.toString('utf8'));
      // Each entry names nothing, so each is one `profile-read-missing` warning.
      const profile = path.join(layer, 'docs', 'agents', 'core.md');
      const text = fs.readFileSync(profile, 'utf8');
      const anchor = '\nrequiredRead:\n';
      assert.ok(text.includes(anchor), 'the scaffolded core profile has no requiredRead: line');
      let entries = '';
      for (let n = 0; n < 3000; n++) entries += `  - docs/${'m'.repeat(180)}-${String(n).padStart(4, '0')}.md\n`;
      fs.writeFileSync(profile, text.replace(anchor, anchor + entries));
   },
   { timeout: 60_000 },
);

after(() => {
   fs.rmSync(scratch, { recursive: true, force: true });
});

/** The real bin, synchronously, standard output on a pipe or an open file. */
function runSync(
   args: string[],
   opts: { cwd: string; stdout: 'pipe' | number; pre?: string[]; env?: NodeJS.ProcessEnv },
): SpawnSyncReturns<Buffer> {
   const r = spawnSync(process.execPath, [...(opts.pre ?? []), cli, ...args], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['ignore', opts.stdout, 'pipe'],
      // Above every output here; the default of 1 MiB would cut the pipe itself.
      maxBuffer: 4 * MIB,
      timeout: SYNC_BOUND_MS,
      killSignal: 'SIGKILL',
   });
   assert.equal(r.error, undefined, `spawning the CLI failed: ${r.error?.message}`);
   return r;
}

/** What the reader of a `spawn` run does with the two pipes. */
type Reader =
   | 'close stdout on its first chunk'
   | 'close stdout before reading'
   | 'close unread stderr when stdout has data'
   | 'close unread stdout when stderr has data';

interface Ended {
   status: number | null;
   signal: NodeJS.Signals | null;
   stderr: string;
   timedOut: boolean;
}

/** The real bin, asynchronously, so the reader can close a pipe while the child runs. */
function runClosing(args: string[], reader: Reader, pre: string[] = []): Promise<Ended> {
   return new Promise((resolve) => {
      const child = spawn(process.execPath, [...pre, cli, ...args], { cwd: layer, stdio: ['ignore', 'pipe', 'pipe'] });
      const ended: Ended = { status: null, signal: null, stderr: '', timedOut: false };
      const timer = setTimeout(() => {
         ended.timedOut = true;
         child.kill('SIGKILL');
         child.stdout.destroy();
         child.stderr.destroy();
      }, SPAWN_BOUND_MS);
      if (reader === 'close stdout before reading') child.stdout.destroy();
      else if (reader !== 'close unread stdout when stderr has data') {
         child.stdout.on('data', () => {
            if (reader === 'close stdout on its first chunk') child.stdout.destroy();
            else child.stderr.destroy();
         });
      }
      if (reader !== 'close unread stderr when stdout has data') {
         child.stderr.on('data', (chunk: Buffer) => {
            ended.stderr += chunk.toString('utf8');
            if (reader === 'close unread stdout when stderr has data') child.stdout.destroy();
         });
      }
      child.on('exit', (status, signal) => {
         clearTimeout(timer);
         ended.status = status;
         ended.signal = signal;
      });
      // 'close' follows 'exit' once both read ends are drained or destroyed, so standard
      // error is read whole before it is asserted.
      child.on('close', () => resolve(ended));
   });
}

test('a pipe receives every byte a file receives', () => {
   const reportPath = path.join(scratch, 'report.json');
   const fd = fs.openSync(reportPath, 'w');
   let toFile: SpawnSyncReturns<Buffer>;
   try {
      toFile = runSync(['validate', '--json'], { cwd: layer, stdout: fd });
   } finally {
      fs.closeSync(fd);
   }
   const file = fs.readFileSync(reportPath);
   assert.equal(toFile.status, 0);
   assert.equal(toFile.stderr.length, 0, toFile.stderr.toString('utf8'));
   assert.ok(file.length >= MIB, `the report is ${file.length} bytes, under 1 MiB`);
   assert.ok((JSON.parse(file.toString('utf8')) as { findings: unknown[] }).findings.length >= 3000);

   const toPipe = runSync(['validate', '--json'], { cwd: layer, stdout: 'pipe' });
   assert.equal(toPipe.status, 0);
   assert.equal(toPipe.stderr.length, 0, toPipe.stderr.toString('utf8'));
   assert.ok(
      toPipe.stdout.equals(file),
      `the pipe received ${toPipe.stdout.length} of the file's ${file.length} bytes`,
   );
});

test('standard error reaches a pipe whole', () => {
   const r = runSync(['--version'], { cwd: layer, stdout: 'pipe', pre: queued('stderr') });
   assert.equal(r.status, 0);
   assert.equal(r.signal, null);
   assert.equal(r.stderr.length, MIB, `standard error received ${r.stderr.length} of the ${MIB} bytes queued`);
});

test(
   'a reader that closes the pipe early leaves the exit status as the command returned it',
   { timeout: 30_000 },
   async () => {
      for (const reader of ['close stdout on its first chunk', 'close stdout before reading'] as const) {
         const r = await runClosing(['validate', '--json'], reader);
         assert.equal(r.timedOut, false, `${reader}: the run was ended by its timer`);
         assert.equal(r.status, 0, reader);
         assert.equal(r.signal, null, reader);
         assert.equal(r.stderr, '', reader);
      }
   },
);

test('a write error after the command returned does not change its status', { timeout: 30_000 }, async (t) => {
   if (process.platform === 'win32') {
      t.skip(
         'a pipe write is synchronous on Windows, so no write is left queued behind a command that has returned, and the queued write would block for ever on the pipe left unread',
      );
      return;
   }
   // The command answers on one stream, and the reader then closes the other, which
   // still holds the queued write: the write fails only once the command has returned.
   const onStderr = await runClosing(['--version'], 'close unread stderr when stdout has data', queued('stderr'));
   assert.equal(onStderr.timedOut, false, 'queued on stderr: the run was ended by its timer');
   assert.equal(onStderr.status, 0, 'queued on stderr, `--version` returns 0');
   const onStdout = await runClosing(['no-such-command'], 'close unread stdout when stderr has data', queued('stdout'));
   assert.equal(onStdout.timedOut, false, 'queued on stdout: the run was ended by its timer');
   assert.equal(onStdout.status, 2, 'queued on stdout, an unknown command returns 2');
   assert.doesNotMatch(onStdout.stderr, /EPIPE/);
});

test('a hand-off that cannot run its target writes its whole line behind a full standard error pipe', (t) => {
   if (process.platform === 'win32') {
      t.skip(
         'a pipe write is synchronous on Windows, so the line cannot be left queued behind the exit; and the hand-off there runs the package entry under this Node rather than the shim, so a missing interpreter does not make the target unrunnable',
      );
      return;
   }
   // A repository that declares the CLI and has it installed, whose target cannot be
   // executed: its interpreter does not exist. The hand-off is selected and its spawn
   // fails, so the installed CLI writes its one line and returns 2.
   const repo = path.join(scratch, 'handoff');
   const pkg = path.join(repo, 'node_modules', '@leji-org', 'leji');
   fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
   fs.mkdirSync(path.join(repo, 'node_modules', '.bin'));
   fs.writeFileSync(
      path.join(repo, 'leji.json'),
      JSON.stringify({ leji: '1.0', name: 'pipe-handoff', rootPath: 'docs/', bootProfilePath: 'docs/boot-profile.md' }),
   );
   fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'pipe-handoff', private: true, devDependencies: { '@leji-org/leji': '^1' } }),
   );
   fs.writeFileSync(path.join(repo, 'package-lock.json'), '{ "lockfileVersion": 3 }\n');
   fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({ name: '@leji-org/leji', version: '1.4.0', bin: { leji: 'dist/cli.js' } }),
   );
   fs.writeFileSync(path.join(pkg, 'dist', 'cli.js'), '#!/nonexistent/interpreter\n', { mode: 0o755 });
   fs.symlinkSync('../@leji-org/leji/dist/cli.js', path.join(repo, 'node_modules', '.bin', 'leji'));

   const env = { ...process.env };
   delete env.LEJI_NO_LOCAL;
   const r = runSync(['validate'], { cwd: repo, stdout: 'pipe', pre: queued('stderr'), env });
   assert.equal(r.status, 2);
   assert.equal(r.signal, null);
   assert.equal(r.stdout.length, 0, r.stdout.toString('utf8'));
   const err = r.stderr.toString('latin1');
   assert.ok(err.length > MIB, `standard error received ${err.length} bytes, not the ${MIB} queued and the line`);
   assert.ok(err.startsWith('x'.repeat(MIB)), 'the queued bytes come first, whole');
   assert.match(err.slice(MIB), /^leji: cannot run the repository's Leji CLI at node_modules\/\.bin\/leji: [A-Z]+\n$/);
});

test('a stream socket nobody connects leaves the exit status as the command returned it', async (t) => {
   if (process.platform === 'win32') {
      t.skip('POSIX: a Unix stream socket as the standard output of the child');
      return;
   }
   // A server listening on a Unix socket path, which nothing connects to: the socket has
   // no peer, so every write to it fails with ENOTCONN, as a write to the socket pair
   // child_process gives a child sometimes does when its reader closes early. The write
   // error is the reader's choice, so the command's status stands.
   const server = net.createServer();
   await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path.join(scratch, 's'), resolve);
   });
   try {
      const fd = (server as unknown as { _handle: { fd: number } })._handle.fd;
      assert.throws(() => fs.writeSync(fd, 'x'), { code: 'ENOTCONN' });
      const r = runSync(['validate', '--json'], { cwd: layer, stdout: fd });
      assert.equal(r.status, 0);
      assert.equal(r.signal, null);
      assert.equal(r.stderr.length, 0, r.stderr.toString('utf8'));
   } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
   }
});
