import { parse } from '@astrojs/compiler-rs';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cjkSpacingFindings, endsText } from '../src/cjk-spacing.ts';

// Full-width punctuation already carries its own trailing space, so a Latin space
// after it shows as a gap in the ja and zh-hans pages. The build compresses template
// whitespace JSX-style: a line break next to an element renders nothing, but an
// explicit `{' '}` renders one space, and so does a literal space inside a line. The
// formatter wraps `{' '}` across three lines when the line runs long, which is why
// this is a scan of the sources rather than a grep someone remembers to run. The
// templates are read with the parser Astro builds them with, so a tag, an attribute
// value or an expression is found where the build finds it.
//
// The file checks both spacing conventions the two locales follow: no space after a
// full-width mark, and one space between CJK text and a Latin term wherever they touch.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(testDir, '..', 'src');
const pagesDir = path.join(srcDir, 'pages');
const contentDir = path.join(srcDir, 'content', 'i18n');
const fixturesDir = path.join(testDir, 'fixtures', 'cjk-latin-spacing');
const LOCALES = ['ja', 'zh-hans'];

const MARKS = '。、，：；！？）「」';
/** A mark followed on the same line by a space or tab and then something that renders. */
const LITERAL_SPACE = new RegExp(`[${MARKS}][ \\t]+(?=\\S)`, 'g');

function astroFiles(dir: string): string[] {
   return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return astroFiles(full);
      return entry.name.endsWith('.astro') ? [full] : [];
   });
}

/** A tag, an expression in the page or a comment, by where it sits in the source. What
 *  lies between two of them is text. `space` is a `{' '}` in any quote form. A fragment,
 *  `<>` or a `Fragment` without `set:html` or `set:text`, renders nothing of its own, as a
 *  comment does: its children sit in the line, and a line break beside its tags is dropped
 *  as beside a tag. A `Fragment` that sets its content ends the text, as any other
 *  component does, since what it renders is not in the template. */
interface Token {
   kind: 'tag' | 'fragment' | 'space' | 'expression' | 'comment';
   name: string;
   start: number;
   end: number;
}

/** A template as Astro's parser reads it: the source with everything that is not page
 *  text blanked, line breaks kept, and its tokens in order. Frontmatter, style, script and
 *  preformatted elements and attribute values (a page title's ` · Leji` suffix is not page
 *  text) are blanked whole. A comment keeps its delimiters and an expression its braces,
 *  so a run of text ends at them, and nothing inside them is kept unless the expression is
 *  a string. Markup inside an expression is not read. */
function readTemplate(source: string): { text: string; tokens: Token[] } {
   const { ast, diagnostics } = parse(source);
   const errors = diagnostics.filter((d) => d.severity === 'error');
   if (errors.length) throw new Error(`the parser cannot read the template: ${JSON.stringify(errors)}`);
   const blanks: [number, number][] = [];
   const tokens: Token[] = [];
   const walk = (node: any) => {
      if (node.type === 'AstroComment') {
         blanks.push([node.start + '<!--'.length, node.end - '-->'.length]);
         tokens.push({ kind: 'comment', name: '', start: node.start, end: node.end });
      } else if (node.type === 'JSXExpressionContainer') {
         const { expression: e } = node;
         const value =
            e.type === 'Literal'
               ? e.value
               : e.type === 'TemplateLiteral' && !e.expressions.length
                 ? e.quasis[0].value.cooked
                 : undefined;
         if (typeof value !== 'string') blanks.push([node.start + 1, node.end - 1]);
         tokens.push({ kind: value === ' ' ? 'space' : 'expression', name: '', start: node.start, end: node.end });
      } else if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
         const open = node.openingElement ?? node.openingFragment;
         const close = node.closingElement ?? node.closingFragment;
         const name = open.name ? source.slice(open.name.start, open.name.end) : '';
         if (['style', 'script', 'pre'].includes(name)) {
            blanks.push([node.start, node.end]);
            return;
         }
         for (const attribute of open.attributes ?? [])
            blanks.push([attribute.name?.end ?? attribute.start, attribute.end]);
         const sets = (open.attributes ?? []).some((attribute: any) =>
            ['set:html', 'set:text'].includes(
               attribute.name ? source.slice(attribute.name.start, attribute.name.end) : '',
            ),
         );
         const kind = node.type === 'JSXFragment' || (name === 'Fragment' && !sets) ? 'fragment' : 'tag';
         tokens.push({ kind, name, start: open.start, end: open.end });
         node.children.forEach(walk);
         if (close) tokens.push({ kind, name, start: close.start, end: close.end });
      }
   };
   if (ast.frontmatter) blanks.push([ast.frontmatter.start, ast.frontmatter.end]);
   ast.body.forEach(walk);
   let text = '';
   let from = 0;
   for (const [start, end] of blanks.sort((a, b) => a[0] - b[0])) {
      text += source.slice(from, start) + source.slice(start, end).replace(/[^\n]/g, ' ');
      from = end;
   }
   return { text: text + source.slice(from), tokens };
}

