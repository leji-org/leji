import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildViewer, generateViewer, loadManifest, renderOverview, serveViewer } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';

// The overview's map and the label at the top of a page name a category as the sidebar of
// the same run does. The Python and Go ports carry the same tests under the same names.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpdir(): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-category-names-'));
   temps.push(dir);
   return dir;
}

function put(dir: string, rel: string, text: string): void {
   const at = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.writeFileSync(at, text);
}

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8');

/** One category index file: its text above the list, and the entries it lists. */
interface Page {
   category: string;
   file: string;
   head: string;
   lists: string[];
}

function putPage(dir: string, page: Page): void {
   const lines = page.lists.map((entry) => `- path: docs/${entry}`).join('\n');
   put(dir, `docs/context/${page.file}`, `${page.head}\n\n\`\`\`leji-index\n${lines}\n\`\`\`\n`);
}

/** A layer holding `pages` and every document they list, with `viewer` in its manifest. */
function layer(pages: Page[], viewer?: Record<string, unknown>): string {
   const dir = tmpdir();
   const categories: Record<string, { indexes: string[] }> = {};
   put(dir, 'docs/boot.md', '# Boot\n');
   for (const page of pages) {
      putPage(dir, page);
      (categories[page.category] ??= { indexes: [] }).indexes.push(`docs/context/${page.file}`);
      for (const entry of page.lists) if (entry.endsWith('.md')) put(dir, `docs/${entry}`, `# ${entry}\n`);
   }
   const manifest = {
      leji: '1.0',
      name: 'names',
      rootPath: 'docs/',
      bootProfilePath: 'docs/boot.md',
      categories,
      owners: { primary: { name: 'Ada' } },
      ...(viewer === undefined ? {} : { viewer }),
   };
   put(dir, 'leji.json', JSON.stringify(manifest));
   return dir;
}

const domain = (file: string, head: string, ...lists: string[]): Page => ({ category: 'domain', file, head, lists });
const system = (file: string, head: string, ...lists: string[]): Page => ({ category: 'system', file, head, lists });

/** The text of each category's node, by category id. */
function mapNames(overview: string): Record<string, string> {
   return Object.fromEntries([...overview.matchAll(/^ {2}cat_(\w+)\["([^\n]*)"\]$/gm)].map((m) => [m[1], m[2]]));
}

/** The names the page's script reads for its label, by category id. */
function labelNames(html: string): Record<string, string> {
   const json = /<script id="leji-docsify-config" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
   assert.ok(json, 'the page carries its config');
   return (JSON.parse(json[1]) as { lejiCategories: Record<string, string> }).lejiCategories;
}

/** The export of `dir`: its sidebar, its overview and its page. */
function exported(dir: string): { sidebar: string; overview: string; html: string } {
   const result = buildViewer(dir, loadManifest(dir).manifest!, 'site');
   assert.equal(result.wrote, true, JSON.stringify(result.findings));
   return {
      sidebar: read(dir, 'site/content/_sidebar.md'),
      overview: read(dir, 'site/content/overview.md'),
      html: read(dir, 'site/index.html'),
   };
}

const TODAY: Record<string, string> = {
   domain: '📖 Domain',
   system: '⚙️ System',
   practice: '🛠️ Practice',
   governance: '🛡️ Governance',
   decisions: '🧭 Decisions',
};

interface Case {
   name: string;
   pages: Page[];
   viewer?: Record<string, unknown>;
   /** The map's nodes. */
   map: Record<string, string>;
   /** The page labels that are not today's names. */
   labels: Record<string, string>;
   /** Text the sidebar, the map and the page must not hold. */
   nowhere?: string;
}

