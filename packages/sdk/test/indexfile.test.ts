import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseIndexFile } from '../dist/lib/indexfile.js';

// Direct unit coverage for the `leji-index` block parser. The shared fixtures
// exercise it end-to-end; these tests pin the small-format edge cases (multiple
// blocks, comments, trailing-comment stripping, directory-vs-file entries, and
// the rejection paths) that the Go and Python ports must replicate identically.

test('parser: multiple blocks in one file concatenate in document order', () => {
   const text = [
      '# System context',
      '',
      'Prose before the first block is ignored.',
      '',
      '```leji-index',
      '- path: docs/a.md',
      '- path: docs/b.md',
      '```',
      '',
      '## More, with its own block',
      '',
      '```leji-index',
      '- path: docs/c.md',
      '```',
      '',
   ].join('\n');
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(errors, []);
   assert.deepEqual(
      entries.map((e) => e.path),
      ['docs/a.md', 'docs/b.md', 'docs/c.md'],
   );
});

test('parser: blank lines and full-line # comments inside a block are ignored', () => {
   const text = [
      '```leji-index',
      '# a heading comment for humans',
      '',
      '- path: docs/a.md',
      '   # an indented comment',
      '- path: docs/sub/',
      '```',
   ].join('\n');
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(errors, []);
   assert.deepEqual(
      entries.map((e) => e.path),
      ['docs/a.md', 'docs/sub/'],
   );
});

test('parser: a trailing whitespace-preceded comment is stripped, but a # inside the path is kept', () => {
   const text = [
      '```leji-index',
      '- path: docs/a.md      # selected from a mixed directory',
      '- path: docs/C#-notes.md',
      '```',
   ].join('\n');
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(errors, []);
   assert.deepEqual(
      entries.map((e) => e.path),
      ['docs/a.md', 'docs/C#-notes.md'],
   );
});

test('parser: directory and single-file entries are both captured', () => {
   const text = ['```leji-index', '- path: docs/decisions/', '- path: docs/invariants.md', '```'].join('\n');
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(errors, []);
   assert.deepEqual(
      entries.map((e) => e.path),
      ['docs/decisions/', 'docs/invariants.md'],
   );
});

test('parser: a duplicate path is reported and not added twice', () => {
   const text = ['```leji-index', '- path: docs/a.md', '- path: docs/a.md', '```'].join('\n');
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(
      entries.map((e) => e.path),
      ['docs/a.md'],
   );
   assert.equal(errors.length, 1);
   assert.match(errors[0], /duplicate path "docs\/a\.md"/);
});

test('parser: an unparseable entry line is reported', () => {
   const text = ['```leji-index', '- docs/a.md', '```'].join('\n');
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(entries, []);
   assert.equal(errors.length, 1);
   assert.match(errors[0], /unparseable entry/);
});

test('parser: escaping paths are rejected (absolute, parent-escape, backslash)', () => {
   const text = [
      '```leji-index',
      '- path: /etc/passwd',
      '- path: ../escape.md',
      '- path: docs\\windows.md',
      '```',
   ].join('\n');
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(entries, []);
   assert.equal(errors.length, 3);
   for (const e of errors) assert.match(e, /invalid path/);
});

test('parser: an unterminated block (no closing fence) is reported', () => {
   const text = ['```leji-index', '- path: docs/a.md'].join('\n');
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(
      entries.map((e) => e.path),
      ['docs/a.md'],
   );
   assert.ok(errors.some((e) => /unterminated leji-index block/.test(e)));
});

test('parser: a file with no leji-index block is reported', () => {
   const text = '# Just prose\n\nNo block here.\n';
   const { entries, errors } = parseIndexFile(text);
   assert.deepEqual(entries, []);
   assert.ok(errors.some((e) => /no leji-index block found/.test(e)));
});

