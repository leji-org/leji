import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run, serveViewer, generateViewer, loadManifest } from '../../dist/index.js';
import { displayVersion } from '../../dist/lib/schemas.js';
import { copyTree } from '../helpers/copytree.ts';
import { withStubHosts } from '../helpers/stub-host.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const exampleDir = path.join(repoRoot, 'examples', 'monorepo');
const fixture = (name: string) => path.join(repoRoot, 'fixtures', name);

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

interface Captured {
   code: number;
   out: string;
   err: string;
}

/** Run the CLI in-process (the same entry create-leji uses), capturing output. */
async function runInProcess(argv: string[]): Promise<Captured> {
   const outLines: string[] = [];
   const errLines: string[] = [];
   const origLog = console.log;
   const origError = console.error;
   console.log = (...args: unknown[]) => outLines.push(args.join(' '));
   console.error = (...args: unknown[]) => errLines.push(args.join(' '));
   try {
      const code = await run(argv);
      return { code, out: outLines.join('\n'), err: errLines.join('\n') };
   } finally {
      console.log = origLog;
      console.error = origError;
   }
}

test('run version', async () => {
   const r = await runInProcess(['version']);
   assert.equal(r.code, 0);
   assert.equal(r.out, displayVersion());
});

test('--version and -v print the version; -V is not a version flag', async () => {
   const expected = (await runInProcess(['version'])).out;
   for (const flag of ['--version', '-v']) {
      const r = await runInProcess([flag]);
      assert.equal(r.code, 0, flag);
      assert.equal(r.out, expected, flag);
   }
   // -V was removed (no --verbose to guard against); it is now an unknown option.
   const dashV = await runInProcess(['-V']);
   assert.equal(dashV.code, 2);
   assert.match(dashV.err, /unknown option -V/);
});

test('-v short-circuits before a command runs (no side effects)', async () => {
   // -v anywhere wins over the command, so `init -v` prints the version and never
   // scaffolds. Run in a temp dir and assert nothing was written.
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-vflag-'));
   temps.push(dir);
   const r = await runInProcess(['init', '--dir', dir, '-v']);
   assert.equal(r.code, 0);
   assert.equal(r.out, displayVersion());
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false, '-v did not scaffold');
});

test('run usage paths: no command, help, unknown command, bad flag values', async () => {
   assert.equal((await runInProcess([])).code, 2);
   assert.equal((await runInProcess(['help'])).code, 0);
   assert.equal((await runInProcess(['frobnicate'])).code, 2);
   assert.equal((await runInProcess(['validate', '--root'])).code, 2);
   assert.equal((await runInProcess(['init', '--level', 'galactic'])).code, 2);
   assert.equal((await runInProcess(['changelog', 'frobnicate'])).code, 2);
});

test('run validate json on a failing fixture', async () => {
   const r = await runInProcess(['validate', '--root', fixture('invalid-bad-decision'), '--json']);
   assert.equal(r.code, 1);
   const payload = JSON.parse(r.out);
   assert.equal(payload.summary.errors, 2);
});

test('run validate on a missing manifest', async () => {
   const r = await runInProcess(['validate', '--root', fixture('invalid-no-manifest')]);
   assert.equal(r.code, 1);
   assert.match(r.out, /manifest-missing/);
});

test('run index and index --check against a temp copy', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const gen = await runInProcess(['index', '--root', dir, '--json']);
   assert.equal(gen.code, 0);
   assert.equal(JSON.parse(gen.out).entries, 3);
   const check = await runInProcess(['index', '--check', '--root', dir, '--json']);
   assert.equal(check.code, 0);
   assert.equal(JSON.parse(check.out).stale, false);
});

test('index auto-seeds the changelog when the layer claims indexed', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-idxcl-'));
   temps.push(dir);
   await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo-context']);
   // core init writes no changelog
   assert.equal(fs.existsSync(path.join(dir, 'docs', 'context-changelog.json')), false);
   // claim indexed, then index should complete the surface by seeding the changelog
   const mp = path.join(dir, 'leji.json');
   fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace('"claimedLevel": "core"', '"claimedLevel": "indexed"'));
   const r = await runInProcess(['index', '--root', dir, '--json']);
   assert.equal(r.code, 0, r.out + r.err);
   assert.equal(JSON.parse(r.out).changelog, 'docs/context-changelog.json');
   assert.ok(fs.existsSync(path.join(dir, 'docs', 'context-changelog.json')), 'changelog seeded');
   // a second index run does not re-seed (never overwrites an existing changelog)
   const again = await runInProcess(['index', '--root', dir, '--json']);
   assert.equal(JSON.parse(again.out).changelog, undefined, 'not re-seeded');
});

test('index does not seed a changelog on a core layer, and --check never seeds', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-idxcore-'));
   temps.push(dir);
   await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo-context']);
   const core = await runInProcess(['index', '--root', dir, '--json']);
   assert.equal(JSON.parse(core.out).changelog, undefined, 'core layer: no changelog');
   assert.equal(fs.existsSync(path.join(dir, 'docs', 'context-changelog.json')), false);
   // even when indexed is claimed, --check is read-only and must not seed
   const mp = path.join(dir, 'leji.json');
   fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace('"claimedLevel": "core"', '"claimedLevel": "indexed"'));
   await runInProcess(['index', '--check', '--root', dir, '--json']);
   assert.equal(fs.existsSync(path.join(dir, 'docs', 'context-changelog.json')), false, '--check did not seed');
});

test('index refuses to write through a symlinked ancestor that escapes the root', async () => {
   const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-outside-'));
   temps.push(outside);
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-symesc-'));
   temps.push(dir);
   await runInProcess(['init', '--dir', dir, '--yes', '--level', 'indexed', '--name', 'demo']);
   // Point machine.indexPath under docs/evil, a symlink that escapes the layer root.
   fs.symlinkSync(outside, path.join(dir, 'docs', 'evil'));
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.machine = { ...(m.machine ?? {}), indexPath: 'docs/evil/context-index.json' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   const r = await runInProcess(['index', '--root', dir, '--json']);
   assert.equal(r.code, 1, r.out + r.err);
   assert.ok(
      JSON.parse(r.out).findings.some((f: { message: string }) => /resolves outside the layer root/.test(f.message)),
      'the escape is reported as an error finding',
   );
   assert.equal(fs.existsSync(path.join(outside, 'context-index.json')), false, 'nothing is written outside the root');
});

test('run index against a missing manifest', async () => {
   const r = await runInProcess(['index', '--root', fixture('invalid-no-manifest')]);
   assert.equal(r.code, 1);
});

test('run changelog check without a declared changelog path', async () => {
   const r = await runInProcess(['changelog', 'check', '--root', fixture('valid-minimal-core'), '--json']);
   assert.equal(r.code, 1);
   const payload = JSON.parse(r.out);
   assert.ok(payload.findings.some((f: { rule: string }) => f.rule === 'changelog-required'));
});

test('run index on a core layer with no machine.indexPath writes the default and reports it', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-coreidx-'));
   temps.push(dir);
   copyTree(fixture('valid-minimal-core'), dir);
   const r = await runInProcess(['index', '--root', dir, '--json']);
   assert.equal(r.code, 0, r.out + r.err);
   const payload = JSON.parse(r.out);
   assert.equal(payload.written, 'docs/context-index.json');
   assert.ok(!payload.findings.some((f: { message: string }) => /not declared|no machine/.test(f.message)));
   assert.ok(fs.existsSync(path.join(dir, 'docs', 'context-index.json')), 'default index written');
});

