import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { once } from 'node:events';
import nodeFs from 'node:fs';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pickRootSpelling } from '../dist/commands/init.js';
import { adoptLayer, ensureApprovalGuard, initLayer, loadManifest, run } from '../dist/index.js';
import { adapterContent, shortAdapterContent } from '../dist/lib/detect.js';
import { initRepository } from './helpers/seeds.ts';

// `leji init` and `leji adopt` choose the folders and file names they place under the
// context root against what stands there: a name that is taken, letter case ignored, is
// left alone, the next one is used, and one line says so.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(pkgRoot, 'dist', 'cli.js');
const released = path.resolve(pkgRoot, '..', '..', 'fixtures', 'scaffold-1.5.3');
/** What the released Python and Go CLIs archived of an `AGENTS.md`, by its text. */
const releasedArchives: { entrypoint: string; python: string; go: string }[] = JSON.parse(
   fs.readFileSync(path.resolve(pkgRoot, '..', '..', 'fixtures', 'archives-1.5.3', 'recorded.json'), 'utf8'),
).archives;

const COMMANDS = ['init', 'adopt'] as const;
type Command = (typeof COMMANDS)[number];
const MODES = ['team', 'solo'] as const;
type Mode = (typeof MODES)[number];

const BRIEF = '.leji/work/onboarding-brief.md';
const PLACEHOLDER_READ = '- \\<path>: \\<why every task needs it>\n';
const KEPT_SENTENCE =
   "`docs/boot-profile.md` was here before this layer and is the team's own. This run scaffolded no boot profile, " +
   'so what this brief says about the scaffolded boot profile does not apply to it: never delete or replace it ' +
   "without the owner's yes.";

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** A directory of its own, by its real path, holding `files`. */
function repo(files: Record<string, string> = {}): string {
   const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'leji-scaffold-layout-'));
   temps.push(dir);
   for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
   return dir;
}

function write(dir: string, rel: string, text: string): void {
   fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
   fs.writeFileSync(path.join(dir, rel), text);
}

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8');

const stands = (dir: string, rel: string): boolean =>
   fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false }) !== undefined;

const times = (text: string, part: string): number => text.split(part).length - 1;

/** The entrypoints a run archived in `docs/governance/`. */
const importedInto = (dir: string): string[] =>
   fs.readdirSync(path.join(dir, 'docs', 'governance')).filter((name) => name.startsWith('imported-'));

/** `dir` spelled through a link to the folder that holds it. */
function throughALink(dir: string): string {
   const above = path.join(repo(), 'above');
   fs.symlinkSync(path.dirname(dir), above, 'junction');
   return path.join(above, path.basename(dir));
}

/** Every file under `dir` with its hash, and every link with its target, sorted. */
function files(dir: string): Record<string, string> {
   const out: Record<string, string> = {};
   const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
         const child = rel ? `${rel}/${entry.name}` : entry.name;
         if (entry.isDirectory()) walk(child);
         else if (entry.isSymbolicLink()) out[child] = `-> ${fs.readlinkSync(path.join(dir, child))}`;
         else
            out[child] = crypto
               .createHash('sha256')
               .update(fs.readFileSync(path.join(dir, child)))
               .digest('hex');
      }
   };
   walk('');
   return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Fail unless every file of `before` still has its bytes. */
function assertKept(dir: string, before: Record<string, string>, label = ''): void {
   const now = files(dir);
   for (const [rel, hash] of Object.entries(before)) assert.equal(now[rel], hash, `${label} ${rel} keeps its bytes`);
}

/** The CLI in this process, its two streams captured. */
async function leji(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
   const out: string[] = [];
   const err: string[] = [];
   const { log, error } = console;
   console.log = (...args: unknown[]) => out.push(args.join(' ') + '\n');
   console.error = (...args: unknown[]) => err.push(args.join(' ') + '\n');
   try {
      return { code: await run(argv), out: out.join(''), err: err.join('') };
   } finally {
      console.log = log;
      console.error = error;
   }
}

/** The CLI in this process as a person at a terminal runs it, with `bin` first in PATH:
 * yes to the approval guard, and Enter, the default, to every other question. */
async function lejiAnswering(bin: string, argv: string[]): Promise<{ code: number; out: string; err: string }> {
   const { PATH } = process.env;
   const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
   const write = process.stdout.write;
   process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === 'string' && chunk.endsWith(': ')) {
         setImmediate(() => process.stdin.push(chunk.includes('onboarding guard') ? 'y\n' : '\n'));
         const taken = rest.find((r) => typeof r === 'function') as (() => void) | undefined;
         if (taken) process.nextTick(taken);
         return true;
      }
      return (write as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
   }) as typeof process.stdout.write;
   Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
   process.env.PATH = `${bin}${path.delimiter}${PATH}`;
   try {
      return await leji(...argv);
   } finally {
      process.env.PATH = PATH;
      process.stdout.write = write;
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
   }
}

type Answers = Partial<Record<'description' | 'root' | 'system' | 'practice' | 'governance', string>>;

/** The lines a person types for `leji init`'s questions: Enter where `answers` has none. */
function typed(answers: Answers, mode: Mode = 'team'): string {
   const { description = '', root = '', system = '', practice = '', governance = '' } = answers;
   // Name, description, context root, owner, contact; then domain, system, practice,
   // governance and the indexed level. Solo mode asks neither domain nor practice.
   const categories = mode === 'solo' ? [system, governance] : ['', system, practice, governance];
   return ['acme-context', description, root, 'Ada', 'ada@example.com', ...categories, ''].join('\n') + '\n';
}

/** `leji init` in a process of its own, its questions answered from `answers`. */
function initAnswering(dir: string, answers: Answers, mode: Mode = 'team'): string {
   const input = typed(answers, mode);
   const r = spawnSync(process.execPath, [cli, 'init', '--dir', dir, '--mode', mode], { input, encoding: 'utf8' });
   assert.equal(r.status, 0, r.stdout + r.stderr);
   return r.stdout;
}

const scaffold = (command: Command, dir: string, more: { dryRun?: boolean; mode?: Mode } = {}) =>
   command === 'init' ? initLayer({ dir, yes: true, ...more }) : adoptLayer({ dir, yes: true, ...more });

async function assertValid(dir: string): Promise<void> {
   const validate = await leji('validate', '--root', dir);
   assert.equal(validate.code, 0, validate.out + validate.err);
   const index = await leji('index', '--check', '--root', dir);
   assert.equal(index.code, 0, index.out + index.err);
}

/** A team's own documents at the names a layer takes where nothing stands. */
const EXISTING = {
   'docs/engineering/invariants.md': '# Our invariants\n',
   'docs/business/identity.md': '# Who we are\n',
   'docs/decisions/0001-use-postgres.md': '# Use Postgres\n',
   'docs/context/engineering.md': '# Our engineering\n',
   'docs/context-index.json': '{"ours": true}\n',
};
const EXISTING_NOTICES = [
   'docs/engineering/ already exists and is left outside the layer; docs/leji-engineering/ is used instead. ' +
      'To include it, add it to docs/leji-context/engineering.md.',
   'docs/decisions/ already exists and is left outside the layer; docs/leji-decisions/ is used instead. ' +
      "To include it, add it to docs/leji-context/decisions.md; its records need leji's frontmatter and numbers of " +
      'their own.',
];
/** Solo mode has a business folder, which team mode does not place. */
const EXISTING_NOTICES_SOLO = [
   'docs/business/ already exists and is left outside the layer; docs/leji-business/ is used instead. ' +
      'To include it, add it to docs/leji-context/business.md.',
   ...EXISTING_NOTICES,
];

for (const command of COMMANDS) {
   test(`scaffold layout: existing content is left alone (${command})`, async () => {
      for (const mode of MODES) {
         const dir = repo(EXISTING);
         const before = files(dir);
         const lines = (mode === 'solo' ? EXISTING_NOTICES_SOLO : EXISTING_NOTICES).join('\n');

         const preview = await leji(command, '--dir', dir, '--yes', '--mode', mode, '--dry-run');
         assert.equal(preview.code, 0, preview.err);
         assert.ok(preview.out.includes(`(left untouched).\n\n${lines}\n\nNo files written`), preview.out);
         assert.deepEqual(files(dir), before, 'the preview writes nothing');

         const r = await leji(command, '--dir', dir, '--yes', '--mode', mode);
         assert.equal(r.code, 0, r.err);
         assert.ok(r.out.includes(`   leji.json\n\n${lines}\n\n`), r.out);
         assertKept(dir, before);

         const { manifest } = loadManifest(dir);
         assert.deepEqual(manifest!.machine, {
            indexPath: 'docs/leji-context-index.json',
            decisionRecordsPath: 'docs/leji-decisions/',
         });
         const indexed = JSON.parse(read(dir, 'docs/leji-context-index.json')).entries.map(
            (e: { path: string }) => e.path,
         );
         assert.deepEqual(
            indexed.filter((rel: string) => rel in before),
            [],
            'no standing document is in the index',
         );
         await assertValid(dir);

         for (const rel of Object.keys(files(dir))) {
            if (rel in before) continue;
            const text = read(dir, rel);
            for (const name of ['engineering/', 'business/', 'decisions/', 'context/', 'context-index.json']) {
               assert.ok(!text.includes(`docs/${name}`), `${rel} names docs/${name}`);
            }
         }
      }
   });

   test(`scaffold layout: a folder in another letter case is left alone (${command})`, async () => {
      const dir = repo({ 'docs/Engineering/invariants.md': '# Our invariants\n' });
      const before = files(dir);
      const { notices } = await scaffold(command, dir);
      assert.deepEqual(notices, [
         'docs/Engineering/ already exists and is left outside the layer; docs/leji-engineering/ is used instead. ' +
            'To include it, add it to docs/context/engineering.md.',
      ]);
      assertKept(dir, before);
      assert.ok(stands(dir, 'docs/leji-engineering/invariants.md'));
      assert.deepEqual(
         fs.readdirSync(path.join(dir, 'docs')).filter((n) => n.toLowerCase() === 'engineering'),
         ['Engineering'],
      );
      await assertValid(dir);
   });

   test(`scaffold layout: an agents folder that stands is left alone (${command})`, async () => {
      const dir = repo({ 'docs/agents/reviewer.md': '# How we review\n' });
      const before = files(dir);
      const { notices } = await scaffold(command, dir);
      assert.deepEqual(notices, []);
      assertKept(dir, before);
      assert.ok(stands(dir, 'docs/agent-profiles/core.md'));
      assert.deepEqual(loadManifest(dir).manifest!.machine, { agentProfilesPath: 'docs/agent-profiles/' });
      assert.ok(read(dir, 'docs/boot-profile.md').includes('lives in `docs/agent-profiles/` (start'));
      // The team's file has no profile frontmatter: read as a profile, it would be a finding.
      await assertValid(dir);
   });

   test(`scaffold layout: a repository directory that does not exist yet takes the default names (${command})`, async () => {
      const dir = path.join(repo(), 'new');
      const { notices } = await scaffold(command, dir);
      assert.deepEqual(notices, []);
      assert.equal(loadManifest(dir).manifest!.machine, undefined);
      for (const rel of ['docs/boot-profile.md', 'docs/engineering/invariants.md', 'docs/context/product.md']) {
         assert.ok(stands(dir, rel), rel);
      }
   });

   test(`scaffold layout: --json keeps its keys and carries no notice (${command})`, async () => {
      const dir = repo(EXISTING);
      const preview = await leji(command, '--dir', dir, '--yes', '--dry-run', '--json');
      assert.deepEqual(Object.keys(JSON.parse(preview.out)), [
         'command',
         'ok',
         'findings',
         'summary',
         'dryRun',
         'written',
         'ecosystem',
      ]);
      const r = await leji(command, '--dir', dir, '--yes', '--json');
      assert.deepEqual(Object.keys(JSON.parse(r.out)), [
         'command',
         'ok',
         'findings',
         'summary',
         'written',
         'ecosystem',
      ]);
      for (const { code, out, err } of [preview, r]) {
         assert.equal(code, 0);
         assert.equal(err, '');
         assert.ok(!out.includes('already exists'), out);
      }
   });

   test(`scaffold layout: a regular file at the context root ends the command before any write (${command})`, async (t) => {
      if (process.platform === 'win32') return t.skip('what a lookup under a file answers differs on Windows');
      const dir = repo({ docs: 'not a folder\n' });
      const before = files(dir);
      const r = await leji(command, '--dir', dir, '--yes');
      assert.equal(r.code, 2);
      assert.deepEqual(files(dir), before);
   });

   test(`scaffold layout: a context root outside the repository tells the run nothing (${command})`, async (t) => {
      const outcomes = [];
      for (const held of [[], ['engineering', 'leji-engineering', 'context', 'governance', 'work']]) {
         const outside = repo(held.length > 0 ? { 'context-index.json': '{}\n', 'boot-profile.md': '# Theirs\n' } : {});
         for (const name of held) fs.mkdirSync(path.join(outside, name));
         const dir = repo();
         if (!link(t, outside, path.join(dir, 'docs'), 'junction')) return;
         const { manifest, plan, notices } = await scaffold(command, dir, { dryRun: true });
         outcomes.push({
            bootProfilePath: manifest.bootProfilePath,
            machine: manifest.machine,
            categories: manifest.categories,
            plan: plan.map((e) => e.rel),
            notices,
         });
      }
      assert.deepEqual(outcomes[1], outcomes[0]);
   });
}

/** Make a link, or skip the test where the platform refuses one. A junction is a link to
 * a directory on Windows and a symbolic link elsewhere. */
function link(t: TestContext, target: string, at: string, type: 'dir' | 'junction' = 'dir'): boolean {
   try {
      fs.symlinkSync(target, at, type);
      return true;
   } catch {
      t.skip('this platform cannot make the link');
      return false;
   }
}

test('scaffold layout: a boot profile in another letter case is found as the filesystem finds it, and by no other test', async () => {
   const dir = repo({
      'docs/Boot-Profile.md': '# Ours\n',
      'AGENTS.md': adapterContent('docs/boot-profile.md'),
   });
   const before = files(dir);
   const foldsCase = stands(dir, 'docs/boot-profile.md');
   const result = await adoptLayer({ dir, yes: true });
   assert.equal(result.manifest.bootProfilePath, foldsCase ? 'docs/leji-boot-profile.md' : 'docs/boot-profile.md');
   // Where the two names are different files, the redirect already points at this layer's
   // boot profile, so it is not archived as a document of the team's.
   assert.deepEqual(result.migrated, foldsCase ? ['AGENTS.md'] : []);
   assert.deepEqual(importedInto(dir), foldsCase ? ['imported-agents.md'] : []);
   assertKept(dir, before);
});

// --- a filesystem call that fails once ---

/** Run `act` once for each call of `node:fs`'s `name` on `target`, that one call failing
 * with an I/O error, until a run makes no further such call. */
async function eachFailure(name: 'statSync' | 'lstatSync', target: string, act: () => Promise<void>): Promise<number> {
   const calls = nodeFs as unknown as Record<string, (...args: unknown[]) => unknown>;
   const original = calls[name]!;
   for (let failing = 1; ; failing++) {
      let seen = 0;
      calls[name] = (...args: unknown[]) => {
         if (args[0] === target && ++seen === failing) {
            throw Object.assign(new Error(`EIO: i/o error, ${name}`), { code: 'EIO' });
         }
         return original(...args);
      };
      try {
         await act();
      } finally {
         calls[name] = original;
      }
      if (seen < failing) return failing - 1;
   }
}

const UNSETTLED = 'leji: cannot tell what stands at "docs/"; nothing was written\n';

