import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { freshnessReport, loadManifest, route, run, validateLayer, writeIndex } from '../dist/index.js';
import { parseFrontmatter } from '../dist/lib/frontmatter.js';
import { REVIEW_AFTER_PATTERN, profileFileMatcher, readReviewAfter } from '../dist/lib/horizon.js';
import { scanCategories } from '../dist/lib/layer.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const MESSAGE =
   'freshness.reviewAfter is not a date written YYYY-MM-DD (month 01-12, day 01-31), so the document has no review horizon; write the date that way or remove freshness.reviewAfter';

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   return dir;
}

function write(dir: string, rel: string, text: string): void {
   const abs = path.join(dir, rel);
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, text);
}

/** A `freshness.reviewAfter` line as authored: an empty value writes the key alone. */
const reviewAfter = (value: string): string => `freshness:\n  reviewAfter:${value === '' ? '' : ` ${value}`}\n`;
const doc = (title: string, frontmatter: string): string => `---\ntitle: ${title}\n${frontmatter}---\n\n# ${title}\n`;
const record = (title: string, value: string): string =>
   `---\ndate: 2026-07-01\n${reviewAfter(value)}---\n\n# ${title}\n`;
const profile = (id: string, value: string): string =>
   `---\nid: ${id}\nname: ${id}\nrole: ${id}\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - never\n${reviewAfter(value)}---\n\n# ${id}\n`;

/** A core context layer: a boot profile, one decision record, and a domain index over
 * `docs/domain/` followed by any further `leji-index` blocks. */
function baseLayer(
   prefix: string,
   opts: { blocks?: string[]; agents?: Record<string, string>; machine?: Record<string, string> } = {},
): string {
   const dir = tempDir(prefix);
   const manifest: Record<string, unknown> = {
      leji: '1.0',
      name: 'fixture',
      rootPath: 'docs/',
      bootProfilePath: 'docs/boot-profile.md',
      categories: {
         domain: { indexes: ['docs/context/domain.md'] },
         decisions: { indexes: ['docs/context/decisions.md'] },
      },
      owners: { primary: { name: 'Fixture Owner' } },
   };
   if (opts.agents) manifest.agents = opts.agents;
   if (opts.machine) manifest.machine = opts.machine;
   write(dir, 'leji.json', `${JSON.stringify(manifest, null, 2)}\n`);
   write(
      dir,
      'docs/boot-profile.md',
      '# Boot Profile\n\n## Identity\n\nA fixture context layer.\n\n## Loading\n\nRead `docs/domain/` before any task.\n\n## Posture\n\n- Stop and ask before destructive changes.\n\n## Maintenance\n\nDecisions are recorded in `docs/decisions/`.\n',
   );
   write(dir, 'docs/context/decisions.md', '# Decisions context\n\n```leji-index\n- path: docs/decisions/\n```\n');
   write(
      dir,
      'docs/decisions/0001-adopt-leji.md',
      '---\nid: adopt-leji\ntitle: Adopt the Leji context layer\nstatus: accepted\ndate: 2026-06-12\n---\n\n# Adopt the Leji context layer\n\n## Context\n\nc\n\n## Decision\n\nd\n\n## Consequences\n\ne\n',
   );
   const blocks = ['```leji-index\n- path: docs/domain/\n```', ...(opts.blocks ?? [])];
   write(dir, 'docs/context/domain.md', `# Domain context\n\n${blocks.join('\n\n')}\n`);
   return dir;
}

/** One `reviewAfter` value as authored on an intent document in the domain category,
 * and the horizon the rule gives it: the twelve values first, then the rest. */
const CASES: { file: string; value: string; horizon: string | null }[] = [
   { file: 'year.md', value: '"2020"', horizon: null },
   { file: 'year-month.md', value: '2026-06', horizon: null },
   { file: 'year-month-ahead.md', value: '2027-06', horizon: null },
   { file: 'unpadded.md', value: '"2020-1-5"', horizon: null },
   { file: 'month-13.md', value: '"2020-13-45"', horizon: null },
   { file: 'february-30.md', value: '"2026-02-30"', horizon: '2026-02-30' },
   { file: 'date-time.md', value: '"2020-01-01T00:00:00Z"', horizon: null },
   { file: 'empty.md', value: '""', horizon: null },
   { file: 'text.md', value: '"x"', horizon: null },
   { file: 'number.md', value: '2020', horizon: null },
   { file: 'past.md', value: '2020-01-01', horizon: '2020-01-01' },
   { file: 'future.md', value: '2999-01-01', horizon: '2999-01-01' },
   { file: 'no-value.md', value: '', horizon: null },
   { file: 'boolean.md', value: 'true', horizon: null },
   { file: 'list.md', value: '[2020-01-01]', horizon: null },
   { file: 'mapping.md', value: '{ date: 2020-01-01 }', horizon: null },
   { file: 'final-newline.md', value: '"2020-01-01\\n"', horizon: null },
   { file: 'non-ascii-year.md', value: '"\u{662}\u{660}\u{662}\u{660}-01-01"', horizon: null },
];

