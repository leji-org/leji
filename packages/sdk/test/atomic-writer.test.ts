import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as Module from 'node:module';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureApprovalGuard } from '../dist/index.js';
import { writeFileAtomicGuarded } from '../dist/lib/fsx.js';
import { type TargetVerdict, WORK_REL } from '../dist/lib/layout.js';
import { copyTree } from './helpers/copytree.ts';

// The atomic writer replaces only the file it names. Its temporary file is a name of
// its own, created exclusively in the destination's directory, so whatever a
// repository carries at `<target>.leji-tmp`, or anywhere else beside the destination,
// is never opened, followed, written, renamed or removed. These tests read the
// destination's directory listing and the whole tree, never `<destination>.leji-tmp`
// alone, since the writer never creates that name. A row named a pin fixes an outcome the
// writer keeps.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');
const fixturesDir = path.join(repoRoot, 'fixtures');
const cli = path.join(pkgRoot, 'dist', 'cli.js');

const temps: string[] = [];
/** A temp directory, realpath-resolved (macOS hands out /var -> /private/var). */
function tmpdir(prefix: string): string {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
   temps.push(dir);
   return dir;
}
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

const NEW = 'new\n';
const OLD = 'OLD\n';
const KEEP = 'KEEP\n';

/** The mode a new file gets under this process's umask, the mode the writer creates with. */
const FILE_MODE = ((): string => {
   const probe = path.join(tmpdir('leji-atomic-mode-'), 'f');
   fs.writeFileSync(probe, '');
   return (fs.statSync(probe).mode & 0o777).toString(8);
})();

/** Every entry under `dir`, recursively and sorted: a link's text, a directory, or a
 * file's bytes and mode. Equal snapshots mean nothing under `dir` changed. */
function tree(dir: string): string[] {
   const out: string[] = [];
   const walk = (rel: string): void => {
      for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
         const r = rel === '' ? name : `${rel}/${name}`;
         const abs = path.join(dir, r);
         const st = fs.lstatSync(abs);
         if (st.isSymbolicLink()) out.push(`${r} -> ${fs.readlinkSync(abs)}`);
         else if (st.isDirectory()) {
            out.push(`${r}/`);
            walk(r);
         } else out.push(`${r} = ${JSON.stringify(fs.readFileSync(abs, 'latin1'))} ${(st.mode & 0o777).toString(8)}`);
      }
   };
   walk('');
   return out;
}

/** `before` with the file at `rel` now holding `text`, its mode unchanged. */
function rewritten(before: string[], rel: string, text: string): string[] {
   return before.map((line) =>
      line.startsWith(`${rel} = `) ? line.replace(/ = ".*" (\d+)$/, ` = ${JSON.stringify(text)} $1`) : line,
   );
}

function write(abs: string, text: string): void {
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, text);
}

function link(text: string, at: string): void {
   fs.mkdirSync(path.dirname(at), { recursive: true });
   fs.symlinkSync(text, at);
}

/** Run `fn` with the failure hook set, so the write fails after its temporary file is
 * written and before the rename. */
function withFailureHook<T>(fn: () => T): T {
   process.env.LEJI_TEST_FAIL_RENAME = '1';
   try {
      return fn();
   } finally {
      delete process.env.LEJI_TEST_FAIL_RENAME;
   }
}

// --- the writer alone --------------------------------------------------------

/** A repository beside a directory of its own, `away/`, outside it. The destination
 * `d/x.txt` holds `OLD`; `KEEP.md` and `keepdir/inside.md` are the files a link can
 * name. */
function besideAway(): { parent: string; root: string; dest: string } {
   const parent = tmpdir('leji-atomic-');
   const root = path.join(parent, 'repo');
   write(path.join(root, 'd', 'x.txt'), OLD);
   write(path.join(root, 'KEEP.md'), KEEP);
   write(path.join(root, 'keepdir', 'inside.md'), KEEP);
   write(path.join(parent, 'away', 'outside.md'), KEEP);
   return { parent, root, dest: path.join(root, 'd', 'x.txt') };
}

