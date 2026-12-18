import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkIndex, conformanceReport, loadManifest, validateLayer } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';

// Wherever an existence test and a containment test can disagree about a path, the
// containment answer wins: a link that leaves the root is reported as the escape,
// whatever stands at its target. Each case plants its link in a temp copy of the
// minimal layer, so no copy helper ever meets a symlink.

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

function minimalLayer(): string {
   const dir = tmpdir('leji-contain-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   return dir;
}

/** Replace whatever stands at `rel` with a symlink to `target`. */
function link(dir: string, rel: string, target: string): void {
   const at = path.join(dir, rel);
   fs.rmSync(at, { recursive: true, force: true });
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.symlinkSync(target, at);
}

/** A target outside the layer root that is never created. */
function missingOutside(name: string): string {
   return path.join(tmpdir('leji-contain-out-'), name);
}

function setManifest(dir: string, edit: (m: Record<string, unknown>) => void): void {
   const p = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(p, 'utf8'));
   edit(m);
   fs.writeFileSync(p, JSON.stringify(m, null, 2) + '\n');
}

const rulesAt = (findings: { rule: string; path?: string }[], rel: string): string[] =>
   findings.filter((f) => f.path === rel).map((f) => f.rule);

test('containment-first: a dangling leji.json outside the root is manifest-parse, inside is manifest-missing', () => {
   const out = minimalLayer();
   link(out, 'leji.json', missingOutside('leji.json'));
   assert.deepEqual(
      loadManifest(out).findings.map((f) => f.rule),
      ['manifest-parse'],
   );

   const inside = minimalLayer();
   link(inside, 'leji.json', 'never-created.json');
   assert.deepEqual(
      loadManifest(inside).findings.map((f) => f.rule),
      ['manifest-missing'],
   );
});

test('containment-first: a dangling stored index outside the root is artifact-parse and stale, inside is index-required', () => {
   const out = minimalLayer();
   link(out, 'docs/context-index.json', missingOutside('context-index.json'));
   const outCheck = checkIndex(out, loadManifest(out).manifest!);
   assert.deepEqual(
      outCheck.findings.map((f) => f.rule),
      ['artifact-parse'],
   );
   assert.equal(outCheck.stale, true);

   const inside = minimalLayer();
   link(inside, 'docs/context-index.json', 'never-created.json');
   const insideCheck = checkIndex(inside, loadManifest(inside).manifest!);
   assert.deepEqual(
      insideCheck.findings.map((f) => f.rule),
      ['index-required'],
   );
   assert.equal(insideCheck.stale, true);
});

test('containment-first: a boot profile dangling inside the root stays missing-declared-file', () => {
   const dir = minimalLayer();
   link(dir, 'docs/boot-profile.md', 'never-created.md');
   const rules = rulesAt(validateLayer(dir).findings, 'docs/boot-profile.md');
   assert.ok(rules.includes('missing-declared-file'), rules.join(', '));
   assert.ok(!rules.includes('path-escapes-root'), rules.join(', '));
});

test('containment-first: at indexed, a dangling changelog outside the root is artifact-parse, inside is changelog-required', () => {
   const rel = 'docs/context-changelog.json';

   const out = minimalLayer();
   setManifest(out, (m) => (m.conformance = { claimedLevel: 'indexed' }));
   link(out, rel, missingOutside('context-changelog.json'));
   const outRules = rulesAt(validateLayer(out).findings, rel);
   assert.ok(outRules.includes('artifact-parse'), outRules.join(', '));
   assert.ok(!outRules.includes('changelog-required'), outRules.join(', '));

   const inside = minimalLayer();
   setManifest(inside, (m) => (m.conformance = { claimedLevel: 'indexed' }));
   link(inside, rel, 'never-created.json');
   const insideRules = rulesAt(validateLayer(inside).findings, rel);
   assert.ok(insideRules.includes('changelog-required'), insideRules.join(', '));
   assert.ok(!insideRules.includes('artifact-parse'), insideRules.join(', '));
});

