import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { ScannedProfile } from '../dist/index.js';
import { parseFrontmatter } from '../dist/lib/frontmatter.js';
import { resolveAgentProfile } from '../dist/lib/layer.js';
import { schemaErrors } from '../dist/lib/schemas.js';

test('document without frontmatter passes through', () => {
   const fm = parseFrontmatter('# Title\n\nBody.\n');
   assert.equal(fm.data, null);
   assert.equal(fm.error, undefined);
});

test('unterminated frontmatter block is an error', () => {
   const fm = parseFrontmatter('---\nid: x\n# never closed\n');
   assert.match(fm.error ?? '', /unterminated/);
});

test('non-mapping frontmatter is an error', () => {
   const fm = parseFrontmatter('---\n- just\n- a list\n---\n\nBody.\n');
   assert.equal(fm.data, null);
   assert.match(fm.error ?? '', /not a YAML mapping/);
});

test('invalid YAML is an error, body still recovered', () => {
   const fm = parseFrontmatter('---\nid: [unclosed\n---\n\nBody.\n');
   assert.equal(fm.data, null);
   assert.match(fm.error ?? '', /invalid YAML/);
   assert.match(fm.body, /Body/);
});

test('YAML 1.2 semantics: unquoted dates and no/yes stay strings', () => {
   const fm = parseFrontmatter('---\ndate: 2026-06-12\nflag: no\nok: true\n---\n\nbody\n');
   assert.equal(fm.data!.date, '2026-06-12');
   assert.equal(fm.data!.flag, 'no');
   assert.equal(fm.data!.ok, true);
});

// --- Plain scalars, mapping keys and aliases ---
// The Python and Go suites hold the same tables and read every row with their own
// reader, so the three SDKs type, key and refuse one block the same way.

/** What a reader makes of a plain scalar: the text itself, null, a boolean, a number
 * equal to the given value, or a number whose value the row does not compare. */
type PlainReading = 'text' | 'number' | null | boolean | number;

