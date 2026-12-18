import { strict as assert } from 'node:assert';
import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
   type AdoptResult,
   buildViewer,
   conformanceReport,
   enteringAdopted,
   loadManifest,
   renderExplain,
   renderWritePlan,
   run,
} from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';

// Lines of text output, outside the findings printer, that carry text taken from the
// repository: the checklist of `leji conformance` and the text `--explain` adds, the
// unindexed, dangling and pending lines of `leji status`, the row `leji mounts status`
// prints for each mount, and the context root `leji init` echoes when it refuses one. A
// terminal obeys a control character it is sent, so each of these writes every control
// character as a finding's line does, in the form `--json` uses, and a line with none
// prints verbatim. Each case runs the CLI in process on a temp copy of an example,
// except the refused root's, which runs it as a process because `init` reads the root
// from its prompts. The Python and Go test files carry the same cases under the same
// names, where a case applies to their CLI.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');
const cli = path.join(pkgRoot, 'dist', 'cli.js');
const HOST_EXAMPLE = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
const MONOREPO_EXAMPLE = path.join(repoRoot, 'examples', 'monorepo');

/** U+0000 to U+001F, U+007F and U+0080 to U+009F: the characters text output escapes. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

// Every context layer here stages under a temporary root of this file's own, so the
// leftover check another test file runs at the same time never sees its staging:
// `mounts status` is among the commands run.
const ownTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-repository-lines-tmp-')));
temps.push(ownTmp);
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = ownTmp;

function layer(example: string): string {
   const dir = fs.mkdtempSync(path.join(ownTmp, 'leji-repository-lines-'));
   copyTree(example, dir);
   return dir;
}

function editManifest(dir: string, edit: (m: Record<string, any>) => void): void {
   const p = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(p, 'utf8'));
   edit(m);
   fs.writeFileSync(p, JSON.stringify(m, null, 2) + '\n');
}

/** The federated host with its one declared mount renamed to `name`, and `drop` removed
 * from the mount. */
function hostWithMount(name: string, drop: string[] = []): string {
   const dir = layer(HOST_EXAMPLE);
   editManifest(dir, (m) => {
      const mount = m.federation.mounts[0];
      mount.name = name;
      for (const key of drop) delete mount[key];
   });
   return dir;
}

/** The monorepo example with its domain index written whole, as committed and then
 * `entries`. Written whole rather than edited in place, so the edit cannot miss. */
function monorepoWithEntries(entries: (string | Buffer)[]): string {
   const dir = layer(MONOREPO_EXAMPLE);
   const parts = [Buffer.from('# \u{1f4d6} Domain\n```leji-index\n- path: docs/domain/\n')];
   for (const entry of entries) parts.push(Buffer.from('- path: '), Buffer.from(entry), Buffer.from('\n'));
   parts.push(Buffer.from('```\n'));
   fs.writeFileSync(path.join(dir, 'docs', 'context', 'domain.md'), Buffer.concat(parts));
   return dir;
}

function writeFile(dir: string, rel: string, text: string): void {
   const at = path.join(dir, rel);
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.writeFileSync(at, text);
}

/** The CLI run in process: the text of its standard output, and that text's lines, as
 * a terminal shows them. */
async function runCli(args: string[]): Promise<{ code: number; stdout: string; lines: string[] }> {
   const written: string[] = [];
   const origLog = console.log;
   console.log = (...a: unknown[]) => {
      written.push(a.join(' '));
   };
   try {
      const code = await run(args);
      const stdout = written.map((l) => `${l}\n`).join('');
      return { code, stdout, lines: stdout.split('\n').slice(0, -1) };
   } finally {
      console.log = origLog;
   }
}

/** The lines that hold a control character. A line's own ending is not part of it. */
const withControl = (lines: string[]): string[] => lines.filter((l) => CONTROL.test(l));

/** The line after the one that reads `header`. */
function lineAfter(lines: string[], header: string): string | undefined {
   const at = lines.indexOf(header);
   assert.ok(at >= 0, `a line reads ${JSON.stringify(header)}`);
   return lines[at + 1];
}

/** How text output writes one code point from U+0000 to U+009F, as the contract states
 * it: the five short forms, `\u` and four lowercase hexadecimal digits for every other
 * control character, and a printable character as it is. */
function written(code: number): string {
   if (code >= 0x20 && code < 0x7f) return String.fromCharCode(code);
   const short: Record<number, string> = { 0x08: '\\b', 0x09: '\\t', 0x0a: '\\n', 0x0c: '\\f', 0x0d: '\\r' };
   return short[code] ?? `\\u${code.toString(16).padStart(4, '0')}`;
}

/** A mount name holding one control character of each kind text output writes. */
const KINDS = 'acme\u001b[2J\tname\nline\u007f\u009bcontext';
const MISSING = 'docs/domain/mis\u001b[31msing.md';
const CATEGORIES =
   'at least domain or system mapped and populated with at least one intent document, plus decisions with a real record';
const INDEX_CURRENT = 'a generated context index, current with the tree';
const ROUTING = 'each mount carries routing metadata: categories, plus topics or requiredWhen';
const ROW_TAIL = ' @ 7d3f2a19c4e8 \u00b7 present: false \u00b7 pin: unknown';
const NO_SOURCE = '   no reachable object store holds the pin (declare a hint, or pass --fetch)';
const UNINDEXED = 'Unindexed (present, in no category index; reference): 1';
const PENDING = 'Pending index entries (governed, not yet in the stored index; run `leji index`): 1';

test('the checklist line: an index entry holding U+001B prints as an escape', async () => {
   const { lines } = await runCli(['conformance', '--root', monorepoWithEntries([MISSING])]);
   const detail = 'entry "docs/domain/mis\\u001b[31msing.md" does not exist';
   assert.ok(lines.includes(`FAIL    [core] ${CATEGORIES}: ${detail}`), lines.join('\n'));
   // Index currency fails on the same entry, and its line carries the same detail.
   assert.ok(lines.includes(`FAIL    [indexed] ${INDEX_CURRENT}: ${detail}`), lines.join('\n'));
   assert.deepEqual(withControl(lines), []);
});

