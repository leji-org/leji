import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { rmGuarded, writeFileGuarded } from '../dist/lib/fsx.js';
import { lejiRole, servablePath, writableTarget } from '../dist/lib/layout.js';

// The role rule under another name for the private tree: which entry a name is, and what
// every guard answers for it. The disk's answers are planted, so each case is decided the
// same way on every host; the last test asks the host's own disk.

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): string {
   const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-layout-')));
   temps.push(dir);
   return dir;
}

/** What a lookup of one name answers: a device and file number, or the code it fails with. */
type Answer = [dev: bigint, ino: bigint] | string;

const ROOT = path.resolve(path.sep, 'planted', 'repo');

/** Run `act` with each name under {@link ROOT} answered from `held`, and absent when it is
 * not there. A lookup that follows a link is an error. */
function planted<T>(held: Record<string, Answer>, act: () => T): T {
   const builtin = (fs as unknown as { default: typeof fs }).default;
   const real = { lstatSync: builtin.lstatSync, statSync: builtin.statSync };
   const lookup = (asked: fs.PathLike, options?: { bigint?: boolean; throwIfNoEntry?: boolean }): unknown => {
      const name = path.relative(ROOT, String(asked));
      const answer = held[name] ?? 'ENOENT';
      if (typeof answer !== 'string') {
         assert.equal(options?.bigint, true, 'the numbers are asked for whole');
         return { dev: answer[0], ino: answer[1] };
      }
      if (answer === 'ENOENT' && options?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error(`${answer}: planted`), { code: answer });
   };
   builtin.lstatSync = lookup as typeof fs.lstatSync;
   builtin.statSync = (() => assert.fail('a link was followed')) as unknown as typeof fs.statSync;
   syncBuiltinESMExports();
   try {
      return act();
   } finally {
      Object.assign(builtin, real);
      syncBuiltinESMExports();
   }
}

/** The three guards' answers for `rel` under the planted root. */
function judged(held: Record<string, Answer>, ...rel: string[]) {
   const abs = path.join(ROOT, ...rel);
   return planted(held, () => ({
      own: writableTarget(ROOT, abs, '.leji/dist'),
      plain: writableTarget(ROOT, abs, null),
      served: servablePath(ROOT, abs),
      role: lejiRole(ROOT, abs),
   }));
}

/** The answers for a path in the private tree under another name, and for any other. */
const isPrivate = (role: string) => ({ own: { ok: false, role }, plain: { ok: false, role }, served: false, role });
const isOrdinary = { own: { ok: true }, plain: { ok: true }, served: true };

test('the role rule: a name that is the same entry as .leji is the private tree, whatever role is asked for', () => {
   const one: Answer = [1n, 7n];
   for (const [rel, role] of [
      [['.LEJI'], ''],
      [['.LEJI', 'dist'], 'dist'],
      [['.LEJI', 'dist', 'index.html'], 'dist'],
      [['.LEJI', 'viewer', 'index.html'], 'viewer'],
      [['.LEJI', 'mounts', 'other', 'a.md'], 'mounts'],
   ] as [string[], string][]) {
      assert.deepEqual(judged({ '.leji': one, '.LEJI': one }, ...rel), isPrivate(role), rel.join('/'));
   }
   // The disk decides, not the letters.
   assert.deepEqual(judged({ '.leji': one, other: one }, 'other', 'work', 'x'), isPrivate('work'), 'any other name');
});

test('the role rule: a name that is another entry than .leji is a folder of its own', () => {
   const rows: [string, Record<string, Answer>][] = [
      ['another file number', { '.leji': [1n, 7n], '.LEJI': [1n, 8n] }],
      ['another device', { '.leji': [1n, 7n], '.LEJI': [2n, 7n] }],
      ['numbers past 2^53', { '.leji': [1n, 2n ** 53n], '.LEJI': [1n, 2n ** 53n + 1n] }],
      ['.leji absent', { '.LEJI': [1n, 7n] }],
      ['the name absent', { '.leji': [1n, 7n] }],
   ];
   for (const [what, held] of rows) {
      const { role: _, ...rest } = judged(held, '.LEJI', 'dist', 'x');
      assert.deepEqual(rest, isOrdinary, what);
   }
});

test('the role rule: a lookup that fails for another reason than absence is the private tree', () => {
   for (const held of [
      { '.leji': 'EIO', '.LEJI': [1n, 7n] },
      { '.leji': [1n, 7n], '.LEJI': 'EACCES' },
      { '.leji': 'EIO' },
      { '.LEJI': 'EIO' },
   ] as Record<string, Answer>[]) {
      assert.deepEqual(judged(held, '.LEJI', 'dist', 'x'), isPrivate('dist'), JSON.stringify(Object.keys(held)));
   }
});

