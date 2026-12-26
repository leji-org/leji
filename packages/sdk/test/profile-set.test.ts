// The profile set (spec/boot-profile.md): every profile under `agentProfilesPath` and
// every file the `agents` map names. Conformance's core-profile item, validate's
// `profile-required` and freshness each read the whole set.
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { conformanceReport, freshnessReport, loadManifest, validateLayer } from '../dist/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

const CORE = 'docs/roles/core.md';
const IN_DIR = 'docs/agents/core.md';

/** Why a test that makes a symbolic link is skipped here, or false where one can be made. */
const NO_LINKS = ((): string | false => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-profile-set-fs-'));
   temps.push(dir);
   try {
      fs.symlinkSync('target.md', path.join(dir, 'link.md'));
      return false;
   } catch {
      return 'the test cannot make a symbolic link here';
   }
})();

/** Why a test that closes a file is skipped here, or false where file modes bind. */
const NO_MODES =
   process.platform === 'win32' || process.getuid?.() === 0 ? 'a file with mode 000 is still readable here' : false;

/** A copy of a shared fixture, with its core profile bound from `core`, and any further
 * bindings before it. */
function layer(fixture: string, core?: string, agents: Record<string, string> = {}): string {
   const base = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-profile-set-'));
   temps.push(base);
   const dir = path.join(base, 'layer');
   fs.cpSync(path.join(repoRoot, 'fixtures', fixture), dir, { recursive: true });
   if (core !== undefined) {
      const file = path.join(dir, 'leji.json');
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      manifest.agents = { ...agents, ...manifest.agents, core };
      fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
   }
   return dir;
}

function link(dir: string, rel: string, target: string): void {
   fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
   fs.symlinkSync(target, path.join(dir, rel));
}

/** A core profile with a review horizon, as authored. */
const core = (reviewAfter: string): string =>
   `---\nid: core\nname: Core\nrole: core\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - never\nfreshness:\n  reviewAfter: ${reviewAfter}\n---\n\n# Core\n`;

/** Move the fixture's core profile, leaving a link to it at the bound path. */
function linkCore(dir: string, to: string): void {
   const target = path.join(dir, to);
   fs.mkdirSync(path.dirname(target), { recursive: true });
   fs.renameSync(path.join(dir, CORE), target);
   fs.symlinkSync(path.relative(path.dirname(path.join(dir, CORE)), target), path.join(dir, CORE));
}

/** Give a profile a review horizon that has passed. */
function expire(dir: string, rel: string): void {
   const file = path.join(dir, rel);
   const text = fs.readFileSync(file, 'utf8');
   fs.writeFileSync(file, text.replace('\nrole: ', '\nfreshness:\n  reviewAfter: 2020-01-01\nrole: '));
}

function coreItem(dir: string): { status: string; detail?: string } {
   const { status, detail } = conformanceReport(dir).items.find((i) => i.id === 'agent-profiles')!;
   return detail === undefined ? { status } : { status, detail };
}

const rules = (dir: string): string[] => validateLayer(dir).findings.map((f) => f.rule);

const errors = (dir: string): string[] =>
   validateLayer(dir)
      .findings.filter((f) => f.severity === 'error')
      .map((f) => `${f.rule} ${f.path}`);

function freshness(dir: string): { declared: number; expired: string[] } {
   const { declared, expired } = freshnessReport(dir, loadManifest(dir).manifest!);
   return { declared, expired: expired.map((i) => i.path) };
}

const NO_PROFILE = { status: 'fail', detail: 'no valid agent profile found' };
const NO_CORE = { status: 'fail', detail: 'no valid profile declares role "core"' };

test('conformance counts a core profile bound from outside the profiles directory', () => {
   assert.deepEqual(coreItem(layer('valid-profile-core-bound-outside')), { status: 'pass' });
   assert.deepEqual(coreItem(layer('valid-profile-core-bound-only')), { status: 'pass' });
   assert.deepEqual(coreItem(layer('invalid-governed-no-core-profile')), NO_CORE);
   assert.deepEqual(coreItem(layer('invalid-governed-no-profile')), NO_PROFILE);
});

test('a bound core profile that is not valid does not count', () => {
   const dir = layer('valid-profile-core-bound-outside');
   fs.writeFileSync(path.join(dir, CORE), '---\nrole: core\n---\n\n# Core\n');
   assert.deepEqual(coreItem(dir), NO_CORE);
});

test('a core profile bound through a link inside the root counts', { skip: NO_LINKS }, () => {
   const dir = layer('valid-profile-core-bound-only');
   linkCore(dir, 'docs/shared/core.md');
   assert.deepEqual(coreItem(dir), { status: 'pass' });
   assert.deepEqual(errors(dir), []);
});

test('a core profile bound as a link in the profiles directory counts for every reader', { skip: NO_LINKS }, () => {
   const dir = layer('valid-profile-core-bound-only', IN_DIR);
   link(dir, IN_DIR, '../roles/core.md');
   expire(dir, CORE);
   assert.deepEqual(coreItem(dir), { status: 'pass' });
   assert.deepEqual(errors(dir), []);
   assert.deepEqual(freshness(dir), { declared: 2, expired: [IN_DIR] });
});