test('the checklist line: a mount name holding a control character of each kind stays one line', async () => {
   // Without its routing fields the mount fails the routing item, whose line quotes its name.
   const dir = hostWithMount(KINDS, ['categories', 'topics', 'requiredWhen']);
   const { lines } = await runCli(['conformance', '--root', dir]);
   assert.ok(
      lines.includes(
         `FAIL    [federated] ${ROUTING}: mount "acme\\u001b[2J\\tname\\nline\\u007f\\u009bcontext" lacks categories and/or topics or requiredWhen`,
      ),
      lines.join('\n'),
   );
   // The checklist ends at the first empty line, and holds one line for each item.
   const json = await runCli(['conformance', '--json', '--root', dir]);
   const { items } = JSON.parse(json.stdout) as { items: unknown[] };
   assert.equal(lines.indexOf(''), items.length);
   assert.deepEqual(withControl(lines), []);
});

test("the explanation: a blocker's detail prints as an escape and the text keeps its own lines", async () => {
   const { lines } = await runCli(['conformance', '--explain', '--root', monorepoWithEntries([MISSING])]);
   const blocker = `   - ${CATEGORIES}: entry "docs/domain/mis\\u001b[31msing.md" does not exist`;
   assert.ok(lines.includes(blocker), lines.join('\n'));
   // The explanation's own line feeds still break its lines: its heading stands alone
   // after an empty line, and its blockers follow it up to the next empty line.
   const at = lines.indexOf('To reach "core":');
   assert.ok(at > 0, 'the explanation names the next level on a line of its own');
   assert.equal(lines[at - 1], '');
   const end = lines.indexOf('', at);
   assert.ok(lines.slice(at + 1, end).includes(blocker));
   assert.ok(lines.slice(at + 1, end).every((l) => l.startsWith('   - ')));
   assert.equal(
      lines[end + 1],
      'Content quality (not a conformance gate): run `leji validate --content` for placeholder and thin-content warnings.',
   );
   assert.deepEqual(withControl(lines), []);
});

test('the dangling line: an index entry holding control characters prints them as escapes', async () => {
   const dir = monorepoWithEntries(['docs/domain/mis\u001b[31m\tsi\u007f\u009bng.md']);
   const { lines } = await runCli(['status', '--root', dir]);
   assert.equal(
      lineAfter(lines, 'Dangling index entries (listed but unresolved): 1'),
      '  docs/context/domain.md: entry "docs/domain/mis\\u001b[31m\\tsi\\u007f\\u009bng.md" does not exist',
   );
   assert.deepEqual(withControl(lines), []);
});

test('the unindexed line: a file name holding U+001B prints as an escape', async (t) => {
   const dir = layer(MONOREPO_EXAMPLE);
   try {
      // No category index lists `docs/notes/`, so the file is unindexed.
      writeFile(dir, 'docs/notes/un\u001b[31mlisted.md', '# Unlisted\n\nA document.\n');
   } catch {
      // Windows refuses a control character in a file name.
      t.skip('this platform refuses U+001B in a file name');
      return;
   }
   const { lines } = await runCli(['status', '--root', dir]);
   assert.equal(lineAfter(lines, UNINDEXED), '  docs/notes/un\\u001b[31mlisted.md');
   assert.deepEqual(withControl(lines), []);
});

test('the pending line: a governed file name holding U+001B prints as an escape', async (t) => {
   const dir = layer(MONOREPO_EXAMPLE);
   try {
      // The domain index lists `docs/domain/`, so the file is governed, and pending until
      // `leji index` runs.
      writeFile(dir, 'docs/domain/un\u001b[31mlisted.md', '# Unlisted\n\nA document.\n');
   } catch {
      // Windows refuses a control character in a file name.
      t.skip('this platform refuses U+001B in a file name');
      return;
   }
   const { lines } = await runCli(['status', '--root', dir]);
   assert.equal(lineAfter(lines, PENDING), '  docs/domain/un\\u001b[31mlisted.md');
   assert.deepEqual(withControl(lines), []);
});

test('the mount row: every control character from U+0000 to U+009F prints in its escape form', async () => {
   const codes = Array.from({ length: 0xa0 }, (_, i) => i);
   // After them, characters that are not control characters, each written as it is: a
   // no-break space, format characters, the two separators, a byte order mark, U+FFFD,
   // a character beyond U+FFFF, a backslash and a quotation mark.
   const rest = '\u00a0\u061c\u200b\u200e\u202e\u2028\u2029\u2066\ufeff\ufffd\u{1f600}\\"';
   const { lines } = await runCli(['mounts', 'status', '--root', hostWithMount(String.fromCharCode(...codes) + rest)]);
   assert.equal(lines[0], codes.map(written).join('') + rest + ROW_TAIL);
   // The row and the reason under it: a line feed in the name does not split the row.
   assert.equal(lines.length, 2);
   assert.equal(lines[1], NO_SOURCE);
   assert.deepEqual(withControl(lines), []);
});

test('a line with no control character prints verbatim', async () => {
   // The federated host as committed.
   const host = await runCli(['mounts', 'status', '--root', layer(HOST_EXAMPLE)]);
   assert.equal(host.stdout, `acme-product-context${ROW_TAIL}\n${NO_SOURCE}\n`);

   // The six characters `\u001b`, a backslash, quotation marks, U+00E9, U+200E, U+202E,
   // U+2066 and U+1F600 are not control characters: each is written as it is, and a
   // backslash is not doubled, on the row and on the checklist line that quotes the name.
   const name = 'acme\\u001b back\\slash "quote" \u00e9\u200e\u202e\u2066\u{1f600}';
   const dir = hostWithMount(name, ['categories']);
   const row = await runCli(['mounts', 'status', '--root', dir]);
   assert.equal(row.lines[0], `${name}${ROW_TAIL}`);
   const checklist = await runCli(['conformance', '--root', dir]);
   assert.ok(
      checklist.lines.includes(
         `FAIL    [federated] ${ROUTING}: mount "${name}" lacks categories and/or topics or requiredWhen`,
      ),
      checklist.lines.join('\n'),
   );

   // The rejected index path shapes: each dangling line keeps its path as written, the
   // backslash included.
   const shapes = monorepoWithEntries(['docs\\bad.md', '/abs/bad.md', '../up/bad.md']);
   const { lines } = await runCli(['status', '--root', shapes]);
   const at = lines.indexOf('Dangling index entries (listed but unresolved): 3');
   assert.ok(at >= 0, lines.join('\n'));
   assert.deepEqual(lines.slice(at + 1, at + 4), [
      '  docs/context/domain.md: line 4: invalid path "docs\\bad.md" (must be a repository-relative POSIX path)',
      '  docs/context/domain.md: line 5: invalid path "/abs/bad.md" (must be a repository-relative POSIX path)',
      '  docs/context/domain.md: line 6: invalid path "../up/bad.md" (must be a repository-relative POSIX path)',
   ]);
});