/** Documents that declare no `reviewAfter`: no horizon, and nothing to report. */
const UNDECLARED: { file: string; text: string }[] = [
   { file: 'no-freshness.md', text: '# No freshness\n' },
   { file: 'empty-freshness.md', text: doc('Empty freshness', 'freshness: {}\n') },
   { file: 'freshness-string.md', text: doc('Freshness string', 'freshness: "2020-01-01"\n') },
];

const domainPath = (file: string): string => `docs/domain/${file}`;
const INVALID = CASES.filter((c) => c.horizon === null).map((c) => domainPath(c.file));

/** The twelve values and the rest on intent documents, two records, two profiles under
 * the profiles directory, and one domain document bound in the `agents` map. */
function horizonLayer(): string {
   const dir = baseLayer('leji-horizon-', {
      blocks: ['```leji-index record\n- path: docs/records/\n```'],
      agents: { 'bound-profile': 'docs/domain/bound-profile.md' },
   });
   for (const c of CASES) write(dir, domainPath(c.file), doc(c.file, reviewAfter(c.value)));
   for (const u of UNDECLARED) write(dir, domainPath(u.file), u.text);
   write(dir, 'docs/records/year-record.md', record('Year record', '"2020"'));
   write(dir, 'docs/records/dated-record.md', record('Dated record', '2020-01-01'));
   write(dir, 'docs/agents/month-13-profile.md', profile('month-13-profile', '"2020-13-45"'));
   write(dir, 'docs/agents/year-profile.md', profile('year-profile', '"2020"'));
   write(dir, 'docs/domain/bound-profile.md', profile('bound-profile', '"2020"'));
   return dir;
}

function manifestOf(dir: string) {
   const { manifest } = loadManifest(dir);
   assert.ok(manifest, 'the context layer has a manifest');
   return manifest;
}

const at = (findings: { rule: string; path?: string }[], rule: string): string[] =>
   findings
      .filter((f) => f.rule === rule)
      .map((f) => f.path ?? '')
      .sort();

/** In-process CLI run, for the text and JSON the library alone does not print. */
async function runCli(args: string[]): Promise<{ code: number; stdout: string }> {
   const out: string[] = [];
   const origLog = console.log;
   console.log = (...a: unknown[]) => {
      out.push(a.join(' '));
   };
   try {
      const code = await run(args);
      return { code, stdout: out.join('\n') };
   } finally {
      console.log = origLog;
   }
}

test('the horizon pattern is the published schemas pattern, byte for byte', () => {
   const read = (name: string) => JSON.parse(fs.readFileSync(path.join(repoRoot, 'schemas', name), 'utf8'));
   const profileSchema = read('agent-profile.schema.json');
   const indexSchema = read('context-index.schema.json');
   assert.equal(REVIEW_AFTER_PATTERN, profileSchema.properties.freshness.properties.reviewAfter.pattern);
   assert.equal(
      REVIEW_AFTER_PATTERN,
      indexSchema.properties.entries.items.properties.freshness.properties.reviewAfter.pattern,
   );
});

test('the frontmatter parser gives a mapping as an object, an empty value as null, and an unquoted year as a number', () => {
   const value = (v: string) => {
      const data = parseFrontmatter(doc('t', reviewAfter(v))).data as Record<string, unknown>;
      assert.equal(Object.getPrototypeOf(data.freshness), Object.prototype);
      return (data.freshness as Record<string, unknown>).reviewAfter;
   };
   assert.equal(value('2020-01-01'), '2020-01-01');
   assert.equal(value('2026-06'), '2026-06');
   assert.equal(value('2020'), 2020);
   assert.equal(value(''), null);
   assert.equal(value('"2020-01-01\\n"'), '2020-01-01\n');
});

