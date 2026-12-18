import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
   type HydrateOutcome,
   cacheKeyFor,
   createResolverFileExclusive,
   hydrateMounts,
   locateMount,
   normalizeSource,
   projectedLinkRefusal,
   publishCacheEntry,
   resolverFileNameRefusal,
   writeResolverFile,
} from '../dist/lib/mounts.js';
import { loadManifest, run } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');
const hostExample = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
const POSIX_ONLY = process.platform === 'win32' ? 'POSIX only: these links are materialized on disk' : false;
const NAME = 'acme-product-context';
const IDENTITY = normalizeSource('https://github.com/acme/product-context')!;

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});
function tmpdir(): string {
   const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-projection-links-')));
   temps.push(dir);
   return dir;
}

function git(cwd: string, args: string[], input?: string): string {
   return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      input,
      encoding: 'utf8',
      env: { ...process.env, GIT_DIR: undefined },
   }).trim();
}

/** Commit `links` (path to raw target) on top of the sibling's HEAD, staged straight into
 * the index, so no link has to exist in a working tree. */
function commitLinks(sibling: string, links: Record<string, string>): string {
   for (const [rel, target] of Object.entries(links)) {
      const oid = git(sibling, ['hash-object', '-w', '--stdin'], target);
      git(sibling, ['update-index', '--add', '--cacheinfo', `120000,${oid},${rel}`]);
   }
   git(sibling, ['commit', '-q', '--allow-empty', '-m', 'links']);
   return git(sibling, ['rev-parse', 'HEAD']);
}

/**
 * A sandbox holding a committed sibling and a host that mounts it at the pin, through a
 * hint. The sibling's closure is its boot profile and one category index, beside two
 * pages under `docs/`; `rootPath` decides the selection.
 */
function mounted(
   links: Record<string, string>,
   opts: { rootPath?: string; files?: Record<string, string>; agents?: Record<string, string> } = {},
): { dir: string; host: string; sibling: string; pin: string } {
   const dir = tmpdir();
   const sibling = path.join(dir, 'sibling');
   const files: Record<string, string> = {
      'leji.json':
         JSON.stringify({
            leji: '1.0',
            name: NAME,
            rootPath: opts.rootPath ?? 'docs/',
            bootProfilePath: 'meta/boot-profile.md',
            categories: { domain: { indexes: ['docs/index/domain.md'] } },
            owners: { primary: { name: 'Sibling Owner' } },
            ...(opts.agents ? { agents: opts.agents } : {}),
         }) + '\n',
      'meta/boot-profile.md': '# Boot\n',
      'docs/index/domain.md': '# Domain index\n',
      'docs/file.md': '# File\n',
      'docs/sub/page.md': '# Page\n',
      ...opts.files,
   };
   for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(sibling, rel)), { recursive: true });
      fs.writeFileSync(path.join(sibling, rel), body);
   }
   git(sibling, ['init', '-q', '-b', 'main']);
   git(sibling, ['add', '-A']);
   git(sibling, ['commit', '-q', '-m', 'seed']);
   const pin = commitLinks(sibling, links);
   const host = path.join(dir, 'host');
   copyTree(hostExample, host);
   const mp = path.join(host, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.federation.mounts[0].pin = pin;
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   fs.mkdirSync(path.join(host, '.leji'), { recursive: true });
   fs.writeFileSync(
      path.join(host, '.leji', 'mounts.local.json'),
      JSON.stringify({ mounts: { [NAME]: { repo: '../sibling' } } }) + '\n',
   );
   return { dir, host, sibling, pin };
}

function hydrateOne(host: string): HydrateOutcome {
   return hydrateMounts(host, loadManifest(host).manifest!, {}).outcomes[0];
}

