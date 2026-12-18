import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadManifest, statusReport, validateLayer } from '../dist/index.js';
import { resolveCategoryAssignments } from '../dist/lib/layer.js';
import { copyTree } from './helpers/copytree.ts';

// A directory entry whose directory holds only a README is not empty when the same
// index lists a README file under it: that README's own file selector governs it.
// Each case edits a temp copy of a fixture layer; links are planted after the copy,
// so no copy helper ever meets a symlink.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const temps: string[] = [];

function tmpdir(prefix: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function copyFixture(name: string, dest = tmpdir('leji-readme-')): string {
   copyTree(path.join(repoRoot, 'fixtures', name), dest);
   return dest;
}

/** Write an index file holding one `leji-index` block that lists `entries` in order. */
function writeIndex(dir: string, rel: string, title: string, entries: string[]): void {
   const block = entries.map((e) => `- path: ${e}\n`).join('');
   fs.writeFileSync(path.join(dir, rel), `# ${title}\n\n\`\`\`leji-index\n${block}\`\`\`\n`);
}

function writeFile(dir: string, rel: string, text: string): void {
   const at = path.join(dir, rel);
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.writeFileSync(at, text);
}

function findingsOf(dir: string, rule: string) {
   return validateLayer(dir).findings.filter((f) => f.rule === rule);
}

function manifestOf(dir: string) {
   const { manifest } = loadManifest(dir);
   assert.ok(manifest, 'the temp layer loads');
   return manifest;
}

const DOMAIN_INDEX = 'docs/context/domain.md';

test('index-entry-empty: a README governed by another index does not count', () => {
   const dir = copyFixture('valid-minimal-core');
   const manifestPath = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   m.categories.domain.indexes = [DOMAIN_INDEX, 'docs/context/domain-2.md'];
   fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2) + '\n');
   writeFile(dir, 'docs/domain/journeys/README.md', '# Journeys\n');
   writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/overview.md', 'docs/domain/journeys/']);
   writeIndex(dir, 'docs/context/domain-2.md', 'Domain 2', ['docs/domain/journeys/README.md']);
   assert.deepEqual(
      findingsOf(dir, 'index-entry-empty').map((f) => f.path),
      [DOMAIN_INDEX],
   );
   // Governed by the other index, so it leaves the skipped report: the two rules differ in scope.
   assert.deepEqual(statusReport(dir, manifestOf(dir)).skippedReadmes, []);
});

test('index-entry-empty: a nested README listed before its directory counts', () => {
   const dir = copyFixture('valid-minimal-core');
   writeFile(dir, 'docs/domain/lifecycle/a/README.md', '# A\n');
   writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/lifecycle/a/README.md', 'docs/domain/lifecycle/']);
   assert.deepEqual(findingsOf(dir, 'index-entry-empty'), []);
   const a = resolveCategoryAssignments(dir, manifestOf(dir)).assignments.get('docs/domain/lifecycle/a/README.md');
   assert.equal(a?.category, 'domain');
   assert.equal(a?.order, 0);
});

test('index-entry-empty: the readme-governed fixture keeps assignments, shadowing and skipped READMEs', () => {
   const dir = copyFixture('valid-directory-entry-readme-governed');
   assert.deepEqual(
      findingsOf(dir, 'index-entry-empty').map((f) => ({ rule: f.rule, severity: f.severity, path: f.path })),
      [{ rule: 'index-entry-empty', severity: 'warning', path: DOMAIN_INDEX }],
   );
   const manifest = manifestOf(dir);
   const report = statusReport(dir, manifest);
   assert.deepEqual(report.shadowed, []);
   assert.deepEqual(report.skippedReadmes, [{ indexFile: DOMAIN_INDEX, path: 'docs/domain/specs/README.md' }]);
   const { assignments } = resolveCategoryAssignments(dir, manifest);
   assert.equal(assignments.get('docs/domain/journeys/README.md')?.category, 'domain');
});

