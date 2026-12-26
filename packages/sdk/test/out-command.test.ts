import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/index.js';
import { copyTree } from './helpers/copytree.ts';

// `leji export --out` through the CLI on Windows, for the spellings of an output path
// that the Windows path rules read differently from POSIX: rooted with no drive,
// drive-relative, forward-slashed, with a namespace prefix, on a share, and through the
// root as the command received it. The root is given through a junction, so a spelling
// through the received root is rebased onto the resolved one. Every case is refused
// before anything is written, and the refusal says where the path landed: a directory
// that holds a file is the occupied target, a path that leaves the root is outside it,
// and the root itself is the usage refusal. The Go and Python CLIs run the same cases.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FIXTURE = path.join(repoRoot, 'fixtures', 'valid-unified-leji-fresh');

const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows only: these spellings are Windows paths';

const KEEP = 'a file the export did not write\n';
const OCCUPIED = 'the target exists and is neither empty nor a previous viewer export; remove it or pick another --out';
const OUTSIDE =
   'it resolves outside the repository; every write stays inside the repository root, ' +
   'so copy the exported folder to your host instead';
const UNRESOLVED = 'the output path cannot be resolved (permission or I/O error)';
const ROOT =
   '--out must be a path inside the repository, and must not be the repository root, the context root, ' +
   'inside the context root, or a directory containing the context root';

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The fixture: `T\base\repo` holding the layer and `occupied\keep.txt`, and the
 * junction `T\base\via` to it, which every command is given as its root. */
interface Fixture {
   T: string;
   /** The resolved root. */
   R: string;
   /** The root as the command receives it. */
   Rv: string;
   /** T's drive, as `X:`. */
   X: string;
   /** A drive other than T's. */
   Y: string;
   /** A name no earlier run left behind. */
   n: string;
}

function fixture(): Fixture {
   const T = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-out-command-')));
   temps.push(T);
   assert.match(T, /^[A-Za-z]:\\/, `the temporary directory is on a drive: ${T}`);
   const R = path.join(T, 'base', 'repo');
   fs.mkdirSync(path.join(T, 'base'));
   copyTree(FIXTURE, R);
   fs.mkdirSync(path.join(R, 'occupied'));
   fs.writeFileSync(path.join(R, 'occupied', 'keep.txt'), KEEP);
   const Rv = path.join(T, 'base', 'via');
   fs.symlinkSync(R, Rv, 'junction');
   const X = T.slice(0, 2);
   return { T, R, Rv, X, Y: X.toUpperCase() === 'C:' ? 'D:' : 'C:', n: crypto.randomUUID().slice(0, 8) };
}

/** A path without its drive. */
const rooted = (p: string): string => p.slice(2);
const forward = (p: string): string => p.replaceAll('\\', '/');

/** One `leji export --out`, with what it wrote to standard error. */
async function exportOut(Rv: string, op: string): Promise<{ exit: number; stderr: string }> {
   const errors: string[] = [];
   const log = console.log;
   const err = console.error;
   console.log = () => {};
   console.error = (...a: unknown[]) => void errors.push(a.map(String).join(' ') + '\n');
   try {
      return { exit: await run(['export', '--root', Rv, '--out', op]), stderr: errors.join('') };
   } finally {
      console.log = log;
      console.error = err;
   }
}

interface Case {
   name: string;
   op: string;
   reason: string;
   /** A path the refused export must not have made. */
   absent?: string;
}

/** Run each case and compare all of them at once, so one red run names every case it
 * moves: the exit, the whole of standard error, `keep.txt` as it was, no viewer chrome
 * regenerated under the root, and nothing made where the path would have landed. */
async function check(f: Fixture, cases: Case[]): Promise<void> {
   const keep = path.join(f.R, 'occupied', 'keep.txt');
   const got: unknown[] = [];
   const want: unknown[] = [];
   for (const c of cases) {
      const { exit, stderr } = await exportOut(f.Rv, c.op);
      got.push({
         case: c.name,
         exit,
         stderr,
         keep: fs.existsSync(keep) ? fs.readFileSync(keep, 'utf8') : null,
         viewer: fs.existsSync(path.join(f.R, '.leji', 'viewer')),
         absent: c.absent === undefined ? null : !fs.existsSync(c.absent),
      });
      want.push({
         case: c.name,
         exit: 2,
         stderr: `leji: refusing to build the viewer into "${c.op}": ${c.reason}\n`,
         keep: KEEP,
         viewer: false,
         absent: c.absent === undefined ? null : true,
      });
   }
   assert.deepEqual(got, want);
}