test('parser: a leading UTF-8 BOM does not decide whether the opening fence exists', () => {
   // Reproduced divergence: the BOM survived into the first line, and each runtime's
   // own trim disagreed about whether it was whitespace, so the same file parsed in
   // Node and failed with `index-file-parse` in Go and Python.
   const parsed = parseIndexFile('\ufeff```leji-index\n- path: docs/a.md\n```\n');
   assert.deepEqual(parsed.errors, []);
   assert.deepEqual(parsed.entries, [{ path: 'docs/a.md', kind: 'intent' }]);
});

test('parser: whitespace in the grammar is ASCII space and tab, and nothing else', () => {
   // Reproduced divergence: an NBSP before a trailing `#` opened a comment under
   // JavaScript's and Python's `\s` but not Go's, so one entry named two different
   // paths depending on which SDK read it. Under the ASCII alphabet all three keep
   // the `#` in the path, and the layer reports it missing rather than inventing one.
   const nbsp = parseIndexFile('```leji-index\n- path: docs/a.md\u00a0# note\n```\n');
   assert.deepEqual(nbsp.errors, []);
   assert.deepEqual(nbsp.entries, [{ path: 'docs/a.md\u00a0# note', kind: 'intent' }]);
   // A space-preceded `#` is still a comment, and padding is still stripped.
   const ascii = parseIndexFile('```leji-index\n   - path: docs/a.md \t# note\t \n```\n');
   assert.deepEqual(ascii.entries, [{ path: 'docs/a.md', kind: 'intent' }]);
   // Non-ASCII padding around an entry is not padding: the line does not parse.
   const padded = parseIndexFile('```leji-index\n\u00a0- path: docs/a.md\n```\n');
   assert.equal(padded.entries.length, 0);
   assert.equal(padded.errors.length, 1);
   assert.match(padded.errors[0], /^line 2: unparseable entry /);
   // A fence line padded with U+00A0 is not a fence line either, in any SDK.
   assert.deepEqual(parseIndexFile('\u00a0```leji-index\n- path: docs/a.md\n```\n').errors, [
      'no leji-index block found in this index file',
   ]);
});

test('parser: a fence carrying junk after the tag is a reportable block, not a silent skip', () => {
   // The `leji-mounts` behavior, now shared: the fence opens and the grammar
   // rejects what follows, instead of the whole block vanishing from the scan.
   const parsed = parseIndexFile('```leji-index record extra\n- path: docs/a.md\n```\n');
   assert.deepEqual(parsed.errors, [
      'line 1: unknown leji-index block kind "record extra" (expected intent or record)',
   ]);
   assert.deepEqual(parsed.entries, [{ path: 'docs/a.md', kind: 'intent' }]);
});

// The grammar splits lines on LF, with one CR directly before it tolerated, so a
// carriage return that no line feed follows, U+2028 and U+2029 are characters of the
// line they stand in. The Go and Python ports hold the same rows. Each character is
// written as an escape, so a row is legible in a diff.
const FENCE = '```';
const UNTERMINATED = 'unterminated leji-index block (no closing fence)';
const NO_BLOCK = 'no leji-index block found in this index file';
const indexBlock = (...lines: string[]): string => `${FENCE}leji-index\n${lines.join('\n')}\n${FENCE}\n`;

