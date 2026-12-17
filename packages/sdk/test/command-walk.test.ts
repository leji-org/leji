import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
   badgeRun,
   buildViewer,
   buildWritePlan,
   conformanceReport,
   detectEcosystem,
   generateViewer,
   loadManifest,
   resolvedProfilePage,
   serveViewer,
   validateLayer,
} from '../dist/index.js';
import { walkRouteFiles } from '../dist/commands/viewer.js';
import { classifyTarget } from '../dist/internal/create.js';
import { guardRoot, openVerifiedSource, resolvedUnderRoot } from '../dist/lib/fsx.js';
import { gitShowHead } from '../dist/lib/git.js';
import { resolveLocalCli } from '../dist/lib/localcli.js';
import { normalizeSource, objectSourceCandidates } from '../dist/lib/mounts.js';
import { copyTree } from './helpers/copytree.ts';

// Every command that hands an in-repository path to a resolver resolves it by the
// containment walk, from the root the command judged, and acts on the location the
// walk returns. Each site is driven here under a root reached through a link, with a
// link in the repository that climbs out of it, enters `outside/`, steps back and names
// a target inside again. Each case runs twice, with `outside/` present and with it
// removed, and the outcome is the same both times: what stands outside the layer root
// decides nothing. Where the site writes, the whole tree is compared before and after.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(testDir, '..');
const srcDir = path.join(pkgDir, 'src');
const repoRoot = path.resolve(pkgDir, '..', '..');
const exampleDir = path.join(repoRoot, 'examples', 'monorepo');
const handoffDir = path.join(repoRoot, 'fixtures', 'handoff', 'node-eligible');

const WINDOWS = process.platform === 'win32';
const POSIX_ONLY = WINDOWS ? 'POSIX only: the links here are POSIX symbolic links' : false;
const AS_ROOT = process.getuid?.() === 0 ? 'running as root: a closed file or directory is still readable' : false;

/** The bytes an export writes first into its index.html: a directory carrying them is a
 * previous export, which the export may clear. */
const EXPORT_MARKER = '<!--\n  Leji viewer (leji viewer build).\n';

/** A self entry no fixture can be, so the hand-off's recursion guard never decides. */
const NOT_SELF = path.join(os.tmpdir(), 'leji-not-the-running-entry.js');

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The fixture: `base/` holding the layer `repo/`, a link `via -> repo` that every
 * command is given as its root, and `outside/` with one file in it. */
interface Linked {
   base: string;
   /** The resolved root: the repository itself. */
   R: string;
   /** The root as the commands receive it. */
   via: string;
   outside: string;
}

function linkedLayer(from: string = exampleDir): Linked {
   const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-command-walk-')));
   temps.push(base);
   const R = path.join(base, 'repo');
   if (from === '') fs.mkdirSync(R);
   else copyTree(from, R);
   fs.symlinkSync('repo', path.join(base, 'via'), 'dir');
   const outside = path.join(base, 'outside');
   fs.mkdirSync(outside);
   fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'outside the repository\n');
   return { base, R, via: path.join(base, 'via'), outside };
}

/** A link at `rel` in the repository whose text climbs out of it, enters `outside/`,
 * steps back and names `target` in the repository again. */
function outAndBack(R: string, rel: string, target: string): void {
   const abs = path.join(R, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.symlinkSync(`${'../'.repeat(rel.split('/').length)}outside/../repo/${target}`, abs);
}

/** Write `body` at `rel` under `dir`, its parents included. */
function put(dir: string, rel: string, body: string): void {
   const abs = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, body);
}

/** Run `check` on a fresh fixture with `outside/` present, then on another with it
 * removed, and hand back both answers. */
function bothStates<T>(make: () => Linked, check: (t: Linked) => T): [T, T] {
   const present = make();
   const a = check(present);
   const absent = make();
   fs.rmSync(absent.outside, { recursive: true, force: true });
   return [a, check(absent)];
}

async function bothStatesAsync<T>(make: () => Linked, check: (t: Linked) => Promise<T>): Promise<[T, T]> {
   const present = make();
   const a = await check(present);
   const absent = make();
   fs.rmSync(absent.outside, { recursive: true, force: true });
   return [a, await check(absent)];
}

/** Assert one outcome in both states. */
function sameInBoth<T>(make: () => Linked, check: (t: Linked) => T, expected: T, what: string): void {
   const [present, absent] = bothStates(make, check);
   assert.deepEqual(present, expected, `${what}, with outside/ present`);
   assert.deepEqual(absent, expected, `${what}, with outside/ removed`);
}

/** Every path under `dir` with its kind and bytes, links by their text, following
 * nothing, so a write anywhere in the fixture (inside or outside) shows. */
function treeOf(dir: string): string[] {
   const out: string[] = [];
   const walk = (abs: string, rel: string): void => {
      for (const name of fs.readdirSync(abs).sort()) {
         const childAbs = path.join(abs, name);
         const childRel = rel === '' ? name : `${rel}/${name}`;
         const st = fs.lstatSync(childAbs);
         if (st.isSymbolicLink()) out.push(`${childRel} -> ${fs.readlinkSync(childAbs)}`);
         else if (st.isDirectory()) {
            out.push(`${childRel}/`);
            walk(childAbs, childRel);
         } else {
            out.push(`${childRel} ${crypto.createHash('sha256').update(fs.readFileSync(childAbs)).digest('hex')}`);
         }
      }
   };
   walk(dir, '');
   return out;
}

function manifestOf(root: string) {
   const { manifest } = loadManifest(root);
   assert.ok(manifest !== null, 'the fixture has a manifest');
   return manifest;
}

/** One export over the fixture: its refusal, or null when it wrote, and whether the
 * fixture's tree moved, inside or outside. */
function exportOutcome(
   t: Linked,
   out: string | undefined,
   manifest = manifestOf(t.via),
): { refusal: string | null; changed: boolean; viewer: boolean } {
   const before = treeOf(t.base);
   let refusal: string | null = null;
   try {
      buildViewer(t.via, manifest, out);
   } catch (e) {
      refusal = (e as Error).message;
   }
   return {
      refusal,
      changed: JSON.stringify(before) !== JSON.stringify(treeOf(t.base)),
      viewer: fs.existsSync(path.join(t.R, '.leji', 'viewer')),
   };
}

/** The refusal's reason, without the path it names. */
function reason(refusal: string | null): string | null {
   if (refusal === null) return null;
   if (refusal.includes('resolves outside the repository')) return 'outside';
   if (refusal.includes('cannot be resolved')) return 'unresolvable';
   if (refusal.includes('(private)')) return 'private';
   if (refusal.includes('neither empty nor a previous viewer export')) return 'occupied';
   return refusal;
}

