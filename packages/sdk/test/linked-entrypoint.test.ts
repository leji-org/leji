import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import nodeFs from 'node:fs';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { type AdoptResult, adoptLayer, enteringAdopted, loadManifest, run, validateLayer } from '../dist/index.js';
import { adapterContent, shortAdapterContent } from '../dist/lib/detect.js';

// `leji adopt --wire-adapters` never rewrites, through a link, a file that is not itself
// an agent entrypoint: it leaves the entrypoint, says so in one line, and does not claim
// the layer is core-conformant. The adopting run and the later run follow one rule.

const BOOT = 'docs/boot-profile.md';
const REDIRECT = adapterContent(BOOT);
const DOCUMENT = '# Our invariants\n\nEvery invoice is immutable.\n';
const COPILOT = '.github/copilot-instructions.md';
const DONE = 'Every vendor entrypoint already redirects to the boot profile; nothing to wire.';
const REFUSED = (rel: string) => `refusing to write through a symlink that escapes the target: "${rel}"`;

const RUNS = ['adopting', 'later'] as const;
type Run = (typeof RUNS)[number];
type Files = Record<string, string>;
/** Files by their text, or by their bytes where they are not text. */
type Contents = Record<string, string | Buffer>;

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function write(dir: string, rel: string, text: string | Buffer): void {
   fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
   fs.writeFileSync(path.join(dir, rel), text);
}

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8');

const stands = (dir: string, rel: string): boolean =>
   fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false }) !== undefined;

/** A directory of its own, by its real path. */
function tempDir(): string {
   const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'leji-linked-entrypoint-'));
   temps.push(dir);
   return dir;
}

/** A repository as each run meets it: `files` and `links` (name to target text) alone for
 * the adopting run, and beside a layer that already stands for the later one. A link takes
 * the place of a file the layer has there. */
async function repo(which: Run, files: Contents, links: Files = {}): Promise<string> {
   const dir = tempDir();
   if (which === 'later') await adoptLayer({ dir, yes: true });
   for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
   for (const [rel, target] of Object.entries(links)) {
      const at = path.join(dir, rel);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      const isFolder = fs.statSync(path.resolve(path.dirname(at), target), { throwIfNoEntry: false })?.isDirectory();
      fs.rmSync(at, { force: true });
      fs.symlinkSync(target, at, isFolder ? 'dir' : 'file');
   }
   return dir;
}

/** Skip where this account cannot make a symbolic link, which Windows may refuse. */
function noLinks(t: TestContext): boolean {
   try {
      fs.symlinkSync('target', path.join(tempDir(), 'link'));
      return false;
   } catch {
      t.skip('this platform cannot make the link');
      return true;
   }
}

/** Whether a lookup of `abs` succeeds. */
function canLookUp(abs: string): boolean {
   try {
      fs.lstatSync(abs);
      return true;
   } catch {
      return false;
   }
}

/** Every entry under `dir`: a file by its bytes, one code unit each, a link by its target,
 * and a folder. */
function tree(dir: string): Files {
   const out: Files = {};
   const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
         const child = rel ? `${rel}/${entry.name}` : entry.name;
         if (entry.isDirectory()) {
            out[`${child}/`] = 'a folder';
            walk(child);
         } else if (entry.isSymbolicLink()) out[child] = `-> ${fs.readlinkSync(path.join(dir, child))}`;
         else out[child] = fs.readFileSync(path.join(dir, child), 'latin1');
      }
   };
   walk('');
   return out;
}

/** The CLI in this process, its two streams captured. */
async function leji(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
   const out: string[] = [];
   const err: string[] = [];
   const { log, error } = console;
   console.log = (...args: unknown[]) => out.push(args.join(' ') + '\n');
   console.error = (...args: unknown[]) => err.push(args.join(' ') + '\n');
   try {
      return { code: await run(argv), out: out.join(''), err: err.join('') };
   } finally {
      console.log = log;
      console.error = error;
   }
}

const wire = (dir: string, dryRun = false): Promise<AdoptResult> =>
   adoptLayer({ dir, yes: true, wireAdapters: true, dryRun });

const lineFor = (rel: string, document: string): string =>
   `${rel} leads through a link to ${document}, so leji does not convert it. ` +
   `To wire it, replace the link so that ${rel} is a file of its own, then run leji adopt --wire-adapters in this repository.`;

const notYet = (...names: string[]): string =>
   `The layer is not yet core-conformant: ${names.join(', ')} ${names.length === 1 ? 'does' : 'do'} not redirect to the boot profile.`;

const errorsIn = (dir: string): string[] =>
   validateLayer(dir)
      .findings.filter((f) => f.severity === 'error')
      .map((f) => `${f.rule} ${f.path}`);

const unredirected = (...rels: string[]): string[] => rels.map((rel) => `vendor-adapter-redirect ${rel}`);

const archives = (dir: string): string[] =>
   stands(dir, 'docs/governance')
      ? fs
           .readdirSync(path.join(dir, 'docs', 'governance'))
           .filter((name) => name.startsWith('imported-'))
           .sort()
      : [];

/** List `rels` in `vendorAdapters`. */
function declare(dir: string, ...rels: string[]): void {
   const manifest = JSON.parse(read(dir, 'leji.json'));
   write(dir, 'leji.json', JSON.stringify({ ...manifest, vendorAdapters: rels }, null, 2) + '\n');
}

/** The lines a run gives about entrypoints, without the ones about standing folders. */
const linkLines = (r: AdoptResult): string[] => r.notices.filter((line) => line.includes('leads through a link'));

// --- an entrypoint that leads to a document is left ---

const LEFT: [string, Files, Files, Record<string, string>][] = [
   [
      'a link to a document',
      // One the layer governs, where the layer stands first.
      { 'docs/engineering/invariants.md': DOCUMENT },
      { 'CLAUDE.md': 'docs/engineering/invariants.md' },
      { 'CLAUDE.md': 'docs/engineering/invariants.md' },
   ],
   [
      'a linked folder on the path',
      { 'shared/github/copilot-instructions.md': DOCUMENT },
      { '.github': 'shared/github' },
      { [COPILOT]: 'shared/github/copilot-instructions.md' },
   ],
   [
      'a chain that ends at a document',
      { 'docs/system/invariants.md': DOCUMENT },
      { 'CLAUDE.md': 'notes.md', 'notes.md': 'docs/system/invariants.md' },
      { 'CLAUDE.md': 'docs/system/invariants.md' },
   ],
   [
      'a chain through another entrypoint that is itself a link',
      { 'docs/system/invariants.md': DOCUMENT },
      { 'CLAUDE.md': 'GEMINI.md', 'GEMINI.md': 'docs/system/invariants.md' },
      { 'CLAUDE.md': 'docs/system/invariants.md', 'GEMINI.md': 'docs/system/invariants.md' },
   ],
];

