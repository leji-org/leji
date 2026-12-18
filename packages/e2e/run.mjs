// The suite's one entry point: prepare the fixtures, start the seven servers the
// specs address, run Playwright over them, and take down everything it started.
//
// Two things are owned here rather than by Playwright, for the same reason:
// Playwright starts every `webServer` before `globalSetup` runs and detaches each
// one into a session of its own, so preparation cannot happen early enough and
// the servers cannot be reached afterwards. So this script builds the trees first
// and spawns the seven servers itself.
//
// Every process this script signals is a DIRECT child of it, signalled by the pid
// its own `spawn` returned and only while Node still holds that child. Nothing is
// read from the process table, no process group is ever signalled, and no pid this
// script did not spawn can be named, which is the whole of the guarantee, and
// exactly as far as it goes: a grandchild (a browser under Playwright) is the
// child's to end, and the README says so rather than claiming otherwise.
//
// That guarantee holds only while each server stays the process this script
// spawned. Astro moves `astro preview` into a detached session of its own when it
// detects an AI agent, and the child this script holds then exits at once, so its
// spawn sets `ASTRO_PREVIEW_BACKGROUND=1`, which keeps the preview in the
// foreground as the direct child. The variable is Astro's and unversioned, so the
// teardown checks the result: every server's port has to be free within five
// seconds of it, or the run fails naming the port and the pid it signalled.
//
// Nothing is written into `fixtures/`: the repository's fixture is copied out four
// times (as it stands, with a custom `viewer.theme.primary`, and once for each
// scheme a layer can name), and each copy is what gets its own server or servers.

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const POSIX = process.platform !== 'win32';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const work = path.join(here, '.work');
const fixture = path.join(work, 'fixture');
// The same layer with `viewer.theme.primary` set. The accent is baked into the
// chrome when the viewer is generated, so a custom accent can only be judged on a
// layer that declares one, hence a second copy, prepared and served like the first.
const accentFixture = path.join(work, 'fixture-accent');
const ACCENT = '#2244AA';
// The same layer again, once per scheme a layer can name. A stamped page renders
// its scheme on every system, which is only judgeable on a layer that names one,
// and the stamp reaches the chrome at generation time like the accent does. These
// two are served and never exported: what the stamp does to the page is the
// generator's, and the per-SDK markup test pins it for the exported flavor.
const lightFixture = path.join(work, 'fixture-light');
const darkFixture = path.join(work, 'fixture-dark');
const source = path.join(repoRoot, 'fixtures/valid-render-subset');
const cli = path.join(repoRoot, 'packages/sdk/dist/cli.js');

/** Fixed ports in a high range, matching the base URLs in `assertions.ts`. */
const VIEWER_PORT = 23921;
const STATIC_PORT = 23922;
const SITE_PORT = 23923;
const ACCENT_VIEWER_PORT = 23924;
const ACCENT_STATIC_PORT = 23925;
const LIGHT_VIEWER_PORT = 23926;
const DARK_VIEWER_PORT = 23927;

/** How long a server gets to accept a connection before the run gives up. */
const READY_TIMEOUT_MS = 60_000;
/** How long a signalled child gets to exit before it is killed outright. */
const TERM_GRACE_MS = 3_000;
/** How long a port check gets to answer before the run gives up on it. */
const PORT_CHECK_TIMEOUT_MS = 2_000;
/** How long a server's port gets to come free after teardown, and how often it is
 * asked. */
const PORT_RELEASE_MS = 5_000;
const PORT_RELEASE_POLL_MS = 100;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- the children this script owns ----------------------------------------
//
// Every child is spawned plainly, in this process's own group, and no signal is
// ever sent to a group. A group signal reaches processes by an id that outlives
// the group and can be reused, so
// the only way to be certain a signal lands on this script's own work is to send
// it through the child handle Node keeps: `child.kill()` addresses the pid Node
// spawned, and Node will not send to it once it has reaped it. Narrower than a
// group signal, and true by construction rather than by timing. What it cannot
// reach is a server that left the child it was spawned as, which is why the Astro
// preview is kept in the foreground and why `teardown` then waits for the ports.

/** `{ name, child, alive, failure, exited }` for each child, in start order, plus
 * `port` for a server. */
const owned = [];