/** The fixture's tree outside the repository, which no run may change. */
function outsideTree(t: Linked): string[] {
   return treeOf(t.base).filter((line) => !line.startsWith('repo/') && !line.startsWith('repo '));
}

function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      env: {
         ...process.env,
         GIT_DIR: undefined,
         GIT_AUTHOR_NAME: 'Leji Fixtures',
         GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
         GIT_COMMITTER_NAME: 'Leji Fixtures',
         GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
         GIT_CONFIG_NOSYSTEM: '1',
      },
      encoding: 'utf8',
   }).trim();
}

/** The repository committed whole, so the history check has a HEAD to read. */
function committed(R: string): void {
   git(R, 'init', '-q');
   git(R, 'add', '-A');
   git(R, 'commit', '-q', '-m', 'fixture');
}

/** Issue one request with the path exactly as written. */
function request(port: number, urlPath: string): Promise<number> {
   return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
         res.resume();
         res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
   });
}

async function requestBody(port: number, urlPath: string): Promise<string> {
   return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
         const chunks: Buffer[] = [];
         res.on('data', (c: Buffer) => chunks.push(c));
         res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error', reject);
      req.end();
   });
}

/** Serve `root` on a free port, run `fn` against it, and close it. */
async function serving<T>(root: string, rootRel: string, fn: (port: number) => Promise<T>): Promise<T> {
   const server = await serveViewer(root, 0, rootRel);
   try {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      return await fn(address.port);
   } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
   }
}

// --- leji export --------------------------------------------------------------

test('export, the output path: a default output linked out of the repository and back is refused, and nothing is written', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      put(t.R, 'published/index.html', `${EXPORT_MARKER}-->\n`);
      put(t.R, 'published/stale.txt', 'from a previous export\n');
      outAndBack(t.R, '.leji/dist', 'published');
      return t;
   };
   sameInBoth(
      make,
      (t) => {
         const o = exportOutcome(t, undefined);
         return { reason: reason(o.refusal), changed: o.changed, viewer: o.viewer };
      },
      { reason: 'outside', changed: false, viewer: false },
      'the default output',
   );
});

test('export, a parent of the output path linked out of the repository and back is refused, and nothing is written', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      fs.mkdirSync(path.join(t.R, 'landing'));
      outAndBack(t.R, 'via-out', 'landing');
      return t;
   };
   sameInBoth(
      make,
      (t) => {
         const o = exportOutcome(t, 'via-out/site');
         return { reason: reason(o.refusal), changed: o.changed, viewer: o.viewer };
      },
      { reason: 'outside', changed: false, viewer: false },
      '--out via-out/site',
   );
});

test('export, an absolute --out spelled through the root as the command received it is written', () => {
   const t = linkedLayer();
   const outside = outsideTree(t);
   const o = exportOutcome(t, path.join(t.via, 'site'));
   assert.equal(o.refusal, null);
   assert.ok(fs.existsSync(path.join(t.R, 'site', 'index.html')), 'the export is at repo/site');
   assert.deepEqual(outsideTree(t), outside, 'nothing is written outside the repository');
});

test('export, a relative --out that climbs out of the root and back in by the received root name is written', () => {
   const t = linkedLayer();
   const outside = outsideTree(t);
   const o = exportOutcome(t, path.join('..', 'via', 'site'));
   assert.equal(o.refusal, null);
   assert.ok(fs.existsSync(path.join(t.R, 'site', 'index.html')), 'the export is at repo/site');
   assert.deepEqual(outsideTree(t), outside, 'nothing is written outside the repository');
});

test('export, a .. after a link in a relative --out cancels the name before it, by its text', () => {
   const t = linkedLayer();
   fs.mkdirSync(path.join(t.R, 'storage', 'deep'), { recursive: true });
   fs.symlinkSync(path.join('storage', 'deep'), path.join(t.R, 'hop'), 'dir');
   const o = exportOutcome(t, 'hop/../site');
   assert.equal(o.refusal, null);
   assert.ok(fs.existsSync(path.join(t.R, 'site', 'index.html')), 'the export is at repo/site');
   assert.deepEqual(treeOf(path.join(t.R, 'storage')), ['deep/'], 'nothing is written under repo/storage');
});

test('export, a .. after a regular file in a relative --out cancels the name before it, by its text', () => {
   const t = linkedLayer();
   put(t.R, 'plain.txt', 'a regular file\n');
   const o = exportOutcome(t, 'plain.txt/../site2');
   assert.equal(o.refusal, null);
   assert.ok(fs.existsSync(path.join(t.R, 'site2', 'index.html')), 'the export is at repo/site2');
});

test('export, an output path through a loop of links cannot be resolved, and nothing is written', () => {
   const t = linkedLayer();
   fs.symlinkSync('loop-b', path.join(t.R, 'loop-a'));
   fs.symlinkSync('loop-a', path.join(t.R, 'loop-b'));
   const o = exportOutcome(t, path.join(t.via, 'loop-a', 'site'));
   assert.deepEqual(
      { reason: reason(o.refusal), changed: o.changed, viewer: o.viewer },
      { reason: 'unresolvable', changed: false, viewer: false },
   );
});

test('export, the order: the output path is refused before generation, on a layer whose generation has an error', () => {
   const t = linkedLayer();
   fs.rmSync(path.join(t.R, 'docs', 'context', 'system.md'));
   assert.ok(
      generateViewer(t.R, manifestOf(t.R)).findings.some((f) => f.severity === 'error'),
      'the fixture has an error finding at generation',
   );
   fs.rmSync(path.join(t.R, '.leji'), { recursive: true, force: true });
   const o = exportOutcome(t, '.leji/work');
   assert.deepEqual({ reason: reason(o.refusal), viewer: o.viewer }, { reason: 'private', viewer: false });
});

test('export, a trailing separator on --out over a regular file is the occupied target', () => {
   const t = linkedLayer();
   put(t.R, 'notes.md', 'a regular file\n');
   const o = exportOutcome(t, 'notes.md/');
   assert.deepEqual({ reason: reason(o.refusal), changed: o.changed }, { reason: 'occupied', changed: false });
});

test('export, the boundary notice: a content link into a private role by way of outside is left out silently', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      put(t.R, '.leji/work/notes.md', '# work\n');
      outAndBack(t.R, 'docs/work-notes.md', '.leji/work/notes.md');
      return t;
   };
   sameInBoth(
      make,
      (t) => {
         const said: string[] = [];
         const write = process.stderr.write.bind(process.stderr);
         (process.stderr as unknown as { write: unknown }).write = (s: unknown): boolean => {
            said.push(String(s));
            return true;
         };
         try {
            exportOutcome(t, 'site');
         } finally {
            (process.stderr as unknown as { write: unknown }).write = write;
         }
         return {
            notice: said.some((s) => s.includes('work-notes.md')),
            exported: fs.existsSync(path.join(t.R, 'site', 'content', 'work-notes.md')),
         };
      },
      { notice: false, exported: false },
      'the boundary notice',
   );
});