test('a link in the profiles directory to a profile the set holds adds nothing', { skip: NO_LINKS }, () => {
   // To another profile in the directory: the reviewer's base stays one profile.
   const inside = layer('valid-profile-core-bound-outside', IN_DIR);
   fs.renameSync(path.join(inside, CORE), path.join(inside, 'docs/agents/base.md'));
   link(inside, IN_DIR, 'base.md');
   expire(inside, 'docs/agents/base.md');
   assert.deepEqual(errors(inside), []);
   assert.deepEqual(freshness(inside), { declared: 2, expired: ['docs/agents/base.md'] });

   // To a profile bound outside it.
   const outside = layer('valid-profile-core-bound-outside', CORE, { base: IN_DIR });
   link(outside, IN_DIR, '../roles/core.md');
   expire(outside, CORE);
   assert.deepEqual(errors(outside), []);
   assert.deepEqual(freshness(outside), { declared: 2, expired: [CORE] });

   // Two links to one file: the first path names it, whatever the order of the map.
   const twice = layer('valid-profile-core-bound-outside', 'docs/agents/a.md', { base: 'docs/agents/b.md' });
   link(twice, 'docs/agents/a.md', '../roles/core.md');
   link(twice, 'docs/agents/b.md', '../roles/core.md');
   expire(twice, CORE);
   assert.deepEqual(errors(twice), []);
   assert.deepEqual(freshness(twice), { declared: 2, expired: ['docs/agents/a.md'] });
});

test('validate reports a bound link in the profiles directory whose profile is not valid', { skip: NO_LINKS }, () => {
   // The reviewer inherits it, so a silent refusal would leave the reviewer unresolved.
   const dir = layer('valid-profile-core-bound-outside', IN_DIR);
   fs.writeFileSync(path.join(dir, CORE), core('"2020-13-45"'));
   link(dir, IN_DIR, '../roles/core.md');
   assert.deepEqual(errors(dir), [`profile-frontmatter ${IN_DIR}`]);
   assert.deepEqual(coreItem(dir), NO_CORE);
});

for (const [fixture, detail] of [
   ['valid-profile-core-bound-outside', NO_CORE],
   ['valid-profile-core-bound-only', NO_PROFILE],
] as const) {
   const check = (dir: string, rule: string): void => {
      assert.deepEqual(coreItem(dir), detail);
      assert.ok(rules(dir).includes(rule));
      assert.equal(rules(dir).includes('profile-required'), detail === NO_PROFILE);
   };
   test(`a bound core profile whose link leaves the root does not count (${fixture})`, { skip: NO_LINKS }, () => {
      const dir = layer(fixture);
      linkCore(dir, '../core.md');
      check(dir, 'path-escapes-root');

      const inDir = layer(fixture, IN_DIR);
      fs.renameSync(path.join(inDir, CORE), path.join(inDir, '../core.md'));
      link(inDir, IN_DIR, '../../../core.md');
      check(inDir, 'path-escapes-root');
   });
   test(`a bound core profile whose file is missing does not count (${fixture})`, () => {
      check(layer(fixture, 'docs/roles/absent.md'), 'missing-declared-file');
      check(layer(fixture, 'docs/agents/absent.md'), 'missing-declared-file');
   });
}

// The fixture's one document declares a horizon of its own, so each count is one more.
test('freshness reports a horizon on a profile bound outside every category', () => {
   const dir = layer('valid-profile-core-bound-outside');
   expire(dir, CORE);
   assert.deepEqual(freshness(dir), { declared: 2, expired: [CORE] });
});

test('freshness reports a bound profile that is also a category document once', () => {
   const dir = layer('valid-profile-core-bound-outside', 'docs/domain/core.md');
   fs.renameSync(path.join(dir, CORE), path.join(dir, 'docs/domain/core.md'));
   expire(dir, 'docs/domain/core.md');
   assert.deepEqual(freshness(dir), { declared: 2, expired: ['docs/domain/core.md'] });
});

test('freshness reports a file that two paths reach once', { skip: NO_LINKS }, () => {
   // The binding is a link to a category document: the category pass names it.
   const category = layer('valid-profile-core-bound-outside');
   linkCore(category, 'docs/domain/core.md');
   expire(category, 'docs/domain/core.md');
   assert.deepEqual(freshness(category), { declared: 2, expired: ['docs/domain/core.md'] });

   // The binding is a link to a profile in the directory: the first path in order names it.
   const directory = layer('valid-profile-core-bound-outside');
   linkCore(directory, 'docs/agents/core.md');
   expire(directory, 'docs/agents/core.md');
   assert.deepEqual(freshness(directory), { declared: 2, expired: ['docs/agents/core.md'] });

   // Two category paths, one of them the binding.
   const twice = layer('valid-profile-core-bound-outside', 'docs/links/b.md');
   link(twice, 'docs/links/a.md', '../roles/core.md');
   link(twice, 'docs/links/b.md', '../roles/core.md');
   const index = path.join(twice, 'docs/context/domain.md');
   const entries = '- path: docs/domain/\n- path: docs/links/a.md\n- path: docs/links/b.md\n';
   fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('- path: docs/domain/\n', entries));
   expire(twice, CORE);
   assert.deepEqual(freshness(twice), { declared: 2, expired: ['docs/links/a.md'] });
});

test('freshness leaves out a bound profile that cannot be read', { skip: NO_MODES }, () => {
   const dir = layer('valid-profile-core-bound-outside');
   expire(dir, CORE);
   fs.chmodSync(path.join(dir, CORE), 0o000);
   try {
      assert.deepEqual(freshness(dir), { declared: 1, expired: [] });
   } finally {
      fs.chmodSync(path.join(dir, CORE), 0o644);
   }
});

test('freshness leaves out a bound path with a null character', () => {
   for (const bad of ['docs/agents/bad\0.md', 'docs/roles/bad\0.md']) {
      const dir = layer('valid-profile-core-bound-outside', CORE, { bad });
      expire(dir, CORE);
      assert.deepEqual(freshness(dir), { declared: 2, expired: [CORE] }, JSON.stringify(bad));
   }
});