test('a review horizon is a string the pattern accepts whole, in ASCII digits; any other declared value is none', () => {
   for (const c of CASES) {
      const fm = parseFrontmatter(doc(c.file, reviewAfter(c.value))).data;
      assert.deepEqual(readReviewAfter(fm), { declared: true, horizon: c.horizon }, c.file);
   }
   for (const u of UNDECLARED) {
      assert.deepEqual(readReviewAfter(parseFrontmatter(u.text).data), { declared: false, horizon: null }, u.file);
   }
   assert.deepEqual(readReviewAfter(null), { declared: false, horizon: null });
   assert.deepEqual(readReviewAfter({ freshness: ['2020-01-01'] }), { declared: false, horizon: null });
   // The two ways a reading of the pattern goes wrong: `$` before a final newline, and
   // `\d` taking a digit outside ASCII.
   assert.deepEqual(readReviewAfter({ freshness: { reviewAfter: '2020-01-01\n' } }), {
      declared: true,
      horizon: null,
   });
   assert.deepEqual(readReviewAfter({ freshness: { reviewAfter: '\u{662}\u{660}\u{662}\u{660}-01-01' } }), {
      declared: true,
      horizon: null,
   });
});

test('route reads a horizon by the rule: any other value is null and never expired', () => {
   const dir = horizonLayer();
   const manifest = manifestOf(dir);
   const documents = new Map(
      route(dir, manifest, { categories: ['domain'], asOf: '2026-06-27' }).documents.map((d) => [d.path, d]),
   );
   for (const c of CASES) {
      const d = documents.get(domainPath(c.file));
      assert.ok(d, c.file);
      assert.equal(d.reviewAfter, c.horizon, c.file);
      assert.equal(d.expired, c.horizon !== null && c.horizon < '2026-06-27', c.file);
   }
   for (const u of [...UNDECLARED.map((x) => domainPath(x.file)), 'docs/domain/bound-profile.md']) {
      assert.deepEqual(
         { reviewAfter: documents.get(u)?.reviewAfter, expired: documents.get(u)?.expired },
         { reviewAfter: null, expired: false },
         u,
      );
   }
   // A horizon on the as-of date has not passed; one a day before it has.
   const expiredAsOf = (asOf: string) =>
      route(dir, manifest, { categories: ['domain'], asOf }).documents.find((d) => d.path === 'docs/domain/past.md')
         ?.expired;
   assert.equal(expiredAsOf('2020-01-01'), false);
   assert.equal(expiredAsOf('2020-01-02'), true);
});

test('route through the CLI: null in the JSON and no suffix in the text line for a value that is not a horizon', async () => {
   const dir = horizonLayer();
   const args = ['route', '--categories', 'domain', '--as-of', '2026-06-27', '--root', dir];
   const json = await runCli([...args, '--json']);
   assert.equal(json.code, 0);
   const year = JSON.parse(json.stdout).documents.find((d: { path: string }) => d.path === 'docs/domain/year.md');
   assert.deepEqual(year, { path: 'docs/domain/year.md', category: 'domain', reviewAfter: null, expired: false });
   const text = await runCli(args);
   assert.equal(text.code, 0);
   const lines = text.stdout.split('\n');
   assert.ok(lines.includes('   docs/domain/empty.md [domain]'), text.stdout);
   assert.ok(lines.includes('   docs/domain/final-newline.md [domain]'), text.stdout);
   assert.ok(lines.includes('   docs/domain/past.md [domain] (review after 2020-01-01, EXPIRED)'), text.stdout);
   assert.ok(lines.includes('   docs/domain/future.md [domain] (review after 2999-01-01)'), text.stdout);
});

test('freshness counts horizons only, on documents and on profiles', () => {
   const dir = horizonLayer();
   const report = freshnessReport(dir, manifestOf(dir));
   assert.equal(report.declared, 3);
   assert.deepEqual(report.expired, [
      { path: 'docs/domain/past.md', reviewAfter: '2020-01-01' },
      { path: 'docs/domain/february-30.md', reviewAfter: '2026-02-30' },
   ]);
   assert.deepEqual(report.upcoming, []);
});

