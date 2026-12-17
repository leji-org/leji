import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveTones, parseAccentColor, shade, tint } from '../dist/commands/viewer.js';

// The viewer's typography is three named tones, and this is the mechanism that
// keeps it that way.
//
// `templates/viewer/assets/vue.css` is a recolored copy of the stock docsify "vue"
// theme. Every neutral below is one the stock theme shipped and the Leji theme
// replaced: they came back once already, through a theme refresh nobody diffed by
// eye, and nothing failed. A blanket "no hex literals" rule cannot work here
// (inverse text on a colored ground, the Prism token palette, and the accent
// fallbacks are all literal by design), so the contract is the narrower one the
// token block states: these specific legacy values, and no others, are denied.
//
// A neutral that belongs on this list is one the theme no longer uses; adding a
// tone to the token block does not add it here.

const LEGACY_NEUTRALS = [
   '#34495e',
   '#2c3e50',
   '#555',
   '#555555',
   '#999999',
   '#1a1a1a',
   '#9aa0a6',
   '#364149',
   '#505d6b',
   '#777',
   '#858585',
   '#7f8c8d',
   '#42b983',
] as const;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const viewerDir = path.join(repoRoot, 'templates', 'viewer');

/** The authored viewer sources: this theme's own files, never the vendored
 * third-party bundles beside them, whose colors are their upstream's business. */
const AUTHORED = ['index.html', path.join('assets', 'vue.css'), path.join('assets', 'vue-dark.css')];

for (const rel of AUTHORED) {
   test(`templates/viewer/${rel.split(path.sep).join('/')} carries no legacy neutral`, () => {
      const file = path.join(viewerDir, rel);
      assert.ok(fs.existsSync(file), `the authored source exists: ${rel}`);
      const lines = fs.readFileSync(file, 'utf8').split('\n');

      const hits: string[] = [];
      for (const [index, line] of lines.entries()) {
         const lowered = line.toLowerCase();
         for (const neutral of LEGACY_NEUTRALS) {
            if (lowered.includes(neutral)) hits.push(`${rel}:${index + 1}: ${neutral} in ${line.trim()}`);
         }
      }
      // Every site is reported, not just the first: a refresh that brings the greys
      // back brings several at once, and one failure per run would hide the rest.
      assert.deepEqual(hits, [], `legacy neutrals are replaced by the named tones:\n${hits.join('\n')}`);
   });
}

// --- the tones a context layer's primary derives ------------------------------------------
//
// A context layer that sets viewer.theme.primary gets its link, inline-code and heading
// tones from that color's hue: shaded toward black in the light scheme and tinted
// toward white in the dark one, at the smallest step that reaches 4.5:1 on every
// ground the tone lands on. These cases hold the derivation to that sentence: the
// floor on each ground, the step below the chosen one failing, and a primary that
// already clears used as it is. The contrast arithmetic is this file's own, so a
// generator that measured the wrong thing would not be measured by itself.

/** WCAG relative luminance of a `#rrggbb` color. */
function luminance(hex: string): number {
   const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
   assert.ok(match, `not a #rrggbb color: ${hex}`);
   const linear = (i: number): number => {
      const c = Number.parseInt(match[1].slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
   };
   return 0.2126 * linear(0) + 0.7152 * linear(2) + 0.0722 * linear(4);
}

function contrast(a: string, b: string): number {
   const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
   return (high + 0.05) / (low + 0.05);
}

function hex(rgb: { r: number; g: number; b: number }): string {
   return '#' + [rgb.r, rgb.g, rgb.b].map((c) => c.toString(16).padStart(2, '0')).join('');
}

const WHITE = '#ffffff';
const STRIPED_ROW = '#f8f8f8';
const DARK_GROUNDS = ['#161e1d', '#1b2422'];

/** Orange, a dark blue, the Leji green, yellow, and a 4-digit hex with alpha, which
 * the derivation reads composited over white. */
const PRIMARIES = ['#F97316', '#2244AA', '#009F71', '#FFFF00', '#F978'];

const clears = (tone: string, grounds: string[]): boolean => grounds.every((g) => contrast(tone, g) >= 4.5);

/** The step that produced `tone` from `base`, and the proof that it is the smallest:
 * the tone clears every ground, and the step below it does not. */
function assertSmallestStep(
   label: string,
   base: { r: number; g: number; b: number },
   step: typeof shade,
   tone: string,
   grounds: string[],
): void {
   assert.match(tone, /^#[0-9a-f]{6}$/, `${label}: a lowercase #rrggbb value`);
   let n = 0;
   while (n <= 100 && hex(step(base, n)) !== tone) n++;
   assert.ok(n <= 100, `${label}: ${tone} is a step of the primary's own hue`);
   for (const ground of grounds) {
      assert.ok(
         contrast(tone, ground) >= 4.5,
         `${label}: ${tone} is ${contrast(tone, ground).toFixed(2)}:1 on ${ground}, below 4.5:1`,
      );
   }
   if (clears(hex(base), grounds)) assert.equal(tone, hex(base), `${label}: a primary that clears is used unshaded`);
   else assert.ok(!clears(hex(step(base, n - 1)), grounds), `${label}: step ${n - 1} already cleared`);
}

for (const primary of PRIMARIES) {
   test(`the tones ${primary} derives clear the floor at the smallest step`, () => {
      const base = parseAccentColor(primary);
      assert.ok(base, `${primary} resolves`);
      const tones = deriveTones(primary);
      assert.ok(tones, `${primary} derives tones`);

      // The light code ground is the primary tinted 90 steps toward white.
      assert.equal(tones.light.codeBg, hex(tint(base, 90)), 'the code ground is the 90-step tint');
      assertSmallestStep(`${primary} light`, base, shade, tones.light.link, [tones.light.codeBg, WHITE, STRIPED_ROW]);
      assertSmallestStep(`${primary} dark`, base, tint, tones.dark.link, DARK_GROUNDS);
   });
}

test('each scheme has a primary that clears unshaded, so both branches are exercised', () => {
   assert.equal(deriveTones('#2244AA')?.light.link, '#2244aa', 'a dark blue reads on the light grounds as it is');
   assert.equal(deriveTones('#FFFF00')?.dark.link, '#ffff00', 'yellow reads on the dark grounds as it is');
   // The dark blue has to be lightened for the dark scheme, and the sidebar ground
   // is the lighter of the two it lands on, so it is the one the step is set by.
   const dark = deriveTones('#2244AA')!.dark.link;
   assert.ok(contrast(dark, '#1b2422') >= 4.5, `${dark} clears the sidebar ground`);
   assert.ok(contrast(dark, '#161e1d') >= 4.5, `${dark} clears the code ground`);
});

test('a value that names no color derives nothing', () => {
   for (const value of ['rebeccapurple', '#12345', '', 'currentColor']) {
      assert.equal(deriveTones(value), null, `${JSON.stringify(value)} derives no tones`);
   }
});