/** Unicode's Default_Ignorable_Code_Point as its ranges, the same rows in the three SDKs. */
const IGNORABLE: [first: number, last: number][] = [
   [0xad, 0xad],
   [0x34f, 0x34f],
   [0x61c, 0x61c],
   [0x115f, 0x1160],
   [0x17b4, 0x17b5],
   [0x180b, 0x180f],
   [0x200b, 0x200f],
   [0x202a, 0x202e],
   [0x2060, 0x206f],
   [0x3164, 0x3164],
   [0xfe00, 0xfe0f],
   [0xfeff, 0xfeff],
   [0xffa0, 0xffa0],
   [0xfff0, 0xfff8],
   [0x1bca0, 0x1bca3],
   [0x1d173, 0x1d17a],
   [0xe0000, 0xe0fff],
];

test('the role rule: where neither stands, a name equal to .leji without case or ignored characters is the private tree', () => {
   // Each range by its ends and its middle, and by the characters on either side of it.
   const ignored = IGNORABLE.flatMap(([a, b]) => [a, Math.floor((a + b) / 2), b]).map((c) => String.fromCodePoint(c));
   for (const c of ['\u200b', '\u00ad', '\ufe0f']) assert.ok(ignored.includes(c), 'in the planted list');
   const beside = IGNORABLE.flatMap(([a, b]) => [a - 1, b + 1]).map((c) => String.fromCodePoint(c));
   for (const name of ['.LEJI', '.Leji', '.lejI', ...ignored.map((c) => `.le${c}ji`), `${ignored.join('')}.LEJI`]) {
      assert.deepEqual(judged({}, name, 'dist', 'x'), isPrivate('dist'), JSON.stringify(name));
   }
   for (const name of [
      'leji',
      '.lejis',
      '.lej',
      '.lej\u0130',
      '.lej\u0131',
      'docs',
      ...beside.map((c) => `.le${c}ji`),
   ]) {
      const { role: _, ...rest } = judged({}, name, 'dist', 'x');
      assert.deepEqual(rest, isOrdinary, JSON.stringify(name));
   }
});

test('the role rule: the exact name keeps its own roles, and only the first name under the root is asked', () => {
   const one: Answer = [1n, 7n];
   const held = { '.leji': one, '.LEJI': one };
   const dist = judged(held, '.leji', 'dist', 'x');
   assert.deepEqual(dist, { own: { ok: true }, plain: { ok: false, role: 'dist' }, served: false, role: 'dist' });
   assert.equal(judged(held, '.leji', 'viewer', 'x').served, true);
   assert.deepEqual(judged(held, '.leji', 'DIST').own, { ok: false, role: 'DIST' }, 'a role is compared exactly');
   const { role: _, ...below } = judged(held, 'docs', '.LEJI', 'dist');
   assert.deepEqual(below, isOrdinary, 'a folder further down');
   assert.deepEqual(judged(held, '..', '.LEJI').own, { ok: false, outsideRoot: true }, 'outside the root');
});

test('the role rule on this disk: a stored .LEJI is private where the disk takes it for .leji, and ordinary where it does not', () => {
   const root = repo();
   fs.mkdirSync(path.join(root, '.LEJI', 'mounts', 'other'), { recursive: true });
   fs.writeFileSync(path.join(root, '.LEJI', 'mounts', 'other', 'held.md'), 'held\n');
   fs.symlinkSync(path.join('.LEJI', 'mounts', 'other'), path.join(root, 'docs'), 'dir');
   const one = fs.existsSync(path.join(root, '.leji'));
   const verdict = one ? { ok: false, role: 'mounts' } : { ok: true };
   const page = path.join(root, 'docs', 'new.md');
   assert.deepEqual(writeFileGuarded(root, page, null, 'x'), verdict, 'the write through the link');
   assert.equal(fs.existsSync(page), !one);
   assert.deepEqual(rmGuarded(root, path.join(root, '.LEJI', 'mounts'), '.leji/mounts'), verdict, 'the clear');
   assert.equal(fs.existsSync(path.join(root, '.LEJI', 'mounts', 'other', 'held.md')), one);
   // The first write cannot make the tree under another name.
   const fresh = repo();
   assert.deepEqual(writeFileGuarded(fresh, path.join(fresh, '.Leji', 'x'), '.leji/dist', 'x').ok, false);
   assert.deepEqual(fs.readdirSync(fresh), []);
});