test('--json is unchanged: a control character keeps its JSON form', async () => {
   const dir = monorepoWithEntries([MISSING]);
   const detail = `entry "${MISSING}" does not exist`;

   const conformance = await runCli(['conformance', '--json', '--root', dir]);
   assert.ok(conformance.stdout.includes('mis\\u001b[31msing.md'), 'the JSON text holds the escape');
   assert.ok(!conformance.stdout.includes('\u001b'), 'the JSON text holds no raw U+001B');
   const { items } = JSON.parse(conformance.stdout) as { items: { id: string; detail?: string }[] };
   assert.equal(items.find((i) => i.id === 'categories')?.detail, detail);

   const status = await runCli(['status', '--json', '--root', dir]);
   assert.ok(status.stdout.includes('mis\\u001b[31msing.md'), 'the JSON text holds the escape');
   assert.ok(!status.stdout.includes('\u001b'), 'the JSON text holds no raw U+001B');
   const { dangling } = JSON.parse(status.stdout) as { dangling: { detail: string }[] };
   assert.deepEqual(
      dangling.map((d) => d.detail),
      [detail],
   );

   const mounts = await runCli(['mounts', 'status', '--json', '--root', hostWithMount(KINDS)]);
   assert.ok(mounts.stdout.includes('acme\\u001b[2J\\tname\\nline'), 'the JSON text holds the escapes');
   assert.ok(!mounts.stdout.includes('\u001b'), 'the JSON text holds no raw U+001B');
   const parsed = JSON.parse(mounts.stdout) as { mounts: { name: string }[] };
   assert.deepEqual(
      parsed.mounts.map((m) => m.name),
      [KINDS],
   );
});

test("the library's explanation is unchanged: renderExplain returns a detail as it is", () => {
   // The text the library returns is read by programs as well as people, so it keeps the
   // detail as the report carries it.
   const text = renderExplain(conformanceReport(monorepoWithEntries([MISSING])));
   assert.ok(text.includes(`   - ${CATEGORIES}: entry "${MISSING}" does not exist`), text);
});

test("a byte that is not UTF-8 from a file's content prints as U+FFFD", async () => {
   const entry = Buffer.concat([Buffer.from('docs/domain/mis'), Buffer.from([0x9b]), Buffer.from('2Jsing.md')]);
   const dir = monorepoWithEntries([entry]);
   const detail = 'entry "docs/domain/mis\ufffd2Jsing.md" does not exist';

   const status = await runCli(['status', '--root', dir]);
   assert.equal(
      lineAfter(status.lines, 'Dangling index entries (listed but unresolved): 1'),
      `  docs/context/domain.md: ${detail}`,
   );
   const conformance = await runCli(['conformance', '--root', dir]);
   assert.ok(conformance.lines.includes(`FAIL    [core] ${CATEGORIES}: ${detail}`), conformance.lines.join('\n'));
   // No character from U+0080 to U+009F stands in standard output, so no byte from 0x80
   // to 0x9F reaches the terminal alone.
   for (const { stdout } of [status, conformance]) assert.doesNotMatch(stdout, /[\u0080-\u009f]/);
});

// --- the context root `leji init` refuses ---

/** `leji init` run as a process into a directory that does not exist yet, the context
 * root answered at the prompt: the result, and whether the directory was created. */
async function initInNewDir(
   root: string,
   flags: string[] = [],
): Promise<{ code: number; stderr: string; created: boolean }> {
   const parent = fs.mkdtempSync(path.join(ownTmp, 'leji-repository-lines-init-'));
   const dir = path.join(parent, 'repo');
   const answers = ['demo-context', 'A demo context layer.', root, 'Jo', 'jo@acme.example', 'y', 'y', 'y', 'y', 'y'];
   const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = execFile(
         process.execPath,
         [cli, 'init', '--dir', dir, ...flags],
         { cwd: parent },
         (error, _out, err) => {
            resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr: err });
         },
      );
      child.stdin!.end(answers.join('\n') + '\n');
   });
   return { code, stderr, created: fs.existsSync(dir) };
}

test('the root echo: a refused context root prints its control characters as escapes', async () => {
   const tail = ` is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab\n`;
   // The root is echoed in JSON's form, which already writes U+0000 to U+001F as escapes;
   // U+007F and U+0080 to U+009F take the same form. U+202E is a format character, not a
   // control character, and is written as it is.
   for (const [root, flags, quoted] of [
      ['ctx\u007f\u009b\u202e #1', [], '"ctx\\u007f\\u009b\u202e #1/"'],
      ['ctx\u007f\u009b\u202e #1', ['--json'], '"ctx\\u007f\\u009b\u202e #1/"'],
      ['c\u001b[2Jt\u0085x #1', [], '"c\\u001b[2Jt\\u0085x #1/"'],
   ] as const) {
      const label = JSON.stringify([root, ...flags]);
      const result = await initInNewDir(root, [...flags]);
      assert.equal(result.stderr, `leji: context root ${quoted}${tail}`, label);
      assert.equal(result.code, 2, label);
      assert.doesNotMatch(result.stderr.slice(0, -1), CONTROL, label);
      assert.equal(result.created, false, label);
   }
});

// --- `leji start` and `leji doctor` on a terminal ---

const HOOKS_PATH = 'git\u001b[31mhooks\u007f\u009b';

/** The monorepo example in a git repository of its own, its hooks path set to
 * `hooksPath` (inside the working tree, so no hook is offered), and its boot profile
 * renamed to `bootName` when one is given. */
