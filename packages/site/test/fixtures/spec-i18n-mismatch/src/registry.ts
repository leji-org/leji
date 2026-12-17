// The site's translation registry imports every translated document as a module
// (`src/i18n.ts`), and compiling those modules is where a document the heading rule
// refuses fails the site build. This does the same over this fixture's content. The
// glob stays in a variable, as the registry has it: read for its keys alone, in place,
// it lists the files without importing them, and nothing would be compiled.
const FILES = import.meta.glob('./content/i18n/*/spec/*.md');

export const DOCUMENTS = Object.keys(FILES);
