import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as Module from 'node:module';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildViewer, generateViewer, loadManifest, serveViewer } from '../dist/index.js';
import type { Manifest } from '../dist/index.js';
import {
   LIVE_ROUTE_ALIAS_CAP,
   buildRoutesJson,
   enumerateLiveRoutes,
   enumerateRoutes,
   walkLiveRoutes,
   walkRouteFiles,
} from '../dist/commands/viewer.js';
import * as viewer from '../dist/commands/viewer.js';
import { parseFrontmatter, withoutYamlWarnings } from '../dist/lib/frontmatter.js';
import { copyTree } from './helpers/copytree.ts';

// The route list the viewer reads before each document fetch. What this file pins is
// the enumeration itself: that the export's list names exactly what the export
// carries, including the resolved profile pages the export writes after its walk,
// and that a name is listed only when it exists as a servable file where it was
// found, or, during a change to its directory, by its listing alone. The live list
// the local server answers adds every spelling the server places through a link that
// stays inside the content root, and the server's answers are checked against it.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const exampleDir = path.join(repoRoot, 'examples', 'monorepo');
const contractDir = path.join(repoRoot, 'fixtures', 'valid-trust-canary-nested-root');

const temps: string[] = [];

/** realpath the temp dir: on macOS /tmp is a symlink, which the export resolves. */
function tmpCopy(prefix: string): string {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
   temps.push(dir);
   copyTree(exampleDir, dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function writeUnder(dir: string, rel: string, text: string): void {
   const abs = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, text);
}

/** Plant a symlink at `rel` (POSIX, under `dir`) whose target is `target` as given. */
function link(dir: string, rel: string, target: string): void {
   fs.symlinkSync(target, path.join(dir, ...rel.split('/')));
}

/**
 * The layer the two route lists are pinned on: the nested-root canary's manifest and
 * content, a plain page, a file in a private role, and a link of every kind the live
 * list judges: a linked overview, a file link, a directory alias, a cycle, and links
 * out of the content root, into a private role and out of the repository.
 */
function contractLayer(prefix: string): string {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
   temps.push(dir);
   fs.copyFileSync(path.join(contractDir, 'leji.json'), path.join(dir, 'leji.json'));
   copyTree(path.join(contractDir, 'docs'), path.join(dir, 'docs'));
   writeUnder(dir, '.leji/work/proposal.md', 'A proposal.\n');
   writeUnder(dir, 'docs/start.md', '# Start\n');
   link(dir, 'docs/overview.md', 'start.md');
   link(dir, 'docs/domain/alias.md', 'overview.md');
   link(dir, 'docs/team', 'domain');
   link(dir, 'docs/domain/loop', '..');
   link(dir, 'docs/escape.md', path.join('..', 'leji.json'));
   link(dir, 'docs/private.md', path.join('..', '.leji', 'work', 'proposal.md'));
   const away = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-routes-away-')));
   temps.push(away);
   fs.writeFileSync(path.join(away, 'away.md'), '# Away\n');
   link(dir, 'docs/away.md', path.join(away, 'away.md'));
   return dir;
}

/** The live list's bytes on the contract layer. */
const LIVE_LIST = [
   '{',
   '  "routes": [',
   '    "_404.md",',
   '    "_decisions.md",',
   '    "_manifest.md",',
   '    "_sidebar.md",',
   '    "boot-profile.md",',
   '    "context/decisions.md",',
   '    "context/domain.md",',
   '    "decisions/0001-adopt-leji.md",',
   '    "domain/alias.md",',
   '    "domain/overview.md",',
   '    "overview.md",',
   '    "start.md",',
   '    "team/alias.md",',
   '    "team/overview.md"',
   '  ]',
   '}',
   '',
].join('\n');

/** The export's list's bytes on the contract layer. */
const EXPORT_LIST = [
   '{',
   '  "routes": [',
   '    "_404.md",',
   '    "_decisions.md",',
   '    "_manifest.md",',
   '    "_sidebar.md",',
   '    "boot-profile.md",',
   '    "context/decisions.md",',
   '    "context/domain.md",',
   '    "decisions/0001-adopt-leji.md",',
   '    "domain/overview.md",',
   '    "start.md"',
   '  ]',
   '}',
   '',
].join('\n');

/**
 * The fan of depth `n` under `docs/fan`: real directories `l0` to `l<n>`, each holding
 * `page.md`, and in each `l<i>` below the last two links, `a` and `b`, to `l<i+1>`.
 * `l<j>` then has 2^(j+1) - 2 spellings through a link, so the live walk examines
 * `fanExamined(n)` entries under link descents and lists `fanPages(n)` spellings of
 * `page.md`.
 */
function plantFan(dir: string, n: number): void {
   for (let i = 0; i <= n; i++) writeUnder(dir, `docs/fan/l${i}/page.md`, `# Level ${i}\n`);
   for (let i = 0; i < n; i++) {
      for (const name of ['a', 'b']) link(dir, `docs/fan/l${i}/${name}`, path.join('..', `l${i + 1}`));
   }
}
const fanExamined = (n: number): number => 2 ** (n + 3) - 6 * n - 8;
const fanPages = (n: number): number => 2 ** (n + 2) - n - 3;
/** The deepest fan whose walk stays within the alias budget. */
function fanUnderCap(): number {
   let n = 0;
   while (fanExamined(n + 1) <= LIVE_ROUTE_ALIAS_CAP) n++;
   return n;
}

interface Answer {
   status: number;
   type: string | null;
   body: string;
}

/** Run `body` against the local server on `dir`, handing it a GET of `/content/<rel>`. */
async function withServer(dir: string, body: (get: (rel: string) => Promise<Answer>) => Promise<void>): Promise<void> {
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const server = await serveViewer(dir, 0, manifest.rootPath);
   try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      await body(async (rel) => {
         const res = await fetch(`http://127.0.0.1:${port}/content/${rel}`);
         return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
      });
   } finally {
      server.close();
   }
}

/** The answer the live route gives when it has no list to serve. */
function assertNoList(answer: Answer, why: string): void {
   assert.equal(answer.status, 503, why);
   assert.equal(answer.type, 'text/plain; charset=utf-8', why);
   assert.equal(answer.body, 'unavailable', why);
}

/** Bind `name` to `rel` in the layer's `agents` map. */
function bindAgent(dir: string, name: string, rel: string): void {
   const file = path.join(dir, 'leji.json');
   const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { agents?: Record<string, string> };
   data.agents = { ...(data.agents ?? {}), [name]: rel };
   fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

const REVIEWER = [
   '---',
   'id: reviewer',
   'name: Reviewer',
   'role: reviewer',
   'purpose: Reviews a change before it lands.',
   'inherits: core',
   'requiredRead:',
   '  - docs/boot-profile.md',
   'mustAskWhen:',
   '  - the change deletes customer data',
   '---',
   '',
   '# Reviewer',
   '',
   'Reads the diff.',
   '',
].join('\n');

test('routes: a bound inheriting profile reached through an in-repository symlink is listed and exported', () => {
   const dir = tmpCopy('leji-routes-profile-');
   // The source lives outside the content root and outside agentProfilesPath; the
   // bound path under the content root is a symlink to it, which the content walk
   // skips and the profile reader accepts.
   writeUnder(dir, 'shared/reviewer.md', REVIEWER);
   fs.mkdirSync(path.join(dir, 'docs', 'roles'));
   fs.symlinkSync(path.join('..', '..', 'shared', 'reviewer.md'), path.join(dir, 'docs', 'roles', 'reviewer.md'));
   bindAgent(dir, 'reviewer', 'docs/roles/reviewer.md');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);

   assert.ok(!walkRouteFiles(dir, manifest).includes('roles/reviewer.md'), 'the walk itself skips the symlink');
   const routes = enumerateRoutes(dir, manifest);
   assert.ok(routes.includes('roles/reviewer.md'), `the route list names the resolved page: ${routes.join(', ')}`);
   // The link leaves the content root, so the live walk does not list it either; the
   // bound spelling is listed through the profile pages, as in the export's list.
   assert.ok(!walkLiveRoutes(dir, manifest).entries.some((e) => e.rel === 'roles/reviewer.md'));
   assert.ok(enumerateLiveRoutes(dir, manifest)?.includes('roles/reviewer.md'), 'the live list names it too');

   const built = buildViewer(dir, manifest);
   assert.ok(built.wrote, JSON.stringify(built.findings));
   const outContent = path.join(dir, built.out, 'content');
   const page = fs.readFileSync(path.join(outContent, 'roles', 'reviewer.md'), 'utf8');
   assert.ok(page.includes('<!-- inherited from: core -->'), 'the export writes the resolved page at the bound path');
   const generated = JSON.parse(fs.readFileSync(path.join(dir, '.leji', 'viewer', '_routes.json'), 'utf8')) as {
      routes: string[];
   };
   assert.deepEqual(generated.routes, routes, 'the generated list is the enumeration');
   assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(outContent, '_routes.json'), 'utf8')),
      generated,
      'the export carries the generated list',
   );
});