/** The YAML 1.2 core schema's plain scalars and their neighbours, by family. */
const PLAIN_SCALARS: [string, PlainReading][] = [
   // null and boolean words
   ['~', null],
   ['null', null],
   ['Null', null],
   ['NULL', null],
   ['true', true],
   ['True', true],
   ['TRUE', true],
   ['false', false],
   ['False', false],
   ['FALSE', false],
   // near a null or boolean word
   ['nULL', 'text'],
   ['nil', 'text'],
   ['None', 'text'],
   ['none', 'text'],
   ['NaN', 'text'],
   ['nan', 'text'],
   ['inf', 'text'],
   ['Inf', 'text'],
   ['Infinity', 'text'],
   ['tRUE', 'text'],
   ['TRue', 'text'],
   ['fALSE', 'text'],
   ['~~', 'text'],
   ['~x', 'text'],
   ['null and void', 'text'],
   ['true north', 'text'],
   ['True Name', 'text'],
   ['x null', 'text'],
   ['nulls', 'text'],
   ['truer', 'text'],
   // YAML 1.1 boolean words
   ['yes', 'text'],
   ['Yes', 'text'],
   ['YES', 'text'],
   ['no', 'text'],
   ['No', 'text'],
   ['NO', 'text'],
   ['on', 'text'],
   ['On', 'text'],
   ['ON', 'text'],
   ['off', 'text'],
   ['Off', 'text'],
   ['OFF', 'text'],
   ['y', 'text'],
   ['Y', 'text'],
   ['n', 'text'],
   ['N', 'text'],
   // integers
   ['0', 0],
   ['1', 1],
   ['123', 123],
   ['-1', -1],
   ['+1', 1],
   ['007', 7],
   ['08', 8],
   ['09', 9],
   ['00', 0],
   ['0123', 123],
   ['-0', 0],
   ['+0', 0],
   ['9'.repeat(20), 'number'],
   ['-' + '9'.repeat(20), 'number'],
   ['0o17', 15],
   ['0o0', 0],
   ['0x1f', 31],
   ['0x1F', 31],
   ['0xAbC', 2748],
   ['0b11', 'text'],
   ['0b0', 'text'],
   ['-0b11', 'text'],
   ['+0b11', 'text'],
   ['-0x1f', 'text'],
   ['+0x1f', 'text'],
   ['017', 17],
   ['-017', -17],
   ['1_000', 'text'],
   ['1__', 'text'],
   ['0_7', 'text'],
   ['0_', 'text'],
   ['-1_0', 'text'],
   ['0x1_f', 'text'],
   ['0b1_1', 'text'],
   // near an integer
   ['0o8', 'text'],
   ['0O17', 'text'],
   ['-0o17', 'text'],
   ['+0o17', 'text'],
   ['0X1F', 'text'],
   ['0xg', 'text'],
   ['0x', 'text'],
   ['0o', 'text'],
   ['0b', 'text'],
   ['0b12', 'text'],
   ['0B11', 'text'],
   ['_1', 'text'],
   ['1a', 'text'],
   ['a1', 'text'],
   ['1-2', 'text'],
   ['1+2', 'text'],
   ['1,000', 'text'],
   ['1 000', 'text'],
   ['12 Monkeys', 'text'],
   ['123 Main', 'text'],
   ['3M', 'text'],
   ['2nd', 'text'],
   ['1st Team', 'text'],
   ['v1', 'text'],
   ['#1', null],
   ['No. 1', 'text'],
   ['+', 'text'],
   ['-1 x', 'text'],
   ['1 -', 'text'],
   // floats
   ['1.5', 1.5],
   ['1.', 1],
   ['.5', 0.5],
   ['-.5', -0.5],
   ['+.5', 0.5],
   ['-1.5', -1.5],
   ['+1.5', 1.5],
   ['1e3', 1000],
   ['1E3', 1000],
   ['1e+3', 1000],
   ['1e-3', 0.001],
   ['1.5e3', 1500],
   ['1.5E-3', 0.0015],
   ['1.e3', 1000],
   ['1.e+3', 1000],
   ['.5e3', 500],
   ['.5e+3', 500],
   ['.5e-3', 0.0005],
   ['1e999', 'text'],
   ['0.0', 0],
   ['00.5', 0.5],
   ['1_0.5', 'text'],
   ['1_.', 'text'],
   ['1._', 'text'],
   ['1.5_', 'text'],
   ['.5_', 'text'],
   ['1_000.5e+3', 'text'],
   ['.inf', 'text'],
   ['.Inf', 'text'],
   ['.INF', 'text'],
   ['-.inf', 'text'],
   ['+.inf', 'text'],
   ['-.Inf', 'text'],
   ['+.INF', 'text'],
   ['.nan', 'text'],
   ['.NaN', 'text'],
   ['.NAN', 'text'],
   // near a float
   ['1e', 'text'],
   ['e3', 'text'],
   ['1e3x', 'text'],
   ['1.5.2', 'text'],
   ['1..2', 'text'],
   ['.', 'text'],
   ['..x', 'text'],
   ['...', 'text'],
   ['-.', 'text'],
   ['+.', 'text'],
   ['.iNf', 'text'],
   ['-.nan', 'text'],
   ['+.nan', 'text'],
   ['.nAn', 'text'],
   ['.infinity', 'text'],
   ['._5', 'text'],
   ['_.5', 'text'],
   ['1.5 Team', 'text'],
   ['v1.5', 'text'],
   ['1.5x', 'text'],
   ['.e3', 'text'],
   ['1e+', 'text'],
   ['1.e', 'text'],
   ['.x', 'text'],
   ['..5', 'text'],
   // base-60 numbers
   ['1:30', 'text'],
   ['12:30:45', 'text'],
   ['1:5', 'text'],
   ['1:59', 'text'],
   ['-1:30', 'text'],
   ['+1:30', 'text'],
   ['1_0:30', 'text'],
   ['1:30.5', 'text'],
   ['1:30.', 'text'],
   ['0:30.5', 'text'],
   ['0:30.', 'text'],
   ['1:2:3.4', 'text'],
   ['10:10', 'text'],
   ['100:00', 'text'],
   // near a base-60 number
   ['1:60', 'text'],
   ['0:30', 'text'],
   ['01:30', 'text'],
   ['1:300', 'text'],
   ['a:b', 'text'],
   ['1:a', 'text'],
   ['1:30x', 'text'],
   ['1::30', 'text'],
   [':30', 'text'],
   ['1:30:5x', 'text'],
   // dates
   ['2001-01-01', 'text'],
   ['2001-1-1', 'text'],
   ['2001-01-01T10:00:00Z', 'text'],
   ['2001-01-01 10:00:00', 'text'],
   ['2001-01-01t10:00:00.5+01:00', 'text'],
   ['12-30', 'text'],
   ['2001-13-45', 'text'],
   // merge and value keys
   ['<<', 'text'],
   ['=', 'text'],
   ['<', 'text'],
   ['<<<', 'text'],
   ['==', 'text'],
   ['<< x', 'text'],
   ['= x', 'text'],
   ['<<x', 'text'],
   ['=x', 'text'],
   ['<=', 'text'],
   // agent tokens
   ['porter', 'text'],
   ['thought-partner', 'text'],
   ['reviewer', 'text'],
   ['default', 'text'],
   ['x-1', 'text'],
   ['e1', 'text'],
   ['0e0', 0],
   ['0x1g', 'text'],
   ['0b2', 'text'],
   ['1-0', 'text'],
   ['0-0', 'text'],
   // beside: leading-zero digit runs
   ['010', 10],
   ['0777', 777],
   ['+017', 17],
   ['0019', 19],
   ['-08', -8],
   // beside: integer sizes
   ['9007199254740993', 'number'],
   ['9223372036854775807', 'number'],
   ['9223372036854775808', 'number'],
   ['-9223372036854775809', 'number'],
   ['9'.repeat(308), 'number'],
   ['9'.repeat(310), 'text'],
   ['9'.repeat(400), 'text'],
   // beside: hexadecimal and octal sizes
   ['0x7fffffffffffffff', 'number'],
   ['0x8000000000000000', 'number'],
   ['0x1234567890abcdef1234', 'number'],
   ['0x' + 'f'.repeat(255), 'number'],
   ['0x' + 'f'.repeat(257), 'text'],
   ['0o' + '7'.repeat(30), 'number'],
   ['0o' + '7'.repeat(400), 'text'],
   // beside: float sizes
   ['1e308', 'number'],
   ['1.7976931348623157e308', 'number'],
   ['1.8e308', 'text'],
   ['2e308', 'text'],
   ['-1e999', 'text'],
   ['1e-999', 0],
   ['9'.repeat(400) + '.5', 'text'],
   ['-0.0', 'number'],
   ['1.0', 1],
   ['1.50', 1.5],
   // a base prefix with no digit after it, read as text
   ['0b_', 'text'],
   ['0x_', 'text'],
   ['-0x_', 'text'],
   ['+0b_', 'text'],
   ['0b__', 'text'],
   ['1'.repeat(4400), 'text'],
   // a long spelling with leading zeros
   ['0'.repeat(4400) + '1', 1],
   ['-' + '0'.repeat(4400) + '1', -1],
   ['+' + '0'.repeat(4400) + '1', 1],
   ['0'.repeat(4401), 0],
   ['0'.repeat(4400) + '7', 7],
   ['0'.repeat(4400) + '17', 17],
   ['0'.repeat(4400) + '19', 19],
   ['0o' + '0'.repeat(4400) + '17', 15],
   ['0x' + '0'.repeat(4400) + '1f', 31],
   ['0'.repeat(4400) + '1.5', 1.5],
   ['0'.repeat(4000) + '1'.repeat(400), 'text'],
   ['0'.repeat(4400) + '9'.repeat(309), 'text'],
   ['0'.repeat(4400) + '9'.repeat(308), 'number'],
];

/** A long text as a short label: a run of one character 20 long or more is counted. */
function label(text: string): string {
   return JSON.stringify(text).replace(/(.)\1{19,}/g, (run, ch: string) => `<${ch} x${run.length}>`);
}

/** The value a block read as, or its error, as a failure message prints it. */
function shown(fm: { data: Record<string, unknown> | null; error?: string }, value: unknown): string {
   if (fm.error !== undefined) return `error ${JSON.stringify(fm.error)}`;
   return typeof value === 'string' ? `the text ${label(value)}` : `${typeof value} ${String(value)}`;
}

function readsAs(value: unknown, text: string, reading: PlainReading): boolean {
   if (reading === 'text') return value === text;
   if (reading === 'number') return typeof value === 'number';
   return value === reading;
}

test('a plain scalar is typed by the YAML 1.2 core schema, alike in every position', () => {
   const wrong: string[] = [];
   for (const [text, reading] of PLAIN_SCALARS) {
      const value = parseFrontmatter(`---\nk: ${text}\n---\n`);
      const entry = parseFrontmatter(`---\nk:\n  - ${text}\n---\n`);
      const first = (entry.data?.k as unknown[] | undefined)?.[0];
      if (!readsAs(value.data?.k, text, reading) || !readsAs(first, text, reading)) {
         wrong.push(`${label(text)}: as a value ${shown(value, value.data?.k)}; as an entry ${shown(entry, first)}`);
      }
   }
   assert.deepEqual(wrong, []);
});

