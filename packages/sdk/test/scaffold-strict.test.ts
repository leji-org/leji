import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { adoptLayer, initLayer, run, validateLayer } from '../dist/index.js';
import { parseFrontmatter } from '../dist/lib/frontmatter.js';

// A layer exactly as `leji init` or `leji adopt` writes it is leji's own output, so it
// has to pass leji's own strict gate, while `leji validate --content` still says it is
// unfilled. The scaffold's angle-bracket placeholders are written with a backslash before
// their `<`: CommonMark then reads them as text, which the rendering lint accepts and a
// viewer shows, and the placeholder pattern still matches them in the raw file.
//
// The scaffold reads the owner from `git config user.name` in the process's working
// directory, so a machine with a git identity never sees the fallback owner. Each case
// sets the identity it needs through git's environment configuration, and restores it.

const temps: string[] = [];

/** realpath the temp dir: on macOS /tmp is a symlink, which the export resolves. */
function tmpdir(): string {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-scaffold-strict-')));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The fallback the scaffold writes when git has no `user.name`. */
const FALLBACK = '<named owner>';
const NAMED = 'Ada Example';

/** Run `fn` with git's `user.name` forced to `name`; an empty name is no identity. */
async function withOwner<T>(name: string, fn: () => Promise<T>): Promise<T> {
   const keys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'] as const;
   const saved = keys.map((k) => process.env[k]);
   process.env.GIT_CONFIG_COUNT = '1';
   process.env.GIT_CONFIG_KEY_0 = 'user.name';
   process.env.GIT_CONFIG_VALUE_0 = name;
   try {
      return await fn();
   } finally {
      keys.forEach((k, i) => {
         if (saved[i] === undefined) delete process.env[k];
         else process.env[k] = saved[i];
      });
   }
}

/** A committed repository holding a vendor entrypoint with content, for `leji adopt`. */
function vendorRepo(): string {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Project notes\n\nUse pnpm for every install.\n');
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-q', '-m', 'seed'], { cwd: dir });
   return dir;
}

const SHAPES: ReadonlyArray<[string, () => Promise<string>]> = [
   [
      'init',
      async () => {
         const dir = tmpdir();
         await initLayer({ dir, yes: true });
         return dir;
      },
   ],
   [
      'init --level indexed',
      async () => {
         const dir = tmpdir();
         await initLayer({ dir, yes: true, level: 'indexed' });
         return dir;
      },
   ],
   [
      'init --mode solo',
      async () => {
         const dir = tmpdir();
         await initLayer({ dir, yes: true, mode: 'solo' });
         return dir;
      },
   ],
   [
      'adopt',
      async () => {
         const dir = vendorRepo();
         await adoptLayer({ dir, yes: true });
         return dir;
      },
   ],
];

/** run() writes to the console; swallow it and hand back what it said. */
async function quiet<T>(fn: () => T | Promise<T>): Promise<{ value: T; stdout: string }> {
   const chunks: string[] = [];
   const log = console.log;
   const err = console.error;
   console.log = (...a: unknown[]) => void chunks.push(a.map(String).join(' ') + '\n');
   console.error = () => {};
   try {
      return { value: await fn(), stdout: chunks.join('') };
   } finally {
      console.log = log;
      console.error = err;
   }
}

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8');

/** The five placeholders the boot profile template carries. */
const STUBS = ['task type', 'paths or category', 'defaults', 'escalation triggers', 'hard lines'];
const UNESCAPED_STUB = new RegExp(`(?<!\\\\)<(?:${STUBS.join('|')})>`);
const ANY_STUB = new RegExp(`\\\\?<(?:${STUBS.join('|')})>`, 'g');

const ROUTE_STUB = '- \\<task type> \u2192 \\<paths or category>';
const POSTURE = [
   '- Proceed without asking when: \\<defaults>',
   '- Stop and ask when: \\<escalation triggers>',
   '- Never: \\<hard lines>',
];

test('a fresh scaffold passes the strict export, in every shape, with and without a git user.name', async () => {
   for (const owner of ['', NAMED]) {
      for (const [shape, make] of SHAPES) {
         const label = `${shape}, ${owner === '' ? 'no git user.name' : 'a git user.name'}`;
         const dir = await withOwner(owner, make);
         const res = await quiet(() => run(['export', '--root', dir, '--strict', '--json']));
         const doc = JSON.parse(res.stdout) as { ok: boolean; findings: { rule: string }[] };
         assert.deepEqual(
            doc.findings.filter((f) => f.rule === 'render-unsupported'),
            [],
            `${label}: the scaffold holds nothing the rendering lint reports`,
         );
         assert.equal(res.value, 0, `${label}: the strict export exits 0`);
         assert.ok(fs.existsSync(path.join(dir, '.leji', 'dist', 'index.html')), `${label}: the export is written`);
      }
   }
});

test('the scaffolded boot profile writes each placeholder with a backslash before its <', async () => {
   for (const [shape, solo] of [
      ['init', false],
      ['init --mode solo', true],
   ] as const) {
      const dir = tmpdir();
      await initLayer({ dir, yes: true, ...(solo ? { mode: 'solo' as const } : {}) });
      const boot = read(dir, 'docs/boot-profile.md');
      const lines = boot.split('\n');
      const routes = solo
         ? [
              '- identity, positioning, or public claims \u2192 `docs/domain/identity.md`',
              '- writing or outward-facing communication \u2192 `docs/practice/writing-style.md`',
              ROUTE_STUB,
           ]
         : [ROUTE_STUB, ROUTE_STUB];
      const at = lines.indexOf(routes[0]);
      assert.ok(at >= 0, `${shape}: the routing list is there:\n${boot}`);
      assert.deepEqual(lines.slice(at, at + routes.length + 1), [...routes, ''], `${shape}: the routing list`);
      const posture = lines.indexOf(POSTURE[0]);
      assert.ok(posture >= 0, `${shape}: the posture list is there:\n${boot}`);
      assert.deepEqual(lines.slice(posture, posture + POSTURE.length + 1), [...POSTURE, ''], `${shape}: the posture`);
      assert.doesNotMatch(boot, UNESCAPED_STUB, `${shape}: no placeholder is left unescaped`);
   }
});

test('the fallback owner name is escaped in prose and kept as data everywhere else', async () => {
   const dir = await withOwner('', async () => {
      const d = tmpdir();
      await initLayer({ dir: d, yes: true, level: 'indexed' });
      return d;
   });
   const core = read(dir, 'docs/agents/core.md');
   assert.ok(
      core.includes('\nAsk the primary owner (\\<named owner>) whenever mustAskWhen applies; '),
      `the core profile's escalation line:\n${core}`,
   );
   const record = read(dir, 'docs/decisions/0001-adopt-leji.md');
   assert.ok(
      record.includes(', and \\<named owner> owns the layer. '),
      `the first decision record's consequences:\n${record}`,
   );
   // The name is data in the manifest, the record's deciders and the changelog, and a
   // backslash there would become part of it.
   assert.equal(JSON.parse(read(dir, 'leji.json')).owners.primary.name, FALLBACK);
   assert.deepEqual(parseFrontmatter(record).data?.deciders, [FALLBACK]);
   assert.equal(JSON.parse(read(dir, 'docs/context-changelog.json')).entries[0].approvedBy, FALLBACK);
});

test('an owner name from git is written into prose as given', async () => {
   const dir = await withOwner(NAMED, async () => {
      const d = tmpdir();
      await initLayer({ dir: d, yes: true });
      return d;
   });
   const core = read(dir, 'docs/agents/core.md');
   assert.ok(core.includes('\nAsk the primary owner (Ada Example) whenever mustAskWhen applies; '), core);
   const record = read(dir, 'docs/decisions/0001-adopt-leji.md');
   assert.ok(record.includes(', and Ada Example owns the layer. '), record);
   assert.equal(core.includes('\\'), false, 'no backslash in the core profile');
   assert.equal(record.includes('\\'), false, 'no backslash in the first decision record');
});

test('validate --content still flags the boot profile placeholders, and nothing else in it', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   const bootPath = path.join(dir, 'docs', 'boot-profile.md');
   const scaffolded = fs.readFileSync(bootPath, 'utf8');
   const atBoot = <F extends { rule: string; path?: string }>(findings: F[]) =>
      findings.filter((f) => f.rule === 'content-placeholder' && f.path === 'docs/boot-profile.md');
   const placeholderAtBoot = () => atBoot(validateLayer(dir, { content: true }).findings);

   // The Federated siblings comment is removed first, so the warning below can only come
   // from the placeholders themselves.
   const comment = /<!-- Federated siblings\.[\s\S]*?-->\n\n/;
   assert.match(scaffolded, comment, 'the scaffold carries the Federated siblings comment');
   const withoutComment = scaffolded.replace(comment, '');
   fs.writeFileSync(bootPath, withoutComment);
   const { findings } = validateLayer(dir, { content: true });
   assert.deepEqual(
      atBoot(findings).map((f) => f.severity),
      ['warning'],
      'the placeholders are still placeholders',
   );
   assert.deepEqual(
      findings.filter((f) => f.severity === 'error'),
      [],
   );

   fs.writeFileSync(bootPath, withoutComment.replace(ANY_STUB, 'filled in'));
   assert.deepEqual(placeholderAtBoot(), [], 'filled in, the boot profile has no placeholder');

   // The comment is the template's own text, not a placeholder: a boot profile with
   // every placeholder filled in and the comment kept is not reported.
   fs.writeFileSync(bootPath, scaffolded.replace(ANY_STUB, 'filled in'));
   assert.deepEqual(placeholderAtBoot(), [], 'the comment kept, the filled boot profile has no placeholder');
});