for (const which of RUNS) {
   for (const [what, files, links, left] of LEFT) {
      test(`linked entrypoint: ${what} is left (the ${which} run)`, async (t) => {
         if (noLinks(t)) return;
         const names = Object.keys(left);
         const lines = names.map((rel) => lineFor(rel, left[rel]!));
         for (const dryRun of [true, false]) {
            const dir = await repo(which, files, links);
            const before = tree(dir);
            const r = await wire(dir, dryRun);
            assert.deepEqual(linkLines(r), lines);
            assert.deepEqual(r.wired, []);
            assert.deepEqual(r.leftLinked, names);
            assert.equal(r.draft, true);
            assert.equal(r.manifest.vendorAdapters, undefined);
            const now = tree(dir);
            for (const [rel, was] of Object.entries(before)) assert.equal(now[rel], was, `${rel} is as it was`);
            if (dryRun || which === 'later') {
               assert.deepEqual(now, before, 'nothing is written');
               assert.deepEqual(r.written, []);
            } else {
               assert.equal(archives(dir).length, names.length, 'the text is archived');
               for (const name of archives(dir)) assert.ok(read(dir, `docs/governance/${name}`).includes(DOCUMENT));
            }
            if (!dryRun) assert.deepEqual(errorsIn(dir), unredirected(...names));

            const again = await repo(which, files, links);
            const flags = dryRun ? ['--dry-run'] : [];
            const cli = await leji('adopt', '--dir', again, '--yes', '--wire-adapters', ...flags);
            assert.equal(cli.code, 0, cli.err);
            const printed = cli.out.split('\n');
            for (const line of lines) assert.equal(printed.filter((l) => l === line).length, 1, cli.out);
            assert.equal(printed.includes(notYet(...names)), !dryRun, cli.out);
            assert.doesNotMatch(cli.out, /Finish with|should now be core-conformant|already redirects/);
         }
      });
   }
}

test('linked entrypoint: a declaration that already stands stays, and gives no permission through a link', async (t) => {
   if (noLinks(t)) return;
   // The second declared file is itself a link, so it is no entrypoint read through no link.
   const dir = await repo(
      'later',
      { 'docs/handbook.md': DOCUMENT },
      { 'CLAUDE.md': 'team.md', 'team.md': 'docs/handbook.md' },
   );
   declare(dir, 'CLAUDE.md', 'team.md');
   const before = tree(dir);
   const r = await wire(dir);
   assert.deepEqual(r.notices, [lineFor('CLAUDE.md', 'docs/handbook.md')]);
   assert.deepEqual(r.manifest.vendorAdapters, ['CLAUDE.md', 'team.md']);
   assert.deepEqual(tree(dir), before);
});

test('linked entrypoint: a document that names the boot profile is left, and the layer is no draft', async (t) => {
   if (noLinks(t)) return;
   const files = { 'docs/handbook.md': `# Handbook\n\nStart at ${BOOT}.\n` };
   for (const which of RUNS) {
      const dir = await repo(which, files, { 'CLAUDE.md': 'docs/handbook.md' });
      const r = await wire(dir);
      assert.deepEqual(r.notices, [lineFor('CLAUDE.md', 'docs/handbook.md')]);
      assert.deepEqual(r.leftLinked, ['CLAUDE.md']);
      assert.equal(r.draft, false);
      assert.equal(read(dir, 'docs/handbook.md'), files['docs/handbook.md']);
      assert.deepEqual(errorsIn(dir), []);
      assert.doesNotMatch(enteringAdopted(r), /not yet core-conformant|NOT yet/);
      if (which === 'later') assert.equal(enteringAdopted(r), DONE);
   }
});

test("linked entrypoint: a document that is already leji's redirect, in either form, is left with no line", async (t) => {
   if (noLinks(t)) return;
   for (const which of RUNS) {
      for (const text of [REDIRECT, shortAdapterContent(BOOT)]) {
         for (const dryRun of [true, false]) {
            const dir = await repo(which, { 'team/pointer.md': text }, { 'CLAUDE.md': 'team/pointer.md' });
            const before = tree(dir);
            const r = await wire(dir, dryRun);
            assert.deepEqual([r.notices, r.wired, r.leftLinked, r.draft, archives(dir)], [[], [], [], false, []]);
            assert.equal(r.manifest.vendorAdapters, undefined);
            assert.ok(!r.plan.some((entry) => entry.status === 'overwrite'), 'no conversion is planned');
            assert.equal(read(dir, 'team/pointer.md'), text);
            assert.equal(fs.readlinkSync(path.join(dir, 'CLAUDE.md')), 'team/pointer.md');
            if (dryRun || which === 'later') assert.deepEqual(tree(dir), before);
            if (which === 'later') assert.equal(enteringAdopted(r), DONE);
            if (!dryRun) assert.deepEqual(errorsIn(dir), []);
         }
      }
   }
});

test('linked entrypoint: without --wire-adapters the adopting run says nothing of the link', async (t) => {
   if (noLinks(t)) return;
   const dir = await repo('adopting', { 'docs/handbook.md': DOCUMENT }, { 'CLAUDE.md': 'docs/handbook.md' });
   const r = await adoptLayer({ dir, yes: true });
   assert.deepEqual(r.notices, []);
   assert.deepEqual(r.leftLinked, []);
   assert.equal(r.draft, true);
   assert.ok(enteringAdopted(r).includes('Migrated CLAUDE.md into docs/governance/ (originals untouched); refine'));
   assert.ok(enteringAdopted(r).includes('Finish with:\n\n   leji adopt --wire-adapters   #'));
   await assert.rejects(adoptLayer({ dir, yes: true }), /leji\.json already exists here/);
   assert.deepEqual((await wire(dir)).notices, [lineFor('CLAUDE.md', 'docs/handbook.md')]);
   assert.equal(read(dir, 'docs/handbook.md'), DOCUMENT);
});

// --- a link to another entrypoint is converted ---

test('linked entrypoint: a link to a known entrypoint is converted, whatever text the entrypoint holds', async (t) => {
   if (noLinks(t)) return;
   for (const which of RUNS) {
      for (const text of ['Ask before a deploy.\n', shortAdapterContent(BOOT), '']) {
         for (const links of [{ 'CLAUDE.md': 'AGENTS.md' }, { 'CLAUDE.md': 'hop.md', 'hop.md': 'AGENTS.md' }]) {
            for (const dryRun of [true, false]) {
               const dir = await repo(which, { 'AGENTS.md': text }, links as Files);
               const r = await wire(dir, dryRun);
               assert.deepEqual(r.wired, ['CLAUDE.md', 'AGENTS.md']);
               assert.deepEqual([r.notices, r.leftLinked, r.draft], [[], [], false]);
               assert.deepEqual(r.manifest.vendorAdapters, ['CLAUDE.md', 'AGENTS.md']);
               assert.equal(read(dir, 'AGENTS.md'), dryRun ? text : REDIRECT);
               assert.equal(fs.readlinkSync(path.join(dir, 'CLAUDE.md')), links['CLAUDE.md']);
               if (!dryRun) {
                  assert.equal(archives(dir).length, text.startsWith('Ask') ? 2 : 0);
                  assert.deepEqual(errorsIn(dir), []);
               }
            }
         }
      }
   }
});

