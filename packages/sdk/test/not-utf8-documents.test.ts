import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateIndex, loadManifest, run, validateLayer } from '../dist/index.js';
// The serializer and the two scans are not package surface: they stay in their modules,
// which an in-repo test reads directly.
import { serializeIndex } from '../dist/commands/indexgen.js';
import { scanAgentProfiles, scanDecisionRecords } from '../dist/lib/layer.js';
import { copyTree } from './helpers/copytree.ts';

// A governed document can hold bytes that are not UTF-8: a stray byte, or text saved as
// Latin-1. This SDK reads it with `readFileSync(abs, 'utf8')`, which turns each maximal
// invalid sequence into one U+FFFD in the text taken from it, and takes the content hash
// over the file's bytes. That reading is the rule the other two SDKs read by, so this file
// pins it: the index, the profile and record scans, an index file, the link gate, the two
// profile checks, recovered frontmatter and the viewer's labels. Each case edits a temp
// copy of the example context layer. A file's text is written as Latin-1, one byte for
// each character, so each `\x` escape below is the byte that lands on disk.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const exampleDir = path.join(repoRoot, 'examples', 'monorepo');
const INDEX = 'docs/context-index.json';
const PARTNER = 'docs/agents/thought-partner.md';
const RECORD = 'docs/decisions/0001-adopt-leji.md';
const REVIEW = 'docs/domain/review.md';
/** The replacement character. */
const R = '\u{FFFD}';
const STRAY =
   '---\nsummary: Caf\xe9 terms\ntags: [bil\xffling, ok]\n---\n\n# Stray \xe2\x80 bytes\n\nBody \xff\xfe and an emoji cut short \xf0\x9f\x98\n';
const crlf = (text: string): string => text.replace(/\n/g, '\r\n');
const STRAYS = { 'docs/domain/stray-lf.md': STRAY, 'docs/domain/stray-crlf.md': crlf(STRAY) };
const TITLED = '---\ntitle: Fran\xe7ais\n---\n\n# Heading\n';
const TARGETS = [
   ['<9B>', '\x9b'],
   ['<E2 80>', '\xe2\x80'],
] as const;

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** A temp copy of the example context layer with `files` written: a string as Latin-1, a
 * buffer as it is. `edit` changes the manifest. */
function layer(files: Record<string, string | Buffer>, edit?: (m: Record<string, unknown>) => void): string {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-not-utf8-')));
   temps.push(dir);
   copyTree(exampleDir, dir);
   for (const [rel, data] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, rel), typeof data === 'string' ? Buffer.from(data, 'latin1') : data);
   }
   if (edit) {
      const p = path.join(dir, 'leji.json');
      const m = JSON.parse(fs.readFileSync(p, 'utf8'));
      edit(m);
      fs.writeFileSync(p, JSON.stringify(m, null, 2) + '\n');
   }
   return dir;
}

/** An example file's bytes as Latin-1 text, with `from` replaced once. */
function edited(rel: string, from: string, to: string): string {
   const text = fs.readFileSync(path.join(exampleDir, rel), 'latin1');
   assert.ok(text.includes(from), `${rel} holds ${from}`);
   return text.replace(from, to);
}

/** The CLI run in process on `dir`: its exit code and what it printed. */
async function cli(dir: string, ...argv: string[]): Promise<{ code: number; out: string }> {
   const chunks: string[] = [];
   const log = console.log;
   const err = console.error;
   console.log = (...a: unknown[]) => void chunks.push(a.map(String).join(' ') + '\n');
   console.error = () => {};
   try {
      return { code: await run([...argv, '--root', dir]), out: chunks.join('') };
   } finally {
      console.log = log;
      console.error = err;
   }
}

// A git work tree around a copy moves `conformance`, so a case compares it with an unedited copy's.
const conformanceOfTheExample = () => cli(layer({}), 'conformance');
type Found = { rule: string; path?: string; message: string };
const rows = (found: Found[]) => found.map((f) => [f.rule, f.path, f.message]);
const generated = (dir: string) => generateIndex(dir, loadManifest(dir).manifest!);
const errors = (dir: string) => validateLayer(dir).findings.filter((f) => f.severity === 'error');
const errorLines = (out: string): string[] => out.split('\n').filter((l) => l.startsWith('error'));
const sha = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sidebarOf = (dir: string): string[] =>
   fs.readFileSync(path.join(dir, 'site', 'content', '_sidebar.md'), 'utf8').split('\n');
const partner = (): string =>
   edited(PARTNER, 'purpose: Independent second opinion', 'purpose: Independent second \xe9 opinion');
