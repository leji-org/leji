// A translated specification document carries the English document's heading ids, by
// position, so a fragment such as `#requirements` names the same section in every
// language and survives a switch between them. Position is read from the markdown on
// both sides by the one reader below, so "the third heading" means the same thing for
// the English document and for its translation.
//
// Pure and free of the bundler, so the tests load it under plain Node.
import GithubSlugger from 'github-slugger';

/** One `h2`-`h4` heading of a document, in the order it appears. */
export interface OutlineHeading {
   depth: number;
   /** The heading's text with its inline markup stripped. */
   text: string;
   /** The id the site's heading anchors mint from that text. */
   id: string;
}

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;

/** The text a reader sees for a heading's inline markdown: a code span is its code, a
 *  link is its text, and emphasis markers and backslash escapes are dropped. */
function plainText(inline: string): string {
   return inline
      .split(/(`+)([\s\S]*?)\1/)
      .map((part, index) => {
         // `split` with two groups yields [text, ticks, code, text, ticks, code, …].
         if (index % 3 === 1) return '';
         if (index % 3 === 2) return part.replace(/^ (.*) $/, '$1');
         return part
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/(?<![\p{L}\p{N}])[*_]+|[*_]+(?![\p{L}\p{N}])/gu, '')
            .replace(/\\([!-/:-@[-`{-~])/g, '$1');
      })
      .join('')
      .trim();
}

/** The ATX `h2`-`h4` headings of a markdown document outside fenced code, each with
 *  the id a fresh slugger mints for it, which is what the heading anchors do per
 *  document. Frontmatter, when the markdown still carries it, is not read. */
export function headingOutline(markdown: string): OutlineHeading[] {
   const slugger = new GithubSlugger();
   const outline: OutlineHeading[] = [];
   let fence: { char: string; length: number } | undefined;
   for (const line of markdown.replace(FRONTMATTER, '').split(/\r?\n/)) {
      if (fence) {
         const close = new RegExp(`^ {0,3}${fence.char === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`);
         if (close.test(line)) fence = undefined;
         continue;
      }
      const open = FENCE_OPEN.exec(line);
      if (open) {
         fence = { char: open[1][0], length: open[1].length };
         continue;
      }
      const heading = ATX.exec(line);
      if (!heading) continue;
      const depth = heading[1].length;
      if (depth < 2 || depth > 4) continue;
      const text = plainText(heading[2] ?? '');
      outline.push({ depth, text, id: slugger.slug(text) });
   }
   return outline;
}

/** The English ids a translated document's headings take, in order. The two outlines
 *  have to agree in count and in level at every position; otherwise this throws naming
 *  the translated file and the difference, which fails the build that rendered it. */
export function idsByPosition(
   doc: string,
   locale: string,
   english: OutlineHeading[],
   translated: OutlineHeading[],
): string[] {
   const translatedFile = `packages/site/src/content/i18n/${locale}/spec/${doc}.md`;
   const englishFile = `spec/${doc === 'readme' ? 'README' : doc}.md`;
   if (translated.length !== english.length) {
      throw new Error(
         `${translatedFile}: ${translated.length} headings (h2-h4) where ${englishFile} has ${english.length}`,
      );
   }
   translated.forEach((heading, index) => {
      const expected = english[index];
      if (heading.depth !== expected.depth) {
         throw new Error(
            `${translatedFile}: heading ${index + 1} is h${heading.depth} where ${englishFile} has h${expected.depth} ("${expected.text}")`,
         );
      }
   });
   return english.map((heading) => heading.id);
}