test('routes: a file symlink and a directory symlink into a private role contribute no names', () => {
   const dir = tmpCopy('leji-routes-private-');
   writeUnder(dir, '.leji/work/secret.md', '# Secret\n');
   writeUnder(dir, '.leji/work/notes/inside.md', '# Inside\n');
   fs.symlinkSync(path.join('..', '.leji', 'work', 'secret.md'), path.join(dir, 'docs', 'secret.md'));
   fs.symlinkSync(path.join('..', '.leji', 'work', 'notes'), path.join(dir, 'docs', 'notes'));
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   for (const [scope, routes] of [
      ['export', enumerateRoutes(dir, manifest)],
      ['live', enumerateLiveRoutes(dir, manifest) ?? []],
   ] as const) {
      for (const name of ['secret.md', 'notes/inside.md']) {
         assert.ok(!routes.includes(name), `${scope}: ${name} is not listed: ${routes.join(', ')}`);
      }
      assert.ok(
         !routes.some((r) => r.includes('secret') || r.startsWith('notes/')),
         `${scope}: nothing under either link is listed`,
      );
      assert.ok(routes.includes('domain/glossary.md'), `${scope}: the walk still lists the layer`);
   }
});

test('routes: a linked page inside the content root is in the live list, and the export neither lists nor carries it', () => {
   const dir = contractLayer('leji-routes-contract-');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const live = enumerateLiveRoutes(dir, manifest);
   assert.ok(live !== null, 'the contract layer stays within the alias budget');
   assert.equal(buildRoutesJson(live), LIVE_LIST);
   assert.equal(buildRoutesJson(enumerateRoutes(dir, manifest)), EXPORT_LIST);

   const built = buildViewer(dir, manifest);
   assert.ok(built.wrote, JSON.stringify(built.findings));
   assert.deepEqual(
      built.findings.filter((f) => f.severity === 'error'),
      [],
      'generation and export raise no error',
   );
   assert.equal(fs.readlinkSync(path.join(dir, 'docs', 'overview.md')), 'start.md', 'the linked overview stays a link');
   assert.equal(fs.readFileSync(path.join(dir, 'docs', 'start.md'), 'utf8'), '# Start\n', 'nothing wrote through it');
   assert.equal(fs.readFileSync(path.join(dir, '.leji', 'viewer', '_routes.json'), 'utf8'), EXPORT_LIST);
   const outContent = path.join(dir, built.out, 'content');
   assert.equal(fs.readFileSync(path.join(outContent, '_routes.json'), 'utf8'), EXPORT_LIST);
   for (const rel of ['overview.md', 'domain/alias.md', 'team']) {
      assert.ok(!fs.existsSync(path.join(outContent, ...rel.split('/'))), `the export does not carry ${rel}`);
   }
});

test('routes: a link that leaves the content root is in neither list', () => {
   const dir = contractLayer('leji-routes-leaves-');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   for (const [scope, routes] of [
      ['export', enumerateRoutes(dir, manifest)],
      ['live', enumerateLiveRoutes(dir, manifest) ?? []],
   ] as const) {
      for (const name of ['escape.md', 'private.md', 'away.md']) {
         assert.ok(!routes.includes(name), `${scope}: ${name} is not listed`);
      }
   }
});

test('routes: the live walk does not descend a directory cycle', { timeout: 10_000 }, () => {
   const dir = contractLayer('leji-routes-cycle-');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const { entries, capped } = walkLiveRoutes(dir, manifest);
   assert.equal(capped, false);
   assert.deepEqual(
      entries.filter((e) => e.rel.includes('/loop/')),
      [],
      'no spelling runs through the link back into its own parent',
   );
});

test('routes: a dangling link inside the content root is left out on its own', async () => {
   const dir = contractLayer('leji-routes-dangling-');
   link(dir, 'docs/broken.md', 'missing.md');
   link(dir, 'docs/gone', 'missing-dir');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const { entries } = walkLiveRoutes(dir, manifest);
   assert.ok(!entries.some((e) => e.rel === 'broken.md' || e.rel.startsWith('gone/')));
   const live = enumerateLiveRoutes(dir, manifest);
   assert.ok(live !== null);
   assert.equal(buildRoutesJson(live), LIVE_LIST, 'the valid linked pages beside it are still listed');
   await withServer(dir, async (get) => {
      const routes = await get('_routes.json');
      assert.equal(routes.status, 200);
      assert.equal(routes.body, LIVE_LIST, 'the server answers the list');
      assert.equal((await get('broken.md')).status, 404, 'and answers the dangling name as missing');
   });
});

test('routes: the live walk is bounded by the alias budget', { timeout: 60_000 }, async () => {
   const n = fanUnderCap();
   const under = tmpCopy('leji-routes-fan-under-');
   plantFan(under, n);
   const over = tmpCopy('leji-routes-fan-over-');
   plantFan(over, n + 1);
   const { manifest } = loadManifest(under);
   assert.ok(manifest);

   const full = walkLiveRoutes(under, manifest);
   assert.equal(full.capped, false, `the fan of depth ${n} (${fanExamined(n)} entries) is walked whole`);
   assert.equal(full.entries.filter((e) => e.rel.startsWith('fan/') && e.rel.endsWith('page.md')).length, fanPages(n));

   const capped = walkLiveRoutes(over, manifest);
   assert.equal(capped.capped, true, `the fan of depth ${n + 1} (${fanExamined(n + 1)} entries) reaches the cap`);
   const rels = new Set(capped.entries.map((e) => e.rel));
   const missing = walkRouteFiles(over, manifest).filter((rel) => !rels.has(rel));
   assert.deepEqual(missing, [], "a capped walk still holds every name of the export's list");
   assert.equal(enumerateLiveRoutes(over, manifest), null, 'a capped walk yields no list');
   await withServer(over, async (get) => {
      assertNoList(await get('_routes.json'), 'the route answers that it has no list');
      assert.equal((await get('_sidebar.md')).status, 200, 'the sidebar is still served');
   });
});

test('routes: every probe the local server answers 200 for is in its list, and nothing else', async () => {
   const dir = contractLayer('leji-routes-agree-');
   await withServer(dir, async (get) => {
      const routes = await get('_routes.json');
      assert.equal(routes.status, 200);
      assert.equal(routes.body, LIVE_LIST);
      const listed = new Set((JSON.parse(routes.body) as { routes: string[] }).routes);
      for (const probe of [
         'overview.md',
         'start.md',
         'domain/alias.md',
         'domain/overview.md',
         'team/alias.md',
         'team/overview.md',
      ]) {
         assert.equal((await get(probe)).status, 200, `${probe} is served`);
         assert.ok(listed.has(probe), `${probe} is listed`);
      }
      for (const probe of ['escape.md', 'private.md', 'away.md', 'absent.md']) {
         assert.notEqual((await get(probe)).status, 200, `${probe} is not served`);
         assert.ok(!listed.has(probe), `${probe} is not listed`);
      }
      // The one spelling the server answers that no finite list names: a path through a
      // link back into a directory already on its own path.
      assert.equal((await get('domain/loop/start.md')).status, 200, 'the cycle spelling is served');
      assert.ok(!listed.has('domain/loop/start.md'), 'and is not listed');
   });
});

test('routes: a link added after startup is listed on the next request', async () => {
   const dir = contractLayer('leji-routes-late-');
   await withServer(dir, async (get) => {
      assert.equal((await get('_routes.json')).body, LIVE_LIST);
      link(dir, 'docs/domain/late.md', 'overview.md');
      const routes = (JSON.parse((await get('_routes.json')).body) as { routes: string[] }).routes;
      for (const rel of ['domain/late.md', 'team/late.md']) assert.ok(routes.includes(rel), `${rel} is listed`);
   });
});

test('routes: while the tree will not index, the served list is still the live one', async () => {
   const dir = contractLayer('leji-routes-unindexed-');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   generateViewer(dir, manifest);
   const index = path.join(dir, 'docs', 'context', 'domain.md');
   fs.writeFileSync(
      index,
      fs.readFileSync(index, 'utf8').replace('- path: docs/domain/\n', '$&- path: docs/missing.md\n'),
   );
   await withServer(dir, async (get) => {
      const routes = await get('_routes.json');
      assert.equal(routes.status, 200);
      assert.equal(routes.body, LIVE_LIST);
   });
   assert.equal(fs.readFileSync(path.join(dir, '.leji', 'viewer', '_routes.json'), 'utf8'), EXPORT_LIST);
});

test('routes: while leji.json cannot be read the route has no list, and the linked pages are still served', async () => {
   const dir = contractLayer('leji-routes-unreadable-');
   const manifestFile = path.join(dir, 'leji.json');
   const original = fs.readFileSync(manifestFile);
   await withServer(dir, async (get) => {
      assert.equal((await get('_routes.json')).body, LIVE_LIST);
      fs.writeFileSync(manifestFile, '{');
      assertNoList(await get('_routes.json'), 'no list while the manifest is unreadable');
      for (const page of ['overview.md', 'domain/alias.md', 'team/overview.md']) {
         assert.equal((await get(page)).status, 200, `${page} is still served`);
      }
      fs.writeFileSync(manifestFile, original);
      const routes = await get('_routes.json');
      assert.equal(routes.status, 200);
      assert.equal(routes.body, LIVE_LIST, 'the list is back once the manifest reads');
   });
});