test('run changelog check on a core layer resolves the default changelog path (no "not declared")', async () => {
   const r = await runInProcess(['changelog', 'check', '--root', fixture('valid-minimal-core'), '--json']);
   const payload = JSON.parse(r.out);
   // The default path resolves; the file is simply absent, so the finding is the
   // missing-file changelog-required, never a "not declared" error.
   for (const f of payload.findings as { message: string }[]) {
      assert.ok(!/not declared|no machine/.test(f.message), `no "not declared" message: ${f.message}`);
   }
   assert.ok(
      payload.findings.some(
         (f: { rule: string; message: string }) =>
            f.rule === 'changelog-required' && /docs\/context-changelog\.json does not exist/.test(f.message),
      ),
   );
});

test('run changelog compact without --keep or --before exits 2', async () => {
   const r = await runInProcess(['changelog', 'compact', '--root', exampleDir]);
   assert.equal(r.code, 2);
   assert.match(r.err, /changelog compact requires --keep or --before/);
});

test('run changelog compact --keep folds the oldest and reports counts', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-compact-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const source = JSON.parse(fs.readFileSync(path.join(exampleDir, 'docs', 'context-changelog.json'), 'utf8'));
   const n = source.entries.length;
   assert.ok(n >= 2, `the example changelog needs at least 2 entries, has ${n}`);
   const r = await runInProcess(['changelog', 'compact', '--keep', '1', '--root', dir, '--json']);
   assert.equal(r.code, 0, r.out + r.err);
   const payload = JSON.parse(r.out);
   assert.equal(payload.folded, n - 1); // keep newest 1
   assert.equal(payload.kept, 2); // 1 survivor + the compaction entry
   const log = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'context-changelog.json'), 'utf8'));
   assert.equal(log.entries[log.entries.length - 1].type, 'compaction');
});

test('run changelog check on the example layer', async () => {
   const r = await runInProcess(['changelog', 'check', '--root', exampleDir]);
   assert.equal(r.code, 0);
});

test('run freshness human output and strict', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-fresh-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const invariants = path.join(dir, 'docs', 'system', 'invariants.md');
   fs.writeFileSync(
      invariants,
      fs.readFileSync(invariants, 'utf8').replace(/reviewAfter: [0-9-]+/, 'reviewAfter: 2020-01-01'),
   );
   const lax = await runInProcess(['freshness', '--root', dir]);
   assert.equal(lax.code, 0);
   assert.match(lax.out, /freshness-expired/);
   const strict = await runInProcess(['freshness', '--root', dir, '--strict']);
   assert.equal(strict.code, 1);
});

test('run conformance human output lists checklist items', async () => {
   const r = await runInProcess(['conformance', '--root', exampleDir]);
   assert.equal(r.code, 0);
   assert.match(r.out, /\[core\]/);
   assert.match(r.out, /manual/);
});

test('run conformance against a missing manifest', async () => {
   const r = await runInProcess(['conformance', '--root', fixture('invalid-no-manifest'), '--json']);
   assert.equal(r.code, 1);
   const payload = JSON.parse(r.out);
   assert.equal(payload.claimedLevel, 'none');
   assert.equal(payload.verifiedLevel, 'none');
});

test('run init --yes then validate through the dispatcher', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-init-'));
   temps.push(dir);
   const init = await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo-context']);
   assert.equal(init.code, 0);
   assert.match(init.out, /Wrote 16 files/);
   const again = await runInProcess(['init', '--dir', dir, '--yes']);
   assert.equal(again.code, 2);
   assert.match(again.err, /refuses to overwrite/);
});