/** `leji mounts hydrate --json`, in process: the exit code and the document. */
async function hydrateCli(host: string): Promise<{ code: number; doc: { ok: boolean; outcomes: HydrateOutcome[] } }> {
   const lines: string[] = [];
   const log = console.log;
   console.log = (...a: unknown[]) => lines.push(a.join(' '));
   try {
      const code = await run(['mounts', 'hydrate', '--json', '--root', host]);
      return { code, doc: JSON.parse(lines.join('\n')) };
   } finally {
      console.log = log;
   }
}

/** Every entry under `dir` but `skip`, with a file's bytes or a link's target. */
function state(dir: string, skip: string): string[] {
   const out: string[] = [];
   const walk = (d: string): void => {
      for (const name of fs.readdirSync(d).sort()) {
         const abs = path.join(d, name);
         if (abs === skip) continue;
         const st = fs.lstatSync(abs);
         if (st.isSymbolicLink()) out.push(`${abs} -> ${fs.readlinkSync(abs)}`);
         else if (st.isDirectory()) walk(abs);
         else out.push(`${abs} ${st.mode} ${fs.readFileSync(abs).toString('hex')}`);
      }
   };
   walk(dir);
   return out;
}

function cacheEntry(host: string, pin: string): string {
   return path.join(host, '.leji', 'mounts', 'cache', cacheKeyFor(IDENTITY, pin));
}

test('mounts: the projected-link cases agree with the shared table', () => {
   const file = path.join(repoRoot, 'fixtures', 'projection-links', 'cases.json');
   const { cases } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      cases: {
         name: string;
         selected: string[];
         files: string[];
         links: { path: string; target: string }[];
         refusal: string | null;
      }[];
   };
   assert.ok(cases.length > 0);
   for (const c of cases) {
      const links = c.links.map((l) => ({ relPath: l.path, target: l.target }));
      assert.equal(projectedLinkRefusal(c.files, links, new Set(c.selected)), c.refusal, c.name);
   }
});

test('mounts: a chain of 255 followed links is accepted and 256 is refused', () => {
   const chain = (n: number) =>
      Array.from({ length: n + 1 }, (_, i) => ({ relPath: `docs/c${i}`, target: i === n ? 'end.md' : `c${i + 1}` }));
   const check = (n: number) => projectedLinkRefusal(['docs/end.md'], chain(n), new Set(['docs']));
   assert.equal(check(255), null);
   assert.equal(check(256), 'symlink docs/c0 escapes the projection');
});

for (const name of ['complete', 'metadata.json', 'COMPLETE']) {
   test(
      `mounts: a link at the cache file name ${name} is refused and nothing outside the cache changes`,
      { skip: POSIX_ONLY },
      async () => {
         const { dir, host } = mounted({ [name]: 'docs/file.md' }, { rootPath: '.' });
         const before = state(dir, path.join(host, '.leji'));
         const { code, doc } = await hydrateCli(host);
         assert.equal(code, 1);
         assert.equal(doc.ok, false);
         assert.deepEqual(
            [doc.outcomes[0].status, doc.outcomes[0].detail],
            ['error', `unsupported entry 120000 ${name} in the pinned tree`],
         );
         assert.equal(locateMount(host, loadManifest(host).manifest!, NAME).present, false);
         assert.deepEqual(state(dir, path.join(host, '.leji')), before);
      },
   );
}

test('mounts: a projected link is judged by where it resolves', { skip: POSIX_ONLY }, () => {
   const { host, pin } = mounted({ 'docs/esc.md': 'sub/up/../../outside.md', 'docs/sub/up': '..' });
   const outcome = hydrateOne(host);
   assert.deepEqual([outcome.status, outcome.detail], ['error', 'symlink docs/esc.md escapes the projection']);
   assert.equal(fs.existsSync(path.join(cacheEntry(host, pin), 'projection')), false);
});

test('mounts: a path beneath a link in another letter case is refused', { skip: POSIX_ONLY }, () => {
   const { host } = mounted({ 'docs/Dl': 'sub', 'docs/dl/inner.md': '../file.md' });
   const outcome = hydrateOne(host);
   assert.deepEqual([outcome.status, outcome.detail], ['error', 'unsafe path in the pinned tree: docs/dl/inner.md']);
});