function lineOf(text: string, index: number): number {
   return text.slice(0, index).split('\n').length;
}

function spacesAfterMarks(source: string): number[] {
   const { text, tokens } = readTemplate(source);
   const lines: number[] = [];
   for (const token of tokens) {
      if (token.kind !== 'space') continue;
      const before = text.slice(0, token.start).trimEnd();
      if (MARKS.includes(before.at(-1) ?? '')) lines.push(lineOf(text, token.start));
   }
   for (const match of text.matchAll(LITERAL_SPACE)) lines.push(lineOf(text, match.index));
   return lines.sort((a, b) => a - b);
}

test('no ja or zh-hans page renders a space after full-width punctuation', () => {
   const hits: string[] = [];
   for (const locale of LOCALES) {
      for (const file of astroFiles(path.join(pagesDir, locale))) {
         const rel = path.relative(pagesDir, file);
         for (const line of spacesAfterMarks(fs.readFileSync(file, 'utf8'))) hits.push(`${rel}:${line}`);
      }
   }
   assert.deepEqual(hits, [], `a space follows full-width punctuation at:\n${hits.join('\n')}`);
});

// A Latin term is a word of ASCII letters or digits, which may carry punctuation inside
// it (`CI`, `2`, `leji.json`, `CC-BY-4.0`), or a code span; a link or emphasis counts as
// the term its text begins or ends with. No space is wanted beside full-width
// punctuation, inside a code span, or beside an ideographic space, so only a CJK letter
// next to a term is a boundary.

/** A CJK letter: Han, the two kana, and the prolonged sound mark. */
const CJK_LETTER = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]$/u;
const ASCII_GRAPHIC = /^[!-~]$/;
/** Which tags end the text on either side is the built-page check's own rule, a `span`
 *  with a class among them. A component, and an expression other than `{' '}`, end it
 *  too. */
/** The unit that ends a line of text; rendered whitespace is always one space. An
 *  entity outside the table below is a symbol, and ends a term the same way. */