function gitLayer(hooksPath: string, bootName?: string): string {
   const dir = layer(MONOREPO_EXAMPLE);
   if (bootName !== undefined) {
      editManifest(dir, (m) => {
         m.bootProfilePath = bootName;
      });
      fs.renameSync(path.join(dir, 'docs', 'boot-profile.md'), path.join(dir, bootName));
   }
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['config', 'core.hooksPath', hooksPath], { cwd: dir });
   return dir;
}

/** A PATH holding git and the stub hosts given, each a `sh` script with that body. */
function stubPath(hosts: Record<string, string> = {}): string {
   const dir = fs.mkdtempSync(path.join(ownTmp, 'leji-repository-lines-path-'));
   for (const [name, body] of Object.entries(hosts)) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
   }
   fs.symlinkSync(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), path.join(dir, 'git'));
   return dir;
}

/** The CLI run in process with `stream` reporting a terminal, and PATH and HOME set for
 * the run; NO_COLOR is unset and TERM is not `dumb`, so a terminal on standard output
 * colors the Setup block. */
async function runOnTerminal(stream: 'stdin' | 'stdout', pathDir: string, args: string[]): ReturnType<typeof runCli> {
   const target = process[stream];
   const tty = Object.getOwnPropertyDescriptor(target, 'isTTY');
   const saved = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NO_COLOR: process.env.NO_COLOR,
      TERM: process.env.TERM,
   };
   Object.defineProperty(target, 'isTTY', { value: true, configurable: true });
   process.env.PATH = pathDir;
   process.env.HOME = fs.mkdtempSync(path.join(ownTmp, 'leji-repository-lines-home-'));
   process.env.TERM = 'xterm';
   delete process.env.NO_COLOR;
   try {
      return await runCli(args);
   } finally {
      if (tty) Object.defineProperty(target, 'isTTY', tty);
      else delete (target as { isTTY?: boolean }).isTTY;
      for (const [key, value] of Object.entries(saved)) {
         if (value === undefined) delete process.env[key];
         else process.env[key] = value;
      }
   }
}

test(
   'the launch line: a boot profile named with control characters prints them as escapes, and the agent is given the name as it is',
   { timeout: 60_000 },
   async () => {
      const name = 'docs/boot\u007f\u009b$x-profile.md';
      const dir = gitLayer('githooks', name);
      const log = path.join(fs.mkdtempSync(path.join(ownTmp, 'leji-repository-lines-log-')), 'launches');
      // The one host reports the server registered, so nothing is offered, and records
      // how many arguments each launch was given and the first of them.
      const hosts = stubPath({ claude: `[ "$1" = mcp ] && exit 0\nprintf '%s|%s\\n' "$#" "$1" >> '${log}'` });
      const { code, lines } = await runOnTerminal('stdin', hosts, ['start', '--root', dir]);
      assert.equal(code, 0, lines.join('\n'));
      const shown =
         process.platform === 'win32'
            ? '"Read ./docs/boot\\u007f\\u009b`$x-profile.md, follow it, and tell me when you\'re ready."'
            : "'Read ./docs/boot\\u007f\\u009b$x-profile.md, follow it, and tell me when you'\\''re ready.'";
      assert.ok(lines.includes(`Starting Claude Code: claude ${shown}`), lines.join('\n'));
      assert.deepEqual(withControl(lines), []);
      assert.equal(fs.readFileSync(log, 'utf8'), `1|Read ./${name}, follow it, and tell me when you're ready.\n`);
   },
);

test('the Setup rows: with color on, the status words keep their color and nothing else is styled', async () => {
   const { code, stdout } = await runOnTerminal('stdout', stubPath(), ['doctor', '--root', gitLayer(HOOKS_PATH)]);
   assert.equal(code, 1, stdout);
   assert.ok(stdout.includes('no leji block in git\\u001b[31mhooks\\u007f\\u009b/pre-commit'), stdout);
   const styled = stdout.match(/\u001b\[(?:32|33|36|2)m(?:ok|you|team|n\/a)\u001b\[0m/g) ?? [];
   assert.equal(styled.length, 4, stdout);
   assert.equal((stdout.match(/\u001b/g) ?? []).length, 8, 'the status words hold every U+001B');
});

// --- the other lines of text output that carry text from the repository ---
//
// The error line that ends a command, and the lines of `mounts hydrate`, `mounts
// locate`, `status`, `freshness`, `route`, `index`, `agent`, `adopt`, `ci` and `export`
// that name a path, a manifest value, frontmatter text or git's configuration. Each
// writes its control characters in the form above, on standard output and standard
// error alike. The Python and Go test files carry the same cases under the same names.

/** A value read from a manifest, frontmatter, git's configuration or a URL. */
const VALUE = '\u001b[2J\u007f\u009b';
const VALUE_SHOWN = '\\u001b[2J\\u007f\\u009b';
/** Part of a name that must exist on disk: every platform the suites run on accepts it. */
const DISK = '\u007f\u009b';
const DISK_SHOWN = '\\u007f\\u009b';

/** The disk fixture, and with U+001B added where this platform accepts that in a name. */
const DISK_NAMES: string[] = (() => {
   const probe = path.join(ownTmp, `probe\u001b${DISK}`);
   try {
      fs.writeFileSync(probe, '');
      fs.rmSync(probe);
      return [DISK, `\u001b${DISK}`];
   } catch {
      return [DISK];
   }
})();

/** Text as a line of text output writes it. */
const shown = (text: string): string =>
   [...text].map((c) => (c.codePointAt(0)! < 0xa0 ? written(c.codePointAt(0)!) : c)).join('');

interface Both {
   code: number;
   stdout: string;
   stderr: string;
   lines: string[];
   errLines: string[];
}

/** The CLI run in process with both streams captured, each as text and as the lines a
 * terminal shows. */
async function runBoth(args: string[]): Promise<Both> {
   const out: string[] = [];
   const err: string[] = [];
   const { log, error } = console;
   const write = process.stderr.write;
   console.log = (...a: unknown[]) => {
      out.push(`${a.join(' ')}\n`);
   };
   console.error = (...a: unknown[]) => {
      err.push(`${a.join(' ')}\n`);
   };
   process.stderr.write = ((chunk: string | Uint8Array) => {
      err.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
   }) as typeof process.stderr.write;
   try {
      const code = await run(args);
      const stdout = out.join('');
      const stderr = err.join('');
      const lines = (text: string): string[] => text.split('\n').slice(0, -1);
      return { code, stdout, stderr, lines: lines(stdout), errLines: lines(stderr) };
   } finally {
      console.log = log;
      console.error = error;
      process.stderr.write = write;
   }
}

/** No line of either stream holds a control character. */
function assertNoControl(r: Both): void {
   assert.deepEqual(withControl(r.lines), [], r.stdout);
   assert.deepEqual(withControl(r.errLines), [], r.stderr);
}

/** The monorepo example whose `.leji/dist` is a link to the directory `name` at the
 * root, holding `files`; null where this platform cannot make the link. */
function distThroughLink(name: string, files: string[]): string | null {
   const dir = layer(MONOREPO_EXAMPLE);
   fs.mkdirSync(path.join(dir, name));
   for (const file of files) fs.writeFileSync(path.join(dir, name, file), 'kept\n');
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   try {
      fs.symlinkSync(path.join('..', name), path.join(dir, '.leji', 'dist'), 'dir');
   } catch {
      return null;
   }
   return dir;
}

/** The monorepo example with one more entry in its stored index, at `entryPath`. */
function monorepoWithStoredEntry(entryPath: string): string {
   const dir = layer(MONOREPO_EXAMPLE);
   const at = path.join(dir, 'docs', 'context-index.json');
   const index = JSON.parse(fs.readFileSync(at, 'utf8'));
   index.entries.push({
      id: 'gone',
      path: entryPath,
      title: 'Gone',
      category: 'domain',
      kind: 'intent',
      lastModified: '2026-06-17',
      contentHash: 'sha256:0000000000000000',
   });
   fs.writeFileSync(at, JSON.stringify(index, null, 2) + '\n');
   return dir;
}

/** The monorepo example in a git repository of its own, with its first commit. */
function committedLayer(): string {
   const dir = layer(MONOREPO_EXAMPLE);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'seed'], {
      cwd: dir,
   });
   return dir;
}