test('routes: retargeting a link between files of equal size and mtime reaches the sidebar', async () => {
   const dir = contractLayer('leji-routes-retarget-');
   const page = (title: string): string => `---\ntitle: ${title}\n---\n\n# Page\n`;
   const fixed = new Date('2026-01-01T00:00:00Z');
   for (const [name, title] of [
      ['alpha.md', 'Alpha'],
      ['bravo.md', 'Bravo'],
   ]) {
      const file = path.join(dir, 'docs', 'domain', name);
      fs.writeFileSync(file, page(title));
      fs.utimesSync(file, fixed, fixed);
   }
   const pick = path.join(dir, 'docs', 'domain', 'pick.md');
   fs.symlinkSync('alpha.md', pick);
   const index = path.join(dir, 'docs', 'context', 'domain.md');
   fs.writeFileSync(
      index,
      fs.readFileSync(index, 'utf8').replace('- path: docs/domain/\n', '$&- path: docs/domain/pick.md\n'),
   );
   const pickLine = (sidebar: string): string => sidebar.split('\n').find((l) => l.includes('domain/pick.md')) ?? '';
   await withServer(dir, async (get) => {
      assert.match(pickLine((await get('_sidebar.md')).body), /\bAlpha\b/);
      fs.unlinkSync(pick);
      fs.symlinkSync('bravo.md', pick);
      assert.match(pickLine((await get('_sidebar.md')).body), /\bBravo\b/, 'the next sidebar follows the new target');
   });
});

/**
 * A directory alias at `rel` that reaches the hidden directory `hidden` through a chain
 * of `links` in-root links in all: `rel` itself, then the rest under `chain`. Both
 * `chain` and `hidden` are dot names under the content root, which the walk never
 * lists on its own.
 */
function aliasThroughChain(dir: string, rel: string, chain: string, hidden: string, links: number): void {
   fs.mkdirSync(path.join(dir, 'docs', chain), { recursive: true });
   fs.mkdirSync(path.join(dir, 'docs', hidden), { recursive: true });
   const rest = links - 1;
   for (let i = 0; i < rest; i++) {
      link(dir, `docs/${chain}/l${i}`, i === rest - 1 ? path.join('..', hidden) : `l${i + 1}`);
   }
   const up = '../'.repeat(rel.split('/').length - 1);
   link(dir, `docs/${rel}`, rest === 0 ? `${up}${hidden}` : `${up}${chain}/l0`);
}

test('routes: a name under a link descent is listed only when the server places its whole spelling', async () => {
   const dir = contractLayer('leji-routes-hops-');
   // Two directory aliases in succession, each resolving through 128 links: either one
   // alone places, but their spelling together runs past the walk's 255-link budget.
   aliasThroughChain(dir, 'entry', '.chain-a', '.hidden-a', 128);
   writeUnder(dir, 'docs/.hidden-a/page.md', '# Shallow\n');
   aliasThroughChain(dir, '.hidden-a/next', '.chain-b', '.hidden-b', 128);
   writeUnder(dir, 'docs/.hidden-b/page.md', '# Deep\n');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const live = enumerateLiveRoutes(dir, manifest);
   assert.ok(live !== null);
   assert.ok(live.includes('entry/page.md'), 'the shallow spelling is listed');
   assert.ok(!live.some((r) => r.startsWith('entry/next/')), `the deep spelling is not listed: ${live.join(', ')}`);
   await withServer(dir, async (get) => {
      assert.equal((await get('entry/page.md')).status, 200, 'the shallow spelling is served');
      assert.equal((await get('entry/next/page.md')).status, 403, 'the deep spelling is refused');
   });
});

test('routes: a file link the walk meets past the cap still keys the sidebar', { timeout: 60_000 }, async () => {
   const dir = contractLayer('leji-routes-capped-link-');
   plantFan(dir, fanUnderCap() + 1);
   const target = path.join(dir, 'docs', '.target.md');
   fs.writeFileSync(target, '---\ntitle: Before\n---\n\n# Target\n');
   // Named to list after the fan, so a walk in name order meets it once it is capped;
   // a walk that meets it first places it anyway, and the case holds either way.
   link(dir, 'docs/y.md', '.target.md');
   const index = path.join(dir, 'docs', 'context', 'domain.md');
   fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('- path: docs/domain/\n', '$&- path: docs/y.md\n'));
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const { entries, capped } = walkLiveRoutes(dir, manifest);
   assert.equal(capped, true, 'the fan reaches the cap');
   assert.ok(
      entries.some((e) => e.rel === 'y.md'),
      'a link to a file is still placed and listed past the cap',
   );
   const yLine = (sidebar: string): string => sidebar.split('\n').find((l) => l.includes('/y.md')) ?? '';
   await withServer(dir, async (get) => {
      assert.match(yLine((await get('_sidebar.md')).body), /\bBefore\b/);
      fs.writeFileSync(target, '---\ntitle: Later!\n---\n\n# Target\n');
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(target, later, later);
      assert.match(yLine((await get('_sidebar.md')).body), /\bLater!/, 'the next sidebar follows the retouched target');
   });
});

test('routes: a bound profile link retargeted between profiles alike in size and mtime reaches the live list', async () => {
   const dir = tmpCopy('leji-routes-bound-retarget-');
   // Two profiles of one size and one mtime outside the content root, one inheriting and
   // one not; the bound path under the content root is a link to the first.
   const fixed = new Date('2026-01-01T00:00:00Z');
   const plain = REVIEWER.replace('inherits: core\n', '# no inherits.\n');
   assert.equal(plain.length, REVIEWER.length);
   for (const [name, text] of [
      ['plain.md', plain],
      ['inheriting.md', REVIEWER],
   ]) {
      writeUnder(dir, `shared/${name}`, text);
      fs.utimesSync(path.join(dir, 'shared', name), fixed, fixed);
   }
   fs.mkdirSync(path.join(dir, 'docs', 'roles'));
   const bound = path.join(dir, 'docs', 'roles', 'reviewer.md');
   fs.symlinkSync(path.join('..', '..', 'shared', 'plain.md'), bound);
   bindAgent(dir, 'reviewer', 'docs/roles/reviewer.md');
   const listed = async (get: (rel: string) => Promise<Answer>): Promise<string[]> =>
      (JSON.parse((await get('_routes.json')).body) as { routes: string[] }).routes;
   await withServer(dir, async (get) => {
      assert.ok(!(await listed(get)).includes('roles/reviewer.md'), 'a profile that does not inherit is not listed');
      fs.unlinkSync(bound);
      fs.symlinkSync(path.join('..', '..', 'shared', 'inheriting.md'), bound);
      assert.ok((await listed(get)).includes('roles/reviewer.md'), 'the next list names the inheriting profile');
   });
});

test('routes: leji.json as a link retargeted between manifests alike in size and mtime reaches the sidebar', async () => {
   const dir = contractLayer('leji-routes-manifest-retarget-');
   // Two manifests of one size and one mtime: the layer's own, and the same without its
   // decisions category, padded to the same size; leji.json is a link to the first.
   const fixed = new Date('2026-01-01T00:00:00Z');
   const original = fs.readFileSync(path.join(dir, 'leji.json'), 'utf8');
   const parsed = JSON.parse(original) as { categories: Record<string, unknown> };
   delete parsed.categories.decisions;
   const trimmed = JSON.stringify(parsed, null, 2);
   const lean = trimmed + ' '.repeat(original.length - trimmed.length - 1) + '\n';
   assert.equal(lean.length, original.length);
   for (const [name, text] of [
      ['full.json', original],
      ['lean.json', lean],
   ]) {
      writeUnder(dir, `manifests/${name}`, text);
      fs.utimesSync(path.join(dir, 'manifests', name), fixed, fixed);
   }
   const manifestLink = path.join(dir, 'leji.json');
   fs.unlinkSync(manifestLink);
   fs.symlinkSync(path.join('manifests', 'full.json'), manifestLink);
   await withServer(dir, async (get) => {
      const before = (await get('_sidebar.md')).body;
      fs.unlinkSync(manifestLink);
      fs.symlinkSync(path.join('manifests', 'lean.json'), manifestLink);
      const after = (await get('_sidebar.md')).body;
      assert.ok(before.includes('Decisions context'), 'the first manifest declares decisions');
      assert.ok(after.includes('Domain context'), 'the next sidebar is a live one');
      assert.ok(!after.includes('Decisions context'), 'the next sidebar follows the new manifest');
   });
});

