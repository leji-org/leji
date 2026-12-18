import { strict as assert } from 'node:assert';
import { isUtf8 } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { copyTree } from './helpers/copytree.ts';

// A file name holding a byte that is not UTF-8. The SDK carries such a name as a string
// in which each such byte is the code unit U+DC00 plus the byte: a filesystem call and a
// sort see the bytes, and a writer of text sees U+FFFD, one for each such byte. The
// vectors in `fixtures/name-bytes/vectors.json` hold the names as hexadecimal, since no
// such name can be committed, and run on every platform. The cases that create such a
// file run where the platform accepts the name, and skip with the platform's reason
// elsewhere. The CLI runs as a child, so its output is compared as the bytes it wrote.
// The Python and Go ports carry the same vectors.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(testDir, '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');
const srcDir = path.join(pkgRoot, 'src');
const CLI = path.join(pkgRoot, 'dist', 'cli.js');
const EXAMPLE = path.join(repoRoot, 'examples', 'monorepo');
const WINDOWS = process.platform === 'win32';
const POSIX_ONLY = WINDOWS ? 'on Windows the filesystem module is the runtime one' : false;
/** The replacement character. */
const R = '\u{FFFD}';
/** U+00E9, whose UTF-8 bytes are `c3 a9`. */
const E = '\u{E9}';

interface Vectors {
   names: { hex: string; utf8: boolean; carried: string[]; shown: string }[];
   notNames: { codePoints: string[]; hex: string; refused: boolean; shownCodePoints: string[] }[];
}

const VECTORS = JSON.parse(
   fs.readFileSync(path.join(repoRoot, 'fixtures', 'name-bytes', 'vectors.json'), 'utf8'),
) as Vectors;

const fromCodePoints = (points: string[]): string => String.fromCodePoint(...points.map((p) => parseInt(p, 16)));

// The modules under test are loaded when a case runs, so a build without them fails
// each case that reads them rather than the whole file.
type DiskName = typeof import('../dist/lib/diskname.js');
const diskname = (): Promise<DiskName> => import('../dist/lib/diskname.js') as Promise<DiskName>;
const diskfs = async (): Promise<typeof fs> =>
   ((await import('../dist/lib/diskfs.js')) as { default: typeof fs }).default;

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpdir(prefix: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
   temps.push(dir);
   return dir;
}

/** `rel`, a POSIX path that may hold bytes, under `dir`: the path the runtime takes
 * without decoding it. */
function under(dir: string, rel: Buffer | string): Buffer {
   return Buffer.concat([Buffer.from(dir), Buffer.from(path.sep), typeof rel === 'string' ? Buffer.from(rel) : rel]);
}

const b = (...parts: (string | number[])[]): Buffer => Buffer.concat(parts.map((p) => Buffer.from(p)));

/** Null where the platform accepts a name holding the byte 0x9B, otherwise its reason. */
const NAME_REFUSED: string | null = (() => {
   const dir = tmpdir('leji-disk-names-platform-');
   try {
      fs.writeFileSync(under(dir, b('a', [0x9b])), '');
      return null;
   } catch (e) {
      return `the platform refuses a name that is not valid UTF-8 (${(e as NodeJS.ErrnoException).code ?? String(e)})`;
   }
})();
const NAME_ACCEPTED = NAME_REFUSED === null ? false : NAME_REFUSED;

/** Whether git can make the commits the dated cases need. */
const GIT_MISSING: string | false = (() => {
   try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
      return false;
   } catch {
      return 'git is not on the path';
   }
})();

const DOC = (title: string): string => `---\nsummary: ${title}.\n---\n\n# ${title}\n\nA document.\n`;
const BOGUS = '---\nkind: bogus\n---\n\n# A\n';
const NAME = b('docs/domain/a', [0x9b], '[2J.md');
const TWIN = b('docs/domain/a', [0xef, 0xbf, 0xbd], '[2J.md');
const COMMITTED = '2021-03-04';

/** A copy of the example layer with `files` written under their names as bytes, and,
 * with `commit`, the whole tree committed on a pinned date. */
