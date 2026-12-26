import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as Module from 'node:module';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as vm from 'node:vm';
import {
   buildLayerMap,
   buildSidebar,
   buildManifestPage,
   buildViewer,
   ciProviderFromRemote,
   ensureCiWorkflow,
   ensureLocalHook,
   checkChangelogAppendOnly,
   checkIndex,
   compactChangelog,
   conformanceReport,
   freshnessReport,
   generateIndex,
   generateViewer,
   hookStatus,
   loadManifest,
   pickDocsRoot,
   renderOverview,
   seedChangelogIfMissing,
   serializeChangelog,
   statusReport,
   urlPathToRel,
   validateLayer,
   writeIndex,
} from '../dist/index.js';
import { bindAgentInManifestText } from '../dist/lib/manifest.js';
import { indexCanNameRoot, yamlScalar } from '../dist/commands/init.js';
import { parseFrontmatter } from '../dist/lib/frontmatter.js';
import {
   cacheKeyFor,
   hydrateMounts,
   mountStatus,
   normalizeSource,
   validTrackingRef,
   witnessRefFor,
} from '../dist/lib/mounts.js';
import { finding, hasErrors, summarize } from '../dist/lib/findings.js';
import { joinUnderRoot, walkMd, underPath } from '../dist/lib/fsx.js';
import { parseIndexFile } from '../dist/lib/indexfile.js';
import { templatesDir } from '../dist/lib/schemas.js';
import { excludedFromCategories, scanAgentProfiles, scanCategories, scanDecisionRecords } from '../dist/lib/layer.js';
import { route } from '../dist/lib/route.js';
import { buildDecisionsPage, buildSidebarGroups, mermaidTextColor } from '../dist/commands/viewer.js';
import { copyTree } from './helpers/copytree.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const exampleDir = path.join(repoRoot, 'examples', 'monorepo');
const hookGolden = (name: string) => fs.readFileSync(path.join(repoRoot, 'fixtures', 'ci-goldens', name), 'utf8');
/** The hook block for the plain `leji` on PATH, from its committed golden. */
const BLOCK = hookGolden('husky-fallback.sh');

const temps: string[] = [];

function tmpdir(prefix: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** Every entry under `dir` as `path -> bytes` (symlinks by their target), so a run
 * that must write nothing can be held to the whole tree rather than to one file. */
function treeSnapshot(dir: string): Record<string, string> {
   const out: Record<string, string> = {};
   const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
         const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
         const abs = path.join(dir, childRel);
         if (entry.isSymbolicLink()) out[childRel] = `link:${fs.readlinkSync(abs)}`;
         else if (entry.isDirectory()) walk(childRel);
         else if (entry.isFile()) out[childRel] = fs.readFileSync(abs).toString('base64');
      }
   };
   walk('');
   return out;
}

// The example's git-tracked file list is invariant across a test-file run, so
// resolve it once instead of shelling out to git on every copyExample().
let trackedExampleFiles: string[] | undefined;
function exampleTrackedFiles(): string[] {
   if (!trackedExampleFiles) {
      trackedExampleFiles = execFileSync('git', ['ls-files', '-z'], { cwd: exampleDir, encoding: 'utf8' })
         .split('\0')
         .filter(Boolean);
   }
   return trackedExampleFiles;
}

function copyExample(): string {
   const dir = tmpdir('leji-unit-');
   // Conformance evaluates the directory it is given, so a layer outside a git
   // repository fails `core`'s git requirement. Any test asserting a verified level
   // has to run somewhere git can answer.
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
   execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
   // Copy only git-tracked files so a polluted working tree (a local `leji
   // viewer`/`init` run leaving generated .leji/ output or a seeded root
   // overview.md) cannot leak into fixtures. Mirrors a clean checkout.
   for (const rel of exampleTrackedFiles()) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(exampleDir, rel), target);
   }
   return dir;
}

test('index resolves the default path when machine.indexPath is undeclared', () => {
   const dir = tmpdir('leji-noidx-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const { manifest } = loadManifest(dir);
   // rootPath is docs/, so the default index path is docs/context-index.json.
   // No file exists there yet: checkIndex reports index-required (missing file).
   const check = checkIndex(dir, manifest!);
   assert.equal(check.findings[0].rule, 'index-required');
   assert.match(check.findings[0].message, /docs\/context-index\.json does not exist/);
   assert.equal(check.findings[0].path, 'docs/context-index.json');
   // writeIndex now always has a path: it writes to the default and reports no error.
   const write = writeIndex(dir, manifest!);
   assert.ok(!write.findings.some((f) => f.rule === 'index-required'), 'no index-required after write');
   assert.ok(fs.existsSync(path.join(dir, 'docs', 'context-index.json')), 'default index written');
   // The written index is now current.
   assert.equal(checkIndex(dir, manifest!).stale, false);
});

test('no machine block: agents/decisions resolve to docs/agents/ and docs/decisions/', () => {
   const dir = tmpdir('leji-nomachine-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   // The fixture declares no machine block at all.
   const { manifest } = loadManifest(dir);
   assert.equal(manifest!.machine, undefined, 'fixture has no machine block');

   // Drop a valid agent profile at the default profiles location (docs/agents/).
   const agentsDir = path.join(dir, 'docs', 'agents');
   fs.mkdirSync(agentsDir, { recursive: true });
   fs.writeFileSync(
      path.join(agentsDir, 'core.md'),
      [
         '---',
         'id: core',
         'name: Core',
         'role: core',
         'requiredRead:',
         '  - docs/boot-profile.md',
         'mustAskWhen:',
         '  - a proposal weakens an invariant',
         'freshness:',
         '  reviewAfter: 2020-01-01',
         '---',
         '',
         '# Core',
         '',
         'A profile under the default agents directory.',
         '',
      ].join('\n'),
   );

   // scanAgentProfiles finds the profile at the undeclared-but-defaulted path.
   const profiles = scanAgentProfiles(dir, manifest!);
   assert.ok(
      profiles.some((p) => p.relPath === 'docs/agents/core.md' && p.findings.length === 0),
      'profile under docs/agents/ is scanned and valid',
   );

   // freshness includes the profile's horizon (it carries an expired reviewAfter).
   const freshness = freshnessReport(dir, manifest!);
   assert.ok(
      freshness.expired.some((i) => i.path === 'docs/agents/core.md'),
      'profile freshness horizon is included',
   );

   // docs/agents/ is excluded from category content even when undeclared.
   const excluded = excludedFromCategories(manifest!);
   assert.equal(excluded('docs/agents/core.md'), true, 'docs/agents/ excluded from categories');
   const docs = scanCategories(dir, manifest!).docs;
   assert.ok(!docs.some((d) => d.relPath === 'docs/agents/core.md'), 'agent profile is not category content');
});

test('corrupt stored index is artifact-parse', () => {
   const dir = copyExample();
   fs.writeFileSync(path.join(dir, 'docs', 'context-index.json'), '{ not json');
   const { manifest } = loadManifest(dir);
   const result = checkIndex(dir, manifest!);
   assert.equal(result.stale, true);
   assert.equal(result.findings[0].rule, 'artifact-parse');
});

test('corrupt changelog is artifact-parse', () => {
   const dir = copyExample();
   fs.writeFileSync(path.join(dir, 'docs', 'context-changelog.json'), '{ not json');
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.equal(result.verified, false);
   assert.equal(result.findings[0].rule, 'artifact-parse');
});

test('changelog entry removal violates append-only', () => {
   const dir = tmpdir('leji-chrm-');
   execFileSync('git', ['init', '-q'], { cwd: dir });
   copyTree(exampleDir, dir);
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: dir });
   const rel = path.join('docs', 'context-changelog.json');
   const changelog = JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
   changelog.entries.pop();
   fs.writeFileSync(path.join(dir, rel), JSON.stringify(changelog, null, 2) + '\n');
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.ok(result.findings.some((f) => f.rule === 'changelog-append-only' && /removed/.test(f.message)));
});

test('duplicate agent-profile ids and unknown inherits are reported', () => {
   const dir = copyExample();
   fs.writeFileSync(
      path.join(dir, 'docs', 'agents', 'extra.md'),
      '---\nid: core\nname: Extra\nrole: extra\ninherits: ghost\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - always\n---\n\n# Extra\n',
   );
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'id-duplicate'));
   assert.ok(result.findings.some((f) => f.rule === 'inherits-unknown' && f.severity === 'error'));
});

test('frontmatter id wins over slug; invalid frontmatter id is id-pattern', () => {
   const dir = copyExample();
   fs.writeFileSync(path.join(dir, 'docs', 'domain', 'extra.md'), '---\nid: Bad_ID\n---\n\n# Extra Doc\n');
   const { manifest } = loadManifest(dir);
   const result = writeIndex(dir, manifest!);
   assert.ok(result.findings.some((f) => f.rule === 'id-pattern'));
});

test('slug collisions de-collide with the parent directory', () => {
   const dir = copyExample();
   fs.mkdirSync(path.join(dir, 'docs', 'domain', 'payments'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'domain', 'payments', 'glossary.md'), '# Payments Glossary\n');
   const { manifest } = loadManifest(dir);
   const result = writeIndex(dir, manifest!);
   const ids = result.index!.entries.map((e) => e.id);
   assert.equal(new Set(ids).size, ids.length, 'all ids unique');
   assert.ok(ids.includes('payments-glossary'));
});

test('a category index entry may be a single file', () => {
   const dir = tmpdir('leji-file-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.categories.system = { indexes: ['docs/context/system.md'] };
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   fs.mkdirSync(path.join(dir, 'docs', 'context'), { recursive: true });
   fs.writeFileSync(
      path.join(dir, 'docs', 'context', 'system.md'),
      '# System\n\n```leji-index\n- path: docs/system-notes.md\n```\n',
   );
   fs.writeFileSync(path.join(dir, 'docs', 'system-notes.md'), '# System Notes\n');
   const result = validateLayer(dir);
   assert.deepEqual(
      result.findings.filter((f) => f.severity === 'error'),
      [],
   );
});

test('declared vendor adapter that redirects passes', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.vendorAdapters = ['CLAUDE.md'];
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Read docs/boot-profile.md and follow it.\n');
   const result = validateLayer(dir);
   assert.deepEqual(
      result.findings.filter((f) => f.severity === 'error'),
      [],
   );
});

test('fsx helpers: walkMd on a file path, underPath edges', () => {
   assert.deepEqual(walkMd(exampleDir, 'docs/domain/glossary.md'), ['docs/domain/glossary.md']);
   assert.deepEqual(walkMd(exampleDir, 'leji.json'), []);
   assert.deepEqual(walkMd(exampleDir, 'docs/nonexistent/'), []);
   assert.equal(underPath('docs/domain/x.md', 'docs/'), true);
   assert.equal(underPath('docs', 'docs/'), true);
   assert.equal(underPath('docsx/y.md', 'docs/'), false);
});

test('audit: path traversal in declared paths is rejected by the manifest schema', () => {
   const dir = tmpdir('leji-trav-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.machine = { indexPath: '../escape-index.json' };
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'manifest-schema'));
});

test('audit: malformed changelog entries shape reports findings without crashing', () => {
   const dir = copyExample();
   fs.writeFileSync(path.join(dir, 'docs', 'context-changelog.json'), '{ "schemaVersion": "1.0", "entries": {} }\n');
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'artifact-schema'));
});

test('audit: decision records in a second mapped decisions path are found', () => {
   const dir = tmpdir('leji-dec2-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   // List a second decisions location in the decisions index file.
   fs.writeFileSync(
      path.join(dir, 'docs', 'context', 'decisions.md'),
      '# Decisions\n\n```leji-index\n- path: docs/adr/\n- path: docs/decisions/\n```\n',
   );
   fs.mkdirSync(path.join(dir, 'docs', 'adr'));
   fs.writeFileSync(path.join(dir, 'docs', 'adr', 'note.md'), '# Note\n\nNot a decision record.\n');
   const result = validateLayer(dir);
   // The invalid file in the first path is reported, but the valid record in
   // the second path satisfies the decisions-populated requirement.
   assert.ok(result.findings.some((f) => f.rule === 'decision-frontmatter'));
   assert.ok(!result.findings.some((f) => f.rule === 'decisions-empty'));
});

test('audit: agents-map target outside the profiles dir owes valid frontmatter', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.agents.reviewer = 'docs/reviewer.md';
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   fs.writeFileSync(path.join(dir, 'docs', 'reviewer.md'), '# Reviewer\n\nNo frontmatter.\n');
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'profile-frontmatter' && f.path === 'docs/reviewer.md'));
});

test('audit: index --check rejects an unsupported schemaVersion', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   writeIndex(dir, manifest!);
   const rel = path.join(dir, 'docs', 'context-index.json');
   const index = JSON.parse(fs.readFileSync(rel, 'utf8'));
   index.schemaVersion = '9.9'; // a line this SDK does not support
   fs.writeFileSync(rel, JSON.stringify(index, null, 2) + '\n');
   const result = checkIndex(dir, manifest!);
   assert.equal(result.stale, true);
   assert.ok(result.findings.some((f) => f.rule === 'schema-version'));
});

test('audit: reordering keys in a committed changelog entry is not a violation', () => {
   const dir = tmpdir('leji-reord-');
   execFileSync('git', ['init', '-q'], { cwd: dir });
   copyTree(exampleDir, dir);
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: dir });
   const rel = path.join(dir, 'docs', 'context-changelog.json');
   const changelog = JSON.parse(fs.readFileSync(rel, 'utf8'));
   // Reverse the key order of the first entry without changing values.
   changelog.entries[0] = Object.fromEntries(Object.entries(changelog.entries[0]).reverse());
   fs.writeFileSync(rel, JSON.stringify(changelog, null, 2) + '\n');
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.ok(!result.findings.some((f) => f.rule === 'changelog-append-only'));
});

test('audit: empty rootPath produces no bogus paths-outside-root warnings', () => {
   const dir = tmpdir('leji-emptyroot-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.rootPath = '';
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = validateLayer(dir);
   assert.ok(!result.findings.some((f) => f.rule === 'paths-outside-root'));
});

test('quality: generated index content is exact for the example layer', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   const result = writeIndex(dir, manifest!);
   const entries = result.index!.entries.map(({ lastModified: _lm, contentHash: _ch, ...rest }) => rest);
   assert.deepEqual(entries, [
      {
         id: 'adopt-leji',
         path: 'docs/decisions/0001-adopt-leji.md',
         title: 'Adopt the Leji context layer',
         category: 'decisions',
         kind: 'record',
         date: '2026-06-10',
      },
      {
         id: 'glossary',
         path: 'docs/domain/glossary.md',
         title: 'Glossary',
         category: 'domain',
         kind: 'intent',
         summary: 'What invoice, credit note, and settlement mean at Acme.',
      },
      {
         id: 'system-invariants',
         path: 'docs/system/invariants.md',
         title: 'System Invariants',
         category: 'system',
         kind: 'intent',
         summary: 'Money handling, ledger append-only rule, service boundaries.',
         freshness: { reviewAfter: '2999-01-01' },
      },
   ]);
   assert.equal(result.index!.schemaVersion, '1.0');
   assert.equal(result.index!.rootPath, 'docs/');
   for (const entry of result.index!.entries) {
      assert.match(entry.contentHash!, /^sha256:[0-9a-f]{16}$/);
   }
});

// Line endings and the stored index. Every document below is written and read one byte
// per character (`latin1`), so a carriage return, or a byte that is not UTF-8, is written
// and compared as itself and never through a text mode.
const GLOSSARY = 'docs/domain/glossary.md';
/** The hash the example's committed index holds for its glossary, written from LF. */
const GLOSSARY_HASH = 'sha256:22d9bcc4fe0ce860';
const GLOSSARY_SUMMARY = 'What invoice, credit note, and settlement mean at Acme.';

/** A stored content hash's form: `sha256:` and the first sixteen hex digits of SHA-256. */
function sha16(bytes: string): string {
   return 'sha256:' + crypto.createHash('sha256').update(Buffer.from(bytes, 'latin1')).digest('hex').slice(0, 16);
}

function readDoc(dir: string, rel: string): string {
   return fs.readFileSync(path.join(dir, rel), 'latin1');
}

function writeDoc(dir: string, rel: string, bytes: string): void {
   fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
   fs.writeFileSync(path.join(dir, rel), Buffer.from(bytes, 'latin1'));
}

const withCrlf = (bytes: string): string => bytes.replaceAll('\n', '\r\n');

type StoredEntries = { entries: { id: string; path: string; summary?: string; contentHash?: string }[] };

function readStoredIndex(dir: string): StoredEntries {
   return JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'context-index.json'), 'utf8'));
}

function writeStoredIndex(dir: string, index: StoredEntries): void {
   fs.writeFileSync(path.join(dir, 'docs', 'context-index.json'), JSON.stringify(index, null, 2) + '\n');
}

/** Every governed document rewritten with CRLF, as a checkout that converts line endings
 * hands it back, while the stored index stays as it was written. */
function governedWithCrlf(dir: string): void {
   for (const { path: rel } of readStoredIndex(dir).entries) writeDoc(dir, rel, withCrlf(readDoc(dir, rel)));
}

/** A stored index with each entry's hash taken over its document's bytes exactly as they
 * now stand, every other field as stored, as earlier releases wrote it. */
function asEarlierReleaseWrote(dir: string): void {
   const index = readStoredIndex(dir);
   for (const entry of index.entries) entry.contentHash = sha16(readDoc(dir, entry.path));
   writeStoredIndex(dir, index);
}

const errorFindings = <F extends { severity: string }>(findings: F[]): F[] =>
   findings.filter((f) => f.severity === 'error');

test("index: a document's content hash reads each CRLF as LF, and no other byte", async (t) => {
   const g = readDoc(exampleDir, GLOSSARY);
   const firstLf = g.indexOf('\n');
   const lastLf = g.lastIndexOf('\n');
   // The phrase is in one body line, once, so the carriage return put into it lands
   // inside a line and nowhere else.
   assert.equal(g.split('Immutable once sent').length, 2);
   const loneCr = g.replace('Immutable once sent', 'Immutable\r once sent');
   const trailingCr = `${g.slice(0, lastLf)}\r${g.slice(lastLf + 1)}`;
   const rows: [label: string, bytes: string, hash: string, notTheLfHash: boolean][] = [
      ['an LF document', g, GLOSSARY_HASH, false],
      ['every LF as CRLF', withCrlf(g), GLOSSARY_HASH, false],
      ['only the first LF as CRLF', `${g.slice(0, firstLf)}\r${g.slice(firstLf)}`, GLOSSARY_HASH, false],
      [
         'every LF but the first as CRLF',
         g.slice(0, firstLf + 1) + withCrlf(g.slice(firstLf + 1)),
         GLOSSARY_HASH,
         false,
      ],
      ['a carriage return inside a line is hashed as it is', loneCr, sha16(loneCr), true],
      ['a carriage return in place of the last LF is hashed as it is', trailingCr, sha16(trailingCr), true],
      ['CR CR LF loses only the carriage return before the LF', g.replaceAll('\n', '\r\r\n'), sha16(withCrlf(g)), true],
      [
         'bytes that are not UTF-8 are read by the same rule',
         `${withCrlf(g)}\xff\xfe\r\n`,
         sha16(`${g}\xff\xfe\n`),
         false,
      ],
   ];
   for (const [label, bytes, hash, notTheLfHash] of rows) {
      await t.test(label, () => {
         const dir = copyExample();
         writeDoc(dir, GLOSSARY, bytes);
         const result = generateIndex(dir, loadManifest(dir).manifest!);
         const stored = result.index!.entries.find((e) => e.path === GLOSSARY)?.contentHash;
         assert.equal(stored, hash);
         if (notTheLfHash) assert.notEqual(stored, GLOSSARY_HASH);
      });
   }
});

test('index --check and validate: governed documents with CRLF are current against an index written from LF', async (t) => {
   const fields = (index: StoredEntries) =>
      index.entries
         .map(({ id, path: p, contentHash, summary }) => ({ id, path: p, contentHash, summary }))
         .sort((a, b) => (a.path < b.path ? -1 : 1));
   const committed = fields(readStoredIndex(exampleDir));

   await t.test('every governed document with CRLF, the committed index', () => {
      const dir = copyExample();
      governedWithCrlf(dir);
      const check = checkIndex(dir, loadManifest(dir).manifest!);
      assert.equal(check.stale, false);
      assert.deepEqual(errorFindings(check.findings), []);
      const validated = validateLayer(dir).findings;
      assert.deepEqual(
         validated.filter((f) => f.rule === 'index-stale'),
         [],
      );
      assert.deepEqual(errorFindings(validated), []);
   });

   await t.test('the same documents, the stored index as an earlier release wrote it', () => {
      const dir = copyExample();
      governedWithCrlf(dir);
      asEarlierReleaseWrote(dir);
      const check = checkIndex(dir, loadManifest(dir).manifest!);
      assert.equal(check.stale, true);
      const stale = check.findings.filter((f) => f.rule === 'index-stale');
      assert.equal(stale.length, 1);
      assert.ok(stale[0].message.endsWith('(entry content drifted); run `leji index`'), stale[0].message);
   });

   await t.test('then the index written again', () => {
      const dir = copyExample();
      governedWithCrlf(dir);
      asEarlierReleaseWrote(dir);
      const { manifest } = loadManifest(dir);
      assert.deepEqual(errorFindings(writeIndex(dir, manifest!).findings), []);
      assert.equal(checkIndex(dir, manifest!).stale, false);
      assert.deepEqual(fields(readStoredIndex(dir)), committed);
   });

   await t.test("one document with CRLF in an earlier release's index, then CR CR LF in place of each CR LF", () => {
      const dir = copyExample();
      writeDoc(dir, GLOSSARY, withCrlf(readDoc(dir, GLOSSARY)));
      asEarlierReleaseWrote(dir);
      const before = fields(readStoredIndex(dir));
      writeDoc(dir, GLOSSARY, readDoc(dir, GLOSSARY).replaceAll('\r\n', '\r\r\n'));
      const { manifest } = loadManifest(dir);
      assert.equal(checkIndex(dir, manifest!).stale, false);
      writeIndex(dir, manifest!);
      assert.deepEqual(fields(readStoredIndex(dir)), before);
   });
});

test('index: a moved document keeps its id when its content is unchanged, line endings aside, and the move is unambiguous', async (t) => {
   type Step = (dir: string) => void;
   const steps =
      (...all: Step[]): Step =>
      (dir) => {
         for (const step of all) step(dir);
      };
   const domain = (name: string) => `docs/domain/${name}`;
   const system = (name: string) => `docs/system/${name}`;
   const add =
      (rel: string, bytes: string): Step =>
      (dir) =>
         writeDoc(dir, rel, bytes);
   const rewrite =
      (rel: string, edit: (bytes: string) => string): Step =>
      (dir) =>
         writeDoc(dir, rel, edit(readDoc(dir, rel)));
   const mv =
      (from: string, to: string): Step =>
      (dir) => {
         fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
         fs.renameSync(path.join(dir, from), path.join(dir, to));
      };
   const cp =
      (from: string, to: string): Step =>
      (dir) =>
         fs.copyFileSync(path.join(dir, from), path.join(dir, to));
   const rm =
      (rel: string): Step =>
      (dir) =>
         fs.rmSync(path.join(dir, rel));
   const indexed: Step = (dir) => {
      assert.deepEqual(errorFindings(writeIndex(dir, loadManifest(dir).manifest!).findings), []);
   };
   const storedSummary =
      (rel: string, summary: string): Step =>
      (dir) => {
         const index = readStoredIndex(dir);
         index.entries.find((e) => e.path === rel)!.summary = summary;
         writeStoredIndex(dir, index);
      };
   const governedWithLf: Step = (dir) => {
      for (const { path: rel } of readStoredIndex(dir).entries)
         writeDoc(dir, rel, readDoc(dir, rel).replaceAll('\r\n', '\n'));
   };
   // The glossary's frontmatter holds only its summary, so the stored entry is left the
   // one place that summary is kept.
   const glossaryWithoutSummary = (frontmatterId: boolean): Step =>
      rewrite(GLOSSARY, (bytes) => {
         const out = bytes.replace(/^---\nsummary: [^\n]*\n---\n\n/, frontmatterId ? '---\nid: glossary\n---\n\n' : '');
         assert.notEqual(out, bytes);
         return out;
      });
   const text = '# Same text\n\nOne line.\n';
   const textCrlf = withCrlf(text);
   const textCrCrLf = text.replaceAll('\n', '\r\r\n');
   const textMixed = text.replace('\n', '\r\n');
   const other = '# Other text\n';
   const kept = '# Kept text\n\nA document kept at its own path.\n';
   const held = 'Held in the index only.';
   const terms = domain('terms.md');
   const [alpha, beta, gamma, delta] = ['alpha.md', 'beta.md', 'gamma.md', 'delta.md'].map(domain);
   const twins = steps(add(alpha, text), add(beta, text), indexed);

   interface Row {
      label: string;
      before?: Step;
      change: Step;
      ids?: Record<string, string>;
      summaries?: Record<string, string>;
      /** The ids the `id-vanished` warnings name, sorted. */
      vanished?: string[];
      /** Each error finding as `rule path: message`. */
      errors?: string[];
   }
   const rows: Row[] = [
      {
         label: 'an LF document renamed, the committed index',
         change: mv(GLOSSARY, terms),
         ids: { [terms]: 'glossary' },
         vanished: [],
      },
      {
         label: 'a CRLF document renamed, the committed index written from LF',
         before: governedWithCrlf,
         change: mv(GLOSSARY, terms),
         ids: { [terms]: 'glossary' },
         vanished: [],
      },
      {
         label: "a CRLF document renamed, an earlier release's index of it",
         before: steps(governedWithCrlf, asEarlierReleaseWrote),
         change: mv(GLOSSARY, terms),
         ids: { [terms]: 'glossary' },
         summaries: { [terms]: GLOSSARY_SUMMARY },
         vanished: [],
      },
      {
         label: "an earlier release's index of CRLF documents met on an LF checkout",
         before: steps(governedWithCrlf, asEarlierReleaseWrote, governedWithLf),
         change: mv(GLOSSARY, terms),
         ids: { [terms]: 'terms' },
         vanished: ['glossary'],
      },
      {
         label: 'a summary held only in the stored index is carried',
         before: steps(glossaryWithoutSummary(false), governedWithCrlf, asEarlierReleaseWrote),
         change: mv(GLOSSARY, terms),
         ids: { [terms]: 'glossary' },
         summaries: { [terms]: GLOSSARY_SUMMARY },
      },
      {
         label: 'a summary held only in the stored index is carried beside a frontmatter id',
         before: steps(glossaryWithoutSummary(true), governedWithCrlf, asEarlierReleaseWrote),
         change: mv(GLOSSARY, terms),
         ids: { [terms]: 'glossary' },
         summaries: { [terms]: GLOSSARY_SUMMARY },
      },
      {
         label: "a CRLF document renamed while its LF twin stays, an earlier release's index",
         before: steps(add(alpha, text), add(beta, textCrlf), indexed, asEarlierReleaseWrote),
         change: mv(beta, gamma),
         ids: { [gamma]: 'beta', [alpha]: 'alpha' },
         vanished: [],
         errors: [],
      },
      {
         label: "a CRLF document renamed and its LF twin removed, an earlier release's index",
         before: steps(add(alpha, text), add(beta, textCrlf), indexed, asEarlierReleaseWrote),
         change: steps(rm(alpha), mv(beta, gamma)),
         ids: { [gamma]: 'gamma' },
         vanished: ['alpha', 'beta'],
      },
      {
         label: "an LF document and its CRLF twin both renamed, an earlier release's index",
         before: steps(add(alpha, text), add(beta, textCrlf), indexed, asEarlierReleaseWrote),
         change: steps(mv(alpha, gamma), mv(beta, delta)),
         ids: { [gamma]: 'alpha', [delta]: 'delta' },
         vanished: ['beta'],
      },
      {
         label: 'a mixed document a checkout rewrote all in CRLF, renamed, its LF twin removed',
         before: steps(
            add(alpha, text),
            add(beta, textMixed),
            indexed,
            asEarlierReleaseWrote,
            storedSummary(alpha, held),
         ),
         change: steps(
            rewrite(beta, (bytes) => bytes.replace(/\r?\n/g, '\r\n')),
            rm(alpha),
            mv(beta, gamma),
         ),
         ids: { [gamma]: 'alpha' },
         summaries: { [gamma]: held },
         vanished: ['beta'],
      },
      {
         label: 'an LF document renamed while its CRLF twin stays, indexed by this release',
         before: steps(add(alpha, text), add(beta, textCrlf), indexed),
         change: mv(alpha, gamma),
         ids: { [gamma]: 'alpha' },
         vanished: [],
      },
      {
         label: 'an LF document removed and its CRLF twin renamed, indexed by this release',
         before: steps(add(alpha, text), add(beta, textCrlf), indexed),
         change: steps(rm(alpha), mv(beta, gamma)),
         ids: { [gamma]: 'gamma' },
         vanished: ['alpha', 'beta'],
      },
      {
         label: 'a CR CR LF document removed and its CRLF twin renamed, indexed by this release',
         before: steps(add(alpha, textCrlf), add(beta, textCrCrLf), indexed),
         change: steps(rm(beta), mv(alpha, gamma)),
         ids: { [gamma]: 'gamma' },
         vanished: ['alpha', 'beta'],
      },
      {
         label: "a CRLF document renamed, its CRLF and LF twins removed, an earlier release's index",
         before: steps(
            add(alpha, text),
            add(beta, textCrlf),
            add(domain('beta-two.md'), textCrlf),
            indexed,
            asEarlierReleaseWrote,
         ),
         change: steps(rm(alpha), rm(domain('beta-two.md')), mv(beta, gamma)),
         ids: { [gamma]: 'gamma' },
         vanished: ['alpha', 'beta', 'beta-two'],
      },
      {
         label: 'CR CR LF in place of the CR LF an earlier release hashed, and a rename',
         before: steps(glossaryWithoutSummary(false), rewrite(GLOSSARY, withCrlf), asEarlierReleaseWrote),
         change: steps(
            rewrite(GLOSSARY, (bytes) => bytes.replaceAll('\r\n', '\r\r\n')),
            mv(GLOSSARY, terms),
         ),
         ids: { [terms]: 'glossary' },
         summaries: { [terms]: GLOSSARY_SUMMARY },
         vanished: [],
      },
      {
         label: 'CR LF in place of the CR CR LF this release hashed, and a rename',
         before: steps(add(delta, textCrCrLf), indexed, storedSummary(delta, held)),
         change: steps(
            rewrite(delta, (bytes) => bytes.replaceAll('\r\r\n', '\r\n')),
            mv(delta, gamma),
         ),
         ids: { [gamma]: 'delta' },
         summaries: { [gamma]: held },
         vanished: [],
      },
      {
         label: 'a renamed document not carried falls back to a file name with no letter or digit',
         before: steps(add(alpha, text), indexed),
         change: steps(mv(alpha, domain('中文.md')), add(domain('copy.md'), textCrlf)),
         ids: { [domain('copy.md')]: 'copy' },
         vanished: ['alpha'],
         errors: [`id-pattern ${domain('中文.md')}: derived id "" is not lowercase-hyphen`],
      },
      {
         label: 'a copy beside its original gets its own id',
         change: cp(GLOSSARY, terms),
         ids: { [GLOSSARY]: 'glossary', [terms]: 'terms' },
         vanished: [],
         errors: [],
      },
      {
         label: 'a document moved and copied gives both new paths fresh ids',
         change: steps(mv(GLOSSARY, terms), cp(terms, domain('terms-copy.md'))),
         ids: { [terms]: 'terms', [domain('terms-copy.md')]: 'terms-copy' },
         vanished: ['glossary'],
         errors: [],
      },
      {
         label: "a new document of the moved one's old file name, visited first, steps around the carried id",
         change: steps(mv(GLOSSARY, system('zeta.md')), add(system('glossary.md'), other)),
         ids: { [system('zeta.md')]: 'glossary', [system('glossary.md')]: 'system-glossary' },
         summaries: { [system('zeta.md')]: GLOSSARY_SUMMARY },
         errors: [],
      },
      {
         label: "a new document of the moved one's old file name, visited after it, gets the same id",
         change: steps(mv(GLOSSARY, domain('a.md')), add(system('glossary.md'), other)),
         ids: { [domain('a.md')]: 'glossary', [system('glossary.md')]: 'system-glossary' },
         errors: [],
      },
      {
         label: 'byte-identical twins, one renamed while the other stays',
         before: twins,
         change: mv(beta, gamma),
         ids: { [gamma]: 'beta', [alpha]: 'alpha' },
         vanished: [],
      },
      {
         label: 'byte-identical twins, both renamed',
         before: twins,
         change: steps(mv(alpha, gamma), mv(beta, delta)),
         ids: { [gamma]: 'gamma', [delta]: 'delta' },
         vanished: ['alpha', 'beta'],
      },
      {
         label: 'byte-identical twins, one removed and the other renamed',
         before: twins,
         change: steps(rm(alpha), mv(beta, gamma)),
         ids: { [gamma]: 'gamma' },
         vanished: ['alpha', 'beta'],
      },
      {
         label: 'a twin renamed and copied, the copy visited first',
         before: twins,
         change: steps(mv(beta, gamma), cp(gamma, delta)),
         ids: { [alpha]: 'alpha', [gamma]: 'gamma', [delta]: 'delta' },
         vanished: ['beta'],
         errors: [],
      },
      {
         label: 'a twin renamed and copied, the copy visited after',
         before: twins,
         change: steps(mv(beta, gamma), cp(gamma, domain('zeta.md'))),
         ids: { [alpha]: 'alpha', [gamma]: 'gamma', [domain('zeta.md')]: 'zeta' },
         vanished: ['beta'],
         errors: [],
      },
      {
         label: 'a twin renamed beside a new document of its old file name, visited first',
         before: twins,
         change: steps(mv(beta, system('zeta.md')), add(system('beta.md'), other)),
         ids: { [system('zeta.md')]: 'beta', [system('beta.md')]: 'system-beta' },
         vanished: [],
         errors: [],
      },
      {
         label: 'a twin renamed beside a new document of its old file name, visited after it',
         before: twins,
         change: steps(mv(beta, domain('a.md')), add(system('beta.md'), other)),
         ids: { [domain('a.md')]: 'beta', [system('beta.md')]: 'system-beta' },
         vanished: [],
         errors: [],
      },
      {
         label: 'a carried id that another document declares in its frontmatter still stops the run',
         before: twins,
         change: steps(mv(beta, gamma), add(system('new.md'), '---\nid: beta\n---\n\n# New\n')),
         errors: [`id-duplicate ${system('new.md')}: index id "beta" already used by ${gamma}`],
      },
      {
         label: 'a twin renamed beside a new document of its old file name, the prefixed id kept by a document visited later',
         before: steps(
            add(alpha, text),
            add(beta, text),
            add(system('beta.md'), kept),
            indexed,
            mv(system('beta.md'), system('zeta.md')),
            indexed,
         ),
         change: steps(mv(beta, gamma), add(system('beta.md'), other)),
         ids: { [gamma]: 'beta', [system('beta.md')]: 'system-beta-2', [system('zeta.md')]: 'system-beta' },
         vanished: [],
         errors: [],
      },
      {
         label: 'a twin moved beside a new document of its old file name, visited first, the prefixed id kept by a document visited later',
         before: steps(add(alpha, text), add(beta, text), add(system('system-beta.md'), kept), indexed),
         change: steps(mv(beta, system('zeta.md')), add(system('beta.md'), other)),
         ids: {
            [system('zeta.md')]: 'beta',
            [system('beta.md')]: 'system-beta-2',
            [system('system-beta.md')]: 'system-beta',
         },
         errors: [],
      },
      {
         label: 'a twin moved beside a new document of its old file name, visited first, the prefixed id declared by a document visited later',
         before: twins,
         change: steps(
            mv(beta, system('zeta.md')),
            add(system('system-beta.md'), `---\nid: system-beta\n---\n\n${kept}`),
            add(system('beta.md'), other),
         ),
         ids: {
            [system('zeta.md')]: 'beta',
            [system('beta.md')]: 'system-beta-2',
            [system('system-beta.md')]: 'system-beta',
         },
         errors: [],
      },
      {
         label: 'a new document whose file-name id another document keeps at its stored path, visited first',
         before: steps(mv(GLOSSARY, system('zeta.md')), indexed),
         change: add(system('glossary.md'), other),
         ids: { [system('glossary.md')]: 'system-glossary', [system('zeta.md')]: 'glossary' },
         summaries: { [system('zeta.md')]: GLOSSARY_SUMMARY },
         errors: [],
      },
      {
         label: 'a new document whose file-name id another document keeps at its stored path, visited after it',
         before: steps(mv(GLOSSARY, domain('a.md')), indexed),
         change: add(system('glossary.md'), other),
         ids: { [domain('a.md')]: 'glossary', [system('glossary.md')]: 'system-glossary' },
      },
      {
         label: 'a new document whose file-name id another document declares in its frontmatter, visited first',
         change: steps(add(system('alpha.md'), other), add(system('zeta.md'), `---\nid: alpha\n---\n\n${kept}`)),
         ids: { [system('alpha.md')]: 'system-alpha', [system('zeta.md')]: 'alpha' },
         errors: [],
      },
      {
         label: 'a new document whose file-name id another document declares in its frontmatter, visited after it',
         change: steps(add(domain('zeta.md'), `---\nid: alpha\n---\n\n${kept}`), add(system('alpha.md'), other)),
         ids: { [domain('zeta.md')]: 'alpha', [system('alpha.md')]: 'system-alpha' },
      },
   ];

   for (const row of rows) {
      await t.test(row.label, () => {
         const dir = copyExample();
         row.before?.(dir);
         row.change(dir);
         const result = generateIndex(dir, loadManifest(dir).manifest!);
         const byPath = new Map(result.index!.entries.map((e) => [e.path, e]));
         const pick = (want: Record<string, string>, field: 'id' | 'summary') =>
            Object.fromEntries(Object.keys(want).map((rel) => [rel, byPath.get(rel)?.[field]]));
         if (row.ids) assert.deepEqual(pick(row.ids, 'id'), row.ids);
         if (row.summaries) assert.deepEqual(pick(row.summaries, 'summary'), row.summaries);
         if (row.vanished) {
            const named = result.findings
               .filter((f) => f.rule === 'id-vanished')
               .map((f) => /^stored id "([^"]*)"/.exec(f.message)?.[1])
               .sort();
            assert.deepEqual(named, row.vanished);
         }
         if (row.errors) {
            assert.deepEqual(
               errorFindings(result.findings).map((f) => `${f.rule} ${f.path}: ${f.message}`),
               row.errors,
            );
         }
      });
   }
});

