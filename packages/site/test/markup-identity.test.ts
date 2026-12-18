import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { elideStyles, styleRules } from './markup-identity.ts';

// The markup-identity check, run over pairs of builds made for it. The property: an
// English page is its markup, so two builds whose pages differ only in the inlined
// stylesheet pass with the stylesheet reported as rules, and any other difference fails
// naming the page.

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'markup-identity.ts');
const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function page(body: string, css = '.chip{color:#1a1a1a}', head = ''): string {
   return `<!DOCTYPE html><html lang="en"><head>${head}<style>${css}</style></head><body>${body}</body></html>`;
}

/** A page that links the build's shared stylesheet chunk, as the site's pages do. */
function linking(body: string, chunk: string): string {
   return page(body, undefined, `<link rel="stylesheet" href="/_astro/${chunk}">`);
}

/** A build: the root page, one more English page, the 404, and one translated page. */
function build(overrides: Record<string, string> = {}): string {
   const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-markup-identity-'));
   temps.push(root);
   const pages: Record<string, string> = {
      'index.html': page('<main><h1>Leji</h1></main>'),
      'quickstart/index.html': page('<main><p class="lede">Start here.</p></main>'),
      '404.html': page('<main><h1>Not found</h1></main>'),
      'vi/index.html': page('<main><h1>Leji</h1><p>Tiếng Việt</p></main>'),
      ...overrides,
   };
   for (const [rel, html] of Object.entries(pages)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), html);
   }
   return root;
}

