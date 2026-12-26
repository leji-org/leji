import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { storedIndexListsPrivate } from '../dist/commands/indexgen.js';
import { statusReport } from '../dist/commands/status.js';
import { assembleSidebar } from '../dist/commands/viewer.js';
import {
   checkIndex,
   conformanceReport,
   generateIndex,
   loadManifest,
   serveViewer,
   validateLayer,
} from '../dist/index.js';
import { privatePaths, privatePlace, storedPlaces, walkMd } from '../dist/lib/fsx.js';
import { scanAgentProfiles } from '../dist/lib/layer.js';
import { linkedManifestRefusal } from '../dist/lib/manifest.js';
import { copyTree } from './helpers/copytree.ts';
import { diskFails, eachReadFails } from './helpers/diskfails.ts';

// Wherever an existence test and a containment test can disagree about a path, the
// containment answer wins: a link that leaves the root is reported as the escape,
// whatever stands at its target. Each case plants its link in a temp copy of the
// minimal layer, so no copy helper ever meets a symlink.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const cli = path.join(repoRoot, 'packages', 'sdk', 'dist', 'cli.js');

/** Why a folder closed by its mode cannot be tested here, or false. */
const CLOSED_SKIP =
   process.platform === 'win32'
      ? 'POSIX only: the case is a permission bit'
      : process.getuid?.() === 0
        ? 'running as root: a closed folder can still be listed'
        : false;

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
   const dir = tmpdir('leji-contain-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   return dir;
}

/** Replace whatever stands at `rel` with a symlink to `target`. */
function link(dir: string, rel: string, target: string): void {
   const at = path.join(dir, rel);
   fs.rmSync(at, { recursive: true, force: true });
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.symlinkSync(target, at);
}

/** A target outside the layer root that is never created. */
function missingOutside(name: string): string {
   return path.join(tmpdir('leji-contain-out-'), name);
}

function setManifest(dir: string, edit: (m: Record<string, unknown>) => void): void {
   const p = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(p, 'utf8'));
   edit(m);
   fs.writeFileSync(p, JSON.stringify(m, null, 2) + '\n');
}

const rulesAt = (findings: { rule: string; path?: string }[], rel: string): string[] =>
   findings.filter((f) => f.path === rel).map((f) => f.rule);

test('containment-first: a dangling leji.json outside the root is manifest-parse, inside is manifest-missing', () => {
   const out = minimalLayer();
   link(out, 'leji.json', missingOutside('leji.json'));
   assert.deepEqual(
      loadManifest(out).findings.map((f) => f.rule),
      ['manifest-parse'],
   );

   const inside = minimalLayer();
   link(inside, 'leji.json', 'never-created.json');
   assert.deepEqual(
      loadManifest(inside).findings.map((f) => f.rule),
      ['manifest-missing'],
   );
});

test('containment-first: a dangling stored index outside the root is artifact-parse and stale, inside is index-required', () => {
   const out = minimalLayer();
   link(out, 'docs/context-index.json', missingOutside('context-index.json'));
   const outCheck = checkIndex(out, loadManifest(out).manifest!);
   assert.deepEqual(
      outCheck.findings.map((f) => f.rule),
      ['artifact-parse'],
   );
   assert.equal(outCheck.stale, true);

   const inside = minimalLayer();
   link(inside, 'docs/context-index.json', 'never-created.json');
   const insideCheck = checkIndex(inside, loadManifest(inside).manifest!);
   assert.deepEqual(
      insideCheck.findings.map((f) => f.rule),
      ['index-required'],
   );
   assert.equal(insideCheck.stale, true);
});

test('containment-first: a boot profile dangling inside the root stays missing-declared-file', () => {
   const dir = minimalLayer();
   link(dir, 'docs/boot-profile.md', 'never-created.md');
   const rules = rulesAt(validateLayer(dir).findings, 'docs/boot-profile.md');
   assert.ok(rules.includes('missing-declared-file'), rules.join(', '));
   assert.ok(!rules.includes('path-escapes-root'), rules.join(', '));
});

test('containment-first: at indexed, a dangling changelog outside the root is artifact-parse, inside is changelog-required', () => {
   const rel = 'docs/context-changelog.json';

   const out = minimalLayer();
   setManifest(out, (m) => (m.conformance = { claimedLevel: 'indexed' }));
   link(out, rel, missingOutside('context-changelog.json'));
   const outRules = rulesAt(validateLayer(out).findings, rel);
   assert.ok(outRules.includes('artifact-parse'), outRules.join(', '));
   assert.ok(!outRules.includes('changelog-required'), outRules.join(', '));

   const inside = minimalLayer();
   setManifest(inside, (m) => (m.conformance = { claimedLevel: 'indexed' }));
   link(inside, rel, 'never-created.json');
   const insideRules = rulesAt(validateLayer(inside).findings, rel);
   assert.ok(insideRules.includes('changelog-required'), insideRules.join(', '));
   assert.ok(!insideRules.includes('artifact-parse'), insideRules.join(', '));
});

test('containment-first: a directory index entry linked outside the root is index-entry-missing, not index-entry-empty', () => {
   const dir = minimalLayer();
   const outsideDir = tmpdir('leji-contain-out-');
   fs.writeFileSync(path.join(outsideDir, 'overview.md'), '# Overview\n');
   link(dir, 'docs/domain', outsideDir);
   const atIndex = validateLayer(dir).findings.filter((f) => f.path === 'docs/context/domain.md');
   const missing = atIndex.filter((f) => f.rule === 'index-entry-missing');
   assert.equal(missing.length, 1, atIndex.map((f) => f.rule).join(', '));
   assert.equal(missing[0].severity, 'error');
   assert.match(missing[0].message, /escapes the layer root/);
   assert.ok(!atIndex.some((f) => f.rule === 'index-entry-empty'));
});

test('containment-first: loadManifest on a nonexistent root is manifest-missing', () => {
   const root = path.join(tmpdir('leji-contain-'), 'no-such-root');
   assert.deepEqual(
      loadManifest(root).findings.map((f) => f.rule),
      ['manifest-missing'],
   );
});

test('containment-first: an agents.default profile under docs/agents/ linked to an existing outside file is path-escapes-root', () => {
   const dir = minimalLayer();
   const outsideFile = path.join(tmpdir('leji-contain-out-'), 'core.md');
   fs.writeFileSync(outsideFile, '---\nid: core\nname: Core\nrole: core\npurpose: Outside the root.\n---\n\n# Core\n');
   setManifest(dir, (m) => (m.agents = { default: 'docs/agents/core.md' }));
   link(dir, 'docs/agents/core.md', outsideFile);
   const rules = rulesAt(validateLayer(dir).findings, 'docs/agents/core.md');
   assert.ok(rules.includes('path-escapes-root'), rules.join(', '));
   assert.ok(!rules.includes('missing-declared-file'), rules.join(', '));
});

test('containment-first: at core, a dangling stored index outside the root is artifact-parse, inside is silent', () => {
   const rel = 'docs/context-index.json';

   const out = minimalLayer();
   link(out, rel, missingOutside('context-index.json'));
   assert.deepEqual(rulesAt(validateLayer(out).findings, rel), ['artifact-parse']);

   const inside = minimalLayer();
   link(inside, rel, 'never-created.json');
   assert.deepEqual(rulesAt(validateLayer(inside).findings, rel), []);
});

test('containment-first: a category index linked outside the root is path-escapes-root, not category-index-missing', () => {
   const rel = 'docs/context/domain.md';

   const out = minimalLayer();
   link(out, rel, missingOutside('domain.md'));
   const outRules = rulesAt(validateLayer(out).findings, rel);
   assert.ok(outRules.includes('path-escapes-root'), outRules.join(', '));
   assert.ok(!outRules.includes('category-index-missing'), outRules.join(', '));

   const inside = minimalLayer();
   link(inside, rel, 'never-created.md');
   const insideRules = rulesAt(validateLayer(inside).findings, rel);
   assert.ok(insideRules.includes('category-index-missing'), insideRules.join(', '));
   assert.ok(!insideRules.includes('path-escapes-root'), insideRules.join(', '));
});

test("containment-first: conformance's changelog item fails as an escape on a dangling changelog outside the root", () => {
   const dir = minimalLayer();
   setManifest(dir, (m) => (m.conformance = { claimedLevel: 'indexed' }));
   link(dir, 'docs/context-changelog.json', missingOutside('context-changelog.json'));
   const item = conformanceReport(dir).items.find((i) => i.id === 'changelog');
   assert.ok(item, 'changelog item present');
   assert.equal(item.status, 'fail');
   assert.match(item.detail ?? '', /resolves outside the layer root/);
});

// Leji publishes nothing it read from a file in its own private folder. Each case plants
// records there whose every field and file name holds one mark (`qq`), reaches them by a
// link or a path the layer itself writes (marked `ww`), and reads all that leji writes and
// serves: the first mark is nowhere, and the second stays.

const PRIVATE = '.leji/work/private';
const PRIVATE_DATE = '1999-09-09';
const PRIVATE_RECORD = [
   '---',
   'id: qq-id',
   'title: QQTITLE',
   'status: accepted',
   `date: ${PRIVATE_DATE}`,
   'summary: QQSUMMARY',
   'tags: [QQTAG]',
   '---',
   '',
   '# QQHEADING',
   '',
   'QQBODY',
   '',
].join('\n');

function put(dir: string, rel: string, text: string): void {
   const at = path.join(dir, rel);
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.writeFileSync(at, text);
}

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8');

/** One category index file of the layer, listing `entries`. */
function listing(dir: string, category: string, entries: string[]): void {
   const lines = entries.map((e) => `- path: ${e}`).join('\n');
   put(dir, `docs/context/${category}.md`, `# The ${category} context\n\n\`\`\`leji-index\n${lines}\n\`\`\`\n`);
}

/** The minimal layer with two marked records in leji's private folder. */
function privateLayer(): string {
   const dir = minimalLayer();
   put(dir, `${PRIVATE}/0002-qqname.md`, PRIVATE_RECORD);
   put(dir, `${PRIVATE}/qqsub/0003-qqdeep.md`, PRIVATE_RECORD);
   return dir;
}

function leji(dir: string, ...args: string[]): { status: number | null; out: string; err: string } {
   const r = spawnSync(process.execPath, [cli, ...args, '--root', dir], {
      encoding: 'utf8',
      env: { ...process.env, LEJI_NO_LOCAL: '1' },
   });
   return { status: r.status, out: r.stdout, err: r.stderr };
}

/** Every file below `rel` but the viewer's own assets, as its name and its text. */
function filesBelow(dir: string, rel: string): string[] {
   const out: string[] = [];
   for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const below = `${rel}/${entry.name}`;
      if (entry.isDirectory() && entry.name !== 'assets') out.push(...filesBelow(dir, below));
      else if (entry.isFile()) out.push(`${below}\n${read(dir, below)}`);
   }
   return out;
}