const BREAK = '\n';
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
for (const name of ['nbsp', 'ensp', 'emsp', 'thinsp']) ENTITIES[name] = ' ';
const ENTITY = /&([A-Za-z]+|#[0-9]+|#x[0-9A-Fa-f]+);/y;

/** One rendered character, the line it comes from, and the code span it sits in (0 for
 *  none). A space in a spec document that touches an emphasis marker is `pad`. */
interface Unit {
   ch: string;
   line: number;
   code: number;
   pad?: boolean;
}

interface Tight {
   line: number;
   side: 'before' | 'after';
   term: string;
}

function decode(name: string): string {
   if (name.startsWith('#x')) return String.fromCodePoint(parseInt(name.slice(2), 16));
   if (name.startsWith('#')) return String.fromCodePoint(parseInt(name.slice(1), 10));
   return ENTITIES[name] ?? BREAK;
}

/** A page as the reader gets it. The build drops whitespace that holds a line break
 *  where it meets a tag or an expression, and renders every other run of whitespace,
 *  a line break inside a run of text included, as one space. */
function templateUnits(source: string): Unit[] {
   const { text, tokens } = readTemplate(source);
   const units: Unit[] = [];
   const codes: number[] = [];
   const spanClasses: boolean[] = [];
   let spans = 0;
   let line = 1;
   const push = (ch: string) => units.push({ ch, line, code: codes.at(-1) ?? 0 });
   const pushText = (start: number, end: number) => {
      for (let i = start; i < end; ) {
         const space = /\s+/y;
         space.lastIndex = i;
         const run = space.exec(text);
         if (run) {
            const edge = i === start || space.lastIndex === end;
            if (!(edge && run[0].includes('\n'))) push(' ');
            line += run[0].split('\n').length - 1;
            i = space.lastIndex;
            continue;
         }
         ENTITY.lastIndex = i;
         const entity = ENTITY.exec(text);
         const ch = entity ? decode(entity[1]) : String.fromCodePoint(text.codePointAt(i)!);
         push(ch);
         i += entity ? entity[0].length : ch.length;
      }
   };
   let start = 0;
   for (const { kind, name, start: from, end } of tokens) {
      pushText(start, from);
      const token = text.slice(from, end);
      if (kind === 'tag') {
         if (name === 'code' && !token.endsWith('/>')) {
            if (token.startsWith('</')) codes.pop();
            else codes.push(++spans);
         }
         if (endsText(name, token, spanClasses)) push(BREAK);
      } else if (kind === 'space' || kind === 'expression') {
         push(kind === 'space' ? ' ' : BREAK);
      }
      line += token.split('\n').length - 1;
      start = end;
   }
   pushText(start, text.length);
   return units;
}

/** A spec document as the reader gets it, outside its frontmatter and fenced blocks.
 *  Each line is read alone: a soft line break renders as whitespace. */
function markdownUnits(source: string): Unit[] {
   const units: Unit[] = [];
   let spans = 0;
   let fence = '';
   const lines = source.split('\n');
   const body = lines[0] === '---' ? lines.indexOf('---', 1) + 1 : 0;
   lines.forEach((raw, index) => {
      const line = index + 1;
      const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1].slice(0, 3) ?? '';
      if (index < body || fence || marker) {
         if (index >= body && marker && (!fence || marker === fence)) fence = fence ? '' : marker;
         return;
      }
      const push = (ch: string, code = 0, pad = false) => units.push({ ch, line, code, pad });
      const text = raw.replace(/^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)?/, '');
      for (let i = 0; i < text.length; ) {
         const rest = text.slice(i);
         const ticks = /^`+/.exec(rest)?.[0];
         const close = ticks ? rest.indexOf(ticks, ticks.length) : -1;
         const link = /^\]\([^)]*\)|^\]\[[^\]]*\]/.exec(rest)?.[0];
         const html = /^<!--.*?-->|^<\/?[A-Za-z][^>]*>/.exec(rest)?.[0];
         const autolink = /^<([a-z]+:[^>\s]+)>/.exec(rest);
         const image = /^!\[[^\]]*\]\([^)]*\)/.exec(rest)?.[0];
         ENTITY.lastIndex = i;
         const entity = ENTITY.exec(text);
         if (ticks && close > 0) {
            spans++;
            for (const ch of rest.slice(ticks.length, close).trim()) push(ch, spans);
            i += close + ticks.length;
         } else if (autolink) {
            for (const ch of autolink[1]) push(ch);
            i += autolink[0].length;
         } else if (image) {
            push(BREAK);
            i += image.length;
         } else if (link || html) {
            i += (link ?? html)!.length;
         } else if (entity) {
            push(decode(entity[1]));
            i += entity[0].length;
         } else if (rest[0] === '\\' && rest.length > 1) {
            push(rest[1]);
            i += 2;
         } else {
            const ch = String.fromCodePoint(rest.codePointAt(0)!);
            const word = /[A-Za-z0-9]/;
            const inWord = ch === '_' && word.test(text[i - 1] ?? '') && word.test(text[i + 1] ?? '');
            if (ch === '|') push(BREAK);
            else if (/\s/.test(ch)) push(' ', 0, '*_'.includes(text[i - 1] ?? '') || '*_'.includes(text[i + 1] ?? ''));
            else if (!'*_[]'.includes(ch) || inWord) push(ch);
            i += ch.length;
         }
      }
      push(BREAK);
   });
   return units;
}

/** The term a run of units starts (`step` 1) or ends (`step` -1) at `k`, if one does. */
function termAt(units: Unit[], k: number, step: 1 | -1): string | undefined {
   const first = units[k];
   const within = (u: Unit) => (first.code ? u.code === first.code : !u.code && ASCII_GRAPHIC.test(u.ch));
   if (!first || !within(first)) return undefined;
   const chars: string[] = [];
   for (let j = k; units[j] && within(units[j]); j += step) chars.push(units[j].ch);
   const term = (step === 1 ? chars : chars.reverse()).join('');
   return first.code || /[A-Za-z0-9]/.test(term) ? term : undefined;
}

/** Every place a CJK letter touches a Latin term, on the line the missing space
 *  belongs to; the side says whether it is missing before the term or after it. */
function tightBoundaries(units: Unit[]): Tight[] {
   const isCjk = (u: Unit) => !u.code && CJK_LETTER.test(u.ch);
   const found: Tight[] = [];
   for (let k = 1; k < units.length; k++) {
      const line = units[k - 1].line;
      const before = isCjk(units[k - 1]) ? termAt(units, k, 1) : undefined;
      const after = isCjk(units[k]) ? termAt(units, k - 1, -1) : undefined;
      if (before) found.push({ line, side: 'before', term: before });
      if (after) found.push({ line, side: 'after', term: after });
   }
   return found;
}

/** Every line of a spec document where a space follows a full-width mark as the reader
 *  gets it. The emphasis-gap plugin deletes the space Markdown forces beside emphasis
 *  when CJK text or full-width punctuation follows, so only a space it keeps is listed. */
function markdownSpacesAfterMarks(source: string): number[] {
   const units = markdownUnits(source);
   const lines: number[] = [];
   for (let k = 1; k < units.length; k++) {
      if (units[k - 1].code || !MARKS.includes(units[k - 1].ch) || units[k].ch !== ' ') continue;
      let next = k;
      while (units[next]?.ch === ' ') next++;
      const following = units[next];
      if (!following || following.ch === BREAK) continue;
      const padding = units.slice(k, next).some((u) => u.pad);
      const fullWidthMark = /^\p{P}$/u.test(following.ch) && !ASCII_GRAPHIC.test(following.ch);
      const cjk = !following.code && (CJK_LETTER.test(following.ch) || fullWidthMark);
      if (!(padding && cjk)) lines.push(units[k - 1].line);
   }
   return lines;
}

function listed(file: string, units: (source: string) => Unit[]): string[] {
   const rel = path.relative(srcDir, file);
   const found = tightBoundaries(units(fs.readFileSync(file, 'utf8')));
   return found.map(({ line, side, term }) => `${rel}:${line} ${side} ${term}`);
}

test('ja and zh-hans text keeps one space between CJK text and a Latin term', () => {
   const hits: string[] = [];
   for (const locale of LOCALES) {
      for (const file of astroFiles(path.join(pagesDir, locale))) hits.push(...listed(file, templateUnits));
      const specDir = path.join(contentDir, locale, 'spec');
      for (const name of fs.readdirSync(specDir).filter((n) => n.endsWith('.md'))) {
         hits.push(...listed(path.join(specDir, name), markdownUnits));
      }
   }
   assert.deepEqual(hits, [], `CJK text touches a Latin term with no space at:\n${hits.join('\n')}`);
});

test('no ja or zh-hans spec document renders a space after full-width punctuation', () => {
   const hits: string[] = [];
   for (const locale of LOCALES) {
      const specDir = path.join(contentDir, locale, 'spec');
      for (const name of fs.readdirSync(specDir).filter((n) => n.endsWith('.md'))) {
         const file = path.join(specDir, name);
         const rel = path.relative(srcDir, file);
         for (const line of markdownSpacesAfterMarks(fs.readFileSync(file, 'utf8'))) hits.push(`${rel}:${line}`);
      }
   }
   assert.deepEqual(hits, [], `a space follows full-width punctuation at:\n${hits.join('\n')}`);
});

test('the CJK and Latin spacing check finds both tight forms and passes the spaced page', () => {
   const read = (name: string) => templateUnits(fs.readFileSync(path.join(fixturesDir, name), 'utf8'));
   const tight = tightBoundaries(read('tight.astro')).map(({ line, side, term }) => `${line} ${side} ${term}`);
   assert.deepEqual(tight, ['2 before leji.json', '3 after Leji']);
   assert.deepEqual(tightBoundaries(read('spaced.astro')), []);
});

// Text also reaches a page from strings values, expressions and Markdown rendered in
// frontmatter, which the scans above never read, so the site build reads the built pages
// with the same rules. These fixtures are built pages: one breaks each rule, one keeps
// them and carries the text a built page holds outside its reading.

test('the built-page spacing check finds each rule broken and passes the spaced page', () => {
   const read = (name: string) =>
      cjkSpacingFindings(fs.readFileSync(path.join(fixturesDir, name), 'utf8'), { route: '/ja/fixture/' });
   assert.deepEqual(
      read('built-tight.html').map(({ route, rule }) => `${route} ${rule}`),
      [
         '/ja/fixture/ no space before the Latin term "leji.json"',
         '/ja/fixture/ no space after the Latin term "Leji"',
         '/ja/fixture/ a space after the full-width mark "。"',
         '/ja/fixture/ a space after the full-width mark "。"',
         '/ja/fixture/ an emphasis marker shown as "**"',
         '/ja/fixture/ an emphasis marker shown as "**"',
         '/ja/fixture/ an emphasis marker shown as "*"',
         '/ja/fixture/ no space before the Latin term "Leji"',
         '/ja/fixture/ no space after the Latin term "Leji"',
         '/ja/fixture/ a space after the full-width mark "。"',
         '/ja/fixture/ no space before the Latin term "Leji"',
         '/ja/fixture/ no space after the Latin term "Leji"',
         '/ja/fixture/ an emphasis marker shown as "**"',
         '/ja/fixture/ an emphasis marker shown as "**"',
         '/ja/fixture/ an emphasis marker shown as "*"',
         '/ja/fixture/ no space before the Latin term "Leji"',
         '/ja/fixture/ no space after the Latin term "Leji"',
         '/ja/fixture/ a space after the full-width mark "。"',
         '/ja/fixture/ an emphasis marker shown as "**"',
         '/ja/fixture/ no space before the Latin term "Leji"',
         '/ja/fixture/ no space after the Latin term "Leji"',
         '/ja/fixture/ a space after the full-width mark "。"',
         '/ja/fixture/ an emphasis marker shown as "**"',
         '/ja/fixture/ no space before the Latin term "Leji"',
         '/ja/fixture/ no space after the Latin term "Leji"',
         '/ja/fixture/ a space after the full-width mark "。"',
         '/ja/fixture/ an emphasis marker shown as "**"',
         '/ja/fixture/ no space before the Latin term "Leji"',
         '/ja/fixture/ no space after the Latin term "Leji"',
      ],
   );
   assert.deepEqual(read('built-spaced.html'), []);
});

test('the source scan reads a bare span as part of its line, ends it at a classed span, and skips a preformatted block', () => {
   const page = [
      '<p>日本<span>Leji</span>文</p>',
      '<p>日本<span title="a class">Leji</span>文</p>',
      '<p>日本<span class:label="x">Leji</span>文</p>',
      '<p>日本<span title={`a class value`}>Leji</span>文</p>',
      '<p>型は<span CLASS="ftype">string</span>必須</p>',
      '<p>型は<span class="ftype">string</span>必須</p>',
      '<p>型は<span class="ftype"><span>string</span></span>必須</p>',
      '<pre>日本Leji文。 次</pre>',
      '',
   ].join('\n');
   const tight = tightBoundaries(templateUnits(page)).map(({ line, side, term }) => `${line} ${side} ${term}`);
   assert.deepEqual(tight, [
      '1 before Leji',
      '1 after Leji',
      '2 before Leji',
      '2 after Leji',
      '3 before Leji',
      '3 after Leji',
      '4 before Leji',
      '4 after Leji',
   ]);
   assert.deepEqual(spacesAfterMarks(page), []);
});

test('the source scan blanks an expression value only inside a tag', () => {
   const read = (page: string) => [
      tightBoundaries(templateUnits(page)).map(({ line, side, term }) => `${line} ${side} ${term}`),
      spacesAfterMarks(page),
   ];
   assert.deepEqual(read("{'={'}\n<p>日本Leji文。 次</p>\n{'}'}\n"), [['2 before Leji', '2 after Leji'], [2]]);
   assert.deepEqual(read('<p title="={">日本Leji文。 次</p>\n<p title="}">x</p>\n'), [
      ['1 before Leji', '1 after Leji'],
      [1],
   ]);
});

test('the source scan ends an attribute expression where the parser does, and reads no markup inside an expression', () => {
   const read = (page: string) => [
      tightBoundaries(templateUnits(page)).map(({ line, side, term }) => `${line} ${side} ${term}`),
      spacesAfterMarks(page),
   ];
   assert.deepEqual(read(`<p title={'="'}>日本Leji文。 次</p>\n<p title={'"'}>x</p>\n`), [
      ['1 before Leji', '1 after Leji'],
      [1],
   ]);
   assert.deepEqual(read(`<p title={1 > 0 ? '日本。 次' : ''}>日本 Leji 文。</p>\n`), [[], []]);
   assert.deepEqual(read(`<p title={() => '日本。 次'}>日本 Leji 文。</p>\n`), [[], []]);
   assert.deepEqual(read(`{true && <p title={'日本。 次'}>日本 Leji 文。</p>}\n`), [[], []]);
});

test('the source scan reads a fragment as its children, in the line', () => {
   const read = (page: string) =>
      tightBoundaries(templateUnits(page)).map(({ line, side, term }) => `${line} ${side} ${term}`);
   assert.deepEqual(read('<p>日<>Leji</>文</p>\n'), ['1 before Leji', '1 after Leji']);
   assert.deepEqual(read('<p>日\n<>Leji</>\n文</p>\n'), ['1 before Leji', '2 after Leji']);
   assert.deepEqual(read('<p>日 <>Leji</> 文</p>\n'), []);
});

test('the source scan reads a named Fragment as its children, unless it sets its content', () => {
   const read = (page: string) =>
      tightBoundaries(templateUnits(page)).map(({ line, side, term }) => `${line} ${side} ${term}`);
   assert.deepEqual(read('<p>日<Fragment>Leji</Fragment>文</p>\n'), ['1 before Leji', '1 after Leji']);
   assert.deepEqual(read('<p>日 <Fragment>Leji</Fragment> 文</p>\n'), []);
   assert.deepEqual(read('<p>日<Fragment set:html={x} />Leji</p>\n'), []);
   assert.deepEqual(read('<p>日<Fragment set:text={x} />Leji</p>\n'), []);
});