test('linked entrypoint: a link to a file leji.json declares in vendorAdapters is converted', async (t) => {
   if (noLinks(t)) return;
   for (const [declared, dryRun] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
   ]) {
      const dir = await repo('later', { 'team/agents.md': 'Ask first.\n' }, { 'CLAUDE.md': 'team/agents.md' });
      if (declared) declare(dir, 'team/agents.md');
      const before = tree(dir);
      const r = await wire(dir, dryRun);
      assert.deepEqual(r.wired, declared ? ['CLAUDE.md'] : []);
      assert.deepEqual(r.notices, declared ? [] : [lineFor('CLAUDE.md', 'team/agents.md')]);
      assert.deepEqual(r.manifest.vendorAdapters, declared ? ['team/agents.md', 'CLAUDE.md'] : undefined);
      if (dryRun) {
         assert.deepEqual(tree(dir), before, 'nothing is written');
         continue;
      }
      assert.equal(read(dir, 'team/agents.md'), declared ? REDIRECT : 'Ask first.\n');
      assert.deepEqual(
         loadManifest(dir).manifest!.vendorAdapters,
         declared ? ['team/agents.md', 'CLAUDE.md'] : undefined,
      );
      assert.deepEqual(errorsIn(dir), declared ? [] : unredirected('CLAUDE.md'));
   }
});

test('linked entrypoint: a declared file that cannot be read permits nothing and does not end the run', async (t) => {
   if (noLinks(t)) return;
   if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('this account reads any file');
   const dir = await repo(
      'later',
      { 'docs/handbook.md': DOCUMENT, 'team/agents.md': '' },
      { 'CLAUDE.md': 'docs/handbook.md' },
   );
   declare(dir, 'team/agents.md');
   fs.chmodSync(path.join(dir, 'team', 'agents.md'), 0o000);
   assert.deepEqual((await wire(dir)).notices, [lineFor('CLAUDE.md', 'docs/handbook.md')]);
   assert.equal(read(dir, 'docs/handbook.md'), DOCUMENT);
});

test('linked entrypoint: a declared path with a null character permits nothing and does not end the run', async (t) => {
   if (noLinks(t)) return;
   const dir = await repo('later', { 'docs/handbook.md': DOCUMENT }, { 'CLAUDE.md': 'docs/handbook.md' });
   declare(dir, 'team\0/agents.md');
   assert.deepEqual((await wire(dir)).notices, [lineFor('CLAUDE.md', 'docs/handbook.md')]);
   assert.equal(read(dir, 'docs/handbook.md'), DOCUMENT);
});

/** Wires `dir` with leji.json holding `then`, or gone where that is null, from right after
 * its first load on, so the verified read that follows finds that, and gives how often leji.json was read by
 * its name. */
async function wireAsManifestChanges(
   dir: string,
   then: string | null,
   dryRun: boolean,
): Promise<{ result?: AdoptResult; error?: Error; loads: number }> {
   const calls = nodeFs as unknown as Record<string, (...args: unknown[]) => unknown>;
   const original = calls.readFileSync!;
   let loads = 0;
   calls.readFileSync = (...args: unknown[]) => {
      const found = original(...args);
      if (String(args[0]).endsWith('leji.json') && loads++ === 0) {
         if (then === null) fs.unlinkSync(path.join(dir, 'leji.json'));
         else write(dir, 'leji.json', then);
      }
      return found;
   };
   try {
      return { result: await wire(dir, dryRun), loads };
   } catch (error) {
      return { error: error as Error, loads };
   } finally {
      calls.readFileSync = original;
   }
}

test('linked entrypoint: only the verified read of leji.json says what is declared', async (t) => {
   if (noLinks(t)) return;
   for (const verified of [true, false]) {
      for (const dryRun of [true, false]) {
         const dir = await repo('later', { 'team/agents.md': DOCUMENT }, { 'CLAUDE.md': 'team/agents.md' });
         const undeclared = read(dir, 'leji.json');
         declare(dir, 'team/agents.md');
         const declared = read(dir, 'leji.json');
         write(dir, 'leji.json', verified ? undeclared : declared);
         const then = verified ? declared : undeclared;
         const { result, loads } = await wireAsManifestChanges(dir, then, dryRun);
         const r = result!;
         assert.equal(loads, 1, 'nothing is taken from another load');
         assert.deepEqual(r.wired, verified ? ['CLAUDE.md'] : []);
         assert.deepEqual(r.notices, verified ? [] : [lineFor('CLAUDE.md', 'team/agents.md')]);
         assert.equal(read(dir, 'team/agents.md'), verified && !dryRun ? REDIRECT : DOCUMENT);
         // The returned manifest is the file's, or under --dry-run what the file would hold.
         assert.deepEqual(r.manifest.vendorAdapters, verified ? ['team/agents.md', 'CLAUDE.md'] : undefined);
         if (dryRun) assert.equal(read(dir, 'leji.json'), then);
         else assert.deepEqual(r.manifest, loadManifest(dir).manifest);
      }
   }
});

test('linked entrypoint: a leji.json the verified read finds invalid ends the run with nothing written', async (t) => {
   if (noLinks(t)) return;
   const rows: [string, (manifest: Record<string, unknown>) => string][] = [
      [
         'a declaration that is no relative path',
         (m) => JSON.stringify({ ...m, vendorAdapters: ['/docs/handbook.md'] }),
      ],
      ['a key in another letter case', (m) => JSON.stringify({ ...m, VendorAdapters: ['docs/handbook.md'] })],
      ['a declaration that is no list', (m) => JSON.stringify({ ...m, vendorAdapters: 'docs/handbook.md' })],
      ['a spec line this SDK does not read', (m) => JSON.stringify({ ...m, leji: '99.0' })],
      ['a text that is not JSON', (m) => JSON.stringify(m) + ','],
   ];
   for (const [label, edit] of rows) {
      for (const links of [{ 'CLAUDE.md': 'docs/handbook.md' }, {}]) {
         for (const dryRun of [true, false]) {
            const dir = await repo('later', { 'docs/handbook.md': DOCUMENT }, links);
            const then = edit(JSON.parse(read(dir, 'leji.json')));
            const before = tree(dir);
            const { error } = await wireAsManifestChanges(dir, then, dryRun);
            assert.equal(
               error?.message,
               'leji.json is not a readable layer manifest; run `leji validate` for detail',
               label,
            );
            assert.deepEqual(tree(dir), { ...before, 'leji.json': then }, label);
         }
      }
   }
});

