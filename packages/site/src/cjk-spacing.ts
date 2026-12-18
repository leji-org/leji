// The spacing convention of the Chinese and Japanese pages, read from a built page: one
// space between CJK text and a Latin term, no space after a full-width mark, and no
// emphasis marker left showing as `**`. A page's text reaches it from templates, strings
// values, expressions and Markdown, and only the built page shows them together, so the
// site build runs this over every page of the two locales. The rules and the character
// classes are the ones the source scan in `test/cjk-spacing.test.ts` applies.

import { decodeHTML } from 'entities';
import { attributes, withoutClasses } from './class-exclusion.ts';
import { LAYOUT_CLASSES } from './inline-gap.ts';

/** Full-width marks that carry their own trailing space, so none follows them. */
const MARKS = '。、，：；！？）「」';
/** A CJK letter: Han, the two kana, and the prolonged sound mark. */
const CJK_LETTER = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]$/u;
const ASCII_GRAPHIC = /^[!-~]$/;
/** Elements that sit inside a line of text: the phrasing elements that do not break the
 *  line, and `wbr`, which renders nothing. Any other tag, `br` and every block element
 *  among them, ends the text on either side, and so does a `span` with a class. */
export const INLINE = new Set([
   'a',
   'abbr',
   'b',
   'bdi',
   'bdo',
   'cite',
   'code',
   'data',
   'del',
   'dfn',
   'em',
   'i',
   'ins',
   'kbd',
   'mark',
   'q',
   's',
   'samp',
   'small',
   'span',
   'strong',
   'sub',
   'sup',
   'time',
   'u',
   'var',
   'wbr',
]);

/** Whether the tag `token`, named `name`, ends the text on either side of it. A `span`
 *  that carries a class is styled apart, a badge or a part of a row, and ends it; one
 *  without a class sits in the line. A closing `span` answers as its opening tag did,
 *  which `spans` holds for every open `span`. */
export function endsText(name: string, token: string, spans: boolean[]): boolean {
   if (name !== 'span') return !INLINE.has(name);
   if (token.startsWith('</')) return spans.pop() ?? false;
   const classed = attributes(token).has('class');
   if (!token.endsWith('/>')) spans.push(classed);
   return classed;
}
/** The unit that ends a line of text. */
const BREAK = '\n';
/** HTML's whitespace, which renders as one space however long the run. */
const WHITESPACE = /[\t\n\f\r ]+/y;
/** Characters that render as a space although HTML does not collapse them. */
const SPACES = new Set(['\u00a0', '\u2002', '\u2003', '\u2009']);
const TAG = /<(\/?)([A-Za-z][\w:-]*)(?:[^>"']|"[^"]*"|'[^']*')*>/y;
/** The header's language and section menus, which set each link on a line of its own,
 *  so one link's text never meets the next. */
const MENU_CLASSES = ['locale-menu', 'nav-menu'];

/** One rendered character and the inline code element it sits in (0 for none). */
interface Unit {
   ch: string;
   code: number;
}

export interface CjkSpacingFinding {
   route: string;
   rule: string;
   /** About forty characters of rendered text either side of the site. */
   context: string;
}

/** The page's text as the reader gets it. The doctype, comments, the head, script, style
 *  and preformatted blocks, attribute values, elements placed by layout and the menus
 *  are not text. */
function units(html: string): Unit[] {
   let markup = html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<![^>]*>/g, '')
      .replace(/<head\b[\s\S]*?<\/head>/gi, '<br>')
      .replace(/<script\b[\s\S]*?<\/script\b[^>]*>/gi, '<br>')
      .replace(/<style\b[\s\S]*?<\/style>/gi, '<br>')
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, '<br>');
   markup = withoutClasses(markup, [...LAYOUT_CLASSES, ...MENU_CLASSES], '<br>');
   const found: Unit[] = [];
   const codes: number[] = [];
   const spanClasses: boolean[] = [];
   let spans = 0;
   const pushText = (raw: string) => {
      const text = decodeHTML(raw);
      for (let i = 0; i < text.length; ) {
         WHITESPACE.lastIndex = i;
         const run = WHITESPACE.exec(text);
         const ch = run ? ' ' : String.fromCodePoint(text.codePointAt(i)!);
         found.push({ ch: SPACES.has(ch) ? ' ' : ch, code: codes.at(-1) ?? 0 });
         i = run ? WHITESPACE.lastIndex : i + ch.length;
      }
   };
   let start = 0;
   for (let i = markup.indexOf('<'); i >= 0; i = markup.indexOf('<', i + 1)) {
      TAG.lastIndex = i;
      const tag = TAG.exec(markup);
      if (!tag) continue;
      pushText(markup.slice(start, i));
      const [token, slash, name] = tag;
      const lower = name.toLowerCase();
      if (lower === 'code' && !token.endsWith('/>')) {
         if (slash) codes.pop();
         else codes.push(++spans);
      }
      if (endsText(lower, token, spanClasses)) found.push({ ch: BREAK, code: 0 });
      start = TAG.lastIndex;
      i = start - 1;
   }
   pushText(markup.slice(start));
   return found;
}