// The scaffold and the CI it generates are one contract: `leji ci` writes a job
// that runs `validate` and `index --check` unconditionally, so a default scaffold
// that omits the index composes two first-party commands into a guaranteed CI
// failure on an adopter's first push. This asserts the composition absolutely, in
// exit codes rather than by comparison: the cross-SDK parity harness compares the
// three implementations against each other, so it would pass with all three
// omitting the same file, which is how this shipped.
test('a default scaffold satisfies the CI the generator writes', async () => {
   for (const level of ['core', 'indexed'] as const) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leji-ci-ready-${level}-`));
      temps.push(dir);
      const init = await runInProcess(['init', '--dir', dir, '--yes', '--level', level, '--name', 'demo-context']);
      assert.equal(init.code, 0);

      // The two commands `leji ci` puts in the generated workflow and hook.
      const validate = await runInProcess(['validate', '--root', dir]);
      assert.equal(validate.code, 0, `validate failed on a fresh --level ${level} scaffold`);
      const indexCheck = await runInProcess(['index', '--check', '--root', dir]);
      assert.equal(indexCheck.code, 0, `index --check failed on a fresh --level ${level} scaffold`);

      // The index ships at both levels; the changelog stays an `indexed` artifact,
      // so `core` is not quietly promoted into carrying one.
      assert.ok(fs.existsSync(path.join(dir, 'docs', 'context-index.json')), 'index missing');
      assert.equal(
         fs.existsSync(path.join(dir, 'docs', 'context-changelog.json')),
         level === 'indexed',
         `changelog presence wrong at --level ${level}`,
      );

      // The claim is untouched: writing an index does not promote the level.
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
      assert.equal(manifest.conformance.claimedLevel, level);
   }
});

// The other half of the `leji index` rule. When generation hits a hard finding the
// index is not written, so the scaffold must not claim it, must not seed a
// changelog off it, must say why, and must fail: a silent success here hands back a
// layer whose generated CI fails, which is the defect this change removes.
test('a scaffold that cannot be indexed reports it and fails', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-unindexable-'));
   temps.push(dir);
   // An entrypoint to import, which maps docs/governance/ whole, what it already holds
   // included.
   fs.mkdirSync(path.join(dir, 'docs', 'governance'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Ask before a deploy.\n');
   // A frontmatter id that is not lowercase-hyphen: generation rejects it.
   fs.writeFileSync(
      path.join(dir, 'docs', 'governance', 'glossary.md'),
      '---\nid: Not_Valid_ID\n---\n\n# Glossary\n\nTenant: an account.\n',
   );

   const r = await runInProcess(['adopt', '--dir', dir, '--yes']);
   assert.equal(r.code, 1, 'an unindexable scaffold must fail, not report success');
   assert.match(r.out, /id-pattern/, 'the generation finding is reported');
   assert.match(r.err, /context index could not be generated/, 'and explained');
   assert.doesNotMatch(r.out, /context-index\.json/, 'an unwritten index is never claimed as written');
   assert.ok(!fs.existsSync(path.join(dir, 'docs', 'context-index.json')), 'no index on disk');
   assert.ok(
      !fs.existsSync(path.join(dir, 'docs', 'context-changelog.json')),
      'no changelog seeded off a tree that could not be indexed',
   );
});

test('conformance marks failing core items', async () => {
   const missing = await runInProcess(['conformance', '--root', fixture('invalid-missing-boot-profile'), '--json']);
   assert.equal(missing.code, 1);
   const payload = JSON.parse(missing.out);
   const boot = payload.items.find((i: { id: string }) => i.id === 'boot-profile');
   assert.equal(boot.status, 'fail');
   assert.equal(payload.verifiedLevel, 'none');

   const vendor = await runInProcess(['conformance', '--root', fixture('invalid-vendor-no-redirect'), '--json']);
   const item = JSON.parse(vendor.out).items.find((i: { id: string }) => i.id === 'vendor-redirects');
   assert.equal(item.status, 'fail');
});

test('run viewer generates the viewer and prints the serve hint', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-viewer-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const r = await runInProcess(['viewer', '--root', dir]);
   assert.equal(r.code, 0);
   assert.match(r.out, /serve: leji view/);
   assert.ok(fs.existsSync(path.join(dir, '.leji', 'viewer', 'index.html')));
   assert.ok(fs.existsSync(path.join(dir, '.leji', 'viewer', '_sidebar.md')));
});

test('run viewer against a missing manifest', async () => {
   const r = await runInProcess(['viewer', '--root', fixture('invalid-no-manifest')]);
   assert.equal(r.code, 1);
   assert.match(r.out, /manifest-missing/);
});

// Binding + serving the chrome is exercised in-process against serveViewer: no
// subprocess to cold-start, so it stays fast and immune to full-suite CPU
// contention. (The CLI-process + SIGINT path is the separate test below.)
test('viewer serve binds an in-process server that serves the viewer chrome', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-serve-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   // Mermaid is not under test here; disabling it skips copying the 3MB+ vendored
   // mermaid bundle, keeping generation lean.
   manifest.viewer = { ...manifest.viewer, mermaid: false };
   generateViewer(dir, manifest);
   const server = await serveViewer(dir, 0, manifest.rootPath);
   try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const page = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /viewer-boot\.js/);
   } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
   }
});

// The one behavior that genuinely needs a real process: `leji viewer serve` stays
// up indefinitely and exits on SIGINT. Kept minimal (no fetch) and mermaid-disabled
// so the spawned CLI does the least possible work.
test('viewer serve runs as a CLI process that stays up and exits on SIGINT', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-sigint-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const manifestPath = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   m.viewer = { ...m.viewer, mermaid: false };
   fs.writeFileSync(manifestPath, JSON.stringify(m));
   const { execFile } = await import('node:child_process');
   const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'cli.js');
   const child = execFile('node', [cliPath, 'viewer', 'serve', '--port', '0', '--root', dir]);
   const gone = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
   });
   try {
      // Wait until it is actually serving. Generous ceiling: a readiness wait that only
      // trips on a genuine hang (the child cold-starts node under full-suite concurrency).
      await new Promise<void>((resolve, reject) => {
         const timer = setTimeout(() => reject(new Error('timed out waiting for serve line')), 60000);
         child.stdout!.on('data', (chunk: Buffer) => {
            if (/viewer → http:\/\/localhost:\d+\//.test(chunk.toString())) {
               clearTimeout(timer);
               resolve();
            }
         });
      });
      // The process is otherwise indefinite; SIGINT must terminate it.
      await new Promise<void>((resolve, reject) => {
         const timer = setTimeout(() => reject(new Error('process did not exit after SIGINT')), 10000);
         child.once('exit', () => {
            clearTimeout(timer);
            resolve();
         });
         child.kill('SIGINT');
      });
   } finally {
      // The child serves `dir`, which this file removes after its tests, so on a path
      // where it is still running it is stopped, and its exit awaited, first.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await gone;
   }
});

// Under --json a reader of the pipe has the whole document while the server runs, and
// standard output carries nothing else: the serving line, which gives the address, is on
// standard error. No order between the two streams is asserted.
test('viewer serve --json: standard output is the whole JSON document while serving, the serving line on standard error', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-json-serve-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const manifestPath = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   m.viewer = { ...m.viewer, mermaid: false };
   fs.writeFileSync(manifestPath, JSON.stringify(m));
   const { execFile } = await import('node:child_process');
   const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'cli.js');
   const child = execFile('node', [cliPath, 'viewer', 'serve', '--json', '--port', '0', '--root', dir]);
   let out = '';
   let err = '';
   child.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
   child.stderr!.on('data', (chunk: Buffer) => (err += chunk.toString()));
   let closed = false;
   const gone = new Promise<void>((resolve) => {
      child.once('close', () => resolve());
      child.once('error', () => resolve());
   }).then(() => {
      closed = true;
   });
   const running = (): boolean => child.exitCode === null && child.signalCode === null;
   /** Polls until `ready()` holds (true) or `ms` pass (false). */
   const until = async (ready: () => boolean, ms: number): Promise<boolean> => {
      const end = Date.now() + ms;
      while (!ready()) {
         if (Date.now() > end) return false;
         await new Promise((r) => setTimeout(r, 20));
      }
      return true;
   };
   const document = (): { command?: unknown } | null => {
      try {
         return JSON.parse(out);
      } catch {
         return null;
      }
   };
   const serving = /viewer → http:\/\/localhost:\d+\//;
   try {
      // Generous ceiling, as above: the child cold-starts node under full-suite concurrency.
      assert.ok(await until(() => serving.test(out) || serving.test(err), 60000), 'the server never reported serving');
      assert.ok(running(), 'the server is running');
      const whole = await until(() => document()?.command === 'viewer', 5000);
      assert.ok(running(), 'the server is still running after standard output was read');
      assert.ok(whole, `standard output is one JSON document while the server runs:\n${out}`);
      assert.match(err, serving);
      const served = document();
      child.kill('SIGINT');
      await until(() => closed, 10000);
      if (running()) child.kill('SIGKILL');
      await gone;
      // Read to its end, standard output is still that document and nothing after it.
      assert.deepEqual(JSON.parse(out), served);
   } finally {
      if (running()) child.kill('SIGKILL');
      await gone;
   }
});

test('bare viewer rejects --open (a serve-only flag)', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-open-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   // --open belongs to `viewer serve`/`view`, not bare `viewer` (which only generates).
   const r = await runInProcess(['viewer', '--open', '--root', dir]);
   assert.equal(r.code, 2, r.out + r.err);
   assert.match(r.out + r.err, /not valid for "viewer"/);
});

test('view is a recognized command (dispatches; no manifest exits 1, never hangs)', async () => {
   // `view` (alias for `viewer serve`) must dispatch, not be an unknown command. On a
   // dir with no manifest it returns before binding a server, so this can't hang.
   const r = await runInProcess(['view', '--root', path.join(os.tmpdir(), 'leji-none-serve-xyz')]);
   assert.equal(r.code, 1);
   assert.match(r.out + r.err, /manifest-missing|no leji\.json/);
});

test('ci: writes the workflow when absent, is idempotent, and exits 1 with no manifest', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-ci-'));
   temps.push(dir);
   await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo']);
   const wf = path.join(dir, '.github', 'workflows', 'leji.yml');
   assert.equal(fs.existsSync(wf), false, 'core init writes no CI workflow');
   const first = await runInProcess(['ci', '--root', dir]);
   assert.equal(first.code, 0);
   assert.match(first.out, /Wrote .*leji\.yml/);
   assert.ok(fs.existsSync(wf), 'workflow written');
   const before = fs.readFileSync(wf, 'utf8');
   const again = await runInProcess(['ci', '--root', dir, '--json']);
   assert.equal(again.code, 0);
   assert.equal(JSON.parse(again.out).created, false, 'idempotent: not re-created');
   assert.equal(fs.readFileSync(wf, 'utf8'), before, 'existing workflow left untouched');
   const none = await runInProcess(['ci', '--root', path.join(os.tmpdir(), 'leji-none-ci-xyz')]);
   assert.equal(none.code, 1);
   assert.match(none.out + none.err, /manifest-missing|no leji\.json/);
});

// `stage: .pre` is deliberate: without an explicit stage GitLab assigns `test`, and a
// pipeline whose own `stages:` list omits it rejects the whole configuration.
const GITLAB_BLOCK = `# >>> leji ci (managed) >>>
leji-validate:
  stage: .pre
  image: node:24
  script:
    - npx -y @leji-org/leji@1 validate
    - npx -y @leji-org/leji@1 index --check
# <<< leji ci (managed) <<<
`;

const CIRCLE_CONFIG = `# generated by leji ci (managed) v2
version: 2.1
jobs:
  leji-validate:
    docker:
      - image: node:24
    steps:
      - checkout
      - run: npx -y @leji-org/leji@1 validate
      - run: npx -y @leji-org/leji@1 index --check
workflows:
  leji:
    jobs:
      - leji-validate
`;

const CIRCLE_SNIPPET = `jobs:
  leji-validate:
    docker:
      - image: node:24
    steps:
      - checkout
      - run: npx -y @leji-org/leji@1 validate
      - run: npx -y @leji-org/leji@1 index --check
workflows:
  leji:
    jobs:
      - leji-validate
`;

const AZURE_PIPELINE = `# generated by leji ci (managed) v2
trigger:
  - main
pool:
  vmImage: ubuntu-latest
steps:
  - task: UseNode@1
    inputs:
      version: '24.x'
  - script: npx -y @leji-org/leji@1 validate
    displayName: leji validate
  - script: npx -y @leji-org/leji@1 index --check
    displayName: leji index --check
`;

async function seededCiDir(prefix: string): Promise<string> {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo']);
   return dir;
}

test('ci --provider github: explicit github matches the default, JSON carries provider/action/created', async () => {
   const dir = await seededCiDir('leji-ci-gh-');
   const r = await runInProcess(['ci', '--root', dir, '--provider', 'github', '--json']);
   assert.equal(r.code, 0);
   const j = JSON.parse(r.out);
   assert.equal(j.provider, 'github');
   assert.equal(j.action, 'created');
   assert.equal(j.created, true);
   assert.equal(j.workflow, '.github/workflows/leji.yml');
   assert.ok(fs.existsSync(path.join(dir, '.github', 'workflows', 'leji.yml')));
});

test('ci --provider gitlab: creates the managed block, is idempotent', async () => {
   const dir = await seededCiDir('leji-ci-gl-');
   const gl = path.join(dir, '.gitlab-ci.yml');
   const created = await runInProcess(['ci', '--root', dir, '--provider', 'gitlab', '--json']);
   assert.equal(created.code, 0);
   const j = JSON.parse(created.out);
   assert.equal(j.provider, 'gitlab');
   assert.equal(j.action, 'created');
   assert.equal(fs.readFileSync(gl, 'utf8'), GITLAB_BLOCK, 'new file is exactly the managed block');
   const again = await runInProcess(['ci', '--root', dir, '--provider', 'gitlab', '--json']);
   assert.equal(JSON.parse(again.out).action, 'unchanged');
   assert.equal(fs.readFileSync(gl, 'utf8'), GITLAB_BLOCK, 'idempotent byte-for-byte');
});

test('ci --provider gitlab: appends to an existing config, byte-exactly, for every trailing-newline case', async () => {
   const cases: Array<[string, string, string]> = [
      ['trailing newline', 'stages:\n  - test\n', 'stages:\n  - test\n' + '\n' + GITLAB_BLOCK],
      ['no trailing newline', 'stages:\n  - test', 'stages:\n  - test' + '\n\n' + GITLAB_BLOCK],
      ['empty file', '', GITLAB_BLOCK],
   ];
   for (const [label, base, expected] of cases) {
      const dir = await seededCiDir('leji-ci-glm-');
      const gl = path.join(dir, '.gitlab-ci.yml');
      fs.writeFileSync(gl, base);
      const r = await runInProcess(['ci', '--root', dir, '--provider', 'gitlab']);
      assert.equal(r.code, 0, label);
      assert.equal(fs.readFileSync(gl, 'utf8'), expected, `${label}: byte-exact merge`);
      const again = await runInProcess(['ci', '--root', dir, '--provider', 'gitlab', '--json']);
      assert.equal(JSON.parse(again.out).action, 'unchanged', `${label}: idempotent re-run`);
   }
});

test('ci --provider gitlab: replaces a stale managed block, preserving surrounding content', async () => {
   const dir = await seededCiDir('leji-ci-glr-');
   const gl = path.join(dir, '.gitlab-ci.yml');
   const stale = '# >>> leji ci (managed) >>>\nleji-validate:\n  image: node:18\n# <<< leji ci (managed) <<<\n';
   fs.writeFileSync(gl, 'before:\n  keep: 1\n\n' + stale + '\nafter:\n  keep: 2\n');
   const r = await runInProcess(['ci', '--root', dir, '--provider', 'gitlab']);
   assert.equal(r.code, 0);
   const out = fs.readFileSync(gl, 'utf8');
   assert.equal(out, 'before:\n  keep: 1\n\n' + GITLAB_BLOCK + '\nafter:\n  keep: 2\n');
   assert.ok(!out.includes('node:18'), 'stale block replaced');
});

test('ci --provider gitlab: a standing entry that is not a regular file is refused, never merged', async () => {
   // The merge reads the bytes it is about to rewrite through the verified read, so a
   // target that is not a regular file is the same hard refusal a write to it would be,
   // reported in the SDK's own words rather than as an OS read error.
   const dir = await seededCiDir('leji-ci-gl-kind-');
   fs.mkdirSync(path.join(dir, 'inside-dir'));
   fs.symlinkSync(path.join(dir, 'inside-dir'), path.join(dir, '.gitlab-ci.yml'));
   const r = await runInProcess(['ci', '--root', dir, '--provider', 'gitlab']);
   assert.equal(r.code, 2);
   assert.match(r.err, /refusing to write through a symlink that escapes the target/);
});

test('ci --provider circleci: creates when absent, re-runs clean, hands a snippet for a foreign file', async () => {
   const dir = await seededCiDir('leji-ci-cc-');
   const cc = path.join(dir, '.circleci', 'config.yml');
   const created = await runInProcess(['ci', '--root', dir, '--provider', 'circleci', '--json']);
   assert.equal(created.code, 0);
   assert.equal(JSON.parse(created.out).action, 'created');
   assert.equal(fs.readFileSync(cc, 'utf8'), CIRCLE_CONFIG, 'created config is byte-exact');
   // A file leji generated is leji's to keep current: the re-run recognizes its own
   // bytes and reports unchanged rather than handing back a snippet for a file the
   // user never wrote.
   const again = await runInProcess(['ci', '--root', dir, '--provider', 'circleci', '--json']);
   assert.equal(again.code, 0);
   assert.equal(JSON.parse(again.out).action, 'unchanged');
   assert.equal(fs.readFileSync(cc, 'utf8'), CIRCLE_CONFIG, 'idempotent byte-for-byte');

   // Someone else's config: never modified, and the snippet comes back to add by hand.
   const foreign = await seededCiDir('leji-ci-cc-foreign-');
   const fcc = path.join(foreign, '.circleci', 'config.yml');
   fs.mkdirSync(path.dirname(fcc), { recursive: true });
   fs.writeFileSync(fcc, 'version: 2.1\njobs:\n  mine: {}\n');
   const manual = await runInProcess(['ci', '--root', foreign, '--provider', 'circleci', '--json']);
   assert.equal(manual.code, 0);
   const j = JSON.parse(manual.out);
   assert.equal(j.action, 'manual');
   assert.equal(j.created, false);
   assert.equal(j.snippet, CIRCLE_SNIPPET, 'manual snippet is byte-exact');
   assert.equal(fs.readFileSync(fcc, 'utf8'), 'version: 2.1\njobs:\n  mine: {}\n', 'foreign config untouched');
});

test('ci --provider azure: dedicated pipeline file + activation note (JSON and human), idempotent, byte-exact', async () => {
   const d1 = await seededCiDir('leji-ci-az-');
   const az = path.join(d1, '.azure-pipelines', 'leji.yml');
   const created = await runInProcess(['ci', '--root', d1, '--provider', 'azure', '--json']);
   assert.equal(created.code, 0);
   const j = JSON.parse(created.out);
   assert.equal(j.provider, 'azure');
   assert.equal(j.action, 'created');
   assert.equal(j.created, true);
   assert.equal(j.workflow, '.azure-pipelines/leji.yml');
   assert.match(j.note, /Azure Pipelines does not auto-run/);
   assert.equal(fs.readFileSync(az, 'utf8'), AZURE_PIPELINE, 'pipeline file is byte-exact');
   const again = await runInProcess(['ci', '--root', d1, '--provider', 'azure', '--json']);
   assert.equal(JSON.parse(again.out).action, 'unchanged', 'idempotent');
   // a fresh create prints the activation note in human output
   const d2 = await seededCiDir('leji-ci-az2-');
   const h = await runInProcess(['ci', '--root', d2, '--provider', 'azure']);
   assert.match(h.out, /Wrote .*\.azure-pipelines\/leji\.yml/);
   assert.match(h.out, /Azure Pipelines does not auto-run this file/);
});

test('ci --provider: invalid value and missing value both fail with usage exit 2', async () => {
   const dir = await seededCiDir('leji-ci-bad-');
   const bad = await runInProcess(['ci', '--root', dir, '--provider', 'bogus']);
   assert.equal(bad.code, 2);
   assert.match(bad.err, /unknown provider "bogus"; expected github, gitlab, circleci, or azure/);
   const missing = await runInProcess(['ci', '--root', dir, '--provider']);
   assert.equal(missing.code, 2);
   assert.match(missing.err, /--provider requires a value/);
});

test('ci: refuses to write through a symlink that escapes the root', async () => {
   // GitLab guards before it reads/rewrites, so a symlinked target file pointing
   // outside the root is refused outright (no read, no write).
   {
      const dir = await seededCiDir('leji-ci-sym-gl-');
      fs.symlinkSync('/etc/hosts', path.join(dir, '.gitlab-ci.yml'));
      const r = await runInProcess(['ci', '--root', dir, '--provider', 'gitlab']);
      assert.equal(r.code, 2);
      assert.match(r.err, /refusing to write through a symlink that escapes the target/);
   }
   // Every provider guards before touching the target, so a final-file symlink that
   // escapes the root is refused outright (no read, no write) even when it exists.
   for (const [provider, targetRel] of [
      ['github', '.github/workflows/leji.yml'],
      ['circleci', '.circleci/config.yml'],
      ['azure', '.azure-pipelines/leji.yml'],
   ] as const) {
      const dir = await seededCiDir('leji-ci-sym-target-');
      const target = path.join(dir, targetRel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync('/etc/hosts', target);
      const r = await runInProcess(['ci', '--root', dir, '--provider', provider]);
      assert.equal(r.code, 2, `${provider}: escaping target symlink refused`);
      assert.match(r.err, /refusing to write through a symlink that escapes the target/);
   }
   // A symlinked PARENT directory that escapes the root is likewise caught before
   // any write happens.
   for (const [provider, parentRel] of [
      ['github', '.github/workflows'],
      ['circleci', '.circleci'],
      ['azure', '.azure-pipelines'],
   ] as const) {
      const dir = await seededCiDir('leji-ci-sym-parent-');
      const parent = path.join(dir, parentRel);
      fs.mkdirSync(path.dirname(parent), { recursive: true });
      fs.symlinkSync('/etc', parent);
      const r = await runInProcess(['ci', '--root', dir, '--provider', provider]);
      assert.equal(r.code, 2, `${provider}: escaping parent dir refused`);
      assert.match(r.err, /refusing to write through a symlink that escapes the target/);
   }
});

test('ci: a dangling target symlink is refused, never written through', async () => {
   // Every arm decided presence with `existsSync`, which follows symlinks: a dangling
   // workflow link read as absent and the create landed at the link's destination, a
   // name inside the repository the tool never planned. The verified read refuses the
   // standing entry instead, in the same words an escaping target gets.
   for (const [provider, targetRel] of [
      ['github', '.github/workflows/leji.yml'],
      ['gitlab', '.gitlab-ci.yml'],
      ['circleci', '.circleci/config.yml'],
      ['azure', '.azure-pipelines/leji.yml'],
   ] as const) {
      const dir = await seededCiDir('leji-ci-dangling-');
      const target = path.join(dir, targetRel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync('never-created.yml', target);
      const r = await runInProcess(['ci', '--root', dir, '--provider', provider]);
      assert.equal(r.code, 2, `${provider}: dangling target refused`);
      assert.match(r.err, /refusing to write through a symlink that escapes the target/);
      assert.equal(
         fs.existsSync(path.join(path.dirname(target), 'never-created.yml')),
         false,
         `${provider}: the dangling link's destination is never created`,
      );
      assert.ok(fs.lstatSync(target).isSymbolicLink(), `${provider}: the planted link is left exactly as it was`);
   }
});