for (const command of COMMANDS) {
   for (const [what, call, rel] of [
      ['walk to the context root', 'lstatSync', 'docs'],
      ["repository's own lookup", 'statSync', ''],
   ] as const) {
      test(`scaffold layout: a failure of the ${what} never becomes a default name (${command})`, async () => {
         for (const flags of [[], ['--dry-run']]) {
            let ended = 0;
            const dir = repo();
            const failures = await eachFailure(call, path.join(dir, rel), async () => {
               for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true });
               for (const [file, text] of Object.entries(EXISTING)) write(dir, file, text);
               const before = files(dir);
               const r = await leji(command, '--dir', dir, '--yes', ...flags);
               assertKept(dir, before);
               if (r.err === UNSETTLED) {
                  ended++;
                  assert.equal(r.code, 2);
                  assert.deepEqual(files(dir), before, 'nothing was written');
               } else if (r.code === 0) {
                  assert.ok(r.out.includes(EXISTING_NOTICES.join('\n')), r.out);
               }
            });
            assert.ok(failures > 0, 'the call is made');
            assert.ok(ended > 0, 'a failure of the call the names depend on ends the command');
         }
      });
   }
}

test('scaffold layout: a failure of the lookup of a standing boot profile never reads as absent', async () => {
   const pointing = {
      'docs/boot-profile.md': '# Ours\n',
      'docs/decisions/0001-use-postgres.md': '# Use Postgres\n',
      'AGENTS.md': adapterContent('docs/boot-profile.md'),
   };
   const line = 'docs/boot-profile.md already exists and is kept as the boot profile. ';
   for (const flags of [[], ['--dry-run'], ['--no-agents'], ['--no-agents', '--dry-run']]) {
      let ended = 0;
      const dir = repo();
      await eachFailure('lstatSync', path.join(dir, 'docs', 'boot-profile.md'), async () => {
         for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true });
         for (const [file, text] of Object.entries(pointing)) write(dir, file, text);
         const before = files(dir);
         const r = await leji('init', '--dir', dir, '--yes', ...flags);
         assertKept(dir, before);
         if (r.code === 0) {
            assert.ok(r.out.includes(line), r.out);
            if (!flags.includes('--dry-run')) assert.equal(times(read(dir, BRIEF), KEPT_SENTENCE), 1);
         } else if (Object.keys(files(dir)).length === Object.keys(before).length) {
            ended++;
            assert.equal(r.code, 2);
            assert.match(r.err, /EIO/);
         }
      });
      assert.ok(ended > 0, 'the failure ends the command before any write');
   }
});

// --- a boot profile that stands ---

test("scaffold layout: init keeps a boot profile that stands, and the brief says it is the team's", async () => {
   const standing = {
      'docs/boot-profile.md': '# Ours\n\n## Identity\n\nAcme sends invoices.\n',
      'AGENTS.md': adapterContent('docs/boot-profile.md'),
   };
   for (const noAgents of [false, true]) {
      const dir = repo(standing);
      const before = files(dir);
      const { notices, manifest } = await initLayer({ dir, yes: true, noAgents });
      assert.deepEqual(notices, []);
      assert.equal(manifest.bootProfilePath, 'docs/boot-profile.md');
      assertKept(dir, before);
      const brief = read(dir, BRIEF);
      assert.equal(times(brief, KEPT_SENTENCE), 1);
      assert.ok(brief.includes(`**Working mode:** team\n\n${KEPT_SENTENCE}\n\nIn \`solo\` mode`));
      await assertValid(dir);
   }
   const adopted = repo(standing);
   const { manifest } = await adoptLayer({ dir: adopted, yes: true });
   assert.equal(manifest.bootProfilePath, 'docs/leji-boot-profile.md');
   const brief = read(adopted, BRIEF);
   assert.ok(!brief.includes('was here before this layer'));
   assert.ok(brief.includes('- **leji-boot-profile.md**: the entrypoint'));
   assert.ok(brief.includes('the scaffolded `leji-boot-profile.md` are competing'));
});

test('scaffold layout: a last line names what a kept boot profile may still point to', async () => {
   const dir = repo({ 'docs/boot-profile.md': '# Ours\n', ...EXISTING });
   const { notices } = await initLayer({ dir, yes: true });
   assert.deepEqual(notices, [
      ...EXISTING_NOTICES,
      'docs/boot-profile.md already exists and is kept as the boot profile. It may point to files outside the ' +
         'layer: docs/context/, docs/context-index.json, docs/engineering/, docs/decisions/.',
   ]);
});

// --- answers given to init's questions ---

test('scaffold layout: with no system category the boot profile names no invariants file', () => {
   const dir = repo({ 'docs/work/notes.md': '# Notes\n' });
   const out = initAnswering(dir, { system: 'n', practice: 'n' });
   assert.ok(!stands(dir, 'docs/engineering') && !stands(dir, 'docs/context/engineering.md'));
   const boot = read(dir, 'docs/boot-profile.md');
   assert.ok(boot.includes(`every task):\n\n${PLACEHOLDER_READ}\nLoad by task type`), boot);
   assert.ok(!boot.includes('invariants.md'));
   assert.ok(!out.includes('already exists'), 'a folder of a category the run does not map gets no line');
   const r = spawnSync(process.execPath, [cli, 'validate', '--root', dir], { encoding: 'utf8' });
   assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('scaffold layout: the description is written as typed', () => {
   const description = 'Our ADRs live in `docs/decisions/`, and $& costs $$5.';
   const dir = repo({ 'docs/decisions/0001-use-postgres.md': '# Use Postgres\n' });
   initAnswering(dir, { description });
   const boot = read(dir, 'docs/boot-profile.md');
   assert.ok(boot.includes(`## Identity\n\n${description}\n`), boot);
   assert.equal(times(boot, '`docs/leji-decisions/`'), 2);
   assert.equal(times(boot, '`docs/decisions/`'), 1);

   const moved = repo();
   initAnswering(moved, { description, root: 'ctx/' });
   assert.ok(read(moved, 'ctx/boot-profile.md').includes(`## Identity\n\n${description}\n`));
});

test('scaffold layout: a context root that holds $$ is written as it is', () => {
   const dir = repo({ 'a$$b/decisions/0001-use-postgres.md': '# Use Postgres\n' });
   const out = initAnswering(dir, { root: 'a$$b' });
   assert.ok(out.includes('\na$$b/decisions/ already exists and is left outside the layer; a$$b/leji-decisions/ is'));
   assert.equal(times(read(dir, 'a$$b/boot-profile.md'), '`a$$b/leji-decisions/`'), 2);
   assert.ok(read(dir, 'a$$b/agents/core.md').includes('a$$b/boot-profile.md\n  - a$$b/governance/\n'));
   const brief = read(dir, BRIEF);
   assert.ok(brief.includes('copy the shape of\n  `leji-decisions/0001-adopt-leji.md`, which'));
   assert.ok(brief.includes('by default one topic page each in `a$$b/context/`)'));
});

test("scaffold layout: a context root that holds a placeholder's text is written as it is", (t) => {
   if (process.platform === 'win32') return t.skip('no folder has such a name here');
   const placeholders = fs.readFileSync(new URL('../templates/onboarding-brief.md', import.meta.url), 'utf8');
   const roots = [...new Set(placeholders.match(/<[a-z-]+>/g))].filter((name) => name !== '<id>');
   assert.equal(roots.length, 10);
   for (const mode of MODES) {
      const plain = repo();
      initAnswering(plain, { root: 'plain-root' }, mode);
      // The last one is no placeholder: its backtick ends a code span the boot profile's
      // changelog line is found by, and a core layer keeps no such line.
      for (const root of [...roots, 'a`b']) {
         const dir = repo();
         initAnswering(dir, { root }, mode);
         for (const [rel, of] of [
            [BRIEF, BRIEF],
            [`${root}/boot-profile.md`, 'plain-root/boot-profile.md'],
            [`${root}/agents/core.md`, 'plain-root/agents/core.md'],
         ]) {
            assert.equal(
               read(dir, rel),
               read(plain, of).replaceAll('plain-root/', () => `${root}/`),
               `${mode} ${rel}`,
            );
         }
      }
   }
});

test('scaffold layout: a context root of . is the repository itself', () => {
   const dir = repo({ 'decisions/0001-use-postgres.md': '# Use Postgres\n' });
   const out = initAnswering(dir, { root: '.' });
   assert.ok(
      out.includes(
         '\ndecisions/ already exists and is left outside the layer; leji-decisions/ is used instead. To include it, ' +
            "add it to context/decisions.md; its records need leji's frontmatter and numbers of their own.\n",
      ),
      out,
   );
   assert.ok(stands(dir, 'leji-decisions/0001-adopt-leji.md'));
});

// --- the other generated names ---

test('scaffold layout: where nothing stands the brief is the one 1.5.3 wrote, but for the names of the pages', async () => {
   const pages: Record<Mode, [was: string, is: string, times: number][]> = {
      team: [
         ['`docs/domain/identity.md`', 'the identity page', 1],
         ['`docs/practice/writing-style.md`', 'the writing-style page', 1],
         ['`domain/identity.md`', 'the identity page', 2],
         ['`practice/writing-style.md`', 'the writing-style page', 2],
      ],
      solo: [
         ['`docs/domain/identity.md`', '`docs/business/identity.md`', 1],
         ['`docs/practice/writing-style.md`', '`docs/work/writing-style.md`', 1],
         ['`domain/identity.md`', '`business/identity.md`', 2],
         ['`practice/writing-style.md`', '`work/writing-style.md`', 2],
      ],
   };
   const lines: [was: string, is: string, times: number][] = [
      ['by default `docs/context/<id>.md`)', 'by default one topic page each in `docs/context/`)', 1],
      ['- **context/<id>.md** (one per', '- **The topic pages in `context/`** (one per', 1],
      ['document to the right `context/<id>.md`:', "document to its category's index file:", 1],
      [
         'contribute documents to more than one category.\n',
         'contribute documents to more than one category.\n\n' +
            'Categories classify and topic pages organize: a category says what a document is for, and a\n' +
            'topic page is an index file that lists the documents of one topic. A new context layer\n' +
            'starts with one topic page per mapped category. Add pages as topics appear, and list each one\n' +
            "under its category's `indexes` in `leji.json`. A topic that spans categories takes one page per\n" +
            'category: for example, an engineering page for `system` beside an engineering-practice page for\n' +
            "`practice`. A topic page is not a mount's `topics`, which route a task to a sibling context\n" +
            'layer.\n',
         1,
      ],
   ];
   for (const [mode, layer] of [
      ['team', 'init'],
      ['solo', 'init-solo'],
   ] as const) {
      const dir = repo();
      await initLayer({ dir, yes: true, mode });
      let want = fs.readFileSync(path.join(released, layer, '.leji-seed', 'work', 'onboarding-brief.md'), 'utf8');
      for (const [was, is, count] of [...pages[mode], ...lines]) {
         assert.equal(times(want, was), count, was);
         want = want.replaceAll(was, () => is);
      }
      assert.equal(read(dir, BRIEF), want, mode);
   }
});

test('scaffold layout: a changelog that stands is left alone at the indexed level', async () => {
   const dir = repo({ 'docs/context-changelog.json': '{"ours": true}\n' });
   const before = files(dir);
   const { manifest } = await initLayer({ dir, yes: true, level: 'indexed' });
   assertKept(dir, before);
   assert.deepEqual(manifest.machine, { changelogPath: 'docs/leji-context-changelog.json' });
   const boot = read(dir, 'docs/boot-profile.md');
   assert.ok(boot.includes('- Append an entry to `docs/leji-context-changelog.json`:'));
   assert.ok(!boot.includes('`docs/context-changelog.json`'));
   await assertValid(dir);
});

test('scaffold layout: solo starters go in the folders the run chose', async () => {
   for (const command of COMMANDS) {
      const dir = repo({ 'docs/work/writing-style.md': '# How we write\n' });
      const before = files(dir);
      await scaffold(command, dir, { mode: 'solo' });
      assertKept(dir, before);
      assert.ok(stands(dir, 'docs/leji-work/writing-style.md'));
      assert.ok(read(dir, 'docs/boot-profile.md').includes('communication → `docs/leji-work/writing-style.md`\n'));
      const brief = read(dir, BRIEF);
      assert.ok(brief.includes('(`docs/business/identity.md`, `docs/leji-work/writing-style.md`)'));
      assert.equal(times(brief, '`leji-work/writing-style.md`'), 2);
      assert.ok(!brief.includes('`work/'));
   }
});

// --- what can stand at a name ---

const shortLine = (standing: string, used: string): string =>
   `${standing} already exists and is left outside the layer; ${used} is used instead.`;

test('scaffold layout: an entry that is no real directory gets the short line', async (t) => {
   const dir = repo({ 'docs/product': 'a file\n', 'docs/architecture/a.md': '# A\n' });
   if (!link(t, 'architecture', path.join(dir, 'docs', 'engineering'))) return;
   if (!link(t, 'nothing-here', path.join(dir, 'docs', 'decisions'))) return;
   const { notices } = await initLayer({ dir, yes: true });
   assert.deepEqual(notices, [
      shortLine('docs/product', 'docs/leji-product/'),
      shortLine('docs/engineering', 'docs/leji-engineering/'),
      shortLine('docs/decisions', 'docs/leji-decisions/'),
   ]);
   assert.equal(read(dir, 'docs/product'), 'a file\n');
   assert.equal(fs.readlinkSync(path.join(dir, 'docs', 'engineering')), 'architecture');
   assert.ok(!stands(dir, 'docs/nothing-here') && !stands(dir, 'docs/architecture/invariants.md'));
   await assertValid(dir);
});

test('scaffold layout: a junction gets the short line', async (t) => {
   if (process.platform !== 'win32') return t.skip('only Windows has junctions');
   const dir = repo({ 'docs/architecture/a.md': '# A\n' });
   fs.symlinkSync(path.join(dir, 'docs', 'architecture'), path.join(dir, 'docs', 'engineering'), 'junction');
   const { notices } = await initLayer({ dir, yes: true });
   assert.deepEqual(notices, [shortLine('docs/engineering', 'docs/leji-engineering/')]);
   assert.ok(!stands(dir, 'docs/architecture/invariants.md'));
});

test('scaffold layout: every name passed over gets its line, then a number is used', async () => {
   const dir = repo({ 'docs/engineering/a.md': '# A\n', 'docs/leji-engineering/b.md': '# B\n' });
   const before = files(dir);
   const { notices } = await initLayer({ dir, yes: true });
   assert.deepEqual(
      notices,
      ['docs/engineering/', 'docs/leji-engineering/'].map(
         (rel) => `${shortLine(rel, 'docs/engineering-2/')} To include it, add it to docs/context/engineering.md.`,
      ),
   );
   assertKept(dir, before);
   assert.ok(stands(dir, 'docs/engineering-2/invariants.md'));
   assert.ok(read(dir, 'docs/boot-profile.md').includes('- `docs/engineering-2/invariants.md`: the constraints'));
   await assertValid(dir);
});

test('scaffold layout: a name only the lookup finds is taken', async (t) => {
   // U+017F, which some filesystems hold as the same name as `s`. The listing shows it as
   // it is, and ASCII folding leaves it alone.
   const dir = repo({ 'docs/deci\u017fions/a.md': '# A\n' });
   if (!stands(dir, 'docs/decisions')) return t.skip('this filesystem has no such name');
   const before = files(dir);
   const { notices } = await initLayer({ dir, yes: true });
   assert.deepEqual(notices, [shortLine('docs/decisions', 'docs/leji-decisions/')]);
   assertKept(dir, before);
});

test('scaffold layout: in a folder that cannot be listed the lookup alone decides', async (t) => {
   if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('this account lists any folder');
   for (const command of COMMANDS) {
      const dir = repo({ 'docs/engineering/a.md': '# A\n' });
      const docs = path.join(dir, 'docs');
      fs.chmodSync(docs, 0o311);
      try {
         const { notices, plan } = await scaffold(command, dir, { dryRun: true });
         assert.deepEqual(notices, [shortLine('docs/engineering', 'docs/leji-engineering/')]);
         assert.ok(plan.some((e) => e.rel === 'docs/leji-engineering/invariants.md' && e.status === 'create'));
      } finally {
         fs.chmodSync(docs, 0o755);
      }
   }
});

// --- the context root's own spelling ---

const BOOT = 'docs/boot-profile.md';
const rootsIn = (dir: string): string[] => fs.readdirSync(dir).filter((name) => name.toLowerCase() === 'docs');

test('scaffold layout: pickRootSpelling reads the listing alone', () => {
   const folder = (name: string) => ({ name, directory: true });
   const other = (name: string) => ({ name, directory: false });
   const rows: [string, { name: string; directory: boolean }[], string | null][] = [
      ['docs', [], null],
      ['docs', [folder('src'), folder('docs-old')], null],
      ['docs', [folder('Docs')], 'Docs'],
      ['Docs', [folder('docs')], 'docs'],
      ['docs', [folder('Docs'), folder('docs')], null],
      ['docs', [folder('Docs'), other('docs')], null],
      ['docs', [folder('Docs'), folder('DOCS'), folder('dOCS')], 'DOCS'],
      ['docs', [folder('dOCS'), other('DOCS'), folder('Docs')], 'Docs'],
      ['docs', [other('Docs')], null],
      ['kb', [folder('\u212ab')], null],
      ['caf\u00e9', [folder('CAF\u00c9')], null],
      ['caf\u00e9', [folder('CAF\u00e9')], 'CAF\u00e9'],
      // Never leji's own folder, nor git's.
      ['.LEJI', [folder('.leji')], null],
      ['.leji', [folder('.LEJI')], null],
      ['.Git', [folder('.git')], null],
   ];
   for (const [asked, entries, want] of rows) {
      assert.equal(pickRootSpelling(asked, entries), want, `${asked} among ${JSON.stringify(entries)}`);
      assert.equal(pickRootSpelling(asked, entries.toReversed()), want, `${asked}, the listing reversed`);
   }
});

for (const how of ['--yes', 'an answer']) {
   test(`scaffold layout: the context root takes the spelling that stands (${how})`, async () => {
      const dir = repo({ 'Docs/handbook/notes.md': '# Notes\n' });
      const before = files(dir);
      let out: string;
      if (how === '--yes') {
         const r = await leji('init', '--dir', dir, '--yes');
         assert.equal(r.code, 0, r.err);
         out = r.out;
      } else {
         // Past the questions, one of which offers `docs/`.
         out = initAnswering(dir, { root: 'docs/' }).split('\nWrote ')[1]!;
      }
      assert.ok(!out.includes('docs/') && !out.includes('already exists'), out);
      assertKept(dir, before);
      assert.deepEqual(rootsIn(dir), ['Docs']);
      assert.equal(loadManifest(dir).manifest!.rootPath, 'Docs/');
      for (const rel of ['Docs/boot-profile.md', 'Docs/engineering/invariants.md', 'Docs/context-index.json']) {
         assert.ok(rel in files(dir), rel);
      }
      for (const rel of Object.keys(files(dir))) {
         assert.ok(!rel.startsWith('docs/'), rel);
         // The brief's own examples name `docs/` whatever the root is.
         if (rel !== BRIEF) assert.ok(!read(dir, rel).includes('docs/'), `${rel} names docs/`);
      }
      const brief = read(dir, BRIEF);
      assert.ok(
         brief.includes('by default one topic page each in `Docs/context/`)') && !brief.includes('docs/context'),
      );
      await assertValid(dir);
   });
}

test('scaffold layout: an entrypoint that names the root asked for keeps it', async () => {
   const pointer = adapterContent(BOOT);
   const dir = repo({ 'Docs/handbook/notes.md': '# Notes\n', 'AGENTS.md': pointer });
   const before = files(dir);
   const foldsCase = stands(dir, 'docs');
   const { manifest } = await initLayer({ dir, yes: true });
   assert.equal(manifest.rootPath, 'docs/');
   assert.equal(manifest.bootProfilePath, BOOT);
   assertKept(dir, before);
   assert.deepEqual(rootsIn(dir).sort(), foldsCase ? ['Docs'] : ['Docs', 'docs']);
   await assertValid(dir);
});

test('scaffold layout: which entrypoints keep the root asked for', async (t) => {
   const names = `Read ./${BOOT} first.\n`;
   const outside = repo({ 'agents.md': names });
   const posix = process.platform !== 'win32';
   const linked = (target: string, at: string) => (dir: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, at)), { recursive: true });
      fs.symlinkSync(target, path.join(dir, at));
   };
   const rows: [string, 'docs/' | 'Docs/', (dir: string) => void][] = [
      ['none', 'Docs/', () => {}],
      ['one in a folder', 'docs/', (dir) => write(dir, '.github/copilot-instructions.md', names)],
      ['one that names both', 'Docs/', (dir) => write(dir, 'CLAUDE.md', `${names}Then ./Docs/boot-profile.md.\n`)],
      ['one that names another file', 'Docs/', (dir) => write(dir, 'CLAUDE.md', 'Read ./docs/handbook/notes.md.\n')],
      ['a file that is no entrypoint', 'Docs/', (dir) => write(dir, 'README.md', names)],
      ['a folder at the name', 'Docs/', (dir) => write(dir, 'CLAUDE.md/notes.md', names)],
      [
         'one that is not UTF-8',
         'docs/',
         (dir) => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), Buffer.from(`caf\u00e9: ${names}`, 'latin1')),
      ],
   ];
   if (posix) {
      rows.push(
         ['one linked outside', 'Docs/', linked(path.join(outside, 'agents.md'), 'AGENTS.md')],
         ['one that dangles', 'Docs/', linked('nothing-here.md', 'CLAUDE.md')],
         [
            'one linked inside',
            'docs/',
            (dir) => {
               write(dir, 'team/agents.md', names);
               linked('team/agents.md', 'AGENTS.md')(dir);
            },
         ],
      );
      // A file in leji's own folder is not read here, whatever it names.
      for (const own of [BRIEF, '.leji/mounts/agents.md', '.leji/.gitignore']) {
         rows.push([
            `one linked to ${own}`,
            'Docs/',
            (dir) => {
               write(dir, own, names);
               linked(own, 'AGENTS.md')(dir);
            },
         ]);
      }
   }
   if (posix && process.getuid?.() !== 0) {
      rows.push([
         'one that cannot be read',
         'Docs/',
         (dir) => {
            write(dir, 'CLAUDE.md', names);
            fs.chmodSync(path.join(dir, 'CLAUDE.md'), 0o000);
         },
      ]);
   } else t.diagnostic('the unreadable entrypoint is not tried: this account reads any file');
   for (const [label, want, setup] of rows) {
      const dir = repo({ 'Docs/handbook/notes.md': '# Notes\n' });
      setup(dir);
      // Leji writes in its own folder, so the rows linked into it are run for real too.
      for (const dryRun of label.startsWith('one linked to') ? [true, false] : [true]) {
         const { manifest } = await initLayer({ dir, yes: true, dryRun });
         assert.equal(manifest.rootPath, want, label);
      }
   }
});