// The overview lies under the context root, so generation reports it outside the layer
// root first and the export stops there, with nothing exported: the content walk is not
// reached from a context root that leaves the repository.
test('export, a content root linked out of the repository and back exports nothing', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      outAndBack(t.R, 'ctx', 'docs');
      return t;
   };
   sameInBoth(
      make,
      (t) => {
         const r = buildViewer(t.via, { ...manifestOf(t.via), rootPath: 'ctx/' }, 'site');
         return {
            wrote: r.wrote,
            errors: r.findings.filter((f) => f.severity === 'error').map((f) => f.message),
            site: fs.existsSync(path.join(t.R, 'site')),
         };
      },
      { wrote: false, errors: ['overview.md resolves outside the layer root'], site: false },
      'the content root',
   );
});

test('export, a carried source under a directory linked out of the repository and back is not opened', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      outAndBack(t.R, 'docs/linked-dir', 'docs/domain');
      return t;
   };
   sameInBoth(
      make,
      (t) => {
         const source = openVerifiedSource(
            path.join(t.R, 'docs', 'linked-dir', 'glossary.md'),
            () => true,
            (p: string) => resolvedUnderRoot(t.R, p),
         );
         if (source.fd !== null) fs.closeSync(source.fd);
         return source.fd === null;
      },
      true,
      'the verified open on the walk',
   );
});

test('export, the chrome tree: an entry under the assets linked out of the repository and back is not exported', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      put(t.R, 'decoy/extra.js', '// not generated\n');
      return t;
   };
   sameInBoth(
      make,
      (t) => {
         const manifest = manifestOf(t.via);
         generateViewer(t.via, manifest);
         outAndBack(t.R, '.leji/viewer/assets/extra', 'decoy');
         const o = exportOutcome(t, 'site', manifest);
         return { refusal: o.refusal, extra: fs.existsSync(path.join(t.R, 'site', 'assets', 'extra')) };
      },
      { refusal: null, extra: false },
      'the chrome tree',
   );
});

// --- leji serve ---------------------------------------------------------------

test('serve, the content root linked out of the repository and back is refused at start', async () => {
   const make = (): Linked => {
      const t = linkedLayer();
      outAndBack(t.R, 'ctx', 'docs');
      return t;
   };
   const [present, absent] = await bothStatesAsync(make, async (t) => {
      try {
         await serving(t.via, 'ctx', async () => 'served');
         return 'served';
      } catch (e) {
         return (e as Error).message;
      }
   });
   assert.equal(present, 'viewer root "ctx" escapes the layer root');
   assert.equal(absent, 'viewer root "ctx" escapes the layer root');
});

test('serve, a root that does not exist reports the escape', async () => {
   const t = linkedLayer();
   await assert.rejects(
      serving(path.join(t.base, 'missing'), 'docs', async () => 0),
      {
         message: 'viewer root "docs" escapes the layer root',
      },
   );
});

/** The serve table's tree: one entry per row under the content mount. */
function serveTree(): Linked {
   const t = linkedLayer();
   const docs = path.join(t.R, 'docs');
   fs.symlinkSync(path.join('domain', 'glossary.md'), path.join(docs, 'inside-link.md'));
   outAndBack(t.R, 'docs/out-and-back.md', 'docs/domain/glossary.md');
   fs.symlinkSync('../../outside/sentinel.txt', path.join(docs, 'outside-file.md'));
   fs.symlinkSync('../../outside/missing.md', path.join(docs, 'dangling-out.md'));
   fs.symlinkSync('loop-two.md', path.join(docs, 'loop-one.md'));
   fs.symlinkSync('loop-one.md', path.join(docs, 'loop-two.md'));
   put(t.R, 'docs/page/real.html', '<p>a page</p>\n');
   outAndBack(t.R, 'docs/page/index.html', 'docs/page/real.html');
   return t;
}

test('serve, the table: every path the walk cannot place inside the root answers 403', async () => {
   const rows: [string, number][] = [
      ['/content/domain/glossary.md', 200],
      ['/content/inside-link.md', 200],
      ['/content/out-and-back.md', 403],
      ['/content/dangling-out.md', 403],
      ['/content/loop-one.md', 403],
      ['/content/page', 403],
      ['/content/nothing-here.md', 404],
      ['/content/overview.md', 200],
   ];
   const [present, absent] = await bothStatesAsync(serveTree, (t) =>
      serving(t.via, 'docs', async (port) => {
         const got: [string, number][] = [];
         for (const [url] of rows) got.push([url, await request(port, url)]);
         return got;
      }),
   );
   assert.deepEqual(present, rows, 'with outside/ present');
   assert.deepEqual(absent, rows, 'with outside/ removed');
   const t = serveTree();
   assert.equal(
      await serving(t.via, 'docs', (port) => request(port, '/content/outside-file.md')),
      403,
      'a link to an existing file outside',
   );
});

test('serve, the overview: a walk refused before the open answers 403', async () => {
   const shapes: [string, (t: Linked) => void, number][] = [
      [
         'out and back',
         (t) => {
            fs.renameSync(path.join(t.R, 'docs', 'overview.md'), path.join(t.R, 'docs', 'overview-real.md'));
            outAndBack(t.R, 'docs/overview.md', 'docs/overview-real.md');
         },
         403,
      ],
      [
         'dangling out',
         (t) => {
            fs.rmSync(path.join(t.R, 'docs', 'overview.md'));
            fs.symlinkSync('../../outside/overview.md', path.join(t.R, 'docs', 'overview.md'));
         },
         403,
      ],
      [
         'a loop',
         (t) => {
            fs.rmSync(path.join(t.R, 'docs', 'overview.md'));
            fs.symlinkSync('overview-loop.md', path.join(t.R, 'docs', 'overview.md'));
            fs.symlinkSync('overview.md', path.join(t.R, 'docs', 'overview-loop.md'));
         },
         403,
      ],
      ['nothing there', (t) => fs.rmSync(path.join(t.R, 'docs', 'overview.md')), 404],
   ];
   for (const [shape, plant, status] of shapes) {
      const make = (): Linked => {
         const t = linkedLayer();
         plant(t);
         return t;
      };
      const [present, absent] = await bothStatesAsync(make, (t) =>
         serving(t.via, 'docs', (port) => request(port, '/content/overview.md')),
      );
      assert.equal(present, status, `${shape}, with outside/ present`);
      assert.equal(absent, status, `${shape}, with outside/ removed`);
   }
});