test('ci: an unwritable target dir yields a normalized, OS-text-free error', async () => {
   // Root bypasses permission bits, so the write would succeed; skip there.
   if (typeof process.getuid === 'function' && process.getuid() === 0) return;
   const dir = await seededCiDir('leji-ci-unwritable-');
   const wf = path.join(dir, '.github', 'workflows');
   fs.mkdirSync(wf, { recursive: true });
   fs.chmodSync(wf, 0o555);
   try {
      const r = await runInProcess(['ci', '--root', dir, '--provider', 'github']);
      assert.equal(r.code, 2);
      assert.match(r.err, /^leji: cannot write "\.github\/workflows\/leji\.yml": permission denied$/m);
   } finally {
      fs.chmodSync(wf, 0o755); // restore so the temp tree can be cleaned up
   }
});

test('ci: a write failure after the temp file cleans up, leaving no partial artifact', async () => {
   const dir = await seededCiDir('leji-ci-failrename-');
   process.env.LEJI_TEST_FAIL_RENAME = '1';
   try {
      const r = await runInProcess(['ci', '--root', dir, '--provider', 'github']);
      assert.equal(r.code, 2);
      assert.match(r.err, /cannot write "\.github\/workflows\/leji\.yml"/);
      assert.ok(!r.err.includes('permission denied'), 'generic write error, not a permission error');
      assert.equal(fs.existsSync(path.join(dir, '.github', 'workflows', 'leji.yml')), false);
      assert.equal(fs.existsSync(path.join(dir, '.github', 'workflows', 'leji.yml.leji-tmp')), false);
   } finally {
      delete process.env.LEJI_TEST_FAIL_RENAME;
   }
});