/** Each text holds one character YAML allows nowhere, and the code point it names. */
const DISALLOWED: [string, string][] = [
   ['Ja\u0001ne', 'U+0001'],
   ['\u0001Jane', 'U+0001'],
   ['Jane\u0001', 'U+0001'],
   ['Ja\u001bne', 'U+001B'],
   ['\u001bJane', 'U+001B'],
   ['Jane\u001b', 'U+001B'],
   ['Ja\u007fne', 'U+007F'],
   ['\u007fJane', 'U+007F'],
   ['Jane\u007f', 'U+007F'],
   ['Ja\u0080ne', 'U+0080'],
   ['\u0080Jane', 'U+0080'],
   ['Jane\u0080', 'U+0080'],
   ['Ja\u009fne', 'U+009F'],
   ['\u009fJane', 'U+009F'],
   ['Jane\u009f', 'U+009F'],
   ['Ja\ufffene', 'U+FFFE'],
   ['\ufffeJane', 'U+FFFE'],
   ['Jane\ufffe', 'U+FFFE'],
   ['Ja\uffffne', 'U+FFFF'],
   ['\uffffJane', 'U+FFFF'],
   ['Jane\uffff', 'U+FFFF'],
   ['"Ja\u0001ne"', 'U+0001'],
   ['"Ja\u007fne"', 'U+007F'],
   ['"Ja\ufffene"', 'U+FFFE'],
];

/** The frontmatter error for a block holding the character `code` names. */
const disallowed = (code: string): string =>
   `invalid YAML: the frontmatter holds ${code}, a character YAML does not allow`;

test('a character YAML does not allow is a frontmatter error, in the same words in every SDK', () => {
   const blocks: [string, string][] = [
      ...DISALLOWED.map(([text, code]): [string, string] => [`k: ${text}\n`, code]),
      // The block is checked whole, so a comment is no hiding place, and the first
      // such character is the one named.
      ['k: Jane\n# a note \u0001\n', 'U+0001'],
      ['k: Ja\u001bne\nl: Ja\u0001ne\n', 'U+001B'],
   ];
   const wrong: string[] = [];
   for (const [block, code] of blocks) {
      const fm = parseFrontmatter(`---\n${block}---\n\nBody.\n`);
      if (fm.data !== null || fm.body !== '\nBody.\n' || fm.error !== disallowed(code)) {
         wrong.push(`${label(block)}: ${shown(fm, fm.data?.k)}`);
      }
   }
   assert.deepEqual(wrong, []);
   // Tab, line feed, carriage return and U+0085 are allowed, and so are characters
   // just past the set's edges.
   const allowed = parseFrontmatter('---\r\nk: "a\tb\u0085c\u00a0d\ufffde\u{10000}f"\r\n---\r\n');
   assert.equal(allowed.error, undefined);
   assert.equal(typeof allowed.data?.k, 'string');
});

test('a block the YAML library cannot build is a frontmatter error or its text, never an exception', () => {
   const rows: [string, string | undefined][] = [
      [`k: ${'['.repeat(3000)}x${']'.repeat(3000)}`, undefined],
      ['k: !!int 0b_', '0b_'],
      ['k: !!float x', 'x'],
      ['k: !!bool x', 'x'],
   ];
   for (const [block, text] of rows) {
      const fm = parseFrontmatter(`---\n${block}\n---\n`);
      if (fm.error !== undefined) assert.match(fm.error, /^invalid YAML: /, label(block));
      if (text !== undefined) assert.equal(fm.data?.k, text, label(block));
   }
});

/** A key case: the lines added to a profile's own four keys, and either the reader's
 * exact error or the keys of every mapping the result holds, in document order. The
 * root's list names only the keys the case adds. */
type KeyCase = [string, string[], string | string[][]];

const duplicate = (key: string): string => `invalid YAML: duplicate key: ${key}`;
const COLLECTION_KEY = 'invalid YAML: a sequence or a mapping is used as a mapping key';

/** A key given twice in two spellings, then a key alone, then keys in a nested mapping
 * and keys an alias names. */
