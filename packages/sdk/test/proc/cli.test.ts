import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { run } from '../../dist/index.js';
import { parseFrontmatter } from '../../dist/lib/frontmatter.js';
import { displayVersion } from '../../dist/lib/schemas.js';
import { copyTree } from '../helpers/copytree.ts';

const execFileAsync = promisify(execFile);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');
const cli = path.join(pkgRoot, 'dist', 'cli.js');
const exampleDir = path.join(repoRoot, 'examples', 'monorepo');

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

interface CliResult {
   code: number;
   stdout: string;
   stderr: string;
}

// Subprocess runner: reserved for the few smoke tests that must exercise the real
// bin (process exit-code wiring, stdin-driven prompts).
async function runCliProc(args: string[], opts: { input?: string; cwd?: string } = {}): Promise<CliResult> {
   return new Promise((resolve) => {
      const child = execFile('node', [cli, ...args], { cwd: opts.cwd ?? repoRoot }, (error, stdout, stderr) => {
         resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
      });
      if (opts.input !== undefined) {
         child.stdin!.write(opts.input);
         child.stdin!.end();
      }
   });
}

// In-process runner: same result shape, but calls run() directly and captures
// console output, with no node cold-start (so it does not contend under the
// concurrent suite). cli.js sets the exit code from `run(argv)`, so the exit code
// and console output match the bin for every command that needs neither a real
// process exit nor stdin.
async function runCli(args: string[]): Promise<CliResult> {
   const outLines: string[] = [];
   const errLines: string[] = [];
   const origLog = console.log;
   const origError = console.error;
   console.log = (...a: unknown[]) => {
      outLines.push(a.join(' '));
   };
   console.error = (...a: unknown[]) => {
      errLines.push(a.join(' '));
   };
   try {
      const code = await run(args);
      return { code, stdout: outLines.join('\n'), stderr: errLines.join('\n') };
   } finally {
      console.log = origLog;
      console.error = origError;
   }
}

test('cli --version prints the SDK version', async () => {
   const result = await runCliProc(['--version']);
   assert.equal(result.code, 0);
   assert.equal(result.stdout.trim(), displayVersion());
});

test('cli with no command shows usage and exits 2', async () => {
   const result = await runCliProc([]);
   assert.equal(result.code, 2);
   assert.match(result.stdout, /Usage: leji/);
});

test('cli help exits 0', async () => {
   const result = await runCli(['help']);
   assert.equal(result.code, 0);
});

test('cli unknown command exits 2', async () => {
   const result = await runCli(['frobnicate']);
   assert.equal(result.code, 2);
   assert.match(result.stderr, /unknown command/);
});

test('cli unknown flag exits 2', async () => {
   const result = await runCli(['validate', '--frobnicate']);
   assert.equal(result.code, 2);
   assert.match(result.stderr, /unknown option/);
});

test('cli validate --json emits the stable findings shape', async () => {
   const result = await runCli([
      'validate',
      '--root',
      path.join(repoRoot, 'fixtures', 'invalid-bad-decision'),
      '--json',
   ]);
   assert.equal(result.code, 1);
   const payload = JSON.parse(result.stdout);
   assert.equal(payload.command, 'validate');
   assert.equal(payload.ok, false);
   assert.equal(payload.summary.errors, 2);
   for (const f of payload.findings) {
      assert.ok(f.rule && f.severity && f.message, 'finding carries rule/severity/message');
   }
});

test('cli validate flags a non-git layer with git-required', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-git-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const result = await runCli(['validate', '--root', dir, '--json']);
   const payload = JSON.parse(result.stdout);
   assert.ok(
      payload.findings.some((f: { rule: string }) => f.rule === 'git-required'),
      'git-required finding present for a non-git working copy',
   );
});

test('cli index --check --json reports staleness', async () => {
   const result = await runCli([
      'index',
      '--check',
      '--root',
      path.join(repoRoot, 'fixtures', 'invalid-stale-index'),
      '--json',
   ]);
   assert.equal(result.code, 1);
   assert.equal(JSON.parse(result.stdout).stale, true);
});

