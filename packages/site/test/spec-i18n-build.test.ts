import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { headingIds } from '../src/anchors.ts';
import { SPEC_DOCS } from '../src/data/spec-docs.ts';

// The translated-specification machinery, proven by an actual build before any locale
// adopts it. The fixture next door is a minimal Astro project that imports this
// package's real modules and components over synthetic content: a locale with every
// document, one with two of them, one with none, and one the site does not ship. What it
// emits is what the site would emit, so these assertions are about pages on disk rather
// than functions.
//
// Everything here is unreachable from the shipped site: the fixture is built into a
// temporary directory and its content is never in `src/`.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(testDir, '..');
const repoRoot = path.resolve(packageDir, '..', '..');
const fixtureDir = path.join(testDir, 'fixtures', 'spec-i18n');
const astro = path.join(repoRoot, 'node_modules', 'astro', 'bin', 'astro.mjs');
const anchors = path.join(repoRoot, 'scripts', 'site-anchors.ts');
/** One locale, one document a heading short of its English source. */
const mismatchDir = path.join(testDir, 'fixtures', 'spec-i18n-mismatch');

/** The complete locale, the partial one, and the one with no content. */
const COMPLETE = 'ja';
const PARTIAL = 'es';
const PARTIAL_DOCS = ['readme', 'conformance'];
const EMPTY = 'pt-br';
/** A locale the site does not ship, with one document: a route the site's index cannot
 *  name, so its page builds only if the fixture resolves its links from its own files. */
const OFF_ROSTER = 'xx';

let outDir: string;

function page(...segments: string[]): string {
   return path.join(outDir, ...segments, 'index.html');
}

function html(...segments: string[]): string {
   return fs.readFileSync(page(...segments), 'utf8');
}

function exists(...segments: string[]): boolean {
   return fs.existsSync(page(...segments));
}

function matches(source: string, pattern: RegExp): string[] {
   return [...source.matchAll(pattern)].map((match) => match[1] ?? match[0]);
}

before(() => {
   outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-spec-i18n-'));
   const build = spawnSync(process.execPath, [astro, 'build', '--root', fixtureDir, '--outDir', outDir], {
      encoding: 'utf8',
   });
   assert.equal(build.status, 0, `the fixture site did not build:\n${build.stdout}\n${build.stderr}`);
});

after(() => fs.rmSync(outDir, { recursive: true, force: true }));

test('a locale gets one page per document it has translated', () => {
   for (const { id } of SPEC_DOCS) {
      assert.ok(exists(COMPLETE, 'spec', ...(id === 'readme' ? [] : [id])), `${COMPLETE} is missing ${id}`);
   }
   for (const id of PARTIAL_DOCS) {
      assert.ok(exists(PARTIAL, 'spec', ...(id === 'readme' ? [] : [id])), `${PARTIAL} is missing ${id}`);
   }
});

test('a partial locale gets no one-page view and no page it has no document for', () => {
   assert.ok(!exists(PARTIAL, 'spec', 'full'), 'a partial locale advertised a one-page view missing documents');
   const untranslated = SPEC_DOCS.map((doc) => doc.id).filter((id) => !PARTIAL_DOCS.includes(id));
   for (const id of untranslated) assert.ok(!exists(PARTIAL, 'spec', id), `${PARTIAL} invented a page for ${id}`);
});

test('a locale with no translated documents emits nothing, so its route file is inert', () => {
   assert.ok(!fs.existsSync(path.join(outDir, EMPTY)), 'a locale with no content still emitted pages');
});

test('the complete locale gets a one-page view, with the banner once', () => {
   const full = html(COMPLETE, 'spec', 'full');
   assert.equal(matches(full, /class="spec-translation"/g).length, 1);
   // One section per document, composed by the same code as the English one-page view:
   // the demoted headings leave one h1, and every id is namespaced by its document.
   assert.equal(matches(full, /<section class="spec-section"/g).length, SPEC_DOCS.length);
   assert.equal(matches(full, /<h1[\s>]/g).length, 1);
   assert.ok(full.includes('id="context-layer--requirements"'), 'repeated heading ids were not namespaced');
   assert.ok(full.includes('id="governance--requirements"'), 'repeated heading ids were not namespaced');
});

test("a translated document carries its English document's heading ids, in order", () => {
   // The ids of `spec/context-layer.md`, whatever the translated headings say, so a
   // fragment names the same section in every language.
   assert.deepEqual(headingIds(html(COMPLETE, 'spec', 'context-layer')), [
      'participation',
      'reading-a-record',
      'requirements',
      'reading-modes-canonical-and-degraded',
      'the-vendor-adapter-rule',
      'what-the-context-layer-is-not-non-normative',
   ]);
   // The one-page view namespaces the id, and the document's own link to it the same way.
   const full = html(COMPLETE, 'spec', 'full');
   assert.ok(full.includes('id="context-layer--requirements"'), 'the one-page view lost the English id');
   assert.ok(full.includes('href="#context-layer--requirements"'), 'the same-page link was not namespaced with its id');
});