interface Standing {
   name: string;
   plant: (at: string) => void;
}

/** The eight entries a repository can carry at `<destination>.leji-tmp`, `d/x.txt.leji-tmp`. */
const STANDING: Standing[] = [
   { name: 'a link to another file inside the repository', plant: (at) => link('../KEEP.md', at) },
   { name: 'a link to a directory', plant: (at) => link('../keepdir', at) },
   { name: 'a link to the destination', plant: (at) => link('x.txt', at) },
   { name: 'a dangling link', plant: (at) => link('never-made', at) },
   { name: 'a link out of the repository', plant: (at) => link('../../away', at) },
   { name: 'a link loop', plant: (at) => link('x.txt.leji-tmp', at) },
   { name: 'a regular file', plant: (at) => write(at, 'STALE\n') },
   { name: 'a directory holding a file', plant: (at) => write(path.join(at, 'inside'), KEEP) },
];

test('the atomic writer leaves whatever stands at <destination>.leji-tmp as it was', async (t) => {
   // The dangling link and the link to the destination already end this way: a pin each.
   const pins = new Set(['a dangling link', 'a link to the destination']);
   for (const standing of STANDING) {
      await t.test(pins.has(standing.name) ? `pin: ${standing.name}` : standing.name, () => {
         const { parent, root, dest } = besideAway();
         standing.plant(`${dest}.leji-tmp`);
         const before = tree(parent);
         const verdict = writeFileAtomicGuarded(root, dest, null, NEW);
         assert.deepEqual(verdict, { ok: true });
         assert.deepEqual(fs.readdirSync(path.dirname(dest)).sort(), ['x.txt', 'x.txt.leji-tmp']);
         assert.equal(fs.readFileSync(dest, 'utf8'), NEW, 'the destination holds the new bytes');
         assert.deepEqual(tree(parent), rewritten(before, 'repo/d/x.txt', NEW), 'nothing else changed');
      });
   }
});

test('a failed atomic write removes only its own file', async (t) => {
   // The dangling link and nothing standing already end this way: a pin each.
   const rows: Standing[] = [...STANDING, { name: 'nothing', plant: () => {} }];
   const pins = new Set(['a dangling link', 'nothing']);
   for (const standing of rows) {
      await t.test(pins.has(standing.name) ? `pin: ${standing.name}` : standing.name, () => {
         const { parent, root, dest } = besideAway();
         standing.plant(`${dest}.leji-tmp`);
         const before = tree(parent);
         assert.throws(
            () => withFailureHook(() => writeFileAtomicGuarded(root, dest, null, NEW)),
            { message: 'injected write failure' },
            'the call raises the injected failure',
         );
         assert.deepEqual(tree(parent), before, 'the whole tree is identical, bytes and listing');
      });
   }
});

// --- the role rule and the long names -----------------------------------------

interface WriterRow {
   name: string;
   plant?: (root: string) => void;
   target: string;
   role: string | null;
   /** The verdict, or the error code the call raises. */
   expect: TargetVerdict | { raises: string } | { refusedAsCreatedName: true };
   /** The tree after a write, as `tree` lists it; omitted, the tree is unchanged. */
   after?: string[];
}

/** One call of the writer per row, in a fresh repository. */
function runWriterRow(row: WriterRow): void {
   const root = tmpdir('leji-atomic-role-');
   row.plant?.(root);
   const before = tree(root);
   const target = path.join(root, row.target);
   if ('raises' in row.expect) {
      const code = row.expect.raises;
      assert.throws(
         () => writeFileAtomicGuarded(root, target, row.role, NEW),
         (e: NodeJS.ErrnoException) => e.code === code,
         `raises ${code}`,
      );
   } else if ('refusedAsCreatedName' in row.expect) {
      const verdict = writeFileAtomicGuarded(root, target, row.role, NEW);
      assert.equal(verdict.ok, false, 'refused');
      assert.match(verdict.role ?? '', /^\.[0-9a-f]{9}$/, "refused as the created name's own role");
   } else {
      assert.deepEqual(writeFileAtomicGuarded(root, target, row.role, NEW), row.expect);
   }
   assert.deepEqual(tree(root), row.after ?? before, row.after ? 'the tree the write leaves' : 'nothing changed');
}