test('start: no manifest exits 1; on a layer (non-TTY) it falls back to the boot commands, never hangs', async () => {
   const none = await runInProcess(['start', '--root', path.join(os.tmpdir(), 'leji-none-start-xyz')]);
   assert.equal(none.code, 1);
   assert.match(none.out + none.err, /manifest-missing|no leji\.json/);
   // A real core layer, non-TTY: interactive=false → print the boot commands, exit 0.
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-start-'));
   temps.push(dir);
   await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo']);
   const ok = await withStubHosts(() => runInProcess(['start', '--root', dir]));
   assert.equal(ok.code, 0, ok.out + ok.err);
   assert.match(ok.out, /To enter this context layer/);
});

test('agent: writing the default binding prints the selects-vs-loads guidance (human and JSON); other keys and re-runs do not', async () => {
   const guidance =
      'agents.default selects a role profile; it does not load it. If its instructions must apply before every task, fold them into the boot profile; otherwise keep the profile role-scoped and engage it through the relevant protocol.';
   const seed = async (prefix: string): Promise<string> => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      temps.push(dir);
      await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo']);
      return dir;
   };
   // human output: the guidance follows the success lines, byte-exact
   const dir = await seed('leji-run-agent-');
   const human = await runInProcess(['agent', '--name', 'default', '--root', dir]);
   assert.equal(human.code, 0, human.out + human.err);
   assert.match(human.out, /Bound agent "default"/);
   assert.equal(human.out.split('\n').at(-1), guidance);
   // written-only: a re-run binds nothing and stays terse, in both modes
   const again = await runInProcess(['agent', '--name', 'default', '--root', dir]);
   assert.equal(again.code, 0, again.out + again.err);
   assert.ok(!again.out.includes('selects a role profile'), 'no guidance when nothing was bound');
   const againJson = await runInProcess(['agent', '--name', 'default', '--json', '--root', dir]);
   assert.equal(JSON.parse(againJson.out).note, undefined);
   // JSON mode carries the same sentence in `note` (the CI activation-note pattern)
   const json = await runInProcess(['agent', '--name', 'default', '--json', '--root', await seed('leji-run-agent-j-')]);
   assert.equal(json.code, 0, json.out + json.err);
   assert.equal(JSON.parse(json.out).note, guidance);
   // any other binding stays quiet, in both modes
   const other = await runInProcess(['agent', '--name', 'reviewer', '--root', dir]);
   assert.equal(other.code, 0, other.out + other.err);
   assert.ok(!other.out.includes('selects a role profile'), 'no guidance for a non-default key');
   const otherJson = await runInProcess(['agent', '--name', 'thought-partner', '--json', '--root', dir]);
   assert.equal(otherJson.code, 0, otherJson.out + otherJson.err);
   assert.equal(JSON.parse(otherJson.out).note, undefined);
});

