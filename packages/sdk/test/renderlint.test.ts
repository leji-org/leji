import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';
// The scan is the export command's own policy rather than SDK surface, so it stays
// inside the module an in-repo test reads directly.
import { proseRegions, scanRenderConstructs } from '../dist/lib/renderlint.js';

// Two halves of one contract. First the scan itself, family by family over the
// edges the fixtures state in prose: what it reports, and (the half a lint lives
// or dies on) what it stays quiet about. Then the shared render fixtures, driven
// through the real command: their pinned findings, their layout, and their golden
// export bytes.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const fixturesDir = path.join(repoRoot, 'fixtures');

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The scan as `line:construct` strings, which is what a family assertion reads. */
function hits(text: string): string[] {
   return scanRenderConstructs(text).map((h) => `${h.line}:${h.construct}`);
}

// --- family: multi-line HTML blocks -------------------------------------------

test('family: an HTML block reports once, at the line it opens on', () => {
   // A block runs to the next blank line, so the tags inside it (the closing one
   // included) are block content and not a second construct.
   assert.deepEqual(hits(['# Doc', '', '<div class="callout">', '   inner text', '</div>', '', 'after'].join('\n')), [
      '3:raw-html',
   ]);
   // Two blocks separated by a blank line are two constructs.
   assert.deepEqual(hits(['<table>', '<tr><td>a</td></tr>', '</table>', '', '<div>', '</div>'].join('\n')), [
      '1:raw-html',
      '5:raw-html',
   ]);
   // A raw-text block (type 1) ends at its closing tag rather than at a blank line,
   // so the blank line inside it does not split it into two.
   assert.deepEqual(hits(['<script>', '', 'let x = 1;', '', '</script>', '', 'prose'].join('\n')), ['1:raw-html']);
   // Inline raw HTML mid-paragraph is the other form, reported on its own line, and
   // a line carrying two tags is still one finding: the line is the unit.
   assert.deepEqual(hits('A paragraph with <b>bold</b> and <i>italic</i> in it.\n'), ['1:raw-html']);
   // Negative: a document with no HTML at all reports nothing.
   assert.deepEqual(hits('# Title\n\nProse with a < less-than and an a > b comparison.\n'), []);
});

// --- family: excluded regions -------------------------------------------------

test('family: code spans, fences, and comments are excluded regions', () => {
   // Code spans, including the multiple-backtick form.
   assert.deepEqual(hits('The tag `<div>` and `[^ref]` and `$$x$$` are text.\n'), []);
   assert.deepEqual(hits('A span with a backtick in it: ``a `<b>` span``.\n'), []);
   // Fenced blocks, whatever the info string, and a longer fence carrying a shorter
   // one: everything between the delimiters is code.
   assert.deepEqual(hits(['```html', '<div>', '</div>', '```'].join('\n')), []);
   assert.deepEqual(hits(['````markdown', '```html', '<span>x</span>', '```', '````'].join('\n')), []);
   assert.deepEqual(hits(['~~~', '[^one]: definition', '$$', 'x', '$$', '~~~'].join('\n')), []);
   // Comments are the excepted HTML form: nothing inside one is reported, on one
   // line or many, at the start of a line or inside prose.
   assert.deepEqual(hits(['<!--', '   <div> and [^ref] and $$x$$', '-->', '', 'prose'].join('\n')), []);
   assert.deepEqual(hits('Prose with <!-- a <div> inside a comment --> and more prose.\n'), []);
   // Positive controls: the same constructs outside a region are reported, so the
   // assertions above are the exclusion working rather than a scan that sees nothing.
   assert.deepEqual(hits('The tag <div> and [^ref] and $$x$$ are markup.\n'), [
      '1:footnote',
      '1:math-block',
      '1:raw-html',
   ]);
   // An unclosed fence excludes the rest of the document, as a renderer reads it.
   assert.deepEqual(hits(['```', '<div>', '[^one]'].join('\n')), []);
});

// --- family: malformed and unpaired forms -------------------------------------

test('family: an unpaired or malformed construct is prose', () => {
   // `$$` needs an open and a close; a lone delimiter is prose.
   assert.deepEqual(hits('A lone delimiter:\n\n$$\n'), []);
   assert.deepEqual(hits('$$\na^2 + b^2 = c^2\n$$\n'), ['1:math-block']);
   assert.deepEqual(hits('An inline pair: $$e = mc^2$$ mid-sentence.\n'), ['1:math-block']);
   // A single `$` is deliberately outside the closed token set.
   assert.deepEqual(hits('An amount of $5 and a variable named $path.\n'), []);
   // A footnote needs its closing bracket.
   assert.deepEqual(hits('An open bracket [^ and nothing closing it.\n'), []);
   assert.deepEqual(hits('An empty label [^] is not a footnote either.\n'), []);
   assert.deepEqual(hits('A reference[^one] and its definition.\n\n[^one]: The text.\n'), ['1:footnote', '3:footnote']);
   // A `<` that opens no valid tag is prose, and a bare tag name is not markup.
   assert.deepEqual(hits('Compare a < b, and 3<4, and <-- an arrow.\n'), []);
});