const LONG246 = `${'q'.repeat(242)}.txt`;
const LONG247 = `${'q'.repeat(243)}.txt`;
const LONG250 = `${'r'.repeat(246)}.txt`;

const ROLE_ROWS: WriterRow[] = [
   {
      name: 'pin: a target under two missing directories',
      target: 'a/b/c.txt',
      role: null,
      expect: { ok: true },
      after: ['a/', 'a/b/', `a/b/c.txt = "new\\n" ${FILE_MODE}`],
   },
   {
      name: 'pin: a target inside its own role',
      target: '.leji/work/hooks/g.mjs',
      role: WORK_REL,
      expect: { ok: true },
      after: ['.leji/', '.leji/work/', '.leji/work/hooks/', `.leji/work/hooks/g.mjs = "new\\n" ${FILE_MODE}`],
   },
   {
      name: "pin: another role's tree",
      target: '.leji/dist/x.txt',
      role: null,
      expect: { ok: false, role: 'dist' },
   },
   {
      name: 'pin: the metadata file, .leji/ standing',
      plant: (r) => fs.mkdirSync(path.join(r, '.leji')),
      target: '.leji/.gitignore',
      role: null,
      expect: { ok: false, role: '.gitignore.leji-tmp' },
   },
   {
      name: "pin: a role's root, as requested",
      target: '.leji/work',
      role: WORK_REL,
      expect: { ok: false, role: 'work.leji-tmp' },
   },
   {
      name: 'pin: a target directly under .leji/, .leji/ standing',
      plant: (r) => fs.mkdirSync(path.join(r, '.leji')),
      target: '.leji/x.txt',
      role: null,
      expect: { ok: false, role: 'x.txt.leji-tmp' },
   },
   {
      name: "pin: the guard's script, a link resolving to its own role's root by name",
      plant: (r) => link('../../work', path.join(r, '.leji', 'work', 'hooks', 'approval-guard.mjs')),
      target: '.leji/work/hooks/approval-guard.mjs',
      role: WORK_REL,
      // The rename onto a directory that holds the temporary file. Linux reports a
      // rename onto a directory above its source as ENOTEMPTY; macOS reports EISDIR.
      expect: { raises: process.platform === 'linux' ? 'ENOTEMPTY' : 'EISDIR' },
   },
   {
      name: 'pin: a destination outside .leji/ that links into its own role',
      plant: (r) => {
         write(path.join(r, '.leji', 'work', 'n.md'), OLD);
         link('.leji/work/n.md', path.join(r, 'notes.md'));
      },
      target: 'notes.md',
      role: WORK_REL,
      expect: { ok: true },
      after: ['.leji/', '.leji/work/', `.leji/work/n.md = "new\\n" ${FILE_MODE}`, 'notes.md -> .leji/work/n.md'],
   },
   {
      name: 'pin: a destination inside its own role that links out of .leji/',
      plant: (r) => {
         write(path.join(r, 'b.md'), OLD);
         link('../../b.md', path.join(r, '.leji', 'work', 'a.md'));
      },
      target: '.leji/work/a.md',
      role: WORK_REL,
      expect: { ok: true },
      after: ['.leji/', '.leji/work/', '.leji/work/a.md -> ../../b.md', `b.md = "new\\n" ${FILE_MODE}`],
   },
   {
      name: "pin: the destination's directory is a link into another role",
      plant: (r) => {
         fs.mkdirSync(path.join(r, '.leji', 'dist'), { recursive: true });
         link('../dist', path.join(r, '.leji', 'work', 'hooks'));
      },
      target: '.leji/work/hooks/g.mjs',
      role: WORK_REL,
      expect: { ok: false, role: 'dist' },
   },
   {
      name: 'pin: a destination outside .leji/ that links to .leji/.gitignore',
      plant: (r) => {
         write(path.join(r, '.leji', '.gitignore'), '*\n');
         link('.leji/.gitignore', path.join(r, 'x.txt'));
      },
      target: 'x.txt',
      role: null,
      expect: { ok: false, role: '.gitignore' },
   },
   {
      name: 'pin: a destination inside its own role that links to a file directly under .leji/',
      plant: (r) => {
         write(path.join(r, '.leji', 'x.txt'), OLD);
         link('../../x.txt', path.join(r, '.leji', 'work', 'hooks', 'g.mjs'));
      },
      target: '.leji/work/hooks/g.mjs',
      role: WORK_REL,
      expect: { ok: false, role: 'x.txt' },
   },
   {
      name: 'pin: a destination that is a link to a file in another directory',
      plant: (r) => {
         write(path.join(r, 'sub', 'real.txt'), OLD);
         link('sub/real.txt', path.join(r, 'link.txt'));
      },
      target: 'link.txt',
      role: null,
      expect: { ok: true },
      after: ['link.txt -> sub/real.txt', 'sub/', `sub/real.txt = "new\\n" ${FILE_MODE}`],
   },
   {
      name: 'pin: a destination that is a directory',
      plant: (r) => fs.mkdirSync(path.join(r, 'd')),
      target: 'd',
      role: null,
      expect: { raises: 'EISDIR' },
   },
   {
      // The writer's own file would land in .leji/ outside the caller's role, so the
      // call is refused before anything is created.
      name: 'a role whose own root is <destination>.leji-tmp, the destination a link out of .leji/',
      plant: (r) => {
         write(path.join(r, 'notes.md'), OLD);
         link('../notes.md', path.join(r, '.leji', 'r'));
      },
      target: '.leji/r',
      role: '.leji/r.leji-tmp',
      expect: { refusedAsCreatedName: true },
   },
   {
      // The writer's own name is short, so a name the filesystem holds is written under
      // a parent the write creates.
      name: 'a requested name of 247 bytes under a parent that does not exist yet',
      target: `m/${LONG247}`,
      role: null,
      expect: { ok: true },
      after: ['m/', `m/${LONG247} = "new\\n" ${FILE_MODE}`],
   },
];