const titledRecord = (): string => edited(RECORD, 'title: Adopt the Leji', 'title: Adopt the L\xe9ji');
const bindReviewer = (m: Record<string, unknown>): void => {
   (m.agents as Record<string, string>).reviewer = REVIEW;
};
const review = (purpose: string, body: string): string =>
   `---\nid: reviewer\nname: Reviewer\nrole: reviewer\npurpose: ${purpose}\nrequiredRead:\n  - docs/boot-profile.md\n` +
   `mustAskWhen:\n  - the change would alter a recorded decision\n---\n\n# Reviewer\n\nReads a change before it lands.${body}\n`;

test('two documents, LF and CRLF: each invalid sequence is one U+FFFD in the entry, the hash is the bytes', () => {
   assert.deepEqual([Buffer.from(STRAY, 'latin1').length, Buffer.from(crlf(STRAY), 'latin1').length], [103, 111]);
   const { index, findings } = generated(layer(STRAYS));
   assert.deepEqual(findings, []);
   for (const id of ['stray-lf', 'stray-crlf']) {
      const e = index!.entries.find((x) => x.path === `docs/domain/${id}.md`);
      assert.deepEqual(
         [e?.id, e?.title, e?.summary, e?.tags, e?.contentHash],
         [id, `Stray ${R} bytes`, `Caf${R} terms`, [`bil${R}ling`, 'ok'], 'sha256:672120dded095670'],
      );
   }
   // Well-formed text: the replacement character's three bytes, and none of the documents'.
   const text = serializeIndex(index!);
   const bytes = Buffer.from(text, 'utf8');
   assert.ok(text.isWellFormed());
   assert.ok(bytes.includes(Buffer.from([0xef, 0xbf, 0xbd])) && !bytes.includes(0xff) && !bytes.includes(0xfe));
});

test('two documents, LF and CRLF: `leji index` and then `leji index --check` pass, and neither file moves', async () => {
   const dir = layer(STRAYS);
   assert.equal((await cli(dir, 'index')).code, 0);
   assert.equal((await cli(dir, 'index', '--check')).code, 0);
   for (const [rel, text] of Object.entries(STRAYS)) {
      assert.ok(fs.readFileSync(path.join(dir, rel)).equals(Buffer.from(text, 'latin1')), rel);
   }
});

// Each document's first heading holds the bytes, and the generator's title shows how many
// U+FFFD they become. The last three files end inside a sequence.
const DECODE: [string, string][] = [
   ['# a\xff\xfeb\n', `a${R}${R}b`],
   ['# a\xe9b\n', `a${R}b`],
   ['# a\xe9\xe8b\n', `a${R}${R}b`],
   ['# a\xe2\x80 b\n', `a${R} b`],
   ['# a\xe0\xa0b\n', `a${R}b`],
   ['# a\xf0\x9f\x98b\n', `a${R}b`],
   ['# a\xed\xa0\x80b\n', `a${R}${R}${R}b`],
   ['# a\xc0\xafb\n', `a${R}${R}b`],
   ['# a\xf4\x90\x80\x80b\n', `a${R}${R}${R}${R}b`],
   ['# a\xe2\x82', `a${R}`],
   ['# a\xf0\x9f\x98', `a${R}`],
   ['# a\xc3', `a${R}`],
];

test('the decode table: the title the index generator takes from each of the twelve headings', () => {
   const rel = (i: number): string => `docs/domain/row-${i + 1}.md`;
   const { index } = generated(layer(Object.fromEntries(DECODE.map(([text], i) => [rel(i), text]))));
   const titles = DECODE.map((_, i) => index!.entries.find((e) => e.path === rel(i))?.title);
   assert.deepEqual(
      titles,
      DECODE.map(([, title]) => title),
   );
});

test('an agent profile and a decision record: the two scans read U+FFFD into the frontmatter and report nothing', () => {
   const dir = layer({ [PARTNER]: partner() + '\xff\xfe\n', [RECORD]: titledRecord() + '\xff\xfe\n' });
   const { manifest } = loadManifest(dir);
   const profile = scanAgentProfiles(dir, manifest!).find((p) => p.relPath === PARTNER);
   const record = scanDecisionRecords(dir, manifest!).find((p) => p.relPath === RECORD);
   const purpose = `Independent second ${R} opinion on copy, design calls, and judgment questions.`;
   assert.deepEqual([profile?.frontmatter?.purpose, profile?.findings], [purpose, []]);
   assert.deepEqual([record?.frontmatter?.title, record?.findings], [`Adopt the L${R}ji context layer`, []]);
});