test('index-entry-empty: a README listed with a ./ segment counts and is not reported skipped', () => {
   const dir = copyFixture('valid-minimal-core');
   writeFile(dir, 'docs/domain/journeys/README.md', '# Journeys\n');
   writeIndex(dir, DOMAIN_INDEX, 'Domain context', [
      'docs/domain/overview.md',
      'docs/domain/journeys/',
      'docs/domain/journeys/./README.md',
   ]);
   assert.deepEqual(findingsOf(dir, 'index-entry-empty'), []);
   assert.deepEqual(findingsOf(dir, 'index-file-parse'), [], 'the parser keeps the spelling');
   const manifest = manifestOf(dir);
   // The file entry governs the README under its authored spelling.
   const a = resolveCategoryAssignments(dir, manifest).assignments.get('docs/domain/journeys/./README.md');
   assert.equal(a?.category, 'domain');
   // The walk reports the canonical spelling as skipped; the folded key meets it.
   assert.deepEqual(statusReport(dir, manifest).skippedReadmes, []);
});

test('index-entry-empty: a symlinked README listed explicitly counts', () => {
   const dir = copyFixture('valid-minimal-core');
   fs.mkdirSync(path.join(dir, 'docs', 'domain', 'journeys'));
   fs.symlinkSync('../overview.md', path.join(dir, 'docs', 'domain', 'journeys', 'README.md'));
   writeIndex(dir, DOMAIN_INDEX, 'Domain context', [
      'docs/domain/overview.md',
      'docs/domain/journeys/',
      'docs/domain/journeys/README.md',
   ]);
   // The stat follows the contained link to a regular file.
   assert.deepEqual(findingsOf(dir, 'index-entry-empty'), []);
   assert.deepEqual(findingsOf(dir, 'index-entry-missing'), []);
   const manifest = manifestOf(dir);
   // The file entry follows the link too.
   const a = resolveCategoryAssignments(dir, manifest).assignments.get('docs/domain/journeys/README.md');
   assert.equal(a?.category, 'domain');
   // The walk never sees the link, which is why the decision cannot read the walk.
   assert.deepEqual(statusReport(dir, manifest).skippedReadmes, []);
});

test('index-entry-empty: a directory named README.md listed under the entry does not count', () => {
   const dir = copyFixture('valid-minimal-core');
   writeFile(dir, 'docs/domain/journeys/README.md/.gitkeep', '');
   writeIndex(dir, DOMAIN_INDEX, 'Domain context', [
      'docs/domain/overview.md',
      'docs/domain/journeys/',
      'docs/domain/journeys/README.md',
   ]);
   const parent = findingsOf(dir, 'index-entry-empty').filter(
      (f) => f.path === DOMAIN_INDEX && f.message === 'directory entry "docs/domain/journeys/" contains no markdown',
   );
   assert.equal(parent.length, 1, 'the listed path is a directory, so nothing is governed under the parent');
});

test('index-entry-empty: a listed README whose link escapes the root does not count', () => {
   const parent = tmpdir('leji-readme-escape-');
   const dir = copyFixture('valid-minimal-core', path.join(parent, 'layer'));
   const outside = path.join(parent, 'outside-readme.md');
   fs.writeFileSync(outside, '# Outside\n');
   const link = path.join(dir, 'docs', 'domain', 'journeys', 'README.md');
   fs.mkdirSync(path.dirname(link));
   fs.symlinkSync(path.relative(path.dirname(link), outside), link);
   writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/journeys/', 'docs/domain/journeys/README.md']);
   assert.deepEqual(
      findingsOf(dir, 'index-entry-empty').map((f) => f.path),
      [DOMAIN_INDEX],
   );
   const escapes = findingsOf(dir, 'index-entry-missing').filter(
      (f) => f.path === DOMAIN_INDEX && f.message.includes('escapes the layer root'),
   );
   assert.equal(escapes.length, 1);
});