/** What `leji index`, `leji viewer`, `leji export` and a running viewer publish, and
 * what the three commands print. */
async function published(dir: string): Promise<string[]> {
   const printed = [['index'], ['viewer'], ['export', '--out', 'site']].map((args) => {
      const run = leji(dir, ...args);
      assert.equal(run.status, 0, args[0]);
      return `printed by ${args[0]}\n${run.out}${run.err}`;
   });
   const out = [
      ...printed,
      `docs/context-index.json\n${read(dir, 'docs/context-index.json')}`,
      ...filesBelow(dir, '.leji/viewer'),
      ...filesBelow(dir, 'site'),
   ];
   const server = await serveViewer(dir, 0, 'docs/');
   try {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      for (const page of ['_sidebar.md', '_decisions.md', '_routes.json', 'context-index.json', '_manifest.md']) {
         const res = await fetch(`http://127.0.0.1:${address.port}/content/${page}`);
         assert.equal(res.status, 200, page);
         out.push(`served ${page}\n${await res.text()}`);
      }
   } finally {
      server.close();
   }
   return out;
}

const marked = (texts: string[]): string[] =>
   texts.filter((t) => /qq/i.test(t) || t.includes(PRIVATE_DATE)).map((t) => t.split('\n')[0]);

const LEFT_OUT = "leji's private folder; its documents are left out";

const categoryFindings = (dir: string): string[] =>
   generateIndex(dir, loadManifest(dir).manifest!)
      .findings.filter((f) => f.rule.startsWith('index-entry-'))
      .map((f) => `${f.severity} ${f.rule} ${f.path}: ${f.message}`);

const PRIVATE_CASES: { name: string; plant: (dir: string) => void; warned: string[]; stays?: string }[] = [
   {
      name: 'the decisions folder linked there',
      plant: (dir) => link(dir, 'docs/decisions', '../.leji/work/private'),
      warned: [`warning index-entry-missing docs/context/decisions.md: entry "docs/decisions/" leads into ${LEFT_OUT}`],
   },
   {
      name: 'an entry that names one linked file',
      plant: (dir) => {
         link(dir, 'docs/decisions/0002-ww.md', '../../.leji/work/private/0002-qqname.md');
         listing(dir, 'decisions', ['docs/decisions/', 'docs/decisions/0002-ww.md']);
      },
      warned: [
         `warning index-entry-missing docs/context/decisions.md: entry "docs/decisions/0002-ww.md" leads into ${LEFT_OUT}`,
      ],
   },
   {
      name: 'an entry of another category that names a linked folder',
      plant: (dir) => {
         link(dir, 'docs/ww-notes', '../.leji/work/private');
         listing(dir, 'domain', ['docs/domain/', 'docs/ww-notes/']);
      },
      warned: [`warning index-entry-missing docs/context/domain.md: entry "docs/ww-notes/" leads into ${LEFT_OUT}`],
   },
   {
      name: 'an entry that names the private folder itself',
      plant: (dir) => listing(dir, 'domain', ['docs/domain/', '.leji/work/private/']),
      warned: [
         `warning index-entry-missing docs/context/domain.md: entry ".leji/work/private/" leads into ${LEFT_OUT}`,
      ],
   },
   {
      name: 'a decision records path that names a private folder',
      plant: (dir) => setManifest(dir, (m) => (m.machine = { decisionRecordsPath: '.leji/work/private/' })),
      warned: [
         `warning index-entry-missing leji.json: decisionRecordsPath ".leji/work/private/" leads into ${LEFT_OUT}`,
      ],
   },
   {
      name: 'a decision records path that is a link there',
      plant: (dir) => {
         link(dir, 'docs/ww-records', '../.leji/work/private');
         setManifest(dir, (m) => (m.machine = { decisionRecordsPath: 'docs/ww-records' }));
      },
      warned: [`warning index-entry-missing leji.json: decisionRecordsPath "docs/ww-records" leads into ${LEFT_OUT}`],
   },
   {
      name: 'a pinned page',
      plant: (dir) => {
         link(dir, 'docs/ww-pinned.md', '../.leji/work/private/0002-qqname.md');
         setManifest(dir, (m) => (m.viewer = { pins: ['docs/ww-pinned.md'] }));
      },
      warned: [],
      stays: '[Ww Pinned](',
   },
   {
      name: 'a category index file',
      plant: (dir) => {
         put(dir, `${PRIVATE}/domain.md`, '# QQINDEX\n\n```leji-index\n- path: docs/domain/\n```\n');
         link(dir, 'docs/context/ww-domain.md', '../../.leji/work/private/domain.md');
         setManifest(dir, (m) => {
            (m.categories as Record<string, unknown>).domain = { indexes: ['docs/context/ww-domain.md'] };
         });
      },
      warned: [],
      stays: 'ww domain',
   },
];

for (const c of PRIVATE_CASES) {
   test(`private folder: nothing is published from ${c.name}`, async () => {
      const dir = privateLayer();
      c.plant(dir);
      const texts = await published(dir);
      assert.deepEqual(marked(texts), []);
      assert.deepEqual(categoryFindings(dir), c.warned);
      if (c.stays !== undefined) {
         for (const name of ['.leji/viewer/_sidebar.md', 'site/content/_sidebar.md', 'served _sidebar.md']) {
            const text = texts.find((t) => t.startsWith(`${name}\n`));
            assert.ok(text?.includes(c.stays), `${name} labels the page by its file name`);
         }
      }
   });
}

test('private folder: the warnings keep their order beside the other findings of an index file', () => {
   const dir = privateLayer();
   link(dir, 'docs/decisions', '../.leji/work/private');
   link(dir, 'docs/ww-one.md', '../.leji/work/private/0002-qqname.md');
   link(dir, 'docs/ww-gone.md', '../.leji/work/private/never.md');
   listing(dir, 'domain', ['docs/ww-one.md', 'docs/domain/']);
   listing(dir, 'decisions', ['docs/nothing.md', 'docs/decisions/', 'docs/ww-gone.md']);
   setManifest(dir, (m) => (m.machine = { decisionRecordsPath: 'docs/decisions/' }));
   assert.deepEqual(categoryFindings(dir), [
      `warning index-entry-missing docs/context/domain.md: entry "docs/ww-one.md" leads into ${LEFT_OUT}`,
      'error index-entry-missing docs/context/decisions.md: entry "docs/nothing.md" does not exist',
      `warning index-entry-missing docs/context/decisions.md: entry "docs/decisions/" leads into ${LEFT_OUT}`,
      'error index-entry-missing docs/context/decisions.md: entry "docs/ww-gone.md" does not exist',
      `warning index-entry-missing leji.json: decisionRecordsPath "docs/decisions/" leads into ${LEFT_OUT}`,
   ]);
});

test('private folder: a context root linked there gives the sidebar and the status no file name', () => {
   const dir = privateLayer();
   fs.cpSync(path.join(dir, 'docs'), path.join(dir, PRIVATE), { recursive: true });
   link(dir, 'docs', PRIVATE);
   const manifest = loadManifest(dir).manifest!;
   assert.ok(!/qq/i.test(assembleSidebar(dir, manifest, [], []).text), 'the sidebar');
   assert.deepEqual(statusReport(dir, manifest).unindexed, []);
});

test('private folder: export stops at a stored index that lists its documents, before it clears anything', () => {
   const dir = privateLayer();
   assert.equal(leji(dir, 'index').status, 0);
   assert.equal(leji(dir, 'export', '--out', 'site').status, 0);
   link(dir, 'docs/ww.md', '../.leji/work/private/0002-qqname.md');
   const index = JSON.parse(read(dir, 'docs/context-index.json'));
   index.entries.push({ ...index.entries[0], id: 'qq-id', path: 'docs/ww.md', title: 'QQTITLE' });
   put(dir, 'docs/context-index.json', JSON.stringify(index));
   const before = filesBelow(dir, 'site');

   const stopped = leji(dir, 'export', '--out', 'site');
   assert.equal(stopped.status, 2);
   assert.ok(
      stopped.err.includes(
         "docs/context-index.json lists documents in leji's private folder; run leji index, then export again",
      ),
      stopped.err,
   );
   assert.deepEqual(filesBelow(dir, 'site'), before);

   assert.equal(leji(dir, 'index').status, 0);
   assert.equal(leji(dir, 'export', '--out', 'site').status, 0);
   assert.deepEqual(marked(filesBelow(dir, 'site')), []);

   // Another spelling of the same index is the same index.
   put(dir, 'docs/context-index.json', JSON.stringify(index));
   const spelled = ['docs/./context-index.json', 'docs//context-index.json', 'docs/context-index.json/'];
   if (fs.existsSync(path.join(dir, 'docs/CONTEXT-INDEX.json'))) spelled.push('docs/CONTEXT-INDEX.json');
   for (const indexPath of spelled) {
      setManifest(dir, (m) => (m.machine = { indexPath }));
      assert.equal(leji(dir, 'export', '--out', 'site').status, 2, indexPath);
   }

   // An index that the export does not carry is not asked.
   setManifest(dir, (m) => (m.machine = { indexPath: 'context-index.json' }));
   fs.rmSync(path.join(dir, 'docs/context-index.json'));
   put(dir, 'context-index.json', JSON.stringify(index));
   assert.equal(leji(dir, 'export', '--out', 'site').status, 0);
   assert.deepEqual(marked(filesBelow(dir, 'site')), []);
});

const STORED_AT = 'docs/ww-notes/qq-page.md';
const MOVED_TO = 'docs/domain/page-moved.md';
const HANDED = ['qq-stored', 'QQ stored summary.'];
const NOTHING_HANDED = ['page-moved', undefined];

/** What `leji index` gives a page at a new path, when the stored index holds an entry at
 * `storedAt` for the same content: the page's id and summary. `docs/ww-notes` leads into the
 * private folder, and `plant` makes what stands there now. Unless the entry is handed on,
 * nothing the three commands print may hold its mark, and the export stops until the index is
 * written again and never carries the mark. Each run is given a time, since one that opened a
 * FIFO would never end. */