test('linked entrypoint: a leji.json gone by the verified read ends the run, whatever there is to do', async (t) => {
   if (noLinks(t)) return;
   const rows: [string, Files, Files][] = [
      ['nothing to write', {}, {}],
      [
         'a document that is already the redirect',
         { 'docs/handbook.md': REDIRECT },
         { 'CLAUDE.md': 'docs/handbook.md' },
      ],
      ['one to leave', { 'docs/handbook.md': DOCUMENT }, { 'CLAUDE.md': 'docs/handbook.md' }],
      ['one to convert', { 'CLAUDE.md': 'Ask before a deploy.\n' }, {}],
   ];
   for (const [label, files, links] of rows) {
      for (const dryRun of [true, false]) {
         const dir = await repo('later', files, links);
         const { 'leji.json': _gone, ...rest } = tree(dir);
         const { result, error } = await wireAsManifestChanges(dir, null, dryRun);
         assert.equal(result, undefined, label);
         assert.equal(error?.message, REFUSED('leji.json'), label);
         assert.deepEqual(tree(dir), rest, label);
      }
   }
});

test('linked entrypoint: the context root and the boot profile come from the verified read', async () => {
   for (const dryRun of [true, false]) {
      const dir = await repo('later', { 'CLAUDE.md': 'Ask before a deploy.\n' });
      const then = read(dir, 'leji.json');
      write(
         dir,
         'leji.json',
         then
            .replace('"rootPath": "docs/"', '"rootPath": "old/"')
            .replace(`"bootProfilePath": "${BOOT}"`, '"bootProfilePath": "old/boot.md"'),
      );
      assert.equal(
         loadManifest(dir).manifest!.rootPath + loadManifest(dir).manifest!.bootProfilePath,
         'old/old/boot.md',
      );
      const r = (await wireAsManifestChanges(dir, then, dryRun)).result!;
      assert.deepEqual([r.detectedRoot, r.manifest.rootPath, r.manifest.bootProfilePath], ['docs/', 'docs/', BOOT]);
      assert.ok(r.plan.some((e) => e.rel === 'docs/governance/imported-claude.md'));
      assert.ok(!r.plan.some((e) => e.rel.startsWith('old/')));
      if (dryRun) continue;
      assert.equal(read(dir, 'CLAUDE.md'), REDIRECT);
      assert.deepEqual(r.manifest, loadManifest(dir).manifest);
      assert.deepEqual(errorsIn(dir), []);
   }
});

test('linked entrypoint: an archive folder that cannot be read is named before a leji.json that cannot be edited', async (t) => {
   if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('this account reads any folder');
   const dir = await repo('later', { 'CLAUDE.md': 'Ask before a deploy.\n', 'docs/governance/kept.md': '# Kept\n' });
   write(dir, 'leji.json', read(dir, 'leji.json').replace('{', '{\n  "rootPath": "docs/",'));
   const before = tree(dir);
   const folder = path.join(dir, 'docs', 'governance');
   for (const dryRun of [true, false]) {
      fs.chmodSync(folder, 0o000);
      try {
         await assert.rejects(wire(dir, dryRun), { code: 'EACCES' });
      } finally {
         fs.chmodSync(folder, 0o755);
      }
      assert.deepEqual(tree(dir), before);
   }
});

test('linked entrypoint: a leji.json that cannot be edited ends the run where one is to convert or is left', async (t) => {
   if (noLinks(t)) return;
   const short = shortAdapterContent(BOOT);
   const rows: [string, boolean, boolean][] = [
      [DOCUMENT, false, true],
      [short, true, true],
      [short, false, false],
      [REDIRECT, true, false],
   ];
   for (const [text, declared, refused] of rows) {
      for (const dryRun of [true, false]) {
         const dir = await repo('later', { 'team/agents.md': text }, { 'CLAUDE.md': 'team/agents.md' });
         if (declared) declare(dir, 'team/agents.md');
         write(dir, 'leji.json', read(dir, 'leji.json').replace('{', '{\n  "rootPath": "docs/",'));
         const before = tree(dir);
         if (refused) {
            await assert.rejects(wire(dir, dryRun), {
               message:
                  'leji.json: the key "rootPath" appears more than once in the manifest root, so the manifest cannot be edited in place to record this run; nothing was written',
            });
         } else {
            const r = await wire(dir, dryRun);
            assert.deepEqual([r.notices, r.wired, r.leftLinked], [[], [], []]);
            assert.equal(enteringAdopted(r), DONE);
         }
         assert.deepEqual(tree(dir), before);
      }
   }
});

// --- one run that leaves one and converts another ---

test('linked entrypoint: a run that also converts a plain entrypoint says of each what it did', async (t) => {
   if (noLinks(t)) return;
   const files = { 'docs/handbook.md': DOCUMENT, 'GEMINI.md': 'Ask before a deploy.\n' };
   for (const which of RUNS) {
      const dir = await repo(which, files, { 'CLAUDE.md': 'docs/handbook.md' });
      const r = await wire(dir);
      assert.deepEqual([r.wired, r.leftLinked, r.draft], [['GEMINI.md'], ['CLAUDE.md'], true]);
      assert.deepEqual(r.notices, [lineFor('CLAUDE.md', 'docs/handbook.md')]);
      assert.equal(read(dir, 'docs/handbook.md'), DOCUMENT);
      assert.equal(fs.readlinkSync(path.join(dir, 'CLAUDE.md')), 'docs/handbook.md');
      assert.equal(read(dir, 'GEMINI.md'), REDIRECT);
      assert.deepEqual(loadManifest(dir).manifest!.vendorAdapters, ['GEMINI.md']);
      assert.deepEqual(errorsIn(dir), unredirected('CLAUDE.md'));
      const text = enteringAdopted(r);
      if (which === 'later') {
         assert.deepEqual(archives(dir), ['imported-gemini.md']);
         assert.ok(text.startsWith(`Wired GEMINI.md to redirect to ${BOOT}.\n`), text);
         assert.ok(text.endsWith(`\n\n${notYet('CLAUDE.md')}`), text);
         assert.ok(!text.includes('should now be core-conformant'), text);
      } else {
         assert.deepEqual(archives(dir), ['imported-claude.md', 'imported-gemini.md']);
         assert.ok(
            text.endsWith(
               '\n\nMigrated CLAUDE.md, GEMINI.md into docs/governance/ (originals untouched: CLAUDE.md); refine into the right categories.\n\n' +
                  'This is an adoption draft: NOT yet core-conformant, because an existing vendor entrypoint\n' +
                  `does not redirect to the boot profile (the spec requires it).\n${notYet('CLAUDE.md')}`,
            ),
            text,
         );
      }
   }
});