test('cli changelog without subcommand exits 2', async () => {
   const result = await runCli(['changelog']);
   assert.equal(result.code, 2);
});

test('cli changelog check --strict makes unverifiable an error', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const lax = await runCli(['changelog', 'check', '--root', dir]);
   assert.equal(lax.code, 0);
   assert.match(lax.stdout, /changelog-unverifiable/);
   const strict = await runCli(['changelog', 'check', '--root', dir, '--strict']);
   assert.equal(strict.code, 1);
});

test('cli freshness --json carries expired and upcoming lists', async (t) => {
   // The example declares a fixed review date, so the clock is pinned to a day well before it.
   t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-01T00:00:00Z') });
   const result = await runCli(['freshness', '--root', exampleDir, '--json']);
   assert.equal(result.code, 0);
   const payload = JSON.parse(result.stdout);
   assert.equal(payload.declared, 1);
   assert.deepEqual(payload.expired, []);
   assert.deepEqual(payload.upcoming, []);
});

test('cli conformance --json carries the checklist items', async () => {
   const result = await runCli(['conformance', '--root', exampleDir, '--json']);
   assert.equal(result.code, 0);
   const payload = JSON.parse(result.stdout);
   assert.equal(payload.claimedLevel, 'indexed');
   assert.equal(payload.verifiedLevel, 'indexed');
   const ids = payload.items.map((i: { id: string }) => i.id);
   for (const id of [
      'manifest-valid',
      'boot-profile',
      'categories',
      'owner',
      'vendor-redirects',
      'index-current',
      'changelog',
      'review-gate',
      'agent-profiles',
      'ci-validates',
      'freshness-declared',
      'consumed-externally',
      'stale-pin-reporting',
      'sibling-mounts',
   ]) {
      assert.ok(ids.includes(id), `checklist item ${id} present`);
   }
});

test('cli init interactive prompts drive the bootstrap', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-init-'));
   temps.push(dir);
   // name, description, root, owner name, owner contact,
   // domain? system? practice? governance?, indexed?
   const answers = ['acme-context', 'Acme layer.', 'context/', 'Jo', 'jo@acme.example', 'y', 'n', 'n', 'n', 'y'];
   const result = await runCliProc(['init', '--dir', dir], { input: answers.join('\n') + '\n' });
   assert.equal(result.code, 0, result.stderr);
   const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
   assert.equal(manifest.name, 'acme-context');
   assert.equal(manifest.rootPath, 'context/');
   assert.equal(manifest.conformance.claimedLevel, 'indexed');
   assert.deepEqual(manifest.categories, {
      domain: { indexes: ['context/context/product.md'] },
      decisions: { indexes: ['context/context/decisions.md'] },
   });
   assert.ok(fs.existsSync(path.join(dir, 'context', 'context-index.json')));
   const validate = await runCli(['validate', '--root', dir]);
   assert.equal(validate.code, 0, validate.stdout);
});

// --- --level as the default answer to the level question ---

/** A piped `leji init --name pin` with `flags`: nine empty answers, then `last` for the
 * level question. Returns the new directory and the run's output. */
async function initLevel(flags: string[], last: string): Promise<{ dir: string; result: CliResult }> {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-level-'));
   temps.push(dir);
   const input = '\n'.repeat(9) + last + '\n';
   const result = await runCliProc(['init', '--dir', dir, '--name', 'pin', ...flags], { input });
   assert.equal(result.code, 0, result.stderr);
   return { dir, result };
}

function claimedLevel(dir: string): string {
   return JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8')).conformance.claimedLevel;
}

/** The ten questions a piped run shows, in order, the level question ending in `marker`.
 * The owner's two defaults come from the machine's git configuration, so they match any text. */