test('the atomic writer judges each write by the role rule', async (t) => {
   for (const row of ROLE_ROWS) await t.test(row.name, () => runWriterRow(row));

   await t.test("pin: the guard's script, a link resolving to its own role's root, through ensureApprovalGuard", () => {
      const root = tmpdir('leji-atomic-guard-');
      link('../../work', path.join(root, '.leji', 'work', 'hooks', 'approval-guard.mjs'));
      const before = tree(root);
      assert.throws(() => ensureApprovalGuard(root, 'docs/'), {
         message: 'cannot write ".leji/work/hooks/approval-guard.mjs"',
      });
      assert.deepEqual(tree(root), before, 'nothing changed');
   });
});

const NAME_ROWS: WriterRow[] = [
   {
      name: 'pin: a destination that is a link to a file in another directory',
      plant: (r) => {
         write(path.join(r, 'sub', 'real.txt'), OLD);
         link('sub/real.txt', path.join(r, 'link.txt'));
      },
      target: 'link.txt',
      role: null,
      expect: { ok: true },
      after: ['link.txt -> sub/real.txt', 'sub/', `sub/real.txt = "new\\n" ${FILE_MODE}`],
   },
   {
      name: 'pin: a destination that is a link to a file with a 250-byte base name',
      plant: (r) => {
         write(path.join(r, 'sub', LONG250), OLD);
         link(`sub/${LONG250}`, path.join(r, 'link.txt'));
      },
      target: 'link.txt',
      role: null,
      expect: { ok: true },
      after: [`link.txt -> sub/${LONG250}`, 'sub/', `sub/${LONG250} = "new\\n" ${FILE_MODE}`],
   },
   {
      name: 'pin: a requested name of 246 bytes',
      target: LONG246,
      role: null,
      expect: { ok: true },
      after: [`${LONG246} = "new\\n" ${FILE_MODE}`],
   },
   {
      name: 'pin: a requested name of 247 bytes',
      target: LONG247,
      role: null,
      expect: { ok: false, unresolvable: true },
   },
];

