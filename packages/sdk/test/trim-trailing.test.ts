import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { trimTrailing } from '../dist/lib/text.js';

/** Each set of characters the SDK trims, beside the anchored pattern that says the same. */
const SETS: [chars: string, pattern: RegExp][] = [
   ['\\/', /[\\/]+$/],
   ['/', /\/+$/],
   [' ', / +$/],
];

test('trimTrailing removes what the anchored pattern matches, and nothing else', () => {
   const inputs = [
      '',
      '/',
      '\\',
      ' ',
      '////',
      '\\\\\\',
      '    ',
      'name',
      'a/b\\c d',
      '/lead',
      ' lead',
      'a//',
      'a\\\\',
      'a  ',
      'a/\\/\\',
      'a\\/ ',
      'a /',
      '\\\\server\\share\\',
      '//?/C:/',
      // White space that is not the space: a trim that took it would answer differently.
      'a \t',
      'a\t ',
      'a \n',
      'a/\n',
      'a\n/',
      'a \r\n',
      'a\u00a0 ',
      'a \u2028',
      // An unpaired surrogate and an astral character before the run.
      '\ud83d ',
      '\u{1f600}//',
      `a${'/'.repeat(1000)}`,
      `a${'\\/'.repeat(500)}`,
      `a${' '.repeat(1000)}`,
   ];
   for (const [chars, pattern] of SETS) {
      for (const s of inputs) {
         assert.equal(trimTrailing(s, chars), s.replace(pattern, ''), `${JSON.stringify(s)} trimmed of ${chars}`);
      }
   }
});

test('trimTrailing answers at once on a long run, whether or not something follows it', () => {
   // The anchored patterns take quadratic time on a run that something follows, more than
   // ten seconds each at this length; the limit is loose so a busy machine cannot reach it.
   const length = 256 * 1024;
   for (const [chars] of SETS) {
      for (const char of chars) {
         const run = char.repeat(length);
         for (const [s, expected] of [
            [run, ''],
            [`${run}x`, `${run}x`],
            [`x${run}`, 'x'],
         ]) {
            const start = performance.now();
            const got = trimTrailing(s, chars);
            const ms = performance.now() - start;
            assert.ok(got === expected, `a run of ${JSON.stringify(char)} is trimmed right`);
            assert.ok(ms < 2000, `a run of ${JSON.stringify(char)} took ${ms} ms`);
         }
      }
   }
});