const KEY_CASES: KeyCase[] = [
   ['0 | 0.0', ['0: a', '0.0: b'], duplicate('0')],
   ['0 | 0e0', ['0: a', '0e0: b'], duplicate('0')],
   ['0 | -0', ['0: a', '-0: b'], duplicate('0')],
   ['0 | 00', ['0: a', '00: b'], duplicate('0')],
   ['0 | -0.0', ['0: a', '-0.0: b'], duplicate('0')],
   ['0.0 | 0e0', ['0.0: a', '0e0: b'], duplicate('0')],
   ['false | 0', ['false: a', '0: b'], [['false', '0']]],
   ['false | 0e0', ['false: a', '0e0: b'], [['false', '0']]],
   ['false | 0.0', ['false: a', '0.0: b'], [['false', '0']]],
   ['true | 1', ['true: a', '1: b'], [['true', '1']]],
   ['true | 1.0', ['true: a', '1.0: b'], [['true', '1']]],
   ['true | True', ['true: a', 'True: b'], duplicate('true')],
   ['true | "true"', ['true: a', '"true": b'], duplicate('true')],
   ["false | 'false'", ['false: a', "'false': b"], duplicate('false')],
   ['null | ~', ['null: a', '~: b'], duplicate('')],
   ['null | Null', ['null: a', 'Null: b'], duplicate('')],
   ['null | "null"', ['null: a', '"null": b'], [['', 'null']]],
   ['null | ""', ['null: a', '"": b'], duplicate('')],
   ["~ | ''", ['~: a', "'': b"], duplicate('')],
   ['null | ?', ['null: a', '?', ': b'], duplicate('')],
   ['0 | "0"', ['0: a', '"0": b'], duplicate('0')],
   ["0 | '0'", ['0: a', "'0': b"], duplicate('0')],
   ['"0" | \'0\'', ['"0": a', "'0': b"], duplicate('0')],
   ['1 | 1.0', ['1: a', '1.0: b'], duplicate('1')],
   ['1e3 | 1000', ['1e3: a', '1000: b'], duplicate('1000')],
   ['1e3 | "1000"', ['1e3: a', '"1000": b'], duplicate('1000')],
   ['017 | 17', ['017: a', '17: b'], duplicate('17')],
   ['017 | 15', ['017: a', '15: b'], [['17', '15']]],
   ['0o17 | 15', ['0o17: a', '15: b'], duplicate('15')],
   ['0x1f | 31', ['0x1f: a', '31: b'], duplicate('31')],
   ['1_000 | 1000', ['1_000: a', '1000: b'], [['1_000', '1000']]],
   ['0b11 | 3', ['0b11: a', '3: b'], [['0b11', '3']]],
   ['1:30 | 90', ['1:30: a', '90: b'], [['1:30', '90']]],
   ['.inf | ".inf"', ['.inf: a', '".inf": b'], duplicate('.inf')],
   ['.nan | .nan', ['.nan: a', '.nan: b'], duplicate('.nan')],
   ['<< | "<<"', ['<<: a', '"<<": b'], duplicate('<<')],
   ['yes | true', ['yes: a', 'true: b'], [['yes', 'true']]],
   ['1e21 | "1e+21"', ['1e21: a', '"1e+21": b'], duplicate('1e+21')],
   ['1e6 | 1000000', ['1e6: a', '1000000: b'], duplicate('1000000')],
   ['1e6 | "1000000"', ['1e6: a', '"1000000": b'], duplicate('1000000')],
   ['1e-7 | "1e-7"', ['1e-7: a', '"1e-7": b'], duplicate('1e-7')],
   ['0.000001 | "0.000001"', ['0.000001: a', '"0.000001": b'], duplicate('0.000001')],
   ['2^53 | 2^53 + 1', ['9007199254740992: a', '9007199254740993: b'], duplicate('9007199254740992')],
   [
      '99999999999999999999 | "100000000000000000000"',
      ['99999999999999999999: a', '"100000000000000000000": b'],
      duplicate('100000000000000000000'),
   ],
   ['&k a | *k', ['&k a: a', '*k : b'], duplicate('a')],
   ['x | x', ['x: a', 'x: b'], duplicate('x')],
   ['true', ['true: a'], [['true']]],
   ['null', ['null: a'], [['']]],
   ['~', ['~: a'], [['']]],
   ['1e3', ['1e3: a'], [['1000']]],
   ['017', ['017: a'], [['17']]],
   ['0.5', ['0.5: a'], [['0.5']]],
   ['-0.0', ['-0.0: a'], [['0']]],
   ['1e21', ['1e21: a'], [['1e+21']]],
   ['1e6', ['1e6: a'], [['1000000']]],
   ['1e-7', ['1e-7: a'], [['1e-7']]],
   ['1.5e-7', ['1.5e-7: a'], [['1.5e-7']]],
   ['99999999999999999999', ['99999999999999999999: a'], [['100000000000000000000']]],
   ['2^53 + 1', ['9007199254740993: a'], [['9007199254740992']]],
   ['0x1f', ['0x1f: a'], [['31']]],
   ['"plain"', ['"plain": a'], [['plain']]],
   ['.inf', ['.inf: a'], [['.inf']]],
   ['[a, b]', ['[a, b]: a'], COLLECTION_KEY],
   ['{a: b}', ['{a: b}: a'], COLLECTION_KEY],
   ['? [a]', ['? [a]', ': a'], COLLECTION_KEY],
   ['false | 0e0 under owners', ['owners:', '  - false: a', '    0e0: b'], [['owners'], ['false', '0']]],
   ['an alias key to a sequence', ['x: &s [a]', '*s : b'], COLLECTION_KEY],
   ['an alias key to its own mapping', ['x: &m', '  *m : b'], COLLECTION_KEY],
];

/** The keys of every mapping in a value, the outermost first, each list sorted. */
function mappingKeys(value: unknown, into: string[][] = []): string[][] {
   if (Array.isArray(value)) {
      for (const item of value) mappingKeys(item, into);
   } else if (value !== null && typeof value === 'object') {
      into.push(Object.keys(value).sort());
      for (const item of Object.values(value)) mappingKeys(item, into);
   }
   return into;
}

test('mapping keys are strings, and two keys with one string are a duplicate', () => {
   const wrong: string[] = [];
   for (const [name, lines, expected] of KEY_CASES) {
      const block = ['---', 'id: keys', 'name: Keys', 'role: reviewer', 'purpose: Keys.', ...lines, '---', ''];
      const fm = parseFrontmatter(block.join('\n'));
      const want =
         typeof expected === 'string'
            ? `error ${expected}`
            : `keys ${JSON.stringify([
                 [...expected[0], 'id', 'name', 'purpose', 'role'].sort(),
                 ...expected.slice(1).map((keys) => [...keys].sort()),
              ])}`;
      const got = fm.error !== undefined ? `error ${fm.error}` : `keys ${JSON.stringify(mappingKeys(fm.data))}`;
      if (got !== want) wrong.push(`${name}: got ${got}; want ${want}`);
   }
   assert.deepEqual(wrong, []);
});

const CYCLE = 'invalid YAML: an alias refers to a node that contains it';
const TOO_DEEP = 'invalid YAML: the frontmatter nests more than 100 levels';
const TOO_MANY = 'invalid YAML: the aliases bring in more than 1000000 values';

/** A flow sequence of `count` copies of `item`. */
const copies = (count: number, item: string): string => `[${Array<string>(count).fill(item).join(', ')}]`;

/** An alias chain: `a0` a scalar, each entry after it a sequence holding an alias to
 * the one before, so entry `i` nests `i` levels. */
function chain(entries: number): string[] {
   const lines = ['a0: &a0 x'];
   for (let i = 1; i <= entries; i++) lines.push(`a${i}: &a${i} [*a${i - 1}]`);
   return lines;
}

/** Anchors ten to a level: `l0` holds ten scalars, each level after it ten aliases to
 * the level before. */
function laughs(levels: number): string[] {
   const lines = [`l0: &l0 ${copies(10, 'x')}`];
   for (let i = 1; i <= levels; i++) lines.push(`l${i}: &l${i} ${copies(10, `*l${i - 1}`)}`);
   return lines;
}

/** A flow mapping of `count` keys with no value. */
const emptyKeys = (count: number): string => `{${Array.from({ length: count }, (_, i) => `k${i}`).join(', ')}}`;

/** A sequence nested `levels` deep around one scalar. */
const nested = (levels: number): string => `${'['.repeat(levels)}x${']'.repeat(levels)}`;

/** A block mapping `levels` deep, the frontmatter's own mapping the first. */
const blockMapping = (levels: number): string[] =>
   Array.from({ length: levels }, (_, i) => `${'  '.repeat(i)}k${i}:${i === levels - 1 ? ' x' : ''}`);