function layer(files: [Buffer, string][], commit = false): string {
   const dir = tmpdir('leji-disk-names-');
   copyTree(EXAMPLE, dir);
   for (const [rel, text] of files) fs.writeFileSync(under(dir, rel), text);
   if (commit) {
      const at = `${COMMITTED}T05:06:07Z`;
      const env = { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
      const id = ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
      execFileSync('git', ['init', '-q', dir], { env, stdio: 'ignore' });
      execFileSync('git', ['-C', dir, ...id, 'add', '-A'], { env, stdio: 'ignore' });
      execFileSync('git', ['-C', dir, ...id, 'commit', '-qm', 'layer'], { env, stdio: 'ignore' });
   }
   return dir;
}

/** The CLI run as a child in `dir`, its output as the bytes it wrote. */
function cli(dir: string, args: string[]): { code: number | null; stdout: Buffer; stderr: Buffer } {
   const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: { ...process.env, LEJI_NO_LOCAL: '1' } });
   return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Output that is valid UTF-8 and holds no C1 control: what a terminal can be sent. */
function assertTerminalSafe(bytes: Buffer, what: string): void {
   assert.ok(isUtf8(bytes), `${what} is valid UTF-8`);
   assert.doesNotMatch(bytes.toString('utf8'), /[\u0080-\u009f]/, `${what} holds no C1 control`);
   assert.doesNotMatch(bytes.toString('utf8'), /\\ud[c-f][0-9a-f]{2}/i, `${what} holds no escaped surrogate`);
}

/** The lines of `out` that start with `prefix`. */
const linesOf = (out: Buffer, prefix: string): string[] =>
   out
      .toString('utf8')
      .split('\n')
      .filter((l) => l.startsWith(prefix));

test('the vectors: a name read from disk is carried, converted back, ordered and shown as the vector file says', async () => {
   const { diskBytes, diskPath, jsonText, nameFromDisk, shownName } = await diskname();
   const { byteCompare } = (await import('../dist/lib/text.js')) as { byteCompare: (a: string, b: string) => number };
   for (const v of VECTORS.names) {
      const bytes = Buffer.from(v.hex, 'hex');
      const carried = fromCodePoints(v.carried);
      assert.equal(isUtf8(bytes), v.utf8, `${v.hex}: valid UTF-8`);
      assert.equal(nameFromDisk(bytes), carried, `${v.hex}: the carried form`);
      assert.equal(nameFromDisk(carried), carried, `${v.hex}: a string is taken as it is`);
      assert.deepEqual(diskBytes(carried), bytes, `${v.hex}: the bytes back`);
      const handed = diskPath(carried);
      if (v.utf8) assert.equal(handed, carried, `${v.hex}: a well-formed name is handed on as it is`);
      else assert.deepEqual(handed, bytes, `${v.hex}: a carried name is handed on as its bytes`);
      assert.equal(shownName(carried), v.shown, `${v.hex}: what a writer shows`);
      assert.equal(jsonText(carried), JSON.stringify(v.shown), `${v.hex}: what JSON shows`);
      assert.equal(jsonText({ [carried]: [carried] }), JSON.stringify({ [v.shown]: [v.shown] }), `${v.hex}: as a key`);
   }
   const sorted = VECTORS.names.map((v) => fromCodePoints(v.carried)).sort(byteCompare);
   const byBytes = VECTORS.names.map((v) => Buffer.from(v.hex, 'hex')).sort(Buffer.compare);
   assert.deepEqual(
      sorted.map((s) => diskBytes(s).toString('hex')),
      byBytes.map((x) => x.toString('hex')),
      'names order by their bytes on disk',
   );
});

test('the vectors: a string from text that does not read back as itself is refused, and shown as the file says', async () => {
   const { diskBytes, diskPath, shownName } = await diskname();
   for (const v of VECTORS.notNames) {
      const text = fromCodePoints(v.codePoints);
      assert.equal(diskBytes(text).toString('hex'), v.hex, `${v.codePoints.join(' ')}: its bytes`);
      assert.equal(
         shownName(text),
         fromCodePoints(v.shownCodePoints),
         `${v.codePoints.join(' ')}: what a writer shows`,
      );
      if (v.refused) {
         assert.throws(() => diskPath(text), { code: 'ENOENT' }, `${v.codePoints.join(' ')}: refused`);
      } else {
         assert.doesNotThrow(() => diskPath(text));
      }
   }
   // A backslash of the text's own is never read as the start of an escape.
   const { jsonText } = await diskname();
   assert.equal(jsonText('\\udc9b'), JSON.stringify('\\udc9b'));
   assert.equal(jsonText('\\\udc9b'), JSON.stringify(`\\${R}`));
});

