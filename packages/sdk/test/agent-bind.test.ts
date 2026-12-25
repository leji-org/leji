import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addAgent, loadManifest } from '../dist/index.js';
import { bindAgentInManifestText } from '../dist/lib/manifest.js';

// The manifest edit `leji agent` makes, over the layouts in `fixtures/agent-bind/`. Each
// case holds the manifest (`input.json`), the binding and its outcome (`case.json`), and,
// where the edit is made, the exact bytes it leaves (`expected.json`). `stands` names a
// file the case needs in the repository. The Python and Go suites read the same cases.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const corpus = path.resolve(pkgRoot, '..', '..', 'fixtures', 'agent-bind');
const cli = path.join(pkgRoot, 'dist', 'cli.js');

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

interface BindCase {
   note: string;
   name: string;
   profile: string;
   stands?: string;
   outcome: 'bound' | 'unchanged' | 'error';
   error?: string;
}

for (const id of fs.readdirSync(corpus).sort()) {
   const read = (file: string): string => fs.readFileSync(path.join(corpus, id, file), 'utf8');
   const spec = JSON.parse(read('case.json')) as BindCase;

   test(`agent-bind ${id}: ${spec.note}`, () => {
      const input = read('input.json');
      const expected = spec.outcome === 'bound' ? read('expected.json') : input;
      if (spec.outcome === 'bound') {
         assert.deepEqual(bindAgentInManifestText(input, spec.name, spec.profile), { text: expected, changed: true });
         const manifest = JSON.parse(expected) as { agents: Record<string, string> };
         assert.equal(manifest.agents[spec.name], spec.profile);
         assert.ok(!Object.hasOwn(manifest, spec.name), 'the entry is inside the map');
      }
      if (spec.outcome !== 'error') {
         assert.deepEqual(bindAgentInManifestText(expected, spec.name, spec.profile), {
            text: expected,
            changed: false,
         });
      }

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-agent-bind-'));
      temps.push(dir);
      fs.writeFileSync(path.join(dir, 'leji.json'), input);
      if (spec.stands) {
         fs.mkdirSync(path.join(dir, path.dirname(spec.stands)), { recursive: true });
         fs.writeFileSync(path.join(dir, spec.stands), '# A profile\n');
      }
      const r = spawnSync(process.execPath, [cli, 'agent', '--name', spec.name, '--root', dir], { encoding: 'utf8' });
      assert.equal(r.stderr, spec.outcome === 'error' ? `leji: ${spec.error}\n` : '');
      assert.equal(r.status, spec.outcome === 'error' ? 2 : 0);
      assert.equal(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'), expected);
      if (spec.outcome === 'error') assert.deepEqual(fs.readdirSync(dir), ['leji.json'], 'nothing was written');
      if (spec.stands) assert.ok(!fs.existsSync(path.join(dir, spec.profile)), 'no second profile was written');
   });
}

test('agent-bind: a trailing comma in agents is refused as JSON, whether or not the name is bound', () => {
   for (const bound of ['reviewer', 'core']) {
      const text = `{"agents": {"${bound}": "docs/agents/${bound}.md",}, "owners": {}}`;
      assert.throws(() => bindAgentInManifestText(text, 'reviewer', 'docs/agents/reviewer.md'), SyntaxError, bound);
   }
});

// What the command does before either write: a name bound to another file, the default
// path however it is spelled, and a manifest that is not valid UTF-8.

const CUSTOM = 'docs/agents/custom-reviewer.md';
const DEFAULT = 'docs/agents/reviewer.md';
const NOT_UTF8 = 'leji: leji.json is not valid UTF-8; nothing was written\n';
const CLOSED = process.platform === 'win32' || process.getuid?.() === 0 ? 'the file stays readable here' : false;

const leji = (dir: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } => {
   const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args, '--root', dir], { encoding: 'utf8' });
   return { status, stdout, stderr };
};

/** A new context layer whose `leji.json` holds `agents` directly before `owners`. */
function layer(agents: string): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-agent-bind-'));
   temps.push(dir);
   const made = spawnSync(process.execPath, [cli, 'init', '--yes', '--name', 'demo', '--dir', dir], { cwd: dir });
   assert.equal(made.status, 0);
   const file = path.join(dir, 'leji.json');
   const text = fs.readFileSync(file, 'utf8');
   fs.writeFileSync(
      file,
      text.replace('  "owners":', () => `  "agents": ${agents},\n  "owners":`),
   );
   return dir;
}