test('scaffold layout: a root of . or of several names stays as asked', () => {
   for (const [root, standing, want] of [
      ['.', 'Docs', '.'],
      ['handbook/team', 'Handbook', 'handbook/team/'],
   ]) {
      const dir = repo({ [`${standing}/notes.md`]: '# Notes\n' });
      initAnswering(dir, { root });
      assert.equal(loadManifest(dir).manifest!.rootPath, want);
   }
});

test("scaffold layout: the root asked for is not respelled to leji's own folder", (t) => {
   const dir = repo({ '.leji/mounts/held.md': 'Held.\n' });
   if (stands(dir, '.LEJI')) return t.skip('this disk folds letter case, so the two names are one folder');
   initAnswering(dir, { root: '.LEJI/' });
   assert.equal(loadManifest(dir).manifest!.rootPath, '.LEJI/');
   assert.ok(stands(dir, '.LEJI/boot-profile.md'));
   assert.deepEqual(fs.readdirSync(path.join(dir, '.leji')).sort(), ['.gitignore', 'mounts', 'work']);
});

test('scaffold layout: a link or a file in another letter case is not taken for the root', async (t) => {
   const linkedDir = repo({ 'team/notes.md': '# Notes\n' });
   const filed = repo({ Docs: 'a file\n' });
   if (link(t, 'team', path.join(linkedDir, 'Docs'))) {
      const { manifest } = await initLayer({ dir: linkedDir, yes: true, dryRun: true });
      assert.equal(manifest.rootPath, 'docs/');
   }
   if (stands(filed, 'docs')) return;
   const { manifest } = await initLayer({ dir: filed, yes: true, dryRun: true });
   assert.equal(manifest.rootPath, 'docs/');
});

test('scaffold layout: a repository folder that cannot be listed keeps the root asked for', async (t) => {
   if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('this account lists any folder');
   const dir = repo({ 'Docs/notes.md': '# Notes\n' });
   fs.chmodSync(dir, 0o311);
   try {
      // On a disk that folds letter case the later look at the root itself then ends the run.
      const r = await leji('init', '--dir', dir, '--yes', '--dry-run');
      if (r.code === 0) assert.ok(r.out.includes('create      docs/boot-profile.md'), r.out);
      else assert.equal(r.err, UNSETTLED);
   } finally {
      fs.chmodSync(dir, 0o755);
   }
});

test('scaffold layout: the root is read through links spelled by the path that was typed', async (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const named = repo({ 'Docs/notes.md': '# Notes\n', 'team.md': 'Read docs/boot-profile.md.\n' });
   const typed = throughALink(named);
   fs.symlinkSync(path.join(typed, 'team.md'), path.join(named, 'CLAUDE.md'));
   assert.equal((await initLayer({ dir: typed, yes: true, dryRun: true })).manifest.rootPath, 'docs/');
   assert.equal((await initLayer({ dir: typed, yes: true })).manifest.rootPath, 'docs/');

   // A context root that is such a link is looked in as well, though its write is refused.
   for (const command of COMMANDS) {
      const dir = repo({ 'handbook/engineering/a.md': '# A\n', 'handbook/boot-profile.md': '# Ours\n' });
      const alias = throughALink(dir);
      fs.symlinkSync(path.join(alias, 'handbook'), path.join(dir, 'docs'));
      const boot = command === 'init' ? 'skip        docs/boot-profile.md' : 'create      docs/leji-boot-profile.md';
      const preview = await leji(command, '--dir', alias, '--yes', '--dry-run');
      assert.equal(preview.code, 0, preview.err);
      assert.ok(preview.out.includes('   create      docs/leji-engineering/invariants.md\n'), preview.out);
      assert.ok(preview.out.includes(`   ${boot}\n`), preview.out);
   }
});

// --- a brief that stands from an earlier run ---

const briefAt = (n: number): string => BRIEF.replace('.md', `-${n}.md`);
const earlierLine = (n: number): string => `The name ${BRIEF} is taken; this run's brief is ${briefAt(n)}.`;
const EARLIER_BRIEF =
   nodeFs.readFileSync(path.join(released, 'init', '.leji-seed', 'work', 'onboarding-brief.md'), 'utf8') +
   '\nA note of ours.\n';

/** Fail unless the brief at `rel` is this run's, and names itself as the file to delete. */
function assertOwnBrief(dir: string, rel: string): void {
   const text = read(dir, rel);
   assert.ok(text.includes(`this brief (\`${rel}\`)`), `${rel} names itself`);
   assert.equal(times(text, '.leji/work/onboarding-brief'), 1, `${rel} names no other brief`);
}

const GUARD = '.leji/work/hooks/approval-guard.mjs';
const overABrief = (rel: string): string =>
   `refusing to write through a symlink that leads to an onboarding brief: "${rel}"`;

