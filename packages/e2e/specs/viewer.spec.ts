// The live viewer: `leji viewer serve` over the fixture layer, judged in a browser.

import { test } from '@playwright/test';
import {
   ACCENT_VIEWER_URL,
   CUSTOM_ACCENT,
   CUSTOM_ACCENT_TONES,
   DARK_TONES,
   DARK_VIEWER_URL,
   DEFAULT_ACCENT,
   LIGHT_TONES,
   LIGHT_VIEWER_URL,
   PAGE_LABEL_WIDTHS,
   VIEWER_CONSOLE_ALLOWANCES,
   VIEWER_URL,
   assertDecisionsPage,
   assertDerivedTones,
   assertDiagramFollowsScheme,
   assertEdgeLabelsReadable,
   assertImageAtDepth,
   assertLayerHome,
   assertLinkedRoute,
   assertManifestPage,
   assertPageLabelFits,
   assertRelativeLinkInApp,
   assertRouteListUnavailable,
   assertSchemeSurfaces,
   assertSearchIsolatedOnCachedNavigation,
   assertStampedScheme,
   assertTones,
   assertUnknownRouteInApp,
   collectConsoleErrors,
   expectNoConsoleErrors,
   resourceNotFoundAllowance,
} from '../assertions.js';

test.describe('viewer (served)', () => {
   test('the home route renders the layer', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertLayerHome(page, VIEWER_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('a relative link on a nested page routes in-app', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertRelativeLinkInApp(page, VIEWER_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('an image beside a nested document renders', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertImageAtDepth(page, VIEWER_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('an unknown route renders the in-app not-found page', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertUnknownRouteInApp(page, VIEWER_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('a page reached through a link inside the content root renders', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertLinkedRoute(page, VIEWER_URL, 'page');
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   // The console is not read here: the route list answers 503 and a missing document
   // answers 404, by design, and the browser reports both. The assertion counts the
   // 404s on the response side.
   test('a route list the server cannot give lets every route through', async ({ page }) => {
      await assertRouteListUnavailable(page, VIEWER_URL);
   });

   test('a cached navigation never puts the not-found page into the search index', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      const gone = await assertSearchIsolatedOnCachedNavigation(page, VIEWER_URL);
      // The search plugin may ask for the document deleted under it, and that one
      // request answers 404; nothing else may.
      expectNoConsoleErrors(errors, [...VIEWER_CONSOLE_ALLOWANCES, resourceNotFoundAllowance(gone, VIEWER_URL)]);
   });

   test('the manifest page renders', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertManifestPage(page, VIEWER_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('the decisions page renders and lists the layer record', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertDecisionsPage(page, VIEWER_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   for (const width of PAGE_LABEL_WIDTHS) {
      test(`a long page label stays on one line, clear of the heading and the sidebar, at ${width}px`, async ({
         page,
      }) => {
         const errors = collectConsoleErrors(page);
         await assertPageLabelFits(page, VIEWER_URL, width);
         expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
      });
   }

   test('the text tones are the brand set and the chrome is the default accent', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertTones(page, VIEWER_URL, {
         accent: DEFAULT_ACCENT,
         link: LIGHT_TONES.link,
         heading: LIGHT_TONES.text,
      });
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('a custom accent moves the chrome and the text tones derive from it', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertTones(page, ACCENT_VIEWER_URL, {
         accent: CUSTOM_ACCENT,
         link: CUSTOM_ACCENT_TONES.light,
         heading: CUSTOM_ACCENT_TONES.light,
      });
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   // The console is not read here: the fixture carries a fence whose body is not
   // valid mermaid, deliberately, and the renderer reports that on this page. The
   // pages every other test visits are the ones that have to stay quiet.
   test('a diagram re-themes when the operating system switches scheme', async ({ page }) => {
      await assertDiagramFollowsScheme(page, VIEWER_URL);
   });
});

// The scheme is the operating system's, so each run emulates one and reads what the
// browser paints. Two runs rather than one: the dark values prove the palette
// arrives, and the light values prove the block that carries it cannot leak.

test.describe('viewer (served, dark scheme)', () => {
   test.use({ colorScheme: 'dark' });

   test('every surface takes the dark palette', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertSchemeSurfaces(page, VIEWER_URL, DARK_TONES, LIGHT_TONES);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('a long page label stays on one line, clear of the heading, at 320px', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertPageLabelFits(page, VIEWER_URL, 320);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });
});

test.describe('viewer (served, light scheme)', () => {
   test.use({ colorScheme: 'light' });

   test('every surface keeps the palette 1.5.0 shipped', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertSchemeSurfaces(page, VIEWER_URL, LIGHT_TONES, DARK_TONES);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });
});

// A context layer with a custom accent, once per scheme: the derived tone differs by scheme,
// and so does the ground an edge label sits on. The edge-label test does not read the
// console, because the diagram page carries a fence that is deliberately not valid
// mermaid.

for (const scheme of ['light', 'dark'] as const) {
   test.describe(`viewer (served, a custom accent, ${scheme} scheme)`, () => {
      test.use({ colorScheme: scheme });

      test('links, inline code and headings take the derived tone, emphasis and the mark do not', async ({ page }) => {
         const errors = collectConsoleErrors(page);
         await assertDerivedTones(page, ACCENT_VIEWER_URL, scheme);
         expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
      });

      test('flowchart edge labels read on their ground', async ({ page }) => {
         await assertEdgeLabelsReadable(page, ACCENT_VIEWER_URL);
      });
   });
}

// A layer that names its scheme through `viewer.theme.appearance` gets it on every
// system, so each of these runs under the system that says the opposite. The
// console is not read in either: both visit the diagram page, whose fixture carries
// a fence that is deliberately not valid mermaid.

test.describe('viewer (served, a layer that names light)', () => {
   test.use({ colorScheme: 'dark' });

   test('the light palette holds on a dark system, and a system switch moves nothing', async ({ page }) => {
      await assertStampedScheme(page, LIGHT_VIEWER_URL, 'light');
   });
});

test.describe('viewer (served, a layer that names dark)', () => {
   test.use({ colorScheme: 'light' });

   test('the dark palette holds on a light system, and a system switch moves nothing', async ({ page }) => {
      await assertStampedScheme(page, DARK_VIEWER_URL, 'dark');
   });
});