test('init interactive forces domain when both domain and system are declined', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-force-'));
   temps.push(dir);
   // name, description, root, owner name, owner contact, domain n, system n,
   // practice n, governance n, indexed n
   const answers = ['', '', '', 'Jo', '', 'n', 'n', 'n', 'n', 'n'];
   const { execFile } = await import('node:child_process');
   const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'cli.js');
   const result = await new Promise<{ code: number; out: string }>((resolve) => {
      let out = '';
      const child = execFile('node', [cliPath, 'init', '--dir', dir], (error) => {
         resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out });
      });
      child.stdout!.on('data', (c: Buffer) => (out += c.toString()));
      child.stdin!.write(answers.join('\n') + '\n');
      child.stdin!.end();
   });
   assert.equal(result.code, 0);
   const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
   assert.ok(manifest.categories.domain, 'domain was forced in');
   // Gating guard: stdin is a pipe (not a TTY), so the handoff offer must NOT fire
   // even if a real agent binary is on PATH. The static instructions print instead.
   assert.doesNotMatch(result.out, /Hand the scaffold to|Detected coding agents|Starting /);
   assert.match(result.out, /populate from your actual repository/);
});

test('init interactive with a "." context root yields context/ (not ./ reject, not .context/)', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-dotroot-'));
   temps.push(dir);
   // name, description, root ".", owner name, owner contact, domain y, system y,
   // practice n, governance n, indexed n
   const answers = ['', '', '.', 'Jo', '', '', '', 'n', 'n', 'n'];
   const { execFile } = await import('node:child_process');
   const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'cli.js');
   const result = await new Promise<{ code: number; out: string }>((resolve) => {
      let out = '';
      const child = execFile('node', [cliPath, 'init', '--dir', dir], (error) => {
         resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out });
      });
      child.stdout!.on('data', (c: Buffer) => (out += c.toString()));
      child.stdin!.write(answers.join('\n') + '\n');
      child.stdin!.end();
   });
   assert.equal(result.code, 0, 'a "." root is accepted, not rejected as unsafe');
   const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
   assert.equal(manifest.rootPath, '.', 'root is canonical "."');
   assert.equal(manifest.categories.domain.indexes[0], 'context/product.md', 'index dir is context/, not .context/');
   assert.equal(fs.existsSync(path.join(dir, '.context')), false, 'no hidden .context/ directory');
   assert.ok(fs.existsSync(path.join(dir, 'context', 'product.md')), 'the context/ index file exists');

   // The GENERATED TEXT must reference correct repo-root paths, never the hidden
   // forms a raw "docs/"->"." replacement would produce.
   const broken =
      /\.context-index\.json|\.context-changelog\.json|\.agents\/|\.(?:product|engineering|work|governance)\/|\.decisions\/|\.context\/|\.\.leji\//;
   const boot = fs.readFileSync(path.join(dir, 'boot-profile.md'), 'utf8');
   assert.doesNotMatch(boot, broken, 'boot profile has no hidden .agents/ / .decisions/ etc.');
   assert.match(boot, /`agents\//, 'boot profile references agents/');
   assert.match(boot, /`decisions\//, 'boot profile references decisions/');
   const core = fs.readFileSync(path.join(dir, 'agents', 'core.md'), 'utf8');
   assert.doesNotMatch(core, broken, 'core profile has no hidden paths');
   assert.match(core, /\bboot-profile\.md/, 'core profile references boot-profile.md');
   const brief = fs.readFileSync(path.join(dir, '.leji', 'work', 'onboarding-brief.md'), 'utf8');
   assert.doesNotMatch(brief, broken, 'brief has no ..leji/ or .context/');
   assert.match(brief, /\.leji\/work\/onboarding-brief\.md/, 'brief references .leji/work/onboarding-brief.md');
   assert.match(brief, /by default one topic page each in `context\/`/, 'brief places the topic pages in context/');

   const v = await runInProcess(['validate', '--root', dir]);
   assert.equal(v.code, 0, 'the "."-root layer validates clean');
});