test('an atomic write through a link lands where the link leads, and no name the writer accepted fails on length', async (t) => {
   for (const row of NAME_ROWS) await t.test(row.name, () => runWriterRow(row));
});

// --- the writer's own name ----------------------------------------------------

const requireBuiltin = createRequire(import.meta.url);
const nodeCrypto = requireBuiltin('node:crypto') as { randomBytes: (n: number) => Buffer };
const FORCED_NAME = '.abcdef012';

/** Run `fn` with the system's random source forced to the bytes `ab cd ef 01 23`, so the
 * writer's name is `.abcdef012`. The built-in's ESM bindings are synced both ways, so
 * the writer's `node:crypto` import reads the replacement and then the original. */
function withForcedToken<T>(fn: () => T): T {
   const randomBytes = nodeCrypto.randomBytes;
   nodeCrypto.randomBytes = (n: number): Buffer => Buffer.from([0xab, 0xcd, 0xef, 0x01, 0x23]).subarray(0, n);
   Module.syncBuiltinESMExports();
   try {
      return fn();
   } finally {
      nodeCrypto.randomBytes = randomBytes;
      Module.syncBuiltinESMExports();
   }
}

test("an entry standing at the writer's own name is never touched", async (t) => {
   const rows: { name: string; plant: (root: string) => void }[] = [
      { name: 'a regular file', plant: (r) => write(path.join(r, FORCED_NAME), 'STALE\n') },
      { name: 'a link to a committed file', plant: (r) => link('KEEP.md', path.join(r, FORCED_NAME)) },
      { name: 'a dangling link', plant: (r) => link('never-made', path.join(r, FORCED_NAME)) },
      { name: 'a directory holding a file', plant: (r) => write(path.join(r, FORCED_NAME, 'inside'), KEEP) },
      {
         // The name is never the destination: drawn twice, and both times the missing
         // entry the destination's link names, the call fails before creating anything.
         name: 'nothing there, the destination a link to the missing name in the same directory',
         plant: (r) => {
            fs.rmSync(path.join(r, 'x.txt'));
            link(FORCED_NAME, path.join(r, 'x.txt'));
         },
      },
   ];
   for (const row of rows) {
      await t.test(row.name, () => {
         const root = tmpdir('leji-atomic-name-');
         write(path.join(root, 'x.txt'), OLD);
         write(path.join(root, 'KEEP.md'), KEEP);
         row.plant(root);
         const before = tree(root);
         assert.throws(
            () => withForcedToken(() => writeFileAtomicGuarded(root, path.join(root, 'x.txt'), null, NEW)),
            (e: NodeJS.ErrnoException) => e.code === 'EEXIST',
            "the exclusive create's error",
         );
         assert.deepEqual(tree(root), before, 'the whole tree is identical, the entry and the destination included');
      });
   }
});

// --- through the commands -----------------------------------------------------

/** The two commits of the `acme-sibling` recipe's main branch (`fixtures/README.md`):
 * every field a commit hashes is fixed, so their ids are constants. */