test('index-entry-empty: a listed README its own entry does not accept does not count', () => {
   // Each spelling folds to an existing README, but its own file entry tests the authored
   // path for the case-sensitive `.md` suffix and refuses it, so nothing governs the README.
   // The file is created under the listed name, which a case-insensitive volume needs.
   for (const [file, listed] of [
      ['docs/domain/journeys/README.md', 'docs/domain/journeys/README.md/.'],
      ['docs/domain/journeys/README.MD', 'docs/domain/journeys/README.MD'],
   ]) {
      const dir = copyFixture('valid-minimal-core');
      writeFile(dir, file, '# Journeys\n');
      writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/overview.md', 'docs/domain/journeys/', listed]);
      assert.deepEqual(
         findingsOf(dir, 'index-entry-empty').map((f) => ({ path: f.path, message: f.message })),
         [{ path: DOMAIN_INDEX, message: 'directory entry "docs/domain/journeys/" contains no markdown' }],
         listed,
      );
      assert.deepEqual(
         findingsOf(dir, 'index-entry-not-markdown').map((f) => ({ path: f.path, message: f.message })),
         [{ path: DOMAIN_INDEX, message: `entry "${listed}" is not a markdown file` }],
         listed,
      );
   }
});

test("index-entry-not-markdown: a slashed entry gets its slash-less spelling's finding", async (t) => {
   // The filesystem tests read the entry's folded spelling, as the Python and Go path joins do, so a
   // trailing separator changes no verdict; only the authored-spelling `.md` test refuses `x.md/`.
   const byRule = (dir: string, rule: string) =>
      findingsOf(dir, rule).map((f) => ({ path: f.path, message: f.message }));
   const notMarkdown = (listed: string) => [
      { path: DOMAIN_INDEX, message: `entry "${listed}" is not a markdown file` },
   ];
   /** A temp layer at `<parent>/layer`, with `<parent>/outside` for the links that leave it. */
   function escapeBox(): { dir: string; parent: string; outside: string } {
      const parent = tmpdir('leji-readme-escape-');
      const dir = copyFixture('valid-minimal-core', path.join(parent, 'layer'));
      return { dir, parent, outside: path.join(parent, 'outside') };
   }

   for (const listed of ['docs/domain/journeys/README.md/', 'docs/domain/journeys/README.md//']) {
      await t.test(`a slashed README is not markdown and its directory still warns: ${listed}`, () => {
         const dir = copyFixture('valid-minimal-core');
         writeFile(dir, 'docs/domain/journeys/README.md', '# Journeys\n');
         writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/overview.md', 'docs/domain/journeys/', listed]);
         assert.deepEqual(byRule(dir, 'index-entry-not-markdown'), notMarkdown(listed));
         assert.deepEqual(byRule(dir, 'index-entry-empty'), [
            { path: DOMAIN_INDEX, message: 'directory entry "docs/domain/journeys/" contains no markdown' },
         ]);
         assert.deepEqual(byRule(dir, 'index-entry-missing'), []);
      });
   }

   await t.test('a slashed markdown file is not markdown, and its plain entry still assigns it', () => {
      const dir = copyFixture('valid-minimal-core');
      const listed = 'docs/domain/overview.md/';
      writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/overview.md', listed]);
      assert.deepEqual(byRule(dir, 'index-entry-not-markdown'), notMarkdown(listed));
      assert.deepEqual(byRule(dir, 'index-entry-missing'), []);
      const a = resolveCategoryAssignments(dir, manifestOf(dir)).assignments.get('docs/domain/overview.md');
      assert.equal(a?.category, 'domain');
   });

   await t.test('a slashed non-markdown file is not markdown', () => {
      const dir = copyFixture('valid-minimal-core');
      const listed = 'docs/domain/notes.txt/';
      writeFile(dir, 'docs/domain/notes.txt', 'not markdown\n');
      writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/overview.md', listed]);
      assert.deepEqual(byRule(dir, 'index-entry-not-markdown'), notMarkdown(listed));
      assert.deepEqual(byRule(dir, 'index-entry-missing'), []);
   });

   for (const listed of ['docs/domain/journeys/README.md', 'docs/domain/journeys/README.md/']) {
      await t.test(`a dangling link out of the root escapes: ${listed}`, () => {
         // The link's parent is a real directory, so its target resolves outside on either reading.
         const { dir, parent } = escapeBox();
         const link = path.join(dir, 'docs', 'domain', 'journeys', 'README.md');
         fs.mkdirSync(path.dirname(link));
         fs.symlinkSync(path.relative(path.dirname(link), path.join(parent, 'missing-readme.md')), link);
         writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/overview.md', 'docs/domain/journeys/', listed]);
         assert.deepEqual(byRule(dir, 'index-entry-missing'), [
            { path: DOMAIN_INDEX, message: `entry "${listed}" escapes the layer root` },
         ]);
         assert.deepEqual(byRule(dir, 'index-entry-not-markdown'), []);
         assert.deepEqual(byRule(dir, 'index-entry-empty'), [
            { path: DOMAIN_INDEX, message: 'directory entry "docs/domain/journeys/" contains no markdown' },
         ]);
      });
   }

   // Only equality with the plain spelling is asserted here, never a verdict, so a resolver change
   // that moves a plain spelling's verdict moves its slashed spellings with it and breaks nothing.
   const topologies: { name: string; entry: string; covers?: string; plant(dir: string, outside: string): void }[] = [
      {
         name: 'a self-dangling link',
         entry: 'docs/domain/sd.md',
         plant: (dir) => fs.symlinkSync('missing/../sd.md', path.join(dir, 'docs', 'domain', 'sd.md')),
      },
      {
         name: 'a dangling relative link under a contained link to an outside directory',
         entry: 'docs/domain/alias/end',
         plant: (dir, outside) => {
            fs.mkdirSync(path.join(outside, 'd'), { recursive: true });
            fs.symlinkSync(path.join(outside, 'd'), path.join(dir, 'docs', 'domain', 'alias'));
            fs.symlinkSync('../absent.md', path.join(outside, 'd', 'end'));
         },
      },
      {
         name: 'a dangling absolute link back inside, under the same outside directory',
         entry: 'docs/domain/alias/back',
         plant: (dir, outside) => {
            fs.mkdirSync(path.join(outside, 'd'), { recursive: true });
            fs.symlinkSync(path.join(outside, 'd'), path.join(dir, 'docs', 'domain', 'alias'));
            fs.symlinkSync(path.join(dir, 'docs', 'domain', 'missing.md'), path.join(outside, 'd', 'back'));
         },
      },
      {
         name: 'a link to a contained directory',
         entry: 'docs/domain/ld',
         covers: 'docs/domain/ld/x.md',
         plant: (dir) => {
            writeFile(dir, 'docs/domain/d/x.md', '# x\n');
            fs.symlinkSync('d', path.join(dir, 'docs', 'domain', 'ld'));
         },
      },
   ];
   for (const { name, entry, covers, plant } of topologies) {
      await t.test(`a slashed spelling gets the plain spelling's findings: ${name}`, () => {
         const run = (listed: string) => {
            const { dir, outside } = escapeBox();
            plant(dir, outside);
            writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/overview.md', listed]);
            if (covers) {
               const a = resolveCategoryAssignments(dir, manifestOf(dir)).assignments.get(covers);
               assert.equal(a?.category, 'domain', listed);
            }
            return validateLayer(dir)
               .findings.filter((f) => f.path === DOMAIN_INDEX && f.rule.startsWith('index-entry-'))
               .map((f) => ({ rule: f.rule, severity: f.severity, path: f.path, message: f.message }));
         };
         const plain = run(entry);
         for (const listed of [`${entry}/`, `${entry}//`]) {
            const respelled = plain.map((f) => ({ ...f, message: f.message.split(`"${entry}"`).join(`"${listed}"`) }));
            assert.deepEqual(run(listed), respelled, listed);
         }
      });
   }

   for (const listed of ['docs/domain/fifo', 'docs/domain/fifo/', 'docs/domain/fifo//']) {
      await t.test(
         `a FIFO is neither a file nor a directory: ${listed}`,
         { skip: process.platform === 'win32' },
         () => {
            const dir = copyFixture('valid-minimal-core');
            // Made and listed, never opened: a write to it would block.
            assert.equal(spawnSync('mkfifo', [path.join(dir, 'docs', 'domain', 'fifo')]).status, 0, 'mkfifo');
            writeIndex(dir, DOMAIN_INDEX, 'Domain context', ['docs/domain/overview.md', listed]);
            assert.deepEqual(byRule(dir, 'index-entry-missing'), [
               { path: DOMAIN_INDEX, message: `entry "${listed}" is neither a file nor a directory` },
            ]);
            assert.deepEqual(byRule(dir, 'index-entry-not-markdown'), []);
         },
      );
   }
});