test('init/adopt --mode: invalid and missing values fail with usage exit 2; solo plans the starters', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-mode-'));
   temps.push(dir);
   const bad = await runInProcess(['init', '--dir', dir, '--yes', '--mode', 'squad']);
   assert.equal(bad.code, 2);
   assert.match(bad.err, /--mode must be solo or team/);
   const missing = await runInProcess(['init', '--dir', dir, '--yes', '--mode']);
   assert.equal(missing.code, 2);
   assert.match(missing.err, /--mode requires a value/);
   assert.equal(fs.readdirSync(dir).length, 0, 'usage errors write nothing');

   const dry = await runInProcess(['init', '--dir', dir, '--yes', '--mode', 'solo', '--dry-run']);
   assert.equal(dry.code, 0);
   assert.match(dry.out, /create\s+docs\/business\/identity\.md/);
   assert.match(dry.out, /create\s+docs\/work\/writing-style\.md/);
   assert.equal(fs.readdirSync(dir).length, 0, 'dry-run writes nothing');
});

// --- the declaration step (init/adopt) --------------------------------------
// The dependency offer is the one place the CLI can run a program that writes to
// the repository, so every mode is pinned here: what is printed, that nothing runs
// without a terminal and a yes, and what the JSON document carries.

/** A planted dependency root: a manifest and its (empty) lockfiles, nothing else. */
function plantRoot(files: Record<string, string>): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-dep-proc-'));
   temps.push(dir);
   for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
   return dir;
}

const PNPM_ROOT = { 'package.json': '{\n  "name": "demo"\n}\n', 'pnpm-lock.yaml': '' };

test('init --yes prints the declaration block and runs no package manager', async () => {
   const dir = plantRoot(PNPM_ROOT);
   const before = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
   const r = await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo-context']);
   assert.equal(r.code, 0);
   assert.match(r.out, /Detected pnpm \(pnpm-lock\.yaml\)\. To declare the Leji CLI as a dev dependency/);
   assert.match(r.out, /\n {3}pnpm add -D @leji-org\/leji/);
   // --yes is not a terminal consent: nothing ran, so the manifest is untouched and
   // no manager wrote a lockfile or a node_modules tree.
   assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), before);
   assert.equal(fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8'), '');
   assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false);
   // The block lands after the write list and before the handoff text.
   assert.ok(r.out.indexOf('Wrote ') < r.out.indexOf('Detected pnpm'), 'block follows the write list');
});

