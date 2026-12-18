import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { blobSha } from '../../../scripts/site-i18n-drift.ts';
import { adopters } from '../src/data/adopters.ts';

// The adopters list is the one part of the site that contributors write to directly: a
// row is a name and a repository URL, merged by pull request and rendered as a link on
// every language's page. So the row's shape is the contract, and this file holds it:
// nothing but the two strings, an https destination, one repository once. A row that
// breaks it fails here, in the pull request that adds it, rather than on the page.
//
// These checks read sources only and need no build; the built pages are checked by the
// end-to-end suite, which reads the accessible tree.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(testDir, '..', 'src');
const dataDir = path.join(srcDir, 'data', 'i18n');
const pagesDir = path.join(srcDir, 'pages');

const SEED = { name: 'leji-org/leji', repository: 'https://github.com/leji-org/leji' };
const EDIT_URL = 'https://github.com/leji-org/leji/edit/main/packages/site/src/data/adopters.ts';

test('every row is a name and an https repository URL, and nothing else', () => {
   assert.ok(adopters.length > 0, 'the adopters list is empty');
   for (const row of adopters) {
      const label = JSON.stringify(row);
      assert.deepEqual(Object.keys(row).sort(), ['name', 'repository'], `${label} carries other keys`);
      for (const key of ['name', 'repository'] as const) {
         assert.equal(typeof row[key], 'string', `${label} ${key} is not a string`);
         assert.ok(row[key].trim().length > 0, `${label} ${key} is empty`);
      }
      // A relative, javascript: or data: destination would not parse as an https URL.
      assert.equal(new URL(row.repository).protocol, 'https:', `${label} repository is not an https URL`);
   }
});

test('no repository is listed twice, and the list starts from this repository', () => {
   const repositories = adopters.map((row) => row.repository);
   const twice = repositories.filter((url, index) => repositories.indexOf(url) !== index);
   assert.deepEqual(twice, [], `listed more than once: ${twice.join(', ')}`);
   assert.ok(
      adopters.some((row) => row.name === SEED.name && row.repository === SEED.repository),
      'the leji-org/leji row is missing',
   );
});

/** The English navigation labels are read from source: the module reaches the
 *  specification documents through a specifier only the site build resolves. */
function englishNavAdopters(): string | undefined {
   const source = fs.readFileSync(path.join(srcDir, 'data', 'nav-labels.ts'), 'utf8');
   return /^\s*adopters: '([^']*)',/m.exec(source)?.[1];
}

test('the sidebar label is declared in English and carried by every locale', () => {
   assert.ok(englishNavAdopters(), 'packages/site/src/data/nav-labels.ts declares no adopters label');
   const files = fs.readdirSync(dataDir).filter((name) => name.endsWith('.json') && !name.endsWith('.reference.json'));
   assert.ok(files.length > 0, 'no locale strings at all: the scan is broken, not the source');
   for (const name of files) {
      const strings = JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'));
      const label = strings.nav?.adopters;
      assert.equal(typeof label, 'string', `${name} has no nav.adopters`);
      assert.ok(label.trim().length > 0, `${name} nav.adopters is empty`);
   }
   // English is the page of record and lives in the module, so the reference file stays
   // documentation of the other groups and gains no navigation group to keep in step.
   const reference = JSON.parse(fs.readFileSync(path.join(dataDir, 'en.reference.json'), 'utf8'));
   assert.equal(reference.nav, undefined, 'en.reference.json carries a nav group');
});

// The page files that render the list: the English page and its five translations, each
// rendering the same module, so no language lists a repository another one does not.
const ENGLISH_PAGE = path.join(pagesDir, 'adopters.astro');
const TRANSLATED = ['es', 'ja', 'pt-br', 'vi', 'zh-hans'];
const PAGES = [
   { locale: 'en', file: ENGLISH_PAGE },
   ...TRANSLATED.map((locale) => ({ locale, file: path.join(pagesDir, locale, 'adopters.astro') })),
];

test('every adopters page renders the module and links the file to edit', () => {
   for (const { locale, file } of PAGES) {
      assert.ok(fs.existsSync(file), `${locale} has no adopters page`);
      const source = fs.readFileSync(file, 'utf8');
      assert.match(source, /from '(\.\.\/)+data\/adopters'/, `${locale} adopters page does not import the module`);
      assert.ok(source.includes(EDIT_URL), `${locale} adopters page does not link the file to edit`);
   }
});

test('every translated adopters page declares its language, carries the note and follows the English page', () => {
   // The drift gate reads the same pin; checking it here names the page that went stale
   // in a run that needs no build.
   const english = blobSha(fs.readFileSync(ENGLISH_PAGE));
   for (const locale of TRANSLATED) {
      const source = fs.readFileSync(path.join(pagesDir, locale, 'adopters.astro'), 'utf8');
      assert.match(source, new RegExp(`<Doc\\s[^>]*\\blang="${locale}"`), `${locale} adopters page passes no lang`);
      assert.match(
         source,
         /<TranslationNote\b[^>]*\bhref="\/adopters\/"[^>]*\/>/,
         `${locale} adopters page carries no translation note for /adopters/`,
      );
      const pin = /^const source = '([0-9a-f]{40})';$/m.exec(source);
      assert.ok(pin, `${locale} adopters page records no source revision`);
      assert.equal(pin[1], english, `${locale} adopters page follows another revision of the English page`);
   }
});

test('the English adopters page adds no style block', () => {
   // The prose rules already set lists and links; a block of its own would add rules
   // the stylesheet comparison and the dark-scheme contrast checks would have to follow.
   const source = fs.readFileSync(ENGLISH_PAGE, 'utf8');
   assert.ok(!/<style[\s>]/.test(source), 'the English adopters page carries a <style> block');
});

test('llms.txt lists the adopters page', () => {
   const llms = fs.readFileSync(path.resolve(testDir, '..', 'public', 'llms.txt'), 'utf8');
   assert.ok(llms.includes('(https://leji.org/adopters/)'), 'llms.txt has no line for https://leji.org/adopters/');
});
