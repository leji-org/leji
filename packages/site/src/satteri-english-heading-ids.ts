// Gives a translated specification document's headings (h2-h4) the English document's
// ids, by position, so a fragment names the same section in every language. Sätteri
// hast plugin, registered just before the heading anchors, which keep an id they find
// and mint one only where none is set; everything else (English documents, pages, the
// repository's READMEs) passes through untouched.

import { defineHastPlugin } from 'satteri';
import { headingOutline, idsByPosition, type OutlineHeading } from './spec-heading-ids';

const HEADINGS = ['h2', 'h3', 'h4'];

/** The locale and document of a translated specification file, read from where it
 *  lives, as the link rewriter reads the locale: `content/i18n/<locale>/spec/<doc>.md`. */
function translatedDocument(fileURL: URL | undefined): { locale: string; doc: string } | undefined {
   const match = fileURL && /\/content\/i18n\/([^/]+)\/spec\/([^/]+)\.md$/.exec(fileURL.pathname);
   return match ? { locale: match[1], doc: match[2] } : undefined;
}

/** `english` is each English document's markdown, keyed by document id. The returned
 *  factory is what the pipeline registers: Sätteri calls it once per document, so the
 *  position count starts again with each one. */
export function satteriEnglishHeadingIds(english: Record<string, string>) {
   const outlines = new Map<string, OutlineHeading[]>();
   const englishOutline = (doc: string) => {
      let outline = outlines.get(doc);
      if (!outline) {
         const source = english[doc];
         if (source === undefined) throw new Error(`no English document for the translated document ${doc}`);
         outline = headingOutline(source);
         outlines.set(doc, outline);
      }
      return outline;
   };
   return () => {
      // Undefined until the first heading decides; null for anything not translated.
      let ids: string[] | null | undefined;
      let next = 0;
      return defineHastPlugin({
         name: 'leji-english-heading-ids',
         element: {
            filter: HEADINGS,
            visit(node, ctx) {
               const translated = ids === null ? undefined : translatedDocument(ctx.fileURL);
               if (!translated) {
                  ids = null;
                  return;
               }
               const { doc, locale } = translated;
               ids ??= idsByPosition(doc, locale, englishOutline(doc), headingOutline(ctx.source));
               if (next === ids.length) {
                  // A markdown heading the line reader did not count, a setext heading
                  // or one inside a list or a quote: the rendered count exceeds the
                  // English one, and the rule says so. A heading written as raw HTML is
                  // never handed to this plugin and gets no id here at all; the site
                  // build's id parity reading is what fails on that one.
                  const rendered = [...headingOutline(ctx.source), { depth: 0, text: '', id: '' }];
                  idsByPosition(doc, locale, englishOutline(doc), rendered);
               }
               ctx.setProperty(node, 'id', ids[next++]);
            },
         },
      });
   };
}