test(
   'mounts: the cache file writer creates, and refuses a name where anything already stands',
   { skip: POSIX_ONLY },
   () => {
      const dir = tmpdir();
      assert.equal(writeResolverFile(dir, 'complete', 'new'), true);
      assert.equal(fs.readFileSync(path.join(dir, 'complete'), 'utf8'), 'new');
      fs.writeFileSync(path.join(dir, 'metadata.json'), 'old', { mode: 0o600 });
      fs.chmodSync(path.join(dir, 'metadata.json'), 0o600);
      assert.equal(writeResolverFile(dir, 'metadata.json', 'rewritten'), false);
      assert.equal(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8'), 'old');
      assert.equal(fs.statSync(path.join(dir, 'metadata.json')).mode & 0o777, 0o600);
      // A link to a file beside it: refused, and neither the file nor the link changes.
      const linked = tmpdir();
      fs.writeFileSync(path.join(linked, 'beside.txt'), 'kept');
      fs.symlinkSync('beside.txt', path.join(linked, 'complete'));
      assert.equal(writeResolverFile(linked, 'complete', 'x'), false);
      assert.equal(fs.readFileSync(path.join(linked, 'beside.txt'), 'utf8'), 'kept');
      assert.equal(fs.readlinkSync(path.join(linked, 'complete')), 'beside.txt');
      // A link whose target does not exist: refused, and nothing is created.
      const dangling = tmpdir();
      fs.symlinkSync('absent.txt', path.join(dangling, 'metadata.json'));
      assert.equal(writeResolverFile(dangling, 'metadata.json', 'x'), false);
      assert.equal(fs.existsSync(path.join(dangling, 'absent.txt')), false);
      // A directory: refused.
      const directory = tmpdir();
      fs.mkdirSync(path.join(directory, 'complete'));
      assert.equal(writeResolverFile(directory, 'complete', 'x'), false);
      assert.deepEqual(fs.readdirSync(path.join(directory, 'complete')), []);
   },
);

test('mounts: the exclusive create reports an occupied name and follows nothing', { skip: POSIX_ONLY }, () => {
   const dir = tmpdir();
   fs.writeFileSync(path.join(dir, 'beside.txt'), 'kept');
   fs.symlinkSync('beside.txt', path.join(dir, 'to-file'));
   assert.equal(createResolverFileExclusive(path.join(dir, 'to-file'), 'x'), false);
   assert.equal(fs.readFileSync(path.join(dir, 'beside.txt'), 'utf8'), 'kept');
   assert.equal(fs.readlinkSync(path.join(dir, 'to-file')), 'beside.txt');
   fs.symlinkSync('absent.txt', path.join(dir, 'to-nothing'));
   assert.equal(createResolverFileExclusive(path.join(dir, 'to-nothing'), 'x'), false);
   assert.equal(fs.existsSync(path.join(dir, 'absent.txt')), false);
   fs.writeFileSync(path.join(dir, 'regular'), 'kept');
   assert.equal(createResolverFileExclusive(path.join(dir, 'regular'), 'x'), false);
   assert.equal(fs.readFileSync(path.join(dir, 'regular'), 'utf8'), 'kept');
   assert.equal(createResolverFileExclusive(path.join(dir, 'fresh'), 'x'), true);
   assert.equal(fs.readFileSync(path.join(dir, 'fresh'), 'utf8'), 'x');
});

test('mounts: publication refuses anything at a cache file name', { skip: POSIX_ONLY }, () => {
   const plant = (name: string, kind: 'link' | 'dir' | 'file') => {
      const root = tmpdir();
      const cacheDir = path.join(root, 'entry');
      const staging = path.join(cacheDir, '.staging');
      fs.mkdirSync(path.join(staging, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(staging, 'docs', 'file.md'), '# File\n');
      if (kind === 'link') fs.symlinkSync('docs/file.md', path.join(staging, name));
      else if (kind === 'file') fs.writeFileSync(path.join(staging, name), 'own\n');
      else fs.mkdirSync(path.join(staging, name));
      const r = publishCacheEntry(root, cacheDir, staging, '{}\n');
      assert.deepEqual(r, { status: 'error', detail: 'the projection could not be published into the cache' }, name);
      assert.deepEqual(fs.readdirSync(cacheDir), [], 'no staging and no projection remain');
   };
   plant('metadata.json', 'link');
   plant('complete', 'link');
   plant('complete', 'dir');
   plant('metadata.json', 'file');
});

test("mounts: the cache entry's own files are written only through the writer", () => {
   const src = path.join(pkgRoot, 'src', 'lib', 'mounts.ts');
   const file = ts.createSourceFile(src, fs.readFileSync(src, 'utf8'), ts.ScriptTarget.Latest, true);
   const WRITES = new Set(['writeFileSync', 'appendFileSync', 'openSync', 'copyFileSync', 'cpSync', 'symlinkSync']);
   const HELPERS = new Set(['writeResolverFile', 'createResolverFileExclusive']);
   const enclosing = (n: ts.Node): string => {
      for (let p = n.parent; p !== undefined; p = p.parent) {
         if (ts.isFunctionDeclaration(p) && p.name !== undefined) return p.name.text;
      }
      return '<module>';
   };
   const stray: string[] = [];
   const written: string[] = [];
   const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
         const args = n.arguments.map((a) => a.getText());
         if (WRITES.has(n.expression.name.text) && !HELPERS.has(enclosing(n))) {
            if (args.some((a) => /metadata\.json|'complete'|completeMarker/.test(a))) stray.push(n.getText());
         }
      }
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'writeResolverFile') {
         written.push(`${enclosing(n)}: ${n.arguments[1]?.getText()}`);
      }
      ts.forEachChild(n, visit);
   };
   visit(file);
   assert.deepEqual(stray, []);
   assert.deepEqual(written, [
      "publishCacheEntry: 'metadata.json'",
      "publishCacheEntry: 'complete'",
      "verifyProjection: 'complete'",
      "verifyProjection: 'metadata.json'",
   ]);
});

