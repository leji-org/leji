import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';
import { snapshotTree } from './helpers/snapshot.ts';

// Generating the viewer writes in `.leji/viewer/` and in no other folder, whatever links
// stand in the repository. A viewer folder that is somewhere else ends the run before a
// byte is written; a link below it that leads out keeps that one file from being written.
// Each refusal is read by its rule and its whole message, and the tree is compared before
// and after. The Go and Python CLIs run the same cases.

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(pkgDir, '..', '..', 'fixtures', 'valid-unified-leji-fresh');
const CLI = path.join(pkgDir, 'dist', 'cli.js');

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

interface Finding {
   rule: string;
   severity: string;
   path: string;
   message: string;
}

/** One command under --json: its exit code and its error findings. */
async function command(dir: string, ...args: string[]): Promise<{ exit: number; errors: Finding[] }> {
   const lines: string[] = [];
   const log = console.log;
   console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
   try {
      const exit = await run([...args, '--json', '--root', dir]);
      const { findings } = JSON.parse(lines.join('\n')) as { findings: Finding[] };
      return { exit, errors: findings.filter((f) => f.severity === 'error') };
   } finally {
      console.log = log;
   }
}

/** A layer with an earlier export at `site`, a folder `team/` with pages of its own, and
 * no `.leji/`. */
async function layer(): Promise<string> {
   const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-viewer-folder-')));
   temps.push(base);
   const dir = path.join(base, 'repo');
   copyTree(FIXTURE, dir);
   assert.equal((await command(dir, 'export', '--out', 'site')).exit, 0, 'the earlier export');
   fs.rmSync(path.join(dir, '.leji'), { recursive: true });
   fs.rmSync(path.join(dir, 'docs', 'overview.md'));
   fs.writeFileSync(path.join(dir, 'site', 'content', 'earlier.md'), 'from the earlier export\n');
   put(dir, 'team/index.html', 'a page of the team\n');
   put(dir, 'team/viewer/index.html', 'another page of the team\n');
   return dir;
}

function put(dir: string, rel: string, body: string): void {
   const abs = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, body);
}

function link(dir: string, rel: string, target: string): void {
   const abs = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.symlinkSync(target, abs);
}

const refused = (why: string): Finding[] => [
   {
      rule: 'viewer-target-refused',
      severity: 'error',
      path: '.leji/viewer',
      message: `refusing to generate the viewer: .leji/viewer/ ${why}; remove the symlink`,
   },
];

/** Every command that generates the viewer and ends, the export to the folder an earlier
 * export stands in among them. */
const COMMANDS = [['viewer'], ['viewer', 'build', '--out', 'site'], ['export', '--out', 'site']];

const ELSEWHERE: [string, (dir: string) => void][] = [
   ['a folder with a page of its own', (dir) => link(dir, '.leji/viewer', '../team')],
   [
      'an empty folder',
      (dir) => {
         fs.mkdirSync(path.join(dir, 'empty'));
         link(dir, '.leji/viewer', '../empty');
      },
   ],
   [
      'a folder, through two links',
      (dir) => {
         link(dir, 'hop', 'team');
         link(dir, '.leji/viewer', '../hop');
      },
   ],
   ['nothing, inside the repository', (dir) => link(dir, '.leji/viewer', '../nowhere')],
   ['a folder that holds viewer/, .leji itself being the link', (dir) => link(dir, '.leji', 'team')],
];

for (const [where, plant] of ELSEWHERE) {
   test(`viewer folder: a link to ${where} is refused, and nothing is written`, async () => {
      const dir = await layer();
      plant(dir);
      const before = snapshotTree(dir);
      for (const args of COMMANDS) {
         const got = await command(dir, ...args);
         assert.deepEqual(got, { exit: 1, errors: refused('resolves outside .leji/viewer/') }, args.join(' '));
         assert.deepEqual(snapshotTree(dir), before, `${args.join(' ')}: the tree is as it was`);
      }
   });
}

test('viewer folder: no server starts for a viewer folder that is somewhere else', async () => {
   const dir = await layer();
   link(dir, '.leji/viewer', '../team');
   const before = snapshotTree(dir);
   const r = spawnSync(process.execPath, [CLI, 'viewer', 'serve', '--port', '0', '--root', dir], {
      encoding: 'utf8',
      timeout: 60_000,
   });
   assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
   assert.equal(
      r.stdout + r.stderr,
      `error   viewer-target-refused .leji/viewer: ${refused('resolves outside .leji/viewer/')[0]!.message}\n` +
         'failed (1 error, 0 warnings)\n',
   );
   assert.deepEqual(snapshotTree(dir), before);
});

