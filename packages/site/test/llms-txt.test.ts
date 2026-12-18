import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SPEC_DOCS, specPath } from '../src/data/spec-docs.ts';
import { schemaInventory } from '../src/schema-i18n.ts';

// `public/llms.txt` is a hand-written file, so a new page reaches it only if someone
// remembers. This check is the reminder: every English page the site routes is read off
// disk, and each URL must appear in the file, so adding a page without its line fails
// here rather than leaving agents a catalog with a gap.
//
// The pages are the static `.astro` files at the top of `src/pages/` (the locale copies
// live in directories and are not listed), less `404.astro` and `index.astro`, since the
// file is itself the root's agent face; then the schema index, the one-page spec view,
// and one page per spec document. The per-schema pages are represented by the schemas'
// own `$id` URLs.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pagesDir = path.resolve(testDir, '..', 'src', 'pages');
const schemasDir = path.resolve(testDir, '..', '..', '..', 'schemas');
const llms = fs.readFileSync(path.resolve(testDir, '..', 'public', 'llms.txt'), 'utf8');

const SITE = 'https://leji.org';
const NOT_LISTED = new Set(['404.astro', 'index.astro']);

/** Whether the URL appears in the file whole, not as the start of a longer one (`/spec/` in `/spec/full/`). */
const listed = (url: string) =>
   llms
      .split(url)
      .slice(1)
      .some((after) => !/^[\w./%~-]/.test(after));

test('llms.txt lists every English page the site routes', () => {
   const pages = fs
      .readdirSync(pagesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.astro') && !NOT_LISTED.has(entry.name))
      .map((entry) => `/${entry.name.slice(0, -'.astro'.length)}/`);
   assert.ok(pages.length > 0, 'no pages found: the scan is broken, not the file');
   const routes = [...pages, '/schemas/', '/spec/full/', ...SPEC_DOCS.map((doc) => specPath(doc.id))];
   const missing = routes.map((route) => `${SITE}${route}`).filter((url) => !listed(url));
   assert.deepEqual(missing, [], `llms.txt has no line for: ${missing.join(', ')}`);
});

test('llms.txt lists every published schema at its $id', () => {
   const names = schemaInventory(fs.readdirSync(schemasDir));
   assert.ok(names.length > 0, 'no schemas found: the scan is broken, not the file');
   const missing = names
      .map((name) => JSON.parse(fs.readFileSync(path.join(schemasDir, `${name}.schema.json`), 'utf8')).$id as string)
      .filter((id) => !listed(id));
   assert.deepEqual(missing, [], `llms.txt has no line for: ${missing.join(', ')}`);
});
