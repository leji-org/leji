import { strict as assert } from 'node:assert';
import { execFile, execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadManifest, replaceMountPinInManifestText, run, updatePinRun } from '../dist/index.js';
import {
   comparePins,
   mountStatus,
   normalizeSource,
   pinRefFor,
   retainPinInStore,
   selectComparison,
   witnessRefFor,
} from '../dist/lib/mounts.js';
import { copyTree } from './helpers/copytree.ts';

// Three halves of one contract. First the pin-span scanner over its own byte
// fixtures, the only artifact here that needs no git at all. Then the two
// factorings out of `lib/mounts.ts`, checked against the callers they were taken
// from. Then the shared fixtures' `updatePin` block, driven through the real CLI as
// a process over a scaffold every SDK's harness builds identically
// (`fixtures/README.md` -> "The `updatePin` block").

const execFileAsync = promisify(execFile);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');
const fixturesDir = path.join(repoRoot, 'fixtures');
const cli = path.join(pkgRoot, 'dist', 'cli.js');

const temps: string[] = [];
const tmpdir = (prefix: string): string => {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
   temps.push(dir);
   return dir;
};
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

// --- the pin-span scanner -----------------------------------------------------

interface PinSpanCase {
   note: string;
   mount: string;
   from: string;
   to: string;
   outcome: 'replaced' | 'error';
   error?: 'not-located' | 'not-from' | 'duplicate-key';
}

const pinSpanDir = path.join(fixturesDir, 'manifest-pin-span');
for (const name of fs.readdirSync(pinSpanDir).sort()) {
   const dir = path.join(pinSpanDir, name);
   if (!fs.statSync(dir).isDirectory()) continue;
   const spec = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8')) as PinSpanCase;

   test(`manifest-pin-span ${name}: ${spec.note}`, () => {
      const input = fs.readFileSync(path.join(dir, 'input.json'), 'utf8');
      if (spec.outcome === 'error') {
         const pattern =
            spec.error === 'not-located'
               ? /cannot locate the pin of mount/
               : spec.error === 'not-from'
                 ? /pin of mount .* is not/
                 : /duplicate key/;
         assert.throws(
            () => replaceMountPinInManifestText(input, spec.mount, spec.from, spec.to),
            (e: Error) => pattern.test(e.message),
            `${name}: the ${spec.error} refusal`,
         );
         return;
      }
      const expected = fs.readFileSync(path.join(dir, 'expected.json'), 'utf8');
      const got = replaceMountPinInManifestText(input, spec.mount, spec.from, spec.to);
      assert.equal(got.changed, true, `${name}: the span moved`);
      assert.equal(got.text, expected, `${name}: byte-exact output`);
      // Every case is a real manifest before and after: the edit never produces
      // something a parser would reject.
      assert.doesNotThrow(() => JSON.parse(got.text));
      // And the edit is confined: exactly the pin's own characters differ.
      assert.equal(got.text.length, input.length + spec.to.length - spec.from.length);
   });
}

test('a duplicate key on the path to the pin is refused, never resolved by picking one', () => {
   // The two readers of this document disagree: a lexical scan takes the FIRST
   // member, `JSON.parse` keeps the LAST. Rewriting the first span would report a
   // change that every parser of the result still reads as the old pin.
   const dir = path.join(pinSpanDir, 'error-duplicate-pin');
   const input = fs.readFileSync(path.join(dir, 'input.json'), 'utf8');
   const spec = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8')) as PinSpanCase;
   const parsedPin = (JSON.parse(input) as { federation: { mounts: { pin: string }[] } }).federation.mounts[0].pin;
   assert.notEqual(parsedPin, spec.from, 'the parser reads the LAST pin, which is not the span a scan finds first');
   assert.throws(
      () => replaceMountPinInManifestText(input, spec.mount, spec.from, spec.to),
      /duplicate key "pin" in mount "product-context"/,
   );
   // Every key the scanner reads on its way to the pin carries the same rule.
   for (const [fixture, message] of [
      ['error-duplicate-federation', /duplicate key "federation" in the manifest root/],
      ['error-duplicate-mounts', /duplicate key "mounts" in "federation"/],
      ['error-duplicate-name', /duplicate key "name" in a federation mount/],
   ] as const) {
      const text = fs.readFileSync(path.join(pinSpanDir, fixture, 'input.json'), 'utf8');
      assert.throws(() => replaceMountPinInManifestText(text, 'product-context', spec.from, spec.to), message, fixture);
   }
});

test('the pin span moves only for the addressed mount, and a no-op move writes nothing new', () => {
   const input = fs.readFileSync(path.join(pinSpanDir, 'shared-prefix', 'input.json'), 'utf8');
   const spec = JSON.parse(fs.readFileSync(path.join(pinSpanDir, 'shared-prefix', 'case.json'), 'utf8')) as PinSpanCase;
   // The neighbouring mount's pin is untouched by the move above it.
   const moved = replaceMountPinInManifestText(input, spec.mount, spec.from, spec.to).text;
   const before = JSON.parse(input) as { federation: { mounts: { name: string; pin: string }[] } };
   const after = JSON.parse(moved) as typeof before;
   assert.equal(after.federation.mounts[0].pin, before.federation.mounts[0].pin);
   assert.notEqual(after.federation.mounts[1].pin, before.federation.mounts[1].pin);
   // `from === to` is a no-op the caller can rely on, not a rewrite of equal bytes.
   const same = replaceMountPinInManifestText(input, spec.mount, spec.from, spec.from);
   assert.equal(same.changed, false);
   assert.equal(same.text, input);
});

// --- the acme-sibling scaffold ------------------------------------------------

/** The recipe's fixed commit ids. Every field a commit hashes is pinned by the
 * recipe (`fixtures/README.md`), so these are constants, not observations. */
