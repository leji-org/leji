// Prose must not run into inline code. The build compresses the markup, so a line break
// between text and a following `<code>` renders as nothing: a template that leans on it
// ships "Usestatus" or "reporting.leji.json". The pages carry an explicit space instead,
// and this reads a built page to hold them there. It is the same reading the end-to-end
// inline-spacing check applies to links and emphasis as well, narrowed to `<code>`, so the
// site build can run it over every page rather than over a handful of routes.

import { withoutClasses } from './class-exclusion.ts';

/** Classes whose neighbour is placed by layout, so no space belongs in the text. */
export const LAYOUT_CLASSES = [
   'anchor', // the schema field list's permalink glyph, set in the gutter beside the field name
   'step-num', // the quickstart step number, set beside its step heading
   'doc-seq', // the previous/next bar under a specification page
   'heading-anchor', // the permalink glyph that trails a heading's own text
   'flows', // the rationale figure's line of collaboration modes
   'cta', // the hero's button row, held apart by the flex gap between the buttons
   'sec-edit', // the correction link, whose ::before supplies the separator before it
];

// HTML reads a tag name in any case, so these match `<code>` in any case too.
const CHECKS: { what: string; find: RegExp }[] = [
   // A sentence ending, then the element: "reporting.leji.json".
   { what: 'punctuation running into inline code', find: /[.!?;:,]<code\b/giu },
   // A word ending, then the element: "Usestatus".
   { what: 'a word running into inline code', find: /[\p{L}\p{N}]<code\b/giu },
   // The element ending, then a word: "statusto inspect".
   { what: 'inline code running into a word', find: /<\/code>(?=[\p{L}\p{N}])/giu },
];

export interface InlineGapFinding {
   route: string;
   what: string;
   /** About fifty characters either side of the site, whitespace collapsed. */
   context: string;
}

/** Every place in a built page where text abuts inline code with no space between. */
export function inlineGapFindings(html: string, { route }: { route: string }): InlineGapFinding[] {
   let markup = html
      .replace(/<head\b[\s\S]*?<\/head>/gi, ' ')
      .replace(/<script\b[\s\S]*?<\/script\b[^>]*>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ');
   markup = withoutClasses(markup, LAYOUT_CLASSES, ' ');
   const found: InlineGapFinding[] = [];
   for (const { what, find } of CHECKS) {
      for (const match of markup.matchAll(find)) {
         const from = Math.max(0, match.index - 50);
         found.push({ route, what, context: markup.slice(from, match.index + 50).replace(/\s+/g, ' ') });
      }
   }
   return found;
}
