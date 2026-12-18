import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadManifest, serveViewer } from '../dist/index.js';
import { enumerateRoutes, walkRouteFiles } from '../dist/commands/viewer.js';
import { reservedBeforeNormalizing } from '../dist/lib/fsx.js';
import type { Manifest } from '../dist/lib/manifest.js';
import { copyTree } from './helpers/copytree.ts';

// The names the route walk hands to the containment walk. A plain file is kept by its
// listing type, except a name Win32 reads as a device: the walk is asked about that
// name, and the file is left out when the walk refuses it. So on Windows such a file is
// not a route, as the server refuses it by its name, and the three SDKs list the same
// routes. The predicate's table holds the same rows in the three SDKs.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const exampleDir = path.join(repoRoot, 'examples', 'monorepo');

const WINDOWS = process.platform === 'win32';
const POSIX_ONLY = WINDOWS ? 'Windows reads such a name as a device' : false;
const WINDOWS_ONLY = WINDOWS ? false : 'Windows device names';
const AS_ROOT = process.getuid?.() === 0 ? 'running as root: a closed directory is still searchable' : false;

/** The root the separator-built rows are spelled under, in this platform's own form. */
const ROOT = WINDOWS ? 'C:\\repo' : '/srv/repo';

/** The candidate file names: every one but the last is a name Win32 reads as a device. */
const NAMES = [
   'NUL.md',
   'nul.MD',
   'aux.md',
   'COM1.md',
   'COM\u00b9.md',
   'CONIN$.md',
   'NUL .md',
   'NUL.tar.md',
   'NULL.md',
];

/** Names at the edges of the rule, each with the predicate's answer. */
const EDGE_NAMES: [string, boolean][] = [
   ['NUL', true],
   ['nul.', true],
   ['NUL:x', true],
   ['Con', true],
   ['Prn.md', true],
   ['CONOUT$', true],
   ['conout$.md', true],
   ['CON\u0131N$.md', true],
   ['LPT\u00b3.txt', true],
   ['LPT1 .md', true],
   ['COM0.md', false],
   ['COM10.md', false],
   ['.NUL', false],
   ['nul_.md', false],
   ['CONSOLE.md', false],
   ['LPT.md', false],
   [' NUL.md', false],
   ['NUL\t.md', false],
];

/** The device-named files of the Windows fixture, under the content root. */
const DEVICE_FILES = [
   'NUL.md',
   'aux.md',
   'COM1.md',
   'COM\u00b9.md',
   'CONIN$.md',
   'NUL .md',
   'NUL.tar.md',
   'x/NUL.md',
   'y/nul.MD',
];

/** The predicate's rows: root argument, candidate, answer. A row is spelled with `/` as
 * written, or built with this platform's separator under ROOT, so every answer is the
 * same on every platform. */
function table(): [string, string, boolean][] {
   const section = [...NAMES, 'x/NUL.md'];
   const rows: [string, string, boolean][] = section.map((name) => [
      ROOT,
      path.join(ROOT, 'docs', ...name.split('/')),
      name !== 'NULL.md',
   ]);
   // The shape the route walk hands: the listed name alone, as a child of the root.
   rows.push(...NAMES.map((name): [string, string, boolean] => [ROOT, path.join(ROOT, name), name !== 'NULL.md']));
   rows.push(
      ...section.map((name): [string, string, boolean] => ['C:/repo', `C:/repo/docs/${name}`, name !== 'NULL.md']),
   );
   // The root argument's own names are never read; a candidate outside it is read whole.
   rows.push(
      ['/srv/repo/docs/aux', '/srv/repo/docs/aux/plain.md', false],
      ['/srv/repo', '/srv/repo/docs/aux/plain.md', true],
      ['/srv/NUL/repo', '/srv/NUL/repo/docs/plain.md', false],
      ['/srv/repo', '/srv/other/NUL.md', true],
   );
   // A plain name under a device-named directory: its path holds such a name, and the
   // name alone does not.
   rows.push([ROOT, path.join(ROOT, 'docs', 'aux', 'inner.md'), true], [ROOT, path.join(ROOT, 'inner.md'), false]);
   rows.push(
      ...EDGE_NAMES.map(([name, answer]): [string, string, boolean] => ['/srv/repo', `/srv/repo/docs/${name}`, answer]),
   );
   return rows;
}