test('routes: a name listed from a directory that no longer holds it can be a route, whose fetch answers 404 and reads nothing outside the root', async () => {
   const dir = tmpCopy('leji-routes-absent-');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const target = path.join(dir, 'docs', 'domain');
   assert.ok(!fs.existsSync(path.join(target, 'ghost.md')));
   // A directory read that names a file the directory does not hold: what a walk sees
   // when the directory changes between the read and the judgment. The injected entry
   // is a real file's entry under another name, so it passes every dirent test. A file
   // child is kept by its listing type with no call of its own (it is its directory's
   // location plus its name, so nothing is followed to reach it), so while the injected
   // entry is listed the name is a route; what holds is that its fetch is an ordinary miss and that no
   // path outside the root is handed to the filesystem on the way.
   const fsCjs = createRequire(import.meta.url)('node:fs') as typeof fs;
   const original = fsCjs.readdirSync;
   const seen: string[] = [];
   // A lookup through `/proc/self/fd/<fd>/<name>` is read as the directory that descriptor
   // was opened at, plus the name; one through a descriptor not seen opened here is kept
   // as given and fails the test.
   const opened = new Map<number, string>();
   const unread: string[] = [];
   const record = (p: unknown): void => {
      if (typeof p !== 'string') return;
      const m = /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/.exec(p);
      const given = m === null ? undefined : opened.get(Number(m[1]));
      if (m !== null && given === undefined) unread.push(p);
      seen.push(m === null || given === undefined ? path.resolve(p) : path.join(given, m[2]!));
   };
   let injected = 0;
   fsCjs.readdirSync = function (this: unknown, ...args: unknown[]) {
      record(args[0]);
      const entries = (original as (...a: unknown[]) => unknown).apply(this, args);
      const options = args[1] as { withFileTypes?: boolean } | undefined;
      if (options?.withFileTypes !== true || path.resolve(String(args[0])) !== target) return entries;
      const list = entries as fs.Dirent[];
      const file = list.find((e) => e.isFile());
      assert.ok(file, 'the directory holds a file to copy an entry from');
      injected++;
      return [...list, Object.assign(Object.create(Object.getPrototypeOf(file)), file, { name: 'ghost.md' })];
   } as typeof fs.readdirSync;
   // Every path a filesystem entry point is handed while the injected entry is listed,
   // the walk, the enumeration and the fetch alike, the listings above included.
   const recorded = ['lstatSync', 'statSync', 'readlinkSync', 'readFileSync', 'openSync', 'existsSync', 'accessSync'];
   const fsTable = fsCjs as unknown as Record<string, (...a: unknown[]) => unknown>;
   const originals = new Map(recorded.map((name) => [name, fsTable[name]!]));
   for (const [name, fn] of originals) {
      fsTable[name] = function (this: unknown, ...args: unknown[]) {
         record(args[0]);
         const r = fn.apply(this, args);
         if (name === 'openSync' && typeof args[0] === 'string') opened.set(r as number, path.resolve(args[0]));
         return r;
      };
   }
   const closeSync = fsCjs.closeSync;
   fsCjs.closeSync = (fd: number): void => {
      opened.delete(fd);
      closeSync(fd);
   };
   const realpath = fsCjs.realpathSync;
   const realpathNative = realpath.native;
   const recordingRealpath = ((p: fs.PathLike, o?: unknown) => {
      record(p);
      return (realpath as (...a: unknown[]) => unknown)(p, o);
   }) as typeof fs.realpathSync;
   recordingRealpath.native = ((p: fs.PathLike, o?: unknown) => {
      record(p);
      return (realpathNative as (...a: unknown[]) => unknown)(p, o);
   }) as typeof fs.realpathSync.native;
   fsCjs.realpathSync = recordingRealpath;
   // Builtin ESM bindings are snapshotted at link time; this republishes the patched
   // CJS export through them, so the SDK's own `import * as fs` sees it.
   Module.syncBuiltinESMExports();
   let walked: string[];
   let routes: string[];
   let status: number;
   try {
      walked = walkRouteFiles(dir, manifest);
      routes = enumerateRoutes(dir, manifest);
      const server = await serveViewer(dir, 0, manifest.rootPath);
      try {
         const address = server.address();
         const port = typeof address === 'object' && address ? address.port : 0;
         const res = await fetch(`http://127.0.0.1:${port}/content/domain/ghost.md`);
         status = res.status;
         await res.text();
      } finally {
         server.close();
      }
   } finally {
      fsCjs.readdirSync = original;
      for (const [name, fn] of originals) fsTable[name] = fn;
      fsCjs.closeSync = closeSync;
      fsCjs.realpathSync = realpath;
      Module.syncBuiltinESMExports();
   }
   assert.deepEqual(unread, [], 'every lookup through a descriptor names one opened here');
   assert.ok(injected >= 2, 'the walk read the directory the entry was injected into');
   assert.ok(walked.includes('domain/ghost.md'), 'the walk keeps the listed name by its listing type');
   assert.ok(routes.includes('domain/ghost.md'), 'so the route list can name it while it is listed');
   assert.ok(walked.includes('domain/glossary.md'), 'the real entries beside it are still walked');
   assert.equal(status, 404, 'its fetch is an ordinary miss');
   const outside = seen.filter((p) => p !== dir && !p.startsWith(dir + path.sep));
   assert.deepEqual(outside, [], 'no path outside the root was handed to the filesystem');
   assert.ok(
      seen.some((p) => p === path.join(target, 'ghost.md')),
      'the fetch looked for the name where it was listed',
   );
});

// --- an inheriting profile under every path that reaches its file ----------------

const WINDOWS = process.platform === 'win32';

/** The marker a resolved profile page keeps where its base's body begins. */
const INHERITED = '<!-- inherited from: core -->';

/** The reviewer profile under another id. */
const profileText = (id: string): string => REVIEWER.replace('id: reviewer\n', `id: ${id}\n`);

interface Got {
   status: number;
   type: string | null;
   bytes: Buffer;
   body: string;
}

/** Run `body` against the local server on `dir`, whose content root is `rootRel`,
 * handing it a GET of any URL path. */
async function withPaths(
   dir: string,
   rootRel: string,
   body: (get: (urlPath: string) => Promise<Got>) => Promise<void>,
): Promise<void> {
   const server = await serveViewer(dir, 0, rootRel);
   try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      await body(async (urlPath) => {
         const res = await fetch(`http://127.0.0.1:${port}${urlPath}`);
         const bytes = Buffer.from(await res.arrayBuffer());
         return { status: res.status, type: res.headers.get('content-type'), bytes, body: bytes.toString('utf8') };
      });
   } finally {
      server.close();
   }
}

/** The names the served live route list holds, or null when it has no list. */
async function servedList(get: (urlPath: string) => Promise<Got>): Promise<Set<string> | null> {
   const list = await get('/content/_routes.json');
   return list.status === 200 ? new Set((JSON.parse(list.body) as { routes: string[] }).routes) : null;
}

/**
 * The profile layer: the example layer with inheriting profiles reached under every
 * kind of spelling. Bound profiles inside and outside the content root, under names
 * that are not markdown and under the viewer's own directory; links to them by file, by
 * directory, in a chain, through an ancestor, from a directory's `index.html` and from
 * a reserved viewer name; files a binding or a link under the profiles directory reaches
 * that the profile scan does not read; a profile whose fence ends in a lone CR; and
 * links that leave the content root, enter a private role, leave the repository or
 * dangle. Names holding a colon are made only off Windows. The viewer is generated
 * before its two entries are written.
 */