/** Each block, and the reader's exact error, or undefined where it reads. */
const STRUCTURE_CASES: [string, string[], string | undefined][] = [
   ['an alias to a scalar', ['owners: [&o Jo, *o]'], undefined],
   ['a sequence holding an alias to itself', ['owners: &a [*a]'], CYCLE],
   ['a mapping whose sequence holds an alias to it', ['m: &m {k: [*m]}'], CYCLE],
   ['a pairs entry holding an alias to its sequence', ['kind: &a !!pairs [x: *a]'], CYCLE],
   ['an anchored pairs entry holding an alias to itself', ['kind: !!pairs [ &a {x: *a} ]'], CYCLE],
   ['an anchored omap entry holding an alias to itself', ['kind: !!omap [ &a {x: *a} ]'], CYCLE],
   ['a key given twice before a later cycle', ['a: x', 'a: y', 'b: &b [*b]'], duplicate('a')],
   [
      'exactly 1,000,000 values: 9,999 entries aliased 100 times',
      [`a: &a ${copies(9999, 'x')}`, `b: ${copies(100, '*a')}`],
      undefined,
   ],
   [
      'one value more: and one scalar alias',
      ['a0: &a0 x', `a: &a ${copies(9999, 'x')}`, `b: [${Array<string>(100).fill('*a').join(', ')}, *a0]`],
      TOO_MANY,
   ],
   [
      'exactly 1,000,000 values: 4,999 keys with no value aliased 100 times, and 100 scalar aliases',
      ['x: &x a', `m: &m ${emptyKeys(4999)}`, `b: ${copies(100, '*m')}`, `c: ${copies(100, '*x')}`],
      undefined,
   ],
   [
      'one value more: 101 scalar aliases',
      ['x: &x a', `m: &m ${emptyKeys(4999)}`, `b: ${copies(100, '*m')}`, `c: ${copies(101, '*x')}`],
      TOO_MANY,
   ],
   ['anchors ten to a level, to level 5', laughs(5), TOO_MANY],
   ['101 aliases to one scalar', ['x: &x a', `l: ${copies(101, '*x')}`], undefined],
   ['100 levels through aliases: 99 chain entries', [...chain(99), 'purpose: *a99'], undefined],
   ['101 levels through aliases: 100 chain entries', [...chain(100), 'purpose: *a100'], TOO_DEEP],
   ['100 levels: 99 nested sequences', [`purpose: ${nested(99)}`], undefined],
   ['101 levels: 100 nested sequences', [`purpose: ${nested(100)}`], TOO_DEEP],
   ['a pairs entry holding 150 nested sequences', [`purpose: !!pairs [x: ${nested(150)}]`], TOO_DEEP],
   ['a chain of 1,200 entries', [...chain(1200), 'kind: *a1200'], TOO_DEEP],
   ['a block mapping 101 levels deep', blockMapping(101), TOO_DEEP],
];

test('an alias reads as the node it names, and a cycle, a nesting past the depth bound or an expansion past the count is a frontmatter error', () => {
   const wrong: string[] = [];
   for (const [name, lines, expected] of STRUCTURE_CASES) {
      const fm = parseFrontmatter(['---', ...lines, '---', ''].join('\n'));
      const got = fm.error ?? (fm.data === null ? 'no data' : undefined);
      if (got !== expected) wrong.push(`${name}: got ${got ?? 'a value'}; want ${expected ?? 'a value'}`);
   }
   assert.deepEqual(wrong, []);
});

// The Python and Go readers read these two blocks their own way, as they read `!!pairs`
// and `!!omap` without the anchor, so the blocks are not in the shared tables.
test('an anchor on a pairs or omap entry keeps the TypeScript reading: an omap key given twice through an alias is refused, and an empty pairs entry has a null key', () => {
   const omap = parseFrontmatter(['---', 'k: &k x', 'kind: !!omap [ &e {x: 1}, { *k : 2 } ]', '---', ''].join('\n'));
   assert.equal(omap.error, 'invalid YAML: Ordered maps must not include duplicate keys');
   const pairs = parseFrontmatter(['---', 'kind: !!pairs [ &e {} ]', '---', ''].join('\n'));
   assert.equal(pairs.error, undefined);
   assert.deepEqual(pairs.data, { kind: [{ '': null }] });
});

/** The typed words of the three readers' split forms, in the table's order, then three
 * leading-zero runs and a long one. Parity's first scenario holds the same profile. */
const PLAIN_WORDS = [
   ...['08', '09', '0o17', '0o0', '0b11', '0b0', '-0b11', '+0b11', '-0x1f', '+0x1f'],
   ...['1_000', '1__', '0_7', '0_', '-1_0', '0x1_f', '0b1_1'],
   ...['-.5', '+.5', '1e3', '1E3', '1e+3', '1e-3', '1.5e3', '1.e3', '.5e3', '1e999'],
   ...['1_0.5', '1_.', '1._', '1.5_', '.5_', '1_000.5e+3'],
   ...['.inf', '.Inf', '.INF', '-.inf', '+.inf', '-.Inf', '+.INF', '.nan', '.NaN', '.NAN'],
   ...['1:30', '12:30:45', '1:5', '1:59', '-1:30', '+1:30', '1_0:30', '1:30.5', '1:30.', '0:30.5', '0:30.'],
   ...['1:2:3.4', '10:10', '100:00', '<<', '=', '0e0'],
   ...['0123', '017', '-017', `${'0'.repeat(4400)}17`],
];

test('a profile holding hand-written plain words reports one set of findings', () => {
   const fm = parseFrontmatter(
      [
         '---',
         'id: plain-words',
         'name: Plain words',
         'role: reviewer',
         'inherits: core',
         'owners:',
         ...PLAIN_WORDS.map((word) => `  - ${word}`),
         '---',
         '',
      ].join('\n'),
   );
   assert.equal(fm.error, undefined);
   // The entries every reader types: the numbers among the words, and the four runs.
   const typed = [0, 1, 2, 3, 17, 18, 19, 20, 21, 22, 23, 24, 25, 59, 60, 61, 62, 63];
   assert.deepEqual(
      [...schemaErrors('agent-profile', fm.data)].sort(),
      typed.map((n) => `/owners/${n} must be of type string`).sort(),
   );
});

// --- A nesting deeper than the YAML library composes ---
// The Python and Go suites hold the same rows. Each YAML library gives up at a depth of
// its own, which moves with the runtime and with what the process has read before, so
// a block past 100 levels is refused in the depth bound's words wherever that happens.

/** A value nested `levels` flow sequences deep around `scalar`, under the key `k`. */
const deepValue = (levels: number, scalar = 'x'): string => `k: ${'['.repeat(levels)}${scalar}${']'.repeat(levels)}`;

/** A block nested past the bound, and how many times in a row it is read. */
type DeepBlock = [string, string, number];

const DEEP_BLOCKS: DeepBlock[] = [
   ...[100, 101, 487, 488, 744, 3000, 10001].map((n): DeepBlock => [`${n} sequences`, deepValue(n), 1]),
   ['3000 flow mappings', `k: ${'{a: '.repeat(3000)}x${'}'.repeat(3000)}`, 1],
   ...[3000, 10001].map((n): DeepBlock => [`${n} block sequences`, `k:\n${'- '.repeat(n)}x`, 1]),
   ['a block mapping 1000 levels deep', blockMapping(1000).join('\n'), 1],
   ...[744, 760].flatMap((n) =>
      ['true', '0x1f'].map((scalar): DeepBlock => [`${n} sequences around ${scalar}`, deepValue(n, scalar), 3]),
   ),
];

