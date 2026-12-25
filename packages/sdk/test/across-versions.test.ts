import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adoptLayer, initLayer, SDK_VERSION } from '../dist/index.js';
import { initRepository } from './helpers/seeds.ts';

// A context layer that one version set up and another wires. fixtures/wired-1.5.3/ holds
// the layers, and what `leji adopt --yes --wire-adapters` of the released 1.5.3 left of
// each, in a checkout with LF and in one with CRLF.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(pkgRoot, 'dist', 'cli.js');
const fixtures = path.resolve(pkgRoot, '..', '..', 'fixtures');

type Files = Record<string, string>;
interface Wired {
   layer: string;
   adds?: string;
   files: Files;
   crlf: Files;
}
const record = fs.readFileSync(path.join(fixtures, 'wired-1.5.3', 'recorded.json'));
const recorded = JSON.parse(record.toString('utf8')) as {
   entrypoints: Files;
   layers: Record<string, { over?: string; without?: string[]; files: Files }>;
   wired: Wired[];
};
const TOPICS = 'topics/';
const ARCHIVE = 'docs/governance/imported-claude.md';
const GOVERNANCE_PAGE = 'docs/context/governance.md';
const GUARDRAILS_PAGE = 'docs/context/guardrails.md';
const INDEX = 'docs/context-index.json';
const EOLS = ['LF', 'CRLF'] as const;
type Eol = (typeof EOLS)[number];

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** Every file under `dir` with its text, but git's own and leji's private folder, which
 * no checkout has. */
function filesIn(dir: string): Files {
   const out: Files = {};
   const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
         const child = rel ? `${rel}/${entry.name}` : entry.name;
         if (['.git', '.leji', '.leji-seed'].includes(child)) continue;
         if (entry.isDirectory()) walk(child);
         else out[child] = fs.readFileSync(path.join(dir, child), 'utf8');
      }
   };
   walk('');
   return out;
}

function put(dir: string, files: Files): void {
   for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
   }
}

/** The files of a recorded layer: its own, over those of the layer it is told apart from. */
function layerFiles(id: string): Files {
   const layer = recorded.layers[id];
   if (!layer) return filesIn(path.join(fixtures, id));
   const files = { ...(layer.over ? layerFiles(layer.over) : {}), ...layer.files };
   for (const rel of layer.without ?? []) delete files[rel];
   return files;
}

/** A checkout of the layer, with the entrypoint a team added to it. */
function checkout(wired: Wired, eol: Eol): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-across-versions-'));
   temps.push(dir);
   const files = layerFiles(wired.layer);
   if (wired.adds) files[wired.adds] = recorded.entrypoints[wired.adds];
   if (eol === 'CRLF') for (const rel of Object.keys(files)) files[rel] = files[rel].replaceAll('\n', '\r\n');
   put(dir, files);
   initRepository(dir);
   return dir;
}

/** The files 1.5.3 wrote over that checkout. */
const wiredFiles = (wired: Wired, eol: Eol): Files => ({ ...wired.files, ...(eol === 'CRLF' ? wired.crlf : {}) });

const indexVersion = (files: Files): string => JSON.parse(files[INDEX]).generator.version;

/** The files with the recorded index under the version that runs here, whose own name an
 * index carries. */
function byThisVersion(files: Files): Files {
   assert.equal(indexVersion(files), '1.5.3', 'the recorded index');
   return { ...files, [INDEX]: files[INDEX].replace('"version": "1.5.3"', `"version": "${SDK_VERSION}"`) };
}

/** What this version leaves of a checkout: the files as 1.5.3 left them, and its own version
 * in the index where the wire step writes one. */
function endsHere(before: Files, wired: Wired, eol: Eol): Files {
   const files = { ...before, ...wiredFiles(wired, eol) };
   return INDEX in wired.files ? byThisVersion(files) : files;
}

/** The files without the dates of the run that wrote the index. */
function undated(files: Files): Files {
   const index = files[INDEX].replace(/"(generatedAt|lastModified)": "[^"]*"/g, '"$1": ""');
   return { ...files, [INDEX]: index };
}