test(
   'mounts: a link beside a directory the filesystem folds onto its name fails extraction',
   { skip: POSIX_ONLY },
   (t) => {
      // A pair the case rule keeps apart and a case-insensitive filesystem may not.
      const probe = tmpdir();
      fs.writeFileSync(path.join(probe, '\u00e9'), '');
      if (!fs.existsSync(path.join(probe, '\u00c9'))) {
         t.skip('this filesystem keeps \u00e9 and \u00c9 apart, so the shape cannot arise here');
         return;
      }
      const { host, pin } = mounted({ 'docs/\u00c9': 'sub', 'docs/\u00e9/inner.md': '../file.md' });
      assert.throws(() => hydrateOne(host), { code: 'EEXIST' });
      const entry = cacheEntry(host, pin);
      const staging = fs.readdirSync(entry).filter((n) => n.startsWith('.staging-'));
      assert.equal(staging.length, 1);
      assert.deepEqual(fs.readdirSync(path.join(entry, staging[0], 'docs', 'sub')), ['page.md']);
   },
);

test('mounts: projected links that resolve inside are published verbatim and verify', { skip: POSIX_ONLY }, () => {
   const links = {
      'docs/back.md': 'dl/../file.md',
      'docs/chain.md': 'via-dl.md',
      'docs/crit.md': '../meta/boot-profile.md',
      'docs/dangling.md': 'sub/missing.md',
      'docs/dl': 'sub/',
      'docs/notes.md': 'notes:draft.md',
      'docs/self': '.',
      'docs/sub/up.md': '../file.md',
      'docs/via-dl.md': 'dl/page.md',
   };
   const { host, pin } = mounted(links);
   assert.equal(hydrateOne(host).status, 'hydrated');
   const projection = path.join(cacheEntry(host, pin), 'projection');
   for (const [rel, target] of Object.entries(links)) {
      assert.equal(fs.readlinkSync(path.join(projection, ...rel.split('/'))), target, rel);
   }
   assert.equal(locateMount(host, loadManifest(host).manifest!, NAME).verified, true);
   assert.equal(hydrateOne(host).status, 'cached');
});