test('a block nested deeper than the YAML library composes is the depth refusal', () => {
   const read = parseFrontmatter(`---\n${deepValue(99)}\n---\n\nBody.\n`);
   assert.equal(read.error, undefined);
   assert.ok(read.data !== null && 'k' in read.data);
   const wrong: string[] = [];
   for (const [name, block, reads] of DEEP_BLOCKS) {
      for (let i = 1; i <= reads; i++) {
         const fm = parseFrontmatter(`---\n${block}\n---\n\nBody.\n`);
         if (fm.data !== null || fm.body !== '\nBody.\n' || fm.error !== TOO_DEEP) {
            wrong.push(`${name}, read ${i}: ${shown(fm, fm.data?.k)}`);
         }
      }
   }
   assert.deepEqual(wrong, []);
});

/** What a reader may give a block with a second fault, by name. */
const SECOND_FAULT_ANSWERS = {
   'the depth refusal': (error?: string) => error === TOO_DEEP,
   'another frontmatter error': (error?: string) => error?.startsWith('invalid YAML: ') === true && error !== TOO_DEEP,
   // TypeScript only: the library's error for the tag stands beside a refusal of the
   // walk other than the depth.
   'another frontmatter error, not the key': (error?: string) =>
      error?.startsWith('invalid YAML: ') === true && error !== TOO_DEEP && error !== duplicate('a'),
   'no depth refusal': (error?: string) => error !== TOO_DEEP,
   // TypeScript only: the library's own error for an omap that gives one key twice,
   // compared by its start, since the library goes on to say where in the block it is.
   'the omap error': (error?: string) =>
      error?.startsWith('invalid YAML: Ordered maps must not include duplicate keys') === true,
};

// A block whose second fault the three readers meet in different orders is in no row:
// they still name different errors for it.
const SECOND_FAULT: [string, string[], keyof typeof SECOND_FAULT_ANSWERS][] = [
   ['3000 sequences, then a key given twice', [deepValue(3000), 'a: 1', 'a: 2'], 'the depth refusal'],
   ['an unclosed quote, then 3000 sequences', ['a: "p', deepValue(3000)], 'another frontmatter error'],
   ['!!timestamp x inside 150 sequences', [deepValue(150, '!!timestamp x')], 'the depth refusal'],
   ['a key given twice, then !!timestamp x', ['a: 1', 'a: 2', 'k: !!timestamp x'], 'another frontmatter error'],
   ['!!timestamp x alone', ['k: !!timestamp x'], 'no depth refusal'],
   ['!!timestamp x inside 99 sequences', [deepValue(99, '!!timestamp x')], 'no depth refusal'],
];

/** An omap that gives one key twice, which the library's tag for it refuses. */
const OMAP_KEY_TWICE = '!!omap [{a: 1}, {a: 2}]';

// TypeScript only, since the Python and Go readers read an omap their own way: the
// library's error for a tag it cannot resolve stands beside a refusal of the walk other
// than the depth, and inside the depth bound it is never turned into the depth refusal.
const SECOND_FAULT_TYPESCRIPT: [string, string[], keyof typeof SECOND_FAULT_ANSWERS][] = [
   ['an omap key given twice inside 150 sequences', [deepValue(150, OMAP_KEY_TWICE)], 'the depth refusal'],
   [
      'a key given twice, then an omap key given twice',
      ['a: 1', 'a: 2', `k: ${OMAP_KEY_TWICE}`],
      'another frontmatter error, not the key',
   ],
   ['an omap key given twice', [`k: ${OMAP_KEY_TWICE}`], 'the omap error'],
   ['an omap key given twice inside 90 sequences', [deepValue(90, OMAP_KEY_TWICE)], 'the omap error'],
];

test('a second fault beside a deep nesting is reported in the order the reader meets them', () => {
   const wrong: string[] = [];
   for (const [name, lines, want] of [...SECOND_FAULT, ...SECOND_FAULT_TYPESCRIPT]) {
      const fm = parseFrontmatter(['---', ...lines, '---', '', 'Body.', ''].join('\n'));
      if (!SECOND_FAULT_ANSWERS[want](fm.error)) wrong.push(`${name}: got ${shown(fm, fm.data?.k)}; want ${want}`);
   }
   assert.deepEqual(wrong, []);
});

// --- Explicit !!timestamp, !!binary and !!set tags ---
// The Python and Go suites hold the same rows, by name and in this order, each with its
// own word list and generator, so the three SDKs read one tagged scalar to one value and
// one key, and one tagged mapping to one mapping.

/** A row: its name, the block's lines, and either the reader's exact error or the whole
 * value it returns. */
type TaggedRow = [string, string[], { error: string } | { data: unknown }];

/** A value `levels` sets deep around one word, under the key `k`. */
const sets = (levels: number): string => `k: ${'!!set {a: '.repeat(levels)}x${'}'.repeat(levels)}`;

/** What {@link sets} reads as: `levels` mappings, each holding the next under `a`. */
const nestedSets = (levels: number): unknown => (levels === 0 ? 'x' : { a: nestedSets(levels - 1) });

/**
 * Words the YAML 1.2 core schema types when no tag is written, each as written and as its
 * text: one of each class the core schema types (a decimal, hexadecimal, octal and
 * exponent number, a fraction, the booleans in two casings, null in its spellings and
 * nothing), quoted where a quote is what keeps the text, and `.inf`, a number with no
 * finite value, which every reader already keeps as text.
 */
const TYPED_WORDS: [string, string][] = [
   ['2001', '2001'],
   ['1234', '1234'],
   ['0x1f', '0x1f'],
   ['0o17', '0o17'],
   ['1e3', '1e3'],
   ['-.5', '-.5'],
   ['true', 'true'],
   ['TRUE', 'TRUE'],
   ['false', 'false'],
   ['null', 'null'],
   ['NULL', 'NULL'],
   ['~', '~'],
   ['', ''],
   ['""', ''],
   ['"1234"', '1234'],
   ['"true"', 'true'],
   ['.inf', '.inf'],
];

/** Each typed word under each scalar tag, as a value and then as a key: the tag keeps the
 * text, so neither is the number, boolean or null the word spells untagged. */
const typedWordRows = (): TaggedRow[] =>
   ['!!timestamp', '!!binary'].flatMap((tag) =>
      TYPED_WORDS.flatMap(([written, text]): TaggedRow[] => {
         const tagged = written === '' ? tag : `${tag} ${written}`;
         const name = written === '' ? `${tag} over nothing` : tagged;
         return [
            [name, [`k: ${tagged}`], { data: { k: text } }],
            [`${name} as a key`, [`? ${tagged}`, ': v'], { data: { [text]: 'v' } }],
         ];
      }),
   );