test('quality: duplicate decision-record ids are reported', () => {
   const dir = copyExample();
   fs.writeFileSync(
      path.join(dir, 'docs', 'decisions', '0002-duplicate.md'),
      '---\nid: adopt-leji\ntitle: Duplicate\nstatus: accepted\ndate: 2026-06-12\n---\n\n# Duplicate\n',
   );
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'id-duplicate' && f.path === 'docs/decisions/0002-duplicate.md'));
});

test('quality: duplicate frontmatter ids across index docs are reported', () => {
   const dir = copyExample();
   fs.writeFileSync(path.join(dir, 'docs', 'domain', 'extra.md'), '---\nid: glossary\n---\n\n# Extra\n');
   const { manifest } = loadManifest(dir);
   const result = writeIndex(dir, manifest!);
   assert.ok(result.findings.some((f) => f.rule === 'id-duplicate'));
});

test('quality: governed layer with profiles and freshness verifies governed', () => {
   const dir = copyExample();
   // A committed baseline, because append-only discipline compares against HEAD and
   // an uncommitted tree correctly reports unverified rather than passing.
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['commit', '-qm', 'baseline'], { cwd: dir });
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.conformance.claimedLevel = 'governed';
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   writeIndex(dir, manifest);
   const result = conformanceReport(dir);
   assert.equal(result.verifiedLevel, 'governed');
   assert.deepEqual(result.findings, []);
   const manual = result.items.filter((i) => i.status === 'manual').map((i) => i.id);
   assert.ok(manual.includes('review-gate') && manual.includes('ci-validates'));
});

test('quality: a pinned, unhydrated mount passes sibling-mounts (availability never fails the claim)', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.conformance.claimedLevel = 'federated';
   manifest.federation = {
      mounts: [
         {
            name: 'product',
            source: 'https://github.com/acme/product-context',
            pin: 'a'.repeat(40),
            owner: { name: 'Jo' },
            categories: ['domain'],
            topics: ['billing'],
         },
      ],
   };
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   writeIndex(dir, manifest);
   const result = conformanceReport(dir);
   // Declaration completeness passes; the mount being unhydrated here is honest
   // degraded availability (a validate warning), never a failed federated claim.
   assert.equal(result.items.find((i) => i.id === 'sibling-mounts')!.status, 'pass');
   assert.equal(result.items.find((i) => i.id === 'mount-routing')!.status, 'pass');
   const validation = validateLayer(dir);
   assert.ok(validation.findings.some((f) => f.rule === 'mount-unavailable' && f.severity === 'warning'));
});

test('quality: a federated claim with zero mounts does not machine-verify federated', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.conformance.claimedLevel = 'federated';
   // No federation.mounts at all: every federated item is process-attested, so the
   // machine has no evidence for federated and must not lift the verified level.
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = conformanceReport(dir);
   assert.notEqual(result.verifiedLevel, 'federated');
   assert.ok(result.findings.some((f) => f.rule === 'conformance-claim'));
});

test('quality: a hydrated mount reports no availability warning', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.federation = {
      mounts: [
         {
            name: 'product',
            source: 'https://github.com/acme/product-context',
            pin: 'a'.repeat(40),
            owner: { name: 'Jo' },
         },
      ],
   };
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   // Availability is the published marker at the derived key: no state file exists to
   // point at a projection, so the cache key comes from the declaration itself.
   const mount = manifest.federation.mounts[0];
   const cacheKey = cacheKeyFor(normalizeSource(mount.source)!, mount.pin);
   const projection = path.join(dir, '.leji', 'mounts', 'cache', cacheKey, 'projection');
   fs.mkdirSync(projection, { recursive: true });
   fs.writeFileSync(path.join(projection, 'complete'), '');
   const result = validateLayer(dir);
   assert.ok(!result.findings.some((f) => f.rule === 'mount-unavailable'));
});

test('quality: a mount reusing the host layer name is a validation error', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.federation = {
      mounts: [
         {
            name: manifest.name,
            source: 'https://github.com/acme/self',
            pin: 'a'.repeat(40),
            owner: { name: 'Jo' },
         },
      ],
   };
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'mount-self' && f.severity === 'error'));
});

test('quality: duplicate YAML keys in frontmatter are invalid', () => {
   const dir = copyExample();
   fs.writeFileSync(
      path.join(dir, 'docs', 'agents', 'dup.md'),
      '---\nid: dup\nid: dup2\nname: D\nrole: d\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - always\n---\n\n# D\n',
   );
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'profile-frontmatter' && f.path === 'docs/agents/dup.md'));
});

function gitSeedExample(prefix: string): string {
   const dir = tmpdir(prefix);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   copyTree(exampleDir, dir);
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: dir });
   return dir;
}

test('compaction: dropping the oldest entry with a compaction entry passes', () => {
   const dir = gitSeedExample('leji-compact-');
   const rel = path.join(dir, 'docs', 'context-changelog.json');
   const changelog = JSON.parse(fs.readFileSync(rel, 'utf8'));
   const droppedEntry = changelog.entries.shift();
   changelog.entries.push({
      id: 'compact-2026-06',
      date: '2026-06-12',
      type: 'compaction',
      summary: 'Compacted the oldest entry; full record in git history.',
      paths: ['docs/context-changelog.json'],
      compacted: { entries: 1, firstId: droppedEntry.id, lastId: droppedEntry.id },
   });
   fs.writeFileSync(rel, JSON.stringify(changelog, null, 2) + '\n');
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.deepEqual(
      result.findings.filter((f) => f.severity === 'error'),
      [],
   );
   assert.equal(result.verified, true);
});

test('compaction: a compaction entry that misrecords the dropped run fails', () => {
   const dir = gitSeedExample('leji-compact-forge-');
   const rel = path.join(dir, 'docs', 'context-changelog.json');
   const changelog = JSON.parse(fs.readFileSync(rel, 'utf8'));
   const droppedEntry = changelog.entries.shift();
   // Forge the audit record: claim a different count and a bogus firstId/lastId.
   changelog.entries.push({
      id: 'compact-2026-06',
      date: '2026-06-12',
      type: 'compaction',
      summary: 'A compaction entry whose recorded drop is wrong.',
      paths: ['docs/context-changelog.json'],
      compacted: { entries: 5, firstId: 'not-the-dropped-id', lastId: 'also-wrong' },
   });
   void droppedEntry;
   fs.writeFileSync(rel, JSON.stringify(changelog, null, 2) + '\n');
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.ok(
      result.findings.some(
         (f) => f.rule === 'changelog-append-only' && /compaction entry records .* but .* were dropped/.test(f.message),
      ),
   );
});

test('compaction: dropping the oldest entry without a compaction entry fails', () => {
   const dir = gitSeedExample('leji-compact2-');
   const rel = path.join(dir, 'docs', 'context-changelog.json');
   const changelog = JSON.parse(fs.readFileSync(rel, 'utf8'));
   changelog.entries.shift();
   fs.writeFileSync(rel, JSON.stringify(changelog, null, 2) + '\n');
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.ok(
      result.findings.some((f) => f.rule === 'changelog-append-only' && /without a compaction entry/.test(f.message)),
   );
});

test('compaction: compacting to an empty changelog fails', () => {
   const dir = gitSeedExample('leji-compact3-');
   const rel = path.join(dir, 'docs', 'context-changelog.json');
   const changelog = JSON.parse(fs.readFileSync(rel, 'utf8'));
   changelog.entries = [];
   fs.writeFileSync(rel, JSON.stringify(changelog, null, 2) + '\n');
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.ok(result.findings.some((f) => f.rule === 'changelog-append-only' && /compacted to empty/.test(f.message)));
});

// --- changelog compact ---

const CHANGELOG_REL = 'docs/context-changelog.json';

/** Seed a git-committed example whose changelog carries `count` dated entries. */
function seedWithEntries(prefix: string, count: number): string {
   const dir = tmpdir(prefix);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   copyTree(exampleDir, dir);
   const abs = path.join(dir, CHANGELOG_REL);
   const log = JSON.parse(fs.readFileSync(abs, 'utf8'));
   log.entries = Array.from({ length: count }, (_, i) => ({
      id: `e-${String(i + 1).padStart(2, '0')}`,
      date: `2026-0${1 + Math.floor(i / 28)}-${String((i % 28) + 1).padStart(2, '0')}`,
      type: 'added',
      summary: `Change ${i + 1}.`,
      paths: [`docs/file-${i + 1}.md`],
   }));
   fs.writeFileSync(abs, JSON.stringify(log, null, 2) + '\n');
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: dir });
   return dir;
}