function tenQuestions(marker: string): RegExp {
   const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
   return new RegExp(
      '^' +
         esc('Layer name (pin): One-line description (Shared context layer for this repository.): ') +
         esc('Context root (docs/): Primary owner (name) (') +
         '[^\\n]*?' +
         esc('): Primary owner (contact)') +
         '(?: \\([^\\n]*?\\))?' +
         esc(': Map domain (business language, product semantics)? [Y/n]: ') +
         esc('Map system (architecture, invariants)? [Y/n]: Map practice (conventions, proven patterns)? [Y/n]: ') +
         esc('Map governance (agent guardrails, operating rules)? [Y/n]: ') +
         esc(`Claim the indexed level (adds the machine changelog)? [${marker}]: `),
   );
}

test('init --level indexed makes indexed the default answer to the level question', async () => {
   const { dir, result } = await initLevel(['--level', 'indexed'], '');
   assert.equal(claimedLevel(dir), 'indexed');
   assert.ok(fs.existsSync(path.join(dir, 'docs', 'context-changelog.json')), 'the machine changelog is written');
   assert.match(result.stdout, tenQuestions('Y/n'));
});

test('init --level indexed: an answer of n at the level question claims core', async () => {
   const { dir } = await initLevel(['--level', 'indexed'], 'n');
   assert.equal(claimedLevel(dir), 'core');
});

test('init --level core keeps no as the default answer to the level question', async () => {
   const { dir, result } = await initLevel(['--level', 'core'], '');
   assert.equal(claimedLevel(dir), 'core');
   assert.match(result.stdout, tenQuestions('y/N'));
});

// --- the context root given at the prompt, as the core profile lists it ---

/** `leji init` in a new directory, the context root answered at the prompt: domain and
 * system mapped, practice not, governance as asked, the core level. */
async function initWithRoot(root: string, governance: boolean): Promise<string> {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-root-'));
   temps.push(dir);
   const answers = ['demo-context', 'A demo layer.', root, 'Jo', 'jo@acme.example', 'y', 'y', 'n'];
   answers.push(governance ? 'y' : 'n', 'n');
   const result = await runCliProc(['init', '--dir', dir], { input: answers.join('\n') + '\n' });
   assert.equal(result.code, 0, result.stderr);
   return dir;
}

/** The core profile's `requiredRead` block, as written. */
function coreReads(dir: string, root: string): string {
   const block = /^requiredRead:\n((?: {2}- .*\n)*)/m.exec(
      fs.readFileSync(path.join(dir, root, 'agents', 'core.md'), 'utf8'),
   );
   assert.ok(block, 'the core profile has a requiredRead block');
   return block[1];
}

/** The page and the folder of each category in team mode. */
const TOPICS: Record<string, [page: string, folder: string]> = {
   domain: ['product', 'product'],
   system: ['engineering', 'engineering'],
   practice: ['work', 'work'],
   governance: ['guardrails', 'governance'],
   decisions: ['decisions', 'decisions'],
};

/** Each topic page names its directory plain: the index grammar has no quoted form. */
function assertPlainIndexLines(dir: string, root: string): void {
   const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
   for (const [category, { indexes }] of Object.entries(manifest.categories as Record<string, { indexes: string[] }>)) {
      const [page, folder] = TOPICS[category];
      assert.deepEqual(indexes, [`${root}/context/${page}.md`]);
      const text = fs.readFileSync(path.join(dir, indexes[0]), 'utf8');
      assert.ok(text.split('\n').includes(`- path: ${root}/${folder}/`), text);
   }
}

test('init: a context root YAML cannot carry plain is written double-quoted in the core profile, and the layer validates', async () => {
   // Written plain, `&ctx/...` opens an anchor, and the profile's frontmatter fails.
   for (const [governance, second] of [
      [true, 'governance/'],
      [false, 'decisions/'],
   ] as const) {
      const dir = await initWithRoot('&ctx', governance);
      assert.equal(coreReads(dir, '&ctx'), `  - "&ctx/boot-profile.md"\n  - "&ctx/${second}"\n`);
      assertPlainIndexLines(dir, '&ctx');
      const validate = await runCli(['validate', '--root', dir, '--json']);
      assert.equal(JSON.parse(validate.stdout).summary.errors, 0, validate.stdout);
   }
});