test('linked entrypoint: a run that converts every original says none is untouched', async () => {
   const r = await wire(await repo('adopting', { 'CLAUDE.md': 'Ask before a deploy.\n' }));
   assert.ok(
      enteringAdopted(r).endsWith('\n\nMigrated CLAUDE.md into docs/governance/; refine into the right categories.'),
   );
});

test('linked entrypoint: the --json document carries nothing of the entrypoint left', async (t) => {
   if (noLinks(t)) return;
   for (const which of RUNS) {
      const dir = await repo(which, { 'docs/handbook.md': DOCUMENT }, { 'CLAUDE.md': 'docs/handbook.md' });
      const r = await leji('adopt', '--dir', dir, '--yes', '--wire-adapters', '--json');
      assert.equal(r.code, 0, r.err);
      const plain = await leji('adopt', '--dir', await repo('adopting', {}), '--yes', '--wire-adapters', '--json');
      assert.deepEqual(Object.keys(JSON.parse(r.out)), Object.keys(JSON.parse(plain.out)));
      assert.doesNotMatch(r.out + r.err, /leads through a link|not yet core-conformant/);
   }
});

// --- the context index and a document in one file ---

const INDEX = 'docs/context-index.json';
const HANDBOOK = 'docs/handbook.md';
/** An entrypoint to convert, beside the one that is left. */
const PLAIN = { 'GEMINI.md': 'Ask before a deploy.\n' };

const overADocument = (document: string, rel = 'CLAUDE.md'): string =>
   `wiring writes the context index to "${INDEX}", and the file there is "${document}", ` +
   `the document "${rel}" leads to through a link; ` +
   'give the index or the document a file of its own and run again; nothing was written';

const cannotTell = (document: string): string =>
   `wiring writes the context index to "${INDEX}", and leji could not tell whether the file there is "${document}", ` +
   'the document "CLAUDE.md" leads to through a link; ' +
   'check that both can be read and run again; nothing was written';

/** Whether the file at `rel` is the index a run generated after it archived GEMINI.md. */
function holdsTheIndex(dir: string, rel: string): boolean {
   const { generator, entries } = JSON.parse(read(dir, rel));
   const paths = entries.map((e: { path: string }) => e.path);
   return generator !== undefined && paths.includes('docs/governance/imported-gemini.md');
}

const CHANGELOG = {
   schemaVersion: '1.0',
   entries: [{ id: 'one', date: '2026-01-01', type: 'added', summary: 'Our first entry.', paths: [HANDBOOK] }],
};

const STOPS: [string, string, string | Buffer, Files][] = [
   ['a text document', HANDBOOK, DOCUMENT, { [INDEX]: 'handbook.md' }],
   [
      'the context changelog',
      'docs/context-changelog.json',
      JSON.stringify(CHANGELOG, null, 2) + '\n',
      { [INDEX]: 'context-changelog.json' },
   ],
   [
      'a JSON file that holds entries alone',
      'team.json',
      '{"entries":[],"notes":"Ours."}\n',
      { [INDEX]: '../team.json' },
   ],
   [
      'a JSON file that names no generator',
      'team.json',
      '{"generatedAt":"2026-01-01","entries":[]}\n',
      { [INDEX]: '../team.json' },
   ],
   [
      'a JSON file that does not say when it was generated',
      'team.json',
      '{"generator":"Ours.","entries":[]}\n',
      { [INDEX]: '../team.json' },
   ],
   [
      'a file of the same members that is not UTF-8',
      'team.json',
      Buffer.from('{"generator":"Ours.","generatedAt":"2026-01-01","entries":[],"notes":"caf\u00e9"}\n', 'latin1'),
      { [INDEX]: '../team.json' },
   ],
   ['a document at the end of two links', HANDBOOK, DOCUMENT, { [INDEX]: 'hop.json', 'docs/hop.json': 'handbook.md' }],
   ["a document at the index's own path", INDEX, DOCUMENT, {}],
];

/** Each run in `dir`, and its preview, stops with the one sentence and writes nothing. */
async function stopsBeforeItWrites(dir: string, document: string): Promise<void> {
   const before = tree(dir);
   for (const dryRun of [true, false]) {
      await assert.rejects(wire(dir, dryRun), { message: overADocument(document) });
      assert.deepEqual(tree(dir), before, 'nothing is written');
      const flags = dryRun ? ['--dry-run'] : [];
      const r = await leji('adopt', '--dir', dir, '--yes', '--wire-adapters', ...flags);
      assert.deepEqual(r, { code: 2, out: '', err: `leji: ${overADocument(document)}\n` });
      assert.deepEqual(tree(dir), before, 'nothing is written');
   }
}

for (const [what, document, text, links] of STOPS) {
   test(`linked entrypoint: the index would replace ${what}, so the run stops before it writes`, async (t) => {
      if (noLinks(t)) return;
      await stopsBeforeItWrites(
         await repo('later', { ...PLAIN, [document]: text }, { ...links, 'CLAUDE.md': document }),
         document,
      );
   });
}

test('linked entrypoint: the index would replace a document whose name is spelled another way, so the run stops', async (t) => {
   if (noLinks(t)) return;
   const [composed, decomposed] = ['r\u00e9sum\u00e9.md', 're\u0301sume\u0301.md'];
   const document = `docs/${composed}`;
   const dir = await repo('later', { ...PLAIN, [document]: DOCUMENT }, { [INDEX]: decomposed, 'CLAUDE.md': document });
   if (!stands(dir, `docs/${decomposed}`)) return t.skip('this disk keeps the two spellings apart');
   await stopsBeforeItWrites(dir, document);
});

test('linked entrypoint: the index and a document are one file by a hard link, so the run stops', async (t) => {
   if (noLinks(t)) return;
   const dir = await repo('later', { ...PLAIN, [HANDBOOK]: DOCUMENT }, { 'CLAUDE.md': HANDBOOK });
   fs.unlinkSync(path.join(dir, INDEX));
   try {
      fs.linkSync(path.join(dir, HANDBOOK), path.join(dir, INDEX));
   } catch {
      return t.skip('this platform cannot make the link');
   }
   await stopsBeforeItWrites(dir, HANDBOOK);
});

