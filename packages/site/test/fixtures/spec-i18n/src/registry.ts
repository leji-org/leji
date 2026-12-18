// This fixture's translation index, built from its own content by the same shared
// function the site's registry uses. The site's index globs the site's content, which
// is why the fixture keeps its own rather than reusing the built one.
import { specTranslationRoutes } from '@site/spec-i18n';
import { alternatesFor, englishKey, type Alternate, type Locale } from '@site/i18n';
import { correctionIndex } from '@site/correction-links';

const FILES = import.meta.glob('./content/i18n/*/spec/*.md');

const INDEX = new Map<string, Locale[]>();
for (const { locale, routeKey } of specTranslationRoutes(Object.keys(FILES))) {
   INDEX.set(routeKey, [...(INDEX.get(routeKey) ?? []), locale as Locale]);
}

/** Where each of this fixture's pages is built from, for the banner's correction links.
 *  The site's own index names only the site's files, so a route the site does not have
 *  would fail the build if the banner read that one. */
export const FIXTURE_INDEX = correctionIndex([], Object.keys(FILES));

export function fixtureAlternates(pathname: string): Alternate[] {
   return alternatesFor(pathname, INDEX.get(englishKey(pathname)) ?? []);
}