test("init: the core profile's entries are the root as given, whatever replacement patterns it holds", async () => {
   for (const root of ['my$docs', 'a$$b']) {
      const dir = await initWithRoot(root, false);
      assert.equal(coreReads(dir, root), `  - ${root}/boot-profile.md\n  - ${root}/decisions/\n`);
   }
});

test('init: a root that reads back plain and holds no $ is written plain', async () => {
   for (const root of ['my docs', "it's ctx"]) {
      const dir = await initWithRoot(root, true);
      assert.equal(coreReads(dir, root), `  - ${root}/boot-profile.md\n  - ${root}/governance/\n`);
      assertPlainIndexLines(dir, root);
   }
});

// --- a context root no index entry can name ---

/** `leji init` into a directory that does not exist yet, the context root answered at
 * the prompt: the result, and whether the directory was created. */
async function initInNewDir(root: string, flags: string[] = []): Promise<CliResult & { created: boolean }> {
   const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-unnamed-'));
   temps.push(parent);
   const dir = path.join(parent, 'repo');
   const answers = ['demo-context', 'A demo layer.', root, 'Jo', 'jo@acme.example', 'y', 'y', 'y', 'y', 'y'];
   const result = await runCliProc(['init', '--dir', dir, ...flags], { input: answers.join('\n') + '\n' });
   return { ...result, created: fs.existsSync(dir) };
}

test('init: a context root no index entry can name is refused before anything is written', async () => {
   // The root is written as a JSON string, so a tab shows as \t.
   for (const [root, flags, stderr] of [
      [
         'ctx #1',
         [],
         `leji: context root "ctx #1/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab\n`,
      ],
      [
         'ctx\t#1',
         [],
         `leji: context root "ctx\\t#1/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab\n`,
      ],
      [
         'a/b #c',
         [],
         `leji: context root "a/b #c/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab\n`,
      ],
      [
         'ctx #1',
         ['--dry-run'],
         `leji: context root "ctx #1/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab\n`,
      ],
      [
         'ctx #1',
         ['--json'],
         `leji: context root "ctx #1/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab\n`,
      ],
   ] as const) {
      const label = JSON.stringify([root, ...flags]);
      const result = await initInNewDir(root, [...flags]);
      assert.equal(result.code, 2, label);
      assert.equal(result.stderr, stderr, label);
      assert.equal(result.created, false, label);
   }
});

test('init: a root that is unsafe and cannot be named keeps the path refusal', async () => {
   const result = await initInNewDir('../x #1');
   assert.equal(result.code, 2);
   assert.equal(
      result.stderr,
      'leji: refusing unsafe path "../x #1/": must be repository-root-relative (no absolute, .., ./, or \\)\n',
   );
   assert.equal(result.created, false);
});

test('init: a "#" that begins no comment is part of the root', async () => {
   for (const root of ['ctx#1', 'my docs']) {
      const dir = await initWithRoot(root, true);
      assertPlainIndexLines(dir, root);
      const validate = await runCli(['validate', '--root', dir, '--json']);
      assert.equal(JSON.parse(validate.stdout).summary.errors, 0, validate.stdout);
   }
});

// --- the owner's name given at the prompt, as the first decision record lists it ---

/** `leji init` in a new directory, the owner's name answered at the prompt: domain and
 * system mapped, practice and governance not, the core level. */
async function initWithOwner(owner: string): Promise<string> {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-owner-'));
   temps.push(dir);
   const answers = ['demo-context', 'A demo layer.', 'docs', owner, 'jane@example.invalid', 'y', 'y', 'n', 'n', 'n'];
   const result = await runCliProc(['init', '--dir', dir], { input: answers.join('\n') + '\n' });
   assert.equal(result.code, 0, result.stderr);
   return dir;
}

function firstDecision(dir: string): string {
   return fs.readFileSync(path.join(dir, 'docs', 'decisions', '0001-adopt-leji.md'), 'utf8');
}