const LINE_ROWS: { name: string; text: string | string[]; entries: string[]; errors: string[]; pin?: true }[] = [
   {
      name: 'a carriage return inside a path is part of the path',
      text: indexBlock('- path: docs/k\rx/'),
      entries: ['docs/k\rx/'],
      errors: [],
   },
   {
      name: 'U+2028 inside a path is part of the path',
      text: indexBlock('- path: docs/k\u2028x/'),
      entries: ['docs/k\u2028x/'],
      errors: [],
   },
   {
      name: 'U+2029 inside a path is part of the path',
      text: indexBlock('- path: docs/k\u2029x/'),
      entries: ['docs/k\u2029x/'],
      errors: [],
   },
   {
      name: 'an entry line ending CR, CR, LF keeps the first CR in the path',
      text: `${FENCE}leji-index\n- path: docs/t\r\r\n${FENCE}\n`,
      entries: ['docs/t\r'],
      errors: [],
   },
   {
      name: 'a last line ending in a CR with no LF keeps the CR, and the block is unterminated',
      text: `${FENCE}leji-index\n- path: docs/t\r`,
      entries: ['docs/t\r'],
      errors: [UNTERMINATED],
   },
   {
      name: 'a carriage return inside a trailing comment is part of the comment',
      text: indexBlock('- path: docs/a/ # x\ry'),
      entries: ['docs/a/'],
      errors: [],
   },
   {
      name: 'U+2028 inside a trailing comment is part of the comment',
      text: indexBlock('- path: docs/a/ # x\u2028y'),
      entries: ['docs/a/'],
      errors: [],
   },
   {
      name: 'U+2029 inside a path before a trailing comment is part of the path',
      text: indexBlock('- path: docs/k\u2029x/ # c'),
      entries: ['docs/k\u2029x/'],
      errors: [],
   },
   {
      name: 'U+2028 as the last character of an entry line is part of the path',
      text: indexBlock('- path: docs/a/\u2028'),
      entries: ['docs/a/\u2028'],
      errors: [],
   },
   {
      name: 'a CRLF entry line loses the CR before its LF',
      text: `${FENCE}leji-index\n- path: docs/a/\r\n${FENCE}\n`,
      entries: ['docs/a/'],
      errors: [],
      pin: true,
   },
   {
      name: 'a carriage return between "- path:" and the path is not padding',
      text: indexBlock('- path:\rdocs/a/'),
      entries: [],
      errors: ['line 2: unparseable entry "- path:\\rdocs/a/" (expected "- path: <path>")'],
      pin: true,
   },
   {
      name: 'a carriage return after the tag opens no block',
      text: `${FENCE}leji-index\r- path: docs/a/\n${FENCE}\n`,
      entries: [],
      errors: [NO_BLOCK],
      pin: true,
   },
   {
      name: 'U+2028 after the tag opens no block',
      text: `${FENCE}leji-index\u2028\n- path: docs/a/\n${FENCE}\n`,
      entries: [],
      errors: [NO_BLOCK],
      pin: true,
   },
   {
      name: 'a carriage return before the closing backticks makes no closing fence',
      text: `${FENCE}leji-index\n- path: docs/a/\n\r${FENCE}\n`,
      entries: ['docs/a/'],
      errors: ['line 3: unparseable entry "\\r```" (expected "- path: <path>")', UNTERMINATED],
      pin: true,
   },
   {
      name: 'a file whose every line ends in a CR alone holds no block',
      text: `${FENCE}leji-index\r- path: docs/a/\r- path: docs/b/\r${FENCE}\r`,
      entries: [],
      errors: [NO_BLOCK],
      pin: true,
   },
   {
      name: 'a carriage return in the prose above a block adds nothing to a line number',
      text: `# D\rmore\n\n${indexBlock('- path: docs/a/', 'not an entry')}`,
      entries: ['docs/a/'],
      errors: ['line 5: unparseable entry "not an entry" (expected "- path: <path>")'],
      pin: true,
   },
   {
      name: 'U+2029 inside a full-line comment is part of the comment',
      text: indexBlock('# a\u2029b', '- path: docs/a/'),
      entries: ['docs/a/'],
      errors: [],
      pin: true,
   },
   {
      name: 'a two-entry file reads the same with LF and with CRLF endings',
      text: [
         indexBlock('- path: docs/a/', '- path: docs/b/'),
         indexBlock('- path: docs/a/', '- path: docs/b/').replace(/\n/g, '\r\n'),
      ],
      entries: ['docs/a/', 'docs/b/'],
      errors: [],
      pin: true,
   },
];

test('parser: a line is split on LF alone, so a lone CR, U+2028 and U+2029 stay in it', async (t) => {
   for (const row of LINE_ROWS) {
      await t.test(row.pin ? `pin: ${row.name}` : row.name, () => {
         for (const text of [row.text].flat()) {
            const parsed = parseIndexFile(text);
            assert.deepEqual(
               parsed.entries.map((e) => e.path),
               row.entries,
            );
            assert.deepEqual(parsed.errors, row.errors);
         }
      });
   }
});