test('an index file: its prose is read, and an entry spelled with such a byte is named with U+FFFD', () => {
   const domainIndex = 'docs/context/domain.md';
   const listed = '```leji-index\n- path: docs/domain/\n';
   const dir = layer({
      [domainIndex]: edited(domainIndex, listed, `Prose \xff\xfe.\n\n${listed}- path: docs/domain/gloss\xffary.md\n`),
   });
   const missing = `entry "docs/domain/gloss${R}ary.md" does not exist`;
   assert.deepEqual(rows(generated(dir).findings), [['index-entry-missing', domainIndex, missing]]);
   // Every other entry resolves: the documents are the ones the unedited example gives.
   const paths = (d: string): string[] => generated(d).index!.entries.map((e) => e.path);
   assert.deepEqual(paths(dir), paths(layer({})));
});

for (const [name, target] of TARGETS) {
   const bytesDoc = `# Bytes\n\n[x](./mis${target}sing.md)\n`;
   const unresolved = `./mis${R}sing.md`;
   const message = `link target "${unresolved}" does not resolve`;

   test(`the commands on a layer of these documents, a link target holding ${name}: one error, quoted with U+FFFD`, async () => {
      const dir = layer({ ...STRAYS, 'docs/domain/bytes.md': bytesDoc, 'docs/domain/titled.md': TITLED });
      assert.equal((await cli(dir, 'index')).code, 0);
      const validate = await cli(dir, 'validate');
      assert.equal(validate.code, 1);
      assert.deepEqual(errorLines(validate.out), [`error   link-unresolved docs/domain/bytes.md:3: ${message}`]);
      assert.ok(validate.out.isWellFormed());
      assert.equal((await cli(dir, 'validate', '--content')).code, 1);
      assert.deepEqual(await cli(dir, 'conformance'), await conformanceOfTheExample());
      assert.equal((await cli(dir, 'export', '--out', 'site')).code, 0);
   });

   for (const present of [true, false]) {
      test(`the link gate, a target holding ${name}, a file of the decoded name ${present ? 'present' : 'absent'}`, async () => {
         const files: Record<string, string> = { 'docs/domain/bytes.md': bytesDoc };
         if (present) files[`docs/domain/mis${R}sing.md`] = '# Present\n';
         const dir = layer(files);
         assert.equal((await cli(dir, 'index')).code, 0);
         const found = errors(dir).map((f) => [f.rule, f.path, f.line, f.message, f.construct]);
         assert.deepEqual(found, present ? [] : [['link-unresolved', 'docs/domain/bytes.md', 3, message, unresolved]]);
      });
   }
}

test('the actor check: an actor-backed profile with U+FFFD in its purpose still declares invocation', () => {
   const dir = layer({ [PARTNER]: partner() }, (m) => {
      m.actors = { codex: { roles: ['thought-partner'], commands: { 'thought-partner': 'codex exec <prompt>' } } };
   });
   const message =
      'role "thought-partner" is actor-backed, but its profile also declares invocation; ' +
      'declare the command in one place';
   assert.deepEqual(rows(errors(dir)), [['actor-profile-invocation', PARTNER, message]]);
   const profile = scanAgentProfiles(dir, loadManifest(dir).manifest!).find((p) => p.relPath === PARTNER);
   assert.deepEqual(profile?.findings, []);
});

test('the agents-map check: a bound profile outside the profiles directory, such bytes in its frontmatter or body', async () => {
   for (const text of [review('Reads a \xe9 change.', ''), review('Reads a change.', ' \xff')]) {
      const dir = layer({ [REVIEW]: text }, bindReviewer);
      assert.equal((await cli(dir, 'index')).code, 0);
      assert.deepEqual(errors(dir), []);
   }
});

test('the agents-map check: recovered frontmatter missing two lists gives the schema errors, in each command', async () => {
   const text = '---\nid: reviewer\nname: Reviewer\nrole: reviewer\npurpose: Reads a \xe9 change.\n---\n\n# Reviewer\n';
   const dir = layer({ [REVIEW]: text }, bindReviewer);
   assert.equal((await cli(dir, 'index')).code, 0);
   const schema = ['mustAskWhen', 'requiredRead'].map(
      (p) => `error   profile-frontmatter ${REVIEW}: (root) is missing required property "${p}"`,
   );
   for (const argv of [['validate'], ['validate', '--content']]) {
      const r = await cli(dir, ...argv);
      assert.deepEqual([r.code, errorLines(r.out)], [1, schema], argv.join(' '));
   }
   assert.deepEqual(await cli(dir, 'conformance'), await conformanceOfTheExample());
   assert.equal((await cli(dir, 'export', '--out', 'site')).code, 0);
});