test('compact --keep folds the oldest, keeps the newest N, appends a compaction entry, result validates', () => {
   const dir = seedWithEntries('leji-compact-keep-', 10);
   const { manifest } = loadManifest(dir);
   const result = compactChangelog(dir, manifest!, { keep: 4 });
   assert.deepEqual(
      result.findings.filter((f) => f.severity === 'error'),
      [],
   );
   assert.equal(result.folded, 6);
   assert.equal(result.kept, 5); // 4 survivors + 1 compaction entry

   const log = JSON.parse(fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8'));
   const ids = log.entries.map((e: { id: string }) => e.id);
   // Oldest six (e-01..e-06) folded; newest four (e-07..e-10) survive.
   assert.deepEqual(ids.slice(0, 4), ['e-07', 'e-08', 'e-09', 'e-10']);
   const compaction = log.entries[log.entries.length - 1];
   assert.equal(compaction.type, 'compaction');
   assert.equal(compaction.compacted.entries, 6);
   assert.equal(compaction.compacted.firstId, 'e-01');
   assert.equal(compaction.compacted.lastId, 'e-06');
   assert.deepEqual(compaction.paths, [
      'docs/file-1.md',
      'docs/file-2.md',
      'docs/file-3.md',
      'docs/file-4.md',
      'docs/file-5.md',
      'docs/file-6.md',
   ]);

   // The compacted changelog passes append-only discipline against the git baseline.
   const check = checkChangelogAppendOnly(dir, CHANGELOG_REL);
   assert.deepEqual(
      check.findings.filter((f) => f.severity === 'error'),
      [],
   );
   // And the whole layer still validates clean (schema + currency + discipline).
   assert.ok(!validateLayer(dir).findings.some((f) => f.severity === 'error'), 'layer validates after compact');
});

test('compact --before folds entries dated before the cutoff', () => {
   const dir = seedWithEntries('leji-compact-before-', 10);
   const { manifest } = loadManifest(dir);
   // Entries e-01..e-28 are in 2026-01; e-29+ roll into 2026-02. With 10 entries
   // all are 2026-01; cut before 2026-01-06 folds e-01..e-05 (dates 01..05).
   const result = compactChangelog(dir, manifest!, { before: '2026-01-06' });
   assert.deepEqual(
      result.findings.filter((f) => f.severity === 'error'),
      [],
   );
   assert.equal(result.folded, 5);
   const log = JSON.parse(fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8'));
   const compaction = log.entries[log.entries.length - 1];
   assert.equal(compaction.compacted.firstId, 'e-01');
   assert.equal(compaction.compacted.lastId, 'e-05');
   assert.ok(!checkChangelogAppendOnly(dir, CHANGELOG_REL).findings.some((f) => f.severity === 'error'));
});

test('compact with both flags folds their intersection', () => {
   const dir = seedWithEntries('leji-compact-both-', 10);
   const { manifest } = loadManifest(dir);
   // --keep 3 marks e-01..e-07 foldable; --before 2026-01-04 marks e-01..e-03.
   // The intersection (an entry must satisfy BOTH) is e-01..e-03.
   const result = compactChangelog(dir, manifest!, { keep: 3, before: '2026-01-04' });
   assert.equal(result.folded, 3);
   const log = JSON.parse(fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8'));
   const compaction = log.entries[log.entries.length - 1];
   assert.equal(compaction.compacted.firstId, 'e-01');
   assert.equal(compaction.compacted.lastId, 'e-03');
});

test('compact is a no-op when nothing folds', () => {
   const dir = seedWithEntries('leji-compact-noop-', 5);
   const { manifest } = loadManifest(dir);
   const before = fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8');
   const result = compactChangelog(dir, manifest!, { keep: 10 }); // keep more than exist
   assert.equal(result.folded, 0);
   assert.deepEqual(result.findings, []);
   assert.equal(fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8'), before, 'file unchanged on no-op');
});

test('compact dedupes the compaction id when one already exists for today', () => {
   const dir = seedWithEntries('leji-compact-dedupe-', 6);
   const today = new Date().toISOString().slice(0, 10);
   const abs = path.join(dir, CHANGELOG_REL);
   const log = JSON.parse(fs.readFileSync(abs, 'utf8'));
   log.entries[0].id = `compaction-${today}`; // collide with the id the compactor will pick
   fs.writeFileSync(abs, JSON.stringify(log, null, 2) + '\n');
   const { manifest } = loadManifest(dir);
   const result = compactChangelog(dir, manifest!, { keep: 2 });
   assert.ok(result.folded > 0);
   const after = JSON.parse(fs.readFileSync(abs, 'utf8'));
   const compaction = after.entries[after.entries.length - 1];
   assert.equal(compaction.id, `compaction-${today}-2`);
});

// --- compactChangelog API-level argument validation (no file touched) ---

for (const keep of [0, -1, 2.5]) {
   test(`compact rejects keep=${keep} as invalid-argument without touching the file`, () => {
      const dir = seedWithEntries('leji-compact-badkeep-', 5);
      const before = fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8');
      const { manifest } = loadManifest(dir);
      const result = compactChangelog(dir, manifest!, { keep });
      assert.equal(result.folded, 0);
      assert.equal(result.kept, 0);
      assert.equal(result.path, CHANGELOG_REL);
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0].rule, 'invalid-argument');
      assert.equal(result.findings[0].severity, 'error');
      assert.match(result.findings[0].message, /keep must be a positive integer/);
      assert.equal(fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8'), before, 'file untouched on invalid keep');
   });
}

for (const before of ['2026-1-1', 'nope', '2026/01/01', '20260101']) {
   test(`compact rejects malformed before=${before} as invalid-argument`, () => {
      const dir = seedWithEntries('leji-compact-badbefore-', 5);
      const { manifest } = loadManifest(dir);
      const result = compactChangelog(dir, manifest!, { before });
      assert.equal(result.folded, 0);
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0].rule, 'invalid-argument');
      assert.match(result.findings[0].message, /before must be a YYYY-MM-DD date/);
   });
}

test('compact reports changelog-required when the changelog file is missing', () => {
   const dir = seedWithEntries('leji-compact-missing-', 5);
   fs.rmSync(path.join(dir, CHANGELOG_REL));
   const { manifest } = loadManifest(dir);
   const result = compactChangelog(dir, manifest!, { keep: 2 });
   assert.equal(result.folded, 0);
   assert.equal(result.kept, 0);
   assert.ok(result.findings.some((f) => f.rule === 'changelog-required' && f.severity === 'error'));
});

test('compact --before earlier than every entry is a no-op', () => {
   const dir = seedWithEntries('leji-compact-beforenoop-', 5);
   const { manifest } = loadManifest(dir);
   const before = fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8');
   // All seeded entries are dated 2026-01-xx; a 2025 cutoff folds nothing.
   const result = compactChangelog(dir, manifest!, { before: '2025-01-01' });
   assert.equal(result.folded, 0);
   assert.deepEqual(result.findings, []);
   assert.equal(result.kept, 5);
   assert.equal(fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8'), before, 'file unchanged on no-op');
});

test('compact orders folds by the canonical (date, id) tiebreak when dates collide', () => {
   const dir = seedWithEntries('leji-compact-tiebreak-', 3);
   const abs = path.join(dir, CHANGELOG_REL);
   const log = JSON.parse(fs.readFileSync(abs, 'utf8'));
   // Three entries share one date; array order is shuffled so only the (date,id)
   // tiebreak can produce a deterministic firstId/lastId range.
   log.entries = [
      { id: 'b', date: '2026-01-01', type: 'added', summary: 'b', paths: ['docs/b.md'] },
      { id: 'c', date: '2026-01-01', type: 'added', summary: 'c', paths: ['docs/c.md'] },
      { id: 'a', date: '2026-01-01', type: 'added', summary: 'a', paths: ['docs/a.md'] },
   ];
   fs.writeFileSync(abs, JSON.stringify(log, null, 2) + '\n');
   const { manifest } = loadManifest(dir);
   const result = compactChangelog(dir, manifest!, { keep: 1 });
   assert.equal(result.folded, 2);
   const after = JSON.parse(fs.readFileSync(abs, 'utf8'));
   const compaction = after.entries[after.entries.length - 1];
   // Canonical order is a,b,c; keep 1 folds a and b (oldest two by id).
   assert.equal(compaction.compacted.firstId, 'a');
   assert.equal(compaction.compacted.lastId, 'b');
   // The survivor is the canonically-newest entry, c.
   const survivors = after.entries.filter((e: { type: string }) => e.type !== 'compaction');
   assert.deepEqual(
      survivors.map((e: { id: string }) => e.id),
      ['c'],
   );
});

test('compact refuses to write through a symlinked ancestor that escapes the root', () => {
   const dir = seedWithEntries('leji-compact-symesc-', 6);
   const outside = tmpdir('leji-compact-outside-');
   // Replace docs with a symlink to an outside dir, then point the changelog at a
   // real, foldable file living under that escaping path.
   fs.symlinkSync(outside, path.join(dir, 'docs', 'evil'));
   const rel = 'docs/evil/context-changelog.json';
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.machine = { ...(m.machine ?? {}), changelogPath: rel };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   fs.writeFileSync(
      path.join(outside, 'context-changelog.json'),
      JSON.stringify(
         {
            schemaVersion: '1.0',
            entries: [
               { id: 'e-1', date: '2026-01-01', type: 'added', summary: 'one', paths: ['docs/a.md'] },
               { id: 'e-2', date: '2026-01-02', type: 'added', summary: 'two', paths: ['docs/b.md'] },
            ],
         },
         null,
         2,
      ) + '\n',
   );
   const { manifest } = loadManifest(dir);
   const result = compactChangelog(dir, manifest!, { keep: 1 });
   assert.equal(result.folded, 0);
   assert.ok(
      result.findings.some((f) => f.severity === 'error' && /resolves outside the layer root/.test(f.message)),
      'the escape is reported as an error finding',
   );
   // Nothing rewritten through the escaping path.
   const onDisk = JSON.parse(fs.readFileSync(path.join(outside, 'context-changelog.json'), 'utf8'));
   assert.equal(onDisk.entries.length, 2, 'original file left intact');
});

// --- seedChangelogIfMissing ---

test('seedChangelogIfMissing does not seed a core-level layer', () => {
   const dir = tmpdir('leji-seed-core-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const { manifest } = loadManifest(dir);
   const result = seedChangelogIfMissing(dir, manifest!);
   assert.equal(result, null);
   assert.equal(fs.existsSync(path.join(dir, 'docs', 'context-changelog.json')), false);
});

test('seedChangelogIfMissing writes a changelog for an indexed layer when missing', () => {
   const dir = tmpdir('leji-seed-indexed-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.conformance = { ...(m.conformance ?? {}), claimedLevel: 'indexed' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   const { manifest } = loadManifest(dir);
   const rel = seedChangelogIfMissing(dir, manifest!);
   assert.equal(rel, 'docs/context-changelog.json');
   const abs = path.join(dir, rel!);
   assert.ok(fs.existsSync(abs));
   const log = JSON.parse(fs.readFileSync(abs, 'utf8'));
   assert.equal(log.entries[0].id, 'seed-changelog');
   assert.equal(log.entries[0].approvedBy, manifest!.owners.primary.name);
});

test('seedChangelogIfMissing does not re-seed when a changelog already exists', () => {
   const dir = tmpdir('leji-seed-present-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.conformance = { ...(m.conformance ?? {}), claimedLevel: 'indexed' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   const abs = path.join(dir, 'docs', 'context-changelog.json');
   const sentinel = JSON.stringify({ schemaVersion: '1.0', entries: [] }, null, 2) + '\n';
   fs.writeFileSync(abs, sentinel);
   const { manifest } = loadManifest(dir);
   const result = seedChangelogIfMissing(dir, manifest!);
   assert.equal(result, null);
   assert.equal(fs.readFileSync(abs, 'utf8'), sentinel, 'existing changelog left untouched');
});

test('seedChangelogIfMissing treats a dangling changelog link as present, never seeding through it', () => {
   // `existsSync` follows symlinks, so a dangling changelog link read as absent and the
   // seed was created at the link's missing destination. The exclusive create judges the
   // ORIGINAL entry, so any standing entry is the same no-op an existing changelog is.
   const dir = tmpdir('leji-seed-dangling-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.conformance = { ...(m.conformance ?? {}), claimedLevel: 'indexed' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   const link = path.join(dir, 'docs', 'context-changelog.json');
   fs.symlinkSync('never-created.json', link);
   const { manifest } = loadManifest(dir);

   const result = seedChangelogIfMissing(dir, manifest!);

   assert.equal(result, null, 'a standing entry is never seeded through');
   assert.equal(
      fs.existsSync(path.join(dir, 'docs', 'never-created.json')),
      false,
      "the dangling link's destination is never created",
   );
   assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the planted link is left exactly as it was');
});

test('seedChangelogIfMissing refuses a changelog link resolving outside the repository', () => {
   const dir = tmpdir('leji-seed-outlink-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const outside = tmpdir('leji-seed-outside-link-');
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.conformance = { ...(m.conformance ?? {}), claimedLevel: 'indexed' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   fs.symlinkSync(path.join(outside, 'context-changelog.json'), path.join(dir, 'docs', 'context-changelog.json'));
   const { manifest } = loadManifest(dir);

   const result = seedChangelogIfMissing(dir, manifest!);

   assert.equal(result, null, 'nothing seeded through a link that leaves the repository');
   assert.equal(fs.existsSync(path.join(outside, 'context-changelog.json')), false, 'nothing written outside the root');
});

test('seedChangelogIfMissing refuses a path escaping the root via a symlinked ancestor', () => {
   const dir = tmpdir('leji-seed-symesc-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const outside = tmpdir('leji-seed-outside-');
   fs.symlinkSync(outside, path.join(dir, 'docs', 'evil'));
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.conformance = { ...(m.conformance ?? {}), claimedLevel: 'indexed' };
   m.machine = { ...(m.machine ?? {}), changelogPath: 'docs/evil/context-changelog.json' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   const { manifest } = loadManifest(dir);
   const result = seedChangelogIfMissing(dir, manifest!);
   assert.equal(result, null, 'nothing seeded when the path escapes the root');
   assert.equal(fs.existsSync(path.join(outside, 'context-changelog.json')), false, 'nothing written outside the root');
});

// --- serializeChangelog: extra-key preservation (covers the deterministic spill order) ---

test('serializeChangelog preserves unknown entry and top-level keys in deterministic order', () => {
   const out = serializeChangelog({
      $schema: 'https://leji.org/schemas/v1.0/context-changelog.schema.json',
      schemaVersion: '1.0',
      // Extra top-level keys beyond $schema/schemaVersion/entries must be preserved.
      metadata: { source: 'test' },
      entries: [{ id: 'x', date: '2026-01-01', type: 'added', summary: 's', zebra: 1, alpha: 2 }],
   });
   const parsed = JSON.parse(out);
   assert.deepEqual(parsed.metadata, { source: 'test' }, 'extra top-level key preserved');
   const topKeys = Object.keys(parsed);
   assert.equal(topKeys[0], '$schema');
   assert.equal(topKeys[1], 'schemaVersion');
   const keys = Object.keys(parsed.entries[0]);
   // Known keys first (schema order), then extras alphabetically: alpha before zebra.
   assert.ok(keys.indexOf('alpha') < keys.indexOf('zebra'), 'extra keys spill in sorted order');
   assert.ok(keys.indexOf('summary') < keys.indexOf('alpha'), 'known keys precede extras');
   assert.equal(out.endsWith('\n'), true, 'trailing newline');
});

test('buildManifestPage: escapes hostile strings, covers drift states, byte-order sort, no timestamp', () => {
   const manifest = {
      leji: '1.0',
      name: 'demo | layer',
      description: 'line1\nline2 with | pipe',
      rootPath: 'docs/',
      bootProfilePath: 'docs/boot-profile.md',
      categories: { domain: { indexes: ['docs/context/domain.md'] } },
      agents: { 'z-role': 'docs/agents/Z.md', 'a-role': 'docs/agents/A.md' },
      owners: { primary: { name: 'Owner', contact: 'o@x.com' } },
      conformance: { claimedLevel: 'governed' },
      federation: {
         mounts: [
            {
               name: 'bravo',
               source: 'https://x/b',
               pin: 'abcdef1234567890',
               trackingRef: 'refs/heads/main',
               owner: { name: 'O|B' },
               role: 'role with | pipe and `tick`',
            },
            { name: 'alpha', source: 'https://x/a', pin: 'deadbeefcafe0000', owner: { name: 'O' }, role: 'r' },
            { name: 'charlie', source: 'https://x/c', pin: 'feedface00001111', owner: { name: '' } },
         ],
      },
   } as unknown as Parameters<typeof buildManifestPage>[0];
   const mk = (name: string, present: boolean, state: string, extra: Record<string, unknown> = {}) => ({
      name,
      sourceIdentity: `https://x/${name}`,
      pin: name === 'bravo' ? 'abcdef1234567890' : 'deadbeefcafe0000',
      trackingRef: name === 'bravo' ? 'refs/heads/main' : null,
      present,
      verified: null,
      pinReport: {
         state,
         comparedRef: null,
         comparisonRepository: null,
         witnessProvenance: null,
         ancestryComplete: true,
         observedAt: 'WALLCLOCK-SHOULD-NOT-RENDER',
         ...extra,
      },
   });
   const statuses = [
      mk('bravo', true, 'diverged', { ahead: 2, behind: 3 }),
      mk('alpha', false, 'unrelated'),
   ] as unknown as Parameters<typeof buildManifestPage>[1];
   const page = buildManifestPage(manifest, statuses);
   assert.ok(!page.includes('WALLCLOCK'), 'observedAt / wall-clock is never rendered (determinism)');
   assert.ok(page.indexOf('| alpha ') < page.indexOf('| bravo '), 'mounts sorted by byte order, not manifest order');
   assert.ok(page.includes('role with \\| pipe'), 'a pipe inside a cell is escaped, not a column break');
   assert.ok(page.includes('O\\|B'), 'a pipe in the owner cell is escaped');
   assert.ok(page.includes('diverged (ahead 2, behind 3)'), 'diverged drift label with counts');
   assert.ok(page.includes('| unknown |'), 'unknown drift label');
   assert.ok(page.includes('not hydrated') && /\| hydrated \|/.test(page), 'availability rendered both ways');
   assert.ok(page.indexOf('a-role') < page.indexOf('z-role'), 'agents sorted by byte order');
   assert.ok(page.includes('claims `governed`'), 'claimed conformance shown');
   assert.ok(page.includes('\\`tick'), 'a backtick inside a cell is escaped, not left active');
   assert.ok(page.includes('**Declared**') && page.includes('**Observed**'), 'the declared-vs-observed key is present');
   assert.ok(page.includes('**Declared index files:**'), 'categories shown as a count summary, not a path dump');
   assert.ok(page.includes('mounts hydrated locally'), 'federation shows an observed-state summary line');
   assert.ok(
      page.includes('· 2 drifting from pin'),
      'unrelated counts as drift and the count is always shown (bravo diverged + alpha unrelated)',
   );
   assert.ok(page.includes('unrelated'), 'the unrelated drift label is rendered');
   assert.ok(
      page.includes('**Roles**') && page.includes('- **alpha**: r'),
      'role descriptions move below the table as a per-mount list',
   );
   assert.ok(
      !/\| Mount \| Availability \| Drift \| Owner \| Pin \| Source \| Role \|/.test(page),
      'Role is no longer a table column',
   );
   // Declaration-driven, columns Mount|Availability|Drift|Owner|…: charlie has no status and no role/owner-name.
   assert.ok(
      /\| charlie \| unknown \| unknown \| \u2014 \|/.test(page),
      'no status → unknown availability+drift; absent owner → em dash',
   );
   assert.ok(
      page.includes('| unknown | unknown |'),
      'a declared mount with no status shows unknown availability + drift',
   );
   // Mermaid federation graph: flat host → mounts, index ids on the same byte-sorted order.
   assert.ok(page.includes('```mermaid') && page.includes('flowchart LR'), 'mermaid federation graph rendered');
   assert.ok(page.includes('host --> m0') && page.includes('host --> m2'), 'host edges to every declared mount');
   assert.ok(page.includes('m0["alpha"]'), 'first graph node is the byte-first mount (alpha)');
   const noMounts = buildManifestPage(
      { ...(manifest as object), federation: undefined } as typeof manifest,
      [] as typeof statuses,
   );
   assert.ok(noMounts.includes('No federated mounts are declared'), 'empty mounts handled, not an error');
});

test('buildDecisionsPage: file-name order, presentation numbers, supersession links, degraded rows, escaping', () => {
   const manifest = {
      leji: '1.0',
      name: 'demo | layer',
      rootPath: 'docs/',
      bootProfilePath: 'docs/boot-profile.md',
      categories: { decisions: { indexes: ['docs/context/decisions.md'] } },
   } as unknown as Parameters<typeof buildDecisionsPage>[0];
   const rec = (relPath: string, frontmatter: Record<string, unknown> | null) => ({
      relPath,
      frontmatter,
      body: '',
      findings: [],
   });
   // Deliberately out of order, so the page's own sort is what the assertions read.
   const records = [
      rec('docs/decisions/0017-later.md', { id: 'later', title: 'Later', status: 'accepted', date: '2026-07-01' }),
      rec('outside/0003-elsewhere.md', {
         id: 'elsewhere',
         title: 'Elsewhere',
         status: 'accepted',
         date: '2026-03-01',
      }),
      rec('docs/decisions/0006-gap.md', {
         id: 'gap',
         title: 'Gap `tick` | pipe [b] <i>',
         status: 'superseded',
         date: '2026-06-01',
         supersededBy: 'later',
      }),
      rec('docs/decisions/no-number.md', {
         id: 'no-number',
         title: 'No number',
         status: 'proposed',
         date: '2026-04-01',
      }),
      rec('docs/decisions/0002-dangling.md', {
         id: 'dangling',
         title: 'Dangling',
         status: 'superseded',
         date: '2026-05-01',
         supersededBy: 'nobody',
      }),
      rec('docs/decisions/0009-mangled.md', null),
   ] as unknown as Parameters<typeof buildDecisionsPage>[1];
   const page = buildDecisionsPage(manifest, records);

   assert.ok(page.startsWith('# demo \\| layer: Decisions\n'), 'titled from the layer, escaped');
   assert.ok(page.includes("Generated from the decision records' frontmatter"), 'the page says where it comes from');
   assert.ok(
      page.includes('| Number | Decision | Status | Date | Supersedes | Superseded by |'),
      'the declared columns',
   );
   // Byte order by file name, which is the numbering series: `outside/` sorts after
   // every `docs/` record whatever number its own file name carries.
   const at = (needle: string): number => {
      const i = page.indexOf(needle);
      assert.notEqual(i, -1, `row present: ${needle}`);
      return i;
   };
   assert.ok(
      at('| 0002 |') < at('| 0006 |') && at('| 0006 |') < at('| 0009 |') && at('| 0009 |') < at('| 0017 |'),
      'rows follow the file name in byte order',
   );
   assert.ok(at('| 0017 |') < at('| 0003 |'), 'an out-of-root record sorts by its path, not its number');
   // Presentation, not identity: `decisionNumberKey` would render these 2, 6, 9, 17.
   assert.ok(!/\| (2|6|9|17) \|/.test(page), 'the leading zeros are kept exactly as the file name writes them');
   assert.ok(
      page.includes('|  | [No number](/decisions/no-number.md) | proposed | 2026-04-01 |  |  |'),
      'a file name without the number convention leaves the column blank',
   );
   // Supersession: linked when the id names a record on this page, plain otherwise.
   assert.ok(page.includes('[later](/decisions/0017-later.md)'), 'a resolving pointer links to the record');
   assert.ok(page.includes('| nobody |'), 'a pointer at no record shows as text');
   assert.ok(!page.includes('[nobody]('), 'and is never linked to a route that would 404');
   assert.ok(
      page.includes('| 0009 | [0009-mangled.md](/decisions/0009-mangled.md) |  |  |  |  |'),
      'unreadable frontmatter: the file name, then blank cells',
   );
   assert.ok(
      page.includes('[Gap \\`tick\\` \\| pipe \\[b\\] &lt;i&gt;](/decisions/0006-gap.md)'),
      'a title cannot break the row, close the link, or land as live HTML',
   );
   assert.ok(page.includes('| 0003 | Elsewhere | accepted |'), 'an unservable record is named, not linked');
   assert.ok(!page.includes('](/0003-elsewhere.md)'), 'nothing links outside the context root');
   assert.equal(page.endsWith('|\n'), true, 'trailing newline after the last row');
});

test('viewer: a layer with no decisions category gets no decisions page, entry, or export copy', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   delete manifest!.categories.decisions;
   const result = generateViewer(dir, manifest!);
   assert.ok(!result.written.includes('.leji/viewer/_decisions.md'), 'no page is written');
   assert.ok(!fs.existsSync(path.join(dir, '.leji', 'viewer', '_decisions.md')));
   const sidebar = fs.readFileSync(path.join(dir, '.leji', 'viewer', '_sidebar.md'), 'utf8');
   assert.ok(!sidebar.includes('/_decisions.md'), 'and no sidebar entry links one');
   // The export's copy is conditional on the same predicate: an unconditional one
   // would refuse the missing chrome file and fail the whole build.
   const built = buildViewer(dir, manifest!);
   assert.ok(built.wrote, 'the export still runs');
   assert.ok(!fs.existsSync(path.join(dir, built.out, 'content', '_decisions.md')), 'and carries no decisions page');
});

test('buildDecisionsPage: a hostile file name cannot break out of a link destination', () => {
   const manifest = {
      leji: '1.0',
      name: 'fixture',
      rootPath: 'docs/',
      bootProfilePath: 'docs/boot-profile.md',
      categories: { decisions: { indexes: ['docs/context/decisions.md'] } },
   } as unknown as Parameters<typeof buildDecisionsPage>[0];
   // A newline is a legal POSIX file-name byte, and a bare CommonMark destination
   // ends at one, so an unencoded name closes the link and injects everything after
   // it into the page as markdown. The page takes its records as data, so the vector
   // needs no fixture on disk: it goes straight through the seam that renders it.
   const hostile = 'docs/decisions/0001-a.md)\n| 9999 | [pwned](/evil.md) | forged | row |  |  |\n[x](y.md';
   const records = [
      {
         relPath: hostile,
         frontmatter: { id: 'a', title: 'A', status: 'accepted', date: '2026-01-01' },
         body: '',
         findings: [],
      },
   ] as unknown as Parameters<typeof buildDecisionsPage>[1];
   const page = buildDecisionsPage(manifest, records);

   const rows = page
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('| Number') && !l.startsWith('| ---'));
   assert.equal(rows.length, 1, 'one record renders exactly one row, whatever its file name says');
   assert.ok(!page.includes('| 9999 |'), 'the forged row never becomes a row');
   assert.ok(!page.includes('[pwned]('), 'and the forged link never becomes a link');
   // Percent-encoded rather than escaped: a backslash does not help, because it is
   // the character itself that ends the destination.
   assert.ok(page.includes('%0A'), 'the newline is percent-encoded into the destination');
   assert.ok(page.includes('%20'), 'so is the space, which ends a bare destination too');
});

test('buildDecisionsPage: plain cells stay plain, so a bracketed value never becomes a link', () => {
   const manifest = {
      leji: '1.0',
      name: '[layer](/evil.md)',
      rootPath: 'docs/',
      bootProfilePath: 'docs/boot-profile.md',
      categories: { decisions: { indexes: ['docs/context/decisions.md'] } },
   } as unknown as Parameters<typeof buildDecisionsPage>[0];
   const records = [
      {
         relPath: 'docs/decisions/0001-a.md',
         frontmatter: {
            id: 'a',
            title: 'A',
            // Status is plain text by design, so it must not be able to render
            // as anything else; the date cell takes the same escape.
            status: '[accepted](/evil.md)',
            date: '[2026-01-01](/evil.md)',
            supersededBy: '[gone](/evil.md)',
         },
         body: '',
         findings: [],
      },
      {
         // Outside rootPath: named, never linked. Its own title must not smuggle a
         // link back in through the very cell that exists to keep it unlinked.
         relPath: 'elsewhere/0002-b.md',
         frontmatter: { id: 'b', title: '[B](/evil.md)', status: 'accepted', date: '2026-01-02' },
         body: '',
         findings: [],
      },
   ] as unknown as Parameters<typeof buildDecisionsPage>[1];
   const page = buildDecisionsPage(manifest, records);

   // The escaped forms below still CONTAIN the substring `](/evil.md)`; what makes
   // them inert is the backslash on the opening bracket. So the blanket assertion
   // is about an ACTIVE link: an unescaped `[` that reaches `](/evil.md)`.
   assert.ok(
      !/(^|[^\\])\[[^\]]*\]\(\/evil\.md\)/.test(page),
      'no interpolated value anywhere on the page renders as an active link',
   );
   assert.ok(page.includes('\\[accepted\\](/evil.md)'), 'a bracketed status is shown inert, not rendered');
   assert.ok(page.includes('\\[2026-01-01\\](/evil.md)'), 'the date cell takes the same escape');
   assert.ok(page.includes('\\[gone\\](/evil.md)'), 'an unresolved supersession id is shown inert');
   assert.ok(page.includes('\\[B\\](/evil.md)'), 'an out-of-root title is named inert, never linked');
   assert.ok(page.startsWith('# \\[layer\\](/evil.md): Decisions'), 'the heading is inert too');
});

test('buildDecisionsPage: the first listed record reserves its id even when it is unlinkable', () => {
   const manifest = {
      leji: '1.0',
      name: 'fixture',
      rootPath: 'docs/',
      bootProfilePath: 'docs/boot-profile.md',
      categories: { decisions: { indexes: ['docs/context/decisions.md'] } },
   } as unknown as Parameters<typeof buildDecisionsPage>[0];
   // Two records share an id (a validation error this page does not adjudicate) and
   // the FIRST in byte order is outside rootPath, so it has no route. Reserving on
   // route rather than on listing would skip it and hand the link to the second.
   const records = [
      {
         relPath: 'docs/decisions/0002-in-root.md',
         frontmatter: { id: 'dup', title: 'In root', status: 'accepted', date: '2026-01-02' },
         body: '',
         findings: [],
      },
      {
         relPath: 'docs/decisions/0003-pointer.md',
         frontmatter: { id: 'ptr', title: 'Pointer', status: 'superseded', date: '2026-01-03', supersededBy: 'dup' },
         body: '',
         findings: [],
      },
      {
         relPath: 'archive/0001-out-of-root.md',
         frontmatter: { id: 'dup', title: 'Out of root', status: 'accepted', date: '2026-01-01' },
         body: '',
         findings: [],
      },
   ] as unknown as Parameters<typeof buildDecisionsPage>[1];
   const page = buildDecisionsPage(manifest, records);

   // 'archive/…' sorts before 'docs/…' in byte order, so the unlinkable one is first.
   assert.ok(page.indexOf('Out of root') < page.indexOf('In root'), 'the out-of-root record is the first listed');
   assert.ok(!page.includes('[dup](/decisions/0002-in-root.md)'), 'the later duplicate never takes the reserved id');
   assert.ok(page.includes('| dup |'), 'the pointer renders as plain text, the reservation carrying no route');
});

test('viewer: generates viewer + sidebar that reflect the layer', () => {
   const dir = copyExample();
   fs.rmSync(path.join(dir, 'docs', 'overview.md'), { force: true }); // drop the example's own overview so the seed runs
   const { manifest } = loadManifest(dir);
   const result = generateViewer(dir, manifest!);
   assert.deepEqual(result.written, [
      '.leji/viewer/index.html',
      '.leji/viewer/_sidebar.md',
      '.leji/viewer/assets/docsify-copy-code.min.js',
      '.leji/viewer/assets/docsify-mermaid.js',
      '.leji/viewer/assets/docsify-sidebar-collapse.min.css',
      '.leji/viewer/assets/docsify-sidebar-collapse.min.js',
      '.leji/viewer/assets/docsify.min.js',
      '.leji/viewer/assets/leji-logo.svg',
      '.leji/viewer/assets/mermaid.min.js',
      '.leji/viewer/assets/prism-bash.min.js',
      '.leji/viewer/assets/prism-json.min.js',
      '.leji/viewer/assets/prism-markdown.min.js',
      '.leji/viewer/assets/prism-typescript.min.js',
      '.leji/viewer/assets/roboto-mono-400-latin-ext.woff2',
      '.leji/viewer/assets/roboto-mono-400-latin.woff2',
      '.leji/viewer/assets/roboto-mono-400-vietnamese.woff2',
      '.leji/viewer/assets/search.min.js',
      '.leji/viewer/assets/source-sans-pro-300-latin-ext.woff2',
      '.leji/viewer/assets/source-sans-pro-300-latin.woff2',
      '.leji/viewer/assets/source-sans-pro-300-vietnamese.woff2',
      '.leji/viewer/assets/source-sans-pro-400-latin-ext.woff2',
      '.leji/viewer/assets/source-sans-pro-400-latin.woff2',
      '.leji/viewer/assets/source-sans-pro-400-vietnamese.woff2',
      '.leji/viewer/assets/source-sans-pro-600-latin-ext.woff2',
      '.leji/viewer/assets/source-sans-pro-600-latin.woff2',
      '.leji/viewer/assets/source-sans-pro-600-vietnamese.woff2',
      '.leji/viewer/assets/third-party-licenses.txt',
      '.leji/viewer/assets/viewer-boot.js',
      '.leji/viewer/assets/vue-dark.css',
      '.leji/viewer/assets/vue.css',
      '.leji/viewer/assets/zoom-image.min.js',
      'docs/overview.md',
      '.leji/viewer/_manifest.md',
      '.leji/viewer/_decisions.md',
      '.leji/viewer/_routes.json',
      '.leji/viewer/_404.md',
   ]);
   const viewer = path.join(dir, '.leji', 'viewer');
   // The Manifest page is generated chrome in the viewer dir (reserved underscore
   // name, collision-free) and pinned, like the sidebar.
   const manifestPage = fs.readFileSync(path.join(viewer, '_manifest.md'), 'utf8');
   assert.ok(manifestPage.startsWith('# '), 'manifest page has a title heading');
   assert.ok(/:\s*Manifest/.test(manifestPage), 'title ends with ": Manifest"');
   assert.ok(manifestPage.includes('## Identity') && manifestPage.includes('## Entrypoints'), 'core sections present');
   const sidebarMd = fs.readFileSync(path.join(viewer, '_sidebar.md'), 'utf8');
   assert.ok(sidebarMd.includes('[📄 Manifest](/_manifest.md)'), 'Manifest page is pinned in the sidebar');
   const html = fs.readFileSync(path.join(viewer, 'index.html'), 'utf8');
   assert.ok(html.includes('acme-billing-context'), 'layer name baked into the JSON config');
   assert.ok(html.includes('viewer-boot.js'), 'boot script (carrying the frontmatter hook) is wired');
   const bootJs = fs.readFileSync(path.join(viewer, 'assets', 'viewer-boot.js'), 'utf8');
   assert.ok(bootJs.includes('stripFrontmatter'), 'frontmatter hook present in the vendored boot script');
   // The content mount is the SDK's value, carried in the config block; the boot
   // script routes from it instead of hardcoding a root, which is what lets the
   // export flavor be relative.
   assert.ok(bootJs.includes('basePath: lejiContentBase'), 'the boot script routes from the generated base');
   assert.ok(html.includes('"basePath":"/content/"'), 'the served flavor mounts content at the app root');
   assert.ok(html.includes('"homepage":"overview.md"'), 'the overview is the homepage');
   assert.ok(html.includes('<title>acme-billing-context</title>'), 'escaped layer name in title');
   // Default theming: the Leji mark (in the name HTML, served relative to the page so
   // basePath does not break it) and the brand green, with the mermaid node-text
   // color the SDK computed for it (dark, at 5.14:1 against the accent).
   assert.ok(html.includes('/assets/leji-logo.svg'), 'default Leji logo wired into the name');
   assert.ok(html.includes('"themeColor":"#009F71"'), 'default brand color wired');
   assert.ok(
      html.includes('"lejiMermaidTextColor":"#1a1a1a"'),
      'the computed mermaid text color travels in the config',
   );
   // A configured accent is computed over too, not just the default: a dark accent
   // flips the mermaid node text to white, end to end through the generator.
   const darkDir = copyExample();
   const { manifest: darkManifest } = loadManifest(darkDir);
   darkManifest!.viewer = { theme: { primary: '#164E42' } };
   generateViewer(darkDir, darkManifest!);
   const darkHtml = fs.readFileSync(path.join(darkDir, '.leji', 'viewer', 'index.html'), 'utf8');
   assert.ok(darkHtml.includes('"themeColor":"#164E42"'), 'configured accent wired');
   assert.ok(
      darkHtml.includes('"lejiMermaidTextColor":"#ffffff"'),
      'the mermaid text color is recomputed for the configured accent',
   );
   // Mermaid is on by default: the two scripts + their assets are present.
   assert.ok(html.includes('assets/mermaid.min.js'), 'mermaid script wired by default');
   assert.ok(html.includes('assets/docsify-mermaid.js'), 'mermaid plugin wired by default');
   assert.ok(fs.existsSync(path.join(viewer, 'assets', 'mermaid.min.js')), 'mermaid asset copied');
   // The mark is vendored by bytes, so its color travels with it: the default logo
   // wears the brand green, never the retired gold.
   const logoSvg = fs.readFileSync(path.join(viewer, 'assets', 'leji-logo.svg'), 'utf8');
   assert.match(logoSvg, /fill="#009F71"/i, 'the vendored mark is Leji green');
   // The vendored assets (core + theme + search/collapse plugins) land alongside
   // the page (no remote CDN).
   assert.ok(fs.existsSync(path.join(viewer, 'assets', 'docsify.min.js')));
   assert.ok(fs.existsSync(path.join(viewer, 'assets', 'vue.css')));
   assert.ok(fs.existsSync(path.join(viewer, 'assets', 'search.min.js')));
   assert.ok(fs.existsSync(path.join(viewer, 'assets', 'docsify-sidebar-collapse.min.js')));
   assert.ok(!fs.existsSync(path.join(viewer, 'assets', 'PROVENANCE.txt')), 'provenance not copied');
   const sidebar = fs.readFileSync(path.join(viewer, '_sidebar.md'), 'utf8');
   assert.equal(
      sidebar,
      [
         '- [🤖 Boot profile](/boot-profile.md)',
         '- [📄 Manifest](/_manifest.md)',
         '',
         '---',
         '',
         '- **🤖 Agents**',
         '  - [Agent Core](/agents/core.md)',
         '  - [Thought Partner (Codex)](/agents/thought-partner.md)',
         '- **📖 Domain**',
         '  - [Glossary](/domain/glossary.md)',
         '- **⚙️ System**',
         '  - [Invariants](/system/invariants.md)',
         '- **🧭 Decisions**',
         '  - [Decisions index](/_decisions.md)',
         '  - [0001. Adopt the Leji context layer](/decisions/0001-adopt-leji.md)',
         '',
      ].join('\n'),
   );
   // Deterministic: regeneration is byte-identical.
   generateViewer(dir, manifest!);
   assert.equal(fs.readFileSync(path.join(viewer, '_sidebar.md'), 'utf8'), sidebar);
});

test('viewer: brand config (logo, primary color, title, favicon, pins) flows into the viewer', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   manifest!.viewer = {
      logo: 'assets/brand.svg',
      theme: { primary: '#FF6600' },
      title: 'Acme Billing',
      favicon: 'assets/icon.svg',
      pins: ['docs/domain/glossary.md', 'docs/nope.md'],
   };
   const result = generateViewer(dir, manifest!);
   const viewer = path.join(dir, '.leji', 'viewer');
   const html = fs.readFileSync(path.join(viewer, 'index.html'), 'utf8');
   // A relative logo path is served from the content mount; absolute/url is used as-is.
   assert.ok(html.includes('/content/assets/brand.svg'), 'configured logo resolved under /content/');
   assert.ok(html.includes('"themeColor":"#FF6600"'), 'configured primary color wins');
   assert.ok(html.includes('<title>Acme Billing</title>'), 'viewer.title drives the page title');
   assert.ok(html.includes('href="/content/assets/icon.svg"'), 'configured favicon resolved under /content/');
   const sidebar = fs.readFileSync(path.join(viewer, '_sidebar.md'), 'utf8');
   const top = sidebar.split('---')[0];
   assert.ok(top.includes('- [Glossary](/domain/glossary.md)'), 'pinned page renders in the top zone');
   assert.ok(
      result.findings.some((f) => f.rule === 'viewer-pin-missing' && f.path === 'docs/nope.md'),
      'a missing pin is surfaced, not silently dropped',
   );
});

test('viewer: seeds an editable overview homepage whose markers stand empty', () => {
   const dir = copyExample();
   fs.rmSync(path.join(dir, 'docs', 'overview.md'), { force: true }); // drop the example's own overview so the seed runs
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const overview = path.join(dir, 'docs', 'overview.md');
   assert.ok(fs.existsSync(overview), 'overview.md seeded at the content root');
   const text = fs.readFileSync(overview, 'utf8');
   assert.match(text, /^# acme-billing-context$/m, 'titled with the layer name');
   assert.match(text, /<!-- leji:generated-map:start -->/, 'carries the map markers');
   // The map is derived from the index, so the seed carries the placement mark and
   // one line saying where the map comes from, never a copy of the map itself.
   assert.equal(
      text.split('<!-- leji:generated-map:start -->\n')[1].split('\n<!-- leji:generated-map:end -->')[0],
      '<!-- the layer map is rendered here by the viewer and by leji export -->',
      'the markers wrap exactly the rendering note',
   );
   assert.ok(!text.includes('```mermaid\nflowchart LR'), 'no map is written into the source file');
   assert.match(text, /this file is never rewritten/, 'the seed says so in its own prose');
});

test('viewer: the layer map is rendered from the index, never written into the source', () => {
   const dir = copyExample();
   fs.rmSync(path.join(dir, 'docs', 'overview.md'), { force: true }); // drop the example's own overview so the seed runs
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const overview = path.join(dir, 'docs', 'overview.md');
   const seeded = fs.readFileSync(overview);
   // A second run over the same tree writes nothing: the seed happens once.
   generateViewer(dir, manifest!);
   assert.deepEqual(fs.readFileSync(overview), seeded, 'a second run leaves the seeded page byte-identical');
   // The owner rewrites the prose, keeps the markers, and leaves a stale map inside
   // them. Adding a document changes the counts the map would show.
   const edited = `# My own title\n\nHand-written intro.\n\n<!-- leji:generated-map:start -->\nstale\n<!-- leji:generated-map:end -->\n\nMore prose.\n`;
   fs.writeFileSync(overview, edited);
   fs.writeFileSync(path.join(dir, 'docs', 'domain', 'pricing.md'), '# Pricing\n\nHow we price.\n');
   const before = crypto.createHash('sha256').update(fs.readFileSync(overview)).digest('hex');
   const result = generateViewer(dir, manifest!);
   assert.equal(
      crypto.createHash('sha256').update(fs.readFileSync(overview)).digest('hex'),
      before,
      'a reindex that changes the map leaves overview.md byte-identical',
   );
   assert.ok(
      !result.findings.some((f) => f.rule === 'overview-markers-missing'),
      'no warning when the markers are intact',
   );
   // The map exists at render time, from the same entries the run projected.
   const rendered = renderOverview(edited, manifest!, result.indexEntries);
   assert.equal(rendered.markersFound, true, 'the markers are the placement mark');
   assert.match(rendered.text, /^# My own title$/m, 'owner prose preserved around the map');
   assert.match(rendered.text, /More prose\./, 'trailing prose preserved');
   assert.match(rendered.text, /```mermaid\nflowchart LR/, 'the rendered page carries the map');
   assert.ok(!rendered.text.includes('\nstale\n'), 'the stale block is ignored, not merged');
   assert.match(rendered.text, /cat_domain\["📖 Domain · 2 docs"\]/, 'the rendered counts are the tree of today');
   // The rendered map is exactly what buildLayerMap produces for those entries.
   assert.ok(
      rendered.text.includes('```mermaid\n' + buildLayerMap(manifest!, result.indexEntries) + '\n```'),
      'the map block is buildLayerMap between fences',
   );
});

test('viewer: an overview without markers is left untouched and warns', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const overview = path.join(dir, 'docs', 'overview.md');
   const custom = '# Fully custom\n\nNo markers here at all.\n';
   fs.writeFileSync(overview, custom);
   const result = generateViewer(dir, manifest!);
   assert.equal(fs.readFileSync(overview, 'utf8'), custom, 'a marker-less overview is never modified');
   assert.ok(
      result.findings.some(
         (f) =>
            f.rule === 'overview-markers-missing' &&
            f.severity === 'warning' &&
            f.message === 'overview.md has no generated-map markers; the map is not rendered',
      ),
      'warns that the map has nowhere to render',
   );
   // With nowhere to put it, the page renders as its own source bytes.
   assert.deepEqual(renderOverview(custom, manifest!, result.indexEntries), { text: custom, markersFound: false });
});

test('viewer build: exports a self-contained static folder carrying the protect warning', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   const r = buildViewer(dir, manifest!, 'out');
   assert.equal(r.out, 'out');
   const out = path.join(dir, 'out');
   // Chrome at the web root.
   assert.ok(fs.existsSync(path.join(out, 'index.html')));
   assert.ok(fs.existsSync(path.join(out, 'assets', 'docsify.min.js')));
   // The layer's markdown under /content/ (including the seeded overview + sidebar).
   assert.ok(fs.existsSync(path.join(out, 'content', 'boot-profile.md')));
   assert.ok(fs.existsSync(path.join(out, 'content', 'overview.md')));
   assert.ok(fs.existsSync(path.join(out, 'content', '_sidebar.md')));
   assert.ok(fs.existsSync(path.join(out, 'content', 'domain', 'glossary.md')));
   // The contained, regenerable .leji/ is never exported into the content.
   assert.ok(!fs.existsSync(path.join(out, 'content', '.leji')));
   // The protect-your-context warning rides in the exported index.html as a comment.
   const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
   assert.match(html, /^<!--/, 'warning comment is prepended');
   assert.match(html, /Host the exported folder behind internal authentication/);
});

test('viewer build: the default output is the dist role of the unified tree', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   const r = buildViewer(dir, manifest!);
   assert.equal(r.out.split(path.sep).join('/'), '.leji/dist', 'the default output is root .leji/dist');
   assert.ok(fs.existsSync(path.join(dir, '.leji', 'dist', 'index.html')));
   assert.ok(fs.existsSync(path.join(dir, '.leji', 'dist', 'content', 'boot-profile.md')));
   // The pre-1.4 locations are never created, and nothing reads or writes a tree
   // under the context root: a run leaves rootPath/.leji/ absent.
   assert.ok(!fs.existsSync(path.join(dir, 'docs', '.leji')), 'no tree under the context root');
   assert.ok(!fs.existsSync(path.join(dir, '.leji', 'viewer-dist')), 'the old output name is not used');
});

test('viewer build: --out never resolves inside .leji/ except exactly .leji/dist', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   // The roles are the tool's own: an export target inside any of them is refused,
   // including a role this version has never heard of, because the rule denies by
   // name rather than listing what to protect.
   for (const target of ['.leji', '.leji/mounts', '.leji/mounts/cache', '.leji/viewer', '.leji/work', '.leji/future']) {
      assert.throws(() => buildViewer(dir, manifest!, target), /reserved for the tool's own roles/, target);
   }
   // The canary bytes a refusal must never have touched: the private roles are still
   // exactly as planted.
   fs.mkdirSync(path.join(dir, '.leji', 'mounts', 'store'), { recursive: true });
   fs.writeFileSync(path.join(dir, '.leji', 'mounts', 'store', 'keep'), 'private\n');
   assert.throws(() => buildViewer(dir, manifest!, '.leji/mounts'), /reserved for the tool's own roles/);
   assert.equal(fs.readFileSync(path.join(dir, '.leji', 'mounts', 'store', 'keep'), 'utf8'), 'private\n');
   // The reservation is exact, not a subtree: `.leji/dist` is a target a caller may
   // name, and everything under it is not: the export owns that directory whole.
   for (const nested of ['.leji/dist/subdir', '.leji/dist/a/b']) {
      assert.throws(() => buildViewer(dir, manifest!, nested), /never a path inside it/, nested);
   }
   // Spelling the same target absolutely is the same target: `--out` is resolved
   // before it is judged, so an absolute path reaches the reservation exactly as a
   // relative one does.
   for (const nested of [path.join(dir, '.leji', 'dist', 'subdir'), path.join(dir, '.leji', 'dist', 'a', 'b')]) {
      assert.throws(() => buildViewer(dir, manifest!, nested), /never a path inside it/, nested);
   }
   // The reserved role itself is the one accepted spelling.
   assert.doesNotThrow(() => buildViewer(dir, manifest!, '.leji/dist'));
   assert.ok(fs.existsSync(path.join(dir, '.leji', 'dist', 'index.html')));
});

/** Whether this directory sits on a filesystem that cannot tell `.leji` from
 * `.LEJI`. Asked of the volume rather than inferred from the platform: a
 * case-sensitive volume on macOS and a case-insensitive one on Linux both exist. */
function caseInsensitiveFs(dir: string): boolean {
   const probe = path.join(dir, 'leji-case-probe');
   fs.mkdirSync(probe, { recursive: true });
   try {
      return fs.existsSync(path.join(dir, 'LEJI-CASE-PROBE'));
   } finally {
      fs.rmSync(probe, { recursive: true, force: true });
   }
}

test('viewer build: --out is judged in resolved form, not as spelled', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   fs.mkdirSync(path.join(dir, '.leji', 'mounts', 'store'), { recursive: true });
   fs.writeFileSync(path.join(dir, '.leji', 'mounts', 'store', 'keep'), 'private\n');
   // A symlink is a spelling, not an exemption: what the write would land in is what
   // the reservation judges, so an ordinary-looking --out that redirects into a
   // private role is refused exactly as the literal path is.
   fs.symlinkSync(path.join('.leji', 'mounts'), path.join(dir, 'redirect'));
   assert.throws(
      () => buildViewer(dir, manifest!, 'redirect/export'),
      /reserved for the tool's own roles/,
      'a redirected --out is refused',
   );
   assert.ok(!fs.existsSync(path.join(dir, '.leji', 'mounts', 'export')), 'and nothing was written through it');
   assert.equal(fs.readFileSync(path.join(dir, '.leji', 'mounts', 'store', 'keep'), 'utf8'), 'private\n');
   // Where the filesystem cannot tell the two spellings apart, `.LEJI/` names the
   // reserved role and is refused as one. Where it can, `.LEJI/` is an ordinary
   // directory name and there is nothing to assert, so the volume decides.
   if (caseInsensitiveFs(dir)) {
      assert.throws(
         () => buildViewer(dir, manifest!, '.LEJI/mounts/export'),
         /reserved for the tool's own roles/,
         'a case-variant spelling of a reserved role is the reserved role',
      );
      assert.ok(!fs.existsSync(path.join(dir, '.leji', 'mounts', 'export')), 'and nothing was written under it');
   }
   // The redirection rule is about the destination, not about symlinks: one that
   // lands somewhere ordinary still exports.
   fs.mkdirSync(path.join(dir, 'real-out'));
   fs.symlinkSync('real-out', path.join(dir, 'link-out'));
   assert.doesNotThrow(() => buildViewer(dir, manifest!, 'link-out'));
   assert.ok(fs.existsSync(path.join(dir, 'real-out', 'index.html')), 'the export landed in the resolved target');
});

test('viewer build: the export flavor is generated, and carries no root-absolute URL', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   buildViewer(dir, manifest!);
   const served = fs.readFileSync(path.join(dir, '.leji', 'viewer', 'index.html'), 'utf8');
   const exported = fs.readFileSync(path.join(dir, '.leji', 'dist', 'index.html'), 'utf8');
   // One code path, two flavors: the servable area holds the app-root base, the
   // export holds the relative one. index.html is the only file that differs.
   assert.ok(served.includes('"basePath":"/content/"'), 'the served flavor mounts content at the app root');
   assert.ok(served.includes('href="/assets/leji-logo.svg"'), 'the served favicon is app-root absolute');
   assert.ok(exported.includes('"basePath":"content/"'), 'the exported flavor mounts content relative to the page');
   assert.ok(!exported.includes('"basePath":"/content/"'), 'no export-flavored page keeps the app-root base');
   // The machine-checkable proxy gate for subpath hosting: nothing in the exported
   // shell (attributes or config) addresses the server root. (Sidebar link
   // destinations are route strings resolved against basePath, not fetch paths, and
   // live in _sidebar.md, not here.)
   const body = exported.slice(exported.indexOf('-->') + 3);
   assert.equal(
      (body.match(/(?:href|src)="\/[^"]*"/g) ?? []).join(', '),
      '',
      'no root-absolute href/src in the exported shell',
   );
   assert.equal(
      (body.match(/\\"\/(?:content|assets)\/[^\\"]*\\"/g) ?? []).join(', '),
      '',
      'no root-absolute URL inside the exported config block',
   );
   // The servable area never holds export-flavored bytes, and the two trees agree on
   // everything else the chrome ships.
   for (const rel of ['assets/viewer-boot.js', 'assets/docsify.min.js']) {
      assert.deepEqual(
         fs.readFileSync(path.join(dir, '.leji', 'dist', rel)),
         fs.readFileSync(path.join(dir, '.leji', 'viewer', rel)),
         `${rel} is flavor-neutral`,
      );
   }
});

test('viewer build: refuses an --out inside the context root, leaving governed content intact', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   const glossary = path.join(dir, 'docs', 'domain', 'glossary.md');
   const before = fs.readFileSync(glossary, 'utf8');
   // The reported reproduction: exporting into a governed directory used to rm -rf
   // it and then recurse into its own output until the paths grew too long.
   assert.throws(() => buildViewer(dir, manifest!, 'docs/domain'), /refusing to build the viewer/);
   assert.equal(fs.readFileSync(glossary, 'utf8'), before, 'governed content survives the refusal');
   // The context root itself, and a directory containing it, are refused too.
   assert.throws(() => buildViewer(dir, manifest!, 'docs'), /refusing to build the viewer/);
   assert.throws(() => buildViewer(dir, manifest!, '.'), /refusing to build the viewer/);
});

test('viewer build: clears a previous export, never a directory it did not write', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   // A fresh target, then the same target again: the second run recognizes its own
   // export by the marker comment and clears it.
   buildViewer(dir, manifest!, 'out');
   fs.writeFileSync(path.join(dir, 'out', 'stale.txt'), 'from the previous export');
   buildViewer(dir, manifest!, 'out');
   assert.ok(!fs.existsSync(path.join(dir, 'out', 'stale.txt')), 'a previous export is rebuilt clean');
   // An occupied directory that is not an export is somebody's content: refused.
   const occupied = path.join(dir, 'notes');
   fs.mkdirSync(occupied);
   fs.writeFileSync(path.join(occupied, 'keep.md'), '# keep');
   assert.throws(() => buildViewer(dir, manifest!, 'notes'), /neither empty nor a previous viewer export/);
   assert.ok(fs.existsSync(path.join(occupied, 'keep.md')), 'the occupied target is untouched');
   // An empty directory is fine.
   fs.mkdirSync(path.join(dir, 'empty'));
   assert.doesNotThrow(() => buildViewer(dir, manifest!, 'empty'));
});

test('viewer build: active file types are left out of the exported content', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   fs.writeFileSync(path.join(dir, 'docs', 'evil.html'), '<script>alert(1)</script>');
   fs.writeFileSync(path.join(dir, 'docs', 'evil.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
   buildViewer(dir, manifest!, 'out');
   const out = path.join(dir, 'out');
   assert.ok(!fs.existsSync(path.join(out, 'content', 'evil.html')), 'no HTML in the exported content');
   // SVG stays a first-class asset: viewer.logo/viewer.favicon may point at one
   // under the context root, and an SVG in an <img> never executes script.
   assert.ok(fs.existsSync(path.join(out, 'content', 'evil.svg')), 'SVG is still exported');
   // The chrome's own vendored assets are untouched by the content-side exclusion.
   assert.ok(fs.existsSync(path.join(out, 'assets', 'docsify.min.js')));
   assert.ok(fs.existsSync(path.join(out, 'index.html')));
   // Only the prepended warning comment, not the page below it (whose favicon
   // link legitimately names the vendored leji-logo.svg).
   const warning = fs.readFileSync(path.join(out, 'index.html'), 'utf8').split('-->')[0];
   assert.match(warning, /Active file types/);
   assert.ok(!warning.includes('.svg'), 'the warning does not claim SVG is excluded');
});

test('viewer: a hostile manifest string cannot break out of its substitution site', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   // Both values name other placeholders: with sequential substitution passes they
   // were expanded a second time, injecting a literal </script> into the JSON island
   // and breaking out of the favicon's href attribute.
   manifest!.viewer = { title: '{{MERMAID_SCRIPTS}}', favicon: '{{DOCSIFY_CONFIG}}' };
   generateViewer(dir, manifest!);
   const html = fs.readFileSync(path.join(dir, '.leji', 'viewer', 'index.html'), 'utf8');
   assert.ok(html.includes('<title>{{MERMAID_SCRIPTS}}</title>'), 'the title stays a literal');
   assert.ok(html.includes('href="/content/{{DOCSIFY_CONFIG}}"'), 'the favicon stays inside its attribute');
   // The page keeps exactly the scripts the template declares: nothing injected.
   const expected = fs.readFileSync(path.join(templatesDir(), 'viewer', 'index.html'), 'utf8');
   assert.equal(
      (html.match(/<script/g) ?? []).length,
      (expected.match(/<script/g) ?? []).length + 2,
      'only the two mermaid scripts are added',
   );
});

/** The one message a rejected accent produces, spelled out here so a change to the
 * contract's wording fails the suite rather than shipping. */
function themeWarning(value: string): string {
   return `viewer.theme.primary "${value}" is not a hex color (#RGB, #RGBA, #RRGGBB, or #RRGGBBAA); using #009F71`;
}

test('viewer: an unusable viewer.theme.primary is refused, not interpolated', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   const injection = 'red; } body { display: none } /*';
   manifest!.viewer = { theme: { primary: injection } };
   const result = generateViewer(dir, manifest!);
   const html = fs.readFileSync(path.join(dir, '.leji', 'viewer', 'index.html'), 'utf8');
   assert.ok(html.includes('"themeColor":"#009F71"'), 'the accent falls back to the default');
   const warning = result.findings.find((f) => f.rule === 'viewer-theme-invalid' && f.severity === 'warning');
   assert.ok(warning, 'the rejected accent is surfaced, never silently dropped');
   assert.equal(warning!.message, themeWarning(injection));
   // A plain color is kept as authored.
   manifest!.viewer = { theme: { primary: '#ff0000' } };
   generateViewer(dir, manifest!);
   const ok = fs.readFileSync(path.join(dir, '.leji', 'viewer', 'index.html'), 'utf8');
   assert.ok(ok.includes('"themeColor":"#ff0000"'));
});

test('viewer: the accent is hex and nothing else', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   const vectors: [string, boolean][] = [
      // The four lengths CSS defines, alpha forms included, case-insensitive.
      ['#0f7', true],
      ['#1234', true],
      ['#009F71', true],
      ['#AABBCCDD', true],
      // 5 and 7 digits are no CSS color at all: they used to reach the page as an
      // unusable accent with no warning, while the mermaid text color silently
      // defaulted, leaving accent and text computed from different colors.
      ['#12345', false],
      ['#1234567', false],
      // Keywords are not the contract, however real the name: acceptance used to
      // fall out of the injection guard rather than any design.
      ['navy', false],
      ['notacolor', false],
      ['transparent', false],
      // A trailing newline does not sneak a hex past the predicate, in any SDK:
      // the match is against the whole string, never up to a line end.
      ['#009F71\n', false],
      // Only a missing key is absent: an empty or blank string is present and not a
      // color, so it warns like any other, as viewer.theme.link does.
      ['', false],
      ['   ', false],
   ];
   for (const [accent, accepted] of vectors) {
      manifest!.viewer = { theme: { primary: accent } };
      const result = generateViewer(dir, manifest!);
      const html = fs.readFileSync(path.join(dir, '.leji', 'viewer', 'index.html'), 'utf8');
      const warnings = result.findings.filter((f) => f.rule === 'viewer-theme-invalid' && f.severity === 'warning');
      if (accepted) {
         assert.equal(warnings.length, 0, `${accent} is accepted silently`);
         assert.ok(html.includes(`"themeColor":"${accent}"`), `${accent} is kept as authored`);
      } else {
         assert.equal(warnings.length, 1, `${JSON.stringify(accent)} warns exactly once`);
         assert.equal(warnings[0].message, themeWarning(accent));
         assert.ok(html.includes('"themeColor":"#009F71"'), `${JSON.stringify(accent)} falls back to the default`);
      }
   }
});

// --- viewer.theme.appearance ------------------------------------------------
//
// The scheme a layer names reaches the reader through three places in one page:
// the stamp on the root element (which the boot script reads and the reader's
// system cannot move), the color-scheme meta (the browser's own canvas, form
// controls, and scrollbars), and the link that loads the dark half of the
// palette. All three are asserted together, for every value the field takes and
// for one it does not, because a page carrying two of the three is a page whose
// chrome and content disagree.

/** What one value of `viewer.theme.appearance` puts on the page. `darkSheet` is the
 * `media` attribute the dark stylesheet is linked with, or null for a page that
 * links no dark sheet at all. */
interface AppearanceCase {
   /** What the manifest declares, `undefined` for a layer carrying no such key. The
    * union admits one value the schema's enum refuses, which is the last case: a
    * value that reaches the generator anyway takes the system route. */
   appearance?: 'system' | 'light' | 'dark' | 'midnight';
   stamp: string | null;
   colorScheme: string;
   darkSheet: string | null;
}

const APPEARANCE_CASES: AppearanceCase[] = [
   // Absent and `system` are the same page: identical markup, which follows the
   // reader's system rather than naming a scheme of its own.
   { appearance: undefined, stamp: null, colorScheme: 'light dark', darkSheet: '(prefers-color-scheme: dark)' },
   { appearance: 'system', stamp: null, colorScheme: 'light dark', darkSheet: '(prefers-color-scheme: dark)' },
   // A named scheme is rendered on every system: light links no dark sheet, and
   // dark links it unconditionally.
   { appearance: 'light', stamp: 'light', colorScheme: 'light', darkSheet: null },
   { appearance: 'dark', stamp: 'dark', colorScheme: 'dark', darkSheet: 'all' },
   // The enum refuses this one, and every CLI path validates before it generates.
   // Reaching the generator anyway (a direct SDK call) is the system route, and is
   // not a finding of the generator's own: the schema is the validation.
   { appearance: 'midnight', stamp: null, colorScheme: 'light dark', darkSheet: '(prefers-color-scheme: dark)' },
];

/** The three surfaces read back off a generated page, so a case states what it
 * expects rather than matching substrings one at a time. */
function appearanceSurfaces(html: string): { stamp: string | null; colorScheme: string; darkSheet: string | null } {
   const stamp = /<html[^>]*\sdata-appearance="([^"]*)"/.exec(html);
   const colorScheme = /<meta name="color-scheme" content="([^"]*)" \/>/.exec(html);
   assert.ok(colorScheme, 'the page declares a color-scheme meta');
   // Matched as the pair it is: the dark sheet's link immediately follows the light
   // sheet's, which is the cascade position keeping their compensations at the weight
   // the shell expects.
   const light = '<link rel="stylesheet" href="assets/vue\\.css" />';
   const dark = '<link rel="stylesheet" href="assets/vue-dark\\.css" media="([^"]*)" />';
   const pair = new RegExp(`${light}\\n      ${dark}\\n`).exec(html);
   assert.ok(html.includes(light.replace(/\\/g, '')), 'the page links the light stylesheet');
   return { stamp: stamp === null ? null : stamp[1], colorScheme: colorScheme[1], darkSheet: pair && pair[1] };
}

test('viewer: viewer.theme.appearance stamps the page it names, served and exported', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   for (const expected of APPEARANCE_CASES) {
      const label = expected.appearance ?? 'absent';
      const declared = expected.appearance as 'system' | 'light' | 'dark' | undefined;
      manifest!.viewer = { theme: declared === undefined ? {} : { appearance: declared } };

      // Both flavors come from one page builder, so both are read: an export that
      // lost the stamp would be a viewer nobody could see through the served one.
      const served = generateViewer(dir, manifest!);
      assert.deepEqual(
         served.findings.filter((f) => f.rule.startsWith('viewer-theme')),
         [],
         `${label} raises no theme finding of its own`,
      );
      buildViewer(dir, manifest!);
      for (const [flavor, file] of [
         ['served', path.join(dir, '.leji', 'viewer', 'index.html')],
         ['exported', path.join(dir, '.leji', 'dist', 'index.html')],
      ] as const) {
         const surfaces = appearanceSurfaces(fs.readFileSync(file, 'utf8'));
         assert.deepEqual(
            surfaces,
            { stamp: expected.stamp, colorScheme: expected.colorScheme, darkSheet: expected.darkSheet },
            `${label}, ${flavor}`,
         );
      }
   }
});

/** WCAG contrast between two #rrggbb colors, computed here rather than imported:
 * the numbers below are the assertion, so they are derived independently of the
 * implementation under test. */
function contrast(a: string, b: string): number {
   const luminance = (hex: string): number => {
      const channel = (i: number): number => {
         const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
         return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
   };
   const [x, y] = [luminance(a), luminance(b)];
   return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test('viewer: the mermaid text color is computed from the accent over every accepted form', () => {
   // The generator resolves what the boot script cannot: the alpha forms,
   // composited over the viewer's white content ground.
   const vectors: [string, string][] = [
      // The two brand accents, and the mid-gray class where neither #1a1a1a nor
      // #ffffff clears 4.5:1 and black buys the last half-stop.
      ['#009F71', '#1a1a1a'],
      ['#223F93', '#ffffff'],
      ['#777777', '#000000'],
      // #RGB expands like the boot script's fallback does.
      ['#0f7', '#1a1a1a'],
      // Alpha composites over white, which lightens: the same accent at half alpha
      // takes dark text, and a black at 47% is light enough for it too.
      ['#009F7180', '#1a1a1a'],
      ['#0007', '#1a1a1a'],
      // Named resolution is gone: navy would take white text if any keyword path
      // survived, so the dark default here is the proof it does not.
      ['navy', '#1a1a1a'],
      // Unresolvable by nature or by typo: the dark default, never a guess.
      ['currentColor', '#1a1a1a'],
      ['notacolor', '#1a1a1a'],
      ['#12345', '#1a1a1a'],
      // A dark accent takes white; the case of the authored hex does not matter.
      ['#1A1A1A', '#ffffff'],
      ['#000080', '#ffffff'],
   ];
   for (const [accent, want] of vectors) {
      assert.equal(mermaidTextColor(accent), want, `${accent} takes ${want}`);
   }
   // The default accent's choice is not merely dark, it is accessible: the numeric
   // ratio is what the rule is about, so it is asserted as a number.
   assert.ok(contrast('#009F71', '#1a1a1a') >= 4.5, 'the default accent clears WCAG AA against its text color');
   assert.ok(contrast('#223F93', '#ffffff') >= 4.5, 'a dark accent clears it against white');
   // The #777777 class: black is chosen because both candidates miss, not because
   // it wins outright over a passing option.
   assert.ok(contrast('#777777', '#1a1a1a') < 4.5 && contrast('#777777', '#ffffff') < 4.5, 'both candidates miss');
});

test('viewer: a sidebar label carrying HTML is escaped, not rendered', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   manifest!.viewer = { agentsLabel: '<img src=x onerror=alert(1)>' };
   generateViewer(dir, manifest!);
   const sidebar = fs.readFileSync(path.join(dir, '.leji', 'viewer', '_sidebar.md'), 'utf8');
   assert.ok(sidebar.includes('\\<img src=x onerror=alert(1)\\>'), 'the angle brackets are escaped');
   assert.ok(!/(^|[^\\])</m.test(sidebar), 'no unescaped angle bracket reaches the sidebar');
});

test('viewer: serve sends policy headers on every response and never an active content type', async () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   fs.writeFileSync(path.join(dir, 'docs', 'evil.html'), '<script>alert(1)</script>');
   fs.writeFileSync(path.join(dir, 'docs', 'evil.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
   generateViewer(dir, manifest!);
   const { serveViewer: serve } = await import('../dist/index.js');
   const server = await serve(dir, 0, manifest!.rootPath);
   const address = server.address();
   const port = typeof address === 'object' && address ? address.port : 0;
   try {
      // A governed .html is served inert: same-origin execution was the blocker.
      const evil = await fetch(`http://127.0.0.1:${port}/content/evil.html`);
      assert.equal(evil.status, 200);
      assert.equal(evil.headers.get('content-type'), 'text/plain; charset=utf-8');
      // SVG keeps its real type so a configured logo/favicon still renders. Its
      // inertness is the policy's job, not the content type's: the sandbox puts a
      // navigated or framed SVG in an opaque origin with scripting off.
      const svg = await fetch(`http://127.0.0.1:${port}/content/evil.svg`);
      assert.equal(svg.status, 200);
      assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
      assert.match(svg.headers.get('content-security-policy') ?? '', /sandbox/);
      assert.equal(svg.headers.get('x-content-type-options'), 'nosniff');
      // Every route carries the policy, including the 404s and the chrome.
      for (const route of ['/', '/assets/docsify.min.js', '/content/domain/glossary.md', '/content/nope.md']) {
         const res = await fetch(`http://127.0.0.1:${port}${route}`);
         assert.equal(res.headers.get('x-content-type-options'), 'nosniff', route);
         assert.ok(res.headers.get('content-security-policy'), `${route} carries a policy`);
      }
      // The shell keeps its own policy; layer content gets the inert one.
      const shell = await fetch(`http://127.0.0.1:${port}/`);
      assert.match(shell.headers.get('content-security-policy') ?? '', /script-src 'self'/);
      assert.match(shell.headers.get('content-security-policy') ?? '', /frame-src 'none'/);
      const doc = await fetch(`http://127.0.0.1:${port}/content/domain/glossary.md`);
      assert.match(doc.headers.get('content-security-policy') ?? '', /sandbox/);
      // A NUL in the path is a clean refusal, not a crash: the walk cannot settle a
      // spelling the runtime refuses, and a path it cannot place inside the root is 403.
      assert.equal((await fetch(`http://127.0.0.1:${port}/content/%00`)).status, 403);
   } finally {
      server.close();
   }
});

test('viewer: serve answers only loopback Host names (DNS rebinding)', async () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const { serveViewer: serve } = await import('../dist/index.js');
   const server = await serve(dir, 0, manifest!.rootPath);
   const address = server.address();
   const port = typeof address === 'object' && address ? address.port : 0;
   // fetch() refuses to set Host (a forbidden header), so drive a raw socket.
   const status = (host: string): Promise<number> =>
      new Promise((resolve, reject) => {
         const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
         });
         let buf = '';
         socket.on('data', (chunk) => (buf += chunk));
         socket.on('error', reject);
         socket.on('end', () => resolve(Number(buf.split(' ')[1])));
      });
   try {
      for (const host of ['localhost', 'localhost:5354', '127.0.0.1', '[::1]:5354']) {
         assert.equal(await status(host), 200, `${host} is the viewer's own name`);
      }
      for (const host of ['evil.example', 'rebound.example:5354']) {
         assert.equal(await status(host), 403, `${host} reached the loopback under another name`);
      }
   } finally {
      server.close();
   }
});

test('viewer: mermaid disabled omits the scripts and skips the heavy asset', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   manifest!.viewer = { mermaid: false };
   const result = generateViewer(dir, manifest!);
   const viewer = path.join(dir, '.leji', 'viewer');
   const html = fs.readFileSync(path.join(viewer, 'index.html'), 'utf8');
   assert.ok(!html.includes('mermaid.min.js'), 'no mermaid script when disabled');
   assert.ok(!html.includes('docsify-mermaid.js'), 'no mermaid plugin when disabled');
   assert.ok(!fs.existsSync(path.join(viewer, 'assets', 'mermaid.min.js')), 'mermaid asset not copied');
   assert.ok(!result.written.some((w) => w.includes('mermaid')), 'mermaid not in the written list');
   // The non-mermaid polish plugins still ship.
   assert.ok(html.includes('docsify-copy-code.min.js'), 'copy-code still wired when mermaid is off');
});

test('viewer: init --yes then viewer yields a browsable scaffold', async () => {
   const dir = tmpdir('leji-docs-init-');
   const { initLayer: init } = await import('../dist/index.js');
   await init({ dir, yes: true, name: 'demo-context' });
   const { manifest } = loadManifest(dir);
   const result = generateViewer(dir, manifest!);
   assert.equal(result.entries, 5);
   assert.ok(fs.existsSync(path.join(dir, '.leji', 'viewer', 'index.html')));
});

test('init: writes .gitignore with .leji/ (idempotent)', async () => {
   const dir = tmpdir('leji-gitignore-');
   const { initLayer: init } = await import('../dist/index.js');
   await init({ dir, yes: true, name: 'demo-context' });
   const gitignore = path.join(dir, '.gitignore');
   assert.ok(fs.existsSync(gitignore), '.gitignore created at the repo root');
   const text = fs.readFileSync(gitignore, 'utf8');
   assert.ok(
      text.split('\n').includes('.leji/'),
      '.leji/ ignored so the generated viewer and onboarding brief stay out of VCS',
   );
   // Idempotent: an adopt-style second relevant run (here, ensure no duplication
   // when the entry is already present) leaves a single .leji/ line.
   const occurrences = text.split('\n').filter((l) => l === '.leji/').length;
   assert.equal(occurrences, 1, '.leji/ appears exactly once');
   // The .gitignore is not part of the written list.
   const result = await init({ dir: tmpdir('leji-gitignore2-'), yes: true });
   assert.ok(!result.written.includes('.gitignore'), '.gitignore is not in the written list');
});

test('init: a .gitignore symlinked out of the repository is refused, and the target is untouched', async () => {
   // Previously the one unguarded write in init: the `.leji/` ignore line went out
   // through whatever `.gitignore` resolved to. It now goes through the chokepoint,
   // so a planted link out of the tree is a refusal with nothing written through it.
   const dir = fs.realpathSync(tmpdir('leji-ignore-escape-'));
   const away = fs.realpathSync(tmpdir('leji-ignore-away-'));
   const target = path.join(away, 'gitignore');
   fs.writeFileSync(target, 'node_modules/\n');
   fs.symlinkSync(target, path.join(dir, '.gitignore'));
   const { initLayer: init } = await import('../dist/index.js');
   await assert.rejects(
      () => init({ dir, yes: true, name: 'demo-context' }),
      /refusing to write through a symlink that escapes the target/,
   );
   assert.equal(fs.readFileSync(target, 'utf8'), 'node_modules/\n', 'the out-of-tree file is byte-untouched');
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false, 'and the refusal came before any layer write');
});

test('init: a .gitignore that is not UTF-8 keeps its bytes', async (t) => {
   const { initLayer: init } = await import('../dist/index.js');
   // One byte per character (`latin1`), so a byte that is not UTF-8 is written and compared as itself.
   for (const [label, before, after] of [
      ['a trailing line feed', 'node_modules/\n# caf\xe9 \xff\n', 'node_modules/\n# caf\xe9 \xff\n.leji/\n'],
      ['no trailing line feed', 'node_modules/\n# caf\xe9', 'node_modules/\n# caf\xe9\n.leji/\n'],
      ['already ignoring .leji/', 'node_modules/\n# caf\xe9\n.leji/\n', 'node_modules/\n# caf\xe9\n.leji/\n'],
   ]) {
      await t.test(label, async () => {
         const dir = tmpdir('leji-gitignore-bytes-');
         fs.writeFileSync(path.join(dir, '.gitignore'), Buffer.from(before, 'latin1'));
         await init({ dir, yes: true, name: 'demo-context' });
         assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'latin1'), after);
      });
   }
});