const temps: string[] = [];

/** realpath the temp dir: on macOS /tmp is a symlink, which the walk resolves. */
function tmpCopy(prefix: string): string {
   const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
   temps.push(dir);
   copyTree(exampleDir, dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function manifestOf(dir: string): Manifest {
   const { manifest } = loadManifest(dir);
   assert.ok(manifest, 'the fixture has a manifest');
   return manifest;
}

function writeUnder(dir: string, rel: string, text: string): void {
   const abs = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, text);
}

/** The extended-namespace spelling of an absolute Windows path, through which a name
 * Win32 reads as a device can be made and removed. A path on a drive takes the prefix as
 * it is. A path on a share has a prefix of its own, which replaces the path's two leading
 * backslashes: the drive form put in front of a share spells nothing Windows can open. */
function extendedPath(abs: string): string {
   return abs.startsWith('\\\\') ? `\\\\?\\UNC\\${abs.slice(2)}` : `\\\\?\\${abs}`;
}

/** The status the layer's own server answers for each content path. */
async function statuses(dir: string, manifest: Manifest, rels: string[]): Promise<Record<string, number>> {
   const server = await serveViewer(dir, 0, manifest.rootPath);
   const out: Record<string, number> = {};
   try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      for (const rel of rels) {
         const res = await fetch(
            `http://127.0.0.1:${port}/content/${rel.split('/').map(encodeURIComponent).join('/')}`,
         );
         out[rel] = res.status;
         await res.text();
      }
   } finally {
      server.close();
   }
   return out;
}

test('route device names: the predicate answers the shared table', () => {
   const rows = table();
   assert.equal(rows.length, 53, 'the same rows in the three SDKs');
   const wrong = rows
      .filter(([root, candidate, answer]) => reservedBeforeNormalizing(root, candidate) !== answer)
      .map(([root, candidate, answer]) => `${JSON.stringify(root)} ${JSON.stringify(candidate)}: expected ${answer}`);
   assert.deepEqual(wrong, []);
});

test('route device names: a fixture path takes the extended spelling of a drive and of a share', () => {
   assert.equal(extendedPath('C:\\temp\\layer\\docs\\NUL.md'), '\\\\?\\C:\\temp\\layer\\docs\\NUL.md');
   assert.equal(
      extendedPath('\\\\host\\share\\temp\\layer\\docs\\NUL.md'),
      '\\\\?\\UNC\\host\\share\\temp\\layer\\docs\\NUL.md',
   );
});

test('route device names: a plain file with such a name is listed off Windows', { skip: POSIX_ONLY }, async () => {
   const dir = tmpCopy('leji-route-device-listed-');
   const manifest = manifestOf(dir);
   const before = walkRouteFiles(dir, manifest);
   const added = ['NUL.md', 'aux.md', 'x/NUL.md', 'aux/inner.md', 'NULL.md'];
   for (const rel of added) writeUnder(path.join(dir, 'docs'), rel, '# a document\n');
   // Off Windows the walk applies no device rule, so each is kept as at the base.
   const walked = walkRouteFiles(dir, manifest);
   assert.deepEqual(walked, [...before, ...added].sort());
   // The loop the Windows test runs, proven here first.
   const served = await statuses(dir, manifest, walked);
   assert.deepEqual(served, Object.fromEntries(walked.map((rel) => [rel, 200])));
});