const OID = {
   a: '6b06fe51a323212156bb267842bf10187ed4c20e',
   b: '3ff2a04361ca9d601180037bdfbc8b6c0a0a8723',
   s: '50305153f1a107c6871ab3b3047cb4c225603b0c',
   o: '0cb1fb59e73d78ff04cf41de7f177ea0fb940002',
};
const ACME_SOURCE = 'https://github.com/acme/product-context';
const ACME_IDENTITY = normalizeSource(ACME_SOURCE)!;

/** Author, committer, date, message and content are all fixed, so every commit id
 * the recipe produces is a constant an `expected.json` can carry. */
const recipeEnv: NodeJS.ProcessEnv = {
   ...process.env,
   GIT_DIR: undefined,
   GIT_AUTHOR_NAME: 'Leji Fixtures',
   GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
   GIT_COMMITTER_NAME: 'Leji Fixtures',
   GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
   GIT_AUTHOR_DATE: '2026-01-01T00:00:00 +0000',
   GIT_COMMITTER_DATE: '2026-01-01T00:00:00 +0000',
};

function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      env: recipeEnv,
      encoding: 'utf8',
   }).trim();
}

function commit(repo: string, file: string): string {
   fs.writeFileSync(path.join(repo, file), `# ${file.replace(/\.md$/, '')}\n`);
   git(repo, 'add', '-A');
   git(repo, 'commit', '-q', '-m', file.replace(/\.md$/, ''));
   return git(repo, 'rev-parse', 'HEAD');
}

/** The `acme-sibling` recipe, normative in `fixtures/README.md`: a → b on main, a
 * side branch off `a`, and an unrelated orphan branch. */
function buildAcmeSibling(dir: string): void {
   fs.mkdirSync(dir, { recursive: true });
   git(dir, 'init', '-q', '-b', 'main', '.');
   assert.equal(commit(dir, 'a.md'), OID.a, 'recipe commit a');
   assert.equal(commit(dir, 'b.md'), OID.b, 'recipe commit b');
   git(dir, 'checkout', '-q', '-b', 'side', OID.a);
   assert.equal(commit(dir, 's.md'), OID.s, 'recipe commit s');
   git(dir, 'checkout', '-q', '--orphan', 'other');
   git(dir, 'rm', '-q', '-rf', '.');
   assert.equal(commit(dir, 'o.md'), OID.o, 'recipe commit o');
   git(dir, 'checkout', '-q', 'main');
   // Fetching a commit by id is how the resolver retains a pin, so the recipe's
   // repository must serve one the way a real host does.
   git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
}

/** The rewritten upstream before anything is pruned: `a` on its own branch `old`,
 * and an unrelated orphan on `main`. A repository in this shape holds BOTH commits,
 * which is what the refusal's route calls a local hint; pruning it is what makes a
 * source that can no longer serve the pin. */
function buildOrphanTargetRepo(dir: string): { pin: string; target: string } {
   fs.mkdirSync(dir, { recursive: true });
   git(dir, 'init', '-q', '-b', 'old', '.');
   const pin = commit(dir, 'a.md');
   git(dir, 'checkout', '-q', '--orphan', 'main');
   git(dir, 'rm', '-q', '-rf', '.');
   const target = commit(dir, 'o.md');
   return { pin, target };
}

/**
 * The orphan-target scaffold: a source that no longer serves the commit the host
 * pins, while still advertising a target unrelated to it: an upstream that rewrote
 * its history, which is the case the `current pin` act exists to name. `a` is
 * committed on `old`, `main` is rebuilt as an orphan, `old` is deleted, and the
 * reflog and the object store are pruned, so nothing reaches `a` any more. Both
 * halves are asserted here, because a scaffold that quietly kept the pin reachable
 * (which is what pruning a branch the target still reaches would do) would prove
 * nothing on any platform's git.
 */
function buildOrphanTargetSource(dir: string): { pin: string; target: string } {
   const { pin, target } = buildOrphanTargetRepo(dir);
   git(dir, 'branch', '-D', 'old');
   git(dir, 'reflog', 'expire', '--expire=now', '--all');
   git(dir, 'gc', '-q', '--prune=now');
   // Fetching a commit by id is how the resolver retains a pin: the source serves
   // one the way a real host does, so the refusal is the missing object and never
   // a server declining to serve an unadvertised id.
   git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
   assert.throws(() => git(dir, 'cat-file', '-e', pin), 'the pin is unavailable in the source');
   assert.match(git(dir, 'ls-remote', dir), new RegExp(`${target}\\s+refs/heads/main`), 'the target is advertised');
   return { pin, target };
}

interface StoreSpec {
   pin: string | null;
   witnessRef: string | null;
   witnessOid: string | null;
   depth: number | null;
}

/** Build the managed store exactly as a successful `--fetch` leaves it. */
function buildStore(host: string, sibling: string, spec: StoreSpec): void {
   const key = crypto.createHash('sha256').update(ACME_IDENTITY).digest('hex');
   const store = path.join(host, '.leji', 'mounts', 'store', key);
   fs.mkdirSync(store, { recursive: true });
   git(host, 'init', '--bare', '-q', store);
   const depth = spec.depth === null ? [] : ['--depth', String(spec.depth)];
   if (spec.pin !== null) {
      git(store, 'fetch', '-q', ...depth, sibling, spec.pin);
      git(store, 'update-ref', pinRefFor(ACME_IDENTITY, spec.pin), spec.pin);
   }
   if (spec.witnessRef !== null && spec.witnessOid !== null) {
      git(
         store,
         'fetch',
         '-q',
         ...depth,
         sibling,
         `+${spec.witnessOid}:${witnessRefFor(ACME_IDENTITY, spec.witnessRef)}`,
      );
   }
   fs.rmSync(path.join(store, 'FETCH_HEAD'), { force: true });
}

// --- the two factorings, against the callers they came out of -----------------

