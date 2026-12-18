# The translated-specification build fixture

A minimal Astro project that builds the site's real translated-specification
machinery over synthetic content, so the routing, the completeness rule, the banner
and the one-page composition are proven by an actual build before any locale adopts
them. It ships nothing: it is built into a temporary directory by
`test/spec-i18n-build.test.ts` and never deployed.

The route files, the layout and the components import the real `packages/site/src`
through the `@site` alias, so this is the site's code under test rather than a copy of
it. Only the content and the strings are synthetic.

Four locales, chosen to cover the three states a locale can be in and one route the
site does not have:

| Locale  | Content                          | Expected routes                                  |
| ------- | -------------------------------- | ------------------------------------------------ |
| `ja`    | every specification document     | one per document, plus `/ja/spec/full/`          |
| `es`    | two documents                    | one per document, and no one-page view           |
| `pt-br` | none                             | none at all                                      |
| `xx`    | one document, off the roster     | one route, whose links resolve from this fixture |

The markdown under `src/content/i18n/` is placeholder English text with a `source` sha
of repeated digits, one digit per document in reading order, so a build can be checked
for showing a reader a revision it should not. None of it is a translation and none of
it is the specification.

Each document's headings mirror its English document's outline in count and level,
because the site gives a translated document's headings the English ids by position
and refuses one whose outline differs. Two links test the fragment gate the site build
runs after it: the complete locale's `context-layer` links one of its own sections,
which resolves, and the off-roster document links `#no-such-heading`, which the gate
must report. The refusal has a fixture of its own beside this one,
`spec-i18n-mismatch`: one locale, one document a heading short of its English source,
whose build must fail naming the document.