test('init: a .gitignore whose .leji/ line ends in CRLF gets no second line', async (t) => {
   const { initLayer: init } = await import('../dist/index.js');
   // A checkout that converts line endings hands the line back as `.leji/` then CRLF,
   // and it is still the line. Only a CR directly before a line feed is read that way:
   // a lone CR, or CR CR LF, leaves a line that is not `.leji/`, so one is appended.
   for (const [label, before, after] of [
      ['CRLF on every line', 'node_modules/\r\n.leji/\r\n', 'node_modules/\r\n.leji/\r\n'],
      ['CRLF on the .leji/ line only', 'node_modules/\n.leji/\r\n', 'node_modules/\n.leji/\r\n'],
      ['.leji/ first, then a comment, CRLF', '.leji/\r\n# mine\r\n', '.leji/\r\n# mine\r\n'],
      ['LF on every line', 'node_modules/\n.leji/\n', 'node_modules/\n.leji/\n'],
      ['CRLF, then .leji/ with no final line break', 'node_modules/\r\n.leji/', 'node_modules/\r\n.leji/'],
      ['a lone CR after .leji/ at the end', 'node_modules/\n.leji/\r', 'node_modules/\n.leji/\r\n.leji/\n'],
      ['a lone CR inside the line', 'node_modules/\n.l\reji/\n', 'node_modules/\n.l\reji/\n.leji/\n'],
      ['CR CR LF on every line', 'node_modules/\r\r\n.leji/\r\r\n', 'node_modules/\r\r\n.leji/\r\r\n.leji/\n'],
      ['CRLF, and only docs/.leji/', 'node_modules/\r\ndocs/.leji/\r\n', 'node_modules/\r\ndocs/.leji/\r\n.leji/\n'],
   ]) {
      await t.test(label, async () => {
         const dir = tmpdir('leji-gitignore-crlf-');
         fs.writeFileSync(path.join(dir, '.gitignore'), Buffer.from(before, 'latin1'));
         await init({ dir, yes: true, name: 'demo-context' });
         assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'latin1'), after);
      });
   }
});

test('agent: a leji.json rewrite that would escape the repository is refused, and NOTHING is written', async () => {
   // The other formerly unguarded write: the in-place manifest edit that binds the
   // agent. Binding is two writes (a profile file and the manifest edit), so the
   // manifest is judged through the verified read BEFORE either happens: a run that
   // cannot finish must not half-finish. Nothing is written, anywhere.
   const dir = fs.realpathSync(copyExample());
   const away = fs.realpathSync(tmpdir('leji-agent-away-'));
   const { manifest } = loadManifest(dir);
   assert.ok(manifest);
   const manifestAbs = path.join(dir, 'leji.json');
   const target = path.join(away, 'leji.json');
   fs.renameSync(manifestAbs, target);
   fs.symlinkSync(target, manifestAbs);
   const before = fs.readFileSync(target, 'utf8');
   const profileAbs = path.join(dir, 'docs', 'agents', 'reviewer.md');
   assert.equal(fs.existsSync(profileAbs), false, 'the profile does not exist before the run');
   const snapshot = treeSnapshot(dir);
   const { addAgent: bind } = await import('../dist/index.js');
   assert.throws(
      () => bind(dir, manifest, { name: 'reviewer', role: 'reviewer' }),
      /refusing to write through a symlink that escapes the target: "leji.json"/,
   );
   assert.equal(fs.readFileSync(target, 'utf8'), before, 'the out-of-tree manifest is byte-untouched');
   assert.equal(fs.existsSync(profileAbs), false, 'the profile was never written');
   assert.deepEqual(treeSnapshot(dir), snapshot, 'the whole tree is byte-identical to the pre-run snapshot');
});

test('viewer: serve serves the scaffold on localhost', async () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const { serveViewer: serve } = await import('../dist/index.js');
   const server = await serve(dir, 0, manifest!.rootPath);
   const address = server.address();
   const port = typeof address === 'object' && address ? address.port : 0;
   try {
      // The viewer chrome is served at the web root, no redirect needed.
      const page = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /viewer-boot\.js/);
      // Viewer assets are served from the root.
      const asset = await fetch(`http://127.0.0.1:${port}/assets/docsify.min.js`);
      assert.equal(asset.status, 200);
      // The layer's markdown is mounted under /content/.
      const md = await fetch(`http://127.0.0.1:${port}/content/domain/glossary.md`);
      assert.equal(md.status, 200);
      // The generated sidebar is served as if at the content root.
      const sb = await fetch(`http://127.0.0.1:${port}/content/_sidebar.md`);
      assert.equal(sb.status, 200);
      // The internal .leji path is not reachable by a direct URL.
      const dotLeji = await fetch(`http://127.0.0.1:${port}/content/.leji/viewer/index.html`);
      assert.equal(dotLeji.status, 404, 'the .leji dir is reachable only through the mounts');
      const traversal = await fetch(`http://127.0.0.1:${port}/..%2f..%2fetc%2fpasswd`);
      assert.notEqual(traversal.status, 200, 'path traversal refused');
   } finally {
      server.close();
   }
});

// --- the overview map is served, never stored ---
// The layer map used to be written into the committed overview.md on every run that
// changed a document count. It is now substituted between the author's markers when
// the page is read: these pin the served half (the export's is in export.test.ts).

test('viewer: serve renders the layer map into the overview page, never into the file', async () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const overview = path.join(dir, 'docs', 'overview.md');
   // A document added after the seed: the served map counts the tree of right now.
   fs.writeFileSync(path.join(dir, 'docs', 'domain', 'pricing.md'), '# Pricing\n\nHow we price.\n');
   const before = fs.readFileSync(overview);
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      const res = await fetch(`http://127.0.0.1:${port}/content/overview.md`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
      const text = await res.text();
      const entries = generateViewer(dir, manifest!).indexEntries;
      assert.ok(
         text.includes('```mermaid\n' + buildLayerMap(manifest!, entries) + '\n```'),
         'the served map is exactly what buildLayerMap produces for the live index',
      );
      assert.match(text, /cat_domain\["📖 Domain · 2 docs"\]/, 'the document added after the seed is counted');
      assert.equal(
         text,
         renderOverview(before.toString('utf8'), manifest!, entries).text,
         'the served page is the source with the marked span substituted',
      );
      assert.deepEqual(fs.readFileSync(overview), before, 'serving the page never writes it');
   } finally {
      server.close();
   }
});

test('viewer: serve keeps the last good map when the layer stops indexing, and recovers', async () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const overview = path.join(dir, 'docs', 'overview.md');
   const source = fs.readFileSync(overview, 'utf8');
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   const overviewText = async (): Promise<string> => {
      const res = await fetch(`http://127.0.0.1:${port}/content/overview.md`);
      assert.equal(res.status, 200);
      return res.text();
   };
   try {
      const good = await overviewText();
      assert.match(good, /```mermaid\nflowchart LR/, 'a healthy tree renders the fresh map');
      // A genuine generation failure: the manifest no longer parses, so this fetch
      // has no index at all. The page keeps the map it last had rather than losing it.
      const manifestAbs = path.join(dir, 'leji.json');
      const manifestText = fs.readFileSync(manifestAbs, 'utf8');
      fs.writeFileSync(manifestAbs, '{ not json');
      assert.equal(await overviewText(), good, 'the last good map is served while the tree cannot be indexed');
      // Repaired, with the tree moved on: the map is the one the tree has now.
      fs.writeFileSync(manifestAbs, manifestText);
      fs.writeFileSync(path.join(dir, 'docs', 'domain', 'pricing.md'), '# Pricing\n\nHow we price.\n');
      assert.match(await overviewText(), /cat_domain\["📖 Domain · 2 docs"\]/, 'the repaired tree renders afresh');
      assert.equal(fs.readFileSync(overview, 'utf8'), source, 'none of it wrote the source file');
   } finally {
      server.close();
   }
});

test('viewer: serve refuses an overview.md that resolves out of the content root', async () => {
   const dir = fs.realpathSync(copyExample());
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const overview = path.join(dir, 'docs', 'overview.md');
   // An ordinary file elsewhere in the repository: the route is a content route
   // first, and a content route serves nothing from outside its own mount.
   fs.writeFileSync(path.join(dir, 'elsewhere.md'), '# Elsewhere\n');
   fs.rmSync(overview);
   fs.symlinkSync(path.join(dir, 'elsewhere.md'), overview);
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      const res = await fetch(`http://127.0.0.1:${port}/content/overview.md`);
      assert.equal(res.status, 403, 'a target outside the content mount is refused');
      assert.ok(!(await res.text()).includes('Elsewhere'), 'and nothing of it is served');
   } finally {
      server.close();
   }
});

test('viewer: an overview.md retargeted between requests is the page or an ordinary refusal (settled states)', async () => {
   // SETTLED STATES ONLY. The retargeting here happens between requests, never inside
   // one: the swapper and the request handler share this thread, and the route's
   // resolve-check-read sequence is synchronous, so no swap can land inside it. What
   // this holds is the state machine either side of a swap, over many alternations.
   // The window itself is the deterministic canary below, which injects the swap
   // inside the sequence and is the load-bearing test of the binding.
   const dir = fs.realpathSync(copyExample());
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const overview = path.join(dir, 'docs', 'overview.md');
   // The real page moves aside and overview.md becomes a link to it: the legitimate
   // target is then a symlink too, so the swap changes only where it points.
   const inside = path.join(dir, 'docs', 'home.md');
   fs.renameSync(overview, inside);
   const outside = path.join(dir, 'outside.md');
   const secret = 'SECRET-OUTSIDE-THE-CONTENT-ROOT';
   fs.writeFileSync(outside, `# Outside\n\n${secret}\n`);
   fs.symlinkSync(inside, overview);
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   const point = (target: string): void => {
      fs.rmSync(overview, { force: true });
      fs.symlinkSync(target, overview);
   };
   try {
      let swapping = true;
      let swaps = 0;
      const swapper = (async (): Promise<void> => {
         while (swapping) {
            point(outside);
            swaps++;
            await new Promise((r) => setImmediate(r));
            point(inside);
            swaps++;
            await new Promise((r) => setImmediate(r));
         }
      })();
      const statuses = new Set<number>();
      for (let i = 0; i < 60; i++) {
         const res = await fetch(`http://127.0.0.1:${port}/content/overview.md`);
         statuses.add(res.status);
         assert.ok(!(await res.text()).includes(secret), `response ${i} carried bytes from outside the mount`);
      }
      swapping = false;
      await swapper;
      assert.ok(swaps > 0, 'the swap actually ran against the live server');
      assert.ok(
         [...statuses].every((s) => s === 200 || s === 403 || s === 404),
         `only the page or an ordinary content-route refusal: ${[...statuses].join(', ')}`,
      );
      // Not vacuous: requests really did land on the swapped-in target, and were
      // refused rather than served.
      assert.ok(statuses.has(403), `the swap was seen by the route: ${[...statuses].join(', ')}`);
      // Settled, both ways, so the statuses above are not the whole claim.
      point(outside);
      const refused = await fetch(`http://127.0.0.1:${port}/content/overview.md`);
      assert.equal(refused.status, 403, 'a target outside the content mount is refused');
      assert.ok(!(await refused.text()).includes(secret));
      point(inside);
      const served = await fetch(`http://127.0.0.1:${port}/content/overview.md`);
      assert.equal(served.status, 200, 'and the legitimate target still serves');
      assert.match(await served.text(), /```mermaid\nflowchart LR/, 'with the map rendered into it');
   } finally {
      server.close();
   }
});

test('check-before-act: an overview.md swapped between the authorization and the read is refused, never served', async () => {
   // The window the overview route's binding exists for: the link is retargeted AFTER
   // the resolution that authorizes the source and BEFORE the bytes are taken, at a
   // target inside the repository but outside the content mount, where the private-role
   // and containment guards alone say yes. Deterministic, not a race: the patched
   // `readlinkSync` performs the swap inline, so the window is exercised on every run
   // (the idiom the export canaries use).
   //
   // The test proves the verified open's recheck refuses the source: the route never
   // answers 200 for a link that by then leads outside the content mount.
   const dir = fs.realpathSync(copyExample());
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const overview = path.join(dir, 'docs', 'overview.md');
   // The legitimate target is a real page inside the content root; overview.md is the
   // link, so the swap changes only where it points.
   const inside = path.join(dir, 'docs', 'home.md');
   fs.renameSync(overview, inside);
   const outside = path.join(dir, 'outside.md');
   const secret = 'SECRET-OUTSIDE-THE-CONTENT-ROOT';
   fs.writeFileSync(outside, `# Outside\n\n${secret}\n`);
   fs.symlinkSync(inside, overview);
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);

   // Builtin ESM bindings are snapshotted at link time, hence the CJS patch plus the
   // resync. The route walks overview.md from the root twice before it reads: once
   // before anything is opened, and once inside the verified open, whose answer
   // authorizes the source. Each walk reads the link's text with `readlinkSync`, so the
   // swap lands just after the second read: the authorizing walk has judged the old
   // target, and the open and its recheck are still to come.
   const require = createRequire(import.meta.url);
   const nodeFs = require('node:fs') as Record<string, unknown>;
   const original = nodeFs.readlinkSync as (p: unknown, o?: unknown) => string;
   let armed = false;
   let swapped = false;
   let reads = 0;
   nodeFs.readlinkSync = (p: unknown, o?: unknown): string => {
      const answer = original(p, o);
      if (armed && !swapped && typeof p === 'string' && path.resolve(p) === overview && ++reads === 2) {
         swapped = true;
         fs.rmSync(overview, { force: true });
         fs.symlinkSync(outside, overview);
      }
      return answer;
   };
   Module.syncBuiltinESMExports();
   let res: Response;
   let body: string;
   try {
      armed = true;
      res = await fetch(`http://127.0.0.1:${port}/content/overview.md`);
      body = await res.text();
   } finally {
      armed = false;
      nodeFs.readlinkSync = original;
      Module.syncBuiltinESMExports();
      server.close();
   }

   assert.ok(swapped, 'the link was retargeted inside the route, after the authorizing resolution');
   assert.equal(fs.readlinkSync(overview), outside, 'and it still points outside the content mount');
   assert.ok(!body.includes(secret), `no byte from outside the content mount was served: ${JSON.stringify(body)}`);
   // The mapping the ordinary content route uses: the source resolves outside the
   // mount, so the mount answers, and it answers before anything is read.
   assert.equal(res.status, 403, `the swapped-in target is refused: ${res.status}`);
});

test('viewer: serve refuses an overview.md symlinked into a private .leji role', async () => {
   // The content root here IS the repository root, so the private role is inside the
   // mount and the servable whitelist is the check that answers: refused as today.
   const dir = fs.realpathSync(copyExample());
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   fs.mkdirSync(path.join(dir, '.leji', 'work'), { recursive: true });
   fs.writeFileSync(path.join(dir, '.leji', 'work', 'private.md'), '# Private notes\n');
   fs.symlinkSync(path.join(dir, '.leji', 'work', 'private.md'), path.join(dir, 'overview.md'));
   const { server, port } = await serveOnFreePort(dir, '.');
   try {
      const res = await fetch(`http://127.0.0.1:${port}/content/overview.md`);
      assert.equal(res.status, 404, 'a private role is not servable, however it is reached');
      assert.ok(!(await res.text()).includes('Private notes'), 'and nothing of it is served');
   } finally {
      server.close();
   }
});

// --- link classes stay inside the router ---
// A relative link on a nested page used to be resolved by the browser against the
// server root, leaving the SPA for a URL the server has no route for. The fix has
// two halves: Docsify's relativePath routing (so a link resolves against the
// document carrying it, exactly as the same file reads on disk) and generated
// sidebar destinations emitted app-root absolute (exempt from that resolution).
// These pin both halves, plus the click paths and the not-found contract.

/** Write `rel` (forward-slashed, repo-relative) under `dir`, creating its parents. */
function writeUnder(dir: string, rel: string, text: string): void {
   const abs = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, text);
}