// --- family: the YAML frontmatter boundary ------------------------------------

test('family: frontmatter is excluded, and only a leading block is frontmatter', () => {
   const front = ['---', 'title: A value with <div> and [^ref] and $$x$$', '---', '', '# Doc', ''].join('\n');
   assert.deepEqual(hits(front), []);
   // A `---` later in a document is a thematic break, so the text after it is
   // scanned like any other prose.
   assert.deepEqual(hits(['# Doc', '', '---', '', 'Prose with <div> in it.', ''].join('\n')), ['5:raw-html']);
   // A block that never closes is not frontmatter, so its content is prose, and
   // reported, which is the honest read of a document nothing will strip.
   assert.deepEqual(hits(['---', 'title: <div>', '', '# Doc', ''].join('\n')), ['2:raw-html']);
   // Frontmatter opens the FILE or it is not frontmatter: a block one line down is
   // a thematic break followed by prose.
   assert.deepEqual(hits(['', '---', 'title: <div>', '---', ''].join('\n')), ['3:raw-html']);
});

// --- family: overlaps and same-line ordering ----------------------------------

test('family: overlapping constructs resolve to the earliest start, one per line and construct', () => {
   // Three constructs on one line, reported in the closed set's alphabetical order:
   // the tie-breaker that keeps a same-line group deterministic across the SDKs.
   assert.deepEqual(hits('All three: [^b], <i>italic</i>, and $$x + y$$ in one sentence.\n'), [
      '1:footnote',
      '1:math-block',
      '1:raw-html',
   ]);
   // A footnote-looking label inside a tag's attribute belongs to the tag: the
   // earliest-starting match consumes it, so the line reports raw HTML only.
   assert.deepEqual(hits('<span title="[^ref]">text</span>\n'), ['1:raw-html']);
   // And the other way round: a tag inside a math pair belongs to the pair.
   assert.deepEqual(hits('$$ a <b> c $$\n'), ['1:math-block']);
   // A math pair spanning lines is attributed to its opening line, and the constructs
   // between the delimiters are inside it.
   assert.deepEqual(hits(['$$', 'a <b> c [^ref]', '$$', '', '<span>x</span>'].join('\n')), [
      '1:math-block',
      '5:raw-html',
   ]);
   // Block structure outranks the inline pair, as a renderer reads it: a line
   // OPENING with a block tag is an HTML block running to the blank line, so the
   // second delimiter is inside it and the first never pairs.
   assert.deepEqual(hits(['$$', '<div> [^ref]', '$$', '', '<span>x</span>'].join('\n')), ['2:raw-html', '5:raw-html']);
   // Repeats on one line collapse; the same construct on the next line does not.
   assert.deepEqual(hits('[^a] and [^b] together.\n[^c] alone.\n'), ['1:footnote', '2:footnote']);
});

// --- family: backslash escapes ------------------------------------------------

test('family: an escaped delimiter is a literal, and an entity is not markup', () => {
   assert.deepEqual(hits('Escaped: \\<div> and \\<b>bold\\</b> are prose.\n'), []);
   assert.deepEqual(hits('Escaped: \\[^one] in a sentence.\n\n\\[^one]: not a definition.\n'), []);
   assert.deepEqual(hits('Escaped math: \\$\\$ a^2 \\$\\$ is prose about the notation.\n'), []);
   // An HTML entity spells a character, not an element.
   assert.deepEqual(hits('Entities: &lt;div&gt; and &amp;lt; are text.\n'), []);
   // Positive controls for each escape above.
   assert.deepEqual(hits('Unescaped: <div> here.\n'), ['1:raw-html']);
   assert.deepEqual(hits('Unescaped: [^one] here.\n'), ['1:footnote']);
   assert.deepEqual(hits('Unescaped: $$ a^2 $$ here.\n'), ['1:math-block']);
   // A backslash before a non-punctuation character is a literal backslash, so the
   // construct after it still reports.
   assert.deepEqual(hits('A backslash \\n then <div>.\n'), ['1:raw-html']);
});

// --- family: the HTML block forms that end mid-line ---------------------------

test('family: a processing instruction, declaration, or CDATA block runs through its terminator line', () => {
   // CommonMark type 3: the block ends on the line carrying `?>`, and the WHOLE of
   // that line belongs to it, so what follows the terminator there is block content
   // rather than a second construct, and the block reports once, at its opening line.
   assert.deepEqual(hits(['<?php', '[^inside]', '?> [^after]'].join('\n')), ['1:raw-html']);
   // Type 4 (a declaration) ends at the first `>`, type 5 (CDATA) at `]]>`; what
   // follows the block, on a later line, is scanned normally.
   assert.deepEqual(hits(['<!DOCTYPE html>', '', '[^after]'].join('\n')), ['1:raw-html', '3:footnote']);
   assert.deepEqual(hits(['<![CDATA[', '[^x]', ']]> [^after]', '', 'prose [^real]'].join('\n')), [
      '1:raw-html',
      '5:footnote',
   ]);
   // A block whose terminator never arrives runs to the end of the document, exactly
   // as the comment form does.
   assert.deepEqual(hits(['<?php', '[^inside]'].join('\n')), ['1:raw-html']);
   // Negatives. The same forms mid-line are INLINE raw HTML, so the line's remainder
   // is still scanned; an escaped opener is prose; one inside a fence is code.
   assert.deepEqual(hits('Prose <?php echo 1; ?> and [^ref].\n'), ['1:footnote', '1:raw-html']);
   assert.deepEqual(hits('Escaped \\<?php ?> here.\n'), []);
   assert.deepEqual(hits(['```', '<?php ?>', '```', '[^after]'].join('\n')), ['4:footnote']);
});