for (const command of COMMANDS) {
   test(`scaffold layout: an earlier brief is left, and this run's takes the next name (${command})`, async () => {
      for (const [standing, n] of [
         [{ [BRIEF]: EARLIER_BRIEF }, 2],
         [{ [BRIEF]: EARLIER_BRIEF, [briefAt(2)]: 'Another.\n' }, 3],
      ] as const) {
         const dir = repo(standing);
         const before = files(dir);

         const preview = await leji(command, '--dir', dir, '--yes', '--dry-run');
         assert.equal(preview.code, 0, preview.err);
         assert.ok(preview.out.includes(`   create      ${briefAt(n)}\n`), preview.out);
         assert.ok(preview.out.includes(`\n\n${earlierLine(n)}\n\nNo files written`), preview.out);
         assert.deepEqual(files(dir), before, 'the preview writes nothing');

         const r = await leji(command, '--dir', dir, '--yes');
         assert.equal(r.code, 0, r.err);
         assert.ok(r.out.includes(`   leji.json\n\n${earlierLine(n)}\n\n`), r.out);
         assert.ok(r.out.includes(`   ${briefAt(n)}\n`), 'the written list names it');
         for (const host of ['claude', 'codex']) {
            assert.ok(r.out.includes(`   ${host} "Read ./${briefAt(n)} and follow it."\n`), r.out);
         }
         assert.equal(times(r.out, BRIEF), 1, 'only the line names the earlier brief');
         assertKept(dir, before);
         assertOwnBrief(dir, briefAt(n));
         await assertValid(dir);
      }
   });

   test(`scaffold layout: the line about an earlier brief is the last, and --json has none (${command})`, async () => {
      const dir = repo({ [BRIEF]: EARLIER_BRIEF, 'docs/engineering/a.md': '# A\n' });
      const preview = await scaffold(command, dir, { dryRun: true });
      const json = await leji(command, '--dir', dir, '--yes', '--json');
      assert.equal(json.code, 0, json.err);
      assert.ok(!json.out.includes('is taken'), json.out);
      assert.ok(JSON.parse(json.out).written.includes(briefAt(2)));
      assert.equal(preview.notices.length, 2);
      assert.equal(preview.notices.at(-1), earlierLine(2));
      assert.equal(preview.briefPath, briefAt(2));
   });

   test(`scaffold layout: the agent and the guard are given this run's brief (${command})`, async (t) => {
      if (process.platform === 'win32') return t.skip('the stand-in for the agent is a shell script');
      const dir = repo({ [BRIEF]: EARLIER_BRIEF });
      // The earlier run's guard, which names the earlier brief: this run rewrites it.
      ensureApprovalGuard(dir, 'docs/');
      const bin = repo();
      const log = path.join(bin, 'calls');
      fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
      const r = await lejiAnswering(bin, [command, '--dir', dir, '--agent', 'claude']);
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1), `Read ./${briefAt(2)} and follow it.`);
      const guard = path.join(dir, '.leji', 'work', 'hooks', 'approval-guard.mjs');
      const guarded = (): number | null =>
         spawnSync(process.execPath, [guard], { input: '{}', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } }).status;
      assert.equal(guarded(), 2, 'the question waits for the proposal');
      fs.rmSync(path.join(dir, briefAt(2)));
      assert.equal(guarded(), 0, "the guard ends with this run's brief, though the earlier one stands");
      assert.equal(read(dir, BRIEF), EARLIER_BRIEF);
   });

   test(`scaffold layout: whatever stands at the brief's name is left (${command})`, async (t) => {
      const windows = process.platform === 'win32';
      const at = (dir: string): string => path.join(dir, BRIEF);
      const team = 'handbook/onboarding.md';
      const kinds: [string, (dir: string) => void][] = [
         ['a folder', (dir) => write(dir, `${BRIEF}/notes.md`, '# Notes\n')],
         ['a read-only file', (dir) => fs.writeFileSync(at(dir), 'Ours.\n', { mode: 0o444 })],
         ['a hard link', (dir) => fs.linkSync(path.join(dir, team), at(dir))],
         ['a junction', (dir) => fs.symlinkSync(path.join(dir, 'handbook'), at(dir), 'junction')],
      ];
      if (!windows) {
         kinds.push(
            ['a link to a team file', (dir) => fs.symlinkSync(`../../${team}`, at(dir))],
            ['a link into .leji/mounts', (dir) => fs.symlinkSync('../mounts/held.md', at(dir))],
            ['a link to nothing in .leji/mounts', (dir) => fs.symlinkSync('../mounts/none.md', at(dir))],
            ['a link outside', (dir) => fs.symlinkSync(path.join(outside, 'theirs.md'), at(dir))],
            ['a dangling link', (dir) => fs.symlinkSync('../../nothing-here.md', at(dir))],
            ['a link to itself', (dir) => fs.symlinkSync('onboarding-brief.md', at(dir))],
         );
      }
      if (!windows && process.getuid?.() !== 0) {
         kinds.push(['an unreadable file', (dir) => fs.writeFileSync(at(dir), 'Ours.\n', { mode: 0o000 })]);
      } else t.diagnostic('the unreadable brief is not tried: this account reads any file');
      const outside = repo({ 'theirs.md': 'Theirs.\n' });
      const entry = (abs: string): unknown[] => {
         const st = fs.lstatSync(abs);
         return [st.ino, st.mode, st.size, st.mtimeMs, st.isSymbolicLink() ? fs.readlinkSync(abs) : ''];
      };
      for (const [label, setup] of kinds) {
         const dir = repo({ [team]: '# How we start\n', '.leji/mounts/held.md': 'Held.\n' });
         fs.mkdirSync(path.join(dir, '.leji', 'work'));
         setup(dir);
         const held = [at(dir), path.join(dir, team), path.join(dir, '.leji/mounts/held.md')];
         held.push(path.join(outside, 'theirs.md'));
         const before = held.map(entry);
         const preview = await leji(command, '--dir', dir, '--yes', '--dry-run');
         assert.equal(preview.code, 0, `${label}: ${preview.err}`);
         assert.ok(preview.out.includes(`   create      ${briefAt(2)}\n`), `${label}: ${preview.out}`);
         assert.ok(preview.out.includes(`\n\n${earlierLine(2)}\n\n`), `${label}: ${preview.out}`);
         const r = await leji(command, '--dir', dir, '--yes');
         assert.equal(r.code, 0, `${label}: ${r.err}`);
         assert.deepEqual(held.map(entry), before, label);
         assert.ok(!stands(dir, 'nothing-here.md') && !stands(dir, '.leji/mounts/none.md'), label);
         assert.deepEqual(fs.readdirSync(path.join(dir, '.leji', 'work')).sort(), [
            'onboarding-brief-2.md',
            'onboarding-brief.md',
         ]);
         assert.ok(r.out.includes(`\n\n${earlierLine(2)}\n\n`), label);
         assertOwnBrief(dir, briefAt(2));
      }
   });

   test(`scaffold layout: a name a broken entrypoint leads to is not used (${command})`, async (t) => {
      if (process.platform === 'win32') return t.skip('a link needs a privilege here');
      const outside = repo();
      const rows: [string, Record<string, string>, string, number, boolean][] = [
         ['the first name', {}, BRIEF, 2, false],
         ['the first name in another letter case', {}, '.leji/work/Onboarding-Brief.md', 2, false],
         ['a numbered name', { [BRIEF]: EARLIER_BRIEF }, briefAt(2), 3, true],
         ['a name past the free one', {}, briefAt(2), 1, false],
         ['the first name, the next one taken', { [briefAt(2)]: 'Another.\n' }, BRIEF, 3, false],
         ['through a second link', {}, 'team.md', 2, false],
         ['outside the repository', {}, path.join(outside, BRIEF), 1, false],
      ];
      for (const [label, standing, target, n, line] of rows) {
         const dir = repo(standing);
         fs.symlinkSync(target, path.join(dir, 'CLAUDE.md'));
         if (target === 'team.md') fs.symlinkSync(`./${BRIEF}`, path.join(dir, 'team.md'));
         const rel = n === 1 ? BRIEF : briefAt(n);
         const preview = await leji(command, '--dir', dir, '--yes', '--dry-run');
         const r = await leji(command, '--dir', dir, '--yes');
         for (const { code, out, err } of [preview, r]) {
            assert.equal(code, 0, `${label}: ${err}`);
            assert.equal(times(out, 'is taken'), line ? 1 : 0, `${label}: ${out}`);
            if (line) assert.ok(out.includes(`\n\n${earlierLine(n)}\n\n`), `${label}: ${out}`);
         }
         assert.ok(preview.out.includes(`   create      ${rel}\n`), `${label}: ${preview.out}`);
         assert.ok(r.out.includes(`   claude "Read ./${rel} and follow it."\n`), `${label}: ${r.out}`);
         assertOwnBrief(dir, rel);
         assert.ok(!fs.existsSync(path.join(dir, 'CLAUDE.md')), `${label}: the entrypoint stays broken`);
         // What validate says is what it says with no brief there at all.
         const after = await leji('validate', '--root', dir);
         fs.rmSync(path.join(dir, rel));
         assert.deepEqual(after, await leji('validate', '--root', dir), label);
         assert.equal(after.code, 0, `${label}: ${after.out}`);
      }
   });

   test(`scaffold layout: a link spelled by the path that was typed reaches a brief too (${command})`, async (t) => {
      if (process.platform === 'win32') return t.skip('a link needs a privilege here');
      const waiting = repo();
      const typed = throughALink(waiting);
      fs.symlinkSync(path.join(typed, BRIEF), path.join(waiting, 'CLAUDE.md'));
      const preview = await leji(command, '--dir', typed, '--yes', '--dry-run');
      const r = await leji(command, '--dir', typed, '--yes');
      assert.equal(preview.code, 0, preview.err);
      assert.ok(preview.out.includes(`   create      ${briefAt(2)}\n`), preview.out);
      assert.equal(r.code, 0, r.err);
      assertOwnBrief(waiting, briefAt(2));
      assert.ok(!stands(waiting, BRIEF) && !fs.existsSync(path.join(waiting, 'CLAUDE.md')), 'it stays broken');

      // The in-place check finds the workspace and `.gitignore` through such a link as well.
      const one =
         `".gitignore" and "${BRIEF}" are one file on disk, so adding the ".leji/" line would change the brief ` +
         'too; make them separate files and run again; nothing was written';
      const refused = 'refusing to write through a symlink that escapes the target: ".gitignore"';
      const rows: [string, string, string, string, string][] = [
         ['the workspace', '.gitignore', '.leji/work', 'notes', one],
         ['.gitignore', 'ignored', '.gitignore', 'ignored', refused],
      ];
      for (const [label, file, linkRel, target, error] of rows) {
         const dir = repo({ [file]: 'node_modules/\n' });
         const alias = throughALink(dir);
         const work = path.join(dir, file === 'ignored' ? '.leji/work' : 'notes');
         fs.mkdirSync(path.join(dir, '.leji'));
         fs.mkdirSync(work);
         fs.linkSync(path.join(dir, file), path.join(work, path.basename(BRIEF)));
         fs.symlinkSync(path.join(alias, target), path.join(dir, linkRel));
         for (const flags of [['--dry-run'], []]) {
            const ended = await leji(command, '--dir', alias, '--yes', ...flags);
            assert.deepEqual(ended, { code: 2, out: '', err: `leji: ${error}\n` }, label);
            assert.deepEqual(fs.readdirSync(work), [path.basename(BRIEF)], label);
            assert.ok(!stands(dir, 'leji.json') && !stands(dir, 'docs'), label);
            assert.equal(read(dir, file), 'node_modules/\n', label);
         }
      }
   });

   test(`scaffold layout: a brief that is one file with .gitignore ends the run (${command})`, async (t) => {
      const rows: [string, string, number][] = [
         ['the first name', BRIEF, 0o755],
         ['a numbered name with the first one free', briefAt(2), 0o755],
         ['another letter case', '.leji/work/Onboarding-Brief.md', 0o755],
      ];
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
         rows.push(['a folder that cannot be listed', BRIEF, 0o311]);
      } else t.diagnostic('the unlisted folder is not tried: this account lists any folder');
      for (const [label, rel, mode] of rows) {
         for (const text of ['node_modules/\n', 'node_modules/\r\n.leji/\r\n']) {
            const dir = repo({ '.gitignore': text, 'src/a.md': '# A\n' });
            const work = path.join(dir, '.leji', 'work');
            fs.mkdirSync(work, { recursive: true });
            fs.linkSync(path.join(dir, '.gitignore'), path.join(dir, rel));
            const before = files(dir);
            fs.chmodSync(work, mode);
            const preview = await leji(command, '--dir', dir, '--yes', '--dry-run');
            const r = await leji(command, '--dir', dir, '--yes');
            fs.chmodSync(work, 0o755);
            if (text.includes('.leji/')) {
               assert.equal(preview.code, 0, `${label}: ${preview.err}`);
               assert.equal(r.code, 0, `${label}: ${r.err}`);
               assertKept(dir, before, label);
               continue;
            }
            for (const { code, out, err } of [preview, r]) {
               assert.equal(code, 2, label);
               assert.equal(out, '', label);
               assert.equal(
                  err,
                  `leji: ".gitignore" and "${rel}" are one file on disk, so adding the ".leji/" line would change ` +
                     'the brief too; make them separate files and run again; nothing was written\n',
               );
            }
            assert.deepEqual(files(dir), before, label);
         }
      }
   });

   test(`scaffold layout: a file with more names ends the run where briefs cannot be seen (${command})`, async (t) => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('this account lists any folder');
      const line = 'adding the ".leji/" line';
      const redirect = 'writing the redirect';
      type Row = [string, string, number, string | null, string, string | null];
      const rows: Row[] = [
         ['a workspace that cannot be listed', '.leji/work', 0o311, briefAt(2), 'node_modules/\n', line],
         ['one whose files cannot be looked at', '.leji/work', 0o444, briefAt(2), 'node_modules/\n', line],
         ['another file of the team is the second name', '.leji/work', 0o311, 'copy', 'node_modules/\n', line],
         ['one name', '.leji/work', 0o311, null, 'node_modules/\n', null],
         ['the line is there', '.leji/work', 0o311, briefAt(2), '.leji/\n', null],
         ['no workspace', '.', 0o755, 'copy', 'node_modules/\n', null],
      ];
      if (command === 'adopt') {
         rows.push(
            ['an entrypoint', '.leji/work', 0o311, briefAt(2), '# Ours\n', redirect],
            ['an entrypoint with one name', '.leji/work', 0o311, null, '# Ours\n', null],
         );
      }
      for (const [label, closed, mode, second, text, act] of rows) {
         const file = text === '# Ours\n' ? 'CLAUDE.md' : '.gitignore';
         const dir = repo({ [file]: text });
         if (closed !== '.') fs.mkdirSync(path.join(dir, '.leji', 'work'), { recursive: true });
         if (second !== null) fs.linkSync(path.join(dir, file), path.join(dir, second));
         const before = files(dir);
         const flags = file === 'CLAUDE.md' ? ['--wire-adapters'] : [];
         fs.chmodSync(path.join(dir, closed), mode);
         const preview = await leji(command, '--dir', dir, '--yes', '--dry-run', ...flags);
         const r = await leji(command, '--dir', dir, '--yes', ...flags);
         fs.chmodSync(path.join(dir, closed), 0o755);
         if (act === null) {
            assert.equal(preview.code, 0, `${label}: ${preview.err}`);
            assert.equal(r.code, 0, `${label}: ${r.err}`);
            assertOwnBrief(dir, BRIEF);
            continue;
         }
         const err =
            `leji: "${file}" has more than one name on disk and not every file in ".leji/work" can be looked at, ` +
            `so ${act} could change an earlier brief; make that folder readable and run again; nothing was written\n`;
         assert.deepEqual(preview, { code: 2, out: '', err }, label);
         assert.deepEqual(r, { code: 2, out: '', err }, label);
         assert.deepEqual(files(dir), before, label);
      }

      // The folder above it is closed instead: whether the workspace can still be listed is
      // the system's to say, so either reason may be given.
      const dir = repo({ '.gitignore': 'node_modules/\n' });
      fs.mkdirSync(path.join(dir, '.leji', 'work'), { recursive: true });
      fs.linkSync(path.join(dir, '.gitignore'), path.join(dir, briefAt(2)));
      const before = files(dir);
      fs.chmodSync(path.join(dir, '.leji'), 0o311);
      const ended = [
         await leji(command, '--dir', dir, '--yes', '--dry-run'),
         await leji(command, '--dir', dir, '--yes'),
      ];
      fs.chmodSync(path.join(dir, '.leji'), 0o755);
      for (const { code, out, err } of ended) {
         assert.equal(code, 2);
         assert.equal(out, '');
         assert.match(err, /^leji: "\.gitignore" .* nothing was written\n$/);
      }
      assert.deepEqual(files(dir), before);
   });

   test(`scaffold layout: the guard is not written over a brief (${command})`, async (t) => {
      if (process.platform === 'win32') return t.skip('a link needs a privilege here');
      const bin = repo();
      fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
      for (const [label, to] of [
         ['the earlier brief', '../onboarding-brief.md'],
         ["this run's brief", '../onboarding-brief-2.md'],
         ['the earlier brief, by the path that was typed', null],
      ] as const) {
         const dir = repo({ [BRIEF]: EARLIER_BRIEF });
         const typed = throughALink(dir);
         const target = to ?? path.join(typed, BRIEF);
         fs.mkdirSync(path.join(dir, '.leji', 'work', 'hooks'));
         fs.symlinkSync(target, path.join(dir, GUARD));
         const preview = await leji(command, '--dir', typed, '--yes', '--dry-run');
         assert.equal(preview.code, 0, preview.err);
         assert.ok(preview.out.includes(`   create      ${briefAt(2)}\n`), preview.out);
         const r = await lejiAnswering(bin, [command, '--dir', typed, '--agent', 'claude']);
         assert.equal(r.code, 2, `${label}: ${r.out}`);
         assert.equal(r.err, `leji: ${overABrief(GUARD)}\n`, label);
         assert.equal(read(dir, BRIEF), EARLIER_BRIEF, label);
         assertOwnBrief(dir, briefAt(2));
         assert.equal(fs.readlinkSync(path.join(dir, GUARD)), target, label);
         assert.ok(!stands(dir, '.claude/settings.json'), label);
      }
   });

   test(`scaffold layout: settings that hold the guard are no reason to refuse it (${command})`, async (t) => {
      if (process.platform === 'win32') return t.skip('a link needs a privilege here');
      const dir = repo();
      const settings = path.join(dir, '.claude', 'settings.json');
      // The earlier run's guard; its settings are the file the earlier brief links to.
      ensureApprovalGuard(dir, 'docs/');
      fs.symlinkSync('../../.claude/settings.json', path.join(dir, BRIEF));
      const held = [fs.readFileSync(settings, 'utf8'), fs.lstatSync(settings).ino];
      const bin = repo();
      const log = path.join(bin, 'calls');
      fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
      const r = await lejiAnswering(bin, [command, '--dir', dir, '--agent', 'claude']);
      assert.equal(r.code, 0, r.out + r.err);
      assert.ok(r.out.includes('Onboarding guard already present in this repository; refreshed the script.\n'), r.out);
      assert.deepEqual([fs.readFileSync(settings, 'utf8'), fs.lstatSync(settings).ino], held);
      assert.equal(fs.readlinkSync(path.join(dir, BRIEF)), '../../.claude/settings.json');
      assert.ok(read(dir, GUARD).includes(`'${path.basename(briefAt(2))}'`), "the script is this run's");
      assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1), `Read ./${briefAt(2)} and follow it.`);
   });

   test(`scaffold layout: a workspace linked to a team folder keeps the team's file (${command})`, async (t) => {
      const dir = repo({ 'handbook/onboarding-brief.md': '# Ours\n', '.leji/mounts/held.md': 'Held.\n' });
      if (!link(t, path.join(dir, 'handbook'), path.join(dir, '.leji', 'work'), 'junction')) return;
      const { briefPath, notices } = await scaffold(command, dir);
      assert.equal(briefPath, briefAt(2));
      assert.deepEqual(notices, [earlierLine(2)]);
      assert.equal(read(dir, 'handbook/onboarding-brief.md'), '# Ours\n');
      assertOwnBrief(dir, briefAt(2));
   });

   test(`scaffold layout: a workspace the brief may not be written in is refused as before (${command})`, async (t) => {
      const outside = repo({ 'onboarding-brief.md': 'Theirs.\n' });
      const linkedTo = (target: (dir: string) => string) => (dir: string) =>
         fs.symlinkSync(target(dir), path.join(dir, '.leji', 'work'), 'junction');
      const rows: [string, RegExp, (dir: string) => void][] = [
         ['linked outside', /^leji: refusing to write through a symlink/, linkedTo(() => outside)],
         ['linked into mounts', /^leji: refusing to write/, linkedTo((dir) => path.join(dir, '.leji', 'mounts'))],
      ];
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
         rows.push(
            ['closed to writing', /EACCES/, (dir) => fs.mkdirSync(path.join(dir, '.leji/work'), 0o555)],
            ['closed', /^leji: refusing to write/, (dir) => fs.mkdirSync(path.join(dir, '.leji/work'), 0o000)],
         );
      } else t.diagnostic('the closed folder is not tried: this account writes in any folder');
      for (const [label, error, setup] of rows) {
         // What stands behind a workspace the brief is refused in decides no name.
         const dir = repo({ '.leji/mounts/onboarding-brief.md': 'Held.\n' });
         setup(dir);
         const preview = await leji(command, '--dir', dir, '--yes', '--dry-run');
         assert.equal(preview.code, 0, `${label}: ${preview.err}`);
         assert.ok(preview.out.includes(`   create      ${BRIEF}\n`), `${label}: ${preview.out}`);
         assert.ok(!preview.out.includes('onboarding-brief-') && !preview.out.includes('is taken'), label);
         const theirs = files(outside);
         const r = await leji(command, '--dir', dir, '--yes');
         assert.equal(r.code, 2, label);
         assert.match(r.err, error, label);
         assert.deepEqual(files(outside), theirs, label);
         assert.deepEqual(fs.readdirSync(path.join(dir, '.leji', 'mounts')), ['onboarding-brief.md'], label);
         fs.chmodSync(path.join(dir, '.leji', 'work'), 0o755); // so that it can be removed
      }
   });
}