const CASES: Case[] = [
   {
      name: 'one index page gives its heading, emoji included',
      pages: [domain('domain.md', '# 📦 Product', 'a.md', 'b.md', 'c.md')],
      map: { domain: '📦 Product · 3 docs' },
      labels: { domain: '📦 Product' },
   },
   {
      name: 'an emoji of several code points stays whole',
      pages: [domain('domain.md', '# 👩🏽‍🚀 Crew ⚙️', 'a.md')],
      map: { domain: '👩🏽‍🚀 Crew ⚙️ · 1 doc' },
      labels: { domain: '👩🏽‍🚀 Crew ⚙️' },
   },
   {
      name: 'a frontmatter title wins over the heading',
      pages: [domain('domain.md', '---\ntitle: "  Platform  "\n---\n\n# Product', 'a.md')],
      map: { domain: 'Platform · 1 doc' },
      labels: { domain: 'Platform' },
      nowhere: 'Product',
   },
   {
      name: 'an index page with neither gives its file name',
      pages: [domain('our-domain.md', 'Prose alone.', 'a.md')],
      map: { domain: 'our domain · 1 doc' },
      labels: { domain: 'our domain' },
   },
   {
      name: 'several labels keep the fixed name',
      pages: [domain('one.md', '# Product', 'a.md'), domain('two.md', '# Sales', 'b.md')],
      map: { domain: '📖 Domain · 2 docs' },
      labels: {},
   },
   {
      name: 'several index pages with one label share it',
      pages: [domain('one.md', '# Product', 'a.md'), domain('two.md', '# Product', 'b.md')],
      map: { domain: 'Product · 2 docs' },
      labels: { domain: 'Product' },
   },
   {
      name: 'two categories with one label are two nodes with their own counts',
      pages: [domain('one.md', '# Product', 'a.md'), system('two.md', '# Product', 'b.md', 'c.md')],
      map: { domain: 'Product · 1 doc', system: 'Product · 2 docs' },
      labels: { domain: 'Product', system: 'Product' },
   },
   {
      name: 'an emoji set for the category keeps the fixed name with it',
      pages: [domain('domain.md', '# 📦 Product', 'a.md'), system('system.md', '# Platform', 'b.md')],
      viewer: { categoryEmojis: { domain: '💼' } },
      map: { domain: '💼 Domain · 1 doc', system: 'Platform · 1 doc' },
      labels: { domain: '💼 Domain', system: 'Platform' },
   },
   {
      name: 'an empty emoji is a set one',
      pages: [domain('domain.md', '# 📦 Product', 'a.md')],
      viewer: { categoryEmojis: { domain: '' } },
      map: { domain: ' Domain · 1 doc' },
      labels: { domain: ' Domain' },
   },
   {
      name: 'an index page whose documents another page wins gives nothing',
      pages: [domain('one.md', '# Product', 'x/a.md'), domain('two.md', '# Shadowed', 'x/')],
      map: { domain: 'Product · 1 doc' },
      labels: { domain: 'Product' },
      nowhere: 'Shadowed',
   },
   {
      name: 'a category whose only document is pinned keeps the fixed name',
      pages: [domain('domain.md', '# Withdrawn', 'a.md'), system('system.md', '# Platform', 'b.md')],
      viewer: { pins: ['docs/a.md'] },
      map: { domain: '📖 Domain · 1 doc', system: 'Platform · 1 doc' },
      labels: { system: 'Platform' },
      nowhere: 'Withdrawn',
   },
   {
      name: 'an index page whose documents are all pinned does not count',
      pages: [domain('one.md', '# Product', 'a.md', 'b.md'), domain('two.md', '# Withdrawn', 'c.md')],
      viewer: { pins: ['docs/b.md', 'docs/c.md'] },
      map: { domain: 'Product · 3 docs' },
      labels: { domain: 'Product' },
      nowhere: 'Withdrawn',
   },
   {
      name: 'a group another category keeps in print does not count for this one',
      pages: [
         domain('one.md', '# Product', 'a.md'),
         domain('two.md', '# Sales', 'b.md'),
         system('three.md', '# Sales', 'c.md'),
      ],
      viewer: { pins: ['docs/b.md'] },
      map: { domain: 'Product · 2 docs', system: 'Sales · 1 doc' },
      labels: { domain: 'Product', system: 'Sales' },
   },
   {
      name: 'what breaks a diagram is taken out of the map alone',
      pages: [domain('domain.md', '# The "core" (EU) [beta] {x} a|b `c`', 'a.md')],
      map: { domain: 'The #quot;core#quot; EU beta x a b c · 1 doc' },
      labels: { domain: 'The "core" (EU) [beta] {x} a|b `c`' },
   },
   {
      name: 'what a diagram reads as an icon is text in the map',
      pages: [domain('domain.md', '# fa:fa-user Users', 'a.md')],
      map: { domain: 'fa:\u2060fa-user Users · 1 doc' },
      labels: { domain: 'fa:fa-user Users' },
   },
   {
      name: 'a name with nothing left for the map gives the fixed one there',
      pages: [domain('domain.md', '# ()', 'a.md'), system('system.md', '# ?', 'b.md')],
      map: { domain: '📖 Domain · 1 doc', system: '⚙️ System · 1 doc' },
      labels: { domain: '()', system: '?' },
   },
   {
      name: 'a title of several lines is one line in the map',
      pages: [domain('domain.md', '---\ntitle: "One\\n```\\nTwo"\n---', 'a.md')],
      map: { domain: 'One Two · 1 doc' },
      labels: { domain: 'One\n```\nTwo' },
   },
   {
      name: 'a closing script tag stays inside the config',
      pages: [domain('domain.md', '# </script><script>alert(1)</script>', 'a.md')],
      map: { domain: '/script script alert 1 /script · 1 doc' },
      labels: { domain: '</script><script>alert(1)</script>' },
      nowhere: '<script>alert',
   },
];