test(
   'serve, the overview: an operational failure of the open answers 404',
   { skip: POSIX_ONLY || AS_ROOT },
   async () => {
      const t = linkedLayer();
      fs.chmodSync(path.join(t.R, 'docs', 'overview.md'), 0o000);
      try {
         assert.equal(await serving(t.via, 'docs', (port) => request(port, '/content/overview.md')), 404);
      } finally {
         fs.chmodSync(path.join(t.R, 'docs', 'overview.md'), 0o644);
      }
   },
);

test('serve, a context root that is a link inside the repository serves its documents', async () => {
   const t = linkedLayer();
   fs.renameSync(path.join(t.R, 'docs'), path.join(t.R, 'content'));
   fs.symlinkSync('content', path.join(t.R, 'docs'), 'dir');
   assert.equal(await serving(t.via, 'docs', (port) => request(port, '/content/domain/glossary.md')), 200);
});

test(
   'serve, a document under a directory the run can traverse but not list is refused',
   { skip: POSIX_ONLY || AS_ROOT },
   async () => {
      const t = linkedLayer();
      const closed = path.join(t.R, 'docs', 'closed');
      put(t.R, 'docs/closed/note.md', '# note\n');
      fs.chmodSync(closed, 0o311);
      try {
         assert.equal(await serving(t.via, 'docs', (port) => request(port, '/content/closed/note.md')), 403);
      } finally {
         fs.chmodSync(closed, 0o755);
      }
   },
);

test('serve, the fingerprint: an agents-bound path linked outside does not move the cache key', async () => {
   const t = linkedLayer();
   const mp = path.join(t.R, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.agents = { ...m.agents, outside: 'docs/agents/outside.md' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   put(t.outside, 'outside.md', '# outside\n');
   fs.symlinkSync('../../../outside/outside.md', path.join(t.R, 'docs', 'agents', 'outside.md'));
   const glossary = path.join(t.R, 'docs', 'domain', 'glossary.md');
   const original = fs.readFileSync(glossary, 'utf8');
   // The sidebar labels a document by its frontmatter title, else by its file name, so
   // the glossary gains a title in the bytes its summary held: the same size, and a
   // label only a refreshed sidebar carries.
   const summary = 'summary: What invoice, credit note, and settlement mean at Acme.';
   const retitled = 'summary: Terms.\ntitle: ';
   const label = 'Z'.repeat(summary.length - retitled.length);
   const changed = original.replace(summary, retitled + label);
   assert.ok(
      Buffer.byteLength(changed) === Buffer.byteLength(original) && changed !== original,
      'the glossary has a summary to retitle in place',
   );
   // A whole second, so setting the time back is exact: a Date carries milliseconds
   // only, and the cache key reads the time below them.
   const when = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
   fs.utimesSync(glossary, when, when);
   await serving(t.via, 'docs', async (port) => {
      const first = await requestBody(port, '/content/_sidebar.md');
      assert.ok(
         first.includes('Glossary') && !first.includes(label),
         'the sidebar labels the glossary by its file name',
      );
      // The same size and time, other bytes: only a moved cache key would show them.
      fs.writeFileSync(glossary, changed);
      fs.utimesSync(glossary, when, when);
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(t.outside, 'outside.md'), later, later);
      const second = await requestBody(port, '/content/_sidebar.md');
      assert.equal(second, first, 'the cached sidebar is served');
   });
});

// --- the viewer ---------------------------------------------------------------

test('viewer, a profile source linked out of the repository and back is not served', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      const bound = path.join(t.R, 'docs', 'agents', 'thought-partner.md');
      put(t.R, 'kept/thought-partner.md', fs.readFileSync(bound, 'utf8'));
      fs.rmSync(bound);
      outAndBack(t.R, 'docs/agents/thought-partner.md', 'kept/thought-partner.md');
      return t;
   };
   sameInBoth(
      make,
      (t) => {
         const manifest = manifestOf(t.via);
         generateViewer(t.via, manifest);
         const sidebar = fs.readFileSync(path.join(t.R, '.leji', 'viewer', '_sidebar.md'), 'utf8');
         return {
            listed: sidebar.includes('agents/thought-partner.md'),
            page: resolvedProfilePage(t.via, manifest, 'docs/agents/thought-partner.md') !== null,
         };
      },
      { listed: false, page: false },
      'the bound profile',
   );
});

test('viewer, the route walk under a context root linked out of the repository and back is empty', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      outAndBack(t.R, 'ctx', 'docs');
      return t;
   };
   sameInBoth(make, (t) => walkRouteFiles(t.via, { ...manifestOf(t.via), rootPath: 'ctx/' }), [], 'the route walk');
});

test(
   'viewer, the route walk lists a file in a directory the run can list but not search',
   { skip: POSIX_ONLY || AS_ROOT },
   () => {
      const t = linkedLayer();
      const locked = path.join(t.R, 'docs', 'locked');
      put(t.R, 'docs/locked/note.md', '# note\n');
      fs.chmodSync(locked, 0o444);
      try {
         assert.ok(walkRouteFiles(t.via, manifestOf(t.via)).includes('locked/note.md'));
      } finally {
         fs.chmodSync(locked, 0o755);
      }
   },
);

test('viewer, the generation target linked out of the repository and back is refused as outside', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      fs.mkdirSync(path.join(t.R, 'kept-viewer'));
      outAndBack(t.R, '.leji/viewer', 'kept-viewer');
      return t;
   };
   sameInBoth(
      make,
      (t) =>
         generateViewer(t.via, manifestOf(t.via))
            .findings.filter((f) => f.rule === 'viewer-target-refused')
            .map((f) => f.message),
      ['refusing to generate the viewer: .leji/viewer/ resolves outside the repository; remove the symlink'],
      'the generation target',
   );
});

test('viewer, an overview linked out of the repository and back resolves outside the layer root', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      fs.renameSync(path.join(t.R, 'docs', 'overview.md'), path.join(t.R, 'docs', 'overview-real.md'));
      outAndBack(t.R, 'docs/overview.md', 'docs/overview-real.md');
      return t;
   };
   sameInBoth(
      make,
      (t) =>
         generateViewer(t.via, manifestOf(t.via))
            .findings.filter((f) => f.message === 'overview.md resolves outside the layer root')
            .map((f) => f.rule),
      ['artifact-parse'],
      'the overview',
   );
});

test('viewer, a pin and a homepage linked out of the repository and back are unresolved', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      outAndBack(t.R, 'docs/pinned.md', 'docs/domain/glossary.md');
      return t;
   };
   sameInBoth(
      make,
      (t) => {
         const manifest = { ...manifestOf(t.via), viewer: { pins: ['docs/pinned.md'], homepage: 'pinned.md' } };
         return generateViewer(t.via, manifest)
            .findings.filter((f) => f.rule === 'viewer-pin-missing' || f.rule === 'viewer-path-missing')
            .map((f) => f.rule)
            .sort();
      },
      ['viewer-path-missing', 'viewer-pin-missing'],
      'the pin and the homepage',
   );
});