test(
   'route device names: under a device-named directory that cannot be searched, such a name is left out and a plain name is kept',
   { skip: POSIX_ONLY || AS_ROOT },
   (t) => {
      const dir = tmpCopy('leji-route-device-closed-');
      const manifest = manifestOf(dir);
      const before = walkRouteFiles(dir, manifest);
      const closed = path.join(dir, 'docs', 'aux');
      fs.mkdirSync(closed);
      fs.writeFileSync(path.join(closed, 'inner.md'), '# a plain name\n');
      fs.writeFileSync(path.join(closed, 'NUL.md'), '# a device name\n');
      // Listed, not searched: the walk's own look at a child is refused.
      fs.chmodSync(closed, 0o444);
      let walked: string[] = [];
      try {
         let typed: Record<string, boolean> = {};
         try {
            typed = Object.fromEntries(
               fs.readdirSync(closed, { withFileTypes: true }).map((e) => [e.name, e.isFile()]),
            );
         } catch {
            typed = {};
         }
         if (Object.keys(typed).length !== 2 || typed['inner.md'] !== true || typed['NUL.md'] !== true) {
            t.skip('this platform does not type an entry of a directory it cannot search');
            return;
         }
         walked = walkRouteFiles(dir, manifest);
      } finally {
         fs.chmodSync(closed, 0o755);
      }
      // The device name is handed to the walk, which cannot settle it, so it is left out;
      // the plain name is read on its own, not with its directory's, and kept.
      assert.deepEqual(walked, [...before, 'aux/inner.md'].sort());
   },
);

test(
   'route device names: Windows leaves such a file out of the route list and serve refuses it',
   { skip: WINDOWS_ONLY },
   async (t) => {
      const dir = tmpCopy('leji-route-device-windows-');
      const manifest = manifestOf(dir);
      const before = walkRouteFiles(dir, manifest);
      const docs = path.join(dir, 'docs');
      fs.mkdirSync(path.join(docs, 'x'));
      fs.mkdirSync(path.join(docs, 'y'));
      const made: string[] = [];
      const typed: Record<string, boolean> = {};
      let walked: string[];
      let routes: string[];
      let served: Record<string, number>;
      let native: string;
      try {
         // The plain spelling names the device, so each file is made and removed through
         // the extended namespace.
         for (const rel of DEVICE_FILES) {
            const target = extendedPath(path.join(docs, ...rel.split('/')));
            fs.writeFileSync(target, '# a device name\n');
            made.push(target);
         }
         fs.writeFileSync(path.join(docs, 'NULL.md'), '# a plain name\n');
         for (const rel of DEVICE_FILES) {
            const parts = rel.split('/');
            const name = parts.pop()!;
            const entry = fs
               .readdirSync(path.join(docs, ...parts), { withFileTypes: true })
               .find((e) => e.name === name);
            if (entry !== undefined) typed[rel] = entry.isFile();
         }
         walked = walkRouteFiles(dir, manifest);
         routes = enumerateRoutes(dir, manifest);
         served = await statuses(dir, manifest, [...walked, 'NUL.md']);
         try {
            native = fs.realpathSync.native(path.join(docs, 'NUL.md'));
         } catch (err) {
            native = String(err);
         }
      } finally {
         for (const target of made) fs.unlinkSync(target);
      }
      t.diagnostic(`windows route list: ${JSON.stringify(routes)}`);
      t.diagnostic(`windows serve /content/NUL.md: ${served['NUL.md']}`);
      t.diagnostic(`windows native resolver, NUL.md: ${native}`);
      assert.deepEqual(typed, Object.fromEntries(DEVICE_FILES.map((rel) => [rel, true])), 'each is a plain file');
      assert.deepEqual(walked, [...before, 'NULL.md'].sort(), 'only the plain sibling is added');
      assert.deepEqual(
         DEVICE_FILES.filter((rel) => routes.includes(rel)),
         [],
         'no such name is a route',
      );
      assert.ok(routes.includes('NULL.md'));
      const listed = Object.fromEntries(Object.entries(served).filter(([rel]) => rel !== 'NUL.md'));
      assert.deepEqual(listed, Object.fromEntries(walked.map((rel) => [rel, 200])), 'every listed file is served');
      assert.equal(served['NUL.md'], 403, 'the server refuses such a name');
   },
);
