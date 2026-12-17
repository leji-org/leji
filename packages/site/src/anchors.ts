// A fragment link that names no element scrolls nowhere, and the browser says nothing
// about it; a translated specification page whose headings carry ids other than its
// English page's sends a cited `#requirements` to the top of the page. Neither shows
// in a build, so these read a built page for both, and the site build runs them over
// every page it emits. They read markup in the forms HTML allows for attributes, comments,
// raw-text and RCDATA elements and templates, not only the forms the build writes today,
// so a change to how the build emits them cannot quietly turn the checks off. They follow
// HTML's tokenizer for those constructs and no further: no tree building, no foreign
// content, no character references outside attribute values; a page that leans on more
// than that is read by a parser or not at all.

import { decodeHTMLAttribute } from 'entities';

export interface FragmentFinding {
   route: string;
   /** The fragment as the link writes it, without the `#`, character references decoded. */
   fragment: string;
}

/** HTML's whitespace, the characters it puts between a tag's name and its attributes
 *  and between one attribute and the next. A non-ASCII space is none of them. */
const SPACE = new Set(['\t', '\n', '\f', '\r', ' ']);

/** Elements whose content is text up to their own end tag, never tags or comments: raw
 *  text, and RCDATA, which differs only in decoding references a reader never follows. */
const TEXT_ONLY = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'textarea', 'title']);

/** HTML's tag and attribute names are ASCII case-insensitive: only A to Z fold, so the
 *  folded copy is the page's own length and every position found in it is the page's. */
const asciiLower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** The page with HTML's input preprocessing applied, a CR or a CR LF pair becoming one
 *  LF, and with every NUL replaced by U+FFFD as the tokenizer replaces it in the states
 *  this scanner reads (attribute values among them); the data state's own NUL handling
 *  is not reproduced, since no reading here depends on text. */
const preprocessed = (html: string) => html.replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD');

interface StartTag {
   tag: string;
   attributes: Map<string, string>;
}

/** A tag read from its `<` to its closing `>`: the name lowercased, ending at whitespace,
 *  `/` or `>`, then the attributes, each value double-quoted, single-quoted or unquoted
 *  (an unquoted one runs to whitespace or `>`), decoded by HTML's rules for an attribute
 *  value; a name given twice keeps its first value, as a browser does. Undefined when
 *  the page ends inside the tag, which HTML drops. */
function readTag(html: string, at: number): { tag: StartTag; end: boolean; next: number } | undefined {
   let i = at + 1;
   const end = html[i] === '/';
   if (end) i++;
   let name = '';
   while (i < html.length && !SPACE.has(html[i]) && html[i] !== '/' && html[i] !== '>') name += html[i++];
   const attributes = new Map<string, string>();
   for (;;) {
      while (i < html.length && (SPACE.has(html[i]) || html[i] === '/')) i++;
      if (i >= html.length) return undefined;
      if (html[i] === '>') return { tag: { tag: asciiLower(name), attributes }, end, next: i + 1 };
      let key = html[i++];
      while (i < html.length && !SPACE.has(html[i]) && !'/>='.includes(html[i])) key += html[i++];
      let j = i;
      while (j < html.length && SPACE.has(html[j])) j++;
      let value = '';
      if (html[j] === '=') {
         j++;
         while (j < html.length && SPACE.has(html[j])) j++;
         const quote = html[j];
         if (quote === '"' || quote === "'") {
            const close = html.indexOf(quote, j + 1);
            if (close < 0) return undefined;
            value = html.slice(j + 1, close);
            j = close + 1;
         } else {
            const from = j;
            while (j < html.length && !SPACE.has(html[j]) && html[j] !== '>') j++;
            value = html.slice(from, j);
         }
         i = j;
      }
      key = asciiLower(key);
      if (!attributes.has(key)) attributes.set(key, decodeHTMLAttribute(value));
   }
}

/** Where a comment opened at `at` ends: at `-->` or `--!>`, or at once for `<!-->` and
 *  `<!--->`, which are complete and empty; one left open runs to the end of the page. */
function commentEnd(html: string, at: number): number {
   if (html.startsWith('>', at + 4)) return at + 5;
   if (html.startsWith('->', at + 4)) return at + 6;
   const ends = [html.indexOf('-->', at + 4), html.indexOf('--!>', at + 4)].filter((index) => index >= 0);
   if (ends.length === 0) return html.length;
   const first = Math.min(...ends);
   return first + (html.startsWith('-->', first) ? 3 : 4);
}

/** The next `<name` or `</name` in `lower` from `from` that HTML reads as a tag of that
 *  name, its name followed by whitespace, `/` or `>`. */
function nextNamed(lower: string, open: string, from: number): number {
   for (let at = lower.indexOf(open, from); at >= 0; at = lower.indexOf(open, at + 1)) {
      const after = lower[at + open.length];
      if (after === undefined || SPACE.has(after) || after === '/' || after === '>') return at;
   }
   return -1;
}

