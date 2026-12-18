import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadManifest, validateLayer, writeIndex } from '../dist/index.js';
import { parseFrontmatter } from '../dist/lib/frontmatter.js';
import { scanCategories } from '../dist/lib/layer.js';
import { copyTree } from './helpers/copytree.ts';

// `document-frontmatter`: a governed document whose frontmatter block the reader refuses
// is an error at the document, with the reader's own message. A file another
// frontmatter rule already reads (a bound profile, a decision record) keeps that rule's
// one finding. Each case edits a temp copy of the minimal layer, whose domain and
// decisions indexes each hold one directory entry.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const CASE = 'docs/domain/case.md';
const DOMAIN_INDEX = 'docs/context/domain.md';
const DECISIONS_INDEX = 'docs/context/decisions.md';
const UNTERMINATED = 'unterminated frontmatter block';
const NOT_A_MAPPING = 'frontmatter is not a YAML mapping';

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function minimalLayer(): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-document-frontmatter-'));
   temps.push(dir);
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   return dir;
}

function writeFile(dir: string, rel: string, text: string): void {
   const at = path.join(dir, rel);
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.writeFileSync(at, text);
}

/** Add `entry` as the last entry of the index file at `indexRel`. */
function addEntry(dir: string, indexRel: string, entry: string): void {
   const at = path.join(dir, indexRel);
   const text = fs.readFileSync(at, 'utf8');
   const edited = text.replace(/\n```\n$/, `\n- path: ${entry}\n\`\`\`\n`);
   assert.notEqual(edited, text, `the index block of ${indexRel} ends the file`);
   fs.writeFileSync(at, edited);
}

function setManifest(dir: string, edit: (m: Record<string, unknown>) => void): void {
   const p = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(p, 'utf8'));
   edit(m);
   fs.writeFileSync(p, JSON.stringify(m, null, 2) + '\n');
}

type Findings = ReturnType<typeof validateLayer>['findings'];

/** Each finding at `rel` as its rule, severity and message. */
const atPath = (findings: Findings, rel: string): [string, string, string][] =>
   findings.filter((f) => f.path === rel).map((f) => [f.rule, f.severity, f.message]);

/** A block followed by a heading and a line of prose. */
const doc = (lines: string[]): string => ['---', ...lines, '---', '', '# Case', '', 'Text.', ''].join('\n');

/** A flow sequence of `count` copies of `item`. */
const copies = (count: number, item: string): string => `[${Array<string>(count).fill(item).join(', ')}]`;

const OPEN = ['---', 'id: case', 'summary: An open block.', '', '# Case', '', 'Text.', ''].join('\n');

/** Each shape counted as not parsing, and its message; null where the message is the
 * YAML library's own, which differs by SDK as it does on a profile. */
