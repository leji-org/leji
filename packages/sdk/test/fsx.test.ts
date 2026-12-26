import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/index.js';
import * as fsx from '../dist/lib/fsx.js';
import {
   chmodGuarded,
   guardRoot,
   mkdirpGuarded,
   openWriteGuarded,
   renameGuarded,
   readTextWithin,
   resolvedPath,
   resolvedWithinRoot,
   type JudgedTarget,
   rmGuarded,
   standingEntry,
   verifiedTargetRead,
   walkMd,
   writeFileAtomicGuarded,
   writeFileGuarded,
} from '../dist/lib/fsx.js';
import { DIST_REL, LEJI_IGNORE_REL, type TargetVerdict, WORK_REL, writableTarget } from '../dist/lib/layout.js';
import { copyTree } from './helpers/copytree.ts';

/** The exported location form, the Windows root split and the swapped spelling, looked
 * up by name so that a build without them fails the tests that call them rather than
 * every test here. */
const exported = fsx as unknown as Record<string, unknown>;
function locate(root: string, abs: string): string | null {
   return (exported.resolvedUnderRoot as (root: string, abs: string) => string | null)(root, abs);
}
function splitRootWin(text: string): [string, string, string] {
   return (exported.splitRootWin as (text: string) => [string, string, string])(text);
}
function swappedSpelling(name: string): string | null {
   return (exported.swappedSpelling as (name: string) => string | null)(name);
}

// The write boundary at its own level: the strict within-root primitive, the rule
// `guardedWrite` applies through every convenience, and the verified read that
// decides what is standing at a target before anything acts on it. The canary suite
// pins the same rule through the commands; these pin the mechanism, so a port has a
// per-case oracle rather than an end-to-end one.

const temps: string[] = [];

/** A temp repository root, realpath-resolved (macOS hands out /var -> /private/var). */
function repo(): string {
   const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-fsx-')));
   temps.push(dir);
   return dir;
}

/** A destination outside any repository, for the escape cases. */
function outside(): string {
   const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-outside-')));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** Every entry under `dir`, recursively and sorted: what shows that nothing changed there. */
function listing(dir: string): string[] {
   return fs.readdirSync(dir, { encoding: 'utf8', recursive: true }).sort();
}

/** `rel` under `root` by concatenation, so a `..` or a run of separators in it reaches
 * the resolver as spelled: `path.join` would clean both away. */
function spelled(root: string, rel: string): string {
   return root + path.sep + rel;
}

/** What one resolution in the child reported. A call that threw reports `{ threw }`
 * in place of its answer, so a throw never reads as a refusal. */
interface ChildAnswer {
   resolved: string | null | { threw: string };
   within: boolean | { threw: string };
   read: { status: string; reason?: string } | { threw: string };
   calls: number;
}

const CHILD_DEADLINE_MS = 30_000;

// The child counts the native calls on the same property the module calls through,
// and prints one line per path: the resolution, its native-call count, containment,
// and the verified read of the same spelling.
const CHILD = `
import * as fs from 'node:fs';
const { module, root, paths } = JSON.parse(process.env.LEJI_FSX_CHILD);
const native = fs.realpathSync.native;
let calls = 0;
fs.realpathSync.native = (...args) => {
   calls++;
   return native(...args);
};
const { resolvedPath, resolvedWithinRoot, verifiedTargetRead } = await import(module);
const settled = (f) => {
   try {
      return f();
   } catch (e) {
      return { threw: String(e) };
   }
};
for (const abs of paths) {
   calls = 0;
   const resolved = settled(() => resolvedPath(abs));
   const counted = calls;
   const within = settled(() => resolvedWithinRoot(root, abs));
   const read = settled(() => {
      const r = verifiedTargetRead(root, abs, null);
      return { status: r.status, reason: r.reason };
   });
   console.log(JSON.stringify({ resolved, within, read, calls: counted }));
}
`;

/**
 * Resolve each of `rels` under `root` in a child process killed at a deadline. A
 * resolution whose end rests on the resolver's own rules (the hop budget, the
 * re-entry set) is synchronous, so a resolution that never returns would hold the
 * thread a test's own timeout needs, and the run would hang instead of failing. The
 * deadline turns that into a red test.
 */
function resolveInChild(root: string, rels: string[]): ChildAnswer[] {
   const paths = rels.map((rel) => spelled(root, rel));
   const module = new URL('../dist/lib/fsx.js', import.meta.url).href;
   const r = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
      env: { ...process.env, LEJI_FSX_CHILD: JSON.stringify({ module, root, paths }) },
      encoding: 'utf8',
      timeout: CHILD_DEADLINE_MS,
   });
   assert.equal(
      r.error,
      undefined,
      `the child was killed at the ${CHILD_DEADLINE_MS / 1000}-second deadline: a resolution never returned`,
   );
   assert.equal(r.status, 0, `the child failed: ${r.stderr}`);
   return r.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ChildAnswer);
}

// --- the strict within-root primitive ----------------------------------------

test('resolvedWithinRoot: existing, absent, dangling, escaping, case-variant', () => {
   const root = repo();
   fs.writeFileSync(path.join(root, 'file.md'), 'x\n');
   assert.equal(resolvedWithinRoot(root, path.join(root, 'file.md')), true, 'an existing file inside root');
   assert.equal(resolvedWithinRoot(root, path.join(root, 'not-yet', 'file.md')), true, 'a not-yet-created target');

   const away = outside();
   fs.symlinkSync(path.join(away, 'gone.md'), path.join(root, 'dangling.md'));
   assert.equal(resolvedWithinRoot(root, path.join(root, 'dangling.md')), false, 'a dangling link out of root');

   fs.writeFileSync(path.join(away, 'real.md'), 'x\n');
   fs.symlinkSync(path.join(away, 'real.md'), path.join(root, 'escape.md'));
   assert.equal(resolvedWithinRoot(root, path.join(root, 'escape.md')), false, 'a link resolving out of root');

   fs.mkdirSync(path.join(root, 'dir'));
   fs.symlinkSync(away, path.join(root, 'dir', 'up'));
   assert.equal(resolvedWithinRoot(root, path.join(root, 'dir', 'up', 'new.md')), false, 'a symlinked ancestor');

   // A `.LEJI/` spelling on a case-insensitive filesystem resolves to the directory
   // the filesystem actually holds, which is what the `.leji/` rule then judges.
   fs.mkdirSync(path.join(root, '.leji', 'dist'), { recursive: true });
   const variant = path.join(root, '.LEJI', 'dist', 'x.html');
   if (fs.existsSync(path.join(root, '.LEJI'))) {
      const verdict = writeFileGuarded(root, variant, null, 'x');
      assert.equal(verdict.ok, false, 'a .LEJI/ spelling is judged as the .leji/ role it opens');
      assert.equal(verdict.role, 'dist');
   }
});

test('resolvedWithinRoot: an unreadable directory is unresolvable, and unresolvable is false', (t) => {
   if (process.getuid?.() === 0) {
      t.skip('running as root: a 0o000 directory is still traversable');
      return;
   }
   const root = repo();
   const closed = path.join(root, 'closed');
   fs.mkdirSync(closed);
   fs.writeFileSync(path.join(closed, 'target.md'), 'x\n');
   fs.chmodSync(closed, 0o000);
   try {
      if (fs.existsSync(path.join(closed, 'target.md'))) {
         t.skip('this platform allows traversal of a 0o000 directory');
         return;
      }
      assert.equal(resolvedWithinRoot(root, path.join(closed, 'target.md')), false, 'unresolvable fails closed');
      const verdict = writeFileGuarded(root, path.join(closed, 'target.md'), null, 'x');
      assert.equal(verdict.ok, false);
      assert.equal(verdict.unresolvable, true, 'and the chokepoint refuses it as unresolvable');
   } finally {
      fs.chmodSync(closed, 0o700);
      fs.rmSync(root, { recursive: true, force: true });
   }
});

// A link whose target is missing is followed by hand, to where a write would land,
// and native realpath reports such a chain absent before it can see a loop in it.
// These are the shapes that would never settle that way: the resolver refuses them by
// its own rule, in the child, while the write side keeps following a dangling link to
// a genuinely absent target.
test('resolvedWithinRoot: a dangling link that leads back to itself is refused, never followed forever', () => {
   const root = repo();
   fs.symlinkSync('missing/../a.md', path.join(root, 'a.md'));
   fs.symlinkSync('missing/../x', path.join(root, 'x'));
   fs.symlinkSync('missing/../q.md', path.join(root, 'p.md'));
   fs.symlinkSync('missing/../p.md', path.join(root, 'q.md'));
   fs.symlinkSync('missing/../g/y', path.join(root, 'g'));
   const [a, underX, x, p, q, g] = resolveInChild(root, ['a.md', path.join('x', 'a.md'), 'x', 'p.md', 'q.md', 'g']);
   assert.equal(a.resolved, null, 'a final component that cleans back to itself');
   assert.equal(a.within, false);
   assert.equal(underX.within, false, 'a path under a self-linked directory');
   assert.equal(x.within, false, 'the self-linked directory itself');
   assert.equal(p.within, false, 'a two-link dangling cycle');
   assert.equal(q.within, false, 'entered from its other end');
   assert.equal(g.within, false, 'a target that grows a component per hop');

   fs.symlinkSync('missing.md', path.join(root, 'd.md'));
   assert.equal(
      resolvedPath(path.join(root, 'd.md')),
      path.join(root, 'missing.md'),
      'a dangling link to an absent target',
   );
   assert.equal(resolvedWithinRoot(root, path.join(root, 'd.md')), true);
   fs.symlinkSync('absent-dir', path.join(root, 'dir'));
   assert.equal(
      resolvedPath(path.join(root, 'dir', 'f.md')),
      path.join(root, 'absent-dir', 'f.md'),
      'a path under a dangling directory link',
   );
   assert.equal(resolvedWithinRoot(root, path.join(root, 'dir', 'f.md')), true);

   fs.symlinkSync('l', path.join(root, 'l'));
   assert.equal(resolvedWithinRoot(root, path.join(root, 'l')), false, 'a plain loop, refused natively');
});

// The loop rule compares the exact spelling each entry is given, seeded with the entry
// as given, never cleaned. Native resolution reads `..` after the symlinked prefix
// (`alias/..` is `sub`), and so does the hand-follow: a link's target is appended to the
// spelling that reached it, so `alias/../a.md` is `sub/a.md` to both. Through
// `missing/../a.md` that is the kernel's self-loop via `sub/missing`, refused; through
// `../a.md` it is the root's `a.md`.
test('resolvedPath: an entry spelled through a symlinked parent and a dotdot is read as the kernel reads it', () => {
   const shape = (target: string): string => {
      const root = repo();
      fs.mkdirSync(path.join(root, 'sub', 'dir'), { recursive: true });
      fs.symlinkSync('sub/dir', path.join(root, 'alias'));
      fs.symlinkSync(target, path.join(root, 'sub', 'a.md'));
      return root;
   };
   // Joined by hand: path.join would clean the `..` away before the resolver saw it.
   const rel = ['alias', '..', 'a.md'].join(path.sep);

   const loop = shape('missing/../a.md');
   fs.writeFileSync(path.join(loop, 'a.md'), 'x\n');
   const [present] = resolveInChild(loop, [rel]);
   assert.equal(present.resolved, null, 'the self-loop the kernel reaches, with a.md present');
   assert.equal(present.within, false);
   fs.rmSync(path.join(loop, 'a.md'));
   const [absent] = resolveInChild(loop, [rel]);
   assert.equal(absent.resolved, null, 'and with a.md absent');
   assert.equal(absent.within, false);

   const up = shape('../a.md');
   const entry = spelled(up, rel);
   fs.writeFileSync(path.join(up, 'a.md'), 'x\n');
   assert.equal(resolvedPath(entry), path.join(up, 'a.md'), 'the existing target the kernel reaches');
   assert.equal(resolvedWithinRoot(up, entry), true);
   fs.rmSync(path.join(up, 'a.md'));
   assert.equal(resolvedPath(entry), path.join(up, 'a.md'), 'a genuinely absent target, through its ancestor');
   assert.equal(resolvedWithinRoot(up, entry), true);
});

// Every link in the `missing/../` form, so each native call stops at the missing
// component after one link and the kernel's own link budget never engages: the count
// that refuses is the resolver's.
test('resolvedPath: the hand-followed chain boundary, 255 links resolve and 256 are refused', () => {
   const chain = (links: number): string => {
      const root = repo();
      fs.writeFileSync(path.join(root, 'end.md'), 'x\n');
      for (let i = 1; i <= links; i++) {
         fs.symlinkSync(`missing/../${i === links ? 'end.md' : `c${i + 1}`}`, path.join(root, `c${i}`));
      }
      return root;
   };
   const within = chain(255);
   assert.equal(resolvedPath(path.join(within, 'c1')), path.join(within, 'end.md'), '255 links followed by hand');
   assert.equal(resolvedWithinRoot(within, path.join(within, 'c1')), true);
   const over = chain(256);
   assert.equal(resolvedPath(path.join(over, 'c1')), null, 'one link more is refused');
   assert.equal(resolvedWithinRoot(over, path.join(over, 'c1')), false);
});

// A null alone cannot tell the rule from its absence: without the hop budget the
// growing shape still ends, at the platform's path-length limit, as a null. The native
// calls tell them apart. A `missing/../` link costs three: the spelling that reached
// it, the next one, which stops at `missing`, and the nearest existing ancestor that
// rebuilds the rest. So the loops are refused within a handful, and the growing shape
// at the budget, 255 hops of three each. A resolution that never returns at all is
// what the child's deadline fails.
test('resolvedPath: the self-referential shapes are refused by rule, in a native-call count bounded per shape', () => {
   const root = repo();
   fs.symlinkSync('missing/../a.md', path.join(root, 'a.md'));
   fs.symlinkSync('missing/../x', path.join(root, 'x'));
   fs.symlinkSync('missing/../q.md', path.join(root, 'p.md'));
   fs.symlinkSync('missing/../p.md', path.join(root, 'q.md'));
   fs.symlinkSync('missing/../g/y', path.join(root, 'g'));
   const shapes: [string, number, string][] = [
      ['a.md', 3, 'a final-component self-link'],
      [path.join('x', 'a.md'), 3, 'a path under a self-linked directory'],
      ['p.md', 6, 'a two-link dangling cycle'],
      ['g', 768, 'a target that grows a component per hop'],
   ];
   const answers = resolveInChild(
      root,
      shapes.map(([rel]) => rel),
   );
   for (const [i, [, most, what]] of shapes.entries()) {
      const { resolved, calls } = answers[i]!;
      assert.ok(calls <= most, `${what}: ${calls} native resolutions, at most ${most}`);
      assert.ok(calls >= 1, `${what}: ${calls} native resolutions, so the count saw none of them`);
      // Secondary: it states what the rule guarantees, and a null is also how a
      // resolver without the budget ends the growing shape.
      assert.equal(resolved, null, `${what}: refused, without throwing`);
   }
});

/** The guarded writes that follow a link to where it points, each reduced to its verdict. */
const FOLLOWING_WRITES: [string, (root: string, target: string) => TargetVerdict][] = [
   ['the plain write', (root, target) => writeFileGuarded(root, target, null, 'x')],
   [
      'the open write',
      (root, target) => {
         const opened = openWriteGuarded(root, target, null);
         if (!opened.ok) return opened;
         fs.closeSync(opened.fd);
         return { ok: true };
      },
   ],
   ['the atomic write', (root, target) => writeFileAtomicGuarded(root, target, null, 'x')],
];

/** `docs/domain/alias` linked to a directory outside the repository, whose entries link
 * onward, relatively and absolutely, out and back in, some through a further link in
 * their own target text. */
function aliasRepo(): { root: string; away: string } {
   const root = repo();
   const away = outside();
   const domain = path.join(root, 'docs', 'domain');
   const d = path.join(away, 'd');
   fs.mkdirSync(path.join(domain, 'deep'), { recursive: true });
   fs.mkdirSync(path.join(root, 'inside', 'dir'), { recursive: true });
   fs.mkdirSync(d);
   fs.symlinkSync(d, path.join(domain, 'alias'));
   fs.symlinkSync('../absent.md', path.join(d, 'end'));
   fs.symlinkSync(path.join(domain, 'missing.md'), path.join(d, 'back'));
   fs.symlinkSync(path.relative(d, path.join(domain, 'x.md')), path.join(d, 'home'));
   fs.symlinkSync('../x', path.join(d, 'sub'));
   fs.symlinkSync('../sub/../missing.md', path.join(d, 'end2'));
   fs.symlinkSync('../bridge/../x.md', path.join(d, 'end3'));
   fs.symlinkSync('../bridge/../nodir', path.join(d, 'sub3'));
   fs.symlinkSync(path.join(root, 'inside', 'dir'), path.join(away, 'sub'));
   fs.symlinkSync(path.join(domain, 'deep'), path.join(away, 'bridge'));
   fs.symlinkSync(path.join(root, 'inside', 'dir'), path.join(away, 'sub2'));
   fs.symlinkSync([away, 'sub2', '..', 'm.md'].join(path.sep), path.join(domain, 'abs'));
   return { root, away };
}

// The kernel reads a link's target from the directory the link really stands in,
// never the one it was spelled through. Through an alias to a directory outside the
// repository, `../absent.md` is outside too: the escape, never a missing file. The
// root-less resolver still follows the alias out; the within-root primitive stops at
// it, so every path through it is the escape, wherever its links lead back.
test("resolvedPath: a relative target is read from the link's real parent", () => {
   const { root, away } = aliasRepo();
   const domain = path.join(root, 'docs', 'domain');
   const alias = (...rel: string[]): string => path.join(domain, 'alias', ...rel);
   assert.equal(resolvedPath(alias('end')), path.join(away, 'absent.md'), 'where the kernel reads the target');
   assert.equal(resolvedWithinRoot(root, alias('end')), false, 'the escape, never a missing file');
   assert.equal(resolvedPath(alias('back')), path.join(domain, 'missing.md'), 'an absolute target inside');
   assert.equal(resolvedWithinRoot(root, alias('back')), false, 'reached only by passing outside: the escape');
   assert.equal(resolvedPath(alias('home')), path.join(domain, 'x.md'), 'a target back inside, where the link points');
   assert.equal(resolvedWithinRoot(root, alias('home')), false, 'reached only by passing outside: the escape');
   assert.equal(resolvedPath(alias('sub', 'f.md')), path.join(away, 'x', 'f.md'), 'under a dangling link in the alias');
   assert.equal(resolvedWithinRoot(root, alias('sub', 'f.md')), false);

   for (const [name, write] of FOLLOWING_WRITES) {
      const fresh = aliasRepo();
      const before = listing(fresh.away);
      const verdict = write(fresh.root, path.join(fresh.root, 'docs', 'domain', 'alias', 'end'));
      assert.equal(verdict.ok, false, `${name}: refused`);
      assert.equal(verdict.outsideRoot, true, `${name}: as outside the repository`);
      assert.deepEqual(listing(fresh.away), before, `${name}: nothing outside changed`);
   }

   const home = aliasRepo();
   const homeDomain = path.join(home.root, 'docs', 'domain');
   const before = listing(home.away);
   const homeVerdict = writeFileGuarded(home.root, path.join(homeDomain, 'alias', 'home'), null, 'x');
   assert.equal(homeVerdict.ok, false, 'the plain write through the alias is refused');
   assert.equal(homeVerdict.outsideRoot, true, 'as outside the repository');
   assert.equal(fs.existsSync(path.join(homeDomain, 'x.md')), false, 'and nothing lands where the link points');
   assert.deepEqual(listing(home.away), before, 'nor outside');
});

// Nothing in a target text is collapsed ahead of resolution: a `..` after a link in it
// is read past that link, as the kernel reads it, wherever that lands. The root-less
// resolver shows where; the within-root primitive refuses each one, since each passes
// outside the repository before it comes back.
test('resolvedPath: a target text is never collapsed ahead of resolution', () => {
   const { root, away } = aliasRepo();
   const domain = path.join(root, 'docs', 'domain');
   const alias = (...rel: string[]): string => path.join(domain, 'alias', ...rel);
   assert.equal(resolvedPath(alias('end2')), path.join(root, 'inside', 'missing.md'), 'back inside through a link');
   assert.equal(resolvedWithinRoot(root, alias('end2')), false);
   assert.equal(resolvedPath(alias('end3')), path.join(domain, 'x.md'), 'back inside through a link to a sibling');
   assert.equal(resolvedWithinRoot(root, alias('end3')), false);
   assert.equal(
      resolvedPath(alias('sub3', 'f.md')),
      path.join(domain, 'nodir', 'f.md'),
      'an intermediate link whose text crosses a link',
   );
   assert.equal(resolvedWithinRoot(root, alias('sub3', 'f.md')), false);
   assert.equal(
      resolvedPath(path.join(domain, 'abs')),
      path.join(root, 'inside', 'm.md'),
      'an absolute target that crosses a link back in',
   );
   assert.equal(resolvedWithinRoot(root, path.join(domain, 'abs')), false, 'its target is spelled outside the root');

   const fresh = aliasRepo();
   const before = listing(fresh.away);
   const verdict = writeFileGuarded(fresh.root, path.join(fresh.root, 'docs', 'domain', 'abs'), null, 'x');
   assert.equal(verdict.ok, false, 'the write through it is refused');
   assert.equal(verdict.outsideRoot, true, 'as outside the repository');
   assert.equal(fs.existsSync(path.join(fresh.root, 'inside', 'm.md')), false, 'and nothing lands there');
   assert.deepEqual(listing(fresh.away), before, 'nor outside');
});

/** A root holding the entries the trailing-separator cases spell: dangling links out of
 * the repository, absolute and relative, one to a contained name and one back to
 * itself, and a regular file. */
function slashRepo(): { root: string; away: string } {
   const root = repo();
   const away = outside();
   fs.symlinkSync(path.join(away, 'none.md'), path.join(root, 'dl'));
   fs.symlinkSync(path.relative(root, path.join(away, 'none.md')), path.join(root, 'dlr'));
   fs.symlinkSync(path.join(root, 'none.md'), path.join(root, 'dli'));
   fs.symlinkSync('missing/../sd.md', path.join(root, 'sd.md'));
   fs.writeFileSync(path.join(root, 'file'), 'x\n');
   return { root, away };
}

// `lstat` of `dl/` follows the link `dl`, so a resolver that asked it would see nothing
// standing and rebuild the link's own name, and a write there would follow the link out
// of the repository. The resolver reads the final link off the bare spelling instead.
test('resolvedPath: a trailing separator does not hide a dangling final link', () => {
   for (const rel of ['dl/', 'dl//', 'dlr/']) {
      const { root, away } = slashRepo();
      assert.equal(resolvedPath(spelled(root, rel)), path.join(away, 'none.md'), `${rel}: the link's target`);
      assert.equal(resolvedWithinRoot(root, spelled(root, rel)), false, `${rel}: outside the repository`);
      for (const [name, write] of FOLLOWING_WRITES) {
         const fresh = slashRepo();
         const verdict = write(fresh.root, spelled(fresh.root, rel));
         assert.equal(verdict.ok, false, `${rel}, ${name}: refused`);
         assert.equal(verdict.outsideRoot, true, `${rel}, ${name}: as outside the repository`);
         assert.deepEqual(listing(fresh.away), [], `${rel}, ${name}: nothing was created outside`);
      }
   }

   const { root, away } = slashRepo();
   assert.equal(resolvedPath(spelled(root, 'dli/')), path.join(root, 'none.md'), 'a dangling link to a contained name');
   const [loop] = resolveInChild(root, ['sd.md/']);
   assert.equal(loop.resolved, null, 'a link back to itself is still refused');
   assert.equal(loop.within, false);
   assert.equal(resolvedPath(spelled(root, 'new/')), path.join(root, 'new'), 'nothing standing: a target not yet made');
   assert.equal(resolvedWithinRoot(root, spelled(root, 'new/')), true);

   const fresh = slashRepo();
   assert.equal(writeFileGuarded(fresh.root, spelled(fresh.root, 'dli/'), null, 'y').ok, true);
   assert.equal(
      fs.readFileSync(path.join(fresh.root, 'none.md'), 'utf8'),
      'y',
      'the plain write lands where it points',
   );
});