function movedPage(plant: (dir: string) => void, storedAt = STORED_AT, moved = true): (string | undefined)[] {
   const same = '# Same\n\nThe same content.\n';
   const dir = minimalLayer();
   fs.mkdirSync(path.join(dir, PRIVATE), { recursive: true });
   link(dir, 'docs/ww-notes', '../.leji/work/private');
   put(dir, MOVED_TO, same);
   assert.equal(leji(dir, 'index').status, 0);
   const index = JSON.parse(read(dir, 'docs/context-index.json'));
   const page = index.entries.find((e: { path: string }) => e.path === MOVED_TO);
   const hash = createHash('sha256').update(same).digest('hex').slice(0, 16);
   assert.equal(page.contentHash, `sha256:${hash}`, 'the test names the hash the index stores');
   index.entries = index.entries.filter((e: unknown) => e !== page);
   index.entries.push({
      ...page,
      id: HANDED[0],
      path: storedAt,
      title: 'QQTITLE',
      summary: HANDED[1],
      ...(moved ? {} : { contentHash: 'sha256:0000000000000000' }),
   });
   put(dir, 'docs/context-index.json', JSON.stringify(index));
   plant(dir);
   const run = (...args: string[]): { status: number | null; printed: string } => {
      const r = spawnSync(process.execPath, [cli, ...args, '--root', dir], {
         encoding: 'utf8',
         env: { ...process.env, LEJI_NO_LOCAL: '1' },
         timeout: 30_000,
      });
      return { status: r.status, printed: `${args[0]} printed\n${r.stdout}${r.stderr}` };
   };
   // The index is written last, so each of the others meets the stored entry too.
   const runs = [run('viewer'), run('export', '--out', 'site'), run('index', '--json'), run('index')];
   assert.equal(runs[0].status, 0, runs[0].printed);
   assert.notEqual(runs[1].status, null, 'the export ends');
   assert.equal(runs[2].status, 0, runs[2].printed);
   const entries: { path: string; id: string; summary?: string }[] = JSON.parse(
      read(dir, 'docs/context-index.json'),
   ).entries;
   const found = entries.find((e) => e.path === MOVED_TO)!;
   if (found.id !== HANDED[0]) {
      const exported = (): string[] => (fs.existsSync(path.join(dir, 'site')) ? filesBelow(dir, 'site') : []);
      assert.deepEqual(marked(exported()), []);
      assert.equal(runs[1].status, 2, runs[1].printed);
      runs.push(run('export', '--out', 'site'));
      assert.equal(runs[4].status, 0, runs[4].printed);
      assert.ok(exported().length > 0);
      assert.deepEqual(marked([...exported(), ...runs.map((r) => r.printed)]), []);
   } else {
      assert.equal(runs[1].status, 0, runs[1].printed);
      assert.equal(read(dir, 'site/content/domain/page-moved.md'), read(dir, MOVED_TO));
   }
   return [found.id, found.summary];
}

const fifo = (at: string): string => {
   assert.equal(spawnSync('mkfifo', [at]).status, 0, 'mkfifo');
   return at;
};
const FIFO_SKIP = process.platform === 'win32' ? 'a FIFO is a POSIX entry' : false;

test('private folder: a stored entry whose path leads there hands no id or summary to any page', () => {
   const at = `${PRIVATE}/qq-page.md`;
   const cases: [string, (dir: string) => void][] = [
      ['the same content stands there', (dir) => put(dir, at, '# Same\n\nThe same content.\n')],
      ['another content stands there', (dir) => put(dir, at, '# Another\n')],
      ['nothing stands there', () => {}],
   ];
   for (const [name, plant] of cases) assert.deepEqual(movedPage(plant), NOTHING_HANDED, name);
   assert.deepEqual(
      movedPage(() => {}, STORED_AT, false),
      NOTHING_HANDED,
      'no page holds its content',
   );
});

test('private folder: what stands at the path of a stored entry there is never opened', { skip: FIFO_SKIP }, () => {
   const outside = (dir: string): void =>
      link(dir, `${PRIVATE}/qq-page.md`, fifo(path.join(tmpdir('leji-contain-out-'), 'page.md')));
   const cases: [string, (dir: string) => void, string?][] = [
      ['a FIFO', (dir) => void fifo(path.join(dir, PRIVATE, 'qq-page.md'))],
      ['a link that leaves the repository', outside],
      ['a link that leaves the repository, named directly', outside, `${PRIVATE}/qq-page.md`],
      [
         'a link that leaves the repository, reached by a link to it',
         (dir) => {
            outside(dir);
            link(dir, 'docs/ww-one.md', '../.leji/work/private/qq-page.md');
         },
         'docs/ww-one.md',
      ],
   ];
   for (const [name, plant, storedAt] of cases) assert.deepEqual(movedPage(plant, storedAt), NOTHING_HANDED, name);
   // A stored path that leaves the repository by no private place hands on as before.
   const left = (dir: string): void =>
      link(dir, 'docs/ww-out.md', fifo(path.join(tmpdir('leji-contain-out-'), 'page.md')));
   assert.deepEqual(movedPage(left, 'docs/ww-out.md'), HANDED);
});

test('private folder: a stored entry counts as private wherever the walk goes on from there', () => {
   // The private document has become a link to an ordinary path of the repository.
   const onwards = (dir: string): void => link(dir, `${PRIVATE}/qq-page.md`, '../../../docs/ww-next.md');
   const cases: [string, (dir: string) => void][] = [
      [
         'a link out of the repository',
         (dir) => link(dir, 'docs/ww-next.md', path.join(tmpdir('leji-contain-out-'), 'x.md')),
      ],
      ['a loop', (dir) => link(dir, 'docs/ww-next.md', 'ww-next.md')],
      ['nothing', () => {}],
      ['a document of the repository', (dir) => put(dir, 'docs/ww-next.md', '# Next\n')],
   ];
   for (const [name, plant] of cases) {
      const planted = (dir: string): void => {
         onwards(dir);
         plant(dir);
         link(dir, 'docs/ww-one.md', '../.leji/work/private/qq-page.md');
      };
      for (const storedAt of [STORED_AT, 'docs/ww-one.md']) {
         assert.deepEqual(movedPage(planted, storedAt), NOTHING_HANDED, `${name}, from ${storedAt}`);
      }
   }
   // The generated viewer is not private, and a path through it hands on as before.
   const viewer = (dir: string): void => link(dir, 'docs/ww-viewer.md', '../.leji/viewer/gone.md');
   assert.deepEqual(movedPage(viewer, 'docs/ww-viewer.md'), HANDED);
});

test(
   'private folder: a stored entry there hands nothing on when its path cannot be read',
   { skip: CLOSED_SKIP },
   () => {
      const closed: string[] = [];
      const close = (at: string): void => {
         closed.push(at);
         fs.chmodSync(at, 0o000);
      };
      try {
         assert.deepEqual(
            movedPage((dir) => close(path.join(dir, PRIVATE))),
            NOTHING_HANDED,
            'the private folder',
         );
         const beyond = (dir: string): void => {
            link(dir, `${PRIVATE}/qq-page.md`, '../../../shared/page.md');
            put(dir, 'shared/page.md', '# Shared\n');
            close(path.join(dir, 'shared'));
         };
         assert.deepEqual(movedPage(beyond), NOTHING_HANDED, 'an ordinary folder it leads on to');
         const before = (dir: string): void => {
            put(dir, 'shared/page.md', '# Shared\n');
            link(dir, 'shared/ww.md', '../.leji/work/private/qq-page.md');
            close(path.join(dir, 'shared'));
         };
         assert.deepEqual(movedPage(before, 'shared/ww.md'), NOTHING_HANDED, 'a folder that hides where it leads');
      } finally {
         for (const at of closed) fs.chmodSync(at, 0o755);
      }
   },
);

/** Shapes of a stored index that hold no entry with a path. */
const DAMAGED = ['""', '"qq"', '{}', 'null', '7', '[]', '[null]', '["docs/ww.md"]', '[["docs/ww.md"]]', '[{"path":7}]'];

test('private folder: a damaged stored index lists nothing, and a good entry beside a bad one counts', () => {
   const dir = privateLayer();
   const manifest = loadManifest(dir).manifest!;
   link(dir, 'docs/ww.md', '../.leji/work/private/0002-qqname.md');
   const lists = (entries: string): boolean => {
      put(dir, 'docs/context-index.json', `{"entries":${entries}}`);
      return storedIndexListsPrivate(dir, manifest) !== null;
   };
   assert.deepEqual(DAMAGED.filter(lists), []);
   assert.equal(lists('[null,"x",{"path":"docs/ww.md"}]'), true);
   // A private place whose document has since become a link to another path.
   for (const [name, target] of [
      ['out', path.join(tmpdir('leji-contain-out-'), 'out.md')],
      ['loop', '../../../docs/ww-loop.md'],
      ['own', '../../../docs/domain/overview.md'],
   ]) {
      link(dir, `${PRIVATE}/${name}.md`, target);
      link(dir, `docs/ww-${name}.md`, `../.leji/work/private/${name}.md`);
   }
   assert.equal(lists('[{"path":"docs/ww-out.md"}]'), true);
   assert.equal(lists('[{"path":"docs/ww-loop.md"}]'), true);
   assert.equal(lists('[{"path":"docs/ww-own.md"}]'), true, 'the layer does not index that path');
   const domainListing = read(dir, 'docs/context/domain.md');
   listing(dir, 'domain', ['docs/domain/', 'docs/ww-own.md']);
   assert.equal(lists('[{"path":"docs/ww-own.md"}]'), false, 'the layer indexes that path');
   assert.equal(lists('[{"path":"docs/ww-own.md"},{"path":"docs/ww-out.md"}]'), true, 'and not the other one');
   assert.equal(leji(dir, 'index').status, 0);
   assert.ok(read(dir, 'docs/context-index.json').includes('docs/ww-own.md'));
   assert.equal(leji(dir, 'export', '--out', 'site').status, 0, 'the written index does not stop the export');
   put(dir, 'docs/context/domain.md', domainListing);
   // A spelling no file can have, below the private folder.
   link(dir, 'docs/ww-notes', '../.leji/work/private');
   assert.equal(lists('[{"path":"docs/ww-notes/\\u0000.md"}]'), true);
   assert.equal(lists('[{"path":"docs/ww-notes/\\ud800.md"}]'), true);
   // What stands beside a good entry: a number of any size is JSON, a constant is not, and
   // depth hides nothing.
   const beside = (value: string): boolean => lists(`[${value},{"path":"docs/ww.md"}]`);
   const readable = ['1e999', '-1e999', '9'.repeat(5000), `${'['.repeat(20_000)}${']'.repeat(20_000)}`];
   assert.deepEqual(readable.map(beside), [true, true, true, true]);
   assert.deepEqual(['NaN', 'Infinity', '-Infinity', '01'].filter(beside), []);
   assert.equal(lists('[{"path":"docs/ww.md","path":"docs/x.md"}]'), false, 'the last of two members counts');

   // A byte that is no UTF-8 hides nothing.
   const bytes = Buffer.from('{"entries":[{"title":"?","path":"docs/ww.md"}]}');
   bytes[bytes.indexOf('?')] = 0xff;
   fs.writeFileSync(path.join(dir, 'docs/context-index.json'), bytes);
   assert.equal(storedIndexListsPrivate(dir, manifest), 'private');

   put(dir, 'docs/context-index.json', '{"entries":""}');
   const exported = leji(dir, 'export', '--out', 'site');
   assert.equal(exported.status, 0, exported.err);
});