/** Serve `dir`'s viewer on a free loopback port, returning the server and its port. */
async function serveOnFreePort(dir: string, rootRel: string): Promise<{ server: http.Server; port: number }> {
   const { serveViewer: serve } = await import('../dist/index.js');
   const server = await serve(dir, 0, rootRel);
   const address = server.address();
   return { server, port: typeof address === 'object' && address ? address.port : 0 };
}

test('viewer: every sidebar destination, across all entry classes, is app-root absolute', () => {
   const dir = copyExample();
   // One layer carrying every sidebar entry class at once: a pinned boot profile,
   // the always-pinned Manifest chrome, a user pin, grouped index entries, and
   // documents nested two directories deep in both the governed and browse zones.
   writeUnder(dir, 'docs/domain/billing/settlement/netting.md', '# Netting\n');
   writeUnder(dir, 'docs/notes/team/onboarding/day-one.md', '# Day one\n');
   const { manifest } = loadManifest(dir);
   manifest!.viewer = { pins: ['docs/boot-profile.md', 'docs/domain/glossary.md'] };
   const result = generateViewer(dir, manifest!);
   assert.deepEqual(
      result.findings.filter((f) => f.severity === 'error'),
      [],
   );
   const sidebar = fs.readFileSync(path.join(dir, '.leji', 'viewer', '_sidebar.md'), 'utf8');
   // Each class is present, so the sweep below is not vacuous.
   for (const dest of [
      '/boot-profile.md', // the pinned boot profile
      '/_manifest.md', // generated Manifest chrome
      '/domain/glossary.md', // a user pin in the top zone
      '/system/invariants.md', // a grouped index entry
      '/domain/billing/settlement/netting.md', // grouped, nested two deep
      '/notes/team/onboarding/day-one.md', // browse zone, nested two deep
   ]) {
      assert.ok(sidebar.includes(`](${dest})`), `${dest} is in the sidebar`);
   }
   // Every emitted destination, parsed rather than sampled: one bare rel anywhere
   // in the sidebar re-resolves against whatever nested route is current.
   const dests = [...sidebar.matchAll(/\]\(([^)]*)\)/g)].map((m) => m[1]);
   assert.ok(dests.length >= 6, 'the matrix produced links to sweep');
   for (const dest of dests) assert.ok(dest.startsWith('/'), `sidebar destination ${dest} is app-root absolute`);
});

test('viewer: a sidebar destination is escaped, app-root absolute, and idempotent', () => {
   const base = JSON.parse(fs.readFileSync(path.join(exampleDir, 'leji.json'), 'utf8'));
   // Boot profile outside rootPath: no boot line, so the pin is the first line and
   // buildSidebar's pins are the thinnest seam emitting one destination per input.
   const manifest = { ...base, bootProfilePath: 'README.md', rootPath: 'docs/' };
   // These vectors are shared verbatim with the Go and Python SDKs
   // (viewer_more_test.go, tests/test_units.py): the three must agree byte for byte.
   const vectors: [string, string][] = [
      ['a.md', '/a.md'],
      ['dir/b.md', '/dir/b.md'],
      // Already absolute: `//…` would be a protocol-relative external URL to Docsify.
      ['/a.md', '/a.md'],
      ['//a.md', '/a.md'],
      // Degenerate input passes through rather than becoming a bare `/`.
      ['', ''],
      ['a(b).md', '/a\\(b\\).md'],
      ['(x).md', '/\\(x\\).md'],
      ['a\\b.md', '/a\\\\b.md'],
      // A bare CommonMark destination may hold neither an ASCII control character
      // nor a space: either ENDS it, so an unencoded one in a file name (both are
      // legal POSIX bytes) puts everything after it into the page as markdown.
      // Percent-encoded, uppercase hex, two digits, and they still route.
      ['with space.md', '/with%20space.md'],
      ['a\nb.md', '/a%0Ab.md'],
      ['a\rb.md', '/a%0Db.md'],
      ['a\tb.md', '/a%09b.md'],
      ['a\u0000b.md', '/a%00b.md'],
      ['a\u007Fb.md', '/a%7Fb.md'],
      // The two neutralizations compose: the space is encoded, the paren escaped.
      ['a (b).md', '/a%20\\(b\\).md'],
      // Injection vector in full: the newline cannot close the destination, so the
      // forged row never becomes a row.
      ['x.md)\n| forged | row |\n[y](z.md', '/x.md\\)%0A|%20forged%20|%20row%20|%0A[y]\\(z.md'],
   ];
   for (const [input, want] of vectors) {
      const sidebar = buildSidebar(manifest, [], [], [{ rel: input, title: 'x' }]);
      assert.equal(sidebar.split('\n')[0], `- [x](${want})`, `destination for ${JSON.stringify(input)}`);
   }
});

test('viewer: a document is served byte-identical, whatever link classes its body carries', async () => {
   const dir = copyExample();
   // One instance of every link class a real document mixes. Routing is config plus
   // the generated sidebar, never a transform over the author's markdown, so the
   // served bytes are the file's. How an image path resolves under relativePath is
   // out of scope here and is deliberately not asserted.
   const body = [
      '# Links',
      '',
      '- [parent](../target.md)',
      '- [sibling](sibling.md)',
      '- [root](/root-target.md)',
      '- [fragment](#fragment)',
      '- [doc fragment](target.md#fragment)',
      '- [query](target.md?q=1)',
      '- [external](https://leji.org/spec)',
      '',
      '![x](assets/x.svg)',
      '',
      '<img src="assets/x.svg">',
      '',
   ].join('\n');
   writeUnder(dir, 'docs/notes/deep/links.md', body);
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      const res = await fetch(`http://127.0.0.1:${port}/content/notes/deep/links.md`);
      assert.equal(res.status, 200);
      assert.deepEqual(
         Buffer.from(await res.arrayBuffer()),
         fs.readFileSync(path.join(dir, 'docs', 'notes', 'deep', 'links.md')),
         'the viewer never rewrites document markdown',
      );
   } finally {
      server.close();
   }
});

test('viewer: the routing config ships in the served boot script and in the built one', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   // Both settings live in the boot script's static overlay, not the injected JSON
   // config block, so the assertion is on the asset text.
   const assertRouting = (boot: string, where: string): void => {
      assert.match(boot, /relativePath:\s*true/, `relativePath is on in the ${where} boot script`);
      assert.match(
         boot,
         /notFoundPage:\s*'_404\.md'/,
         `notFoundPage names the generated page in the ${where} boot script`,
      );
   };
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      const asset = await fetch(`http://127.0.0.1:${port}/assets/viewer-boot.js`);
      assert.equal(asset.status, 200);
      assertRouting(await asset.text(), 'served');
   } finally {
      server.close();
   }
   buildViewer(dir, manifest!, 'out');
   assertRouting(fs.readFileSync(path.join(dir, 'out', 'assets', 'viewer-boot.js'), 'utf8'), 'built');
});

/** Resolve a markdown destination the way Docsify's relativePath routing does:
 * against the linking document's own directory, except a leading-slash
 * destination, which is app-root (content-root) absolute. */
function resolveRoute(fromRel: string, dest: string): string {
   if (dest.startsWith('/')) return dest.slice(1);
   return path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), dest));
}

test('viewer: the links a nested page carries resolve to documents the server actually has', async () => {
   const dir = copyExample();
   writeUnder(dir, 'docs/practice/feature-workflow.md', '# Feature workflow\n');
   writeUnder(dir, 'docs/work/spec.md', '# Spec\n');
   writeUnder(
      dir,
      'docs/work/README.md',
      [
         '# Work',
         '',
         '- [workflow](../practice/feature-workflow.md)',
         '- [spec](spec.md)',
         '- [glossary](/domain/glossary.md)',
         '',
      ].join('\n'),
   );
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      for (const dest of ['../practice/feature-workflow.md', 'spec.md', '/domain/glossary.md']) {
         const target = resolveRoute('work/README.md', dest);
         const res = await fetch(`http://127.0.0.1:${port}/content/${target}`);
         assert.equal(res.status, 200, `${dest} routes to /content/${target}`);
      }
      // The pre-fix escape: the same `../` destination resolved against the server
      // root instead of the router. The server has no such route, which is exactly
      // why the link must stay in-app.
      const escaped = await fetch(`http://127.0.0.1:${port}/practice/feature-workflow.md`);
      assert.equal(escaped.status, 404, 'leaving the router lands on a URL the server cannot answer');
   } finally {
      server.close();
   }
});

/** The generated not-found page, byte for byte: identical in every SDK. */
const NOT_FOUND_BYTES =
   '# Not found\n\nThis context layer has no page at this address. The sidebar lists the pages this context layer has, and the search box finds one by its text.\n\n[Back to the start page](/)\n';

test('viewer: the generated _404.md carries the fixed bytes and is served under the content root', async () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   const result = generateViewer(dir, manifest!);
   const viewer = path.join(dir, '.leji', 'viewer');
   // The page the boot script renders for a route the route list does not name, and
   // the page Docsify's own not-found fallback fetches when the list cannot be read
   // (pinned by the routing config test above). That the browser never requests
   // the missing document is verified at the browser level, not here.
   assert.equal(fs.readFileSync(path.join(viewer, '_404.md'), 'utf8'), NOT_FOUND_BYTES);
   assert.ok(result.written.includes('.leji/viewer/_404.md'), '_404.md is written into the viewer dir');
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      const page = await fetch(`http://127.0.0.1:${port}/content/_404.md`);
      assert.equal(page.status, 200);
      assert.equal(await page.text(), NOT_FOUND_BYTES);
      const missing = await fetch(`http://127.0.0.1:${port}/content/does-not-exist.md`);
      assert.equal(missing.status, 404, 'the server still answers a missing document with a 404');
   } finally {
      server.close();
   }
});

/** The live route list, parsed. */
async function servedRoutes(port: number): Promise<string[]> {
   const res = await fetch(`http://127.0.0.1:${port}/content/_routes.json`);
   assert.equal(res.status, 200);
   assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
   return ((await res.json()) as { routes: string[] }).routes;
}

test('viewer: on a layer without links, the served _routes.json is the generated one and names a document added after startup', async () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const generated = fs.readFileSync(path.join(dir, '.leji', 'viewer', '_routes.json'), 'utf8');
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      const first = await fetch(`http://127.0.0.1:${port}/content/_routes.json`);
      assert.equal(await first.text(), generated, 'the server answers with the bytes the generator wrote');
      for (const chrome of ['_sidebar.md', '_manifest.md', '_decisions.md', '_404.md', 'overview.md']) {
         assert.ok((JSON.parse(generated) as { routes: string[] }).routes.includes(chrome), `${chrome} is listed`);
      }
      assert.ok(!(await servedRoutes(port)).includes('notes/late.md'));
      writeUnder(dir, 'docs/notes/late.md', '# Late\n');
      assert.ok((await servedRoutes(port)).includes('notes/late.md'), 'the next request lists the new document');
   } finally {
      server.close();
   }
});

test('viewer: the served _routes.json names a document added under node_modules after startup', async () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      assert.ok(!(await servedRoutes(port)).includes('node_modules/pkg/README.md'));
      // The export carries node_modules, and the sidebar walk does not: the cache key
      // has to cover the wider set or this request would answer from the old list.
      writeUnder(dir, 'docs/node_modules/pkg/README.md', '# Package\n');
      assert.ok((await servedRoutes(port)).includes('node_modules/pkg/README.md'));
   } finally {
      server.close();
   }
});

test('viewer: a bound symlinked profile that gains inherits after startup is listed on the next request', async () => {
   const dir = copyExample();
   // The bound path is under the content root; its target is outside it. Neither the
   // walk (which skips the symlink) nor leji.json moves when the target is edited.
   const reviewer = (inherits: boolean): string =>
      [
         '---',
         'id: reviewer',
         'name: Reviewer',
         'role: reviewer',
         'purpose: Reviews a change before it lands.',
         ...(inherits ? ['inherits: core'] : []),
         'requiredRead:',
         '  - docs/boot-profile.md',
         'mustAskWhen:',
         '  - the change deletes customer data',
         '---',
         '',
         '# Reviewer',
         '',
      ].join('\n');
   writeUnder(dir, 'shared/reviewer.md', reviewer(false));
   fs.mkdirSync(path.join(dir, 'docs', 'roles'));
   fs.symlinkSync(path.join('..', '..', 'shared', 'reviewer.md'), path.join(dir, 'docs', 'roles', 'reviewer.md'));
   const manifestFile = path.join(dir, 'leji.json');
   const data = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as { agents: Record<string, string> };
   data.agents.reviewer = 'docs/roles/reviewer.md';
   fs.writeFileSync(manifestFile, JSON.stringify(data, null, 2) + '\n');
   const { manifest } = loadManifest(dir);
   const generated = generateViewer(dir, manifest!);
   assert.ok(!generated.findings.some((f) => f.severity === 'error'), JSON.stringify(generated.findings));
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      assert.ok(!(await servedRoutes(port)).includes('roles/reviewer.md'), 'a profile that inherits nothing');
      fs.writeFileSync(path.join(dir, 'shared', 'reviewer.md'), reviewer(true));
      assert.ok((await servedRoutes(port)).includes('roles/reviewer.md'), 'the resolved page is listed');
   } finally {
      server.close();
   }
});

// --- a raw-HTML image resolves against its document, like the markdown form ---
// Docsify's relativePath routing resolves the markdown image form against the
// document carrying it; a raw-HTML `<img src="assets/x.svg">` passed through
// untouched, so the browser resolved it against the server root and any nested
// page 404ed. The boot script now resolves it at render time, leaving the served
// document bytes alone. The rule is a pure function in the asset, pinned below by
// golden vectors; that it ships is pinned on both the served and the built script.

/** The canonical viewer boot script's text: the asset both modes ship verbatim. */
function bootAssetText(): string {
   return fs.readFileSync(path.join(templatesDir(), 'viewer', 'assets', 'viewer-boot.js'), 'utf8');
}

/** Cut `function <name>(…) {…}` out of asset source, terminated by its
 * column-zero closing brace. Marker matching over source is fine here: this is
 * test tooling reading a file the suite owns, at a shape the suite fixes. */
function extractFunction(source: string, name: string): string {
   const start = source.indexOf(`function ${name}(`);
   assert.notEqual(start, -1, `${name} is declared in the boot asset`);
   const end = source.indexOf('\n}\n', start);
   assert.notEqual(end, -1, `${name}'s declaration terminates`);
   return source.slice(start, end + 3);
}

test('viewer: the boot asset rewrites exactly the document-relative image srcs', () => {
   // The fail-without-the-change gate: before the fix no such function exists, and
   // every rewrite vector below is a src the browser resolved against the server
   // root. Evaluated in a vm rather than imported: the asset is browser code
   // shipped verbatim, so the vectors run against the bytes that ship.
   const context = vm.createContext({ URL });
   vm.runInContext(extractFunction(bootAssetText(), 'lejiResolveImgSrc'), context);
   const resolve = (src: string, docDir: string, base = '/content/'): string | null =>
      vm.runInContext(
         `lejiResolveImgSrc(${JSON.stringify(src)}, ${JSON.stringify(docDir)}, ${JSON.stringify(base)})`,
         context,
      );
   const vectors: [string, string, string | null][] = [
      // Rewritten: resolved under the document's own directory, suffixes kept.
      ['assets/p.svg', 'notes/deep', '/content/notes/deep/assets/p.svg'],
      ['./assets/p.svg', 'notes/deep', '/content/notes/deep/assets/p.svg'],
      ['../shared/x.svg', 'notes/deep', '/content/notes/shared/x.svg'],
      ['a.svg?v=1#f', 'notes/deep', '/content/notes/deep/a.svg?v=1#f'],
      // Left as authored (null): empty, fragment-only, query-only, root-relative,
      // backslash-led, protocol-relative, and any scheme reference whatever its case.
      ['', 'notes/deep', null],
      ['#f', 'notes/deep', null],
      ['?q', 'notes/deep', null],
      ['/x.svg', 'notes/deep', null],
      ['\\x.svg', 'notes/deep', null],
      ['//cdn/x.svg', 'notes/deep', null],
      ['http://x/y.svg', 'notes/deep', null],
      ['HTTPS://x/y.svg', 'notes/deep', null],
      ['data:image/svg+xml,x', 'notes/deep', null],
      ['blob:http://x/y', 'notes/deep', null],
      // Traversal out of the content mount is refused, never clamped.
      ['../../../../etc/x.svg', 'notes/deep', null],
      // Containment vectors: the disguises that pass a literal prefix check but
      // not the server's own canonicalization: encoded traversal, malformed
      // encoding, and a scheme hidden behind whitespace (the entry preprocessing
      // makes classification see what the URL parser sees, edge trim plus
      // tab/LF/CR removed anywhere, so both the padded scheme and one split by
      // an interior tab, LF, or CR are caught as schemes, including when they
      // name the synthetic origin the resolution base uses). Legitimate
      // encoding still rewrites, the emitted src keeps its encoded form, and a
      // padded relative path still resolves.
      ['..%2f..%2f..%2fassets/viewer-boot.js', 'notes/deep', null],
      ['a%5c..%5c..%5c..%5c..%5cx.svg', 'notes/deep', null],
      ['%zz.svg', 'notes/deep', null],
      ['\thttps://host/content/x.svg', 'notes/deep', null],
      [' https://host/content/x.svg', 'notes/deep', null],
      [' http://leji.invalid/content/x.svg', 'notes/deep', null],
      ['\thttp://leji.invalid/content/x.svg', 'notes/deep', null],
      ['h\tttp://leji.invalid/content/x.svg', 'notes/deep', null],
      ['ht\ntp://leji.invalid/content/x.svg', 'notes/deep', null],
      ['htt\rp://leji.invalid/content/x.svg', 'notes/deep', null],
      [' assets/p.svg', 'notes/deep', '/content/notes/deep/assets/p.svg'],
      ['my%20file.svg', 'notes/deep', '/content/notes/deep/my%20file.svg'],
   ];
   for (const [src, docDir, want] of vectors) {
      assert.equal(resolve(src, docDir), want, `${JSON.stringify(src)} from ${JSON.stringify(docDir)}`);
   }
   // The export flavor re-bases the same decisions onto a relative content mount, so
   // a subpath-hosted page resolves the rewritten src against itself. Classification
   // is unchanged: what was left as authored stays left as authored.
   assert.equal(resolve('assets/p.svg', 'notes/deep', 'content/'), 'content/notes/deep/assets/p.svg');
   assert.equal(resolve('../shared/x.svg', 'notes/deep', 'content/'), 'content/notes/shared/x.svg');
   assert.equal(resolve('/x.svg', 'notes/deep', 'content/'), null);
   assert.equal(resolve('../../../../etc/x.svg', 'notes/deep', 'content/'), null);
});

test('viewer: the boot asset falls back to a WCAG-correct text color, and yields to the config', () => {
   // The fallback only runs for a viewer tree generated before the SDK computed the
   // color; correctness still matters, because such a tree is the one nobody
   // regenerates. Run against the shipped bytes, like the resolver vectors above.
   const boot = bootAssetText();
   const context = vm.createContext({ Math });
   vm.runInContext(extractFunction(boot, 'lejiMermaidTextColor'), context);
   const pick = (accent: unknown): string =>
      vm.runInContext(`lejiMermaidTextColor(${JSON.stringify(accent)})`, context);
   const vectors: [unknown, string][] = [
      ['#009F71', '#1a1a1a'],
      ['#223F93', '#ffffff'],
      // The pre-fix brightness rule put white on this one; both candidates in fact
      // miss 4.5:1, so black is the readable choice.
      ['#777777', '#000000'],
      ['#0f7', '#1a1a1a'],
      ['#000', '#ffffff'],
      // The alpha forms, which only the generator composites, and everything no
      // accent can be (a keyword, malformed hex, nothing) keep the dark default.
      ['navy', '#1a1a1a'],
      ['#0007', '#1a1a1a'],
      ['#12345', '#1a1a1a'],
      ['', '#1a1a1a'],
      [null, '#1a1a1a'],
   ];
   for (const [accent, want] of vectors) {
      assert.equal(pick(accent), want, `${JSON.stringify(accent)} takes ${want}`);
   }
   // Precedence: the generated field wins whenever the config carries one, so a
   // freshly generated tree never recomputes a narrower answer in the browser.
   assert.match(
      boot,
      /window\.\$docsify\.lejiMermaidTextColor \|\|\s*lejiMermaidTextColor\(window\.\$docsify\.themeColor\)/,
      'the config field takes precedence over the local fallback',
   );
});

test('viewer: the image resolver ships in the served boot script and in the built one', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   // The resolver and its render-time hook live in the boot script's static body,
   // not the injected JSON config block, so the assertion is on the asset text.
   const assertResolver = (boot: string, where: string): void => {
      assert.match(boot, /function lejiResolveImgSrc\(/, `the resolver is in the ${where} boot script`);
      assert.match(boot, /hook\.afterEach\(/, `the render-time hook is registered in the ${where} boot script`);
      assert.match(boot, /querySelectorAll\('img\[src\]'\)/, `img[src] is walked in the ${where} boot script`);
   };
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      const asset = await fetch(`http://127.0.0.1:${port}/assets/viewer-boot.js`);
      assert.equal(asset.status, 200);
      assertResolver(await asset.text(), 'served');
   } finally {
      server.close();
   }
   buildViewer(dir, manifest!, 'out');
   assertResolver(fs.readFileSync(path.join(dir, 'out', 'assets', 'viewer-boot.js'), 'utf8'), 'built');
});

test('viewer: a nested document and the binary asset it links survive both modes verbatim', async () => {
   const dir = copyExample();
   const { buildViewer } = await import('../dist/index.js');
   // A depth-2 document naming a sibling asset directory: the resolver rewrites
   // that class at render time, in the browser, so the file on the way out (the
   // document's markdown and the bytes behind the link alike) must be untouched.
   // Real binary content (NUL and high bytes), so "identical" is a byte claim.
   const pdf = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      Buffer.from([0x00, 0xff, 0xfe, 0x0a]),
      Buffer.from('%%EOF\n'),
   ]);
   const doc = ['# Report', '', '[report](assets/r.pdf)', ''].join('\n');
   writeUnder(dir, 'docs/notes/deep/report.md', doc);
   const assetAbs = path.join(dir, 'docs', 'notes', 'deep', 'assets', 'r.pdf');
   fs.mkdirSync(path.dirname(assetAbs), { recursive: true });
   fs.writeFileSync(assetAbs, pdf);
   const { manifest } = loadManifest(dir);
   generateViewer(dir, manifest!);
   const { server, port } = await serveOnFreePort(dir, manifest!.rootPath);
   try {
      const asset = await fetch(`http://127.0.0.1:${port}/content/notes/deep/assets/r.pdf`);
      assert.equal(asset.status, 200, 'the linked asset is served from under the content mount');
      assert.deepEqual(Buffer.from(await asset.arrayBuffer()), pdf, 'the served asset is byte-identical');
      const md = await fetch(`http://127.0.0.1:${port}/content/notes/deep/report.md`);
      assert.equal(md.status, 200);
      assert.deepEqual(Buffer.from(await md.arrayBuffer()), Buffer.from(doc), 'the document is served verbatim');
   } finally {
      server.close();
   }
   buildViewer(dir, manifest!, 'out');
   assert.deepEqual(
      fs.readFileSync(path.join(dir, 'out', 'content', 'notes', 'deep', 'assets', 'r.pdf')),
      pdf,
      'the exported asset is byte-identical',
   );
});

// --- the retired palette never returns to the shipped chrome ---
// The default viewer chrome and the schema's accent example wore the retired
// blue/gold before the Leji-green sweep. The canonical files and the copies each
// SDK vendors are separate bytes on disk (synced by scripts/sync-assets.ts), so a
// revert, a hand-edited copy, or a tint written in another encoding is a brand
// regression nothing else here would catch. Both encodings are scanned: the hex
// forms and the same values as rgb()/rgba() channels.
const RETIRED_PALETTE: RegExp[] = [
   /#223f93/i,
   /#ffbd6e/i,
   /#162960/i,
   /#f8f9fa/i,
   /34\s*,\s*63\s*,\s*147/,
   /255\s*,\s*189\s*,\s*110/,
   /22\s*,\s*41\s*,\s*96/,
];

/** Canonical chrome + schema, then every tree `npm run assets` syncs them into,
 * plus the per-SDK generators that bake the default accent into their own source
 * (unsynced bytes, so only a scan of all three catches one SDK reverting alone). */
const BRANDED_FILES: string[] = [
   ...[
      'templates',
      'packages/sdk/templates',
      'packages/sdk-py/src/leji/_assets/templates',
      'packages/sdk-go/internal/assets/templates',
   ].flatMap((base) =>
      ['viewer/index.html', 'viewer/assets/vue.css', 'viewer/assets/viewer-boot.js', 'viewer/assets/leji-logo.svg'].map(
         (rel) => `${base}/${rel}`,
      ),
   ),
   ...[
      'schemas',
      'packages/sdk/schemas',
      'packages/sdk-py/src/leji/_assets/schemas',
      'packages/sdk-go/internal/assets/schemas',
      'packages/mcp/assets/schemas',
   ].map((base) => `${base}/context-manifest.schema.json`),
   'packages/sdk/src/commands/viewer.ts',
   'packages/sdk-go/internal/commands/viewer/viewer.go',
   'packages/sdk-py/src/leji/viewer_cmd.py',
];

test('viewer: no shipped chrome or schema copy carries the retired palette', () => {
   for (const rel of BRANDED_FILES) {
      const abs = path.join(repoRoot, rel);
      // A moved or renamed copy fails here rather than passing by absence.
      assert.ok(fs.existsSync(abs), `${rel} exists (the scan covers every synced copy)`);
      const text = fs.readFileSync(abs, 'utf8');
      for (const pattern of RETIRED_PALETTE) {
         assert.ok(!pattern.test(text), `${rel} carries no ${pattern.source}`);
      }
   }
});

test('viewer: serve refuses a rootRel that escapes the layer root', async () => {
   const dir = copyExample();
   const { serveViewer: serve } = await import('../dist/index.js');
   // serveViewer validates synchronously (like its realpathSync); the async thunk
   // turns that synchronous throw into the rejection assert.rejects awaits.
   await assert.rejects(async () => serve(dir, 0, '..'), /escapes the layer root/);
   await assert.rejects(async () => serve(dir, 0, '../..'), /escapes the layer root/);
});

test('viewer: port precedence is flag, then manifest viewer.port, then 5354', async () => {
   const { resolveViewerPort } = await import('../dist/index.js');
   const base = JSON.parse(fs.readFileSync(path.join(exampleDir, 'leji.json'), 'utf8'));
   assert.equal(resolveViewerPort(base), 5354);
   assert.equal(resolveViewerPort({ ...base, viewer: { port: 21300 } }), 21300);
   assert.equal(resolveViewerPort({ ...base, viewer: { port: 21300 } }, 4000), 4000);
   assert.equal(resolveViewerPort({ ...base, viewer: { port: 21300 } }, 0), 0);
});

test('viewer: manifest with a viewer block validates', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.viewer = { port: 21300 };
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = validateLayer(dir);
   assert.deepEqual(
      result.findings.filter((f) => f.severity === 'error'),
      [],
   );
});

// Changelog order is derived from (date, id), not array position
// (machine-readable-surface.md req 3): reordering the entries array is allowed.
test('changelog: reordering the entries array is not a violation', () => {
   const dir = gitSeedExample('leji-entry-reord-');
   const rel = path.join(dir, 'docs', 'context-changelog.json');
   const changelog = JSON.parse(fs.readFileSync(rel, 'utf8'));
   changelog.entries.reverse();
   fs.writeFileSync(rel, JSON.stringify(changelog, null, 2) + '\n');
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.ok(!result.findings.some((f) => f.rule === 'changelog-append-only'));
});

test('findings: hasErrors is true only when an error-severity finding is present', () => {
   assert.equal(hasErrors([]), false);
   assert.equal(hasErrors([finding('r', 'warning', 'w')]), false);
   assert.equal(hasErrors([finding('r', 'warning', 'w'), finding('r', 'error', 'e')]), true);
});

test('findings: summarize counts errors and warnings independently', () => {
   const summary = summarize([finding('a', 'error', 'e1'), finding('b', 'warning', 'w1'), finding('c', 'error', 'e2')]);
   assert.deepEqual(summary, { errors: 2, warnings: 1 });
});

test('freshness: same-date items sort by path; distinct dates sort by date', () => {
   const dir = copyExample();
   // Three expired docs: two share one past horizon and one is earlier. This
   // exercises the date tie-break (sort by path) and the distinct-date
   // comparator branches in freshnessReport, all observable via expired.
   fs.writeFileSync(
      path.join(dir, 'docs', 'domain', 'b-doc.md'),
      '---\ntitle: B\nfreshness:\n  reviewAfter: 2021-05-05\n---\n\n# B\n',
   );
   fs.writeFileSync(
      path.join(dir, 'docs', 'domain', 'a-doc.md'),
      '---\ntitle: A\nfreshness:\n  reviewAfter: 2021-05-05\n---\n\n# A\n',
   );
   fs.writeFileSync(
      path.join(dir, 'docs', 'domain', 'c-doc.md'),
      '---\ntitle: C\nfreshness:\n  reviewAfter: 2020-01-01\n---\n\n# C\n',
   );
   const { manifest } = loadManifest(dir);
   const report = freshnessReport(dir, manifest!);
   const ordered = report.expired.map((i) => path.basename(i.path));
   const c = ordered.indexOf('c-doc.md');
   const a = ordered.indexOf('a-doc.md');
   const b = ordered.indexOf('b-doc.md');
   assert.ok(a !== -1 && b !== -1 && c !== -1, 'all three expired docs present');
   assert.ok(c < a, 'earlier date (c, 2020) sorts before the 2021 pair');
   assert.ok(a < b, 'same-date entries sort by path (a before b)');
   // declared counts every doc with a horizon, including the system invariants doc.
   assert.equal(report.declared, 4);
});

test('viewer: buildSidebar skips an out-of-root boot profile and renders plain entries', () => {
   const base = JSON.parse(fs.readFileSync(path.join(exampleDir, 'leji.json'), 'utf8'));
   // Boot profile outside rootPath: relativeToRoot returns null, so no boot line.
   const manifest = { ...base, bootProfilePath: 'README.md', rootPath: 'docs/' };
   const sidebar = buildSidebar(manifest, [
      {
         label: '💰 Finance',
         entries: [
            { rel: 'domain/glossary.md', title: 'Glossary' },
            { rel: 'records/status.md', title: 'Status' },
         ],
      },
      { label: 'Empty group', entries: [] },
   ]);
   assert.ok(!sidebar.includes('Boot profile'), 'boot profile outside root is omitted');
   assert.ok(sidebar.includes('- **💰 Finance**'), 'group label is the index-file H1, verbatim, bold');
   assert.ok(sidebar.includes('  - [Glossary](/domain/glossary.md)'), 'entries render as plain links');
   assert.ok(!sidebar.includes('lj-rec'), 'no record badges in the sidebar: kind and date are page-chip metadata now');
   assert.ok(!sidebar.includes('Empty group'), 'empty groups are skipped');
});

/** A fixture layer's spine groups, built the way a generation pass builds them:
 * every governed document handed over as an index entry. Read-only, so the
 * fixture stays pristine. */
function fixtureSidebarGroups(name: string) {
   const dir = path.join(repoRoot, 'fixtures', name);
   const { manifest } = loadManifest(dir);
   assert.ok(manifest, `${name} manifest must load`);
   const entries = scanCategories(dir, manifest!).docs.map((d) => ({ path: d.relPath, title: d.relPath }));
   return { manifest: manifest!, groups: buildSidebarGroups(dir, manifest!, entries) };
}

test('sidebar order: members follow the index file, a directory entry expanding by path inside its one position', () => {
   const { groups } = fixtureSidebarGroups('valid-sidebar-order');
   const domain = groups.find((g) => g.label === 'Domain context');
   assert.ok(domain, 'the domain index file contributes a group');
   // docs/context/domain.md declares zebra.md, then docs/domain/nested/, then
   // apple.md. The directory entry holds one position and the two documents it
   // expands to fill that position in path byte order.
   assert.deepEqual(
      domain!.entries.map((e) => e.rel),
      ['domain/zebra.md', 'domain/nested/alpha.md', 'domain/nested/beta.md', 'domain/apple.md'],
   );
});

test('sidebar order: same-labeled groups append whole contributions, canonically earlier category first', () => {
   const { groups } = fixtureSidebarGroups('valid-sidebar-order');
   const shared = groups.find((g) => g.label === 'Shared context');
   assert.ok(shared, 'two index files sharing an H1 label merge into one group');
   // The system index (canonically the earlier category) declares rules, limits
   // and naming at positions 0, 1 and 2; the governance index declares approvals
   // at position 0. Positions are numbered per index file, so approvals still
   // renders last: contributions concatenate and nothing sorts across them.
   assert.deepEqual(
      shared!.entries.map((e) => e.rel),
      ['shared/rules.md', 'shared/limits.md', 'shared/naming.md', 'shared/approvals.md'],
   );
});