function profileLayer(prefix: string): string {
   const dir = tmpCopy(prefix);
   const files: [string, string][] = [
      ['docs/agents/broken.md', profileText('broken').replace('inherits: core\n', 'inherits: ghost\n')],
      ['docs/library/reviewer.md', REVIEWER],
      ['shared/outer.md', profileText('outer')],
      ['shared/far.md', profileText('far')],
      ['shared/farx.md', profileText('farx')],
      ['shared/outmd.md', profileText('outmd')],
      ['docs/library/stray.md', profileText('stray')],
      ['docs/drafts/draft.md', profileText('draft')],
      ['docs/extra/deep.md', profileText('deep')],
      ['docs/notes/loose.md', profileText('loose')],
      ['docs/roles/notes.txt', profileText('notes')],
      ['docs/agents/cr.md', profileText('cr').replaceAll('\n', '\r')],
      ['.leji/work/role.md', profileText('role')],
   ];
   if (!WINDOWS) files.push(['docs/C:bound.md', profileText('cbound')]);
   for (const [rel, text] of files) writeUnder(dir, rel, text);
   const agents: [string, string][] = [
      ['reviewer', 'docs/roles/reviewer.md'],
      ['outer', 'shared/outer.md'],
      ['far', 'docs/roles/far.md'],
      ['lib', 'docs/agents/lib.md'],
      ['notes', 'docs/roles/notes.txt'],
      ['farx', 'docs/roles/far.txt'],
      ['outmd', 'docs/roles/OUT.MD'],
      ['chrome', 'docs/roles/chrome.md'],
   ];
   if (!WINDOWS) agents.push(['cbound', 'docs/C:bound.md']);
   for (const [name, rel] of agents) bindAgent(dir, name, rel);
   const links: [string, string][] = [
      ['docs/roles/reviewer.md', '../library/reviewer.md'],
      ['docs/roles/far.md', '../../shared/far.md'],
      ['docs/roles/far.txt', '../../shared/farx.md'],
      ['docs/roles/OUT.MD', '../../shared/outmd.md'],
      ['docs/roles/chrome.md', '../../.leji/viewer/chrome.md'],
      ['docs/partner.md', 'agents/thought-partner.md'],
      ['docs/team', 'agents'],
      ['docs/agents/alias.md', 'thought-partner.md'],
      ['docs/hop.md', 'partner.md'],
      ['docs/chain.md', 'hop.md'],
      ['docs/P.MD', 'agents/thought-partner.md'],
      ['docs/lost.md', 'agents/broken.md'],
      ['docs/base.md', 'agents/core.md'],
      ['docs/outer.md', '../shared/outer.md'],
      ['docs/private.md', '../.leji/work/role.md'],
      ['docs/gone.md', 'agents/missing.md'],
      ['docs/notes.txt', 'agents/thought-partner.md'],
      ['docs/domain/loop', '..'],
      ['docs/agents/lib.md', '../library/stray.md'],
      ['docs/stray.md', 'library/stray.md'],
      ['docs/agents/ext.md', '../drafts/draft.md'],
      ['docs/agents/more', '../extra'],
      ['docs/notes-alias.md', 'roles/notes.txt'],
      ['docs/cr.md', 'agents/cr.md'],
   ];
   if (!WINDOWS) links.push(['docs/C:alias.md', 'agents/thought-partner.md']);
   for (const [rel, target] of links) link(dir, rel, path.join(...target.split('/')));
   fs.mkdirSync(path.join(dir, 'docs', 'page.md'));
   link(dir, 'docs/page.md/index.html', path.join('..', 'agents', 'thought-partner.md'));
   const away = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-routes-profile-away-')));
   temps.push(away);
   fs.writeFileSync(path.join(away, 'away.md'), profileText('away'));
   link(dir, 'docs/away.md', path.join(away, 'away.md'));
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   generateViewer(dir, manifest);
   writeUnder(dir, '.leji/viewer/chrome.md', profileText('chrome'));
   fs.rmSync(path.join(dir, '.leji', 'viewer', '_manifest.md'));
   link(dir, '.leji/viewer/_manifest.md', 'chrome.md');
   return dir;
}

/**
 * What a body must be: byte-equal to the body of the row numbered `page`, byte-equal
 * to a file of the layer, a page holding `has` (and, when `bare`, not opening with
 * `---`), or `unreached`: a findings page that says the profile scan did not reach the
 * file and names the request's repository path. Null checks no body (a refusal).
 */
type Expected = { page: number } | { file: string } | { has: string; bare?: true } | 'unreached' | null;

/** Every path of the profile layer and its answer: number, URL path, status, body, and
 * whether the served route list holds it (null: outside `/content/`, or not pinned). */
const PROFILE_ROWS: [number, string, number, Expected, boolean | null][] = [
   [1, '/content/agents/thought-partner.md', 200, { has: INHERITED, bare: true }, true],
   [2, '/content/partner.md', 200, { page: 1 }, true],
   [3, '/content/team/thought-partner.md', 200, { page: 1 }, true],
   [4, '/content/agents/alias.md', 200, { page: 1 }, true],
   [5, '/content/chain.md', 200, { page: 1 }, true],
   [6, '/content/P.MD', 200, { page: 1 }, true],
   [7, '/content/roles/reviewer.md', 200, { has: INHERITED }, true],
   [8, '/content/library/reviewer.md', 200, { page: 7 }, true],
   [9, '/content/agents/broken.md', 200, { has: 'unresolved profile' }, true],
   [10, '/content/lost.md', 200, { page: 9 }, true],
   [11, '/content/agents/core.md', 200, { file: 'docs/agents/core.md' }, true],
   [12, '/content/base.md', 200, { file: 'docs/agents/core.md' }, true],
   [13, '/content/team/core.md', 200, { file: 'docs/agents/core.md' }, true],
   [14, '/content/domain/glossary.md', 200, { file: 'docs/domain/glossary.md' }, true],
   [15, '/content/outer.md', 403, null, false],
   [16, '/content/private.md', 403, null, false],
   [17, '/content/away.md', 403, null, false],
   [18, '/content/gone.md', 404, null, false],
   [19, '/content/notes.txt', 200, { page: 1 }, false],
   [20, '/content/domain/loop/agents/thought-partner.md', 200, { page: 1 }, false],
   [21, '/content/roles/far.md', 200, { has: INHERITED }, true],
   [22, '/content/agents/lib.md', 200, 'unreached', true],
   [23, '/content/library/stray.md', 200, 'unreached', true],
   [24, '/content/stray.md', 200, 'unreached', true],
   [25, '/content/agents/ext.md', 200, 'unreached', true],
   [26, '/content/drafts/draft.md', 200, 'unreached', true],
   [27, '/content/extra/deep.md', 200, 'unreached', true],
   [28, '/content/agents/more/deep.md', 200, 'unreached', true],
   [29, '/content/notes/loose.md', 200, { file: 'docs/notes/loose.md' }, true],
   [30, '/content/page.md', 200, { page: 1 }, false],
   [31, '/content/roles/notes.txt', 200, { has: INHERITED, bare: true }, true],
   [32, '/content/notes-alias.md', 200, { page: 31 }, true],
   [33, '/content/roles/far.txt', 200, { has: INHERITED, bare: true }, true],
   [34, '/content/roles/OUT.MD', 200, { has: INHERITED, bare: true }, true],
   [35, '/content/agents/cr.md', 200, { file: 'docs/agents/cr.md' }, true],
   [36, '/content/cr.md', 200, { file: 'docs/agents/cr.md' }, true],
   [37, '/chrome.md', 200, { page: 38 }, null],
   [38, '/content/roles/chrome.md', 200, { has: INHERITED }, true],
   [39, '/content/_manifest.md', 200, { page: 38 }, true],
   [40, '/content/C:alias.md', 200, { page: 1 }, null],
   [41, '/content/C:bound.md', 200, { has: INHERITED }, true],
];

/** The rows holding a colon in their name, which are made only off Windows. */
const COLON_ROWS = new Set([40, 41]);

/** Why `answer` is not the body `expected` names, or null when it is. */
function bodyProblem(dir: string, answer: Got, expected: Expected, rel: string, rows: Map<number, Got>): string | null {
   if (expected === null) return null;
   if (expected === 'unreached') {
      const repoRel = `docs/${rel}`;
      for (const text of ['unresolved profile', 'the profile scan did not reach this file', repoRel]) {
         if (!answer.body.includes(text)) return `does not hold ${text}`;
      }
      if (answer.body.startsWith('---')) return 'opens with ---';
      return answer.bytes.equals(fs.readFileSync(path.join(dir, ...repoRel.split('/')))) ? 'is the file' : null;
   }
   if ('page' in expected) {
      return answer.bytes.equals(rows.get(expected.page)!.bytes) ? null : `is not the body of row ${expected.page}`;
   }
   if ('file' in expected) {
      const file = fs.readFileSync(path.join(dir, ...expected.file.split('/')));
      return answer.bytes.equals(file) ? null : `is not the file ${expected.file}`;
   }
   if (!answer.body.includes(expected.has)) return `does not hold ${expected.has}`;
   return expected.bare === true && answer.body.startsWith('---') ? 'opens with ---' : null;
}