test('scaffold layout: a brief that is one file with an entrypoint being converted ends the run', async (t) => {
   const guide = 'team/guide.md';
   const rows: [string, string, string, string[], boolean][] = [
      ['an entrypoint being converted', 'CLAUDE.md', '# Ours\n', ['--wire-adapters'], true],
      ['a redirect in the shorter form', 'CLAUDE.md', shortAdapterContent(BOOT), ['--wire-adapters'], true],
      ['an entrypoint left alone', 'CLAUDE.md', '# Ours\n', [], false],
      ['one that already redirects', 'CLAUDE.md', adapterContent(BOOT), ['--wire-adapters'], false],
   ];
   if (process.platform !== 'win32') {
      rows.push(['a document an entrypoint links to', guide, '# Ours\n', ['--wire-adapters'], false]);
   } else t.diagnostic('the linked document is not tried: a link needs a privilege here');
   for (const [label, rel, text, flags, refused] of rows) {
      const dir = repo({ [rel]: text });
      if (rel === guide) fs.symlinkSync(guide, path.join(dir, 'CLAUDE.md'));
      fs.mkdirSync(path.join(dir, '.leji', 'work'), { recursive: true });
      fs.linkSync(path.join(dir, rel), path.join(dir, BRIEF));
      const before = files(dir);
      const preview = await leji('adopt', '--dir', dir, '--yes', '--dry-run', ...flags);
      assert.deepEqual(files(dir), before, label);
      const r = await leji('adopt', '--dir', dir, '--yes', ...flags);
      if (!refused) {
         assert.equal(preview.code, 0, `${label}: ${preview.err}`);
         assert.equal(r.code, 0, `${label}: ${r.err}`);
         assertKept(dir, before, label);
         assertOwnBrief(dir, briefAt(2));
         continue;
      }
      const err =
         `leji: "CLAUDE.md" and "${BRIEF}" are one file on disk, so writing the redirect would change ` +
         'the brief too; make them separate files and run again; nothing was written\n';
      assert.deepEqual(preview, { code: 2, out: '', err }, label);
      assert.deepEqual(r, { code: 2, out: '', err }, label);
      assert.deepEqual(files(dir), before, label);
   }
});

test('scaffold layout: neither file of the guard is written over a brief', (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const settings = '.claude/settings.json';
   const escapes = (rel: string): string => `refusing to write through a symlink that escapes the target: "${rel}"`;
   // Each link is made from its name to its target, in a repository that has `notes/`.
   const rows: [string, [string, string][], string | null][] = [
      ['a name nothing stands at', [[GUARD, '../onboarding-brief-7.md']], overABrief(GUARD)],
      [
         'through a second link',
         [
            [GUARD, '../../../next'],
            ['next', BRIEF],
         ],
         overABrief(GUARD),
      ],
      [
         'a hooks folder that is a link',
         [
            ['.leji/work/hooks', '../../kept'],
            ['kept/approval-guard.mjs', `../${BRIEF}`],
         ],
         overABrief(GUARD),
      ],
      [
         'the file a brief links to',
         [
            [briefAt(3), '../../notes/a.json'],
            [GUARD, '../../../notes/a.json'],
         ],
         overABrief(GUARD),
      ],
      [
         'the settings, to the file a brief links to',
         [
            [briefAt(3), '../../notes/a.json'],
            [settings, '../notes/a.json'],
         ],
         overABrief(settings),
      ],
      ['the settings, to a brief', [[settings, `../${BRIEF}`]], escapes(settings)],
      ['the ignore file', [['.leji/.gitignore', 'work/onboarding-brief.md']], escapes('.leji/.gitignore')],
      [
         'the ignore file, to a name nothing stands at',
         [['.leji/.gitignore', 'work/onboarding-brief-7.md']],
         escapes('.leji/.gitignore'),
      ],
      ['elsewhere', [[GUARD, '../../../notes/a.json']], null],
      ['elsewhere in the workspace', [[GUARD, '../onboarding-brief.txt']], null],
   ];
   for (const [label, links, refused] of rows) {
      const dir = repo({ [BRIEF]: EARLIER_BRIEF, 'notes/a.json': '{}\n' });
      for (const [from, to] of links) {
         fs.mkdirSync(path.dirname(path.join(dir, from)), { recursive: true });
         fs.symlinkSync(to, path.join(dir, from));
      }
      if (refused === null) {
         assert.equal(ensureApprovalGuard(dir, 'docs/'), 'installed', label);
         assert.ok(read(dir, GUARD).startsWith('#!/usr/bin/env node'), label);
      } else {
         assert.throws(() => ensureApprovalGuard(dir, 'docs/'), { message: refused }, label);
         assert.equal(read(dir, 'notes/a.json'), '{}\n', label);
         assert.ok(!stands(dir, '.leji/work/onboarding-brief-7.md'), label);
         if (refused.includes(settings)) assert.ok(!stands(dir, GUARD), `${label}: no script is written`);
      }
      assert.equal(read(dir, BRIEF), EARLIER_BRIEF, label);
   }
});

test('scaffold layout: a script of the guard that needs no write is no reason to refuse it', (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const dir = repo({ 'notes/a.md': '# A\n' });
   const kept = path.join(dir, 'notes', 'guard.mjs');
   ensureApprovalGuard(dir, 'docs/');
   fs.renameSync(path.join(dir, GUARD), kept);
   fs.symlinkSync('../../../notes/guard.mjs', path.join(dir, GUARD));
   fs.symlinkSync('../../notes/guard.mjs', path.join(dir, briefAt(3)));
   const { ino } = fs.statSync(kept);
   assert.equal(ensureApprovalGuard(dir, 'docs/'), 'unchanged');
   assert.equal(fs.statSync(kept).ino, ino, 'the file is not written');
   // Another brief's name changes the script, so now it would be written.
   assert.throws(() => ensureApprovalGuard(dir, 'docs/', undefined, briefAt(2)), { message: overABrief(GUARD) });
   assert.equal(fs.statSync(kept).ino, ino);
});

// --- a page that cannot be written ---

const RULES = 'docs/governance/operating-rules.md';
const PAGE_REFUSED = (rel: string): string =>
   `leji: refusing to write through a symlink that escapes the target: "${rel}"\n`;
/** Every question of `leji init` answered with Enter. */
const ENTER = '\n'.repeat(20);

/** Every name under `dir`, folders included: a link with its target, a file with its bytes,
 * and any other entry, which a read could wait on, with its kind alone. */
const tree = (dir: string): string[] =>
   (fs.readdirSync(dir, { recursive: true }) as string[]).sort().map((rel) => {
      const at = path.join(dir, rel);
      const stat = fs.lstatSync(at);
      if (stat.isSymbolicLink()) return `${rel} -> ${fs.readlinkSync(at)}`;
      return `${rel} ${stat.isFile() ? fs.readFileSync(at, 'base64') : stat.isDirectory() ? 'folder' : 'other'}`;
   });

/** The CLI in a process of its own, over a repository of its own that `setup` lays out,
 * as a dry run and for real, `typedText` on its standard input. */
function dryAndReal(
   argv: string[],
   setup: (dir: string) => void,
   typedText = '',
): { what: string; code: number | null; out: string; err: string; same: boolean; dir: string }[] {
   return [['--dry-run'], []].map((flags) => {
      const dir = repo();
      setup(dir);
      const before = tree(dir);
      const r = spawnSync(process.execPath, [cli, ...argv, '--dir', dir, ...flags], {
         input: typedText,
         encoding: 'utf8',
      });
      const same = JSON.stringify(tree(dir)) === JSON.stringify(before);
      return { what: flags[0] ?? 'real', code: r.status, out: r.stdout, err: r.stderr, same, dir };
   });
}

/** Fail unless the dry run and the run both end at `rel` with nothing changed. */
function assertPageRefused(label: string, rel: string, runs: ReturnType<typeof dryAndReal>): void {
   for (const { what, code, err, same } of runs) {
      assert.deepEqual({ code, err, same }, { code: 2, err: PAGE_REFUSED(rel), same: true }, `${label}, ${what}`);
   }
}

const linkAt = (dir: string, rel: string, target: string): void => {
   fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
   fs.symlinkSync(target, path.join(dir, rel));
};

/** `command` over a repository with a page under docs/governance/, so that it plans the
 * operating rules: `init` asks, and `adopt` has an entrypoint to import. */
const overGovernance = (command: Command, setup: (dir: string) => void): ReturnType<typeof dryAndReal> =>
   dryAndReal(
      command === 'init' ? ['init'] : ['adopt', '--yes'],
      (dir) => {
         write(dir, 'docs/governance/notes.md', '# Notes\n');
         if (command === 'adopt') write(dir, 'AGENTS.md', '# Rules\n');
         setup(dir);
      },
      ENTER,
   );

for (const command of COMMANDS) {
   test(`scaffold layout: a folder at a page's name ends the run before its first write (${command})`, () => {
      const runs = overGovernance(command, (dir) => fs.mkdirSync(path.join(dir, RULES)));
      assertPageRefused('a folder', RULES, runs);
   });

   test(`scaffold layout: a repository folder that does not exist yet has no page to refuse (${command})`, async () => {
      const dir = path.join(repo(), 'new');
      const preview = await leji(command, '--dir', dir, '--yes', '--dry-run');
      assert.deepEqual([preview.code, preview.err], [0, '']);
      assert.ok(!fs.existsSync(dir), 'the preview makes no folder');
      const r = await leji(command, '--dir', dir, '--yes');
      assert.deepEqual([r.code, r.err], [0, '']);
      assert.ok(stands(dir, 'docs/boot-profile.md'));
   });

   test(`scaffold layout: a link at a page's name that leads to no page ends the run before its first write (${command})`, (t) => {
      if (process.platform === 'win32') return t.skip('a link needs a privilege here');
      const outside = repo({ 'there.md': '# Theirs\n', 'secret.md': 'Nobody reads this.\n' });
      const outputs = ['gone.md', ...['there.md', 'secret.md', 'missing.md'].map((n) => path.join(outside, n))].map(
         (target) => {
            const runs = overGovernance(command, (dir) => linkAt(dir, RULES, target));
            assertPageRefused(target, RULES, runs);
            return runs.map(({ out }) => out.replaceAll(/leji-scaffold-layout-\w+/gi, 'repo'));
         },
      );
      // What the outside file holds, and whether it is there, is told by nothing.
      for (const out of outputs.slice(1)) assert.deepEqual(out, outputs[1]);
   });
}

/** A chain of `n` links at `l000.md` and on, the last of them to `end`. */
function chain(dir: string, n: number, end: string): void {
   const hop = (i: number): string => `l${String(i).padStart(3, '0')}.md`;
   for (let i = 0; i < n; i++) linkAt(dir, hop(i), i === n - 1 ? end : hop(i + 1));
}

test('scaffold layout: init --yes ends before its first write at a page no write can make', (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const BOOT_PAGE = 'docs/boot-profile.md';
   const rows: [label: string, rel: string, setup: (dir: string) => void][] = [
      ['a broken boot profile', BOOT_PAGE, (d) => linkAt(d, BOOT_PAGE, 'gone.md')],
      ['a broken AGENTS.md', 'AGENTS.md', (d) => linkAt(d, 'AGENTS.md', 'nothing-here.md')],
      ['a link to itself', BOOT_PAGE, (d) => linkAt(d, BOOT_PAGE, 'boot-profile.md')],
      ['a link to a folder', 'AGENTS.md', (d) => (write(d, 'team/a.md', 'A\n'), linkAt(d, 'AGENTS.md', 'team'))],
      [
         'a link to a child of a file',
         BOOT_PAGE,
         (d) => (write(d, 'README.md', '# Ours\n'), linkAt(d, BOOT_PAGE, '../README.md/child.md')),
      ],
      ['a link to a child of leji.json', 'AGENTS.md', (d) => linkAt(d, 'AGENTS.md', 'leji.json/child.md')],
      // The run cannot create a file at a name where a link stands, so that file is not to come.
      ...['leji.json', '.gitignore'].map((earlier): (typeof rows)[number] => [
         `a broken link beside one at ${earlier} to the same missing file`,
         'AGENTS.md',
         (d) => (linkAt(d, earlier, 'missing.md'), linkAt(d, 'AGENTS.md', 'missing.md')),
      ]),
      ['a link to the index', BOOT_PAGE, (d) => linkAt(d, BOOT_PAGE, 'context-index.json')],
      ['a link to a page written later', BOOT_PAGE, (d) => linkAt(d, BOOT_PAGE, '../AGENTS.md')],
      [
         'a chain past the hop budget',
         'AGENTS.md',
         (d) => (chain(d, 255, 'leji.json'), linkAt(d, 'AGENTS.md', 'l000.md')),
      ],
      [
         'an entry of another kind',
         'AGENTS.md',
         (d) => assert.equal(spawnSync('mkfifo', [path.join(d, 'AGENTS.md')]).status, 0),
      ],
      [
         'the page before .gitignore',
         BOOT_PAGE,
         (d) => (linkAt(d, BOOT_PAGE, 'gone.md'), linkAt(d, '.gitignore', path.join(d, '..', 'elsewhere'))),
      ],
   ];
   for (const [label, rel, setup] of rows) assertPageRefused(label, rel, dryAndReal(['init', '--yes'], setup));
   const indexed = dryAndReal(['init', '--yes', '--level', 'indexed'], (d) =>
      linkAt(d, BOOT_PAGE, 'context-changelog.json'),
   );
   assertPageRefused('a link to the changelog', BOOT_PAGE, indexed);
});