/** The monorepo example with its context root moved to `rootName`, every path that names
 * it rewritten, and a `CLAUDE.md` that does not redirect to the boot profile. */
function layerUnderRoot(rootName: string): string {
   const dir = layer(MONOREPO_EXAMPLE);
   if (rootName !== 'docs') fs.renameSync(path.join(dir, 'docs'), path.join(dir, rootName));
   for (const rel of [
      'leji.json',
      'context-index.json',
      'context/domain.md',
      'context/system.md',
      'context/decisions.md',
   ]) {
      const at = path.join(dir, rel === 'leji.json' ? rel : path.join(rootName, rel));
      // JSON text takes the name in its own escaped form.
      const name = rel.endsWith('.json') ? JSON.stringify(rootName).slice(1, -1) : rootName;
      fs.writeFileSync(at, fs.readFileSync(at, 'utf8').replaceAll('docs/', `${name}/`));
   }
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Notes\n\nPost to the ledger only.\n');
   return dir;
}

test('the error line: a message holding control characters prints them as escapes', async (t) => {
   const dir = distThroughLink(`out${DISK}dir`, ['kept.txt']);
   if (dir === null) return t.skip('this platform cannot make a symbolic link');
   for (const flags of [[], ['--json']]) {
      const r = await runBoth(['export', ...flags, '--root', dir]);
      assert.equal(
         r.stderr,
         `leji: refusing to build the viewer into "out${DISK_SHOWN}dir": the target exists and is neither empty nor a previous viewer export; remove it or pick another --out\n`,
         flags.join(' '),
      );
      assert.equal(r.stdout, '', flags.join(' '));
      assert.equal(r.code, 2, flags.join(' '));
      assertNoControl(r);
   }
});

test('the hydrate row: a mount name holding control characters prints them as escapes', async () => {
   const r = await runBoth(['mounts', 'hydrate', '--root', hostWithMount(KINDS)]);
   assert.equal(
      r.lines[0],
      'unavailable acme\\u001b[2J\\tname\\nline\\u007f\\u009bcontext: no reachable object store holds the pin (declare a hint, or pass --fetch)',
   );
   assert.equal(r.code, 0);
   assertNoControl(r);
});

test('the locate lines: a mount name holding control characters prints them as escapes', async () => {
   const r = await runBoth(['mounts', 'locate', KINDS, '--root', hostWithMount(KINDS)]);
   assert.equal(r.lines[0], `name: ${shown(KINDS)}`);
   assert.ok(r.lines.includes('path: (not hydrated)'), r.stdout);
   assert.equal(r.code, 1);
   assertNoControl(r);
});

test('the stale line: a stored index entry holding control characters prints them as escapes', async () => {
   const r = await runBoth(['status', '--root', monorepoWithStoredEntry(`docs/domain/go${VALUE}ne.md`)]);
   assert.equal(
      lineAfter(r.lines, 'Stale index entries (in stored index, no longer resolved): 1'),
      `  docs/domain/go${VALUE_SHOWN}ne.md`,
   );
   assert.equal(r.code, 0);
   assertNoControl(r);
});

test('the shadowed and skipped lines: a path holding control characters prints them as escapes', async (t) => {
   for (const name of DISK_NAMES) {
      t.diagnostic(`name ${JSON.stringify(name)}`);
      const sub = `docs/domain/di${name}r`;
      const dir = monorepoWithEntries([`${sub}/`, `${sub}/a.md`]);
      writeFile(dir, `${sub}/README.md`, '# Readme\n');
      writeFile(dir, `${sub}/a.md`, '# A\n\nA document.\n');
      const r = await runBoth(['status', '--root', dir]);
      assert.equal(
         lineAfter(r.lines, 'Shadowed selectors (fully displaced by more-specific ones): 1'),
         `  docs/context/domain.md: ${shown(sub)}/`,
      );
      assert.equal(
         lineAfter(
            r.lines,
            'READMEs skipped by directory expansion (govern with an explicit entry, or leave as reference): 1',
         ),
         `  docs/context/domain.md: ${shown(sub)}/README.md`,
      );
      assert.equal(r.code, 0);
      assertNoControl(r);
   }
});

