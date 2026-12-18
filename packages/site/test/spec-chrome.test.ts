import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The specification is served by the English route and one route per locale, and each
// locale route composes its own chrome rather than sharing the English page's. Chrome
// added to one of them can be missing from another without any build failing, so this
// reads every route's source for the chrome they all carry.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pagesDir = path.resolve(testDir, '..', 'src', 'pages');

/** Every specification route, by the path prefix its pages are served under. */
const ROUTES = ['', 'es/', 'ja/', 'pt-br/', 'vi/', 'zh-hans/'].map((prefix) => ({
   prefix,
   file: `${prefix}spec/[...slug].astro`,
}));

/** The body of the `spec-find` paragraph rendered on the overview (the readme) only. */
const OVERVIEW_POINTER = /doc(?:\.id)? === 'readme'[^(]*\(\s*<p class="spec-find">([\s\S]*?)<\/p>/;

for (const { prefix, file } of ROUTES) {
   test(`${file} points the overview's reader at the one-page view to search`, () => {
      const source = fs.readFileSync(path.join(pagesDir, file), 'utf8');
      const pointer = OVERVIEW_POINTER.exec(source)?.[1] ?? '';
      // The link is the locale's one-page path, written out or built by the route helper.
      const onePage = new RegExp(`href=(?:"/${prefix}spec/full/"|\\{specI18nPath\\(\\w+, (?:FULL_SLUG|'full')\\)\\})`);
      assert.match(pointer, onePage, `no spec-find paragraph on the overview links /${prefix}spec/full/`);
   });
}

/** The in-page contents: an h2 entry per section, built from the rendered headings. */
const CONTENTS_FROM_HEADINGS =
   /for \(const (\w+) of (?:rendered\?\.)?headings(?: \?\? \[\])?\) \{\s*if \(\1\.depth === 2\) contents\.push\(/;
/** The threshold every route shares: the list shows from three sections up. */
const SHARED_THRESHOLD = /const showContents = contents\.length >= 3;/;
/** The contents box itself, rendered only past the threshold. */
const CONTENTS_NAV = /showContents && \(\s*<nav class="doc-toc" aria-label="[^"]+">/;

for (const { file } of ROUTES) {
   test(`${file} renders the in-page contents from three sections up`, () => {
      const source = fs.readFileSync(path.join(pagesDir, file), 'utf8');
      assert.match(source, CONTENTS_FROM_HEADINGS, 'the contents are not built from the rendered headings');
      assert.match(source, SHARED_THRESHOLD, 'the contents do not use the shared three-section threshold');
      assert.match(source, CONTENTS_NAV, 'no nav.doc-toc rendered behind showContents');
   });
}