/** The term a run of units starts (`step` 1) or ends (`step` -1) at `k`, if one does: a
 *  word of ASCII letters or digits, which may carry punctuation inside it, or inline code. */
function termAt(text: Unit[], k: number, step: 1 | -1): string | undefined {
   const first = text[k];
   const within = (u: Unit) => (first.code ? u.code === first.code : !u.code && ASCII_GRAPHIC.test(u.ch));
   if (!first || !within(first)) return undefined;
   const chars: string[] = [];
   for (let j = k; text[j] && within(text[j]); j += step) chars.push(text[j].ch);
   const term = (step === 1 ? chars : chars.reverse()).join('');
   return first.code || /[A-Za-z0-9]/.test(term) ? term : undefined;
}

/** Every place in a built page where its text breaks the CJK spacing convention. */
export function cjkSpacingFindings(html: string, { route }: { route: string }): CjkSpacingFinding[] {
   const text = units(html);
   const shown = text.map((u) => (u.ch === BREAK ? ' ' : u.ch));
   const context = (k: number) =>
      shown
         .slice(Math.max(0, k - 40), k + 40)
         .join('')
         .replace(/ +/g, ' ')
         .trim();
   const found: CjkSpacingFinding[] = [];
   const isCjk = (u: Unit) => !u.code && CJK_LETTER.test(u.ch);
   const beside = (u: Unit | undefined) => !!u && !u.code && (isCjk(u) || `${MARKS}（`.includes(u.ch));
   for (let k = 1; k < text.length; k++) {
      const before = isCjk(text[k - 1]) ? termAt(text, k, 1) : undefined;
      const after = isCjk(text[k]) ? termAt(text, k - 1, -1) : undefined;
      if (before) found.push({ route, rule: `no space before the Latin term "${before}"`, context: context(k) });
      if (after) found.push({ route, rule: `no space after the Latin term "${after}"`, context: context(k) });
      if (!text[k - 1].code && MARKS.includes(text[k - 1].ch) && text[k].ch === ' ') {
         let next = k;
         while (text[next]?.ch === ' ') next++;
         if (text[next] && text[next].ch !== BREAK) {
            found.push({ route, rule: `a space after the full-width mark "${text[k - 1].ch}"`, context: context(k) });
         }
      }
      const star = (j: number) => text[j]?.ch === '*' && !text[j].code;
      if (star(k - 1) && star(k) && !star(k - 2)) {
         found.push({ route, rule: 'an emphasis marker shown as "**"', context: context(k) });
      }
      // A single `*` beside CJK text or a full-width mark is emphasis Markdown did not
      // close. Beside an ASCII character, as in the glob `refs/heads/*`, it is text.
      const ascii = (u: Unit | undefined) => !!u && ASCII_GRAPHIC.test(u.ch);
      if (
         star(k) &&
         !star(k - 1) &&
         !star(k + 1) &&
         (beside(text[k - 1]) || beside(text[k + 1])) &&
         !ascii(text[k - 1]) &&
         !ascii(text[k + 1])
      ) {
         found.push({ route, rule: 'an emphasis marker shown as "*"', context: context(k) });
      }
   }
   return found;
}