test('the index carries a horizon only, and the index it writes has no finding about one', () => {
   const dir = horizonLayer();
   const manifest = manifestOf(dir);
   const written = writeIndex(dir, manifest);
   assert.deepEqual(
      written.findings.filter((f) => f.severity === 'error'),
      [],
   );
   const index = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'context-index.json'), 'utf8'));
   const freshness = new Map<string, unknown>(
      index.entries.map((e: { path: string; freshness?: unknown }) => [e.path, e.freshness]),
   );
   for (const c of CASES) {
      assert.deepEqual(
         freshness.get(domainPath(c.file)),
         c.horizon === null ? undefined : { reviewAfter: c.horizon },
         c.file,
      );
   }
   assert.equal(freshness.get('docs/records/year-record.md'), undefined);
   assert.deepEqual(freshness.get('docs/records/dated-record.md'), { reviewAfter: '2020-01-01' });
   const findings = validateLayer(dir).findings;
   assert.deepEqual(at(findings, 'artifact-schema'), []);
   assert.deepEqual(
      findings.filter((f) => f.path === 'docs/context-index.json'),
      [],
   );
   // The document keeps its finding after the index is written.
   assert.deepEqual(at(findings, 'freshness-invalid'), [...INVALID].sort());
});

test('validate reports, at the document, each intent document whose declared value is not a horizon', () => {
   const dir = horizonLayer();
   const findings = validateLayer(dir).findings.filter((f) => f.rule === 'freshness-invalid');
   assert.deepEqual(findings.map((f) => f.path).sort(), [...INVALID].sort());
   for (const f of findings) {
      assert.equal(f.severity, 'error');
      assert.equal(f.message, MESSAGE);
   }
});

test('a record keeps its own finding alone, and a profile keeps the profile check alone', () => {
   const dir = horizonLayer();
   const findings = validateLayer(dir).findings;
   const invalid = at(findings, 'freshness-invalid');
   for (const rel of ['docs/records/year-record.md', 'docs/records/dated-record.md']) {
      assert.ok(at(findings, 'freshness-on-record').includes(rel), rel);
      assert.ok(!invalid.includes(rel), rel);
   }
   for (const rel of [
      'docs/agents/year-profile.md',
      'docs/agents/month-13-profile.md',
      'docs/domain/bound-profile.md',
   ]) {
      assert.ok(at(findings, 'profile-frontmatter').includes(rel), rel);
      assert.ok(!invalid.includes(rel), rel);
   }
});

test('the profile-set test compares file identities by their bigint values', () => {
   const dir = horizonLayer();
   const manifest = manifestOf(dir);
   const require = createRequire(import.meta.url);
   const cjsFs = require('node:fs') as typeof fs;
   const original = cjsFs.statSync;
   // Only the calls the horizon module makes: the profile scan it reads through stats
   // the same files for reasons of its own.
   const query = path.join(dir, 'docs/domain/year.md');
   const memberOptions: unknown[] = [];
   const queryOptions: unknown[] = [];
   cjsFs.statSync = ((...args: Parameters<typeof fs.statSync>) => {
      // The nearest frame above this function outside the module every file system call
      // goes through: the horizon module's own call, not one of a module it calls.
      const frames = new Error().stack?.split('\n').slice(2) ?? [];
      const caller = frames.find((frame) => !frame.includes('/dist/lib/diskfs.js')) ?? '';
      if (caller.includes('/dist/lib/horizon.js')) {
         (String(args[0]) === query ? queryOptions : memberOptions).push(args[1]);
      }
      return original(...args);
   }) as typeof fs.statSync;
   syncBuiltinESMExports();
   let matcher: (relPath: string) => boolean;
   let answer: boolean;
   try {
      matcher = profileFileMatcher(dir, manifest);
      answer = matcher('docs/domain/year.md');
   } finally {
      cjsFs.statSync = original;
      syncBuiltinESMExports();
   }
   assert.equal(answer, false);
   // A file number above 2^53 loses its low bits as a number, and two files would
   // then compare as one: the members' identities and the query's are all read whole.
   assert.ok(memberOptions.length > 0, 'the members were read');
   assert.ok(queryOptions.length > 0, 'the query was read');
   for (const o of [...memberOptions, ...queryOptions]) {
      assert.equal((o as { bigint?: boolean } | undefined)?.bigint, true);
   }
   assert.equal(matcher('docs/domain/bound-profile.md'), true);
   assert.equal(matcher('docs/domain/./bound-profile.md'), true);
});

// ---- One profile file reaching the category scan under another spelling.