test('scaffold layout: a page that a link gives, now or once the run has written it, is left alone', (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const rows: [label: string, argv: string[], rel: string, target: string][] = [
      ['AGENTS.md to the boot profile', ['init', '--yes'], 'AGENTS.md', 'docs/boot-profile.md'],
      ['the same, by adopt', ['adopt', '--yes'], 'AGENTS.md', 'docs/boot-profile.md'],
      ['the rules to the boot profile', ['init'], RULES, '../boot-profile.md'],
      ['the rules to leji.json', ['init'], RULES, '../../leji.json'],
      ['the rules to .gitignore', ['init'], RULES, '../../.gitignore'],
      ['the rules to a file of the repository', ['init'], RULES, '../../README.md'],
      ['a chain the walk follows', ['init', '--yes'], 'AGENTS.md', 'l000.md'],
   ];
   for (const [label, argv, rel, target] of rows) {
      const runs = dryAndReal(
         argv,
         (dir) => {
            write(dir, 'README.md', '# Ours\n');
            if (target === 'l000.md') chain(dir, 254, 'leji.json');
            linkAt(dir, rel, target);
         },
         ENTER,
      );
      for (const { what, code, err, same, dir } of runs) {
         assert.deepEqual({ code, err, same }, { code: 0, err: '', same: what === '--dry-run' }, `${label}, ${what}`);
         assert.equal(fs.readlinkSync(path.join(dir, rel)), target, label);
         assert.equal(read(dir, 'README.md'), '# Ours\n', label);
      }
   }
});

/** Fail unless the run came as far as its boot profile, so a refusal after it is the write's
 * own: an earlier one would leave the other spelling absent on any disk. */
function assertCameToTheWrite(dir: string, root: string, label: string): void {
   for (const rel of ['leji.json', `${root}boot-profile.md`]) assert.ok(stands(dir, rel), `${label}: ${rel} stands`);
}

for (const command of ['init', 'adopt']) {
   test(`scaffold layout: a context root linked to where no page can be made ends the run before its first write (${command})`, (t) => {
      if (process.platform === 'win32') return t.skip('a link needs a privilege here');
      const BOOT_PAGE = 'docs/boot-profile.md';
      for (const target of ['leji.json', '.gitignore', '.leji/mounts']) {
         for (const linked of [false, true]) {
            const runs = dryAndReal([command, '--yes'], (dir) => {
               if (target === '.leji/mounts') write(dir, '.leji/mounts/a.md', 'A\n');
               linkAt(dir, 'docs', target);
               if (linked) linkAt(dir, 'AGENTS.md', BOOT_PAGE);
            });
            assertPageRefused(`${target}${linked ? ', and AGENTS.md linked to its page' : ''}`, BOOT_PAGE, runs);
         }
      }
   });

   test(`scaffold layout: a context root linked to a folder, there or not, gets its pages (${command})`, (t) => {
      if (process.platform === 'win32') return t.skip('a link needs a privilege here');
      for (const target of ['kept', 'gone', 'LEJI.json']) {
         const runs = dryAndReal([command, '--yes'], (dir) => {
            if (target !== 'gone') write(dir, `${target}/ours.md`, 'Ours\n');
            linkAt(dir, 'docs', target);
            linkAt(dir, 'AGENTS.md', 'docs/boot-profile.md');
         });
         if (target === 'LEJI.json' && stands(runs[0]!.dir, 'leji.json')) {
            t.diagnostic('a folder at another letter case of leji.json is not tried: this disk folds letter case');
            continue;
         }
         for (const { what, code, err } of runs) assert.deepEqual([code, err], [0, ''], `${target}, ${what}`);
         assert.ok(stands(runs[1]!.dir, `${target}/boot-profile.md`), target);
      }
   });
}

test('scaffold layout: a page linked to another letter case of a file to come is as the disk takes it', (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const [preview, real] = dryAndReal(['init', '--yes'], (dir) => linkAt(dir, 'AGENTS.md', 'docs/BOOT-PROFILE.md'));
   assert.deepEqual([preview!.code, preview!.err, preview!.same], [0, '', true]);
   assertCameToTheWrite(real!.dir, 'docs/', 'another letter case');
   if (!stands(real!.dir, 'docs/BOOT-PROFILE.md')) {
      assert.deepEqual([real!.code, real!.err], [2, PAGE_REFUSED('AGENTS.md')], 'the write decides');
      return t.skip('this disk tells letter case apart');
   }
   assert.deepEqual([real!.code, real!.err], [0, '']);
});

test('scaffold layout: a page linked to another spelling of letters outside ASCII is as the disk takes it', (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const apart: string[] = [];
   for (const [label, root, target] of [
      ['another letter case', '\u00c9quipe/', '\u00e9quipe/boot-profile.md'],
      ['decomposed', '\u00c9quipe/', 'E\u0301quipe/boot-profile.md'],
      ['a root that folds to ASCII', 'doc\u212a/', 'dock/boot-profile.md'],
   ] as const) {
      const [preview, real] = dryAndReal(['init'], (dir) => linkAt(dir, 'AGENTS.md', target), typed({ root }));
      assert.deepEqual([preview!.code, preview!.err, preview!.same], [0, '', true], label);
      assertCameToTheWrite(real!.dir, root, label);
      if (stands(real!.dir, target)) assert.deepEqual([real!.code, real!.err], [0, ''], label);
      else {
         assert.deepEqual([real!.code, real!.err], [2, PAGE_REFUSED('AGENTS.md')], `${label}: the write decides`);
         apart.push(label);
      }
   }
   if (apart.length > 0) t.skip(`this disk tells two spellings apart: ${apart.join(', ')}`);
});

test('scaffold layout: a page linked to a file to come is left alone however many folders are missing above it', (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const dir = repo();
   // `docs` leads through 20 links to 9,000 folders, none of which stands.
   for (let n = 0; n < 20; n++) {
      const below = Array<string>(450).fill('a').join('/');
      linkAt(dir, n === 0 ? 'docs' : `k${n}`, n === 19 ? below : `k${n + 1}/${below}`);
   }
   for (const target of ['docs/boot-profile.md', 'docs/BOOT-PROFILE.md']) {
      fs.rmSync(path.join(dir, 'AGENTS.md'), { force: true });
      linkAt(dir, 'AGENTS.md', target);
      const r = spawnSync(process.execPath, [cli, 'init', '--yes', '--dry-run', '--dir', dir], { encoding: 'utf8' });
      assert.deepEqual([r.status, r.stderr], [0, ''], target);
   }
});

test('scaffold layout: what the look at the pages cannot tell is left to the write', (t) => {
   if (process.platform === 'win32') return t.skip('a link needs a privilege here');
   const outside = repo();
   const exists = 'leji: leji.json already exists here; init refuses to overwrite an existing layer\n';
   const agents = PAGE_REFUSED('AGENTS.md');
   const rows: [label: string, err: string, setup: (dir: string) => void][] = [
      ['a text that goes on after a file to come', agents, (d) => linkAt(d, 'AGENTS.md', 'leji.json/.')],
      [
         'a text that steps back from a file to come',
         agents,
         (d) => (write(d, 'README.md', '# Ours\n'), linkAt(d, 'AGENTS.md', 'leji.json/../README.md')),
      ],
      [
         "a file in leji's own folder",
         PAGE_REFUSED('docs/boot-profile.md'),
         (d) => (write(d, '.leji/mounts/a.md', 'A\n'), linkAt(d, 'docs/boot-profile.md', '../.leji/mounts/a.md')),
      ],
      ['a folder that links outside', PAGE_REFUSED('docs/boot-profile.md'), (d) => linkAt(d, 'docs', outside)],
      // The first page makes a folder of that name, so no file is made there.
      ['a context root that links to a page written later', agents, (d) => linkAt(d, 'docs', 'AGENTS.md')],
      [
         "a context root in leji's own folder, where its boot profile stands",
         PAGE_REFUSED('docs/boot-profile.md'),
         (d) => (write(d, '.leji/mounts/boot-profile.md', 'A\n'), linkAt(d, 'docs', '.leji/mounts')),
      ],
      ['a broken leji.json', exists, (d) => linkAt(d, 'leji.json', 'gone.json')],
      [
         "a folder at the brief's name in a workspace it may not use",
         PAGE_REFUSED(briefAt(2)),
         (d) => (write(d, '.leji/mounts/onboarding-brief.md/a.md', 'A\n'), linkAt(d, '.leji/work', 'mounts')),
      ],
   ];
   if (process.getuid?.() !== 0) {
      rows.push([
         'a link into a folder that cannot be looked in',
         agents,
         (d) => {
            write(d, 'shut/rules.md', '# Rules\n');
            linkAt(d, 'AGENTS.md', 'shut/rules.md');
            fs.chmodSync(path.join(d, 'shut'), 0o000);
         },
      ]);
   } else t.diagnostic('the shut folder is not tried: this account looks in any folder');
   for (const [label, err, setup] of rows) {
      const runs = [['--dry-run'], []].map((flags) => {
         const dir = repo();
         setup(dir);
         const r = spawnSync(process.execPath, [cli, 'init', '--yes', '--dir', dir, ...flags], { encoding: 'utf8' });
         if (stands(dir, 'shut')) fs.chmodSync(path.join(dir, 'shut'), 0o755);
         return [r.status, r.stderr, stands(dir, 'leji.json') && fs.lstatSync(path.join(dir, 'leji.json')).isFile()];
      });
      // The refusal is the write's own: the manifest is written before it, but where the
      // manifest is what cannot be written.
      const wrote = err !== exists;
      assert.deepEqual(
         runs,
         [
            [0, '', false],
            [2, err, wrote],
         ],
         label,
      );
   }
});

test('scaffold layout: a page that stands and cannot be read is no reason to refuse the preview', (t) => {
   if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('this account reads any file');
   const dir = repo({ 'docs/boot-profile.md': '# Ours\n' });
   fs.chmodSync(path.join(dir, 'docs', 'boot-profile.md'), 0o000);
   const r = spawnSync(process.execPath, [cli, 'init', '--yes', '--dry-run', '--dir', dir], { encoding: 'utf8' });
   assert.deepEqual([r.status, r.stderr], [0, '']);
   assert.ok(r.stdout.includes('   skip        docs/boot-profile.md\n'), r.stdout);
});

// --- imports ---

test('scaffold layout: an entrypoint is imported and wired into a layer whose names moved', async () => {
   const flows: [string, Command, boolean][] = [
      ['adopt imports it, then wires', 'adopt', true],
      ['adopt, then it is added and wired', 'adopt', false],
      ['init, then it is added and wired', 'init', false],
   ];
   for (const [label, command, present] of flows) {
      const dir = repo(EXISTING);
      const before = files(dir);
      if (present) write(dir, 'CLAUDE.md', 'Ask before a deploy.\n');
      await scaffold(command, dir);
      if (!present) write(dir, 'CLAUDE.md', 'Ask before a deploy.\n');

      const { notices, wired } = await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.deepEqual(notices, [], label);
      assert.deepEqual(wired, ['CLAUDE.md'], label);
      assertKept(dir, before, label);
      assert.ok(read(dir, 'docs/governance/imported-claude.md').includes('Ask before a deploy.'), label);
      assert.deepEqual(
         loadManifest(dir).manifest!.categories.governance,
         { indexes: ['docs/leji-context/guardrails.md'] },
         label,
      );
      assert.ok(read(dir, 'docs/leji-context-index.json').includes('docs/governance/imported-claude.md'), label);
      await assertValid(dir);
   }
});

const ARCHIVE = 'docs/governance/imported-agents.md';

/** Wires `AGENTS.md` where `archive` stands at its archive's name, and tells whether that
 * one counted. It stays as it is either way. */
async function archiveCounts(text: string | Buffer, archive: string | Buffer, what: string): Promise<boolean> {
   const dir = repo({ 'AGENTS.md': '# Rules\n' });
   await scaffold('adopt', dir);
   fs.writeFileSync(path.join(dir, 'AGENTS.md'), text);
   fs.writeFileSync(path.join(dir, ARCHIVE), archive);
   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(wired.wired, ['AGENTS.md'], what);
   const counts = wired.migrated.length === 0;
   assert.deepEqual(
      importedInto(dir).sort(),
      counts ? ['imported-agents.md'] : ['imported-agents-2.md', 'imported-agents.md'],
      what,
   );
   assert.deepEqual(fs.readFileSync(path.join(dir, ARCHIVE)), Buffer.from(archive), what);
   if (!counts) {
      const kept = fs.readFileSync(path.join(dir, 'docs/governance/imported-agents-2.md'));
      const words = Buffer.from(text).subarray(text.toString().startsWith('\ufeff') ? 3 : 0, -1);
      assert.ok(kept.includes(words), `${what}: the entrypoint's own bytes are kept`);
   }
   await assertValid(dir);
   return counts;
}

test('scaffold layout: an archive the released Python or Go CLI wrote counts as that archive', async () => {
   for (const { entrypoint, python, go } of releasedArchives) {
      for (const archive of new Set([python, go])) {
         const what = JSON.stringify([entrypoint, archive]);
         assert.ok(await archiveCounts(entrypoint, archive, what), what);
      }
   }
   // A checkout that converts line endings gives the archive CRLF on every line.
   const { entrypoint, python } = releasedArchives.find((a) => a.entrypoint.includes('\r\n'))!;
   assert.ok(await archiveCounts(entrypoint, python.replace(/\r?\n/g, '\r\n'), 'CRLF'));
});

test('scaffold layout: an archive with any other difference is not that archive', async () => {
   const { entrypoint, python } = releasedArchives.find((a) => a.entrypoint === '\ufeff# Rules\n')!;
   for (const [what, text, archive] of [
      ['another word', entrypoint, python.replace('# Rules', '# Rulez')],
      ['white space kept at the end', entrypoint, python.replace('# Rules', '# Rules\n')],
      ['a mark the entrypoint has not', '# Rules\n', python],
   ]) {
      assert.equal(await archiveCounts(text, archive, what), false, what);
   }
});

test('scaffold layout: an entrypoint is converted only where an archive holds its own bytes', async () => {
   const latin1 = Buffer.from('# Caf\xe9 rules\n', 'latin1');
   const literal = Buffer.from('# Use \ufffd here\n');
   // Each archive reads as the entrypoint does once a byte that is not UTF-8 reads as U+FFFD.
   const dir = repo({ 'AGENTS.md': '# Rules\n' });
   await scaffold('adopt', dir);
   const archiveOf = (body: Buffer): Buffer => {
      const [head, tail] = read(dir, ARCHIVE).split('# Rules\n');
      return Buffer.concat([Buffer.from(head), body, Buffer.from(tail)]);
   };
   for (const [what, text, body] of [
      ['a byte in the archive', literal, Buffer.from('# Use \xff here\n', 'latin1')],
      ['a byte in the entrypoint', latin1, Buffer.from('# Caf\ufffd rules\n')],
   ] as const) {
      assert.equal(await archiveCounts(text, archiveOf(body), what), false, what);
   }
   assert.ok(await archiveCounts(latin1, archiveOf(latin1), 'the same bytes'));
   // The import writes those bytes, in one step or in two.
   for (const steps of [[true], [false, true]]) {
      const own = repo();
      fs.writeFileSync(path.join(own, 'AGENTS.md'), latin1);
      for (const wireAdapters of steps) await adoptLayer({ dir: own, yes: true, wireAdapters });
      assert.deepEqual(importedInto(own), ['imported-agents.md']);
      assert.deepEqual(fs.readFileSync(path.join(own, ARCHIVE)), archiveOf(latin1));
      assert.equal(read(own, 'AGENTS.md'), adapterContent(BOOT));
      await assertValid(own);
   }
});