function leji(dir: string, ...args: string[]): string {
   const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
   assert.equal(r.status, 0, `leji ${args.join(' ')}: ${r.stdout}${r.stderr}`);
   return r.stdout;
}
const wire = (dir: string): string => leji(dir, 'adopt', '--yes', '--wire-adapters');

/** One archive for each entrypoint, in the index; one governance page; both checks pass. */
function assertWired(dir: string, { layer, adds }: Wired): void {
   const files = filesIn(dir);
   const archives = Object.keys(files).filter((rel) => rel.startsWith('docs/governance/imported-'));
   const imported = layer.includes('/adopt') ? ['docs/governance/imported-agents.md'] : [];
   assert.deepEqual(archives.sort(), [...imported, ...(adds ? [ARCHIVE] : [])], layer);
   const { entries } = JSON.parse(files[INDEX]) as {
      entries: { path: string; category: string }[];
   };
   const governance = entries.filter((e) => e.category === 'governance').map((e) => e.path);
   for (const rel of archives) assert.ok(governance.includes(rel), `${layer}: ${rel} is in the index`);
   const page = layer.startsWith(TOPICS) ? GUARDRAILS_PAGE : GOVERNANCE_PAGE;
   const { categories, vendorAdapters } = JSON.parse(files['leji.json']);
   assert.deepEqual(categories.governance, { indexes: [page] }, layer);
   assert.deepEqual(
      Object.keys(files).filter((rel) => /^docs\/context\/(governance|guardrails)/.test(rel)),
      [page],
      layer,
   );
   assert.equal(vendorAdapters.length, archives.length, layer);
   leji(dir, 'validate');
   leji(dir, 'index', '--check');
}

// The three SDKs read the same file, so this suite alone checks it.
test('across versions: the record made with 1.5.3 is unchanged', () => {
   const hash = crypto.createHash('sha256').update(record).digest('hex');
   assert.equal(hash, 'ca302ebfd3644c065519ad70480322a23e8a3024fb2b5463656ee8f9de5a1e0d');
});

for (const eol of EOLS) {
   test(`across versions: a layer 1.5.3 set up is wired as 1.5.3 wires it (${eol})`, () => {
      const cases = recorded.wired.filter((w) => !w.layer.startsWith(TOPICS));
      assert.equal(cases.length, 6);
      for (const wired of cases) {
         const dir = checkout(wired, eol);
         const before = filesIn(dir);
         wire(dir);
         assert.deepEqual(undated(filesIn(dir)), undated(endsHere(before, wired, eol)), wired.layer);
         assertWired(dir, wired);
      }
   });

   test(`across versions: a wire step 1.5.3 left after its archive or its page is finished as 1.5.3 finishes it (${eol})`, () => {
      const cases = recorded.wired.filter((w) => !w.layer.startsWith(TOPICS) && w.adds);
      assert.equal(cases.length, 4);
      for (const wired of cases) {
         // A layer 1.5.3 adopted has its governance page, so its wire step writes none.
         const adopted = wired.layer.includes('/adopt');
         assert.equal(GOVERNANCE_PAGE in wired.files, !adopted, wired.layer);
         for (const written of adopted ? [[ARCHIVE]] : [[ARCHIVE], [ARCHIVE, GOVERNANCE_PAGE]]) {
            const dir = checkout(wired, eol);
            const before = filesIn(dir);
            const left = wiredFiles(wired, eol);
            put(dir, Object.fromEntries(written.map((rel) => [rel, left[rel]])));
            wire(dir);
            const what = `${wired.layer}, after ${written.at(-1)}`;
            assert.deepEqual(undated(filesIn(dir)), undated(endsHere(before, wired, eol)), what);
            assertWired(dir, wired);
         }
      }
   });

   test(`across versions: a layer with topic pages that 1.5.3 wired passes its checks (${eol})`, () => {
      const cases = recorded.wired.filter((w) => w.layer.startsWith(TOPICS));
      assert.equal(cases.length, 6);
      for (const wired of cases) {
         const dir = checkout(wired, eol);
         const page = filesIn(dir)[GUARDRAILS_PAGE];
         put(dir, wiredFiles(wired, eol));
         const left = filesIn(dir);
         assert.equal(indexVersion(left), '1.5.3', `${wired.layer}: the recorded index stands`);
         assert.equal(left[GUARDRAILS_PAGE], page, `${wired.layer}: the Guardrails page keeps its bytes`);
         assertWired(dir, wired);
         assert.ok(wire(dir).includes('nothing to wire'), wired.layer);
         assert.deepEqual(filesIn(dir), left, `${wired.layer}: a second wire step changes nothing`);
      }
   });
}