test('out command: every spelling of a directory under the root reaches it', { skip: WINDOWS_ONLY }, async (t) => {
   const f = fixture();
   t.diagnostic(`R: ${f.R}`);
   const other = f.X[0] === f.X[0].toUpperCase() ? f.X.toLowerCase() : f.X.toUpperCase();
   const occupied = (name: string, op: string): Case => ({ name, op, reason: OCCUPIED });
   await check(f, [
      occupied('rooted, through the received root', `${rooted(f.Rv)}\\occupied`),
      occupied('rooted, forward slashes', forward(`${rooted(f.Rv)}\\occupied`)),
      occupied('rooted, with a step back', `${rooted(f.Rv)}\\hop\\..\\occupied`),
      occupied('rooted, through the resolved root', `${rooted(f.R)}\\occupied`),
      occupied("drive-relative, the root's drive", `${f.X}occupied`),
      occupied("drive-relative, the root's drive in the other case", `${other}occupied`),
      occupied('absolute, through the received root', `${f.Rv}\\occupied`),
      occupied('absolute, forward slashes', forward(`${f.Rv}\\occupied`)),
      occupied('a namespace prefix on the resolved root', `\\\\?\\${f.R}\\occupied`),
      occupied('relative, no drive', 'occupied'),
      occupied('relative, with a dot and a step back', '.\\hop\\..\\occupied'),
      occupied('absolute, through the resolved root', `${f.R}\\occupied`),
      occupied("drive-relative, climbing out and back by the received root's name", `${f.X}..\\via\\occupied`),
   ]);
});

test('out command: every spelling outside the root is refused as outside', { skip: WINDOWS_ONLY }, async (t) => {
   const f = fixture();
   t.diagnostic(`R: ${f.R}`);
   const away = path.join(f.T, 'base', `out-${f.n}`);
   const otherDrive = `${f.Y}out-${f.n}`;
   await check(f, [
      { name: 'rooted, outside the root', op: rooted(away), reason: OUTSIDE, absent: away },
      { name: 'rooted, forward slashes', op: forward(rooted(away)), reason: OUTSIDE, absent: away },
      // Where the walk reads it: against that drive's own working directory.
      { name: 'drive-relative, another drive', op: otherDrive, reason: OUTSIDE, absent: path.resolve(otherDrive) },
      // Decided by its volume as text. The host is under a reserved name, so nothing is
      // made there, and it is not looked up afterwards either.
      { name: 'a share', op: `\\\\leji-no-such-host.invalid\\share\\out-${f.n}`, reason: OUTSIDE },
      // A namespace prefix is not a spelling of the received root, so it is not rebased.
      { name: 'a namespace prefix on the received root', op: `\\\\?\\${f.Rv}\\occupied`, reason: OUTSIDE },
   ]);
});

test(
   'out command: a name ending in a dot or a space is refused, also where a step back drops it',
   { skip: WINDOWS_ONLY },
   async (t) => {
      const f = fixture();
      t.diagnostic(`R: ${f.R}`);
      // The folders stand, each an entry of its own that only a path taken as written opens.
      const folders = ['hop.', 'hop '].map((name) => `\\\\?\\${f.R}\\${name}`);
      for (const folder of folders) fs.mkdirSync(folder);
      try {
         const site = path.join(f.R, 'site');
         const refused = (name: string, op: string): Case => ({ name, op, reason: UNRESOLVED, absent: site });
         await check(f, [
            refused('at the end, a dot', 'site.'),
            refused('at the end, a space', 'site '),
            refused('dropped by a step back, a dot', 'hop./../site'),
            refused('dropped by a step back, a space', 'hop /../site'),
            refused('backslashes', 'hop.\\..\\site'),
            refused('absolute, through the received root', `${f.Rv}\\hop.\\..\\site`),
            refused('absolute, through the resolved root', `${f.R}\\hop.\\..\\site`),
            refused('rooted', `${rooted(f.Rv)}\\hop.\\..\\site`),
            refused("drive-relative, the root's drive", `${f.X}hop.\\..\\site`),
         ]);
      } finally {
         for (const folder of folders) fs.rmdirSync(folder);
      }
   },
);

test(
   'out command: a rooted spelling of the received root is the repository root',
   { skip: WINDOWS_ONLY },
   async (t) => {
      const f = fixture();
      t.diagnostic(`R: ${f.R}`);
      await check(f, [{ name: 'rooted, the received root', op: rooted(f.Rv), reason: ROOT }]);
   },
);
