import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { copyTree } from './copytree.ts';
import { snapshotTree } from './snapshot.ts';

/** One declared seed: a committed directory whose contents become `to` in the copy. */
export interface Seed {
   from: string;
   to: string;
}

/** The entries a seeded fixture may not carry: a root `.git` of any kind, which the
 * snapshot walk skips as scaffolding and so is looked up by name, then every
 * non-regular entry the walk reports, in its order. */
function refusedEntries(root: string): string[] {
   const refused = fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false }) === undefined ? [] : ['.git'];
   for (const line of snapshotTree(root)) {
      if (line.endsWith('\tnon-regular')) refused.push(line.slice(0, -'\tnon-regular'.length));
   }
   return refused;
}

/**
 * Refuse a fixture that declares seeds unless it carries regular files and directories
 * only, and no `.git` at its root. No copy in a temp directory reads every link as the
 * fixture in place does: a link kept as written resolves a relative target that leaves
 * the fixture against the temp directory, a link rewritten to an absolute target reads
 * the unseeded source, and a link followed is no longer a link. A root `.git` stands
 * where a working copy's own repository goes. Called on the source fixture before
 * anything is copied, so a refusal leaves nothing behind.
 */
export function assertSeedableFixture(source: string): void {
   const refused = refusedEntries(source);
   assert.ok(
      refused.length === 0,
      'a fixture that declares seeds carries regular files and directories only, and no .git at its root; refused: ' +
         refused.join(', '),
   );
}

/** A fixture-declared path, as the README fixes it: repository-root-relative POSIX,
 * normalized, no `..` segment, never absolute. A violation is a harness error:
 * the fixture is the contract, so a malformed one fails loudly rather than being
 * repaired here. */
function fixtureRel(value: string, what: string): string {
   assert.ok(!path.posix.isAbsolute(value), `${what} must be relative: ${value}`);
   const normalized = path.posix.normalize(value).replace(/\/+$/, '');
   assert.equal(normalized, value.replace(/\/+$/, ''), `${what} must be normalized: ${value}`);
   assert.ok(!normalized.split('/').includes('..'), `${what} must not escape the fixture: ${value}`);
   return normalized;
}

/** Copy a committed seed's CONTENTS into `to`, which the harness creates. Regular
 * files and directories only: a symlink anywhere inside a seed is a harness error,
 * and no seed file is ever executed, so modes stay the platform's default. */
function copySeed(from: string, to: string): void {
   fs.mkdirSync(to, { recursive: true });
   for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      assert.ok(!entry.isSymbolicLink(), `seed carries a symlink: ${path.join(from, entry.name)}`);
      const src = path.join(from, entry.name);
      const dest = path.join(to, entry.name);
      if (entry.isDirectory()) {
         assert.ok(
            entry.name !== '.leji' && entry.name !== 'dist',
            `seed path component "${entry.name}" is gitignored at any depth; spell it under the seed name`,
         );
         copySeed(src, dest);
      } else {
         assert.ok(entry.isFile(), `seed carries a non-regular file: ${src}`);
         fs.copyFileSync(src, dest);
      }
   }
}

/** Fill `dir`, an existing empty directory, with a copy of the fixture at `source` and
 * every declared seed applied in array order. It creates no temp directory, so the
 * caller owns the copy's lifetime. */
export function materialize(source: string, seeds: Seed[], dir: string): void {
   assertSeedableFixture(source);
   copyTree(source, dir);
   const targets: string[] = [];
   for (const seed of seeds) {
      const from = fixtureRel(seed.from, 'seed.from');
      const to = fixtureRel(seed.to, 'seed.to');
      const toAbs = path.join(dir, ...to.split('/'));
      // A pre-existing target means the working copy is not what the harness thinks
      // it is; overlapping targets are a fixture-authoring error, not something to
      // resolve by ordering.
      assert.ok(!fs.existsSync(toAbs), `seed target already exists: ${to}`);
      for (const other of targets) {
         assert.ok(to !== other && !to.startsWith(other + '/'), `seed targets overlap: ${to} and ${other}`);
      }
      targets.push(to);
      copySeed(path.join(dir, ...from.split('/')), toAbs);
   }
}

/** Make `dir` a git repository of its own, with nothing added or committed. A failure
 * throws with git's own message. */
export function initRepository(dir: string): void {
   execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: ['ignore', 'ignore', 'pipe'] });
}