async function assertValidates(dir: string): Promise<void> {
   const validate = await runCli(['validate', '--root', dir, '--json']);
   assert.equal(JSON.parse(validate.stdout).summary.errors, 0, validate.stdout);
}

test('init: an owner name YAML cannot carry plain is written double-quoted in the first decision record, and the layer validates', async () => {
   // Written plain, `@jane` cannot start a scalar, so the record does not parse, and
   // `Jane Doe #1` reads back as `Jane Doe`, since a space before `#` opens a comment.
   for (const owner of ['@jane', 'Jane Doe #1']) {
      const dir = await initWithOwner(owner);
      const record = firstDecision(dir);
      assert.ok(record.includes(`\ndeciders:\n  - "${owner}"\n---\n`), record);
      assert.deepEqual(parseFrontmatter(record).data?.deciders, [owner]);
      assert.ok(record.includes(`and ${owner} owns the layer`), record);
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
      assert.equal(manifest.owners.primary.name, owner);
      await assertValidates(dir);
   }
});

test('a name that reads back plain is written plain', async () => {
   const layers: string[] = [];
   for (const owner of ['Jane Doe', 'yes', "O'Brien"]) {
      const dir = await initWithOwner(owner);
      assert.ok(firstDecision(dir).includes(`\ndeciders:\n  - ${owner}\n---\n`), firstDecision(dir));
      await assertValidates(dir);
      layers.push(dir);
   }
   const [dir] = layers;
   for (const [args, file, head] of [
      [['--name', 'yes'], 'yes.md', 'id: yes\nname: yes\nrole: reviewer\n'],
      [['--name', 'porter', '--role', 'advisor'], 'porter.md', 'id: porter\nname: porter\nrole: advisor\n'],
   ] as const) {
      const result = await runCli(['agent', ...args, '--root', dir]);
      assert.equal(result.code, 0, result.stderr);
      const profile = fs.readFileSync(path.join(dir, 'docs', 'agents', file), 'utf8');
      assert.ok(profile.startsWith(`---\n${head}inherits: core\n`), profile);
   }
   await assertValidates(dir);
});

test('cli init refusal surfaces as exit 2', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-init2-'));
   temps.push(dir);
   await runCli(['init', '--dir', dir, '--yes']);
   const again = await runCli(['init', '--dir', dir, '--yes']);
   assert.equal(again.code, 2);
   assert.match(again.stderr, /refuses to overwrite/);
});

test('cli index generate writes and reports entries', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-idx-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const result = await runCli(['index', '--root', dir, '--json']);
   assert.equal(result.code, 0);
   const payload = JSON.parse(result.stdout);
   assert.equal(payload.written, 'docs/context-index.json');
   assert.equal(payload.entries, 3);
});

// The generate run's closing nudge. The line is spec-pinned byte for byte and
// identical in all three SDKs, so it is asserted as an exact string, never a
// pattern; the zero case is asserted as absence.
const UNINDEXED_LINE = (n: number): string =>
   `${n} file(s) unindexed: add to a category index or leave as reference deliberately`;

test('cli index generate reports the unindexed count as its last line', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-unindexed-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   // Two markdown files under the governed root that no category index lists.
   fs.mkdirSync(path.join(dir, 'docs', 'notes'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'notes', 'loose.md'), '# Loose\n');
   fs.writeFileSync(path.join(dir, 'docs', 'stray.md'), '# Stray\n');
   const result = await runCli(['index', '--root', dir]);
   // A nudge, never a gate: the count does not move the exit code.
   assert.equal(result.code, 0);
   const lines = result.stdout.split('\n');
   assert.equal(lines[lines.length - 1], UNINDEXED_LINE(2));
});

test('cli index generate is quiet when nothing is unindexed', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-indexed-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   const result = await runCli(['index', '--root', dir]);
   assert.equal(result.code, 0);
   assert.ok(!result.stdout.includes('unindexed'), `no nudge at zero, got: ${result.stdout}`);
   const lines = result.stdout.split('\n');
   assert.match(lines[lines.length - 1], /^ok \(/);
});