/** The error of a generated file whose place is outside the viewer folder. */
const outside = (rel: string): Finding => ({
   rule: 'artifact-parse',
   severity: 'error',
   path: rel,
   message: `viewer path ${rel} resolves outside .leji/viewer/`,
});

/** The tree without `.leji/` and without the page the viewer may add to the content. */
const besideTheViewer = (dir: string): string[] =>
   snapshotTree(dir).filter((line) => !line.startsWith('.leji/') && !line.startsWith('docs/overview.md\t'));

/** The names of the assets a generation writes. */
async function assetNames(): Promise<string[]> {
   const dir = await layer();
   assert.deepEqual(await command(dir, 'viewer'), { exit: 0, errors: [] });
   return fs.readdirSync(path.join(dir, '.leji', 'viewer', 'assets')).sort();
}

test('viewer folder: a linked assets folder outside it gets no asset, and each is an error', async () => {
   const assets = await assetNames();
   assert.ok(assets.includes('docsify.min.js'));
   const dir = await layer();
   put(dir, 'team/docsify.min.js', 'a script of the team\n');
   link(dir, '.leji/viewer/assets', '../../team');
   const before = besideTheViewer(dir);
   for (const args of COMMANDS) {
      const { exit, errors } = await command(dir, ...args);
      assert.equal(exit, 1, args.join(' '));
      assert.deepEqual(
         errors.sort((a, b) => (a.path < b.path ? -1 : 1)),
         assets.map((name) => outside(`.leji/viewer/assets/${name}`)),
         args.join(' '),
      );
      assert.deepEqual(besideTheViewer(dir), before, `${args.join(' ')}: nothing beside the viewer changed`);
   }
});

for (const [what, target] of [
   ['a page', 'team/index.html'],
   ['nothing', 'team/new.html'],
] as const) {
   test(`viewer folder: a generated file linked to ${what} outside it is not written`, async () => {
      const dir = await layer();
      link(dir, '.leji/viewer/index.html', `../../${target}`);
      const before = besideTheViewer(dir);
      for (const args of COMMANDS) {
         const got = await command(dir, ...args);
         assert.deepEqual(got, { exit: 1, errors: [outside('.leji/viewer/index.html')] }, args.join(' '));
         assert.deepEqual(besideTheViewer(dir), before, `${args.join(' ')}: nothing beside the viewer changed`);
      }
   });
}

test('viewer folder: a first run, a second one, and links from one place in it to another are generated', async () => {
   const plain = await layer();
   assert.deepEqual(await command(plain, 'viewer'), { exit: 0, errors: [] }, 'the first run');
   const first = snapshotTree(plain);
   assert.deepEqual(await command(plain, 'viewer'), { exit: 0, errors: [] }, 'the second run');
   assert.deepEqual(snapshotTree(plain), first);

   const dir = await layer();
   put(dir, '.leji/viewer/alternate.html', 'an earlier page\n');
   fs.mkdirSync(path.join(dir, '.leji', 'viewer', 'vendor'));
   link(dir, '.leji/viewer/index.html', 'alternate.html');
   link(dir, '.leji/viewer/_sidebar.md', 'sidebar.md');
   link(dir, '.leji/viewer/assets', 'vendor');
   assert.deepEqual(await command(dir, 'viewer'), { exit: 0, errors: [] }, 'the links inside');
   const at = (root: string, ...rel: string[]): string => path.join(root, '.leji', 'viewer', ...rel);
   for (const [from, to] of [
      ['index.html', 'alternate.html'],
      ['_sidebar.md', 'sidebar.md'],
      ['assets', 'vendor'],
   ] as const) {
      assert.ok(fs.lstatSync(at(dir, from)).isSymbolicLink(), `${from} is still the link`);
      const both = [at(dir, to), at(plain, from)];
      const [got, want] = both.map((p) => (from === 'assets' ? snapshotTree(p) : fs.readFileSync(p, 'utf8')));
      assert.deepEqual(got, want, `${to} holds what ${from} generates`);
   }
});

test('viewer folder: the three other refusals keep their words', async () => {
   for (const [why, target] of [
      ['resolves outside the repository', '../../away'],
      ['cannot be resolved (permission or I/O error)', 'viewer'],
      ['resolves into .leji/work (private)', 'work/chrome'],
   ] as const) {
      const dir = await layer();
      fs.mkdirSync(path.join(dir, '..', 'away'));
      put(dir, '.leji/work/chrome/index.html', 'a private page\n');
      link(dir, '.leji/viewer', target);
      const before = snapshotTree(path.dirname(dir));
      for (const args of COMMANDS) {
         const got = await command(dir, ...args);
         assert.deepEqual(got, { exit: 1, errors: refused(why) }, args.join(' '));
         assert.deepEqual(snapshotTree(path.dirname(dir)), before, `${args.join(' ')}: the tree is as it was`);
      }
   }
});