const boundTo = (rel: string): string => JSON.stringify({ reviewer: rel });

/** Every entry under `dir`: a link by its target, a file by its bytes. */
function tree(dir: string): string[] {
   return fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((e) => {
         const at = path.join(e.parentPath, e.name);
         if (e.isSymbolicLink()) return `${at} -> ${fs.readlinkSync(at)}`;
         return e.isFile() ? `${at} ${fs.readFileSync(at, 'latin1')}` : at;
      })
      .sort();
}

/** Both forms of the command exit 2 with `stderr` and write nothing. */
function refuses(dir: string, stderr: string): void {
   const before = tree(dir);
   for (const flags of [[], ['--json']]) {
      assert.deepEqual(leji(dir, 'agent', '--name', 'reviewer', ...flags), { status: 2, stdout: '', stderr });
      assert.deepEqual(tree(dir), before, 'nothing was written');
   }
}

for (const [label, agents] of [
   ['a name bound to another file', boundTo(CUSTOM)],
   ['a name given twice, the last bound to another file', `{ "reviewer": "${DEFAULT}", "reviewer": "${CUSTOM}" }`],
]) {
   test(`agent-bind: ${label} writes nothing and names that file`, () => {
      const dir = layer(agents);
      const core = fs.readFileSync(path.join(dir, 'docs/agents/core.md'), 'utf8');
      fs.writeFileSync(path.join(dir, CUSTOM), core.replace(/^(id|role): core$/gm, '$1: reviewer'));
      const before = tree(dir);
      const validated = leji(dir, 'validate');
      assert.equal(validated.status, 0, validated.stdout);

      const text = leji(dir, 'agent', '--name', 'reviewer');
      const json = leji(dir, 'agent', '--name', 'reviewer', '--json');

      const said = `${CUSTOM} already present\nagent "reviewer" already bound in leji.json; nothing to do.\n`;
      assert.deepEqual(text, { status: 0, stdout: said, stderr: '' });
      assert.equal(json.status, 0);
      assert.deepEqual(JSON.parse(json.stdout), {
         command: 'agent',
         ok: true,
         name: 'reviewer',
         role: 'reviewer',
         host: null,
         profile: CUSTOM,
         created: { profile: false, manifest: false },
      });
      assert.deepEqual(tree(dir), before, 'nothing was written');
      assert.deepEqual(leji(dir, 'validate'), validated);
   });
}

const noFile = (rel: string): string =>
   `leji: leji.json binds agent "reviewer" to ${JSON.stringify(rel)}, where no readable file stands; nothing was written\n`;

const UNREADABLE: [string, string, (abs: string) => void][] = [
   ['is missing', CUSTOM, () => {}],
   ['is missing, in a path the message escapes', 'docs/agents/\u001b\u00e9.md', () => {}],
   ['has a null character in its path', 'docs/agents/custom\u0000-reviewer.md', () => {}],
   ['is a directory', CUSTOM, (abs) => fs.mkdirSync(abs)],
   ['is a link to nothing', CUSTOM, (abs) => fs.symlinkSync('never-created.md', abs)],
   ['is a link out of the repository', CUSTOM, (abs) => fs.symlinkSync(path.join(corpus, 'tabs', 'case.json'), abs)],
   [
      "is in the tool's own tree",
      '.leji/work/reviewer.md',
      (abs) => {
         fs.mkdirSync(path.dirname(abs), { recursive: true });
         fs.writeFileSync(abs, '');
      },
   ],
];
for (const [label, rel, make] of UNREADABLE) {
   test(`agent-bind: a bound file that ${label} is refused`, () => {
      const dir = layer(boundTo(rel));
      make(path.join(dir, rel));
      refuses(dir, noFile(rel));
   });
}

test('agent-bind: a bound file that cannot be opened is refused', { skip: CLOSED }, () => {
   const dir = layer(boundTo(CUSTOM));
   fs.writeFileSync(path.join(dir, CUSTOM), '');
   fs.chmodSync(path.join(dir, CUSTOM), 0o000);
   const r = leji(dir, 'agent', '--name', 'reviewer');
   fs.chmodSync(path.join(dir, CUSTOM), 0o644);
   assert.deepEqual(r, { status: 2, stdout: '', stderr: noFile(CUSTOM) });
   assert.ok(!fs.existsSync(path.join(dir, DEFAULT)));
});