test('routes: every path of the profile layer gets the frozen answer', async () => {
   const dir = profileLayer('leji-routes-profiles-');
   const rows = PROFILE_ROWS.filter(([n]) => !WINDOWS || !COLON_ROWS.has(n));
   await withPaths(dir, 'docs/', async (get) => {
      const listed = await servedList(get);
      assert.ok(listed !== null, 'the profile layer has a route list');
      const got = new Map<number, Got>();
      for (const [n, urlPath] of rows) got.set(n, await get(urlPath));
      const problems: string[] = [];
      for (const [n, urlPath, status, expected, inList] of rows) {
         const answer = got.get(n)!;
         const why = `row ${n} (${urlPath})`;
         if (answer.status !== status) problems.push(`${why}: status ${answer.status}, not ${status}`);
         const rel = urlPath.replace(/^\/content\//, '');
         if (inList !== null && listed.has(rel) !== inList) problems.push(`${why}: listed is ${!inList}`);
         const problem = bodyProblem(dir, answer, expected, rel, got);
         if (problem !== null) problems.push(`${why}: the body ${problem}`);
      }
      assert.deepEqual(problems, []);
   });
});

/** An example copy whose `docs/overview.md` is replaced by what `plant` puts there. */
function homeCopy(prefix: string, plant: (dir: string) => void): string {
   const dir = tmpCopy(prefix);
   fs.rmSync(path.join(dir, 'docs', 'overview.md'));
   plant(dir);
   return dir;
}

test('routes: the start page is judged as the file it serves', async () => {
   const problems: string[] = [];
   const linkHome = (dir: string): void => link(dir, 'docs/overview.md', path.join('agents', 'thought-partner.md'));

   const linked = homeCopy('leji-routes-home-link-', linkHome);
   await withPaths(linked, 'docs/', async (get) => {
      const home = await get('/content/overview.md');
      const own = await get('/content/agents/thought-partner.md');
      if (home.status !== 200 || !home.bytes.equals(own.bytes)) problems.push(`link: ${home.status}, not the page`);
      if ((await servedList(get))?.has('overview.md') !== true) problems.push('link: not listed');
   });

   const directory = homeCopy('leji-routes-home-dir-', (dir) => {
      fs.mkdirSync(path.join(dir, 'docs', 'overview.md'));
      link(dir, 'docs/overview.md/index.html', path.join('..', 'agents', 'thought-partner.md'));
   });
   await withPaths(directory, 'docs/', async (get) => {
      const home = await get('/content/overview.md');
      if (home.status !== 404) problems.push(`directory: ${home.status}, not 404`);
      if ((await servedList(get))?.has('overview.md') !== false) problems.push('directory: listed');
   });

   const bound = homeCopy('leji-routes-home-bound-', (dir) => {
      writeUnder(dir, 'docs/overview.md', profileText('home'));
      bindAgent(dir, 'home', 'docs/overview.md');
   });
   await withPaths(bound, 'docs/', async (get) => {
      const home = await get('/content/overview.md');
      if (home.status !== 200 || !home.body.includes(INHERITED) || home.body.startsWith('---')) {
         problems.push(`bound: ${home.status}, not the page`);
      }
      if ((await servedList(get))?.has('overview.md') !== true) problems.push('bound: not listed');
   });

   const outside = homeCopy('leji-routes-home-out-', (dir) => {
      writeUnder(dir, 'shared/home.md', profileText('home'));
      link(dir, 'docs/overview.md', path.join('..', 'shared', 'home.md'));
      bindAgent(dir, 'home', 'docs/overview.md');
   });
   await withPaths(outside, 'docs/', async (get) => {
      const home = await get('/content/overview.md');
      if (home.status !== 403) problems.push(`bound outside: ${home.status}, not 403`);
      if ((await servedList(get))?.has('overview.md') !== true) problems.push('bound outside: not listed');
   });

   const unread = homeCopy('leji-routes-home-unread-', linkHome);
   await withPaths(unread, 'docs/', async (get) => {
      fs.writeFileSync(path.join(unread, 'leji.json'), '{');
      const home = await get('/content/overview.md');
      if (
         home.status !== 200 ||
         !home.body.includes('unresolved profile') ||
         !home.body.includes('the layer manifest could not be read') ||
         home.body.startsWith('---')
      ) {
         problems.push(`unreadable manifest: ${home.status}, not the findings page`);
      }
      if ((await get('/content/_routes.json')).status !== 503) problems.push('unreadable manifest: a list');
   });

   assert.deepEqual(problems, []);
});

test('routes: a link retargeted to an inheriting profile is answered with its page on the next request', async () => {
   const dir = tmpCopy('leji-routes-swap-');
   const swap = path.join(dir, 'docs', 'swap.md');
   link(dir, 'docs/swap.md', path.join('agents', 'core.md'));
   await withPaths(dir, 'docs/', async (get) => {
      const before = await get('/content/swap.md');
      assert.ok(before.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'agents', 'core.md'))), 'first, the file');
      fs.unlinkSync(swap);
      link(dir, 'docs/swap.md', path.join('agents', 'thought-partner.md'));
      const after = await get('/content/swap.md');
      const own = await get('/content/agents/thought-partner.md');
      assert.ok(after.bytes.equals(own.bytes), "the next fetch is the profile's page");
   });
});

test('routes: the page follows the bytes about to be sent', () => {
   const dir = profileLayer('leji-routes-bytes-');
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const load = (): Manifest | null => loadManifest(dir).manifest;
   const at = (rel: string): string => path.join(dir, ...rel.split('/'));
   const bytes = (rel: string): Buffer => fs.readFileSync(at(rel));
   const own = viewer.resolvedProfilePage(dir, manifest, 'docs/agents/thought-partner.md');
   assert.ok(own !== null && own.includes(INHERITED), String(own));
   const tp = 'docs/agents/thought-partner.md';
   assert.equal(viewer.servedProfilePage(dir, load, at(tp), bytes(tp), 'docs/partner.md'), own);
   for (const rel of ['docs/agents/core.md', 'docs/notes/loose.md']) {
      assert.equal(viewer.servedProfilePage(dir, load, at(rel), bytes(rel), rel), null, rel);
   }
   const stray = viewer.servedProfilePage(
      dir,
      load,
      at('docs/library/stray.md'),
      bytes('docs/library/stray.md'),
      'docs/library/stray.md',
   );
   assert.ok(stray !== null && stray.includes('the profile scan did not reach this file'), String(stray));
   assert.equal(
      viewer.servedProfilePage(dir, load, at(tp), bytes('docs/agents/core.md'), 'docs/partner.md'),
      null,
      'the bytes decide, not the location',
   );
   assert.equal(viewer.resolvedProfilePage(dir, manifest, 'docs/agents/alias.md'), own);
   assert.equal(viewer.resolvedProfilePage(dir, manifest, 'docs/partner.md'), null);
});

test("routes: a file with two declared paths is answered under a third with the first one's page", async () => {
   const dir = tmpCopy('leji-routes-two-paths-');
   fs.mkdirSync(path.join(dir, 'docs', 'roles'));
   link(dir, 'docs/roles/tp.md', path.join('..', 'agents', 'thought-partner.md'));
   bindAgent(dir, 'tp', 'docs/roles/tp.md');
   link(dir, 'docs/third.md', path.join('agents', 'thought-partner.md'));
   await withPaths(dir, 'docs/', async (get) => {
      const third = await get('/content/third.md');
      const first = await get('/content/agents/thought-partner.md');
      const second = await get('/content/roles/tp.md');
      assert.ok(third.bytes.equals(first.bytes), 'the page of the first declared path');
      assert.ok(!third.bytes.equals(second.bytes), 'not the page of the second');
   });
});

test('routes: a failure after the bytes are seen to inherit gives a findings page', () => {
   const dir = tmpCopy('leji-routes-failure-');
   const loc = path.join(dir, 'docs', 'agents', 'thought-partner.md');
   const bytes = fs.readFileSync(loc);
   // Binds a file and makes the profile scan throw.
   const hostile = { rootPath: 5, agents: { x: 'docs/agents/broken.md' } } as unknown as Manifest;
   const loads: [string, () => Manifest | null][] = [
      ['a manifest the scan throws on', () => hostile],
      [
         'a load that throws',
         () => {
            throw new Error('unreadable');
         },
      ],
   ];
   for (const [why, load] of loads) {
      const page = viewer.servedProfilePage(dir, load, loc, bytes, 'docs/partner.md');
      assert.ok(page !== null, why);
      assert.ok(
         page.includes('unresolved profile') && page.includes('resolving this profile failed'),
         `${why}: ${page}`,
      );
      assert.notEqual(page, bytes.toString('utf8'), why);
   }
});

/** True when the temp volume reads a name in any letter case. */
function caseInsensitiveTemp(): boolean {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-routes-case-')));
   temps.push(dir);
   fs.writeFileSync(path.join(dir, 'probe'), '');
   return fs.existsSync(path.join(dir, 'PROBE'));
}

test(
   "routes: a letter-case variant the volume resolves gets the profile's page",
   { skip: caseInsensitiveTemp() ? false : 'the temp volume is case-sensitive' },
   async () => {
      const dir = tmpCopy('leji-routes-case-variant-');
      await withPaths(dir, 'docs/', async (get) => {
         const variant = await get('/content/Agents/thought-partner.md');
         const own = await get('/content/agents/thought-partner.md');
         assert.equal(variant.status, 200);
         assert.ok(variant.bytes.equals(own.bytes), variant.body);
      });
   },
);

test('routes: while the manifest cannot be read, a file that inherits gets a findings page and nothing outside the content mount is answered', async () => {
   const problems: string[] = [];
   const findings = (answer: Got): boolean =>
      answer.status === 200 &&
      answer.body.includes('unresolved profile') &&
      answer.body.includes('the layer manifest could not be read') &&
      !answer.body.startsWith('---');

   const dir = profileLayer('leji-routes-unread-profiles-');
   await withPaths(dir, 'docs/', async (get) => {
      fs.writeFileSync(path.join(dir, 'leji.json'), '{');
      for (const urlPath of [
         '/content/partner.md',
         '/content/notes/loose.md',
         '/content/page.md',
         '/content/roles/notes.txt',
         '/chrome.md',
      ]) {
         const answer = await get(urlPath);
         if (!findings(answer)) problems.push(`${urlPath}: ${answer.status}, not the findings page`);
      }
      const base = await get('/content/base.md');
      if (!base.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'agents', 'core.md')))) {
         problems.push('/content/base.md: not the file');
      }
      for (const urlPath of ['/content/private.md', '/content/outer.md', '/content/roles/far.md']) {
         const answer = await get(urlPath);
         if (answer.status !== 403) problems.push(`${urlPath}: ${answer.status}, not 403`);
      }
   });

   const top = tmpCopy('leji-routes-unread-top-');
   writeUnder(top, '.leji/work/role.md', profileText('role'));
   link(top, 'private.md', path.join('.leji', 'work', 'role.md'));
   await withPaths(top, '', async (get) => {
      fs.writeFileSync(path.join(top, 'leji.json'), '{');
      const answer = await get('/content/private.md');
      if (answer.status !== 404) problems.push(`the repository root's private.md: ${answer.status}, not 404`);
   });

   assert.deepEqual(problems, []);
});