test('the projection line: a committed path holding control characters prints them as escapes', async () => {
   // A path that is not UTF-8 is committed through git's index, so no platform is asked
   // to hold the name on disk; the projection is judged against the commit.
   const dir = committedLayer();
   const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: '# X\n' }).toString().trim();
   const raw = Buffer.concat([Buffer.from('docs/domain/x\u001b[2J'), Buffer.from([0x9b]), Buffer.from('.md')]);
   const entry = Buffer.concat([Buffer.from(`100644 ${blob}\t`), raw, Buffer.from([0])]);
   execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: dir, input: entry });
   execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x'], {
      cwd: dir,
   });
   const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim();
   const r = await runBoth(['status', '--root', dir]);
   assert.ok(
      r.lines.includes(
         `Projection (as a mounted sibling, at ${head.slice(0, 12)}): FAILS: non-UTF-8 path in the pinned tree: docs/domain/x\\u001b[2J�.md`,
      ),
      r.stdout,
   );
   assertNoControl(r);
});

test('the upcoming line: a document path holding control characters prints them as escapes', async (t) => {
   const date = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
   for (const name of DISK_NAMES) {
      t.diagnostic(`name ${JSON.stringify(name)}`);
      const dir = layer(MONOREPO_EXAMPLE);
      const rel = `docs/domain/up${name}coming.md`;
      writeFile(
         dir,
         rel,
         `---\nsummary: Upcoming.\nfreshness:\n  reviewAfter: ${date}\n---\n\n# Upcoming\n\nA document.\n`,
      );
      const r = await runBoth(['freshness', '--root', dir]);
      assert.ok(r.lines.includes(`upcoming ${shown(rel)}: review after ${date}`), r.stdout);
      assert.equal(r.code, 0);
      assertNoControl(r);
   }
});

/** The federated host with its mount named `KINDS`, its decision record's `id` holding
 * the value fixture, and a domain document at `docRel`. */
function routedHost(docRel: string): string {
   const dir = hostWithMount(KINDS);
   const record = path.join(dir, 'docs', 'decisions', '0001-adopt-leji.md');
   fs.writeFileSync(
      record,
      fs.readFileSync(record, 'utf8').replace(/^id: .*$/m, 'id: "adopt\\u001b[2J\\u007f\\u009bleji"'),
   );
   writeFile(dir, docRel, '---\nsummary: A note.\n---\n\n# Note\n\nA document.\n');
   return dir;
}

test("the route lines: paths, a decision's id and a mount name holding control characters print as escapes", async (t) => {
   for (const name of DISK_NAMES) {
      t.diagnostic(`name ${JSON.stringify(name)}`);
      const doc = `docs/domain/no${name}te.md`;
      const r = await runBoth(['route', '--categories', 'domain,governance', '--root', routedHost(doc)]);
      assert.ok(r.lines.includes(`   ${shown(doc)} [domain]`), r.stdout);
      assert.ok(r.lines.includes(`   adopt${VALUE_SHOWN}leji [accepted] (category)`), r.stdout);
      assert.ok(r.lines.includes(`   ${shown(KINDS)} @ 7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1`), r.stdout);
      assert.equal(r.code, 0);
      assertNoControl(r);
   }
});

test('the summary line: an index path holding control characters prints them as escapes', async (t) => {
   for (const name of DISK_NAMES) {
      t.diagnostic(`name ${JSON.stringify(name)}`);
      const dir = layer(MONOREPO_EXAMPLE);
      const rel = `docs/x${name}context-index.json`;
      editManifest(dir, (m) => {
         m.machine.indexPath = rel;
      });
      const r = await runBoth(['index', '--root', dir]);
      const entries = JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8')).entries.length;
      assert.ok(r.lines.includes(`ok (0 errors, 0 warnings; written: ${shown(rel)}, entries: ${entries})`), r.stdout);
      assert.equal(r.code, 0);
      assertNoControl(r);
   }
});

test('the agent lines: a profile path holding control characters prints them as escapes', async (t) => {
   for (const name of DISK_NAMES) {
      t.diagnostic(`name ${JSON.stringify(name)}`);
      const dir = layer(MONOREPO_EXAMPLE);
      const profiles = `docs/ag${name}ents/`;
      editManifest(dir, (m) => {
         m.machine.agentProfilesPath = profiles;
      });
      const r = await runBoth(['agent', '--name', 'reviewer', '--root', dir]);
      assert.equal(r.lines[0], `Wrote ${shown(profiles)}reviewer.md`);
      assert.equal(r.code, 0);
      assertNoControl(r);
   }
});

test('the adopt lines: a context root and a boot profile path holding control characters print as escapes', async (t) => {
   for (const name of DISK_NAMES) {
      t.diagnostic(`name ${JSON.stringify(name)}`);
      // The same run over a context root named `docs` gives every line; the fixture's run
      // gives the same lines with the root written as text output writes it.
      const root = `do${name}cs`;
      for (const flags of [['--dry-run'], []]) {
         const plain = await runBoth(['adopt', '--wire-adapters', ...flags, '--dir', layerUnderRoot('docs')]);
         const r = await runBoth(['adopt', '--wire-adapters', ...flags, '--dir', layerUnderRoot(root)]);
         assert.deepEqual(
            r.lines,
            plain.lines.map((l) => l.replaceAll('docs/', `${shown(root)}/`)),
            flags.join(' '),
         );
         if (flags.length === 0) {
            assert.ok(r.lines.includes(`Wired CLAUDE.md to redirect to ${shown(root)}/boot-profile.md.`), r.stdout);
         }
         assert.equal(r.code, plain.code, flags.join(' '));
         assertNoControl(r);
      }
   }
});

/** The monorepo example in a git repository, its hooks path the directory `hooks` inside it. */
async function hookRun(hooks: string): Promise<Both> {
   return runBoth(['ci', '--hooks', '--root', gitLayer(hooks)]);
}

test('the hook lines: a hooks path holding control characters prints them as escapes', async (t) => {
   const plain = await hookRun('hookdir');
   for (const name of DISK_NAMES) {
      t.diagnostic(`name ${JSON.stringify(name)}`);
      const r = await hookRun(`hook${name}dir`);
      assert.deepEqual(
         r.lines,
         plain.lines.map((l) => l.replaceAll('hookdir', `hook${shown(name)}dir`)),
      );
      assert.ok(r.lines[0].includes(`hook${shown(name)}dir`), r.stdout);
      assert.equal(r.code, 0);
      assertNoControl(r);
   }
});