/** A `%YAML 1.1` directive document, whose schema holds tags of these three names. A bare
 * `---` line inside the block would end the frontmatter, so the document opens with
 * `--- !!map`. */
const YAML_1_1 = ['%YAML 1.1', '--- !!map'];

const TAGGED: TaggedRow[] = [
   ['a date', ['k: !!timestamp 2001-01-01'], { data: { k: '2001-01-01' } }],
   [
      'a date-time with a zone',
      ['k: !!timestamp 2001-12-14t21:59:43.10-05:00'],
      { data: { k: '2001-12-14t21:59:43.10-05:00' } },
   ],
   [
      'a date-time with spaces and a short zone',
      ['k: !!timestamp 2001-12-14 21:59:43.10 -5'],
      { data: { k: '2001-12-14 21:59:43.10 -5' } },
   ],
   ['a date-time in UTC', ['k: !!timestamp 2001-12-15T02:59:43.1Z'], { data: { k: '2001-12-15T02:59:43.1Z' } }],
   ['a date-time with no zone', ['k: !!timestamp 2001-12-14T21:59:43'], { data: { k: '2001-12-14T21:59:43' } }],
   ['a date no calendar holds', ['k: !!timestamp 2001-13-45'], { data: { k: '2001-13-45' } }],
   ['a word that is not a date', ['k: !!timestamp x'], { data: { k: 'x' } }],
   ['a quoted date', ['k: !!timestamp "2001-01-01"'], { data: { k: '2001-01-01' } }],
   ['base64 text', ['k: !!binary aGk='], { data: { k: 'aGk=' } }],
   [
      'base64 text in a block scalar',
      ['k: !!binary |', '  aGVsbG8g', '  d29ybGQ='],
      { data: { k: 'aGVsbG8g\nd29ybGQ=\n' } },
   ],
   [
      'a tagged scalar and an alias to it',
      ['a: &t !!timestamp 2001-01-01', 'b: *t'],
      { data: { a: '2001-01-01', b: '2001-01-01' } },
   ],
   ['a date as a key', ['? !!timestamp 2001-01-01', ': v'], { data: { '2001-01-01': 'v' } }],
   [
      'a date-time with a zone as a key',
      ['? !!timestamp 2001-12-14t21:59:43.10-05:00', ': v'],
      { data: { '2001-12-14t21:59:43.10-05:00': 'v' } },
   ],
   [
      'a date-time with no zone as a key',
      ['? !!timestamp 2001-12-14T21:59:43', ': v'],
      { data: { '2001-12-14T21:59:43': 'v' } },
   ],
   ['a word that is not a date as a key', ['? !!timestamp x', ': v'], { data: { x: 'v' } }],
   ['base64 text as a key', ['? !!binary aGk=', ': v'], { data: { 'aGk=': 'v' } }],
   [
      'an alias to a tagged scalar as a key',
      ['a: &t !!timestamp 2001-01-01', '? *t', ': v'],
      { data: { a: '2001-01-01', '2001-01-01': 'v' } },
   ],
   [
      'a tagged date and the same text as keys',
      ['? !!timestamp 2001-01-01', ': a', '2001-01-01: b'],
      { error: duplicate('2001-01-01') },
   ],
   [
      'one instant in two spellings as keys',
      ['? !!timestamp 2001-01-01', ': a', '? !!timestamp 2001-01-01T00:00:00Z', ': b'],
      { data: { '2001-01-01': 'a', '2001-01-01T00:00:00Z': 'b' } },
   ],
   [
      'base64 text and what it decodes to as keys',
      ['? !!binary aGk=', ': a', 'hi: b'],
      { data: { 'aGk=': 'a', hi: 'b' } },
   ],
   ['base64 text and the same text as keys', ['? !!binary aGk=', ': a', 'aGk=: b'], { error: duplicate('aGk=') }],
   ['a set', ['k: !!set {a: null}'], { data: { k: { a: null } } }],
   ['a set of two words', ['k: !!set {a, b}'], { data: { k: { a: null, b: null } } }],
   ['a set in block form', ['k: !!set', '  ? a', '  ? b'], { data: { k: { a: null, b: null } } }],
   ['an empty set', ['k: !!set {}'], { data: { k: {} } }],
   ['a set with a value that is not null', ['k: !!set {a: 1}'], { data: { k: { a: 1 } } }],
   ['sets in a sequence', ['k: [!!set {a}, !!set {b: 1}]'], { data: { k: [{ a: null }, { b: 1 }] } }],
   [
      'a set and an alias to it',
      ['a: &s !!set {x, y}', 'b: *s'],
      { data: { a: { x: null, y: null }, b: { x: null, y: null } } },
   ],
   ['a set as a key', ['? !!set {a: null}', ': v'], { error: COLLECTION_KEY }],
   ['a set with a value that is not null as a key', ['? !!set {a: 1}', ': v'], { error: COLLECTION_KEY }],
   ['a key given twice in a set', ['k: !!set {a: null, a: null}'], { error: duplicate('a') }],
   ['a set holding an alias to itself', ['k: &a !!set {b: *a}'], { error: CYCLE }],
   ['100 levels: 99 nested sets', [sets(99)], { data: { k: nestedSets(99) } }],
   ['101 levels: 100 nested sets', [sets(100)], { error: TOO_DEEP }],
   [
      'a key given twice, then a set with a value that is not null',
      ['a: 1', 'a: 2', 'k: !!set {a: 1}'],
      { error: duplicate('a') },
   ],
   ...typedWordRows(),
   [
      'a tagged hexadecimal word and the number it spells as keys',
      ['? !!binary 0x1f', ': a', '31: b'],
      { data: { '0x1f': 'a', '31': 'b' } },
   ],
   ['a tagged null word and a null key', ['? !!timestamp null', ': a', '~: b'], { data: { null: 'a', '': 'b' } }],
   ['digits in a block scalar with its line break stripped', ['k: !!binary |-', '  1234'], { data: { k: '1234' } }],
   // The same tags where the directive's schema has its own: the reader's tags are the
   // ones used, so the tagged value reads as it reads with no directive.
   ['under a %YAML 1.1 directive, base64 text', [...YAML_1_1, 'k: !!binary aGk='], { data: { k: 'aGk=' } }],
   [
      'under a %YAML 1.1 directive, base64 text as a key',
      [...YAML_1_1, '? !!binary aGk=', ': v'],
      { data: { 'aGk=': 'v' } },
   ],
   ['under a %YAML 1.1 directive, a date', [...YAML_1_1, 'k: !!timestamp 2001-01-01'], { data: { k: '2001-01-01' } }],
   [
      'under a %YAML 1.1 directive, a date as a key',
      [...YAML_1_1, '? !!timestamp 2001-01-01', ': v'],
      { data: { '2001-01-01': 'v' } },
   ],
   [
      'under a %YAML 1.1 directive, a set with a value that is not null',
      [...YAML_1_1, 'k: !!set {a: 1}'],
      { data: { k: { a: 1 } } },
   ],
   [
      'under a %YAML 1.1 directive, a set as a key',
      [...YAML_1_1, '? !!set {a: null}', ': v'],
      { error: COLLECTION_KEY },
   ],
];

