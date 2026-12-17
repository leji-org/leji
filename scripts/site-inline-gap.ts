#!/usr/bin/env node
// The inline-code spacing gate. The site build compresses its markup, so text and a
// following `<code>` separated only by a line break in the source render with nothing
// between them. This reads every built page after `astro build` and fails the site
// build on any place where text abuts inline code, naming the route and the text around
// it. Chinese and Japanese pages are skipped: they set no space between words.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inlineGapFindings } from '../packages/site/src/inline-gap.ts';
import { FULL_WIDTH_PUNCTUATION } from '../packages/site/src/sentence-gap.ts';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'packages/site/dist');

/** Every built page, relative to the build and forward-slashed: `quickstart/index.html`. */
function builtPages(dir = DIST): string[] {
   return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return builtPages(full);
      return entry.name.endsWith('.html') ? [path.relative(DIST, full).split(path.sep).join('/')] : [];
   });
}

const pages = builtPages().filter((page) => !FULL_WIDTH_PUNCTUATION.has(page.split('/')[0]));
if (pages.length === 0) {
   console.error('site inline gap: no built pages under packages/site/dist');
   process.exit(1);
}
const found = pages.flatMap((page) =>
   inlineGapFindings(fs.readFileSync(path.join(DIST, page), 'utf8'), {
      route: `/${page.replace(/(^|\/)index\.html$/, '$1')}`,
   }),
);
if (found.length > 0) {
   for (const { route, what, context } of found) console.error(`${route}: ${what}: ...${context}...`);
   console.error(
      `\n${found.length} place(s) where text runs into inline code; put a space in the page source between the text and the <code> element`,
   );
   process.exit(1);
}
console.log(`site inline gap: ${pages.length} built pages, no text running into inline code`);