/** The monorepo example in a git repository whose origin remote is `url`. */
function layerWithOrigin(url: string): string {
   const dir = layer(MONOREPO_EXAMPLE);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['remote', 'add', 'origin', url], { cwd: dir });
   return dir;
}

test('the origin line: an origin URL holding control characters prints them as escapes', async () => {
   const dir = layerWithOrigin(`https://github.com/acme/${VALUE}.git`);
   const r = await runBoth(['ci', '--root', dir]);
   assert.equal(
      r.lines[0],
      `No --provider given; origin remote (https://github.com/acme/${VALUE_SHOWN}.git) → github.`,
   );
   assert.ok(fs.readdirSync(path.join(dir, '.github', 'workflows')).length > 0, 'the workflow is written');
   assert.equal(r.code, 0);
   assertNoControl(r);
});

test("the export line: an output reached through a link prints the link target's name as escapes", async (t) => {
   const dir = distThroughLink(`out${DISK}dir`, []);
   if (dir === null) return t.skip('this platform cannot make a symbolic link');
   const r = await runBoth(['export', '--root', dir]);
   assert.equal(r.lines[0], `Exported the static viewer to out${DISK_SHOWN}dir/`);
   assert.equal(r.code, 0);
   assertNoControl(r);
   const json = await runBoth(['export', '--json', '--root', dir]);
   assert.equal(JSON.parse(json.stdout).out, `out${DISK}dir`);
   assert.equal(json.code, 0);
});

/** The monorepo example with a link at `linkRel` to a file under `.leji/work/`; null
 * where this platform cannot make the link. */
function linkIntoWork(linkRel: string): string | null {
   const dir = layer(MONOREPO_EXAMPLE);
   writeFile(dir, '.leji/work/private.md', '# Private\n\nA working note.\n');
   const at = path.join(dir, linkRel);
   try {
      fs.symlinkSync(path.relative(path.dirname(at), path.join(dir, '.leji', 'work', 'private.md')), at, 'file');
   } catch {
      return null;
   }
   return dir;
}

test('the skipped line: a content path holding control characters prints them as escapes', async (t) => {
   for (const name of DISK_NAMES) {
      t.diagnostic(`name ${JSON.stringify(name)}`);
      const dir = linkIntoWork(`docs/li${name}nk.md`);
      if (dir === null) return t.skip('this platform cannot make a symbolic link');
      const r = await runBoth(['export', '--root', dir]);
      // The line names the source by its path under the context root.
      assert.ok(
         r.errLines.includes(
            `skipped li${shown(name)}nk.md: resolves into .leji/work (private); not served or exported`,
         ),
         r.stderr,
      );
      assert.equal(r.code, 0);
      assertNoControl(r);
   }
});

test('the init questions: a git identity holding control characters is shown as escapes', async () => {
   const parent = fs.mkdtempSync(path.join(ownTmp, 'leji-repository-lines-identity-'));
   const dir = path.join(parent, 'repo');
   fs.mkdirSync(dir);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['config', 'user.name', VALUE], { cwd: dir });
   execFileSync('git', ['config', 'user.email', VALUE], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n');
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'seed'], {
      cwd: dir,
   });
   const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) => {
      // Run inside the repository, whose own configuration git reads for the defaults.
      const child = execFile(process.execPath, [cli, 'init', '--dir', dir], { cwd: dir }, (error, out) => {
         resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout: out });
      });
      // Every question takes its default.
      child.stdin!.end('\n'.repeat(12));
   });
   assert.ok(stdout.includes(`Primary owner (name) (${VALUE_SHOWN}): `), stdout);
   assert.ok(stdout.includes(`Primary owner (contact) (${VALUE_SHOWN}): `), stdout);
   assert.deepEqual(withControl(stdout.split('\n')), []);
   const owner = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8')).owners.primary;
   assert.deepEqual(owner, { name: VALUE, contact: VALUE });
   assert.equal(code, 0);
});

test('the agent refusal: a profile path holding control characters is named as escapes in the same forms', async (t) => {
   const outside = path.join(fs.mkdtempSync(path.join(ownTmp, 'leji-repository-lines-outside-')), 'outside.md');
   fs.writeFileSync(outside, '# Outside\n');
   let dir = '';
   let profiles = '';
   // The value fixture, or the disk fixture where this platform refuses U+001B in a name.
   for (const part of [VALUE, DISK]) {
      dir = layer(MONOREPO_EXAMPLE);
      profiles = `docs/ag${part}ents/`;
      try {
         fs.mkdirSync(path.join(dir, profiles));
         break;
      } catch {
         profiles = '';
      }
   }
   t.diagnostic(`profiles ${JSON.stringify(profiles)}`);
   editManifest(dir, (m) => {
      m.machine.agentProfilesPath = profiles;
   });
   try {
      fs.symlinkSync(outside, path.join(dir, profiles, 'reviewer.md'), 'file');
   } catch {
      return t.skip('this platform cannot make a symbolic link');
   }
   const manifest = fs.readFileSync(path.join(dir, 'leji.json'));
   for (const flags of [[], ['--json']]) {
      const r = await runBoth(['agent', '--name', 'reviewer', ...flags, '--root', dir]);
      assert.equal(
         r.stderr,
         `leji: refusing to write through a symlink that escapes the target: "${shown(profiles)}reviewer.md"\n`,
         flags.join(' '),
      );
      assert.equal(r.stdout, '', flags.join(' '));
      assert.equal(r.code, 2, flags.join(' '));
      assertNoControl(r);
      assert.equal(fs.readFileSync(outside, 'utf8'), '# Outside\n');
      assert.deepEqual(fs.readFileSync(path.join(dir, 'leji.json')), manifest);
   }
});

// --- what stays as it is ---

/** Every string a JSON document holds, at any depth. */
function strings(value: unknown): string[] {
   if (typeof value === 'string') return [value];
   if (value === null || typeof value !== 'object') return [];
   return Object.values(value as Record<string, unknown>).flatMap(strings);
}