test('init --yes --json is one document carrying the ecosystem, and no block', async () => {
   const dir = plantRoot(PNPM_ROOT);
   const r = await runInProcess(['init', '--dir', dir, '--yes', '--json', '--name', 'demo-context']);
   assert.equal(r.code, 0);
   const doc = JSON.parse(r.out);
   assert.deepEqual(Object.keys(doc), ['command', 'ok', 'findings', 'summary', 'written', 'ecosystem']);
   assert.equal(doc.command, 'init');
   assert.equal(doc.ok, true);
   assert.ok(doc.written.includes('leji.json'));
   assert.equal(doc.ecosystem.selected.manager, 'pnpm');
   assert.deepEqual(doc.ecosystem.selected.add, ['pnpm', 'add', '-D', '@leji-org/leji']);
   assert.equal(doc.ecosystem.reason, null);
   // Single document: the human block and the handoff prose stay out of it.
   assert.doesNotMatch(r.out, /To declare the Leji CLI/);
   assert.doesNotMatch(r.out, /The scaffold is in place/);
});

test('init --dry-run prints the block after the plan and writes nothing', async () => {
   const dir = plantRoot({ 'pyproject.toml': '[project]\nname = "demo"\nversion = "0.1.0"\n', 'uv.lock': '' });
   const r = await runInProcess(['init', '--dir', dir, '--yes', '--dry-run', '--name', 'demo-context']);
   assert.equal(r.code, 0);
   assert.match(r.out, /No files written \(--dry-run\)/);
   assert.match(r.out, /Detected uv \(uv\.lock\)\./);
   assert.match(r.out, /\n {3}uv add --dev leji/);
   assert.ok(r.out.indexOf('No files written') < r.out.indexOf('Detected uv'), 'block follows the plan render');
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false);
});

test('init --dry-run --json is one document with the ecosystem and no writes', async () => {
   const dir = plantRoot({ 'go.mod': 'module example.com/demo\n\ngo 1.24.0\n' });
   const r = await runInProcess(['init', '--dir', dir, '--yes', '--dry-run', '--json', '--name', 'demo-context']);
   assert.equal(r.code, 0);
   const doc = JSON.parse(r.out);
   assert.equal(doc.dryRun, true);
   assert.deepEqual(doc.written, []);
   assert.equal(doc.ecosystem.selected.manager, 'go');
   assert.deepEqual(doc.ecosystem.selected.add, [
      'go',
      'get',
      '-tool',
      'github.com/leji-org/leji/packages/sdk-go/cmd/leji@latest',
   ]);
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false);
});

test('init on a root with no manifest still prints the per-person install block', async () => {
   const dir = plantRoot({});
   const r = await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo-context']);
   assert.equal(r.code, 0);
   assert.match(r.out, /No package\.json, pyproject\.toml or go\.mod here/);
   assert.match(r.out, /https:\/\/leji\.org\/quickstart\//);
});

test('init on an ambiguous root offers one command per candidate and runs nothing', async () => {
   const dir = plantRoot({ 'package.json': '{}\n', 'package-lock.json': '', 'yarn.lock': '' });
   const r = await runInProcess(['init', '--dir', dir, '--yes', '--name', 'demo-context']);
   assert.equal(r.code, 0);
   assert.match(r.out, /leji will not guess the package manager/);
   assert.match(r.out, /\n {3}npm i -D @leji-org\/leji/);
   assert.match(r.out, /\n {3}yarn add -D @leji-org\/leji/);
});

test('adopt --yes prints the block; adopt --json is one document', async () => {
   const dir = plantRoot({ ...PNPM_ROOT });
   fs.mkdirSync(path.join(dir, 'docs'));
   fs.writeFileSync(path.join(dir, 'docs', 'README.md'), '# Docs\n');
   const r = await runInProcess(['adopt', '--dir', dir, '--yes']);
   assert.equal(r.code, 0);
   assert.match(r.out, /Detected pnpm \(pnpm-lock\.yaml\)\./);

   const dir2 = plantRoot({ ...PNPM_ROOT });
   fs.mkdirSync(path.join(dir2, 'docs'));
   fs.writeFileSync(path.join(dir2, 'docs', 'README.md'), '# Docs\n');
   const j = await runInProcess(['adopt', '--dir', dir2, '--yes', '--json']);
   assert.equal(j.code, 0);
   const doc = JSON.parse(j.out);
   assert.equal(doc.command, 'adopt');
   assert.equal(doc.ecosystem.selected.manager, 'pnpm');
   assert.doesNotMatch(j.out, /To declare the Leji CLI/);
});

// The serving line names the viewer's title, a value from leji.json: text output writes
// its control characters as escapes, on standard output, and on standard error under
// --json, where standard output is still one JSON document.
test('the serving line: a viewer title holding control characters prints them as escapes', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-run-title-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const manifestPath = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   m.viewer = { ...m.viewer, mermaid: false, title: 'Acme\u001b[2J\u007f\u009b' };
   fs.writeFileSync(manifestPath, JSON.stringify(m));
   const { execFile } = await import('node:child_process');
   const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'cli.js');
   const serving = /^Acme\\u001b\[2J\\u007f\\u009b viewer → http:\/\/localhost:\d+\/ {3}\(Ctrl\+C to stop\)$/m;
   for (const json of [false, true]) {
      const flags = json ? ['--json', '--port', '0'] : ['--port', '0'];
      const child = execFile('node', [cliPath, 'viewer', 'serve', ...flags, '--root', dir]);
      let out = '';
      let err = '';
      child.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.stderr!.on('data', (chunk: Buffer) => (err += chunk.toString()));
      const gone = new Promise<void>((resolve) => {
         child.once('close', () => resolve());
         child.once('error', () => resolve());
      });
      const running = (): boolean => child.exitCode === null && child.signalCode === null;
      try {
         // Generous ceiling, as above: the child cold-starts node under full-suite concurrency.
         const end = Date.now() + 60000;
         while (!/viewer → http/.test(json ? err : out) && running() && Date.now() < end) {
            await new Promise((r) => setTimeout(r, 20));
         }
         child.kill('SIGINT');
         await gone;
         assert.match(json ? err : out, serving, `--json ${json}\n${out}\n${err}`);
         assert.doesNotMatch(out + err, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/, `--json ${json}`);
         if (json) assert.equal(JSON.parse(out).command, 'viewer');
      } finally {
         if (running()) child.kill('SIGKILL');
         await gone;
      }
   }
});
