import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lightTokens, sheetTokens } from '../../sdk/test/css-tokens.ts';

// The site's two color schemes, judged against the two stylesheets that ship them:
// the light palette, and the dark sheet the head links over it.
//
// Nothing below restates a palette value that a stylesheet declares: every tone
// is parsed out of the `:root` rule that carries it, so a token edited below its
// floor, or a scheme block that stopped applying, fails here rather than reaching
// a reader. The pairs are judged by the WCAG formula rather than by eye, because
// "the dark page still reads" is an arithmetic claim.
//
// The formula is WCAG 2.x relative luminance and contrast ratio, spelled out here
// rather than pulled in: it is nine lines, it is frozen, and a dependency for it
// would be a larger surface than the thing it computes.

/** sRGB channel, 0-255, linearized per WCAG 2.x. */
function channel(value: number): number {
   const c = value / 255;
   return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** The three channels of a `#RRGGBB` color, 0-255. */
function channels(hex: string): [number, number, number] {
   const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
   assert.ok(match, `not a #RRGGBB color: ${hex}`);
   const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(match[1].slice(i, i + 2), 16));
   return [r, g, b];
}

/** WCAG relative luminance of a `#RRGGBB` color. */
function luminance(hex: string): number {
   const [r, g, b] = channels(hex).map(channel);
   return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * A token value as it is actually seen, over the ground it is painted on.
 *
 * Several tones in the palette are white or mint at an alpha, so what a reader sees
 * is a blend and not the value in the file. Comparing the declarations alone would
 * call `rgba(255, 255, 255, 0.84)` lighter than `#f7f8f5`, which on a dark band it
 * is not. The shared parser stays hex-only; this is the site's own arithmetic,
 * because only the site knows which ground each of its tones lands on.
 */
function over(value: string, ground: string): string {
   const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(value);
   if (rgba === null) return value;
   const alpha = rgba[4] === undefined ? 1 : Number(rgba[4]);
   const base = channels(ground);
   const blended = [1, 2, 3].map((i) => Math.round(Number(rgba[i]) * alpha + base[i - 1] * (1 - alpha)));
   return `#${blended.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

/** WCAG contrast ratio between two `#RRGGBB` colors, 1:1 to 21:1. */
function contrast(a: string, b: string): number {
   const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
   return (high + 0.05) / (low + 0.05);
}

/** AA for normal-size text. */
const AA_NORMAL = 4.5;
/** AA for large text, which is the only size `--leji-text-muted` is spent at. */
const AA_LARGE = 3;

const testDir = path.dirname(fileURLToPath(import.meta.url));
const siteSrc = path.resolve(testDir, '..', 'src');
const cssFile = (name: string) => fs.readFileSync(path.join(siteSrc, 'styles', name), 'utf8');
const GLOBAL_CSS = cssFile('global.css');
const PALETTE_CSS = cssFile('palette.css');
const DARK_CSS = cssFile('dark.css');

/**
 * A token's value in the dark scheme: the dark sheet's own, or the light one it
 * deliberately keeps. The mark green, the mint accent, and the quieter lettering
 * on the deep bands hold their values across both schemes, so the dark sheet
 * declares nothing for them and their light value is what a dark page paints.
 */
function inDark(token: string): string {
   const dark = sheetTokens(DARK_CSS);
   return dark.has(token) ? dark.get(token) : lightTokens(PALETTE_CSS).get(token);
}

/**
 * A token's value in the light scheme, followed through a `var()` alias: the palette
 * may declare one token as another, and a pair is judged on the color the alias
 * paints rather than refused as not a color.
 */
function inLight(token: string): string {
   const light = lightTokens(PALETTE_CSS);
   const alias = /^var\((--[\w-]+)\)$/.exec(light.get(token));
   return alias === null ? light.get(token) : inLight(alias[1]);
}

/**
 * The `:root` declarations of the dark sheet's high-contrast block.
 *
 * Read here rather than through the shared parser, which reads the rule a sheet
 * applies unconditionally and never the one behind a preference query. That is the
 * behavior this file wants on both sides: the two rules carry different values,
 * and each is asserted against the grounds it actually paints.
 */
function darkHighContrastTokens(css: string): Map<string, string> {
   const source = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
   const block = /@media\s*\(\s*prefers-contrast:\s*more\s*\)\s*\{/;
   const opening = block.exec(source);
   assert.ok(opening, 'the stylesheet carries a dark high-contrast block');
   const rule = /:root\s*\{([^}]*)\}/.exec(source.slice(opening.index + opening[0].length));
   assert.ok(rule, 'the dark high-contrast block re-values the tokens on :root');
   const declarations = new Map<string, string>();
   for (const line of rule[1].split(';')) {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      declarations.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
   }
   assert.ok(declarations.size > 0, 'the dark high-contrast :root rule declares something');
   return declarations;
}

/** What `:root[data-appearance='<choice>']` in the palette declares `color-scheme` to be. */
function forcedScheme(choice: string): string | undefined {
   const source = PALETTE_CSS.replace(/\/\*[\s\S]*?\*\//g, ' ');
   const rule = new RegExp(`:root\\[data-appearance=['"]${choice}['"]\\]\\s*\\{([^}]*)\\}`).exec(source);
   assert.ok(rule, `the palette carries no rule for a forced ${choice} choice`);
   return /color-scheme:\s*([^;]+)/.exec(rule[1])?.[1].trim();
}

test('the stylesheets design both schemes and re-value the palette for the dark one', () => {
   const light = lightTokens(PALETTE_CSS);
   const dark = sheetTokens(DARK_CSS);

   // Both schemes are declared, so form controls, scrollbars, and the canvas the
   // browser paints before the sheet applies sit on the right ground, and a
   // browser's own darkening has nothing left to invert.
   assert.equal(light.get('color-scheme'), 'light dark');

   // And a reader who has chosen one of the two takes that scheme's native UI with
   // them, rather than the operating system's. The dark sheet's link answers for the
   // page; these two rules answer for everything the browser paints itself.
   assert.equal(forcedScheme('dark'), 'dark');
   assert.equal(forcedScheme('light'), 'light');

   // Every token the dark sheet names carries a value of its own. A sheet that
   // restated a light value would read as designed and paint as unchanged.
   for (const token of dark.keys()) {
      assert.notEqual(dark.get(token), light.get(token), `${token} still carries its light value in the dark sheet`);
   }
});

test('every text tone is AA on the page and on the surface, in both schemes', () => {
   const light = lightTokens(PALETTE_CSS);
   const value = { light: (token: string) => light.get(token), dark: inDark };

   for (const scheme of ['light', 'dark'] as const) {
      // The two grounds that carry running text: the page itself, and the cards
      // and panels that sit on it.
      for (const ground of ['--leji-canvas', '--leji-surface']) {
         for (const [tone, floor] of [
            ['--leji-text', AA_NORMAL],
            ['--leji-text-body', AA_NORMAL],
            ['--leji-link', AA_NORMAL],
            // The muted tone is a large-text tone in both schemes, and the palette
            // says so; this is the bound that keeps it one.
            ['--leji-text-muted', AA_LARGE],
         ] as const) {
            const [text, paper] = [value[scheme](tone), value[scheme](ground)];
            const ratio = contrast(text, paper);
            assert.ok(
               ratio >= floor,
               `${scheme}: ${tone} (${text}) is ${ratio.toFixed(2)}:1 on ${ground} (${paper}), below ${floor}:1`,
            );
         }
      }
   }
});

test('the deep bands carry their lettering in both schemes', () => {
   const light = lightTokens(PALETTE_CSS);
   const value = { light: (token: string) => light.get(token), dark: inDark };

   // The hero, the header and the footer are deep green in both schemes, one step
   // deeper in dark. Their text takes an ink token rather than a text tone,
   // because a text tone follows the page and these grounds do not.
   for (const scheme of ['light', 'dark'] as const) {
      for (const band of ['--leji-deep', '--leji-deepest']) {
         for (const ink of ['--leji-ink-on-deep', '--leji-ink-on-deep-soft']) {
            const [text, ground] = [value[scheme](ink), value[scheme](band)];
            const ratio = contrast(text, ground);
            assert.ok(
               ratio >= AA_NORMAL,
               `${scheme}: ${ink} (${text}) is ${ratio.toFixed(2)}:1 on ${band} (${ground}), below AA`,
            );
         }
      }
   }
});

test('the ink tokens read on the grounds that do not follow the page', () => {
   const value = { light: inLight, dark: inDark };

   // The mint is identity and holds its value in both schemes, so the text on it
   // is the thing that has to move: the skip link, the selection highlight, the
   // step numbers and the chart's core label all take this pair.
   for (const scheme of ['light', 'dark'] as const) {
      const [ink, mint] = [value[scheme]('--leji-ink-on-accent'), value[scheme]('--leji-accent')];
      const ratio = contrast(ink, mint);
      assert.ok(ratio >= AA_NORMAL, `${scheme}: --leji-ink-on-accent (${ink}) is ${ratio.toFixed(2)}:1 on the mint`);
   }

   // The primary button: the accessible green in light, the mint in dark, with the
   // label cut for whichever ground it lands on.
   for (const scheme of ['light', 'dark'] as const) {
      const [label, ground] = [value[scheme]('--leji-ink-on-cta'), value[scheme]('--leji-brand-dark')];
      const ratio = contrast(label, ground);
      assert.ok(
         ratio >= AA_NORMAL,
         `${scheme}: --leji-ink-on-cta (${label}) is ${ratio.toFixed(2)}:1 on --leji-brand-dark (${ground})`,
      );
   }

   // That button's hover ground: deeper in light and lifted rather than brightened
   // in dark, so the label, which is small text, still holds under the pointer.
   for (const scheme of ['light', 'dark'] as const) {
      const [label, hover] = [value[scheme]('--leji-ink-on-cta'), value[scheme]('--leji-cta-hover')];
      const ratio = contrast(label, hover);
      assert.ok(
         ratio >= AA_NORMAL,
         `${scheme}: --leji-ink-on-cta (${label}) is ${ratio.toFixed(2)}:1 on --leji-cta-hover (${hover})`,
      );
   }
});

test('a link reads on the code chip, in both schemes', () => {
   const value = { light: inLight, dark: inDark };

   // Prose links a name set in code, and every inline `code` takes the chip ground
   // and the color around it, so the link tone lands on the chip as well as on the page.
   for (const scheme of ['light', 'dark'] as const) {
      const [link, chip] = [value[scheme]('--leji-link'), value[scheme]('--leji-code-bg')];
      const ratio = contrast(link, chip);
      assert.ok(
         ratio >= AA_NORMAL,
         `${scheme}: --leji-link (${link}) is ${ratio.toFixed(2)}:1 on --leji-code-bg (${chip}), below AA`,
      );
   }
});

test('the section-nav bullet reads on the page, in both schemes', () => {
   const value = { light: inLight, dark: inDark };

   // The glyph before each unnumbered sidebar entry is lettering at the entry's own
   // small size, so it is held to the text floor. Its token is read from the rule
   // that paints it, so the rule moving back to a brand tone fails here too.
   const rule = authoredRules().find(
      ({ sheet, selector }) => sheet === 'styles/global.css' && selector === '.doc-nav ol.plain a::before',
   );
   assert.ok(rule, 'global.css paints the section-nav bullet');
   const color = rule.declarations.find(([property]) => property === 'color')?.[1] ?? '';
   const token = /^var\((--[\w-]+)\)$/.exec(color)?.[1];
   assert.ok(token, `the section-nav bullet is painted with a palette token, not ${color}`);
   for (const scheme of ['light', 'dark'] as const) {
      const [glyph, page] = [value[scheme](token), value[scheme]('--leji-canvas')];
      const ratio = contrast(glyph, page);
      assert.ok(
         ratio >= AA_NORMAL,
         `${scheme}: the section-nav bullet, ${token} (${glyph}), is ${ratio.toFixed(2)}:1 on --leji-canvas (${page}), below AA`,
      );
   }
});

/** AAA for normal-size text, which is what the preference is asking for. */
const AAA_NORMAL = 7;

test('the high-contrast preference strengthens the dark scheme on its own ground', () => {
   const strengthened = darkHighContrastTokens(DARK_CSS);

   // What "strengthened" means is a relation, not a list of values: on every ground
   // the dark scheme paints, each tone the preference re-values reads at least as
   // well as the tone it replaces, and text clears AAA. Stating the six values here
   // instead would only assert that the file says what the file says, and would pass
   // a pair that had drifted below the plain scheme it is meant to improve on.
   //
   // The comparison is on effective colors: the tones the preference replaces are
   // white and mint at an alpha, so each one is composited over its ground first.
   for (const [tone, grounds, floor] of [
      ['--white-strong', ['--leji-deep', '--leji-deepest'], AAA_NORMAL],
      ['--white-soft', ['--leji-deep', '--leji-deepest'], AAA_NORMAL],
      ['--white-faint', ['--leji-deep', '--leji-deepest'], AAA_NORMAL],
      ['--leji-text-body', ['--leji-canvas', '--leji-surface'], AAA_NORMAL],
   ] as const) {
      for (const band of grounds) {
         const ground = inDark(band);
         const [strong, plain] = [over(strengthened.get(tone)!, ground), over(inDark(tone), ground)];
         const [ratio, was] = [contrast(strong, ground), contrast(plain, ground)];
         assert.ok(
            ratio >= was,
            `${tone} (${strong}) is ${ratio.toFixed(2)}:1 on ${band} (${ground}), below the ${was.toFixed(2)}:1 it strengthens`,
         );
         assert.ok(
            ratio >= floor,
            `${tone} (${strong}) is ${ratio.toFixed(2)}:1 on ${band} (${ground}), below ${floor}:1`,
         );
      }
   }

   // The two hairlines are not text and have no ratio to clear: what the preference
   // asks of them is that they be more visible, which on a dark page means lighter
   // than the tint the plain dark scheme draws on the same ground.
   for (const [rule, band] of [
      ['--leji-border', '--leji-canvas'],
      ['--leji-accent-rule', '--leji-deep'],
   ] as const) {
      const ground = inDark(band);
      const [strong, plain] = [over(strengthened.get(rule)!, ground), over(inDark(rule), ground)];
      assert.ok(
         luminance(strong) > luminance(plain),
         `${rule} (${strong}) is no lighter than the ${plain} it strengthens on ${band} (${ground})`,
      );
   }
});

// --- the two ways a token can be used against its own role ----------------------
//
// Both classes below are invisible in light, because the light values happen to
// suit: `--leji-surface` is white, which reads as text on a deep band, and a text
// tone is dark ink, which reads on the mint. In dark each one inverts and the text
// disappears into its ground. A scan of the authored rules catches the reappearance
// of either at the point it is written.

/** A ground token spent as a text tone. */
const GROUND_TOKENS = ['--leji-surface', '--leji-canvas'];
/** The grounds that hold their role whatever the scheme is, and so need ink of
 * their own rather than a tone that follows the page. */
const FIXED_GROUNDS = ['--leji-accent', '--leji-brand', '--leji-brand-dark', '--leji-deep', '--leji-deepest'];
/** The tones that follow the page. */
const TEXT_TOKENS = ['--leji-text', '--leji-text-body', '--leji-text-muted'];
/** The properties that paint text, lettering and marks. */
const TEXT_PROPERTIES = ['color', 'fill', 'stroke'];

/** One authored rule: the selector it was written under, and its declarations. */
interface Rule {
   sheet: string;
   selector: string;
   declarations: [string, string][];
}

/**
 * Every rule the site authors, from its three stylesheets and from the scoped
 * `<style>` block of each component and page.
 *
 * The parsing stays deliberately small, for the reason the shared token parser
 * gives: these are this repository's own authored sheets, where a declaration
 * ends at a semicolon and no brace or semicolon appears inside a comment or a
 * value. Matching the innermost braces is therefore enough to reach every rule,
 * and a rule inside a media query arrives with the query on the front of its
 * selector, which is exactly how the failure message wants to name it.
 */
function authoredRules(): Rule[] {
   const sheets: [string, string][] = [
      ['styles/global.css', GLOBAL_CSS],
      ['styles/palette.css', PALETTE_CSS],
      ['styles/dark.css', DARK_CSS],
   ];
   for (const entry of fs.readdirSync(siteSrc, { recursive: true, encoding: 'utf8' })) {
      if (!entry.endsWith('.astro')) continue;
      const source = fs.readFileSync(path.join(siteSrc, entry), 'utf8');
      for (const block of source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) sheets.push([entry, block[1]]);
   }

   const rules: Rule[] = [];
   for (const [sheet, css] of sheets) {
      const source = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
      for (const match of source.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
         const declarations: [string, string][] = [];
         for (const line of match[2].split(';')) {
            const colon = line.indexOf(':');
            if (colon < 0) continue;
            declarations.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
         }
         if (declarations.length > 0) {
            rules.push({
               sheet,
               selector: match[1]
                  .trim()
                  .split(/\s*\n\s*/)
                  .join(' '),
               declarations,
            });
         }
      }
   }
   assert.ok(rules.length > 0, 'the scan found rules to read');
   return rules;
}

/** Whether a value spends a given token, matched whole so `--leji-deep` is never
 * read out of `--leji-deepest`. */
function spends(value: string, token: string): boolean {
   return value.includes(`var(${token})`);
}

test('no ground token is spent as a text tone', () => {
   const found: string[] = [];
   let scanned = 0;
   for (const { sheet, selector, declarations } of authoredRules()) {
      for (const [property, value] of declarations) {
         if (!TEXT_PROPERTIES.includes(property)) continue;
         scanned += 1;
         for (const token of GROUND_TOKENS) {
            if (spends(value, token)) found.push(`${sheet}: ${selector} { ${property}: ${value} }`);
         }
      }
   }
   // The count is asserted too: a scan that reached no declaration would otherwise
   // pass loudly and prove nothing.
   assert.ok(scanned >= 500, `the scan read the site's text declarations: ${scanned} found`);
   assert.deepEqual(found, [], 'a ground token is painting text, which inverts with the scheme');
});

test('no page-following text tone lands on a ground that holds its value', () => {
   const found: string[] = [];
   let scanned = 0;
   for (const { sheet, selector, declarations } of authoredRules()) {
      const ground = declarations.find(
         ([property, value]) =>
            (property === 'background' || property === 'background-color') &&
            FIXED_GROUNDS.some((token) => spends(value, token)),
      );
      if (ground === undefined) continue;
      scanned += 1;
      for (const [property, value] of declarations) {
         if (!TEXT_PROPERTIES.includes(property)) continue;
         if (TEXT_TOKENS.some((token) => spends(value, token))) {
            found.push(`${sheet}: ${selector} { ${ground[0]}: ${ground[1]}; ${property}: ${value} }`);
         }
      }
   }
   assert.ok(scanned >= 50, `the scan read the rules painted on a fixed ground: ${scanned} found`);
   assert.deepEqual(found, [], 'a text tone is painting on a fixed ground, where it needs an ink token instead');
});

// --- inline code on the deep bands ----------------------------------------------
//
// The global chip is a light ground in the light scheme, so a `<code>` that takes it
// on a deep band renders the band's light lettering on light paper. A deep band
// gives its code a chip of its own instead, and each such chip is judged here on
// every deep ground its band paints, in both schemes. The band's glows are alpha
// tints over those grounds and are left out.
//
// What this cannot catch is a new deep band whose `<code>` has no rule at all: the
// stylesheets do not say which elements a band holds, so that case is left to the
// end-to-end run's look at each scheme.

/** The grounds that stay deep whatever the scheme is. */
const DEEP_GROUNDS = ['--leji-deep', '--leji-deepest'];

/** The selectors of a rule that names several. */
function selectors(rule: Rule): string[] {
   return rule.selector.split(/\s*,\s*/);
}

/** The deep grounds a rule's background spends. */
function deepGrounds(rule: Rule): string[] {
   const backgrounds = rule.declarations.filter(
      ([property]) => property === 'background' || property === 'background-color',
   );
   return DEEP_GROUNDS.filter((token) => backgrounds.some(([, value]) => spends(value, token)));
}

/**
 * Where a chip falls below AA: its text over its own ground, with that ground
 * composited over each of the band's deep grounds, in both schemes. A chip that
 * paints no text or no ground of its own takes the global chip's, which is the
 * failure this guards, so it is reported as one.
 */
function chipShortfalls(rule: Rule, grounds: string[]): string[] {
   const name = `${rule.sheet}: ${rule.selector}`;
   const declared = (property: string) => rule.declarations.find(([name]) => name === property)?.[1];
   const [color, background] = [declared('color'), declared('background') ?? declared('background-color')];
   if (color === undefined || background === undefined) return [`${name} paints no color or no background of its own`];
   const shortfalls: string[] = [];
   for (const [scheme, value] of [
      ['light', inLight],
      ['dark', inDark],
   ] as const) {
      const paint = (declaration: string) => {
         const token = /^var\((--[\w-]+)\)$/.exec(declaration)?.[1];
         return token === undefined ? declaration : value(token);
      };
      for (const band of grounds) {
         const ground = value(band);
         const chip = over(paint(background), ground);
         const text = over(paint(color), chip);
         const ratio = contrast(text, chip);
         if (ratio < AA_NORMAL) {
            shortfalls.push(
               `${scheme}: ${name} { color: ${color} } is ${ratio.toFixed(2)}:1 on its chip (${chip}) over ${band} (${ground}), below AA`,
            );
         }
      }
   }
   return shortfalls;
}

test('the homepage code chips read on the hero and on the thesis band, in both schemes', () => {
   const rules = authoredRules();
   const shortfalls: string[] = [];
   for (const locale of ['', 'es', 'ja', 'pt-br', 'vi', 'zh-hans']) {
      const sheet = path.join('pages', locale, 'index.astro');
      const own = rules.filter((rule) => rule.sheet === sheet);
      for (const [band, chip] of [
         ['.monument', '.lede code'],
         ['.why-band', '.why-band code'],
      ]) {
         const grounds = own.filter((rule) => rule.selector === band).flatMap(deepGrounds);
         assert.ok(grounds.length > 0, `${sheet}: ${band} paints no deep ground to judge its code on`);
         const rule = own.find((candidate) => selectors(candidate).includes(chip));
         assert.ok(rule, `${sheet}: no ${chip} rule, so the code on ${band} takes the global chip`);
         shortfalls.push(...chipShortfalls(rule, grounds));
      }
   }
   assert.deepEqual(shortfalls, [], 'a code chip on a homepage deep band is below AA');
});

test('every code chip written for a deep band reads on it, in both schemes', () => {
   const rules = authoredRules();
   const shortfalls: string[] = [];
   let judged = 0;
   for (const rule of rules) {
      for (const selector of selectors(rule)) {
         if (!selector.endsWith(' code')) continue;
         // The chip sits under a band when its selector descends from one that the
         // same sheet paints on a deep ground.
         const scope = selector.slice(0, -' code'.length);
         const grounds = rules
            .filter(
               (band) =>
                  band.sheet === rule.sheet &&
                  selectors(band).some((name) => scope === name || scope.startsWith(`${name} `)),
            )
            .flatMap(deepGrounds);
         if (grounds.length === 0) continue;
         judged += 1;
         shortfalls.push(...chipShortfalls(rule, [...new Set(grounds)]));
      }
   }
   // The six thesis bands are the floor: a scan that judged fewer has lost them.
   assert.ok(judged >= 6, `the scan judged the code chips on the deep bands: ${judged} found`);
   assert.deepEqual(shortfalls, [], 'a code chip on a deep band is below AA');
});