/** Every module specifier a source file imports or re-exports, statically or not. */
function specifiers(file: string): string[] {
   const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
   const found: string[] = [];
   const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
         if (ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
      }
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
         const e = node.moduleReference.expression;
         if (ts.isStringLiteral(e)) found.push(e.text);
      }
      if (ts.isCallExpression(node)) {
         const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
         const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
         const arg = node.arguments[0];
         if ((isRequire || isImport) && arg !== undefined && ts.isStringLiteralLike(arg)) found.push(arg.text);
      }
      ts.forEachChild(node, visit);
   };
   visit(source);
   return found;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
   for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) sourceFiles(abs, out);
      else if (entry.name.endsWith('.ts')) out.push(abs);
   }
   return out;
}

test('no source file but lib/diskfs.ts imports node:fs or node:fs/promises', () => {
   const fsModules = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
   const importers = sourceFiles(srcDir)
      .filter((file) => specifiers(file).some((s) => fsModules.has(s)))
      .map((file) => path.relative(srcDir, file).split(path.sep).join('/'))
      .sort();
   assert.deepEqual(importers, ['lib/diskfs.ts']);
});

test('a replacement of a node:fs function is observed through lib/diskfs.ts', async () => {
   const disk = await diskfs();
   const runtime = (await import('node:fs')).default;
   const dir = tmpdir('leji-disk-names-observed-');
   const seen = mock.method(runtime, 'lstatSync');
   try {
      disk.lstatSync(dir);
      assert.equal(seen.mock.callCount(), 1);
      assert.equal(seen.mock.calls[0]!.arguments[0], dir, 'a well-formed path is handed on as it is');
   } finally {
      seen.mock.restore();
   }
});

test('every wrapper kind refuses a path that does not read back as itself', { skip: POSIX_ONLY }, async () => {
   const disk = await diskfs();
   const dir = tmpdir('leji-disk-names-refused-');
   // U+DCC3 U+DCA9 spells the bytes of U+00E9, and the runtime's own encoding would make each
   // a U+FFFD: both names stand, and neither may be reached.
   const spelled = 'x\udcc3\udca9';
   for (const name of [`x${E}`, `x${R}${R}`]) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'f.txt'), 'keep\n');
      fs.symlinkSync('f.txt', path.join(dir, name, 'l'));
   }
   const refused = path.join(dir, spelled);
   const enoent = { code: 'ENOENT' };
   const before = fs.readdirSync(dir).sort();
   // A path read, a path followed, a stat and a descriptor open.
   assert.throws(() => disk.readFileSync(path.join(refused, 'f.txt')), enoent, 'a read');
   assert.throws(() => disk.statSync(refused), enoent, 'a stat');
   assert.throws(() => disk.lstatSync(refused), enoent, 'an lstat');
   assert.throws(() => disk.openSync(path.join(refused, 'f.txt'), 'r'), enoent, 'an open');
   // Asked to answer an absent entry without throwing, it does.
   assert.equal(disk.existsSync(refused), false, 'existsSync');
   assert.equal(disk.lstatSync(refused, { throwIfNoEntry: false }), undefined, 'lstat, absent allowed');
   assert.equal(disk.statSync(refused, { throwIfNoEntry: false }), undefined, 'stat, absent allowed');
   // The functions that hand back names.
   assert.throws(() => disk.readdirSync(refused), enoent, 'a listing');
   assert.throws(() => disk.readdirSync(refused, { withFileTypes: true }), enoent, 'a typed listing');
   assert.throws(() => disk.opendirSync(refused), enoent, 'a directory handle');
   assert.throws(() => disk.readlinkSync(path.join(refused, 'l')), enoent, 'a link read');
   assert.throws(() => disk.realpathSync(refused), enoent, 'a resolved path');
   assert.throws(() => disk.realpathSync.native(refused), enoent, 'a resolved path, natively');
   // The writes: one path, two paths, and file content.
   assert.throws(() => disk.mkdirSync(path.join(refused, 'n'), { recursive: true }), enoent, 'a directory made');
   assert.throws(() => disk.writeFileSync(path.join(refused, 'n.txt'), 'x'), enoent, 'a file written');
   assert.throws(() => disk.rmSync(refused, { recursive: true }), enoent, 'a removal');
   assert.equal(disk.rmSync(refused, { recursive: true, force: true }), undefined, 'a removal, absent allowed');
   assert.throws(() => disk.renameSync(path.join(dir, `x${E}`), refused), enoent, 'a rename to it');
   assert.throws(() => disk.renameSync(refused, path.join(dir, 'moved')), enoent, 'a rename from it');
   assert.throws(() => disk.symlinkSync('f.txt', refused), enoent, 'a link made');
   assert.deepEqual(fs.readdirSync(dir).sort(), before, 'nothing was made, moved or removed');
   for (const name of [`x${E}`, `x${R}${R}`]) {
      assert.equal(fs.readFileSync(path.join(dir, name, 'f.txt'), 'utf8'), 'keep\n', `${name} stands as found`);
   }
   // File content that is not well-formed is written as its carried bytes.
   const content = path.join(dir, 'content.txt');
   disk.writeFileSync(content, `a\udc9b\ud800\n`);
   assert.equal(fs.readFileSync(content).toString('hex'), '619befbfbd0a', 'content as its carried bytes');
   // A caller that asks for bytes gets the runtime's own.
   assert.ok(
      disk.readdirSync(dir, { encoding: 'buffer' }).every((n) => Buffer.isBuffer(n)),
      'bytes asked for',
   );
});