// What stands at a target is read at the spelling the resolver reads, so a standing
// link is standing under every spelling of it: the exclusive create never writes
// through it, and the verified read gives it the verdict of its plain spelling.
test('a standing entry behind a trailing separator is a standing entry', () => {
   for (const rel of ['dli/', 'dl/', 'sd.md/', 'file/']) {
      const { root, away } = slashRepo();
      const before = listing(root);
      const verdict = writeFileGuarded(root, spelled(root, rel), null, 'y', { exclusive: true });
      assert.equal(verdict.ok, false, `${rel}: refused`);
      assert.equal(verdict.exists, true, `${rel}: as an existing target`);
      assert.deepEqual(listing(root), before, `${rel}: nothing was created in the repository`);
      assert.equal(fs.readFileSync(path.join(root, 'file'), 'utf8'), 'x\n', `${rel}: nor anything overwritten`);
      assert.deepEqual(listing(away), [], `${rel}: nor outside it`);
   }

   const { root, away } = slashRepo();
   for (const [rel, reason] of [
      ['dli/', 'unverifiable'],
      ['dl/', 'outside-root'],
   ] as const) {
      const slashed = verifiedTargetRead(root, spelled(root, rel), null);
      assert.equal(slashed.status, 'refused', `${rel}: never read as absent`);
      assert.equal(slashed.status === 'refused' && slashed.reason, reason);
      assert.deepEqual(
         slashed,
         verifiedTargetRead(root, spelled(root, rel.slice(0, -1)), null),
         `${rel}: as unslashed`,
      );
   }
   const [slashed, plain] = resolveInChild(root, ['sd.md/', 'sd.md']);
   assert.deepEqual(slashed.read, { status: 'refused', reason: 'unverifiable' }, 'sd.md/: never read as absent');
   assert.deepEqual(slashed.read, plain.read, 'sd.md/: as unslashed');
});

// A run of separators names no component, so it is one separator to the kernel and to
// the hand-follow alike: after each shape of intermediate link, `//` and `///` resolve
// as `/` does, whether the path is handed in or reached through a link's target text.
test('resolvedPath: a run of separators is one separator to the hand-follow', () => {
   const runs = ['/', '//', '///'];
   const spellings = runs.flatMap((run, i) => [`hop${run}f.md`, `start${i + 1}.md`]);
   const plant = (root: string, hop: string): void => {
      fs.symlinkSync(hop, path.join(root, 'hop'));
      for (const [i, run] of runs.entries()) fs.symlinkSync(`hop${run}f.md`, path.join(root, `start${i + 1}.md`));
   };
   // Each shape names the directory `hop` links to; the live ones make it first.
   const shapes: [string, (root: string, away: string) => string, boolean][] = [
      ['a dangling link out of the repository', (_root, away) => path.join(away, 'absent-dir'), false],
      ['a dangling link inside it', (root) => path.join(root, 'absent-dir'), false],
      ['a live link out of it', (_root, away) => path.join(away, 'dir'), true],
      ['a live link inside it', (root) => path.join(root, 'dir'), true],
   ];
   for (const [name, target, live] of shapes) {
      const root = repo();
      const away = outside();
      const dir = target(root, away);
      if (live) fs.mkdirSync(dir);
      plant(root, dir);
      const within = dir.startsWith(root + path.sep);
      for (const rel of spellings) {
         assert.equal(resolvedPath(spelled(root, rel)), path.join(dir, 'f.md'), `${name}, ${rel}`);
         assert.equal(resolvedWithinRoot(root, spelled(root, rel)), within, `${name}, ${rel}: contained as \`/\` is`);
      }
   }

   const loop = repo();
   plant(loop, 'missing/../hop');
   for (const [i, answer] of resolveInChild(loop, spellings).entries()) {
      assert.equal(answer.resolved, null, `a link back to itself, ${spellings[i]}: refused`);
      assert.equal(answer.within, false);
   }

   // After a dangling link out of the repository, reached through a link's target
   // text, a run is outside like `/`: the write is refused and nothing lands.
   const root = repo();
   const away = outside();
   plant(root, path.join(away, 'absent-dir'));
   const verdict = writeFileGuarded(root, spelled(root, 'start2.md'), null, 'x');
   assert.equal(verdict.ok, false, 'hop//f.md: refused');
   assert.equal(verdict.outsideRoot, true, 'hop//f.md: as outside the repository');
   assert.deepEqual(listing(away), [], 'hop//f.md: nothing was created outside');

   // A leading run in an absolute target text is the filesystem root.
   const lead = repo();
   const leadAway = outside();
   fs.symlinkSync(path.sep + path.join(leadAway, 'none.md'), path.join(lead, 'lead.md'));
   assert.equal(resolvedPath(path.join(lead, 'lead.md')), path.join(leadAway, 'none.md'), 'a leading run, resolved');
   assert.equal(resolvedWithinRoot(lead, path.join(lead, 'lead.md')), false);
});

// The governed-document read: containment is judged first, existence second, so the
// idiom reads the same way as the link resolver and the other two SDKs. Both checks
// must pass, so the refusals are what the order has to leave unchanged.
test('readTextWithin: inside root is read, escaping and absent are refused', () => {
   const root = repo();
   fs.writeFileSync(path.join(root, 'inside.md'), 'inside\n');
   assert.equal(readTextWithin(root, path.join(root, 'inside.md')), 'inside\n', 'a regular file inside root');

   const away = outside();
   fs.writeFileSync(path.join(away, 'real.md'), 'outside\n');
   fs.symlinkSync(path.join(away, 'real.md'), path.join(root, 'escape.md'));
   assert.equal(readTextWithin(root, path.join(root, 'escape.md')), null, 'an existing file resolving out of root');

   fs.mkdirSync(path.join(root, 'dir'));
   fs.symlinkSync(away, path.join(root, 'dir', 'up'));
   assert.equal(readTextWithin(root, path.join(root, 'dir', 'up', 'real.md')), null, 'a symlinked ancestor');

   assert.equal(readTextWithin(root, path.join(root, 'absent.md')), null, 'nothing standing at a contained path');
   assert.equal(readTextWithin(root, path.join(root, 'dir')), null, 'a directory is not a regular file');
});

// --- the rule, through the conveniences ---------------------------------------

test('the write rule: outside the repository is refused absolutely, whatever the role', () => {
   const root = repo();
   const away = outside();
   fs.mkdirSync(path.join(root, '.leji'), { recursive: true });
   fs.symlinkSync(away, path.join(root, '.leji', 'dist'));

   const verdict = writeFileGuarded(root, path.join(root, DIST_REL, 'index.html'), DIST_REL, 'x');
   assert.equal(verdict.ok, false, 'an own-role target relocated out of the repository is refused');
   assert.equal(verdict.outsideRoot, true);
   assert.deepEqual(fs.readdirSync(away), [], 'and nothing was written outside');

   const cleared = rmGuarded(root, path.join(root, DIST_REL), DIST_REL);
   assert.equal(cleared.outsideRoot, true, 'the clear is refused the same way');
   assert.ok(fs.existsSync(away), 'the out-of-tree directory still stands');
});

test('the write rule: another role is refused, the own role passes, no role is content-only', () => {
   const root = repo();
   fs.mkdirSync(path.join(root, WORK_REL), { recursive: true });

   const crossed = writeFileGuarded(root, path.join(root, WORK_REL, 'stolen.md'), DIST_REL, 'x');
   assert.equal(crossed.ok, false, 'the export role may not write into the work role');
   assert.equal(crossed.role, 'work');
   assert.equal(fs.existsSync(path.join(root, WORK_REL, 'stolen.md')), false, 'nothing was written');

   assert.equal(writeFileGuarded(root, path.join(root, DIST_REL, 'index.html'), DIST_REL, 'x').ok, true, 'own role');
   assert.equal(writeFileGuarded(root, path.join(root, 'overview.md'), null, 'x').ok, true, 'ordinary content');

   const roleless = writeFileGuarded(root, path.join(root, DIST_REL, 'other.html'), null, 'x');
   assert.equal(roleless.ok, false, 'content has no legitimate .leji/ landing');
   assert.equal(roleless.role, 'dist');

   const bare = writeFileGuarded(root, path.join(root, '.leji', 'loose.md'), DIST_REL, 'x');
   assert.equal(bare.ok, false, 'a file loose in .leji/ is not the export role');
   assert.equal(bare.role, 'loose.md', 'the role is the first segment under .leji/');
   const lejiItself = rmGuarded(root, path.join(root, '.leji'), DIST_REL);
   assert.equal(lejiItself.ok, false, '.leji/ itself is never the export role');
   assert.equal(lejiItself.role, '');
   assert.equal(fs.existsSync(path.join(root, WORK_REL)), true, 'and the trust domain still stands');
});

test('the write rule: a parent symlinked out of root is caught before the file is created', () => {
   const root = repo();
   const away = outside();
   fs.symlinkSync(away, path.join(root, 'redirect'));
   const verdict = writeFileGuarded(root, path.join(root, 'redirect', 'planted.md'), null, 'x');
   assert.equal(verdict.ok, false);
   assert.equal(verdict.outsideRoot, true);
   assert.deepEqual(fs.readdirSync(away), [], 'the parent was not written through');
});

test('the conveniences: exclusive create, mkdirp, rename, atomic write, guarded open', () => {
   const root = repo();
   const away = outside();

   const created = writeFileGuarded(root, path.join(root, 'leji.json'), null, '{}\n', { exclusive: true });
   assert.equal(created.ok, true);
   const again = writeFileGuarded(root, path.join(root, 'leji.json'), null, '{"other":1}\n', { exclusive: true });
   assert.equal(again.ok, false);
   assert.equal(again.exists, true, 'an existing target is its own verdict, never an overwrite');
   assert.equal(fs.readFileSync(path.join(root, 'leji.json'), 'utf8'), '{}\n', 'the bytes are untouched');

   const made = mkdirpGuarded(root, path.join(root, DIST_REL, 'content'), DIST_REL);
   assert.equal(made.ok, true);
   assert.equal(made.ok && made.real, path.join(root, DIST_REL, 'content'), 'the checked resolved path comes back');

   fs.symlinkSync(away, path.join(root, 'out'));
   assert.equal(mkdirpGuarded(root, path.join(root, 'out', 'deep'), null).ok, false, 'mkdirp is guarded too');
   assert.deepEqual(fs.readdirSync(away), []);

   assert.equal(
      renameGuarded(root, path.join(root, 'leji.json'), path.join(root, 'out', 'leji.json'), null).ok,
      false,
      'a rename with an escaping destination is refused',
   );
   assert.equal(fs.existsSync(path.join(root, 'leji.json')), true, 'and the source is still there');
   assert.equal(renameGuarded(root, path.join(root, 'leji.json'), path.join(root, 'moved.json'), null).ok, true);

   assert.equal(writeFileAtomicGuarded(root, path.join(root, 'ci.yml'), null, 'jobs:\n').ok, true);
   assert.equal(fs.readFileSync(path.join(root, 'ci.yml'), 'utf8'), 'jobs:\n');
   assert.equal(fs.existsSync(path.join(root, 'ci.yml.leji-tmp')), false, 'the temp sibling is gone');
   assert.equal(
      writeFileAtomicGuarded(root, path.join(root, 'out', 'ci.yml'), null, 'x').ok,
      false,
      'an escaping atomic destination is refused',
   );

   const opened = openWriteGuarded(root, path.join(root, DIST_REL, 'assets', 'app.css'), DIST_REL, { mode: 0o644 });
   assert.equal(opened.ok, true);
   if (opened.ok) {
      fs.writeSync(opened.fd, 'body{}\n');
      fs.closeSync(opened.fd);
      assert.equal(fs.readFileSync(opened.real, 'utf8'), 'body{}\n');
   }
   const refusedOpen = openWriteGuarded(root, path.join(root, 'out', 'app.css'), null);
   assert.equal(refusedOpen.ok, false);
   assert.deepEqual(fs.readdirSync(away), [], 'nothing landed outside the repository');
});

test('an exclusive create is decided on the standing entry, never on where it resolves', () => {
   // O_EXCL on the RESOLVED path is not enough: a dangling symlink resolves to its
   // missing destination, so resolving first would let `leji.json -> nowhere` create
   // the file the link points at. ANY standing entry is `exists`, and nothing anywhere
   // is created.
   const root = repo();
   const away = outside();
   fs.mkdirSync(path.join(root, WORK_REL), { recursive: true });
   fs.writeFileSync(path.join(root, WORK_REL, 'private.json'), 'private\n');
   const target = path.join(root, 'leji.json');
   const bytes = '{"schemaVersion":"1.0"}\n';

   const cases: { name: string; plant: () => void; landing: string }[] = [
      {
         name: 'a dangling link to a contained path',
         plant: () => fs.symlinkSync(path.join(root, 'missing.json'), target),
         landing: path.join(root, 'missing.json'),
      },
      {
         name: 'a dangling link out of the repository',
         plant: () => fs.symlinkSync(path.join(away, 'missing.json'), target),
         landing: path.join(away, 'missing.json'),
      },
      {
         name: 'a link into another role',
         plant: () => fs.symlinkSync(path.join(root, WORK_REL, 'planted.json'), target),
         landing: path.join(root, WORK_REL, 'planted.json'),
      },
      {
         name: 'a link to a standing file in another role',
         plant: () => fs.symlinkSync(path.join(root, WORK_REL, 'private.json'), target),
         landing: target, // its destination stands already; the bytes are checked below
      },
      { name: 'a directory', plant: () => fs.mkdirSync(target), landing: target },
   ];
   for (const c of cases) {
      c.plant();
      const verdict = writeFileGuarded(root, target, null, bytes, { exclusive: true });
      assert.equal(verdict.ok, false, `${c.name}: refused`);
      assert.equal(verdict.exists, true, `${c.name}: reported as an existing target`);
      if (c.landing !== target) {
         assert.equal(fs.existsSync(c.landing), false, `${c.name}: the link's destination was not created`);
      }
      fs.rmSync(target, { recursive: true, force: true });
   }
   assert.equal(
      fs.readFileSync(path.join(root, WORK_REL, 'private.json'), 'utf8'),
      'private\n',
      "the other role's file was never written through",
   );

   // A standing regular file is the ordinary case, and its bytes stay as they were.
   fs.writeFileSync(target, 'original\n');
   const overExisting = writeFileGuarded(root, target, null, bytes, { exclusive: true });
   assert.equal(overExisting.exists, true, 'an existing regular file is never overwritten');
   assert.equal(fs.readFileSync(target, 'utf8'), 'original\n');
   fs.rmSync(target);

   // Nothing standing: the resolved path is judged, its parents included, and created.
   assert.equal(writeFileGuarded(root, target, null, bytes, { exclusive: true }).ok, true);
   assert.equal(fs.readFileSync(target, 'utf8'), bytes);
   assert.deepEqual(fs.readdirSync(away), [], 'nothing was created outside the repository at any point');
   assert.deepEqual(fs.readdirSync(path.join(root, WORK_REL)), ['private.json'], 'nor in another role');
});

test('a refused write establishes no directory', () => {
   const root = repo();
   fs.mkdirSync(path.join(root, WORK_REL), { recursive: true });
   const verdict = writeFileGuarded(root, path.join(root, WORK_REL, 'deep', 'nested', 'x.md'), DIST_REL, 'x');
   assert.equal(verdict.ok, false);
   assert.equal(fs.existsSync(path.join(root, WORK_REL, 'deep')), false, 'no parent was created for a refused write');
});

// --- the verified read ---------------------------------------------------------

test('the guarded write: with an expected location, a target that resolves elsewhere is refused untouched', () => {
   const root = repo();
   const at = path.join(root, 'entry.md');
   const file = path.join(root, 'file.md');
   const other = path.join(root, 'other.md');
   fs.writeFileSync(file, 'file\n');
   fs.writeFileSync(other, 'other\n');
   fs.symlinkSync('file.md', at);
   const read = verifiedTargetRead(root, at, null);
   assert.ok(read.status === 'regular' && read.linked, 'the walk followed a link');
   const plain = verifiedTargetRead(root, file, null);
   assert.ok(plain.status === 'regular' && !plain.linked, 'and here it followed none');
   assert.equal(read.real, plain.real, 'one location, however it is reached');

   assert.equal(writeFileGuarded(root, at, null, 'new\n', { location: read.real }).ok, true);
   assert.equal(fs.readFileSync(file, 'utf8'), 'new\n', 'written where it was read');

   const stays = listing(root);
   for (const target of ['other.md', path.join('made', 'none.md')]) {
      fs.rmSync(at);
      fs.symlinkSync(target, at);
      const verdict = writeFileGuarded(root, at, null, 'x', { location: read.real });
      assert.deepEqual(verdict, { ok: false, unresolvable: true }, target);
   }
   assert.equal(fs.readFileSync(other, 'utf8'), 'other\n');
   assert.equal(fs.readFileSync(file, 'utf8'), 'new\n');
   assert.deepEqual(listing(root), stays, 'no folder was made for the refused write');
});

test('verifiedTargetRead: a link in a folder on the path is a link, and one the root is reached by is not', () => {
   const root = repo();
   fs.mkdirSync(path.join(root, 'real'));
   fs.writeFileSync(path.join(root, 'real', 'a.md'), 'a\n');
   fs.symlinkSync('real', path.join(root, 'folder'), 'dir');
   const through = verifiedTargetRead(root, path.join(root, 'folder', 'a.md'), null);
   assert.ok(through.status === 'regular' && through.linked);
   const link = path.join(outside(), 'root');
   fs.symlinkSync(root, link, 'dir');
   const under = verifiedTargetRead(guardRoot(link), path.join(guardRoot(link), 'real', 'a.md'), null);
   assert.ok(under.status === 'regular' && !under.linked);
});

test('verifiedTargetRead: absent, regular, dangling, socket, symlink to socket, directory', () => {
   const root = repo();
   const target = path.join(root, 'leji-badge.svg');

   assert.deepEqual(verifiedTargetRead(root, target, null).status, 'absent', 'nothing standing there');

   fs.writeFileSync(target, 'svg\n');
   const regular = verifiedTargetRead(root, target, null);
   assert.equal(regular.status, 'regular');
   assert.equal(regular.status === 'regular' && regular.bytes.toString('utf8'), 'svg\n');
   fs.rmSync(target);

   fs.symlinkSync(path.join(root, 'missing.svg'), target);
   const dangling = verifiedTargetRead(root, target, null);
   assert.equal(dangling.status, 'refused', 'a standing dangling link is never written through as absent');
   assert.equal(dangling.status === 'refused' && dangling.reason, 'unverifiable');
   fs.rmSync(target);

   const sock = path.join(root, 'sock');
   const server = net.createServer();
   server.listen(sock);
   try {
      const direct = verifiedTargetRead(root, sock, null);
      assert.equal(direct.status, 'refused');
      assert.equal(direct.status === 'refused' && direct.reason, 'not-regular');
      fs.symlinkSync(sock, target);
      const linked = verifiedTargetRead(root, target, null);
      assert.equal(linked.status, 'refused', 'a link to a socket is settled on what it resolves to');
      assert.equal(linked.status === 'refused' && linked.reason, 'not-regular');
      fs.rmSync(target);
   } finally {
      server.close();
      fs.rmSync(sock, { force: true });
   }

   fs.mkdirSync(target);
   const dir = verifiedTargetRead(root, target, null);
   assert.equal(dir.status, 'refused');
   assert.equal(dir.status === 'refused' && dir.reason, 'not-regular');
   fs.rmSync(target, { recursive: true });
});

test('verifiedTargetRead: outside root, another role, and a parent symlinked out', () => {
   const root = repo();
   const away = outside();
   fs.writeFileSync(path.join(away, 'real.svg'), 'svg\n');

   const escaping = path.join(root, 'escape.svg');
   fs.symlinkSync(path.join(away, 'real.svg'), escaping);
   const out = verifiedTargetRead(root, escaping, null);
   assert.equal(out.status, 'refused');
   assert.equal(out.status === 'refused' && out.reason, 'outside-root');

   fs.mkdirSync(path.join(root, WORK_REL), { recursive: true });
   fs.writeFileSync(path.join(root, WORK_REL, 'private.svg'), 'svg\n');
   const crossing = path.join(root, 'crossing.svg');
   fs.symlinkSync(path.join(root, WORK_REL, 'private.svg'), crossing);
   const role = verifiedTargetRead(root, crossing, null);
   assert.equal(role.status, 'refused');
   assert.equal(role.status === 'refused' && role.reason, 'other-role');
   assert.equal(verifiedTargetRead(root, crossing, WORK_REL).status, 'regular', 'its own role reads through');

   fs.symlinkSync(away, path.join(root, 'redirect'));
   const parent = verifiedTargetRead(root, path.join(root, 'redirect', 'real.svg'), null);
   assert.equal(parent.status, 'refused');
   assert.equal(parent.status === 'refused' && parent.reason, 'outside-root');
});

test('guardRoot resolves a root reached through a symlinked ancestor', () => {
   const root = repo();
   const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-link-')));
   temps.push(parent);
   const link = path.join(parent, 'repo');
   fs.symlinkSync(root, link);
   assert.equal(guardRoot(link), root, 'both sides of the rule come through one resolver');
   assert.equal(writeFileGuarded(guardRoot(link), path.join(guardRoot(link), 'x.md'), null, 'x').ok, true);
   assert.equal(fs.readFileSync(path.join(root, 'x.md'), 'utf8'), 'x', 'spelled under the root it is handed');
   // The write is handed the resolved root and nothing else, so a candidate spelled
   // through the link is a spelling of the root this call was not handed: the escape.
   const raw = writeFileGuarded(guardRoot(link), path.join(link, 'y.md'), null, 'y');
   assert.deepEqual(raw, { ok: false, outsideRoot: true }, 'spelled under the raw link');
   assert.equal(fs.existsSync(path.join(root, 'y.md')), false, 'and nothing is written');
});

// --- the containment walk -------------------------------------------------------
//
// Every root-carrying entry resolves its path by walking it from the root, reading
// each link's target text before following it, so a verdict depends only on what is
// inside the root. These tests share one prefix so a platform's run can select them by
// name; a test that does not apply on the host is skipped through the runner.

const WINDOWS = process.platform === 'win32';
const POSIX_ONLY = WINDOWS ? 'POSIX only' : false;
const WINDOWS_ONLY = WINDOWS ? false : 'Windows only';
const AS_ROOT = process.getuid?.() === 0 ? 'running as root: a closed directory is still traversable' : false;
/** Why a directory closed by a deny entry was not: an account that may bypass the
 * entry, as an administrator may, still lists it. */
const DENY_IGNORED = 'this account lists a directory its deny entry closes';

/** Whether this run can still list `dir`. */
function listsAnyway(dir: string): boolean {
   try {
      fs.readdirSync(dir);
      return true;
   } catch {
      return false;
   }
}

/** One call the recorder saw: which entry point, the path it named, whether the root's
 * own resolution or the metadata exception was on its stack, and every location a
 * kernel following the links in that path by hand from the root would reach. A lookup
 * through an open directory's descriptor (`fd`) names that directory plus the name. */
interface Recorded {
   op: number;
   fn: string;
   path: string;
   fd: boolean;
   root: boolean;
   meta: boolean;
   sim: string[];
}

interface Op {
   op: string;
   args: unknown[];
   /** Run without recording: a step that sets the process up for the next ones. */
   quiet?: boolean;
}

/** Steps the recorder takes at the `n`th (by default the first) event of one kind at a
 * directory: its open for questions, a question through that open, or its listing;
 * before the call, or after it. Hooks fire in order, each once, and the recorder reports
 * which fired. An act is `rename`, `rm`, `mkdir`, `write` or `fifo`, with its paths. */
interface Hook {
   at: 'open' | 'question' | 'listing';
   dir: string;
   n?: number;
   after?: boolean;
   acts: string[][];
}