function run(...args: string[]) {
   return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

test('every inlined style block is elided and nothing else is', () => {
   const html =
      '<head><style>a{color:red}</style><style data-x="1">\nb{margin:0}\n</style></head><body><p>x</p></body>';
   assert.equal(elideStyles(html), '<head></head><body><p>x</p></body>');
});

test('the inlined blocks read as rules, not bytes', () => {
   const html = [
      '<style>a{color:red}b { margin:0; padding:0 }/* a note */',
      '@media (prefers-color-scheme:dark){a{color:blue}}</style>',
      '<style>.mark{background:url(data:image/svg+xml;utf8,<svg/>)}.gap::before{content:"};{"}</style>',
   ].join('');
   assert.deepEqual(
      styleRules(html),
      new Set([
         'a { color:red }',
         'b { margin:0; padding:0 }',
         '@media (prefers-color-scheme:dark) { a { color:blue } }',
         '.mark { background:url(data:image/svg+xml;utf8,<svg/>) }',
         '.gap::before { content:"};{" }',
      ]),
   );
   // Whitespace is not a rule change.
   assert.deepEqual(styleRules('<style>a {\n  color: red;\n}</style>'), styleRules('<style>a{ color: red }</style>'));
});

test('pages that differ only in a style block pass, with the rule diff listed', () => {
   const css = '.chip{color:#1a1a1a}.thesis code{color:#f6f4ee}';
   const a = build();
   const b = build({
      'index.html': page('<main><h1>Leji</h1></main>', css),
      'quickstart/index.html': page('<main><p class="lede">Start here.</p></main>', css),
   });
   const result = run(a, b);
   assert.equal(result.status, 0, result.stderr);
   assert.match(result.stdout, /^\+ \.thesis code \{ color:#f6f4ee \} {2}\(2 page\(s\)\)$/m);
   assert.doesNotMatch(result.stdout, /^- /m);
   assert.match(result.stdout, /3 page\(s\) identical/);
});

test('one changed attribute fails and names the page', () => {
   const a = build();
   const b = build({ 'quickstart/index.html': page('<main><p class="lead">Start here.</p></main>') });
   const result = run(a, b);
   assert.equal(result.status, 1);
   assert.match(result.stderr, /^quickstart\/index\.html: markup differs/m);
   assert.doesNotMatch(result.stderr, /^index\.html:/m);
});

test('a page only one build has is a difference', () => {
   const a = build();
   const b = build({ 'federation/index.html': page('<main><h1>Federation</h1></main>') });
   const result = run(a, b);
   assert.equal(result.status, 1);
   assert.ok(result.stderr.includes(`federation/index.html: only in ${b}\n`), result.stderr);
});

test('translated pages are compared only under --all', () => {
   const a = build();
   const b = build({ 'vi/index.html': page('<main><h1>Leji</h1><p>Tiếng Việt.</p></main>') });
   assert.equal(run(a, b).status, 0);
   const all = run(a, b, '--all');
   assert.equal(all.status, 1);
   assert.match(all.stderr, /^vi\/index\.html: markup differs/m);
});

test('a build that cannot be read is a usage error, never a pass', () => {
   const a = build();
   assert.equal(run(a).status, 2);
   const missing = run(a, path.join(a, 'no-such-build'));
   assert.equal(missing.status, 2);
   assert.match(missing.stderr, /cannot read the build/);
   const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-markup-identity-'));
   temps.push(empty);
   assert.equal(run(a, empty).status, 2);
});

test('a linked stylesheet whose hash and content change passes, with the rule diff listed', () => {
   const a = build({
      '_astro/site.Bp0hkgqF.css': '.lede{color:#222}',
      'index.html': linking('<main><h1>Leji</h1></main>', 'site.Bp0hkgqF.css'),
      'quickstart/index.html': linking('<main><p class="lede">Start here.</p></main>', 'site.Bp0hkgqF.css'),
   });
   const b = build({
      '_astro/site.CTZ_5P-m.css': '.lede{color:#333}',
      'index.html': linking('<main><h1>Leji</h1></main>', 'site.CTZ_5P-m.css'),
      'quickstart/index.html': linking('<main><p class="lede">Start here.</p></main>', 'site.CTZ_5P-m.css'),
   });
   const result = run(a, b);
   assert.equal(result.status, 0, result.stderr);
   assert.match(result.stdout, /^- \.lede \{ color:#222 \} {2}\(2 page\(s\)\)$/m);
   assert.match(result.stdout, /^\+ \.lede \{ color:#333 \} {2}\(2 page\(s\)\)$/m);
});

test('a moved hash does not hide a changed attribute', () => {
   const a = build({
      '_astro/site.Bp0hkgqF.css': '.lede{color:#222}',
      'index.html': linking('<main><h1>Leji</h1></main>', 'site.Bp0hkgqF.css'),
      'quickstart/index.html': linking('<main><p class="lede">Start here.</p></main>', 'site.Bp0hkgqF.css'),
   });
   const b = build({
      '_astro/site.CTZ_5P-m.css': '.lede{color:#333}',
      'index.html': linking('<main><h1>Leji</h1></main>', 'site.CTZ_5P-m.css'),
      'quickstart/index.html': linking('<main><p class="lead">Start here.</p></main>', 'site.CTZ_5P-m.css'),
   });
   const result = run(a, b);
   assert.equal(result.status, 1);
   assert.match(result.stderr, /^quickstart\/index\.html: markup differs/m);
   assert.doesNotMatch(result.stderr, /^index\.html:/m);
});

test('a stylesheet a page links and its build lacks is a usage error', () => {
   const a = build();
   const b = build({ 'index.html': linking('<main><h1>Leji</h1></main>', 'site.Bp0hkgqF.css') });
   const result = run(a, b);
   assert.equal(result.status, 2);
   assert.match(result.stderr, /index\.html links \/_astro\/site\.Bp0hkgqF\.css, which the build does not have/);
});

test('the scoped-style attribute is disregarded only on the elements the allowance names', () => {
   const quickstart = (main: string, find = '<p class="spec-find">') =>
      page(`<div class="wrap"><main id="content" ${main}>${find}Start here.</p></main></div>`);
   const a = build({ 'quickstart/index.html': quickstart('class="prose"') });
   const moved = build({ 'quickstart/index.html': quickstart('class="prose" data-astro-cid-abc12345') });

   // The default contract: the attribute is an attribute difference like any other.
   const strict = run(a, moved);
   assert.equal(strict.status, 1);
   assert.match(strict.stderr, /^quickstart\/index\.html: markup differs/m);

   const allowed = run(a, moved, '--allow-scoped-attribute-on', 'main#content');
   assert.equal(allowed.status, 0, allowed.stderr);
   assert.match(
      allowed.stdout,
      /identical with inlined styles elided, the scoped-style attribute disregarded on main#content;/,
   );

   // A selector naming another element, or the attribute on an element no selector names.
   assert.equal(run(a, moved, '--allow-scoped-attribute-on', 'div.wrap').status, 1);
   const elsewhere = build({
      'quickstart/index.html': quickstart(
         'class="prose" data-astro-cid-abc12345',
         '<p class="spec-find" data-astro-cid-abc12345>',
      ),
   });
   const unnamed = run(a, elsewhere, '--allow-scoped-attribute-on', 'main#content');
   assert.equal(unnamed.status, 1);
   assert.match(unnamed.stderr, /^quickstart\/index\.html: markup differs/m);

   // Only the scoped attribute is disregarded: another attribute on a named element still fails.
   const reclassed = build({ 'quickstart/index.html': quickstart('class="prose-x" data-astro-cid-abc12345') });
   assert.equal(run(a, reclassed, '--allow-scoped-attribute-on', 'main#content').status, 1);

   // The flag names at least one selector, each a compound with no combinator.
   assert.equal(run(a, moved, '--allow-scoped-attribute-on').status, 2);
   assert.equal(run(a, moved, '--allow-scoped-attribute-on', 'div > main').status, 2);
});

test('the stylesheet links compare as a set only under the link-order allowance', () => {
   const links = (...chunks: string[]) => chunks.map((c) => `<link rel="stylesheet" href="/_astro/${c}">`).join('');
   const sheets = {
      '_astro/site.Bp0hkgqF.css': '.lede{color:#222}',
      '_astro/footer.CTZ_5P-m.css': '.foot{margin:0}',
      '_astro/vi.D4x9_kQz.css': '.vi{margin:0}',
   };
   const quickstart = (head: string, main = 'class="prose"') => ({
      ...sheets,
      'quickstart/index.html': page(`<main id="content" ${main}><p>Start here.</p></main>`, undefined, head),
   });
   const a = build(quickstart(links('site.Bp0hkgqF.css', 'footer.CTZ_5P-m.css')));
   const swapped = build(quickstart(links('footer.CTZ_5P-m.css', 'site.Bp0hkgqF.css')));

   // The default contract: the order is part of the page.
   const strict = run(a, swapped);
   assert.equal(strict.status, 1);
   assert.match(strict.stderr, /^quickstart\/index\.html: markup differs/m);

   const allowed = run(a, swapped, '--allow-link-order');
   assert.equal(allowed.status, 0, allowed.stderr);
   assert.match(allowed.stdout, /identical with inlined styles elided, the stylesheet links compared as a set;/);

   // A link dropped or added is still a difference.
   const dropped = build(quickstart(links('footer.CTZ_5P-m.css')));
   const droppedRun = run(a, dropped, '--allow-link-order');
   assert.equal(droppedRun.status, 1);
   assert.match(droppedRun.stderr, /^quickstart\/index\.html: markup differs/m);
   const added = build(quickstart(links('footer.CTZ_5P-m.css', 'vi.D4x9_kQz.css', 'site.Bp0hkgqF.css')));
   assert.equal(run(a, added, '--allow-link-order').status, 1);

   // The two allowances compose, and each still holds the other's difference.
   const both = build(
      quickstart(links('footer.CTZ_5P-m.css', 'site.Bp0hkgqF.css'), 'class="prose" data-astro-cid-abc12345'),
   );
   const composed = run(a, both, '--allow-scoped-attribute-on', 'main#content', '--allow-link-order');
   assert.equal(composed.status, 0, composed.stderr);
   assert.match(
      composed.stdout,
      /identical with inlined styles elided, the stylesheet links compared as a set, the scoped-style attribute disregarded on main#content;/,
   );
   assert.equal(run(a, both, '--allow-link-order').status, 1);
   assert.equal(run(a, both, '--allow-scoped-attribute-on', 'main#content').status, 1);
});