test('the fragment gate fails the build on the one fragment that names no heading, and on nothing else', () => {
   const result = spawnSync(process.execPath, [anchors, outDir], { encoding: 'utf8' });
   assert.equal(result.status, 1, result.stdout + result.stderr);
   assert.deepEqual(
      result.stderr.split('\n').filter((line) => line.startsWith('/')),
      [`/${OFF_ROSTER}/spec/versioning/: fragment #no-such-heading names no id on this page`],
   );
   // The fixture builds no English pages, so there is nothing to pair its own with.
   assert.match(result.stdout, /^id parity: no English specification pages in this build, nothing paired$/m);
});

test('a translated document a heading short of its English source fails the build, naming the document', () => {
   const mismatchOut = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-spec-i18n-mismatch-'));
   try {
      const build = spawnSync(process.execPath, [astro, 'build', '--root', mismatchDir, '--outDir', mismatchOut], {
         encoding: 'utf8',
      });
      assert.notEqual(build.status, 0, 'the fixture built although its document is a heading short');
      assert.match(
         build.stdout + build.stderr,
         /vi\/spec\/governance\.md: 3 headings \(h2-h4\) where spec\/governance\.md has 4/,
      );
   } finally {
      fs.rmSync(mismatchOut, { recursive: true, force: true });
   }
});

test('the one-page view invites an issue and offers no single file to edit', () => {
   const full = html(COMPLETE, 'spec', 'full');
   // Composed from ten files, so there is no one file a pull request would touch: the
   // locale's own route puts a link beside each document heading instead.
   assert.equal(matches(full, /href="[^"]*\/issues\/new[^"]*"/g).length, 1);
   assert.equal(matches(full, /href="[^"]*\/edit\/main[^"]*"/g).length, 0);
});

test('a translated document names the English page it follows and how to correct it', () => {
   const first = html(COMPLETE, 'spec');
   assert.equal(matches(first, /class="spec-translation"/g).length, 1);
   assert.ok(first.includes('href="/spec/"'), 'the banner does not link the normative English page');
   const issue = matches(first, /href="([^"]*\/issues\/new[^"]*)"/g);
   assert.equal(issue.length, 1);
   assert.ok(issue[0].includes(encodeURIComponent(`[${COMPLETE}] /${COMPLETE}/spec/: `)), issue[0]);
   assert.deepEqual(matches(first, /href="([^"]*\/edit\/main[^"]*)"/g), [
      `https://github.com/leji-org/leji/edit/main/packages/site/src/content/i18n/${COMPLETE}/spec/readme.md`,
   ]);
});

test('a locale the site does not ship links its own file, so the links come from the fixture', () => {
   assert.deepEqual(matches(html(OFF_ROSTER, 'spec', 'versioning'), /href="([^"]*\/edit\/main[^"]*)"/g), [
      `https://github.com/leji-org/leji/edit/main/packages/site/src/content/i18n/${OFF_ROSTER}/spec/versioning.md`,
   ]);
});

test('no translated page shows a reader the revision it follows', () => {
   const shown = SPEC_DOCS.map((_doc, index) => String(index).repeat(7));
   for (const page of [html(COMPLETE, 'spec'), html(COMPLETE, 'spec', 'full')]) {
      for (const sha of shown) assert.ok(!page.includes(sha), `a source revision is on the page: ${sha}`);
   }
});

test('every translated page carries the alternates for the languages it exists in', () => {
   const alternates = (source: string) => matches(source, /<link rel="alternate" hreflang="([^"]+)"/g);
   // Both locales have the first document, so both heads name both, plus English.
   assert.deepEqual(alternates(html(COMPLETE, 'spec')), ['en', PARTIAL, COMPLETE, 'x-default']);
   assert.deepEqual(alternates(html(PARTIAL, 'spec')), ['en', PARTIAL, COMPLETE, 'x-default']);
   // Only the complete locale and the one the site does not ship have this one.
   assert.deepEqual(alternates(html(COMPLETE, 'spec', 'versioning')), ['en', COMPLETE, OFF_ROSTER, 'x-default']);
});

test('the sitemap lists every emitted route and nothing else', () => {
   const sitemap = fs.readFileSync(path.join(outDir, 'sitemap-0.xml'), 'utf8');
   const listed = matches(sitemap, /<loc>([^<]+)<\/loc>/g).sort();
   const expected = [
      ...SPEC_DOCS.map((doc) => `https://leji.org/${COMPLETE}/spec/${doc.id === 'readme' ? '' : `${doc.id}/`}`),
      `https://leji.org/${COMPLETE}/spec/full/`,
      ...PARTIAL_DOCS.map((id) => `https://leji.org/${PARTIAL}/spec/${id === 'readme' ? '' : `${id}/`}`),
      `https://leji.org/${OFF_ROSTER}/spec/versioning/`,
   ].sort();
   assert.deepEqual(listed, expected);
});

test('no translated page claims to be the specification', () => {
   const claims: string[] = [];
   const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
         const abs = path.join(dir, entry.name);
         if (entry.isDirectory()) walk(abs);
         else if (entry.name.endsWith('.html') && fs.readFileSync(abs, 'utf8').includes('TechArticle')) {
            claims.push(path.relative(outDir, abs));
         }
      }
   };
   walk(outDir);
   assert.deepEqual(claims, [], `translated pages emitting TechArticle metadata: ${claims.join(', ')}`);
});
