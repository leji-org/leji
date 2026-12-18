import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addAgent, initLayer, loadManifest, validateLayer } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';

// `profile-read-missing`: a `requiredRead` entry that names nothing in the layer is a
// warning at the profile that lists it. An entry resolves the way an index entry does,
// so several cases here put one spelling in both places and compare the verdicts. Each
// case edits a temp copy of the minimal layer; links are planted after the copy, so no
// copy helper ever meets a symlink.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const CORE = 'docs/agents/core.md';
const DOMAIN_INDEX = 'docs/context/domain.md';

const temps: string[] = [];

function tmpdir(prefix: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function minimalLayer(): string {
   const dir = tmpdir('leji-profile-read-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   return dir;
}

/** A directory outside every layer, holding a file and a directory a link can name. */
function outside(): string {
   const dir = tmpdir('leji-profile-read-out-');
   fs.writeFileSync(path.join(dir, 'file.md'), '# Outside\n');
   fs.mkdirSync(path.join(dir, 'dir'));
   fs.writeFileSync(path.join(dir, 'dir', 'y.md'), '# Outside\n');
   return dir;
}

function writeFile(dir: string, rel: string, text: string): void {
   const at = path.join(dir, rel);
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.writeFileSync(at, text);
}

/** Replace whatever stands at `rel` with a symlink to `target`. */
function link(dir: string, rel: string, target: string): void {
   const at = path.join(dir, rel);
   fs.rmSync(at, { recursive: true, force: true });
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.symlinkSync(target, at);
}

function setManifest(dir: string, edit: (m: Record<string, unknown>) => void): void {
   const p = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(p, 'utf8'));
   edit(m);
   fs.writeFileSync(p, JSON.stringify(m, null, 2) + '\n');
}

interface Profile {
   id: string;
   role?: string;
   inherits?: string;
   reads?: string[];
   /** Whether to write `mustAskWhen`; by default only a profile that inherits omits it. */
   ask?: boolean;
}

/** A profile whose entries are written as JSON strings, which YAML reads as double-quoted
 * scalars, so an escape (`\u0000`, `\ud800`) reaches the frontmatter parser as authored. */
function writeProfile(dir: string, rel: string, p: Profile): void {
   const lines = ['---', `id: ${p.id}`, `name: ${p.id}`, `role: ${p.role ?? (p.inherits ? 'reviewer' : 'core')}`];
   if (p.inherits) lines.push(`inherits: ${p.inherits}`);
   if (p.reads) lines.push('requiredRead:', ...p.reads.map((r) => `  - ${JSON.stringify(r)}`));
   if (p.ask ?? !p.inherits) lines.push('mustAskWhen:', '  - the change is destructive or hard to reverse');
   lines.push('---', '', `# ${p.id}`, '');
   writeFile(dir, rel, lines.join('\n'));
}

/** The domain index listing `entries` alone. Written as UTF-8 bytes, so a NUL in an
 * entry is a 0x00 byte in the file, as an author's editor would leave it. */
function writeDomainIndex(dir: string, entries: string[]): void {
   const block = entries.map((e) => `- path: ${e}\n`).join('');
   fs.writeFileSync(
      path.join(dir, DOMAIN_INDEX),
      Buffer.from(`# Domain context\n\n\`\`\`leji-index\n${block}\`\`\`\n`),
   );
}

interface Read {
   path: string | undefined;
   message: string;
}

const at = (rel: string, entry: string, tail: string): Read => ({
   path: rel,
   message: `requiredRead entry "${entry}" ${tail}`,
});

type Findings = ReturnType<typeof validateLayer>['findings'];

const readsIn = (findings: Findings): Read[] =>
   findings.filter((f) => f.rule === 'profile-read-missing').map((f) => ({ path: f.path, message: f.message }));

const readsOf = (dir: string): Read[] => readsIn(validateLayer(dir).findings);

/** The tail of the one finding whose message opens with `prefix`, or null when there is none. */
function tailAfter(found: { message: string }[], prefix: string): string | null {
   assert.ok(found.length <= 1, `at most one finding: ${JSON.stringify(found)}`);
   if (found.length === 0) return null;
   assert.ok(found[0].message.startsWith(prefix), found[0].message);
   return found[0].message.slice(prefix.length);
}

/** The verdict the domain index gives `entry`, in the words a `requiredRead` entry
 * would get: an empty directory still resolved, and the index's markdown test is its
 * own, so a file is a finding only where the authored `/` says it should be a directory. */
function indexTail(findings: Findings, entry: string): string | null {
   const found = findings.filter((f) => f.path === DOMAIN_INDEX && f.rule.startsWith('index-entry-'));
   if (found.length === 1 && found[0].rule === 'index-entry-empty') return null;
   if (found.length === 1 && found[0].rule === 'index-entry-not-markdown') {
      assert.equal(found[0].message, `entry "${entry}" is not a markdown file`);
      return entry.endsWith('/') ? 'is not a directory' : null;
   }
   return tailAfter(found, `entry "${entry}" `);
}

function readTail(findings: Findings, entry: string): string | null {
   const found = findings.filter((f) => f.path === CORE && f.rule === 'profile-read-missing');
   return tailAfter(found, `requiredRead entry "${entry}" `);
}

test('an entry that leaves the root through a link is the escape, never present and never missing', () => {
   const dir = minimalLayer();
   const out = outside();
   link(dir, 'docs/out-file.md', path.join(out, 'file.md'));
   link(dir, 'docs/out-dir', path.join(out, 'dir'));
   link(dir, 'docs/dangle-out.md', path.join(out, 'missing.md'));
   link(dir, 'docs/dangle-in.md', 'never-created.md');
   writeProfile(dir, CORE, {
      id: 'core',
      reads: ['docs/out-file.md', 'docs/out-dir/', 'docs/dangle-out.md', 'docs/dangle-in.md'],
   });
   assert.deepEqual(readsOf(dir), [
      at(CORE, 'docs/dangle-in.md', 'does not exist'),
      at(CORE, 'docs/dangle-out.md', 'escapes the layer root'),
      at(CORE, 'docs/out-dir/', 'escapes the layer root'),
      at(CORE, 'docs/out-file.md', 'escapes the layer root'),
   ]);
});

test('a profile bound only through the agents map is judged at its declared path, and a bound profile in the profiles directory once', () => {
   const dir = minimalLayer();
   setManifest(dir, (m) => {
      m.agents = { reviewer: 'roles/reviewer.md', core: CORE };
   });
   writeProfile(dir, 'roles/reviewer.md', {
      id: 'reviewer',
      role: 'reviewer',
      reads: ['docs/boot-profile.md', 'docs/missing-review.md'],
   });
   writeProfile(dir, CORE, { id: 'core', reads: ['docs/missing-core.md'] });
   assert.deepEqual(readsOf(dir), [
      at(CORE, 'docs/missing-core.md', 'does not exist'),
      at('roles/reviewer.md', 'docs/missing-review.md', 'does not exist'),
   ]);
});

test('a profile the schema refuses is not judged', () => {
   const dir = minimalLayer();
   writeProfile(dir, 'docs/agents/no-ask.md', {
      id: 'no-ask',
      role: 'reviewer',
      reads: ['docs/missing-a.md'],
      ask: false,
   });
   writeProfile(dir, 'docs/agents/climbs.md', {
      id: 'climbs',
      role: 'reviewer',
      reads: ['../outside.md', 'docs/missing-b.md'],
   });
   writeProfile(dir, CORE, { id: 'core', reads: ['docs/missing-c.md'] });
   const findings = validateLayer(dir).findings;
   assert.deepEqual(readsIn(findings), [at(CORE, 'docs/missing-c.md', 'does not exist')]);
   // How many errors one violation raises is the schema engine's own business, so only their presence is pinned.
   for (const rel of ['docs/agents/no-ask.md', 'docs/agents/climbs.md']) {
      assert.ok(
         findings.some((f) => f.rule === 'profile-frontmatter' && f.path === rel),
         `${rel} keeps its profile-frontmatter error`,
      );
   }
});

test('each profile answers for the entries it lists, and an inherited entry is reported at the base only', () => {
   const dir = minimalLayer();
   writeProfile(dir, CORE, { id: 'core', reads: ['docs/missing-shared.md'] });
   writeProfile(dir, 'docs/agents/adds.md', {
      id: 'adds',
      inherits: 'core',
      reads: ['docs/missing-shared.md', 'docs/missing-own.md'],
   });
   writeProfile(dir, 'docs/agents/omits.md', { id: 'omits', inherits: 'core' });
   const findings = validateLayer(dir).findings;
   assert.deepEqual(readsIn(findings), [
      at('docs/agents/adds.md', 'docs/missing-own.md', 'does not exist'),
      at('docs/agents/adds.md', 'docs/missing-shared.md', 'does not exist'),
      at(CORE, 'docs/missing-shared.md', 'does not exist'),
   ]);
   for (const f of findings.filter((f) => f.rule === 'profile-read-missing')) {
      assert.deepEqual(Object.keys(f).sort(), ['message', 'path', 'rule', 'severity']);
      assert.equal(f.severity, 'warning');
   }
   assert.deepEqual(
      findings.filter((f) => f.severity === 'error'),
      [],
   );
});

test('two profiles with one id are each judged at their own path, and an entry listed twice is reported twice', () => {
   const dir = minimalLayer();
   writeProfile(dir, 'docs/agents/first.md', { id: 'twin', role: 'reviewer', reads: ['docs/missing-first.md'] });
   writeProfile(dir, 'docs/agents/second.md', { id: 'twin', role: 'reviewer', reads: ['docs/missing-second.md'] });
   writeProfile(dir, 'docs/agents/twice.md', {
      id: 'twice',
      role: 'reviewer',
      reads: ['docs/missing-twice.md', 'docs/missing-twice.md'],
   });
   const findings = validateLayer(dir).findings;
   assert.ok(
      findings.some((f) => f.rule === 'id-duplicate'),
      'the shared id is still reported',
   );
   // The count of warnings is the count of lines to edit.
   assert.deepEqual(readsIn(findings), [
      at('docs/agents/first.md', 'docs/missing-first.md', 'does not exist'),
      at('docs/agents/second.md', 'docs/missing-second.md', 'does not exist'),
      at('docs/agents/twice.md', 'docs/missing-twice.md', 'does not exist'),
      at('docs/agents/twice.md', 'docs/missing-twice.md', 'does not exist'),
   ]);
});

/** Every shape the spelling table names, planted once per run. */
function plantShapes(dir: string, out: string): void {
   writeFile(dir, 'docs/domain/sub/inner.md', '# Inner\n');
   writeFile(dir, 'docs/domain/notes.txt', 'notes\n');
   link(dir, 'docs/domain/out-file.md', path.join(out, 'file.md'));
   link(dir, 'docs/domain/dangle-out.md', path.join(out, 'missing.md'));
   link(dir, 'docs/domain/dangle-in.md', 'never-created.md');
   link(dir, 'docs/domain/alias-out', path.join(out, 'dir'));
   link(dir, 'docs/domain/in-link.md', 'overview.md');
   link(dir, 'docs/domain/dir-link', 'sub');
}

test('an entry gets the verdict the same spelling gets as an index entry', async (t) => {
   // No self-referential link and no loop here: their resolution is the one that needs
   // a deadline, and the test of the three link shapes below runs it in a child.
   const spellings = [
      'docs/domain/overview.md',
      'docs/domain/sub/',
      'docs/domain/sub',
      'docs/domain/missing.md',
      'docs/domain/missing-dir/',
      'docs/domain/overview.md/',
      'docs//domain///sub//inner.md',
      'docs/./domain/sub/./inner.md',
      'docs/domain/out-file.md',
      'docs/domain/dangle-out.md',
      'docs/domain/dangle-out.md/',
      'docs/domain/dangle-in.md',
      'docs/domain/dangle-in.md/',
      'docs/domain/alias-out/y.md',
      'docs/domain/in-link.md',
      'docs/domain/dir-link/',
      'docs/domain/dir-link',
      'docs/domain/overview.md/x.md',
      'docs/domain/notes.txt',
      'docs/domain/notes.txt/',
   ];
   const check = (entry: string, plant: (dir: string) => void) => {
      const dir = minimalLayer();
      plant(dir);
      writeDomainIndex(dir, [entry]);
      writeProfile(dir, CORE, { id: 'core', reads: [entry] });
      const findings = validateLayer(dir).findings;
      assert.equal(readTail(findings, entry), indexTail(findings, entry));
   };
   for (const entry of spellings) {
      await t.test(entry, () => check(entry, (dir) => plantShapes(dir, outside())));
   }
   for (const entry of ['docs/domain/fifo', 'docs/domain/fifo/']) {
      await t.test(entry, { skip: process.platform === 'win32' }, () =>
         check(entry, (dir) => {
            // Made and listed, never opened: a write to it would block.
            assert.equal(spawnSync('mkfifo', [path.join(dir, 'docs', 'domain', 'fifo')]).status, 0, 'mkfifo');
         }),
      );
   }
   // A row that never produced a finding would compare null with null; these pin that the comparison has teeth.
   const dir = minimalLayer();
   plantShapes(dir, outside());
   writeProfile(dir, CORE, { id: 'core', reads: ['docs/domain/missing.md', 'docs/domain/out-file.md'] });
   assert.deepEqual(readsOf(dir), [
      at(CORE, 'docs/domain/missing.md', 'does not exist'),
      at(CORE, 'docs/domain/out-file.md', 'escapes the layer root'),
   ]);
});

test('a fresh scaffold names only what it writes, and the rule reads what it wrote', async (t) => {
   for (const level of ['core', 'indexed'] as const) {
      await t.test(level, async () => {
         const dir = tmpdir('leji-profile-read-init-');
         await initLayer({ dir, yes: true, level });
         addAgent(dir, loadManifest(dir).manifest!, { name: 'porter' });
         assert.deepEqual(readsOf(dir), []);
         // Without this half, an empty list could mean the scaffolded profiles were never read.
         fs.renameSync(path.join(dir, 'docs', 'boot-profile.md'), path.join(dir, 'docs', 'boot.md'));
         assert.deepEqual(readsOf(dir), [
            at(CORE, 'docs/boot-profile.md', 'does not exist'),
            at('docs/agents/porter.md', 'docs/boot-profile.md', 'does not exist'),
         ]);
      });
   }
});

test('an entry no filesystem call can take does not exist, and no entry ends the command', async (t) => {
   // Each row: the entry in a profile and, where an index file can carry it, alone in
   // the domain index. validateLayer returning at all is part of what each row pins.
   // A plant may return what undoes it, run once the layer has been judged.
   const row =
      (entry: string, plant: (dir: string) => (() => void) | void, read: string, index: string | null) => () => {
         const dir = minimalLayer();
         writeProfile(dir, CORE, { id: 'core', reads: [entry] });
         if (index !== null) writeDomainIndex(dir, [entry]);
         const undo = plant(dir);
         try {
            const findings = validateLayer(dir).findings;
            assert.equal(readTail(findings, entry), read);
            if (index !== null) assert.equal(indexTail(findings, entry), index);
         } finally {
            undo?.();
         }
      };
   const none = () => {};

   // Decided on the spelling, before anything is read; the index entry keeps the escape it reports today.
   await t.test('a NUL inside a name', row('docs/a\u0000b.md', none, 'does not exist', 'escapes the layer root'));
   await t.test(
      'a NUL under a directory linked out of the root',
      row(
         'docs/domain/alias-out/\u0000.md',
         (dir) => link(dir, 'docs/domain/alias-out', path.join(outside(), 'dir')),
         'does not exist',
         'escapes the layer root',
      ),
   );

   await t.test('an unpaired surrogate', () => {
      // A lookup would ask about U+FFFD, which Node writes in its place, and find this file.
      const dir = minimalLayer();
      writeFile(dir, 'docs/domain/\ufffd.md', '# Replacement\n');
      writeProfile(dir, CORE, { id: 'core', reads: ['docs/domain/\ud800.md'] });
      // The message carries the six characters `\ud800`, since no output can encode the surrogate itself.
      assert.deepEqual(readsOf(dir), [at(CORE, 'docs/domain/\\ud800.md', 'does not exist')]);
   });

   // The filesystem answers these, and this SDK's resolver fails closed on the answer.
   const long = `docs/domain/${'a'.repeat(300)}`;
   await t.test(
      'a name longer than the filesystem holds',
      row(long, none, 'escapes the layer root', 'escapes the layer root'),
   );

   // Windows has no such mode, and the superuser reads through any mode.
   const unlockable = process.platform === 'win32' || process.getuid?.() === 0;
   await t.test(
      'an entry under a directory the run cannot search',
      { skip: unlockable },
      row(
         'docs/domain/locked/x.md',
         (dir) => {
            const locked = path.join(dir, 'docs', 'domain', 'locked');
            writeFile(dir, 'docs/domain/locked/x.md', '# Locked\n');
            fs.chmodSync(locked, 0o000);
            // Restored so the temp tree can be removed.
            return () => fs.chmodSync(locked, 0o755);
         },
         'escapes the layer root',
         'escapes the layer root',
      ),
   );
});

const CHILD_DEADLINE_MS = 30_000;

// The child validates the layer and prints the rule's findings, one JSON line each.
const CHILD = `
const { module, root } = JSON.parse(process.env.LEJI_PROFILE_READ_CHILD);
const { validateLayer } = await import(module);
for (const f of validateLayer(root).findings) {
   if (f.rule === 'profile-read-missing') console.log(JSON.stringify({ path: f.path, message: f.message }));
}
`;

/**
 * The rule's findings for `root`, from a child process killed at a deadline. A
 * resolution that ends on the resolver's own hop budget is synchronous, so a
 * resolution that never returns would hold the thread a test's own timeout needs; the
 * deadline turns that hang into a red test.
 */
function readsInChild(root: string): Read[] {
   const module = new URL('../dist/index.js', import.meta.url).href;
   const r = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
      env: { ...process.env, LEJI_PROFILE_READ_CHILD: JSON.stringify({ module, root }) },
      encoding: 'utf8',
      timeout: CHILD_DEADLINE_MS,
   });
   assert.equal(
      r.error,
      undefined,
      `the child was killed at the ${CHILD_DEADLINE_MS / 1000}-second deadline: a resolution never returned`,
   );
   assert.equal(r.status, 0, `the child failed: ${r.stderr}`);
   return r.stdout
      .trim()
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Read);
}

test('a self-referential dangling link, a link loop and a path under a regular file are the escape here', () => {
   // The resolver cannot settle any of the three, and this SDK fails closed. The Python
   // SDK reports them as not existing, the message its index entry gives them too.
   const dir = minimalLayer();
   link(dir, 'docs/domain/self.md', 'missing/../self.md');
   link(dir, 'docs/domain/loop-a', 'loop-b');
   link(dir, 'docs/domain/loop-b', 'loop-a');
   writeProfile(dir, CORE, {
      id: 'core',
      reads: ['docs/domain/self.md', 'docs/domain/loop-a', 'docs/domain/overview.md/x.md'],
   });
   assert.deepEqual(readsInChild(dir), [
      at(CORE, 'docs/domain/loop-a', 'escapes the layer root'),
      at(CORE, 'docs/domain/overview.md/x.md', 'escapes the layer root'),
      at(CORE, 'docs/domain/self.md', 'escapes the layer root'),
   ]);
});