// --- the other commands -------------------------------------------------------

test('badge, a parent of --out linked out of the repository and back must resolve inside', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      fs.mkdirSync(path.join(t.R, 'kept-badge'));
      outAndBack(t.R, 'badges', 'kept-badge');
      return t;
   };
   sameInBoth(
      make,
      (t) => badgeRun(t.via, 'badges/leji.svg').usageError,
      '--out "badges/leji.svg" must resolve inside the repository',
      'the badge',
   );
});

test('validate, a legacy .leji linked out of the repository and back is not reported', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      fs.mkdirSync(path.join(t.R, 'kept-tree'));
      outAndBack(t.R, 'docs/.leji', 'kept-tree');
      return t;
   };
   sameInBoth(
      make,
      (t) => validateLayer(t.via).findings.some((f) => f.rule === 'legacy-leji-dir'),
      false,
      'the legacy test',
   );
});

test('validate and conformance, the index and changelog linked out of the repository and back are the escape', () => {
   const make = (): Linked => {
      const t = linkedLayer();
      for (const rel of ['docs/context-index.json', 'docs/context-changelog.json']) {
         const kept = rel.replace('docs/', 'kept/');
         put(t.R, kept, fs.readFileSync(path.join(t.R, rel), 'utf8'));
         fs.rmSync(path.join(t.R, rel));
         outAndBack(t.R, rel, kept);
      }
      return t;
   };
   sameInBoth(
      make,
      (t) => ({
         validate: validateLayer(t.via)
            .findings.filter((f) => f.severity === 'error')
            .map((f) => f.path)
            .filter((p) => p === 'docs/context-index.json' || p === 'docs/context-changelog.json')
            .sort(),
         conformance: conformanceReport(t.via).items.find((i: { id: string }) => i.id === 'changelog')?.status,
      }),
      {
         validate: ['docs/context-changelog.json', 'docs/context-index.json'],
         conformance: 'fail',
      },
      'the artifact tests',
   );
});

/** The hand-off's eligible repository with the package installed: its metadata, its
 * entry under `dist/`, and nothing that runs. */
function handoffLayer(bin = 'dist/cli.js'): Linked {
   const t = linkedLayer(handoffDir);
   put(t.R, 'docs/boot-profile.md', '# boot\n');
   put(t.R, 'docs/context/domain.md', '# domain\n');
   const pkg = path.join(t.R, 'node_modules', '@leji-org', 'leji');
   put(pkg, 'package.json', JSON.stringify({ name: '@leji-org/leji', version: '1.4.0', bin: { leji: bin } }) + '\n');
   put(pkg, 'dist/cli.js', '// the entry\n');
   return t;
}

function handoff(t: Linked): string {
   return resolveLocalCli(['validate', '--root', t.via], {}, 'win32', NOT_SELF).kind;
}

test('the hand-off, an eligible repository under a linked root hands off', () => {
   assert.equal(handoff(handoffLayer()), 'handoff');
});

test('the hand-off, the package and its entry linked out of the repository and back do not hand off', () => {
   const packageLinked = (): Linked => {
      const t = handoffLayer();
      fs.renameSync(path.join(t.R, 'node_modules', '@leji-org', 'leji'), path.join(t.R, 'kept-package'));
      outAndBack(t.R, 'node_modules/@leji-org/leji', 'kept-package');
      return t;
   };
   sameInBoth(packageLinked, handoff, 'none', 'the package directory');
   const entryLinked = (): Linked => {
      const t = handoffLayer('dist/linked.js');
      outAndBack(t.R, 'node_modules/@leji-org/leji/dist/linked.js', 'node_modules/@leji-org/leji/dist/cli.js');
      return t;
   };
   sameInBoth(entryLinked, handoff, 'none', 'the declared entry');
});

test('the hand-off, an entry reached through a chain of 64 links inside the repository hands off', () => {
   const t = handoffLayer('dist/chain-0.js');
   const dist = path.join(t.R, 'node_modules', '@leji-org', 'leji', 'dist');
   for (let i = 0; i < 64; i++)
      fs.symlinkSync(i === 63 ? 'cli.js' : `chain-${i + 1}.js`, path.join(dist, `chain-${i}.js`));
   assert.equal(handoff(t), 'handoff');
});

/** A layer whose changelog is committed, for the history check's HEAD read. */
function historyLayer(): Linked {
   const t = linkedLayer();
   committed(t.R);
   return t;
}

const CHANGELOG_REL = 'docs/context-changelog.json';

test('git, a declared path linked out of the repository and back has no baseline', () => {
   const make = (): Linked => {
      const t = historyLayer();
      outAndBack(t.R, 'docs/head-link.json', CHANGELOG_REL);
      return t;
   };
   sameInBoth(make, (t) => gitShowHead(t.via, 'docs/head-link.json'), null, 'the HEAD read');
});

test('git, a declared path with a trailing separator reads its HEAD copy', () => {
   const t = historyLayer();
   assert.equal(gitShowHead(t.via, `${CHANGELOG_REL}/`), fs.readFileSync(path.join(t.R, CHANGELOG_REL), 'utf8'));
});

test('git, a declared path reached through a chain of 64 links inside the repository reads its HEAD copy', () => {
   const t = historyLayer();
   for (let i = 0; i < 64; i++) {
      fs.symlinkSync(
         i === 63 ? 'context-changelog.json' : `chain-${i + 1}.json`,
         path.join(t.R, 'docs', `chain-${i}.json`),
      );
   }
   assert.equal(gitShowHead(t.via, 'docs/chain-0.json'), fs.readFileSync(path.join(t.R, CHANGELOG_REL), 'utf8'));
});

test('git, a declared path missing from the working tree reads its HEAD copy', () => {
   const t = historyLayer();
   const committedText = fs.readFileSync(path.join(t.R, CHANGELOG_REL), 'utf8');
   fs.rmSync(path.join(t.R, CHANGELOG_REL));
   assert.equal(gitShowHead(t.via, CHANGELOG_REL), committedText);
});

test('git, a declared path in another letter case reads its HEAD copy on a case-insensitive volume', (t) => {
   const layer = historyLayer();
   if (!fs.existsSync(path.join(layer.R, CHANGELOG_REL.toUpperCase()))) {
      t.skip('case-sensitive volume');
      return;
   }
   assert.equal(
      gitShowHead(layer.via, 'docs/CONTEXT-CHANGELOG.JSON'),
      fs.readFileSync(path.join(layer.R, CHANGELOG_REL), 'utf8'),
   );
});