// Escapes, so no editor or tool can normalize the two spellings into one string.
const NFC = 'p-caf\u{e9}.md';
const NFD = 'p-cafe\u{301}.md';

interface Capabilities {
   caseFolds: boolean;
   caseKeeps: boolean;
   nfdOpensNfc: boolean;
   symlinks: boolean;
   hardLinks: boolean;
}

let capabilitiesMemo: Capabilities | undefined;
/** What this machine's file system does with a spelling, measured on files the test writes. */
function capabilities(): Capabilities {
   if (capabilitiesMemo) return capabilitiesMemo;
   // Two spellings of one name: they differ as strings, and composing one gives the other.
   assert.notEqual(NFC, NFD);
   assert.equal(NFD.normalize('NFC'), NFC);
   const dir = tempDir('leji-horizon-fs-');
   const sameFile = (a: string, b: string): boolean => {
      const x = fs.statSync(path.join(dir, a), { bigint: true, throwIfNoEntry: false });
      const y = fs.statSync(path.join(dir, b), { bigint: true, throwIfNoEntry: false });
      return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
   };
   fs.writeFileSync(path.join(dir, 'case.md'), 'a');
   const caseFolds = sameFile('case.md', 'CASE.md');
   let caseKeeps = false;
   if (!caseFolds) {
      try {
         fs.writeFileSync(path.join(dir, 'CASE.md'), 'b', { flag: 'wx' });
         caseKeeps = !sameFile('case.md', 'CASE.md');
      } catch {
         caseKeeps = false;
      }
   }
   fs.writeFileSync(path.join(dir, NFC), 'a');
   const nfdOpensNfc = sameFile(NFC, NFD);
   let symlinks = false;
   try {
      fs.symlinkSync('case.md', path.join(dir, 'link.md'));
      symlinks = true;
   } catch {
      symlinks = false;
   }
   let hardLinks = false;
   try {
      fs.linkSync(path.join(dir, 'case.md'), path.join(dir, 'hard.md'));
      hardLinks = true;
   } catch {
      hardLinks = false;
   }
   capabilitiesMemo = { caseFolds, caseKeeps, nfdOpensNfc, symlinks, hardLinks };
   return capabilitiesMemo;
}

const SKIP: Record<keyof Capabilities, string> = {
   caseFolds: 'this file system does not open a letter-case variant of a name as the same file',
   caseKeeps: 'this file system opens a letter-case variant of a name as the same file',
   nfdOpensNfc: 'this file system does not open a decomposed spelling of a composed name as the same file',
   symlinks: 'the test cannot make a symbolic link here',
   hardLinks: 'the test cannot make a hard link here',
};

interface Layer {
   dir: string;
   findings: { rule: string; path?: string }[];
   scanned: Set<string>;
   matcher: (relPath: string) => boolean;
}

function measured(dir: string): Layer {
   const manifest = manifestOf(dir);
   return {
      dir,
      findings: validateLayer(dir).findings,
      scanned: new Set(
         scanCategories(dir, manifest)
            .docs.filter((d) => d.kind === 'intent')
            .map((d) => d.relPath),
      ),
      matcher: profileFileMatcher(dir, manifest),
   };
}

let spellingMemo: Layer | undefined;
/** One profile with `reviewAfter: "2020"` per spelling the file system here allows, each
 * also a category document under another spelling; and intent documents that are not
 * profiles, named by a second entry or through a link. */