test('sidebar order: a subgroup sits at its first member place; the browse zone stays alphabetical', () => {
   const { manifest, groups } = fixtureSidebarGroups('valid-sidebar-order');
   const sidebar = buildSidebar(manifest, groups, [
      { rel: 'zeta.md', title: 'Zeta' },
      { rel: 'alpha.md', title: 'Alpha' },
   ]);
   assert.ok(
      sidebar.includes(
         [
            '- **Domain context**',
            '  - [Zebra](/domain/zebra.md)',
            '  - **Nested**',
            '    - [Alpha](/domain/nested/alpha.md)',
            '    - [Beta](/domain/nested/beta.md)',
            '  - [Apple](/domain/apple.md)',
         ].join('\n'),
      ),
      'the nested directory renders between the two files, where its first member was declared',
   );
   // The reference tree is nobody's curated order, so it keeps sorting by name:
   // fed zeta before alpha, it still renders alpha first.
   assert.ok(
      sidebar.includes(['- **Reference**', '  - [Alpha](/alpha.md)', '  - [Zeta](/zeta.md)'].join('\n')),
      'the browse zone is untouched by the curated ordering',
   );
});

test('sidebar order: a hoisted directory member keeps its declared place among root-level members', () => {
   const { manifest, groups } = fixtureSidebarGroups('valid-sidebar-order');
   const sidebar = buildSidebar(manifest, groups);
   // docs/context/practice.md is labeled "Business" and declares
   // docs/business/pricing.md, then the root-level docs/middle.md, then
   // docs/business/accounts.md. The label hoists the business/ level away, so its
   // two documents become siblings of middle.md and hold the places the index gave
   // them around it. Merging that level in after the fact and sorting by name
   // would render Accounts, Middle, Pricing: the exact reversal.
   assert.ok(
      sidebar.includes(
         [
            '- **Business**',
            '  - [Pricing](/business/pricing.md)',
            '  - [Middle](/middle.md)',
            '  - [Accounts](/business/accounts.md)',
         ].join('\n'),
      ),
      'the hoisted members interleave with the root-level one at their declared positions',
   );
});

test('sidebar order: a document takes the position of the selector that won it', () => {
   const { groups } = fixtureSidebarGroups('valid-records');
   const domain = groups.find((g) => g.label === 'Domain context');
   assert.ok(domain, 'the domain index file contributes a group');
   // valid-records declares docs/domain/ (position 0), docs/records/ (position 1)
   // and then docs/records/escalation-policy.md (position 2) to override that
   // file's kind. The file selector wins the document, so its position is the
   // file selector's and the override renders after the directory it carved out of.
   assert.deepEqual(
      domain!.entries.map((e) => e.rel),
      ['domain/overview.md', 'records/2026-07-03-status.md', 'records/ledger.md', 'records/escalation-policy.md'],
   );
});

test('sidebar labels: a bound profile outside the profiles directory, governed through an index, takes its name', () => {
   const { groups } = fixtureSidebarGroups('valid-sidebar-profile-label');
   const roles = groups.find((g) => g.label === 'Roles');
   assert.ok(roles, 'the governance index file contributes a group');
   // docs/roles/planner.md is bound in `agents` and claimed by the governance
   // index; its frontmatter name labels it, as the Agents group labels a profile.
   // The plain document beside it keeps the filename label.
   assert.deepEqual(roles!.entries, [
      { rel: 'roles/planner.md', title: 'Plan Writer' },
      { rel: 'roles/charter.md', title: 'Charter' },
   ]);
});

test('sidebar labels: the Agents group keeps its members, the bound profile outside the directory not among them', () => {
   const { groups } = fixtureSidebarGroups('valid-sidebar-profile-label');
   const agents = groups.find((g) => g.label === '🤖 Agents');
   assert.ok(agents, 'the profiles directory contributes the Agents group');
   assert.deepEqual(agents!.entries, [{ rel: 'agents/reviewer.md', title: 'Release Reviewer' }]);
});

test('sidebar labels: a governed profile whose name is blank falls back to the filename', () => {
   const dir = tmpdir('leji-profile-label-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-sidebar-profile-label'), dir);
   const profile = path.join(dir, 'docs', 'roles', 'planner.md');
   fs.writeFileSync(profile, fs.readFileSync(profile, 'utf8').replace('name: Plan Writer', 'name: " "'));
   const { manifest } = loadManifest(dir);
   assert.ok(manifest, 'the copied manifest must load');
   const entries = scanCategories(dir, manifest!).docs.map((d) => ({ path: d.relPath, title: d.relPath }));
   const roles = buildSidebarGroups(dir, manifest!, entries).find((g) => g.label === 'Roles');
   assert.ok(roles, 'the governance index file contributes a group');
   assert.equal(roles!.entries[0].title, 'Planner');
});

test('sidebar labels: a governed profile whose name is a lone BOM falls back to the filename', () => {
   // `.trim()` strips U+FEFF, so a BOM-only name is blank; the ports mirror this.
   const dir = tmpdir('leji-profile-label-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-sidebar-profile-label'), dir);
   const profile = path.join(dir, 'docs', 'roles', 'planner.md');
   fs.writeFileSync(profile, fs.readFileSync(profile, 'utf8').replace('name: Plan Writer', 'name: \ufeff'));
   const { manifest } = loadManifest(dir);
   assert.ok(manifest, 'the copied manifest must load');
   const entries = scanCategories(dir, manifest!).docs.map((d) => ({ path: d.relPath, title: d.relPath }));
   const roles = buildSidebarGroups(dir, manifest!, entries).find((g) => g.label === 'Roles');
   assert.ok(roles, 'the governance index file contributes a group');
   assert.equal(roles!.entries[0].title, 'Planner');
});

/** The spine groups of a valid-sidebar-profile-label copy with one file rewritten. */
function rewrittenLabelGroups(file: string, rewrite: (text: string) => string) {
   const dir = tmpdir('leji-label-trim-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-sidebar-profile-label'), dir);
   const target = path.join(dir, file);
   fs.writeFileSync(target, rewrite(fs.readFileSync(target, 'utf8')));
   const { manifest } = loadManifest(dir);
   assert.ok(manifest, 'the copied manifest must load');
   const entries = scanCategories(dir, manifest!).docs.map((d) => ({ path: d.relPath, title: d.relPath }));
   return buildSidebarGroups(dir, manifest!, entries);
}

const labelTrimManifest = { rootPath: 'docs/', bootProfilePath: 'docs/boot-profile.md' } as Parameters<
   typeof buildSidebar
>[0];

test('sidebar labels: a governed document whose title is a lone BOM falls back to the filename', () => {
   // `.trim()` strips U+FEFF, so a BOM-only title is blank; the ports mirror this.
   const groups = rewrittenLabelGroups('docs/roles/charter.md', (text) => `---\ntitle: \ufeff\n---\n${text}`);
   const roles = groups.find((g) => g.label === 'Roles');
   assert.ok(roles, 'the governance index file contributes a group');
   assert.deepEqual(roles!.entries[1], { rel: 'roles/charter.md', title: 'Charter' });
});

test("sidebar labels: an index file's H1 ending in a BOM labels its group without it", () => {
   const groups = rewrittenLabelGroups('docs/context/governance.md', (text) =>
      text.replace('# Roles\n', '# Roles\ufeff\n'),
   );
   const roles = groups.find((g) => g.label === 'Roles');
   assert.ok(roles, 'the group label is the H1 with the BOM trimmed');
   assert.deepEqual(
      roles!.entries.map((e) => e.rel),
      ['roles/planner.md', 'roles/charter.md'],
   );
});

test("sidebar labels: an index file's H1 is matched as the reference's regex matches it", () => {
   // JS `\s` matches U+00A0 and not U+0085: `#` then U+00A0 is an H1, and the
   // U+0085 after `# ` stays in the label; the ports mirror both.
   const nbsp = rewrittenLabelGroups('docs/context/governance.md', (text) =>
      text.replace('# Roles\n', '#\u00a0Roles\n'),
   );
   assert.deepEqual(
      nbsp.find((g) => g.label === 'Roles')?.entries.map((e) => e.rel),
      ['roles/planner.md', 'roles/charter.md'],
   );
   const nel = rewrittenLabelGroups('docs/context/governance.md', (text) =>
      text.replace('# Roles\n', '# \u0085Roles\n'),
   );
   assert.deepEqual(
      nel.find((g) => g.label === '\u0085Roles')?.entries.map((e) => e.rel),
      ['roles/planner.md', 'roles/charter.md'],
   );
});

test("index titles: a document's first heading is `#`, whitespace, then text on one line", () => {
   const charter = (dir: string) => path.join(dir, 'docs', 'roles', 'charter.md');
   const heading = (line: string) => (dir: string) =>
      fs.writeFileSync(charter(dir), fs.readFileSync(charter(dir), 'utf8').replace('# Charter\n', line));
   const rows: { input: string; rel: string; edit: (dir: string) => void; want: string }[] = [
      { input: '#\u00a0Charter', rel: 'docs/roles/charter.md', edit: heading('#\u00a0Charter\n'), want: 'Charter' },
      { input: '# \ufeffCharter', rel: 'docs/roles/charter.md', edit: heading('# \ufeffCharter\n'), want: 'Charter' },
      {
         input: '# \u0085Charter',
         rel: 'docs/roles/charter.md',
         edit: heading('# \u0085Charter\n'),
         want: '\u0085Charter',
      },
      { input: 'x\\r# Charter', rel: 'docs/roles/charter.md', edit: heading('x\r# Charter\n'), want: 'Charter' },
      { input: '#   , then prose', rel: 'docs/roles/charter.md', edit: heading('#   \n'), want: 'charter' },
      { input: '#   \\n# Charter', rel: 'docs/roles/charter.md', edit: heading('#   \n# Charter\n'), want: 'Charter' },
      { input: '#\\nCharter', rel: 'docs/roles/charter.md', edit: heading('#\nCharter\n'), want: 'charter' },
      {
         input: 'the whole body is #   ',
         rel: 'docs/roles/charter.md',
         edit: (dir) => fs.writeFileSync(charter(dir), '#   '),
         want: 'charter',
      },
      {
         input: 'docs/roles/.md whose whole body is #   ',
         rel: 'docs/roles/.md',
         edit: (dir) => {
            fs.writeFileSync(path.join(dir, 'docs', 'roles', '.md'), '#   ');
            const index = path.join(dir, 'docs', 'context', 'governance.md');
            fs.writeFileSync(
               index,
               fs
                  .readFileSync(index, 'utf8')
                  .replace(
                     '- path: docs/roles/charter.md\n',
                     '- path: docs/roles/charter.md\n- path: docs/roles/.md\n',
                  ),
            );
         },
         want: '.md',
      },
   ];
   for (const row of rows) {
      const dir = tmpdir('leji-index-title-');
      copyTree(path.join(repoRoot, 'fixtures', 'valid-sidebar-profile-label'), dir);
      row.edit(dir);
      const { manifest } = loadManifest(dir);
      assert.ok(manifest, 'the copied manifest must load');
      const entry = generateIndex(dir, manifest!).index?.entries.find((e) => e.path === row.rel);
      assert.equal(entry?.title, row.want, `${JSON.stringify(row.input)}: the index title of ${row.rel}`);
   }
});

test("sidebar labels: an index file's `#` line with nothing after it is no heading", () => {
   const label = (groups: ReturnType<typeof buildSidebarGroups>) =>
      groups.find((g) => g.entries.map((e) => e.rel).join() === 'roles/planner.md,roles/charter.md')?.label;
   const governance = 'docs/context/governance.md';
   assert.equal(
      label(rewrittenLabelGroups(governance, (text) => text.replace('# Roles\n', '#   \n'))),
      'governance',
      '#   , then prose',
   );
   assert.equal(
      label(rewrittenLabelGroups(governance, (text) => text.replace('# Roles\n', '#   \n# Roles\n'))),
      'Roles',
      '#   \\n# Roles',
   );
   assert.equal(
      label(rewrittenLabelGroups(governance, (text) => text.replace('# Roles\n', '#\nRoles\n'))),
      'governance',
      '#\\nRoles',
   );
   assert.equal(
      label(rewrittenLabelGroups(governance, (text) => text.replace('# Roles\n', '') + '#   ')),
      'governance',
      'the body ends in #   ',
   );
   // An index file moved to a name that prettifies to nothing labels its group with the name.
   for (const [name, want] of [
      ['--.md', '--'],
      ['.md', '.md'],
   ]) {
      const dir = tmpdir('leji-label-trim-');
      copyTree(path.join(repoRoot, 'fixtures', 'valid-sidebar-profile-label'), dir);
      const moved = `docs/context/${name}`;
      const text = fs.readFileSync(path.join(dir, governance), 'utf8');
      fs.writeFileSync(path.join(dir, moved), text.replace('# Roles\n', '#   \n'));
      fs.rmSync(path.join(dir, governance));
      const manifestPath = path.join(dir, 'leji.json');
      fs.writeFileSync(
         manifestPath,
         fs.readFileSync(manifestPath, 'utf8').replace(`"${governance}"`, JSON.stringify(moved)),
      );
      const { manifest } = loadManifest(dir);
      assert.ok(manifest, `the manifest naming ${moved} must load`);
      const entries = scanCategories(dir, manifest!).docs.map((d) => ({ path: d.relPath, title: d.relPath }));
      assert.equal(label(buildSidebarGroups(dir, manifest!, entries)), want, `${moved}: #   , then prose`);
   }
});

test('sidebar labels: a group directory ending in a BOM prettifies without it', () => {
   const lines = buildSidebar(labelTrimManifest, [
      {
         label: 'Roles',
         entries: [
            { rel: 'roles/a.md', title: 'A' },
            { rel: 'roles/sub\ufeff/b.md', title: 'B' },
         ],
      },
   ]).split('\n');
   assert.ok(lines.includes('  - **Sub**'), 'the directory label is trimmed before title-casing');
   assert.ok(!lines.some((l) => l.includes('Sub\ufeff')), 'no label keeps the BOM');
});

test('sidebar labels: a group label ending in a BOM still hoists its matching directory', () => {
   // A pin: the label key drops every character but letters, digits and spaces
   // before it trims, so the BOM is gone either way.
   const lines = buildSidebar(labelTrimManifest, [
      {
         label: 'Roles\ufeff',
         entries: [
            { rel: 'roles/roles/a.md', title: 'A' },
            { rel: 'roles/b.md', title: 'B' },
         ],
      },
   ]).split('\n');
   assert.ok(!lines.includes('  - **Roles**'), 'the matching directory level is hoisted away');
   assert.ok(lines.includes('  - [A](/roles/roles/a.md)'), 'its member renders at the group first indent');
});

test('changelog: a declared changelog that does not exist is changelog-required', () => {
   const dir = copyExample();
   const result = checkChangelogAppendOnly(dir, 'docs/missing-changelog.json');
   assert.equal(result.verified, false);
   assert.ok(result.findings.some((f) => f.rule === 'changelog-required'));
});

test('changelog: a new changelog not yet at HEAD is unverifiable, not verified', () => {
   const dir = gitSeedExample('leji-newcl-');
   // A changelog file present in the working tree but never committed: gitShowHead
   // returns null, so there is no baseline. Nothing is violated, but nothing is
   // established either, and those are different: the check reports unverified, which
   // conformance surfaces as `unknown` rather than awarding `indexed`.
   const rel = 'docs/fresh-changelog.json';
   fs.writeFileSync(
      path.join(dir, rel),
      JSON.stringify(
         {
            schemaVersion: '1.0',
            entries: [{ id: 'e-1', date: '2026-06-13', type: 'added', summary: 'x', paths: ['docs/x.md'] }],
         },
         null,
         2,
      ) + '\n',
   );
   const result = checkChangelogAppendOnly(dir, rel);
   assert.equal(result.verified, false);
   assert.ok(!result.findings.some((f) => f.rule === 'changelog-append-only'));
});

test('changelog: an unparseable HEAD baseline yields no baseline, so unverifiable', () => {
   const dir = tmpdir('leji-headbad-');
   execFileSync('git', ['init', '-q'], { cwd: dir });
   copyTree(exampleDir, dir);
   const rel = path.join('docs', 'context-changelog.json');
   // Commit a NON-JSON changelog as the HEAD baseline, then replace the working
   // tree with a valid one. The HEAD JSON.parse throws and the check returns
   // verified with no append-only violation.
   fs.writeFileSync(path.join(dir, rel), 'not json at head\n');
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: dir });
   fs.writeFileSync(
      path.join(dir, rel),
      JSON.stringify(
         {
            schemaVersion: '1.0',
            entries: [{ id: 'e-1', date: '2026-06-13', type: 'added', summary: 'x', paths: ['docs/x.md'] }],
         },
         null,
         2,
      ) + '\n',
   );
   const result = checkChangelogAppendOnly(dir, 'docs/context-changelog.json');
   assert.equal(result.verified, false);
   assert.ok(!result.findings.some((f) => f.rule === 'changelog-append-only'));
});

test('validate: indexed claim with no declared changelogPath resolves the default path', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   // indexed is already claimed; drop the changelog declaration entirely. The
   // example ships docs/context-changelog.json at the default path, so the
   // effective resolver finds it and validation does not report changelog-required.
   delete manifest.machine.changelogPath;
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = validateLayer(dir);
   assert.ok(
      !result.findings.some((f) => f.rule === 'changelog-required'),
      'default changelog path is resolved, not reported missing',
   );
});

test('validate: indexed claim with no changelog at the default path is changelog-required', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   delete manifest.machine.changelogPath;
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   // Remove the default-path changelog so nothing resolves.
   fs.rmSync(path.join(dir, 'docs', 'context-changelog.json'));
   const result = validateLayer(dir);
   assert.ok(
      result.findings.some(
         (f) =>
            f.rule === 'changelog-required' &&
            f.path === 'docs/context-changelog.json' &&
            /does not exist/.test(f.message),
      ),
   );
});

test('validate: indexed claim with a declared but missing changelog is changelog-required', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.machine.changelogPath = 'docs/does-not-exist.json';
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = validateLayer(dir);
   assert.ok(
      result.findings.some(
         (f) =>
            f.rule === 'changelog-required' &&
            f.path === 'docs/does-not-exist.json' &&
            /does not exist/.test(f.message),
      ),
   );
});

test('conformance: a schema-invalid changelog fails the indexed changelog item', () => {
   const dir = copyExample();
   // Break the changelog shape so checkChangelogAppendOnly yields error findings,
   // driving the conformance changelog item to a hard fail (not manual).
   fs.writeFileSync(path.join(dir, 'docs', 'context-changelog.json'), '{ "schemaVersion": "1.0", "entries": {} }\n');
   const result = conformanceReport(dir);
   const item = result.items.find((i) => i.id === 'changelog');
   assert.equal(item!.status, 'fail');
   assert.ok(item!.detail && item!.detail.length > 0, 'fail carries the first error message');
});

test('checkIndex: a parseable but schema-invalid stored index reports artifact-schema', () => {
   const dir = copyExample();
   const { manifest } = loadManifest(dir);
   writeIndex(dir, manifest!);
   const rel = path.join(dir, 'docs', 'context-index.json');
   const index = JSON.parse(fs.readFileSync(rel, 'utf8'));
   // Valid JSON, wrong shape: entries must be an array of objects.
   index.entries = 'not-an-array';
   fs.writeFileSync(rel, JSON.stringify(index, null, 2) + '\n');
   const result = checkIndex(dir, manifest!);
   assert.equal(result.stale, true);
   assert.ok(result.findings.some((f) => f.rule === 'artifact-schema'));
});

test('validate: a layer mapping neither domain nor system is categories-minimum', () => {
   const dir = tmpdir('leji-catmin-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   // Drop domain, leaving only decisions: the domain-or-system requirement fails.
   delete manifest.categories.domain;
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'categories-minimum' && f.path === 'leji.json'));
});