test('routes: a link whose text leaves the repository and returns is refused, whatever stands outside', async () => {
   const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-routes-back-')));
   temps.push(base);
   const dir = path.join(base, 'repo');
   copyTree(exampleDir, dir);
   fs.mkdirSync(path.join(base, 'outside'));
   // Spelled by hand: a joined path would fold the step out and back away.
   link(
      dir,
      'docs/back.md',
      ['..', '..', 'outside', '..', 'repo', 'docs', 'agents', 'thought-partner.md'].join(path.sep),
   );
   await withPaths(dir, 'docs/', async (get) => {
      assert.equal((await get('/content/back.md')).status, 403, 'with the outside directory present');
      fs.rmSync(path.join(base, 'outside'), { recursive: true });
      assert.equal((await get('/content/back.md')).status, 403, 'with it removed');
   });
});

test('routes: the inherits check reads nothing in a private role', () => {
   const dir = profileLayer('leji-routes-private-check-');
   assert.equal(viewer.declaresInherits(dir, 'docs/private.md'), false, 'a link into a private role is not read');
   assert.equal(viewer.declaresInherits(dir, 'docs/partner.md'), true);
});

test('routes: a file that inherits gets a findings page when the profiles directory cannot be walked in full', async () => {
   const dir = profileLayer('leji-routes-budget-');
   const filler = path.join(dir, 'docs', 'agents', 'filler');
   fs.mkdirSync(filler);
   for (let i = 0; i <= 1000; i++) fs.writeFileSync(path.join(filler, `f${String(i).padStart(4, '0')}.txt`), '');
   await withPaths(dir, 'docs/', async (get) => {
      const over = await get('/content/notes/loose.md');
      assert.equal(over.status, 200);
      assert.ok(over.body.includes('unresolved profile') && !over.body.startsWith('---'), over.body);
      fs.rmSync(filler, { recursive: true });
      const under = await get('/content/notes/loose.md');
      assert.ok(under.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'notes', 'loose.md'))), 'then the file');
   });
});

test('routes: a file that inherits gets a findings page when the profiles walk ends at its budget', async () => {
   const dir = tmpCopy('leji-routes-budget-edge-');
   writeUnder(dir, 'docs/notes/loose.md', profileText('loose'));
   const agents = path.join(dir, 'docs', 'agents');
   const listed = fs.readdirSync(agents).length;
   const filler = path.join(agents, 'filler');
   fs.mkdirSync(filler);
   // One entry short of the budget in all, the filler directory's own entry included.
   for (let i = listed + 1; i < 999; i++) fs.writeFileSync(path.join(filler, `f${String(i).padStart(4, '0')}.txt`), '');
   await withPaths(dir, 'docs/', async (get) => {
      const under = await get('/content/notes/loose.md');
      assert.ok(under.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'notes', 'loose.md'))), under.body);
      fs.writeFileSync(path.join(filler, 'f0999.txt'), '');
      const at = await get('/content/notes/loose.md');
      assert.equal(at.status, 200);
      assert.ok(at.body.includes('unresolved profile') && !at.body.startsWith('---'), at.body);
   });
});

/** Why a mode cannot close a directory here, or false when it can. */
const UNLOCKABLE =
   WINDOWS || process.getuid?.() === 0
      ? 'Windows has no such mode, and the superuser reads through any mode'
      : (false as const);

test(
   'routes: a page given while a profiles subdirectory cannot be listed names no location',
   { skip: UNLOCKABLE },
   async () => {
      const dir = tmpCopy('leji-routes-unlistable-');
      const sealed = path.join(dir, 'docs', 'agents', 'sealed');
      const own = path.join(dir, 'docs', 'agents', 'thought-partner.md');
      fs.mkdirSync(sealed);
      const problems: string[] = [];
      const check = (why: string, page: string | null): void => {
         if (page === null) problems.push(`${why}: no page`);
         else if (page.includes(dir)) problems.push(`${why}: names the root's location: ${page}`);
         else if (page.includes(sealed)) problems.push(`${why}: names the subdirectory's location: ${page}`);
         else if (page === fs.readFileSync(own, 'utf8')) problems.push(`${why}: the file`);
      };
      await withPaths(dir, 'docs/', async (get) => {
         fs.chmodSync(sealed, 0o000);
         try {
            const answer = await get('/content/agents/thought-partner.md');
            if (answer.status !== 200) problems.push(`the own path: ${answer.status}, not 200`);
            check('the own path', answer.body);
            const { manifest } = loadManifest(dir);
            assert.ok(manifest);
            check('the claimed spelling', viewer.resolvedProfilePage(dir, manifest, 'docs/agents/thought-partner.md'));
         } finally {
            // Restored so the temp tree can be removed.
            fs.chmodSync(sealed, 0o755);
         }
      });
      // A failure whose own words carry a location.
      const load = (): Manifest | null => {
         throw new Error(`EACCES: permission denied, scandir '${sealed}'`);
      };
      check('a load that fails', viewer.servedProfilePage(dir, load, own, fs.readFileSync(own), 'docs/partner.md'));
      assert.deepEqual(problems, []);
   },
);

test(
   'routes: a file that inherits gets a findings page when the profiles directory cannot be placed',
   { skip: UNLOCKABLE },
   async () => {
      const dir = tmpCopy('leji-routes-unplaced-');
      const file = path.join(dir, 'leji.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { machine: Record<string, string> };
      data.machine.agentProfilesPath = 'docs/sealed/agents/';
      fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
      writeUnder(dir, 'docs/library/stray.md', profileText('stray'));
      fs.mkdirSync(path.join(dir, 'docs', 'sealed', 'agents'), { recursive: true });
      link(dir, 'docs/sealed/agents/away.md', path.join('..', '..', 'library', 'stray.md'));
      const sealed = path.join(dir, 'docs', 'sealed');
      await withPaths(dir, 'docs/', async (get) => {
         // Searchable, not listable.
         fs.chmodSync(sealed, 0o111);
         let answer: Got;
         try {
            answer = await get('/content/library/stray.md');
         } finally {
            fs.chmodSync(sealed, 0o755);
         }
         assert.equal(answer.status, 200);
         assert.ok(answer.body.includes('unresolved profile') && !answer.body.startsWith('---'), answer.body);
         assert.ok(
            !answer.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'library', 'stray.md'))),
            'not the file',
         );
      });
   },
);

test(
   'routes: a file that inherits gets a findings page when a link under the profiles directory cannot be followed to its end',
   { skip: UNLOCKABLE },
   async () => {
      const dir = tmpCopy('leji-routes-unsettled-link-');
      writeUnder(dir, 'docs/library/stray.md', profileText('stray'));
      fs.mkdirSync(path.join(dir, 'docs', 'shut'));
      link(dir, 'docs/shut/hop.md', path.join('..', 'library', 'stray.md'));
      link(dir, 'docs/agents/away.md', path.join('..', 'shut', 'hop.md'));
      const shut = path.join(dir, 'docs', 'shut');
      await withPaths(dir, 'docs/', async (get) => {
         // Neither searchable nor listable.
         fs.chmodSync(shut, 0o000);
         let answer: Got;
         try {
            answer = await get('/content/library/stray.md');
         } finally {
            fs.chmodSync(shut, 0o755);
         }
         assert.equal(answer.status, 200);
         assert.ok(answer.body.includes('unresolved profile') && !answer.body.startsWith('---'), answer.body);
         assert.ok(
            !answer.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'library', 'stray.md'))),
            'not the file',
         );
      });
   },
);

test('routes: a file that inherits is served as authored when the profiles path leaves the repository', async () => {
   const dir = tmpCopy('leji-routes-profiles-away-');
   const away = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-routes-profiles-elsewhere-')));
   temps.push(away);
   fs.writeFileSync(path.join(away, 'far.md'), profileText('far'));
   link(dir, 'docs/elsewhere', away);
   const file = path.join(dir, 'leji.json');
   const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { machine: Record<string, string> };
   data.machine.agentProfilesPath = 'docs/elsewhere/';
   fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
   writeUnder(dir, 'docs/notes/loose.md', profileText('loose'));
   await withPaths(dir, 'docs/', async (get) => {
      const answer = await get('/content/notes/loose.md');
      assert.equal(answer.status, 200);
      assert.ok(answer.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'notes', 'loose.md'))), answer.body);
   });
});

