// The static export: the same layer, `leji export`ed and served by a plain static
// host that generates nothing. Same assertions as the served viewer, from the same
// module, so "live and static agree" is a fact about one predicate set rather than
// a claim about two files that once looked alike.

import { test } from '@playwright/test';
import {
   ACCENT_STATIC_URL,
   CUSTOM_ACCENT,
   CUSTOM_ACCENT_TONES,
   DEFAULT_ACCENT,
   LIGHT_TONES,
   PAGE_LABEL_WIDTHS,
   STATIC_URL,
   VIEWER_CONSOLE_ALLOWANCES,
   assertDecisionsPage,
   assertDerivedTones,
   assertEdgeLabelsReadable,
   assertImageAtDepth,
   assertLayerHome,
   assertLinkedRoute,
   assertManifestPage,
   assertPageLabelFits,
   assertRelativeLinkInApp,
   assertTones,
   assertUnknownRouteInApp,
   collectConsoleErrors,
   expectNoConsoleErrors,
} from '../assertions.js';

test.describe('viewer (static export)', () => {
   test('the home route renders the layer', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertLayerHome(page, STATIC_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('a relative link on a nested page routes in-app', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertRelativeLinkInApp(page, STATIC_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('an image beside a nested document renders', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertImageAtDepth(page, STATIC_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('an unknown route renders the in-app not-found page', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertUnknownRouteInApp(page, STATIC_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('an unknown route opened through the explicit index.html renders the not-found page', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertUnknownRouteInApp(page, STATIC_URL, 'index.html');
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('a page the served viewer reaches through a link renders the not-found page', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertLinkedRoute(page, STATIC_URL, 'not-found');
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('the manifest page renders', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertManifestPage(page, STATIC_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('the decisions page renders and lists the layer record', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertDecisionsPage(page, STATIC_URL);
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   for (const width of PAGE_LABEL_WIDTHS) {
      test(`a long page label stays on one line, clear of the heading and the sidebar, at ${width}px`, async ({
         page,
      }) => {
         const errors = collectConsoleErrors(page);
         await assertPageLabelFits(page, STATIC_URL, width);
         expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
      });
   }

   test('the text tones are the brand set and the chrome is the default accent', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertTones(page, STATIC_URL, {
         accent: DEFAULT_ACCENT,
         link: LIGHT_TONES.link,
         heading: LIGHT_TONES.text,
      });
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });

   test('a custom accent moves the chrome and the text tones derive from it', async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await assertTones(page, ACCENT_STATIC_URL, {
         accent: CUSTOM_ACCENT,
         link: CUSTOM_ACCENT_TONES.light,
         heading: CUSTOM_ACCENT_TONES.light,
      });
      expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
   });
});

// The custom accent once per scheme, as the served viewer judges it. The edge-label
// test does not read the console, because the diagram page carries a fence that is
// deliberately not valid mermaid.

for (const scheme of ['light', 'dark'] as const) {
   test.describe(`viewer (static export, a custom accent, ${scheme} scheme)`, () => {
      test.use({ colorScheme: scheme });

      test('links, inline code and headings take the derived tone, emphasis and the mark do not', async ({ page }) => {
         const errors = collectConsoleErrors(page);
         await assertDerivedTones(page, ACCENT_STATIC_URL, scheme);
         expectNoConsoleErrors(errors, VIEWER_CONSOLE_ALLOWANCES);
      });

      test('flowchart edge labels read on their ground', async ({ page }) => {
         await assertEdgeLabelsReadable(page, ACCENT_STATIC_URL);
      });
   });
}