test('private folder: the server gives no stored index that lists its documents in place of a live one', async () => {
   const dir = privateLayer();
   link(dir, 'docs/ww.md', '../.leji/work/private/0002-qqname.md');
   assert.equal(leji(dir, 'index').status, 0);
   const clean = read(dir, 'docs/context-index.json');
   const index = JSON.parse(clean);
   index.entries.push({ ...index.entries[0], id: 'qq-id', path: 'docs/ww.md', title: 'QQTITLE' });
   const listed = JSON.stringify(index);
   const manifestText = read(dir, 'leji.json');
   const servers = [await serveViewer(dir, 0, 'docs/')];
   /** What the server started last answers. */
   const get = async (page = 'context-index.json'): Promise<[number, string]> => {
      const address = servers.at(-1)!.address();
      assert.ok(address !== null && typeof address === 'object');
      const res = await fetch(`http://127.0.0.1:${address.port}/content/${page}`);
      return [res.status, await res.text()];
   };
   const live = async (): Promise<void> => {
      const [status, text] = await get();
      assert.equal(status, 200);
      assert.deepEqual(marked([text]), []);
      assert.notEqual(text, clean, 'the live index carries its own time');
   };
   try {
      const missing = await get('never.json');
      assert.equal(missing[0], 404);
      put(dir, 'docs/context-index.json', listed);
      await live();

      // No live index: a listed document is gone, then the manifest cannot be read.
      listing(dir, 'domain', ['docs/domain/', 'docs/nothing.md']);
      assert.deepEqual(await get(), missing);
      for (const entries of [...DAMAGED, '[{"path":"docs/domain/overview.md"}]']) {
         put(dir, 'docs/context-index.json', `{"entries":${entries}}`);
         assert.deepEqual(await get(), [200, `{"entries":${entries}}`], 'any other stored index is sent as it stands');
      }
      put(dir, 'docs/context-index.json', clean);
      assert.deepEqual(await get(), [200, clean]);

      put(dir, 'docs/context-index.json', listed);
      put(dir, 'leji.json', '{');
      assert.deepEqual(await get(), missing, 'the route is the one last known');
      put(dir, 'docs/context-index.json', clean);
      assert.deepEqual(await get(), [200, clean]);
      put(dir, 'leji.json', manifestText);

      // The file decides it, whatever spelling the request and the manifest use.
      put(dir, 'docs/context-index.json', listed);
      put(dir, 'docs/ww-copy.json', listed);
      link(dir, 'docs/ww-link.json', 'context-index.json');
      const overview = fs.existsSync(path.join(dir, 'docs/overview.md')) ? read(dir, 'docs/overview.md') : null;
      link(dir, 'docs/overview.md', 'context-index.json');
      const asked = ['context-index.json', '/context-index.json', 'ww-link.json', 'overview.md'];
      const declared = ['', './', '/'].map((at) => `docs/${at}context-index.json`);
      declared.push('docs/context-index.json/');
      if (fs.existsSync(path.join(dir, 'docs/CONTEXT-INDEX.json'))) {
         asked.push('CONTEXT-INDEX.json');
         declared.push('docs/CONTEXT-INDEX.json');
      }
      for (const indexPath of declared) {
         setManifest(dir, (m) => (m.machine = { indexPath }));
         for (const page of asked) assert.deepEqual(await get(page), missing, `${page} for ${indexPath}`);
      }
      assert.deepEqual(await get('ww-copy.json'), [200, listed], 'a copy is a file of its own');
      setManifest(dir, (m) => (m.machine = { indexPath: 'docs/context-index.json' }));
      fs.linkSync(path.join(dir, 'docs/context-index.json'), path.join(dir, 'docs/ww-hard.json'));
      assert.deepEqual(await get('ww-hard.json'), missing, 'a second name of the file');
      fs.rmSync(path.join(dir, 'docs/ww-hard.json'));
      // Another file is withheld only when the declared index cannot be looked up.
      link(dir, 'docs/ww-loop.json', 'ww-loop.json');
      for (const rel of ['ww-loop.json', 'ww-none.json', 'ww-none/x.json', 'ww-copy.json/x.json']) {
         setManifest(dir, (m) => (m.machine = { indexPath: `docs/${rel}` }));
         assert.deepEqual(await get('ww-copy.json'), [200, listed], `${rel} is not that file`);
      }
      if (!CLOSED_SKIP) {
         put(dir, 'docs/ww-shut/index.json', listed);
         setManifest(dir, (m) => (m.machine = { indexPath: 'docs/ww-shut/index.json' }));
         fs.chmodSync(path.join(dir, 'docs/ww-shut'), 0o000);
         try {
            assert.deepEqual(await get('ww-copy.json'), missing, 'an index that cannot be looked up');
         } finally {
            fs.chmodSync(path.join(dir, 'docs/ww-shut'), 0o755);
         }
      }
      fs.rmSync(path.join(dir, 'docs/ww-loop.json'));
      fs.rmSync(path.join(dir, 'docs/overview.md'));
      if (overview !== null) put(dir, 'docs/overview.md', overview);
      // The live index is given at the cleaned route.
      const domainListing = read(dir, 'docs/context/domain.md');
      listing(dir, 'domain', ['docs/domain/']);
      for (const indexPath of ['docs/./context-index.json', 'docs/context-index.json/']) {
         setManifest(dir, (m) => (m.machine = { indexPath }));
         await live();
      }
      put(dir, 'docs/context/domain.md', domainListing);

      // An index the manifest names elsewhere has its own route, and a link to it is followed.
      put(dir, 'docs/other/kept.json', listed);
      link(dir, 'docs/ww-index.json', 'other/kept.json');
      setManifest(dir, (m) => (m.machine = { indexPath: 'docs/ww-index.json' }));
      assert.deepEqual(await get('ww-index.json'), missing);
      servers.push(await serveViewer(dir, 0, 'docs/'));
      put(dir, 'leji.json', '{');
      assert.deepEqual(await get('ww-index.json'), missing, 'the route is known from the start');
   } finally {
      for (const server of servers) server.close();
   }
});

test(
   'private folder: the server withholds a listed index when the layer cannot be read',
   { skip: CLOSED_SKIP },
   async () => {
      const dir = privateLayer();
      // A path the layer indexes, which passes through the private folder to an ordinary document.
      put(dir, 'shared/page.md', '# Shared\n');
      link(dir, `${PRIVATE}/own.md`, '../../../shared/page.md');
      link(dir, 'docs/ww-own.md', '../.leji/work/private/own.md');
      listing(dir, 'domain', ['docs/domain/', 'docs/ww-own.md']);
      assert.equal(leji(dir, 'index').status, 0);
      const index = JSON.parse(read(dir, 'docs/context-index.json'));
      const own = index.entries.find((e: { path: string }) => e.path === 'docs/ww-own.md');
      own.summary = HANDED[1];
      put(dir, 'docs/context-index.json', JSON.stringify(index));
      link(dir, 'docs/overview.md', 'context-index.json');
      link(dir, 'docs/ww-link.json', 'context-index.json');
      put(dir, 'docs/ww-plain.txt', 'plain');
      const server = await serveViewer(dir, 0, 'docs/');
      try {
         const address = server.address();
         assert.ok(address !== null && typeof address === 'object');
         const get = async (page: string): Promise<[number, string]> => {
            const res = await fetch(`http://127.0.0.1:${address.port}/content/${page}`);
            return [res.status, await res.text()];
         };
         const inputs = ['leji.json', 'docs/context/domain.md', 'docs/context-index.json', 'docs/domain/overview.md'];
         for (const rel of [...inputs, 'shared/page.md', 'shared', PRIVATE]) {
            // The server keeps a live index, and closing the file is all that happens to it.
            const [status, text] = await get('context-index.json');
            assert.equal(status, 200, `before ${rel} closes`);
            assert.ok(text.includes(HANDED[1]!), 'what is stored for a path the layer indexes is carried');
            const at = path.join(dir, rel);
            const { mode } = fs.statSync(at);
            fs.chmodSync(at, 0o000);
            try {
               for (const page of ['context-index.json', 'ww-link.json', 'overview.md']) {
                  assert.deepEqual(await get(page), [404, 'not found'], `${rel} closed, ${page}`);
               }
               assert.deepEqual(await get('ww-plain.txt'), [200, 'plain'], `${rel} closed`);
            } finally {
               fs.chmodSync(at, mode);
            }
         }
      } finally {
         server.close();
      }
   },
);

test('private folder: the server makes its index again when anything it is made from changes', async () => {
   const dir = privateLayer();
   put(dir, 'shared/page.md', '# Shared\n');
   const more = (kind: string): void =>
      put(dir, 'shared/more.md', `# More\n\n\`\`\`leji-index${kind}\n- path: shared/page.md\n\`\`\`\n`);
   more('');
   setManifest(dir, (m) => {
      (m.categories as Record<string, { indexes: string[] }>).domain!.indexes.push('shared/more.md');
   });
   assert.equal(leji(dir, 'index').status, 0);
   const index = JSON.parse(read(dir, 'docs/context-index.json'));
   index.entries.find((e: { path: string }) => e.path === 'shared/page.md').summary = HANDED[1];
   put(dir, 'docs/context-index.json', JSON.stringify(index));
   const server = await serveViewer(dir, 0, 'docs/');
   try {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      const page = async (rel: string): Promise<{ title: string; kind: string; summary?: string } | undefined> => {
         const res = await fetch(`http://127.0.0.1:${address.port}/content/context-index.json`);
         return JSON.parse(await res.text()).entries.find((e: { path: string }) => e.path === rel);
      };
      assert.equal((await page('shared/page.md'))!.summary, HANDED[1]);
      fs.rmSync(path.join(dir, 'docs/context-index.json'));
      assert.equal((await page('shared/page.md'))!.summary, undefined, 'the stored index is gone');
      put(dir, 'shared/page.md', '# Shared again\n');
      assert.equal((await page('shared/page.md'))!.title, 'Shared again', 'a document outside the content root');
      more(' record');
      assert.equal((await page('shared/page.md'))!.kind, 'record', 'an index file outside the content root');
   } finally {
      server.close();
   }
});