// The recorder replaces the module's filesystem entry points on the `node:fs` default
// export and publishes them to the module's own import, then runs the operations it is
// handed one by one, attributing each call to the operation that made it. Its kernel
// simulator follows each recorded path's links by hand from the root with the original
// functions, so what it reaches is what a following call would reach; it judges nothing.
// A lookup through `/proc/self/fd/<fd>/<name>` is read as the directory that descriptor
// was opened at, plus the name, so the predicates judge the directory actually asked.
const RECORDER = String.raw`
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
Error.stackTraceLimit = 200;
const spec = JSON.parse(process.env.LEJI_FSX_RECORD);
if (spec.cwd) process.chdir(spec.cwd);
const R = spec.R;
const windows = path.sep === '\\';
const split = (p) => p.split(windows ? /[\\/]/ : /\//).filter((n) => n !== '');
const raw = { ...fs.default };
const lstat = fs.lstatSync;
const readlink = fs.readlinkSync;
const PROC = /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/;
const opened = new Map();
const dirOf = (given) => (given.endsWith(path.sep + '.') ? given.slice(0, -2) : given);
function reading(p) {
   const m = typeof p === 'string' ? PROC.exec(p) : null;
   const given = m === null ? undefined : opened.get(Number(m[1]));
   return given === undefined ? null : { dir: dirOf(given), path: dirOf(given) + path.sep + m[2] };
}
// The folding stand-in: under the root, and through a descriptor, a name its directory
// does not hold exactly is looked up ignoring letter case, as a folding directory does.
const FOLDED = new Set(['lstatSync', 'statSync', 'existsSync', 'openSync', 'readdirSync', 'opendirSync', 'readlinkSync']);
function folded(p) {
   if (!spec.fold || typeof p !== 'string') return p;
   const m = PROC.exec(p);
   if (m === null && !under(p, R)) return p;
   let at = m === null ? R : '/proc/self/fd/' + m[1];
   for (const name of m === null ? split(p.slice(R.length)) : [m[2]]) {
      let held = [];
      try {
         held = raw.readdirSync(at);
      } catch {}
      const lower = name.toLowerCase();
      const hit = held.includes(name) ? name : held.find((n) => n.toLowerCase() === lower);
      at = at + path.sep + (name === '.' || name === '..' ? name : (hit ?? name));
   }
   return at;
}
const hooks = spec.hooks ?? [];
const events = new Map();
const fired = [];
function eventOf(fn, p) {
   if (typeof p !== 'string') return null;
   if (fn === 'openSync' && p.endsWith(path.sep + '.')) return ['open', dirOf(p)];
   if (fn === 'readdirSync') return ['listing', p];
   const r = fn === 'lstatSync' ? reading(p) : null;
   return r === null ? null : ['question', r.dir];
}
function act([kind, a, b]) {
   if (kind === 'rename') raw.renameSync(a, b);
   else if (kind === 'rm') raw.rmSync(a, { recursive: true, force: true });
   else if (kind === 'mkdir') raw.mkdirSync(a);
   else if (kind === 'write') raw.writeFileSync(a, '');
   else if (kind === 'fifo') spawnSync('mkfifo', [a]);
}
function hook(event, after) {
   if (event === null) return;
   const key = event.join('\0');
   if (!after) events.set(key, (events.get(key) ?? 0) + 1);
   const h = hooks[fired.length];
   if (h === undefined || h.at !== event[0] || h.dir !== event[1] || !!h.after !== after) return;
   if ((h.n ?? 1) !== events.get(key)) return;
   fired.push(fired.length);
   for (const a of h.acts) act(a);
}
const under = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
function simulate(p, followFinal) {
   if (!under(p, R)) return [p];
   const out = [];
   const rest = split(p.slice(R.length));
   let loc = R;
   let hops = 0;
   while (rest.length > 0) {
      const name = rest.shift();
      if (name === '.') continue;
      if (name === '..') {
         loc = path.dirname(loc);
         out.push(loc);
         if (!under(loc, R)) return out;
         continue;
      }
      const next = path.join(loc, name);
      out.push(next);
      let st;
      try {
         st = lstat(next, { throwIfNoEntry: false });
      } catch {
         st = undefined;
      }
      if (st !== undefined && st.isSymbolicLink() && (rest.length > 0 || followFinal) && hops < 64) {
         hops++;
         let t;
         try {
            t = readlink(next);
         } catch {
            return out;
         }
         if (path.isAbsolute(t)) {
            if (!under(t, R)) {
               out.push(t);
               return out;
            }
            rest.unshift(...split(t.slice(R.length)));
            loc = R;
         } else {
            rest.unshift(...split(t));
         }
         continue;
      }
      loc = next;
   }
   return out;
}
const FOLLOWS = {
   lstatSync: false,
   readlinkSync: false,
   statSync: true,
   existsSync: true,
   openSync: true,
   readdirSync: true,
   opendirSync: true,
   mkdirSync: true,
   writeFileSync: true,
   renameSync: true,
   rmSync: true,
   chmodSync: true,
};
const calls = [];
let op = -1;
const failures = spec.fail ?? [];
function record(fn, p, follows) {
   if (op < 0 || typeof p !== 'string') return;
   const stack = new Error().stack ?? '';
   const fd = reading(p);
   const named = fd === null ? p : fd.path;
   calls.push({
      op,
      fn,
      path: named,
      fd: fd !== null,
      root: /\bresolveRoot\b/.test(stack),
      meta: /\bmetadataFileVerdict\b/.test(stack),
      sim: simulate(named, follows),
   });
}
for (const [fn, follows] of Object.entries(FOLLOWS)) {
   const orig = fs.default[fn];
   fs.default[fn] = function (...args) {
      record(fn, args[0], follows);
      if (fn === 'renameSync') record(fn, args[1], follows);
      if (op >= 0) {
         for (const f of failures) {
            if (f.fn === fn && f.path === args[0]) {
               const e = new Error(f.code + ': injected');
               e.code = f.code;
               throw e;
            }
         }
      }
      const event = op >= 0 ? eventOf(fn, args[0]) : null;
      hook(event, false);
      // Every lookup through a descriptor answers ENOENT, as where /proc is hidden.
      if (spec.procAbsent && fn === 'lstatSync' && typeof args[0] === 'string' && PROC.test(args[0])) return undefined;
      const r = orig.apply(this, FOLDED.has(fn) ? [folded(args[0]), ...args.slice(1)] : args);
      if (fn === 'openSync' && typeof args[0] === 'string') opened.set(r, args[0]);
      hook(event, true);
      return r;
   };
}
fs.default.closeSync = function (fd, ...rest) {
   const given = opened.get(fd);
   opened.delete(fd);
   if (given !== undefined) record('closeSync', given, false);
   return raw.closeSync.call(this, fd, ...rest);
};
const native = fs.default.realpathSync.native;
fs.default.realpathSync.native = (...args) => {
   record('realpathSync.native', args[0], true);
   return native(...args);
};
syncBuiltinESMExports();
const fsx = await import(spec.fsx);
const links = await import(spec.links);
const settle = (f) => {
   try {
      const r = f();
      return r === undefined ? null : r;
   } catch (e) {
      return { threw: String(e) };
   }
};
const results = [];
for (const [i, o] of spec.ops.entries()) {
   op = spec.record === false || o.quiet ? -1 : i;
   const [a, b, c, d] = o.args;
   let r;
   switch (o.op) {
      case 'within':
         r = settle(() => fsx.resolvedWithinRoot(a, b));
         break;
      case 'locate':
         r = settle(() => fsx.resolvedUnderRoot(a, b));
         break;
      case 'write':
         r = settle(() => fsx.writeFileGuarded(a, b, null, c ?? 'x'));
         break;
      case 'exclusive':
         r = settle(() => fsx.writeFileGuarded(a, b, null, 'x', { exclusive: true }));
         break;
      case 'read':
         r = settle(() => {
            const v = fsx.verifiedTargetRead(a, b, null);
            return { status: v.status, reason: v.reason ?? null, real: v.real ?? null };
         });
         break;
      case 'walkMd':
         r = settle(() => fsx.walkMd(a, b));
         break;
      case 'guardRoot':
         r = settle(() => fsx.guardRoot(a));
         break;
      case 'clear':
         r = settle(() => fsx.rmGuarded(a, b, null));
         break;
      case 'links':
         r = settle(() => links.linkFindings(a, b, c, d).map((f) => f.construct));
         break;
      case 'relink':
         op = -1;
         r = settle(() => {
            fs.rmSync(a);
            fs.symlinkSync(b, a);
            return true;
         });
         break;
      default:
         r = { threw: 'unknown op ' + o.op };
   }
   results.push(r);
}
op = -1;
console.log(JSON.stringify({ results, calls, fired }));
`;

/** Run `ops` in a recorder child for the root `R`, killed at the deadline. `fold` makes
 * every directory under the root answer to a name in any letter case; `procAbsent`
 * makes every lookup through a descriptor answer ENOENT. */
function recordInChild(
   R: string,
   ops: Op[],
   opts: {
      cwd?: string;
      fail?: { fn: string; path: string; code: string }[];
      record?: boolean;
      fold?: boolean;
      procAbsent?: boolean;
      hooks?: Hook[];
   } = {},
): { results: unknown[]; calls: Recorded[]; fired: number[] } {
   const spec = {
      R,
      ops,
      cwd: opts.cwd,
      fail: opts.fail,
      record: opts.record,
      fold: opts.fold,
      procAbsent: opts.procAbsent,
      hooks: opts.hooks,
      fsx: new URL('../dist/lib/fsx.js', import.meta.url).href,
      links: new URL('../dist/lib/links.js', import.meta.url).href,
   };
   const r = spawnSync(process.execPath, ['--input-type=module', '-e', RECORDER], {
      env: { ...process.env, LEJI_FSX_RECORD: JSON.stringify(spec) },
      encoding: 'utf8',
      timeout: CHILD_DEADLINE_MS,
      maxBuffer: 256 * 1024 * 1024,
   });
   assert.equal(r.error, undefined, `the recorder was killed at the ${CHILD_DEADLINE_MS / 1000}-second deadline`);
   assert.equal(r.status, 0, `the recorder failed: ${r.stderr}`);
   return JSON.parse(r.stdout.trim().split('\n').pop()!) as { results: unknown[]; calls: Recorded[] };
}