for (const c of CASES) {
   test(`category names: ${c.name}`, () => {
      const dir = layer(c.pages, c.viewer);
      const out = exported(dir);
      assert.deepEqual(mapNames(out.overview), c.map, 'the map');
      assert.deepEqual(labelNames(out.html), { ...TODAY, ...c.labels }, 'the exported page');
      assert.deepEqual(labelNames(read(dir, '.leji/viewer/index.html')), labelNames(out.html), 'the served page');
      if (c.nowhere !== undefined) {
         for (const [where, text] of Object.entries(out)) {
            assert.ok(!text.includes(c.nowhere), `${where} does not hold ${c.nowhere}`);
         }
      }
      // The Manifest page describes leji.json, whose categories have fixed names.
      assert.match(read(dir, '.leji/viewer/_manifest.md'), /\*\*Declared index files:\*\* Domain \d/);
   });
}

for (const name of ['init', 'init-solo', 'adopt']) {
   for (const viewer of [undefined, { categoryEmojis: { domain: '💼', system: '' } }]) {
      const set = viewer === undefined ? 'no emoji set' : 'emojis set';
      test(`category names: a layer written by 1.5.3 (${name}, ${set}) keeps its names`, () => {
         const dir = tmpdir();
         copyTree(path.join(repoRoot, 'fixtures', 'scaffold-1.5.3', name), dir);
         const manifest = JSON.parse(read(dir, 'leji.json'));
         if (viewer !== undefined) manifest.viewer = viewer;
         put(dir, 'leji.json', JSON.stringify(manifest));
         const out = exported(dir);
         const want = viewer === undefined ? TODAY : { ...TODAY, domain: '💼 Domain', system: ' System' };
         assert.deepEqual(labelNames(out.html), want);
         const nodes = Object.entries(mapNames(out.overview));
         assert.ok(nodes.length > 0, 'the map has nodes');
         for (const [category, text] of nodes) assert.ok(text.startsWith(`${want[category]} · `), text);
      });
   }
}

test('category names: the overview rendered without names has the fixed ones', () => {
   const dir = layer([domain('domain.md', '# Product', 'a.md')]);
   const manifest = loadManifest(dir).manifest!;
   const result = generateViewer(dir, manifest);
   assert.deepEqual(result.categoryNames, { domain: 'Product' });
   const source = read(dir, 'docs/overview.md');
   assert.deepEqual(mapNames(renderOverview(source, manifest, result.indexEntries).text), {
      domain: '📖 Domain · 1 doc',
   });
   assert.deepEqual(mapNames(renderOverview(source, manifest, result.indexEntries, result.categoryNames).text), {
      domain: 'Product · 1 doc',
   });
});

/** Titles with what docsify or mermaid reads in a label, and the text of their nodes, where `|` stands
 * for the character that keeps it from being read. */