// --- family: inline state never crosses a block boundary ----------------------

test('family: a code span or a math pair never bridges a block region', () => {
   // The candidate closer lies beyond a block region, which ended the paragraph the
   // run opened in: the backticks are literal at that boundary, so the footnote after
   // the region is reported rather than swallowed.
   assert.deepEqual(hits(['Text `open', '<!-- comment -->', '[^after] and a closer `here'].join('\n')), ['3:footnote']);
   // The same for a `$$` whose apparent mate sits on the far side of the region: an
   // unpaired delimiter is prose, and what follows it still reports.
   assert.deepEqual(hits(['$$ open', '<!-- comment -->', '$$ and [^after]'].join('\n')), ['3:footnote']);
   // Positive controls: inside ONE block, both forms still span lines.
   assert.deepEqual(hits(['A span `over', 'two lines` and [^after]'].join('\n')), ['2:footnote']);
   assert.deepEqual(hits(['$$', 'a^2 + b^2', '$$'].join('\n')), ['1:math-block']);
});

// --- family: a mate inside an excluded span, and straddling delimiters ---------

test('family: a delimiter whose mate sits in a code span or a comment does not pair', () => {
   // The apparent closer is inside an excluded region, so the open never pairs and
   // the line is prose about the notation.
   assert.deepEqual(hits('$$ open `$$` tail\n'), []);
   assert.deepEqual(hits('$$ open <!-- $$ --> tail\n'), []);
   // Positive controls: a readable mate pairs, and a real pair after an excluded one
   // is still found.
   assert.deepEqual(hits('$$ open $$ tail\n'), ['1:math-block']);
   assert.deepEqual(hits('`$$` and then a real pair $$x$$\n'), ['1:math-block']);
   // Straddling a span's edge, both ways: a footnote whose closing bracket is inside
   // a code span still reports (the earliest start wins the overlap), while one that
   // OPENS inside the span is span content.
   assert.deepEqual(hits('[^one `] and text`\n'), ['1:footnote']);
   assert.deepEqual(hits('`[^one` ] tail\n'), []);
});

// --- family: declaration case, split terminators, and indented openers --------

test('family: a declaration takes an ASCII letter of either case, and a terminator must be contiguous', () => {
   // `<!` plus an ASCII letter of EITHER case is a declaration, at block and inline
   // positions alike: the rendering the vendored renderer actually produces, and
   // CommonMark's own character class. A block one runs to the next `>`, so what
   // sits inside the consumed span and what trails the terminator on its line are
   // block content rather than constructs of their own.
   assert.deepEqual(hits(['<!foo', '[^inside]', '<!DOCTYPE html> [^tail]', '', '[^after]'].join('\n')), [
      '1:raw-html',
      '5:footnote',
   ]);
   // Unterminated, the block runs to the end of the document, as the comment form does.
   assert.deepEqual(hits(['<!foo', '[^after]'].join('\n')), ['1:raw-html']);
   assert.deepEqual(hits('Prose <!foo bar> and [^ref].\n'), ['1:footnote', '1:raw-html']);
   // The uppercase spellings, block form and inline form: identical treatment, so the
   // assertions above are the grammar and not a case accident.
   assert.deepEqual(hits(['<!DOCTYPE html>', '', '[^after]'].join('\n')), ['1:raw-html', '3:footnote']);
   assert.deepEqual(hits('Prose <!ENTITY x "y"> and [^ref].\n'), ['1:footnote', '1:raw-html']);
   // A terminator split across two lines is not a terminator: the CDATA block runs on
   // to the contiguous `]]>`, and that whole line is block content.
   assert.deepEqual(hits(['<![CDATA[', 'data ]]', '> still inside [^no]', ']]> [^after]', '', '[^real]'].join('\n')), [
      '1:raw-html',
      '6:footnote',
   ]);
   // Indentation decides whether a line opens a block at all: a tab is one indent
   // character, so a tab-indented opener still opens one, terminator line included.
   assert.deepEqual(hits(['\t<?php', '[^inside]', '\t?> [^after]', '', '[^real]'].join('\n')), [
      '1:raw-html',
      '5:footnote',
   ]);
   // Four leading spaces are indented code, which opens no block: an unterminated
   // opener there swallows nothing, and the line after it still reports.
   assert.deepEqual(hits(['    <?php', '[^after]'].join('\n')), ['2:footnote']);
});

// --- family: what a fence opener's info string holds --------------------------

// Lines are split on LF, so a fence's info string is the rest of its line: a carriage
// return with more of the line after it, U+2028 and U+2029 are characters of it, and the
// fence opens. The Go and Python ports hold the same rows. Each character is written
// as an escape, so a row is legible in a diff.