test('cli index --check is unaffected by the unindexed count', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-unindexed-check-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   fs.writeFileSync(path.join(dir, 'docs', 'stray.md'), '# Stray\n');
   const result = await runCli(['index', '--check', '--root', dir]);
   assert.equal(result.code, 0);
   assert.ok(!result.stdout.includes('unindexed'), `--check stays silent, got: ${result.stdout}`);
});

/** True when `key` appears anywhere in the document, at any depth. Checking the
 * whole tree rather than the top level alone is what makes the JSON assertion
 * below hold against a field added later inside summary or a future extra. */
function hasKeyDeep(value: unknown, key: string): boolean {
   if (Array.isArray(value)) return value.some((v) => hasKeyDeep(v, key));
   if (value !== null && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      return key in obj || Object.values(obj).some((v) => hasKeyDeep(v, key));
   }
   return false;
}

test('cli index --json carries no trailing nudge line', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-unindexed-json-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   fs.writeFileSync(path.join(dir, 'docs', 'stray.md'), '# Stray\n');
   const result = await runCli(['index', '--root', dir, '--json']);
   assert.equal(result.code, 0);
   // One document and nothing after it: the payload must still parse whole.
   const payload = JSON.parse(result.stdout);
   assert.equal(payload.written, 'docs/context-index.json');
   // The nudge is text-mode only. The count is not part of the index run's
   // contract, so no consumer may start reading it off this document: not at
   // the top level, not tucked into summary or a later extra.
   assert.ok(!hasKeyDeep(payload, 'unindexed'), `--json must carry no unindexed field, got: ${result.stdout}`);
});

test('cli index generate prints no nudge when the index write fails', async () => {
   // Root bypasses permission bits, so the write would succeed; skip there.
   if (typeof process.getuid === 'function' && process.getuid() === 0) return;
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cli-unindexed-denied-'));
   temps.push(dir);
   copyTree(exampleDir, dir);
   fs.writeFileSync(path.join(dir, 'docs', 'stray.md'), '# Stray\n');
   // The nudge would have something to say here: the count is nonzero, so the
   // silence below is the operational failure's doing and not an empty set.
   const before = await runCli(['status', '--root', dir, '--json']);
   assert.ok(JSON.parse(before.stdout).unindexed.length > 0);
   const target = path.join(dir, 'docs', 'context-index.json');
   fs.chmodSync(target, 0o444);
   try {
      const result = await runCli(['index', '--root', dir]);
      // An operational failure surfaces its error and nothing else: generation
      // never completed, so the layer has no count worth reporting.
      assert.equal(result.code, 2);
      assert.match(result.stderr, /^leji: /);
      assert.match(result.stderr, /context-index\.json/);
      assert.match(result.stderr, /permission denied/i);
      assert.ok(!result.stdout.includes('unindexed'), `no nudge on a failed write, got: ${result.stdout}`);
   } finally {
      fs.chmodSync(target, 0o644); // restore so the temp tree can be cleaned up
   }
});

