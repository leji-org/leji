import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkIndex, conformanceReport, loadManifest, validateLayer } from '../dist/index.js';
import { type Seed, initRepository, materialize } from './helpers/seeds.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const fixturesDir = path.join(repoRoot, 'fixtures');

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The tree a fixture's blocks are matched against: the fixture in place when it
 * declares no seeds, otherwise a working copy with every seed applied. `validate` and
 * `conformance` both ask whether the layer is in a git repository, and a copy under the
 * temp directory is in none, so the copy is made a repository of its own. Nothing in
 * it is committed: no fixture outcome may rest on a commit. */
function fixtureTree(name: string, seeds: Seed[]): string {
   const source = path.join(fixturesDir, name);
   if (seeds.length === 0) return source;
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-fixture-'));
   temps.push(dir);
   materialize(source, seeds, dir);
   initRepository(dir);
   return dir;
}

interface ExpectedFinding {
   rule: string;
   severity: string;
   path: string;
   message?: string;
}

const triple = (f: { rule: string; severity: string; path?: string }) => `${f.path ?? ''}|${f.rule}|${f.severity}`;

// When an expected finding pins a `message`, also compare the message text;
// otherwise the path|rule|severity triple is the contract.
const key = (f: { rule: string; severity: string; path?: string; message?: string }, withMessage: boolean) =>
   withMessage ? `${triple(f)}|${f.message ?? ''}` : triple(f);

for (const name of fs.readdirSync(fixturesDir).sort()) {
   const dir = path.join(fixturesDir, name);
   const expectedFile = path.join(dir, 'expected.json');
   if (!fs.existsSync(expectedFile)) continue;
   const expected = JSON.parse(fs.readFileSync(expectedFile, 'utf8'));
   const seeds: Seed[] = expected.seeds ?? [];

   test(`fixture ${name}: validate`, () => {
      const tree = fixtureTree(name, seeds);
      const result = validateLayer(tree);
      const wantFindings = expected.validate.findings as ExpectedFinding[];
      const got = result.findings.map(triple).sort();
      const want = wantFindings.map(triple).sort();
      assert.deepEqual(got, want, `findings mismatch for ${name}`);
      // When an expected finding pins a `message`, assert a matching actual
      // finding carries that exact message too (path|rule|severity + message).
      for (const wf of wantFindings) {
         if (wf.message === undefined) continue;
         const match = result.findings.some((af) => key(af, true) === key(wf, true));
         assert.ok(match, `message mismatch for ${name}: ${key(wf, true)}`);
      }
      const exit = result.findings.some((f) => f.severity === 'error') ? 1 : 0;
      assert.equal(exit, expected.validate.exit, `exit code mismatch for ${name}`);
   });

   if (expected.conformance) {
      test(`fixture ${name}: conformance`, () => {
         const tree = fixtureTree(name, seeds);
         const result = conformanceReport(tree);
         assert.equal(result.claimedLevel ?? 'none', expected.conformance.claimedLevel);
         assert.equal(result.verifiedLevel ?? 'none', expected.conformance.verifiedLevel);
         const exit = result.findings.some((f) => f.severity === 'error') ? 1 : 0;
         assert.equal(exit, expected.conformance.exit);
      });
   }

   if (expected.indexCheck) {
      test(`fixture ${name}: index --check`, () => {
         const tree = fixtureTree(name, seeds);
         const { manifest } = loadManifest(tree);
         assert.ok(manifest, 'manifest must load for indexCheck fixtures');
         const result = checkIndex(tree, manifest!);
         assert.equal(result.stale ?? true, expected.indexCheck.stale);
         const exit = result.findings.some((f) => f.severity === 'error') ? 1 : 0;
         assert.equal(exit, expected.indexCheck.exit);
      });
   }
}

// The two refusal tests each build a fixture beside a file and a directory outside it,
// so a link can point out of the fixture as well as within it.
test('seeded copy refuses a fixture that carries a symbolic link', () => {
   const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-fixture-refusal-'));
   temps.push(root);
   const fixture = path.join(root, 'fixture');
   for (const dir of ['outside-dir', 'fixture/d/.leji', 'fixture/.leji-seed', 'dest']) {
      fs.mkdirSync(path.join(root, ...dir.split('/')), { recursive: true });
   }
   for (const file of ['outside.md', 'outside-dir/x.md', 'fixture/a.md', 'fixture/d/b.md', 'fixture/.leji-seed/s.md']) {
      fs.writeFileSync(path.join(root, ...file.split('/')), `${path.basename(file)}\n`);
   }
   const links: [string, string][] = [
      ['.git', '../outside-dir'],
      ['rel-file', 'a.md'],
      ['rel-dir', 'd'],
      ['d/up', '..'],
      ['rel-out-file', '../outside.md'],
      ['rel-out-dir', '../outside-dir'],
      ['abs-file', path.join(fixture, 'a.md')],
      ['abs-out-dir', path.join(root, 'outside-dir')],
      ['dangling', 'missing.md'],
      ['d/.leji/inner', '../b.md'],
   ];
   for (const [at, target] of links) fs.symlinkSync(target, path.join(fixture, ...at.split('/')));
   const dest = path.join(root, 'dest');
   assert.throws(() => materialize(fixture, [{ from: '.leji-seed', to: '.leji' }], dest), {
      name: 'AssertionError',
      message:
         'a fixture that declares seeds carries regular files and directories only, and no .git at its root; refused: .git, abs-file, abs-out-dir, d/.leji/inner, d/up, dangling, rel-dir, rel-file, rel-out-dir, rel-out-file',
   });
   assert.deepEqual(fs.readdirSync(dest), [], 'the refusal comes before any copy');
});

test('seeded copy refuses a fixture that carries its own .git', () => {
   const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-fixture-refusal-'));
   temps.push(root);
   const fixture = path.join(root, 'fixture');
   for (const dir of ['outside-dir', 'fixture/d', 'fixture/.leji-seed', 'fixture/.git', 'fixture/sub/.git', 'dest']) {
      fs.mkdirSync(path.join(root, ...dir.split('/')), { recursive: true });
   }
   for (const file of ['outside.md', 'outside-dir/x.md', 'fixture/a.md', 'fixture/d/b.md', 'fixture/.leji-seed/s.md']) {
      fs.writeFileSync(path.join(root, ...file.split('/')), `${path.basename(file)}\n`);
   }
   fs.writeFileSync(path.join(fixture, '.git', 'HEAD'), 'ref: refs/heads/main\n');
   fs.symlinkSync('../../outside-dir', path.join(fixture, '.git', 'hooks'));
   fs.symlinkSync('../../a.md', path.join(fixture, 'sub', '.git', 'link'));
   const dest = path.join(root, 'dest');
   assert.throws(() => materialize(fixture, [{ from: '.leji-seed', to: '.leji' }], dest), {
      name: 'AssertionError',
      message:
         'a fixture that declares seeds carries regular files and directories only, and no .git at its root; refused: .git, sub/.git/link',
   });
   assert.deepEqual(fs.readdirSync(dest), [], 'the refusal comes before any copy');
});