test('routes: a file that inherits is served as authored when a link under the profiles directory loops', async () => {
   const dir = tmpCopy('leji-routes-looping-link-');
   link(dir, 'docs/agents/one.md', 'two.md');
   link(dir, 'docs/agents/two.md', 'one.md');
   writeUnder(dir, 'docs/notes/loose.md', profileText('loose'));
   await withPaths(dir, 'docs/', async (get) => {
      const answer = await get('/content/notes/loose.md');
      assert.equal(answer.status, 200);
      assert.ok(answer.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'notes', 'loose.md'))), answer.body);
   });
});

test('routes: a file that inherits is served as authored when a bound agents value loops', async () => {
   const dir = tmpCopy('leji-routes-looping-bound-');
   fs.mkdirSync(path.join(dir, 'docs', 'circle'));
   link(dir, 'docs/circle/one.md', 'two.md');
   link(dir, 'docs/circle/two.md', 'one.md');
   bindAgent(dir, 'circle', 'docs/circle/one.md');
   writeUnder(dir, 'docs/notes/loose.md', profileText('loose'));
   await withPaths(dir, 'docs/', async (get) => {
      const answer = await get('/content/notes/loose.md');
      assert.equal(answer.status, 200);
      assert.ok(answer.bytes.equals(fs.readFileSync(path.join(dir, 'docs', 'notes', 'loose.md'))), answer.body);
   });
});

test(
   'routes: a junction under the profiles directory is followed as a link',
   { skip: WINDOWS ? false : 'Windows only: a junction is a Windows reparse point' },
   async () => {
      const dir = tmpCopy('leji-routes-junction-');
      writeUnder(dir, 'docs/joined/deep.txt', profileText('joined'));
      fs.symlinkSync(path.join(dir, 'docs', 'joined'), path.join(dir, 'docs', 'agents', 'jn'), 'junction');
      await withPaths(dir, 'docs/', async (get) => {
         const answer = await get('/content/joined/deep.txt');
         assert.equal(answer.status, 200);
         const problem = bodyProblem(dir, answer, 'unreached', 'joined/deep.txt', new Map());
         assert.equal(problem, null, answer.body);
      });
   },
);

test('routes: the membership walk reads no further than its budget', () => {
   const dir = tmpCopy('leji-routes-budget-reads-');
   // Two linked directories, neither past the budget alone, both together well past it.
   const big = [path.join(dir, 'docs', 'big1'), path.join(dir, 'docs', 'big2')];
   const size = viewer.PROFILE_MEMBERSHIP_BUDGET / 2 + 250;
   for (const [n, d] of big.entries()) {
      fs.mkdirSync(d);
      for (let i = 0; i < size; i++) fs.writeFileSync(path.join(d, `f${String(i).padStart(4, '0')}.txt`), '');
      link(dir, `docs/agents/big${n + 1}`, path.join('..', `big${n + 1}`));
   }
   writeUnder(dir, 'docs/notes/loose.md', profileText('loose'));
   const loose = path.join(dir, 'docs', 'notes', 'loose.md');
   const load = (): Manifest | null => loadManifest(dir).manifest;
   // Every entry the walk obtains, in every directory: it alone reads one entry at a
   // time. A whole listing of a linked directory, which the profile scan never makes,
   // counts too.
   let reads = 0;
   const fsCjs = createRequire(import.meta.url)('node:fs') as typeof fs;
   const readdir = fsCjs.readdirSync;
   const opendir = fsCjs.opendirSync;
   fsCjs.readdirSync = function (this: unknown, ...args: unknown[]) {
      const entries = (readdir as (...a: unknown[]) => unknown).apply(this, args);
      if (big.includes(path.resolve(String(args[0])))) reads += (entries as unknown[]).length;
      return entries;
   } as typeof fs.readdirSync;
   fsCjs.opendirSync = function (this: unknown, ...args: unknown[]) {
      const handle = (opendir as (...a: unknown[]) => fs.Dir).apply(this, args);
      const next = handle.readSync.bind(handle);
      handle.readSync = () => {
         const entry = next();
         if (entry !== null) reads++;
         return entry;
      };
      return handle;
   } as typeof fs.opendirSync;
   Module.syncBuiltinESMExports();
   let page: string | null;
   try {
      page = viewer.servedProfilePage(dir, load, loose, fs.readFileSync(loose), 'docs/notes/loose.md');
   } finally {
      fsCjs.readdirSync = readdir;
      fsCjs.opendirSync = opendir;
      Module.syncBuiltinESMExports();
   }
   assert.ok(page !== null && page.includes('the profile scan did not reach this file'), String(page));
   assert.ok(reads <= viewer.PROFILE_MEMBERSHIP_BUDGET, `${reads} entries of more than ${2 * size} read`);
});

/** Each opening of a profile's frontmatter, and whether this SDK's reader reads it as
 * declaring `inherits`. */
const OPENINGS: [string, (text: string) => string, boolean][] = [
   ['o1', (text) => text, true],
   ['o2', (text) => text.replaceAll('\n', '\r\n'), true],
   ['o3', (text) => text.replaceAll('\n', '\r'), false],
   ['o4', (text) => '\uFEFF' + text, false],
   ['o5', (text) => ' ' + text, false],
   ['o6', (text) => '\n' + text, false],
   ['o7', (text) => '-' + text, false],
];

test('routes: the reader and the served answer agree on every opening', async (t) => {
   const dir = tmpCopy('leji-routes-openings-');
   for (const [id, open] of OPENINGS) {
      writeUnder(dir, `docs/agents/${id}.md`, open(profileText(id)));
      link(dir, `docs/${id}-link.md`, path.join('agents', `${id}.md`));
   }
   await withPaths(dir, 'docs/', async (get) => {
      for (const [id, , declares] of OPENINGS) {
         await t.test(id, async () => {
            const bytes = fs.readFileSync(path.join(dir, 'docs', 'agents', `${id}.md`));
            assert.equal(viewer.declaresInherits(dir, `docs/agents/${id}.md`), declares, 'the reader');
            const linked = await get(`/content/${id}-link.md`);
            if (declares) {
               const own = await get(`/content/agents/${id}.md`);
               assert.ok(linked.bytes.equals(own.bytes), "the link answers with its own path's page");
               assert.ok(!linked.body.startsWith('---'), linked.body);
            } else {
               assert.ok(linked.bytes.equals(bytes), 'the link answers with the file');
            }
            assert.equal(viewer.declaresInheritsBytes(bytes), declares, 'the bytes classifier');
         });
      }
   });
});

test('routes: the bytes classifier answers from the frontmatter block as from the whole file', () => {
   const cases: [string, Buffer, boolean][] = [
      ['a block that does not close', Buffer.from('---\ninherits: core\nbody\n'), false],
      ['a fence followed by spaces and a tab', Buffer.from('---\ninherits: core\n--- \t\nbody\n'), true],
      ['a fence with no line break after it', Buffer.from('---\ninherits: core\n---'), false],
      ['a second block after the first', Buffer.from('---\nid: x\n---\n---\ninherits: core\n---\n'), false],
      [
         'bytes that are not UTF-8 after the block',
         Buffer.concat([Buffer.from('---\ninherits: core\n---\n'), Buffer.from([0xff, 0x0a])]),
         true,
      ],
      ['a character beyond ASCII in the block', Buffer.from('---\ninherits: cøre\n---\n'), true],
   ];
   for (const [name, bytes, declares] of cases) {
      const whole = withoutYamlWarnings(() => parseFrontmatter(bytes.toString('utf8'))).data?.inherits;
      assert.equal(typeof whole === 'string', declares, `${name}: the whole file`);
      assert.equal(viewer.declaresInheritsBytes(bytes), declares, `${name}: the classifier`);
   }
});

test('routes: serving a document whose frontmatter draws a YAML warning reports nothing on the process', async () => {
   const dir = tmpCopy('leji-routes-silent-');
   // An unknown tag: the YAML library warns about it and reads the value as text.
   writeUnder(dir, 'docs/domain/tagged.md', '---\ntitle: !custom Tagged\n---\n\n# Tagged\n');
   writeUnder(
      dir,
      'docs/agents/tagged.md',
      profileText('tagged').replace('name: Reviewer\n', 'name: !custom Reviewer\n'),
   );
   const warnings: string[] = [];
   const record = (w: Error): void => {
      warnings.push(w.message);
   };
   await withPaths(dir, 'docs/', async (get) => {
      process.on('warning', record);
      try {
         const document = await get('/content/domain/tagged.md');
         await new Promise((resolve) => setImmediate(resolve));
         assert.equal(document.status, 200);
         assert.deepEqual(warnings, [], 'the document is classified without a word on the process');
         const profile = await get('/content/agents/tagged.md');
         await new Promise((resolve) => setImmediate(resolve));
         assert.ok(profile.body.includes(INHERITED), profile.body);
         assert.ok(warnings.length > 0, 'the profile scan still reports what it reads');
      } finally {
         process.off('warning', record);
      }
   });
});