test("an explicit !!timestamp or !!binary tag reads as the scalar's text and !!set as its mapping, as a value and as a key", () => {
   const wrong: string[] = [];
   for (const [name, lines, want] of TAGGED) {
      const fm = parseFrontmatter(['---', ...lines, '---', ''].join('\n'));
      const read =
         'error' in want
            ? fm.error === want.error && fm.data === null
            : fm.error === undefined && isDeepStrictEqual(fm.data, want.data);
      if (!read) wrong.push(`${name}: got ${fm.error !== undefined ? `error ${fm.error}` : JSON.stringify(fm.data)}`);
   }
   assert.deepEqual(wrong, []);
});

// --- CRLF line endings ---
// A Windows contributor or core.autocrlf=true authors every line with \r\n. The
// block's last line must keep its whole terminator: a bare \r left behind folds
// into the last scalar's value, which the Go and Python SDKs never did.

/** Join lines with CRLF terminators, the way a Windows editor writes a file. */
const crlf = (...lines: string[]): string => lines.map((line) => `${line}\r\n`).join('');

/** The scan result a profile's bytes produce, as scanFrontmatterArtifact builds it. */
function scanned(relPath: string, text: string): ScannedProfile {
   const fm = parseFrontmatter(text);
   return { relPath, frontmatter: fm.data, body: fm.body, findings: [] };
}

test('CRLF: the last frontmatter field keeps no trailing carriage return', () => {
   const fm = parseFrontmatter(crlf('---', 'id: reviewer', 'role: reviewer', '---', '', 'Body.'));
   assert.equal(fm.error, undefined);
   assert.equal(fm.data!.role, 'reviewer');
   assert.equal(fm.body, '\r\nBody.\r\n');
});

test('CRLF: a profile whose last key is `inherits` passes schema and resolves', () => {
   const base = scanned(
      'docs/agents/core.md',
      crlf(
         '---',
         'id: core',
         'name: Core',
         'role: core',
         'requiredRead:',
         '  - docs/boot-profile.md',
         'mustAskWhen:',
         '  - always',
         '---',
         '',
         '# Core',
      ),
   );
   const derived = scanned(
      'docs/agents/reviewer.md',
      crlf('---', 'id: reviewer', 'name: Reviewer', 'role: reviewer', 'inherits: core', '---', '', '# Reviewer'),
   );
   assert.deepEqual(schemaErrors('agent-profile', derived.frontmatter), []);
   const resolved = resolveAgentProfile(derived, [base, derived]);
   assert.deepEqual(resolved.findings, []);
   assert.deepEqual(resolved.sourceIds, ['core', 'reviewer']);
});

test('CRLF: a blank line before the closing fence still parses', () => {
   const fm = parseFrontmatter(crlf('---', 'id: reviewer', 'role: reviewer', '', '---', '', 'Body.'));
   assert.equal(fm.error, undefined);
   assert.equal(fm.data!.role, 'reviewer');
});

test('CRLF: a decision record reports its schema defect, not a YAML error', () => {
   const fm = parseFrontmatter(
      crlf('---', 'id: crlf-record', 'title: CRLF record', 'date: 2026-07-28', 'status: maybe', '', '---', '', 'Body.'),
   );
   assert.equal(fm.error, undefined);
   const errors = schemaErrors('decision-record', fm.data);
   assert.equal(errors.length, 1);
   assert.match(errors[0], /^\/status /);
});

test('LF documents parse identically, with LF terminators preserved', () => {
   const fm = parseFrontmatter('---\nid: reviewer\nrole: reviewer\n---\n\nBody.\n');
   assert.equal(fm.error, undefined);
   assert.equal(fm.data!.role, 'reviewer');
   assert.equal(fm.body, '\nBody.\n');
});

// --- A carriage return with no line feed after it ---
// The same table is in the Go and Python suites. A line that ends in a carriage return
// alone ends no fence. The last row's title is each SDK's own: inside a double-quoted
// value, this SDK's YAML library keeps a carriage return as a character, where the Go
// and Python libraries read it as a line break and fold it into a space.

/** Six lines with no blank line between them, so no terminator pairs with a neighbour. */
const DECLARED = ['---', 'id: declared', 'title: Declared title', '---', '# Heading', 'Text.'];

/** `lines`, each ended by `ending`, except the lines (counted from 1) that `at` names. */
const ended = (ending: string, at: Record<number, string> = {}, lines = DECLARED): string =>
   lines.map((line, i) => `${line}${at[i + 1] ?? ending}`).join('');

const LONE_CR = ended('\r');
const UNTERMINATED = 'unterminated frontmatter block';
const ENDINGS: [string, string, { data: Record<string, unknown> | null; error?: string; body?: string }][] = [
   ['LF on every line', ended('\n'), { data: { id: 'declared', title: 'Declared title' } }],
   ['CRLF on every line', ended('\r\n'), { data: { id: 'declared', title: 'Declared title' } }],
   ['a carriage return alone on every line', LONE_CR, { data: null, body: LONE_CR }],
   ['a carriage return alone on line 1, LF on the rest', ended('\n', { 1: '\r' }), { data: null }],
   ['a carriage return alone on line 4, LF on the rest', ended('\n', { 4: '\r' }), { data: null, error: UNTERMINATED }],
   ['a carriage return alone on line 3, LF on the rest', ended('\n', { 3: '\r' }), { data: null, error: UNTERMINATED }],
   ['CR CR LF on every line', ended('\r\r\n'), { data: null }],
   [
      'LF on every line, a carriage return alone inside a double-quoted value',
      ended('\n', {}, ['---', 'id: declared', 'title: "one\r  two"', '---', '# Heading', 'Text.']),
      { data: { id: 'declared', title: 'one\r  two' } },
   ],
];

test('a line that ends in a carriage return alone ends no frontmatter fence', () => {
   const wrong: string[] = [];
   for (const [name, text, want] of ENDINGS) {
      const fm = parseFrontmatter(text);
      const read =
         isDeepStrictEqual(fm.data, want.data) &&
         fm.error === want.error &&
         (want.body === undefined || fm.body === want.body);
      if (!read) wrong.push(`${name}: got ${JSON.stringify([fm.data, fm.error, fm.body])}`);
   }
   assert.deepEqual(wrong, []);
});