test('agent-bind: a repeated agents is refused before a binding to another file is read', () => {
   const dir = layer(`{},\n  "agents": ${boundTo(CUSTOM)}`);
   fs.writeFileSync(path.join(dir, CUSTOM), '');
   refuses(dir, 'leji: leji.json: "agents" appears more than once; keep one and run leji agent again\n');
});

for (const rel of ['docs/agents/./reviewer.md', 'docs//agents///reviewer.md', 'docs/profiles/reviewer.md']) {
   test(`agent-bind: ${rel} is the default path, and its missing profile is written`, () => {
      const dir = layer(boundTo(rel));
      fs.symlinkSync('agents', path.join(dir, 'docs/profiles'), 'dir');
      const manifest = fs.readFileSync(path.join(dir, 'leji.json'));
      const bound = 'agent "reviewer" already bound in leji.json; nothing to do.\n';
      for (const said of [`Wrote ${DEFAULT}\n${bound}`, `${DEFAULT} already present\n${bound}`]) {
         assert.deepEqual(leji(dir, 'agent', '--name', 'reviewer'), { status: 0, stdout: said, stderr: '' });
      }
      assert.ok(fs.lstatSync(path.join(dir, DEFAULT)).isFile());
      assert.deepEqual(fs.readFileSync(path.join(dir, 'leji.json')), manifest);
   });
}

test('agent-bind: the default path spelled with a dot keeps its own refusal when its folder is linked out', () => {
   const dir = layer(boundTo('docs/agents/./reviewer.md'));
   fs.rmSync(path.join(dir, 'docs/agents'), { recursive: true });
   fs.symlinkSync(corpus, path.join(dir, 'docs/agents'), 'dir');
   refuses(dir, `leji: refusing to write through a symlink that escapes the target: "${DEFAULT}"\n`);
});

const BAD_BYTES: [string, (text: string) => string][] = [
   ['inside a string', (text) => text.replace('"demo"', '"de\xffmo"')],
   ['outside a string', (text) => text.replace('  "owners"', '\xff "owners"')],
   ['in a minified manifest', (text) => JSON.stringify(JSON.parse(text)).replace('"demo"', '"de\xffmo"')],
   ['at the end, a sequence cut short', (text) => `${text}\xe2\x82`],
];
for (const [label, spoil] of BAD_BYTES) {
   for (const agents of ['{}', boundTo(DEFAULT)]) {
      test(`agent-bind: a byte that is not UTF-8 ${label} is refused, agents ${agents}`, () => {
         const dir = layer(agents);
         const file = path.join(dir, 'leji.json');
         fs.writeFileSync(file, spoil(fs.readFileSync(file, 'latin1')), 'latin1');
         refuses(dir, NOT_UTF8);
      });
   }
}

test('agent-bind: addAgent called from code refuses a manifest that is not UTF-8', () => {
   const dir = layer('{}');
   const { manifest } = loadManifest(dir);
   const file = path.join(dir, 'leji.json');
   fs.writeFileSync(file, fs.readFileSync(file, 'latin1').replace('"demo"', '"de\xffmo"'), 'latin1');
   const before = tree(dir);
   assert.throws(() => addAgent(dir, manifest!, { name: 'reviewer' }), {
      message: 'leji.json is not valid UTF-8; nothing was written',
   });
   assert.deepEqual(tree(dir), before, 'nothing was written');
});

test('agent-bind: a manifest that is no readable file is reported by the loader', () => {
   for (const make of [fs.mkdirSync, (at: string) => fs.symlinkSync('never-created.json', at)]) {
      const dir = layer('{}');
      fs.rmSync(path.join(dir, 'leji.json'));
      make(path.join(dir, 'leji.json'));
      const r = leji(dir, 'agent', '--name', 'reviewer');
      assert.equal(r.status, 1);
      assert.match(r.stdout, /^error {3}manifest-missing leji\.json: no leji\.json at the repository root\n/);
      assert.equal(r.stderr, '');
   }
});

test('agent-bind: a manifest that cannot be opened ends as the loader ends', { skip: CLOSED }, () => {
   const dir = layer('{}');
   fs.chmodSync(path.join(dir, 'leji.json'), 0o000);
   const [agent, validate] = [leji(dir, 'agent', '--name', 'reviewer'), leji(dir, 'validate')];
   fs.chmodSync(path.join(dir, 'leji.json'), 0o644);
   assert.deepEqual(agent, validate);
   assert.ok(!fs.existsSync(path.join(dir, DEFAULT)));
});