test('containment-first: a directory index entry linked outside the root is index-entry-missing, not index-entry-empty', () => {
   const dir = minimalLayer();
   const outsideDir = tmpdir('leji-contain-out-');
   fs.writeFileSync(path.join(outsideDir, 'overview.md'), '# Overview\n');
   link(dir, 'docs/domain', outsideDir);
   const atIndex = validateLayer(dir).findings.filter((f) => f.path === 'docs/context/domain.md');
   const missing = atIndex.filter((f) => f.rule === 'index-entry-missing');
   assert.equal(missing.length, 1, atIndex.map((f) => f.rule).join(', '));
   assert.equal(missing[0].severity, 'error');
   assert.match(missing[0].message, /escapes the layer root/);
   assert.ok(!atIndex.some((f) => f.rule === 'index-entry-empty'));
});

test('containment-first: loadManifest on a nonexistent root is manifest-missing', () => {
   const root = path.join(tmpdir('leji-contain-'), 'no-such-root');
   assert.deepEqual(
      loadManifest(root).findings.map((f) => f.rule),
      ['manifest-missing'],
   );
});

test('containment-first: an agents.default profile under docs/agents/ linked to an existing outside file is path-escapes-root', () => {
   const dir = minimalLayer();
   const outsideFile = path.join(tmpdir('leji-contain-out-'), 'core.md');
   fs.writeFileSync(outsideFile, '---\nid: core\nname: Core\nrole: core\npurpose: Outside the root.\n---\n\n# Core\n');
   setManifest(dir, (m) => (m.agents = { default: 'docs/agents/core.md' }));
   link(dir, 'docs/agents/core.md', outsideFile);
   const rules = rulesAt(validateLayer(dir).findings, 'docs/agents/core.md');
   assert.ok(rules.includes('path-escapes-root'), rules.join(', '));
   assert.ok(!rules.includes('missing-declared-file'), rules.join(', '));
});

test('containment-first: at core, a dangling stored index outside the root is artifact-parse, inside is silent', () => {
   const rel = 'docs/context-index.json';

   const out = minimalLayer();
   link(out, rel, missingOutside('context-index.json'));
   assert.deepEqual(rulesAt(validateLayer(out).findings, rel), ['artifact-parse']);

   const inside = minimalLayer();
   link(inside, rel, 'never-created.json');
   assert.deepEqual(rulesAt(validateLayer(inside).findings, rel), []);
});

test('containment-first: a category index linked outside the root is path-escapes-root, not category-index-missing', () => {
   const rel = 'docs/context/domain.md';

   const out = minimalLayer();
   link(out, rel, missingOutside('domain.md'));
   const outRules = rulesAt(validateLayer(out).findings, rel);
   assert.ok(outRules.includes('path-escapes-root'), outRules.join(', '));
   assert.ok(!outRules.includes('category-index-missing'), outRules.join(', '));

   const inside = minimalLayer();
   link(inside, rel, 'never-created.md');
   const insideRules = rulesAt(validateLayer(inside).findings, rel);
   assert.ok(insideRules.includes('category-index-missing'), insideRules.join(', '));
   assert.ok(!insideRules.includes('path-escapes-root'), insideRules.join(', '));
});

test("containment-first: conformance's changelog item fails as an escape on a dangling changelog outside the root", () => {
   const dir = minimalLayer();
   setManifest(dir, (m) => (m.conformance = { claimedLevel: 'indexed' }));
   link(dir, 'docs/context-changelog.json', missingOutside('context-changelog.json'));
   const item = conformanceReport(dir).items.find((i) => i.id === 'changelog');
   assert.ok(item, 'changelog item present');
   assert.equal(item.status, 'fail');
   assert.match(item.detail ?? '', /resolves outside the layer root/);
});
