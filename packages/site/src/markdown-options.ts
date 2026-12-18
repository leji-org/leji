import type { SatteriMarkdownProcessorOptions, SatteriProcessorOptions } from '@astrojs/markdown-satteri';
import { satteriMdLinks } from './satteri-md-links';
import { satteriTableScroll } from './satteri-table-scroll';
import { satteriEnglishHeadingIds } from './satteri-english-heading-ids';
import { satteriHeadingAnchors } from './satteri-heading-anchors';
import { satteriCjkGap } from './satteri-cjk-gap';
import lejiSyntaxTheme from './styles/shiki-leji.json';

// The English specification documents, keyed by document id (`README.md` is `readme`):
// a translated document takes its heading ids from its English source.
const ENGLISH_SPEC = Object.fromEntries(
   Object.entries(
      import.meta.glob<string>('../../../spec/*.md', { query: '?raw', import: 'default', eager: true }),
   ).map(([file, markdown]) => {
      const name = file.replace(/^.*\/|\.md$/g, '');
      return [name === 'README' ? 'readme' : name, markdown];
   }),
);

export const markdownProcessorOptions = {
   // The gap plugin runs last: it reads the edges of the tree the others have left. The
   // English ids go on before the anchors, which keep an id a heading already has.
   hastPlugins: [
      satteriMdLinks,
      satteriTableScroll,
      satteriEnglishHeadingIds(ENGLISH_SPEC),
      satteriHeadingAnchors,
      satteriCjkGap,
   ],
   features: {
      gfm: true,
      smartPunctuation: true,
   },
} satisfies SatteriProcessorOptions;

export const markdownRenderOptions = {
   ...markdownProcessorOptions,
   shikiConfig: { theme: lejiSyntaxTheme },
} satisfies SatteriMarkdownProcessorOptions;