test('linked entrypoint: a document that cannot be read at the place of the index stops the run', async (t) => {
   if (noLinks(t)) return;
   const links = { [INDEX]: 'handbook.md', 'CLAUDE.md': HANDBOOK };
   const dir = await repo('later', { ...PLAIN, [HANDBOOK]: DOCUMENT }, links);
   const before = tree(dir);
   const calls = nodeFs as unknown as Record<string, (...args: unknown[]) => unknown>;
   for (const dryRun of [true, false]) {
      // The entrypoint's own read opens the document first, and the next read of it fails.
      const original = calls.openSync!;
      let opened = 0;
      calls.openSync = (...args: unknown[]) => {
         if (args[0] === path.join(dir, HANDBOOK) && ++opened === 2) {
            throw Object.assign(new Error('EIO: i/o error, open'), { code: 'EIO' });
         }
         return original(...args);
      };
      try {
         await assert.rejects(wire(dir, dryRun), { message: overADocument(HANDBOOK) });
      } finally {
         calls.openSync = original;
      }
      assert.equal(opened, 2, 'the read that fails is made');
      assert.deepEqual(tree(dir), before, 'nothing is written');
   }
});

/** Wire `dir` while the first lookup of `abs` fails: one of its file numbers where
 * `numbers`, else one of what stands there. The lookup must be made. */
async function wireWithOneFailedLookup(
   dir: string,
   dryRun: boolean,
   abs: string,
   numbers: boolean,
): Promise<AdoptResult> {
   const calls = nodeFs as unknown as Record<string, (...args: unknown[]) => unknown>;
   const original = calls.lstatSync!;
   let failed = false;
   calls.lstatSync = (...args: unknown[]) => {
      const asksNumbers = (args[1] as { bigint?: boolean } | undefined)?.bigint === true;
      if (!failed && args[0] === abs && asksNumbers === numbers) {
         failed = true;
         throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' });
      }
      return original(...args);
   };
   try {
      return await wire(dir, dryRun);
   } finally {
      calls.lstatSync = original;
      assert.ok(failed, 'the lookup that fails is made');
   }
}

test('linked entrypoint: a failed lookup leaves it open which file the index would replace, so the run stops', async (t) => {
   if (noLinks(t)) return;
   for (const target of ['handbook.md', 'other.md']) {
      const files = { ...PLAIN, [HANDBOOK]: DOCUMENT, 'docs/other.md': 'Other.\n' };
      const dir = await repo('later', files, { [INDEX]: target, 'CLAUDE.md': HANDBOOK });
      const before = tree(dir);
      for (const [what, rel, numbers] of [
         ["the index's name", INDEX, false],
         ["the document's file numbers", HANDBOOK, true],
      ] as const) {
         for (const dryRun of [true, false]) {
            const label = `${what}, the index at ${target}`;
            await assert.rejects(
               wireWithOneFailedLookup(dir, dryRun, path.join(dir, rel), numbers),
               { message: cannotTell(HANDBOOK) },
               label,
            );
            assert.deepEqual(tree(dir), before, label);
         }
      }
   }
});

test('linked entrypoint: no failed answer for the root loses the document or names a path outside it', async (t) => {
   if (noLinks(t)) return;
   const dir = await repo(
      'later',
      { ...PLAIN, [HANDBOOK]: DOCUMENT },
      { [INDEX]: 'handbook.md', 'CLAUDE.md': HANDBOOK },
   );
   const root = path.join(tempDir(), 'linked');
   fs.symlinkSync(dir, root, 'dir');
   const before = tree(dir);
   type Lookup = (...args: unknown[]) => unknown;
   const holders = [
      [nodeFs.realpathSync, 'native'],
      [nodeFs, 'lstatSync'],
   ] as unknown as [Record<string, Lookup>, string][];
   const said = new Set<string>();
   for (const [holder, name] of holders) {
      const original = holder[name]!;
      for (let nth = 1, made = true; made; nth++) {
         let asked = 0;
         holder[name] = (...args: unknown[]) => {
            if ((args[0] === root || args[0] === dir) && ++asked === nth) {
               throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
            }
            return original(...args);
         };
         try {
            await assert.rejects(wire(root), (error: Error) => said.add(error.message) !== undefined);
         } finally {
            holder[name] = original;
         }
         made = asked >= nth;
         assert.deepEqual(tree(dir), before, `${name}, call ${nth}`);
      }
   }
   // An answer that fails before the check ends the run where the manifest is read.
   assert.deepEqual(
      [...said].sort(),
      [
         'leji.json is not a readable layer manifest; run `leji validate` for detail',
         ...[overADocument('handbook.md'), overADocument(HANDBOOK), cannotTell(HANDBOOK)],
      ].sort(),
   );
});

test('linked entrypoint: a document shown to be at the index is named before one that cannot be told', async (t) => {
   if (noLinks(t)) return;
   const other = 'docs/other.md';
   const files = { ...PLAIN, [HANDBOOK]: DOCUMENT, [other]: 'Other.\n' };
   const links = { [INDEX]: 'other.md', 'CLAUDE.md': HANDBOOK, [COPILOT]: '../docs/other.md' };
   const dir = await repo('later', files, links);
   const before = tree(dir);
   for (const dryRun of [true, false]) {
      await assert.rejects(wireWithOneFailedLookup(dir, dryRun, path.join(dir, HANDBOOK), true), {
         message: overADocument(other, COPILOT),
      });
      assert.deepEqual(tree(dir), before);
   }
});

test('linked entrypoint: an index path through a closed folder stops the run only where a document could be there', async (t) => {
   if (noLinks(t)) return;
   for (const linked of [true, false]) {
      const files = { ...PLAIN, [HANDBOOK]: DOCUMENT, 'closed/index.json': 'Ours.\n' };
      const links = { [INDEX]: '../closed/index.json', ...(linked ? { 'CLAUDE.md': HANDBOOK } : {}) };
      const dir = await repo('later', files, links);
      const closed = path.join(dir, 'closed');
      const before = tree(dir);
      for (const dryRun of [true, false]) {
         fs.chmodSync(closed, 0);
         try {
            if (canLookUp(path.join(closed, 'index.json')))
               return t.skip('this user or platform looks through a closed folder');
            if (linked) {
               await assert.rejects(wire(dir, dryRun), { message: cannotTell(HANDBOOK) });
               const flags = dryRun ? ['--dry-run'] : [];
               const r = await leji('adopt', '--dir', dir, '--yes', '--wire-adapters', ...flags);
               assert.deepEqual(r, { code: 2, out: '', err: `leji: ${cannotTell(HANDBOOK)}\n` });
            } else {
               const r = await wire(dir, dryRun);
               assert.deepEqual([r.notices, r.wired], [[], ['GEMINI.md']]);
            }
         } finally {
            fs.chmodSync(closed, 0o755);
         }
         if (linked || dryRun) assert.deepEqual(tree(dir), before, 'nothing is written');
      }
      assert.equal(read(dir, 'GEMINI.md'), linked ? PLAIN['GEMINI.md'] : REDIRECT);
      assert.equal(read(dir, 'closed/index.json'), 'Ours.\n');
   }
});