/** Track a child: its liveness, the error if it never started, and a promise of
 * its exit that always settles (a child that failed to spawn at all settles on
 * `error`, so cleanup never waits for an exit event that will not come). */
function adopt(name, child) {
   const record = { name, child, alive: true, failure: null, exited: null };
   record.exited = new Promise((resolve) => {
      const settle = (result) => {
         record.alive = false;
         resolve(result);
      };
      child.once('exit', (code, signal) => settle({ code, signal }));
      child.once('error', (error) => {
         record.failure = error;
         settle({ code: null, signal: null });
      });
   });
   owned.push(record);
   return record;
}

/** A child's ending as an exit status: its own code, or the shell's convention of
 * 128 plus the signal that killed it. The signal NUMBER, not a flat 128: which
 * signal ended a run is the first thing anyone reading a red job wants. */
function exitStatus({ code, signal }) {
   if (signal) return 128 + (os.constants.signals[signal] ?? 0);
   return code ?? 1;
}

/** Windows has no signals: `child.kill()` maps onto `TerminateProcess`, which ends
 * the child and nothing below it, so `taskkill /T /F` follows to take the tree.
 * Its result is checked and reported: a tree this script could not remove is a
 * fact the run has to state, not one to swallow. Exit code 128 means "no such
 * process": the child was already gone, which is the ordinary case. */
function taskkill(record, pid) {
   const result = spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
      windowsHide: true,
      encoding: 'utf8',
   });
   if (result.error) {
      console.error(
         `e2e: taskkill could not run for the ${record.name} process tree (pid ${pid}): ${result.error.message}`,
      );
      return;
   }
   if (result.status !== 0 && result.status !== 128) {
      const detail = (result.stderr ?? '').trim() || (result.stdout ?? '').trim();
      console.error(
         `e2e: taskkill exited ${result.status} for the ${record.name} process tree (pid ${pid}): ${detail}`,
      );
   }
}

/** Signal every child still running, by its own pid and through the handle Node
 * holds for it. A child that ended between the check and the call is already
 * reaped, and `child.kill()` on it is a no-op rather than a signal to a stranger. */
function signalOwned(signal) {
   for (const record of owned) {
      const pid = record.child.pid;
      if (!record.alive || typeof pid !== 'number') continue;
      try {
         record.child.kill(signal);
      } catch {
         // Already gone; nothing to take down.
      }
      if (!POSIX) taskkill(record, pid);
   }
}

/** Take down every child this script started: SIGTERM, three seconds for the
 * sockets to close, then SIGKILL for whatever is left and three more. Both waits
 * are bounded, so a child that ignores both signals delays the exit but cannot
 * hang it, and the README says that plainly rather than promising every exit
 * event is in hand. */
async function terminateOwned() {
   const live = owned.filter((record) => record.alive);
   if (live.length === 0) return;
   const allExited = Promise.all(live.map((record) => record.exited));
   signalOwned('SIGTERM');
   await Promise.race([allExited, delay(TERM_GRACE_MS)]);
   if (live.some((record) => record.alive)) {
      signalOwned('SIGKILL');
      await Promise.race([allExited, delay(TERM_GRACE_MS)]);
   }
   const stubborn = live.filter((record) => record.alive).map((record) => `${record.name} (pid ${record.child.pid})`);
   if (stubborn.length > 0) console.error(`e2e: still running after SIGKILL: ${stubborn.join(', ')}`);
}

/** Wait for every server's port to come free, polling up to five seconds each. A
 * port still bound after that belongs to a process the signals above did not reach,
 * and the next run would refuse to start on it, so this run fails now and says
 * which port and which pid it signalled. */
async function requirePortsReleased() {
   for (const record of owned) {
      if (record.port === undefined) continue;
      const deadline = Date.now() + PORT_RELEASE_MS;
      while (!(await portFree(record.port))) {
         if (Date.now() >= deadline) {
            throw new Error(
               `port ${record.port} (the ${record.name} server, pid ${record.child.pid}) is still in use ` +
                  `${PORT_RELEASE_MS / 1000}s after teardown; the next run would refuse to start on it.`,
            );
         }
         await delay(PORT_RELEASE_POLL_MS);
      }
   }
}

/** Take down every child this script started and confirm the servers' ports are
 * free again. */