/** The files of a new layer without what tells two runs apart, and nothing else: each of the
 * run's `days` where a file holds it, the time in the index's generatedAt, and the hash the
 * index holds of a document with such a day, once it is seen to be that document's. A file
 * that holds what stands for one of them here would pass for a file that holds a date. */
function betweenRuns(files: Files, days: string[]): Files {
   for (const [rel, text] of Object.entries(files)) {
      for (const mark of ['<day>', '<time>', '<hash>']) assert.ok(!text.includes(mark), `${rel} holds ${mark}`);
   }
   let index = files[INDEX];
   const { entries } = JSON.parse(index) as { entries: { path: string; contentHash: string }[] };
   for (const { path: rel, contentHash } of entries) {
      const hash = crypto.createHash('sha256').update(files[rel]).digest('hex').slice(0, 16);
      assert.equal(contentHash, `sha256:${hash}`, `the index's hash of ${rel}`);
      if (days.some((day) => files[rel].includes(day))) index = index.replace(contentHash, '<hash>');
   }
   index = index.replace(/("generatedAt": "[0-9-]{10})T[0-9:.]+Z"/, '$1T<time>"');
   return Object.fromEntries(
      Object.entries({ ...files, [INDEX]: index }).map(([rel, text]) => [
         rel,
         days.reduce((read, day) => read.replaceAll(day, '<day>'), text),
      ]),
   );
}

test('across versions: a new layer is, file for file, the one 1.5.3 was run over', async () => {
   const today = (): string => new Date().toISOString().slice(0, 10);
   const layers = Object.keys(recorded.layers).filter((name) => name.startsWith(TOPICS));
   assert.equal(layers.length, 4);
   for (const id of layers) {
      // The folder and the git identity of the recorded run, which name the layer and its owner.
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-across-versions-'));
      temps.push(parent);
      const dir = path.join(parent, 'acme-billing');
      fs.mkdirSync(dir);
      // Git here reads the settings and the ignore list of an empty home, not the user's.
      const env = {
         ...process.env,
         HOME: parent,
         XDG_CONFIG_HOME: parent,
         GIT_CONFIG_GLOBAL: path.join(parent, 'gitconfig'),
         GIT_CONFIG_NOSYSTEM: '1',
      };
      const git = (...args: string[]): unknown => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
      fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '');
      git('init', '-q');
      git('config', 'user.name', 'Acme Platform Team');
      git('config', 'user.email', 'platform@acme.example');
      const mode = id.endsWith('-solo') ? 'solo' : 'team';
      const days = [today()];
      if (id.includes('/adopt')) {
         put(dir, { 'AGENTS.md': recorded.entrypoints['AGENTS.md'] });
         git('add', '-A');
         git('commit', '-qm', 'start');
         await adoptLayer({ dir, yes: true, mode });
      } else await initLayer({ dir, yes: true, mode });
      days.push(today());
      const want = layerFiles(id);
      const recordedDay = JSON.parse(want[INDEX]).generatedAt.slice(0, 10);
      assert.deepEqual(betweenRuns(filesIn(dir), days), betweenRuns(byThisVersion(want), [recordedDay]), id);
   }
});