/** True when `p` is `dir` or a path under it. */
function isUnder(p: string, dir: string): boolean {
   return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

/**
 * The proof's predicates over every recorded call. Every call made outside the root's
 * own resolution names the root or a path under it, and every location a kernel would
 * reach from it is under the root; every directory listing is the root or under it;
 * nothing named or reached lies in the outside directory.
 */
function assertContained(calls: Recorded[], R: string, away: string | null, what: string): void {
   for (const c of calls) {
      if (away !== null) {
         assert.ok(!isUnder(c.path, away), `${what}: ${c.fn} names the outside directory: ${c.path}`);
         for (const s of c.sim) assert.ok(!isUnder(s, away), `${what}: ${c.fn}(${c.path}) reaches ${s}`);
      }
      if (c.root) continue;
      assert.ok(isUnder(c.path, R), `${what}: ${c.fn} names a path outside the root: ${c.path}`);
      for (const s of c.sim) assert.ok(isUnder(s, R), `${what}: ${c.fn}(${c.path}) would reach ${s}`);
      assert.notEqual(c.fn, 'realpathSync.native', `${what}: a native resolution below the root: ${c.path}`);
   }
}

/** The calls a refusal may make before it decides: the walk's non-following probes and
 * the root's own resolution. Anything else after an unsettled walk is a later call. */
function assertNoLaterCall(calls: Recorded[], what: string): void {
   for (const c of calls) {
      if (c.root) continue;
      assert.ok(
         c.fn === 'lstatSync' || c.fn === 'readlinkSync' || c.fn === 'readdirSync',
         `${what}: ${c.fn}(${c.path}) after the walk`,
      );
   }
}

/** A repository `repo` beside a directory `elsewhere` under one resolved parent, so a
 * relative link can climb out of the repository and name it again. `docs/probe.md` and
 * `docs/abs.md` lead out and back to `docs/real.md`, relatively and absolutely;
 * `docs/probedir` and `docs/absdir` lead out and back to the directory `docs/sub`. */
function besideRepo(): { parent: string; root: string; away: string } {
   const parent = repo();
   const root = path.join(parent, 'repo');
   const away = path.join(parent, 'elsewhere');
   fs.mkdirSync(path.join(root, 'docs', 'sub'), { recursive: true });
   fs.mkdirSync(away);
   fs.writeFileSync(path.join(root, 'docs', 'real.md'), 'real\n');
   fs.writeFileSync(path.join(root, 'docs', 'sub', 'existing.md'), 'existing\n');
   fs.writeFileSync(path.join(away, 'x.md'), 'outside\n');
   const back = (...rel: string[]): string => ['..', '..', 'elsewhere', '..', 'repo', 'docs', ...rel].join(path.sep);
   const absBack = (...rel: string[]): string => [away, '..', 'repo', 'docs', ...rel].join(path.sep);
   fs.symlinkSync(back('real.md'), path.join(root, 'docs', 'probe.md'));
   linkAsWritten(absBack('real.md'), path.join(root, 'docs', 'abs.md'));
   fs.symlinkSync(back('sub'), path.join(root, 'docs', 'probedir'), 'dir');
   linkAsWritten(absBack('sub'), path.join(root, 'docs', 'absdir'), 'dir');
   return { parent, root, away };
}

/** A symbolic link `at` that stores `text` as written. On POSIX the plain call does. On
 * Windows the plain call folds an absolute target's `..` before it stores it, so the
 * link is made by `mklink` with the text in its extended-length form, which the system
 * stores as given. The stored target is read back and must be the text, a leading
 * `\\?\` or `\??\` aside on both, its `..` included. */
function linkAsWritten(text: string, at: string, type: 'file' | 'dir' = 'file'): void {
   if (!WINDOWS) {
      fs.symlinkSync(text, at, type);
      return;
   }
   const prefix = /^(\\\\\?\\|\\\?\?\\)/;
   const stored = prefix.test(text) ? text : `\\\\?\\${text}`;
   const made = spawnSync('cmd', ['/d', '/s', '/c', `"mklink ${type === 'dir' ? '/D ' : ''}"${at}" "${stored}""`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
   });
   assert.equal(made.status, 0, `mklink ${at} ${stored}: ${made.stdout}${made.stderr}`);
   const bare = (p: string): string => p.replace(prefix, '');
   assert.equal(bare(fs.readlinkSync(at)), bare(text), `${at}: the stored target is the text as written`);
}

const OUTSIDE: TargetVerdict = { ok: false, outsideRoot: true };
const UNRESOLVABLE: TargetVerdict = { ok: false, unresolvable: true };
const EXISTS: TargetVerdict = { ok: false, exists: true };
const READ_OUTSIDE = { status: 'refused', reason: 'outside-root', real: null };
const READ_UNVERIFIABLE = { status: 'refused', reason: 'unverifiable', real: null };
/** The write and read verdicts of a relative link that climbs out of the root and back.
 * On POSIX the climb leaves the root: the escape. Windows resolves a relative target's
 * `..` by text, never by disk, so the link never leaves the root, and the walk refuses
 * the `..` after a name in its text as unsettled. */
const OUT_AND_BACK: TargetVerdict = WINDOWS ? UNRESOLVABLE : OUTSIDE;
const READ_OUT_AND_BACK = WINDOWS ? READ_UNVERIFIABLE : READ_OUTSIDE;

/** The outside-and-back links judged through every entry, in one state of the tree. */
function judgeOutsideAndBack(root: string, state: string): void {
   for (const rel of ['probe.md', 'abs.md']) {
      const target = path.join(root, 'docs', rel);
      const what = `${rel}, ${state}`;
      assert.equal(resolvedWithinRoot(root, target), false, `${what}: the within-root primitive`);
      // The escape is the verdict the rule gives any path outside the root.
      const escape = writableTarget(root, path.dirname(root), null);
      const verdict = writeFileGuarded(root, target, null, 'x');
      assert.deepEqual(verdict, rel === 'probe.md' ? OUT_AND_BACK : escape, `${what}: the plain write`);
      const read = rel === 'probe.md' ? READ_OUT_AND_BACK : READ_OUTSIDE;
      assert.deepEqual(verifiedTargetRead(root, target, null), read, `${what}: the verified read`);
      assert.equal(locate(root, target), null, `${what}: the location form`);
      assert.equal(fs.readFileSync(path.join(root, 'docs', 'real.md'), 'utf8'), 'real\n', `${what}: untouched`);
   }
}

test('containment walk: a link that leaves the root and comes back is the escape, whatever stands outside', () => {
   const present = besideRepo();
   judgeOutsideAndBack(present.root, 'the outside directory present');
   const absent = besideRepo();
   fs.rmSync(absent.away, { recursive: true });
   judgeOutsideAndBack(absent.root, 'the outside directory absent');
   const removed = besideRepo();
   judgeOutsideAndBack(removed.root, 'before the outside directory is removed');
   fs.rmSync(removed.away, { recursive: true });
   judgeOutsideAndBack(removed.root, 'after it is removed, on the same tree');
});

test('containment walk: nothing outside the root is named or reached', () => {
   const { root, away } = besideRepo();
   const docs = path.join(root, 'docs');
   fs.symlinkSync(path.join(away, 'none.md'), path.join(docs, 'dl-abs.md'));
   fs.symlinkSync(['..', '..', 'elsewhere', 'none.md'].join(path.sep), path.join(docs, 'dl-rel.md'));
   fs.symlinkSync(['..', '..', 'elsewhere'].join(path.sep), path.join(docs, 'outdir'), 'dir');
   const finals = ['probe.md', 'abs.md', 'dl-abs.md', 'dl-rel.md'];
   const shapes = [...finals, path.join('outdir', 'x.md')];
   const ops: Op[] = shapes.flatMap((rel) => {
      const t = path.join(docs, rel);
      return ['within', 'write', 'exclusive', 'read', 'locate'].map((op) => ({ op, args: [root, t] }));
   });
   ops.push({ op: 'walkMd', args: [root, 'docs/outdir'] }, { op: 'walkMd', args: [root, 'docs/probedir'] });
   const { results, calls } = recordInChild(root, ops);
   for (const [i, rel] of shapes.entries()) {
      const [within, write, exclusive, read, location] = results.slice(i * 5, i * 5 + 5);
      assert.equal(within, false, `${rel}: the within-root primitive`);
      assert.deepEqual(write, rel === 'probe.md' ? OUT_AND_BACK : OUTSIDE, `${rel}: the plain write`);
      assert.deepEqual(exclusive, finals.includes(rel) ? EXISTS : OUTSIDE, `${rel}: the exclusive write`);
      assert.deepEqual(read, rel === 'probe.md' ? READ_OUT_AND_BACK : READ_OUTSIDE, `${rel}: the verified read`);
      assert.equal(location, null, `${rel}: the location form`);
   }
   assert.deepEqual(results.slice(-2), [[], []], 'the declared-path walk lists nothing through either link');
   assertContained(calls, root, away, 'the five shapes');
   assert.deepEqual(listing(away), ['x.md'], 'nothing was created outside');
});

/** Every guarded write, handed a candidate under a link that leaves the root and comes
 * back, reduced to its verdict. */
const WRITES_UNDER: [string, (root: string, link: string) => TargetVerdict][] = [
   ['the plain write', (root, link) => writeFileGuarded(root, path.join(link, 'new.md'), null, 'x')],
   ['mkdirpGuarded', (root, link) => mkdirpGuarded(root, path.join(link, 'newdir'), null)],
   ['rmGuarded', (root, link) => rmGuarded(root, path.join(link, 'existing.md'), null)],
   [
      'renameGuarded, as the source',
      (root, link) => renameGuarded(root, path.join(link, 'existing.md'), path.join(root, 'docs', 'moved.md'), null),
   ],
   [
      'renameGuarded, as the destination',
      (root, link) => renameGuarded(root, path.join(root, 'docs', 'real.md'), path.join(link, 'moved.md'), null),
   ],
   ['chmodGuarded', (root, link) => chmodGuarded(root, path.join(link, 'existing.md'), null, 0o600)],
   [
      'openWriteGuarded',
      (root, link) => {
         const opened = openWriteGuarded(root, path.join(link, 'new.md'), null);
         if (!opened.ok) return opened;
         fs.closeSync(opened.fd);
         return { ok: true };
      },
   ],
   ['writeFileAtomicGuarded', (root, link) => writeFileAtomicGuarded(root, path.join(link, 'new.md'), null, 'x')],
   [
      'the exclusive write, the link a parent',
      (root, link) => writeFileGuarded(root, path.join(link, 'new.md'), null, 'x', { exclusive: true }),
   ],
];

test('containment walk: every guarded write through the outside-and-back link is refused and changes nothing', () => {
   for (const name of ['probedir', 'absdir']) {
      const refusal = name === 'probedir' ? OUT_AND_BACK : OUTSIDE;
      const as = refusal.unresolvable ? 'unresolvable' : 'outsideRoot';
      const said = refusal.unresolvable ? 'unresolvable' : 'outside the root';
      for (const [what, write] of WRITES_UNDER) {
         const { root, away } = besideRepo();
         const existing = path.join(root, 'docs', 'sub', 'existing.md');
         const before = [listing(root), listing(away), fs.statSync(existing).mode];
         const verdict = write(root, path.join(root, 'docs', name));
         assert.equal(verdict.ok, false, `${name}, ${what}: refused`);
         assert.equal(verdict[as], true, `${name}, ${what}: as ${said}`);
         const after = [listing(root), listing(away), fs.statSync(existing).mode];
         assert.deepEqual(after, before, `${name}, ${what}: nothing changed, the mode included`);
      }
      // Something standing where the link leads back: still the escape, never `exists`.
      const { root, away } = besideRepo();
      fs.writeFileSync(path.join(root, 'docs', 'sub', 'new.md'), 'standing\n');
      const before = [listing(root), listing(away)];
      const verdict = writeFileGuarded(root, path.join(root, 'docs', name, 'new.md'), null, 'x', { exclusive: true });
      assert.deepEqual(verdict, refusal, `${name}: the exclusive write, an entry standing where it leads`);
      assert.deepEqual([listing(root), listing(away)], before, `${name}: nothing changed`);
      assert.equal(fs.readFileSync(path.join(root, 'docs', 'sub', 'new.md'), 'utf8'), 'standing\n');
   }
   // The link as the final component is the standing entry an exclusive create refuses.
   const { root } = besideRepo();
   for (const name of ['probe.md', 'abs.md']) {
      assert.deepEqual(writeFileGuarded(root, path.join(root, 'docs', name), null, 'x', { exclusive: true }), EXISTS);
   }
   assert.equal(fs.readFileSync(path.join(root, 'docs', 'real.md'), 'utf8'), 'real\n');
});

test('containment walk: a chain inside the root resolves to its location', () => {
   const root = repo();
   fs.mkdirSync(path.join(root, 'sub'));
   fs.writeFileSync(path.join(root, 'file.md'), 'f\n');
   fs.symlinkSync('l2', path.join(root, 'l1'));
   fs.symlinkSync(['sub', 'l3'].join(path.sep), path.join(root, 'l2'));
   fs.symlinkSync(['..', 'file.md'].join(path.sep), path.join(root, 'sub', 'l3'));
   // The root handed through a symlinked ancestor: `handed` is a link to the root.
   const parent = repo();
   const handed = path.join(parent, 'handed');
   fs.symlinkSync(root, handed, 'dir');
   fs.symlinkSync(path.join(handed, 'file.md'), path.join(root, 'abs-handed'));
   fs.symlinkSync(path.join(root, 'file.md'), path.join(root, 'abs-real'));
   fs.symlinkSync('missing.md', path.join(root, 'dl'));
   fs.symlinkSync(['missing', '..', 'file.md'].join(path.sep), path.join(root, 'md'));
   const folds = fs.existsSync(path.join(root, 'SUB'));
   // [what, the root argument, the candidate, the location, the plain write's verdict]
   const rows: [string, string, string, string, TargetVerdict][] = [
      ['a relative chain', root, path.join(root, 'l1'), path.join(root, 'file.md'), { ok: true }],
      ['an absolute target under R', handed, path.join(handed, 'abs-real'), path.join(root, 'file.md'), { ok: true }],
      // The write is handed the resolved root alone, so a target spelled through the
      // root as the command was given it is a spelling that call does not hold.
      [
         'an absolute target under the handed root',
         handed,
         path.join(handed, 'abs-handed'),
         path.join(root, 'file.md'),
         OUTSIDE,
      ],
      ['a dangling link to a contained name', root, path.join(root, 'dl'), path.join(root, 'missing.md'), { ok: true }],
      [
         'a not-yet-created target',
         root,
         path.join(root, 'new', 'deep.md'),
         path.join(root, 'new', 'deep.md'),
         { ok: true },
      ],
      ['the root itself a link', handed, path.join(handed, 'file.md'), path.join(root, 'file.md'), { ok: true }],
   ];
   if (!WINDOWS) {
      rows.push(['a missing/.. target', root, path.join(root, 'md'), path.join(root, 'file.md'), { ok: true }]);
   }
   if (folds) {
      rows.push([
         'another case below the root',
         root,
         path.join(root, 'SUB', 'x.md'),
         path.join(root, 'sub', 'x.md'),
         { ok: true },
      ]);
   }
   for (const [what, rootArg, candidate, location, write] of rows) {
      assert.equal(locate(rootArg, candidate), location, `${what}: the location form`);
      assert.equal(resolvedWithinRoot(rootArg, candidate), true, `${what}: the within-root primitive`);
      // The write family is handed guardRoot's result, so its candidate is spelled under it.
      const writeRoot = guardRoot(rootArg);
      const spelledForWrite = path.join(writeRoot, path.relative(rootArg, candidate));
      assert.deepEqual(writeFileGuarded(writeRoot, spelledForWrite, null, what), write, `${what}: the plain write`);
      if (write.ok) assert.equal(fs.readFileSync(location, 'utf8'), what, `${what}: it lands at the location`);
   }
});

test('containment walk: entry and absolute targets are judged as text against the two held spellings', () => {
   const root = repo();
   fs.writeFileSync(path.join(root, 'x.md'), 'x\n');
   const parent = repo();
   const handed = path.join(parent, 'handed');
   fs.symlinkSync(root, handed, 'dir');
   const second = repo();
   fs.writeFileSync(path.join(second, 'x.md'), 'second\n');
   const base = path.basename(root);
   const swapped = base.replace(/[a-z]/gi, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
   const variant = path.join(path.dirname(root), swapped, 'x.md');
   const climbing = [root, '..', base, 'x.md'].join(path.sep);
   const ops: Op[] = [
      { op: 'within', args: [handed, path.join(handed, 'x.md')] },
      { op: 'within', args: [handed, path.join(root, 'x.md')] },
      { op: 'locate', args: [handed, path.join(handed, 'x.md')] },
      { op: 'locate', args: [handed, path.join(root, 'x.md')] },
      // 4..: the escapes, each decided with no call but the root's own resolution.
      { op: 'within', args: [root, variant] },
      { op: 'write', args: [root, variant] },
      { op: 'within', args: [root, climbing] },
      { op: 'write', args: [root, climbing] },
      // The handed spelling resolved earlier in this process, then judged from the root.
      { op: 'guardRoot', args: [handed], quiet: true },
      { op: 'locate', args: [handed, path.join(handed, 'x.md')], quiet: true },
      { op: 'within', args: [root, path.join(handed, 'x.md')] },
      { op: 'write', args: [root, path.join(handed, 'x.md')] },
      { op: 'locate', args: [root, path.join(handed, 'x.md')] },
      // A second root resolved earlier, then a target under it judged from the first.
      { op: 'locate', args: [second, path.join(second, 'x.md')], quiet: true },
      { op: 'within', args: [root, path.join(second, 'x.md')] },
      { op: 'write', args: [root, path.join(second, 'x.md')] },
   ] as Op[];
   const { results, calls } = recordInChild(root, ops);
   const x = path.join(root, 'x.md');
   assert.deepEqual(results.slice(0, 4), [true, true, x, x], 'inside under the handed spelling and under R');
   // A climb before entry is the escape on POSIX. Windows reads a candidate by its
   // full-path normalization first, which cancels the climb lexically, so there it is
   // R\x.md, inside, and the write lands there.
   const climb = WINDOWS ? [true, { ok: true }] : [false, OUTSIDE];
   assert.deepEqual(
      results.slice(4, 8),
      [false, OUTSIDE, ...climb],
      'another case is the escape, and a climb on POSIX',
   );
   assert.deepEqual(results[8], root);
   assert.deepEqual(results[9], x);
   assert.deepEqual(results.slice(10, 13), [false, OUTSIDE, null], 'a spelling this call was not handed');
   assert.deepEqual(results[13], path.join(second, 'x.md'));
   assert.deepEqual(results.slice(14), [false, OUTSIDE], 'a root resolved earlier is not held');
   // On Windows the climb is inside, so its walk makes the calls any inside walk makes.
   const escapes = (op: number): boolean => op >= 4 && !(WINDOWS && (op === 6 || op === 7));
   for (const c of calls.filter((c) => escapes(c.op))) {
      assert.ok(c.root || (c.fn === 'lstatSync' && c.path === root), `an escape made a call: ${c.fn}(${c.path})`);
   }
   for (const c of calls.filter((c) => [5, 7, 11, 15].includes(c.op) && escapes(c.op))) {
      assert.fail(`the write family made a call deciding an escape: ${c.fn}(${c.path})`);
   }
   assert.equal(fs.readFileSync(x, 'utf8'), WINDOWS ? 'x' : 'x\n');
   assert.equal(fs.readFileSync(path.join(second, 'x.md'), 'utf8'), 'second\n');
});

test('containment walk: the walk owns the link limits', () => {
   const chain = (links: number, end: string, exists: boolean): string => {
      const root = repo();
      if (exists) fs.writeFileSync(path.join(root, end), 'end\n');
      for (let i = 1; i <= links; i++) fs.symlinkSync(i === links ? end : `c${i + 1}`, path.join(root, `c${i}`));
      return root;
   };
   const existing = chain(64, 'end.md', true);
   const dangling = chain(255, 'missing.md', false);
   const over = chain(256, 'missing.md', false);
   const loops = repo();
   fs.writeFileSync(path.join(loops, 'f.md'), 'f\n');
   fs.symlinkSync('q', path.join(loops, 'p'));
   fs.symlinkSync('p', path.join(loops, 'q'));
   fs.symlinkSync(['missing', '..', 'a.md'].join(path.sep), path.join(loops, 'a.md'));
   fs.symlinkSync(['missing', '..', 'g', 'y'].join(path.sep), path.join(loops, 'g'));
   const at = (root: string): Op[] => [
      { op: 'locate', args: [root, path.join(root, 'c1')] },
      { op: 'within', args: [root, path.join(root, 'c1')] },
   ];
   const run = (root: string, ops: Op[]): unknown[] => recordInChild(root, ops, { record: false }).results;
   assert.deepEqual(run(existing, at(existing)), [path.join(existing, 'end.md'), true], 'an existing chain of 64');
   assert.deepEqual(run(dangling, at(dangling)), [path.join(dangling, 'missing.md'), true], 'a dangling chain of 255');
   assert.deepEqual(run(over, at(over)), [null, false], 'a dangling chain of 256');
   const loopOps: Op[] = ['p', 'a.md', 'g', path.join('g', 'z.md')].flatMap((rel) => [
      { op: 'within', args: [loops, path.join(loops, rel)] },
      { op: 'write', args: [loops, path.join(loops, rel)] },
   ]);
   assert.deepEqual(
      run(loops, loopOps),
      [false, UNRESOLVABLE, false, UNRESOLVABLE, false, UNRESOLVABLE, false, UNRESOLVABLE],
      'a loop of existing links and the self-referential dangling shapes are refused',
   );
});

test('containment walk: the exclusive create and the verified read under a link out of the root', () => {
   const root = repo();
   const away = outside();
   fs.writeFileSync(path.join(away, 'x.md'), 'outside\n');
   fs.symlinkSync(away, path.join(root, 'out'), 'dir');
   const exclusive = writeFileGuarded(root, path.join(root, 'out', 'x.md'), null, 'x', { exclusive: true });
   assert.deepEqual(exclusive, OUTSIDE, 'something stands at the outside location: the escape, not exists');
   assert.deepEqual(
      verifiedTargetRead(root, path.join(root, 'out'), null),
      READ_OUTSIDE,
      'a link to an outside directory',
   );
   assert.equal(fs.readFileSync(path.join(away, 'x.md'), 'utf8'), 'outside\n');
});

test('containment walk: the directory walks classify before following', () => {
   const root = repo();
   const away = outside();
   fs.writeFileSync(path.join(away, 'a.md'), 'a\n');
   const docs = path.join(root, 'docs');
   fs.mkdirSync(path.join(docs, 'tree'), { recursive: true });
   fs.mkdirSync(path.join(docs, 'inner', 'sub'), { recursive: true });
   fs.writeFileSync(path.join(docs, 'tree', 'own.md'), 'own\n');
   fs.writeFileSync(path.join(docs, 'inner', 'b.md'), 'b\n');
   fs.writeFileSync(path.join(docs, 'inner', 'sub', 'c.md'), 'c\n');
   fs.symlinkSync(away, path.join(docs, 'outdir'), 'dir');
   fs.symlinkSync(away, path.join(docs, 'tree', 'linkout'), 'dir');
   fs.symlinkSync(['..', 'inner'].join(path.sep), path.join(docs, 'tree', 'linkin'), 'dir');
   fs.symlinkSync('inner', path.join(docs, 'alias'), 'dir');
   const { results, calls } = recordInChild(root, [
      { op: 'walkMd', args: [root, 'docs/outdir'] },
      { op: 'walkMd', args: [root, 'docs/tree'] },
      { op: 'walkMd', args: [root, 'docs/alias'] },
   ]);
   assert.deepEqual(results[0], [], 'a declared path linked to an outside directory');
   assert.deepEqual(results[1], ['docs/tree/own.md'], 'link children are neither listed nor descended');
   assert.deepEqual(results[2], ['docs/alias/b.md', 'docs/alias/sub/c.md'], 'a contained link: its files, as declared');
   assertContained(calls, root, away, 'the directory walks');
});

test('containment walk: an unsettled walk withholds every later call', (t) => {
   const root = repo();
   fs.writeFileSync(path.join(root, 'real.md'), 'real\n');
   fs.writeFileSync(path.join(root, 'regular'), 'regular\n');
   fs.writeFileSync(path.join(root, 'victim.md'), 'victim\n');
   fs.symlinkSync('real.md', path.join(root, 'flaky'));
   fs.symlinkSync('loop', path.join(root, 'loop'));
   fs.symlinkSync(['regular', '..', 'victim.md'].join(path.sep), path.join(root, 'probe'));
   fs.symlinkSync(['regular', '.'].join(path.sep), path.join(root, 'probe2'));
   const closed = path.join(root, 'closed');
   fs.mkdirSync(closed);
   fs.writeFileSync(path.join(closed, 'x.md'), 'x\n');
   // [what, the candidate, whether it is a final link the exclusive create stops at]
   const shapes: [string, string, boolean][] = [
      ['an unreadable link', path.join(root, 'flaky'), true],
      ['under an unreadable link', path.join(root, 'flaky', 'new.md'), false],
      ['a loop', path.join(root, 'loop'), true],
      ['under a loop', path.join(root, 'loop', 'new.md'), false],
      ['a name under a regular file', [root, 'real.md', 'child.md'].join(path.sep), false],
      ['a link stepping back out of a file', path.join(root, 'probe'), true],
      ['under it', path.join(root, 'probe', 'new.md'), false],
      ['a link to a file and a dot', path.join(root, 'probe2'), true],
      ['under it', path.join(root, 'probe2', 'new.md'), false],
   ];
   if (!WINDOWS) {
      // Raw text candidates, absolute and relative to the working directory: Windows
      // normalizes both before any call, so there they are ordinary paths.
      for (const text of [['regular', '..', 'victim.md'].join('/'), ['regular', '.'].join('/')]) {
         shapes.push([`the raw ${text}`, `${root}/${text}`, false], [`the relative ${text}`, text, false]);
      }
   }
   const closedSkip = AS_ROOT || WINDOWS;
   if (!closedSkip) shapes.push(['under a directory the run cannot search', path.join(closed, 'x.md'), false]);
   const ops: Op[] = shapes.flatMap(([, candidate]) =>
      ['within', 'write', 'exclusive', 'read', 'locate'].map((op) => ({ op, args: [root, candidate] })),
   );
   if (!closedSkip) fs.chmodSync(closed, 0o000);
   let recorded: { results: unknown[]; calls: Recorded[] };
   try {
      recorded = recordInChild(root, ops, {
         cwd: root,
         fail: [{ fn: 'readlinkSync', path: path.join(root, 'flaky'), code: 'EIO' }],
      });
   } finally {
      if (!closedSkip) fs.chmodSync(closed, 0o700);
   }
   for (const [i, [what, candidate, finalLink]] of shapes.entries()) {
      const [within, write, exclusive, read, location] = recorded.results.slice(i * 5, i * 5 + 5);
      assert.equal(within, false, `${what}: the within-root primitive`);
      assert.deepEqual(write, UNRESOLVABLE, `${what}: the plain write`);
      // On Windows a link-typed entry's target is read when it is classified, so a final
      // link that cannot be read is not a standing entry the walk can name: unresolvable.
      const unreadable = WINDOWS && candidate === path.join(root, 'flaky');
      assert.deepEqual(exclusive, finalLink && !unreadable ? EXISTS : UNRESOLVABLE, `${what}: the exclusive write`);
      assert.deepEqual(read, READ_UNVERIFIABLE, `${what}: the verified read, never a thrown error`);
      assert.equal(location, null, `${what}: the location form`);
      assertNoLaterCall(
         recorded.calls.filter((c) => c.op >= i * 5 && c.op < i * 5 + 5),
         what,
      );
   }
   for (const c of recorded.calls) assert.ok(!c.path.endsWith('victim.md'), `a call named victim.md: ${c.fn}`);
   assert.equal(fs.readFileSync(path.join(root, 'victim.md'), 'utf8'), 'victim\n', 'victim.md is unchanged');
   assert.equal(fs.readFileSync(path.join(root, 'regular'), 'utf8'), 'regular\n', 'regular is unchanged');
   if (closedSkip) t.diagnostic(`the closed-directory row did not run: ${AS_ROOT || 'Windows denies by ACE'}`);
});

test('containment walk: one candidate spelling, read as the platform reads it', () => {
   const root = repo();
   const away = outside();
   fs.mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true });
   fs.writeFileSync(path.join(root, 'sub', 'target'), 't\n');
   fs.symlinkSync(['sub', 'deep'].join(path.sep), path.join(root, 'alias'), 'dir');
   fs.symlinkSync(away, path.join(root, 'target'), 'dir');
   const rel = ['alias', '..', 'target'].join(path.sep);
   const raw = root + path.sep + rel;
   const { results, calls } = recordInChild(
      root,
      [
         { op: 'within', args: [root, rel] },
         { op: 'within', args: [root, raw] },
         { op: 'locate', args: [root, rel] },
         { op: 'locate', args: [root, raw] },
      ],
      { cwd: root },
   );
   const named = (c: Recorded): boolean => isUnder(c.path, path.join(root, 'target'));
   if (WINDOWS) {
      assert.deepEqual(results, [false, false, null, null], 'normalized to the root-level link out: the escape');
      for (const c of calls) {
         assert.ok(!isUnder(c.path, path.join(root, 'sub')), `${c.fn} names ${c.path}`);
      }
      assertContained(calls, root, away, 'the Windows reading');
      return;
   }
   const inside = path.join(root, 'sub', 'target');
   assert.deepEqual(results, [true, true, inside, inside], 'read through the link, as the kernel reads it');
   for (const op of [0, 1]) {
      const seen = calls
         .filter((c) => c.op === op && !c.root && !(c.fn === 'lstatSync' && c.path === root))
         .map((c) => `${c.fn} ${c.path}`);
      assert.deepEqual(
         seen,
         [
            `lstatSync ${path.join(root, 'alias')}`,
            `readlinkSync ${path.join(root, 'alias')}`,
            `lstatSync ${path.join(root, 'sub')}`,
            `lstatSync ${path.join(root, 'sub', 'deep')}`,
            `lstatSync ${path.join(root, 'sub', 'target')}`,
         ],
         `the walk's own calls, in order (${op === 0 ? 'relative' : 'absolute'})`,
      );
   }
   assert.ok(!calls.some(named), 'nothing names the root-level target');
});

test('containment walk: a markdown link spelled outside the root names nothing outside', () => {
   const parent = repo();
   const root = path.join(parent, 'repo');
   const away = path.join(parent, 'outside');
   fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
   fs.mkdirSync(away);
   fs.writeFileSync(path.join(root, 'docs', 'x.md'), 'x\n');
   fs.writeFileSync(path.join(away, 'x.md'), 'outside\n');
   const text = '[out](../../outside/x.md)\n\n[back](../../outside/../repo/docs/x.md)\n';
   const { results, calls } = recordInChild(root, [{ op: 'links', args: [root, root, 'docs/page.md', text] }]);
   assert.deepEqual(results[0], ['../../outside/x.md'], 'the first is unresolved; the second is under the root');
   assertContained(calls, root, away, 'the link scan');
});

test('containment walk: case recovery lists only under the root', () => {
   const root = repo();
   const deep = path.join(root, 'a', 'b', 'c', 'd');
   fs.mkdirSync(deep, { recursive: true });
   fs.writeFileSync(path.join(deep, 'e.md'), 'e\n');
   const target = path.join(deep, 'e.md');
   const { results, calls } = recordInChild(root, [
      { op: 'within', args: [root, target] },
      { op: 'write', args: [root, target, 'f\n'] },
      { op: 'read', args: [root, target] },
      { op: 'locate', args: [root, target] },
   ]);
   assert.deepEqual(results, [true, { ok: true }, { status: 'regular', reason: null, real: target }, target]);
   const listings = calls.filter((c) => c.fn === 'readdirSync' || c.fn === 'opendirSync');
   for (const c of listings) {
      assert.ok(c.root || isUnder(c.path, root), `a listing outside the root's own resolution: ${c.path}`);
   }
   assertContained(calls, root, null, 'five levels deep');
});

test('containment walk: an unsearchable outside directory changes nothing', { skip: POSIX_ONLY || AS_ROOT }, () => {
   const present = besideRepo();
   fs.chmodSync(present.away, 0o000);
   try {
      judgeOutsideAndBack(present.root, 'the outside directory unsearchable');
   } finally {
      fs.chmodSync(present.away, 0o700);
   }
});

/** A file symbolic link `at` whose target text is exactly `text`. */
function linkText(text: string, at: string, type: 'file' | 'dir' | 'junction' = 'file'): void {
   fs.symlinkSync(text, at, type);
}

test('containment walk: Windows volumes and prefixes', { skip: WINDOWS_ONLY }, () => {
   const root = repo();
   fs.writeFileSync(path.join(root, 'x.md'), 'x\n');
   const volume = path.parse(root).root;
   const drive = volume.slice(0, 2);
   const other = drive.toUpperCase() === 'C:' ? 'D:' : 'C:';
   // The plain call stores a rooted text on the working directory's drive: it names the
   // root's `x.md` only when that drive is the root's.
   const rooted = `\\${root.slice(volume.length)}\\x.md`;
   const sameDrive = path.parse(process.cwd()).root.toLowerCase() === volume.toLowerCase();
   const escapes = [
      `${other}\\x.md`,
      '\\\\server\\share\\x.md',
      `${drive}x.md`,
      '\\\\?\\UNC\\server\\share\\x',
      `\\\\.\\${drive}\\x`,
      '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\x',
      ...(sameDrive ? [] : [rooted]),
   ];
   // The plain call stores the last row's absolute target with its `..` folded: the link
   // is the in-root link the folded text names.
   const inside = [
      ...(sameDrive ? [rooted] : []),
      `\\\\?\\${root}\\x.md`,
      `\\??\\${root}\\x.md`,
      `${root}\\gone\\..\\x.md`,
   ];
   for (const [i, text] of [...escapes, ...inside].entries()) {
      const at = path.join(root, `l${i}`);
      if (text.startsWith('\\??\\')) linkAsWritten(text, at);
      else linkText(text, at);
      const expected = i < escapes.length ? null : path.join(root, 'x.md');
      assert.equal(locate(root, at), expected, `${text}: the location form`);
      assert.equal(resolvedWithinRoot(root, at), expected !== null, `${text}: the within-root primitive`);
   }
});

test('containment walk: Windows junctions are links', { skip: WINDOWS_ONLY }, () => {
   const root = repo();
   const away = outside();
   fs.mkdirSync(path.join(root, 'docs'));
   fs.mkdirSync(path.join(root, 'sub'));
   fs.writeFileSync(path.join(root, 'sub', 'a.md'), 'a\n');
   fs.symlinkSync(path.join(root, 'docs'), path.join(away, 'back'), 'junction');
   fs.symlinkSync(away, path.join(root, 'docs', 'probe'), 'junction');
   fs.symlinkSync(away, path.join(root, 'docs', 'out'), 'junction');
   fs.symlinkSync(path.join(root, 'sub'), path.join(root, 'j'), 'junction');
   const through = path.join(root, 'docs', 'probe', 'back', 'x.md');
   assert.equal(resolvedWithinRoot(root, through), false, 'out through a junction and back');
   assert.deepEqual(writeFileGuarded(root, through, null, 'x'), OUTSIDE);
   assert.deepEqual(walkMd(root, 'docs/probe'), [], 'the declared-path walk lists nothing through it');
   assert.equal(resolvedWithinRoot(root, path.join(root, 'docs', 'out')), false, 'a final junction out');
   assert.deepEqual(rmGuarded(root, path.join(root, 'docs', 'out'), null), OUTSIDE, 'and its clear');
   assert.ok(fs.existsSync(away), 'the outside directory stands');
   assert.equal(locate(root, path.join(root, 'j', 'a.md')), path.join(root, 'sub', 'a.md'), 'a contained junction');
   assert.equal(writeFileGuarded(root, path.join(root, 'j', 'new.md'), null, 'n').ok, true);
   assert.equal(fs.readFileSync(path.join(root, 'sub', 'new.md'), 'utf8'), 'n', 'the write lands at its target');
   assert.deepEqual(walkMd(root, 'j'), ['j/a.md', 'j/new.md'], 'the declared junction yields its files as declared');
   // A root reached through a junction, or below one, resolves to where it leads.
   const via = path.join(away, 'via');
   fs.mkdirSync(path.join(root, 'sub', 'deep'));
   fs.symlinkSync(root, via, 'junction');
   assert.equal(guardRoot(via), root, 'a root given as a junction');
   assert.equal(guardRoot(path.join(via, 'sub', 'deep')), path.join(root, 'sub', 'deep'), 'a root below a junction');
});

test('containment walk: Windows refuses a .. after a name in a target text', { skip: WINDOWS_ONLY }, () => {
   const tree = (m: 'junction' | 'symlink' | 'dir' | 'missing'): string => {
      const root = repo();
      const away = outside();
      const docs = path.join(root, 'docs');
      fs.mkdirSync(path.join(docs, 'sub', 'deep', 'b'), { recursive: true });
      fs.mkdirSync(path.join(docs, 'sub', 'escape'), { recursive: true });
      fs.writeFileSync(path.join(docs, 'sub', 'escape', 'secret.md'), 'inside\n');
      fs.writeFileSync(path.join(docs, 'regular'), 'r\n');
      fs.writeFileSync(path.join(docs, 'x.md'), 'x\n');
      fs.symlinkSync(path.join('sub', 'deep'), path.join(docs, 'a'), 'dir');
      fs.symlinkSync(away, path.join(docs, 'escape'), 'dir');
      if (m === 'junction') fs.symlinkSync(path.join(docs, 'sub'), path.join(docs, 'm'), 'junction');
      if (m === 'symlink') fs.symlinkSync('sub', path.join(docs, 'm'), 'dir');
      if (m === 'dir') fs.mkdirSync(path.join(docs, 'm'));
      return root;
   };
   const refused: [string, string][] = [
      ['junction', 'm\\..\\x.md'],
      ['symlink', 'm\\..\\x.md'],
      ['dir', 'm\\..\\x.md'],
      ['missing', 'm\\..\\x.md'],
      ['dir', 'regular\\..\\x.md'],
      ['dir', 'a\\b\\..\\..\\escape\\secret.md'],
      ['dir', 'a\\.\\..\\escape\\secret.md'],
      ['dir', 'regular\\child\\..\\..\\escape\\x'],
      ['dir', `${'t'.repeat(300)}\\..\\escape\\x`],
      ['dir', '..\\docs\\a\\..\\x.md'],
   ];
   for (const [m, text] of refused) {
      const root = tree(m);
      const l = path.join(root, 'docs', 'l');
      linkText(text, l);
      const { results, calls } = recordInChild(
         root,
         [l, path.join(l, 'new.md')].flatMap((candidate) =>
            ['within', 'write', 'exclusive', 'read', 'locate'].map((op) => ({ op, args: [root, candidate] })),
         ),
      );
      assert.deepEqual(
         results,
         [
            false,
            UNRESOLVABLE,
            EXISTS,
            READ_UNVERIFIABLE,
            null,
            false,
            UNRESOLVABLE,
            UNRESOLVABLE,
            READ_UNVERIFIABLE,
            null,
         ],
         `${text} (${m}): refused when the text is read`,
      );
      for (const c of calls) {
         if (c.root) continue;
         const below = c.path.slice(path.join(root, 'docs').length + 1);
         assert.ok(
            !isUnder(c.path, path.join(root, 'docs')) || below === '' || below === 'l' || below.startsWith('l\\'),
            `${text}: a call after the text was read: ${c.fn}(${c.path})`,
         );
      }
      assert.ok(!fs.existsSync(path.join(root, 'docs', 'sub', 'escape', 'new.md')));
   }
   for (const text of ['..\\x.md', '.\\..\\x.md', '..\\.\\x.md']) {
      const root = tree('dir');
      const l = path.join(root, 'docs', 'sub', 'up');
      linkText(text, l);
      assert.equal(locate(root, l), path.join(root, 'docs', 'x.md'), `${text}: a leading run climbs`);
      assert.equal(writeFileGuarded(root, l, null, 'w').ok, true);
      assert.equal(fs.readFileSync(path.join(root, 'docs', 'x.md'), 'utf8'), 'w');
   }
});