test('packageEntry: a bin that does not read back as itself names no entry', { skip: POSIX_ONLY }, async () => {
   const { resolveLocalCli } = (await import('../dist/lib/localcli.js')) as {
      resolveLocalCli: (argv: string[], env: NodeJS.ProcessEnv, platform: string, self: string) => { kind: string };
   };
   const dir = tmpdir('leji-disk-names-bin-');
   fs.cpSync(path.join(repoRoot, 'fixtures', 'handoff', 'node-eligible'), dir, { recursive: true });
   const pkgDir = path.join(dir, 'node_modules', '@leji-org', 'leji');
   fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
   // The two names the bin's text could be taken for: its spelled bytes, and the runtime's
   // own encoding of it.
   for (const name of [`cli${E}.js`, `cli${R}${R}.js`, 'cli.js']) {
      fs.writeFileSync(path.join(pkgDir, 'dist', name), '#!/usr/bin/env node\n', { mode: 0o755 });
   }
   const handoff = (bin: string): string => {
      fs.writeFileSync(
         path.join(pkgDir, 'package.json'),
         JSON.stringify({ name: '@leji-org/leji', version: '1.4.0', bin: { leji: bin } }),
      );
      const self = path.join(os.tmpdir(), 'leji-not-the-running-entry.js');
      return resolveLocalCli(['validate', '--root', dir], {}, 'win32', self).kind;
   };
   assert.equal(handoff('dist/cli.js'), 'handoff', 'the fixture hands off to a bin that names a file');
   assert.equal(handoff('dist/cli\udcc3\udca9.js'), 'none', 'a bin that does not read back as itself names none');
});

test(
   'every reading function gives a name read from disk in its carried form',
   { skip: NAME_ACCEPTED || POSIX_ONLY },
   async () => {
      const disk = await diskfs();
      const dir = tmpdir('leji-disk-names-read-');
      const name = 'a\udc9b[2J';
      fs.writeFileSync(under(dir, b('a', [0x9b], '[2J')), 'bytes\n');
      fs.writeFileSync(path.join(dir, `a${R}[2J`), 'twin\n');
      fs.symlinkSync(b('a', [0x9b], '[2J'), under(dir, 'l'));
      assert.deepEqual(disk.readdirSync(dir).sort(), [name, `a${R}[2J`, 'l'].sort(), 'a listing');
      const typed = disk.readdirSync(dir, { withFileTypes: true });
      assert.ok(
         typed.some((d) => d.name === name && d.isFile() && d.parentPath === dir),
         'a typed listing keeps its type and its directory',
      );
      const handle = disk.opendirSync(dir);
      const opened: string[] = [];
      try {
         for (let d = handle.readSync(); d !== null; d = handle.readSync()) opened.push(d.name);
      } finally {
         handle.closeSync();
      }
      assert.deepEqual(opened.sort(), [name, `a${R}[2J`, 'l'].sort(), 'a directory handle');
      assert.equal(disk.readlinkSync(path.join(dir, 'l')), name, 'a link read');
      const real = disk.realpathSync.native(dir);
      assert.equal(disk.realpathSync.native(path.join(dir, 'l')), path.join(real, name), 'a resolved path');
      assert.equal(disk.readFileSync(path.join(dir, name), 'utf8'), 'bytes\n', 'the name opens the file on disk');
      assert.equal(disk.readFileSync(path.join(dir, `a${R}[2J`), 'utf8'), 'twin\n', 'and its twin opens its own');
      disk.writeFileSync(path.join(dir, 'b\udcff'), 'made\n');
      assert.equal(fs.readFileSync(under(dir, b('b', [0xff]))).toString(), 'made\n', 'a write makes the name on disk');
      disk.rmSync(path.join(dir, name));
      assert.equal(fs.existsSync(under(dir, b('a', [0x9b], '[2J'))), false, 'a removal removes it');
   },
);