/** Where the end tag closing a text-only element begins, its content starting at
 *  `from`, or -1 when the page ends first. A script also follows HTML's escape rule: after
 *  a `<!--`, a `<script` makes the next `</script` return to the escaped state instead of
 *  ending the element; a `-->` returns to script data, and the `</script` after either
 *  ends it. */
function textEnd(lower: string, name: string, from: number): number {
   const close = `</${name}`;
   if (name !== 'script') return nextNamed(lower, close, from);
   let state: 'data' | 'escaped' | 'double' = 'data';
   let at = from;
   for (;;) {
      const candidates: [number, string][] = [];
      if (state === 'data') candidates.push([lower.indexOf('<!--', at), 'escape']);
      else candidates.push([lower.indexOf('-->', at), 'unescape']);
      candidates.push([nextNamed(lower, close, at), 'close']);
      if (state === 'escaped') candidates.push([nextNamed(lower, '<script', at), 'double']);
      const found = candidates.filter(([index]) => index >= 0).sort((a, b) => a[0] - b[0])[0];
      if (!found) return -1;
      const [index, what] = found;
      if (what === 'close' && state !== 'double') return index;
      if (what === 'escape') {
         state = 'escaped';
         // The two dashes of `<!--` can close it again at once, as in `<!-->`.
         at = index + 2;
      } else if (what === 'unescape') {
         state = 'data';
         at = index + 3;
      } else if (what === 'double') {
         state = 'double';
         at = index + 7;
      } else {
         state = 'escaped';
         at = index + close.length;
      }
   }
}

/** The start tags a reader can reach on the page, in order, read in one pass from left
 *  to right as HTML's tokenizer reads these constructs: comments, bogus comments, the
 *  content of text-only elements, and everything inside a template yield nothing, and a
 *  `<` that opens none of a comment, a bogus comment, a start tag or an end tag is text.
 *  A bogus comment opens at `<?`, at `<!` without `--` (a doctype is read the same way,
 *  since it yields nothing either), and at `</` followed by anything but an ASCII letter,
 *  and runs to the next `>`; `</>` is nothing at all. */
function startTags(page: string): StartTag[] {
   const html = preprocessed(page);
   const lower = asciiLower(html);
   const letter = (at: number) => /[a-zA-Z]/.test(html[at] ?? '');
   const bogusEnd = (at: number) => {
      const close = html.indexOf('>', at);
      return close < 0 ? html.length : close + 1;
   };
   const found: StartTag[] = [];
   let depth = 0;
   let at = html.indexOf('<');
   while (at >= 0 && at < html.length) {
      let next = at + 1;
      if (html.startsWith('<!--', at)) {
         next = commentEnd(html, at);
      } else if (html.startsWith('</>', at)) {
         next = at + 3;
      } else if (
         html[at + 1] === '?' ||
         html[at + 1] === '!' ||
         (html[at + 1] === '/' && at + 2 < html.length && !letter(at + 2))
      ) {
         next = bogusEnd(at + 2);
      } else if (letter(at + 1) || (html[at + 1] === '/' && letter(at + 2))) {
         const read = readTag(html, at);
         if (!read) break;
         next = read.next;
         const { tag, end } = read;
         if (end) {
            if (tag.tag === 'template' && depth > 0) depth--;
         } else {
            if (depth === 0) found.push(tag);
            if (tag.tag === 'template') depth++;
            if (TEXT_ONLY.has(tag.tag)) {
               const close = textEnd(lower, tag.tag, next);
               if (close < 0) break;
               next = close;
            }
         }
      }
      at = html.indexOf('<', next);
   }
   return found;
}

function decoded(fragment: string): string {
   try {
      return decodeURIComponent(fragment);
   } catch {
      return fragment;
   }
}

/** Every same-page link (`<a href="#…">`) on a built page whose fragment names no `id`
 *  on that page. A fragment matches written as it is or percent-decoded, as a browser
 *  matches it; a bare `#` names no element and is not read. */
export function fragmentFindings(html: string, { route }: { route: string }): FragmentFinding[] {
   const tags = startTags(html);
   const ids = new Set(tags.flatMap(({ attributes }) => attributes.get('id') ?? []));
   const found: FragmentFinding[] = [];
   for (const { tag, attributes } of tags) {
      const href = attributes.get('href');
      if (tag !== 'a' || !href?.startsWith('#') || href.length === 1) continue;
      const fragment = href.slice(1);
      if (!ids.has(fragment) && !ids.has(decoded(fragment))) found.push({ route, fragment });
   }
   return found;
}

/** The ids the page's `h2`-`h4` headings carry, in document order. A heading with no id
 *  keeps its position as an empty id, so a page cannot pass for another by leaving an
 *  id out. */
export function headingIds(html: string): string[] {
   return startTags(html)
      .filter(({ tag }) => tag === 'h2' || tag === 'h3' || tag === 'h4')
      .map(({ attributes }) => attributes.get('id') ?? '');
}
