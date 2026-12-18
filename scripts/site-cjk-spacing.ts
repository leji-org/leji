#!/usr/bin/env node
// The CJK spacing gate. The Chinese and Japanese pages set one space between CJK text and
// a Latin term, no space after a full-width mark, and no emphasis marker left showing as
// `**`. Their text comes from templates, strings values, expressions and Markdown, so
// this reads every built page of the two locales after `astro build` and fails the site
// build on any place that breaks the convention, naming the route and the text around it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cjkSpacingFindings } from '../packages/site/src/cjk-spacing.ts';
import { FULL_WIDTH_PUNCTUATION } from '../packages/site/src/sentence-gap.ts';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'packages/site/dist');

/** Every built page, relative to the build and forward-slashed: `ja/quickstart/index.html`. */
function builtPages(dir: string): string[] {
   return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return builtPages(full);
      return entry.name.endsWith('.html') ? [path.relative(DIST, full).split(path.sep).join('/')] : [];
   });
}

const pages = [...FULL_WIDTH_PUNCTUATION].flatMap((locale) => {
   const dir = path.join(DIST, locale);
   return fs.existsSync(dir) ? builtPages(dir) : [];
});
if (pages.length === 0) {
   console.error('site cjk spacing: no built ja or zh-hans pages under packages/site/dist');
   process.exit(1);
}
const found = pages.flatMap((page) =>
   cjkSpacingFindings(fs.readFileSync(path.join(DIST, page), 'utf8'), {
      route: `/${page.replace(/(^|\/)index\.html$/, '$1')}`,
   }),
);
if (found.length > 0) {
   for (const { route, rule, context } of found) console.error(`${route}: ${rule}: ...${context}...`);
   console.error(
      `\n${found.length} place(s) where ja or zh-hans text breaks the spacing convention; in the page source, strings value or Markdown that writes the text, put one space between CJK text and a Latin term, remove the space after a full-width mark, and place an emphasis marker where it renders`,
   );
   process.exit(1);
}
console.log(`site cjk spacing: ${pages.length} built ja and zh-hans pages, spacing convention held`);