test('mounts: leji status reports a projected link that resolves outside', async () => {
   const { sibling } = mounted({ 'docs/esc.md': 'sub/up/../../outside.md', 'docs/sub/up': '..' });
   const lines: string[] = [];
   const log = console.log;
   console.log = (...a: unknown[]) => lines.push(a.join(' '));
   try {
      await run(['status', '--json', '--root', sibling]);
   } finally {
      console.log = log;
   }
   const { projection } = JSON.parse(lines.join('\n'));
   assert.deepEqual([projection.state, projection.detail], ['fail', 'symlink docs/esc.md escapes the projection']);
});

test('mounts: a directory at a cache file name is the mount error and the run goes on', async () => {
   const { host, sibling, pin } = mounted({}, { rootPath: '.', files: { 'complete/held.md': '# Held\n' } });
   // A second mount of the same repository at a later commit without the directory.
   git(sibling, ['rm', '-r', '-q', 'complete']);
   git(sibling, ['commit', '-q', '-m', 'conforming']);
   const conforming = git(sibling, ['rev-parse', 'HEAD']);
   const mp = path.join(host, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.federation.mounts.push({ ...m.federation.mounts[0], name: 'acme-second', pin: conforming });
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   fs.writeFileSync(
      path.join(host, '.leji', 'mounts.local.json'),
      JSON.stringify({ mounts: { [NAME]: { repo: '../sibling' }, 'acme-second': { repo: '../sibling' } } }) + '\n',
   );
   const { code, doc } = await hydrateCli(host);
   assert.equal(code, 1);
   assert.deepEqual(
      doc.outcomes.map((o) => [o.name, o.status, o.detail]),
      [
         [NAME, 'error', 'the projection could not be published into the cache'],
         ['acme-second', 'hydrated', undefined],
      ],
   );
   assert.deepEqual(fs.readdirSync(cacheEntry(host, pin)), [], 'no projection and no staging remain');
});

test('mounts: a drive-qualified link target is refused before extraction', () => {
   const { host, pin } = mounted({ 'docs/l.md': 'C:/x' });
   const outcome = hydrateOne(host);
   assert.deepEqual(
      [outcome.status, outcome.detail, outcome.projectionFailed],
      ['error', 'unsafe symlink target in docs/l.md', true],
   );
   assert.deepEqual(fs.readdirSync(cacheEntry(host, pin)), []);
});

test('mounts: a link that steps out of a name the projection does not create is refused', { skip: POSIX_ONLY }, () => {
   const { host } = mounted({ 'docs/l.md': 'missing/../file.md' });
   const outcome = hydrateOne(host);
   assert.deepEqual([outcome.status, outcome.detail], ['error', 'symlink docs/l.md escapes the projection']);
});

test('mounts: a link at a cache file name is refused even when the closure is incomplete', async () => {
   const { host } = mounted({ complete: 'docs/file.md' }, { rootPath: '.', agents: { core: 'profiles/missing.md' } });
   const { code, doc } = await hydrateCli(host);
   assert.equal(code, 1);
   assert.deepEqual(
      [doc.outcomes[0].status, doc.outcomes[0].detail],
      ['error', 'unsupported entry 120000 complete in the pinned tree'],
   );
});

test('mounts: the cache file name cases agree with the shared table', () => {
   const file = path.join(repoRoot, 'fixtures', 'projection-links', 'resolver-file-names.json');
   const { cases } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      cases: { name: string; mode: string; path: string; refusal: string | null }[];
   };
   assert.ok(cases.length > 0);
   for (const c of cases) assert.equal(resolverFileNameRefusal(c.mode, c.path), c.refusal, c.name);
});