test('create-leji, a manifest and a docs root linked out of the repository and back are absent', () => {
   const make = (): Linked => {
      const t = linkedLayer('');
      put(t.R, 'kept/leji.json', '{}\n');
      fs.mkdirSync(path.join(t.R, 'kept', 'docs'));
      outAndBack(t.R, 'leji.json', 'kept/leji.json');
      outAndBack(t.R, 'docs', 'kept/docs');
      return t;
   };
   sameInBoth(make, (t) => classifyTarget(t.via), 'init', 'the classifier');
});

test('the ecosystem report, a root manifest linked out of the repository and back is refused', () => {
   const make = (): Linked => {
      const t = linkedLayer('');
      put(t.R, 'kept/package.json', '{"name":"x"}\n');
      outAndBack(t.R, 'package.json', 'kept/package.json');
      return t;
   };
   sameInBoth(
      make,
      (t) => detectEcosystem(t.via).all.find((r: { ecosystem: string }) => r.ecosystem === 'node')?.status,
      'refused-evidence',
      'the node record',
   );
});

test('the write plan, a planned path under a parent linked out of the repository and back is one to create', () => {
   const make = (): Linked => {
      const t = linkedLayer('');
      put(t.R, 'kept/planned.md', '# already here\n');
      outAndBack(t.R, 'planned-dir', 'kept');
      return t;
   };
   sameInBoth(
      make,
      (t) => buildWritePlan(t.via, [{ rel: 'planned-dir/planned.md', content: '' }]).map((e) => e.status),
      ['create'],
      'the plan line',
   );
});

test('mounts, a submodule path linked out of the repository and back is not an object source', () => {
   const url = 'https://example.org/acme/shared-context.git';
   const identity = normalizeSource(url);
   assert.ok(identity !== null);
   let pin = '';
   const make = (): Linked => {
      const t = linkedLayer('');
      const sub = path.join(t.R, 'kept-sub');
      put(sub, 'README.md', '# shared\n');
      committed(sub);
      pin = git(sub, 'rev-parse', 'HEAD');
      put(t.R, '.gitmodules', `[submodule "shared"]\n\tpath = shared\n\turl = ${url}\n`);
      outAndBack(t.R, 'shared', 'kept-sub');
      return t;
   };
   sameInBoth(
      make,
      (t) => objectSourceCandidates(t.via, { name: 'shared', source: url, pin }, identity).candidates.length,
      0,
      'the submodule candidates',
   );
});

// --- the location form holds the resolved root as its own resolution ----------

// The three-way form hands the resolved root to two calls, so they run one walk only if
// the location form, handed that root, resolves it to itself.
test('the location form hands the resolved root back unchanged under a linked root', () => {
   const t = linkedLayer();
   assert.equal(resolvedUnderRoot(t.R, t.R), t.R);
   assert.equal(resolvedUnderRoot(t.via, t.via), t.R);
   const upper = t.via.toUpperCase();
   if (upper !== t.via && fs.existsSync(upper)) {
      // A case-insensitive volume, with the root given in another letter case.
      const R = guardRoot(upper);
      assert.equal(R, t.R);
      assert.equal(resolvedUnderRoot(R, R), t.R);
      assert.equal(resolvedUnderRoot(upper, upper), t.R);
   }
});

// --- no native resolver is handed a path below the root -----------------------

/** One call the recorder saw: the operation, the entry point, the path it named,
 * whether the root's own resolution was on its stack, and whether the entry follows a
 * final link. */
interface Recorded {
   op: string;
   fn: string;
   path: string;
   root: boolean;
   follows: boolean;
}

// The recorder replaces the `node:fs` entry points on the default export and publishes
// them to every built module's import, the commands' included, then runs the operations
// it is handed one at a time, attributing each call to the operation that made it. A
// lookup through `/proc/self/fd/<fd>/<name>` is read as the directory that descriptor was
// opened at, plus the name; one through a descriptor it did not see opened fails the run.
const RECORDER = String.raw`
import * as fs from 'node:fs';
import * as http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
Error.stackTraceLimit = 200;
const spec = JSON.parse(process.env.LEJI_COMMAND_RECORD);
process.chdir(spec.cwd);
const FOLLOWS = {
   lstatSync: false,
   readlinkSync: false,
   statSync: true,
   existsSync: true,
   accessSync: true,
   openSync: true,
   readFileSync: true,
   readdirSync: true,
   opendirSync: true,
   mkdirSync: true,
   writeFileSync: true,
   renameSync: true,
   rmSync: true,
   chmodSync: true,
};
const calls = [];
let op = null;
const opened = new Map();
const unread = [];
const reading = (p) => {
   const m = /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/.exec(p);
   if (m === null) return p;
   const given = opened.get(Number(m[1]));
   if (given === undefined) unread.push(p);
   return given === undefined ? p : given.replace(/\/\.$/, '') + '/' + m[2];
};
const record = (fn, p, follows) => {
   if (op === null || typeof p !== 'string') return;
   calls.push({ op, fn, path: reading(p), root: /\bresolveRoot\b/.test(new Error().stack ?? ''), follows });
};
for (const [fn, follows] of Object.entries(FOLLOWS)) {
   const orig = fs.default[fn];
   fs.default[fn] = function (...args) {
      record(fn, args[0], follows);
      if (fn === 'renameSync') record(fn, args[1], follows);
      const r = orig.apply(this, args);
      if (fn === 'openSync' && typeof args[0] === 'string') opened.set(r, args[0]);
      return r;
   };
}
const close = fs.default.closeSync;
fs.default.closeSync = function (fd, ...rest) {
   opened.delete(fd);
   return close.call(this, fd, ...rest);
};
const realpath = fs.default.realpathSync;
const native = realpath.native;
const wrapped = function (...args) {
   record('realpathSync', args[0], true);
   return realpath.apply(this, args);
};
wrapped.native = function (...args) {
   record('realpathSync.native', args[0], true);
   return native.apply(this, args);
};
fs.default.realpathSync = wrapped;
syncBuiltinESMExports();
const sdk = await import(spec.modules.index);
const viewer = await import(spec.modules.viewer);
const create = await import(spec.modules.create);
const git = await import(spec.modules.git);
const localcli = await import(spec.modules.localcli);
const mounts = await import(spec.modules.mounts);
const settle = async (f) => {
   try {
      const r = await f();
      return r === undefined ? null : r;
   } catch (e) {
      return { threw: String(e) };
   }
};
const get = (port, url) =>
   new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: url, method: 'GET' }, (res) => {
         res.resume();
         res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
   });
const root = spec.root;
const manifest = () => sdk.loadManifest(root).manifest;
const OPS = {
   'export, the default output': () => sdk.buildViewer(root, manifest()),
   'export, a parent of --out': () => sdk.buildViewer(root, manifest(), 'via-out/site'),
   'export, a written export': () => sdk.buildViewer(root, manifest(), 'site').wrote,
   'serve': async () => {
      const server = await sdk.serveViewer(root, 0, 'docs');
      const port = server.address().port;
      const got = [];
      for (const url of spec.requests) got.push(await get(port, url));
      await new Promise((resolve) => server.close(resolve));
      return got;
   },
   'viewer, the route walk': () => viewer.walkRouteFiles(root, manifest()),
   'viewer, the live route walk': () => viewer.walkLiveRoutes(root, manifest()),
   'viewer, generation': () => sdk.generateViewer(root, manifest()).findings.length,
   'badge': () => sdk.badgeRun(root, 'badges/leji.svg').usageError ?? null,
   'validate': () => sdk.validateLayer(root).findings.length,
   'conformance': () => sdk.conformanceReport(root).items.length,
   'the hand-off': () => localcli.resolveLocalCli(['validate', '--root', root], {}, 'win32', spec.notSelf).kind,
   'git, the HEAD read': () => git.gitShowHead(root, 'docs/head-link.json'),
   'create-leji': () => create.classifyTarget(root),
   'the ecosystem report': () => sdk.detectEcosystem(root).all.map((r) => r.status),
   'the write plan': () => sdk.buildWritePlan(root, [{ rel: 'planned-dir/planned.md', content: '' }]).map((e) => e.status),
   'mounts': () => mounts.objectSourceCandidates(root, spec.mount, spec.identity).candidates.length,
};
const results = {};
for (const name of spec.ops) {
   op = name;
   results[name] = await settle(OPS[name]);
   op = null;
}
if (unread.length > 0) {
   console.error('a lookup through a descriptor the recorder did not see opened: ' + unread.join(', '));
   process.exit(1);
}
console.log(JSON.stringify({ results, calls }));
`;

