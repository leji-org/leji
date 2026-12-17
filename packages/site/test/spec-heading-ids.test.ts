import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSatteriMarkdownProcessor } from '@astrojs/markdown-satteri';
import { satteriHeadingAnchors } from '../src/satteri-heading-anchors.ts';
import { headingIds } from '../src/anchors.ts';
import { SPEC_DOCS } from '../src/data/spec-docs.ts';
import { headingOutline, idsByPosition } from '../src/spec-heading-ids.ts';

// A translated specification document takes its English document's heading ids by
// position. Position is read from the markdown on both sides by one reader, so these
// pin the reader, the rule's two refusals, and that the ids the reader derives from
// the English markdown are the ids the site's heading anchors render for it.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const english = (doc: string) =>
   fs.readFileSync(path.join(repoRoot, 'spec', `${doc === 'readme' ? 'README' : doc}.md`), 'utf8');

const outline = (markdown: string) => headingOutline(markdown).map(({ depth, text, id }) => `h${depth} ${text} #${id}`);

test('the reader takes the h2-h4 headings in order, with the ids the anchors mint', () => {
   const markdown = [
      '# Title',
      '## Requirements',
      '### A nested heading',
      '#### Deeper ##',
      '##### Too deep',
      '## Requirements',
      '#not a heading',
   ].join('\n');
   assert.deepEqual(outline(markdown), [
      'h2 Requirements #requirements',
      'h3 A nested heading #a-nested-heading',
      'h4 Deeper #deeper',
      'h2 Requirements #requirements-1',
   ]);
});

test('the reader strips inline markup to the text a reader sees', () => {
   assert.deepEqual(outline('## Level 1: `core`\n### A worked `leji-mounts` block\n## *Emphasis* and [a link](x.md)'), [
      'h2 Level 1: core #level-1-core',
      'h3 A worked leji-mounts block #a-worked-leji-mounts-block',
      'h2 Emphasis and a link #emphasis-and-a-link',
   ]);
});

test('the reader skips frontmatter and fenced code, a longer fence holding a shorter one', () => {
   const markdown = [
      '---',
      'source: aaaa',
      '## not a heading in frontmatter',
      '---',
      '## Before',
      '````markdown',
      '## Inside the outer fence',
      '```leji-index',
      '## Inside the inner fence',
      '```',
      '## Still inside the outer fence',
      '````',
      '~~~',
      '## Inside a tilde fence',
      '~~~',
      '## After',
   ].join('\n');
   assert.deepEqual(outline(markdown), ['h2 Before #before', 'h2 After #after']);
});

const heading = (depth: number, text: string) => ({ depth, text, id: text.toLowerCase().replace(/ /g, '-') });
const GOVERNANCE = [
   heading(2, 'The circle'),
   heading(2, 'Requirements'),
   heading(2, 'Access boundary'),
   heading(2, 'Maintenance'),
];

test('outlines that agree in count and level take the English ids in order', () => {
   const translated = GOVERNANCE.map((h, i) => heading(h.depth, `Tiêu đề ${i}`));
   assert.deepEqual(idsByPosition('governance', 'vi', GOVERNANCE, translated), [
      'the-circle',
      'requirements',
      'access-boundary',
      'maintenance',
   ]);
});

test('a translation with another number of headings is refused, naming both files and both counts', () => {
   assert.throws(
      () => idsByPosition('governance', 'vi', GOVERNANCE, GOVERNANCE.slice(0, 3)),
      new Error(
         'packages/site/src/content/i18n/vi/spec/governance.md: 3 headings (h2-h4) where spec/governance.md has 4',
      ),
   );
   // The overview's English source is the specification's README.
   assert.throws(
      () => idsByPosition('readme', 'ja', GOVERNANCE, [...GOVERNANCE, heading(3, 'Extra')]),
      new Error('packages/site/src/content/i18n/ja/spec/readme.md: 5 headings (h2-h4) where spec/README.md has 4'),
   );
});

test('a translation whose heading sits at another level is refused, naming the position and the English heading', () => {
   const translated = [GOVERNANCE[0], GOVERNANCE[1], heading(3, 'Ranh giới truy cập'), GOVERNANCE[3]];
   assert.throws(
      () => idsByPosition('governance', 'vi', GOVERNANCE, translated),
      new Error(
         'packages/site/src/content/i18n/vi/spec/governance.md: heading 3 is h3 where spec/governance.md has h2 ("Access boundary")',
      ),
   );
});

test('the ids derived from each English document are the ids the site renders for it', async () => {
   const processor = await createSatteriMarkdownProcessor({
      hastPlugins: [satteriHeadingAnchors],
      features: { gfm: true, smartPunctuation: true },
   });
   for (const { id } of SPEC_DOCS) {
      const markdown = english(id);
      const derived = headingOutline(markdown).map((h) => h.id);
      assert.ok(derived.length > 0, `${id}: no headings read`);
      assert.deepEqual(derived, headingIds((await processor.render(markdown)).code), id);
   }
});