test('scaffold layout: an archive the wiring run writes over is not that archive', async () => {
   const INDEX = 'docs/context-index.json';
   const move = (dir: string, from: string, to: string): void =>
      fs.renameSync(path.join(dir, from), path.join(dir, to));
   const link = (dir: string, rel: string, to: string): void => fs.symlinkSync(to, path.join(dir, rel));
   const hardLink = (dir: string, rel: string, to: string): void =>
      fs.linkSync(path.join(dir, to), path.join(dir, rel));
   const indexAt = (dir: string, rel: string): void => {
      const manifest = JSON.parse(read(dir, 'leji.json'));
      write(dir, 'leji.json', JSON.stringify({ ...manifest, machine: { ...manifest.machine, indexPath: rel } }));
   };
   const counts = ['imported-agents.md'];
   const another = ['imported-agents-2.md', 'imported-agents.md'];
   const rows: [what: string, archives: string[], setup: (dir: string) => void][] = [
      ['a link to the index', another, (d) => (move(d, ARCHIVE, INDEX), link(d, ARCHIVE, '../context-index.json'))],
      ['a hard link to the index', another, (d) => (move(d, ARCHIVE, INDEX), hardLink(d, ARCHIVE, INDEX))],
      [
         'the index a link to it',
         another,
         (d) => (fs.rmSync(path.join(d, INDEX)), link(d, INDEX, 'governance/imported-agents.md')),
      ],
      ['the index at its name', another, (d) => indexAt(d, ARCHIVE)],
      [
         'the index to come at its name, in another letter case',
         ['imported-agents-2.md'],
         (d) => (fs.rmSync(path.join(d, ARCHIVE)), indexAt(d, 'docs/governance/Imported-Agents.md')),
      ],
      [
         'the index to come in its folder, by a link to it',
         ['imported-agents-2.md'],
         (d) => (
            fs.rmSync(path.join(d, ARCHIVE)),
            link(d, 'docs/other', 'governance'),
            indexAt(d, 'docs/other/Imported-Agents.md')
         ),
      ],
      [
         'the index to come in its folder to come, in another letter case',
         ['imported-agents-2.md'],
         (d) => (
            fs.rmSync(path.join(d, 'docs/governance'), { recursive: true }),
            indexAt(d, 'docs/Governance/Imported-Agents.md')
         ),
      ],
      [
         'a link to an entrypoint',
         [...another, 'imported-claude.md'],
         (d) => (move(d, ARCHIVE, 'CLAUDE.md'), link(d, ARCHIVE, '../../CLAUDE.md')),
      ],
      ['a hard link to an entrypoint', [...another, 'imported-claude.md'], (d) => hardLink(d, 'CLAUDE.md', ARCHIVE)],
      ['a link to a page of its own', counts, (d) => (move(d, ARCHIVE, 'docs/a.md'), link(d, ARCHIVE, '../a.md'))],
      ['a plain file under a linked docs/', counts, (d) => (move(d, 'docs', 'pages'), link(d, 'docs', 'pages'))],
   ];
   for (const [what, archives, setup] of rows) {
      const dir = repo({ 'AGENTS.md': '# Rules\n' });
      await scaffold('adopt', dir);
      const archive = read(dir, ARCHIVE);
      setup(dir);
      const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.ok(wired.wired!.includes('AGENTS.md'), what);
      assert.equal(read(dir, 'AGENTS.md'), adapterContent(BOOT), what);
      assert.equal(read(dir, `docs/governance/${archives[0]}`), archive, `${what}: the words are kept`);
      assert.deepEqual(importedInto(dir).sort(), archives, what);
   }
});

test('scaffold layout: an index to come in another folder leaves an archive its name', async () => {
   const dir = repo();
   await scaffold('init', dir);
   const index = 'docs/other/imported-agents.md';
   const manifest = JSON.parse(read(dir, 'leji.json'));
   const page: string = manifest.categories.governance.indexes[0];
   write(dir, 'leji.json', JSON.stringify({ ...manifest, machine: { ...manifest.machine, indexPath: index } }));
   fs.rmSync(path.join(dir, 'docs/context-index.json'));
   fs.mkdirSync(path.join(dir, 'docs/other'));
   write(dir, page, `# Guardrails\n\n\`\`\`leji-index\n- path: ${ARCHIVE}\n\`\`\`\n`);
   write(dir, 'AGENTS.md', '# Rules\n');
   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(wired.findings, []);
   assert.deepEqual(importedInto(dir), ['imported-agents.md']);
   assert.ok(read(dir, ARCHIVE).includes('# Rules\n'));
   assert.ok(read(dir, index).includes(ARCHIVE), 'the index is written where it was to come');
   await assertValid(dir);
});

test("scaffold layout: an entrypoint is leji's own redirect only by its bytes", async () => {
   // A boot profile whose name holds U+FFFD, which is what a byte that is not UTF-8 reads as.
   const boot = 'docs/\ufffd.md';
   for (const resuming of [true, false]) {
      for (const line of [adapterContent(boot), shortAdapterContent(boot)]) {
         const [before, after] = line.split('\ufffd').map((part) => Buffer.from(part));
         const damaged = Buffer.concat([before!, Buffer.from([0xff]), after!]);
         for (const entry of [damaged, Buffer.from(line), Buffer.from(`\ufeff\n${line}\n`)]) {
            const what = JSON.stringify([resuming, entry.toString('latin1')]);
            const dir = repo();
            await scaffold('init', dir);
            const profile = read(dir, BOOT);
            write(dir, boot, resuming ? profile : profile.replace('Resuming from a summary', 'Other'));
            write(dir, 'leji.json', read(dir, 'leji.json').replace(BOOT, boot));
            fs.writeFileSync(path.join(dir, 'AGENTS.md'), entry);
            const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
            const own = entry !== damaged;
            const calledFor = resuming ? adapterContent(boot) : shortAdapterContent(boot);
            assert.deepEqual(wired.wired, own && line === calledFor ? [] : ['AGENTS.md'], what);
            assert.deepEqual(wired.migrated, own ? [] : ['AGENTS.md'], what);
            assert.deepEqual(importedInto(dir), own ? [] : ['imported-agents.md'], what);
            if (own) continue;
            assert.ok(fs.readFileSync(path.join(dir, ARCHIVE)).includes(damaged.subarray(0, -1)), what);
            assert.equal(read(dir, 'AGENTS.md'), calledFor, what);
         }
      }
   }
});

// --- the five topic pages ---

/** What each topic page says, by category: its file, title, sentence and folder. */
type Page = [file: string, category: string, title: string, sentence: string, folder: string];
const SHARED_PAGES: Page[] = [
   [
      'engineering.md',
      'system',
      '\u{1f527} Engineering',
      'How it is built: the architecture and the constraints every change lives with.',
      'engineering',
   ],
   [
      'work.md',
      'practice',
      '\u{1f5c2}\ufe0f Work',
      'How work gets done here: the conventions and patterns that have proven out.',
      'work',
   ],
   [
      'guardrails.md',
      'governance',
      '\u{1f6e1}\ufe0f Guardrails',
      'What an agent may do on its own, what needs a person, and how this layer itself changes.',
      'governance',
   ],
];
const PAGES: Record<Mode, Page[]> = {
   team: [
      [
         'product.md',
         'domain',
         '\u{1f4e6} Product',
         'What the product is and what its words mean: the terms, the people it serves, and what it promises them.',
         'product',
      ],
      ...SHARED_PAGES,
   ],
   solo: [
      [
         'business.md',
         'domain',
         '\u{1f4bc} Business',
         'Who is behind this work and what it offers: the identity, the audience, the positioning and the words used for them.',
         'business',
      ],
      ...SHARED_PAGES,
   ],
};

/** Every file a run writes where nothing stands. */
const WRITTEN: Record<Mode, string[]> = {
   team: [
      '.leji/work/onboarding-brief.md',
      'AGENTS.md',
      'docs/agents/core.md',
      'docs/boot-profile.md',
      'docs/context-index.json',
      'docs/context/decisions.md',
      'docs/context/engineering.md',
      'docs/context/guardrails.md',
      'docs/context/product.md',
      'docs/context/work.md',
      'docs/decisions/0001-adopt-leji.md',
      'docs/engineering/invariants.md',
      'docs/governance/operating-rules.md',
      'docs/product/glossary.md',
      'docs/work/conventions.md',
      'leji.json',
   ],
   solo: [
      '.leji/work/onboarding-brief.md',
      'AGENTS.md',
      'docs/agents/core.md',
      'docs/boot-profile.md',
      'docs/business/glossary.md',
      'docs/business/identity.md',
      'docs/context-index.json',
      'docs/context/business.md',
      'docs/context/decisions.md',
      'docs/context/engineering.md',
      'docs/context/guardrails.md',
      'docs/context/work.md',
      'docs/decisions/0001-adopt-leji.md',
      'docs/engineering/invariants.md',
      'docs/governance/operating-rules.md',
      'docs/work/conventions.md',
      'docs/work/writing-style.md',
      'leji.json',
   ],
};
/** What the Guardrails page brings with it. */
const GUARDRAILS = ['docs/context/guardrails.md', 'docs/governance/operating-rules.md'];

const writtenBut = (mode: Mode, without: string[], and: string[] = []): string[] =>
   [...WRITTEN[mode].filter((rel) => !without.includes(rel)), ...and].sort();

/** The files a run added to `before`, without the two ignore files it keeps to itself. */
const added = (dir: string, before: Record<string, string>): string[] =>
   Object.keys(files(dir)).filter((rel) => !(rel in before) && !/^(\.leji\/)?\.gitignore$/.test(rel));

test('scaffold layout: each topic page holds its topic, its category and its folder', async () => {
   assert.deepEqual([WRITTEN.team.length, WRITTEN.solo.length], [16, 18]);
   for (const mode of MODES) {
      for (const command of COMMANDS) {
         const dir = repo();
         await scaffold(command, dir, { mode });
         for (const [file, category, title, sentence, folder] of PAGES[mode]) {
            assert.equal(
               read(dir, `docs/context/${file}`),
               `# ${title}\n\n${sentence}\n\nThis topic page is assigned to the \`${category}\` category in ` +
                  '`leji.json`. Content lives where it sits; the index block below declares what belongs to this ' +
                  `topic.\n\n\`\`\`leji-index\n- path: docs/${folder}/\n\`\`\`\n`,
            );
         }
         assert.equal(
            read(dir, 'docs/context/decisions.md'),
            fs.readFileSync(path.join(released, 'init', 'docs', 'context', 'decisions.md'), 'utf8'),
         );
         assert.deepEqual(loadManifest(dir).manifest!.categories, {
            ...Object.fromEntries(
               PAGES[mode].map(([file, category]) => [category, { indexes: [`docs/context/${file}`] }]),
            ),
            decisions: { indexes: ['docs/context/decisions.md'] },
         });
      }
   }
});

test('scaffold layout: the whole list of files a run writes', async () => {
   const own = 'Prefer small diffs.\n';
   const adoption = 'docs/decisions/0002-adopt-existing-agent-context.md';
   const rows: [string, Command[], Record<string, string>, (mode: Mode) => string[]][] = [
      ['nothing stands', ['init', 'adopt'], {}, (mode) => WRITTEN[mode]],
      [
         'an AGENTS.md to import',
         ['adopt'],
         { 'AGENTS.md': own },
         (mode) => writtenBut(mode, ['AGENTS.md'], [adoption, 'docs/governance/imported-agents.md']),
      ],
      [
         'a CLAUDE.md to import',
         ['adopt'],
         { 'CLAUDE.md': own },
         (mode) => writtenBut(mode, [], [adoption, 'docs/governance/imported-claude.md']),
      ],
      [
         'an AGENTS.md that already redirects',
         ['init', 'adopt'],
         { 'AGENTS.md': adapterContent(BOOT) },
         (mode) => writtenBut(mode, ['AGENTS.md']),
      ],
      [
         'a governance folder, and nothing to import',
         ['init', 'adopt'],
         { 'docs/governance/notes.md': '# Notes\n' },
         (mode) => writtenBut(mode, GUARDRAILS),
      ],
   ];
   for (const [label, commands, standing, want] of rows) {
      for (const command of commands) {
         for (const mode of MODES) {
            const dir = repo(standing);
            const before = files(dir);
            const { written } = await scaffold(command, dir, { mode });
            assert.deepEqual(written, want(mode), `${label}: ${command}, ${mode}`);
            assert.deepEqual(added(dir, before), want(mode), `${label}: ${command}, ${mode}`);
            assertKept(dir, before, label);
         }
      }
   }
});

test('scaffold layout: in an empty git repository the new layer passes its own checks', async () => {
   for (const command of COMMANDS) {
      for (const mode of MODES) {
         const dir = repo();
         initRepository(dir);
         const r = await leji(command, '--dir', dir, '--yes', '--mode', mode);
         assert.equal(r.code, 0, r.err);
         const root = command === 'adopt' ? ' (context root: docs/)' : '';
         const list = WRITTEN[mode].join('\n   ');
         assert.ok(r.out.includes(`Wrote ${WRITTEN[mode].length} files${root}:\n   ${list}\n\n`), r.out);
         assert.ok(!r.out.includes('already exists'), r.out);
         await assertValid(dir);
      }
   }
});