export async function teardown() {
   await terminateOwned();
   await requirePortsReleased();
}

function removeWork() {
   fs.rmSync(work, { recursive: true, force: true });
}

// --- one cleanup, one exit -------------------------------------------------
//
// Cleanup is a single promise, whoever asks for it: the main flow at the end of a
// run, or a signal handler part-way through one. Both await the same settlement,
// and the `terminating` flag decides which of them gets to exit, so a signal that
// also ends the child the main flow is awaiting cannot produce two exit paths
// racing for the code. A SIGKILL of this process cannot be handled at all; the
// README says what that leaves behind and how the next run reports it.

let cleanupOnce = null;
/** Take down the children and remove `.work/`, exactly once per run. */
function cleanup() {
   if (cleanupOnce === null) {
      cleanupOnce = (async () => {
         try {
            await teardown();
         } finally {
            removeWork();
         }
      })();
   }
   return cleanupOnce;
}

/** Set when a signal owns the exit: the main flow then finishes without calling
 * `process.exit`, and the handler exits with the signal's status. */
let terminating = false;

function onSignal(signal) {
   if (terminating) return;
   terminating = true;
   const code = 128 + (os.constants.signals[signal] ?? 0);
   // The signal owns the exit code either way: a cleanup failure is reported,
   // never allowed to turn a 130 or 143 into an unhandled rejection.
   void cleanup().then(
      () => process.exit(code),
      (error) => {
         console.error(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
         process.exit(code);
      },
   );
}

// --- running things -------------------------------------------------------

/** Run a command to completion as an owned child, inheriting stdio; resolves with
 * how it ended, or rejects with the reason it never ran at all. */
async function run(name, command, args, options = {}) {
   const child = spawn(command, args, { stdio: 'inherit', windowsHide: true, ...options });
   const record = adopt(name, child);
   const ending = await record.exited;
   if (record.failure !== null) throw record.failure;
   return ending;
}

/** A server's output, line by line, on this script's own streams, tagged with the
 * server it came from. Piped rather than inherited so three servers and Playwright
 * cannot interleave mid-line, and so a server that keeps talking after the run is
 * over is visibly still ours. */
function tagOutput(name, child) {
   for (const [stream, sink] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
   ]) {
      if (stream === null) continue;
      stream.setEncoding('utf8');
      let pending = '';
      stream.on('data', (chunk) => {
         const lines = (pending + chunk).split('\n');
         pending = lines.pop() ?? '';
         for (const line of lines) sink.write(`[${name}] ${line}\n`);
      });
      stream.on('end', () => {
         if (pending !== '') sink.write(`[${name}] ${pending}\n`);
      });
   }
}

/** Whether anything is listening on a loopback port, asked by binding it: the
 * question the servers are about to ask, answered the same way they would. Bounded
 * like every other wait here: a bind that neither succeeds nor fails within two
 * seconds is not an answer, and the run stops rather than hanging on the check
 * that exists to stop it hanging. */
export function portFree(port) {
   return new Promise((resolve, reject) => {
      const probe = net.createServer();
      const timer = setTimeout(() => {
         probe.close();
         reject(new Error(`port ${port} could not be checked within ${PORT_CHECK_TIMEOUT_MS / 1000}s`));
      }, PORT_CHECK_TIMEOUT_MS);
      timer.unref();
      const settle = (act) => {
         clearTimeout(timer);
         act();
      };
      probe.once('error', (error) => settle(() => (error.code === 'EADDRINUSE' ? resolve(false) : reject(error))));
      probe.once('listening', () => probe.close(() => settle(() => resolve(true))));
      probe.listen(port, '127.0.0.1');
   });
}

/** Refuse to start on top of anything already holding one of the three ports:
 * a second concurrent run, or a server left behind by a run that was killed
 * outright. Loudly, by name and number, because the alternative is a suite that
 * silently asserts against somebody else's server. */
async function requirePortsFree() {
   for (const [name, port] of [
      ['viewer', VIEWER_PORT],
      ['static export', STATIC_PORT],
      ['site preview', SITE_PORT],
      ['custom-accent viewer', ACCENT_VIEWER_PORT],
      ['custom-accent static export', ACCENT_STATIC_PORT],
      ['light-scheme viewer', LIGHT_VIEWER_PORT],
      ['dark-scheme viewer', DARK_VIEWER_PORT],
   ]) {
      if (!(await portFree(port))) {
         throw new Error(
            `port ${port} (the ${name} server) is already in use. ` +
               `Another e2e run, or a server left behind by one that was killed, is holding it; ` +
               `stop that process and run again.`,
         );
      }
   }
}

