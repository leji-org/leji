#!/usr/bin/env node
// The English markup-identity check. Every page carries the shared stylesheet, inlined in
// `<style>` blocks and linked as content-hashed chunks, so a CSS change made for one
// translated component moves the bytes of every English page even when no English element
// changed. This compares two builds page by page with the inlined blocks elided and the
// asset hashes removed, which leaves the part of an English page that is its contract, and
// reports the stylesheets separately as rules added and removed, so a style change reads as
// a style change rather than as every page changing.
//
//    node packages/site/test/markup-identity.ts <distA> <distB> [--all]
//       [--allow-scoped-attribute-on <selector>[,<selector>...]] [--allow-link-order]
//
// The English pages are compared by default; `--all` adds the translated ones. Exit 1 when
// any compared page's markup differs, 2 when the arguments, a build, or a stylesheet a page
// links cannot be read, and 0 otherwise.
//
// Every attribute difference fails by default, the scoped-style one included: a page or
// component with a `<style>` block stamps each element of its own template with a bare
// `data-astro-cid-<hash>`, and that attribute is what its rules select on. Moving a shell
// between component files moves the attribute off exactly the elements that moved and off
// no other, so `--allow-scoped-attribute-on` disregards it, in both builds, on the start
// tags the named selectors match and nowhere else. A selector is one compound: an optional
// tag name, an optional `#id` and any number of `.class`es (`main#content`,
// `div.doc-shell`), matched against the tag's own name, `id` and `class`. Every other
// attribute on those elements, the attribute on every other element, and the rules still
// compare as they do without the flag.
//
// A page's stylesheet links compare in order by default. The build orders them by how deep
// each stylesheet's component sits in the import graph, so the same move can reorder the
// links of a page whose elements and stylesheets are unchanged. `--allow-link-order` compares
// each page's `<link rel="stylesheet">` tags, asset hashes removed, as a set: they are sorted
// into the places the page's links hold, so only their order among themselves is disregarded;
// a link added, dropped or changed in any attribute still differs, and so does any other markup
// between them. The rules still compare as they do without it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const STYLE_BLOCK = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
/** A start tag, its attributes read past quoted values so a `>` inside one does not end it. */
const START_TAG = /<([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
/** The scoped-style attribute, emitted bare (an empty value reads the same), or a quoted
 *  value passed through untouched so a value that mentions the attribute never matches. */
const SCOPED_ATTRIBUTE = /("[^"]*"|'[^']*')|\sdata-astro-cid-[a-z0-9]+(?:="")?(?=[\s/]|$)/g;
const SELECTOR = /^([a-z][a-z0-9-]*)?(?:#([A-Za-z_][\w-]*))?((?:\.[A-Za-z_-][\w-]*)*)$/;
/** A content-hashed build asset: the build emits every file under `/_astro/` as
 *  `<name>.<hash>.<ext>`, the hash eight characters of `[A-Za-z0-9_-]`
 *  (`/_astro/zh-hans.Bp0hkgqF.css`), so the reference moves whenever the file's content
 *  does. The markup is compared with the hash removed, and the stylesheets behind the
 *  references are compared as rules. */
const HASHED_ASSET = /(\/_astro\/[^"'\s?#)]+?)\.[A-Za-z0-9_-]{8}(\.[a-z0-9]+)(?=["'\s?#)]|$)/g;
const LINK = /<link\b[^>]*>/gi;
const ATTRIBUTE = /\s([a-z-]+)=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

/** The page with every inlined `<style>` block removed. */
export function elideStyles(html: string): string {
   return html.replace(STYLE_BLOCK, '');
}

/** The inlined blocks as a set of `selector { declarations }` rules, a rule inside an
 *  at-rule written with its at-rule around it, whitespace and comments normalized away. */
export function styleRules(html: string): Set<string> {
   const rules = new Set<string>();
   for (const [, css] of html.matchAll(STYLE_BLOCK)) collectRules(css, [], rules);
   return rules;
}

function linkAttributes(tag: string): Map<string, string | undefined> {
   return new Map(
      [...tag.matchAll(ATTRIBUTE)].map(([, name, ...value]) => [
         name.toLowerCase(),
         value.find((v) => v !== undefined),
      ]),
   );
}

function isStylesheet(attributes: Map<string, string | undefined>): boolean {
   return attributes.get('rel')?.toLowerCase().split(/\s+/).includes('stylesheet') ?? false;
}

/** The stylesheets a page links from its own build: root-relative, `/_astro/<file>.css`. */
function linkedStylesheets(html: string): string[] {
   return [...html.matchAll(LINK)].flatMap(([tag]) => {
      const attributes = linkAttributes(tag);
      const href = attributes.get('href');
      return isStylesheet(attributes) && href?.startsWith('/') && !href.startsWith('//') ? [href] : [];
   });
}

/** The markup with its stylesheet links sorted into the places they hold, so two pages
 *  linking the same set in another order read the same. */
function sortStylesheetLinks(html: string): string {
   const stylesheet = (tag: string) => isStylesheet(linkAttributes(tag));
   const sorted = [...html.matchAll(LINK)]
      .map(([tag]) => tag)
      .filter(stylesheet)
      .sort();
   let next = 0;
   return html.replace(LINK, (tag) => (stylesheet(tag) ? sorted[next++] : tag));
}

interface Selector {
   text: string;
   tag?: string;
   id?: string;
   classes: string[];
}

/** The flag's value as compound selectors, or null when it names none or one outside the
 *  grammar. */
function parseSelectors(value: string | undefined): Selector[] | null {
   if (value === undefined || value === '' || value.startsWith('-')) return null;
   const selectors: Selector[] = [];
   for (const text of value.split(',')) {
      const match = SELECTOR.exec(text);
      if (!text || !match) return null;
      const [, tag, id, classes] = match;
      selectors.push({ text, tag, id, classes: classes.split('.').filter(Boolean) });
   }
   return selectors;
}

/** The markup with the scoped-style attribute removed from every start tag a selector
 *  matches, and from no other. */
function disregardScopedAttribute(html: string, selectors: Selector[]): string {
   return html.replace(START_TAG, (tag, name: string, attributes: string) => {
      const values = new Map(
         [...attributes.matchAll(ATTRIBUTE)].map(([, attribute, ...value]) => [
            attribute.toLowerCase(),
            value.find((v) => v !== undefined) ?? '',
         ]),
      );
      const classes = new Set((values.get('class') ?? '').split(/\s+/).filter(Boolean));
      const matched = selectors.some(
         (s) =>
            (s.tag === undefined || s.tag === name.toLowerCase()) &&
            (s.id === undefined || s.id === values.get('id')) &&
            s.classes.every((c) => classes.has(c)),
      );
      if (!matched) return tag;
      return `<${name}${attributes.replace(SCOPED_ATTRIBUTE, (_, quoted?: string) => quoted ?? '')}>`;
   });
}

/** Where a string, a comment, or a parenthesized group that starts at `start` ends, so a
 *  `;` or a brace inside one (`content: "}"`, an unquoted data URL) never splits a rule. */
function skip(css: string, start: number): number {
   const open = css[start];
   if (open === '/') {
      const end = css.indexOf('*/', start + 2);
      return end < 0 ? css.length : end + 2;
   }
   let depth = 0;
   for (let i = start; i < css.length; i++) {
      const ch = css[i];
      if (ch === '\\') i++;
      else if (open !== '(') {
         if (i > start && ch === open) return i + 1;
      } else if (ch === '"' || ch === "'") i = skip(css, i) - 1;
      else if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) return i + 1;
   }
   return css.length;
}

function opensSkip(css: string, i: number): boolean {
   return css[i] === '"' || css[i] === "'" || css[i] === '(' || (css[i] === '/' && css[i + 1] === '*');
}

/** The index of the `}` that closes the block opened at `start`. */
function blockEnd(css: string, start: number): number {
   let depth = 0;
   for (let i = start; i < css.length; i++) {
      if (opensSkip(css, i)) i = skip(css, i) - 1;
      else if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) return i;
   }
   return css.length;
}

function collectRules(css: string, context: string[], rules: Set<string>): void {
   const declarations: string[] = [];
   let buffer = '';
   let nested = false;
   const flush = () => {
      const text = buffer.replace(/\s+/g, ' ').trim();
      if (text) declarations.push(text);
      buffer = '';
   };
   for (let i = 0; i < css.length; i++) {
      const ch = css[i];
      if (opensSkip(css, i)) {
         const end = skip(css, i);
         buffer += ch === '/' ? ' ' : css.slice(i, end);
         i = end - 1;
      } else if (ch === ';') flush();
      else if (ch === '{') {
         const end = blockEnd(css, i);
         const prelude = buffer.replace(/\s+/g, ' ').trim();
         buffer = '';
         collectRules(css.slice(i + 1, end), [...context, prelude], rules);
         nested = true;
         i = end;
      } else if (ch !== '}') buffer += ch;
   }
   flush();
   // A statement at the top level (`@import`) is a rule of its own.
   if (context.length === 0) for (const statement of declarations) rules.add(statement);
   else if (declarations.length > 0 || !nested) {
      let rule = declarations.join('; ');
      for (const prelude of [...context].reverse()) rule = rule ? `${prelude} { ${rule} }` : `${prelude} {}`;
      rules.add(rule);
   }
}

/** Every built page, repo-style relative to the build: `quickstart/index.html`. */
function builtPages(dist: string, dir = dist): string[] {
   return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return builtPages(dist, full);
      return entry.name === 'index.html' || entry.name === '404.html'
         ? [path.relative(dist, full).split(path.sep).join('/')]
         : [];
   });
}

/** The roster, read from its declaration: the registry module resolves its imports and
 *  globs through the site's bundler, so plain Node cannot import it. */
function locales(): Set<string> {
   const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'i18n.ts');
   const declaration = /export const LOCALES = \[([^\]]*)\]/.exec(fs.readFileSync(file, 'utf8'));
   if (!declaration) throw new Error('packages/site/src/i18n.ts no longer declares LOCALES');
   return new Set([...declaration[1].matchAll(/'([a-z0-9-]+)'/g)].map((match) => match[1]));
}