test('cli.json documents exactly the commands the CLI accepts', async () => {
   const cli = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'sdk', 'cli.json'), 'utf8'));
   const documented: string[] = cli.commands.map((c: { name: string }) => c.name).sort();
   // Every documented command is accepted (not an "unknown command" usage
   // error). Each runs against a fresh empty dir so init bootstraps cleanly
   // while the read commands report a missing manifest, never a usage error.
   for (const name of documented) {
      const argv = name.split(' '); // e.g. "changelog check" -> ["changelog","check"]
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-cmd-'));
      temps.push(dir);
      const extra =
         name === 'init'
            ? ['--yes']
            : name === 'changelog compact'
              ? ['--keep', '1']
              : name === 'agent'
                ? ['--host', 'codex', '--name', 'reviewer']
                : name === 'mounts locate' || name === 'mounts update-pin'
                  ? ['some-mount']
                  : [];
      const result = await runCli([...argv, '--root', dir, ...extra]);
      assert.ok(!/unknown command/.test(result.stderr), `"${name}" should be a known command`);
      assert.notEqual(result.code, 2, `"${name}" should not be a usage error`);
   }
   // A bogus command is rejected, proving the check above is meaningful.
   const bogus = await runCli(['frobnicate']);
   assert.equal(bogus.code, 2);
   // The documented set matches the canonical command list.
   assert.deepEqual(documented, [
      'adopt',
      'agent',
      'badge',
      'changelog check',
      'changelog compact',
      'ci',
      'conformance',
      'detect',
      'doctor',
      'export',
      'freshness',
      'index',
      'init',
      'mounts hydrate',
      'mounts locate',
      'mounts status',
      'mounts update-pin',
      'route',
      'start',
      'status',
      'validate',
      'view',
      'viewer',
      'viewer build',
      'viewer serve',
   ]);
});

test('cli --help renders from cli.json (grouped commands, exit codes, and the reference link)', async () => {
   const help = await runCli(['--help']);
   assert.equal(help.code, 0);
   const cli = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'sdk', 'cli.json'), 'utf8'));
   for (const c of cli.commands) {
      assert.ok(help.stdout.includes(c.name), `help lists ${c.name}`);
   }
   // Every group is a section of its own, and an alias sits under its primary
   // instead of taking a row.
   for (const g of cli.groups) assert.ok(help.stdout.includes(`\n${g.title}:\n`), `help sections ${g.title}`);
   const nameCol = Math.max(...cli.commands.map((c: { name: string }) => c.name.length)) + 3;
   for (const c of cli.commands.filter((c: { aliasOf?: string }) => c.aliasOf)) {
      assert.ok(help.stdout.includes(`   ${c.name.padEnd(nameCol)}(alias of ${c.aliasOf})`), `help folds ${c.name}`);
   }
   assert.match(help.stdout, /\nExit codes:\n/);
   for (const e of cli.exitCodes) assert.ok(help.stdout.includes(`   ${e.code}  `), `help lists exit ${e.code}`);
   assert.match(help.stdout, /leji\.org\/cli/);
});

test('cli --help is the trimmed top level: globals only, no per-command flags, points to per-command help', async () => {
   const help = await runCli(['--help']);
   assert.equal(help.code, 0);
   // The flattened per-command options are gone from the top level (this is the
   // bulk of the old length). Spot-check command-specific flags are absent.
   for (const flag of ['--wire-adapters', '--content', '--keep <n>', '--provider <name>']) {
      assert.ok(!help.stdout.includes(flag), `top-level help should not list ${flag}`);
   }
   // ...but the global options and the pointer to per-command help are present.
   assert.match(help.stdout, /--root <dir>/);
   assert.match(help.stdout, /Run `leji <command> --help`/);
});

test('cli <command> --help renders that command: usage, its own flags, and examples', async () => {
   const help = await runCli(['adopt', '--help']);
   assert.equal(help.code, 0);
   assert.match(help.stdout, /^leji adopt: /);
   assert.match(help.stdout, /Usage: leji adopt /);
   assert.match(help.stdout, /--wire-adapters/); // command-specific flag
   // The globals are named once, at the top level: repeating them in every command
   // was the bulk of the old per-command help.
   assert.ok(!help.stdout.includes('   --root <dir>'), 'globals are not repeated per command');
   assert.match(help.stdout, /\nGlobal options: see leji --help\.\n/);
   assert.match(help.stdout, /Examples:/);
   assert.match(help.stdout, /leji\.org\/cli/);
});

test('cli <two-word command> --help resolves the subcommand', async () => {
   const help = await runCli(['changelog', 'compact', '--help']);
   assert.equal(help.code, 0);
   assert.match(help.stdout, /^leji changelog compact: /);
   assert.match(help.stdout, /Usage: leji changelog compact /);
   assert.match(help.stdout, /--keep <n>/);
});