/** Four lines: the opener, an HTML line, the opener's run alone, then an inline tag.
 * Where the fence holds lines 1 to 3, the one construct reported is on line 4. */
const fencedHtml = (opener: string, closer: string): string =>
   [opener, '<div>in</div>', closer, 'After <span>x</span>.'].join('\n');

/** Four lines: the opener, a link, a closer, a link. Where the fence holds lines 1 to
 * 3, the only prose the link check reads is line 4's. */
const fencedLinks = (opener: string): string => [opener, '[in](in.md)', '```', '[out](out.md)'].join('\n');

/** The prose regions as `line:column:text` strings. */
function prose(text: string): string[] {
   return [...proseRegions(text)].map((r) => `${r.line}:${r.column}:${r.text}`);
}

const FENCE_ROWS: { name: string; actual: () => string[]; expected: string[]; pin?: true }[] = [
   {
      name: 'a backtick fence opens with a carriage return in its info string',
      actual: () => hits(fencedHtml('```lang\rx', '```')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a tilde fence opens with a carriage return in its info string',
      actual: () => hits(fencedHtml('~~~lang\rx', '~~~')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a backtick fence opens with U+2028 in its info string',
      actual: () => hits(fencedHtml('```lang\u2028x', '```')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a tilde fence opens with U+2028 in its info string',
      actual: () => hits(fencedHtml('~~~lang\u2028x', '~~~')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a backtick fence opens with U+2029 in its info string',
      actual: () => hits(fencedHtml('```lang\u2029x', '```')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a tilde fence opens with U+2029 in its info string',
      actual: () => hits(fencedHtml('~~~lang\u2029x', '~~~')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a backtick fence opens with U+2028 as its whole info string',
      actual: () => hits(fencedHtml('```\u2028', '```')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a tilde fence opens with U+2028 as its whole info string',
      actual: () => hits(fencedHtml('~~~\u2028', '~~~')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a backtick fence opens with U+2029 as its whole info string',
      actual: () => hits(fencedHtml('```\u2029', '```')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a tilde fence opens with U+2029 as its whole info string',
      actual: () => hits(fencedHtml('~~~\u2029', '~~~')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a tilde fence opens with U+2028 and then a backtick in its info string',
      actual: () => hits(fencedHtml('~~~lang\u2028`x', '~~~')),
      expected: ['4:raw-html'],
   },
   {
      name: 'a backtick fence with U+2028 and then a backtick in its info string opens nothing',
      actual: () => hits(fencedHtml('```lang\u2028`x', '```')),
      expected: ['2:raw-html'],
      pin: true,
   },
   {
      name: 'a backtick fence opens with CRLF line endings',
      actual: () => hits(fencedHtml('```lang', '```').replace(/\n/g, '\r\n')),
      expected: ['4:raw-html'],
      pin: true,
   },
   {
      name: 'a backtick fence opens with an ordinary info string',
      actual: () => hits(fencedHtml('```lang x', '```')),
      expected: ['4:raw-html'],
      pin: true,
   },
   {
      name: 'a tilde fence opens with an ordinary info string',
      actual: () => hits(fencedHtml('~~~lang x', '~~~')),
      expected: ['4:raw-html'],
      pin: true,
   },
   {
      name: 'a closing run followed by U+2028 closes nothing, so the fence runs to the end',
      actual: () => hits(fencedHtml('```lang', '```\u2028')),
      expected: [],
      pin: true,
   },
   {
      name: 'a closing run followed by U+2029 closes nothing, so the fence runs to the end',
      actual: () => hits(fencedHtml('```lang', '```\u2029')),
      expected: [],
      pin: true,
   },
   {
      name: 'the prose after a fence with a carriage return in its info string is what follows it',
      actual: () => prose(fencedLinks('```lang\rx')),
      expected: ['4:0:[out](out.md)'],
   },
   {
      name: 'the prose after a fence with U+2028 in its info string is what follows it',
      actual: () => prose(fencedLinks('```lang\u2028x')),
      expected: ['4:0:[out](out.md)'],
   },
   {
      name: 'the prose after a fence with U+2029 in its info string is what follows it',
      actual: () => prose(fencedLinks('```lang\u2029x')),
      expected: ['4:0:[out](out.md)'],
   },
   {
      name: 'the prose after a fence with an ordinary info string is what follows it',
      actual: () => prose(fencedLinks('```lang x')),
      expected: ['4:0:[out](out.md)'],
      pin: true,
   },
];

test('family: a fence opens whatever its info string holds, a carriage return, U+2028 and U+2029 included', async (t) => {
   for (const row of FENCE_ROWS) {
      await t.test(row.pin ? `pin: ${row.name}` : row.name, () => {
         assert.deepEqual(row.actual(), row.expected);
      });
   }
});

// --- family: a carriage return that ends the document -------------------------

test('family: a carriage return that ends the document is not part of its last line', () => {
   // A line's text is taken without one LF and then without one CR, so a document
   // that ends in a carriage return alone gives its last line the text it would have
   // with a CRLF ending, an LF, or none. A tag name written last then ends its line,
   // which is what opens an HTML block.
   assert.deepEqual(hits('Prose.\n\n<div\r'), ['3:raw-html']);
   assert.deepEqual(hits('Prose.\n\n</div\r'), ['3:raw-html']);
   assert.deepEqual(hits('Prose.\n\n<script\r'), ['3:raw-html']);
   assert.deepEqual(hits('~~~\n<div>\n~~~\r\n\n<div\r'), ['5:raw-html']);
   // The other endings of the same last line read the same.
   assert.deepEqual(hits('Prose.\n\n<div\r\n'), ['3:raw-html']);
   assert.deepEqual(hits('Prose.\n\n<div\n'), ['3:raw-html']);
   assert.deepEqual(hits('Prose.\n\n<div'), ['3:raw-html']);
   // One carriage return goes, not every one: a second stays in the line, so the tag
   // name does not end it.
   assert.deepEqual(hits('Prose.\n\n<div\r\r'), []);
   assert.deepEqual(hits('Prose.\n\n<div\r\r\n'), []);
   // Unchanged around it: a tag name that opens no block is prose, a complete tag
   // alone on its line is a block, and a last line that is only the carriage return
   // is the blank line an HTML block runs to.
   assert.deepEqual(hits('Prose.\n\n<span\r'), []);
   assert.deepEqual(hits('Prose.\n\n<span>\r'), ['3:raw-html']);
   assert.deepEqual(hits('<div>\ninner\n\r'), ['1:raw-html']);
   // A fence on that last line: an opener opens a block that holds the line, and a
   // closer ends its block where the document ends.
   assert.deepEqual(hits('Prose.\n\n~~~ <b>x</b>\r'), []);
   assert.deepEqual(hits('~~~\n<div>\n~~~\r'), []);
   // The prose a link scan reads is the document's own bytes, the carriage return
   // included, and a fence on the last line stays outside it.
   assert.deepEqual(prose('Prose.\n\n~~~ [a](x.md)\r'), ['1:0:Prose.\n\n']);
   assert.deepEqual(prose('Prose.\n\n[a](x.md)\r'), ['1:0:Prose.\n\n[a](x.md)\r']);
   assert.deepEqual(prose('~~~\ncode\n~~~\r'), []);
});

// --- family: a blank line -----------------------------------------------------

// The scan asks whether a line is blank in three places: the line before a tag alone
// on its line, the line that ends an HTML block, and the rest of a line after such a
// tag. A line is blank when `trim` leaves nothing of it, and `trim` strips exactly
// the characters below. The Go and Python ports carry this list in place of their
// runtimes' own whitespace sets, and their suites hold these rows too. The rows pin
// the reference's answers. Each character is built from its code point, so a row is
// legible in a diff.
const BLANK_LIST = [
   0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
   0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];

function codePointName(cp: number): string {
   return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

// A line feed is in the list and never reaches a test, since lines are split on it.
// The rows that are not blank are `x`, the characters a port's own set took as blank,
// and two that older Unicode tables called white space.
const BLANK_ROWS: { name: string; text: string; blank: boolean }[] = [
   { name: 'the empty line', text: '', blank: true },
   ...BLANK_LIST.filter((cp) => cp !== 0x0a).map((cp) => ({
      name: codePointName(cp),
      text: String.fromCodePoint(cp),
      blank: true,
   })),
   { name: 'x', text: 'x', blank: false },
   ...[0x85, 0x1c, 0x1d, 0x1e, 0x1f, 0x180e, 0x200b].map((cp) => ({
      name: codePointName(cp),
      text: String.fromCodePoint(cp),
      blank: false,
   })),
];

const BLANK_SHAPES: { name: string; doc: (c: string) => string; blank: string[]; notBlank: string[] }[] = [
   {
      name: 'the line before a tag alone on its line',
      doc: (c) => ['Prose.', c, '<span>', 'after <b>x</b>.'].join('\n'),
      blank: ['3:raw-html'],
      notBlank: ['3:raw-html', '4:raw-html'],
   },
   {
      name: 'the line that ends an HTML block',
      doc: (c) => ['<div>', 'inside', c, 'after <span>x</span>.'].join('\n'),
      blank: ['1:raw-html', '4:raw-html'],
      notBlank: ['1:raw-html'],
   },
   {
      name: 'the rest of a line after a tag',
      doc: (c) => ['', `<span>${c}`, 'after <b>x</b>.'].join('\n'),
      blank: ['2:raw-html'],
      notBlank: ['2:raw-html', '3:raw-html'],
   },
   {
      // No finding on one answer and one on the other, which is where `--strict` can
      // move: a blank line lets the tag open a block, which the code span stops at; a
      // line that is not blank does not, so the code span runs on and holds the tag.
      name: 'a tag that a code span hides unless a block opens',
      doc: (c) => ['Text `code', c, '<span>', 'tail` end.'].join('\n'),
      blank: ['3:raw-html'],
      notBlank: [],
   },
];

test('family: a blank line is one the reference trims to nothing, at each place the scan asks', async (t) => {
   for (const shape of BLANK_SHAPES) {
      for (const row of BLANK_ROWS) {
         await t.test(`${shape.name}: ${row.name} is ${row.blank ? 'blank' : 'not blank'}`, () => {
            assert.deepEqual(hits(shape.doc(row.text)), row.blank ? shape.blank : shape.notBlank);
         });
      }
   }
});

// The one set here that follows a runtime's Unicode tables is `trim`'s own. Over every
// scalar value it must be the list the ports carry, so a runtime whose tables move a
// character into or out of it fails here, where the three would otherwise part
// without a diff.
test('the trim set of this runtime is the fixed list the ports carry', () => {
   const fixed = new Set(BLANK_LIST);
   const differ: string[] = [];
   for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      if ((String.fromCodePoint(cp).trim() === '') !== fixed.has(cp)) differ.push(codePointName(cp));
   }
   assert.deepEqual(differ, []);
});

// --- family: raw-text tag names -----------------------------------------------

// A line that opens with `<script`, `<pre`, `<style` or `<textarea` starts a raw-text
// block (CommonMark HTML block type 1), which runs to the line holding a closing tag of
// one of the four. A name matches in ASCII letters of either case and in nothing else.
// Unicode case rules relate U+017F to `s`, and U+0130 and U+0131 to `i`, so the four
// names spelled with them below are no raw-text tag and their lines are read as text. A
// `u` or `v` flag on either pattern would fold U+017F and fail here. The Go and Python
// suites hold the same rows. Each letter outside ASCII is written as an escape, so a row
// is legible in a diff.
const NOT_RAW_TEXT_NAMES: { label: string; name: string; imitates: string }[] = [
   { label: 'U+017F for the s of script', name: '\u017fcript', imitates: 'script' },
   { label: 'U+017F for the s of style', name: '\u017ftyle', imitates: 'style' },
   { label: 'U+0130 for the i of script', name: 'scr\u0130pt', imitates: 'script' },
   { label: 'U+0131 for the i of script', name: 'scr\u0131pt', imitates: 'script' },
];
const RAW_TEXT_NAMES = ['script', 'pre', 'style', 'textarea', 'SCRIPT', 'PRE', 'STYLE', 'TEXTAREA'];

// The open and close shapes have a finding on either answer, so a scan that sees nothing
// fails them. The alone shape has one on one answer only, which is where `--strict` can
// move. In the close shape a name that is no raw-text tag follows the opener it imitates.
const RAW_TEXT_SHAPES: {
   name: string;
   doc: (name: string, opener: string) => string;
   raw: string[];
   other: string[];
}[] = [
   {
      name: 'open',
      doc: (n) => [`<${n}>`, 'inside [^a]', '', 'after [^b]'].join('\n'),
      raw: ['1:raw-html'],
      other: ['2:footnote', '4:footnote'],
   },
   {
      name: 'close',
      doc: (n, opener) => [`<${opener}>`, 'inside [^a]', `</${n}>`, 'after [^b]'].join('\n'),
      raw: ['1:raw-html', '4:footnote'],
      other: ['1:raw-html'],
   },
   { name: 'alone', doc: (n) => [`<${n}>`, 'inside'].join('\n'), raw: ['1:raw-html'], other: [] },
];

test('family: a raw-text tag name matches in ASCII letters of either case, and in no other letter', () => {
   const rows: { name: string; text: string; want: string[] }[] = [];
   for (const n of NOT_RAW_TEXT_NAMES) {
      for (const shape of RAW_TEXT_SHAPES) {
         rows.push({ name: `${shape.name}: ${n.label}`, text: shape.doc(n.name, n.imitates), want: shape.other });
      }
   }
   for (const n of RAW_TEXT_NAMES) {
      for (const shape of RAW_TEXT_SHAPES) {
         rows.push({ name: `${shape.name}: ${n}`, text: shape.doc(n, n), want: shape.raw });
      }
   }
   // The rest of the two patterns: what may follow the name, and where the closer is found.
   const tail = ['inside [^a]', '', 'after [^b]'];
   rows.push(
      { name: 'the line ends after the name', text: ['<script', ...tail].join('\n'), want: ['1:raw-html'] },
      {
         name: 'a space after the name',
         text: ['<script src="a.js">', ...tail].join('\n'),
         want: ['1:raw-html'],
      },
      { name: 'a tab after the name', text: ['<script\tdefer>', ...tail].join('\n'), want: ['1:raw-html'] },
      {
         // A longer name is no raw-text tag, so the block ends at the empty line.
         name: 'a longer name',
         text: ['<scripts>', ...tail].join('\n'),
         want: ['1:raw-html', '4:footnote'],
      },
      {
         // The closer is found anywhere on its line, and the whole line is the block's.
         name: 'a closer inside its line',
         text: ['<script>', 'inside [^a]', 'x </SCRIPT> [^c]', 'after [^b]'].join('\n'),
         want: ['1:raw-html', '4:footnote'],
      },
   );
   const differ: string[] = [];
   for (const row of rows) {
      const got = hits(row.text);
      if (got.join(' ') !== row.want.join(' ')) differ.push(`${row.name}: got [${got}], want [${row.want}]`);
   }
   assert.equal(rows.length, 41);
   assert.deepEqual(differ, []);
});

// --- the shared render fixtures -----------------------------------------------

interface ExpectedFinding {
   rule: string;
   severity: string;
   path?: string;
   line?: number;
   construct?: string;
}

/** A finding as the (rule, severity, path, line, construct) tuple the block matches
 * on, carrying only the coordinates the finding actually has: a manifest-level
 * finding names no path, line, or construct, and an expected entry states it the same
 * way (by leaving the key out) rather than by spelling an absent value. */
function shape(f: ExpectedFinding): Record<string, unknown> {
   const out: Record<string, unknown> = { rule: f.rule, severity: f.severity };
   if (f.path !== undefined) out.path = f.path;
   if (f.line !== undefined) out.line = f.line;
   if (f.construct !== undefined) out.construct = f.construct;
   return out;
}

interface GoldenTree {
   status: 'pending' | 'baked' | 'none';
   contentDir?: string;
   manifest?: string;
}

interface ExpectedExport {
   args?: string[];
   exit: number;
   findings: ExpectedFinding[];
   out: string;
   layout?: { roles?: Record<string, string>; present?: string[]; absent?: string[]; preserved?: string[] };
   indexHtml?: { contains?: string[]; absent?: string[] };
   rerun?: { byteIdentical?: boolean };
   goldenTree: GoldenTree;
}

/** The layout fixtures are driven by canary.test.ts, which asserts their trust
 * corpus alongside the same export block; this harness takes the rest. */
const CANARY_DRIVEN = new Set([
   'valid-unified-leji-fresh',
   'valid-unified-leji-stale-tree',
   'valid-trust-canary-nested-root',
   'valid-trust-canary-dot-root',
]);

/** run() writes to the console; swallow it and hand back what it said. */
async function quiet<T>(fn: () => T | Promise<T>): Promise<{ value: T; stdout: string }> {
   const chunks: string[] = [];
   const log = console.log;
   const err = console.error;
   console.log = (...a: unknown[]) => void chunks.push(a.map(String).join(' ') + '\n');
   console.error = () => {};
   try {
      return { value: await fn(), stdout: chunks.join('') };
   } finally {
      console.log = log;
      console.error = err;
   }
}

/** Every path under `dir` as `rel -> digest` (directories as `rel/` -> ''), so a
 * comparison covers appearance and disappearance as well as content. */
function snapshot(dir: string, rel = '', acc = new Map<string, string>()): Map<string, string> {
   const abs = rel === '' ? dir : path.join(dir, rel);
   for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
         acc.set(childRel + '/', '');
         snapshot(dir, childRel, acc);
      } else if (entry.isFile()) {
         acc.set(
            childRel,
            crypto
               .createHash('sha256')
               .update(fs.readFileSync(path.join(dir, childRel)))
               .digest('hex'),
         );
      } else {
         acc.set(childRel, 'non-regular');
      }
   }
   return acc;
}

/** A golden artifact at its declared name, or at the dot-prefixed name beside it:
 * a `rootPath: "."` fixture exports its own root, so a plainly named golden would
 * be exported into the next bake of itself (fixtures/README.md). */
function goldenPath(fixtureRoot: string, declared: string): string {
   const [head, ...rest] = declared.split('/');
   const plain = path.join(fixtureRoot, head, ...rest);
   return fs.existsSync(plain) ? plain : path.join(fixtureRoot, '.' + head, ...rest);
}

/** Files only, as export-root-relative POSIX paths. */
function filesUnder(dir: string, rel = '', acc: string[] = []): string[] {
   for (const entry of fs.readdirSync(rel === '' ? dir : path.join(dir, rel), { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) filesUnder(dir, childRel, acc);
      else acc.push(childRel);
   }
   return acc.sort();
}

for (const name of fs.readdirSync(fixturesDir).sort()) {
   if (CANARY_DRIVEN.has(name)) continue;
   const expectedFile = path.join(fixturesDir, name, 'expected.json');
   if (!fs.existsSync(expectedFile)) continue;
   const expected = JSON.parse(fs.readFileSync(expectedFile, 'utf8')) as { export?: ExpectedExport };
   const block = expected.export;
   if (!block) continue;

   test(`fixture ${name}: the export block, its findings, and its golden tree`, async () => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-render-')));
      temps.push(dir);
      copyTree(path.join(fixturesDir, name), dir);

      const preservedBefore = new Map<string, string>();
      for (const rel of block.layout?.preserved ?? []) {
         const abs = path.join(dir, ...rel.split('/'));
         assert.ok(fs.existsSync(abs), `preserved path exists before the run: ${rel}`);
         if (fs.statSync(abs).isFile()) preservedBefore.set(rel, fs.readFileSync(abs, 'utf8'));
      }

      // The whole command, under the fixture's own argv: the exit code is the
      // process's, and the findings are the ones a `--json` consumer reads.
      const args = block.args ?? ['export'];
      const { value: exit, stdout } = await quiet(() => run([...args, '--root', dir, '--json']));
      assert.equal(exit, block.exit, `exit code for ${name}: ${stdout}`);
      const doc = JSON.parse(stdout) as { out: string; findings: ExpectedFinding[] };
      assert.equal(doc.out.split(path.sep).join('/'), block.out, 'the declared output directory');
      // Matched on (rule, severity, path, line, construct) IN ORDER: message text is
      // never compared, and the order is the canonical one the three SDKs share.
      assert.deepEqual(doc.findings.map(shape), block.findings.map(shape), `findings for ${name}`);

      // `roles` is the layout's role map (which directory each role NAMES), and
      // `present`/`absent` say which of them a given run establishes: a `--strict`
      // run names the export role and deliberately writes nothing at it.
      const absent = new Set((block.layout?.absent ?? []).map((p) => p.replace(/\/+$/, '')));
      for (const [role, roleDir] of Object.entries(block.layout?.roles ?? {})) {
         const rel = roleDir.replace(/\/+$/, '');
         const abs = path.join(dir, ...rel.split('/'));
         if (absent.has(rel)) continue;
         assert.ok(fs.existsSync(abs) && fs.statSync(abs).isDirectory(), `role ${role} established at ${roleDir}`);
      }
      for (const rel of block.layout?.present ?? []) {
         assert.ok(
            fs.existsSync(path.join(dir, ...rel.replace(/\/+$/, '').split('/'))),
            `present after the run: ${rel}`,
         );
      }
      for (const rel of block.layout?.absent ?? []) {
         assert.ok(!fs.existsSync(path.join(dir, ...rel.replace(/\/+$/, '').split('/'))), `never created: ${rel}`);
      }
      for (const [rel, before] of preservedBefore) {
         assert.equal(fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8'), before, `byte-identical: ${rel}`);
      }

      // --- the golden tree -----------------------------------------------------
      const out = path.join(dir, ...block.out.split('/'));

      // The chrome page's conditional content, as substrings: what a manifest value
      // put into the generated <style>, and what a refused one must have left out.
      // A named substring, not the whole file, so the assertion says which decision
      // it pins; the golden tree stays the exhaustive byte contract.
      if (block.indexHtml) {
         const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
         for (const needle of block.indexHtml.contains ?? []) {
            assert.ok(html.includes(needle), `${name}: index.html carries ${JSON.stringify(needle)}`);
         }
         for (const needle of block.indexHtml.absent ?? []) {
            assert.ok(!html.includes(needle), `${name}: index.html must not carry ${JSON.stringify(needle)}`);
         }
      }
      if (block.goldenTree.status === 'none') {
         assert.ok(!fs.existsSync(out), 'a run that writes no export tree has nothing to bake');
      }
      if (block.goldenTree.status === 'baked') {
         const contentDir = goldenPath(path.join(fixturesDir, name), block.goldenTree.contentDir!);
         const manifestFile = goldenPath(path.join(fixturesDir, name), block.goldenTree.manifest!);
         const written = filesUnder(out);
         const inContent = written.filter((f) => f.startsWith('content/'));
         const outside = written.filter((f) => !f.startsWith('content/'));

         // The committed bytes ARE the export's content tree: same paths, same bytes,
         // in both directions, so a file that appears or disappears fails here.
         assert.deepEqual(
            inContent.map((f) => f.slice('content/'.length)),
            filesUnder(contentDir),
            `${name}: the golden content tree lists exactly what the export wrote`,
         );
         for (const rel of filesUnder(contentDir)) {
            assert.deepEqual(
               fs.readFileSync(path.join(out, 'content', ...rel.split('/'))),
               fs.readFileSync(path.join(contentDir, ...rel.split('/'))),
               `${name}: exported bytes differ from the golden for content/${rel}`,
            );
         }
         // The route list the boot script reads names exactly the markdown the content
         // tree carries, so live and exported cannot disagree about what exists.
         const listed = JSON.parse(fs.readFileSync(path.join(contentDir, '_routes.json'), 'utf8')) as {
            routes: string[];
         };
         assert.deepEqual(
            [...listed.routes].sort(),
            filesUnder(contentDir).filter((rel) => path.extname(rel).toLowerCase() === '.md'),
            `${name}: content/_routes.json lists exactly the markdown under content/`,
         );

         // Everything else (chrome, vendored assets, fonts) by digest and size. The
         // two sets are disjoint by construction and exhaustive by this comparison.
         const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as {
            version: number;
            files: Record<string, { sha256: string; size: number }>;
         };
         assert.equal(manifest.version, 1, 'the manifest states its version');
         assert.deepEqual(
            Object.keys(manifest.files),
            outside,
            `${name}: the manifest pins every file outside content/`,
         );
         for (const rel of outside) {
            const bytes = fs.readFileSync(path.join(out, ...rel.split('/')));
            assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), manifest.files[rel].sha256, rel);
            assert.equal(bytes.length, manifest.files[rel].size, `${rel} size`);
         }
      }

      // --- idempotency ---------------------------------------------------------
      if (block.rerun?.byteIdentical) {
         const afterFirst = snapshot(dir);
         await quiet(() => run([...args, '--root', dir, '--json']));
         assert.deepEqual(
            [...snapshot(dir).entries()].sort(),
            [...afterFirst.entries()].sort(),
            'a second run is a byte-level no-op across the whole working tree',
         );
      }
   });
}