test('containment walk: a link retargeted between two calls cannot reach outside', () => {
   for (const retarget of ['out and back', 'dangling out']) {
      const { root, away } = besideRepo();
      const alias = path.join(root, 'docs', 'alias');
      fs.symlinkSync('sub', alias, 'dir');
      const target = path.join(alias, 'existing.md');
      const second =
         retarget === 'out and back'
            ? ['..', '..', 'elsewhere', '..', 'repo', 'docs', 'sub'].join(path.sep)
            : ['..', '..', 'elsewhere', 'gone'].join(path.sep);
      const { results, calls } = recordInChild(root, [
         { op: 'within', args: [root, target] },
         { op: 'write', args: [root, target, 'first\n'] },
         { op: 'relink', args: [alias, second] },
         { op: 'within', args: [root, target] },
         { op: 'write', args: [root, target, 'second\n'] },
         { op: 'read', args: [root, target] },
         { op: 'locate', args: [root, target] },
      ]);
      assert.deepEqual(results.slice(0, 2), [true, { ok: true }], `${retarget}: judged inside and written through`);
      const refused = retarget === 'out and back' ? [OUT_AND_BACK, READ_OUT_AND_BACK] : [OUTSIDE, READ_OUTSIDE];
      assert.deepEqual(results.slice(3), [false, ...refused, null], `${retarget}: then refused`);
      assert.equal(fs.readFileSync(path.join(root, 'docs', 'sub', 'existing.md'), 'utf8'), 'first\n');
      assertContained(
         calls.filter((c) => c.op >= 3),
         root,
         away,
         `${retarget}: the second round`,
      );
   }
});

test('containment walk: the walk owns the trailing separator', () => {
   const root = repo();
   const away = outside();
   fs.writeFileSync(path.join(root, 'file'), 'x\n');
   fs.symlinkSync(path.join(away, 'none.md'), path.join(root, 'dl'));
   assert.equal(resolvedWithinRoot(root, spelled(root, `file${path.sep}`)), true, 'file/: inside');
   assert.equal(locate(root, spelled(root, `file${path.sep}`)), path.join(root, 'file'), 'file/: its location');
   assert.equal(writeFileGuarded(root, spelled(root, `file${path.sep}`), null, 'y').ok, true);
   assert.equal(fs.readFileSync(path.join(root, 'file'), 'utf8'), 'y', 'file/: the plain write writes the file');
   assert.equal(resolvedWithinRoot(root, spelled(root, `dl${path.sep}`)), false, 'dl/: the escape');
   assert.deepEqual(writeFileGuarded(root, spelled(root, `dl${path.sep}`), null, 'y'), OUTSIDE);
   assert.equal(locate(root, spelled(root, `new${path.sep}`)), path.join(root, 'new'), 'new/: not yet created');
   for (const rel of [`file${path.sep}`, `dl${path.sep}`]) {
      assert.deepEqual(writeFileGuarded(root, spelled(root, rel), null, 'z', { exclusive: true }), EXISTS, rel);
   }
   assert.deepEqual(listing(away), [], 'nothing outside');
});

test('containment walk: Windows classifies by the directory listing', { skip: WINDOWS_ONLY }, (t) => {
   const root = repo();
   fs.mkdirSync(path.join(root, 'sub'));
   fs.mkdirSync(path.join(root, 'longdirectoryname'));
   fs.writeFileSync(path.join(root, 'longdirectoryname', 'a.md'), 'a\n');
   fs.writeFileSync(path.join(root, 'sub', 'a.md'), 'a\n');
   fs.symlinkSync(path.join(root, 'sub'), path.join(root, 'j'), 'junction');
   fs.symlinkSync('sub', path.join(root, 's'), 'dir');
   const { results, calls } = recordInChild(root, [
      { op: 'locate', args: [root, path.join(root, 'j', 'a.md')] },
      { op: 'locate', args: [root, path.join(root, 's', 'a.md')] },
   ]);
   assert.deepEqual(results, [path.join(root, 'sub', 'a.md'), path.join(root, 'sub', 'a.md')]);
   for (const c of calls) {
      assert.ok(!(c.fn === 'lstatSync' && /[\\/](j|s)$/.test(c.path)), `lstatSync names a link-typed entry: ${c.path}`);
   }
   assert.ok(
      calls.some((c) => c.fn === 'readlinkSync' && c.path === path.join(root, 'j')),
      'the junction is read',
   );
   // An 8.3 spelling of a directory below the root is an alias the listing does not hold.
   // The command reaches cmd as written: quoted for it by the runtime, it echoes a quote.
   const short = spawnSync(
      'cmd',
      ['/d', '/s', '/c', `"for %I in ("${path.join(root, 'longdirectoryname')}") do @echo %~sI"`],
      {
         encoding: 'utf8',
         windowsVerbatimArguments: true,
      },
   ).stdout.trim();
   const shortName = path.basename(short);
   // An answer with no short form (the long name, or nothing) means this volume makes none.
   if (!shortName.includes('~')) {
      t.diagnostic('the short-name row did not run: this volume makes no short names');
   } else {
      assert.equal(locate(root, path.join(root, shortName, 'a.md')), null, 'an 8.3 alias is unsettled');
      assert.equal(resolvedWithinRoot(root, path.join(root, shortName, 'a.md')), false);
   }
   // A directory the run can traverse but not list.
   const closed = path.join(root, 'closed');
   fs.mkdirSync(closed);
   fs.writeFileSync(path.join(closed, 'x.md'), 'x\n');
   const deny = spawnSync('icacls', [closed, '/deny', '*S-1-1-0:(RD)'], { encoding: 'utf8' });
   try {
      if (deny.status !== 0) {
         t.skip(`icacls refused the deny entry: ${deny.stderr}`);
         return;
      }
      if (listsAnyway(closed)) {
         t.diagnostic(`the unlistable-directory row did not run: ${DENY_IGNORED}`);
         return;
      }
      assert.equal(resolvedWithinRoot(root, path.join(closed, 'x.md')), false, 'an unlistable directory');
      assert.deepEqual(writeFileGuarded(root, path.join(closed, 'x.md'), null, 'y'), UNRESOLVABLE);
   } finally {
      spawnSync('icacls', [closed, '/remove:d', '*S-1-1-0']);
   }
});

test('containment walk: Windows refuses a reserved device name by text', { skip: WINDOWS_ONLY }, () => {
   const names = [
      'NUL',
      'nul.txt',
      'Con',
      'AUX .md',
      'prn.',
      'COM1',
      'com9.log',
      'COM\u00b3',
      'LPT\u00b9',
      'CONIN$',
      'conout$',
      'NUL:x',
      'CON\u0131N$',
   ];
   const root = repo();
   const docs = path.join(root, 'docs');
   fs.mkdirSync(docs);
   fs.writeFileSync(path.join(docs, 'regular'), 'r\n');
   const candidates: string[] = [];
   for (const [i, name] of names.entries()) {
      linkText(name, path.join(docs, `dev${i}`));
      candidates.push(path.join(docs, `dev${i}`), path.join(docs, name), path.join(docs, 'new', name));
   }
   linkText('regular\\NUL', path.join(docs, 'devr'));
   linkText(path.join(docs, 'NUL'), path.join(docs, 'deva'));
   candidates.push(
      path.join(docs, 'regular', 'NUL'),
      path.join(docs, 'regular', 'con.txt'),
      path.join(docs, 'devr'),
      path.join(docs, 'deva'),
      `${root.slice(0, 1).toUpperCase()}:NUL`,
      `${root.slice(0, 1).toLowerCase()}:con.txt`,
   );
   const { results, calls } = recordInChild(
      root,
      candidates.flatMap((candidate) =>
         ['within', 'write', 'read', 'locate'].map((op) => ({ op, args: [root, candidate] })),
      ),
   );
   for (const [i, candidate] of candidates.entries()) {
      assert.deepEqual(
         results.slice(i * 4, i * 4 + 4),
         [false, UNRESOLVABLE, READ_UNVERIFIABLE, null],
         `${candidate}: refused by text`,
      );
   }
   const reserved = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;
   for (const c of calls) {
      if (c.root) continue;
      const below = c.path
         .slice(root.length)
         .split(/[\\/]/)
         .filter((n) => n !== '');
      for (const n of below) {
         const base = n.split(/[.:]/)[0].replace(/ +$/, '').toUpperCase();
         assert.ok(!reserved.test(base), `${c.fn} names a reserved device name: ${c.path}`);
      }
   }
   // The device root on its own is the escape by its prefix, before any normalization.
   assert.equal(resolvedWithinRoot(root, '\\\\.\\NUL'), false);
   assert.deepEqual(writeFileGuarded(root, '\\\\.\\NUL', null, 'x'), OUTSIDE);
   assert.deepEqual(verifiedTargetRead(root, '\\\\.\\NUL', null), READ_OUTSIDE);
   assert.equal(locate(root, '\\\\.\\NUL'), null);
   // A link stored as the device leaves the root for it: the escape.
   const device = path.join(docs, 'device');
   linkText('\\\\.\\NUL', device);
   assert.equal(resolvedWithinRoot(root, device), false, 'a link stored as a device');
   assert.deepEqual(writeFileGuarded(root, device, null, 'x'), OUTSIDE, 'a link stored as a device: the write');
   assert.deepEqual(verifiedTargetRead(root, device, null), READ_OUTSIDE, 'a link stored as a device: the read');
   assert.equal(locate(root, device), null, 'a link stored as a device: the location form');
   // Names the rule does not reserve are ordinary not-yet-created targets.
   for (const name of ['COM10', 'CONSOLE', 'nul_', '.nul', 'LPT']) {
      assert.equal(resolvedWithinRoot(root, path.join(docs, name)), true, name);
      assert.equal(writeFileGuarded(root, path.join(docs, name), null, name).ok, true, name);
      assert.equal(fs.readFileSync(path.join(docs, name), 'utf8'), name);
   }
});

test('containment walk: the metadata exception reads only the walk', () => {
   const root = repo();
   const away = outside();
   fs.mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true });
   fs.mkdirSync(path.join(root, 'sub', '.leji'));
   fs.writeFileSync(path.join(root, 'sub', '.leji', '.gitignore'), 'inner\n');
   fs.writeFileSync(path.join(away, '.gitignore'), 'outside\n');
   fs.symlinkSync(['sub', 'deep'].join(path.sep), path.join(root, 'alias'), 'dir');
   fs.symlinkSync(away, path.join(root, '.leji'), 'dir');
   const candidate = [root, 'alias', '..', '.leji', '.gitignore'].join(path.sep);
   const { results, calls } = recordInChild(root, [
      { op: 'write', args: [root, candidate, 'written\n'] },
      { op: 'read', args: [root, candidate] },
   ]);
   if (WINDOWS) {
      assert.deepEqual(results, [OUTSIDE, READ_OUTSIDE], 'normalized to the root .leji, linked out: the escape');
   } else {
      const inner = path.join(root, 'sub', '.leji', '.gitignore');
      assert.deepEqual(
         results,
         [{ ok: true }, { status: 'regular', reason: null, real: inner }],
         'judged where it leads',
      );
      assert.equal(fs.readFileSync(inner, 'utf8'), 'written\n', 'the write lands at the walk location');
      // The role rule asks which entry the root's .leji is, and follows no link to do it.
      const named = calls.filter((c) => c.path === path.join(root, '.leji')).map((c) => c.fn);
      assert.deepEqual([...new Set(named)], ['lstatSync'], 'only the role rule names the root .leji');
   }
   for (const c of calls) {
      assert.equal(c.meta, false, `a call from the metadata exception: ${c.fn}(${c.path})`);
      assert.ok(
         !isUnder(c.path, path.join(root, '.leji')) || c.path === path.join(root, '.leji'),
         `${c.fn}(${c.path})`,
      );
   }
   assertContained(calls, root, away, 'the metadata exception');
   assert.equal(fs.readFileSync(path.join(away, '.gitignore'), 'utf8'), 'outside\n');

   // The helper's own cases, through the plain write and the verified read.
   const helper = (plant: (root: string) => void, rel: string): { write: TargetVerdict; read: unknown } => {
      const r = repo();
      plant(r);
      const t = r + path.sep + rel;
      const read = verifiedTargetRead(r, t, null);
      return {
         write: writeFileGuarded(r, t, null, 'w\n'),
         read: { status: read.status, reason: read.status === 'refused' ? read.reason : null },
      };
   };
   const own = LEJI_IGNORE_REL.split('/').join(path.sep);
   const role = { ok: false, role: '.gitignore' };
   const absentEntry = helper((r) => fs.mkdirSync(path.join(r, '.leji')), own);
   assert.deepEqual(absentEntry.write, { ok: true, metadataFile: true }, 'a plain .leji, the entry absent');
   assert.deepEqual(absentEntry.read, { status: 'absent', reason: null });
   const regular = helper((r) => {
      fs.mkdirSync(path.join(r, '.leji'));
      fs.writeFileSync(path.join(r, '.leji', '.gitignore'), 'g\n');
   }, own);
   assert.deepEqual(regular.write, { ok: true, metadataFile: true }, 'a plain .leji, the entry a regular file');
   assert.deepEqual(regular.read, { status: 'regular', reason: null });
   assert.deepEqual(helper(() => {}, own).write, role, '.leji absent');
   const linkedDir = helper((r) => {
      fs.mkdirSync(path.join(r, 'realdir'));
      fs.symlinkSync('realdir', path.join(r, '.leji'), 'dir');
   }, own);
   assert.deepEqual(linkedDir.write, role, '.leji linked to a contained directory');
   const linkedEntry = helper((r) => {
      fs.mkdirSync(path.join(r, '.leji'));
      fs.writeFileSync(path.join(r, 'plain.txt'), 'p\n');
      fs.symlinkSync(path.join('..', 'plain.txt'), path.join(r, '.leji', '.gitignore'));
   }, own);
   assert.deepEqual(linkedEntry.write, role, '.gitignore linked to a contained file');
   assert.deepEqual(linkedEntry.read, { status: 'refused', reason: 'other-role' });
   // A case-insensitive volume, where `.LEJI` opens the `.leji` the filesystem holds.
   if (fs.existsSync(path.join(root, 'SUB'))) {
      const variant = helper((r) => fs.mkdirSync(path.join(r, '.leji')), ['.LEJI', '.gitignore'].join(path.sep));
      assert.deepEqual(variant.write, role, '.LEJI/.gitignore: refused by the role rule');
   }
   if (!WINDOWS) {
      const climbed = helper((r) => {
         fs.mkdirSync(path.join(r, 'x'));
         fs.mkdirSync(path.join(r, '.leji'));
      }, ['x', '..', '.leji', '.gitignore'].join(path.sep));
      assert.deepEqual(climbed.write, role, 'x/../.leji/.gitignore: refused by the role rule');
   }
});

// The probe rows the Windows root split was measured on against CPython's
// `ntpath.splitroot`; the split is text only, so the table runs on every host.
test('the Windows root split agrees with ntpath.splitroot on the probe rows', () => {
   const rows: [string, [string, string, string]][] = [
      ['C:NUL', ['C:', '', 'NUL']],
      ['c:con.txt', ['c:', '', 'con.txt']],
      ['C:docs\\NUL', ['C:', '', 'docs\\NUL']],
      ['C:\\NUL', ['C:', '\\', 'NUL']],
      ['C:\\repo\\docs\\nul.txt', ['C:', '\\', 'repo\\docs\\nul.txt']],
      ['docs\\NUL', ['', '', 'docs\\NUL']],
      ['NUL', ['', '', 'NUL']],
      ['\\NUL', ['', '\\', 'NUL']],
      ['\\\\server\\share\\NUL', ['\\\\server\\share', '\\', 'NUL']],
      ['\\\\server\\NUL\\x', ['\\\\server\\NUL', '\\', 'x']],
      ['//server/share/aux.md', ['//server/share', '/', 'aux.md']],
      ['\\\\?\\C:\\repo\\NUL', ['\\\\?\\C:', '\\', 'repo\\NUL']],
      ['\\\\?\\UNC\\server\\share\\NUL', ['\\\\?\\UNC\\server\\share', '\\', 'NUL']],
      ['\\\\.\\NUL', ['\\\\.\\NUL', '', '']],
      ['\\??\\C:\\repo\\NUL', ['', '\\', '??\\C:\\repo\\NUL']],
      ['C:', ['C:', '', '']],
      ['C:\\', ['C:', '\\', '']],
      ['\\\\server', ['\\\\server', '', '']],
      ['\\\\server\\share', ['\\\\server\\share', '', '']],
      ['docs\\C:NUL', ['', '', 'docs\\C:NUL']],
   ];
   for (const [text, want] of rows) assert.deepEqual(splitRootWin(text), want, text);
});

// A relative path is read from the working directory the kernel holds, which has no
// link in it, so a leading run of `.` and `..` climbs exactly as its spelling says. A
// `..` after a name is still read past that name, as the walk reads every other one.
test('a relative root or candidate that climbs from the working directory is read as the kernel reads it', () => {
   const cwd = process.cwd();
   try {
      // The working directory entered through a symlinked ancestor reads as its resolution.
      const outer = repo();
      fs.mkdirSync(path.join(outer, 'real', 'inner'), { recursive: true });
      fs.symlinkSync('real', path.join(outer, 'alias'), 'dir');
      process.chdir(path.join(outer, 'alias', 'inner'));
      assert.equal(process.cwd(), fs.realpathSync.native(process.cwd()), 'the working directory holds no link');
      assert.equal(process.cwd(), path.join(outer, 'real', 'inner'));

      // From a sibling directory, a root spelled `../repo` and a candidate joined under it.
      const parent = repo();
      const root = path.join(parent, 'repo');
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs', 'a.md'), 'a\n');
      fs.mkdirSync(path.join(parent, 'sibling'));
      process.chdir(path.join(parent, 'sibling'));
      const rel = path.join('..', 'repo');
      assert.equal(resolvedWithinRoot(rel, path.join(rel, 'docs', 'a.md')), true, '../repo/docs/a.md: inside');
      assert.equal(locate(rel, path.join(rel, 'docs', 'a.md')), path.join(root, 'docs', 'a.md'));
      const written = writeFileGuarded(guardRoot(rel), path.join(rel, 'docs', 'b.md'), null, 'b\n');
      assert.deepEqual(written, { ok: true }, '../repo/docs/b.md: the guarded write is allowed');
      assert.equal(fs.readFileSync(path.join(root, 'docs', 'b.md'), 'utf8'), 'b\n', 'and lands under the root');
      const read = verifiedTargetRead(guardRoot(rel), path.join(rel, 'docs', 'b.md'), null);
      assert.equal(read.status === 'regular' && read.bytes.toString('utf8'), 'b\n', 'and the verified read reads it');

      // A root argument `x/../repo`, `x` a link elsewhere: the root is the cleaned
      // spelling the root's own resolution starts from, and nothing under the link's
      // target is looked at.
      const elsewhere = outside();
      fs.mkdirSync(path.join(elsewhere, 'repo', 'docs'), { recursive: true });
      fs.writeFileSync(path.join(elsewhere, 'repo', 'docs', 'a.md'), 'elsewhere\n');
      fs.mkdirSync(path.join(elsewhere, 'down'));
      fs.symlinkSync(path.join(elsewhere, 'down'), path.join(parent, 'x'), 'dir');
      const climbing = ['x', '..', 'repo'].join(path.sep);
      const joined = path.join(climbing, 'docs', 'a.md');
      const raw = [climbing, 'docs', 'a.md'].join(path.sep); // uncleaned: enters by no held spelling on POSIX
      const { results, calls } = recordInChild(
         root,
         [
            { op: 'within', args: [climbing, joined] },
            { op: 'locate', args: [climbing, joined] },
            { op: 'within', args: [climbing, raw] },
         ],
         { cwd: parent },
      );
      assert.deepEqual(
         results,
         [true, path.join(root, 'docs', 'a.md'), WINDOWS],
         'x/../repo: inside at the resolved root; raw, not held',
      );
      assertContained(calls, root, elsewhere, 'x/../repo');

      // A `..` after a name of the candidate is read past that name: after a regular
      // file, the walk cannot settle.
      process.chdir(root);
      const afterFile = ['docs', 'a.md', '..', 'b.md'].join(path.sep);
      assert.equal(resolvedWithinRoot(root, afterFile), WINDOWS, 'docs/a.md/../b.md');
      if (!WINDOWS) {
         assert.deepEqual(writeFileGuarded(root, afterFile, null, 'x'), UNRESOLVABLE, 'docs/a.md/../b.md: unsettled');
         assert.equal(fs.readFileSync(path.join(root, 'docs', 'b.md'), 'utf8'), 'b\n', 'b.md is unchanged');
      }
   } finally {
      process.chdir(cwd);
   }
});

// An entry that acts on a location spells each component as its directory holds it, so
// it lists every directory below the root it passes through. Under one the run can
// traverse but not list, that spelling cannot be known: the location entries refuse,
// while the within-root primitive, which lists nothing, still answers inside.
test(
   'a location entry under a directory the run can traverse but not list is refused',
   { skip: POSIX_ONLY || AS_ROOT },
   (t) => {
      const root = repo();
      const closed = path.join(root, 'closed');
      const target = path.join(closed, 'x.md');
      fs.mkdirSync(closed);
      fs.writeFileSync(target, 'x\n');
      fs.chmodSync(closed, 0o311);
      try {
         let lists = true;
         try {
            fs.readdirSync(closed);
         } catch {
            lists = false;
         }
         if (lists) {
            t.skip('this platform lists a directory without its read bit');
            return;
         }
         assert.equal(resolvedWithinRoot(root, target), true, 'the within-root primitive');
         assert.equal(locate(root, target), null, 'the location form');
         assert.deepEqual(writeFileGuarded(root, target, null, 'y'), UNRESOLVABLE, 'the plain write');
         assert.deepEqual(verifiedTargetRead(root, target, null), READ_UNVERIFIABLE, 'the verified read');
      } finally {
         fs.chmodSync(closed, 0o700);
      }
      assert.equal(fs.readFileSync(target, 'utf8'), 'x\n', 'nothing was written');
   },
);

// --- confirming a name through the open directory -----------------------------------
//
// On Linux the location form confirms an existing name by opening its directory and
// asking that open directory, through its descriptor, whether it holds the name and
// whether it holds the name with its letters' case swapped. A name held as given costs
// no listing; any other answer reads the listing, as on every other platform. These
// tests share one prefix so a platform's run can select them by name.

const LINUX_ONLY = process.platform === 'linux' ? false : 'Linux only';
const NOT_LINUX = process.platform === 'linux' || WINDOWS ? 'POSIX other than Linux' : false;

/** What one operation asked through descriptors, opened, closed and listed. */
function confirmations(
   calls: Recorded[],
   op: number,
): { questions: string[]; opens: string[]; closes: string[]; listings: string[] } {
   const mine = calls.filter((c) => c.op === op && !c.root);
   const named = (keep: (c: Recorded) => boolean): string[] => mine.filter(keep).map((c) => c.path);
   return {
      questions: named((c) => c.fd),
      opens: named((c) => c.fn === 'openSync'),
      closes: named((c) => c.fn === 'closeSync'),
      listings: named((c) => c.fn === 'readdirSync' || c.fn === 'opendirSync'),
   };
}