/** True when `p` is `dir` or a path under it. */
function isUnder(p: string, dir: string): boolean {
   return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

/**
 * Every location a kernel following the links in `p` by hand from the root would
 * reach. A path spelled through the root as the commands received it starts at the
 * resolved root, since that link is the root's own; any other path is reached as is.
 */
function simulate(t: Linked, p: string, followFinal: boolean): string[] {
   const onRoot = (q: string): string | null =>
      isUnder(q, t.via) ? t.R + q.slice(t.via.length) : isUnder(q, t.R) ? q : null;
   const start = onRoot(p);
   if (start === null) return [p];
   const split = (q: string): string[] => q.split(path.sep).filter((n) => n !== '');
   const out: string[] = [];
   const rest = split(start.slice(t.R.length));
   let loc = t.R;
   let hops = 0;
   while (rest.length > 0) {
      const name = rest.shift()!;
      if (name === '.') continue;
      if (name === '..') {
         loc = path.dirname(loc);
         out.push(loc);
         if (!isUnder(loc, t.R)) return out;
         continue;
      }
      const next = path.join(loc, name);
      out.push(next);
      const st = fs.lstatSync(next, { throwIfNoEntry: false });
      if (st !== undefined && st.isSymbolicLink() && (rest.length > 0 || followFinal) && hops < 300) {
         hops++;
         const target = fs.readlinkSync(next);
         if (path.isAbsolute(target)) {
            const entered = onRoot(target);
            if (entered === null) {
               out.push(target);
               return out;
            }
            rest.unshift(...split(entered.slice(t.R.length)));
            loc = t.R;
         } else {
            rest.unshift(...split(target));
         }
         continue;
      }
      loc = next;
   }
   return out;
}

/** The recorder's tree: one fixture holding a link out of the repository and back at
 * every site the recorder drives, with `outside/` present. */
function recorderTree(): { t: Linked; pin: string; url: string } {
   const t = linkedLayer();
   put(t.R, 'published/index.html', `${EXPORT_MARKER}-->\n`);
   outAndBack(t.R, '.leji/dist', 'published');
   fs.mkdirSync(path.join(t.R, 'landing'));
   outAndBack(t.R, 'via-out', 'landing');
   outAndBack(t.R, 'docs/out-and-back.md', 'docs/domain/glossary.md');
   outAndBack(t.R, 'docs/linked-dir', 'docs/domain');
   fs.mkdirSync(path.join(t.R, 'kept-badge'));
   outAndBack(t.R, 'badges', 'kept-badge');
   fs.mkdirSync(path.join(t.R, 'kept-tree'));
   outAndBack(t.R, 'docs/.leji', 'kept-tree');
   for (const name of ['package.json', 'package-lock.json']) {
      fs.copyFileSync(path.join(handoffDir, name), path.join(t.R, name));
   }
   put(t.R, 'kept-package/package.json', JSON.stringify({ name: '@leji-org/leji', version: '1.4.0', bin: 'cli.js' }));
   put(t.R, 'kept-package/cli.js', '// the entry\n');
   outAndBack(t.R, 'node_modules/@leji-org/leji', 'kept-package');
   put(t.R, 'kept-py/pyproject.toml', '[project]\nname = "x"\n');
   outAndBack(t.R, 'pyproject.toml', 'kept-py/pyproject.toml');
   put(t.R, 'kept-plan/planned.md', '# already here\n');
   outAndBack(t.R, 'planned-dir', 'kept-plan');
   const url = 'https://example.org/acme/shared-context.git';
   const sub = path.join(t.R, 'kept-sub');
   put(sub, 'README.md', '# shared\n');
   committed(sub);
   const pin = git(sub, 'rev-parse', 'HEAD');
   put(t.R, '.gitmodules', `[submodule "shared"]\n\tpath = shared\n\turl = ${url}\n`);
   outAndBack(t.R, 'shared', 'kept-sub');
   committed(t.R);
   outAndBack(t.R, 'docs/head-link.json', CHANGELOG_REL);
   return { t, pin, url };
}

test(
   'acceptance: no native resolver is handed a path below the root, and nothing outside is named or reached',
   { skip: POSIX_ONLY },
   () => {
      const { t, pin, url } = recorderTree();
      const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-command-walk-cwd-')));
      temps.push(cwd);
      const dist = (rel: string): string => new URL(`../dist/${rel}`, import.meta.url).href;
      const ops = [
         'export, the default output',
         'export, a parent of --out',
         'export, a written export',
         'serve',
         'viewer, the route walk',
         'viewer, the live route walk',
         'viewer, generation',
         'badge',
         'validate',
         'conformance',
         'the hand-off',
         'git, the HEAD read',
         'create-leji',
         'the ecosystem report',
         'the write plan',
         'mounts',
      ];
      const spec = {
         cwd,
         root: t.via,
         ops,
         notSelf: NOT_SELF,
         requests: [
            '/content/out-and-back.md',
            '/content/linked-dir/glossary.md',
            '/content/overview.md',
            '/content/_sidebar.md',
         ],
         mount: { name: 'shared', source: url, pin },
         identity: normalizeSource(url),
         modules: {
            index: dist('index.js'),
            viewer: dist('commands/viewer.js'),
            create: dist('internal/create.js'),
            git: dist('lib/git.js'),
            localcli: dist('lib/localcli.js'),
            mounts: dist('lib/mounts.js'),
         },
      };
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', RECORDER], {
         env: { ...process.env, LEJI_COMMAND_RECORD: JSON.stringify(spec) },
         encoding: 'utf8',
         timeout: 120_000,
         maxBuffer: 256 * 1024 * 1024,
      });
      assert.equal(r.error, undefined, 'the recorder was killed at its deadline');
      assert.equal(r.status, 0, `the recorder failed: ${r.stderr}`);
      const { results, calls } = JSON.parse(r.stdout.trim().split('\n').pop()!) as {
         results: Record<string, unknown>;
         calls: Recorded[];
      };
      for (const name of ops) assert.ok(name in results, `${name} ran`);
      assert.equal(results['export, a written export'], true, 'the written export wrote');
      assert.equal((results['viewer, the live route walk'] as { capped?: unknown }).capped, false, 'the live walk ran');
      const problems: string[] = [];
      for (const c of calls) {
         const where = `${c.op}: ${c.fn}(${path.relative(t.base, c.path)})`;
         // The fixture is the only tree that holds a link out of the repository; a call
         // that names the tool's own files, or the working directory, reads nothing of it.
         if (!path.isAbsolute(c.path) || !isUnder(c.path, t.base)) continue;
         if (isUnder(c.path, t.outside)) problems.push(`${where} names the outside directory`);
         if (c.fn.startsWith('realpathSync') && !c.root) {
            const onRoot = isUnder(c.path, t.via) ? t.R + c.path.slice(t.via.length) : c.path;
            if (isUnder(onRoot, t.R) && onRoot !== t.R) problems.push(`${where} is a native resolution below the root`);
         }
         if (c.root) continue;
         for (const reached of simulate(t, c.path, c.follows)) {
            if (!isUnder(reached, t.R)) {
               problems.push(`${where} reaches ${path.relative(t.base, reached) || 'the fixture directory'}`);
               break;
            }
         }
      }
      assert.deepEqual([...new Set(problems)], []);
      // The profile page an inheriting profile exports is judged by the walk from the
      // root, never by a native resolution of the export's own directory.
      assert.ok(fs.existsSync(path.join(t.R, 'site', 'content', 'agents', 'thought-partner.md')), 'the profile page');
   },
);