test('private folder: a stored entry whose place cannot be looked up counts as private', async () => {
   const dir = privateLayer();
   const manifest = loadManifest(dir).manifest!;
   put(dir, 'docs/sub/page.md', '# Page\n');
   link(dir, 'docs/sub/ww.md', '../../.leji/work/private/0002-qqname.md');
   link(dir, 'docs/sub/out.md', path.join(tmpdir('leji-contain-out-'), 'out.md'));
   link(dir, 'docs/sub/loop.md', 'loop.md');
   assert.equal(leji(dir, 'index').status, 0);
   const index = JSON.parse(read(dir, 'docs/context-index.json'));
   const lists = (at: string): boolean => {
      const entry = { ...index.entries[0], id: 'qq-id', path: at, title: 'QQTITLE' };
      put(dir, 'docs/context-index.json', JSON.stringify({ ...index, entries: [...index.entries, entry] }));
      return storedIndexListsPrivate(dir, manifest) !== null;
   };
   const open = ['docs/sub/page.md', 'docs/sub/none.md', 'docs/none/x.md', 'docs/sub/out.md', 'docs/sub/loop.md'];
   assert.deepEqual([...open, 'docs/sub/page.md/x.md'].filter(lists), [], 'an answered lookup changes nothing');
   assert.equal(lists('docs/\0.md'), true, 'a lookup the runtime refuses');
   if (CLOSED_SKIP) return;
   assert.equal(lists(`docs/${'x'.repeat(300)}.md`), true, 'a lookup the system refuses');
   const server = await serveViewer(dir, 0, 'docs/');
   fs.chmodSync(path.join(dir, 'docs/sub'), 0o000);
   try {
      assert.deepEqual(open.filter(lists), [
         'docs/sub/page.md',
         'docs/sub/none.md',
         'docs/sub/out.md',
         'docs/sub/loop.md',
      ]);
      assert.equal(lists('docs/sub/ww.md'), true);
      // No live index: a listed document is gone.
      listing(dir, 'domain', ['docs/domain/', 'docs/nothing.md']);
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      const res = await fetch(`http://127.0.0.1:${address.port}/content/context-index.json`);
      assert.deepEqual([res.status, await res.text()], [404, 'not found']);
      assert.notEqual(leji(dir, 'export', '--out', 'site').status, 0);
      assert.equal(fs.existsSync(path.join(dir, 'site')), false);
   } finally {
      fs.chmodSync(path.join(dir, 'docs/sub'), 0o755);
      server.close();
   }
});

test('private folder: an export stops when its stored index cannot be looked up', { skip: CLOSED_SKIP }, () => {
   const dir = privateLayer();
   link(dir, 'docs/ww.md', '../.leji/work/private/0002-qqname.md');
   assert.equal(leji(dir, 'index').status, 0);
   const index = JSON.parse(read(dir, 'docs/context-index.json'));
   index.entries.push({ ...index.entries[0], id: 'qq-id', path: 'docs/ww.md', title: 'QQTITLE' });
   put(dir, 'docs/context-index.json', JSON.stringify(index));
   fs.mkdirSync(path.join(dir, 'ww-at'));
   link(dir, 'ww-at/index.json', '../docs/context-index.json');
   setManifest(dir, (m) => (m.machine = { indexPath: 'ww-at/index.json' }));
   const stopped = (why: string): void => {
      const run = leji(dir, 'export', '--out', 'site');
      assert.equal(run.status, 2, run.err);
      assert.ok(run.err.includes(`ww-at/index.json ${why}, then export again`), run.err);
      assert.equal(fs.existsSync(path.join(dir, 'site')), false);
   };
   stopped("lists documents in leji's private folder; run leji index");
   fs.chmodSync(path.join(dir, 'ww-at'), 0o000);
   try {
      stopped('cannot be looked up; check the permissions on its path');
   } finally {
      fs.chmodSync(path.join(dir, 'ww-at'), 0o755);
   }
   // The same behind a link out of the repository.
   const shut = path.join(tmpdir('leji-contain-shut-'), 'shut');
   fs.mkdirSync(shut);
   fs.rmSync(path.join(dir, 'ww-at/index.json'));
   link(dir, 'ww-at/index.json', path.join(shut, 'index.json'));
   fs.chmodSync(shut, 0o000);
   try {
      stopped('cannot be looked up; check the permissions on its path');
   } finally {
      fs.chmodSync(shut, 0o755);
   }
   assert.equal(leji(dir, 'export', '--out', 'site').status, 0, 'nothing stands there');
});

/** Add an entry for `at`, with a private title, to the index stored at `rel`. */
function storeEntry(dir: string, at: string, rel = 'docs/context-index.json'): void {
   const index = JSON.parse(read(dir, rel));
   index.entries.push({ ...index.entries[0], id: 'qq-id', path: at, title: 'QQTITLE' });
   put(dir, rel, JSON.stringify(index));
}

test('private folder: a stored entry behind a link out of the repository counts by where the disk takes it', async () => {
   const dir = fs.realpathSync(privateLayer());
   const beside = fs.realpathSync(tmpdir('leji-contain-via-'));
   const via = path.join(beside, 'via');
   fs.symlinkSync(dir, via);
   fs.symlinkSync(path.join(dir, '.leji', 'work'), path.join(beside, 'hop'));
   fs.symlinkSync('ring', path.join(beside, 'ring'));
   put(beside, 'page.md', '# Outside\n');
   link(dir, `${PRIVATE}/own.md`, '../../../docs/domain/overview.md');
   const top = path.parse(dir).root.length;
   const cases: [name: string, target: string, below: string, want: string | null][] = [
      ['the root under another name', path.join(via, PRIVATE), '0002-qqname.md', 'private'],
      ['out by its own parent', `../../${path.basename(dir)}/${PRIVATE}`, '0002-qqname.md', 'private'],
      ['past the top', '../'.repeat(64) + path.join(dir.slice(top), PRIVATE), '0002-qqname.md', 'private'],
      ['a link that comes back', path.join(beside, 'hop'), 'private/0002-qqname.md', 'private'],
      ['on to an ordinary page', path.join(via, PRIVATE), 'own.md', 'private'],
      ['a private document that is gone', path.join(via, PRIVATE), 'never.md', 'private'],
      ['an ordinary folder', path.join(via, 'docs', 'domain'), 'overview.md', null],
      ['the generated viewer', path.join(via, '.leji', 'viewer'), 'gone.md', null],
      ['a place outside', beside, 'page.md', null],
      ['nothing', path.join(beside, 'never'), 'x.md', null],
      ['a loop', path.join(beside, 'ring'), 'x.md', null],
      ['below a file', path.join(beside, 'page.md'), 'x.md', null],
   ];
   const shut = path.join(beside, 'shut');
   fs.mkdirSync(shut);
   if (!CLOSED_SKIP) {
      cases.push(['a closed folder', path.join(shut, 'in'), 'x.md', 'unknown']);
      fs.chmodSync(shut, 0o000);
   }
   try {
      for (const [i, [, target]] of cases.entries()) link(dir, `docs/ww-${i}`, target);
      const stored = cases.map(([, , below], i) => `docs/ww-${i}/${below}`);
      for (const root of [dir, via]) {
         const places = stored.map(storedPlaces(root));
         assert.deepEqual(
            cases.map(([name], i) => [name, places[i]]),
            cases.map(([name, , , want]) => [name, want]),
            root,
         );
      }
      assert.deepEqual(stored.filter(privatePaths(dir)), [], 'what the layer indexes today is asked as before');

      const domainListing = read(dir, 'docs/context/domain.md');
      const asked = async (root: string): Promise<[number | null, string, number]> => {
         const run = leji(root, 'export', '--out', 'site');
         const server = await serveViewer(root, 0, 'docs/');
         try {
            // No live index: a listed document is gone.
            listing(dir, 'domain', ['docs/nothing.md']);
            const address = server.address();
            assert.ok(address !== null && typeof address === 'object');
            const res = await fetch(`http://127.0.0.1:${address.port}/content/context-index.json`);
            await res.text();
            return [run.status, run.err, res.status];
         } finally {
            server.close();
            put(dir, 'docs/context/domain.md', domainListing);
         }
      };
      const says: Record<string, string> = {
         private: "lists documents in leji's private folder; run leji index, then export again",
         unknown:
            'lists documents that cannot be looked up; check the permissions on their paths, run leji index, then export again',
      };
      for (const i of [0, 8, 12].filter((at) => at < cases.length)) {
         const [name, , , want] = cases[i]!;
         assert.equal(leji(dir, 'index').status, 0);
         storeEntry(dir, stored[i]!);
         for (const root of [dir, via]) {
            const [status, err, served] = await asked(root);
            assert.deepEqual([status, served], want === null ? [0, 200] : [2, 404], `${name}, ${root}: ${err}`);
            if (want !== null) assert.ok(err.includes(`docs/context-index.json ${says[want]}`), err);
            assert.equal(fs.existsSync(path.join(dir, 'site')), want === null, name);
            fs.rmSync(path.join(dir, 'site'), { recursive: true, force: true });
         }
         assert.equal(leji(dir, 'index').status, 0, `${name}: what the export says to run`);
         assert.equal(leji(dir, 'export', '--out', 'site').status, 0, `${name}: and then the export`);
         fs.rmSync(path.join(dir, 'site'), { recursive: true });
      }
   } finally {
      fs.chmodSync(shut, 0o755);
   }
});

test('private folder: an export knows its index by the file, whatever the manifest spells', () => {
   const [composed, decomposed] = ['caf\u00e9', 'cafe\u0301'];
   const cases: [name: string, stands: string, declared: string, plant?: (dir: string) => void][] = [
      ['one Unicode form', `docs/${composed}/ix.json`, `docs/${decomposed}/ix.json`],
      ['the other', `docs/${decomposed}/ix.json`, `docs/${composed}/ix.json`],
      ['a long s', 'docs/ix.json', 'doc\u017f/ix.json'],
      [
         'a second name of the file',
         'docs/ix.json',
         'ix.json',
         (dir) => fs.linkSync(`${dir}/docs/ix.json`, `${dir}/ix.json`),
      ],
      [
         'a link out and back',
         'docs/ix.json',
         'ix.json',
         (dir) => link(dir, 'ix.json', `../${path.basename(dir)}/docs/ix.json`),
      ],
      ['another file', 'docs/ix.json', 'ix.json', (dir) => fs.copyFileSync(`${dir}/docs/ix.json`, `${dir}/ix.json`)],
      ['no file', 'docs/ix.json', 'docs/none.json'],
   ];
   for (const [name, stands, declared, plant] of cases) {
      const dir = privateLayer();
      link(dir, 'docs/ww.md', '../.leji/work/private/0002-qqname.md');
      assert.equal(leji(dir, 'index').status, 0);
      const clean = read(dir, 'docs/context-index.json');
      put(dir, stands, clean);
      plant?.(dir);
      setManifest(dir, (m) => (m.machine = { indexPath: declared }));
      assert.equal(leji(dir, 'export', '--out', 'site').status, 0, `${name}: an index that lists nothing private`);
      fs.rmSync(path.join(dir, 'site'), { recursive: true });
      storeEntry(dir, 'docs/ww.md', stands);
      // The disk says which it is: where it tells two spellings apart, no index stands at the declared one.
      const same = name !== 'another file' && fs.existsSync(path.join(dir, declared));
      const run = leji(dir, 'export', '--out', 'site');
      assert.equal(run.status, same ? 2 : 0, `${name}: ${run.err}`);
      if (same) assert.ok(run.err.includes(`${declared} lists documents in leji's private folder`), run.err);
      assert.equal(fs.existsSync(path.join(dir, 'site')), !same, name);
   }
});