/** Wait until a port accepts a connection, or the server that should be holding
 * it dies, or the budget runs out. */
async function waitForPort(record, port) {
   const deadline = Date.now() + READY_TIMEOUT_MS;
   while (Date.now() < deadline) {
      if (!record.alive) {
         const why =
            record.failure === null
               ? `exited before it listened on ${port}`
               : `failed to start: ${record.failure.message}`;
         throw new Error(`the ${record.name} server ${why}`);
      }
      const listening = await new Promise((resolve) => {
         const socket = net.connect({ host: '127.0.0.1', port });
         const done = (answer) => {
            socket.destroy();
            resolve(answer);
         };
         socket.setTimeout(1_000, () => done(false));
         socket.once('connect', () => done(true));
         socket.once('error', () => done(false));
      });
      if (listening) return;
      await delay(100);
   }
   throw new Error(`the ${record.name} server did not listen on ${port} within ${READY_TIMEOUT_MS / 1000}s`);
}

/** Start one server as an owned child and wait until it answers on its port.
 * Resolves with the child's record, whose `port` the teardown checks. */
export async function startServer({ name, port, args, cwd, env = {} }) {
   const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
   });
   // A spawn failure is recorded by `adopt` and reported by the readiness wait,
   // which sees the child is not alive and says why.
   const record = adopt(name, child);
   record.port = port;
   tagOutput(name, child);
   await waitForPort(record, port);
   return record;
}

/** The seven servers, as commands. Astro is resolved the way the site workspace
 * resolves it and run directly, so the preview is this script's own child rather
 * than an npm wrapper's grandchild. */
export function serverPlan() {
   const siteRoot = path.join(repoRoot, 'packages/site');
   const astroPackage = createRequire(path.join(siteRoot, 'package.json')).resolve('astro/package.json');
   const astroBin = path.resolve(
      path.dirname(astroPackage),
      JSON.parse(fs.readFileSync(astroPackage, 'utf8')).bin.astro,
   );
   return [
      {
         name: 'viewer',
         port: VIEWER_PORT,
         args: [cli, 'viewer', 'serve', '--root', fixture, '--port', String(VIEWER_PORT)],
         cwd: here,
      },
      {
         name: 'static',
         port: STATIC_PORT,
         args: [path.join(here, 'static-server.mjs'), path.join(fixture, '.leji/dist'), String(STATIC_PORT)],
         cwd: here,
      },
      {
         // The site is built by a prior step (the CI job, or the README's local
         // instructions); preview serves that build, never a dev server.
         name: 'site',
         port: SITE_PORT,
         args: [astroBin, 'preview', '--root', siteRoot, '--port', String(SITE_PORT), '--host', '127.0.0.1'],
         cwd: repoRoot,
         // Astro's own switch for the process it backgrounds: set, the preview
         // stays in the foreground under an AI agent too, as this script's child.
         env: { ASTRO_PREVIEW_BACKGROUND: '1' },
      },
      {
         name: 'viewer (accent)',
         port: ACCENT_VIEWER_PORT,
         args: [cli, 'viewer', 'serve', '--root', accentFixture, '--port', String(ACCENT_VIEWER_PORT)],
         cwd: here,
      },
      {
         name: 'static (accent)',
         port: ACCENT_STATIC_PORT,
         args: [
            path.join(here, 'static-server.mjs'),
            path.join(accentFixture, '.leji/dist'),
            String(ACCENT_STATIC_PORT),
         ],
         cwd: here,
      },
      {
         name: 'viewer (light)',
         port: LIGHT_VIEWER_PORT,
         args: [cli, 'viewer', 'serve', '--root', lightFixture, '--port', String(LIGHT_VIEWER_PORT)],
         cwd: here,
      },
      {
         name: 'viewer (dark)',
         port: DARK_VIEWER_PORT,
         args: [cli, 'viewer', 'serve', '--root', darkFixture, '--port', String(DARK_VIEWER_PORT)],
         cwd: here,
      },
   ];
}