test('--json is unchanged for each of these commands', async () => {
   const hookDir = gitLayer(`hook${DISK}dir`);
   const cases: { label: string; args: string[]; holds: string; code: number }[] = [
      { label: 'hydrate', args: ['mounts', 'hydrate', '--root', hostWithMount(KINDS)], holds: KINDS, code: 0 },
      { label: 'locate', args: ['mounts', 'locate', KINDS, '--root', hostWithMount(KINDS)], holds: KINDS, code: 1 },
      {
         label: 'status',
         args: ['status', '--root', monorepoWithStoredEntry(`docs/domain/go${VALUE}ne.md`)],
         holds: `docs/domain/go${VALUE}ne.md`,
         code: 0,
      },
      {
         label: 'route',
         args: ['route', '--categories', 'domain,governance', '--root', routedHost(`docs/domain/no${DISK}te.md`)],
         holds: `adopt${VALUE}leji`,
         code: 0,
      },
      { label: 'ci --hooks', args: ['ci', '--hooks', '--root', hookDir], holds: `hook${DISK}dir`, code: 0 },
      {
         label: 'adopt',
         args: ['adopt', '--wire-adapters', '--dir', layerUnderRoot(`do${DISK}cs`)],
         holds: `do${DISK}cs/`,
         code: 0,
      },
   ];
   const freshness = layer(MONOREPO_EXAMPLE);
   const date = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
   writeFile(
      freshness,
      `docs/domain/up${DISK}coming.md`,
      `---\nsummary: U.\nfreshness:\n  reviewAfter: ${date}\n---\n\n# U\n\nA document.\n`,
   );
   cases.push({ label: 'freshness', args: ['freshness', '--root', freshness], holds: `up${DISK}coming`, code: 0 });
   const index = layer(MONOREPO_EXAMPLE);
   editManifest(index, (m) => {
      m.machine.indexPath = `docs/x${DISK}context-index.json`;
   });
   cases.push({ label: 'index', args: ['index', '--root', index], holds: `x${DISK}context`, code: 0 });
   const agent = layer(MONOREPO_EXAMPLE);
   editManifest(agent, (m) => {
      m.machine.agentProfilesPath = `docs/ag${DISK}ents/`;
   });
   cases.push({
      label: 'agent',
      args: ['agent', '--name', 'reviewer', '--root', agent],
      holds: `ag${DISK}ents`,
      code: 0,
   });
   const exported = distThroughLink(`out${DISK}dir`, []);
   if (exported !== null) {
      cases.push({ label: 'export', args: ['export', '--root', exported], holds: `out${DISK}dir`, code: 0 });
   }
   for (const c of cases) {
      const r = await runBoth([...c.args, '--json']);
      assert.doesNotThrow(() => JSON.parse(r.stdout), `${c.label}: one JSON document\n${r.stdout}${r.stderr}`);
      const doc = JSON.parse(r.stdout);
      assert.ok(
         strings(doc).some((s) => s.includes(c.holds)),
         `${c.label}: the document holds ${JSON.stringify(c.holds)}`,
      );
      assert.equal(r.code, c.code, c.label);
   }
});

test("the library's plan and closing text are unchanged: renderWritePlan and enteringAdopted return a path as it is", () => {
   const rel = `do${VALUE}cs/governance/CLAUDE.md`;
   const plan = renderWritePlan([{ rel, status: 'create' }]);
   assert.ok(plan.split('\n').includes(`   create      ${rel}`), plan);
   const dir = layerUnderRoot(`do${DISK}cs`);
   const { manifest } = loadManifest(dir);
   const result = {
      manifest: { ...manifest!, bootProfilePath: `do${VALUE}cs/boot-profile.md` },
      wiredOnly: true,
      wired: [`CLAU${VALUE}DE.md`],
      migrated: [],
   } as unknown as AdoptResult;
   assert.ok(
      enteringAdopted(result)
         .split('\n')
         .includes(`Wired CLAU${VALUE}DE.md to redirect to do${VALUE}cs/boot-profile.md.`),
   );
});

test('the closing text keeps its own lines', async () => {
   const plain = await runBoth(['adopt', '--wire-adapters', '--dir', layerUnderRoot('docs')]);
   const r = await runBoth(['adopt', '--wire-adapters', '--dir', layerUnderRoot(`do${DISK}cs`)]);
   const closing = (lines: string[]): string[] => lines.slice(lines.findIndex((l) => l.startsWith('Wired ')));
   assert.ok(closing(plain.lines).length > 1, plain.stdout);
   assert.equal(closing(r.lines).length, closing(plain.lines).length, r.stdout);
});

test('the export and init called with no line printer or question form write as before', async (t) => {
   const dir = linkIntoWork(`docs/li${DISK}nk.md`);
   if (dir === null) return t.skip('this platform cannot make a symbolic link');
   const { manifest } = loadManifest(dir);
   const err: string[] = [];
   const write = process.stderr.write;
   process.stderr.write = ((chunk: string | Uint8Array) => {
      err.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
   }) as typeof process.stderr.write;
   try {
      buildViewer(dir, manifest!);
   } finally {
      process.stderr.write = write;
   }
   assert.ok(
      err.includes(`skipped li${DISK}nk.md: resolves into .leji/work (private); not served or exported\n`),
      err.join(''),
   );

   // `initLayer` with no question form, in a process of its own, since it reads its
   // answers from standard input: the question shows the default as it is.
   const parent = fs.mkdtempSync(path.join(ownTmp, 'leji-repository-lines-library-init-'));
   const repo = path.join(parent, 'repo');
   fs.mkdirSync(repo);
   execFileSync('git', ['init', '-q'], { cwd: repo });
   execFileSync('git', ['config', 'user.name', VALUE], { cwd: repo });
   const script =
      "import { initLayer } from '" +
      new URL('../dist/index.js', import.meta.url).href +
      "'; await initLayer({ dir: process.argv[1], yes: false, dryRun: true });";
   const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script, repo], {
      cwd: repo,
      input: '\n'.repeat(12),
   }).toString('utf8');
   assert.ok(stdout.includes(`Primary owner (name) (${VALUE}): `), JSON.stringify(stdout));
});

test('the summary line with no extras prints as before', async () => {
   const r = await runBoth(['validate', '--root', committedLayer()]);
   assert.equal(r.lines.at(-1), 'ok (0 errors, 0 warnings)');
   assert.equal(r.code, 0);
});