/** A root holding `rel`, its directories made. */
function holding(...rels: string[][]): string {
   const root = repo();
   for (const rel of rels) {
      fs.mkdirSync(path.join(root, ...rel.slice(0, -1)), { recursive: true });
      fs.writeFileSync(path.join(root, ...rel), 'x\n');
   }
   return root;
}

const opening = (dir: string): string => dir + path.sep + '.';

test('confirming a name: the name table, and the characters it rests on', () => {
   const rows: [string, string | null][] = [
      ['Note.md', 'nOTE.MD'],
      ['.leji', '.LEJI'],
      ['README', 'readme'],
      ['2026-12-15', '2026-12-15'],
      ['_', '_'],
      ['.123', '.123'],
      ['Kernel.md', null],
      ['a;b', null],
      ['a`b', null],
      ['café.md', null],
      ['Key.md', null],
      ['', null],
   ];
   for (const [name, swapped] of rows) assert.equal(swappedSpelling(name), swapped, JSON.stringify(name));
   // Only `K`, `;` and the backtick are another code point's canonical decomposition, and
   // nothing outside ASCII lowercases to an ASCII character other than a letter: a
   // runtime whose Unicode tables differ fails here.
   const decomposed = new Set<string>();
   const lowersToNonLetter: string[] = [];
   for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      const nfd = c.normalize('NFD');
      if (nfd !== c && /^[\x00-\x7f]+$/.test(nfd)) decomposed.add(nfd);
      const lower = c.toLowerCase();
      if (cp > 0x7f && /^[\x00-\x7f]$/.test(lower) && !/[a-z]/.test(lower)) lowersToNonLetter.push(cp.toString(16));
   }
   assert.deepEqual([...decomposed].sort(), [';', 'K', '`']);
   assert.deepEqual(lowersToNonLetter, []);
});

test(
   'confirming a name: a name held as given is confirmed with no listing, whatever the directory size',
   { skip: LINUX_ONLY },
   () => {
      const root = repo();
      const docs = path.join(root, 'docs');
      const sub = path.join(docs, 'sub');
      fs.mkdirSync(sub, { recursive: true });
      for (let i = 0; i < 2000; i++) {
         if (i > 0) fs.writeFileSync(path.join(docs, `Page-${i}.md`), '');
         fs.writeFileSync(path.join(sub, `Note-${i}.md`), '');
      }
      const target = path.join(sub, 'Note-5.md');
      const { results, calls } = recordInChild(root, [{ op: 'locate', args: [root, target] }]);
      assert.deepEqual(results, [target]);
      const seen = confirmations(calls, 0);
      assert.deepEqual(seen.listings, [], 'no listing');
      assert.deepEqual(seen.opens, [root, docs, sub].map(opening), 'each directory on the path opened once');
      assert.deepEqual(seen.closes, seen.opens, 'and closed');
      assert.deepEqual(
         seen.questions,
         [docs, path.join(root, 'DOCS'), sub, path.join(docs, 'SUB'), target, path.join(sub, 'nOTE-5.MD')],
         'two questions in each opened directory, one name each',
      );
      assertContained(calls, root, null, 'the wide layer');
   },
);

test(
   'confirming a name: a directory moved away and back between its two questions answers from the open',
   { skip: LINUX_ONLY },
   () => {
      const root = holding(['docs', 'Note.md']);
      const docs = path.join(root, 'docs');
      const away = path.join(root, 'docs-away');
      const target = path.join(docs, 'Note.md');
      const { results, calls, fired } = recordInChild(root, [{ op: 'locate', args: [root, target] }], {
         hooks: [
            { at: 'question', dir: docs, acts: [['rename', docs, away]] },
            { at: 'question', dir: docs, n: 2, after: true, acts: [['rename', away, docs]] },
         ],
      });
      assert.deepEqual(fired, [0, 1], 'moved away at the first question and back after the second');
      assert.deepEqual(results, [target], 'the location as given');
      const seen = confirmations(calls, 0);
      assert.deepEqual(seen.questions.slice(-2), [target, path.join(docs, 'nOTE.MD')], 'both asked of the open');
      assert.deepEqual(seen.listings, [], 'no listing');
   },
);

test(
   'confirming a name: in a folding directory moved away after the open and back before the listing, the listing decides',
   { skip: LINUX_ONLY },
   () => {
      // A directory whose own name has no letter is held without a question, so the
      // name under it is asked of it.
      const root = holding(['2026', 'name.md'], ['.leji', 'dist', 'kept']);
      const year = path.join(root, '2026');
      const away = path.join(root, 'away');
      const moved = recordInChild(root, [{ op: 'locate', args: [root, path.join(year, 'NAME.md')] }], {
         fold: true,
         hooks: [
            { at: 'open', dir: year, after: true, acts: [['rename', year, away]] },
            { at: 'listing', dir: year, acts: [['rename', away, year]] },
         ],
      });
      assert.deepEqual(moved.fired, [0, 1], 'moved away after the open and back before the listing');
      assert.deepEqual(moved.results, [path.join(year, 'name.md')], 'the spelling the directory holds');
      assert.ok(confirmations(moved.calls, 0).listings.includes(year), 'read from the listing');
      // The root itself in the same history: `.LEJI/` is judged as the `.leji/` it opens.
      const parked = `${root}-away`;
      temps.push(parked);
      const target = path.join(root, '.LEJI', 'dist', 'x.html');
      const judged = recordInChild(root, [{ op: 'write', args: [root, target] }], {
         fold: true,
         hooks: [
            { at: 'open', dir: root, after: true, acts: [['rename', root, parked]] },
            { at: 'listing', dir: root, acts: [['rename', parked, root]] },
         ],
      });
      assert.deepEqual(judged.fired, [0, 1]);
      assert.deepEqual(judged.results, [{ ok: false, role: 'dist' }], 'refused as the .leji/ role it opens');
      assert.deepEqual(fs.readdirSync(path.join(root, '.leji', 'dist')), ['kept'], 'nothing was written');
   },
);

test(
   'confirming a name: another directory put at the path after the open is not consulted',
   { skip: LINUX_ONLY },
   () => {
      const root = holding(['docs', 'Note.md']);
      const docs = path.join(root, 'docs');
      const target = path.join(docs, 'Note.md');
      const { results, calls, fired } = recordInChild(root, [{ op: 'locate', args: [root, target] }], {
         hooks: [
            {
               at: 'question',
               dir: docs,
               acts: [
                  ['rename', docs, path.join(root, 'docs-away')],
                  ['mkdir', docs],
                  ['write', path.join(docs, 'nOTE.MD')],
               ],
            },
         ],
      });
      assert.deepEqual(fired, [0], 'swapped at the first question');
      assert.deepEqual(results, [target], 'the answer of the opened directory');
      assert.deepEqual(confirmations(calls, 0).listings, [], 'the directory now at the path is never listed');
   },
);

test('confirming a name: a directory removed after the open is unsettled', { skip: LINUX_ONLY }, () => {
   const root = holding(['docs', 'Note.md']);
   const docs = path.join(root, 'docs');
   const target = path.join(docs, 'Note.md');
   const { results, calls, fired } = recordInChild(root, [{ op: 'locate', args: [root, target] }], {
      hooks: [{ at: 'question', dir: docs, acts: [['rm', docs]] }],
   });
   assert.deepEqual(fired, [0], 'removed at the first question');
   assert.deepEqual(results, [null], 'unsettled');
   const seen = confirmations(calls, 0);
   assert.deepEqual(seen.questions.slice(-1), [target], 'one question, answered ENOENT');
   assert.deepEqual(seen.listings, [docs], 'then the listing, which fails');
});

test(
   'confirming a name: a directory that answers to both spellings is listed, and the alias is still refused',
   { skip: LINUX_ONLY },
   () => {
      const root = holding(['.leji', 'dist', 'kept']);
      const { results, calls } = recordInChild(
         root,
         [
            { op: 'write', args: [root, path.join(root, '.LEJI', 'dist', 'x.html')] },
            { op: 'write', args: [root, path.join(root, '.LEJI', '.gitignore')] },
         ],
         { fold: true },
      );
      assert.deepEqual(results, [
         { ok: false, role: 'dist' },
         { ok: false, role: '.gitignore' },
      ]);
      for (const op of [0, 1]) {
         assert.ok(confirmations(calls, op).listings.includes(root), `the listing was read (${op})`);
      }
      assert.deepEqual(listing(path.join(root, '.leji')), ['dist', path.join('dist', 'kept')], 'nothing was written');
   },
);

test('confirming a name: asking stops within the pass after the first unconfirmed answer', { skip: LINUX_ONLY }, () => {
   const root = holding(['a', 'b', 'c', 'd.md'], ['café', 'b', 'c.md'], ['2026', 'b', 'c.md']);
   const four = path.join(root, 'a', 'b', 'c', 'd.md');
   const accented = path.join(root, 'café', 'b', 'c.md');
   const letterless = path.join(root, '2026', 'b', 'c.md');
   const { results, calls } = recordInChild(
      root,
      [four, accented, letterless].map((t) => ({ op: 'locate', args: [root, t] })),
      { fold: true },
   );
   assert.deepEqual(results, [four, accented, letterless]);
   const [a, b, c] = [0, 1, 2].map((op) => confirmations(calls, op));
   assert.deepEqual(a.opens, [opening(root)], 'four components: one directory opened for questions');
   assert.deepEqual(a.questions, [path.join(root, 'a'), path.join(root, 'A')]);
   const ab = path.join(root, 'a', 'b');
   assert.deepEqual(a.listings, [root, path.join(root, 'a'), ab, path.join(ab, 'c')], 'and every listing read');
   const cafe = path.join(root, 'café');
   assert.deepEqual(b.opens, [opening(cafe)], 'a name outside ASCII is listed, and asking stays on');
   assert.deepEqual(b.questions, [path.join(cafe, 'b'), path.join(cafe, 'B')]);
   const year = path.join(root, '2026');
   assert.deepEqual(c.opens, [opening(root), opening(year)], 'a name with no letter costs one open');
   assert.deepEqual(c.questions, [path.join(year, 'b'), path.join(year, 'B')]);
});

test(
   'confirming a name: with every descriptor lookup answering ENOENT, the listing decides',
   { skip: LINUX_ONLY },
   () => {
      const root = holding(['docs', 'sub', 'Note.md']);
      const docs = path.join(root, 'docs');
      const target = path.join(docs, 'sub', 'Note.md');
      const { results, calls } = recordInChild(root, [{ op: 'locate', args: [root, target] }], { procAbsent: true });
      assert.deepEqual(results, [target]);
      const seen = confirmations(calls, 0);
      assert.deepEqual(seen.opens, [opening(root)], 'one open, then asking stops');
      assert.deepEqual(seen.questions, [docs], 'its first question');
      assert.deepEqual(seen.listings, [root, docs, path.join(docs, 'sub')], 'each directory on the path listed');
   },
);

test(
   'confirming a name: in a directory the run cannot list, a name is unsettled and never asked',
   { skip: LINUX_ONLY || AS_ROOT },
   () => {
      const root = holding(['closed', 'x.md'], ['closed', '2026']);
      const closed = path.join(root, 'closed');
      fs.chmodSync(closed, 0o311);
      let recorded: { results: unknown[]; calls: Recorded[] };
      try {
         recorded = recordInChild(root, [
            { op: 'locate', args: [root, path.join(closed, 'x.md')] },
            { op: 'locate', args: [root, path.join(closed, '2026')] },
         ]);
      } finally {
         fs.chmodSync(closed, 0o700);
      }
      assert.deepEqual(recorded.results, [null, null], 'a name with letters and one without: unsettled');
      for (const op of [0, 1]) {
         const seen = confirmations(recorded.calls, op);
         assert.ok(seen.opens.includes(opening(closed)), `its open was tried (${op})`);
         const inClosed = seen.questions.filter((q) => path.dirname(q) === closed);
         assert.deepEqual(inClosed, [], `nothing asked in it (${op})`);
         assert.deepEqual(seen.listings, [closed], `its listing decided (${op})`);
      }
   },
);

test(
   "confirming a name: a FIFO put at a directory's path fails the open at once, and the listing decides",
   { skip: LINUX_ONLY },
   () => {
      const root = holding(['docs', 'Note.md']);
      const docs = path.join(root, 'docs');
      const target = path.join(docs, 'Note.md');
      const replaced: Hook = { at: 'open', dir: docs, acts: [['rm', docs]] };
      replaced.acts.push(['fifo', docs]);
      const { results, calls, fired } = recordInChild(root, [{ op: 'locate', args: [root, target] }], {
         hooks: [replaced],
      });
      assert.deepEqual(fired, [0], 'a FIFO stood at the path when the directory was opened');
      assert.ok(fs.lstatSync(docs).isFIFO());
      const seen = confirmations(calls, 0);
      assert.deepEqual(seen.opens, [opening(root), opening(docs)], 'its open was tried');
      assert.deepEqual(seen.closes, [opening(root)], 'and never held');
      assert.deepEqual(seen.questions, [docs, path.join(root, 'DOCS')], 'nothing was asked through it');
      assert.deepEqual(seen.listings, [docs], 'the listing decides');
      assert.deepEqual(results, [null], 'the listing fails: unsettled');
   },
);

test(
   'confirming a name: elsewhere than Linux the location form opens nothing and lists each directory, call for call',
   { skip: NOT_LINUX },
   () => {
      const root = holding(['docs', 'sub', 'Note.md']);
      const docs = path.join(root, 'docs');
      const sub = path.join(docs, 'sub');
      const target = path.join(sub, 'Note.md');
      const { results, calls } = recordInChild(root, [{ op: 'locate', args: [root, target] }]);
      assert.deepEqual(results, [target]);
      assert.deepEqual(
         calls.filter((c) => !c.root).map((c) => `${c.fn} ${c.path}`),
         [
            ...[root, docs, sub, target].map((p) => `lstatSync ${p}`),
            ...[root, docs, sub].map((p) => `readdirSync ${p}`),
         ],
      );
   },
);

// --- spelling a name its directory does not hold exactly ------------------------------
//
// A name whose directory holds only an entry equal to it ignoring letter case is spelled
// as the one entry the walk reached, and is unsettled when that cannot be told. The
// listing and the lookups are stood in for: each row says what the directory lists and
// which file behind it each name reads as, so no row depends on how the disk reads names.

/** What a name reads as: a file made for the row, or a lookup that fails with a code. */
type Behind = 'file' | 'second' | 'another' | 'dir' | 'otherdir' | 'link' | { fails: string };

/** Run `act` with `dir` listing the names of `held`, and each lookup of a name there
 * reading what `held` puts behind it; `asked` reads the `walked` ones in turn, the last
 * one from then on. Names are listed and matched by their bytes, and U+00FF in a name of
 * `held` stands for the byte 0xff, which is not UTF-8. Hands back what `act` gave and the
 * names looked up. */
function standingIn<T>(
   dir: string,
   behind: string,
   asked: string,
   walked: Behind[],
   held: Record<string, Behind>,
   act: () => T,
   numbers: (name: string) => { dev?: bigint; ino?: bigint } = () => ({}),
): { result: T; lookups: string[] } {
   const builtin = process.getBuiltinModule('node:fs');
   const { lstatSync, readdirSync } = builtin;
   const lookups: string[] = [];
   const stored = (name: string): Buffer =>
      Buffer.concat(name.split(/(\u00ff)/).map((part) => (part === '\u00ff' ? Buffer.of(0xff) : Buffer.from(part))));
   let turn = 0;
   const lstat = (p: fs.PathLike, options?: fs.StatSyncOptions): unknown => {
      const here = Buffer.isBuffer(p) ? p : Buffer.from(String(p));
      const name = [asked, ...Object.keys(held)].find((n) => bytesUnder(dir, stored(n)).equals(here));
      if (name === undefined) return lstatSync(p, options);
      const at = name === asked ? walked[Math.min(turn++, walked.length - 1)]! : held[name]!;
      lookups.push(name);
      if (typeof at === 'object') {
         if (at.fails === 'ENOENT' && options?.throwIfNoEntry === false) return undefined;
         throw Object.assign(new Error(`${at.fails}: injected`), { code: at.fails });
      }
      const st = lstatSync(path.join(behind, at), options)!;
      const given = Object.entries(numbers(name)).map(([k, n]) => [k, options?.bigint === true ? n : Number(n)]);
      return Object.assign(st, Object.fromEntries(given));
   };
   const list = (p: fs.PathLike, ...rest: unknown[]): unknown => {
      if (p !== dir) return (readdirSync as (...args: unknown[]) => unknown)(p, ...rest);
      const names = Object.keys(held);
      if ((rest[0] as { encoding?: string } | undefined)?.encoding !== 'buffer')
         return names.map((n) => String(stored(n)));
      return names.map(stored);
   };
   Object.assign(builtin, { lstatSync: lstat, readdirSync: list });
   syncBuiltinESMExports();
   try {
      return { result: act(), lookups };
   } finally {
      Object.assign(builtin, { lstatSync, readdirSync });
      syncBuiltinESMExports();
   }
}

/** A root holding an empty directory `box`, and beside the root what names can read as:
 * two files, a second name of the first, two directories and a link. */
function boxed(): { root: string; box: string; behind: string } {
   const root = repo();
   const behind = outside();
   for (const d of [path.join(root, 'box'), path.join(behind, 'dir'), path.join(behind, 'otherdir')]) fs.mkdirSync(d);
   for (const f of ['file', 'another']) fs.writeFileSync(path.join(behind, f), f);
   fs.linkSync(path.join(behind, 'file'), path.join(behind, 'second'));
   fs.symlinkSync('dir', path.join(behind, 'link'));
   return { root, box: path.join(root, 'box'), behind };
}

test(
   'spelling a name: the one entry the walk reached is taken, and anything else is unsettled',
   { skip: POSIX_ONLY },
   () => {
      const { root, box, behind } = boxed();
      const gone: Behind = { fails: 'ENOENT' };
      const broken: Behind = { fails: 'EIO' };
      const rows: [string, Behind[], Record<string, Behind>, string | null][] = [
         ['the one entry, its file held elsewhere under a second name too', ['file'], { name: 'file' }, 'name'],
         ['the entry reached, listed after another equal one', ['file'], { Name: 'another', name: 'file' }, 'name'],
         ['the entry reached, a directory beside a link', ['dir'], { Name: 'link', name: 'dir' }, 'name'],
         ['an entry gone since the listing', ['file'], { left: gone, name: 'file' }, 'name'],
         ['a link', ['dir'], { name: 'link' }, null],
         ['another directory', ['dir'], { name: 'otherdir' }, null],
         ['another directory, the one reached under other letters', ['dir'], { name: 'otherdir', other: 'dir' }, null],
         ['a link, the directory reached under other letters', ['dir'], { name: 'link', other: 'dir' }, null],
         ['two names of one file', ['file'], { name: 'file', other: 'second' }, null],
         ['a second name of the file that is not valid UTF-8', ['file'], { name: 'file', '\u00ff': 'second' }, null],
         ['two equal names of one file', ['file'], { Name: 'file', name: 'second' }, null],
         ['two entries that read as one directory', ['dir'], { name: 'dir', other: 'dir' }, null],
         ['an entry whose lookup fails', ['file'], { name: 'file', other: broken }, null],
         ['the name itself failing after the walk', ['file', broken], { name: 'file' }, null],
         ['the name itself gone after the walk', ['file', gone], { name: 'file' }, null],
         ['a link put at the name after the walk', ['dir', 'link'], { name: 'link' }, null],
      ];
      const target = path.join(box, 'NAME');
      for (const [what, walked, held, want] of rows) {
         const during = <T>(act: () => T): T => standingIn(box, behind, 'NAME', walked, held, act).result;
         assert.equal(
            during(() => locate(root, target)),
            want === null ? null : path.join(box, want),
            what,
         );
         if (want !== null) continue;
         assert.deepEqual(
            during(() => writeFileGuarded(root, target, null, 'x')),
            UNRESOLVABLE,
            `${what}: the write`,
         );
         assert.deepEqual(
            during(() => verifiedTargetRead(root, target, null)),
            READ_UNVERIFIABLE,
            `${what}: the read`,
         );
      }
      assert.deepEqual(listing(box), [], 'nothing was written');

      // A name held exactly, or with no entry equal to it, is taken with no lookup more.
      for (const held of [{ name: broken, NAME: 'file' }, { other: broken }] as Record<string, Behind>[]) {
         const { result, lookups } = standingIn(box, behind, 'NAME', ['file'], held, () => locate(root, target));
         assert.deepEqual([result, lookups], [target, ['NAME']], `as given: ${Object.keys(held).join(' ')}`);
      }
   },
);

test(
   'spelling a name: an entry that is not valid UTF-8 is never taken for the name it reads as',
   { skip: POSIX_ONLY },
   () => {
      // Shown as text, the byte 0xff and U+FFFD look the same. `asked` is the name as held
      // in a string, where that byte is U+DCFF.
      const { root, box, behind } = boxed();
      const [text, bytes] = ['NAME\uFFFD', 'NAME\udcff'];
      const rows: [string, string, Behind, Record<string, Behind>, string | null][] = [
         ['two names of one file', text, 'file', { 'name\uFFFD': 'file', 'NAME\u00ff': 'second' }, null],
         [
            'two names of one file, listed the other way',
            text,
            'file',
            { 'NAME\u00ff': 'second', 'name\uFFFD': 'file' },
            null,
         ],
         ['the entry reached, beside a link', text, 'dir', { 'NAME\u00ff': 'link', 'name\uFFFD': 'dir' }, 'name\uFFFD'],
         [
            'the file reached only at the other bytes',
            text,
            'file',
            { 'name\uFFFD': 'another', 'NAME\u00ff': 'file' },
            null,
         ],
         ['held exactly', text, 'file', { 'NAME\u00ff': 'second', 'NAME\uFFFD': 'file' }, text],
         ['asked by its bytes', bytes, 'dir', { 'NAME\uFFFD': 'link', 'name\u00ff': 'dir' }, 'name\udcff'],
      ];
      for (const [what, asked, at, held, want] of rows) {
         const target = path.join(box, asked);
         const key = asked === bytes ? 'NAME\u00ff' : asked;
         const during = <T>(act: () => T): T => standingIn(box, behind, key, [at], held, act).result;
         assert.equal(
            during(() => locate(root, target)),
            want === null ? null : path.join(box, want),
            what,
         );
         if (want !== null) continue;
         assert.deepEqual(
            during(() => writeFileGuarded(root, target, null, 'x')),
            UNRESOLVABLE,
            `${what}: the write`,
         );
      }
      assert.deepEqual(listing(box), [], 'nothing was written');
   },
);

test(
   'spelling a name: an entry is told apart by its device, and by a file number past 2^53',
   { skip: POSIX_ONLY },
   () => {
      const { root, box, behind } = boxed();
      const target = path.join(box, 'NAME');
      const held: Record<string, Behind> = { name: 'file', other: 'another' };
      const ino = 2n ** 53n;
      for (const other of [
         { dev: 1n, ino: ino + 1n },
         { dev: 2n, ino },
      ]) {
         const numbers = (name: string) => (name === 'other' ? other : { dev: 1n, ino });
         const { result } = standingIn(box, behind, 'NAME', ['file'], held, () => locate(root, target), numbers);
         assert.equal(result, path.join(box, 'name'), `beside device ${other.dev}, number ${other.ino}`);
      }
   },
);

test(
   'spelling a name: a second name of the file, stored in bytes that are not UTF-8, is counted',
   { skip: POSIX_ONLY },
   (t) => {
      // The entries are the disk's own; only the other letter case of the first name is stood
      // in for, so the disk need not ignore letter case.
      for (const [name, other, second] of [
         ['name', 'NAME', Buffer.of(0xff)],
         ['name\uFFFD', 'NAME\uFFFD', Buffer.concat([Buffer.from('NAME'), Buffer.of(0xff)])],
      ] as [string, string, Buffer][]) {
         const root = repo();
         const [stored, alias] = [path.join(root, name), path.join(root, other)];
         fs.writeFileSync(stored, 'held\n');
         try {
            fs.linkSync(stored, bytesUnder(root, second));
         } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EILSEQ') throw e;
            t.skip('the platform refuses a name that is not valid UTF-8 (EILSEQ)');
            return;
         }
         const builtin = process.getBuiltinModule('node:fs');
         const { lstatSync } = builtin;
         const lstat = (p: fs.PathLike, options?: fs.StatSyncOptions): unknown =>
            lstatSync(p === alias ? stored : p, options);
         Object.assign(builtin, { lstatSync: lstat });
         syncBuiltinESMExports();
         try {
            assert.equal(locate(root, alias), null, `${other}: the location form`);
            assert.deepEqual(writeFileGuarded(root, alias, null, 'x'), UNRESOLVABLE, `${other}: the write`);
         } finally {
            Object.assign(builtin, { lstatSync });
            syncBuiltinESMExports();
         }
         assert.equal(fs.readFileSync(stored, 'utf8'), 'held\n', `${other}: nothing was written`);
      }
   },
);