test(
   'validate: a document under such a name exits 1, and every line names it with U+FFFD',
   { skip: NAME_ACCEPTED },
   () => {
      const dir = layer([[NAME, BOGUS]]);
      const text = cli(dir, ['validate']);
      assert.equal(text.code, 1, `the exit status; stderr: ${text.stderr.toString()}`);
      assert.deepEqual(linesOf(text.stdout, 'error   kind-invalid '), [
         `error   kind-invalid docs/domain/a${R}[2J.md: frontmatter kind must be intent or record; got "bogus"`,
      ]);
      assertTerminalSafe(text.stdout, 'standard output');
      assertTerminalSafe(text.stderr, 'standard error');
      const json = cli(dir, ['validate', '--json']);
      assert.equal(json.code, 1, 'the exit status under --json');
      assertTerminalSafe(json.stdout, 'the --json document');
      const doc = JSON.parse(json.stdout.toString('utf8')) as { findings: { rule: string; path?: string }[] };
      assert.deepEqual(
         doc.findings.filter((f) => f.rule === 'kind-invalid').map((f) => f.path),
         [`docs/domain/a${R}[2J.md`],
      );
   },
);

test('validate: six names differing in such bytes are six findings, in byte order', { skip: NAME_ACCEPTED }, () => {
   const dir = layer([
      [b('docs/domain/o', [0x9b], '.md'), BOGUS],
      [b('docs/domain/o', [0xc3, 0xa9], '.md'), BOGUS],
      [b('docs/domain/o', [0xef, 0xbf, 0xbd], '.md'), BOGUS],
      [b('docs/domain/oz.md'), BOGUS],
      [b('docs/domain/o', [0xf0, 0x9f, 0x98, 0x80], '.md'), BOGUS],
      [b('docs/domain/o', [0xe2, 0x82], '.md'), BOGUS],
   ]);
   const r = cli(dir, ['validate']);
   assert.equal(r.code, 1, `the exit status; stderr: ${r.stderr.toString()}`);
   const shown = ['oz', `o${R}`, `o${E}`, `o${R}${R}`, `o${R}`, 'o\u{1F600}'];
   assert.deepEqual(
      linesOf(r.stdout, 'error   kind-invalid '),
      shown.map(
         (n) => `error   kind-invalid docs/domain/${n}.md: frontmatter kind must be intent or record; got "bogus"`,
      ),
   );
   assertTerminalSafe(r.stdout, 'standard output');
});

test(
   'index: the entry for such a name, its id, and its commit date; the index then reads current',
   { skip: NAME_ACCEPTED || GIT_MISSING },
   () => {
      const dir = layer([[NAME, DOC('A')]], true);
      const r = cli(dir, ['index']);
      assert.equal(r.code, 0, `the exit status; stderr: ${r.stderr.toString()}`);
      const written = fs.readFileSync(path.join(dir, 'docs', 'context-index.json'));
      assert.ok(isUtf8(written), 'the index is valid UTF-8');
      const index = JSON.parse(written.toString('utf8')) as {
         entries: { id: string; path: string; lastModified: string }[];
      };
      const entry = index.entries.find((e) => e.id === 'a-2j');
      assert.ok(entry !== undefined, 'the entry is written under the id the name gives');
      assert.equal(entry.path, `docs/domain/a${R}[2J.md`);
      assert.equal(entry.lastModified, COMMITTED, 'the date git gives for the name on disk');
      assert.equal(index.entries.length, 4, 'every document is one entry');
      assert.equal(cli(dir, ['index', '--check']).code, 0, 'index --check');
      assert.equal(cli(dir, ['validate']).code, 0, 'validate');
      for (const args of [['conformance'], ['status'], ['status', '--json'], ['freshness']]) {
         const run = cli(dir, args);
         assert.equal(run.code, 0, `${args.join(' ')}: the exit status; stderr: ${run.stderr.toString()}`);
         assertTerminalSafe(run.stdout, `${args.join(' ')}: standard output`);
      }
   },
);