test('private folder: a README left out governs no directory entry', () => {
   const dir = privateLayer();
   put(dir, `${PRIVATE}/README.md`, '# QQREADME\n');
   link(dir, 'docs/plain/README.md', '../../.leji/work/private/README.md');
   listing(dir, 'domain', ['docs/domain/', 'docs/plain/', 'docs/plain/README.md']);
   assert.deepEqual(categoryFindings(dir), [
      'warning index-entry-empty docs/context/domain.md: directory entry "docs/plain/" contains no markdown',
      `warning index-entry-missing docs/context/domain.md: entry "docs/plain/README.md" leads into ${LEFT_OUT}`,
   ]);
});

test('private folder: a folder that can be entered but not listed changes no answer', { skip: CLOSED_SKIP }, () => {
   const dir = privateLayer();
   link(dir, 'docs/ww.md', '../.leji/work/private/0002-qqname.md');
   put(dir, 'shared/page.md', '---\ntitle: A closed page\n---\n');
   link(dir, 'docs/closed.md', '../shared/page.md');
   listing(dir, 'domain', ['docs/domain/', 'docs/ww.md', 'docs/closed.md']);
   setManifest(dir, (m) => (m.viewer = { pins: ['docs/closed.md', 'docs/ww.md'] }));
   const closed = [path.join(dir, PRIVATE), path.join(dir, 'shared')];
   for (const at of closed) fs.chmodSync(at, 0o311);
   try {
      const manifest = loadManifest(dir).manifest!;
      const { index } = generateIndex(dir, manifest);
      assert.deepEqual(marked([JSON.stringify(index)]), []);
      assert.ok(
         index.entries.some((e) => e.path === 'docs/closed.md' && e.title === 'A closed page'),
         'a public page keeps its title',
      );
      const { text: sidebar } = assembleSidebar(dir, manifest, index.entries, []);
      assert.deepEqual(marked([sidebar]), []);
      assert.match(sidebar, /\[A closed page\]\(/);
   } finally {
      for (const at of closed) fs.chmodSync(at, 0o755);
   }
});

test('private folder: the question answers by where a path leads, whatever its spelling', () => {
   const dir = fs.realpathSync(privateLayer());
   put(dir, '.leji/viewer/page.md', '# Generated\n');
   put(dir, 'docs/other/page.md', '# Other\n');
   const via = path.join(fs.realpathSync(tmpdir('leji-contain-via-')), 'via');
   fs.symlinkSync(dir, via);
   link(dir, 'docs/to-other', 'other');
   link(dir, 'docs/to-viewer.md', '../.leji/viewer/page.md');
   link(dir, 'docs/to-missing.md', '../.leji/work/private/never.md');
   link(dir, 'docs/to-private', '../.leji/work/private');
   link(dir, 'docs/twice', 'to-private');
   link(dir, `${PRIVATE}/to-public.md`, '../../../docs/domain/overview.md');
   link(dir, 'docs/by-root', path.join(via, PRIVATE));
   link(dir, 'docs/out', tmpdir('leji-contain-out-'));
   const answers = (root: string, paths: string[]): string[] => paths.filter(privatePaths(root));
   const no = ['docs/', 'docs/domain/overview.md', 'docs/nothing.md', 'docs/to-other/page.md', 'docs/to-viewer.md'];
   const yes = [
      '.leji/',
      '.leji/work/private/0002-qqname.md',
      '.leji/work/private/to-public.md',
      'docs/to-missing.md',
      'docs/to-private/',
      'docs/to-private/0002-qqname.md',
      'docs/twice/0002-qqname.md',
   ];
   assert.deepEqual(answers(dir, [...no, '.leji/viewer/page.md', 'docs/out/x.md', ...yes]), yes);
   // A link that names the root by the spelling a command was given leads inside it.
   assert.deepEqual(answers(via, [...no, 'docs/by-root/0002-qqname.md']), ['docs/by-root/0002-qqname.md']);
   assert.deepEqual(answers(path.join(dir, 'never'), ['docs/x.md']), [], 'a root that does not stand');
});

test('private folder: another letter case of the folder is the same folder', (t) => {
   const dir = privateLayer();
   if (!fs.existsSync(path.join(dir, '.LEJI'))) return t.skip('this volume tells letter case apart');
   put(dir, '.leji/viewer/page.md', '# Generated\n');
   link(dir, 'docs/ww-notes', '../.LEJI/work/private');
   link(dir, 'docs/ww-viewer.md', '../.leji/VIEWER/page.md');
   listing(dir, 'domain', ['docs/domain/', 'docs/ww-notes/', '.LEJI/work/private/']);
   assert.deepEqual(categoryFindings(dir), [
      `warning index-entry-missing docs/context/domain.md: entry "docs/ww-notes/" leads into ${LEFT_OUT}`,
      `warning index-entry-missing docs/context/domain.md: entry ".LEJI/work/private/" leads into ${LEFT_OUT}`,
   ]);
   assert.equal(privatePaths(dir)('docs/ww-viewer.md'), false, 'the generated viewer is not private');

   // A stored entry's path is judged by the disk's own spelling, wherever it leads on to.
   link(dir, '.leji/viewer/on.md', '../../docs/ww-next.md');
   link(dir, '.leji/work/on.md', '../../docs/ww-next.md');
   for (const [name, at] of Object.entries({ on: 'VIEWER/on.md', gone: 'VIEWER/gone.md', folder: 'VIEWER' })) {
      link(dir, `docs/ww-${name}.md`, `../.leji/${at}`);
   }
   link(dir, 'docs/ww-other.md', '../.LEJI/WORK/on.md');
   const stored = [
      'docs/ww-on.md',
      'docs/ww-gone.md',
      'docs/ww-folder.md',
      '.leji/VIEWER/on.md',
      '.LEJI/VIEWER/gone.md',
   ];
   for (const stands of [false, true]) {
      if (stands) put(dir, 'docs/ww-next.md', '# Next\n');
      assert.deepEqual(stored.filter(privatePaths(dir, true)), [], `the viewer, ${stands}`);
      const others = ['docs/ww-other.md', '.leji/WORK/on.md', '.LEJI/work/gone.md'];
      assert.deepEqual(others.filter(privatePaths(dir, true)), others, `the rest, ${stands}`);
   }
   fs.rmSync(path.join(dir, '.leji/viewer'), { recursive: true });
   link(dir, '.leji/viewer', '../docs/domain');
   assert.equal(privatePaths(dir, true)('.leji/VIEWER/gone.md'), false, 'the viewer is itself a link');
   const handed = (at: string): (string | undefined)[] =>
      movedPage((layer) => link(layer, 'docs/ww-viewer.md', at), 'docs/ww-viewer.md');
   assert.deepEqual(handed('../.leji/VIEWER/gone.md'), HANDED);
});

test('private folder: the walk asks the declared path, then each folder before it enters it', () => {
   const dir = minimalLayer();
   put(dir, 'docs/tree/a/one.md', '# One\n');
   put(dir, 'docs/tree/b/two.md', '# Two\n');
   put(dir, 'docs/tree/top.md', '# Top\n');
   const asked: string[] = [];
   const walk = (rel: string, no: string): string[] =>
      walkMd(dir, rel, (p) => {
         asked.push(p);
         return p === no;
      });
   assert.deepEqual(walk('docs/tree/', 'docs/tree/a'), ['docs/tree/b/two.md', 'docs/tree/top.md']);
   assert.equal(asked[0], 'docs/tree/');
   assert.deepEqual(asked.slice(1).sort(), ['docs/tree/a', 'docs/tree/b']);
   assert.deepEqual(walk('docs/tree/', 'docs/tree/'), []);
   assert.deepEqual(walk('docs/tree/top.md', 'docs/tree/top.md'), []);
});

test('private folder: profiles and links between ordinary folders read as before', () => {
   const dir = minimalLayer();
   const profile = '---\nid: core\nname: Core\nrole: core\npurpose: The core profile.\n---\n\n# Core\n';
   put(dir, `${PRIVATE}/core.md`, profile);
   link(dir, 'docs/agents', '../.leji/work/private');
   assert.deepEqual(
      scanAgentProfiles(dir, loadManifest(dir).manifest!).map((p) => [p.relPath, p.frontmatter?.name]),
      [['docs/agents/core.md', 'Core']],
   );

   put(dir, 'docs/records/0002-linked.md', PRIVATE_RECORD.replace(/^id: .*$/m, 'id: linked'));
   link(dir, 'docs/decisions', 'records');
   assert.deepEqual(categoryFindings(dir), []);
   const { index } = generateIndex(dir, loadManifest(dir).manifest!);
   const entry = index.entries.find((e) => e.path === 'docs/decisions/0002-linked.md');
   assert.deepEqual([entry?.id, entry?.title, entry?.summary], ['linked', 'QQTITLE', 'QQSUMMARY']);
});

test(
   'private folder: a junction there gives nothing on Windows',
   { skip: process.platform === 'win32' ? false : 'Windows only: a junction is a Windows reparse point' },
   async () => {
      const dir = privateLayer();
      const target = path.join(dir, '.leji', 'work', 'private');
      fs.symlinkSync(target, path.join(dir, 'docs', 'domain', 'ww-inside'), 'junction');
      fs.symlinkSync(target, path.join(dir, 'docs', 'ww-notes'), 'junction');
      listing(dir, 'domain', ['docs/domain/', 'docs/ww-notes/']);
      assert.deepEqual(marked(await published(dir)), []);
      // No warning for the junction inside: the listing types it as a link, which no walk enters.
      assert.deepEqual(categoryFindings(dir), [
         `warning index-entry-missing docs/context/domain.md: entry "docs/ww-notes/" leads into ${LEFT_OUT}`,
      ]);
   },
);

// --- a leji.json that links there -------------------------------------------
//
// Every field of the manifest can reach a page, so a leji.json that leads into the private
// folder is refused, as one that leads out of the repository is. Each layer here keeps a
// valid manifest, marked `qq`, in that folder.

const LEADS_THERE = "leji.json leads into leji's private folder";
const UNPLACED = 'the place of leji.json could not be checked';
const LEADS_OUT = 'leji.json resolves outside the layer root';
/** What `adopt --wire-adapters` says of a manifest that does not load, whatever the reason. */
const UNREADABLE = 'leji.json is not a readable layer manifest; run `leji validate` for detail';

/** The private layer with its manifest, marked, moved to `at`. No leji.json stands. */
function movedManifest(at = `${PRIVATE}/leji.json`): string {
   const dir = privateLayer();
   setManifest(dir, (m) => {
      m.name = 'qq-name';
      m.description = 'QQDESCRIPTION';
      m.owners = { primary: { name: 'QQOWNER' } };
      m.viewer = { title: 'QQVIEWER', pins: [{ path: 'docs/domain/overview.md', label: 'QQPIN' }] };
   });
   fs.mkdirSync(path.dirname(path.join(dir, at)), { recursive: true });
   fs.renameSync(path.join(dir, 'leji.json'), path.join(dir, at));
   return dir;
}

/** What the loader says of the layer's manifest: its one finding, or its name. */
function loaded(root: string): string {
   const { manifest, findings } = loadManifest(root);
   if (manifest !== null) return `loaded ${manifest.name}`;
   assert.equal(findings.length, 1);
   assert.deepEqual([findings[0].severity, findings[0].path], ['error', 'leji.json']);
   return `${findings[0].rule}: ${findings[0].message}`;
}

/** Every entry below `dir`: a link by its target, a file by its bytes. */
function entries(dir: string, rel = ''): string[] {
   return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
      const below = path.join(rel, e.name);
      const at = path.join(dir, below);
      if (e.isDirectory()) return [below, ...entries(dir, below)];
      return [`${below} ${e.isSymbolicLink() ? fs.readlinkSync(at) : fs.readFileSync(at, 'base64')}`];
   });
}