test('validate: a category index file that does not exist is category-index-missing', () => {
   const dir = tmpdir('leji-catmiss-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.categories.domain.indexes = ['docs/context/ghost.md'];
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const result = validateLayer(dir);
   assert.ok(result.findings.some((f) => f.rule === 'category-index-missing' && f.path === 'docs/context/ghost.md'));
});

test('validate: a .leji/ under the context root is one legacy-leji-dir warning, never the root tree', () => {
   const legacy = {
      rule: 'legacy-leji-dir',
      severity: 'warning',
      path: 'docs/.leji',
      message:
         "`docs/.leji` is the tool tree's location before Leji 1.4.0; the current tooling keeps its state under the root `.leji/` and writes nothing here. Delete it (run `git rm -r --cached docs/.leji` first if it is tracked).",
   };
   const legacyOf = (dir: string) => validateLayer(dir).findings.filter((f) => f.rule === 'legacy-leji-dir');
   const dir = copyExample(); // rootPath docs/, validates with no findings
   fs.mkdirSync(path.join(dir, 'docs', '.leji'));
   fs.writeFileSync(path.join(dir, 'docs', '.leji', 'x'), '');
   // The migration case: the old tree present, the root tree not yet created.
   assert.deepEqual(validateLayer(dir).findings, [legacy]);
   // A resolver that throws is a different tree, never a failure: a dangling root
   // .leji symlink that disappears between lstat and readlink, simulated through the
   // builtin's CJS binding plus the resync. The walk reads the link at the root's
   // resolved spelling, so that is the spelling the patch matches.
   const rootLeji = path.join(dir, '.leji');
   fs.symlinkSync('gone', rootLeji);
   const resolvedRootLeji = path.join(fs.realpathSync(dir), '.leji');
   const nodeFs = createRequire(import.meta.url)('node:fs') as Record<string, unknown>;
   const readlink = nodeFs.readlinkSync as (p: unknown, o?: unknown) => string;
   let thrown = false;
   nodeFs.readlinkSync = (p: unknown, o?: unknown): string => {
      if (typeof p === 'string' && path.resolve(p) === resolvedRootLeji) {
         thrown = true;
         throw Object.assign(new Error(`ENOENT: no such file or directory, readlink '${p}'`), { code: 'ENOENT' });
      }
      return readlink(p, o);
   };
   Module.syncBuiltinESMExports();
   try {
      assert.deepEqual(validateLayer(dir).findings, [legacy], 'a throwing resolution still warns');
   } finally {
      nodeFs.readlinkSync = readlink;
      Module.syncBuiltinESMExports();
   }
   assert.ok(thrown, 'the root side threw inside the resolution');
   fs.rmSync(rootLeji);
   fs.mkdirSync(path.join(dir, '.leji'));
   assert.deepEqual(validateLayer(dir).findings, [legacy], 'the root .leji/ present');
   fs.rmSync(path.join(dir, 'docs', '.leji'), { recursive: true });
   assert.deepEqual(legacyOf(dir), [], 'none once removed');
   // A symlink to the root tree is the live tree, not a leftover.
   fs.symlinkSync(path.join('..', '.leji'), path.join(dir, 'docs', '.leji'));
   assert.deepEqual(legacyOf(dir), [], 'none for a symlink to the root .leji/');
   // A repository-root context: the root .leji/ is the live tree.
   fs.rmSync(path.join(dir, 'docs', '.leji'));
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.rootPath = '.';
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   assert.deepEqual(legacyOf(dir), [], "none when rootPath is '.'");
});

// Changelog dates are UTC (machine-readable-surface.md req 6): a date-only value
// or a `…Z` timestamp is accepted; zoneless times and non-UTC offsets are not.
test('changelog: date accepts UTC forms and rejects offsets/zoneless times', async () => {
   const { schemaErrors } = await import('../dist/lib/schemas.js');
   const withDate = (date: string) => ({
      schemaVersion: '1.0',
      entries: [{ id: 'e-1', date, type: 'added', summary: 'x', paths: ['docs/x.md'] }],
   });
   const dateError = (date: string) =>
      schemaErrors('context-changelog', withDate(date)).some((e: string) => /date|pattern/i.test(e));

   assert.ok(!dateError('2026-06-13'), 'date-only is UTC start-of-day');
   assert.ok(!dateError('2026-06-13T15:04:05Z'), 'full Z timestamp is allowed');
   assert.ok(dateError('2026-06-13T15:04:05'), 'zoneless time is rejected');
   assert.ok(dateError('2026-06-13T15:04:05+09:00'), 'non-UTC offset is rejected');
   assert.ok(dateError('June 13'), 'non-ISO date is rejected');
   // Fractional seconds are rejected because they falsify the spec's own guarantee
   // that a lexical sort of `date` is a chronological sort: "…05.1Z" sorts before
   // "…05Z" while being later, and compaction picks the oldest run by that order.
   assert.ok(dateError('2026-06-13T15:04:05.123Z'), 'fractional seconds are rejected');
   // Calendar-ranged, so a shape that can never be a date cannot enter the changelog
   // and drive a destructive compaction.
   assert.ok(dateError('2026-99-99'), 'an impossible month and day are rejected');
   assert.ok(dateError('2026-13-01'), 'month 13 is rejected');
   assert.ok(dateError('2026-06-13T99:99:99Z'), 'an impossible time is rejected');
});

// --- in-place manifest text edits (byte-exact, the cross-SDK parity contract) ---

const MANIFEST_NO_AGENTS = `{
  "leji": "1.0",
  "categories": {},
  "owners": {
    "primary": { "name": "x" }
  }
}
`;

test('bindAgentInManifestText creates the agents map in schema position', () => {
   const res = bindAgentInManifestText(MANIFEST_NO_AGENTS, 'reviewer', 'docs/agents/reviewer.md');
   assert.equal(res.changed, true);
   assert.equal(
      res.text,
      `{
  "leji": "1.0",
  "categories": {},
  "agents": {
    "reviewer": "docs/agents/reviewer.md"
  },
  "owners": {
    "primary": { "name": "x" }
  }
}
`,
   );
});

test('bindAgentInManifestText prepends a second agent and is idempotent', () => {
   const one = bindAgentInManifestText(MANIFEST_NO_AGENTS, 'reviewer', 'docs/agents/reviewer.md').text;
   const two = bindAgentInManifestText(one, 'thought-partner', 'docs/agents/thought-partner.md');
   assert.equal(two.changed, true);
   assert.match(
      two.text,
      /"agents": \{\n {4}"thought-partner": "docs\/agents\/thought-partner.md",\n {4}"reviewer": "docs\/agents\/reviewer.md"\n {2}\},/,
   );
   // A name already bound leaves the text untouched.
   const again = bindAgentInManifestText(two.text, 'reviewer', 'docs/agents/reviewer.md');
   assert.equal(again.changed, false);
   assert.equal(again.text, two.text);
});

test('bindAgentInManifestText writes the name and the path as JSON strings', () => {
   // A path holding `"` is written as a JSON string, so it cannot end the spliced string
   // early and leave a manifest that does not parse. Both branches: the map created, and
   // an entry prepended.
   const quoted = 'docs/my "roles"/porter.md';
   const one = bindAgentInManifestText(MANIFEST_NO_AGENTS, 'reviewer', 'docs/agents/reviewer.md').text;
   for (const [text, line] of [
      [MANIFEST_NO_AGENTS, '    "porter": "docs/my \\"roles\\"/porter.md"'],
      [one, '    "porter": "docs/my \\"roles\\"/porter.md",'],
   ]) {
      const res = bindAgentInManifestText(text, 'porter', quoted).text;
      assert.equal(JSON.parse(res).agents.porter, quoted);
      assert.ok(res.split('\n').includes(line), res);
   }
   // A tab takes JSON's short escape; a line separator and a letter beyond ASCII are
   // written as themselves, as the JSON encoder writes them.
   const unusual = 'docs/a\tb\u2028c\u00e9/porter.md';
   const res = bindAgentInManifestText(MANIFEST_NO_AGENTS, 'porter', unusual).text;
   assert.equal(JSON.parse(res).agents.porter, unusual);
   assert.ok(res.split('\n').includes('    "porter": "docs/a\\tb\u2028c\u00e9/porter.md"'), res);
});

// --- a scaffolded path as one YAML scalar (the Python and Go suites hold the same rows) ---

const asGiven = (s: string): [string, string] => [s, s];
const quoted = (s: string): [string, string] => [s, `"${s}"`];

/** Each string, and the scalar a profile's `requiredRead` entry writes it as. */
const YAML_SCALAR_CASES: [string, string][] = [
   ...['docs/boot-profile.md', 'boot-profile.md', 'my docs/governance/', "it's ctx/boot-profile.md"].map(asGiven),
   ...['c#/x.md', 'a:b/x.md', 'a "b" c/x.md', 'a&b/[c]/{d}/x.md', 'a\\b/x.md'].map(asGiven),
   ...['-docs/x.md', '~/x.md', '123/', 'true/x.md', '2001-01-01/'].map(asGiven),
   ...['\u6587\u6863/x.md', 'a\u00a0#b/x.md', 'a\ufeffb/x.md'].map(asGiven),
   ...['core', 'README', 'yes', 'on', '2001-01-01', 'nan', '0X1F', '1:60', '-x', '---'].map(asGiven),
   ...['ctx #1/boot-profile.md', 'ctx: 1/governance/'].map(quoted),
   ...[',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', "'", '%', '@', '`'].map((c) => quoted(`${c}ctx/x.md`)),
   ['"ctx"/x.md', '"\\"ctx\\"/x.md"'],
   ...[' ctx/x.md', 'ctx/x.md ', 'ctx/x:'].map(quoted),
   ...['- ctx/x.md', '? ctx/x.md', ': ctx/x.md', '-', '?', ':'].map(quoted),
   [' a\\b/x.md', '" a\\\\b/x.md"'],
   ['a\tb/x.md', '"a\\u0009b/x.md"'],
   ['a\nb/x.md', '"a\\u000ab/x.md"'],
   ['a\u0085b/x.md', '"a\\u0085b/x.md"'],
   ['a\u007fb/x.md', '"a\\u007fb/x.md"'],
   ['a\u2028b/x.md', '"a\\u2028b/x.md"'],
   ['a\rb', '"a\\u000db"'],
   ['a\u2029b', '"a\\u2029b"'],
   ...['true', 'False', 'null', 'NULL', '~', ''].map(quoted),
   ...['123', '-1', '08', '0o17', '0x1F', '-0x1F', '0b101', '1_000'].map(quoted),
   ...['1.5', '.5', '1e3', '1.0e+3', '.inf', '-.inf', '.NaN', '1:30', '190:20:30.15'].map(quoted),
   ...['<<', '='].map(quoted),
];

test('a scaffolded path is written plain when it reads back plain, and double-quoted when it does not', () => {
   for (const [s, scalar] of YAML_SCALAR_CASES) {
      const label = JSON.stringify(s);
      assert.equal(yamlScalar(s), scalar, label);
      const fm = parseFrontmatter(`---\nrequiredRead:\n  - ${scalar}\n---\n`);
      assert.equal(fm.error, undefined, label);
      assert.deepEqual(fm.data, { requiredRead: [s] }, label);
   }
});

// --- a scaffolded name as one YAML scalar (the Python and Go suites hold the same rows) ---

/** Each string, and the scalar a decision record's decider or a profile's `name` writes it as. */
const YAML_NAME_CASES: [string, string][] = [
   ...[
      'Jane Doe',
      'jane',
      "O'Brien",
      'Jane Doe, PhD',
      'J. Doe',
      'Jane "JD" Doe',
      'Jane & John',
      'Jane <jane@example.invalid>',
      '<named owner>',
   ].map(asGiven),
   ...['x:y', 'x#y', '-Jane', '?Jane', ':Jane', '---', '~Jane', 'A$$AP', 'a\\b', '\u6587\u6863', 'Jane\u00a0Doe'].map(
      asGiven,
   ),
   ...['porter', 'thought-partner', 'core', 'README', '1-2', 'v1', '2nd', '3M', '123 Main', '2001-01-01', '12-30'].map(
      asGiven,
   ),
   ...['yes', 'Yes', 'no', 'on', 'off', 'y', 'n', 'nil', 'None', 'NaN', 'inf', 'nULL', 'tRUE', '~~'].map(asGiven),
   ...[
      '1.5.2',
      '1e',
      '0x',
      '0xg',
      '0o8',
      '0b12',
      '-0o17',
      '0X1F',
      '1:60',
      '0:30',
      '01:30',
      '.',
      '...',
      '+',
      '-.nan',
      '.iNf',
      '<',
      '<<<',
      '==',
   ].map(asGiven),
   ...['@jane', '#1 Dev', 'Jane Doe #1', 'Dr. Jane: PhD', 'Jane:'].map(quoted),
   ...['- Jane', '? Jane', ': Jane', '-', '?', ':'].map(quoted),
   ...[',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', "'", '%', '@', '`'].map((c) => quoted(`${c}Jane`)),
   ['"Jane"', '"\\"Jane\\""'],
   ...[' Jane', 'Jane '].map(quoted),
   ['Ja\tne', '"Ja\\u0009ne"'],
   ['Ja\u0085ne', '"Ja\\u0085ne"'],
   ['Ja\u2028ne', '"Ja\\u2028ne"'],
   ...['~', 'null', 'Null', 'NULL', 'true', 'True', 'TRUE', 'false', 'False', 'FALSE'].map(quoted),
   ...['0', '123', '-1', '+1', '007', '08', '99999999999999999999', '0o17', '0x1f', '0x1F'].map(quoted),
   ...['1.5', '1.', '.5', '-.5', '1e3', '1E3', '1e-3', '1.5e3', '1e999', '.inf', '-.inf', '+.INF', '.nan', '.NaN'].map(
      quoted,
   ),
   ...[
      '0b11',
      '-0b11',
      '017',
      '1_000',
      '0_',
      '-0x1f',
      '0x1_f',
      '1:30',
      '12:30:45',
      '-1:30',
      '1_0.5',
      '1._',
      '.5_',
      '1:30.5',
      '0:30.',
      '0b_',
      '0x_',
   ].map(quoted),
   ...['<<', '='].map(quoted),
   quoted(''),
];

test('a scaffolded name is written plain when it reads back plain, and double-quoted when it does not', () => {
   for (const [s, scalar] of YAML_NAME_CASES) {
      const label = JSON.stringify(s);
      assert.equal(yamlScalar(s), scalar, label);
      // As a decision record's decider, and as a profile's `name`.
      const fm = parseFrontmatter(`---\ndeciders:\n  - ${scalar}\nname: ${scalar}\n---\n`);
      assert.equal(fm.error, undefined, label);
      assert.deepEqual(fm.data, { deciders: [s], name: s }, label);
   }
});

test('joinUnderRoot treats "." and "" as the repo root (no hidden .context/)', () => {
   assert.equal(joinUnderRoot('docs/', 'context/'), 'docs/context/');
   assert.equal(joinUnderRoot('.', 'context/'), 'context/');
   assert.equal(joinUnderRoot('', 'context/'), 'context/');
   assert.equal(joinUnderRoot('.', '.leji/onboarding-brief.md'), '.leji/onboarding-brief.md');
});

// --- a context root a leji-index entry can name (the Python and Go suites hold the same rows) ---

const admitted = (s: string): [string, boolean] => [s, true];
const refused = (s: string): [string, boolean] => [s, false];

/** Context roots as init holds them, after the prompt's trim and closing slash, each
 * with whether init takes it. */
const INDEX_ROOT_CASES: [string, boolean][] = [
   // A "#" no space or tab precedes, inner and closing spaces and tabs, characters other
   // than space and tab that a runtime calls whitespace, and characters YAML or markdown
   // give a meaning: an entry names each of these.
   ...['k00/', 'k01 docs/', 'k02\tdocs/', 'k03#1/', 'k04# 1/', '#k05/', '# k06/', 'k07/#x/', 'k08 /', 'k09\t/'].map(
      admitted,
   ),
   ...['k10\u00a0#1/', 'k11\u3000#1/', 'k12\u0085#1/', '\u00a0k13/', '\ufeffk14/'].map(admitted),
   ...['&k15/', 'k16: 1/', '"k17"/', "it's k18/", '```k19/', '\u6587\u6863k20/'].map(admitted),
   // A space or a tab immediately before a "#", wherever it falls: the entry's path ends there.
   ...['k21 #1/', 'k22\t#1/', 'k23 #/', 'k24/b #c/', 'k25  #1/', 'k26 #1 #2/', 'k27 \t#1/', ' #k30/'].map(refused),
   // Line characters other than a line feed, which the grammar reads as path content.
   ...['k33\rx/', 'k34\u2028x/', 'k35\u2029x/', 'k36\u000bx/', 'k37\u000cx/', 'k38\u0085x/', 'k39\u001cx/'].map(
      admitted,
   ),
];

/** A carriage return alone, U+2028 and U+2029: the grammar splits lines on a line feed
 * only, so these are path content and the rule admits them, but the three SDKs' index
 * readers do not read an entry holding one alike. These rows hold the rule's verdict
 * and stay out of the reader check. */
const READERS_PART = new Set(['k33\rx/', 'k34\u2028x/', 'k35\u2029x/']);

test('a context root is refused when no leji-index entry can name a path under it', () => {
   for (const [root, admits] of INDEX_ROOT_CASES) {
      const label = JSON.stringify(root);
      assert.equal(indexCanNameRoot(root), admits, label);
      if (READERS_PART.has(root)) continue;
      // The entry init writes under the root, read back by this SDK's own index reader.
      const entry = joinUnderRoot(root, 'domain/');
      const parsed = parseIndexFile('```leji-index\n- path: ' + entry + '\n```\n');
      const readBack = parsed.errors.length === 0 && parsed.entries.length === 1 && parsed.entries[0].path === entry;
      assert.equal(readBack, admits, label);
   }
});

test('status reports unindexed reference, dangling entries, and stale index paths', () => {
   const dir = tmpdir('leji-status-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const { manifest } = loadManifest(dir);
   writeIndex(dir, manifest!); // stored index is current with the tree
   // (a) a reference doc that no category index lists
   fs.writeFileSync(path.join(dir, 'docs', 'notes.md'), '# Notes\n\nReference, not governed.\n');
   // (b) a dangling entry, and (c) drop docs/domain/ so its stored entry goes stale
   fs.writeFileSync(
      path.join(dir, 'docs', 'context', 'domain.md'),
      '# Domain\n\n```leji-index\n- path: docs/ghost.md\n```\n',
   );
   const report = statusReport(dir, manifest!);
   assert.ok(report.unindexed.includes('docs/notes.md'), 'unindexed lists the reference doc');
   assert.ok(
      report.dangling.some((d) => d.detail.includes('docs/ghost.md')),
      'dangling lists the missing entry',
   );
   assert.ok(
      report.stale.some((p) => p.startsWith('docs/domain/')),
      'stale lists the stored path no longer resolved',
   );
});

test('status flags an escaping index entry as dangling (so --strict fails)', () => {
   const dir = tmpdir('leji-status-escape-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   fs.writeFileSync(
      path.join(dir, 'docs', 'context', 'domain.md'),
      '# Domain\n\n```leji-index\n- path: ../escape.md\n```\n',
   );
   const { manifest } = loadManifest(dir);
   const report = statusReport(dir, manifest!);
   assert.ok(
      report.dangling.some((d) => /escape\.md/.test(d.detail)),
      'an escaping entry path is surfaced as a dangling item',
   );
});

/** Generate (without writing) for a fixture dir, so fixtures stay pristine. */
function writeIndexTo(dir: string, manifest: NonNullable<ReturnType<typeof loadManifest>['manifest']>) {
   const copy = tmpdir('leji-idx-copy-');
   copyTree(dir, copy);
   return writeIndex(copy, manifest);
}

// --- intent/records ---

test('records: valid-records fixture resolves kinds by block and file-selector override', () => {
   const dir = path.join(repoRoot, 'fixtures', 'valid-records');
   const { manifest } = loadManifest(dir);
   const scan = scanCategories(dir, manifest!);
   const kinds = new Map(scan.docs.map((d) => [d.relPath, d.kind]));
   assert.equal(kinds.get('docs/domain/overview.md'), 'intent');
   assert.equal(kinds.get('docs/records/2026-07-03-status.md'), 'record');
   assert.equal(kinds.get('docs/records/ledger.md'), 'record');
   // The file selector beats the record directory selector.
   assert.equal(kinds.get('docs/records/escalation-policy.md'), 'intent');
   // Decision-category documents are inherently records.
   assert.equal(kinds.get('docs/decisions/0001-adopt-leji.md'), 'record');
});

test('records: frontmatter kind overrides the block kind; an invalid kind is an error', () => {
   const dir = tmpdir('leji-kind-fm-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-records'), dir);
   fs.writeFileSync(
      path.join(dir, 'docs', 'records', 'pinned.md'),
      '---\nkind: intent\n---\n\n# Pinned\n\nA record-directory file declaring itself intent.\n',
   );
   fs.writeFileSync(
      path.join(dir, 'docs', 'domain', 'bad.md'),
      '---\nkind: sometimes\n---\n\n# Bad\n\nInvalid kind value.\n',
   );
   const { manifest } = loadManifest(dir);
   const scan = scanCategories(dir, manifest!);
   const kinds = new Map(scan.docs.map((d) => [d.relPath, d.kind]));
   assert.equal(kinds.get('docs/records/pinned.md'), 'intent');
   assert.ok(scan.findings.some((f) => f.rule === 'kind-invalid' && f.path === 'docs/domain/bad.md'));
});

test('records: route separates intent documents from record candidates', () => {
   const dir = path.join(repoRoot, 'fixtures', 'valid-records');
   const { manifest } = loadManifest(dir);
   const result = route(dir, manifest!, { paths: ['docs/records/ledger.md'], categories: ['domain'] });
   const docPaths = result.documents.map((d) => d.path);
   assert.ok(docPaths.includes('docs/domain/overview.md'));
   assert.ok(
      docPaths.includes('docs/records/escalation-policy.md'),
      'the intent-overridden file routes as required context',
   );
   assert.ok(!docPaths.some((p) => p.startsWith('docs/records/2')), 'records never route as documents');
   const byPath = new Map(result.records.map((r) => [r.path, r]));
   assert.deepEqual(byPath.get('docs/records/2026-07-03-status.md'), {
      path: 'docs/records/2026-07-03-status.md',
      category: 'domain',
      date: '2026-07-03',
      required: false,
   });
   assert.deepEqual(byPath.get('docs/records/ledger.md'), {
      path: 'docs/records/ledger.md',
      category: 'domain',
      date: null,
      required: true,
   });
   // Decision records route via `decisions`, never as generic records.
   assert.ok(!byPath.has('docs/decisions/0001-adopt-leji.md'));
});

test('records: freshness skips records; the index carries kind and record dates', () => {
   const dir = path.join(repoRoot, 'fixtures', 'valid-records');
   const { manifest } = loadManifest(dir);
   const report = freshnessReport(dir, manifest!);
   assert.equal(report.declared, 0, 'no intent doc in the fixture declares a horizon');
   const result = writeIndexTo(dir, manifest!);
   const entries = new Map(result.index!.entries.map((e) => [e.path, e]));
   assert.equal(entries.get('docs/records/2026-07-03-status.md')?.kind, 'record');
   assert.equal(entries.get('docs/records/2026-07-03-status.md')?.date, '2026-07-03');
   assert.equal(entries.get('docs/records/ledger.md')?.kind, 'record');
   assert.equal(entries.get('docs/records/ledger.md')?.date, undefined);
   assert.equal(entries.get('docs/records/escalation-policy.md')?.kind, 'intent');
});

// Two file names differing only in one character: U+E000 is EE 80 80 in UTF-8 and
// U+10000 is F0 90 80 80, so bytes put U+E000 first, while UTF-16 code units put the
// astral name first, because its lead surrogate D800 sorts below E000. Both scans are
// shared primitives whose order reaches generated output (the index and the sidebar,
// the Agents group straight off the profile scan's walk), so byte order is the
// contract and all three SDKs return the same sequence.
test('records: the layer scans return paths in byte order, never UTF-16 code-unit order', () => {
   const dir = tmpdir('leji-byteorder-');
   const pua = 'docs/decisions/2-\u{E000}.md';
   const astral = 'docs/decisions/2-\u{10000}.md';
   const puaProfile = 'docs/agents/role-\u{E000}.md';
   const astralProfile = 'docs/agents/role-\u{10000}.md';
   assert.deepEqual([pua, astral].sort(), [astral, pua], 'UTF-16 code units order the astral name first');

   fs.mkdirSync(path.join(dir, 'docs', 'decisions'), { recursive: true });
   fs.mkdirSync(path.join(dir, 'docs', 'agents'), { recursive: true });
   fs.mkdirSync(path.join(dir, 'docs', 'context'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'boot-profile.md'), '# Boot\n');
   fs.writeFileSync(
      path.join(dir, 'docs', 'context', 'decisions.md'),
      '# Decisions\n\n```leji-index\n- path: docs/decisions/\n```\n',
   );
   for (const rel of [pua, astral]) {
      fs.writeFileSync(path.join(dir, rel), '---\nid: d\ntitle: D\nstatus: accepted\ndate: 2026-09-14\n---\n\n# D\n');
   }
   for (const rel of [puaProfile, astralProfile]) {
      fs.writeFileSync(
         path.join(dir, rel),
         '---\nid: r\nname: R\nrole: r\nfreshness:\n  reviewAfter: 2020-01-01\n---\n\n# R\n',
      );
   }
   fs.writeFileSync(
      path.join(dir, 'leji.json'),
      JSON.stringify(
         {
            leji: '1.0',
            name: 'byte-order',
            rootPath: 'docs/',
            bootProfilePath: 'docs/boot-profile.md',
            categories: { decisions: { indexes: ['docs/context/decisions.md'] } },
            owners: { primary: { name: 'Test' } },
         },
         null,
         2,
      ),
   );

   const { manifest } = loadManifest(dir);
   assert.deepEqual(
      scanDecisionRecords(dir, manifest!).map((r) => r.relPath),
      [pua, astral],
      'the U+E000 record comes first, as it does in the Python and Go scans',
   );
   // scanAgentProfiles hands walkMd's order straight to the viewer's Agents group.
   assert.deepEqual(
      scanAgentProfiles(dir, manifest!).map((p) => p.relPath),
      [puaProfile, astralProfile],
      'the profile walk is byte-ordered too',
   );
   // Both profiles share one expired horizon, so the freshness report is decided
   // entirely by its path tiebreak, the same byte order Python's tuple key and Go's
   // comparator give.
   assert.deepEqual(
      freshnessReport(dir, manifest!).expired.map((i) => i.path),
      [puaProfile, astralProfile],
      'the freshness date tiebreak is byte order',
   );
});

// The status report's lists and the compaction entry's `paths` union reach canonical
// output, so they sort by the same byte order as the scans above. The siblings are
// spelled so no filesystem normalizes them (a precomposed letter such as `ü` is stored
// decomposed on HFS+, which changes its order): plain ASCII, and U+E000 against
// U+10000, the pair that tells UTF-16 code-unit order and byte order apart.
const SIBLINGS = ['\u{10000}', 'zeta', '\u{E000}', 'alpha'];
const SIBLINGS_BYTE_ORDER = ['alpha', 'zeta', '\u{E000}', '\u{10000}'];
const siblingRels = (dirRel: string): string[] => SIBLINGS_BYTE_ORDER.map((n) => `${dirRel}/${n}.md`);

test('status sorts paths in byte order, never UTF-16 code-unit order', (t) => {
   assert.deepEqual([...SIBLINGS].sort(), ['alpha', 'zeta', '\u{10000}', '\u{E000}'], 'UTF-16 code units differ');
   const dir = tmpdir('leji-status-byteorder-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   fs.mkdirSync(path.join(dir, 'docs', 'domain', 'old'));
   fs.mkdirSync(path.join(dir, 'docs', 'notes'));
   try {
      SIBLINGS.forEach((n, i) => {
         fs.writeFileSync(path.join(dir, 'docs', 'domain', 'old', `${n}.md`), `---\nid: sib-${i}\n---\n\n# ${n}\n`);
         fs.writeFileSync(path.join(dir, 'docs', 'notes', `${n}.md`), `# ${n}\n`);
      });
   } catch {
      t.skip('this filesystem refuses a U+E000 or U+10000 file name');
      return;
   }
   const { manifest } = loadManifest(dir);
   writeIndex(dir, manifest!);
   // Moving the governed siblings leaves their stored paths stale and the new ones pending.
   fs.renameSync(path.join(dir, 'docs', 'domain', 'old'), path.join(dir, 'docs', 'domain', 'new'));
   const report = statusReport(dir, manifest!);
   assert.deepEqual(report.unindexed, siblingRels('docs/notes'));
   assert.deepEqual(report.stale, siblingRels('docs/domain/old'));
   assert.deepEqual(report.pending, siblingRels('docs/domain/new'));
});

// The changelog's paths are plain strings, never files on disk, so this holds on every filesystem.
test('compaction sorts the folded paths union in byte order, never UTF-16 code-unit order', () => {
   const dir = tmpdir('leji-compact-byteorder-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   const [alpha, zeta, pua, astral] = siblingRels('docs/domain');
   fs.writeFileSync(
      path.join(dir, CHANGELOG_REL),
      JSON.stringify({
         schemaVersion: '1.0',
         entries: [
            { id: 'a1', date: '2026-01-01', type: 'added', summary: 'One.', paths: [zeta, astral] },
            { id: 'a2', date: '2026-01-02', type: 'added', summary: 'Two.', paths: [pua, alpha] },
            { id: 'a3', date: '2026-01-03', type: 'added', summary: 'Three.', paths: [zeta] },
         ],
      }),
   );
   const { manifest } = loadManifest(dir);
   assert.equal(compactChangelog(dir, manifest!, { keep: 1 }).folded, 2);
   const after = JSON.parse(fs.readFileSync(path.join(dir, CHANGELOG_REL), 'utf8'));
   const compaction = after.entries.find((e: { type: string }) => e.type === 'compaction');
   assert.deepEqual(compaction.paths, siblingRels('docs/domain'), 'the folded paths union is byte-ordered');
});

test('records: a fully displaced broad selector is reported as shadowed by status', () => {
   const dir = tmpdir('leji-shadow-');
   copyTree(path.join(repoRoot, 'fixtures', 'valid-records'), dir);
   // Shrink the record directory to only the file the intent selector steals.
   fs.rmSync(path.join(dir, 'docs', 'records', '2026-07-03-status.md'));
   fs.rmSync(path.join(dir, 'docs', 'records', 'ledger.md'));
   const { manifest } = loadManifest(dir);
   const report = statusReport(dir, manifest!);
   assert.deepEqual(report.shadowed, [{ indexFile: 'docs/context/domain.md', path: 'docs/records/' }]);
});

test('viewer: homepage, favicon, and pins accept repo-relative and root-relative forms', () => {
   const dir = copyExample();
   fs.writeFileSync(path.join(dir, 'docs', 'HOME.md'), '# Home\n');
   const { manifest } = loadManifest(dir);
   manifest!.viewer = {
      mermaid: false,
      homepage: 'docs/HOME.md', // repo-relative: normalized to HOME.md
      favicon: 'docs/HOME.md', // repo-relative: content URL must not double the root
      pins: ['domain/glossary.md'], // rootPath-relative pin (canonical form is repo-relative)
   };
   const result = generateViewer(dir, manifest!);
   assert.ok(!result.findings.some((f) => f.rule === 'viewer-path-missing'));
   const html = fs.readFileSync(path.join(dir, '.leji', 'viewer', 'index.html'), 'utf8');
   assert.ok(html.includes('"homepage":"HOME.md"'), 'repo-relative homepage normalized');
   assert.ok(html.includes('/content/HOME.md'), 'favicon URL normalized under the content mount');
   const sidebar = fs.readFileSync(path.join(dir, '.leji', 'viewer', '_sidebar.md'), 'utf8');
   assert.ok(
      sidebar.split('---')[0].includes('](/domain/glossary.md)'),
      'rootPath-relative pin resolves into the top zone',
   );
   // An unresolvable homepage is kept as authored and warned about, never silent.
   manifest!.viewer = { mermaid: false, homepage: 'docs/NOPE.md' };
   const bad = generateViewer(dir, manifest!);
   assert.ok(bad.findings.some((f) => f.rule === 'viewer-path-missing'));
});

test('ci: provider inference from the origin remote', () => {
   assert.equal(ciProviderFromRemote('git@github.com:acme/app.git'), 'github');
   assert.equal(ciProviderFromRemote('git@gitlab.com:acme/app.git'), 'gitlab');
   assert.equal(ciProviderFromRemote('https://gitlab.example.co/acme/app.git'), 'gitlab');
   assert.equal(ciProviderFromRemote('https://dev.azure.com/acme/app/_git/app'), 'azure');
   assert.equal(ciProviderFromRemote('https://bitbucket.org/acme/app.git'), null);
   assert.equal(ciProviderFromRemote(null), null);
});

test('ci --hooks: managed pre-commit hook is created, idempotent, and never clobbers', () => {
   const dir = gitSeedExample('leji-hook-');
   const first = ensureLocalHook(dir);
   assert.equal(first.action, 'created');
   const second = ensureLocalHook(dir);
   assert.equal(second.action, 'unchanged');
   const hookPath = path.join(dir, '.git', 'hooks', 'pre-commit');
   if (process.platform !== 'win32') assert.ok((fs.statSync(hookPath).mode & 0o111) !== 0, 'hook is executable');
   assert.equal(fs.readFileSync(hookPath, 'utf8'), hookGolden('hook-fallback.sh'), 'the plain `leji` on PATH');
   // A hook somebody else wrote keeps every line of its own: the gates go in as one
   // marked block after its #! line, and nothing else is rewritten.
   fs.writeFileSync(hookPath, '#!/bin/sh\necho custom hook\n');
   const third = ensureLocalHook(dir);
   assert.equal(third.action, 'updated');
   assert.equal(third.managed, 'block');
   assert.equal(fs.readFileSync(hookPath, 'utf8'), `#!/bin/sh\n${BLOCK}\necho custom hook\n`);
   assert.equal(ensureLocalHook(dir).action, 'unchanged', 'a merged hook is a fixed point');
});

test('ci --hooks: husky (.husky/_) merges a managed block into .husky/pre-commit, leaving its content', () => {
   const dir = gitSeedExample('leji-hook-husky-');
   execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: dir });
   const huskyPre = path.join(dir, '.husky', 'pre-commit');
   fs.mkdirSync(path.dirname(huskyPre), { recursive: true });
   fs.writeFileSync(huskyPre, '#!/bin/sh\nnpm test\n');
   const r = ensureLocalHook(dir);
   assert.equal(r.path, '.husky/pre-commit');
   assert.equal(r.action, 'updated');
   assert.equal(r.managed, 'block');
   const merged = fs.readFileSync(huskyPre, 'utf8');
   assert.match(merged, /npm test/, 'existing husky content untouched');
   assert.match(merged, /# >>> leji hooks \(managed\) >>>/);
   assert.match(merged, /^'leji' validate \|\| exit 1$/m);
   assert.ok(!fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit')), '.git/hooks not written');
   assert.equal(ensureLocalHook(dir).action, 'unchanged', 'rerun is idempotent');
});

test('ci --hooks: husky repo without .husky/pre-commit creates an executable shebang + block', () => {
   const dir = gitSeedExample('leji-hook-husky-new-');
   execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: dir });
   const r = ensureLocalHook(dir);
   assert.equal(r.path, '.husky/pre-commit');
   assert.equal(r.action, 'created');
   assert.equal(r.managed, 'block');
   const huskyPre = path.join(dir, '.husky', 'pre-commit');
   const body = fs.readFileSync(huskyPre, 'utf8');
   assert.ok(body.startsWith('#!/bin/sh\n'), 'shebang first');
   assert.match(body, /# <<< leji hooks \(managed\) <<</);
   if (process.platform !== 'win32') assert.ok((fs.statSync(huskyPre).mode & 0o111) !== 0, 'husky hook is executable');
   assert.ok(!fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit')));
});

test(
   'ci --hooks: direct .husky (v8) hook is executable and mode-corrected on rerun',
   { skip: process.platform === 'win32' },
   () => {
      const dir = gitSeedExample('leji-hook-v8-');
      execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: dir });
      const first = ensureLocalHook(dir);
      assert.equal(first.action, 'created');
      assert.equal(first.path, '.husky/pre-commit');
      assert.equal(first.managed, 'block');
      const huskyPre = path.join(dir, '.husky', 'pre-commit');
      assert.ok((fs.statSync(huskyPre).mode & 0o111) !== 0, 'created executable');
      assert.equal(ensureLocalHook(dir).action, 'unchanged', 'byte-current second run');
      // A byte-current but non-executable direct .husky hook is a mode-only correction.
      fs.chmodSync(huskyPre, 0o644);
      const corrected = ensureLocalHook(dir);
      assert.equal(corrected.action, 'updated', 'mode-only correction is updated');
      assert.ok((fs.statSync(huskyPre).mode & 0o111) !== 0, 're-made executable');
   },
);

test('ci --hooks: a custom core.hooksPath dir gets a managed hook file', () => {
   const dir = gitSeedExample('leji-hook-custom-');
   execFileSync('git', ['config', 'core.hooksPath', 'githooks'], { cwd: dir });
   const r = ensureLocalHook(dir);
   assert.equal(r.path, 'githooks/pre-commit');
   assert.equal(r.action, 'created');
   assert.equal(r.managed, 'file');
   const custom = path.join(dir, 'githooks', 'pre-commit');
   if (process.platform !== 'win32') assert.ok((fs.statSync(custom).mode & 0o111) !== 0, 'custom hook is executable');
   assert.match(fs.readFileSync(custom, 'utf8'), /# leji pre-commit \(managed\)/);
   assert.match(fs.readFileSync(custom, 'utf8'), /^'leji' validate \|\| exit 1$/m, 'runs the repository runner');
   assert.ok(!fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit')));
});

test('ci --hooks: a core.hooksPath outside the repo is never written, reported manual', () => {
   const dir = gitSeedExample('leji-hook-escape-');
   const outside = tmpdir('leji-hook-outside-');
   execFileSync('git', ['config', 'core.hooksPath', outside], { cwd: dir });
   const r = ensureLocalHook(dir);
   assert.equal(r.action, 'manual', 'an escaping hooks path is never written');
   assert.equal(r.managed, 'block');
   assert.equal(r.reason, 'outside-root');
   assert.equal(r.path, `${outside}/pre-commit`, 'reports the computed target');
   // What is printed is the block, to add where the hooks run, never a whole file.
   assert.ok((r.snippet ?? '').startsWith('# >>> leji hooks (managed) >>>\n'), r.snippet);
   assert.ok(!(r.snippet ?? '').includes('#!/bin/sh'), 'no #! line in the block');
   assert.match(r.snippet ?? '', /^'leji' validate \|\| exit 1$/m);
   assert.ok(!fs.existsSync(path.join(outside, 'pre-commit')), 'nothing written outside the repo');
   assert.ok(!fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit')));
});

test(
   'ci --hooks: a byte-current .git/hooks/pre-commit that lost its exec bit is mode-corrected',
   { skip: process.platform === 'win32' },
   () => {
      const dir = gitSeedExample('leji-hook-modefix-');
      assert.equal(ensureLocalHook(dir).action, 'created');
      const hookPath = path.join(dir, '.git', 'hooks', 'pre-commit');
      assert.ok((fs.statSync(hookPath).mode & 0o111) !== 0, 'created executable');
      assert.equal(ensureLocalHook(dir).action, 'unchanged', 'byte-current second run');
      fs.chmodSync(hookPath, 0o644);
      const corrected = ensureLocalHook(dir);
      assert.equal(corrected.action, 'updated', 'mode-only correction is updated');
      assert.ok((fs.statSync(hookPath).mode & 0o111) !== 0, 're-made executable');
   },
);

test('ci --hooks: a relative out-of-root core.hooksPath reports a normalized target', () => {
   const dir = gitSeedExample('leji-hook-relesc-');
   execFileSync('git', ['config', 'core.hooksPath', '../sibling-ext/.husky/_'], { cwd: dir });
   const r = ensureLocalHook(dir);
   assert.equal(r.action, 'manual');
   assert.equal(r.reason, 'outside-root');
   assert.equal(r.managed, 'block');
   const expected = path.join(path.dirname(dir), 'sibling-ext', '.husky', 'pre-commit');
   assert.equal(r.path, expected, 'the reported target is lexically normalized (no ..)');
   assert.ok(!r.path.includes('..'), 'no unnormalized .. in the reported path');
});

// --- ci --hooks: a pre-commit that already exists -------------------------------

/** A seeded repository whose committed hooks directory (`core.hooksPath githooks`)
 * already holds a pre-commit of its own, with these bytes and this mode. */
function committedHook(prefix: string, body: string | Buffer, mode = 0o755): { dir: string; hook: string } {
   const dir = gitSeedExample(prefix);
   execFileSync('git', ['config', 'core.hooksPath', 'githooks'], { cwd: dir });
   const hook = path.join(dir, 'githooks', 'pre-commit');
   fs.mkdirSync(path.dirname(hook), { recursive: true });
   fs.writeFileSync(hook, body);
   fs.chmodSync(hook, mode);
   return { dir, hook };
}

/** The permission bits: the part of a hook's mode the merge promises to keep. */
const permBits = (abs: string): number => fs.statSync(abs).mode & 0o777;
/** Modes and symlinks are POSIX facts; Windows has neither execute bits nor plain links. */
const POSIX_ONLY = process.platform === 'win32';
const HAS_SH = spawnSync('sh', ['-c', 'exit 0']).status === 0;

test("ci --hooks: a committed hooks directory's own pre-commit gets the block after its #! line", () => {
   const { dir, hook } = committedHook('leji-hook-merge-', '#!/bin/sh\necho mine\n');
   assert.equal(hookStatus(dir, ['leji']).state, 'foreign');
   const r = ensureLocalHook(dir, ['leji']);
   assert.equal(r.action, 'updated');
   assert.equal(r.managed, 'block');
   assert.equal(r.path, 'githooks/pre-commit');
   assert.equal(r.reason, undefined);
   assert.equal(fs.readFileSync(hook, 'utf8'), `#!/bin/sh\n${BLOCK}\necho mine\n`);
   const status = hookStatus(dir, ['leji']);
   assert.equal(status.state, 'current');
   assert.equal(status.managed, 'block');
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged');
});

/** The result for a hook that runs both checks from its own lines. */
const OWN_CHECKS = { path: 'githooks/pre-commit', action: 'unchanged', managed: 'none', reason: 'runs-checks' };

test('ci --hooks: each hook of fixtures/hook-detect is left alone or gets the block, as its table says', () => {
   const corpus = path.join(repoRoot, 'fixtures', 'hook-detect');
   const cases: Record<string, boolean> = JSON.parse(fs.readFileSync(path.join(corpus, 'cases.json'), 'utf8'));
   const hooks = fs.readdirSync(corpus).filter((name) => name.endsWith('.sh'));
   assert.deepEqual(Object.keys(cases).sort(), hooks.sort(), 'the table names every hook, and no other');
   const { dir, hook } = committedHook('leji-hook-detect-', '');
   for (const [name, runsChecks] of Object.entries(cases)) {
      const own = fs.readFileSync(path.join(corpus, name));
      fs.writeFileSync(hook, own);
      const status = hookStatus(dir, ['leji']);
      if (runsChecks) {
         assert.deepEqual([status.state, status.managed], ['current', 'none'], name);
         for (const turn of ['first', 'second']) {
            assert.deepEqual(ensureLocalHook(dir, ['leji']), OWN_CHECKS, `${name}: ${turn} run`);
            assert.deepEqual(fs.readFileSync(hook), own, `${name}: ${turn} run`);
         }
      } else {
         assert.deepEqual([status.state, status.managed], ['foreign', 'block'], name);
         assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated', name);
         const first = own.indexOf('\n') + 1;
         const merged = Buffer.concat([own.subarray(0, first), Buffer.from(`${BLOCK}\n`), own.subarray(first)]);
         assert.deepEqual(fs.readFileSync(hook), merged, name);
      }
   }
});

test('ci --hooks: the check lines of every generated hook are read as running the checks', () => {
   const { dir, hook } = committedHook('leji-hook-detect-golden-', '');
   const goldens = fs.readdirSync(path.join(repoRoot, 'fixtures', 'ci-goldens')).filter((n) => /^hook-.*\.sh$/.test(n));
   assert.ok(goldens.length > 0);
   for (const name of goldens) {
      // Without its marker line the hook is no longer leji's own file, so its lines are asked.
      fs.writeFileSync(hook, hookGolden(name).replace('# leji pre-commit (managed)\n', ''));
      assert.deepEqual(ensureLocalHook(dir, ['leji']), OWN_CHECKS, name);
   }
});

test('ci --hooks: loose copies of the checks beside the block leave the block managed', () => {
   const own = 'leji validate || exit 1\nleji index --check || exit 1\n';
   const { dir, hook } = committedHook('leji-hook-loose-', `#!/bin/sh\n${hookGolden('husky-pnpm.sh')}\n${own}`);
   const status = hookStatus(dir, ['leji']);
   assert.deepEqual([status.state, status.managed], ['current', 'block']);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated', 'a stale block is refreshed in place');
   assert.equal(fs.readFileSync(hook, 'utf8'), `#!/bin/sh\n${BLOCK}\n${own}`);
   const second = ensureLocalHook(dir, ['leji']);
   assert.deepEqual([second.action, second.managed, second.reason], ['unchanged', 'block', undefined]);
});

test(
   'ci --hooks: a hook linked into the .leji tree is manual, and never reads as running the checks',
   { skip: POSIX_ONLY },
   () => {
      const { dir, hook } = committedHook('leji-hook-role-', '');
      const target = path.join(dir, '.leji', 'work', 'pre-commit');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '#!/bin/sh\nleji validate\nleji index --check\n', { mode: 0o755 });
      fs.rmSync(hook);
      fs.symlinkSync('../.leji/work/pre-commit', hook);
      assert.equal(hookStatus(dir, ['leji']).state, 'foreign');
      assert.equal(ensureLocalHook(dir, ['leji']).action, 'manual');
   },
);

test('ci --hooks: a stale block is replaced where it stands, the lines around it kept', () => {
   const stale = `#!/bin/sh\necho before\n${hookGolden('husky-pnpm.sh')}echo after\n`;
   const { dir, hook } = committedHook('leji-hook-stale-', stale);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated');
   assert.equal(fs.readFileSync(hook, 'utf8'), `#!/bin/sh\necho before\n${BLOCK}echo after\n`);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged');
});

test('ci --hooks: a block at the end of a hook is replaced in place, never moved', () => {
   const { dir, hook } = committedHook('leji-hook-tail-', `#!/bin/sh\necho mine\n\n${hookGolden('husky-pnpm.sh')}`);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated');
   assert.equal(fs.readFileSync(hook, 'utf8'), `#!/bin/sh\necho mine\n\n${BLOCK}`);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged');
});

test("ci --hooks: where the block goes follows the hook's first line, byte for byte", () => {
   const { dir, hook } = committedHook('leji-hook-shapes-', '');
   const cases: [string, string, string][] = [
      ['no final newline', '#!/bin/sh\necho mine', `#!/bin/sh\n${BLOCK}\necho mine`],
      ['CRLF lines', '#!/bin/sh\r\necho mine\r\n', `#!/bin/sh\r\n${BLOCK}\necho mine\r\n`],
      ['no #! line', 'echo mine\n', `${BLOCK}\necho mine\n`],
      ['an empty hook', '', BLOCK],
      ['a #! line and nothing after it', '#!/bin/sh\n', `#!/bin/sh\n${BLOCK}`],
      ['a #! line with no line feed', '#!/bin/sh', `#!/bin/sh\n${BLOCK}`],
      ['a blank line after the #! line', '#!/bin/sh\n\necho mine\n', `#!/bin/sh\n${BLOCK}\n\necho mine\n`],
   ];
   for (const [label, before, expected] of cases) {
      fs.writeFileSync(hook, before);
      assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated', label);
      assert.equal(fs.readFileSync(hook, 'utf8'), expected, label);
      assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged', `${label}: a second run`);
   }
});

test(
   'ci --hooks: a merged hook keeps its permission bits and gains execute bits only when it has none',
   {
      skip: POSIX_ONLY,
   },
   () => {
      const { dir, hook } = committedHook('leji-hook-mode-', '');
      for (const [before, expected] of [
         [0o700, 0o700],
         [0o750, 0o750],
         [0o744, 0o744],
         [0o755, 0o755],
         [0o644, 0o755],
         [0o600, 0o700],
         [0o640, 0o750],
      ] as const) {
         fs.writeFileSync(hook, '#!/bin/sh\necho mine\n');
         fs.chmodSync(hook, before);
         assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated', before.toString(8));
         assert.equal(permBits(hook), expected, before.toString(8));
      }
      // A merged hook that lost its execute bit is a mode-only correction, reported updated.
      fs.writeFileSync(hook, `#!/bin/sh\n${BLOCK}\necho mine\n`);
      fs.chmodSync(hook, 0o644);
      assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated', 'the mode-only correction');
      assert.equal(permBits(hook), 0o755);
      assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged');
   },
);

test(
   'ci --hooks: a set-user-id hook merged keeps its permission bits, directly and through a symlink',
   {
      skip: POSIX_ONLY,
   },
   () => {
      // Only the permission bits are compared: whether the system clears set-user-id or
      // set-group-id on a write is its own rule, and differs between kernels.
      const { dir, hook } = committedHook('leji-hook-setid-', '');
      const target = path.join(dir, 'scripts', 'pre-commit.sh');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      for (const [before, expected] of [
         [0o4644, 0o755],
         [0o4700, 0o700],
      ] as const) {
         const label = before.toString(8);
         fs.rmSync(hook, { force: true });
         fs.writeFileSync(hook, '#!/bin/sh\necho mine\n');
         fs.chmodSync(hook, before);
         assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated', `${label} directly`);
         assert.equal(permBits(hook), expected, `${label} directly`);
         fs.rmSync(hook);
         fs.writeFileSync(target, '#!/bin/sh\necho mine\n');
         fs.chmodSync(target, before);
         fs.symlinkSync('../scripts/pre-commit.sh', hook);
         assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated', `${label} through a symlink`);
         assert.ok(fs.lstatSync(hook).isSymbolicLink(), 'the link stays a link');
         assert.equal(fs.readFileSync(target, 'utf8'), `#!/bin/sh\n${BLOCK}\necho mine\n`);
         assert.equal(permBits(target), expected, `${label} through a symlink`);
      }
   },
);

test('ci --hooks: a direct .husky hook that is already executable keeps its mode', { skip: POSIX_ONLY }, () => {
   const dir = gitSeedExample('leji-hook-v8-mode-');
   execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: dir });
   const huskyPre = path.join(dir, '.husky', 'pre-commit');
   fs.mkdirSync(path.dirname(huskyPre), { recursive: true });
   fs.writeFileSync(huskyPre, '#!/bin/sh\nnpm test\n');
   fs.chmodSync(huskyPre, 0o700);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated');
   assert.equal(fs.readFileSync(huskyPre, 'utf8'), `#!/bin/sh\nnpm test\n\n${BLOCK}`, 'husky keeps the append');
   assert.equal(permBits(huskyPre), 0o700);
});

test('ci --hooks: a hook byte that is not UTF-8 is kept as it was', () => {
   const own = Buffer.from('#!/bin/sh\necho caf\xe9\n', 'latin1');
   const { dir, hook } = committedHook('leji-hook-bytes-', own);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated');
   const head = Buffer.from(`#!/bin/sh\n${BLOCK}\n`);
   assert.deepEqual(fs.readFileSync(hook), Buffer.concat([head, own.subarray('#!/bin/sh\n'.length)]));
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged');
});

test("ci --hooks: the standalone hook's marker off its second line does not make the hook leji's", () => {
   const own = 'echo mine\n# leji pre-commit (managed)\necho more\n';
   const { dir, hook } = committedHook('leji-hook-marker-', `#!/bin/sh\n${own}`);
   assert.equal(hookStatus(dir, ['leji']).state, 'foreign');
   const r = ensureLocalHook(dir, ['leji']);
   assert.equal(r.action, 'updated');
   assert.equal(r.managed, 'block');
   assert.equal(fs.readFileSync(hook, 'utf8'), `#!/bin/sh\n${BLOCK}\n${own}`, 'nothing rewritten');
});

test('ci --hooks: a standalone hook checked out with CRLF is still refreshed whole', () => {
   const dir = gitSeedExample('leji-hook-crlf-');
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'created');
   const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
   fs.writeFileSync(hook, hookGolden('hook-fallback.sh').replace(/\n/g, '\r\n'));
   assert.equal(hookStatus(dir, ['leji']).state, 'current');
   const r = ensureLocalHook(dir, ['leji']);
   assert.equal(r.action, 'updated');
   assert.equal(r.managed, 'file');
   assert.equal(fs.readFileSync(hook, 'utf8'), hookGolden('hook-fallback.sh'));
});