const NOTATIONS: [string, string, string][] = [
   ['an icon', 'Our fa:fa-user, fab:fa-git', 'Our fa:|fa-user, fab:|fa-git'],
   ['an icon in an icon', 'fas:fa-fa:fa-car', 'fas:|fa-fa:|fa-car'],
   ['a formula', 'Cost $$x$$', 'Cost $|$|x$|$|'],
   ['a formula in brackets', '$$(x)$$', '$|$| x $|$|'],
   ['a typed line break', 'C:\\new\\names', 'C:\\|new\\|names'],
   ['an entity of its own', '#quot; #60;b "c"', '#|quot; #|60;b #quot;c#quot;'],
   ['an HTML entity', '&lt;i &#60 &#x3c', '&|lt;i &|#60 &|#x3c'],
   ['an HTML entity with no semicolon', 'Wine&parade', 'Wine&|parade'],
   ['the marks of an entity', 'ﬂ°lt¶ß', 'ﬂ|°lt¶|ß'],
   ['a comment after a line separator', 'a\u2028 %% b', 'a\u2028 %|% b'],
   ['a style line', 'style guide:"x"', 'sty|le guide:#quot;x#quot;'],
   ['a class line', 'classDef style a:b#c;', 'class|Def sty|le a:b#|c;'],
   ['a direction line', 'Our direction (LR)', 'Our d|irection LR'],
   ['another kind of diagram', 'C4Container notes', 'C4|Container notes'],
   ['a placeholder for a backtick', '@DOCSIFY_QM@Lead', '@|DOCSIFY_QM@Lead'],
   ['two placeholders for a backtick in one', '@DOCSIFY_QM@DOCSIFY_QM@', '@|DOCSIFY_QM@|DOCSIFY_QM@'],
   ['a placeholder for a colon', 'Team fa__colon__fa-bomb', 'Team fa__|colon__fa-bomb'],
   ['three placeholders for a colon in one', '__colon__colon__colon__', '__|colon__|colon__|colon__'],
   ['a placeholder for a colon that a colon completes', 'a__colon:b __colon_:', 'a__|colon:b __|colon_:'],
   ['a placeholder in a style line', 'style x__colon__"a"', 'style x__|colon__#quot;a#quot;'],
   ['a placeholder at another notation', 'fa:fa-x__colon__$$y$$', 'fa:|fa-x__|colon__$|$|y$|$|'],
   [
      'part of a placeholder alone',
      '__colon_ _colon__ __Colon__ @DOCSIFY_QM',
      '__colon_ _colon__ __Colon__ @DOCSIFY_QM',
   ],
   ['nothing', '📦 R&D, Q&A, US$$ 5, C#; 50 %% off', '📦 R&D, Q&A, US$$ 5, C#; 50 %% off'],
   ['the words of a notation alone', 'Style: directions, fa-user, C4', 'Style: directions, fa-user, C4'],
];

/** The HTML entities that need no semicolon. */
const BARE_ENTITIES =
   'AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml GT Iacute ' +
   'Icirc Igrave Iuml LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG THORN Uacute Ucirc ' +
   'Ugrave Uuml Yacute aacute acirc acute aelig agrave amp aring atilde auml brvbar ccedil cedil cent ' +
   'copy curren deg divide eacute ecirc egrave eth euml frac12 frac14 frac34 gt iacute icirc iexcl ' +
   'igrave iquest iuml laquo lt macr micro middot nbsp not ntilde oacute ocirc ograve ordf ordm oslash ' +
   'otilde ouml para plusmn pound quot raquo reg sect shy sup1 sup2 sup3 szlig thorn times uacute ucirc ' +
   'ugrave uml uuml yacute yen yuml';

test('category names: the map holds no notation of a diagram, only its characters', () => {
   const dir = layer([domain('domain.md', '# Product', 'a.md')]);
   const manifest = loadManifest(dir).manifest!;
   const { indexEntries } = generateViewer(dir, manifest);
   const source = read(dir, 'docs/overview.md');
   const node = (title: string): string =>
      mapNames(renderOverview(source, manifest, indexEntries, { domain: title }).text).domain;
   for (const [what, title, text] of NOTATIONS) {
      assert.equal(node(title), `${text.replaceAll('|', '\u2060')} · 1 doc`, what);
   }
   for (const entity of BARE_ENTITIES.split(' ')) assert.equal(node(`a&${entity}b`), `a&\u2060${entity}b · 1 doc`);
});