/** Copy `src` into `dest`, leaving out every entry named `.leji`. A local `leji view`
 * or `leji export` leaves its gitignored build in the fixture's working tree, and a
 * copy that carried it would change what the servers and the specs see. */
export function copyLayer(src, dest) {
   fs.cpSync(src, dest, { recursive: true, filter: (from) => path.basename(from) !== '.leji' });
}

/** Write one prepared copy's context index.
 *
 * A real layer has one on disk, and every flavor reads it: without it the exported
 * tree is the only one whose classification badge cannot resolve, and the parity
 * the shared assertions claim would be judged against a layer the fixture never is.
 */
async function index(label, root) {
   const indexed = exitStatus(await run(`leji index (${label})`, process.execPath, [cli, 'index', '--root', root]));
   if (indexed !== 0) throw new Error(`leji index failed for the ${label} layer (exit ${indexed})`);
}

/** Index and export one prepared copy, so its live and static servers are never a
 * generation apart: `export` regenerates `.leji/viewer` (what `leji viewer serve`
 * serves) and writes `.leji/dist` (what the static host serves), in one command.
 */
async function build(label, root) {
   await index(label, root);
   const exported = exitStatus(await run(`leji export (${label})`, process.execPath, [cli, 'export', '--root', root]));
   if (exported !== 0) throw new Error(`leji export failed for the ${label} layer (exit ${exported})`);
}

/** One prepared copy's manifest: the fixture's own, plus the `viewer.theme` fields
 * that make it a different layer. Written as JSON rather than patched as text, so
 * the copy stays valid however the fixture's manifest is formatted. */
function declareTheme(root, theme) {
   const file = path.join(root, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
   manifest.viewer = { ...manifest.viewer, theme: { ...manifest.viewer?.theme, ...theme } };
   fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
}

async function prepare() {
   // Also the cleanup for a run that was killed outright: whatever a SIGKILLed
   // orchestrator left behind is removed here, before anything is copied.
   removeWork();
   fs.mkdirSync(work, { recursive: true });
   copyLayer(source, fixture);
   // A page reached through a link inside the content root, in this copy only: the
   // served viewer lists and renders it, and the export leaves it out.
   fs.symlinkSync('lists.md', path.join(fixture, 'docs', 'render', 'linked-lists.md'));
   copyLayer(source, accentFixture);
   declareTheme(accentFixture, { primary: ACCENT });
   await build('default', fixture);
   await build('accent', accentFixture);
   for (const [appearance, root] of [
      ['light', lightFixture],
      ['dark', darkFixture],
   ]) {
      copyLayer(source, root);
      declareTheme(root, { appearance });
      // Indexed only: `leji viewer serve` generates the chrome it serves, and these
      // two copies are never exported, so nothing else is owed here.
      await index(appearance, root);
   }
}

// Guarded so a test can import the functions above and drive one server through
// them without running the suite. Paths are compared rather than reading
// `import.meta.main`, which older Node reads as "imported".
const invokedDirectly =
   process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
   for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => onSignal(signal));
   let code = 1;
   try {
      // Before anything is built: a bound port is somebody else's server, and the
      // run has to stop while it can still say so plainly.
      await requirePortsFree();
      await prepare();
      for (const server of serverPlan()) await startServer(server);
      const playwrightCli = createRequire(import.meta.url).resolve('@playwright/test/cli');
      code = exitStatus(
         await run('playwright', process.execPath, [playwrightCli, 'test', ...process.argv.slice(2)], { cwd: here }),
      );
   } catch (error) {
      console.error(`e2e: ${error instanceof Error ? error.message : String(error)}`);
   } finally {
      // A port the teardown could not free fails the run, whatever Playwright
      // said: the next run would refuse to start on it. Under a signal, the
      // handler reports the failure and owns the exit.
      await cleanup().catch((error) => {
         if (terminating) return;
         console.error(`e2e: ${error instanceof Error ? error.message : String(error)}`);
         if (code === 0) code = 1;
      });
   }
   // Only when no signal has claimed the exit. If one has, its handler is awaiting
   // the same cleanup and exits with `128 + signal`; this path stands down rather
   // than racing it for the code the caller sees.
   if (!terminating) process.exit(code);
}