test('linked entrypoint: an index path that is refused or leads to nothing ends no run', async (t) => {
   if (noLinks(t)) return;
   const linkTo = (target: string) => (dir: string) => fs.symlinkSync(target, path.join(dir, INDEX));
   const declared = (rel: string) => (dir: string) => {
      const manifest = JSON.parse(read(dir, 'leji.json'));
      const machine = { ...manifest.machine, indexPath: rel };
      write(dir, 'leji.json', JSON.stringify({ ...manifest, machine }, null, 2) + '\n');
   };
   const rows: [string, (dir: string) => void][] = [
      ['through a missing folder and ..', linkTo('nosuch/../other.md')],
      ['a loop', linkTo('context-index.json')],
      ['out of the repository', linkTo('../../outside.json')],
      ['below a file', linkTo('other.md/index.json')],
      ['a name longer than a disk takes', declared(`docs/${'n'.repeat(300)}.json`)],
      ['a null character', declared('docs/a\0b.json')],
   ];
   for (const [what, make] of rows) {
      const files = { 'GEMINI.md': '', [HANDBOOK]: DOCUMENT, 'docs/other.md': 'Other.\n' };
      const dir = await repo('later', files, { 'CLAUDE.md': HANDBOOK });
      fs.unlinkSync(path.join(dir, INDEX));
      make(dir);
      const before = tree(dir);
      assert.deepEqual((await wire(dir, true)).wired, ['GEMINI.md'], what);
      assert.deepEqual(tree(dir), before, what);
      const r = await wire(dir);
      assert.deepEqual([r.notices, r.wired], [[lineFor('CLAUDE.md', HANDBOOK)], ['GEMINI.md']], what);
      assert.equal(read(dir, HANDBOOK), DOCUMENT, what);
   }
});

test('linked entrypoint: where no document would be replaced by the index, the run goes on', async (t) => {
   if (noLinks(t)) return;
   const toShared = { [INDEX]: '../shared/index.json', 'CLAUDE.md': 'shared/index.json' };
   const old = '{"generator":"an earlier one","generatedAt":"2026-01-01T00:00:00Z","entries":[]}\n';
   // What stands, the links, the entrypoint's document where a line names it, and where the
   // index is after the run.
   const rows: [string, Files, Files, string | null, string][] = [
      ['a current index', PLAIN, { 'CLAUDE.md': INDEX }, INDEX, INDEX],
      ['a stale index', { ...PLAIN, 'shared/index.json': old }, toShared, 'shared/index.json', 'shared/index.json'],
      [
         'an index that is a link to another file',
         { ...PLAIN, [HANDBOOK]: DOCUMENT, 'docs/other.md': 'Other.\n' },
         { [INDEX]: 'other.md', 'CLAUDE.md': HANDBOOK },
         HANDBOOK,
         'docs/other.md',
      ],
      [
         'a document that is already the redirect',
         { ...PLAIN, 'team/pointer.md': REDIRECT },
         { [INDEX]: '../team/pointer.md', 'CLAUDE.md': 'team/pointer.md' },
         null,
         'team/pointer.md',
      ],
   ];
   for (const [what, files, links, document, index] of rows) {
      const dir = await repo('later', files, links);
      const before = tree(dir);
      const lines = document === null ? [] : [lineFor('CLAUDE.md', document)];
      assert.deepEqual((await wire(dir, true)).notices, lines, what);
      assert.deepEqual(tree(dir), before, what);
      const r = await wire(dir);
      assert.deepEqual([r.notices, r.wired], [lines, ['GEMINI.md']], what);
      assert.equal(read(dir, 'GEMINI.md'), REDIRECT, what);
      assert.ok(holdsTheIndex(dir, index), what);
      for (const [rel, target] of Object.entries(links)) assert.equal(tree(dir)[rel], `-> ${target}`, what);
      if (document !== null && document !== index) assert.equal(read(dir, document), files[document], what);
   }

   // Nothing is to convert, so no index is written.
   const dir = await repo('later', { [HANDBOOK]: DOCUMENT }, { [INDEX]: 'handbook.md', 'CLAUDE.md': HANDBOOK });
   const before = tree(dir);
   for (const dryRun of [true, false]) {
      const r = await wire(dir, dryRun);
      assert.deepEqual([r.notices, r.wired, r.written], [[lineFor('CLAUDE.md', HANDBOOK)], [], []]);
      assert.deepEqual(tree(dir), before);
   }
});

test('linked entrypoint: the index or the document given a file of its own, the run keeps the document', async (t) => {
   if (noLinks(t)) return;
   const own = 'docs/ours.md';
   for (const [links, document, separate, kept] of [
      [{ [INDEX]: 'handbook.md' }, HANDBOOK, (dir: string) => fs.unlinkSync(path.join(dir, INDEX)), HANDBOOK],
      [
         {},
         INDEX,
         (dir: string) => {
            fs.renameSync(path.join(dir, INDEX), path.join(dir, own));
            fs.unlinkSync(path.join(dir, 'CLAUDE.md'));
            fs.symlinkSync(own, path.join(dir, 'CLAUDE.md'));
         },
         own,
      ],
   ] as [Files, string, (dir: string) => void, string][]) {
      const dir = await repo('later', { ...PLAIN, [document]: DOCUMENT }, { ...links, 'CLAUDE.md': document });
      await assert.rejects(wire(dir), { message: overADocument(document) });
      separate(dir);
      const r = await wire(dir);
      assert.deepEqual([r.notices, r.wired], [[lineFor('CLAUDE.md', kept)], ['GEMINI.md']]);
      assert.equal(read(dir, kept), DOCUMENT);
      assert.ok(holdsTheIndex(dir, INDEX));
   }
});

// --- the advice ---

test('linked entrypoint: following the line, for a file and for a folder, ends in a valid layer', async (t) => {
   if (noLinks(t)) return;
   for (const which of RUNS) {
      const rows: [string, Files, Files, string][] = [
         ['CLAUDE.md', { 'docs/handbook.md': DOCUMENT }, { 'CLAUDE.md': 'docs/handbook.md' }, 'CLAUDE.md'],
         [COPILOT, { 'shared/copilot-instructions.md': DOCUMENT }, { '.github': 'shared' }, '.github'],
      ];
      for (const [rel, files, links, linkAt] of rows) {
         const dir = await repo(which, files, links);
         await wire(dir);
         fs.unlinkSync(path.join(dir, linkAt));
         write(dir, rel, '');
         const r = await wire(dir);
         assert.deepEqual([r.wired, r.notices, r.draft], [[rel], [], false]);
         assert.equal(read(dir, rel), REDIRECT);
         assert.equal(read(dir, Object.keys(files)[0]!), DOCUMENT);
         assert.deepEqual(errorsIn(dir), []);
         const validate = await leji('validate', '--root', dir);
         assert.equal(validate.code, 0, validate.out);
      }
   }
});