const OID = {
   a: '6b06fe51a323212156bb267842bf10187ed4c20e',
   b: '3ff2a04361ca9d601180037bdfbc8b6c0a0a8723',
};
const ACME_SOURCE = 'https://github.com/acme/product-context';
const MOUNT = 'product-context';

const gitEnv: NodeJS.ProcessEnv = {
   ...process.env,
   GIT_DIR: undefined,
   GIT_AUTHOR_NAME: 'Leji Fixtures',
   GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
   GIT_COMMITTER_NAME: 'Leji Fixtures',
   GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
   GIT_AUTHOR_DATE: '2026-01-01T00:00:00 +0000',
   GIT_COMMITTER_DATE: '2026-01-01T00:00:00 +0000',
};

function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
   }).trim();
}

let sibling: string | null = null;
/** The source the mount resolves to, built once: `a` then `b` on main. A `--fetch` run
 * only reads it. */
function acmeSibling(): string {
   if (sibling !== null) return sibling;
   const dir = path.join(tmpdir('leji-atomic-sibling-'), 'sibling');
   fs.mkdirSync(dir);
   git(dir, 'init', '-q', '-b', 'main', '.');
   // Git's automatic maintenance runs detached and writes under .git, so a fixture the tests commit in turns it off.
   git(dir, 'config', 'maintenance.auto', 'false');
   for (const [name, oid] of [
      ['a', OID.a],
      ['b', OID.b],
   ] as const) {
      fs.writeFileSync(path.join(dir, `${name}.md`), `# ${name}\n`);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', name);
      assert.equal(git(dir, 'rev-parse', 'HEAD'), oid, `recipe commit ${name}`);
   }
   git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
   sibling = dir;
   return dir;
}

/** A committed host layer that mounts the sibling at `a`, resolvable through a hint,
 * beside a directory of its own outside it. */
function hostLayer(): { parent: string; root: string } {
   const parent = tmpdir('leji-atomic-host-');
   const root = path.join(parent, 'host');
   copyTree(path.join(fixturesDir, 'warn-update-pin'), root);
   write(path.join(root, 'KEEP.md'), KEEP);
   write(path.join(root, 'keepdir', 'inside.md'), KEEP);
   write(path.join(parent, 'away', 'outside.md'), KEEP);
   git(root, 'init', '-q', '-b', 'main', '.');
   // Git's automatic maintenance runs detached and writes under .git, so a fixture that is snapshotted turns it off.
   git(root, 'config', 'maintenance.auto', 'false');
   git(root, 'add', '-A');
   git(root, 'commit', '-q', '-m', 'seed');
   write(
      path.join(root, '.leji', 'mounts.local.json'),
      JSON.stringify({ mounts: { [MOUNT]: { repo: acmeSibling() } } }) + '\n',
   );
   return { parent, root };
}

interface CliRun {
   code: number | null;
   stdout: string;
   stderr: string;
}

/** The CLI as a process. The declared source is a locator no test may reach, so it is
 * routed at git's own level to the sibling. */