test('index: twins, a byte and U+FFFD itself, are two documents with one path string', { skip: NAME_ACCEPTED }, () => {
   const dir = layer([
      [NAME, DOC('Byte')],
      [TWIN, DOC('Replacement')],
   ]);
   const r = cli(dir, ['index']);
   assert.equal(r.code, 0, `the exit status; stderr: ${r.stderr.toString()}`);
   const index = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'context-index.json'), 'utf8')) as {
      entries: { id: string; path: string; title: string }[];
   };
   const twins = index.entries.filter((e) => e.path === `docs/domain/a${R}[2J.md`);
   assert.deepEqual(
      twins.map((e) => [e.id, e.title]),
      [
         ['a-2j', 'Byte'],
         ['domain-a-2j', 'Replacement'],
      ],
      'two entries, in the order of their bytes',
   );
   assert.equal(cli(dir, ['validate']).code, 0, 'validate');
});

test(
   'index --check: an index just written reads current where names differ past such a byte, twins included',
   { skip: NAME_ACCEPTED },
   () => {
      // In bytes a<80> comes before a<c3 a9>; shown, a<ef bf bd> comes after it.
      const dir = layer([
         [b('docs/domain/a', [0x80], '.md'), DOC('Byte')],
         [b(`docs/domain/a${E}.md`), DOC('Accent')],
         [NAME, DOC('Twin byte')],
         [TWIN, DOC('Twin replacement')],
      ]);
      const r = cli(dir, ['index']);
      assert.equal(r.code, 0, `index: the exit status; stderr: ${r.stderr.toString()}`);
      const check = cli(dir, ['index', '--check']);
      assert.equal(check.code, 0, `index --check: the exit status; stdout: ${check.stdout.toString()}`);
   },
);

test('view: the live index shows such a name with U+FFFD', { skip: NAME_ACCEPTED }, async () => {
   const dir = layer([[NAME, DOC('A')]]);
   const sdk = (await import('../dist/index.js')) as typeof import('../dist/index.js');
   const { manifest } = sdk.loadManifest(dir);
   assert.ok(manifest);
   const server = await sdk.serveViewer(dir, 0, manifest.rootPath);
   try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/content/context-index.json`);
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(res.status, 200, 'the status');
      assertTerminalSafe(body, 'the served index');
      const index = JSON.parse(body.toString('utf8')) as { entries: { path: string }[] };
      assert.ok(
         index.entries.some((e) => e.path === `docs/domain/a${R}[2J.md`),
         'the entry names the file with U+FFFD',
      );
   } finally {
      server.close();
   }
});

test('export, twice: the copy under its name on disk, the route list, and the sidebar', { skip: NAME_ACCEPTED }, () => {
   const dir = layer([[NAME, DOC('A')]]);
   assert.equal(cli(dir, ['index']).code, 0, 'index');
   for (const run of ['first', 'second']) {
      const r = cli(dir, ['export', '--out', 'site']);
      assert.equal(r.code, 0, `the ${run} export; stderr: ${r.stderr.toString()}`);
      assertTerminalSafe(r.stdout, `the ${run} export's standard output`);
   }
   const content = path.join(dir, 'site', 'content');
   const listed = fs.readdirSync(path.join(content, 'domain'), { encoding: 'buffer' }).map((n) => n.toString('hex'));
   assert.deepEqual(listed.sort(), [b('a', [0x9b], '[2J.md'), b('glossary.md')].map((n) => n.toString('hex')).sort());
   assert.ok(
      fs.readFileSync(path.join(content, '_routes.json'), 'utf8').includes(`"domain/a${R}[2J.md"`),
      'the route list names it with U+FFFD',
   );
   const sidebar = fs.readFileSync(path.join(content, '_sidebar.md'));
   assert.ok(
      sidebar.includes(b(`  - [A${R}\\[2J](/domain/a`, [0x9b], '[2J.md)\n')),
      'the sidebar labels it with U+FFFD and links the name on disk',
   );
});