/** A short excerpt of both pages at the first character where they part. */
function firstDifference(a: string, b: string): string {
   let i = 0;
   while (i < a.length && i < b.length && a[i] === b[i]) i++;
   const around = (text: string) => JSON.stringify(text.slice(Math.max(0, i - 40), i + 60));
   return `at ${i}: ${around(a)} vs ${around(b)}`;
}

function compare(args: string[]): number {
   const usage = () => {
      console.error(
         'usage: node packages/site/test/markup-identity.ts <distA> <distB> [--all] [--allow-scoped-attribute-on <selector>[,<selector>...]] [--allow-link-order]',
      );
      return 2;
   };
   let all = false;
   let linkOrder = false;
   const allowed: Selector[] = [];
   const dists: string[] = [];
   for (let i = 0; i < args.length; i++) {
      if (args[i] === '--all') all = true;
      else if (args[i] === '--allow-link-order') linkOrder = true;
      else if (args[i] === '--allow-scoped-attribute-on') {
         const selectors = parseSelectors(args[++i]);
         if (!selectors) return usage();
         allowed.push(...selectors);
      } else dists.push(args[i]);
   }
   if (dists.length !== 2 || dists.some((arg) => arg.startsWith('-'))) return usage();
   const elided = [
      'inlined styles elided',
      ...(linkOrder ? ['the stylesheet links compared as a set'] : []),
      ...(allowed.length > 0
         ? [`the scoped-style attribute disregarded on ${allowed.map((s) => s.text).join(', ')}`]
         : []),
   ].join(', ');
   const roster = locales();
   const compared = (page: string) => all || !roster.has(page.split('/')[0]);
   const listed: Set<string>[] = [];
   for (const dist of dists) {
      let found: string[];
      try {
         found = builtPages(dist).filter(compared);
      } catch (error) {
         console.error(`${dist}: cannot read the build (${(error as Error).message})`);
         return 2;
      }
      if (found.length === 0) {
         console.error(`${dist}: no pages to compare`);
         return 2;
      }
      listed.push(new Set(found));
   }

   // A page's comparable form: its markup with inlined styles elided, asset hashes removed
   // and, under the allowances, the scoped-style attribute dropped from the named elements
   // and the stylesheet links sorted; and its rules, inlined and linked. Each linked file is
   // parsed once per build.
   const linked = new Map<string, Set<string>>();
   const read = (dist: string, page: string) => {
      const html = fs.readFileSync(path.join(dist, page), 'utf8');
      const rules = styleRules(html);
      for (const href of linkedStylesheets(html)) {
         const file = path.join(dist, href.split(/[?#]/)[0]);
         if (!linked.has(file)) {
            if (!fs.existsSync(file)) throw new Error(`${dist}: ${page} links ${href}, which the build does not have`);
            const sheet = new Set<string>();
            collectRules(fs.readFileSync(file, 'utf8'), [], sheet);
            linked.set(file, sheet);
         }
         for (const rule of linked.get(file)!) rules.add(rule);
      }
      let markup = elideStyles(html).replace(HASHED_ASSET, '$1$2');
      if (allowed.length > 0) markup = disregardScopedAttribute(markup, allowed);
      if (linkOrder) markup = sortStylesheetLinks(markup);
      return { markup, rules };
   };

   const [distA, distB] = dists;
   const differing: string[] = [];
   const removed = new Map<string, number>();
   const added = new Map<string, number>();
   const pages = [...new Set([...listed[0], ...listed[1]])].sort();
   for (const page of pages) {
      if (!listed[1].has(page) || !listed[0].has(page)) {
         differing.push(`${page}: only in ${listed[0].has(page) ? distA : distB}`);
         continue;
      }
      let a: ReturnType<typeof read>, b: ReturnType<typeof read>;
      try {
         [a, b] = [read(distA, page), read(distB, page)];
      } catch (error) {
         console.error((error as Error).message);
         return 2;
      }
      if (a.markup !== b.markup) differing.push(`${page}: markup differs ${firstDifference(a.markup, b.markup)}`);
      const [rulesA, rulesB] = [a.rules, b.rules];
      for (const rule of rulesA) if (!rulesB.has(rule)) removed.set(rule, (removed.get(rule) ?? 0) + 1);
      for (const rule of rulesB) if (!rulesA.has(rule)) added.set(rule, (added.get(rule) ?? 0) + 1);
   }

   for (const [sign, rules] of [
      ['-', removed],
      ['+', added],
   ] as const) {
      for (const [rule, count] of [...rules].sort()) console.log(`${sign} ${rule}  (${count} page(s))`);
   }
   if (differing.length > 0) {
      for (const line of differing) console.error(line);
      console.error(`\n${differing.length} of ${pages.length} page(s) differ in markup with ${elided}`);
      return 1;
   }
   console.log(
      `markup identity: ${pages.length} page(s) identical with ${elided}; ${removed.size} rule(s) removed, ${added.size} added`,
   );
   return 0;
}

// Guarded so the test can import the two functions above, and compared by path rather
// than through `import.meta.main`, as the site's other scripts do.
const invokedDirectly =
   process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(compare(process.argv.slice(2)));