test('spelling a name: a link out of the root equal to a name only in letters is never written or read through', (t) => {
   // `docs` leads to a directory stored in decomposed form through its composed spelling;
   // the entry equal to that spelling ignoring letter case leads out of the root.
   const root = repo();
   const away = sentinelDir();
   fs.mkdirSync(path.join(root, 'e\u0301'));
   try {
      fs.symlinkSync(away, path.join(root, '\u00c9'), 'dir');
      assert.ok(fs.lstatSync(path.join(root, '\u00e9')).isDirectory());
   } catch {
      t.skip('needs a disk that tells letter case apart and Unicode forms alike');
      return;
   }
   fs.symlinkSync('\u00e9', path.join(root, 'docs'), 'dir');
   const [fresh, sentinel] = ['x.md', 'sentinel.txt'].map((n) => path.join(root, 'docs', n));
   assert.equal(locate(root, fresh!), null, 'the location form');
   assert.deepEqual(writeFileGuarded(root, fresh!, null, 'x'), UNRESOLVABLE, 'the plain write');
   assert.deepEqual(writeFileAtomicGuarded(root, fresh!, null, 'x'), UNRESOLVABLE, 'the atomic write');
   assert.deepEqual(rmGuarded(root, path.join(root, 'docs'), null), UNRESOLVABLE, 'the clear');
   assert.deepEqual(verifiedTargetRead(root, sentinel!, null), READ_UNVERIFIABLE, 'the verified read');
   assertSentinel(away, 'the link out of the root');
});

// --- names Win32 reads as another, and letter case it can tell apart ------------
//
// The Windows branch of the walk, run on every host: a child puts the Windows path rules
// and a planted disk under the built module before it loads. The planted disk answers as
// Win32 does: a name loses its final dots and spaces unless the path is an extended-length
// one, and a directory ignores letter case unless it is marked to tell it apart. So a
// walk that asked it for `kept.` would get `kept`. The Windows job runs the same rules on
// real directories, in the tests named for Windows below.

/** One planted entry: a file, a link by its text, a character device, or a directory. */
type Planted =
   | 'file'
   | 'device'
   | { link: string }
   | {
        /** What a listing gives. */
        dir: Record<string, Planted>;
        /** The directory tells letter case apart. */
        exact?: boolean;
        /** Entries a lookup finds and the listing does not give. */
        unlisted?: Record<string, Planted>;
        /** Lookups that fail, by name and code. */
        fails?: Record<string, string>;
        /** Entries on another device, by name. */
        elsewhere?: string[];
     };

const WIN32_CHILD = `
import * as path from 'node:path';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spec = JSON.parse(process.env.LEJI_FSX_WIN32);
// The module reads the separator and the platform as it loads; the loader needs the rest
// as it is until then.
path.default.sep = path.win32.sep;
Object.defineProperty(process, 'platform', { value: 'win32' });
syncBuiltinESMExports();
const fsx = await import(spec.fsx);
for (const key of ['join', 'resolve', 'normalize', 'relative', 'dirname', 'basename', 'isAbsolute', 'parse'])
   path.default[key] = path.win32[key];
process.cwd = () => spec.cwd ?? 'C:\\\\repo';
const failure = (code) => Object.assign(new Error(code + ': planted'), { code });
let ino = 100n;
const plant = (entry, dev = 1n) => {
   const node = { entry, dev, ino: ino++, held: new Map(), unlisted: new Map() };
   if (entry.dir) {
      for (const [n, e] of Object.entries(entry.dir)) node.held.set(n, plant(e, entry.elsewhere?.includes(n) ? 2n : 1n));
      for (const [n, e] of Object.entries(entry.unlisted ?? {})) {
         // One written as same:<name> is that listed entry's file and number on another device.
         if (typeof e === 'string' && e.startsWith('same:')) node.unlisted.set(n, { ...node.held.get(e.slice(5)), dev: 3n });
         else node.unlisted.set(n, plant(e));
      }
   }
   return node;
};
const disk = plant({ dir: { repo: spec.tree } });
const calls = [];
const at = (p) => {
   calls.push(p);
   const extended = p.startsWith('\\\\\\\\?\\\\');
   let node = disk;
   for (const raw of (extended ? p.slice(4) : p).split('\\\\').slice(1)) {
      if (raw === '') continue;
      const name = extended || raw === '.' || raw === '..' ? raw : raw.replace(/[. ]+$/, '');
      if (!node.entry.dir) throw failure('ENOENT');
      const code = node.entry.fails?.[name];
      if (code) throw failure(code);
      const same = (n) => (node.entry.exact ? n === name : n.toLowerCase() === name.toLowerCase());
      const found = node.unlisted.get(name) ?? node.held.get(name) ?? [...node.held].find(([n]) => same(n))?.[1];
      if (!found) throw failure('ENOENT');
      node = found;
   }
   return node;
};
const kinds = (entry) => ({
   isFile: () => entry === 'file',
   isDirectory: () => entry.dir !== undefined,
   isSymbolicLink: () => typeof entry.link === 'string',
   isCharacterDevice: () => entry === 'device',
});
const writes = [];
const fake = {
   lstatSync: (p, o) => {
      let node;
      try {
         node = at(p);
      } catch (e) {
         if (e.code === 'ENOENT' && o?.throwIfNoEntry === false) return undefined;
         throw e;
      }
      return { ...kinds(node.entry), dev: o?.bigint ? node.dev : Number(node.dev), ino: o?.bigint ? node.ino : Number(node.ino) };
   },
   readlinkSync: (p) => {
      const node = at(p);
      if (typeof node.entry.link !== 'string') throw failure('EINVAL');
      return node.entry.link;
   },
   readdirSync: (p) => [...at(p).held].map(([name, node]) => ({ name, ...kinds(node.entry) })),
   writeFileSync: (p) => void writes.push(p),
   mkdirSync: () => undefined,
   rmSync: (p) => void writes.push('removed ' + p),
   unlinkSync: (p) => void writes.push('removed ' + p),
};
for (const [name, value] of Object.entries(fs.default)) if (typeof value === 'function' && name.endsWith('Sync')) {
   fs.default[name] = fake[name] ?? (() => { throw new Error('unplanted call: ' + name); });
}
fs.default.realpathSync.native = (p) => (at(p), p);
syncBuiltinESMExports();
const results = spec.asked.map((asked) => {
   calls.length = 0;
   const located = fsx.resolvedUnderRoot('C:\\\\repo', asked);
   const walked = [...calls];
   writes.length = 0;
   const write = fsx.writeFileGuarded('C:\\\\repo', asked, null, 'x');
   const wrote = [...writes];
   writes.length = 0;
   const cleared = spec.clear ? fsx.rmGuarded('C:\\\\repo', asked, null) : null;
   return { located, write, wrote, cleared, removed: [...writes], calls: walked };
});
process.stdout.write(JSON.stringify(results));
`;

interface OnWin32 {
   located: string | null;
   write: TargetVerdict;
   wrote: string[];
   cleared: TargetVerdict | null;
   removed: string[];
   calls: string[];
}

/** The verdicts for each of `asked` with `tree` planted at `C:\repo`. */
function onWin32(tree: Planted, asked: string[], opts: { cwd?: string; clear?: boolean } = {}): OnWin32[] {
   const spec = { tree, asked, ...opts, fsx: new URL('../dist/lib/fsx.js', import.meta.url).href };
   const r = spawnSync(process.execPath, ['--input-type=module', '-e', WIN32_CHILD], {
      env: { ...process.env, LEJI_FSX_WIN32: JSON.stringify(spec) },
      encoding: 'utf8',
      timeout: CHILD_DEADLINE_MS,
   });
   assert.equal(r.status, 0, `the planted walk failed: ${r.stderr}`);
   return JSON.parse(r.stdout) as OnWin32[];
}

/** Each of `asked` is unsettled, and no write is made. */
function unsettledOnWin32(tree: Planted, asked: string[], opts: { cwd?: string } = {}): OnWin32[] {
   const results = onWin32(tree, asked, opts);
   for (const [i, r] of results.entries()) {
      assert.deepEqual([r.located, r.write, r.wrote], [null, UNRESOLVABLE, []], asked[i]);
   }
   return results;
}

test('Win32 names, planted: a name ending in a dot or a space is unsettled wherever the walk meets it', () => {
   const tree: Planted = {
      dir: {
         docs: { dir: { kept: 'file', 'kept.': 'file' } },
         sub: { dir: {} },
         'cwd.': { dir: {} },
         relative: { link: 'sub.' },
         past: { link: 'sub\\new\\x ' },
         rooted: { link: 'C:\\repo\\sub.' },
         outside: { link: 'C:\\repo.\\sub' },
      },
   };
   const given = ['docs\\kept.', 'docs\\kept ', 'docs\\kept. .', 'docs.\\kept', 'gone\\x.', 'gone.\\x', 'docs\\...'];
   for (const r of unsettledOnWin32(tree, [
      ...given,
      ...given.map((g) => `C:\\repo\\${g}`),
      'C:/repo/docs/kept.',
      '\\\\?\\C:\\repo\\docs\\kept.',
   ])) {
      assert.ok(!r.calls.some((c) => /[. ]($|\\)/.test(c)), `no call names it: ${r.calls.join(' ')}`);
   }
   // Judged before any normalizing: a `..` after the name would cancel it unread.
   unsettledOnWin32(tree, ['docs.\\..\\docs\\kept', 'C:\\repo\\gone \\..\\docs\\kept']);
   unsettledOnWin32(tree, ['relative', 'past', 'rooted', 'outside']);
   // The working directory's own names are met once the candidate is spelled whole, one
   // that no listing holds included.
   for (const cwd of ['C:\\repo\\cwd.', 'C:\\repo\\gone\\cwd.']) unsettledOnWin32(tree, ['x'], { cwd });
   // `.` and `..` are read as written, and so is a dot or a space elsewhere in a name.
   const [dot, up, inner, hidden] = onWin32(tree, ['docs\\.\\kept', 'sub\\..\\docs\\kept', 'docs\\a. b', '.x']);
   assert.deepEqual([dot!.located, up!.located], ['C:\\repo\\docs\\kept', 'C:\\repo\\docs\\kept']);
   assert.deepEqual([inner!.located, hidden!.located], ['C:\\repo\\docs\\a. b', 'C:\\repo\\.x']);
});

test('Win32 names, planted: a listed name ending in a dot or a space refuses the clear', () => {
   for (const name of ['kept.', 'kept ', 'NUL']) {
      const [r] = onWin32({ dir: { out: { dir: { sub: { dir: { [name]: 'file' } } } } } }, ['out'], { clear: true });
      assert.deepEqual([r!.cleared, r!.removed], [UNRESOLVABLE, []], name);
   }
   const [r] = onWin32({ dir: { out: { dir: { sub: { dir: { kept: 'file' } } } } } }, ['out'], { clear: true });
   assert.deepEqual([r!.cleared, r!.removed], [{ ok: true }, ['removed C:\\repo\\out']], 'a plain name');
});

test('Win32 names, planted: a name held in another letter case is that entry, absent, or unsettled', () => {
   const held: Record<string, Planted> = { NAME: 'file' };
   const taken = (dir: Planted, asked = 'name'): string | null => {
      const [r] = onWin32({ dir: { box: dir, away: { dir: {} } } }, [`box\\${asked}`]);
      if (r!.located === null) assert.deepEqual([r!.write, r!.wrote], [UNRESOLVABLE, []]);
      else assert.deepEqual(r!.wrote, [r!.located], 'the write lands at the location');
      return r!.located;
   };
   assert.equal(taken({ dir: held }), 'C:\\repo\\box\\NAME', 'one entry, reached under the name');
   assert.equal(taken({ dir: held, exact: true }), 'C:\\repo\\box\\name', 'one entry, the name absent');
   assert.equal(taken({ dir: { NAME: { dir: {} } } }, 'name\\x'), 'C:\\repo\\box\\NAME\\x', 'a directory');
   assert.equal(taken({ dir: { NAME: { link: '..\\away' } } }, 'name\\x'), 'C:\\repo\\away\\x', 'a link');
   assert.equal(taken({ dir: held, unlisted: { name: 'file' } }), null, 'another entry reached');
   assert.equal(taken({ dir: held, unlisted: { name: 'same:NAME' as Planted } }), null, 'another device');
   for (const code of ['EPERM', 'EIO', 'EBUSY']) {
      assert.equal(taken({ dir: held, fails: { name: code } }), null, `the lookup fails: ${code}`);
   }
   assert.equal(taken({ dir: { NAME: 'file', Name: 'file' }, exact: true }), null, 'two entries equal to it');
   assert.equal(taken({ dir: { NAME: 'file', name: 'file' }, exact: true }), 'C:\\repo\\box\\name', 'the exact one');
   assert.equal(taken({ dir: { other: 'file' } }), 'C:\\repo\\box\\name', 'no entry equal to it');
});

test(
   'containment walk: Windows refuses a name ending in a dot or a space beside the plain one',
   { skip: WINDOWS_ONLY },
   () => {
      const root = repo();
      const docs = path.join(root, 'docs');
      fs.mkdirSync(docs);
      const plain = path.join(docs, 'kept.md');
      fs.writeFileSync(plain, 'plain\n');
      const ended = ['kept.md.', 'kept.md '];
      for (const name of ended) fs.writeFileSync(verbatim(path.join(docs, name)), `${name}|\n`);
      fs.mkdirSync(verbatim(path.join(root, 'docs.')));
      // The tree is what the test needs: each name is an entry of its own.
      assert.deepEqual(fs.readdirSync(docs).sort(), ['kept.md', ...ended].sort(), 'the entries stand apart');
      assert.deepEqual(fs.readdirSync(root).sort(), ['docs', 'docs.']);
      // Two links made the same way, whose target texts differ in the final dot alone.
      for (const [name, text] of [
         ['link', 'kept.md.'],
         ['plain-link', 'kept.md'],
      ] as const) {
         linkText(text, path.join(docs, name));
         assert.equal(
            fs.readlinkSync(path.join(docs, name)),
            text,
            `${name}: the stored target is the text as written`,
         );
      }
      const plainLink = path.join(docs, 'plain-link');
      assert.equal(locate(root, plainLink), plain, 'the link to the plain name: the location form');
      assert.deepEqual(
         verifiedTargetRead(root, plainLink, null),
         { status: 'regular', real: plain, linked: true, bytes: fs.readFileSync(plain) },
         'the link to the plain name: the read',
      );
      for (const target of [
         ...ended.map((name) => `${docs}\\${name}`),
         `${root}\\docs.\\kept.md`,
         `${docs}\\gone\\new.`,
         `${docs}\\link`,
      ]) {
         assert.equal(locate(root, target), null, `${target}: the location form`);
         assert.deepEqual(writeFileGuarded(root, target, null, 'x'), UNRESOLVABLE, `${target}: the write`);
         assert.deepEqual(verifiedTargetRead(root, target, null), READ_UNVERIFIABLE, `${target}: the read`);
      }
      assert.equal(fs.readFileSync(plain, 'utf8'), 'plain\n', 'the plain file is unchanged');
      for (const name of ended) assert.equal(fs.readFileSync(verbatim(path.join(docs, name)), 'utf8'), `${name}|\n`);
      assert.equal(writeFileGuarded(root, plain, null, 'written\n').ok, true, 'the plain name is written');
      for (const name of ended) fs.unlinkSync(verbatim(path.join(docs, name)));
      fs.rmdirSync(verbatim(path.join(root, 'docs.')));
   },
);

test(
   'containment walk: Windows creates an absent name beside one in another letter case',
   { skip: WINDOWS_ONLY },
   () => {
      const root = repo();
      const apart = path.join(root, 'apart');
      const plain = path.join(root, 'plain');
      for (const dir of [apart, plain]) fs.mkdirSync(dir);
      const set = spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', apart, 'enable'], { encoding: 'utf8' });
      assert.equal(set.status, 0, `fsutil makes the directory tell letter case apart: ${set.stdout}${set.stderr}`);
      for (const dir of [apart, plain]) fs.writeFileSync(path.join(dir, '.GITIGNORE'), 'upper\n');
      // The tree is what the test needs: the name is absent in one directory only.
      assert.equal(fs.existsSync(path.join(apart, '.gitignore')), false, 'letter case is told apart');
      assert.equal(fs.existsSync(path.join(plain, '.gitignore')), true, 'letter case is ignored');

      const own = path.join(apart, '.gitignore');
      assert.equal(locate(root, own), own, 'the name as asked');
      assert.equal(verifiedTargetRead(root, own, null).status, 'absent');
      assert.deepEqual(writeFileGuarded(root, own, null, 'lower\n'), { ok: true });
      assert.deepEqual(listing(apart), ['.GITIGNORE', '.gitignore'], 'a file of its own');
      assert.equal(fs.readFileSync(own, 'utf8'), 'lower\n');
      assert.equal(fs.readFileSync(path.join(apart, '.GITIGNORE'), 'utf8'), 'upper\n', 'the other keeps its bytes');
      assert.equal(locate(root, path.join(apart, '.GitIgnore')), null, 'two entries equal to a third spelling');

      const same = path.join(plain, '.gitignore');
      assert.equal(locate(root, same), path.join(plain, '.GITIGNORE'), 'the one entry, as the folder holds it');
      assert.deepEqual(writeFileGuarded(root, same, null, 'lower\n'), { ok: true });
      assert.deepEqual(listing(plain), ['.GITIGNORE'], 'no second file');
      assert.equal(fs.readFileSync(path.join(plain, '.GITIGNORE'), 'utf8'), 'lower\n');
   },
);

// --- the guarded clear ----------------------------------------------------------
//
// A clear removes what lies under its judged target without following anything there:
// a link is removed as the entry itself, only a plain directory is entered, and an
// entry that cannot be classified refuses the clear before anything is removed. These
// tests share one prefix so a platform's run can select them by name; a test that does
// not apply on the host is skipped through the runner. Each tree that holds a link
// leads it to an outside directory and sentinel of its own, so one removal that reached
// outside could not hide behind another.

/** A fresh directory outside any repository, holding only `sentinel.txt`. */
function sentinelDir(): string {
   const away = outside();
   fs.writeFileSync(path.join(away, 'sentinel.txt'), 'sentinel\n');
   return away;
}

/** `away` still holds its sentinel and nothing else, unchanged. */
function assertSentinel(away: string, what: string): void {
   assert.deepEqual(listing(away), ['sentinel.txt'], `${what}: the outside directory is unchanged`);
   assert.equal(fs.readFileSync(path.join(away, 'sentinel.txt'), 'utf8'), 'sentinel\n', `${what}: the sentinel`);
}

/** `abs` as an extended-length path, which Win32 takes without normalizing its names. */
function verbatim(abs: string): string {
   return `\\\\?\\${abs}`;
}

/** A junction `at` to `target`, spelled through the GUID path of the target's volume,
 * which the runtime cannot read as a link. */
function guidJunction(target: string, at: string): void {
   const drive = path.parse(target).root;
   const volume = spawnSync('mountvol', [drive, '/L'], { encoding: 'utf8' }).stdout.trim();
   assert.match(volume, /^\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\$/, `mountvol ${drive} /L names the volume`);
   const through = volume + target.slice(drive.length);
   const made = spawnSync('cmd', ['/c', 'mklink', '/J', at, through], { encoding: 'utf8' });
   assert.equal(made.status, 0, `mklink /J takes the volume GUID path: ${made.stdout}${made.stderr}`);
}

/** Close `dir` to listing for this run (no permission bits on POSIX, a deny entry on
 * Windows), handing back what reopens it, or why it stays open: the platform refused the
 * entry, or this account lists the directory through it. */
function closeToListing(dir: string): { reopen: () => void } | { refused: string } {
   if (!WINDOWS) {
      const mode = fs.statSync(dir).mode & 0o7777;
      fs.chmodSync(dir, 0o000);
      return { reopen: () => fs.chmodSync(dir, mode) };
   }
   const deny = spawnSync('icacls', [dir, '/deny', '*S-1-1-0:(RD)'], { encoding: 'utf8' });
   const reopen = (): void => void spawnSync('icacls', [dir, '/remove:d', '*S-1-1-0']);
   if (deny.status === 0 && !listsAnyway(dir)) return { reopen };
   reopen();
   return { refused: deny.status === 0 ? DENY_IGNORED : `icacls refused the deny entry: ${deny.stderr}` };
}

test('guarded clear: a symbolic link below the target is removed as itself', () => {
   const root = repo();
   assert.deepEqual(rmGuarded(root, path.join(root, 'absent'), null), { ok: true }, 'an absent target');
   const file = path.join(root, 'file.txt');
   fs.writeFileSync(file, 'file\n');
   assert.deepEqual(rmGuarded(root, file, null), { ok: true }, 'a file target');
   assert.equal(fs.existsSync(file), false, 'the file target is removed');
   const away = sentinelDir();
   const target = path.join(root, 'out');
   // On Windows the clear removes a link itself only where it stands directly in the
   // target; one deeper down refuses the clear, as its own test shows.
   const levels = WINDOWS ? [target] : [target, path.join(target, 'sub')];
   for (const dir of levels) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'plain.txt'), 'plain\n');
      fs.symlinkSync(away, path.join(dir, 'to-dir'), 'dir');
      fs.symlinkSync(path.join(away, 'sentinel.txt'), path.join(dir, 'to-file'), 'file');
      fs.symlinkSync(path.join(away, 'none'), path.join(dir, 'dangling'), 'file');
   }
   assert.deepEqual(rmGuarded(root, target, null), { ok: true }, 'a target holding links');
   assert.equal(fs.existsSync(target), false, 'the target is gone');
   assertSentinel(away, 'the links');
});

test('guarded clear: a target that is not the location and the entry judged is not cleared', () => {
   const root = repo();
   const [docs, out, link] = [path.join(root, 'docs'), path.join(root, 'out'), path.join(root, 'link')];
   for (const dir of [docs, out]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'kept.txt'), 'kept\n');
   }
   fs.symlinkSync('docs', link, 'dir');
   const at = (location: string) => ({ location, entry: standingEntry(location) });
   const own = standingEntry(out)!;
   for (const [what, target, judged] of [
      ['a link to another location', link, at(out)],
      ['another location', docs, at(out)],
      ['another location with the entry judged', out, { location: docs, entry: own }],
      ['another entry', out, { location: out, entry: standingEntry(docs) }],
      ['another device', out, { location: out, entry: { ...own, dev: own.dev + 1n } }],
      ['another file number', out, { location: out, entry: { ...own, ino: own.ino + 1n } }],
      ['an entry where there was none', out, { location: out, entry: null }],
   ] as [string, string, JudgedTarget][]) {
      assert.deepEqual(rmGuarded(root, target, null, judged), UNRESOLVABLE, what);
      for (const dir of [docs, out]) assert.ok(fs.existsSync(path.join(dir, 'kept.txt')), `${what}: ${dir} stands`);
   }
   assert.deepEqual(rmGuarded(root, out, null, at(out)), { ok: true }, 'the location and the entry judged');
   assert.equal(fs.existsSync(out), false);
   assert.deepEqual(rmGuarded(root, out, null, { location: out, entry: own }), { ok: true }, 'an entry gone since');
   assert.deepEqual(rmGuarded(root, out, null, at(out)), { ok: true }, 'nothing, then and now');
   // A lookup of the entry that fails, or gives no number, leaves what stands there unread.
   // It stands below a folder, since the role rule reads the first name under the root itself.
   const below = path.join(root, 'in', 'docs');
   fs.mkdirSync(below, { recursive: true });
   fs.writeFileSync(path.join(below, 'kept.txt'), 'kept\n');
   const judged = at(below);
   const builtin = (fs as unknown as { default: { lstatSync: unknown } }).default;
   const real = fs.lstatSync as (...a: unknown[]) => object;
   for (const unread of [
      () => {
         throw Object.assign(new Error('EIO: planted'), { code: 'EIO' });
      },
      () => Object.assign(real(below, { bigint: true }), { ino: 0n }),
   ]) {
      builtin.lstatSync = (p: string, options?: { bigint?: boolean }) =>
         p === below && options?.bigint === true ? unread() : real(p, options);
      syncBuiltinESMExports();
      try {
         assert.throws(() => standingEntry(below), 'the lookup says so');
         const zero = { location: below, entry: { ...judged.entry!, ino: 0n } };
         for (const was of [judged, zero]) assert.deepEqual(rmGuarded(root, below, null, was), UNRESOLVABLE, 'unread');
      } finally {
         builtin.lstatSync = real;
         syncBuiltinESMExports();
      }
      assert.ok(fs.existsSync(path.join(below, 'kept.txt')), 'what could not be read stands');
   }
   assert.deepEqual(rmGuarded(root, link, null, at(docs)), { ok: true }, 'reached through a link');
   assert.equal(fs.existsSync(docs), false);
});