// --- the location changes between the read and the write ---

test('linked entrypoint: a conversion is written only where its own text was read', async (t) => {
   if (noLinks(t)) return;
   const files = { 'docs/handbook.md': DOCUMENT, 'AGENTS.md': 'Agents.\n', 'GEMINI.md': 'Gemini.\n' };
   const calls = nodeFs as unknown as Record<string, (...args: unknown[]) => unknown>;
   for (const which of RUNS) {
      for (const [first, then] of [
         ['AGENTS.md', 'docs/handbook.md'],
         ['AGENTS.md', 'GEMINI.md'],
         [null, 'docs/handbook.md'],
      ] as const) {
         const dir = await repo(which, first === null ? { ...files, 'CLAUDE.md': 'Claude.\n' } : files);
         const at = path.join(dir, 'CLAUDE.md');
         if (first !== null) fs.symlinkSync(first, at);
         // The lookup of the archive's name comes after every entrypoint was read and
         // before anything is written.
         const original = calls.lstatSync!;
         let moved = false;
         calls.lstatSync = (...args: unknown[]) => {
            if (!moved && String(args[0]).endsWith('imported-claude.md')) {
               moved = true;
               fs.unlinkSync(at);
               fs.symlinkSync(then, at);
            }
            return original(...args);
         };
         try {
            await assert.rejects(wire(dir), { message: REFUSED('CLAUDE.md') });
         } finally {
            calls.lstatSync = original;
         }
         assert.ok(moved);
         for (const [rel, text] of Object.entries(files))
            assert.equal(read(dir, rel), text, `${first} to ${then}: ${rel}`);
         assert.ok(archives(dir).includes('imported-claude.md'), 'the run archived before it stopped');
      }
   }
});

// --- letter case ---

/** Whether `dir` holds two names that differ by letter case as two files. */
function tellsCaseApart(dir: string): boolean {
   fs.writeFileSync(path.join(dir, 'case-probe'), '');
   const apart = !stands(dir, 'CASE-PROBE');
   fs.rmSync(path.join(dir, 'case-probe'));
   return apart;
}

test("linked entrypoint: where letter case tells files apart, a team's agents.md is not AGENTS.md", async (t) => {
   if (noLinks(t)) return;
   if (!tellsCaseApart(tempDir())) return t.skip('this filesystem folds letter case');
   for (const which of RUNS) {
      for (const beside of [true, false]) {
         const dir = await repo(which, { 'agents.md': DOCUMENT }, { 'CLAUDE.md': 'agents.md' });
         if (beside) write(dir, 'AGENTS.md', 'Ask before a deploy.\n');
         else fs.rmSync(path.join(dir, 'AGENTS.md'), { force: true });
         const r = await wire(dir);
         assert.deepEqual(r.wired, beside ? ['AGENTS.md'] : []);
         assert.deepEqual(r.notices, [lineFor('CLAUDE.md', 'agents.md')]);
         assert.equal(read(dir, 'agents.md'), DOCUMENT);
         assert.deepEqual(errorsIn(dir), unredirected('CLAUDE.md'));
      }
   }
});

test('linked entrypoint: where letter case is folded, an entrypoint stored in another case is converted', async (t) => {
   if (tellsCaseApart(tempDir())) return t.skip('this filesystem tells letter case apart');
   const linked = !noLinksQuietly();
   for (const which of RUNS) {
      const dir = await repo(
         which,
         { 'Claude.md': 'Ask before a deploy.\n' },
         linked ? { 'GEMINI.md': 'claude.md' } : {},
      );
      const r = await wire(dir);
      assert.deepEqual(r.wired, linked ? ['CLAUDE.md', 'GEMINI.md'] : ['CLAUDE.md']);
      assert.deepEqual(r.notices, []);
      assert.equal(read(dir, 'Claude.md'), REDIRECT);
      assert.ok(fs.readdirSync(dir).includes('Claude.md') && !fs.readdirSync(dir).includes('CLAUDE.md'));
      assert.deepEqual(errorsIn(dir), []);
   }
});

function noLinksQuietly(): boolean {
   try {
      fs.symlinkSync('target', path.join(tempDir(), 'link'));
      return false;
   } catch {
      return true;
   }
}

// --- Windows ---

test('linked entrypoint: a junction at .github is a link', async (t) => {
   if (process.platform !== 'win32') return t.skip('only Windows has junctions');
   const document = 'shared/github/copilot-instructions.md';
   for (const which of RUNS) {
      const dir = await repo(which, { [document]: DOCUMENT });
      const junction = path.join(dir, '.github');
      // The target's real path, its long names included: a junction stores an absolute path.
      const real = fs.realpathSync.native(path.join(dir, 'shared', 'github'));
      fs.symlinkSync(real, junction, 'junction');
      const stored = fs.readlinkSync(junction);
      // Printed with whichever check below fails.
      t.diagnostic(`the ${which} run: the junction stores ${stored}, and the real path is ${real}`);
      assert.equal(stored.replace(/^(\\\\\?\\|\\\?\?\\)/, ''), real);
      const r = await wire(dir);
      assert.equal(read(dir, document), DOCUMENT);
      assert.equal(tree(dir)['.github'], `-> ${stored}`);
      assert.deepEqual(r.wired, []);
      assert.deepEqual(r.notices, [lineFor(COPILOT, document)]);
      assert.deepEqual(r.leftLinked, [COPILOT]);
      assert.equal(r.draft, true);
      assert.deepEqual(errorsIn(dir), unredirected(COPILOT));
   }
});

test("linked entrypoint: in a case-sensitive Windows folder a team's agents.md alone is not AGENTS.md", async (t) => {
   if (process.platform !== 'win32') return t.skip('only Windows sets letter case by folder');
   if (noLinks(t)) return;
   for (const [which, dryRun] of RUNS.flatMap((w) => [[w, true] as const, [w, false] as const])) {
      const dir = await repo('adopting', {});
      try {
         execFileSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'ignore' });
      } catch {
         return t.skip('this machine cannot make a case-sensitive folder');
      }
      if (!tellsCaseApart(dir)) return t.skip('this machine cannot make a case-sensitive folder');
      if (which === 'later') await adoptLayer({ dir, yes: true, noAgents: true });
      write(dir, 'agents.md', DOCUMENT);
      fs.symlinkSync('agents.md', path.join(dir, 'CLAUDE.md'), 'file');
      const r = await wire(dir, dryRun);
      assert.equal(read(dir, 'agents.md'), DOCUMENT);
      assert.deepEqual(r.wired, []);
      assert.deepEqual(r.notices, [lineFor('CLAUDE.md', 'agents.md')]);
      assert.equal(fs.readlinkSync(path.join(dir, 'CLAUDE.md')), 'agents.md');
   }
});