const REFUSED: [string, string, string | null][] = [
   ['an opening fence with no closing one', OPEN, UNTERMINATED],
   ['an opening fence with no closing one, CRLF', OPEN.replace(/\n/g, '\r\n'), UNTERMINATED],
   ['a horizontal rule, a heading and prose, and no second rule', '---\n# Case\n\nProse.\n', UNTERMINATED],
   ['a block holding plain words', doc(['just some words']), NOT_A_MAPPING],
   ['a block holding a sequence', doc(['- one', '- two']), NOT_A_MAPPING],
   ['a block with nothing between the fences', doc([]), NOT_A_MAPPING],
   ['a block holding a comment only', doc(['# a comment']), NOT_A_MAPPING],
   ['a horizontal rule, a line of prose, a second rule', '---\nA line of prose.\n---\n\nText.\n', NOT_A_MAPPING],
   ['a horizontal rule, a heading, a second rule', '---\n# Case\n---\n\nText.\n', NOT_A_MAPPING],
   ['an unclosed flow sequence', doc(['id: case', 'summary: [unclosed']), null],
   ['a list item indented by a tab', doc(['id: case', 'owners:', '\t- Jo']), null],
   ['a colon in an unquoted title', doc(['id: case', 'title: Notes: part two']), null],
   ['an unclosed quote', doc(['id: case', 'summary: "unclosed']), null],
   ['a key given twice', doc(['id: case', 'id: again']), 'invalid YAML: duplicate key: id'],
   [
      'a character YAML does not allow',
      doc(['id: case', 'summary: a\u0001b']),
      'invalid YAML: the frontmatter holds U+0001, a character YAML does not allow',
   ],
   ['a sequence used as a key', doc(['[a, b]: c']), 'invalid YAML: a sequence or a mapping is used as a mapping key'],
   [
      'a mapping used as a key',
      doc(['? {a: b}', ': c']),
      'invalid YAML: a sequence or a mapping is used as a mapping key',
   ],
   [
      'an alias to a node containing it',
      doc(['kind: &a [*a]']),
      'invalid YAML: an alias refers to a node that contains it',
   ],
   [
      'a block nested 101 levels',
      doc([`kind: ${'['.repeat(100)}x${']'.repeat(100)}`]),
      'invalid YAML: the frontmatter nests more than 100 levels',
   ],
   [
      'aliases that bring in 1,000,001 values',
      doc(['a0: &a0 x', `a: &a ${copies(9999, 'x')}`, `b: [${Array<string>(100).fill('*a').join(', ')}, *a0]`]),
      'invalid YAML: the aliases bring in more than 1000000 values',
   ],
];

test('a governed document whose frontmatter block does not parse is a document-frontmatter error', async (t) => {
   for (const [label, text, expected] of REFUSED) {
      await t.test(label, () => {
         const dir = minimalLayer();
         writeFile(dir, CASE, text);
         let message = expected;
         if (message === null) {
            message = parseFrontmatter(text).error ?? '';
            assert.ok(message.startsWith('invalid YAML: '), message);
         }
         assert.deepEqual(atPath(validateLayer(dir).findings, CASE), [['document-frontmatter', 'error', message]]);
      });
   }
});

/** Shapes the reader reads, or sees no block in. */
const READ: [string, string][] = [
   ['a block that parses', doc(['id: case', 'summary: A parsed block.'])],
   ['a block that parses, CRLF', doc(['id: case', 'summary: A parsed block.']).replace(/\n/g, '\r\n')],
   ['no block', '# Case\n\nText.\n'],
   ['an opening fence followed by a space', '--- \nid: case\n---\n\n# Case\n'],
   ['a byte order mark before the fence', '\uFEFF---\nid: case\n---\n\n# Case\n'],
   ['a blank first line', '\n---\nid: case\n---\n\n# Case\n'],
];

test('a governed document whose frontmatter parses, or that has none, is reported as before', async (t) => {
   const untouched = validateLayer(minimalLayer()).findings;
   for (const [label, text] of READ) {
      await t.test(label, () => {
         const dir = minimalLayer();
         writeFile(dir, CASE, text);
         const findings = validateLayer(dir).findings;
         assert.deepEqual(atPath(findings, CASE), []);
         assert.deepEqual(
            findings.filter((f) => f.rule === 'document-frontmatter'),
            [],
         );
         assert.deepEqual(findings, untouched);
      });
   }
});

/** A file with an `id`, a second key and no closing fence. */
const open = (id: string): string => `---\nid: ${id}\nname: ${id}\n\n# ${id}\n`;