function leji(parent: string, args: string[], hook = false): CliRun {
   const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_DIR: undefined,
      LEJI_TEST_FAIL_RENAME: hook ? '1' : undefined,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${acmeSibling()}.insteadOf`,
      GIT_CONFIG_VALUE_0: ACME_SOURCE,
   };
   const r = spawnSync(process.execPath, [cli, ...args], { cwd: parent, env, encoding: 'utf8' });
   return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

interface Command {
   name: string;
   /** The destination, relative to the root. */
   dest: string;
   args: (root: string) => string[];
   /** The line stdout carries on success. */
   line: string;
}

const CI_DEST: Record<string, string> = {
   github: '.github/workflows/leji.yml',
   gitlab: '.gitlab-ci.yml',
   circleci: '.circleci/config.yml',
   azure: '.azure-pipelines/leji.yml',
};
const ci = (provider: string): Command => ({
   name: `ci --provider ${provider}`,
   dest: CI_DEST[provider]!,
   args: (root) => ['ci', '--root', root, '--provider', provider],
   line: `Wrote ${CI_DEST[provider]}`,
});
const UPDATE_PIN: Command = {
   name: `mounts update-pin ${MOUNT} --fetch`,
   dest: 'leji.json',
   args: (root) => ['mounts', 'update-pin', MOUNT, '--fetch', '--root', root],
   line: `Updated leji.json: ${MOUNT} pin ${OID.a.slice(0, 12)} → ${OID.b.slice(0, 12)}`,
};

const written = new Map<string, Buffer>();
/** The bytes a command writes to its destination on a host with nothing at its temp
 * sibling, from one run of its own. */
function plainBytes(cmd: Command): Buffer {
   const known = written.get(cmd.name);
   if (known !== undefined) return known;
   const { parent, root } = hostLayer();
   const r = leji(parent, cmd.args(root));
   assert.equal(r.code, 0, `${cmd.name}, plain: ${r.stdout}${r.stderr}`);
   const bytes = fs.readFileSync(path.join(root, cmd.dest));
   written.set(cmd.name, bytes);
   return bytes;
}

/** Each link kind: the target, relative to the root, that a link at the temp sibling names. */
const LINK_TARGETS: { name: string; target: string; outside?: boolean }[] = [
   { name: 'a committed file', target: 'KEEP.md' },
   { name: 'a committed directory', target: 'keepdir' },
   { name: '.git/HEAD', target: '.git/HEAD' },
   { name: '.git', target: '.git' },
   { name: 'leji.json', target: 'leji.json' },
];

/** Plant a link at `<dest>.leji-tmp` naming `target` (relative to the root, or beside it). */
function plantTempLink(root: string, dest: string, target: string, outside = false): string {
   const at = path.join(root, `${dest}.leji-tmp`);
   const named = outside ? path.join(root, '..', target) : path.join(root, target);
   link(path.relative(path.dirname(at), named), at);
   return at;
}

/** A link's named entry, as `tree` lists it: one file, or a directory's whole tree. */
function snapshotOf(abs: string): string[] {
   const st = fs.lstatSync(abs);
   return st.isDirectory() ? tree(abs) : [fs.readFileSync(abs, 'latin1'), (st.mode & 0o777).toString(8)];
}

function linkRow(cmd: Command, target: string, outside = false): void {
   const { parent, root } = hostLayer();
   const at = plantTempLink(root, cmd.dest, target, outside);
   const text = fs.readlinkSync(at);
   const named = outside ? path.join(parent, target) : path.join(root, target);
   const isDest = !outside && target === cmd.dest;
   const destDir = path.dirname(path.join(root, cmd.dest));
   const listed = fs.readdirSync(destDir);
   const before = snapshotOf(named);
   const expected = plainBytes(cmd);

   const r = leji(parent, cmd.args(root));
   assert.equal(r.code, 0, `exit 0 (${r.stdout}${r.stderr})`);
   assert.ok(r.stdout.split('\n').includes(cmd.line), `stdout carries "${cmd.line}" (${r.stdout})`);
   assert.deepEqual(fs.readFileSync(path.join(root, cmd.dest)), expected, 'the destination is written');
   assert.deepEqual(
      fs.readdirSync(destDir).sort(),
      [...new Set([...listed, path.basename(cmd.dest)])].sort(),
      "nothing new in the destination's directory but the destination",
   );
   assert.equal(fs.readlinkSync(at), text, 'the link is unchanged');
   // The link to the destination names the file the command rewrites, and still does.
   if (isDest) return;
   const now = snapshotOf(named);
   if (cmd === UPDATE_PIN && target === '.git') {
      // `--fetch` adds the objects and refs it retains to the repository its store
      // resolves to, here the host's own: every entry `.git` held is still there, unchanged.
      assert.ok(fs.lstatSync(named).isDirectory(), '.git is still a directory');
      assert.deepEqual(
         before.filter((line) => !now.includes(line)),
         [],
         'nothing in .git is removed or changed',
      );
   } else assert.deepEqual(now, before, "the link's target is unchanged");
}

test("leji ci and leji mounts update-pin leave a link's target as it was", async (t) => {
   for (const cmd of [ci('github'), UPDATE_PIN]) {
      for (const kind of LINK_TARGETS) {
         // A link to update-pin's own destination: the link stands, and the manifest it
         // names is rewritten.
         const pin = cmd === UPDATE_PIN && kind.target === 'leji.json';
         await t.test(`${pin ? 'pin: ' : ''}${cmd.name}, a link to ${kind.name}`, () => linkRow(cmd, kind.target));
      }
   }
   // A link out of the repository, for each provider: left as it is, and the file written.
   for (const provider of ['github', 'gitlab', 'circleci', 'azure']) {
      await t.test(`ci --provider ${provider}, a link out of the repository`, () =>
         linkRow(ci(provider), 'away/outside.md', true),
      );
   }
});

test('a failed write through ci or update-pin leaves the linked file in place', async (t) => {
   for (const [cmd, target, stderr] of [
      [UPDATE_PIN, 'leji.json', 'leji: injected write failure'],
      [ci('github'), 'KEEP.md', `leji: cannot write "${CI_DEST.github}"`],
   ] as const) {
      await t.test(`${cmd.name}, a link to ${target}, the write failing`, () => {
         const { parent, root } = hostLayer();
         const at = plantTempLink(root, cmd.dest, target);
         const text = fs.readlinkSync(at);
         const destDir = path.dirname(path.join(root, cmd.dest));
         const listed = fs.readdirSync(destDir).sort();
         const before = fs.readFileSync(path.join(root, target));
         const r = leji(parent, cmd.args(root), true);
         assert.equal(r.code, 2, `exit 2 (${r.stdout}${r.stderr})`);
         assert.ok(r.stderr.split('\n').includes(stderr), `stderr carries "${stderr}" (${r.stderr})`);
         assert.deepEqual(fs.readFileSync(path.join(root, target)), before, 'the linked file is byte-identical');
         assert.equal(fs.readlinkSync(at), text, 'the link stands');
         assert.deepEqual(fs.readdirSync(destDir).sort(), listed, 'nothing else is left');
      });
   }
});

test("the onboarding guard's two writes leave a link's target as it was", async (t) => {
   const SCRIPT = '.leji/work/hooks/approval-guard.mjs';
   const SETTINGS = '.claude/settings.json';
   for (const linked of [true, false]) {
      await t.test(linked ? 'a link at each <destination>.leji-tmp' : 'pin: nothing at either', () => {
         const root = tmpdir('leji-atomic-guard-');
         write(path.join(root, 'KEEP.md'), KEEP);
         write(path.join(root, 'keepdir', 'inside.md'), KEEP);
         if (linked) {
            plantTempLink(root, SCRIPT, 'KEEP.md');
            plantTempLink(root, SETTINGS, 'keepdir/inside.md');
         }
         assert.equal(ensureApprovalGuard(root, 'docs/'), 'installed');
         for (const rel of [SCRIPT, SETTINGS]) {
            assert.ok(fs.lstatSync(path.join(root, rel)).isFile(), `${rel} is written`);
            const extra = linked ? [`${path.basename(rel)}.leji-tmp`] : [];
            assert.deepEqual(
               fs.readdirSync(path.join(root, path.dirname(rel))).sort(),
               [path.basename(rel), ...extra].sort(),
               `no other entry beside ${rel}`,
            );
         }
         assert.equal(fs.readFileSync(path.join(root, 'KEEP.md'), 'utf8'), KEEP, 'KEEP.md is unchanged');
         assert.equal(fs.readFileSync(path.join(root, 'keepdir', 'inside.md'), 'utf8'), KEEP, 'keepdir/inside.md too');
      });
   }
});