test('category names: a title edited while an export runs changes nothing in it', () => {
   const page = domain('domain.md', '# Product', 'a.md');
   const dir = layer([page]);
   const manifest = loadManifest(dir).manifest!;
   // The not-found page is the last file generation writes, so the edit lands between the
   // sidebar and the export's own map and page.
   const real = createRequire(import.meta.url)('node:fs') as typeof fs;
   const original = real.writeSync;
   let edited = false;
   real.writeSync = ((fd: number, ...rest: unknown[]) => {
      const written = (original as (...a: unknown[]) => number)(fd, ...rest);
      if (!edited && fs.existsSync(path.join(dir, '.leji', 'viewer', '_404.md'))) {
         edited = true;
         putPage(dir, { ...page, head: '# Platform' });
      }
      return written;
   }) as typeof fs.writeSync;
   syncBuiltinESMExports();
   try {
      const out = exported(dir);
      assert.equal(edited, true, 'the title was edited during the export');
      assert.match(out.sidebar, /\*\*Product\*\*/);
      assert.deepEqual(mapNames(out.overview), { domain: 'Product · 1 doc' });
      assert.equal(labelNames(out.html).domain, 'Product');
   } finally {
      real.writeSync = original;
      syncBuiltinESMExports();
   }
   assert.deepEqual(mapNames(exported(dir).overview), { domain: 'Platform · 1 doc' }, 'the next export has it');
});

/** Serve `dir` and hand `body` a reader of its content files. */
async function serving(
   dir: string,
   opts: Parameters<typeof serveViewer>[3],
   body: (get: (rel: string) => Promise<string>) => Promise<void>,
): Promise<void> {
   const server = await serveViewer(dir, 0, 'docs/', opts);
   const address = server.address();
   assert.ok(address !== null && typeof address === 'object');
   try {
      await body(async (rel) => {
         const res = await fetch(`http://127.0.0.1:${address.port}/content/${rel}`);
         assert.equal(res.status, 200, rel);
         return res.text();
      });
   } finally {
      server.close();
   }
}

test('category names: the running viewer follows an edited title, and the last good map keeps its names', async () => {
   const page = domain('domain.md', '# Product', 'a.md');
   const dir = layer([page]);
   generateViewer(dir, loadManifest(dir).manifest!);
   await serving(dir, {}, async (get) => {
      assert.deepEqual(mapNames(await get('overview.md')), { domain: 'Product · 1 doc' });
      putPage(dir, { ...page, head: '# The platform' });
      assert.match(await get('_sidebar.md'), /\*\*The platform\*\*/);
      assert.deepEqual(mapNames(await get('overview.md')), { domain: 'The platform · 1 doc' });
      putPage(dir, { ...page, head: '# Never shown', lists: ['missing.md'] });
      assert.deepEqual(mapNames(await get('overview.md')), { domain: 'The platform · 1 doc' }, 'no index now');
      putPage(dir, { ...page, head: '# Repaired' });
      assert.deepEqual(mapNames(await get('overview.md')), { domain: 'Repaired · 1 doc' });
   });
});

test('category names: the first map has the names handed over with the entries, and fixed ones without', async () => {
   for (const handed of [true, false]) {
      const dir = layer([domain('domain.md', '# Product', 'a.md')]);
      const result = generateViewer(dir, loadManifest(dir).manifest!);
      const names = handed ? result.categoryNames : undefined;
      await serving(dir, { entries: result.indexEntries, names }, async (get) => {
         put(dir, 'leji.json', '{ not json');
         assert.deepEqual(mapNames(await get('overview.md')), {
            domain: handed ? 'Product · 1 doc' : '📖 Domain · 1 doc',
         });
      });
   }
});

test('category names: an index page in the private folder gives the file name the sidebar shows', async () => {
   const page = domain('domain.md', '# Domain', 'a.md');
   const dir = layer([page]);
   put(dir, '.leji/work/private/page.md', read(dir, 'docs/context/domain.md').replace('# Domain', '# Withheld'));
   fs.rmSync(path.join(dir, 'docs', 'context', 'domain.md'));
   fs.symlinkSync('../../.leji/work/private/page.md', path.join(dir, 'docs', 'context', 'domain.md'));
   const out = exported(dir);
   assert.match(out.sidebar, /\*\*domain\*\*/);
   assert.deepEqual(mapNames(out.overview), { domain: 'domain · 1 doc' });
   assert.equal(labelNames(out.html).domain, 'domain');
   await serving(dir, {}, async (get) => {
      assert.deepEqual(mapNames(await get('overview.md')), { domain: 'domain · 1 doc' });
   });
   for (const text of [...Object.values(out), read(dir, '.leji/viewer/index.html')]) {
      assert.ok(!text.includes('Withheld'));
   }
});