/** Every command that loads the manifest, with arguments that bring it to the loader. */
const LOADING = [
   'validate',
   'validate --json',
   'index',
   'index --check',
   'viewer',
   'viewer serve --port 0',
   'view --port 0',
   'export --out site',
   'viewer build --out site',
   'status',
   'conformance',
   'freshness',
   'badge',
   'route --paths docs/domain/overview.md',
   'changelog check',
   'changelog compact --before 2020-01-01',
   'mounts status',
   'mounts hydrate',
   'mounts locate other',
   `mounts update-pin other --to ${'a'.repeat(40)}`,
   'agent --name helper',
   'adopt --yes --wire-adapters',
   'adopt --yes --wire-adapters --dry-run',
   'ci --provider github',
   'ci --hooks',
   'doctor',
   'start --json',
];

/** The ways a leji.json leads to the manifest at `to`, or, for the last, to a file beside
 * it that does not stand. */
const LEADING: [name: string, plant: (dir: string, to: string) => void][] = [
   ['a direct link', (d, to) => link(d, 'leji.json', to)],
   [
      'a linked folder on the way',
      (d, to) => {
         link(d, 'shared', path.dirname(to));
         link(d, 'leji.json', 'shared/leji.json');
      },
   ],
   [
      'a chain of links',
      (d, to) => {
         link(d, 'docs/two.json', path.isAbsolute(to) ? to : `../${to}`);
         link(d, 'one.json', 'docs/two.json');
         link(d, 'leji.json', 'one.json');
      },
   ],
   ['a missing target', (d, to) => link(d, 'leji.json', path.join(path.dirname(to), 'never.json'))],
];

/** What a command must print to show that it asked for the manifest, which a usage error, alike
 * in both layers, would not. `adopt --wire-adapters` never asks for one whose target is
 * missing: it takes the repository for one with no layer, and stops when it comes to write a
 * leji.json there. */
function wordsOf(command: string, leading: string): string {
   if (!command.includes('--wire-adapters')) return LEADS_THERE;
   if (leading !== 'a missing target') return UNREADABLE;
   return command.includes('--dry-run') ? 'No files written (--dry-run).' : 'leji.json already exists here;';
}

/** Spellings of the root of a layer whose `..` the system cannot pass, or passes to another
 * folder. The path is cleaned by its text before anything is read, so each names the layer. */
const TYPED: [name: string, tail: string][] = [
   ['a missing name', 'nosuch/..'],
   ['a file', 'afile/..'],
   ['a link to a missing folder', 'lnk/..'],
   ['a link that stands', 'to/../docs/..'],
];

/** Plant what the spellings go through. */
function typed(dir: string): void {
   put(dir, 'afile', 'a file\n');
   link(dir, 'lnk', 'nowhere');
   link(dir, 'to', PRIVATE);
}

for (const [name, plant, tail] of [
   ...LEADING,
   ...TYPED.map(([through, tail]) => [`the root typed through ${through}`, LEADING[0]![1], tail] as const),
] as [string, (typeof LEADING)[number][1], string?][]) {
   test(`linked manifest: every command ends as over a link out of the repository, and writes nothing (${name})`, () => {
      const layers = [movedManifest(), movedManifest()];
      const outside = path.join(tmpdir('leji-contain-out-'), 'leji.json');
      fs.copyFileSync(path.join(layers[1], PRIVATE, 'leji.json'), outside);
      plant(layers[0], `${PRIVATE}/leji.json`);
      plant(layers[1], outside);
      for (const dir of layers) {
         typed(dir);
         put(dir, 'CLAUDE.md', 'Ask before a deploy.\n');
         // As leji leaves a repository: `adopt` adds this line where it is missing, before it stops.
         put(dir, '.gitignore', '.leji/\n');
      }
      const stood = layers.map((dir) => entries(dir));
      for (const command of LOADING) {
         const [there, out] = layers.map((dir) =>
            leji(tail === undefined ? dir : `${dir}/${tail}`, ...command.split(' ')),
         );
         const words = wordsOf(command, name);
         assert.ok(`${there.out}${there.err}`.includes(words), `${command}: ${there.out}${there.err}`);
         assert.equal(there.status === 0, words.includes('(--dry-run)'), command);
         assert.deepEqual(there, { ...out, out: out.out.replaceAll(LEADS_OUT, LEADS_THERE) }, command);
         assert.deepEqual(marked([there.out, there.err]), [], command);
         assert.deepEqual(
            layers.map((dir) => entries(dir)),
            stood,
            command,
         );
      }
   });
}

test('linked manifest: what counts is where the link leads, all links followed', () => {
   const there = `manifest-parse: ${LEADS_THERE}`;
   const cases: [name: string, plant: (dir: string) => void, answer: string][] = [
      ...LEADING.map(([name, plant]): [string, (d: string) => void, string] => [
         name,
         (d) => plant(d, `${PRIVATE}/leji.json`),
         there,
      ]),
      ['an absolute target', (d) => link(d, 'leji.json', path.join(d, PRIVATE, 'leji.json')), there],
      ['a missing folder', (d) => link(d, 'leji.json', '.leji/never/leji.json'), there],
      ['the private folder itself', (d) => link(d, 'leji.json', PRIVATE), there],
      ...['mounts', 'dist', 'later-role'].map((role): [string, (d: string) => void, string] => [
         `.leji/${role}/`,
         (d) => {
            put(d, `.leji/${role}/leji.json`, read(d, `${PRIVATE}/leji.json`));
            link(d, 'leji.json', `.leji/${role}/leji.json`);
         },
         there,
      ]),
      [
         'a private name that is itself a link to an ordinary file',
         (d) => {
            put(d, 'config/leji.json', read(d, `${PRIVATE}/leji.json`));
            link(d, `${PRIVATE}/on.json`, '../../../config/leji.json');
            link(d, 'leji.json', `${PRIVATE}/on.json`);
         },
         'loaded qq-name',
      ],
      [
         'a public role',
         (d) => {
            put(d, '.leji/viewer/leji.json', read(d, `${PRIVATE}/leji.json`));
            link(d, 'leji.json', '.leji/viewer/leji.json');
         },
         'loaded qq-name',
      ],
      [
         'a loop',
         (d) => {
            link(d, 'one.json', 'leji.json');
            link(d, 'leji.json', 'one.json');
         },
         `manifest-parse: ${LEADS_OUT}`,
      ],
      [
         'a missing ordinary target',
         (d) => link(d, 'leji.json', 'config/never.json'),
         'manifest-missing: no leji.json at the repository root',
      ],
   ];
   for (const [name, plant, answer] of cases) {
      const dir = fs.realpathSync(movedManifest());
      plant(dir);
      assert.equal(loaded(dir), answer, name);
   }
});

test('linked manifest: the private folder is known under another letter case', () => {
   for (const [stored, spelled] of [
      ['.leji', '.LEJI'],
      ['.LEJI', '.leji'],
      ['.LEJI', '.LEJI'],
   ]) {
      const dir = movedManifest('held.json');
      fs.rmSync(path.join(dir, '.leji'), { recursive: true });
      put(dir, `${stored}/work/leji.json`, read(dir, 'held.json'));
      link(dir, 'leji.json', `${spelled}/work/leji.json`);
      const one = fs.existsSync(path.join(dir, stored === '.leji' ? '.LEJI' : '.leji'));
      // Where the disk holds the two apart, `.LEJI` is a folder of the team's.
      const apart = stored === spelled ? 'loaded qq-name' : 'manifest-missing: no leji.json at the repository root';
      const there = one || spelled === '.leji';
      assert.equal(loaded(dir), there ? `manifest-parse: ${LEADS_THERE}` : apart, `${spelled} over ${stored}`);
   }
});

/** Run `act` with the reads of `.leji` itself that `fails` picks, by their number from 1,
 * failing with an I/O error: every one where it is not given. */
function lookupFails<T>(act: () => T, fails: (nth: number) => boolean = () => true): T {
   let nth = 0;
   return diskFails(act, (at) => path.basename(at) === '.leji' && fails(++nth));
}

test('linked manifest: a link whose place cannot be checked is refused, and a file that is no link is not asked', () => {
   const linked = movedManifest('config/leji.json');
   link(linked, 'leji.json', 'config/leji.json');
   assert.equal(loaded(linked), 'loaded qq-name');
   assert.equal(
      lookupFails(() => loaded(linked)),
      `manifest-parse: ${UNPLACED}`,
   );

   const plain = movedManifest('leji.json');
   assert.equal(
      lookupFails(() => loaded(plain)),
      'loaded qq-name',
   );
   const variant = movedManifest('LEJI.JSON');
   const one = fs.existsSync(path.join(variant, 'leji.json'));
   assert.equal(
      lookupFails(() => loaded(variant)),
      one ? 'loaded qq-name' : 'manifest-missing: no leji.json at the repository root',
   );
});

test('linked manifest: a leji.json that cannot be looked up is refused in words true of a link and of a file', () => {
   const dir = movedManifest('leji.json');
   assert.equal(linkedManifestRefusal(dir), null);
   assert.equal(
      diskFails(
         () => linkedManifestRefusal(dir),
         (at) => path.basename(at) === 'leji.json',
      ),
      UNPLACED,
   );
});