for (const [name, line, rule, message] of [
   ['c', 'id: bad\xe9id', 'id-pattern', `derived id "bad${R}id" is not lowercase-hyphen`],
   ['k', 'kind: rec\xe9ord', 'kind-invalid', `frontmatter kind must be intent or record; got "rec${R}ord"`],
] as const) {
   test(`recovered frontmatter: \`leji index\` reports ${rule} with U+FFFD and writes nothing`, async () => {
      const rel = `docs/domain/${name}.md`;
      const dir = layer({ [rel]: `---\n${line}\n---\n\n# Recovered\n` });
      const stored = sha(path.join(dir, INDEX));
      assert.deepEqual(rows(generated(dir).findings), [[rule, rel, message]]);
      assert.equal((await cli(dir, 'index')).code, 1);
      assert.equal(sha(path.join(dir, INDEX)), stored);
   });
}

// The stored index gives each document the id its file name gives it, as an index written
// without reading the declaration does; then one declares the other's id. The finding falls
// on whichever comes second in path order, and removing the declaration works in either.
for (const { declarer, holder, id, on } of [
   { declarer: 'a', holder: 'b', id: 'b', on: 'b' },
   { declarer: 'z', holder: 'a', id: 'a', on: 'z' },
]) {
   test(`the stored-id collision, the declaring document ${declarer}.md, ${on === holder ? 'first' : 'second'} in path order`, async () => {
      const doc = (name: string): string => `docs/domain/${name}.md`;
      const dir = layer({ [doc(holder)]: `# ${holder}\n` });
      const file = path.join(dir, doc(declarer));
      const declare = (line: string): void =>
         fs.writeFileSync(file, `---\n${line}summary: Caf\xe9 terms\n---\n\n# ${declarer}\n`, 'latin1');
      declare('');
      assert.equal((await cli(dir, 'index')).code, 0);
      declare(`id: ${id}\n`);
      const stored = sha(path.join(dir, INDEX));
      const taken = `index id "${id}" already used by ${doc('a')}`;
      assert.deepEqual(rows(generated(dir).findings), [['id-duplicate', doc(on), taken]]);
      assert.equal((await cli(dir, 'index')).code, 1);
      assert.equal(sha(path.join(dir, INDEX)), stored);
      declare('');
      assert.equal((await cli(dir, 'index')).code, 0);
      const written = fs.readFileSync(path.join(dir, INDEX), 'utf8');
      const ids = new Map((JSON.parse(written).entries as { path: string; id: string }[]).map((e) => [e.path, e.id]));
      assert.deepEqual([ids.get(doc(declarer)), ids.get(doc(holder))], [declarer, holder]);
   });
}

test("the viewer's labels: a declared title holding such a byte reads with U+FFFD", async () => {
   const dir = layer({ 'docs/domain/titled.md': TITLED, [RECORD]: titledRecord() });
   assert.equal(generated(dir).index!.entries.find((e) => e.path === 'docs/domain/titled.md')?.title, `Fran${R}ais`);
   assert.equal((await cli(dir, 'index')).code, 0);
   assert.equal((await cli(dir, 'export', '--out', 'site')).code, 0);
   const sidebar = sidebarOf(dir);
   assert.ok(sidebar.includes(`  - [Fran${R}ais](/domain/titled.md)`));
   assert.ok(sidebar.includes(`  - [0001. Adopt the L${R}ji context layer](/decisions/0001-adopt-leji.md)`));
});

test('a document that is valid UTF-8 reads exactly as written, LF and CRLF', async () => {
   const words = 'Caf\xe9 \u{2014} \u{1F600}';
   const tag = 'caf\xe9\u{2014}\u{1F600}';
   const valid = `---\ntitle: ${words}\nsummary: ${words}\ntags: [${tag}, ok]\n---\n\n# ${words}\n`;
   const ids = ['valid-lf', 'valid-crlf'];
   const dir = layer({
      'docs/domain/valid-lf.md': Buffer.from(valid, 'utf8'),
      'docs/domain/valid-crlf.md': Buffer.from(crlf(valid), 'utf8'),
   });
   const { index } = generated(dir);
   for (const id of ids) {
      const e = index!.entries.find((x) => x.path === `docs/domain/${id}.md`);
      assert.deepEqual([e?.title, e?.summary, e?.tags], [words, words, [tag, 'ok']]);
   }
   assert.ok(!serializeIndex(index!).includes(R));
   assert.equal((await cli(dir, 'index')).code, 0);
   assert.equal((await cli(dir, 'export', '--out', 'site')).code, 0);
   for (const id of ids) assert.ok(sidebarOf(dir).includes(`  - [${words}](/domain/${id}.md)`), id);
});
