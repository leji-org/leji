#!/usr/bin/env node
// The fragment gate. A same-page link whose fragment names no element on its page does
// nothing when followed, and nothing in the build notices. This reads every built page
// after `astro build` and fails the site build on two readings, each naming the route:
// a same-page link whose fragment names no id on its page, and a translated
// specification document page whose headings carry ids other than its English page's,
// position by position, which is what keeps a cited fragment naming the same section in
// every language.
//
// The build directory is the one optional argument, the site's own `dist` by default,
// so a test can run this over a build of its own.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fragmentFindings, headingIds } from '../packages/site/src/anchors.ts';
import { SPEC_DOCS, specPath } from '../packages/site/src/data/spec-docs.ts';

const args = process.argv.slice(2);
if (args.length > 1) {
   console.error('usage: node scripts/site-anchors.ts [<build directory>]');
   process.exit(2);
}
const shown = args[0] ?? 'packages/site/dist';
const DIST = args[0]
   ? path.resolve(args[0])
   : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'packages/site/dist');

/** Every built page, relative to the build and forward-slashed: `quickstart/index.html`. */
function builtPages(dir = DIST): string[] {
   return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return builtPages(full);
      return entry.name.endsWith('.html') ? [path.relative(DIST, full).split(path.sep).join('/')] : [];
   });
}

const pages = fs.existsSync(DIST) ? builtPages() : [];
if (pages.length === 0) {
   console.error(`site anchors: no built pages under ${shown}`);
   process.exit(1);
}
const read = (page: string) => fs.readFileSync(path.join(DIST, page), 'utf8');
const route = (page: string) => `/${page.replace(/(^|\/)index\.html$/, '$1')}`;
const findings: string[] = [];

// Every same-page fragment names an id on its page.
for (const page of pages) {
   for (const { fragment } of fragmentFindings(read(page), { route: route(page) })) {
      findings.push(`${route(page)}: fragment #${fragment} names no id on this page`);
   }
}
console.log(`site anchors: ${pages.length} built pages read, ${findings.length} fragment(s) naming no id`);

// Every translated document page carries its English page's heading ids, in order. The
// one-page views are not read: each demotes its documents' titles into headings whose
// ids are the locale's own words, by design.
const built = new Set(pages);
const english = built.has('spec/index.html');
const locales = fs
   .readdirSync(DIST, { withFileTypes: true })
   .filter(
      (entry) => entry.isDirectory() && entry.name !== 'spec' && fs.existsSync(path.join(DIST, entry.name, 'spec')),
   )
   .map((entry) => entry.name);
const before = findings.length;
let paired = 0;
for (const locale of english ? locales : []) {
   for (const { id } of SPEC_DOCS) {
      const page = `${locale}${specPath(id)}index.html`;
      if (!built.has(page)) continue;
      const counterpart = `${specPath(id).slice(1)}index.html`;
      if (!built.has(counterpart)) {
         findings.push(`${route(page)}: no English page ${route(counterpart)} to take heading ids from`);
         continue;
      }
      paired++;
      const mine = headingIds(read(page));
      const theirs = headingIds(read(counterpart));
      const at = Array.from({ length: Math.max(mine.length, theirs.length) }, (_, i) => i).find(
         (i) => mine[i] !== theirs[i],
      );
      if (at === undefined) continue;
      // An empty id is a heading that carries none; past the end there is no heading.
      const what = (ids: string[], named: string) =>
         ids[at] === undefined ? 'no heading' : ids[at] === '' ? 'no id' : `${named}"${ids[at]}"`;
      findings.push(
         `${route(page)}: heading ${at + 1} (h2-h4) has ${what(mine, 'id ')} where ${route(counterpart)} has ${what(theirs, '')}`,
      );
   }
}
console.log(
   english
      ? `id parity: ${paired} translated document page(s) paired with their English pages, ${findings.length - before} finding(s)`
      : 'id parity: no English specification pages in this build, nothing paired',
);

if (findings.length > 0) {
   for (const finding of findings) console.error(finding);
   console.error(
      `\n${findings.length} anchor finding(s); link a fragment to an id its page carries, and give a translated document the headings of its English source`,
   );
   process.exit(1);
}
