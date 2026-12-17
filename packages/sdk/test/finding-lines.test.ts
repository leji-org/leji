import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';

// A finding's line in text output. A finding's path, message and detail can hold text
// taken from a file or a file name, and a terminal obeys a control character it is
// sent, so every control character in the line is written as an escape, in the form
// `--json` uses, and a finding with none prints verbatim. Each case runs the CLI in
// process on a temp copy of an example. The Python and Go ports carry the same tests
// under the same names.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HOST_EXAMPLE = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
const MONOREPO_EXAMPLE = path.join(repoRoot, 'examples', 'monorepo');

/** U+0000 to U+001F, U+007F and U+0080 to U+009F: the characters text output escapes. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function layer(example: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-finding-lines-'));
   temps.push(dir);
   copyTree(example, dir);
   return dir;
}

function editManifest(dir: string, edit: (m: Record<string, any>) => void): void {
   const p = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(p, 'utf8'));
   edit(m);
   fs.writeFileSync(p, JSON.stringify(m, null, 2) + '\n');
}

/** The federated host with its one declared mount renamed to `name`. */
function hostWithMount(name: string): string {
   const dir = layer(HOST_EXAMPLE);
   editManifest(dir, (m) => {
      m.federation.mounts[0].name = name;
   });
   return dir;
}

function writeFile(dir: string, rel: string, text: string): void {
   const at = path.join(dir, rel);
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.writeFileSync(at, text);
}

/** The CLI run in process: each line it wrote, without its line ending, and the text
 * of its standard output. */
async function runCli(args: string[]): Promise<{ code: number; lines: string[]; stdout: string }> {
   const lines: string[] = [];
   const origLog = console.log;
   console.log = (...a: unknown[]) => {
      lines.push(a.join(' '));
   };
   try {
      const code = await run(args);
      return { code, lines, stdout: lines.map((l) => `${l}\n`).join('') };
   } finally {
      console.log = origLog;
   }
}

/** The one line that starts with `prefix`, or undefined. */
function lineOf(lines: string[], prefix: string): string | undefined {
   const found = lines.filter((l) => l.startsWith(prefix));
   assert.ok(found.length <= 1, `at most one line starts with ${JSON.stringify(prefix)}`);
   return found[0];
}

/** The lines that hold a control character. A line's own ending is not part of it. */
const withControl = (lines: string[]): string[] => lines.filter((l) => CONTROL.test(l));

const NAME_LINE =
   'declares a name no leji-mounts entry could carry: the value carries a control or line-separator character';

/** How text output writes one code point from U+0000 to U+009F, as the contract states
 * it: the five short forms, `\u` and four lowercase hexadecimal digits for every other
 * control character, and a printable character as it is. */
function written(code: number): string {
   if (code >= 0x20 && code < 0x7f) return String.fromCharCode(code);
   const short: Record<number, string> = { 0x08: '\\b', 0x09: '\\t', 0x0a: '\\n', 0x0c: '\\f', 0x0d: '\\r' };
   return short[code] ?? `\\u${code.toString(16).padStart(4, '0')}`;
}

test('a mount name holding U+001B prints as an escape', async () => {
   const dir = hostWithMount('acme\u001b[2Jcontext');
   const { lines } = await runCli(['validate', '--root', dir]);
   assert.equal(
      lineOf(lines, 'error   mount-name-line '),
      `error   mount-name-line leji.json: mount "acme\\u001b[2Jcontext" ${NAME_LINE}`,
   );
   assert.deepEqual(withControl(lines), []);
});

test('every control character from U+0000 to U+009F prints in its escape form', async () => {
   // For U+0000 to U+001F the form is the one JSON.stringify writes, so the two outputs
   // spell a character one way.
   for (let code = 0; code < 0x20; code++) {
      assert.equal(written(code), JSON.stringify(String.fromCharCode(code)).slice(1, -1), `U+${code.toString(16)}`);
   }
   const codes = Array.from({ length: 0xa0 }, (_, i) => i);
   const dir = hostWithMount(`T${String.fromCharCode(...codes)}Z`);
   const { lines, stdout } = await runCli(['validate', '--root', dir]);
   assert.equal(
      lineOf(lines, 'error   mount-name-line '),
      `error   mount-name-line leji.json: mount "T${codes.map(written).join('')}Z" ${NAME_LINE}`,
   );
   assert.deepEqual(withControl(lines), []);
   // A line feed in a finding does not split it, so the count of lines is the count
   // of findings and the summary.
   const json = await runCli(['validate', '--json', '--root', dir]);
   const { findings } = JSON.parse(json.stdout) as { findings: unknown[] };
   assert.equal(stdout.split('\n').length - 1, findings.length + 1);
});