/** Each setup, and what each path it names gets: the rules of its findings. */
const ONE_FINDING: [string, (dir: string) => void, Record<string, string[]>][] = [
   [
      '(i) a decision record the decisions directory entry selects',
      (dir) => writeFile(dir, 'docs/decisions/0002-broken.md', open('0002-broken')),
      { 'docs/decisions/0002-broken.md': ['decision-frontmatter'] },
   ],
   [
      '(ii) a file in the records directory that the domain category wins',
      (dir) => {
         writeFile(dir, 'docs/decisions/0002-broken.md', open('0002-broken'));
         addEntry(dir, DOMAIN_INDEX, 'docs/decisions/0002-broken.md');
      },
      { 'docs/decisions/0002-broken.md': ['decision-frontmatter'] },
   ],
   [
      '(iii) a README the decisions index names by a file entry',
      (dir) => {
         writeFile(dir, 'docs/decisions/README.md', open('decisions-readme'));
         addEntry(dir, DECISIONS_INDEX, 'docs/decisions/README.md');
      },
      { 'docs/decisions/README.md': ['document-frontmatter'] },
   ],
   [
      '(iv) a bound profile in a governed directory',
      (dir) => {
         writeFile(dir, 'docs/domain/reviewer.md', open('reviewer'));
         setManifest(dir, (m) => {
            m.agents = { reviewer: 'docs/domain/reviewer.md' };
         });
      },
      { 'docs/domain/reviewer.md': ['profile-frontmatter'] },
   ],
   [
      '(v) a bound profile in a governed directory, bound under another spelling',
      (dir) => {
         writeFile(dir, 'docs/domain/reviewer.md', open('reviewer'));
         setManifest(dir, (m) => {
            m.agents = { reviewer: 'docs/./domain/reviewer.md' };
         });
      },
      { 'docs/./domain/reviewer.md': ['profile-frontmatter'], 'docs/domain/reviewer.md': [] },
   ],
   [
      '(vi) a document an index names under two spellings, reported at the one that sorts first',
      (dir) => {
         writeFile(dir, CASE, open('case'));
         addEntry(dir, DOMAIN_INDEX, 'docs/./domain/case.md');
      },
      { 'docs/./domain/case.md': ['document-frontmatter'], [CASE]: [] },
   ],
];

test("a file the profile set or the decision-record scan reads keeps its own rule's finding, and a README gets document-frontmatter", async (t) => {
   for (const [label, setup, expected] of ONE_FINDING) {
      await t.test(label, () => {
         const dir = minimalLayer();
         setup(dir);
         const findings = validateLayer(dir).findings;
         for (const [rel, rules] of Object.entries(expected)) {
            assert.deepEqual(
               atPath(findings, rel).map(([rule]) => rule),
               rules,
               rel,
            );
         }
         assert.deepEqual(
            findings.filter((f) => f.rule === 'document-frontmatter' && !(f.path! in expected)),
            [],
         );
      });
   }
});

test("the scan carries the reader's error and the index is written as before", async (t) => {
   const dir = minimalLayer();
   writeFile(dir, 'docs/domain/open.md', open('declared-open'));
   writeFile(dir, 'docs/domain/parsed.md', doc(['id: parsed', 'summary: A parsed block.']));
   writeFile(dir, 'docs/domain/plain.md', '# Plain\n\nText.\n');
   const { manifest } = loadManifest(dir);

   await t.test("the scan's document carries the reader's error, and the scan reports nothing more", () => {
      const scan = scanCategories(dir, manifest!);
      const carried = Object.fromEntries(
         scan.docs
            .filter((d) => d.relPath.startsWith('docs/domain/') && d.relPath !== 'docs/domain/overview.md')
            .map((d) => [d.relPath, d.frontmatterError]),
      );
      assert.deepEqual(carried, {
         'docs/domain/open.md': UNTERMINATED,
         'docs/domain/parsed.md': undefined,
         'docs/domain/plain.md': undefined,
      });
      assert.deepEqual(scan.findings, []);
   });

   await t.test('the index is written, and the document keeps its file name as its id', () => {
      const result = writeIndex(dir, manifest!);
      assert.deepEqual(
         result.findings.filter((f) => f.severity === 'error'),
         [],
      );
      const entry = result.index?.entries.find((e) => e.path === 'docs/domain/open.md');
      assert.equal(entry?.id, 'open');
      assert.ok(fs.existsSync(path.join(dir, 'docs', 'context-index.json')));
   });
});