test('ci --hooks: a stale standalone hook at 0644 is rewritten and executable in one run', { skip: POSIX_ONLY }, () => {
   const dir = gitSeedExample('leji-hook-stale-standalone-');
   const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
   fs.mkdirSync(path.dirname(hook), { recursive: true });
   fs.writeFileSync(hook, '#!/bin/sh\n# leji pre-commit (managed)\necho old gates\n');
   fs.chmodSync(hook, 0o644);
   const r = ensureLocalHook(dir, ['leji']);
   assert.equal(r.action, 'updated');
   assert.equal(r.managed, 'file');
   assert.equal(fs.readFileSync(hook, 'utf8'), hookGolden('hook-fallback.sh'));
   assert.equal(permBits(hook), 0o755);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged');
});

test(
   'ci --hooks: a symlinked hook inside the repository is merged into its target; one outside is manual',
   {
      skip: POSIX_ONLY,
   },
   () => {
      const { dir, hook } = committedHook('leji-hook-link-', '');
      fs.rmSync(hook);
      const target = path.join(dir, 'scripts', 'pre-commit.sh');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '#!/bin/sh\necho mine\n');
      fs.chmodSync(target, 0o644);
      fs.symlinkSync('../scripts/pre-commit.sh', hook);
      const r = ensureLocalHook(dir, ['leji']);
      assert.equal(r.action, 'updated');
      assert.equal(r.managed, 'block');
      assert.ok(fs.lstatSync(hook).isSymbolicLink(), 'the link stays a link');
      assert.equal(fs.readFileSync(target, 'utf8'), `#!/bin/sh\n${BLOCK}\necho mine\n`);
      assert.equal(permBits(target), 0o755, 'the target gets the execute bits');

      const outside = path.join(tmpdir('leji-hook-link-out-'), 'pre-commit');
      fs.writeFileSync(outside, '#!/bin/sh\necho theirs\n');
      fs.rmSync(hook);
      fs.symlinkSync(outside, hook);
      const out = ensureLocalHook(dir, ['leji']);
      assert.equal(out.action, 'manual');
      assert.equal(out.reason, 'outside-root');
      assert.equal(out.managed, 'block');
      assert.equal(out.snippet, BLOCK);
      assert.equal(fs.readFileSync(outside, 'utf8'), '#!/bin/sh\necho theirs\n', 'nothing written outside');
   },
);

test(
   'ci --hooks: a Python hook is left byte for byte, manual, with the block and its interpreter',
   {
      skip: POSIX_ONLY,
   },
   () => {
      const own = '#!/usr/bin/env python3\nprint("mine")\n';
      const { dir, hook } = committedHook('leji-hook-python-', own);
      const modeBefore = fs.statSync(hook).mode;
      const r = ensureLocalHook(dir, ['leji']);
      assert.equal(r.action, 'manual');
      assert.equal(r.reason, 'non-shell-hook');
      assert.equal(r.interpreter, 'python3');
      assert.equal(r.managed, 'block');
      assert.equal(r.path, 'githooks/pre-commit');
      assert.equal(r.snippet, BLOCK);
      assert.equal(fs.readFileSync(hook, 'utf8'), own);
      assert.equal(fs.statSync(hook).mode, modeBefore, 'its mode is not touched');
      // Through a symlink inside the repository, the target's first line decides.
      const script = path.join(dir, 'scripts', 'hook.py');
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, own);
      fs.rmSync(hook);
      fs.symlinkSync('../scripts/hook.py', hook);
      const linked = ensureLocalHook(dir, ['leji']);
      assert.equal(linked.action, 'manual');
      assert.equal(linked.reason, 'non-shell-hook');
      assert.equal(linked.interpreter, 'python3');
      assert.equal(fs.readFileSync(script, 'utf8'), own);
   },
);

test('ci --hooks: a Python hook carrying both markers is still never written', () => {
   const own = `#!/usr/bin/env python3\n${BLOCK}print("mine")\n`;
   const { dir, hook } = committedHook('leji-hook-python-block-', own);
   const r = ensureLocalHook(dir, ['leji']);
   assert.equal(r.action, 'manual');
   assert.equal(r.reason, 'non-shell-hook');
   assert.equal(r.interpreter, 'python3');
   assert.equal(r.snippet, BLOCK);
   assert.equal(fs.readFileSync(hook, 'utf8'), own);
});

test('ci --hooks: a binary hook is manual, its interpreter the empty string', () => {
   const own = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]);
   const { dir, hook } = committedHook('leji-hook-binary-', own);
   const r = ensureLocalHook(dir, ['leji']);
   assert.equal(r.action, 'manual');
   assert.equal(r.reason, 'non-shell-hook');
   assert.equal(r.interpreter, '');
   assert.equal(r.snippet, BLOCK);
   assert.deepEqual(fs.readFileSync(hook), own);
});

test('ci --hooks: which first lines get the block, and the interpreter each refused one reports', () => {
   // Each hook's bytes, one code unit per byte, and the interpreter reported, or null
   // where the hook is a shell script and gets the block.
   const cases: [string, string | null][] = [
      ['#!/bin/sh\n', null],
      ['#!/bin/bash\n', null],
      ['#!/usr/bin/env bash\n', null],
      ['#!/usr/bin/env -S bash -e\n', 'env -S bash -e'],
      ['#! /bin/sh\n', null],
      ['#!/bin/sh -e\n', null],
      ['#!/usr/local/bin/zsh\n', null],
      ['#!/bin/dash\n', null],
      ['#!/bin/ksh\n', null],
      ['#!/usr/bin/env python3\n', 'python3'],
      ['#!/usr/bin/env node\n', 'node'],
      ['#!/usr/bin/python3\n', 'python3'],
      ['#!/usr/bin/env -i bash\n', null],
      ['#!/usr/bin/env FOO=1 sh\n', null],
      ['#!/usr/bin/env -u FOO bash\n', 'env -u FOO bash'],
      ['#!/usr/bin/env\n', 'env'],
      ['#!/usr/bin/env -S\n', 'env -S'],
      ['#!\n', null],
      ['#!/bin/sh\r\nnpm test\r\n', null],
      ['#!/usr/bin/env python3\r\n', 'python3'],
      ['echo hi\n', null],
      ['', null],
      ['\x7fELF\x02\x01\x01\x00rest', ''],
      ['#!/bin/bash5\n', 'bash5'],
      ['#!/bin/SH\n', 'SH'],
      ['#!\t/bin/sh\n', null],
      ['#!/usr/bin/env\tbash\n', null],
      ['#!/bin/ash\n', 'ash'],
      ['#!/bin/mksh\n', 'mksh'],
      ['#!/usr/bin/env pwsh\n', 'pwsh'],
      ['#!/usr/bin/perl -w\n', 'perl'],
      ['\xef\xbb\xbf#!/bin/sh\n', null],
      ['#!/opt/b\xe9/py\xe9\n', 'py?'],
      ['#!/bin/', '/bin/'],
      ['#!/bin/sh', null],
      ['#!/usr/bin/env - sh\n', null],
      ['#!/usr/bin/env -i - bash\n', null],
      ['#!/usr/bin/env -i -i zsh\n', null],
      ['#!/usr/bin/env FOO=1 BAR=2 dash\n', null],
      ['#!/usr/bin/env -i FOO=1 ksh\n', null],
      ['#!/usr/bin/env - FOO=1 sh\n', null],
      ['#!/usr/bin/env /bin/sh\n', null],
      ['#!/usr/bin/env -i python3\n', 'python3'],
      ['#!/usr/bin/env FOO=1 -i sh\n', 'env FOO=1 -i sh'],
      ['#!/usr/bin/env - -i sh\n', 'env - -i sh'],
      ['#!/usr/bin/env =x sh\n', '=x'],
      ['#!/usr/bin/env -i\n', 'env -i'],
      ['#!/usr/bin/env FOO=1\n', 'env FOO=1'],
      ['#!/usr/bin/env -S b\xe9sh\n', 'env -S b?sh'],
      ['#!/usr/bin/env -Sbash -e\n', 'env -Sbash -e'],
   ];
   // A shell named as the argument of an `env` option is never read as the interpreter:
   // every such line is refused, reported as `env` and every word after it.
   const shells = ['sh', 'bash', 'dash', 'ksh', 'zsh'];
   const options = ['-u', '-C', '-P', '-S', '-a', '--unset', '--chdir', '--split-string', '--argv0'];
   const optionLines: string[] = [];
   for (const opt of options) for (const sh of shells) optionLines.push(`#!/usr/bin/env ${opt} ${sh} python3`);
   for (const sh of shells) {
      optionLines.push(
         `#!/usr/bin/env -S -u ${sh} python3`,
         `#!/usr/bin/env -i -u ${sh} python3`,
         `#!/usr/bin/env -iu ${sh} python3`,
         `#!/usr/bin/env -u${sh} python3`,
         `#!/usr/bin/env --unset=${sh} python3`,
         `#!/usr/bin/env - -u ${sh} python3`,
         `#!/usr/bin/env FOO=1 -u ${sh} python3`,
         `#!/usr/bin/env -v -u ${sh} python3`,
         `#!/usr/bin/env -- ${sh}`,
         `#!/usr/bin/env -0 ${sh}`,
      );
   }
   for (const line of optionLines) cases.push([`${line}\n`, `env ${line.slice('#!/usr/bin/env '.length)}`]);
   assert.equal(cases.length, 145);
   const { dir, hook } = committedHook('leji-hook-interpreter-', '');
   for (const [text, interpreter] of cases) {
      const label = JSON.stringify(text.split('\n')[0]);
      const bytes = Buffer.from(text, 'latin1');
      fs.writeFileSync(hook, bytes);
      const r = ensureLocalHook(dir, ['leji']);
      if (interpreter === null) {
         assert.equal(r.action, 'updated', label);
         assert.equal(r.managed, 'block', label);
      } else {
         assert.equal(r.action, 'manual', label);
         assert.equal(r.reason, 'non-shell-hook', label);
         assert.equal(r.interpreter, interpreter, label);
         assert.deepEqual(fs.readFileSync(hook), bytes, `${label} is left byte for byte`);
      }
   }
});

test(
   'ci --hooks: after the merge the gates run first, and a failing check of the hook still fails it',
   {
      skip: !HAS_SH,
   },
   () => {
      // The block runs the plain `leji` on PATH, so that PATH is this test's: a stub ahead
      // of everything else, logging its arguments and exiting as told. A hook's exit
      // status is the commit's verdict.
      const bin = tmpdir('leji-hook-stub-');
      const log = path.join(bin, 'calls.log');
      fs.writeFileSync(path.join(bin, 'leji'), '#!/bin/sh\necho "$*" >> "$STUB_LOG"\nexit "$STUB_EXIT"\n', {
         mode: 0o755,
      });
      const { dir, hook } = committedHook('leji-hook-commit-', '');
      const mergedHook = (own: string): void => {
         fs.writeFileSync(hook, own);
         assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated', own);
      };
      const runHook = (stubExit: number): { status: number | null; calls: string[] } => {
         fs.writeFileSync(log, '');
         const run = spawnSync('sh', [hook], {
            cwd: dir,
            encoding: 'utf8',
            env: {
               ...process.env,
               PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
               STUB_LOG: log,
               STUB_EXIT: String(stubExit),
            },
         });
         return {
            status: run.status,
            calls: fs
               .readFileSync(log, 'utf8')
               .split('\n')
               .filter((l) => l !== ''),
         };
      };
      // Both gates pass, and the hook's own failing check still fails it.
      mergedHook('#!/bin/sh\nfalse\n');
      let run = runHook(0);
      assert.notEqual(run.status, 0, 'a failing check still fails the hook');
      assert.deepEqual(run.calls, ['validate', 'index --check']);
      // A hook that ends in `exit 0` does not hide the gates behind it.
      mergedHook('#!/bin/sh\necho mine\nexit 0\n');
      run = runHook(1);
      assert.notEqual(run.status, 0, 'a failing gate fails the hook');
      assert.deepEqual(run.calls, ['validate'], 'the first failing gate stops it');
      run = runHook(0);
      assert.equal(run.status, 0);
      assert.deepEqual(run.calls, ['validate', 'index --check']);
      // `exec` hands the process over, so the gates have to have run before it.
      mergedHook("#!/bin/sh\nexec sh -c 'exit 0'\n");
      run = runHook(1);
      assert.notEqual(run.status, 0);
      assert.deepEqual(run.calls, ['validate']);
   },
);

test('ci: local-first CI variant when the repo declares @leji-org/leji', () => {
   const dir = gitSeedExample('leji-ci-local-');
   fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ devDependencies: { '@leji-org/leji': '^1.3.0' } }),
   );
   // The generated job runs `npm ci`, which needs an npm lockfile: declaring the
   // dependency is necessary but not sufficient.
   fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}');
   ensureCiWorkflow(dir, 'github');
   const wf = fs.readFileSync(path.join(dir, '.github', 'workflows', 'leji.yml'), 'utf8');
   assert.match(wf, /- run: npm ci/);
   assert.match(wf, /npx --no-install @leji-org\/leji validate/);
   assert.ok(!wf.includes('npx -y @leji-org/leji@1'), 'no floating fallback when the dep is local');
});

test('ci: a pnpm repository gets pnpm, never `npm ci`, and an unlocked one falls back', () => {
   // The generated job installs with the manager the repository actually uses: a
   // pnpm repo that declares the CLI installs from ITS lockfile and runs the local
   // binary through pnpm. `npm ci` here would fail before Leji ran.
   const dir = gitSeedExample('leji-ci-pnpm-');
   fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ devDependencies: { '@leji-org/leji': '^1.3.0' } }),
   );
   fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
   ensureCiWorkflow(dir, 'github');
   const wf = fs.readFileSync(path.join(dir, '.github', 'workflows', 'leji.yml'), 'utf8');
   assert.ok(!wf.includes('npm ci'), 'no npm ci in a pnpm repository');
   assert.match(wf, /- run: corepack enable && pnpm install --frozen-lockfile/);
   assert.match(wf, /- run: pnpm exec leji validate/);
   assert.ok(!wf.includes('npx -y @leji-org/leji@1'), 'declared + locked is never the fallback');

   // Declared with no lockfile at all: nothing to install from, so the job that
   // needs no manifest is the honest one.
   const unlocked = gitSeedExample('leji-ci-nolock-');
   fs.writeFileSync(
      path.join(unlocked, 'package.json'),
      JSON.stringify({ devDependencies: { '@leji-org/leji': '^1.3.0' } }),
   );
   ensureCiWorkflow(unlocked, 'github');
   const fallback = fs.readFileSync(path.join(unlocked, '.github', 'workflows', 'leji.yml'), 'utf8');
   assert.match(fallback, /npx -y @leji-org\/leji@1 validate/, 'falls back to the pinned npx form');
});

test('ci: npx @1 fallback when no package.json (or an unparseable one) declares the dep', () => {
   const noPkg = gitSeedExample('leji-ci-npx-');
   ensureCiWorkflow(noPkg, 'github');
   const wf = fs.readFileSync(path.join(noPkg, '.github', 'workflows', 'leji.yml'), 'utf8');
   assert.match(wf, /- run: npx -y @leji-org\/leji@1 validate/);
   assert.ok(!wf.includes('npm ci'), 'no local install without the dep');
   const badPkg = gitSeedExample('leji-ci-bad-');
   fs.writeFileSync(path.join(badPkg, 'package.json'), '{ not json');
   ensureCiWorkflow(badPkg, 'gitlab');
   const gl = fs.readFileSync(path.join(badPkg, '.gitlab-ci.yml'), 'utf8');
   assert.match(gl, /- npx -y @leji-org\/leji@1 validate/);
});

test('ci: package.json parsing: BOM is stripped and detected; an array field is ignored', () => {
   // A BOM-prefixed valid manifest still detects the declared dep (local-first).
   const bomDir = gitSeedExample('leji-ci-bom-');
   fs.writeFileSync(
      path.join(bomDir, 'package.json'),
      '\ufeff' + JSON.stringify({ dependencies: { '@leji-org/leji': '1.3.0' } }),
   );
   fs.writeFileSync(path.join(bomDir, 'package-lock.json'), '{"lockfileVersion":3}');
   ensureCiWorkflow(bomDir, 'github');
   assert.match(
      fs.readFileSync(path.join(bomDir, '.github', 'workflows', 'leji.yml'), 'utf8'),
      /npx --no-install @leji-org\/leji validate/,
      'BOM stripped, dep detected',
   );
   // `dependencies` as a JSON array is not an object, so it is treated as absent.
   const arrDir = gitSeedExample('leji-ci-arr-');
   fs.writeFileSync(path.join(arrDir, 'package.json'), JSON.stringify({ dependencies: ['@leji-org/leji'] }));
   ensureCiWorkflow(arrDir, 'gitlab');
   assert.match(
      fs.readFileSync(path.join(arrDir, '.gitlab-ci.yml'), 'utf8'),
      /- npx -y @leji-org\/leji@1 validate/,
      'array dependencies field falls back',
   );
   // A non-finite JSON constant (NaN) fails the strict parse -> fallback (matches Go).
   const nanDir = gitSeedExample('leji-ci-nan-');
   fs.writeFileSync(path.join(nanDir, 'package.json'), '{"dependencies":{"@leji-org/leji":NaN}}');
   ensureCiWorkflow(nanDir, 'github');
   assert.match(
      fs.readFileSync(path.join(nanDir, '.github', 'workflows', 'leji.yml'), 'utf8'),
      /- run: npx -y @leji-org\/leji@1 validate/,
      'NaN value falls back',
   );
});

test('mounts: the witness ref scheme is fixed-length and injective, and rejects unusable tracking refs', () => {
   assert.ok(validTrackingRef('refs/heads/main') && validTrackingRef('refs/tags/v1.2.3'));
   assert.ok(validTrackingRef('refs/heads/release/1.x'), 'a slashed branch name is ordinary');
   // Everything `git check-ref-format` rejects is a manifest error, not a refresh
   // that quietly does something else.
   const bad = [
      'main',
      'refs/remotes/origin/main',
      'refs/heads/*',
      'refs/heads/a b',
      'refs/heads/x^{}',
      'refs/heads/a..b',
      'refs/heads/a@{0}',
      'refs/heads//b',
      'refs/heads/b/',
      'refs/heads/b.',
      'refs/heads/.hidden',
      'refs/heads/a/.hidden',
      'refs/heads/b.lock',
      'refs/heads/a.lock/b',
      'refs/heads/a\\b',
      'refs/heads/a\tb',
      'refs/heads/a\u0000b',
      'refs/heads/',
   ];
   for (const ref of bad) assert.equal(validTrackingRef(ref), false, JSON.stringify(ref));
   // Both components are fixed-length hex: no per-component filesystem limit to
   // outgrow, and no case fold that collides two declarations.
   const identity = 'https://github.com/acme/product-context';
   const ref = witnessRefFor(identity, 'refs/heads/main');
   assert.match(ref, /^refs\/leji-witness\/v1\/[0-9a-f]{64}\/[0-9a-f]{64}$/);
   assert.equal(witnessRefFor(identity, `refs/heads/${'x'.repeat(2000)}`).length, ref.length, 'fixed length');
   assert.notEqual(ref, witnessRefFor(identity, 'refs/heads/Main'));
   assert.notEqual(ref, witnessRefFor('https://github.com/acme/other', 'refs/heads/main'));
});

test('mounts: status takes one clock reading per run and omits counts it did not compute', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.federation = {
      mounts: [
         { name: 'zeta', source: 'https://github.com/acme/zeta', pin: 'a'.repeat(40), owner: { name: 'Jo' } },
         {
            name: 'alpha',
            source: 'not-a-locator',
            pin: 'b'.repeat(40),
            trackingRef: 'refs/heads/main',
            owner: { name: 'Jo' },
         },
      ],
   };
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const rows = mountStatus(dir, JSON.parse(fs.readFileSync(manifestPath, 'utf8')), {
      now: () => new Date('2020-01-02T03:04:05.000Z'),
   });
   assert.deepEqual(
      rows.map((r) => r.name),
      ['alpha', 'zeta'],
      'rows sort by name, not manifest order',
   );
   assert.deepEqual(
      rows.map((r) => r.pinReport.observedAt),
      ['2020-01-02T03:04:05.000Z', '2020-01-02T03:04:05.000Z'],
      'one injectable clock reading for the whole execution',
   );
   assert.equal(rows[0].pinReport.reason, 'mount-source-unnormalizable');
   assert.equal(rows[1].pinReport.reason, 'mount-no-tracking-ref');
   // Uncomputed counts are absent keys, never nulls; the schema key order is fixed.
   for (const row of rows) {
      assert.ok(!('behind' in row.pinReport) && !('ahead' in row.pinReport));
      assert.deepEqual(Object.keys(row.pinReport), [
         'state',
         'comparedRef',
         'comparisonRepository',
         'witnessProvenance',
         'ancestryComplete',
         'reason',
         'observedAt',
      ]);
      assert.equal(row.pinReport.comparisonRepository, null);
      assert.equal(row.pinReport.witnessProvenance, null);
   }
});

test('mounts: a hydrate declaration error never echoes the declaration back into its detail', () => {
   const dir = copyExample();
   const manifestPath = path.join(dir, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   manifest.federation = {
      mounts: [
         // A source may be a local checkout path, and a path is machine-specific.
         {
            name: 'local',
            source: '/Users/someone/checkouts/product-context',
            pin: 'a'.repeat(40),
            owner: { name: 'Jo' },
         },
         {
            name: 'tracked',
            source: 'https://github.com/acme/product-context',
            pin: 'b'.repeat(40),
            trackingRef: 'main',
            owner: { name: 'Jo' },
         },
      ],
   };
   fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
   const r = hydrateMounts(dir, JSON.parse(fs.readFileSync(manifestPath, 'utf8')), {});
   assert.deepEqual(
      r.outcomes.map((o) => [o.name, o.status, o.detail]),
      [
         ['local', 'error', 'source is not a normalizable locator'],
         ['tracked', 'error', 'trackingRef is not a fully qualified branch or tag'],
      ],
   );
   assert.ok(!JSON.stringify(r.outcomes).includes('/Users/'), 'no filesystem path reaches canonical output');
});

// --- viewer route keys are separator-agnostic ---
// The server matches routes against a forward-slashed prefix. Deriving the key
// with the platform's `path.normalize` produced backslashes on Windows, so every
// `/content/*` request missed its branch and fell through to the chrome mount as
// a 404. These pin the contract on any platform: the key is always forward-slashed,
// and traversal collapses whichever separator the request used.
test('urlPathToRel yields forward-slashed route keys and collapses traversal', () => {
   assert.equal(urlPathToRel('/content/boot-profile.md'), 'content/boot-profile.md');
   assert.equal(urlPathToRel('/content/agents/core.md'), 'content/agents/core.md');
   assert.equal(urlPathToRel('/content/_sidebar.md'), 'content/_sidebar.md');
   assert.equal(urlPathToRel('/'), '');
   assert.equal(urlPathToRel('/assets/app.js'), 'assets/app.js');
   // One request path, one route key, whichever separator it used. Containment is
   // enforced separately in serveFrom and does not depend on this.
   assert.equal(urlPathToRel('/content/..\\..\\etc\\passwd'), 'etc/passwd');
   assert.equal(urlPathToRel('/content/../../etc/passwd'), 'etc/passwd');
   assert.equal(urlPathToRel('/content\\agents\\core.md'), 'content/agents/core.md');
   // One key per request, so trailing and repeated separators cannot produce a
   // second spelling. All three SDKs are pinned to this same table.
   assert.equal(urlPathToRel(''), '');
   assert.equal(urlPathToRel('.'), '');
   assert.equal(urlPathToRel('/content'), 'content');
   assert.equal(urlPathToRel('/content/'), 'content');
   assert.equal(urlPathToRel('//content//core.md'), 'content/core.md');
   assert.equal(urlPathToRel('../../x'), 'x');
   // Every key a route test compares against is forward-slashed.
   for (const u of ['/content/a.md', '/content\\a.md', '/content/sub\\a.md']) {
      assert.ok(!urlPathToRel(u).includes('\\'), `no backslash survives in ${u}`);
      assert.ok(urlPathToRel(u).startsWith('content/'), `content prefix matches for ${u}`);
   }
});

// --- adoption records the docs root as it is named on disk ---
// Detection tested `isDir(root/'docs')`, which succeeds on a case-insensitive
// filesystem when the directory is `Docs`, and then recorded the candidate string
// rather than the entry, so the manifest carried a path that does not match disk.
// On a case-sensitive filesystem the same test missed and adoption scaffolded a
// second directory beside the existing one.
test('adopt detects an existing docs root by its real name, whatever its case', () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-case-'));
   try {
      fs.mkdirSync(path.join(dir, 'Docs'));
      fs.writeFileSync(path.join(dir, 'Docs', 'note.md'), '# note\n');
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['add', '-A'], { cwd: dir });
      execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir });
      const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
      const out = execFileSync(process.execPath, [cli, 'adopt', '--dry-run', '--yes'], {
         cwd: dir,
         encoding: 'utf8',
      });
      assert.ok(out.includes('Docs/'), 'the write plan uses the real directory name');
      assert.ok(!/(^|[^A-Za-z])docs\//.test(out), 'no lowercase docs/ path is planned');
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

// A case-sensitive filesystem can carry both spellings; the exact match wins so
// detection does not depend on directory-entry order.
test('adopt prefers an exact docs-root match over a case-insensitive one', (t) => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-case2-'));
   try {
      fs.mkdirSync(path.join(dir, 'Docs'));
      try {
         fs.mkdirSync(path.join(dir, 'docs'));
      } catch {
         t.skip('case-insensitive filesystem: both spellings cannot exist at once');
         return;
      }
      fs.writeFileSync(path.join(dir, 'docs', 'note.md'), '# note\n');
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['add', '-A'], { cwd: dir });
      execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir });
      const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
      const out = execFileSync(process.execPath, [cli, 'adopt', '--dry-run', '--yes'], { cwd: dir, encoding: 'utf8' });
      assert.ok(/(^|[^A-Za-z])docs\//m.test(out), 'the exact-case candidate wins when both exist');
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

// The helper test above guards the helper; this guards that the server routes
// through it, which is the defect a unit test on a pure function cannot see.
test('serveViewer routes a backslash-separated request to the content mount', async () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-route-'));
   try {
      fs.mkdirSync(path.join(dir, 'docs'));
      fs.writeFileSync(path.join(dir, 'docs', 'note.md'), '# note\n');
      const { serveViewer } = await import('../dist/index.js');
      const server = await serveViewer(dir, 0, 'docs/');
      const port = (server.address() as { port: number }).port;
      const get = (p: string): Promise<{ status: number; body: string }> =>
         new Promise((res, rej) => {
            const req = http.get({ host: '127.0.0.1', port, path: p }, (r: any) => {
               let b = '';
               r.on('data', (c: Buffer) => (b += c));
               r.on('end', () => res({ status: r.statusCode ?? 0, body: b }));
            });
            req.on('error', rej);
         });
      try {
         const fwd = await get('/content/note.md');
         assert.equal(fwd.status, 200, 'forward-slashed content path is served');
         assert.match(fwd.body, /# note/);
         // Percent-encoded backslash: the same document, through the same mount.
         const back = await get('/content%5Cnote.md');
         assert.equal(back.status, 200, 'backslash-separated content path reaches the same mount');
         assert.match(back.body, /# note/);
         // Containment still refuses an escape, whichever separator is used.
         assert.equal((await get('/content/..%5C..%5Cetc%5Cpasswd')).status, 404);
         // A "//"-leading target is a path, not a protocol-relative URL: parsing it
         // against a base would move "content" into the host and lose the segment.
         const dbl = await get('//content//note.md');
         assert.equal(dbl.status, 200, 'repeated separators reach the same mount');
         assert.match(dbl.body, /# note/);
      } finally {
         server.close();
      }
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});

// Directory-entry order is unspecified, so the choice must be a function of the
// set and not of the order it arrives in. Injected rather than read from a
// filesystem: two readdir calls return the same order, so a filesystem-backed
// test would pass with the ordering rule reverted.
test('pickDocsRoot chooses the same root whatever order the names arrive in', () => {
   assert.equal(pickDocsRoot(['Docs', 'DOCS']), 'DOCS/');
   assert.equal(pickDocsRoot(['DOCS', 'Docs']), 'DOCS/');
   assert.equal(pickDocsRoot(['Docs', 'docs', 'DOCS']), 'docs/', 'exact spelling wins over any variant');
   assert.equal(pickDocsRoot(['docs', 'Docs']), 'docs/');
   // Candidate precedence is unchanged: docs before doc before documentation.
   assert.equal(pickDocsRoot(['documentation', 'doc', 'docs']), 'docs/');
   assert.equal(pickDocsRoot(['documentation', 'DOC']), 'DOC/');
   assert.equal(pickDocsRoot([]), null);
   assert.equal(pickDocsRoot(['src', 'lib']), null);
   // Unicode folding would match this onto 'docs'; plain lowercasing must not.
   assert.equal(pickDocsRoot(['docſ']), null);
});

// A documentation root may be a directory symlink; detection follows it, as it
// did before entry types were read directly.
test('adopt detects a symlinked docs root', (t) => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-symlink-'));
   try {
      fs.mkdirSync(path.join(dir, 'shared'));
      fs.writeFileSync(path.join(dir, 'shared', 'note.md'), '# note\n');
      fs.mkdirSync(path.join(dir, 'repo'));
      try {
         fs.symlinkSync(path.join(dir, 'shared'), path.join(dir, 'repo', 'documentation'), 'dir');
      } catch {
         t.skip('symlinks unavailable on this platform');
         return;
      }
      const repo = path.join(dir, 'repo');
      execFileSync('git', ['init', '-q'], { cwd: repo });
      execFileSync('git', ['add', '-A'], { cwd: repo });
      execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo });
      const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
      const out = execFileSync(process.execPath, [cli, 'adopt', '--dry-run', '--yes'], { cwd: repo, encoding: 'utf8' });
      // A non-default spelling on purpose: with `docs` the fallback is also `docs/`,
      // so the assertion could not tell detection from the default.
      assert.ok(/documentation\//.test(out), 'the symlinked root is detected');
      assert.ok(!/(^|[^A-Za-z])docs\//m.test(out), 'no second tree is scaffolded at the default path');
   } finally {
      fs.rmSync(dir, { recursive: true, force: true });
   }
});