function spellingLayer(): Layer {
   if (spellingMemo) return spellingMemo;
   const can = capabilities();
   const agents: Record<string, string> = {
      'r-dot': 'docs/domain/./p-dot.md',
      'r-slash': 'docs/domain//p-slash.md',
      'r-fe': 'docs/extra/p-fe.md',
      'r-lead': 'docs/extra/p-lead.md',
   };
   const entries = ['docs/extra/./p-fe.md', './docs/extra/p-lead.md', 'docs/./agents/p-in.md', 'docs/domain/./dup.md'];
   if (can.caseFolds) {
      agents['r-case'] = 'docs/domain/P-Case.md';
      entries.push('docs/Agents/p-in-case.md');
   }
   if (can.caseKeeps) agents['r-case-two'] = 'docs/domain/P-Case2.md';
   if (can.nfdOpensNfc) agents['r-nfd'] = `docs/domain/${NFD}`;
   if (can.symlinks) {
      agents['r-link'] = 'docs/shelf/p-link.md';
      agents['r-rtarget'] = 'docs/shelf/p-rtarget.md';
      entries.push('docs/links/p-rlink.md', 'docs/links/n-link.md');
   }
   if (can.hardLinks) agents['r-hard'] = 'docs/shelf/p-hard-src.md';
   const dir = baseLayer('leji-horizon-spell-', {
      agents,
      blocks: [`\`\`\`leji-index\n${entries.map((e) => `- path: ${e}`).join('\n')}\n\`\`\``],
   });
   const year = '"2020"';
   write(dir, 'docs/domain/p-dot.md', profile('p-dot', year));
   write(dir, 'docs/domain/p-slash.md', profile('p-slash', year));
   write(dir, 'docs/extra/p-fe.md', profile('p-fe', year));
   write(dir, 'docs/extra/p-lead.md', profile('p-lead', year));
   write(dir, 'docs/agents/p-in.md', profile('p-in', year));
   write(dir, 'docs/domain/dup.md', doc('dup', reviewAfter(year)));
   if (can.caseFolds) {
      write(dir, 'docs/domain/p-case.md', profile('p-case', year));
      write(dir, 'docs/agents/p-in-case.md', profile('p-in-case', year));
   }
   if (can.caseKeeps) {
      write(dir, 'docs/domain/p-case2.md', doc('p-case2', reviewAfter(year)));
      write(dir, 'docs/domain/P-Case2.md', profile('p-case-two', year));
   }
   if (can.nfdOpensNfc) write(dir, `docs/domain/${NFC}`, profile('p-cafe', year));
   if (can.symlinks) {
      write(dir, 'docs/domain/p-linked.md', profile('p-linked', year));
      fs.mkdirSync(path.join(dir, 'docs/shelf'), { recursive: true });
      fs.symlinkSync('../domain/p-linked.md', path.join(dir, 'docs/shelf/p-link.md'));
      write(dir, 'docs/shelf/p-rtarget.md', profile('p-rtarget', year));
      fs.mkdirSync(path.join(dir, 'docs/links'), { recursive: true });
      fs.symlinkSync('../shelf/p-rtarget.md', path.join(dir, 'docs/links/p-rlink.md'));
      write(dir, 'docs/outside/n-target.md', doc('n-target', reviewAfter(year)));
      fs.symlinkSync('../outside/n-target.md', path.join(dir, 'docs/links/n-link.md'));
   }
   if (can.hardLinks) {
      write(dir, 'docs/shelf/p-hard-src.md', profile('p-hard', year));
      fs.linkSync(path.join(dir, 'docs/shelf/p-hard-src.md'), path.join(dir, 'docs/domain/p-hard.md'));
   }
   spellingMemo = measured(dir);
   return spellingMemo;
}

let profilesDirMemo: Layer | undefined;
/** The profiles directory declared with an inner `./`, and a category entry over it. */
function profilesDirLayer(): Layer {
   if (profilesDirMemo) return profilesDirMemo;
   const dir = baseLayer('leji-horizon-profdir-', {
      machine: { agentProfilesPath: 'docs/./agents/' },
      blocks: ['```leji-index\n- path: docs/agents/\n```'],
   });
   write(dir, 'docs/domain/overview.md', '# Overview\n');
   write(dir, 'docs/agents/p-x.md', profile('p-x', '"2020"'));
   profilesDirMemo = measured(dir);
   return profilesDirMemo;
}