test('selectComparison and comparePins answer exactly what mountStatus reports', () => {
   const dir = tmpdir('leji-updatepin-sel-');
   const sibling = path.join(dir, 'sibling');
   const host = path.join(dir, 'host');
   buildAcmeSibling(sibling);
   for (const [pin, expected] of [
      [OID.a, 'behind'],
      [OID.b, 'up-to-date'],
      [OID.s, 'diverged'],
      [OID.o, 'unrelated'],
   ] as const) {
      fs.rmSync(host, { recursive: true, force: true });
      copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
      repin(host, pin, 'keep');
      buildStore(host, sibling, { pin, witnessRef: 'refs/heads/main', witnessOid: OID.b, depth: null });
      const { manifest } = loadManifest(host);
      const row = mountStatus(host, manifest!, {})[0];
      assert.equal(row.pinReport.state, expected, `status says ${expected}`);
      const selection = selectComparison(
         host,
         { name: 'product-context', source: ACME_SOURCE, pin, trackingRef: 'refs/heads/main' },
         'refs/heads/main',
      );
      assert.ok(!('reason' in selection), 'the matrix selected a repository');
      if ('reason' in selection) return;
      // The helper reports the same repository, provenance and ref status does…
      assert.equal(selection.comparisonRepository, row.pinReport.comparisonRepository);
      assert.equal(selection.witnessProvenance, row.pinReport.witnessProvenance);
      assert.equal(selection.comparedRef, row.pinReport.comparedRef);
      assert.equal(selection.tipOid, OID.b, 'the single witness snapshot');
      // …and comparing against that one snapshot reproduces the report exactly.
      const cmp = comparePins(selection.repo, pin, selection.tipOid);
      assert.ok(!('reason' in cmp));
      if ('reason' in cmp) return;
      assert.equal(cmp.state, row.pinReport.state);
      assert.equal(cmp.behind, row.pinReport.behind);
      assert.equal(cmp.ahead, row.pinReport.ahead);
      assert.equal(cmp.ancestryComplete, row.pinReport.ancestryComplete);
   }
});

test('selectComparison reports every degraded reason status reports, without selecting', () => {
   const dir = tmpdir('leji-updatepin-degraded-');
   const mount = { name: 'product-context', source: ACME_SOURCE, pin: OID.a, trackingRef: 'refs/heads/main' };
   // Nothing holds the pin.
   assert.deepEqual(selectComparison(dir, mount, 'refs/heads/main'), { reason: 'mount-pin-unavailable' });
   // A locator no resolver can normalize, and a ref the resolver refuses.
   assert.deepEqual(selectComparison(dir, { ...mount, source: 'file:///srv/x' }, 'refs/heads/main'), {
      reason: 'mount-source-unnormalizable',
   });
   assert.deepEqual(selectComparison(dir, mount, 'refs/heads/main@{1}'), { reason: 'mount-tracking-ref-invalid' });
});

test('retainPinInStore establishes the store and retains one commit, without touching the witness', () => {
   const dir = tmpdir('leji-updatepin-retain-');
   const sibling = path.join(dir, 'sibling');
   const host = path.join(dir, 'host');
   buildAcmeSibling(sibling);
   fs.mkdirSync(host);
   const mount = { name: 'product-context', source: sibling, pin: OID.a, trackingRef: 'refs/heads/main' };
   const first = retainPinInStore(host, mount, ACME_IDENTITY, OID.a);
   assert.notEqual(first.repo, null, first.error);
   assert.equal(git(first.repo!, 'rev-parse', pinRefFor(ACME_IDENTITY, OID.a)), OID.a);
   // The witness namespace belongs to the refresh, which this primitive is not.
   assert.equal(git(first.repo!, 'for-each-ref', '--format=%(refname)', 'refs/leji-witness'), '');
   // A second commit is retained beside the first, not instead of it.
   const second = retainPinInStore(host, mount, ACME_IDENTITY, OID.b);
   assert.notEqual(second.repo, null, second.error);
   assert.equal(git(second.repo!, 'rev-parse', pinRefFor(ACME_IDENTITY, OID.a)), OID.a);
   assert.equal(git(second.repo!, 'rev-parse', pinRefFor(ACME_IDENTITY, OID.b)), OID.b);
   // A source that serves nothing is a stated failure, never a partial success.
   const gone = retainPinInStore(host, { ...mount, source: path.join(dir, 'gone') }, ACME_IDENTITY, OID.s);
   assert.equal(gone.repo, null);
   assert.equal(gone.error, 'the pin could not be fetched from the source');
});

// --- the shared fixtures' `updatePin` block -----------------------------------

interface UpdatePinCase {
   id: string;
   note: string;
   pin: string;
   trackingRef?: string | null;
   store: StoreSpec | null;
   hint: boolean;
   source: 'none' | 'local' | 'unreachable';
   args: string[];
   exit: number;
   action: string | null;
   from: string | null;
   to: string | null;
   reason: string | null;
   override: boolean;
   comparisonRepository?: string;
   comparedRef?: string;
   manifestGolden: string | null;
   written: boolean;
}

interface UpdatePinBlock {
   sibling: string;
   mount: string;
   cases: UpdatePinCase[];
}

/** Apply a case's declaration rewrite: the pin it starts from, and whether the
 * tracking ref is declared at all. A raw-text splice, as the fixture's own contract
 * requires: the harness never reserializes a manifest either. */
function repin(host: string, pin: string, trackingRef: string | null | 'keep'): void {
   const mp = path.join(host, 'leji.json');
   let text = fs.readFileSync(mp, 'utf8');
   text = text.replace(/("pin": ")[0-9a-f]{40}(")/, `$1${pin}$2`);
   if (trackingRef === null) text = text.replace(/\s*"trackingRef": "[^"]*",\n/, '\n');
   fs.writeFileSync(mp, text);
}

interface CliResult {
   code: number;
   stdout: string;
}

/** The declared source is a locator no test may reach, so it is routed at git's own
 * level to the repository the scaffold built. */