test('linked manifest: the place is unchecked where only the first or the last lookup of the private folder fails', () => {
   const ordinary = movedManifest('config/leji.json');
   link(ordinary, 'leji.json', 'config/leji.json');
   const there = movedManifest();
   link(there, 'leji.json', `${PRIVATE}/leji.json`);
   for (const [dir, answer] of [
      [ordinary, null],
      [there, LEADS_THERE],
   ] as const) {
      const asked = (fails: (nth: number) => boolean) => lookupFails(() => linkedManifestRefusal(dir), fails);
      let last = 0;
      const none = asked((nth) => {
         last = nth;
         return false;
      });
      assert.equal(none, answer);
      assert.equal(
         asked((nth) => nth === 1),
         UNPLACED,
      );
      assert.equal(
         asked((nth) => nth === last),
         UNPLACED,
      );
   }
   assert.equal(
      lookupFails(
         () => loaded(ordinary),
         (nth) => nth === 1,
      ),
      `manifest-parse: ${UNPLACED}`,
   );
});

test('linked manifest: no one read of the disk that fails lets a link into the private folder through', () => {
   const shapes: typeof LEADING = [
      ...LEADING,
      ['an absolute target', (d, to) => link(d, 'leji.json', path.join(d, to))],
      ['another letter case', (d, to) => link(d, 'leji.json', to.replace('.leji', '.LEJI'))],
   ];
   for (const [name, plant] of shapes) {
      const dir = fs.realpathSync(movedManifest());
      if (name === 'another letter case' && !fs.existsSync(path.join(dir, '.LEJI'))) continue;
      plant(dir, `${PRIVATE}/leji.json`);
      const refused = [LEADS_THERE, LEADS_OUT, UNPLACED].map((message) => `manifest-parse: ${message}`);
      const answers = eachReadFails(() => loaded(dir));
      // The containment walk, the question's own walk and the one that spells the place.
      assert.ok(answers.length > 20, `${name}: ${answers.length} reads`);
      answers.forEach((answer, i) => assert.ok(refused.includes(String(answer)), `${name}, read ${i + 1}: ${answer}`));
   }
});

test('linked manifest: a root is judged by the path it is read by, however it is typed', () => {
   const outside = path.join(tmpdir('leji-contain-out-'), 'leji.json');
   fs.copyFileSync(path.join(movedManifest(), PRIVATE, 'leji.json'), outside);
   for (const [target, answer] of [
      [`${PRIVATE}/leji.json`, `manifest-parse: ${LEADS_THERE}`],
      [outside, `manifest-parse: ${LEADS_OUT}`],
      ['config/leji.json', 'loaded qq-name'],
      ['leji.json', 'loaded qq-name'],
   ] as const) {
      const dir = movedManifest(path.isAbsolute(target) ? undefined : target);
      if (target !== 'leji.json') link(dir, 'leji.json', target);
      typed(dir);
      for (const [name, tail] of TYPED) {
         assert.equal(loaded(`${dir}/${tail}`), answer, `${target}, the root through ${name}`);
         assert.equal(loaded(`${dir}/${tail}/never`), 'manifest-missing: no leji.json at the repository root', name);
         if (answer.startsWith('manifest-parse')) continue;
         for (const command of ['validate', 'status', 'export --out site']) {
            const own = leji(dir, ...command.split(' '));
            assert.equal(own.status, 0, command);
            assert.deepEqual(
               leji(`${dir}/${tail}`, ...command.split(' ')),
               own,
               `${command}, the root through ${name}`,
            );
         }
      }
   }
});

test('linked manifest: a link with no place to judge is told apart from an ordinary one, and private for no other reader', () => {
   const dir = movedManifest('config/leji.json');
   for (const [target, place] of [
      ['config/leji.json', false],
      [`${PRIVATE}/0002-qqname.md`, true],
      ['leji.json', null],
      [missingOutside('leji.json'), null],
   ] as const) {
      link(dir, 'leji.json', target);
      assert.equal(privatePlace(dir)('leji.json'), place, target);
      assert.equal(privatePaths(dir)('leji.json'), place === true, target);
      assert.equal(linkedManifestRefusal(dir), place === null ? UNPLACED : place ? LEADS_THERE : null, target);
   }
});

test('linked manifest: a root that is a file has no manifest, and none whose place is in doubt', () => {
   const root = path.join(tmpdir('leji-contain-'), 'root');
   fs.writeFileSync(root, 'a file\n');
   assert.equal(loaded(root), 'manifest-missing: no leji.json at the repository root');
});

test('linked manifest: a folder that can be entered but not listed changes no answer', { skip: CLOSED_SKIP }, () => {
   const dir = movedManifest();
   put(dir, 'config/leji.json', read(dir, `${PRIVATE}/leji.json`));
   const closed = [path.join(dir, PRIVATE), path.join(dir, 'config')];
   for (const at of closed) fs.chmodSync(at, 0o311);
   try {
      link(dir, 'leji.json', 'config/leji.json');
      assert.equal(loaded(dir), 'loaded qq-name');
      link(dir, 'leji.json', `${PRIVATE}/leji.json`);
      assert.equal(loaded(dir), `manifest-parse: ${LEADS_THERE}`);
   } finally {
      for (const at of closed) fs.chmodSync(at, 0o755);
   }
});

test('linked manifest: a root reached through a link reads an absolute target by the spelling it holds', () => {
   const dir = fs.realpathSync(movedManifest());
   put(dir, 'config/leji.json', read(dir, `${PRIVATE}/leji.json`));
   const via = path.join(fs.realpathSync(tmpdir('leji-contain-via-')), 'via');
   fs.symlinkSync(dir, via);
   const answers = (target: string): string[] => {
      const out: string[] = [];
      for (const spelled of [dir, via]) {
         link(dir, 'leji.json', path.join(spelled, target));
         out.push(...[dir, via].map(loaded));
      }
      return out;
   };
   const out = `manifest-parse: ${LEADS_OUT}`;
   const there = `manifest-parse: ${LEADS_THERE}`;
   // The root given as `dir` does not hold the spelling `via`: that target is outside.
   assert.deepEqual(answers(`${PRIVATE}/leji.json`), [there, there, out, there]);
   assert.deepEqual(answers('config/leji.json'), ['loaded qq-name', 'loaded qq-name', out, 'loaded qq-name']);
});

test('linked manifest: a server answers as over a link out of the repository', async () => {
   const layers = [movedManifest(), movedManifest()];
   const outside = path.join(tmpdir('leji-contain-out-'), 'leji.json');
   fs.copyFileSync(path.join(layers[1], PRIVATE, 'leji.json'), outside);
   const plain = read(minimalLayer(), 'leji.json');
   const targets = [`${PRIVATE}/leji.json`, outside];
   const pages = ['', ...['_sidebar', '_decisions', '_manifest', 'overview'].map((p) => `content/${p}.md`)];
   pages.push('content/_routes.json', 'content/context-index.json', 'content/leji.json');
   const answers = async (server: Awaited<ReturnType<typeof serveViewer>>): Promise<[string, number, string][]> => {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      const out: [string, number, string][] = [];
      for (const page of pages) {
         const res = await fetch(`http://127.0.0.1:${address.port}/${page}`);
         out.push([page, res.status, await res.text()]);
      }
      return out;
   };
   for (const when of ['before it starts', 'while it runs']) {
      const seen = [];
      for (const [i, dir] of layers.entries()) {
         fs.rmSync(path.join(dir, 'leji.json'), { force: true });
         put(dir, 'leji.json', plain);
         assert.equal(leji(dir, 'viewer').status, 0);
         if (when === 'before it starts') link(dir, 'leji.json', targets[i]);
         const server = await serveViewer(dir, 0, 'docs/');
         try {
            if (when === 'while it runs') {
               await answers(server);
               link(dir, 'leji.json', targets[i]);
            }
            seen.push(await answers(server));
         } finally {
            server.close();
         }
      }
      assert.deepEqual(seen[0], seen[1], when);
      assert.deepEqual(marked(seen[0].map((a) => a[2])), [], when);
   }
});

test('linked manifest: a link to an ordinary file gives what the file itself gives', async () => {
   const texts: string[][] = [];
   for (const at of ['leji.json', 'config/leji.json']) {
      const dir = movedManifest(at);
      if (at !== 'leji.json') link(dir, 'leji.json', at);
      const printed = ['validate', 'status', 'conformance', 'freshness'].map((c) => {
         const run = leji(dir, c);
         return `${c} ${run.status}\n${run.out}${run.err}`;
      });
      const all = [...printed, ...(await published(dir))];
      texts.push(all.map((t) => t.replaceAll(dir, '<root>').replace(/"generatedAt": ?"[^"]*"/g, '"generatedAt"')));
   }
   assert.deepEqual(texts[1], texts[0]);
   assert.ok(texts[1].some((t) => t.includes('QQDESCRIPTION')));
});

test('linked manifest: a projection is judged from its own root, not by the private folder it stands in', () => {
   const host = minimalLayer();
   const projection = '.leji/mounts/cache/other';
   put(host, `${projection}/leji.json`, read(host, 'leji.json'));
   const root = path.join(host, projection);
   assert.equal(loaded(root), loaded(host));
   put(host, `${projection}/config/leji.json`, read(host, 'leji.json'));
   link(root, 'leji.json', 'config/leji.json');
   assert.equal(loaded(root), loaded(host));
   link(root, 'leji.json', path.join(root, 'config', 'leji.json'));
   assert.equal(loaded(root), loaded(host));
});

test(
   'linked manifest: a junction on the way there is refused on Windows',
   { skip: process.platform === 'win32' ? false : 'Windows only: a junction is a Windows reparse point' },
   () => {
      const there = `manifest-parse: ${LEADS_THERE}`;
      const dir = movedManifest();
      const target = path.join(dir, '.leji', 'work', 'private');
      fs.symlinkSync(target, path.join(dir, 'shared'), 'junction');
      fs.symlinkSync(path.join('shared', 'leji.json'), path.join(dir, 'leji.json'), 'file');
      assert.equal(loaded(dir), there);
      // A leji.json that is a junction is a link as well.
      fs.rmSync(path.join(dir, 'leji.json'));
      fs.symlinkSync(target, path.join(dir, 'leji.json'), 'junction');
      assert.equal(loaded(dir), there);
      // A junction to a folder of the team's changes nothing.
      const own = movedManifest('config/leji.json');
      fs.symlinkSync(path.join(own, 'config'), path.join(own, 'shared'), 'junction');
      fs.symlinkSync(path.join('shared', 'leji.json'), path.join(own, 'leji.json'), 'file');
      assert.equal(loaded(own), 'loaded qq-name');
   },
);