test('guarded clear: a junction below the target is removed as itself', { skip: WINDOWS_ONLY }, () => {
   const root = repo();
   const away = sentinelDir();
   const target = path.join(root, 'out');
   fs.mkdirSync(target);
   fs.symlinkSync(away, path.join(target, 'j'), 'junction');
   assert.deepEqual(fs.readdirSync(path.join(target, 'j')), ['sentinel.txt'], 'the junction leads to its sentinel');
   assert.deepEqual(rmGuarded(root, target, null), { ok: true });
   assert.equal(fs.existsSync(target), false, 'the target is gone');
   assertSentinel(away, 'the drive-letter junction');
});

test(
   'guarded clear: a directory that cannot be listed refuses the clear and removes nothing',
   { skip: AS_ROOT },
   (t) => {
      const root = repo();
      const target = path.join(root, 'out');
      const shut = path.join(target, 'shut');
      fs.mkdirSync(shut, { recursive: true });
      fs.writeFileSync(path.join(shut, 'inner.txt'), 'inner\n');
      fs.writeFileSync(path.join(target, 'keep.txt'), 'keep\n');
      const before = listing(target);
      const closed = closeToListing(shut);
      if ('refused' in closed) {
         t.skip(closed.refused);
         return;
      }
      let verdict: TargetVerdict;
      try {
         verdict = rmGuarded(root, target, null);
      } finally {
         closed.reopen();
      }
      assert.deepEqual(verdict, UNRESOLVABLE);
      assert.deepEqual(listing(target), before, 'nothing was removed');
   },
);

test(
   'guarded clear: a reparse point that cannot be classified refuses the clear and removes nothing',
   { skip: WINDOWS_ONLY },
   () => {
      const root = repo();
      const away = sentinelDir();
      const target = path.join(root, 'out');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'keep.txt'), 'keep\n');
      const guid = path.join(target, 'guid');
      guidJunction(away, guid);
      assert.deepEqual(fs.readdirSync(guid), ['sentinel.txt'], 'the junction leads to its sentinel');
      assert.throws(() => fs.readlinkSync(guid), 'the runtime cannot read the junction as a link');
      const before = fs.readdirSync(target).sort();
      assert.deepEqual(rmGuarded(root, target, null), UNRESOLVABLE);
      assert.deepEqual(fs.readdirSync(target).sort(), before, 'nothing was removed');
      assertSentinel(away, 'the volume-GUID junction');
   },
);

test(
   'guarded clear: a name Windows would rewrite refuses the clear and removes nothing',
   { skip: WINDOWS_ONLY },
   () => {
      const root = repo();
      const away = sentinelDir();
      // Each name is made, and removed afterwards, through an extended-length path: an
      // ordinary path to it names another entry, or a device.
      const rows: [string, string, (at: string) => void, (at: string) => void][] = [
         ['a directory beside a junction of its name less the dot', 'd.', fs.mkdirSync, fs.rmdirSync],
         ['a file whose name ends in a space', 'f ', (at) => fs.writeFileSync(at, 'f\n'), fs.unlinkSync],
         ['a file named as a device', 'CON', (at) => fs.writeFileSync(at, 'c\n'), fs.unlinkSync],
      ];
      for (const [i, [what, name, make, remove]] of rows.entries()) {
         const target = path.join(root, `t${i}`);
         fs.mkdirSync(target);
         fs.writeFileSync(path.join(target, 'keep.txt'), 'keep\n');
         if (name === 'd.') fs.symlinkSync(away, path.join(target, 'd'), 'junction');
         const at = verbatim(path.join(target, name));
         make(at);
         try {
            const before = fs.readdirSync(target).sort();
            assert.deepEqual(rmGuarded(root, target, null), UNRESOLVABLE, what);
            assert.deepEqual(fs.readdirSync(target).sort(), before, `${what}: nothing was removed`);
         } finally {
            remove(at);
         }
      }
      assertSentinel(away, 'the junction beside the dotted name');
   },
);

test('guarded clear: the scan lists nothing through a link', () => {
   const root = repo();
   const away = sentinelDir();
   const target = path.join(root, 'out');
   const plain = path.join(target, 'plain');
   fs.mkdirSync(plain, { recursive: true });
   fs.writeFileSync(path.join(plain, 'a.txt'), 'a\n');
   fs.symlinkSync(away, path.join(target, 'link'), 'dir');
   const { results, calls } = recordInChild(root, [{ op: 'clear', args: [root, target] }]);
   assert.deepEqual(results, [{ ok: true }]);
   // The walk that judges the target lists the directories above it; the scan lists the
   // target and the plain directory below it, and nothing else.
   const listed = calls.filter((c) => c.fn === 'readdirSync' || c.fn === 'opendirSync').map((c) => c.path);
   for (const p of listed) {
      assert.ok(p === plain || isUnder(target, p), `a listing below the target that is not plain: ${p}`);
   }
   assert.ok(listed.includes(target), 'the scan lists the target');
   assert.ok(listed.includes(plain), 'the scan lists the plain directory');
   assertContained(calls, root, away, 'the clear');
   assertSentinel(away, 'the link');
});

test('guarded clear: a link below a subdirectory refuses the clear and removes nothing', { skip: WINDOWS_ONLY }, () => {
   const root = repo();
   const away = sentinelDir();
   const target = path.join(root, 'out');
   const a = path.join(target, 'a');
   fs.mkdirSync(a, { recursive: true });
   fs.writeFileSync(path.join(a, 'plain.txt'), 'plain\n');
   fs.symlinkSync(away, path.join(a, 'j'), 'junction');
   const before = [fs.readdirSync(target).sort(), fs.readdirSync(a).sort()];
   assert.deepEqual(rmGuarded(root, target, null), UNRESOLVABLE);
   assert.deepEqual([fs.readdirSync(target).sort(), fs.readdirSync(a).sort()], before, 'nothing was removed');
   assertSentinel(away, 'the junction one directory down');
});

test('guarded clear: a removal that fails is reported', { skip: POSIX_ONLY || AS_ROOT }, () => {
   const root = repo();
   const target = path.join(root, 'out');
   const closed = path.join(target, 'closed');
   fs.mkdirSync(closed, { recursive: true });
   fs.writeFileSync(path.join(closed, 'f.txt'), 'f\n');
   fs.chmodSync(closed, 0o555);
   try {
      assert.throws(() => rmGuarded(root, target, null));
   } finally {
      fs.chmodSync(closed, 0o755);
   }
   assert.equal(fs.readFileSync(path.join(closed, 'f.txt'), 'utf8'), 'f\n', 'the entry it could not remove stands');
});

test(
   'guarded clear: the export refuses with exit 2 and leaves its previous export as found',
   { skip: AS_ROOT },
   async (t) => {
      const root = repo();
      copyTree(fileURLToPath(new URL('../../../examples/monorepo', import.meta.url)), root);
      const exported = async (): Promise<{ code: number; errors: string[] }> => {
         const errors: string[] = [];
         const log = console.log;
         const error = console.error;
         console.log = () => {};
         console.error = (...a: unknown[]) => void errors.push(a.map(String).join(' '));
         try {
            return { code: await run(['export', '--root', root]), errors };
         } finally {
            console.log = log;
            console.error = error;
         }
      };
      const first = await exported();
      assert.equal(first.code, 0, `the first export: ${first.errors.join('\n')}`);
      const dist = path.join(root, ...DIST_REL.split('/'));
      const before = listing(dist);
      const closed = closeToListing(path.join(dist, 'content'));
      if ('refused' in closed) {
         t.skip(closed.refused);
         return;
      }
      let second: { code: number; errors: string[] };
      try {
         second = await exported();
      } finally {
         closed.reopen();
      }
      assert.equal(second.code, 2, 'the exit status');
      const shown = path.join(...DIST_REL.split('/'));
      assert.deepEqual(second.errors, [
         `leji: refusing to write "${shown}": it cannot be resolved (permission or I/O error); the export is incomplete`,
      ]);
      assert.deepEqual(listing(dist), before, 'the previous export is as found');
   },
);

test(
   "guarded clear: what the runtime's own recursive removal does with a link, recorded",
   { skip: WINDOWS_ONLY },
   (t) => {
      // A record of the runtime's behaviour, not a gate: only the setup is asserted, and
      // each row's outcome is one diagnostic line in the run's output.
      const forms: [string, (target: string, at: string) => void][] = [
         ['a junction with a drive-letter target', (target, at) => fs.symlinkSync(target, at, 'junction')],
         ['a junction through the volume GUID path', guidJunction],
         ['a directory symbolic link', (target, at) => fs.symlinkSync(target, at, 'dir')],
      ];
      for (const [kind, make] of forms) {
         const away = sentinelDir();
         const tree = repo();
         fs.writeFileSync(path.join(tree, 'file.txt'), 'file\n');
         const at = path.join(tree, 'link');
         make(away, at);
         assert.deepEqual(fs.readdirSync(at), ['sentinel.txt'], `${kind}: the link leads to its sentinel`);
         let threw = 'no';
         try {
            fs.rmSync(tree, { recursive: true, force: true });
         } catch (e) {
            threw = (e as NodeJS.ErrnoException).code ?? String(e);
         }
         const sentinel = fs.existsSync(path.join(away, 'sentinel.txt'));
         t.diagnostic(
            `node ${process.version}; ${kind}; threw: ${threw}; sentinel survived: ${sentinel}; ` +
               `outside directory survived: ${fs.existsSync(away)}`,
         );
      }
   },
);

/** `name` under `dir`, both as bytes: a path the runtime takes without decoding it. */
function bytesUnder(dir: string | Buffer, name: Buffer): Buffer {
   return Buffer.concat([typeof dir === 'string' ? Buffer.from(dir) : dir, Buffer.from(path.sep), name]);
}

/** The names `dir` lists, as their bytes in hex and sorted, so no name is decoded. */
function bytesListed(dir: fs.PathLike): string[] {
   return fs
      .readdirSync(dir, { encoding: 'buffer' })
      .map((b) => b.toString('hex'))
      .sort();
}

test(
   'guarded clear: a name that is not UTF-8 is cleared beside the name it would read as, and a closed one refuses',
   { skip: POSIX_ONLY || AS_ROOT },
   (t) => {
      // Each listed name is read as its bytes, so a name that is not valid UTF-8 is listed,
      // judged and removed as the name on disk, beside the name holding U+FFFD it would
      // read as if decoded; a directory under such a name that cannot be listed still
      // refuses the clear.
      const root = repo();
      const closedTarget = path.join(root, 'closed');
      const twinTarget = path.join(root, 'twin');
      fs.mkdirSync(closedTarget);
      fs.mkdirSync(twinTarget);
      const notUtf8 = Buffer.from([0xff]);
      const shut = bytesUnder(closedTarget, notUtf8);
      try {
         fs.mkdirSync(shut);
      } catch (e) {
         const code = (e as NodeJS.ErrnoException).code;
         if (code !== 'EILSEQ') throw e;
         t.skip(`the platform refuses a name that is not valid UTF-8 (${code})`);
         return;
      }
      fs.writeFileSync(bytesUnder(shut, Buffer.from('inner.txt')), 'inner\n');
      fs.writeFileSync(path.join(closedTarget, 'keep.txt'), 'keep\n');
      fs.mkdirSync(bytesUnder(twinTarget, notUtf8));
      fs.mkdirSync(path.join(twinTarget, '\uFFFD'));
      const before = [bytesListed(closedTarget), bytesListed(shut), bytesListed(twinTarget)];
      const settled = (f: () => TargetVerdict): TargetVerdict | { threw: string } => {
         try {
            return f();
         } catch (e) {
            return { threw: String(e) };
         }
      };
      const mode = fs.statSync(shut).mode & 0o7777;
      fs.chmodSync(shut, 0o000);
      let closed: TargetVerdict | { threw: string };
      try {
         closed = settled(() => rmGuarded(root, closedTarget, null));
      } finally {
         fs.chmodSync(shut, mode);
      }
      const twin = settled(() => rmGuarded(root, twinTarget, null));
      assert.deepEqual(
         { closed, twin },
         { closed: UNRESOLVABLE, twin: { ok: true } },
         'a closed directory under such a name, and such a name beside the one it reads as',
      );
      assert.deepEqual(
         [bytesListed(closedTarget), bytesListed(shut)],
         before.slice(0, 2),
         'nothing was removed from the closed target',
      );
      assert.equal(fs.existsSync(twinTarget), false, 'the twin target was cleared');
   },
);

// The child removes the listed directory once the scan's listing of the target has
// returned, through the recorder's replacement of the module's filesystem entry points,
// so the scan meets an entry that is no longer where its listing put it.
const REMOVER = String.raw`
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spec = JSON.parse(process.env.LEJI_FSX_REMOVE);
const readdir = fs.default.readdirSync;
let removed = false;
fs.default.readdirSync = function (...args) {
   const listed = readdir.apply(this, args);
   if (!removed && args[0] === spec.target) {
      fs.default.rmdirSync(spec.gone);
      removed = true;
   }
   return listed;
};
syncBuiltinESMExports();
const fsx = await import(spec.fsx);
let verdict;
try {
   verdict = fsx.rmGuarded(spec.R, spec.target, null);
} catch (e) {
   verdict = { threw: String(e) };
}
console.log(JSON.stringify({ verdict, removed }));
`;

test('guarded clear: an entry removed while the scan reads refuses the clear', () => {
   const root = repo();
   const target = path.join(root, 'out');
   const gone = path.join(target, 'a');
   fs.mkdirSync(gone, { recursive: true });
   fs.writeFileSync(path.join(target, 'keep'), 'keep\n');
   const spec = { R: root, target, gone, fsx: new URL('../dist/lib/fsx.js', import.meta.url).href };
   const r = spawnSync(process.execPath, ['--input-type=module', '-e', REMOVER], {
      env: { ...process.env, LEJI_FSX_REMOVE: JSON.stringify(spec) },
      encoding: 'utf8',
      timeout: CHILD_DEADLINE_MS,
   });
   assert.equal(r.error, undefined, `the child was killed at the ${CHILD_DEADLINE_MS / 1000}-second deadline`);
   assert.equal(r.status, 0, `the child failed: ${r.stderr}`);
   const { verdict, removed } = JSON.parse(r.stdout.trim().split('\n').pop()!) as {
      verdict: unknown;
      removed: boolean;
   };
   assert.equal(removed, true, 'the child removed the listed directory after the scan listed the target');
   assert.deepEqual(verdict, UNRESOLVABLE);
   assert.deepEqual(listing(target), ['keep'], 'nothing else was removed');
});

test('guarded clear: a name holding the replacement character is cleared, and on Windows refused', (t) => {
   // On Windows the runtime leaves the replacement character in each name it cannot
   // decode, so a name holding it may not be the name on disk, and a genuine one is
   // refused the same way. Elsewhere each name is listed as its bytes, so it is the name.
   const root = repo();
   const target = path.join(root, 'out');
   fs.mkdirSync(target);
   fs.writeFileSync(path.join(target, 'keep.txt'), 'keep\n');
   const replaced = path.join(target, 'a\uFFFD');
   try {
      fs.mkdirSync(replaced);
   } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EILSEQ') throw e;
      t.skip(`the platform refuses a name holding the replacement character (${code})`);
      return;
   }
   fs.writeFileSync(path.join(replaced, 'inner.txt'), 'inner\n');
   const before = listing(target);
   if (WINDOWS) {
      assert.deepEqual(rmGuarded(root, target, null), UNRESOLVABLE);
      assert.deepEqual(listing(target), before, 'nothing was removed');
   } else {
      assert.deepEqual(rmGuarded(root, target, null), { ok: true });
      assert.equal(fs.existsSync(target), false, 'the target was cleared');
   }
});

// The child makes the scan's listing of the standing target throw `ENOENT` once, as
// the runtime's own `lstat` of an entry whose type the listing does not carry would,
// through the same replacement of the module's filesystem entry points.
const LISTING_FAILS = String.raw`
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spec = JSON.parse(process.env.LEJI_FSX_LISTING_FAILS);
const readdir = fs.default.readdirSync;
let thrown = false;
fs.default.readdirSync = function (...args) {
   if (!thrown && args[0] === spec.target) {
      thrown = true;
      const e = new Error("ENOENT: no such file or directory, lstat '" + spec.target + "'");
      e.code = 'ENOENT';
      e.syscall = 'lstat';
      throw e;
   }
   return readdir.apply(this, args);
};
syncBuiltinESMExports();
const fsx = await import(spec.fsx);
let verdict;
try {
   verdict = fsx.rmGuarded(spec.R, spec.target, null);
} catch (e) {
   verdict = { threw: String(e) };
}
console.log(JSON.stringify({ verdict, thrown }));
`;

test('guarded clear: a listing that fails while the target stands refuses the clear', () => {
   const root = repo();
   const target = path.join(root, 'out');
   fs.mkdirSync(path.join(target, 'a'), { recursive: true });
   fs.writeFileSync(path.join(target, 'a', 'inner.txt'), 'inner\n');
   fs.writeFileSync(path.join(target, 'keep'), 'keep\n');
   const before = listing(target);
   const spec = { R: root, target, fsx: new URL('../dist/lib/fsx.js', import.meta.url).href };
   const r = spawnSync(process.execPath, ['--input-type=module', '-e', LISTING_FAILS], {
      env: { ...process.env, LEJI_FSX_LISTING_FAILS: JSON.stringify(spec) },
      encoding: 'utf8',
      timeout: CHILD_DEADLINE_MS,
   });
   assert.equal(r.error, undefined, `the child was killed at the ${CHILD_DEADLINE_MS / 1000}-second deadline`);
   assert.equal(r.status, 0, `the child failed: ${r.stderr}`);
   const { verdict, thrown } = JSON.parse(r.stdout.trim().split('\n').pop()!) as {
      verdict: unknown;
      thrown: boolean;
   };
   assert.equal(thrown, true, "the child made the scan's listing of the target throw");
   assert.deepEqual(verdict, UNRESOLVABLE);
   assert.deepEqual(listing(target), before, 'nothing was removed');
});

test('location form: the placement says why a path has no location', () => {
   const placed = (root: string, abs: string): unknown =>
      (exported.placedUnderRoot as (root: string, abs: string) => unknown)(root, abs);
   const root = repo();
   const away = outside();
   fs.mkdirSync(path.join(root, 'docs'));
   fs.writeFileSync(path.join(root, 'docs', 'a.md'), 'a\n');
   fs.symlinkSync(away, path.join(root, 'out'));
   const cases: [string, unknown][] = [
      ['docs/a.md', { outcome: 'inside', location: path.join(root, 'docs', 'a.md'), absent: false }],
      ['docs/gone.md', { outcome: 'inside', location: path.join(root, 'docs', 'gone.md'), absent: true }],
      ['out/x.md', { outcome: 'escapes' }],
   ];
   for (const [rel, want] of cases) {
      const abs = path.join(root, ...rel.split('/'));
      assert.deepEqual(placed(root, abs), want, rel);
      const location = (want as { location?: string }).location ?? null;
      assert.equal(locate(root, abs), location, `${rel}: the location form agrees`);
   }
});

test('location form: a step the walk cannot take is unsettled', { skip: POSIX_ONLY || AS_ROOT }, () => {
   const root = repo();
   fs.mkdirSync(path.join(root, 'shut'));
   fs.symlinkSync(path.join('shut', 'hop.md'), path.join(root, 'via.md'));
   fs.chmodSync(path.join(root, 'shut'), 0o000);
   try {
      const abs = path.join(root, 'via.md');
      assert.deepEqual((exported.placedUnderRoot as (root: string, abs: string) => unknown)(root, abs), {
         outcome: 'unsettled',
      });
      assert.equal(locate(root, abs), null, 'the location form gives none');
   } finally {
      fs.chmodSync(path.join(root, 'shut'), 0o700);
   }
});

test("location form: what stands at a path's own name, a link there followed", () => {
   const standsAt = exported.entryUnderRoot as (root: string, abs: string) => unknown;
   const root = repo();
   const away = outside();
   fs.mkdirSync(path.join(root, 'docs'));
   fs.writeFileSync(path.join(root, 'docs', 'a.md'), 'a\n');
   const links: Record<string, string> = {
      out: away,
      'to-file.md': path.join('docs', 'a.md'),
      'to-folder.md': 'docs',
      'to-nothing.md': path.join('docs', 'gone.md'),
      'to-outside.md': path.join(away, 'gone.md'),
      'to-itself.md': 'to-itself.md',
      'below-a-file.md': path.join('docs', 'a.md', 'b.md'),
   };
   for (const [rel, target] of Object.entries(links)) fs.symlinkSync(target, path.join(root, rel));
   const at = (...names: string[]): string => path.join(root, ...names);
   const cases: [string, unknown][] = [
      ['docs/gone.md', null],
      ['gone/a.md', null],
      ['out/a.md', null],
      ['docs/a.md', { kind: 'file', location: at('docs', 'a.md') }],
      ['docs', { kind: 'dir', location: at('docs') }],
      ['to-file.md', { kind: 'file', location: at('docs', 'a.md') }],
      ['to-folder.md', { kind: 'dir', location: at('docs') }],
      ['to-nothing.md', { kind: 'absent', location: at('docs', 'gone.md') }],
      ['to-outside.md', { kind: 'escapes' }],
      ['to-itself.md', { kind: 'unreachable' }],
      ['below-a-file.md', { kind: 'unreachable' }],
   ];
   for (const [rel, want] of cases) assert.deepEqual(standsAt(root, at(...rel.split('/'))), want, rel);
   assert.equal(standsAt(at('nowhere'), at('nowhere', 'a.md')), null, 'a root that does not stand');
});

test(
   'location form: a link that a failed lookup stops is told apart from one that can reach nothing',
   { skip: POSIX_ONLY || AS_ROOT },
   () => {
      const standsAt = exported.entryUnderRoot as (root: string, abs: string) => unknown;
      const root = repo();
      fs.mkdirSync(path.join(root, 'shut'));
      fs.symlinkSync(path.join('shut', 'hop.md'), path.join(root, 'via.md'));
      fs.chmodSync(path.join(root, 'shut'), 0o000);
      try {
         assert.deepEqual(standsAt(root, path.join(root, 'via.md')), { kind: 'unsettled' });
         assert.equal(standsAt(root, path.join(root, 'shut', 'hop.md')), null, 'nor is a name in the folder looked at');
      } finally {
         fs.chmodSync(path.join(root, 'shut'), 0o700);
      }
   },
);

test('location form: a loop, or a chain past the hop budget, is unplaceable', () => {
   const root = repo();
   fs.symlinkSync('two.md', path.join(root, 'one.md'));
   fs.symlinkSync('one.md', path.join(root, 'two.md'));
   // 256 links, one more than the walk follows, ending at a file.
   fs.writeFileSync(path.join(root, 'end.md'), 'end\n');
   const hop = (i: number): string => `l${String(i).padStart(3, '0')}.md`;
   for (let i = 0; i < 256; i++) fs.symlinkSync(i === 255 ? 'end.md' : hop(i + 1), path.join(root, hop(i)));
   for (const rel of ['one.md', hop(0)]) {
      const abs = path.join(root, rel);
      assert.deepEqual(
         (exported.placedUnderRoot as (root: string, abs: string) => unknown)(root, abs),
         { outcome: 'unplaceable' },
         rel,
      );
      assert.equal(locate(root, abs), null, `${rel}: the location form gives none`);
   }
   assert.deepEqual(
      (exported.placedUnderRoot as (root: string, abs: string) => unknown)(root, path.join(root, hop(1))),
      { outcome: 'inside', location: path.join(root, 'end.md'), absent: false },
      'a chain of 255 links is followed',
   );
});