for (const name of ['metadata.json', 'complete', 'Metadata.JSON']) {
   test(`mounts: a file at the cache file name ${name} is refused and nothing is published`, async () => {
      const { host, pin } = mounted({}, { rootPath: '.', files: { [name]: '{ "own": true }\n' } });
      const { code, doc } = await hydrateCli(host);
      assert.equal(code, 1);
      assert.equal(doc.ok, false);
      assert.deepEqual(
         [doc.outcomes[0].status, doc.outcomes[0].detail, doc.outcomes[0].projectionFailed],
         ['error', `unsupported entry 100644 ${name} in the pinned tree`, true],
      );
      assert.equal(locateMount(host, loadManifest(host).manifest!, NAME).present, false);
      assert.deepEqual(fs.readdirSync(cacheEntry(host, pin)), [], 'no projection and no staging remain');
   });
}

test('mounts: a file at both cache file names is refused naming the first listed, complete', async () => {
   const { host } = mounted({}, { rootPath: '.', files: { 'metadata.json': '{}\n', complete: 'own\n' } });
   const { code, doc } = await hydrateCli(host);
   assert.equal(code, 1);
   assert.deepEqual(
      [doc.outcomes[0].status, doc.outcomes[0].detail],
      ['error', 'unsupported entry 100644 complete in the pinned tree'],
   );
});

test('mounts: a file a manifest path puts at a cache file name is refused', () => {
   const { host } = mounted({}, { agents: { core: 'complete' }, files: { complete: '# Core\n' } });
   const outcome = hydrateOne(host);
   assert.deepEqual(
      [outcome.status, outcome.detail],
      ['error', 'unsupported entry 100644 complete in the pinned tree'],
   );
});

test('mounts: files at the cache file names below the top are published as committed', () => {
   const files: Record<string, string> = {
      'docs/metadata.json': '{ "own": true }\n',
      'docs/complete': 'own\n',
      'metadata.json': '{ "top": true }\n',
   };
   const { host, pin } = mounted({}, { files });
   assert.equal(hydrateOne(host).status, 'hydrated');
   const projection = path.join(cacheEntry(host, pin), 'projection');
   for (const rel of ['docs/metadata.json', 'docs/complete']) {
      assert.equal(fs.readFileSync(path.join(projection, rel), 'utf8'), files[rel], rel);
   }
   assert.notEqual(fs.readFileSync(path.join(projection, 'metadata.json'), 'utf8'), files['metadata.json']);
   assert.equal(locateMount(host, loadManifest(host).manifest!, NAME).verified, true);
   assert.equal(hydrateOne(host).status, 'cached');
});

test('mounts: leji status reports a file at a cache file name', async () => {
   const { sibling } = mounted({}, { rootPath: '.', files: { 'metadata.json': '{}\n' } });
   const lines: string[] = [];
   const log = console.log;
   console.log = (...a: unknown[]) => lines.push(a.join(' '));
   try {
      await run(['status', '--json', '--root', sibling]);
   } finally {
      console.log = log;
   }
   const { projection } = JSON.parse(lines.join('\n'));
   assert.deepEqual(
      [projection.state, projection.detail],
      ['fail', 'unsupported entry 100644 metadata.json in the pinned tree'],
   );
});

test('mounts: a file at a cache file name is refused even when the closure is incomplete', async () => {
   const files = { complete: 'own\n' };
   const { host } = mounted({}, { rootPath: '.', agents: { core: 'profiles/missing.md' }, files });
   const { code, doc } = await hydrateCli(host);
   assert.equal(code, 1);
   assert.deepEqual(
      [doc.outcomes[0].status, doc.outcomes[0].detail],
      ['error', 'unsupported entry 100644 complete in the pinned tree'],
   );
});