test('a path from leji.json holding U+001B prints as an escape', async () => {
   const dir = layer(MONOREPO_EXAMPLE);
   editManifest(dir, (m) => {
      m.agents['thought-partner'] = 'docs/agents/th\u001b[31mought.md';
   });
   const { lines } = await runCli(['validate', '--root', dir]);
   assert.equal(
      lineOf(lines, 'error   missing-declared-file '),
      'error   missing-declared-file docs/agents/th\\u001b[31mought.md: agents.thought-partner profile declared in leji.json does not exist',
   );
   assert.deepEqual(withControl(lines), []);
});

test('a path from a file name holding U+001B prints as an escape', async (t) => {
   const dir = layer(MONOREPO_EXAMPLE);
   try {
      writeFile(dir, 'docs/domain/a\u001b[31mb.md', '---\nkind: bogus\n---\n\n# A\n\n[x](./nowhere.md)\n');
   } catch {
      // Windows refuses a control character in a file name.
      t.skip('this platform refuses U+001B in a file name');
      return;
   }
   const { lines } = await runCli(['validate', '--root', dir]);
   assert.equal(
      lineOf(lines, 'error   kind-invalid '),
      'error   kind-invalid docs/domain/a\\u001b[31mb.md: frontmatter kind must be intent or record; got "bogus"',
   );
   assert.equal(
      lineOf(lines, 'error   link-unresolved '),
      'error   link-unresolved docs/domain/a\\u001b[31mb.md:7: link target "./nowhere.md" does not resolve',
   );
   assert.deepEqual(withControl(lines), []);
});

test('a finding with no control character prints verbatim', async () => {
   // The three errors a padded mount name raises, each printed verbatim.
   const padded = await runCli(['validate', '--root', hostWithMount('acme-product-context ')]);
   for (const want of [
      'error   mount-surfacing-missing docs/boot-profile.md: declared mount "acme-product-context " has no entry in the leji-mounts block',
      'error   mount-surfacing-unknown docs/boot-profile.md: line 26: entry names "acme-product-context", which this layer does not declare as a mount',
      'error   mount-name-line leji.json: mount "acme-product-context " declares a name no leji-mounts entry could carry: the value has leading or trailing whitespace',
   ]) {
      assert.ok(padded.lines.includes(want), want);
   }

   // A backslash, a quotation mark, U+00E9, U+200E, U+202E and U+1F600 are not control
   // characters: each is written as it is, and a backslash is not doubled.
   const name = 'a\\b"c\u00e9\u200e\u202e\u{1f600}';
   const { lines } = await runCli(['validate', '--root', hostWithMount(name)]);
   assert.equal(
      lineOf(lines, 'error   mount-surfacing-missing '),
      `error   mount-surfacing-missing docs/boot-profile.md: declared mount "${name}" has no entry in the leji-mounts block`,
   );
});

test('validate --json writes a control character as it does today', async () => {
   const dir = hostWithMount('acme\u001b[2Jcontext');
   const { stdout } = await runCli(['validate', '--json', '--root', dir]);
   assert.ok(stdout.includes('acme\\u001b[2Jcontext'), 'the JSON text holds the escape');
   assert.ok(!stdout.includes('\u001b'), 'the JSON text holds no raw U+001B');
   const { findings } = JSON.parse(stdout) as { findings: { rule: string; message: string }[] };
   const named = findings.find((f) => f.rule === 'mount-name-line');
   assert.equal(named?.message, `mount "acme\u001b[2Jcontext" ${NAME_LINE}`);
});

test('a duplicated frontmatter key holding U+001B prints as an escape', async () => {
   const dir = layer(MONOREPO_EXAMPLE);
   // The key is written as its author would: a backslash and `e` inside double quotes,
   // which the reader decodes to U+001B.
   writeFile(dir, 'docs/domain/duplicate-key.md', '---\n"k\\e[2J": 1\n"k\\e[2J": 2\n---\n\n# Duplicate key\n');
   const { lines } = await runCli(['validate', '--root', dir]);
   assert.equal(
      lineOf(lines, 'error   document-frontmatter '),
      'error   document-frontmatter docs/domain/duplicate-key.md: invalid YAML: duplicate key: k\\u001b[2J',
   );
   assert.deepEqual(withControl(lines), []);
});