// --- the source audit ---------------------------------------------------------

/** Every production source file of this SDK outside the walk's own module, with its
 * parsed tree. */
function sources(): { rel: string; file: ts.SourceFile }[] {
   const out: { rel: string; file: ts.SourceFile }[] = [];
   const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
         const abs = path.join(dir, entry.name);
         if (entry.isDirectory()) walk(abs);
         else if (entry.name.endsWith('.ts')) {
            const rel = path.relative(srcDir, abs).split(path.sep).join('/');
            if (rel === 'lib/fsx.ts') continue;
            out.push({
               rel,
               file: ts.createSourceFile(abs, fs.readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true),
            });
         }
      }
   };
   walk(srcDir);
   return out;
}

/** The name of the function a node sits in, for a reader of the audit's answer. */
function enclosing(node: ts.Node): string {
   for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
      if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name !== undefined) return n.name.getText();
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text;
   }
   return '<module>';
}

/** Every call in the tree, with the name it calls by. */
function calls(file: ts.SourceFile): { name: string; call: ts.CallExpression }[] {
   const out: { name: string; call: ts.CallExpression }[] = [];
   const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
         const e = n.expression;
         if (ts.isIdentifier(e)) out.push({ name: e.text, call: n });
         else if (ts.isPropertyAccessExpression(e)) {
            const owner = ts.isPropertyAccessExpression(e.expression) ? `${e.expression.name.text}.` : '';
            out.push({ name: `${owner}${e.name.text}`, call: n });
         }
      }
      ts.forEachChild(n, visit);
   };
   visit(file);
   return out;
}

test('source audit: the only root-less or native resolutions outside the walk name no repository path', () => {
   const found: string[] = [];
   for (const { rel, file } of sources()) {
      for (const { name, call } of calls(file)) {
         const bare = name.split('.').pop()!;
         const rootless =
            bare === 'resolvedPath' ||
            bare === 'realpathSync' ||
            bare === 'realpath' ||
            name === 'realpathSync.native' ||
            (bare === 'openVerifiedSource' && call.arguments.length < 3);
         if (rootless) found.push(`${rel}: ${enclosing(call)}`);
      }
   }
   // The running CLI's own entry file, and `create-leji`'s target itself: neither is a
   // path below a root, and the second reads the resolver's error code.
   assert.deepEqual(found.sort(), ['cli.ts: selfEntry', 'internal/create.ts: classifyTarget']);
});

test('source audit: every root-carrying entry is handed a name the commands bind the judged root to', () => {
   const fsx = ts.createSourceFile(
      'fsx.ts',
      fs.readFileSync(path.join(srcDir, 'lib', 'fsx.ts'), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
   );
   const carrying = new Set<string>();
   for (const s of fsx.statements) {
      if (!ts.isFunctionDeclaration(s) || s.name === undefined) continue;
      if (!s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      const first = s.parameters[0]?.name.getText();
      if ((first === 'root' || first === 'rootAbs') && s.name.text !== 'guardRoot') carrying.add(s.name.text);
   }
   assert.ok(carrying.has('resolvedUnderRoot') && carrying.has('guardedWrite'), 'the entries were found');
   const allowed = new Set(['root', 'rootAbs', 'rootReal', 'resolvedRoot', 'path.resolve(root)']);
   const handed: string[] = [];
   for (const { rel, file } of sources()) {
      for (const { name, call } of calls(file)) {
         if (!carrying.has(name.split('.').pop()!) || call.arguments.length === 0) continue;
         const arg = call.arguments[0]!.getText();
         if (allowed.has(arg) || arg.startsWith('guardRoot(')) continue;
         handed.push(`${rel}: ${enclosing(call)} hands ${arg}`);
      }
   }
   // The one exception: git's own directories, handed as the root to ask whether a
   // hook target is per-clone state. Git does not carry them in a commit.
   const exception = (line: string): boolean =>
      line.startsWith('commands/init.ts: ') &&
      (line.endsWith(' hands dirs.gitDir') || line.endsWith(' hands dirs.commonDir'));
   assert.deepEqual(
      handed.filter((line) => !exception(line)),
      [],
   );
});