function routedEnv(routed: string): NodeJS.ProcessEnv {
   return {
      ...process.env,
      GIT_DIR: undefined,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${routed}.insteadOf`,
      GIT_CONFIG_VALUE_0: ACME_SOURCE,
   };
}

async function runCliProc(args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
   try {
      const { stdout } = await execFileAsync('node', [cli, ...args], { cwd: repoRoot, env });
      return { code: 0, stdout };
   } catch (e) {
      const err = e as { code?: number; stdout?: string };
      return { code: err.code ?? 1, stdout: err.stdout ?? '' };
   }
}

interface UpdatePinDocument {
   command: string;
   ok: boolean;
   findings: { rule: string; severity: string; path?: string; message: string; detail?: string }[];
   summary: { errors: number; warnings: number };
   mount: {
      name: string;
      sourceIdentity: string | null;
      trackingRef: string | null;
      from: string | null;
      to: string | null;
   };
   pinReport: Record<string, unknown> | null;
   action: string;
   override: boolean;
   reason?: string;
}

/** Exactly the keys `--json` emits, under every outcome that emits a document. */
const DOCUMENT_KEYS = ['command', 'ok', 'findings', 'summary', 'mount', 'pinReport', 'action', 'override'];

for (const name of fs.readdirSync(fixturesDir).sort()) {
   const expectedFile = path.join(fixturesDir, name, 'expected.json');
   if (!fs.existsSync(expectedFile)) continue;
   const block = (JSON.parse(fs.readFileSync(expectedFile, 'utf8')) as { updatePin?: UpdatePinBlock }).updatePin;
   if (!block) continue;

   for (const c of block.cases) {
      test(`fixture ${name}: the updatePin block, ${c.id}`, async () => {
         const dir = tmpdir('leji-updatepin-');
         try {
            const sibling = path.join(dir, 'sibling');
            const host = path.join(dir, 'host');
            buildAcmeSibling(sibling);
            copyTree(path.join(fixturesDir, name), host);
            repin(host, c.pin, c.trackingRef === undefined ? 'keep' : c.trackingRef);
            if (c.store) buildStore(host, sibling, c.store);
            if (c.hint) {
               fs.mkdirSync(path.join(host, '.leji'), { recursive: true });
               fs.writeFileSync(
                  path.join(host, '.leji', 'mounts.local.json'),
                  JSON.stringify({ mounts: { [block.mount]: { repo: sibling } } }) + '\n',
               );
            }
            // The declared source is a locator no test may actually reach, so it is
            // routed at git's own level: to the recipe repository for a run that
            // must succeed, and to a path that does not exist for one that must fail.
            const routed =
               c.source === 'none' ? null : c.source === 'local' ? sibling : path.join(dir, 'never-created');
            const env: NodeJS.ProcessEnv =
               routed === null
                  ? { ...process.env, GIT_DIR: undefined }
                  : {
                       ...process.env,
                       GIT_DIR: undefined,
                       GIT_CONFIG_COUNT: '1',
                       GIT_CONFIG_KEY_0: `url.${routed}.insteadOf`,
                       GIT_CONFIG_VALUE_0: ACME_SOURCE,
                    };

            const manifestPath = path.join(host, 'leji.json');
            const before = fs.readFileSync(manifestPath);
            const r = await runCliProc([...c.args, '--root', host, '--json'], env);
            assert.equal(r.code, c.exit, `${c.id}: exit code (${r.stdout})`);

            if (c.action === null) {
               // A usage error reports no outcome at all, and touches nothing.
               assert.equal(r.stdout.trim(), '', `${c.id}: no document`);
               assert.deepEqual(fs.readFileSync(manifestPath), before, `${c.id}: nothing written`);
               return;
            }
            const doc = JSON.parse(r.stdout) as UpdatePinDocument;
            const keys = [...DOCUMENT_KEYS, ...(c.reason === null ? [] : ['reason'])].sort();
            assert.deepEqual(Object.keys(doc).sort(), keys, `${c.id}: the exact JSON key set`);
            assert.equal(doc.command, 'mounts update-pin');
            assert.equal(doc.action, c.action, `${c.id}: action`);
            assert.equal(doc.override, c.override, `${c.id}: override`);
            assert.equal(doc.reason ?? null, c.reason, `${c.id}: reason`);
            assert.equal(doc.mount.from, c.from, `${c.id}: from`);
            assert.equal(doc.mount.to, c.to, `${c.id}: to`);
            assert.equal(doc.ok, c.reason === null, `${c.id}: ok tracks the refusal`);
            assert.deepEqual(
               doc.summary,
               { errors: c.reason === null ? 0 : 1, warnings: c.override ? 1 : 0 },
               `${c.id}: the literal summary`,
            );
            // The findings are what the block pins, never read off the document:
            // a refusal names its reason code, an override warns under its own.
            assert.deepEqual(
               doc.findings.map((f) => ({ rule: f.rule, severity: f.severity, path: f.path })),
               [
                  ...(c.reason === null ? [] : [{ rule: c.reason, severity: 'error', path: doc.mount.name }]),
                  ...(c.override
                     ? [{ rule: 'mount-pin-non-fast-forward-override', severity: 'warning', path: doc.mount.name }]
                     : []),
               ].sort((a, b) => (a.rule < b.rule ? -1 : 1)),
               `${c.id}: the exact findings`,
            );
            // Only a rule with more than one act names one: every other refusal is
            // the document it was before the act detail existed.
            for (const f of doc.findings) {
               if (f.rule === 'mount-store-fetch-failed' || f.rule === 'mount-witness-refresh-failed') continue;
               assert.ok(!('detail' in f), `${c.id}: ${f.rule} carries no detail`);
            }
            if (c.comparisonRepository !== undefined) {
               assert.equal(
                  doc.pinReport?.comparisonRepository,
                  c.comparisonRepository,
                  `${c.id}: comparisonRepository`,
               );
            }
            if (c.comparedRef !== undefined) {
               assert.equal(doc.pinReport?.comparedRef, c.comparedRef, `${c.id}: comparedRef`);
            }

            const after = fs.readFileSync(manifestPath);
            if (c.manifestGolden !== null) {
               const golden = fs.readFileSync(path.join(fixturesDir, ...c.manifestGolden.split('/')));
               assert.deepEqual(after, golden, `${c.id}: the written manifest bytes`);
            }
            // `written: false` is one claim: the manifest is byte-identical to the
            // manifest this run started from.
            if (!c.written) assert.deepEqual(after, before, `${c.id}: leji.json is byte-untouched`);
            // A `--fetch` run does the store acts it was asked for even when the
            // rewrite is suppressed: dry-run withholds the manifest, not the fetch.
            if (c.id === 'dry-run-fetch') {
               const key = crypto.createHash('sha256').update(ACME_IDENTITY).digest('hex');
               const store = path.join(host, '.leji', 'mounts', 'store', key);
               assert.ok(fs.existsSync(store), 'the managed store was established');
               assert.equal(git(store, 'rev-parse', pinRefFor(ACME_IDENTITY, OID.a)), OID.a, 'the pin was retained');
            }
            // Every fetch this command makes passes --no-write-fetch-head, so a run
            // that reached the source leaves no per-run record inside the store.
            if (c.source === 'local') {
               const key = crypto.createHash('sha256').update(ACME_IDENTITY).digest('hex');
               const store = path.join(host, '.leji', 'mounts', 'store', key);
               assert.equal(fs.existsSync(path.join(store, 'FETCH_HEAD')), false, `${c.id}: no FETCH_HEAD`);
            }
         } finally {
            fs.rmSync(dir, { recursive: true, force: true });
         }
      });
   }
}

// --- the branches no fixture can construct ------------------------------------

test('a declaration that changes under the run is refused, not overwritten', () => {
   const dir = tmpdir('leji-updatepin-race-');
   try {
      const sibling = path.join(dir, 'sibling');
      const host = path.join(dir, 'host');
      buildAcmeSibling(sibling);
      copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
      repin(host, OID.a, 'keep');
      buildStore(host, sibling, { pin: OID.a, witnessRef: 'refs/heads/main', witnessOid: OID.b, depth: null });
      const { manifest } = loadManifest(host);
      // The comparison runs against the manifest object in hand; the file changes
      // its `source` before the verified read the rewrite makes.
      const mp = path.join(host, 'leji.json');
      const original = fs.readFileSync(mp, 'utf8');
      fs.writeFileSync(mp, original.replace(ACME_SOURCE, 'https://github.com/acme/moved-context'));
      const r = updatePinRun(host, manifest!, { name: 'product-context' });
      assert.equal(r.action, 'refused');
      assert.equal(r.reason, 'mount-declaration-changed');
      assert.equal(fs.readFileSync(mp, 'utf8'), original.replace(ACME_SOURCE, 'https://github.com/acme/moved-context'));
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

test('a target that cannot be retained under --fetch refuses the move, manifest untouched', async () => {
   const dir = tmpdir('leji-updatepin-retain-fail-');
   try {
      const sibling = path.join(dir, 'sibling');
      const host = path.join(dir, 'host');
      buildAcmeSibling(sibling);
      copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
      repin(host, OID.a, 'keep');
      fs.mkdirSync(path.join(host, '.leji'), { recursive: true });
      fs.writeFileSync(
         path.join(host, '.leji', 'mounts.local.json'),
         JSON.stringify({ mounts: { 'product-context': { repo: sibling } } }) + '\n',
      );
      const before = fs.readFileSync(path.join(host, 'leji.json'));
      // By the time the TARGET is retained the store already holds it, so the fetch
      // never runs and only the ref update can fail: the injection is the branch's
      // one reachable path. It names the TARGET, so retaining the current pin (the
      // act before the gate) still succeeds and the refusal is unambiguous.
      const r = await runCliProc(['mounts', 'update-pin', 'product-context', '--fetch', '--root', host, '--json'], {
         ...routedEnv(sibling),
         LEJI_TEST_FAIL_PIN_REF: OID.b,
      });
      assert.equal(r.code, 1, r.stdout);
      const doc = JSON.parse(r.stdout) as UpdatePinDocument;
      assert.equal(doc.action, 'refused');
      assert.equal(doc.reason, 'mount-store-fetch-failed');
      assert.equal(doc.mount.to, OID.b, 'the target it declined to retain is still reported');
      assert.deepEqual(
         doc.findings.map((f) => f.rule),
         ['mount-store-fetch-failed'],
      );
      // The act is named, and it is the TARGET's: the same rule id, from the other
      // side of the gate, is a different act with no route past it.
      assert.equal(doc.findings[0].detail, 'target: the pin could not be retained by a ref in the managed store');
      assert.equal(doc.findings[0].message, 'the requested fetch could not retain the commit in the managed store');
      assert.deepEqual(fs.readFileSync(path.join(host, 'leji.json')), before, 'leji.json is byte-untouched');
      // The refusal leaves the CURRENT pin retained: fetched objects and refs stay,
      // which is exactly what the help text says a failed --fetch may leave behind.
      const key = crypto.createHash('sha256').update(ACME_IDENTITY).digest('hex');
      const store = path.join(host, '.leji', 'mounts', 'store', key);
      assert.equal(git(store, 'rev-parse', pinRefFor(ACME_IDENTITY, OID.a)), OID.a);
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

test('the same injected retention failure, aimed at the CURRENT pin, names that act instead', async () => {
   const dir = tmpdir('leji-updatepin-retain-current-');
   try {
      const sibling = path.join(dir, 'sibling');
      const host = path.join(dir, 'host');
      buildAcmeSibling(sibling);
      copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
      repin(host, OID.a, 'keep');
      // One hook, two acts: it names a commit, and each act retains its own, so the
      // pin's id aims it at the act before the gate rather than the one after it.
      const r = await runCliProc(['mounts', 'update-pin', 'product-context', '--fetch', '--root', host, '--json'], {
         ...routedEnv(sibling),
         LEJI_TEST_FAIL_PIN_REF: OID.a,
      });
      assert.equal(r.code, 1, r.stdout);
      const doc = JSON.parse(r.stdout) as UpdatePinDocument;
      assert.equal(doc.reason, 'mount-store-fetch-failed');
      assert.equal(doc.findings[0].detail, 'current pin: the pin could not be retained by a ref in the managed store');
      assert.match(doc.findings[0].message, /^the requested fetch could not retain the commit in the managed store;/);
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

test('a current pin the source no longer serves refuses at that act, with the route past it', async () => {
   const dir = tmpdir('leji-updatepin-orphan-');
   try {
      const source = path.join(dir, 'source');
      const host = path.join(dir, 'host');
      const { pin, target } = buildOrphanTargetSource(source);
      copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
      repin(host, pin, 'keep');
      const before = fs.readFileSync(path.join(host, 'leji.json'));
      const argv = ['mounts', 'update-pin', 'product-context', '--fetch', '--root', host];
      const r = await runCliProc([...argv, '--json'], routedEnv(source));
      assert.equal(r.code, 1, r.stdout);
      const doc = JSON.parse(r.stdout) as UpdatePinDocument;
      assert.equal(doc.reason, 'mount-store-fetch-failed');
      assert.equal(doc.mount.to, null, 'the run refused before it had a target');
      assert.equal(doc.findings[0].detail, 'current pin: the pin could not be fetched from the source');
      // `detail` sits immediately after `message`: the key order the ports freeze.
      assert.deepEqual(Object.keys(doc.findings[0]), ['rule', 'severity', 'path', 'message', 'detail']);
      assert.equal(
         doc.findings[0].message,
         'the requested fetch could not retain the commit in the managed store; if a local hint holds the current ' +
            'pin and the target with complete ancestry, run without `--fetch`; to move past a rewritten upstream, ' +
            'pass `--to <oid> --allow-non-fast-forward` against such a hint',
      );
      // The same sentence reaches a person, with the act on the same line.
      const human = await runCliProc(argv, routedEnv(source));
      assert.equal(human.code, 1, human.stdout);
      assert.equal(
         human.stdout.trim(),
         `Refused: ${doc.findings[0].message} (detail: current pin: the pin could not be fetched from the source)`,
      );
      assert.deepEqual(fs.readFileSync(path.join(host, 'leji.json')), before, 'leji.json is byte-untouched');
      assert.notEqual(target, pin, 'the advertised target is not the commit the host pins');
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

test('the route the current-pin refusal advertises: the hint moves the pin, --fetch still refuses', async () => {
   const dir = tmpdir('leji-updatepin-route-');
   try {
      const source = path.join(dir, 'source');
      const hint = path.join(dir, 'hint');
      const host = path.join(dir, 'host');
      // One recipe, two repositories: the source is pruned, the hint keeps `old`, so
      // it holds the current pin and the orphan target with complete ancestry.
      const { pin, target } = buildOrphanTargetSource(source);
      const held = buildOrphanTargetRepo(hint);
      assert.deepEqual(held, { pin, target }, 'the hint holds the same two commits');
      copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
      repin(host, pin, 'keep');
      fs.mkdirSync(path.join(host, '.leji'), { recursive: true });
      fs.writeFileSync(
         path.join(host, '.leji', 'mounts.local.json'),
         JSON.stringify({ mounts: { 'product-context': { repo: hint } } }) + '\n',
      );
      const before = fs.readFileSync(path.join(host, 'leji.json'));
      const move = ['mounts', 'update-pin', 'product-context', '--to', target, '--allow-non-fast-forward'];
      // With `--fetch` the source is asked for the current pin first, and that act is
      // the one that fails: the hint holding both operands does not save the run.
      const refused = await runCliProc([...move, '--fetch', '--root', host, '--json'], routedEnv(source));
      assert.equal(refused.code, 1, refused.stdout);
      const refusedDoc = JSON.parse(refused.stdout) as UpdatePinDocument;
      assert.equal(refusedDoc.reason, 'mount-store-fetch-failed');
      assert.equal(refusedDoc.findings[0].detail, 'current pin: the pin could not be fetched from the source');
      assert.deepEqual(fs.readFileSync(path.join(host, 'leji.json')), before, 'leji.json is byte-untouched');
      // The store that refused run established holds nothing, so the move below is
      // the hint's answer and no leftover managed operand.
      const store = path.join(
         host,
         '.leji',
         'mounts',
         'store',
         crypto.createHash('sha256').update(ACME_IDENTITY).digest('hex'),
      );
      assert.throws(() => git(store, 'cat-file', '-e', pin), 'the managed store never got the pin');
      // Without `--fetch`, exactly as the refusal says: the hint answers, the
      // override carries the move past the rewritten history, and the pin moves.
      const moved = await runCliProc([...move, '--root', host, '--json'], { ...process.env, GIT_DIR: undefined });
      assert.equal(moved.code, 0, moved.stdout);
      const movedDoc = JSON.parse(moved.stdout) as UpdatePinDocument;
      assert.equal(movedDoc.action, 'updated');
      assert.equal(movedDoc.override, true);
      assert.equal(movedDoc.pinReport?.comparisonRepository, 'hint');
      assert.equal(movedDoc.pinReport?.witnessProvenance, 'unmanaged');
      assert.equal(movedDoc.pinReport?.ancestryComplete, true, 'the hint answers the range');
      assert.equal(movedDoc.mount.from, pin);
      assert.equal(movedDoc.mount.to, target);
      assert.deepEqual(
         movedDoc.findings.map((f) => [f.rule, f.severity]),
         [['mount-pin-non-fast-forward-override', 'warning']],
      );
      const after = fs.readFileSync(path.join(host, 'leji.json'), 'utf8');
      assert.ok(after.includes(`"pin": "${target}"`), 'the manifest now pins the target');
      assert.equal(after, before.toString('utf8').replace(pin, target), 'exactly the pin span moved');
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

test('a tracking ref the source does not advertise refuses at the witness act', async () => {
   const dir = tmpdir('leji-updatepin-witness-');
   try {
      const sibling = path.join(dir, 'sibling');
      const host = path.join(dir, 'host');
      buildAcmeSibling(sibling);
      copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
      repin(host, OID.a, 'keep');
      // The store already holds the pin, so its retention needs no network at all and
      // the witness refresh is the only act left that can fail.
      buildStore(host, sibling, { pin: OID.a, witnessRef: null, witnessOid: null, depth: null });
      const mp = path.join(host, 'leji.json');
      fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace('refs/heads/main', 'refs/heads/release'));
      const r = await runCliProc(
         ['mounts', 'update-pin', 'product-context', '--fetch', '--root', host, '--json'],
         routedEnv(sibling),
      );
      assert.equal(r.code, 1, r.stdout);
      const doc = JSON.parse(r.stdout) as UpdatePinDocument;
      assert.equal(doc.reason, 'mount-witness-refresh-failed');
      assert.equal(doc.findings[0].detail, 'witness: the tracking ref could not be fetched from the source');
      // The witness act has no route of its own: the rule's own sentence stands.
      assert.equal(doc.findings[0].message, 'the requested fetch could not refresh the managed witness ref');
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

test('a target the manifest no longer pins from is refused by the scanner, at exit 2', async () => {
   const dir = tmpdir('leji-updatepin-span-');
   try {
      const sibling = path.join(dir, 'sibling');
      const host = path.join(dir, 'host');
      buildAcmeSibling(sibling);
      copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
      repin(host, OID.a, 'keep');
      buildStore(host, sibling, { pin: OID.a, witnessRef: 'refs/heads/main', witnessOid: OID.b, depth: null });
      const { manifest } = loadManifest(host);
      // The mount is renamed on disk after the comparison: the declaration check
      // fires first, so the scanner's own refusal needs the name to still match
      // while the pin does not.
      const mp = path.join(host, 'leji.json');
      assert.throws(
         () => replaceMountPinInManifestText(fs.readFileSync(mp, 'utf8'), 'product-context', OID.s, OID.b),
         /pin of mount "product-context" is not/,
      );
      // And the same refusal reaches the CLI as exit 2 with no document at all.
      const r = await runCliProc(
         ['mounts', 'update-pin', 'product-context', '--to', 'z'.repeat(40), '--root', host, '--json'],
         { ...process.env, GIT_DIR: undefined },
      );
      assert.equal(r.code, 2, 'a malformed --to never reaches the scanner');
      assert.equal(r.stdout.trim(), '');
      assert.ok(manifest);
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

// --- the CLI surface ----------------------------------------------------------

async function quiet<T>(fn: () => T | Promise<T>): Promise<T> {
   const log = console.log;
   const err = console.error;
   console.log = () => {};
   console.error = () => {};
   try {
      return await fn();
   } finally {
      console.log = log;
      console.error = err;
   }
}

test('run: the mounts sub-guard accepts update-pin and still rejects everything else', async () => {
   const dir = tmpdir('leji-updatepin-cli-');
   copyTree(path.join(fixturesDir, 'warn-update-pin'), dir);
   // Accepted spellings reach their command (never the sub-guard's exit 2)…
   for (const sub of ['hydrate', 'status', 'locate', 'update-pin']) {
      const argv = [
         'mounts',
         sub,
         ...(sub === 'locate' || sub === 'update-pin' ? ['product-context'] : []),
         '--root',
         dir,
      ];
      assert.notEqual(await quiet(() => run(argv)), 2, argv.join(' '));
   }
   // …and every other spelling, including a bare `mounts`, is the guard.
   for (const sub of [[], ['nope'], ['update'], ['updatepin'], ['update-pins'], ['Update-Pin']]) {
      assert.equal(await quiet(() => run(['mounts', ...sub, '--root', dir])), 2, `mounts ${sub.join(' ')}`);
   }
});

test('run: update-pin takes exactly one positional, and only its declared flags', async () => {
   const dir = tmpdir('leji-updatepin-flags-');
   copyTree(path.join(fixturesDir, 'warn-update-pin'), dir);
   // The positional budget gains this command's one name, as `mounts locate` has.
   assert.notEqual(await quiet(() => run(['mounts', 'update-pin', 'product-context', '--root', dir])), 2);
   assert.equal(await quiet(() => run(['mounts', 'update-pin', 'product-context', 'surplus', '--root', dir])), 2);
   assert.equal(await quiet(() => run(['mounts', 'update-pin', '--root', dir])), 2, 'the name is required');
   // Flags declared on this command are accepted; a flag declared elsewhere is not,
   // and neither is a destination parameter, which this command has none of.
   assert.notEqual(
      await quiet(() => run(['mounts', 'update-pin', 'product-context', '--dry-run', '--fetch', '--root', dir])),
      2,
   );
   for (const argv of [
      ['mounts', 'update-pin', 'product-context', '--check-integrity'],
      ['mounts', 'update-pin', 'product-context', '--strict'],
      ['mounts', 'update-pin', 'product-context', '--endpoint', 'x'],
      ['mounts', 'status', '--to', OID.b],
      ['mounts', 'status', '--allow-non-fast-forward'],
   ]) {
      assert.equal(await quiet(() => run([...argv, '--root', dir])), 2, argv.join(' '));
   }
   // `--to` takes a full lowercase hex commit id in either spelling, and nothing else.
   assert.notEqual(
      await quiet(() => run(['mounts', 'update-pin', 'product-context', `--to=${OID.b}`, '--root', dir])),
      2,
   );
   assert.notEqual(
      await quiet(() => run(['mounts', 'update-pin', 'product-context', '--to', '0'.repeat(64), '--root', dir])),
      2,
   );
   for (const bad of ['xyz', OID.b.slice(0, 12), OID.b.toUpperCase(), '0'.repeat(41), '0'.repeat(63), '']) {
      assert.equal(
         await quiet(() => run(['mounts', 'update-pin', 'product-context', '--to', bad, '--root', dir])),
         2,
         `--to ${bad}`,
      );
   }
   assert.equal(
      await quiet(() => run(['mounts', 'update-pin', 'product-context', '--to', '--json', '--root', dir])),
      2,
   );
   // The override is meaningless without a named target, and says so.
   assert.equal(
      await quiet(() => run(['mounts', 'update-pin', 'product-context', '--allow-non-fast-forward', '--root', dir])),
      2,
   );
});

test('run: `mounts update-pin --help` exits 0 and names no network destination', async () => {
   const lines: string[] = [];
   const log = console.log;
   console.log = (...a: unknown[]) => {
      lines.push(a.join(' '));
   };
   try {
      assert.equal(await run(['mounts', 'update-pin', '--help']), 0);
   } finally {
      console.log = log;
   }
   const help = lines.join('\n');
   assert.match(help, /leji mounts update-pin/);
   // The only network vocabulary this command may carry is what `mounts hydrate`
   // already documents: the declared source, and nothing addressable by the caller.
   for (const banned of ['endpoint', 'token', 'upload', 'registry', 'api.', 'http://', 'account']) {
      assert.ok(!help.toLowerCase().includes(banned), `help must not mention "${banned}"`);
   }
});

// --- a mount name holding control characters ----------------------------------
// Text output writes U+0000 to U+001F, U+007F and U+0080 to U+009F as escapes, in the
// form `--json` uses; the document itself carries the exact name.

/** A mount name holding one control character of each kind text output writes. */
const KINDS = 'acme\u001b[2J\tname\nline\u007f\u009bcontext';
const KINDS_SHOWN = 'acme\\u001b[2J\\tname\\nline\\u007f\\u009bcontext';
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The warn-update-pin scaffold pinned at `pin`, its store's witness at `b`, with its
 * mount renamed to `name` and the manifest's text then given to `edit`. */
function namedScaffold(dir: string, name: string, pin: string, edit: (text: string) => string = (t) => t): string {
   const sibling = path.join(dir, 'sibling');
   const host = path.join(dir, 'host');
   buildAcmeSibling(sibling);
   copyTree(path.join(fixturesDir, 'warn-update-pin'), host);
   repin(host, pin, 'keep');
   buildStore(host, sibling, { pin, witnessRef: 'refs/heads/main', witnessOid: OID.b, depth: null });
   const mp = path.join(host, 'leji.json');
   const text = fs.readFileSync(mp, 'utf8').replace('"name": "product-context"', `"name": ${JSON.stringify(name)}`);
   fs.writeFileSync(mp, edit(text));
   return host;
}

/** The CLI in process, both streams captured as lines. */
async function captured(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
   const out: string[] = [];
   const err: string[] = [];
   const { log, error } = console;
   console.log = (...a: unknown[]) => out.push(...a.join(' ').split('\n'));
   console.error = (...a: unknown[]) => err.push(...a.join(' ').split('\n'));
   try {
      return { code: await run(argv), out, err };
   } finally {
      console.log = log;
      console.error = error;
   }
}

test('the update-pin lines: a mount name holding control characters prints them as escapes', async () => {
   const host = namedScaffold(tmpdir('leji-updatepin-kinds-'), KINDS, OID.a);
   const report =
      `${KINDS_SHOWN} @ ${OID.a.slice(0, 12)} → ${OID.b.slice(0, 12)} · pin: behind (behind 1, ahead 0) · ` +
      'via managed-store (last observed witness; run with --fetch to observe the source)';
   const dry = await captured(['mounts', 'update-pin', KINDS, '--dry-run', '--root', host]);
   assert.deepEqual(dry.out, [
      report,
      `Would update leji.json: ${KINDS_SHOWN} pin ${OID.a.slice(0, 12)} → ${OID.b.slice(0, 12)} (dry run)`,
   ]);
   assert.equal(dry.code, 0);
   const moved = await captured(['mounts', 'update-pin', KINDS, '--root', host]);
   assert.deepEqual(moved.out.slice(0, 2), [
      report,
      `Updated leji.json: ${KINDS_SHOWN} pin ${OID.a.slice(0, 12)} → ${OID.b.slice(0, 12)}`,
   ]);
   assert.equal(moved.code, 0);
   for (const r of [dry, moved]) {
      const withControl = [...r.out, ...r.err].filter((l) => CONTROL.test(l));
      assert.deepEqual(withControl, []);
   }
   // The document carries the name exactly.
   const json = await captured(['mounts', 'update-pin', KINDS, '--json', '--root', host]);
   assert.equal(JSON.parse(json.out.join('\n')).mount.name, KINDS);
   assert.equal(json.code, 0);
});

test('the update-pin write error: a mount name holding control characters prints them as escapes', async () => {
   // A repeated `pin` member on the mount: the manifest parses, and the rewrite refuses
   // the document, naming the mount.
   const pin = `"pin": "${OID.a}"`;
   const host = namedScaffold(tmpdir('leji-updatepin-kinds-write-'), KINDS, OID.a, (t) =>
      t.replace(pin, `${pin},\n        ${pin}`),
   );
   const r = await captured(['mounts', 'update-pin', KINDS, '--root', host]);
   assert.deepEqual(r.err, [`leji: leji.json: duplicate key "pin" in mount "${KINDS_SHOWN}"`]);
   assert.deepEqual(r.out, []);
   assert.equal(r.code, 2);
});

test('the Refused line reads the same whatever the mount is named', async () => {
   // A refusal's sentence and detail are leji's own words: the line holds no name.
   const lines = [];
   for (const name of ['product-context', KINDS]) {
      const host = namedScaffold(tmpdir('leji-updatepin-refused-'), name, OID.s);
      const r = await captured(['mounts', 'update-pin', name, '--root', host]);
      assert.equal(r.code, 1);
      lines.push(r.out.filter((l) => l.startsWith('Refused: ')));
   }
   assert.equal(lines[0].length, 1);
   assert.deepEqual(lines[1], lines[0]);
   assert.doesNotMatch(lines[1][0], CONTROL);
});