test('scaffold layout: the boot profile, the core profile and the brief name no document the run did not write', async () => {
   // The repository's own files and the names the brief gives as examples, which are no
   // document of the layer.
   const others = [
      '.github/copilot-instructions.md',
      '.leji/work/proposal.md',
      'Agent.md',
      'CLAUDE.md',
      'README.md',
      '_sidebar.md',
      'docs/architecture/overview.md',
   ];
   for (const command of COMMANDS) {
      for (const mode of MODES) {
         const dir = repo();
         const { written } = await scaffold(command, dir, { mode });
         const named = new Set<string>();
         for (const rel of [BOOT, 'docs/agents/core.md', BRIEF]) {
            for (const [name] of read(dir, rel).matchAll(/[\w.<>/-]+\.md\b/g)) {
               if (others.includes(name)) continue;
               named.add(name);
               // Named from the repository, from the context root, or beside its folder.
               assert.ok(
                  written.some((w) => w === name || w === `docs/${name}` || w.endsWith(`/${name}`)),
                  `${rel} names ${name} (${command}, ${mode})`,
               );
            }
         }
         assert.ok(named.has('docs/engineering/invariants.md'));
         for (const name of ['docs/business/identity.md', 'docs/work/writing-style.md', 'business/identity.md']) {
            assert.equal(named.has(name), mode === 'solo', name);
         }
         const routes = read(dir, BOOT).match(/→ `[^`]+`/g) ?? [];
         assert.deepEqual(
            routes,
            mode === 'solo' ? ['→ `docs/business/identity.md`', '→ `docs/work/writing-style.md`'] : [],
         );
         assert.ok(read(dir, 'docs/agents/core.md').includes(`requiredRead:\n  - ${BOOT}\n  - docs/governance/\n`));
      }
   }
});

// --- the questions about the categories ---

test('scaffold layout: Enter throughout gives the files of --yes, and a no leaves its page out', async () => {
   const questions = {
      team: ['domain', 'system', 'practice', 'governance'],
      solo: ['system', 'governance'],
   };
   for (const mode of MODES) {
      const dir = repo();
      const out = initAnswering(dir, {}, mode);
      assert.deepEqual(added(dir, {}), WRITTEN[mode]);
      const byDefault = repo();
      await scaffold('init', byDefault, { mode });
      for (const [file] of PAGES[mode]) {
         assert.equal(read(dir, `docs/context/${file}`), read(byDefault, `docs/context/${file}`));
      }
      assert.deepEqual(
         [...out.matchAll(/Map (\w+) \([^)]*\)\? \[(\w\/\w)\]: /g)].map(([, category, marker]) => [category, marker]),
         questions[mode].map((category) => [category, 'Y/n']),
      );
      assert.equal(times(out, ' [y/N]: '), 1, 'the level question alone defaults to no');

      const ungoverned = repo();
      initAnswering(ungoverned, { governance: 'n' }, mode);
      assert.deepEqual(added(ungoverned, {}), writtenBut(mode, GUARDRAILS));
      assert.ok(read(ungoverned, 'docs/agents/core.md').includes(`requiredRead:\n  - ${BOOT}\n  - docs/decisions/\n`));
      await assertValid(ungoverned);
   }
   const unpracticed = repo();
   initAnswering(unpracticed, { practice: 'n' });
   assert.deepEqual(added(unpracticed, {}), writtenBut('team', ['docs/context/work.md', 'docs/work/conventions.md']));
   await assertValid(unpracticed);
});

test('scaffold layout: the white space round an answer is what String.trim takes for it', () => {
   for (const [answer, mapped] of [
      ['\ufeffyes', true],
      ['y\u00a0', true],
      ['\ufeff', true],
      ['\u0085', false],
      ['\u001c', false],
      ['\u0085yes', false],
   ] as const) {
      const dir = repo({ 'docs/governance/notes.md': '# Notes\n' });
      initAnswering(dir, { governance: answer });
      assert.equal(stands(dir, 'docs/context/guardrails.md'), mapped, JSON.stringify(answer));
   }
   for (const [answer, root] of [
      ['\ufeffkb', 'kb/'],
      ['\ufeff', 'docs/'],
      ['kb\u0085', 'kb\u0085/'],
   ]) {
      const dir = repo();
      initAnswering(dir, { root: answer });
      assert.equal(JSON.parse(read(dir, 'leji.json')).rootPath, root, JSON.stringify(answer));
   }
});

test('scaffold layout: a typed line ends at LF alone', () => {
   for (const [answer, mapped] of [
      ['\rn', false],
      ['\u2028n', false],
      ['\u2029n', false],
      ['\u0085n', false],
      ['y\r', true],
      ['\u2028y\u2029', true],
   ] as const) {
      const dir = repo({ 'docs/governance/notes.md': '# Notes\n' });
      initAnswering(dir, { governance: answer, root: '\u2028docs', description: 'a\rb\u2028c\u2029d' });
      assert.equal(stands(dir, 'docs/context/guardrails.md'), mapped, JSON.stringify(answer));
      assert.equal(JSON.parse(read(dir, 'leji.json')).description, 'a\rb\u2028c\u2029d');
   }
});

test('scaffold layout: typed input is read whole, however it arrives', async () => {
   const answers = Buffer.from('caf\u00e9\n' + '\n'.repeat(8) + 'yes');
   const split = answers.indexOf(0xa9);
   const dir = repo();
   const child = spawn(process.execPath, [cli, 'init', '--dir', dir, '--mode', 'team'], {
      stdio: ['pipe', 'pipe', 'inherit'],
   });
   // The first question has been asked, so the next bytes find the reader waiting.
   child.stdout.once('data', () => {
      child.stdin.write(answers.subarray(0, split));
      setTimeout(() => child.stdin.end(answers.subarray(split)), 200);
   });
   child.stdout.resume();
   const [code] = await once(child, 'close');
   assert.equal(code, 0);
   const manifest = JSON.parse(read(dir, 'leji.json'));
   assert.equal(manifest.name, 'caf\u00e9');
   assert.equal(manifest.conformance.claimedLevel, 'indexed');
});

test('scaffold layout: a work folder that stands is left alone by adopt, whether it imports or not', async () => {
   for (const imported of [false, true]) {
      for (const mode of MODES) {
         const dir = repo({ 'docs/work/conventions.md': '# How we work\n' });
         if (imported) write(dir, 'AGENTS.md', 'Prefer small diffs.\n');
         const before = files(dir);
         const { notices } = await adoptLayer({ dir, yes: true, mode });
         assert.deepEqual(notices, [
            'docs/work/ already exists and is left outside the layer; docs/leji-work/ is used instead. ' +
               'To include it, add it to docs/context/work.md.',
         ]);
         assertKept(dir, before);
         assert.ok(stands(dir, 'docs/leji-work/conventions.md'));
         assert.ok(read(dir, 'docs/context/work.md').endsWith('```leji-index\n- path: docs/leji-work/\n```\n'));
         assert.ok(!read(dir, 'docs/context-index.json').includes('"docs/work/'));
      }
   }
});

// --- what stands where Guardrails keeps its documents ---

/** The ways a run comes to the governance category: what it runs, the answer it gives to
 * the governance question, and whether an entrypoint stands to be imported. */
const WAYS: { label: string; command: Command; answer?: string; imports?: boolean }[] = [
   { label: 'init --yes', command: 'init' },
   { label: 'adopt --yes, nothing to import', command: 'adopt' },
   { label: 'a typed yes', command: 'init', answer: 'y' },
   { label: 'Enter', command: 'init', answer: '' },
   { label: 'adopt --yes over an AGENTS.md', command: 'adopt', imports: true },
];

interface AtGovernance {
   /** What stands, as the line about it spells it: with a slash where it is a real
    * directory. Null where nothing stands. */
   standing: string | null;
   setup: (dir: string, t: TestContext) => boolean;
   /** A line printed before it, about another folder. */
   before?: string;
   /** Files the run writes under another name for that folder. */
   renamed?: (rel: string) => string;
   /** The listing of the context root fails, so the filesystem's lookup alone finds it. */
   unlisted?: boolean;
}

const holding =
   (standing: Record<string, string>) =>
   (dir: string): boolean => {
      for (const [rel, text] of Object.entries(standing)) write(dir, rel, text);
      return true;
   };
const linkedTo =
   (target: string) =>
   (dir: string, t: TestContext): boolean => {
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      return link(t, target, path.join(dir, 'docs', 'governance'));
   };

/** A module for `node --import` under which the first listing of `folder` fails. */
const firstListingFails = (folder: string): string =>
   'data:text/javascript,' +
   encodeURIComponent(
      `import fs from 'node:fs'; const list = fs.readdirSync; let failed = false;
       fs.readdirSync = (at, ...rest) => {
          if (at !== ${JSON.stringify(folder)} || failed) return list(at, ...rest);
          failed = true;
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
       };`,
   );

const mappedLine = 'docs/governance/ already exists and is selected for the governance category; check what it holds.';
const leftLine = (rel: string): string =>
   `${rel} already exists and is left outside the layer; no Guardrails page is written.` +
   (rel.endsWith('/') ? ' To include it, list it in an index page and map that page to governance in leji.json.' : '');
const refusal = (rel: string): string =>
   `leji: ${rel.replace(/\/$/, '')} already exists, and leji adopt puts imported entrypoints in docs/governance/. ` +
   'Rename or move it, then run the command again. Nothing was written.\n';

/** Run every way of `ways` over `at`, each under --dry-run and then for real, and hold what
 * it printed and wrote to the rule. */
async function assertGovernance(t: TestContext, at: AtGovernance, ways = WAYS): Promise<void> {
   for (const { label, command, answer, imports = false } of ways) {
      const dir = repo();
      if (!at.setup(dir, t)) return;
      if (imports) write(dir, 'AGENTS.md', 'Prefer small diffs.\n');
      const before = files(dir);
      const go = (...flags: string[]): { code: number | null; out: string; err: string } => {
         const preload = at.unlisted ? ['--import', firstListingFails(path.join(dir, 'docs'))] : [];
         const args = [...preload, cli, command, '--dir', dir, ...(answer === undefined ? ['--yes'] : []), ...flags];
         const r = spawnSync(process.execPath, args, {
            input: answer === undefined ? '' : typed({ governance: answer }),
            encoding: 'utf8',
         });
         return { code: r.status, out: r.stdout, err: r.stderr };
      };
      const whole = at.standing === 'docs/governance/' && !at.unlisted;
      const preview = go('--dry-run');
      assert.deepEqual(files(dir), before, `${label}: the preview writes nothing`);

      if (imports && at.standing !== null && !whole) {
         for (const r of [preview, go('--dry-run', '--json'), go('--json'), go()]) {
            assert.deepEqual(r, { code: 2, out: '', err: refusal(at.standing) }, label);
            assert.deepEqual(files(dir), before, `${label}: nothing is written`);
         }
         continue;
      }

      const asked = answer !== undefined || imports;
      const mapped = at.standing === null || (whole && asked);
      const lines = at.before === undefined ? [] : [at.before];
      if (at.standing !== null) lines.push(mapped ? mappedLine : leftLine(at.standing));
      const r = go();
      for (const [run, start, end] of [
         [preview, '(left untouched).\n\n', '\n\nNo files written'],
         [r, '   leji.json\n\n', '\n\n'],
      ] as const) {
         assert.equal(run.code, 0, run.out + run.err);
         if (lines.length > 0) assert.ok(run.out.includes(start + lines.join('\n') + end), `${label}: ${run.out}`);
         assert.equal(times(run.out, 'already exists'), lines.length, `${label}: ${run.out}`);
      }
      assertKept(dir, before, label);
      const want = writtenBut(
         'team',
         [...(mapped ? [] : GUARDRAILS), ...(imports ? ['AGENTS.md'] : [])],
         imports ? ['docs/decisions/0002-adopt-existing-agent-context.md', 'docs/governance/imported-agents.md'] : [],
      );
      assert.deepEqual(added(dir, before), want.map(at.renamed ?? ((rel) => rel)).sort(), label);
      assert.deepEqual(
         loadManifest(dir).manifest!.categories.governance,
         mapped ? { indexes: ['docs/context/guardrails.md'] } : undefined,
         label,
      );
      if (mapped) {
         assert.ok(read(dir, 'docs/context/guardrails.md').endsWith('```leji-index\n- path: docs/governance/\n```\n'));
      }
      assert.ok(
         read(dir, 'docs/agents/core.md').includes(
            `requiredRead:\n  - ${BOOT}\n  - docs/${mapped ? 'governance' : 'decisions'}/\n`,
         ),
         label,
      );
      // A team's note is in the index exactly where its folder is selected.
      const indexed = JSON.parse(read(dir, 'docs/context-index.json')).entries.map((e: { path: string }) => e.path);
      const notes = Object.keys(before).filter((rel) => rel.endsWith('/notes.md'));
      assert.deepEqual(
         indexed.filter((rel: string) => notes.includes(rel)),
         mapped ? notes : [],
         label,
      );
      if (!imports) {
         await assertValid(dir);
         continue;
      }
      assert.equal((await leji('index', '--check', '--root', dir)).code, 0, label);
      assert.ok(indexed.includes('docs/governance/imported-agents.md'), label);
      const draft = JSON.parse((await leji('validate', '--root', dir, '--json')).out);
      assert.deepEqual(
         draft.findings
            .filter((f: { severity: string }) => f.severity === 'error')
            .map((f: { rule: string; path: string }) => [f.rule, f.path]),
         [['vendor-adapter-redirect', 'AGENTS.md']],
         label,
      );
      await adoptLayer({ dir, yes: true, wireAdapters: true });
      await assertValid(dir);
   }
}

const besideWork = {
   before:
      'docs/work/ already exists and is left outside the layer; docs/leji-work/ is used instead. ' +
      'To include it, add it to docs/context/work.md.',
   renamed: (rel: string) => rel.replace('docs/work/', 'docs/leji-work/'),
};

const AT_GOVERNANCE: [string, AtGovernance][] = [
   ['nothing', { standing: null, setup: () => true }],
   ['a plain folder', { standing: 'docs/governance/', setup: holding({ 'docs/governance/notes.md': '# Notes\n' }) }],
   ['a file', { standing: 'docs/governance', setup: holding({ 'docs/governance': 'a file\n' }) }],
   [
      'a link to a folder another line leaves outside',
      {
         standing: 'docs/governance',
         setup: (dir, t) => holding({ 'docs/work/notes.md': '# Notes\n' })(dir) && linkedTo('work')(dir, t),
         ...besideWork,
      },
   ],
   ['a link to nothing', { standing: 'docs/governance', setup: linkedTo('nothing-here.md') }],
   [
      'a link to nothing in a folder that is missing',
      { standing: 'docs/governance', setup: linkedTo('missing/folder') },
   ],
   [
      'a folder only the lookup finds',
      {
         standing: 'docs/governance',
         setup: holding({ 'docs/governance/notes.md': '# Notes\n' }),
         unlisted: true,
      },
   ],
   [
      'a file in another letter case',
      { standing: 'docs/GOVERNANCE', setup: holding({ 'docs/GOVERNANCE': 'a file\n' }) },
   ],
];

for (const [what, at] of AT_GOVERNANCE) {
   test(`scaffold layout: at the governance folder: ${what}`, (t) => assertGovernance(t, at));
}

// `adopt` alone imports; `init` meets the same folder by each of its answers.
for (const command of COMMANDS) {
   test(`scaffold layout: a governance folder in another letter case is left outside, and refuses an import (${command})`, (t) =>
      assertGovernance(
         t,
         { standing: 'docs/Governance/', setup: holding({ 'docs/Governance/notes.md': '# Notes\n' }) },
         WAYS.filter((way) => way.command === command),
      ));
}

test('scaffold layout: a junction at governance gets the short line', async (t) => {
   if (process.platform !== 'win32') return t.skip('only Windows has junctions');
   const setup = (dir: string): boolean => {
      write(dir, 'docs/work/notes.md', '# Notes\n');
      fs.symlinkSync(path.join(dir, 'docs', 'work'), path.join(dir, 'docs', 'governance'), 'junction');
      return true;
   };
   await assertGovernance(t, { standing: 'docs/governance', setup, ...besideWork });
});

test('scaffold layout: a governance folder beside one in another letter case', async (t) => {
   if (stands(repo({ Docs: 'a file\n' }), 'docs')) return t.skip('this disk folds letter case');
   const other = 'docs/Governance/';
   const standing = { [`${other}ours.md`]: '# Ours\n', 'docs/governance/notes.md': '# Notes\n' };
   const byDefault = repo(standing);
   assert.deepEqual((await initLayer({ dir: byDefault, yes: true })).notices, [
      leftLine(other),
      leftLine('docs/governance/'),
   ]);
   const lines =
      `${other} already exists and is left outside the layer; docs/governance/ is used instead. ` +
      `To include it, add it to docs/context/guardrails.md.\n${mappedLine}`;
   const asked = repo(standing);
   assert.ok(initAnswering(asked, { governance: 'y' }).includes(`   leji.json\n\n${lines}\n\n`));
   const adopted = repo({ ...standing, 'AGENTS.md': 'Prefer small diffs.\n' });
   assert.equal((await adoptLayer({ dir: adopted, yes: true })).notices.join('\n'), lines);
   for (const dir of [asked, adopted]) assert.ok(!read(dir, 'docs/context-index.json').includes(`${other}ours.md`));
});

test('scaffold layout: a no to governance says nothing of the folder that stands', () => {
   const dir = repo({ 'docs/governance/notes.md': '# Notes\n' });
   const before = files(dir);
   assert.ok(!initAnswering(dir, { governance: 'n' }).includes('already exists'));
   assert.deepEqual(added(dir, before), writtenBut('team', GUARDRAILS));
});

test('scaffold layout: the last line of a kept boot profile names a governance folder left outside', async () => {
   const dir = repo({
      'docs/boot-profile.md': '# Ours\n',
      'docs/engineering/a.md': '# A\n',
      'docs/governance/notes.md': '# Notes\n',
      'docs/decisions/0001-use-postgres.md': '# Use Postgres\n',
   });
   const { notices } = await initLayer({ dir, yes: true });
   assert.equal(notices.length, 4);
   assert.equal(notices[1], leftLine('docs/governance/'));
   assert.equal(
      notices[3],
      'docs/boot-profile.md already exists and is kept as the boot profile. It may point to files outside the ' +
         'layer: docs/engineering/, docs/governance/, docs/decisions/.',
   );
   const asked = repo({ 'docs/boot-profile.md': '# Ours\n', 'docs/governance/notes.md': '# Notes\n' });
   const out = initAnswering(asked, { governance: 'y' });
   assert.ok(out.includes(`   leji.json\n\n${mappedLine}\n\n`), 'a selected folder is not outside');
});

test('scaffold layout: a layer without Guardrails is wired with the governance page 1.5.3 wrote', async () => {
   const page = fs.readFileSync(path.join(released, 'adopt', 'docs', 'context', 'governance.md'), 'utf8');
   for (const [standing, contextDir] of [
      [{}, 'docs/context/'],
      [{ 'docs/context/ours.md': '# Ours\n' }, 'docs/leji-context/'],
   ] as const) {
      for (const command of COMMANDS) {
         const dir = repo({ ...standing, 'docs/governance/notes.md': '# Notes\n' });
         await scaffold(command, dir);
         assert.ok(!stands(dir, `${contextDir}guardrails.md`));
         write(dir, 'CLAUDE.md', 'Ask before a deploy.\n');
         const { wired } = await adoptLayer({ dir, yes: true, wireAdapters: true });
         assert.deepEqual(wired, ['CLAUDE.md']);
         assert.equal(read(dir, `${contextDir}governance.md`), page);
         assert.ok(!stands(dir, `${contextDir}guardrails.md`));
         assert.deepEqual(importedInto(dir), ['imported-claude.md']);
         await assertValid(dir);
      }
   }
});