const SPELLINGS: {
   name: string;
   profilePath: string;
   categoryPath: string;
   layer: () => Layer;
   needs?: keyof Capabilities;
}[] = [
   {
      name: 'a binding spelled with an inner ./',
      profilePath: 'docs/domain/./p-dot.md',
      categoryPath: 'docs/domain/p-dot.md',
      layer: spellingLayer,
   },
   {
      name: 'a binding spelled with a doubled /',
      profilePath: 'docs/domain//p-slash.md',
      categoryPath: 'docs/domain/p-slash.md',
      layer: spellingLayer,
   },
   {
      name: 'a category file entry with an inner ./ naming a bound profile',
      profilePath: 'docs/extra/p-fe.md',
      categoryPath: 'docs/extra/./p-fe.md',
      layer: spellingLayer,
   },
   {
      name: 'a category file entry with a leading ./ naming a bound profile',
      profilePath: 'docs/extra/p-lead.md',
      categoryPath: './docs/extra/p-lead.md',
      layer: spellingLayer,
   },
   {
      name: 'a category file entry reaching the profiles directory through an inner ./',
      profilePath: 'docs/agents/p-in.md',
      categoryPath: 'docs/./agents/p-in.md',
      layer: spellingLayer,
   },
   {
      name: 'the profiles directory declared with an inner ./ under a category entry',
      profilePath: 'docs/agents/p-x.md',
      categoryPath: 'docs/agents/p-x.md',
      layer: profilesDirLayer,
   },
   {
      name: 'a binding in another letter case',
      profilePath: 'docs/domain/P-Case.md',
      categoryPath: 'docs/domain/p-case.md',
      layer: spellingLayer,
      needs: 'caseFolds',
   },
   {
      name: 'a category file entry reaching the profiles directory in another letter case',
      profilePath: 'docs/agents/p-in-case.md',
      categoryPath: 'docs/Agents/p-in-case.md',
      layer: spellingLayer,
      needs: 'caseFolds',
   },
   {
      name: 'a binding in another Unicode normalization',
      profilePath: `docs/domain/${NFD}`,
      categoryPath: `docs/domain/${NFC}`,
      layer: spellingLayer,
      needs: 'nfdOpensNfc',
   },
   {
      name: 'a binding that is a symbolic link to a category document',
      profilePath: 'docs/shelf/p-link.md',
      categoryPath: 'docs/domain/p-linked.md',
      layer: spellingLayer,
      needs: 'symlinks',
   },
   {
      name: 'a category file entry that is a symbolic link to a bound profile',
      profilePath: 'docs/shelf/p-rtarget.md',
      categoryPath: 'docs/links/p-rlink.md',
      layer: spellingLayer,
      needs: 'symlinks',
   },
   {
      name: 'a binding hard-linked to a category document',
      profilePath: 'docs/shelf/p-hard-src.md',
      categoryPath: 'docs/domain/p-hard.md',
      layer: spellingLayer,
      needs: 'hardLinks',
   },
];

for (const s of SPELLINGS) {
   test(`a profile's horizon stays with the profile check under ${s.name}`, (t) => {
      if (s.needs && !capabilities()[s.needs]) {
         t.skip(SKIP[s.needs]);
         return;
      }
      const layer = s.layer();
      // The spelling reaches both sets: the profile check reads one path, the
      // category scan lists the other.
      assert.ok(at(layer.findings, 'profile-frontmatter').includes(s.profilePath), s.profilePath);
      assert.ok(layer.scanned.has(s.categoryPath), s.categoryPath);
      const invalid = at(layer.findings, 'freshness-invalid');
      assert.ok(!invalid.includes(s.categoryPath) && !invalid.includes(s.profilePath), invalid.join(', '));
      assert.equal(layer.matcher(s.categoryPath), true);
   });
}

test('on the spelling context layers, only intent documents that are not profiles get the finding', () => {
   const can = capabilities();
   const expected = ['docs/domain/./dup.md', 'docs/domain/dup.md'];
   if (can.symlinks) expected.push('docs/links/n-link.md');
   if (can.caseKeeps) expected.push('docs/domain/p-case2.md');
   assert.deepEqual(at(spellingLayer().findings, 'freshness-invalid'), expected.sort());
   assert.deepEqual(at(profilesDirLayer().findings, 'freshness-invalid'), []);
});

test('a link to an intent document that is not a profile is reported at the entry', (t) => {
   if (!capabilities().symlinks) {
      t.skip(SKIP.symlinks);
      return;
   }
   const layer = spellingLayer();
   assert.ok(layer.scanned.has('docs/links/n-link.md'));
   assert.equal(layer.matcher('docs/links/n-link.md'), false);
   assert.ok(at(layer.findings, 'freshness-invalid').includes('docs/links/n-link.md'));
});

test('beside a bound profile in another letter case, a different file is reported on its own', (t) => {
   if (!capabilities().caseKeeps) {
      t.skip(SKIP.caseKeeps);
      return;
   }
   const layer = spellingLayer();
   assert.equal(layer.matcher('docs/domain/p-case2.md'), false);
   assert.ok(at(layer.findings, 'freshness-invalid').includes('docs/domain/p-case2.md'));
   assert.ok(at(layer.findings, 'profile-frontmatter').includes('docs/domain/P-Case2.md'));
});
