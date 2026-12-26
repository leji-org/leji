#!/usr/bin/env node
// Cross-SDK parity test: run the Node, Go, and Python CLIs on identical inputs
// and assert identical stdout, stderr, exit code, AND identical written file
// trees (bytes + mode + symlinks). Go and Python must match the Node reference;
// any divergence fails. Run: `npm run parity` (needs node, go, python3).
//
// Two environment modes:
//   neutralized: empty PATH + fresh HOME, so host detection finds nothing and the
//                git-config owner lookup fails the same way in all three.
//   real:        fake PATH with host stubs, HOME with config dirs, and a git repo
//                with a fixed identity, so detection, git-owner defaults, and
//                git-backed behavior are exercised deterministically.
// The declared nondeterministic fields (context-index.json `generatedAt`, the
// resolver sidecar's `hydratedAt`, and `mounts status`' `observedAt`) are
// normalized field-aware; everything else is compared exactly.
// Today's UTC date is an input the harness does not set: the CLIs write it into what
// they scaffold and index, and count review horizons against it. A scenario whose
// captures span two UTC dates is captured and compared again, once. A difference
// between its first captures fails unless it is one of the two dates or an index's
// content hash, and a date that changes again during the second comparison fails.
import { isUtf8 } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeCli = path.join(repoRoot, 'packages', 'sdk', 'dist', 'cli.js');
// One private directory per run holds everything this script creates, and the process
// removes it on the way out. mkdtemp picks a name no other process can predict and
// makes it enterable by this user alone, so nothing below it can be created first,
// replaced or read by another account on a shared temp directory, and two runs on one
// machine never share a path.
// Its real path, as git prints it: macOS reaches its temp folder through a link.
const runRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-parity-')));
// An exit listener, not a `finally` around main(): directories are made while this
// module loads, before main() runs, and a failure there is outside any `finally` around
// it. Node runs the listener on every exit that is not a signal: when the process ends
// on its own after main() returns, on an uncaught error anywhere, and on process.exit().
// It runs once the exit code is settled and does not change it. A removal that fails
// says so on stderr and does nothing else: it must never become the reason a run exits
// non-zero, or replace the error that ended it. No signal handler is installed: the run
// is synchronous, so Node would run one only after the work it was meant to stop, and a
// run ended by a signal leaves this one directory behind.
process.on('exit', () => {
   try {
      fs.rmSync(runRoot, { recursive: true, force: true });
   } catch (e) {
      console.error(`parity: could not remove ${runRoot}: ${(e as Error).message}`);
   }
});
const goBin = path.join(runRoot, 'leji-parity-go');
const pyVenv = path.join(repoRoot, 'packages', 'sdk-py', '.venv');
const pyCli = path.join(pyVenv, 'bin', 'leji');

function mkAbs(prefix: string): string {
   return fs.mkdtempSync(path.join(runRoot, prefix));
}

// --- neutralized env: no PATH, fresh HOME ---
const neutralEnv = { PATH: mkAbs('leji-parity-empty-'), HOME: mkAbs('leji-parity-home-') };

// --- real env: fake host stubs on PATH (+ real git), HOME with config dirs ---
function gitDir(): string {
   try {
      return path.dirname(execFileSync('bash', ['-lc', 'command -v git'], { encoding: 'utf8' }).trim());
   } catch {
      return '/usr/bin';
   }
}
function makeRealEnv(): { PATH: string; HOME: string; GIT_CONFIG_GLOBAL: string } {
   const stubs = mkAbs('leji-parity-stubs-');
   // An executable `claude` stub (confirmed via PATH) and a non-executable
   // `gemini` (must NOT count as confirmed; exercises the executable-bit check).
   fs.writeFileSync(path.join(stubs, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
   fs.writeFileSync(path.join(stubs, 'gemini'), 'not executable\n', { mode: 0o644 });
   const home = mkAbs('leji-parity-realhome-');
   fs.mkdirSync(path.join(home, '.codex')); // codex: installed-likely (user config)
   // A deterministic global git identity, isolated from the runner's real config.
   const gitconfig = path.join(home, '.gitconfig');
   fs.writeFileSync(gitconfig, '[user]\n  name = Parity Tester\n  email = parity@example.com\n');
   return { PATH: `${stubs}:${gitDir()}`, HOME: home, GIT_CONFIG_GLOBAL: gitconfig };
}
const realEnv = makeRealEnv();

function build(): void {
   console.log('building CLIs...');
   execFileSync('npm', ['run', 'build', '-w', 'packages/sdk'], { cwd: repoRoot, stdio: 'inherit' });
   execFileSync('go', ['build', '-o', goBin, './cmd/leji'], {
      cwd: path.join(repoRoot, 'packages', 'sdk-go'),
      stdio: 'inherit',
   });
   // Always (re)install the Python package so a stale console-script or changed
   // dependency cannot give a false pass.
   if (!fs.existsSync(path.join(pyVenv, 'bin', 'python'))) {
      execFileSync('python3', ['-m', 'venv', pyVenv], { stdio: 'inherit' });
   }
   execFileSync(path.join(pyVenv, 'bin', 'pip'), ['install', '-q', '-e', '.'], {
      cwd: path.join(repoRoot, 'packages', 'sdk-py'),
      stdio: 'inherit',
   });
}

interface RunResult {
   exit: number;
   stdout: string;
   stderr: string;
}

/** The mark that opens the byte form, which no output a CLI writes begins with. */
const NOT_UTF8_MARK = '\u0000bytes that are not UTF-8\u0000';

/** Bytes as text to compare: output that is valid UTF-8 as itself, and any other in a
 * marked byte form, every byte from 0x80 up as `\xNN` and a backslash as `\\`, so a raw
 * byte never reads as the U+FFFD a decoder would put in its place. */
function textOrBytes(bytes: Buffer): string {
   if (isUtf8(bytes)) return bytes.toString('utf8');
   let out = NOT_UTF8_MARK;
   for (const c of bytes) {
      out += c === 0x5c ? '\\\\' : c >= 0x80 ? `\\x${c.toString(16).padStart(2, '0')}` : String.fromCharCode(c);
   }
   return out;
}

function run(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): RunResult {
   try {
      // execFileSync hands back standard output alone when the command exits 0, so a
      // warning written while succeeding would go unseen. spawnSync, which it is built on,
      // keeps standard error on every run, and its status and output are what
      // execFileSync reports when it throws. Both streams are taken as bytes.
      const r = spawnSync(bin, args, {
         cwd,
         env,
         input,
         stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      return {
         exit: r.status ?? 1,
         stdout: textOrBytes(r.stdout ?? Buffer.alloc(0)),
         stderr: textOrBytes(r.stderr ?? Buffer.alloc(0)),
      };
   } catch (e) {
      const err = e as { status?: number; stdout?: Buffer; stderr?: Buffer };
      return {
         exit: err.status ?? 1,
         stdout: textOrBytes(err.stdout ?? Buffer.alloc(0)),
         stderr: textOrBytes(err.stderr ?? Buffer.alloc(0)),
      };
   }
}

type Runner = (args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string) => RunResult;
const runners: Record<string, Runner> = {
   node: (args, cwd, env, input) => run(process.execPath, [nodeCli, ...args], cwd, env, input),
   go: (args, cwd, env, input) => run(goBin, args, cwd, env, input),
   py: (args, cwd, env, input) => run(pyCli, args, cwd, env, input),
};

/** A name or a link target as a snapshot shows it: as itself when it is valid UTF-8,
 * otherwise every byte outside printable ASCII as `\xNN` and a backslash as `\\`, with a
 * mark, so a name that is not UTF-8 never reads as the name holding U+FFFD in its place. */
function shownBytes(name: Buffer): string {
   if (isUtf8(name)) return name.toString('utf8');
   let out = '';
   for (const c of name) {
      out +=
         c === 0x5c ? '\\\\' : c < 0x20 || c >= 0x7f ? `\\x${c.toString(16).padStart(2, '0')}` : String.fromCharCode(c);
   }
   return `${out} (not UTF-8)`;
}

/** Where one scenario has its context index: a file with an archive's name. */
const INDEX_NAMED_AS_AN_ARCHIVE = 'docs/other/imported-agents.md';

/** Field-aware key for one file: symlinks by target, the index by its content
 * with the volatile `generatedAt` nulled, everything else by exact bytes (text
 * verbatim for a readable diff; binary, or bytes that are not UTF-8, by hash).
 * Executable bit is recorded. */
function fileKey(abs: string | Buffer, rel: string): string {
   const lst = fs.lstatSync(abs);
   if (lst.isSymbolicLink()) return `symlink -> ${shownBytes(fs.readlinkSync(abs, { encoding: 'buffer' }))}`;
   const buf = fs.readFileSync(abs);
   const execBit = lst.mode & 0o111 ? 'x' : '-';
   let body: string;
   if (!isUtf8(buf)) {
      body = `binary sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
   } else if (rel.endsWith('context-index.json') || rel === INDEX_NAMED_AS_AN_ARCHIVE) {
      try {
         const obj = JSON.parse(buf.toString('utf8'));
         if (obj && typeof obj === 'object') obj.generatedAt = '<GENERATED_AT>';
         body = JSON.stringify(obj, null, 2);
      } catch {
         body = buf.toString('utf8');
      }
   } else if (/^\.leji\/mounts\/cache\/[0-9a-f]{64}\/projection\/metadata\.json$/.test(rel)) {
      // The resolver sidecar's observation time is the one volatile field.
      try {
         const obj = JSON.parse(buf.toString('utf8'));
         if (obj && typeof obj === 'object') obj.hydratedAt = '<HYDRATED_AT>';
         body = JSON.stringify(obj, null, 2);
      } catch {
         body = buf.toString('utf8');
      }
   } else {
      const looksText = !buf.includes(0);
      body = looksText
         ? buf.toString('utf8')
         : `binary sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
   }
   return `[${execBit}]\n${body}`;
}

/** Snapshot a tree: files (with field-aware key), symlinks, and empty dirs. Names are
 * listed as their bytes, so a name that is not UTF-8 is read, and shown, as itself. */
function snapshot(dir: string): string {
   const entries: string[] = [];
   const walk = (d: Buffer, relBytes: Buffer): void => {
      const items = fs
         .readdirSync(d, { withFileTypes: true, encoding: 'buffer' })
         .sort((a, b) => Buffer.compare(a.name, b.name));
      if (items.length === 0 && relBytes.length > 0) entries.push(`=== ${shownBytes(relBytes)}/ (empty dir) ===`);
      for (const it of items) {
         // .git is input scaffolding (created per-dir, never written by Leji); its
         // object hashes differ by construction, so it is not part of parity.
         if (it.name.toString('latin1') === '.git') continue;
         const abs = Buffer.concat([d, Buffer.from(path.sep), it.name]);
         const relOf = relBytes.length === 0 ? it.name : Buffer.concat([relBytes, Buffer.from('/'), it.name]);
         const rel = shownBytes(relOf);
         // The resolver's bare object store is git plumbing (same exclusion as
         // .git); the lockfile is transient concurrency state.
         if (rel === '.leji/mounts/store') continue;
         if (it.isSymbolicLink()) {
            entries.push(`=== ${rel} ===\nsymlink -> ${shownBytes(fs.readlinkSync(abs, { encoding: 'buffer' }))}`);
         } else if (it.isDirectory()) walk(abs, relOf);
         else entries.push(`=== ${rel} ===\n${fileKey(abs, rel)}`);
      }
   };
   walk(Buffer.from(dir), Buffer.alloc(0));
   entries.sort();
   return entries.join('\n');
}

interface Scenario {
   name: string;
   mode?: 'neutral' | 'real';
   setup: (dir: string) => void;
   args: string[];
   /** Extra env vars merged into the run (e.g. test-only fault injection). */
   env?: Record<string, string>;
   /** Text piped to the command's standard input. Without it standard input is the
    * null device, as for every other scenario. `init` asks for its context root and
    * takes it from no flag, so a scenario about that root answers the prompts. */
   stdin?: string;
   /** The same, computed from the prepared run directory: for fault injection that
    * names a commit the setup itself made. Merged over `env`, and subject to the
    * same rule `extraArgs` is: every setup that uses one pins its commit dates and
    * identity, so all three captures compute the same value. */
   envFor?: (dir: string) => Record<string, string>;
   /** A second argv naming the same operation. Run over its own copy of the same
    * setup in every SDK and compared to that SDK's own run of `args`, so the two
    * names are proved co-equal per SDK as well as across them. */
   alias?: string[];
   /** Tokens appended to `args`, computed from the prepared run directory: for a
    * case whose argument names a commit the setup itself made. Every setup that
    * uses one pins its commit dates and identity, so all three captures compute
    * the same tokens. */
   extraArgs?: (dir: string) => string[];
   /** Null when the platform can run the scenario, otherwise the reason it cannot, found
    * by trying what the scenario needs under the directory it is given. A scenario that
    * cannot run prints `SKIP`, its name and the reason, and on Linux fails the run. */
   requires?: (dir: string) => string | null;
   /** State to compare that lies OUTSIDE the captured repository, appended to the
    * tree. `snapshot` walks the run directory and nothing above it, which is right
    * for every scenario whose whole subject is inside the repository, but a
    * scenario about a target the tool must REFUSE to reach has its evidence on the
    * other side of that boundary, and a write landing there would otherwise be
    * invisible to the comparison. Opt-in, and the returned text must be stable
    * across captures: an absolute per-capture path in it would read as divergence. */
   alsoSnapshot?: (dir: string) => string;
   /** Every file the run leaves, sorted, held against the Node tree: the comparison
    * alone passes three CLIs that agree on a wrong name. */
   expectTree?: string[];
   /** What entries of that tree must hold, by name: a file's whole text, or
    * `symlink -> <target>`. For a scenario about a file the command must not change, given
    * from the setup's own input. */
   expectEntries?: Record<string, string>;
   /** Lines that must each be a whole line of Node's standard output. */
   expectOut?: string[];
   /** For each category given, every path the context index that the run leaves holds under
    * it: which of the documents that stand are in the layer. */
   expectIndexed?: Record<string, string[]>;
   /** Node's exit code, and its output streams whole, each where it is given: for a refusal,
    * and for a case that shows in what is not printed. */
   expectRun?: Partial<RunResult>;
}

function nodeRun(args: string[], cwd: string, input?: string): void {
   run(process.execPath, [nodeCli, ...args], cwd, neutralEnv, input);
}
/** Seed a core layer with the Node CLI (identical input for read commands). */
function seedLayer(dir: string): void {
   nodeRun(['init', '--yes', '--name', 'demo-context'], dir);
}
/** The index page a seeded layer's manifest declares for `category`. A setup takes the
 * page from here, so that no rename leaves it writing a file the layer never reads. */
function seededPage(dir: string, category: string): string {
   const { categories } = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
   const page: string | undefined = categories?.[category]?.indexes?.[0];
   if (page === undefined) throw new Error(`setup: the seeded leji.json declares no ${category} page`);
   return page;
}
/** The folder that page lists, repository-relative with its trailing slash. */
function seededFolder(dir: string, category: string): string {
   const page = seededPage(dir, category);
   const entry = /^- path: (.+\/)$/m.exec(fs.readFileSync(path.join(dir, page), 'utf8'));
   if (entry === null) throw new Error(`setup: ${page} lists no folder`);
   return entry[1];
}
/** A seeded layer that already has one agent wired, for the `agent` append /
 * idempotency scenarios (the first binding must be identical across SDKs). */
function seedWithAgent(dir: string): void {
   seedLayer(dir);
   nodeRun(['agent', '--host', 'codex', '--name', 'reviewer'], dir);
}
/** A seeded layer whose manifest holds `block` directly before `owners`. */
function layerWithAgents(block: string): (dir: string) => void {
   return (dir) => {
      seedLayer(dir);
      const mp = path.join(dir, 'leji.json');
      fs.writeFileSync(
         mp,
         fs.readFileSync(mp, 'utf8').replace('  "owners":', () => `${block}\n  "owners":`),
      );
   };
}
/** A seeded layer whose boot profile and profiles directory are moved to the given
 * paths, the manifest declaring both (`machine` placed before `owners`). */
function layerWithMovedProfiles(dir: string, bootRel: string, profilesDir: string): void {
   seedLayer(dir);
   fs.renameSync(path.join(dir, 'docs', 'boot-profile.md'), path.join(dir, bootRel));
   fs.renameSync(path.join(dir, 'docs', 'agents'), path.join(dir, ...profilesDir.split('/').filter(Boolean)));
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8')) as Record<string, unknown>;
   m.bootProfilePath = bootRel;
   const out: Record<string, unknown> = {};
   for (const [key, value] of Object.entries(m)) {
      if (key === 'owners') out.machine = { agentProfilesPath: profilesDir };
      out[key] = value;
   }
   fs.writeFileSync(mp, JSON.stringify(out, null, 2) + '\n');
}
/** A team's own boot document and agents directory at the default names, so `adopt`
 * scaffolds the boot profile and the profiles under the alternate names. */
function takenScaffoldNames(dir: string): void {
   fs.mkdirSync(path.join(dir, 'docs', 'agents'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'boot-profile.md'), '# An older boot document\n');
   fs.writeFileSync(path.join(dir, 'docs', 'agents', 'notes.md'), '# Notes\n');
}
/** Every default scaffold name taken, the context directory, index and changelog too. */
function everyScaffoldNameTaken(dir: string): void {
   takenScaffoldNames(dir);
   fs.mkdirSync(path.join(dir, 'docs', 'context'));
   fs.writeFileSync(path.join(dir, 'docs', 'context', 'notes.md'), '# Context notes\n');
   fs.writeFileSync(path.join(dir, 'docs', 'context-index.json'), '{}\n');
   fs.writeFileSync(path.join(dir, 'docs', 'context-changelog.json'), '{}\n');
}
/** A team's own documents at the names a layer takes where nothing stands. The index is no
 * JSON, so a snapshot shows its text as it is. */
const EXISTING_CONTENT: Record<string, string> = {
   'docs/engineering/invariants.md': '# Our invariants\n',
   'docs/business/identity.md': '# Who we are\n',
   'docs/decisions/0001-use-postgres.md': '# Use Postgres\n',
   'docs/context/engineering.md': '# The engineering around ours\n',
   'docs/context-index.json': 'An index of our own.\n',
};
/** A setup that writes the given files. */
function standing(files: Record<string, string>): (dir: string) => void {
   return (dir) => {
      for (const [rel, text] of Object.entries(files)) {
         fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
         fs.writeFileSync(path.join(dir, rel), text);
      }
   };
}
/** The line for a folder that stands where the run would put `category`'s. */
function passedOverLine(standingDir: string, used: string, page: string): string {
   const records = page.endsWith('/decisions.md')
      ? "; its records need leji's frontmatter and numbers of their own"
      : '';
   return `${standingDir} already exists and is left outside the layer; ${used} is used instead. To include it, add it to ${page}${records}.`;
}
/** A folder named for a topic, passed over for the next name of that topic. */
function passedOverTopic(topic: string, contextDir = 'docs/context/'): string {
   return passedOverLine(`docs/${topic}/`, `docs/leji-${topic}/`, `${contextDir}${topic}.md`);
}
/** The lines for {@link EXISTING_CONTENT}. A team layer has no Business page, so nothing is
 * said of that folder. */
const EXISTING_CONTENT_LINES = {
   team: ['engineering', 'decisions'].map((topic) => passedOverTopic(topic, 'docs/leji-context/')),
   solo: ['business', 'engineering', 'decisions'].map((topic) => passedOverTopic(topic, 'docs/leji-context/')),
};
/** What a scaffold over {@link EXISTING_CONTENT} writes, by working mode. */
const WRITTEN_BESIDE_EXISTING = {
   team: [
      '.gitignore',
      '.leji/.gitignore',
      '.leji/work/onboarding-brief.md',
      'AGENTS.md',
      'docs/agents/core.md',
      'docs/boot-profile.md',
      'docs/governance/operating-rules.md',
      'docs/leji-context-index.json',
      'docs/leji-context/decisions.md',
      'docs/leji-context/engineering.md',
      'docs/leji-context/guardrails.md',
      'docs/leji-context/product.md',
      'docs/leji-context/work.md',
      'docs/leji-decisions/0001-adopt-leji.md',
      'docs/leji-engineering/invariants.md',
      'docs/product/glossary.md',
      'docs/work/conventions.md',
      'leji.json',
   ],
   solo: [
      '.gitignore',
      '.leji/.gitignore',
      '.leji/work/onboarding-brief.md',
      'AGENTS.md',
      'docs/agents/core.md',
      'docs/boot-profile.md',
      'docs/governance/operating-rules.md',
      'docs/leji-business/glossary.md',
      'docs/leji-business/identity.md',
      'docs/leji-context-index.json',
      'docs/leji-context/business.md',
      'docs/leji-context/decisions.md',
      'docs/leji-context/engineering.md',
      'docs/leji-context/guardrails.md',
      'docs/leji-context/work.md',
      'docs/leji-decisions/0001-adopt-leji.md',
      'docs/leji-engineering/invariants.md',
      'docs/work/conventions.md',
      'docs/work/writing-style.md',
      'leji.json',
   ],
};
/** What stands after a scaffold at the core level where nothing stood, by working mode, and
 * after an `adopt` that imported an `AGENTS.md`. */
const WRITTEN_BY_DEFAULT = {
   team: [
      '.gitignore',
      '.leji/.gitignore',
      '.leji/work/onboarding-brief.md',
      'AGENTS.md',
      'docs/agents/core.md',
      'docs/boot-profile.md',
      'docs/context-index.json',
      'docs/context/decisions.md',
      'docs/context/engineering.md',
      'docs/context/guardrails.md',
      'docs/context/product.md',
      'docs/context/work.md',
      'docs/decisions/0001-adopt-leji.md',
      'docs/engineering/invariants.md',
      'docs/governance/operating-rules.md',
      'docs/product/glossary.md',
      'docs/work/conventions.md',
      'leji.json',
   ],
   solo: [
      '.gitignore',
      '.leji/.gitignore',
      '.leji/work/onboarding-brief.md',
      'AGENTS.md',
      'docs/agents/core.md',
      'docs/boot-profile.md',
      'docs/business/glossary.md',
      'docs/business/identity.md',
      'docs/context-index.json',
      'docs/context/business.md',
      'docs/context/decisions.md',
      'docs/context/engineering.md',
      'docs/context/guardrails.md',
      'docs/context/work.md',
      'docs/decisions/0001-adopt-leji.md',
      'docs/engineering/invariants.md',
      'docs/governance/operating-rules.md',
      'docs/work/conventions.md',
      'docs/work/writing-style.md',
      'leji.json',
   ],
   teamImport: [
      '.gitignore',
      '.leji/.gitignore',
      '.leji/work/onboarding-brief.md',
      'AGENTS.md',
      'docs/agents/core.md',
      'docs/boot-profile.md',
      'docs/context-index.json',
      'docs/context/decisions.md',
      'docs/context/engineering.md',
      'docs/context/guardrails.md',
      'docs/context/product.md',
      'docs/context/work.md',
      'docs/decisions/0001-adopt-leji.md',
      'docs/decisions/0002-adopt-existing-agent-context.md',
      'docs/engineering/invariants.md',
      'docs/governance/imported-agents.md',
      'docs/governance/operating-rules.md',
      'docs/product/glossary.md',
      'docs/work/conventions.md',
      'leji.json',
   ],
   soloImport: [
      '.gitignore',
      '.leji/.gitignore',
      '.leji/work/onboarding-brief.md',
      'AGENTS.md',
      'docs/agents/core.md',
      'docs/boot-profile.md',
      'docs/business/glossary.md',
      'docs/business/identity.md',
      'docs/context-index.json',
      'docs/context/business.md',
      'docs/context/decisions.md',
      'docs/context/engineering.md',
      'docs/context/guardrails.md',
      'docs/context/work.md',
      'docs/decisions/0001-adopt-leji.md',
      'docs/decisions/0002-adopt-existing-agent-context.md',
      'docs/engineering/invariants.md',
      'docs/governance/imported-agents.md',
      'docs/governance/operating-rules.md',
      'docs/work/conventions.md',
      'docs/work/writing-style.md',
      'leji.json',
   ],
};
const MODES = ['team', 'solo'] as const;
/** What `init` writes in an empty repository when the answers decline practice and governance. */
const WRITTEN_WITHOUT_WORK_AND_GUARDRAILS = [
   '.gitignore',
   '.leji/.gitignore',
   '.leji/work/onboarding-brief.md',
   'AGENTS.md',
   'docs/agents/core.md',
   'docs/boot-profile.md',
   'docs/context-index.json',
   'docs/context/decisions.md',
   'docs/context/engineering.md',
   'docs/context/product.md',
   'docs/decisions/0001-adopt-leji.md',
   'docs/engineering/invariants.md',
   'docs/product/glossary.md',
   'leji.json',
];
/** A run's files where it maps no governance: no Guardrails page and no starter. */
const withoutGuardrails = (written: string[]): string[] =>
   written.filter((rel) => !rel.endsWith('/guardrails.md') && rel !== 'docs/governance/operating-rules.md');
/** The Guardrails page of a new layer, which a later import leaves as it is. */
const GUARDRAILS_PAGE =
   '# \u{1F6E1}\u{FE0F} Guardrails\n\n' +
   'What an agent may do on its own, what needs a person, and how this layer itself changes.\n\n' +
   'This topic page is assigned to the `governance` category in `leji.json`. Content lives where it sits; ' +
   'the index block below declares what belongs to this topic.\n\n' +
   '```leji-index\n- path: docs/governance/\n```\n';
/** The lines for a `docs/governance/` that stands: selected, or left outside. */
const GOVERNANCE_SELECTED =
   'docs/governance/ already exists and is selected for the governance category; check what it holds.';
const governanceLeft = (standingDir: string): string =>
   `${standingDir} already exists and is left outside the layer; no Guardrails page is written. ` +
   'To include it, list it in an index page and map that page to governance in leji.json.';
/** A team's notes in the folder leji keeps imported entrypoints in. */
const GOVERNANCE_NOTES = { 'docs/governance/notes.md': '# Notes\n' };
const RULES_PAGE = 'docs/governance/operating-rules.md';
const BOOT_PAGE = 'docs/boot-profile.md';
/** A run over `files` and `links`, and its dry run: both end at the page `rel`, with the
 * refusal of its write and nothing changed. */
function refusedAtPage(
   what: string,
   rel: string,
   files: Record<string, string>,
   links: Record<string, string>,
   run: { args: string[]; stdin?: string },
): Scenario[] {
   return [[], ['--dry-run']].map((flags) => ({
      name: `${[...run.args, ...flags].join(' ')} (${what}: refused, and nothing is written)`,
      setup: linkedPages(files, links),
      args: [...run.args, ...flags],
      stdin: run.stdin,
      expectTree: [...Object.keys(files), ...Object.keys(links)],
      expectEntries: entriesOf(files, links),
      expectRun: {
         exit: 2,
         stderr: `leji: refusing to write through a symlink that escapes the target: "${rel}"\n`,
      },
   }));
}
/** The layer the released 1.5.3 wrote with `init --yes`, under the names it had there. */
const RELEASED_LAYERS = path.join(repoRoot, 'fixtures', 'scaffold-1.5.3');
function releasedLayer(dir: string): void {
   fs.cpSync(path.join(RELEASED_LAYERS, 'init'), dir, { recursive: true });
   fs.renameSync(path.join(dir, '.leji-seed'), path.join(dir, '.leji'));
   fs.renameSync(path.join(dir, '.leji', 'gitignore'), path.join(dir, '.leji', '.gitignore'));
}
/** What the released Python and Go CLIs archived of an `AGENTS.md` whose text each of the
 * three trims to something else. */
const RELEASED_ARCHIVE = (
   JSON.parse(fs.readFileSync(path.join(repoRoot, 'fixtures', 'archives-1.5.3', 'recorded.json'), 'utf8')) as {
      archives: { entrypoint: string; python: string; go: string }[];
   }
).archives.find((a) => a.entrypoint === '\u001c# Rules\ufeff\n')!;
/** The layers that one version set up and another wires, with what the released 1.5.3 left of
 * each: `files`, and `crlf` for those that hold other text in a checkout with CRLF. */
interface Wired {
   layer: string;
   adds?: string;
   files: Record<string, string>;
   crlf: Record<string, string>;
}
const ACROSS_VERSIONS = JSON.parse(
   fs.readFileSync(path.join(repoRoot, 'fixtures', 'wired-1.5.3', 'recorded.json'), 'utf8'),
) as {
   entrypoints: Record<string, string>;
   layers: Record<string, { over?: string; without?: string[]; files: Record<string, string> }>;
   wired: Wired[];
};
/** The files of such a layer as a checkout has them, so without leji's private folder. */
function acrossLayer(id: string): Record<string, string> {
   const layer = ACROSS_VERSIONS.layers[id];
   if (!layer) {
      const root = path.join(repoRoot, 'fixtures', id);
      const names = (fs.readdirSync(root, { recursive: true }) as string[]).filter(
         (rel) => !rel.startsWith('.leji-seed') && fs.statSync(path.join(root, rel)).isFile(),
      );
      return Object.fromEntries(names.map((rel) => [rel, fs.readFileSync(path.join(root, rel), 'utf8')]));
   }
   const files = { ...(layer.over ? acrossLayer(layer.over) : {}), ...layer.files };
   for (const rel of layer.without ?? []) delete files[rel];
   return files;
}
/** One of them before its wire step, with the entrypoint a team added, and as 1.5.3 left it. */
function acrossVersions(wired: Wired, eol: 'LF' | 'CRLF'): Record<'before' | 'ends', Record<string, string>> {
   const before = acrossLayer(wired.layer);
   if (wired.adds) before[wired.adds] = ACROSS_VERSIONS.entrypoints[wired.adds];
   if (eol === 'CRLF') for (const rel of Object.keys(before)) before[rel] = before[rel].replaceAll('\n', '\r\n');
   return { before, ends: { ...before, ...wired.files, ...(eol === 'CRLF' ? wired.crlf : {}) } };
}
/** How each ends once it is wired: exit 0, and the files 1.5.3 left, by their text but for
 * the index, which holds the run's dates and is read by the paths it holds for governance. */
function wiredAs153(
   ends: Record<string, string>,
): Pick<Scenario, 'expectTree' | 'expectEntries' | 'expectIndexed' | 'expectRun'> {
   const { 'docs/context-index.json': _dated, ...entries } = ends;
   const governance = Object.keys(ends).filter((rel) => rel.startsWith('docs/governance/'));
   return {
      expectTree: Object.keys(ends),
      expectEntries: entries,
      expectIndexed: { governance },
      expectRun: { exit: 0 },
   };
}
/** The page that release wrote for governance, which wiring still writes for a layer that
 * maps none. */
const RELEASED_GOVERNANCE_PAGE = fs.readFileSync(
   path.join(RELEASED_LAYERS, 'adopt', 'docs', 'context', 'governance.md'),
   'utf8',
);
/** The answers to the questions `init` asks of piped input: a name, a description, the
 * context root and an owner, then these for the four categories and the indexed level. */
function answering(...categoriesThenLevel: string[]): string {
   return (
      ['demo-context', 'A demo layer.', 'docs', 'Demo Owner', 'owner@example.invalid', ...categoriesThenLevel].join(
         '\n',
      ) + '\n'
   );
}
/** The whole onboarding brief of a run in solo mode where nothing stood, under the context
 * root `root`: filled under a root that is no placeholder, which then gives way to it. */
function soloBrief(root: string): string {
   let text = fs.readFileSync(path.join(repoRoot, 'templates', 'onboarding-brief.md'), 'utf8');
   for (const [placeholder, value] of [
      ['<mode>', 'solo'],
      ['<brief>', BRIEF],
      ['<context-dir>', 'context'],
      ['<first-decision>', '0001-adopt-leji.md'],
      ['<boot-profile>', 'boot-profile.md'],
      ['<identity>', '`business/identity.md`'],
      ['<writing-style>', '`work/writing-style.md`'],
      ['<root>/', 'ROOT/'],
      ['<identity-from-repository>', '`ROOT/business/identity.md`'],
      ['<writing-style-from-repository>', '`ROOT/work/writing-style.md`'],
   ]) {
      text = text.replaceAll(placeholder, value);
   }
   return text.replaceAll('ROOT/', () => `${root}/`);
}
/** The archive `adopt` writes of an `AGENTS.md` with this text. */
const agentsArchive = (text: string): string =>
   '---\nsummary: Agent instructions migrated verbatim from AGENTS.md; refine into the right categories.\n---\n\n' +
   '# Imported agent instructions (AGENTS.md)\n\n' +
   '<!-- Migrated by `leji adopt` from AGENTS.md. Split this into domain/system/practice/governance ' +
   'as appropriate; the original file is unchanged. -->\n\n' +
   `\`\`\`\n${text}\n\`\`\`\n`;
/** A layer whose `init` was told no to governance. */
function initWithoutGovernance(dir: string): void {
   nodeRun(['init'], dir, answering('y', 'y', 'y', 'n', 'n'));
}
/** The onboarding brief, and the name a run gives its own where one stands. */
const BRIEF = '.leji/work/onboarding-brief.md';
const NEXT_BRIEF = '.leji/work/onboarding-brief-2.md';
const EARLIER_BRIEF_LINE = `The name ${BRIEF} is taken; this run's brief is ${NEXT_BRIEF}.`;
/** A folder that has the default context root's name in another letter case. */
const NOTES_UNDER_DOCS = { 'Docs/handbook/notes.md': '# Notes\n' };
/** A team's document an entrypoint links to. */
const LINKED_DOCUMENT = '# Our invariants\n\nEvery invoice is immutable.\n';
/** A setup that writes `files`, then makes each of `links` (name to target text), in the
 * place of a file that stands there. With `layer`, `leji init` runs first, so the context
 * layer stands before them. */
function linkedEntrypoint(
   files: Record<string, string>,
   links: Record<string, string>,
   layer = false,
): (dir: string) => void {
   return (dir) => {
      if (layer) nodeRun(['init', '--yes', '--name', 'demo-context'], dir);
      standing(files)(dir);
      for (const [rel, target] of Object.entries(links)) {
         fs.rmSync(path.join(dir, rel), { force: true });
         fs.symlinkSync(target, path.join(dir, rel));
      }
   };
}
/** The repository {@link linkedEntrypoint} makes, the folder of each link made first. */
function linkedPages(files: Record<string, string>, links: Record<string, string>): (dir: string) => void {
   return (dir) => {
      for (const rel of Object.keys(links)) fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      linkedEntrypoint(files, links)(dir);
   };
}
/** Those files and links, as {@link Scenario.expectEntries} spells them. */
function entriesOf(files: Record<string, string>, links: Record<string, string>): Record<string, string> {
   const linked = Object.entries(links).map(([rel, target]) => [rel, `symlink -> ${target}`]);
   return { ...files, ...Object.fromEntries(linked) };
}
/** The line for an entrypoint `adopt --wire-adapters` leaves. */
function leftLinkedLine(rel: string, document: string): string {
   return (
      `${rel} leads through a link to ${document}, so leji does not convert it. ` +
      `To wire it, replace the link so that ${rel} is a file of its own, then run leji adopt --wire-adapters in this repository.`
   );
}
const NOT_REDIRECTING = 'The layer is not yet core-conformant: CLAUDE.md does not redirect to the boot profile.';
const FULL_REDIRECT =
   "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n";
/** A plan's line for each file it creates. */
const planCreates = (...rels: string[]): string[] => rels.map((rel) => `   create      ${rel}`);
/** The default boot-profile name taken, beside a `CLAUDE.md` that is exactly Leji's
 * redirect to `target`, spelled out so a change to the redirect text shows here. */
function vendorRedirectTo(target: string): (dir: string) => void {
   return (dir) => {
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs', 'boot-profile.md'), '# An older boot document\n');
      fs.writeFileSync(
         path.join(dir, 'CLAUDE.md'),
         `Read ./${target} first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n`,
      );
   };
}
/** An adopted repository still carrying its original, unwired vendor entrypoint:
 * the state `adopt --wire-adapters` finishes. `adopt` archives the entrypoint's
 * content under governance/ but never rewrites the file itself, so a second run is
 * the only way to convert it, and until that run existed the command printed a
 * remediation and exited 2, leaving the repository permanently non-conformant. */
function adoptedWithUnwiredEntrypoint(dir: string): void {
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
   nodeRun(['adopt', '--yes'], dir);
}
/** A layer the released 1.5.3 wrote before the entrypoint existed: it archived nothing and
 * mapped no governance category, then `CLAUDE.md` was written. The wiring run archives it,
 * maps the category and lists the entrypoint in leji.json. */
function adoptedBeforeEntrypointExisted(dir: string): void {
   releasedLayer(dir);
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
}
/** A repository adopted with a boot profile that carries the resuming section, then
 * `CLAUDE.md` written as Leji's one-sentence redirect to that boot profile. The wiring
 * run reads the boot profile it does not write and rewrites the redirect to the full
 * one, with nothing to archive. */
function adoptedThenOneSentenceRedirect(dir: string): void {
   nodeRun(['adopt', '--yes'], dir);
   const bootRel: string = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8')).bootProfilePath;
   if (!/^## Resuming from a summary$/m.test(fs.readFileSync(path.join(dir, bootRel), 'utf8'))) {
      throw new Error(`setup: ${bootRel} carries no resuming section`);
   }
   fs.writeFileSync(
      path.join(dir, 'CLAUDE.md'),
      `Read ./${bootRel} first. It is the canonical context entrypoint for this repository.\n`,
   );
}
/** The same repository with the wiring already applied, for the post-wiring
 * `validate` and the idempotent re-run. */
function adoptedAndWired(dir: string): void {
   adoptedWithUnwiredEntrypoint(dir);
   nodeRun(['adopt', '--yes', '--wire-adapters'], dir);
}
/** Wired, then the original entrypoint content put back, so the next wiring run
 * regenerates a migration doc byte-identical to the archive already on disk. The
 * archive is skipped rather than bumped to `imported-claude-2.md`; nothing but the
 * entrypoint is written. */
function adoptedWiredThenEntrypointRestored(dir: string): void {
   adoptedAndWired(dir);
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
}
/** The same, from an entrypoint of two lines, then both the entrypoint and its archive
 * with CRLF on every line. The regenerated migration doc carries the entrypoint's
 * inner CRLF while its own lines are LF, so the archive is compared on both sides with
 * each CRLF read as LF, and it is skipped. */
function adoptedWiredThenEntrypointRestoredWithCrlf(dir: string): void {
   const entrypoint = 'Always run tests.\nNever deploy on Fridays.\n';
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), entrypoint);
   nodeRun(['adopt', '--yes'], dir);
   nodeRun(['adopt', '--yes', '--wire-adapters'], dir);
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), entrypoint);
   withCrlf(dir, 'CLAUDE.md');
   withCrlf(dir, 'docs/governance/imported-claude.md');
}
/** A layer that claims indexed but has no changelog yet (the upgrade case): core
 * init, then bump claimedLevel to indexed. `leji index` must seed the changelog. */
function indexedNoChangelog(dir: string): void {
   nodeRun(['init', '--yes', '--name', 'demo-context'], dir);
   const mp = path.join(dir, 'leji.json');
   fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace('"claimedLevel": "core"', '"claimedLevel": "indexed"'));
}
/** A seeded layer whose domain index file carries the three rejected path shapes
 * (backslash, leading slash, `..` segment) plus a duplicated entry. The backslash
 * case is the one that catches a port quoting the path rather than interpolating
 * it raw: Go's %q escaped it to `docs\\bad.md` where Node and Python printed
 * `docs\bad.md`, so every one of these messages must compare byte for byte. */
function seedLayerBadIndexPaths(dir: string): void {
   seedLayer(dir);
   const folder = seededFolder(dir, 'domain');
   fs.writeFileSync(
      path.join(dir, seededPage(dir, 'domain')),
      `# Domain\n\n\`\`\`leji-index\n- path: docs\\bad.md\n- path: /abs/bad.md\n- path: ../up/bad.md\n- path: ${folder}\n- path: ${folder}\n\`\`\`\n`,
   );
}
/**
 * A seeded layer whose domain index file opens with a UTF-8 byte order mark directly
 * before the fence, and carries an entry whose trailing comment is preceded by U+00A0
 * rather than by a space. The `leji-index` grammar removes the mark, so the fence opens
 * the block, and its white space is the ASCII space and tab alone, so the U+00A0 opens no
 * comment: it and the text after it belong to the entry's path. Written as escapes, never
 * as literals, so the fixture is legible in a diff.
 */
function seedLayerNonAsciiIndexWhitespace(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(
      path.join(dir, seededPage(dir, 'domain')),
      `\ufeff\`\`\`leji-index\n- path: ${seededFolder(dir, 'domain')}\u00a0# a note\n\`\`\`\n\n# Domain\n`,
   );
}
/**
 * A seeded context layer with one document per character, each holding an HTML block whose
 * next line is that character alone. The block ends there when the line is blank, and
 * the inline tag on the line after is then a finding of its own. The render lint takes
 * a line as blank when the reference's `trim` leaves nothing of it, and the three CLIs
 * must read each character by that rule alike; the last two are blank in the three.
 * Each character is built from its code point, so the fixture is
 * legible in a diff.
 */
function seedLayerBlankLineCharacters(dir: string): void {
   seedLayer(dir);
   for (const cp of [0x85, 0xfeff, 0x1c, 0x1d, 0x1e, 0x1f, 0xa0, 0x2028]) {
      fs.writeFileSync(
         path.join(dir, seededFolder(dir, 'domain'), `blank-line-u${cp.toString(16).padStart(4, '0')}.md`),
         `# Blank line\n\n<div>\ninside\n${String.fromCodePoint(cp)}\nafter <span>x</span>.\n`,
      );
   }
}
/**
 * A seeded context layer whose one document holds a raw-text tag spelled with U+017F in
 * place of `s`, once opening a line and once closing a block a plain `<script>` opens.
 * Case-insensitive matching by Unicode rules would take that letter for `s`; the three
 * CLIs match a raw-text tag name in ASCII letters only, so all three must read both
 * lines as text. Written as an escape, so the fixture is legible
 * in a diff.
 */
function seedLayerNonAsciiRawTextTag(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(
      path.join(dir, seededFolder(dir, 'domain'), 'raw-text-tag-name.md'),
      '# Raw text\n\n<\u017fcript>\ninside [^a]\n\n<script>\ninside [^b]\n</\u017fcript>\nafter [^c]\n',
   );
}

/**
 * A seeded context layer whose domain index names a directory whose name holds `ch`,
 * with one document in it. The `leji-index` grammar splits lines on LF alone, so a
 * carriage return that no line feed follows, U+2028 and U+2029 are part of the path
 * they stand in, and the three CLIs must read each as part of the path. The
 * directory is made here, at run time: a committed name holding a carriage return
 * cannot be checked out on every platform. Written as escapes at the call sites, so
 * the scenario is legible in a diff.
 */
function seedLayerIndexEntryHolding(ch: string): (dir: string) => void {
   return (dir) => {
      seedLayer(dir);
      const rel = `${seededFolder(dir, 'domain')}k${ch}x`;
      fs.mkdirSync(path.join(dir, rel), { recursive: true });
      fs.writeFileSync(path.join(dir, rel, 'note.md'), '---\nsummary: A note.\n---\n\n# Note\n\nA note.\n');
      fs.writeFileSync(
         path.join(dir, seededPage(dir, 'domain')),
         `# Domain\n\n\`\`\`leji-index\n- path: ${rel}/\n\`\`\`\n`,
      );
   };
}

/**
 * A seeded layer with two decision records whose supersession pointers carry
 * non-ASCII ids. `supersedes` and `supersededBy` are plain strings in the schema
 * (no pattern), so both records validate cleanly and the only thing under test is
 * the formatter: the id reaches the supersession diagnostics as authored text, and
 * Go's `%q` escaped it to a `\u` sequence where Node and Python interpolate the
 * rune raw. This is the measured reachable case behind the wider `%q` sweep, and
 * the same trap the index-entry path fell into.
 *
 * A duplicate non-ASCII `id` would exercise `id-duplicate` too, but `id` carries
 * the lowercase-hyphen pattern, so such a fixture also emits a schema-pattern
 * finding whose wording the three validators do not agree on (reported separately).
 * Pointing at the unpatterned fields isolates this defect from that one.
 */
function seedLayerNonAsciiSupersessionIds(dir: string): void {
   seedLayer(dir);
   const record = (file: string, id: string, fields: string): void =>
      fs.writeFileSync(
         path.join(dir, 'docs', 'decisions', file),
         `---\nid: ${id}\ntitle: ${id}\ndate: 2026-06-20\n${fields}---\n\n# ${id}\n\n## Context\nc\n\n## Decision\nd\n\n## Consequences\ne\n`,
      );
   // `supersedes` naming a record that does not exist, and `supersededBy` likewise:
   // two different converted formatters, one non-ASCII id each.
   record('alpha.md', 'alpha', 'status: accepted\nsupersedes: caf\u00e9-r\u00e9sum\u00e9\n');
   record('beta.md', 'beta', 'status: superseded\nsupersededBy: na\u00efve-\u00fcn\u00efcode\n');
}

/**
 * Layers that violate one schema constraint each, so every normalized violation
 * kind is compared byte for byte.
 *
 * The three validators (ajv, santhosh-tekuri, python-jsonschema) word and order the
 * same violation differently, and until these existed the harness's byte-identical
 * claim held only because no fixture violated a `pattern`, an `additionalProperties`
 * or anything else that reaches `schemaErrors`. A guarantee true by omission of the
 * failing cases is not a guarantee.
 */
function seedLayerWithManifest(dir: string, patch: (m: Record<string, unknown>) => void): void {
   seedLayer(dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   patch(m);
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
}

/** Write an artifact verbatim over a seeded layer, for the non-manifest schemas. */
function seedLayerWithArtifact(dir: string, rel: string, body: string): void {
   seedLayer(dir);
   const abs = path.join(dir, ...rel.split('/'));
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, body);
}

// The two example layers each declare one review horizon, 2999-01-01. freshness and
// conformance read today's date and take no fixed one, so their output on these layers is
// the same for any current date to late 2998; every scenario that routes on them fixes --as-of.
const exampleDir = path.join(repoRoot, 'examples', 'monorepo');
function copyExample(dir: string): void {
   // Skip the gitignored `.leji` viewer dir (build output): copying a local one
   // pollutes the sandbox and collides with scenarios that plant their own (EEXIST).
   fs.cpSync(exampleDir, dir, {
      recursive: true,
      filter: (src) => path.basename(src) !== '.leji',
   });
}
const federatedHostDir = path.join(repoRoot, 'examples', 'multi-repo', 'core-context');
/** Federated host example (distribution.md Pattern 3): a layer that mounts a
 * sibling. Exercises the index `mounts` array and federated conformance, so
 * mount-handling drift fails parity. */
function copyFederatedHost(dir: string): void {
   fs.cpSync(federatedHostDir, dir, {
      recursive: true,
      filter: (src) => path.basename(src) !== '.leji',
   });
}

/** A federated host whose mount declares a locator no resolver can normalize. It
 * used to surface as `mount-unavailable`, a warning that reads as "not hydrated
 * here", and to pass conformance's `sibling-mounts` item outright. */
function unnormalizableMountSource(dir: string): void {
   copyFederatedHost(dir);
   patchMountField(dir, 'source', 'file:///srv/product-context');
}

/** A federated host whose mount declares a tracking ref the schema's permissive
 * pattern accepts and `validTrackingRef` refuses. Nothing reported it. */
function resolverIllegalTrackingRef(dir: string): void {
   copyFederatedHost(dir);
   patchMountField(dir, 'trackingRef', 'refs/heads/main@{1}');
}

/** Rewrite one field on the host's single declared mount, in the raw manifest text
 * order the file already has. */
function patchMountField(dir: string, key: string, value: string): void {
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.federation.mounts[0][key] = value;
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
}

/** A federated host with a committed sibling repo inside the run dir and a
 * machine-local hint pointing at it. Commit timestamps are pinned so the sibling's
 * commit id (and with it every pin, cache key, and sidecar field) is identical
 * across the three captures. The index is regenerated (by the reference CLI, so
 * setup is uniform) after the re-pin. */
function mountedFederatedHost(dir: string): void {
   copyFederatedHost(dir);
   const sib = path.join(dir, 'sibling');
   fs.cpSync(path.join(repoRoot, 'examples', 'multi-repo', 'product-context'), sib, { recursive: true });
   git(sib, 'init', '-q', '-b', 'main');
   git(sib, 'add', '-A');
   git(sib, '-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
   const pin = git(sib, 'rev-parse', 'HEAD');
   repin(dir, PLACEHOLDER_PIN, pin);
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.writeFileSync(
      path.join(dir, '.leji', 'mounts.local.json'),
      JSON.stringify({ mounts: { 'acme-product-context': { repo: 'sibling' } } }) + '\n',
   );
   execFileSync(process.execPath, [nodeCli, 'index', '--root', dir], { env: realEnv, stdio: 'ignore' });
}
const PLACEHOLDER_PIN = '7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1';
const ACME_SOURCE = 'https://github.com/acme/product-context';
/** Pinned identity and dates, so every commit id (and with it every pin, cache
 * key, ref name, and sidecar field) is identical across the three captures. */
const parityGitEnv: NodeJS.ProcessEnv = {
   ...realEnv,
   GIT_DIR: undefined,
   GIT_AUTHOR_DATE: '2026-07-01T00:00:00 +0000',
   GIT_COMMITTER_DATE: '2026-07-01T00:00:00 +0000',
};
function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', args, { cwd, env: parityGitEnv, encoding: 'utf8' }).trim();
}
function commitIn(repo: string, file: string): string {
   fs.writeFileSync(path.join(repo, file), `# ${file}\n`);
   git(repo, 'add', '-A');
   git(repo, '-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', file);
   return git(repo, 'rev-parse', 'HEAD');
}
/** Raw-text splice of the declared pin, the way the seed swap does it. */
function repin(dir: string, from: string, to: string): void {
   const mp = path.join(dir, 'leji.json');
   fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace(from, to));
}
function sha256hex(s: string): string {
   return crypto.createHash('sha256').update(s).digest('hex');
}
/** Build the managed store exactly as `mounts hydrate --fetch` leaves it: the pin
 * retained by refs/leji-pin/v1/ and the witness published under
 * refs/leji-witness/v1/. Built with plain git so no scenario needs the network,
 * and FETCH_HEAD (which records a per-capture path) is dropped. */
function managedStore(dir: string, pin: string, pinSourceRef: string, witnessRef = 'refs/heads/main'): void {
   const sib = path.join(dir, 'sibling');
   const srcKey = sha256hex(ACME_SOURCE);
   const store = path.join(dir, '.leji', 'mounts', 'store', srcKey);
   fs.mkdirSync(store, { recursive: true });
   git(dir, 'init', '--bare', '-q', store);
   git(store, 'fetch', sib, `+${pinSourceRef}:refs/leji-parity/pin-objects`);
   git(store, 'update-ref', `refs/leji-pin/v1/${srcKey}/${pin}`, pin);
   git(store, 'update-ref', '-d', 'refs/leji-parity/pin-objects');
   refreshManagedWitness(dir, witnessRef);
}
/** Republish the managed witness from the sibling's current ref, forced, as a
 * second `--fetch` would. */
function refreshManagedWitness(dir: string, witnessRef = 'refs/heads/main'): void {
   const srcKey = sha256hex(ACME_SOURCE);
   const store = path.join(dir, '.leji', 'mounts', 'store', srcKey);
   git(
      store,
      'fetch',
      path.join(dir, 'sibling'),
      `+${witnessRef}:refs/leji-witness/v1/${srcKey}/${sha256hex(witnessRef)}`,
   );
   fs.rmSync(path.join(store, 'FETCH_HEAD'), { force: true });
}
/** The mounted host, hydrated by the reference CLI so all three SDKs read one cache. */
function hydratedFederatedHost(dir: string): void {
   mountedFederatedHost(dir);
   execFileSync(process.execPath, [nodeCli, 'mounts', 'hydrate', '--root', dir], { env: realEnv, stdio: 'ignore' });
}
/** The mounted host with the managed store holding pin and witness at the same
 * commit: the resolver's own witness wins over the hint (managed provenance). */
function managedUpToDate(dir: string): void {
   mountedFederatedHost(dir);
   managedStore(dir, git(path.join(dir, 'sibling'), 'rev-parse', 'HEAD'), 'refs/heads/main');
}
/** The witness moved past the pin: behind by one. */
function managedBehind(dir: string): void {
   mountedFederatedHost(dir);
   const sib = path.join(dir, 'sibling');
   const pin = git(sib, 'rev-parse', 'HEAD');
   commitIn(sib, 'later.md');
   managedStore(dir, pin, 'refs/heads/main');
}
/** The pin sits past the witness on another ref: ahead by one. */
function managedAhead(dir: string): void {
   mountedFederatedHost(dir);
   const sib = path.join(dir, 'sibling');
   const seed = git(sib, 'rev-parse', 'HEAD');
   const pin = commitIn(sib, 'next.md');
   git(sib, 'branch', 'next');
   git(sib, 'reset', '-q', '--hard', seed);
   repin(dir, seed, pin);
   managedStore(dir, pin, 'refs/heads/next');
}
/** Pin and witness share an ancestor but neither reaches the other: diverged. */
function managedDiverged(dir: string): void {
   mountedFederatedHost(dir);
   const sib = path.join(dir, 'sibling');
   const seed = git(sib, 'rev-parse', 'HEAD');
   git(sib, 'checkout', '-q', '-b', 'side');
   const pin = commitIn(sib, 'side.md');
   git(sib, 'checkout', '-q', 'main');
   commitIn(sib, 'main.md');
   repin(dir, seed, pin);
   managedStore(dir, pin, 'refs/heads/side');
}
/** Pin and witness share no commit at all: unrelated, distinct from diverged. */
function managedUnrelated(dir: string): void {
   mountedFederatedHost(dir);
   const sib = path.join(dir, 'sibling');
   const seed = git(sib, 'rev-parse', 'HEAD');
   git(sib, 'checkout', '-q', '--orphan', 'other');
   const pin = commitIn(sib, 'orphan.md');
   git(sib, 'checkout', '-q', 'main');
   repin(dir, seed, pin);
   managedStore(dir, pin, 'refs/heads/other');
}
/** main is rewritten non-fast-forward after the witness was published; the forced
 * refspec must make the witness follow it. */
function managedForcePushed(dir: string): void {
   mountedFederatedHost(dir);
   const sib = path.join(dir, 'sibling');
   const pin = git(sib, 'rev-parse', 'HEAD');
   commitIn(sib, 'b.md');
   managedStore(dir, pin, 'refs/heads/main');
   git(sib, 'reset', '-q', '--hard', pin);
   commitIn(sib, 'c.md');
   refreshManagedWitness(dir);
}
/** A shallow store answers the counts it can and never claims complete ancestry. */
function managedShallow(dir: string): void {
   mountedFederatedHost(dir);
   const sib = path.join(dir, 'sibling');
   commitIn(sib, 'depth.md');
   const pin = git(sib, 'rev-parse', 'HEAD');
   repin(dir, git(sib, 'rev-parse', 'HEAD~1'), pin);
   const srcKey = sha256hex(ACME_SOURCE);
   const store = path.join(dir, '.leji', 'mounts', 'store', srcKey);
   fs.mkdirSync(store, { recursive: true });
   git(dir, 'init', '--bare', '-q', store);
   git(
      store,
      'fetch',
      '--depth',
      '1',
      `file://${sib}`,
      `+refs/heads/main:refs/leji-witness/v1/${srcKey}/${sha256hex('refs/heads/main')}`,
   );
   git(store, 'update-ref', `refs/leji-pin/v1/${srcKey}/${pin}`, pin);
   fs.rmSync(path.join(store, 'FETCH_HEAD'), { force: true });
}
/** No hint, no store, no submodule: the pin is unavailable and no count is
 * computed (the counts are absent keys, never nulls). */
function unresolvedMount(dir: string): void {
   copyFederatedHost(dir);
}
/** The same host with no declared witness ref at all. */
function witnesslessMount(dir: string): void {
   copyFederatedHost(dir);
   const mp = path.join(dir, 'leji.json');
   fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace(/\s*"trackingRef": "refs\/heads\/main",\n/, '\n'));
}
/** Two host submodules whose `.gitmodules` URLs both normalize to the mount's
 * source, so no single matching repository exists to consult. */
function twoMatchingSubmodules(dir: string): void {
   let modules = '';
   for (const name of ['one', 'two']) {
      const repo = path.join(dir, 'vendor', name);
      fs.mkdirSync(repo, { recursive: true });
      git(dir, 'init', '-q', '-b', 'main', repo);
      modules += `[submodule "${name}"]\n\tpath = vendor/${name}\n\turl = ${ACME_SOURCE}\n`;
   }
   fs.writeFileSync(path.join(dir, '.gitmodules'), modules);
}
/** Two submodules claim the same source: ambiguity is its own answer, never a
 * report that the pin is unavailable in repositories nothing consulted. */
function ambiguousSubmodules(dir: string): void {
   copyFederatedHost(dir);
   twoMatchingSubmodules(dir);
}
/** The same ambiguity WITH a candidate that resolves the pin: the hint holds it,
 * but the sibling's branch was renamed off the declared witness ref, so no source
 * resolves the witness and the ambiguity branch is the only answer left. The
 * scenario above cannot reach that branch (nothing resolves the pin there either),
 * which is exactly the shape a real divergence hid in. */
function ambiguousWithResolvingCandidate(dir: string): void {
   mountedFederatedHost(dir);
   git(path.join(dir, 'sibling'), 'branch', '-m', 'main', 'renamed');
   twoMatchingSubmodules(dir);
}
/** A hydrated host whose published projection lost its completion marker. The
 * directory exists and the cache entry does not, so federation enforcement must
 * read it as not hydrated: the second of the two fixed divergences. */
function hydratedWithoutMarker(dir: string): void {
   hydratedFederatedHost(dir);
   const cache = path.join(dir, '.leji', 'mounts', 'cache');
   for (const key of fs.readdirSync(cache)) {
      fs.rmSync(path.join(cache, key, 'projection', 'complete'), { force: true });
   }
}
/** The example layer with a duplicate mount name beside a clean one, so `validate`
 * emits mount-duplicate + the availability warning identically across SDKs (the
 * severity split must not be TS-only). */
function duplicateMounts(dir: string): void {
   copyExample(dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   const owner = { name: 'Jo' };
   const pin = 'a'.repeat(40);
   m.federation = {
      mounts: [
         { name: 'twin', source: 'https://github.com/acme/twin', pin, owner },
         { name: 'twin', source: 'https://github.com/acme/twin-2', pin, owner },
         { name: 'solo', source: 'https://github.com/acme/solo', pin, owner },
      ],
   };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
}

// --- text-identity fixtures: one byte order, raw UTF-8, scalar strings only ----
//
// U+E000 is one UTF-16 code unit and U+10000 is a surrogate pair, so JavaScript's
// default string order puts the astral name FIRST and UTF-8 byte order puts it
// SECOND. Go compares bytes and Python compares code points (the same order), so
// the byte order is the contract every SDK must produce.
const ASTRAL_MOUNT = 'mount-\u{10000}';
const PRIVATE_USE_MOUNT = 'mount-\u{E000}';
// U+2028 and U+2029 are ordinary characters in JSON: canonical output carries
// their raw UTF-8 bytes, never the \u2028 / \u2029 escapes some encoders emit.
const SEPARATOR_MOUNT = 'mount-\u2028\u2029';
/** Redeclare the federated host's mounts under `names`, all at the same sibling
 * revision, re-pointing the machine-local hint (when present) at each name and
 * regenerating the index with the reference CLI so setup stays uniform. */
function renameMounts(dir: string, names: string[]): void {
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   const declared = m.federation.mounts[0];
   m.federation.mounts = names.map((name: string) => ({ ...declared, name }));
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   const hint = path.join(dir, '.leji', 'mounts.local.json');
   if (fs.existsSync(hint)) {
      fs.writeFileSync(
         hint,
         JSON.stringify({ mounts: Object.fromEntries(names.map((n) => [n, { repo: 'sibling' }])) }) + '\n',
      );
   }
   execFileSync(process.execPath, [nodeCli, 'index', '--root', dir], { env: realEnv, stdio: 'ignore' });
}
/** Two mount names declared in the order JavaScript would sort them, so any
 * surface still using the default comparator emits them the wrong way round. */
function byteOrderMounts(dir: string): void {
   copyFederatedHost(dir);
   renameMounts(dir, [ASTRAL_MOUNT, PRIVATE_USE_MOUNT]);
}
/** The same pair, hint-resolvable, so the resolver state file's keys are written. */
function byteOrderMountsHydrated(dir: string): void {
   mountedFederatedHost(dir);
   renameMounts(dir, [ASTRAL_MOUNT, PRIVATE_USE_MOUNT]);
}
/** A mount name carrying U+2028 and U+2029. */
function separatorMount(dir: string): void {
   copyFederatedHost(dir);
   renameMounts(dir, [SEPARATOR_MOUNT]);
}
/** A manifest string that is not a well-formed Unicode scalar sequence: a JSON
 * parser accepts the escaped lone surrogate, and strict UTF-8 encoding of one
 * raises in some runtimes and substitutes U+FFFD in others. It is refused at the
 * validation boundary, so it never reaches hashing, sorting, or output. */
function loneSurrogateManifest(dir: string): void {
   copyFederatedHost(dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.federation.mounts[0].name = 'mount-\ud800';
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
}
/** A manifest that names `categories` twice, the last member mapping domain alone. It is
 * written as text, because a parsed object cannot hold one name twice; every CLI reads
 * the last member, which is not enough to claim any conformance level. */
function repeatedCategoriesManifest(dir: string): void {
   seedLayer(dir);
   const mp = path.join(dir, 'leji.json');
   const before = fs.readFileSync(mp, 'utf8');
   const after = before.replace(
      '  "owners"',
      `  "categories": {\n    "domain": {\n      "indexes": [\n        "${seededPage(dir, 'domain')}"\n      ]\n    }\n  },\n  "owners"`,
   );
   if (after === before) throw new Error('repeatedCategoriesManifest: the seeded manifest has no owners member');
   fs.writeFileSync(mp, after);
}
/** The same defect in a mount's declared `topics`, which routing compares against
 * the task's. Driven through file content, never argv: invalid UTF-8 in a command
 * line is not carried identically by the three runtimes (a known, logged
 * divergence), so the caller side of the same rule stays in the unit suites. */
function loneSurrogateTopic(dir: string): void {
   copyFederatedHost(dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.federation.mounts[0].topics = ['billing', 'topic-\ud800'];
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
}

// --- mount surfacing: the boot profile's leji-mounts block --------------------
//
// A host that declares `federation.mounts` surfaces each sibling in its boot
// profile (boot-profile.md requirement 9). `validate` reports every condition and
// `conformance` reports the first of them as `mount-discovery`'s detail, so each
// fixture pins BOTH the finding set and the deterministic order it arrives in.

/** A whole `- mount:` record and its indented fields. */
const MOUNT_RECORD = /- mount: .*\n(?: {2}.*\n)*/;
/** The federated host with its boot profile rewritten by `edit`. */
function bootProfileEdit(edit: (text: string) => string): (dir: string) => void {
   return (dir) => {
      copyFederatedHost(dir);
      const p = path.join(dir, 'docs', 'boot-profile.md');
      fs.writeFileSync(p, edit(fs.readFileSync(p, 'utf8')));
   };
}
/** The block stays, the mount it declares loses its entry (mount-surfacing-missing). */
const surfacingMissingEntry = bootProfileEdit((t) => t.replace(MOUNT_RECORD, ''));
/** The entry names a sibling the manifest does not declare, so the declared one is
 * also unsurfaced: unknown and missing, in that order. */
const surfacingUnknownEntry = bootProfileEdit((t) =>
   t.replace('- mount: acme-product-context', '- mount: acme-other-context'),
);
/** The entry's owner is not the declared `owner.name` (mount-surfacing-owner). */
const surfacingOwnerMismatch = bootProfileEdit((t) => t.replace('  owner: Product team', '  owner: Someone Else'));
/** The info string is the tag alone, so a fence carrying two more tokens is a
 * targeted syntax error naming the whole remainder, never an ignored fence. */
const surfacingFenceTokens = bootProfileEdit((t) => t.replace('```leji-mounts', '```leji-mounts extra tokens'));
/** A declared mount name with trailing padding: no block value could carry it, so
 * the finding points at the manifest (mount-name-line) beside the surfacing ones. */
function surfacingPaddedName(dir: string): void {
   copyFederatedHost(dir);
   renameMounts(dir, ['acme-product-context ']);
}
/** Findings that carry control characters from the layer: a governed document whose
 * double-quoted key, U+001B written as its author would (a backslash and `e`), is given
 * twice, and a mount name holding U+001B, a tab, a line feed, U+007F and U+009B, one of
 * each kind text output writes. Text output prints each as an escape, the same bytes in
 * every SDK; `--json` keeps the exact string. No file name holds one. */
function controlCharactersInFindings(dir: string): void {
   copyFederatedHost(dir);
   fs.writeFileSync(
      path.join(dir, 'docs', 'domain', 'duplicate-key.md'),
      '---\n"k\\e[2J": 1\n"k\\e[2J": 2\n---\n\n# Duplicate key\n',
   );
   renameMounts(dir, ['acme\u001b[2J\tname\nline\u007f\u009bcontext']);
}
/** Lines outside the findings that carry control characters from the context layer: the
 * mount row, for a mount name holding one of each kind text output writes, and the
 * checklist, the explanation and the dangling line, for an index entry holding U+001B that
 * names no file. The index file is written whole, so a checkout that changed its line
 * endings cannot turn the edit into a no-op, and after `renameMounts`, whose `leji index`
 * would fail on the entry. Text output prints each as an escape, the same bytes in every
 * SDK; `--json` keeps the exact string. No file name holds one. */
function controlCharactersOnRepositoryLines(dir: string): void {
   copyFederatedHost(dir);
   renameMounts(dir, ['acme\u001b[2J\tname\nline\u007f\u009bcontext']);
   fs.writeFileSync(
      path.join(dir, 'docs', 'context', 'domain.md'),
      '# Domain context\n\n```leji-index\n- path: docs/domain/\n- path: docs/domain/mis\u001b[31msing.md\n```\n',
   );
}
/** The block is there and the manifest declares no mounts at all: surfacing what
 * the layer does not mount is its own error, and conformance reads not-applicable. */
function surfacingBlockWithoutMounts(dir: string): void {
   copyFederatedHost(dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   delete m.federation;
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   execFileSync(process.execPath, [nodeCli, 'index', '--root', dir], { env: realEnv, stdio: 'ignore' });
}

// --- projection closure: siblings whose closure reaches outside rootPath -------

/** A federated host whose sibling is written here rather than copied, so the
 * sibling's manifest can be shaped per scenario. Committed at the pinned identity
 * and dates, so the commit id (and every cache key, ref and sidecar field derived
 * from it) is identical across the three captures; the hint and the regenerated
 * host index follow `mountedFederatedHost`. */
function siblingHost(files: Record<string, string>): (dir: string) => void {
   return (dir) => {
      copyFederatedHost(dir);
      const sib = path.join(dir, 'sibling');
      for (const [rel, body] of Object.entries(files)) {
         const abs = path.join(sib, ...rel.split('/'));
         fs.mkdirSync(path.dirname(abs), { recursive: true });
         fs.writeFileSync(abs, body);
      }
      git(sib, 'init', '-q', '-b', 'main');
      git(sib, 'add', '-A');
      git(sib, '-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
      repin(dir, PLACEHOLDER_PIN, git(sib, 'rev-parse', 'HEAD'));
      fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
      fs.writeFileSync(
         path.join(dir, '.leji', 'mounts.local.json'),
         JSON.stringify({ mounts: { 'acme-product-context': { repo: 'sibling' } } }) + '\n',
      );
      execFileSync(process.execPath, [nodeCli, 'index', '--root', dir], { env: realEnv, stdio: 'ignore' });
   };
}
/** A sibling whose closure is nowhere near its `rootPath`: the boot profile, the
 * category index and the machine index live in `meta/`, the bound profile in
 * `profiles/`, and one governed path the pinned index names sits in `outside/`.
 * `noise/` is in the repository and in no selection, so a projection that carries
 * it is projecting the repository rather than the layer. */
function closureSibling(manifest: Record<string, unknown>): Record<string, string> {
   return {
      'leji.json': JSON.stringify(manifest, null, 2) + '\n',
      'meta/boot-profile.md': '# Sibling boot profile\n',
      'meta/domain.md': '# Domain\n\n```leji-index\n- path: docs/domain/glossary.md\n```\n',
      'meta/context-index.json':
         JSON.stringify(
            {
               schemaVersion: '1.0',
               generatedAt: '2026-01-01T00:00:00Z',
               rootPath: 'docs/',
               entries: [
                  { id: 'glossary', path: 'docs/domain/glossary.md', title: 'Glossary', category: 'domain' },
                  {
                     id: 'extra',
                     path: 'outside/extra.md',
                     title: 'Governed, and outside rootPath',
                     category: 'domain',
                  },
               ],
            },
            null,
            2,
         ) + '\n',
      'profiles/core.md': '---\nid: core\nname: Core\nrole: core\n---\n\n# Core\n',
      'docs/domain/glossary.md': '# Glossary\n',
      'outside/extra.md': '# Governed, and outside rootPath\n',
      'noise/unselected.md': '# In the repository, in no selection\n',
   };
}
/** The closure sibling's manifest, with `overrides` spliced in per scenario. */
function closureManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
   return {
      leji: '1.0',
      name: 'acme-product-context',
      description: 'Sibling whose projection closure reaches outside its rootPath.',
      rootPath: 'docs/',
      bootProfilePath: 'meta/boot-profile.md',
      categories: { domain: { indexes: ['meta/domain.md'] } },
      machine: { indexPath: 'meta/context-index.json', agentProfilesPath: 'profiles/' },
      agents: { core: 'profiles/core.md' },
      owners: { primary: { name: 'Rin Mehta' } },
      ...overrides,
   };
}

/** A sibling for the projected-link scenarios: `closureManifest`'s closure without a
 * pinned index, two pages under `docs/`, any extra `files`, and then `links` (path to raw
 * target) staged straight into the index and committed on top. No link has to exist in a
 * working tree, so names that differ only in letter case run the same on a filesystem
 * that folds case. The re-pin and the host index follow `siblingHost`. */
function linkSibling(
   links: Record<string, string>,
   overrides: Record<string, unknown> = {},
   files: Record<string, string> = {},
): (dir: string) => void {
   return (dir) => {
      siblingHost({
         'leji.json': JSON.stringify(closureManifest(overrides), null, 2) + '\n',
         'meta/boot-profile.md': '# Sibling boot profile\n',
         'meta/domain.md': '# Domain\n',
         'profiles/core.md': '---\nid: core\nname: Core\nrole: core\n---\n\n# Core\n',
         'docs/file.md': '# File\n',
         'docs/sub/page.md': '# Page\n',
         ...files,
      })(dir);
      if (Object.keys(links).length === 0) return;
      const sib = path.join(dir, 'sibling');
      const seeded = git(sib, 'rev-parse', 'HEAD');
      for (const [rel, target] of Object.entries(links)) {
         const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: sib,
            env: parityGitEnv,
            input: target,
            encoding: 'utf8',
         }).trim();
         git(sib, 'update-index', '--add', '--cacheinfo', `120000,${oid},${rel}`);
      }
      git(sib, '-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'links');
      repin(dir, seeded, git(sib, 'rev-parse', 'HEAD'));
      execFileSync(process.execPath, [nodeCli, 'index', '--root', dir], { env: realEnv, stdio: 'ignore' });
   };
}

/** A git repo with the layer committed, for the real-env git-backed scenarios. */
function gitLayer(dir: string): void {
   copyExample(dir);
   const git = (...a: string[]): void => {
      execFileSync('git', a, { cwd: dir, env: { ...realEnv, GIT_DIR: undefined }, stdio: 'ignore' });
   };
   git('init', '-q');
   git('add', '-A');
   git('-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
}
/** A git repo with an uncommitted (untracked) file, for the init/adopt dirty-guard. */
function dirtyGitRepo(dir: string): void {
   execFileSync('git', ['init', '-q'], { cwd: dir, env: { ...realEnv, GIT_DIR: undefined }, stdio: 'ignore' });
   fs.writeFileSync(path.join(dir, 'NOTES.md'), 'work in progress\n');
}
/** A clean git repo with a file under docs/.leji/ already tracked, for the
 * onboarding-workspace privacy preflight (init must refuse identically). */
function trackedLejiRepo(dir: string): void {
   const git = (...a: string[]): void => {
      execFileSync('git', a, { cwd: dir, env: { ...realEnv, GIT_DIR: undefined }, stdio: 'ignore' });
   };
   git('init', '-q');
   fs.mkdirSync(path.join(dir, 'docs', '.leji'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', '.leji', 'stale.md'), 'tracked artifact\n');
   git('add', '-A');
   git('-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
}

// --- self-projection: what `leji status` reports about this layer at HEAD ------
//
// These commit through the pinned-date helper rather than `gitLayer`'s plain one,
// because `status` prints HEAD's commit id: an unpinned committer date would give
// each capture a different sha and the scenario would fail on its own scaffolding.

/** Commit everything in `dir` at the pinned identity and dates. */
function commitLayer(dir: string): void {
   git(dir, 'init', '-q', '-b', 'main');
   git(dir, 'add', '-A');
   git(dir, '-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
}
/** The example layer committed whole: the closure enumerates completely at HEAD. */
function committedLayer(dir: string): void {
   copyExample(dir);
   commitLayer(dir);
}
/** An unborn repository: HEAD resolves to no commit, so there is nothing to judge
 * and no SDK may guess at a projection. */
function unbornLayer(dir: string): void {
   copyExample(dir);
   git(dir, 'init', '-q', '-b', 'main');
}
/** The bound agent profile exists on disk but was never committed: `validate` reads
 * the working tree and is clean, while the projection reads HEAD's object store and
 * is not. The pair is the point: one command's silence is not the other's. */
function untrackedBoundProfile(dir: string): void {
   copyExample(dir);
   const profile = path.join(dir, 'docs', 'agents', 'thought-partner.md');
   const body = fs.readFileSync(profile, 'utf8');
   fs.rmSync(profile);
   commitLayer(dir);
   fs.writeFileSync(profile, body);
}

// --- agent-profile inheritance (single level, resolved against the roster) -----

/** The example layer's inheriting profile re-pointed at `target`. */
function inheritsTarget(target: string): (dir: string) => void {
   return (dir) => {
      copyExample(dir);
      const profile = path.join(dir, 'docs', 'agents', 'thought-partner.md');
      fs.writeFileSync(profile, fs.readFileSync(profile, 'utf8').replace('inherits: core', `inherits: ${target}`));
   };
}
/** Two profiles declare `id: core`, so the target is not unique. The message lists
 * both paths, which pins the profile set's byte order as well as the rule. */
function ambiguousInheritsTarget(dir: string): void {
   copyExample(dir);
   const agents = path.join(dir, 'docs', 'agents');
   fs.copyFileSync(path.join(agents, 'core.md'), path.join(agents, 'core-twin.md'));
}
/** The base itself declares `inherits`, which the single level forbids: the core
 * profile and the profile extending it are each unusable, and both are flagged. */
function coreDeclaresInherits(dir: string): void {
   copyExample(dir);
   const core = path.join(dir, 'docs', 'agents', 'core.md');
   fs.writeFileSync(
      core,
      fs.readFileSync(core, 'utf8').replace('role: core\n', 'role: core\ninherits: thought-partner\n'),
   );
}
/** A base bound through the `agents` map from OUTSIDE the profiles directory, and
 * not a core profile. A bound profile is part of the roster wherever it sits, so
 * the target must be FOUND (not `inherits-unknown`) and then refused for its role. */
function outOfDirectoryBase(dir: string): void {
   inheritsTarget('outside-base')(dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.agents = { ...m.agents, 'outside-base': 'roster/base.md' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   fs.mkdirSync(path.join(dir, 'roster'), { recursive: true });
   fs.writeFileSync(
      path.join(dir, 'roster', 'base.md'),
      '---\nid: outside-base\nname: Outside Base\nrole: reviewer\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - the change is not reviewable\n---\n\n# Outside Base\n',
   );
}

// An existing path outside any layer root. Symlinking a declared file here exercises
// the read-side confinement guards; the target string is byte-identical, so the tree
// snapshots stay comparable.
const ESCAPE_TARGET = '/etc/hosts';
/** Replace a declared file in the example layer with a symlink escaping the root. */
function symlinkOver(rel: string): (dir: string) => void {
   return (dir) => {
      copyExample(dir);
      const p = path.join(dir, rel);
      fs.rmSync(p, { force: true });
      fs.symlinkSync(ESCAPE_TARGET, p);
   };
}
/** Replace a declared file in the example layer with a dangling link whose relative
 * target cleans back to the link itself through a missing component, which every
 * resolver must refuse as unresolvable rather than follow until its stack runs out. */
function selfLinkOver(rel: string): (dir: string) => void {
   return (dir) => {
      copyExample(dir);
      const p = path.join(dir, rel);
      fs.rmSync(p, { force: true });
      fs.symlinkSync(`missing/../${path.basename(rel)}`, p);
   };
}
/** `selfLinkOver`, with the self-linked path also taken out of every agent profile's
 * `requiredRead`. A self-link named in `requiredRead` is reported with a known per-SDK
 * wording difference (one SDK says it does not exist where the others say it escapes the
 * layer root), so without this edit the scenario would compare that wording instead of
 * what it is for: that each SDK refuses the self-link itself. A profile left with no
 * entry loses the key, which only a profile that inherits may omit. */
function selfLinkOverUnread(rel: string): (dir: string) => void {
   return (dir) => {
      selfLinkOver(rel)(dir);
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
      const profilesDir: string = m.machine?.agentProfilesPath ?? 'docs/agents/';
      const profiles = new Set<string>(Object.values(m.agents ?? {}) as string[]);
      for (const name of fs.readdirSync(path.join(dir, profilesDir))) {
         if (name.endsWith('.md')) profiles.add(path.posix.join(profilesDir, name));
      }
      const entry = new RegExp(
         `^(requiredRead:\\n(?: {2}- .*\\n)*?) {2}- ${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`,
         'm',
      );
      for (const profile of profiles) {
         const at = path.join(dir, profile);
         const text = fs.readFileSync(at, 'utf8');
         const edited = text.replace(entry, '$1').replace(/^requiredRead:\n(?! {2}- )/m, '');
         if (edited !== text) fs.writeFileSync(at, edited);
      }
   };
}
/** The example layer plus a symlink in the content tree that escapes the root, for
 * the viewer-export symlink-skip contract. */
function symlinkInContent(dir: string): void {
   copyExample(dir);
   fs.symlinkSync(ESCAPE_TARGET, path.join(dir, 'docs', 'evil-link.md'));
}
/** The example layer plus links inside the content root: a file link, a directory
 * alias, a cycle, and a link out of the content root. The generated route list and the
 * export leave every link out in all three SDKs. */
function linksInContent(dir: string): void {
   copyExample(dir);
   fs.symlinkSync('glossary.md', path.join(dir, 'docs', 'domain', 'linked-glossary.md'));
   fs.symlinkSync('domain', path.join(dir, 'docs', 'team'));
   fs.symlinkSync('..', path.join(dir, 'docs', 'domain', 'loop'));
   fs.symlinkSync(path.join('..', 'leji.json'), path.join(dir, 'docs', 'escape.md'));
}
/** Edit the manifest of the layer in `dir`. */
function editManifest(dir: string, edit: (m: Record<string, any>) => void): void {
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   edit(m);
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
}

/** Two documents of `category`, listed by one index page each, whose text above its list is
 * given in `heads`. */
function indexPages(dir: string, category: string, heads: string[]): void {
   const indexes = heads.map((head, i) => {
      const page = `docs/context/${category}-${i + 1}.md`;
      const doc = `docs/${category}/named-${i + 1}.md`;
      writeAt(dir, page, `${head}\n\n\`\`\`leji-index\n- path: ${doc}\n\`\`\`\n`);
      writeAt(dir, doc, `# Named ${i + 1}\n\nText.\n`);
      return page;
   });
   editManifest(dir, (m) => (m.categories[category] = { indexes }));
}

/** Index pages whose titles hold an emoji of several code points, text that a diagram or a
 * page would read as its own, and nothing the map can keep. */
function categoriesNamedByTheSidebar(dir: string): void {
   seedLayer(dir);
   indexPages(dir, 'domain', ['# 👩🏽‍🚀 Product ⚙️', '# 👩🏽‍🚀 Product ⚙️']);
   indexPages(dir, 'system', ['---\ntitle: "The \\"core\\"\\n#quot; #60;b> </script> [a](b) `c`"\n---\n\n# Unused']);
   indexPages(dir, 'practice', ['# ()']);
   indexPages(dir, 'governance', [
      '# fa:fa-user $$x$$ C:\\new &lt;i> Wine&parade ﬂ°lt¶ß a\u2028 %% b, style:"y", direction LR, C4Container',
   ]);
}

/** Two labels, an emoji set for the category, and a category whose documents are all pinned. */
function categoriesWithFixedNames(dir: string): void {
   seedLayer(dir);
   indexPages(dir, 'domain', ['# Product', '# Sales']);
   indexPages(dir, 'system', ['# Platform']);
   indexPages(dir, 'practice', ['# Withdrawn']);
   editManifest(dir, (m) => (m.viewer = { categoryEmojis: { system: '' }, pins: ['docs/practice/named-1.md'] }));
}
/** The example layer with one decision record in leji's private folder, then `reach`,
 * which links or names that folder. No SDK writes anything it read there. */
function privateRecord(reach: (dir: string) => void): (dir: string) => void {
   return (dir) => {
      copyExample(dir);
      const folder = path.join(dir, '.leji', 'work', 'private');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(
         path.join(folder, '0002-private.md'),
         '---\nid: private-record\ntitle: A private record\nstatus: accepted\ndate: 2026-01-02\nsummary: Private.\n---\n\n# Private\n',
      );
      reach(dir);
   };
}
const privateDecisionsFolder = privateRecord((dir) => {
   fs.rmSync(path.join(dir, 'docs', 'decisions'), { recursive: true });
   fs.symlinkSync(path.join('..', '.leji', 'work', 'private'), path.join(dir, 'docs', 'decisions'));
});
const privateDecisionFile = privateRecord((dir) => {
   fs.symlinkSync(
      path.join('..', '..', '.leji', 'work', 'private', '0002-private.md'),
      path.join(dir, 'docs', 'decisions', '0002-linked.md'),
   );
   const index = path.join(dir, 'docs', 'context', 'decisions.md');
   fs.writeFileSync(
      index,
      fs
         .readFileSync(index, 'utf8')
         .replace('- path: docs/decisions/\n', '- path: docs/decisions/\n- path: docs/decisions/0002-linked.md\n'),
   );
});
const privatePinAndIndexFile = privateRecord((dir) => {
   const folder = path.join('.leji', 'work', 'private');
   fs.symlinkSync(path.join('..', folder, '0002-private.md'), path.join(dir, 'docs', 'pinned-page.md'));
   fs.renameSync(path.join(dir, 'docs', 'context', 'domain.md'), path.join(dir, folder, 'domain.md'));
   fs.symlinkSync(path.join('..', '..', folder, 'domain.md'), path.join(dir, 'docs', 'context', 'domain.md'));
   editManifest(dir, (m) => (m.viewer = { ...(m.viewer ?? {}), pins: ['docs/pinned-page.md'] }));
});
const privateRecordsPath = privateRecord((dir) =>
   editManifest(dir, (m) => (m.machine.decisionRecordsPath = '.leji/work/private/')),
);
/** The example layer with its `leji.json` moved to `rel` and a link left in its place. */
const manifestLinkedTo =
   (rel: string) =>
   (dir: string): void => {
      copyExample(dir);
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.renameSync(path.join(dir, 'leji.json'), path.join(dir, rel));
      fs.symlinkSync(rel, path.join(dir, 'leji.json'));
   };
/** The example layer with its decisions folder a link to another folder of the layer. */
function ordinaryFolderLink(dir: string): void {
   copyExample(dir);
   fs.renameSync(path.join(dir, 'docs', 'decisions'), path.join(dir, 'docs', 'records'));
   fs.symlinkSync('records', path.join(dir, 'docs', 'decisions'));
}
/** The example layer plus inheriting profiles whose files the export carries under a
 * spelling that is not a profile's own: the file behind a bound link, files the profiles
 * folder reaches through links that the profile scan does not read, a start page behind
 * a bound link, and a file that declares `inherits` where no profile stands. Each SDK
 * writes the same tree for them. */
function carriedInheritingProfiles(dir: string): void {
   copyExample(dir);
   const profile = (id: string): string =>
      `---\nid: ${id}\nname: Reviewer\nrole: reviewer\npurpose: Reviews a change before it lands.\ninherits: core\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - the change deletes customer data\n---\n\n# Reviewer\n\nReads the diff.\n`;
   for (const [rel, id] of [
      ['library/reviewer.md', 'reviewer'],
      ['library/stray.md', 'stray'],
      ['drafts/draft.md', 'draft'],
      ['extra/deep.md', 'deep'],
      ['notes/loose.md', 'loose'],
      ['overview.md', 'home'],
   ]) {
      fs.mkdirSync(path.join(dir, 'docs', path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs', rel), profile(id));
   }
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.agents = {
      ...m.agents,
      reviewer: 'docs/roles/reviewer.md',
      lib: 'docs/agents/lib.md',
      home: 'docs/roles/home.md',
   };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   fs.mkdirSync(path.join(dir, 'docs', 'roles'));
   fs.symlinkSync(path.join('..', 'library', 'reviewer.md'), path.join(dir, 'docs', 'roles', 'reviewer.md'));
   fs.symlinkSync(path.join('..', 'library', 'stray.md'), path.join(dir, 'docs', 'agents', 'lib.md'));
   fs.symlinkSync(path.join('..', 'drafts', 'draft.md'), path.join(dir, 'docs', 'agents', 'ext.md'));
   fs.symlinkSync(path.join('..', 'extra'), path.join(dir, 'docs', 'agents', 'more'));
   fs.symlinkSync(path.join('..', 'overview.md'), path.join(dir, 'docs', 'roles', 'home.md'));
}
/** The example layer plus a real markdown file and an IN-REPO symlink to it inside a
 * category directory. The directory walk must skip the symlink in all three SDKs, or
 * the generated index diverges (the Python walk used to follow it). */
function symlinkedMdInCategory(dir: string): void {
   copyExample(dir);
   fs.writeFileSync(
      path.join(dir, 'docs', 'domain', 'real-extra.md'),
      '---\nsummary: extra\n---\n\n# Extra\n\n- a term\n',
   );
   fs.symlinkSync('real-extra.md', path.join(dir, 'docs', 'domain', 'linked-extra.md'));
}
/** The example layer with a governed doc moved AND edited (no frontmatter id), so its
 * slug-derived id vanishes: `index` warns identically across SDKs (id-vanished). */
function vanishedId(dir: string): void {
   copyExample(dir);
   const old = path.join(dir, 'docs', 'domain', 'glossary.md');
   const content = fs.readFileSync(old, 'utf8') + '\n- an added term that changes the content hash\n';
   fs.rmSync(old);
   fs.writeFileSync(path.join(dir, 'docs', 'domain', 'renamed-glossary.md'), content);
}
/** The example context layer as a checkout that converts line endings hands it back:
 * every governed document with CRLF, the stored index still the one written from LF. */
function governedDocsWithCrlf(dir: string): void {
   copyExample(dir);
   const index = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'context-index.json'), 'utf8'));
   for (const entry of index.entries) {
      const abs = path.join(dir, entry.path);
      fs.writeFileSync(abs, fs.readFileSync(abs, 'latin1').replaceAll('\n', '\r\n'), 'latin1');
   }
}
/** Each file's lines, by its path under `docs/`; each is valid when its frontmatter is read. */
const CARRIAGE_RETURN_LINES: Record<string, string[]> = {
   'domain/carriage.md': ['---', 'id: declared', 'title: Declared title', '---', '# Heading', 'Text.'],
   'decisions/0002-carriage.md': [
      '---',
      'id: carriage',
      'title: Carriage record',
      'status: accepted',
      'date: 2026-06-10',
      '---',
      '# Carriage record',
      'Text.',
   ],
   'agents/carriage.md': [
      '---',
      'id: carriage',
      'name: Carriage',
      'role: carriage',
      'purpose: Reads a change.',
      'requiredRead:',
      '  - docs/boot-profile.md',
      'mustAskWhen:',
      '  - always',
      '---',
      '# Carriage',
   ],
};
/** The example context layer plus a governed document, a decision record and an agent
 * profile whose every line ends in a carriage return with no line feed after it. No such
 * line ends a frontmatter fence, so each SDK reads the three files as having no frontmatter. */
function exampleWithCarriageReturnLines(dir: string): void {
   copyExample(dir);
   for (const [rel, lines] of Object.entries(CARRIAGE_RETURN_LINES)) {
      fs.writeFileSync(path.join(dir, 'docs', ...rel.split('/')), lines.map((line) => `${line}\r`).join(''));
   }
}
const NOT_UTF8_DOCUMENT = Buffer.from(
   '---\nsummary: Caf\xe9 terms\ntags: [bil\xffling, ok]\n---\n\n# Stray \xe2\x80 bytes\n\nBody \xff\xfe and an emoji cut short \xf0\x9f\x98\n',
   'latin1',
);
/** The example context layer plus one governed document holding bytes that are not UTF-8, in
 * an LF and a CRLF copy. Each SDK reads each invalid sequence as one U+FFFD, so the three
 * write the same entries, and none rewrites either file, which the two hashes pin. */
function exampleWithNotUtf8Documents(dir: string): void {
   copyExample(dir);
   const crlf = NOT_UTF8_DOCUMENT.toString('latin1').replaceAll('\n', '\r\n');
   fs.writeFileSync(path.join(dir, 'docs', 'domain', 'stray-lf.md'), NOT_UTF8_DOCUMENT);
   fs.writeFileSync(path.join(dir, 'docs', 'domain', 'stray-crlf.md'), crlf, 'latin1');
}

// File names holding a byte that is not UTF-8. No such name can be committed or spelled as a
// string, so each is written through a path given as bytes. Linux accepts them; a platform
// that refuses them skips these scenarios with its reason.

/** Text and bytes joined into one name. */
function nameOf(...parts: (string | number[])[]): Buffer {
   return Buffer.concat(parts.map((p) => Buffer.from(p)));
}
/** `rel`, a POSIX path that may hold bytes, under `dir`. */
function underBytes(dir: string, rel: Buffer): Buffer {
   return Buffer.concat([Buffer.from(dir), Buffer.from('/'), rel]);
}
/** Null where the platform accepts a name holding the byte 0x9B under `dir`, otherwise
 * the reason it gives. */
function acceptsNameBytes(dir: string): string | null {
   try {
      fs.writeFileSync(underBytes(dir, nameOf('a', [0x9b])), '');
      return null;
   } catch (e) {
      return `the platform refuses a file name that is not valid UTF-8 (${(e as NodeJS.ErrnoException).code ?? String(e)})`;
   }
}
const BYTE_NAME = nameOf('docs/domain/a', [0x9b], '[2J.md');
const BYTE_TWIN = nameOf('docs/domain/a', [0xef, 0xbf, 0xbd], '[2J.md');
const namedDoc = (title: string): string => `---\nsummary: ${title}.\n---\n\n# ${title}\n\nA document.\n`;
const KIND_BOGUS = '---\nkind: bogus\n---\n\n# A\n';
/** The real env's PATH with the directory holding `xargs`, where git's does not hold it:
 * the Node CLI hands git a name's bytes through `xargs -0`. */
const namesEnv: Record<string, string> = (() => {
   try {
      const at = path.dirname(execFileSync('bash', ['-lc', 'command -v xargs'], { encoding: 'utf8' }).trim());
      return realEnv.PATH.split(':').includes(at) ? {} : { PATH: `${realEnv.PATH}:${at}` };
   } catch {
      return {};
   }
})();

/** The example layer with `files` written under their names as bytes. */
function exampleWithNames(dir: string, files: [Buffer, string][]): void {
   copyExample(dir);
   for (const [rel, text] of files) {
      const at = underBytes(dir, rel);
      fs.mkdirSync(at.subarray(0, at.lastIndexOf(0x2f)), { recursive: true });
      fs.writeFileSync(at, text);
   }
}
/** Every file under `dir` committed on `date`, with the parity identity. */
function commitAll(dir: string, date: string, message: string): void {
   const env = { ...parityGitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
   const id = ['-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com'];
   execFileSync('git', ['add', '-A'], { cwd: dir, env });
   execFileSync('git', [...id, 'commit', '-q', '-m', message], { cwd: dir, env });
}
/** The Go CLI, the reference, writing what a scenario starts from. */
function goSetup(dir: string, args: string[]): void {
   run(goBin, args, dir, { ...realEnv, ...namesEnv });
}

/** A document whose frontmatter kind is invalid, named `docs/domain/a\x9b[2J.md`. */
function bogusByteName(dir: string): void {
   exampleWithNames(dir, [[BYTE_NAME, KIND_BOGUS]]);
}
/** Six documents with an invalid kind whose names differ only after `o`: ASCII, a byte
 * that is not UTF-8, U+00E9, a sequence cut short, U+FFFD itself and an emoji. The findings
 * follow the order of the names' bytes. */
function sixByteNames(dir: string): void {
   exampleWithNames(dir, [
      [nameOf('docs/domain/o', [0x9b], '.md'), KIND_BOGUS],
      [nameOf('docs/domain/o', [0xc3, 0xa9], '.md'), KIND_BOGUS],
      [nameOf('docs/domain/o', [0xef, 0xbf, 0xbd], '.md'), KIND_BOGUS],
      [nameOf('docs/domain/oz.md'), KIND_BOGUS],
      [nameOf('docs/domain/o', [0xf0, 0x9f, 0x98, 0x80], '.md'), KIND_BOGUS],
      [nameOf('docs/domain/o', [0xe2, 0x82], '.md'), KIND_BOGUS],
   ]);
}
/** A valid document named `docs/domain/a\x9b[2J.md`, uncommitted. */
function byteNameDoc(dir: string): void {
   exampleWithNames(dir, [[BYTE_NAME, namedDoc('A')]]);
}
/** The same, committed on a pinned date, so an index entry carries that date. */
function committedByteName(dir: string): void {
   byteNameDoc(dir);
   git(dir, 'init', '-q', '-b', 'main');
   commitAll(dir, '2021-03-04T05:06:07 +0000', 'the layer');
}
/** The committed layer with the index the Go CLI writes. */
function committedByteNameIndexed(dir: string): void {
   committedByteName(dir);
   goSetup(dir, ['index']);
}
/** The indexed layer exported once by the Go CLI, so the export clears its own earlier
 * output, which holds the copy under its name on disk. */
function committedByteNameExported(dir: string): void {
   committedByteNameIndexed(dir);
   goSetup(dir, ['export']);
}
/** Two valid documents whose names differ in one byte that is not UTF-8 and U+FFFD
 * itself: two documents, which every output names with one string. */
function byteNameTwins(dir: string): void {
   exampleWithNames(dir, [
      [BYTE_NAME, namedDoc('Byte')],
      [BYTE_TWIN, namedDoc('Replacement')],
   ]);
}
/** Names in one order by their bytes and in another as shown (`a\x80.md` before
 * `a\xc3\xa9.md`), beside the twins, with the index the Go CLI writes. */
function byteNamesInTwoOrdersIndexed(dir: string): void {
   exampleWithNames(dir, [
      [nameOf('docs/domain/a', [0x80], '.md'), namedDoc('Byte')],
      [nameOf('docs/domain/a', [0xc3, 0xa9], '.md'), namedDoc('Accent')],
      [BYTE_NAME, namedDoc('Twin byte')],
      [BYTE_TWIN, namedDoc('Twin replacement')],
   ]);
   goSetup(dir, ['index']);
}
/**
 * A layer below the worktree root (`sub/`), each document named with the byte 0x9B and
 * dated by git for that name as its bytes: `b\x9b\n.md` holds a line feed; `c\x9b*.md`
 * holds a pattern character, beside `c\x9bz.md`, which the pattern matches and a later
 * commit renames away; `a\x9b[2].md` is changed on a branch merged later; `e\x9b.md` is
 * changed in the working tree. The CLIs ask git as the Go CLI does, the name as one
 * argument, so its own pattern characters read as git reads them.
 */
function byteNameHistory(dir: string): void {
   fs.mkdirSync(path.join(dir, 'sub'));
   const docs = path.join('sub', 'docs', 'domain');
   const names = {
      lf: nameOf(docs, '/b', [0x9b], '\n.md'),
      star: nameOf(docs, '/c', [0x9b], '*.md'),
      neighbour: nameOf(docs, '/c', [0x9b], 'z.md'),
      bracket: nameOf(docs, '/a', [0x9b], '[2].md'),
      dirty: nameOf(docs, '/e', [0x9b], '.md'),
   };
   copyExample(path.join(dir, 'sub'));
   for (const [key, rel] of Object.entries(names)) fs.writeFileSync(underBytes(dir, rel), namedDoc(key));
   git(dir, 'init', '-q', '-b', 'main');
   commitAll(dir, '2020-01-02T00:00:00 +0000', 'one');
   git(dir, 'checkout', '-q', '-b', 'side');
   fs.appendFileSync(underBytes(dir, names.bracket), 'Side.\n');
   commitAll(dir, '2020-06-01T00:00:00 +0000', 'side');
   git(dir, 'checkout', '-q', 'main');
   fs.appendFileSync(underBytes(dir, names.lf), 'Main.\n');
   commitAll(dir, '2020-07-01T00:00:00 +0000', 'main');
   const merged = { ...parityGitEnv, GIT_AUTHOR_DATE: '2020-08-01T00:00:00 +0000' };
   const id = ['-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com'];
   execFileSync('git', [...id, 'merge', '-q', '--no-ff', '-m', 'merge', 'side'], {
      cwd: dir,
      env: { ...merged, GIT_COMMITTER_DATE: '2020-08-01T00:00:00 +0000' },
   });
   fs.renameSync(underBytes(dir, names.neighbour), path.join(dir, docs, 'moved.md'));
   commitAll(dir, '2021-03-04T00:00:00 +0000', 'rename');
   fs.appendFileSync(underBytes(dir, names.dirty), 'Changed.\n');
}
/** A link in the content root named with the byte 0x9B and a line feed, into the private
 * work role: the export names it once on standard error, as an escape. */
function privateLinkByteName(dir: string): void {
   copyExample(dir);
   fs.mkdirSync(path.join(dir, '.leji', 'work'), { recursive: true });
   fs.writeFileSync(path.join(dir, '.leji', 'work', 'notes.md'), '# Notes\n');
   fs.symlinkSync(path.join('..', '.leji', 'work', 'notes.md'), underBytes(dir, nameOf('docs/l', [0x9b], '\n.md')));
}
/** A README in a directory named with the byte 0x9B under an expanded category, which
 * the expansion skips and `status` names. */
function readmeUnderByteDir(dir: string): void {
   exampleWithNames(dir, [[nameOf('docs/domain/d', [0x9b], '/README.md'), namedDoc('Readme')]]);
}
/** A committed document whose name holds a sequence cut short, `e2 82`: the projection
 * `status` judges at HEAD names it with one U+FFFD for each byte. */
function committedCutShortName(dir: string): void {
   exampleWithNames(dir, [[nameOf('docs/domain/o', [0xe2, 0x82], '.md'), namedDoc('Cut')]]);
   git(dir, 'init', '-q', '-b', 'main');
   commitAll(dir, '2021-03-04T05:06:07 +0000', 'the layer');
}
/** The example layer plus two markdown files under the governed root that no
 * category index lists, so the `index` generate run ends with its unindexed
 * count. The line is spec-pinned byte for byte, so any wording, pluralization or
 * dash divergence between the SDKs fails here. The zero case is the plain
 * `index generate` scenario: the example layer is fully indexed and must stay
 * silent in all three. */
function unindexedUnderRoot(dir: string): void {
   copyExample(dir);
   fs.mkdirSync(path.join(dir, 'docs', 'notes'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'notes', 'loose.md'), '# Loose\n');
   fs.writeFileSync(path.join(dir, 'docs', 'stray.md'), '# Stray\n');
}

/** Seeded layer with a pre-existing .gitlab-ci.yml (trailing newline) for the merge case. */
function seedLayerWithGitlab(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(path.join(dir, '.gitlab-ci.yml'), 'stages:\n  - test\n');
}
/** Seeded layer with a .gitlab-ci.yml lacking a trailing newline (the \n\n separator). */
function seedLayerWithGitlabNoNl(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(path.join(dir, '.gitlab-ci.yml'), 'stages:\n  - test');
}
/** Seeded layer that already carries the managed gitlab block (idempotency). */
function seedLayerWithGitlabManaged(dir: string): void {
   seedLayer(dir);
   nodeRun(['ci', '--provider', 'gitlab'], dir);
}
/** The same managed block with CRLF on every line: still current, so left as it is. */
function seedLayerWithGitlabManagedCrlf(dir: string): void {
   seedLayerWithGitlabManaged(dir);
   withCrlf(dir, '.gitlab-ci.yml');
}
/** Seeded layer with a pre-existing .circleci/config.yml (manual-snippet case). */
function seedLayerWithCircle(dir: string): void {
   seedLayer(dir);
   fs.mkdirSync(path.join(dir, '.circleci'), { recursive: true });
   fs.writeFileSync(
      path.join(dir, '.circleci', 'config.yml'),
      'version: 2.1\njobs:\n  build:\n    docker:\n      - image: node:22\n',
   );
}
/** Seeded layer whose .gitlab-ci.yml is a symlink escaping the root (refusal). */
function seedLayerGitlabSymlink(dir: string): void {
   seedLayer(dir);
   fs.symlinkSync(ESCAPE_TARGET, path.join(dir, '.gitlab-ci.yml'));
}
/** Seeded layer with an empty .gitlab-ci.yml (the empty-file merge case). */
function seedLayerWithGitlabEmpty(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(path.join(dir, '.gitlab-ci.yml'), '');
}
/** Seeded layer with a STALE managed block + surrounding content (block replacement). */
function seedLayerWithGitlabStale(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(
      path.join(dir, '.gitlab-ci.yml'),
      'before:\n  keep: 1\n\n# >>> leji ci (managed) >>>\nleji-validate:\n  image: node:18\n# <<< leji ci (managed) <<<\n\nafter:\n  keep: 2\n',
   );
}
/** Seeded layer with TWO managed blocks (the first is replaced, the rest dropped). */
function seedLayerWithGitlabDuplicate(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(
      path.join(dir, '.gitlab-ci.yml'),
      'before:\n  keep: 1\n\n# >>> leji ci (managed) >>>\nleji-validate:\n  image: node:18\n# <<< leji ci (managed) <<<\n\nmiddle:\n  keep: 2\n\n# >>> leji ci (managed) >>>\nleji-validate:\n  image: node:20\n# <<< leji ci (managed) <<<\n\nafter:\n  keep: 3\n',
   );
}
/** Seeded layer whose .gitlab-ci.yml has a start marker left between two stale blocks, and a
 * team job after it closed by a later end marker: one block, and the team job is kept. */
function seedLayerWithGitlabStrayStart(dir: string): void {
   seedLayer(dir);
   const start = '# >>> leji ci (managed) >>>\n';
   const end = '# <<< leji ci (managed) <<<\n';
   fs.writeFileSync(
      path.join(dir, '.gitlab-ci.yml'),
      `stages:\n  - test\n${start}leji-validate:\n  image: node:18\n${end}${start}${start}leji-validate:\n  image: node:20\n${end}lint:\n  script: make lint\n${end}`,
   );
}
/** Seeded layer that already carries the GitHub workflow (the already-present case). */
function seedLayerWithGithub(dir: string): void {
   seedLayer(dir);
   nodeRun(['ci', '--provider', 'github'], dir);
}
/** Seeded layer whose generated GitHub workflow was edited since (left alone, reason edited). */
function seedLayerWithGithubEdited(dir: string): void {
   seedLayerWithGithub(dir);
   fs.appendFileSync(path.join(dir, '.github', 'workflows', 'leji.yml'), '      - run: echo mine\n');
}
/** Seeded layer with a hand-written file at the GitHub workflow path (left alone, reason foreign). */
function seedLayerWithGithubForeign(dir: string): void {
   seedLayer(dir);
   writeAt(dir, '.github/workflows/leji.yml', 'name: someone-elses-pipeline\n');
}
/** The generated GitHub workflow with CRLF on every line: still current, so left as it is. */
function seedLayerWithGithubCrlf(dir: string): void {
   seedLayerWithGithub(dir);
   withCrlf(dir, '.github/workflows/leji.yml');
}
/** A GitHub workflow with CRLF on every line, as earlier releases could leave it: leji's
 * by its registered digest, so the three CLIs replace it with the current LF workflow. */
function seedLayerWithLegacyGithubCrlf(dir: string): void {
   seedLayer(dir);
   writeAt(dir, '.github/workflows/leji.yml', goldenBytes('legacy-1.3-github-fallback.yml'));
   withCrlf(dir, '.github/workflows/leji.yml');
}
/** A comment line whose bytes are not UTF-8. */
const NOT_UTF8_LINE = Buffer.from('# caf\xe9 \xff\xfe\x80\n', 'latin1');
/** Seeded layer with a hand-written GitHub workflow ending in a line that is not UTF-8 (left alone, foreign). */
function seedLayerWithGithubForeignNotUtf8(dir: string): void {
   seedLayerWithGithubForeign(dir);
   fs.appendFileSync(path.join(dir, '.github', 'workflows', 'leji.yml'), NOT_UTF8_LINE);
}
/** Seeded layer whose generated GitHub workflow has a line that is not UTF-8 appended (left alone, edited). */
function seedLayerWithGithubEditedNotUtf8(dir: string): void {
   seedLayerWithGithub(dir);
   fs.appendFileSync(path.join(dir, '.github', 'workflows', 'leji.yml'), NOT_UTF8_LINE);
}
/** Seeded layer whose .gitlab-ci.yml ends in a line that is not UTF-8 (the merge keeps it). */
function seedLayerWithGitlabNotUtf8(dir: string): void {
   seedLayerWithGitlab(dir);
   fs.appendFileSync(path.join(dir, '.gitlab-ci.yml'), NOT_UTF8_LINE);
}
/** Seeded layer whose .github/workflows is a symlink escaping the root (refusal). */
function seedLayerGithubParentSymlink(dir: string): void {
   seedLayer(dir);
   fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
   fs.symlinkSync('/etc', path.join(dir, '.github', 'workflows'));
}
/** Seeded layer whose .circleci is a symlink escaping the root (refusal). */
function seedLayerCircleParentSymlink(dir: string): void {
   seedLayer(dir);
   fs.symlinkSync('/etc', path.join(dir, '.circleci'));
}
/** Seeded layer that already carries the azure pipeline file (idempotency). */
function seedLayerWithAzure(dir: string): void {
   seedLayer(dir);
   nodeRun(['ci', '--provider', 'azure'], dir);
}
/** Seeded layer whose .azure-pipelines is a symlink escaping the root (refusal). */
function seedLayerAzureParentSymlink(dir: string): void {
   seedLayer(dir);
   fs.symlinkSync('/etc', path.join(dir, '.azure-pipelines'));
}
/** Seeded layer whose GitHub workflow FILE is a symlink to an existing path outside
 * the root: the target exists, so it must be refused before the exists short-circuit. */
function seedLayerGithubTargetSymlink(dir: string): void {
   seedLayer(dir);
   fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
   fs.symlinkSync(ESCAPE_TARGET, path.join(dir, '.github', 'workflows', 'leji.yml'));
}
/** Seeded layer whose GitHub workflow dir is read-only: the write fails, and the
 * normalized OS-text-free error must be byte-identical across SDKs. (As root, perms
 * are bypassed so all three create the file instead; still identical across SDKs.) */
function seedLayerGithubUnwritable(dir: string): void {
   seedLayer(dir);
   const wf = path.join(dir, '.github', 'workflows');
   fs.mkdirSync(wf, { recursive: true });
   fs.chmodSync(wf, 0o555);
}
/** Seeded layer whose .github exists but is read-only and .github/workflows is absent:
 * creating the workflows dir fails, exercising the normalized mkdir-failure path. */
function seedLayerGithubUnwritableParent(dir: string): void {
   seedLayer(dir);
   const gh = path.join(dir, '.github');
   fs.mkdirSync(gh, { recursive: true });
   fs.chmodSync(gh, 0o555);
}
/** Seeded layer whose CircleCI config FILE is a symlink escaping the root (refusal). */
function seedLayerCircleTargetSymlink(dir: string): void {
   seedLayer(dir);
   fs.mkdirSync(path.join(dir, '.circleci'), { recursive: true });
   fs.symlinkSync(ESCAPE_TARGET, path.join(dir, '.circleci', 'config.yml'));
}
/** Seeded layer whose Azure pipeline FILE is a symlink escaping the root (refusal). */
function seedLayerAzureTargetSymlink(dir: string): void {
   seedLayer(dir);
   fs.mkdirSync(path.join(dir, '.azure-pipelines'), { recursive: true });
   fs.symlinkSync(ESCAPE_TARGET, path.join(dir, '.azure-pipelines', 'leji.yml'));
}
/** Seed a layer, then plant `<rel>.leji-tmp` as a symlink that escapes the root: the
 * write leaves it as it is and writes the file. */
function seedLayerTempSymlink(rel: string): (dir: string) => void {
   return (dir) => {
      seedLayer(dir);
      const tmp = path.join(dir, `${rel}.leji-tmp`);
      fs.mkdirSync(path.dirname(tmp), { recursive: true });
      fs.symlinkSync(ESCAPE_TARGET, tmp);
   };
}
/** The example layer whose contained viewer dir (rootPath/.leji) is a symlink
 * escaping the root: viewer generation refuses every write, so `export` must
 * abort with findings before any destructive cleanup (not report success). */
function symlinkedViewerDir(dir: string): void {
   copyExample(dir);
   const viewerDir = path.join(dir, 'docs', '.leji');
   fs.rmSync(viewerDir, { recursive: true, force: true });
   fs.symlinkSync('/etc', viewerDir);
}
/** The example layer with an agent declared OUTSIDE the agent-profiles directory,
 * symlinked to escape the root, to exercise the agents-map confinement guard
 * (the `_check_agents_map` path, not the directory scan's symlink skip). */
function symlinkedAgentOutsideProfiles(dir: string): void {
   copyExample(dir);
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
   m.agents = { ...(m.agents ?? {}), external: 'docs/external-agent.md' };
   fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
   fs.symlinkSync(ESCAPE_TARGET, path.join(dir, 'docs', 'external-agent.md'));
}

// --- local-first CI variant: package.json declaring @leji-org/leji ---
/** Seeded layer whose package.json declares the dep (generation picks the local install). */
function seedLayerWithDep(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', devDependencies: { '@leji-org/leji': '^1.3.0' } }, null, 2) + '\n',
   );
}
/** Seeded layer whose package.json is BOM-prefixed and declares the dep (BOM stripped -> local). */
function seedLayerWithDepBom(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(
      path.join(dir, 'package.json'),
      '\ufeff' + JSON.stringify({ name: 'demo', dependencies: { '@leji-org/leji': '1.3.0' } }, null, 2) + '\n',
   );
}
/** Seeded layer whose package.json has `dependencies` as an array (not an object -> fallback). */
function seedLayerWithDepArray(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: ['@leji-org/leji'] }, null, 2) + '\n',
   );
}
/** Seeded layer whose package.json is unparseable (-> fallback). */
function seedLayerWithBadPkg(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(path.join(dir, 'package.json'), '{ not json\n');
}

// --- ci --hooks (real env: hook resolution shells out to git) ---
/** Seed a layer then `git init` in place, so `ci --hooks` has a real repo. */
function gitInitSeeded(dir: string): void {
   seedLayer(dir);
   execFileSync('git', ['init', '-q'], { cwd: dir, env: { ...realEnv, GIT_DIR: undefined }, stdio: 'ignore' });
}
function setHooksPathAt(dir: string, value: string): void {
   execFileSync('git', ['config', 'core.hooksPath', value], {
      cwd: dir,
      env: { ...realEnv, GIT_DIR: undefined },
      stdio: 'ignore',
   });
}
function hooksCustom(dir: string): void {
   gitInitSeeded(dir);
   setHooksPathAt(dir, 'githooks');
}
/** An absolute `core.hooksPath` spelled through a link to the run directory, with the
 * run handed that unresolved spelling as its root: the link is relative and stands beside
 * the run directory, so every platform reaches the root through it, not only one whose
 * temporary directory is itself reached through a link. */
function hooksThroughUnresolvedRoot(dir: string): void {
   gitInitSeeded(dir);
   fs.symlinkSync(path.basename(dir), path.join(path.dirname(dir), 'via'));
   setHooksPathAt(dir, path.join(path.dirname(dir), 'via', 'githooks'));
}
/** The run directory and `other/repo` beside it, each a copy of the badge fixture, with the
 * link `x -> other/deep` beside them: `../x/../repo` names the run directory when its `..`
 * is cleaned first and `other/repo` when the link is followed first. Only `repository` is a
 * git repository, committed at the pinned identity and dates. */
function rootThroughLinkBeside(repository: 'run' | 'other'): (dir: string) => void {
   return (dir) => {
      const other = path.join(path.dirname(dir), 'other', 'repo');
      fs.mkdirSync(other, { recursive: true });
      fs.mkdirSync(path.join(path.dirname(dir), 'other', 'deep'));
      for (const d of [dir, other]) {
         fs.cpSync(path.join(repoRoot, 'fixtures', 'valid-badge-indexed'), d, { recursive: true });
      }
      fs.symlinkSync(path.join('other', 'deep'), path.join(path.dirname(dir), 'x'));
      const repo = repository === 'run' ? dir : other;
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'add', '-A');
      git(repo, '-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
   };
}
function hooksHuskyV9(dir: string): void {
   gitInitSeeded(dir);
   setHooksPathAt(dir, '.husky/_');
}
function hooksHuskyV8(dir: string): void {
   gitInitSeeded(dir);
   setHooksPathAt(dir, '.husky');
}
/** Custom in-repo hooks dir already holding a pre-commit of its own, with no leji block:
 * the block is inserted after its #! line. */
function hooksForeign(dir: string): void {
   gitInitSeeded(dir);
   setHooksPathAt(dir, 'githooks');
   fs.mkdirSync(path.join(dir, 'githooks'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'githooks', 'pre-commit'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
}
const HOOK_START = '# >>> leji hooks (managed) >>>\n';
const HOOK_END = '# <<< leji hooks (managed) <<<\n';
/** A custom in-repo hooks dir whose pre-commit holds exactly these bytes, at this mode. The
 * blocks come from the committed goldens, copied in as text, never from running a CLI. */
function hooksOwn(body: () => string | Buffer, mode = 0o755): (dir: string) => void {
   return (dir) => {
      gitInitSeeded(dir);
      setHooksPathAt(dir, 'githooks');
      const abs = path.join(dir, 'githooks', 'pre-commit');
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body());
      fs.chmodSync(abs, mode);
   };
}
const hooksOwnCurrent = hooksOwn(() => `#!/bin/sh\n${goldenBytes('husky-fallback.sh')}\necho mine\n`);
const hooksOwnStale = hooksOwn(() => `echo before\n${goldenBytes('husky-pnpm.sh')}echo after\n`);
const hooksOwnBlockAtEnd = hooksOwn(() => `#!/bin/sh\necho mine\n\n${goldenBytes('husky-fallback.sh')}`);
const hooksOwnNoFinalNewline = hooksOwn(() => '#!/bin/sh\necho mine');
const hooksOwnNoShebang = hooksOwn(() => 'echo mine\n');
const hooksOwnGates = hooksOwn(() => "#!/bin/sh\n'leji' validate || exit 1\n'leji' index --check || exit 1\n");
const hooksOwn0700 = hooksOwn(() => '#!/bin/sh\necho mine\n', 0o700);
const hooksOwnCurrentNonExec = hooksOwn(() => `#!/bin/sh\n${goldenBytes('husky-fallback.sh')}\necho mine\n`, 0o644);
const hooksOwnMarkerOffLine2 = hooksOwn(() => '#!/bin/sh\necho mine\n# leji pre-commit (managed)\necho more\n');
const hooksOwnStrayStart = hooksOwn(() => `#!/bin/sh\n${HOOK_START}echo mine\n\n${goldenBytes('husky-fallback.sh')}`);
const hooksOwnDuplicates = hooksOwn(
   () =>
      `#!/bin/sh\n${goldenBytes('husky-fallback.sh')}${HOOK_START}${goldenBytes('husky-pnpm.sh')}echo mine\n${HOOK_END}`,
);
const hooksNonShell = hooksOwn(() => '#!/usr/bin/env python3\nprint("mine")\n');
const hooksNonShellBlock = hooksOwn(() => `#!/usr/bin/env python3\n${goldenBytes('husky-fallback.sh')}print("mine")\n`);
const hooksEnvOption = hooksOwn(() => '#!/usr/bin/env -S bash -e\necho mine\n');
const hooksBinary = hooksOwn(() => Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0, 0, 0, 0]));
const hooksNonUtf8 = hooksOwn(() => Buffer.from('#!/bin/sh\necho caf\xe9\n', 'latin1'));
/** The default `.git/hooks`, holding a pre-commit of the clone's own. */
function hooksPlainGitOwn(dir: string): void {
   gitInitSeeded(dir);
   const abs = path.join(dir, '.git', 'hooks', 'pre-commit');
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, '#!/bin/sh\necho mine\n');
   fs.chmodSync(abs, 0o755);
}
/** A committed hooks dir whose pre-commit is a symlink to a shell script inside the repository. */
function hooksSymlinkInRoot(dir: string): void {
   gitInitSeeded(dir);
   setHooksPathAt(dir, 'githooks');
   fs.mkdirSync(path.join(dir, 'githooks'), { recursive: true });
   fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'scripts', 'pre-commit.sh'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
   fs.symlinkSync('../scripts/pre-commit.sh', path.join(dir, 'githooks', 'pre-commit'));
}
/** The permission bits of one file (the tree records only whether one execute bit is set). */
function permissionBits(rel: string): (dir: string) => string {
   return (dir) => `=== ${rel} (permission bits) ===\n${(fs.statSync(path.join(dir, rel)).mode & 0o777).toString(8)}`;
}
/** A hook under `.git`, which the tree skips: its bytes and permission bits. */
function snapshotPlainGitHook(dir: string): string {
   const rel = '.git/hooks/pre-commit';
   return `${permissionBits(rel)(dir)}\n=== ${rel} ===\n${fs.readFileSync(path.join(dir, rel), 'utf8')}`;
}
/** The hook's exact bytes, by hash: the tree decodes text as UTF-8, which a byte that is not would not survive. */
function snapshotHookSha256(dir: string): string {
   const bytes = fs.readFileSync(path.join(dir, 'githooks', 'pre-commit'));
   return `=== githooks/pre-commit (sha256) ===\n${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}
/** One file's exact bytes, by hash, for the same reason. */
function snapshotFileSha256(rel: string): (dir: string) => string {
   return (dir) => {
      const bytes = fs.readFileSync(path.join(dir, rel));
      return `=== ${rel} (sha256) ===\n${crypto.createHash('sha256').update(bytes).digest('hex')}`;
   };
}
/** The written index's exact bytes, one character per byte, with its one volatile value
 * replaced as text. The tree reads an index as parsed JSON, which holds its keys, their
 * order and its values, and not its indentation, its escapes or its final newline. */
function snapshotIndexBytes(rel: string): (dir: string) => string {
   return (dir) => {
      const text = fs.readFileSync(path.join(dir, rel)).toString('latin1');
      return `=== ${rel} (bytes) ===\n${text.replace(/"generatedAt": "[^"]*"/, '"generatedAt": "<GENERATED_AT>"')}`;
   };
}
/** A global-style absolute hooksPath pointing outside the repo: one path for the whole
 * run, so the reported target is byte-identical across captures, and inside the run's
 * private directory, so no other process can create it; nothing is written there. */
function hooksOutOfRoot(dir: string): void {
   gitInitSeeded(dir);
   setHooksPathAt(dir, path.join(runRoot, 'leji-parity-oob-hooks'));
}
/** A husky v9 repo whose managed `.husky/pre-commit` was already written (idempotency). */
function hooksIdempotentV9(dir: string): void {
   hooksHuskyV9(dir);
   execFileSync(process.execPath, [nodeCli, 'ci', '--hooks', '--root', dir], { env: realEnv, stdio: 'ignore' });
}
/** A direct-`.husky` v8 repo whose managed hook is byte-current but non-executable
 * (the mode-only correction: rewritten executable, reported `updated`). */
function hooksV8NonExec(dir: string): void {
   hooksHuskyV8(dir);
   execFileSync(process.execPath, [nodeCli, 'ci', '--hooks', '--root', dir], { env: realEnv, stdio: 'ignore' });
   fs.chmodSync(path.join(dir, '.husky', 'pre-commit'), 0o644);
}
/** Seeded layer whose package.json has a NaN dep value (non-finite -> strict-parse fallback). */
function seedLayerWithDepNaN(dir: string): void {
   seedLayer(dir);
   fs.writeFileSync(path.join(dir, 'package.json'), '{"dependencies":{"@leji-org/leji":NaN}}\n');
}
/** Husky v9 whose configured hooksPath carries a `..` segment (normalization to `.husky/_`). */
function hooksHuskyV9Dotdot(dir: string): void {
   gitInitSeeded(dir);
   setHooksPathAt(dir, 'sub/../.husky/_');
}
/** Custom in-repo hooks dir whose managed hook is byte-current but non-executable (the
 * standalone mode-only correction; the exec bit is visible in the tree). */
function hooksCustomNonExec(dir: string): void {
   hooksCustom(dir);
   execFileSync(process.execPath, [nodeCli, 'ci', '--hooks', '--root', dir], { env: realEnv, stdio: 'ignore' });
   fs.chmodSync(path.join(dir, 'githooks', 'pre-commit'), 0o644);
}
/** A tilde core.hooksPath; with HOME fixed outside the repo (scenario env), the
 * effective hooks dir is out-of-root -> manual with a fixed reported target. */
function hooksTilde(dir: string): void {
   gitInitSeeded(dir);
   setHooksPathAt(dir, '~/hooks');
}
/** A main repo with a linked worktree; `ci --hooks --root wt` resolves the shared hooks
 * dir under the main repo, which is out-of-root of the worktree -> manual. */
function hooksLinkedWorktree(dir: string): void {
   const main = path.join(dir, 'main');
   fs.mkdirSync(main, { recursive: true });
   seedLayer(main);
   const git = (...a: string[]): void => {
      execFileSync('git', a, { cwd: main, env: { ...realEnv, GIT_DIR: undefined }, stdio: 'ignore' });
   };
   git('init', '-q');
   git('add', '-A');
   git('-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
   git('worktree', 'add', '-q', path.join(dir, 'wt'));
}

/** A shared fixture copied in and committed. `leji badge` reports the level this
 * offline run verified, and the indexed changelog item is `unknown` without a
 * committed baseline, so an uncommitted copy of a governed fixture badges `core`.
 * Every badge scenario over a fixture therefore runs `real` and commits first. */
function gitFixture(name: string): (dir: string) => void {
   return (dir) => {
      fs.cpSync(path.join(repoRoot, 'fixtures', name), dir, { recursive: true });
      const git = (...a: string[]): void => {
         execFileSync('git', a, { cwd: dir, env: { ...realEnv, GIT_DIR: undefined }, stdio: 'ignore' });
      };
      git('init', '-q');
      git('add', '-A');
      git('-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
   };
}

/** A layer whose core profile is bound from `core`, outside the profiles directory, and
 * declares a review horizon that has passed. */
function expiredBoundCore(core: string): (dir: string) => void {
   return (dir) => {
      fs.cpSync(path.join(repoRoot, 'fixtures', 'valid-profile-core-bound-outside'), dir, { recursive: true });
      const text = fs.readFileSync(path.join(dir, 'docs/roles/core.md'), 'utf8');
      fs.renameSync(path.join(dir, 'docs/roles/core.md'), path.join(dir, core));
      fs.writeFileSync(
         path.join(dir, core),
         text.replace('\nrole: ', '\nfreshness:\n  reviewAfter: 2020-01-01\nrole: '),
      );
      const file = path.join(dir, 'leji.json');
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as { agents: Record<string, string> };
      manifest.agents.core = core;
      fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
   };
}

/** A committed governed layer whose `leji-badge.svg` is the *previous* level's
 * canonical badge: the level-change regeneration path. The tool recognizes its own
 * output by bytes alone, so this one overwrites where a foreign file refuses. */
function badgeStale(dir: string): void {
   gitFixture('valid-badge-governed-regen')(dir);
   fs.copyFileSync(path.join(repoRoot, 'fixtures', 'badge', 'indexed.svg'), path.join(dir, 'leji-badge.svg'));
}
/** The same committed context layer whose `leji-badge.svg` is the canonical badge of the level
 * it verifies at, governed, with CRLF on every line: recognized, and left as it is. */
function badgeCanonicalCrlf(dir: string): void {
   gitFixture('valid-badge-governed-regen')(dir);
   fs.copyFileSync(path.join(repoRoot, 'fixtures', 'badge', 'governed.svg'), path.join(dir, 'leji-badge.svg'));
   withCrlf(dir, 'leji-badge.svg');
}
/** The previous level's canonical badge with CRLF on every line: recognized, and
 * overwritten with the current level's LF badge. */
function badgeStaleCrlf(dir: string): void {
   badgeStale(dir);
   withCrlf(dir, 'leji-badge.svg');
}
/** A committed layer carrying a file at the badge path that is not a badge: the
 * refusal, which must leave those bytes exactly as they are in all three. */
function badgeForeignFile(dir: string): void {
   gitLayer(dir);
   fs.writeFileSync(path.join(dir, 'leji-badge.svg'), 'not a badge\n');
}
/** A committed layer whose badge target is a DANGLING symlink inside the repository:
 * a standing entry, never an absence, so the run refuses rather than writing through
 * it, and the link's destination is never created. */
function badgeTargetDangling(dir: string): void {
   gitLayer(dir);
   fs.symlinkSync('never-created.svg', path.join(dir, 'leji-badge.svg'));
}

const BADGE_SCENARIOS_ENABLED = true;
const BADGE_SCENARIOS: Scenario[] = [
   // --- badge (real: the level a badge states needs a git baseline) ---
   { name: 'badge on a committed layer', mode: 'real', setup: gitLayer, args: ['badge'] },
   { name: 'badge --out docs/badge.svg', mode: 'real', setup: gitLayer, args: ['badge', '--out', 'docs/badge.svg'] },
   { name: 'badge --json', mode: 'real', setup: gitLayer, args: ['badge', '--json'] },
   // The badge states what this offline run verified, never the claim: a declared
   // mount leaves `pin-reachable` unknown, so a federated claim badges `governed`.
   {
      name: 'badge caps a federated claim at the verified level',
      mode: 'real',
      setup: gitFixture('valid-badge-federated-capped'),
      args: ['badge', '--json'],
   },
   // A claim the run refutes writes nothing at all (exit 1), rather than badging
   // the lower level: the findings are the answer, not a downgrade.
   {
      name: 'badge on a failing claim',
      mode: 'real',
      setup: gitFixture('invalid-governed-no-profile'),
      args: ['badge'],
   },
   { name: 'badge regenerates a stale badge', mode: 'real', setup: badgeStale, args: ['badge'] },
   {
      name: 'badge leaves a canonical badge with CRLF line endings as it is',
      mode: 'real',
      setup: badgeCanonicalCrlf,
      args: ['badge'],
   },
   {
      name: "badge replaces another level's badge with CRLF line endings",
      mode: 'real',
      setup: badgeStaleCrlf,
      args: ['badge'],
   },
   { name: 'badge refuses a foreign file', mode: 'real', setup: badgeForeignFile, args: ['badge'] },
   // A standing entry that is not a regular file inside the repository is refused as
   // the ordinary badge document at exit 2, and nothing is created through the link.
   {
      name: 'badge refuses a dangling target link',
      mode: 'real',
      setup: badgeTargetDangling,
      args: ['badge', '--json'],
   },
   // An accepted `--out` is echoed back in its canonical POSIX form (`.` segments
   // dropped), and that form is what stdout, the JSON and the markdown all carry.
   {
      name: 'badge --out ./x.svg canonicalizes',
      mode: 'real',
      setup: gitLayer,
      args: ['badge', '--out', './x.svg', '--json'],
   },
   // `--out` takes a repository-relative POSIX `.svg` path over [A-Za-z0-9._/-] and
   // nothing else; `.leji/` is tool domain and never a badge target. Each rejection
   // is exit 2, and the tree compare asserts nothing is written.
   { name: 'badge --out .leji/x.svg (reject)', setup: seedLayer, args: ['badge', '--out', '.leji/x.svg'] },
   { name: 'badge --out ../x.svg (reject)', setup: seedLayer, args: ['badge', '--out', '../x.svg'] },
   { name: 'badge --out absolute (reject)', setup: seedLayer, args: ['badge', '--out', '/abs.svg'] },
   { name: 'badge --out with a backslash (reject)', setup: seedLayer, args: ['badge', '--out', 'a\\b.svg'] },
   { name: 'badge --out a non-svg (reject)', setup: seedLayer, args: ['badge', '--out', 'x.png'] },
   // No endpoint, URL, host, token or destination parameter exists on this command.
   { name: 'badge --endpoint (reject)', setup: seedLayer, args: ['badge', '--endpoint', 'x'] },
];

// --- the trust boundary (absolute containment, standing entries, verified reads) ---
// Every setup below plants its symlink with a FIXED target (an absolute path outside
// any layer, or a relative name that never resolves), so the planted link is
// byte-identical in all three captures and the tree snapshots stay comparable. What
// they pin is the refusal: identical exit, identical bytes, and a tree that shows the
// link exactly as it was planted with nothing created through it.

// A directory that exists outside any layer root. A `.leji/` role aliased here is the
// former relocate/publish alias, refused now by absolute containment.
const ESCAPE_DIR = '/etc';
/** The example layer whose default export role is symlinked OUT of the repository. */
function distSymlinkedOutside(dir: string): void {
   copyExample(dir);
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.symlinkSync(ESCAPE_DIR, path.join(dir, '.leji', 'dist'));
}
/** The example layer whose `--out published` target is symlinked out of the tree. */
function outSymlinkedOutside(dir: string): void {
   copyExample(dir);
   fs.symlinkSync(ESCAPE_DIR, path.join(dir, 'published'));
}
/** The example layer whose viewer role is symlinked out of the repository: generation
 * refuses the role, so the export aborts before any destructive cleanup. */
function viewerSymlinkedOutside(dir: string): void {
   copyExample(dir);
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.symlinkSync(ESCAPE_DIR, path.join(dir, '.leji', 'viewer'));
}
/** The example layer whose viewer role is a link to a folder of the repository that has an
 * `index.html` of its own: generation refuses the role and leaves that page as it was. */
function viewerLinkedInside(dir: string): void {
   copyExample(dir);
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.mkdirSync(path.join(dir, 'team'));
   fs.writeFileSync(path.join(dir, 'team', 'index.html'), 'a page of the team\n');
   fs.symlinkSync(path.join('..', 'team'), path.join(dir, '.leji', 'viewer'));
}
/** The example layer whose default output entry is a DANGLING symlink: a standing
 * entry, never an absence, so the build refuses before resolving it and the link's
 * destination is never created. */
function distDangling(dir: string): void {
   copyExample(dir);
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.symlinkSync(path.join('..', 'site'), path.join(dir, '.leji', 'dist'));
}
/** The same for a caller `--out` that is otherwise a legal target. */
function outDangling(dir: string): void {
   copyExample(dir);
   fs.symlinkSync('elsewhere', path.join(dir, 'published'));
}
/** An occupied `--out` whose marker file is a symlink OUT of the repository: the
 * marker that authorizes a recursive clear is read through the verified read, so a
 * source the rule refuses is not a previous export and the tree is refused rather
 * than deleted. */
function outMarkerSymlinked(dir: string): void {
   copyExample(dir);
   const out = path.join(dir, 'site');
   fs.mkdirSync(out, { recursive: true });
   fs.symlinkSync(ESCAPE_TARGET, path.join(out, 'index.html'));
}
/** The example layer with a previous export at `published` that also holds a stale file,
 * no generated chrome, and `.leji/dist` as a relative link that climbs out of the
 * repository, enters the outside directory, steps back and names `published` again,
 * with the sentinel outside. The export judges its output path before it generates
 * anything, so a CLI that generated first would leave `.leji/viewer` in its tree. */
function distOutAndBack(dir: string): void {
   copyExample(dir);
   nodeRun(['export', '--out', 'published'], dir);
   fs.rmSync(path.join(dir, '.leji', 'viewer'), { recursive: true, force: true });
   fs.writeFileSync(path.join(dir, 'published', 'stale.txt'), 'from a previous export\n');
   fs.symlinkSync(`../../outside/../${path.basename(dir)}/published`, path.join(dir, '.leji', 'dist'));
   plantOutsideSentinel(dir);
}
/** The example layer, with no generated chrome, an empty `landing`, and `via-out` linked
 * out of the repository and back to it, with the sentinel outside. */
function outParentOutAndBack(dir: string): void {
   copyExample(dir);
   if (fs.existsSync(path.join(dir, '.leji', 'viewer'))) throw new Error('the example layer carries generated chrome');
   fs.mkdirSync(path.join(dir, 'landing'));
   fs.symlinkSync(`../outside/../${path.basename(dir)}/landing`, path.join(dir, 'via-out'));
   plantOutsideSentinel(dir);
}
/** Whether the disk takes `other`, another spelling, for the entry `name` in `dir`. Where it
 * does and where it does not are two outcomes, each alike in the three SDKs, so a scenario
 * over such a pair runs on every disk. */
function oneEntry(dir: string, name: string, other: string): boolean {
   const [a, b] = [name, other].map((n) => fs.lstatSync(path.join(dir, n), { bigint: true, throwIfNoEntry: false }));
   return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}
/** `.LEJI/mounts/other` stored under that spelling, holding one document. Where the disk
 * takes `.LEJI` for `.leji` it is the tool's private tree, else a folder of the team's. */
function storedLejiVariant(dir: string): void {
   fs.mkdirSync(path.join(dir, '.LEJI', 'mounts', 'other'), { recursive: true });
   fs.writeFileSync(path.join(dir, '.LEJI', 'mounts', 'other', 'held.md'), '# Held\n');
}
/** An empty repository holding {@link storedLejiVariant}, with `docs` linked into it. */
function docsLinkedIntoLejiVariant(dir: string): void {
   storedLejiVariant(dir);
   fs.symlinkSync('.LEJI/mounts/other', path.join(dir, 'docs'));
}
/** An empty repository with `docs` linked into a tree that is not there, named `.leji` with
 * characters a lookup can ignore: U+200B, U+00AD and U+FE0F. */
function docsLinkedIntoAbsentLejiVariant(dir: string): void {
   fs.symlinkSync('.l\u200be\u00adj\ufe0fi/mounts/other', path.join(dir, 'docs'));
}
/** A layer whose context root is the repository. */
function wholeRepository(dir: string): void {
   fs.writeFileSync(path.join(dir, 'boot-profile.md'), '# Boot\n');
   fs.writeFileSync(path.join(dir, 'map.md'), '# Map\n\n```leji-index\n- path: boot-profile.md\n```\n');
   fs.writeFileSync(
      path.join(dir, 'leji.json'),
      JSON.stringify({
         leji: '1.0',
         name: 'demo',
         rootPath: '.',
         bootProfilePath: 'boot-profile.md',
         categories: { domain: { indexes: ['map.md'] } },
         owners: { primary: { name: 'Team' } },
      }),
   );
}
/** The layer `base` makes, with `.leji/dist` a link to `target`. */
const distLinked =
   (base: (dir: string) => void, target: string) =>
   (dir: string): void => {
      base(dir);
      fs.mkdirSync(path.join(dir, '.leji', 'work'), { recursive: true });
      fs.symlinkSync(target, path.join(dir, '.leji', 'dist'));
   };
/** The layer `base` makes, with a file of its own in `.leji/dist`. */
const distOccupied =
   (base: (dir: string) => void) =>
   (dir: string): void => {
      base(dir);
      fs.mkdirSync(path.join(dir, '.leji', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.leji', 'dist', 'mine.txt'), 'mine\n');
   };
/** The whole-repository layer with `.leji/dist` linked to a folder of it that carries an
 * earlier export's index.html. */
function wholeRepositoryDistLinked(dir: string): void {
   distLinked(wholeRepository, '../notes')(dir);
   fs.mkdirSync(path.join(dir, 'notes'));
   fs.writeFileSync(path.join(dir, 'notes', 'index.html'), '<!--\n  Leji viewer (leji viewer build).\n');
}
/** The example layer holding {@link storedLejiVariant}. */
function exampleWithLejiVariant(dir: string): void {
   copyExample(dir);
   storedLejiVariant(dir);
}
/** The context root in another letter case, to a disk that folds it as Unicode does. */
const DOCS_VARIANT = 'doc\u017f';
/** The example layer whose context root carries an earlier export's index.html, so nothing
 * but the output rule keeps an export from clearing it. Where the disk holds
 * {@link DOCS_VARIANT} apart from it, that name is an earlier export of its own. */
function docsWithAnEarlierExport(dir: string): void {
   copyExample(dir);
   const index = '<!--\n  Leji viewer (leji viewer build).\n';
   fs.writeFileSync(path.join(dir, 'docs', 'index.html'), index);
   if (oneEntry(dir, 'docs', DOCS_VARIANT)) return;
   fs.mkdirSync(path.join(dir, DOCS_VARIANT));
   fs.writeFileSync(path.join(dir, DOCS_VARIANT, 'index.html'), index);
}
/** The same layer with `.leji/dist` linked to the context root. */
function distLinkedToDocs(dir: string): void {
   docsWithAnEarlierExport(dir);
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.symlinkSync('../docs', path.join(dir, '.leji', 'dist'));
}
/** The example layer whose context root is a link to itself, which no walk settles. */
function docsInALoop(dir: string): void {
   copyExample(dir);
   fs.renameSync(path.join(dir, 'docs'), path.join(dir, 'kept'));
   fs.symlinkSync('docs', path.join(dir, 'docs'));
}
/** An empty repository whose `.gitignore` is a symlink escaping the root: the ignore
 * line init merges goes through the chokepoint, so the write is refused and no layer
 * is scaffolded. */
function gitignoreSymlinkedOutside(dir: string): void {
   fs.symlinkSync(ESCAPE_TARGET, path.join(dir, '.gitignore'));
}
/** An empty repository whose `.gitignore` ends in a line that is not UTF-8: init appends
 * its line and keeps every other byte. */
function gitignoreNotUtf8(dir: string): void {
   fs.writeFileSync(path.join(dir, '.gitignore'), Buffer.concat([Buffer.from('node_modules/\n'), NOT_UTF8_LINE]));
}
/** Rewrite one file as a checkout that converts line endings hands it back: every LF
 * as CR LF, one character per byte so no other byte changes. */
function withCrlf(dir: string, rel: string): void {
   const abs = path.join(dir, rel);
   fs.writeFileSync(abs, fs.readFileSync(abs, 'latin1').replaceAll('\n', '\r\n'), 'latin1');
}
/** An empty directory whose `.gitignore` already holds the `.leji/` line, with CRLF:
 * the line is recognized, so no second one is appended. */
function gitignoreLejiLineCrlf(dir: string): void {
   fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\r\n.leji/\r\n');
}
/** An empty repository whose leji.json name is a dangling symlink: the exclusive
 * create judges the standing entry, so this is the already-exists refusal and the
 * link's destination is never created. */
function manifestNameDangling(dir: string): void {
   fs.symlinkSync('never-created.json', path.join(dir, 'leji.json'));
}
/** A seeded layer that binds `reviewer` to `rel`, with a profile standing there or not. */
function reviewerBoundTo(rel: string, stands: boolean): (dir: string) => void {
   return (dir) => {
      layerWithAgents(`  "agents": { "reviewer": ${JSON.stringify(rel)} },`)(dir);
      if (!stands) return;
      const core = fs.readFileSync(path.join(dir, 'docs', 'agents', 'core.md'), 'utf8');
      fs.writeFileSync(path.join(dir, rel), core.replace(/^(id|role): core$/gm, '$1: reviewer'));
   };
}
/** A seeded layer whose `leji.json` holds, in place of `from`, the bytes of the latin1
 * string `to`. */
function manifestWithBytes(from: string, to: string): (dir: string) => void {
   return (dir) => {
      layerWithAgents('  "agents": {},')(dir);
      const mp = path.join(dir, 'leji.json');
      fs.writeFileSync(mp, fs.readFileSync(mp, 'latin1').replace(from, to), 'latin1');
   };
}
/** A seeded layer whose agent profile name is a dangling symlink: both halves of the
 * binding are judged before either is written, so neither is. */
function agentProfileDangling(dir: string): void {
   seedLayer(dir);
   fs.mkdirSync(path.join(dir, 'docs', 'agents'), { recursive: true });
   fs.symlinkSync('never-created.md', path.join(dir, 'docs', 'agents', 'reviewer.md'));
}
/** A seeded layer whose agent-profiles directory is symlinked out of the repository. */
function agentProfilesDirOutside(dir: string): void {
   seedLayer(dir);
   fs.rmSync(path.join(dir, 'docs', 'agents'), { recursive: true, force: true });
   fs.symlinkSync(ESCAPE_DIR, path.join(dir, 'docs', 'agents'));
}
/** A seeded layer whose manifest is symlinked out of the repository, as `agent` meets
 * it: the manifest it would splice and write back is not inside the tree. */
function agentManifestOutside(dir: string): void {
   seedLayer(dir);
   fs.rmSync(path.join(dir, 'leji.json'), { force: true });
   fs.symlinkSync(ESCAPE_TARGET, path.join(dir, 'leji.json'));
}
/** The example layer with a standing entry at overview.md that is not a regular file:
 * the map is neither seeded through it nor refreshed from bytes read by pathname. */
function overviewStanding(plant: (abs: string) => void): (dir: string) => void {
   return (dir) => {
      copyExample(dir);
      const abs = path.join(dir, 'docs', 'overview.md');
      fs.rmSync(abs, { recursive: true, force: true });
      plant(abs);
   };
}
/** The example layer with an authored overview.md at the content root, plus a
 * document that is not in the map its markers still hold: the page the SDK reads is
 * stale, and the map it renders from the index is not. `plant` writes the page. */
function overviewAuthored(body: string): (dir: string) => void {
   return (dir) => {
      copyExample(dir);
      fs.writeFileSync(path.join(dir, 'docs', 'overview.md'), body);
      fs.writeFileSync(path.join(dir, 'docs', 'domain', 'pricing.md'), '# Pricing\n\nHow we price.\n');
   };
}
/** An authored page keeping the markers, with a stale map between them. */
const OVERVIEW_STALE_MAP =
   '# The layer\n\nIntro prose.\n\n<!-- leji:generated-map:start -->\n```mermaid\nflowchart LR\n  boot["🤖 Boot profile"]\n```\n<!-- leji:generated-map:end -->\n\nClosing prose.\n';
/** An authored page with no markers at all: nowhere to render the map. */
const OVERVIEW_NO_MARKERS = '# Fully custom\n\nNo markers here at all.\n';
/** The example layer whose overview.md was already seeded by a previous run: the
 * seed happens once, so this run must leave the page byte-identical. */
function overviewSeeded(dir: string): void {
   copyExample(dir);
   nodeRun(['viewer'], dir);
}
/** A layer claiming indexed whose changelog name is a dangling symlink: the seed's
 * exclusive create treats any standing entry as already present. */
function indexedDanglingChangelog(dir: string): void {
   indexedNoChangelog(dir);
   fs.symlinkSync('never-created.json', path.join(dir, 'docs', 'context-changelog.json'));
}
/** A seeded layer whose CI target is a dangling symlink, per provider: presence is
 * decided by the verified read, so the create never lands at the link's destination. */
function ciTargetDangling(rel: string): (dir: string) => void {
   return (dir) => {
      seedLayer(dir);
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.symlinkSync('never-created.yml', abs);
   };
}
/** An adopted repository whose vendor entrypoint is a dangling symlink: unverifiable
 * as a regular file inside the repository, so the wiring run treats it as absent. */
function adoptedWithDanglingEntrypoint(dir: string): void {
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
   nodeRun(['adopt', '--yes'], dir);
   fs.rmSync(path.join(dir, 'CLAUDE.md'), { force: true });
   fs.symlinkSync('never-created.md', path.join(dir, 'CLAUDE.md'));
}
/** The federated host whose private mounts role is symlinked into ANOTHER private
 * role: the store, cache entry and staging destinations go through the chokepoint, so
 * the projection is never materialized through the planted link. */
function mountsRoleAliasedIntoAnotherRole(dir: string): void {
   mountedFederatedHost(dir);
   fs.rmSync(path.join(dir, '.leji', 'mounts'), { recursive: true, force: true });
   fs.mkdirSync(path.join(dir, '.leji', 'work', 'planted'), { recursive: true });
   fs.symlinkSync(path.join('work', 'planted'), path.join(dir, '.leji', 'mounts'));
}
/** The same alias, pointing out of the repository. */
function mountsRoleAliasedOutside(dir: string): void {
   mountedFederatedHost(dir);
   fs.rmSync(path.join(dir, '.leji', 'mounts'), { recursive: true, force: true });
   fs.symlinkSync(ESCAPE_DIR, path.join(dir, '.leji', 'mounts'));
}

// --- `mounts update-pin` ------------------------------------------------------
// The pin move is the one federation command that WRITES the manifest, so these
// scenarios compare the written tree as closely as the output: a refusal must leave
// leji.json byte-identical in all three, and an update must change exactly the pin.

/** A managed store holding the pin and NO witness at all: the row-1 operand is
 * there and the row-2 walk finds nothing that resolves the ref. */
function storeWithoutWitness(dir: string): void {
   mountedFederatedHost(dir);
   fs.rmSync(path.join(dir, '.leji', 'mounts.local.json'));
   const sib = path.join(dir, 'sibling');
   const pin = git(sib, 'rev-parse', 'HEAD');
   const srcKey = sha256hex(ACME_SOURCE);
   const store = path.join(dir, '.leji', 'mounts', 'store', srcKey);
   fs.mkdirSync(store, { recursive: true });
   git(dir, 'init', '--bare', '-q', store);
   git(store, 'fetch', sib, `+${pin}:refs/leji-parity/pin-objects`);
   git(store, 'update-ref', `refs/leji-pin/v1/${srcKey}/${pin}`, pin);
   git(store, 'update-ref', '-d', 'refs/leji-parity/pin-objects');
   fs.rmSync(path.join(store, 'FETCH_HEAD'), { force: true });
}

/** The witness is one commit ahead of the pin, but the store holds both as shallow
 * roots: it can count, and cannot say whether one reaches the other. */
function managedShallowBehind(dir: string): void {
   mountedFederatedHost(dir);
   fs.rmSync(path.join(dir, '.leji', 'mounts.local.json'));
   const sib = path.join(dir, 'sibling');
   const pin = git(sib, 'rev-parse', 'HEAD');
   commitIn(sib, 'later.md');
   const srcKey = sha256hex(ACME_SOURCE);
   const store = path.join(dir, '.leji', 'mounts', 'store', srcKey);
   fs.mkdirSync(store, { recursive: true });
   git(dir, 'init', '--bare', '-q', store);
   git(sib, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
   git(
      store,
      'fetch',
      '--depth',
      '1',
      `file://${sib}`,
      `+refs/heads/main:refs/leji-witness/v1/${srcKey}/${sha256hex('refs/heads/main')}`,
   );
   git(store, 'fetch', '--depth', '1', `file://${sib}`, pin);
   git(store, 'update-ref', `refs/leji-pin/v1/${srcKey}/${pin}`, pin);
   fs.rmSync(path.join(store, 'FETCH_HEAD'), { force: true });
}

/** The declared source is a locator no test may reach, so `--fetch` scenarios route
 * it at git's own level. The mirror lives at one path for the whole run, in the run's
 * private directory and outside every capture's run directory: the scenario env is
 * built once, as the module loads, so it can name only a path every capture shares,
 * and the tree snapshot covers the run directory alone. Every capture rebuilds it from
 * its own sibling, whose commit ids the pinned dates make identical anyway. */
const UPDATE_PIN_SOURCE = path.join(runRoot, 'leji-parity-update-pin-source');
function publishUpdatePinSource(dir: string): void {
   fs.rmSync(UPDATE_PIN_SOURCE, { recursive: true, force: true });
   git(dir, 'clone', '-q', '--bare', path.join(dir, 'sibling'), UPDATE_PIN_SOURCE);
   git(UPDATE_PIN_SOURCE, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
}
/** The host resolves the pin through a hint only; the source is reachable. */
function fetchableHintOnly(dir: string): void {
   managedBehindHintOnly(dir);
   publishUpdatePinSource(dir);
}
/** `managedBehind` without the store: the witness moved on, and only the hint
 * resolves anything until `--fetch` establishes the managed store. */
function managedBehindHintOnly(dir: string): void {
   mountedFederatedHost(dir);
   commitIn(path.join(dir, 'sibling'), 'later.md');
}
/** No trackingRef declared at all, with a reachable source: `--fetch` has to
 * resolve the advertised default branch and report it. */
function fetchableWitnessless(dir: string): void {
   fetchableHintOnly(dir);
   const mp = path.join(dir, 'leji.json');
   fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace(/\s*"trackingRef": "refs\/heads\/main",\n/, '\n'));
}
/** The store already holds the pin, so retention succeeds without the network and
 * the witness refresh is the act that fails. */
function fetchUnreachableWithStore(dir: string): void {
   storeWithoutWitness(dir);
}
/**
 * The upstream rewrote its history: the commit the host pins sat on a branch that
 * is now deleted and pruned, while the source still advertises a target unrelated
 * to it (an orphan). The current-pin act is the one that fails, and it is the only
 * act with a route past it. Pruning is what makes the pin genuinely unavailable
 * (a pin the advertised target still reached would stay fetchable), so the
 * scaffold rewrites the ref graph before publishing the source.
 */
function fetchPinPrunedFromSource(dir: string): void {
   mountedFederatedHost(dir);
   pruneAndPublishPin(dir, rewriteSiblingToOrphanTarget(dir));
}
/** The rewrite both orphan-target scaffolds share: the commit the host pins moves
 * to a branch of its own and `main` becomes an unrelated orphan. Both ids are
 * returned, because the scaffolds prove the topology rather than assume it. */
function rewriteSiblingToOrphanTarget(dir: string): { pin: string; target: string } {
   const sib = path.join(dir, 'sibling');
   const pin = git(sib, 'rev-parse', 'HEAD');
   git(sib, 'branch', 'old');
   git(sib, 'checkout', '-q', '--orphan', 'rewritten');
   git(sib, 'rm', '-q', '-rf', '.');
   const target = commitIn(sib, 'rewritten.md');
   git(sib, 'checkout', '-q', '-B', 'main');
   git(sib, 'branch', '-D', 'rewritten');
   return { pin, target };
}
/**
 * Delete the pin's branch, prune it out of the repository, publish it as the
 * declared source, and then ASSERT the topology the scenarios depend on: the
 * source can no longer serve the pin, and what it still advertises on `main` is
 * the orphan target. A ref-graph regression that left the pin fetchable would
 * otherwise turn these scenarios into a different refusal that still passes
 * parity, so the scaffold throws before any capture runs.
 */
function pruneAndPublishPin(dir: string, ids: { pin: string; target: string }): void {
   const sib = path.join(dir, 'sibling');
   git(sib, 'branch', '-D', 'old');
   git(sib, 'reflog', 'expire', '--expire=now', '--all');
   git(sib, 'gc', '-q', '--prune=now');
   publishUpdatePinSource(dir);
   let served = true;
   try {
      git(UPDATE_PIN_SOURCE, 'cat-file', '-e', ids.pin);
   } catch {
      served = false;
   }
   if (served) throw new Error('orphan-target scaffold: the published source still serves the pin');
   const advertised = git(UPDATE_PIN_SOURCE, 'ls-remote', UPDATE_PIN_SOURCE, 'main');
   if (!advertised.startsWith(`${ids.target}\t`)) {
      throw new Error(`orphan-target scaffold: main advertises "${advertised}", not the orphan target ${ids.target}`);
   }
}
/**
 * The route the current-pin refusal advertises, set up end to end: a local hint
 * holding BOTH the old pin and the orphan target with complete ancestry (a clone
 * taken before the prune), no managed store at all, and a source that no longer
 * serves the pin. Offline, `--to <oid> --allow-non-fast-forward` moves the pin
 * through the hint; the same command with `--fetch` refuses at the current-pin
 * act. The pair is what makes the sentence in the refusal true.
 */
function hintHoldsBothPrunedSource(dir: string): void {
   mountedFederatedHost(dir);
   const ids = rewriteSiblingToOrphanTarget(dir);
   git(dir, 'clone', '-q', path.join(dir, 'sibling'), path.join(dir, 'hint'));
   fs.writeFileSync(
      path.join(dir, '.leji', 'mounts.local.json'),
      JSON.stringify({ mounts: { 'acme-product-context': { repo: 'hint' } } }) + '\n',
   );
   pruneAndPublishPin(dir, ids);
}
/** A reachable source that does not advertise the declared tracking ref: the pin is
 * already in the store, so the witness act is the only one left to fail. */
function fetchWithoutTrackingRef(dir: string): void {
   storeWithoutWitness(dir);
   publishUpdatePinSource(dir);
   patchMountField(dir, 'trackingRef', 'refs/heads/release');
}
/** `fetchableHintOnly` with the run directory a git repository of its own, the usual
 * layout for a context layer: the managed store's directory then sits inside that
 * repository's work tree. One commit, with the pinned identity and dates. */
function fetchableInsideRepository(dir: string): void {
   fetchableHintOnly(dir);
   fs.writeFileSync(path.join(dir, '.gitignore'), '.leji/\nsibling/\n');
   git(dir, 'init', '-q', '-b', 'main');
   git(dir, 'config', 'maintenance.auto', 'false');
   git(dir, 'add', '-A');
   git(dir, '-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'host');
}
/** `fetchableInsideRepository`, and beside the run directory, outside the captured tree,
 * a global git configuration holding the harness's identity and
 * `safe.bareRepository=explicit`, under which git refuses a bare repository it finds by
 * searching. The scenario's `envFor` names the file; the setup's own git does not read it. */
function fetchableInsideRepositoryBareExplicit(dir: string): void {
   fetchableInsideRepository(dir);
   fs.writeFileSync(
      path.join(path.dirname(dir), 'bare-repository-explicit.gitconfig'),
      `${fs.readFileSync(realEnv.GIT_CONFIG_GLOBAL, 'utf8')}[safe]\n  bareRepository = explicit\n`,
   );
}
/** `fetchableHintOnly`, and inside the run directory a repository of its own, `elsewhere`,
 * with one commit made with the pinned identity and dates: the repository the scenario's
 * inherited variables name. */
function fetchableBesideElsewhere(dir: string): void {
   fetchableHintOnly(dir);
   const elsewhere = path.join(dir, 'elsewhere');
   fs.mkdirSync(elsewhere);
   git(elsewhere, 'init', '-q', '-b', 'main');
   git(elsewhere, 'config', 'maintenance.auto', 'false');
   commitIn(elsewhere, 'elsewhere.md');
}
/** What the tree skips on both sides of the store's boundary: the host's refs and the
 * count of files under its `.git/objects`, then whether git, run in the store, takes it
 * for a repository of its own, and that repository's refs. Every value is the same in
 * the three captures, because the setup pins every commit. */
function snapshotHostAndStore(dir: string): string {
   const refs = (repo: string): string => git(repo, 'for-each-ref', '--format=%(refname)');
   let objects = 0;
   const count = (d: string): void => {
      for (const it of fs.readdirSync(d, { withFileTypes: true })) {
         if (it.isDirectory()) count(path.join(d, it.name));
         else objects++;
      }
   };
   count(path.join(dir, '.git', 'objects'));
   const store = path.join(dir, '.leji', 'mounts', 'store', sha256hex(ACME_SOURCE));
   const answer = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: store, env: parityGitEnv, encoding: 'utf8' });
   const own = answer.status === 0 && answer.stdout === '.\n';
   return [
      `=== the host's refs ===\n${refs(dir)}`,
      `=== files under the host's .git/objects ===\n${objects}`,
      `=== the store is a repository of its own ===\n${own}`,
      `=== the store's refs ===\n${own ? refs(store) : '(none)'}`,
   ].join('\n');
}
/** What the tree skips for `elsewhere` and the store: its refs, the count of files under
 * its `.git/objects` and its `core.bare`, then whether git, run in the store, takes it for
 * a repository of its own, that repository's refs, and whether the declared pin's commit
 * is in it. Every value is the same in the three captures, because the setup pins every
 * commit. */
function snapshotElsewhereAndStore(dir: string): string {
   const elsewhere = path.join(dir, 'elsewhere');
   const refs = (repo: string): string => git(repo, 'for-each-ref', '--format=%(refname)');
   let objects = 0;
   const count = (d: string): void => {
      for (const it of fs.readdirSync(d, { withFileTypes: true })) {
         if (it.isDirectory()) count(path.join(d, it.name));
         else objects++;
      }
   };
   count(path.join(elsewhere, '.git', 'objects'));
   const bare = spawnSync('git', ['config', '--get', 'core.bare'], {
      cwd: elsewhere,
      env: parityGitEnv,
      encoding: 'utf8',
   });
   const store = path.join(dir, '.leji', 'mounts', 'store', sha256hex(ACME_SOURCE));
   const answer = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: store, env: parityGitEnv, encoding: 'utf8' });
   const own = answer.status === 0 && answer.stdout === '.\n';
   const pin =
      own &&
      spawnSync('git', ['cat-file', '-e', `${declaredPin(dir)}^{commit}`], { cwd: store, env: parityGitEnv }).status ===
         0;
   return [
      `=== elsewhere's refs ===\n${refs(elsewhere)}`,
      `=== files under elsewhere's .git/objects ===\n${objects}`,
      `=== elsewhere's core.bare ===\n${bare.stdout.trim()}`,
      `=== the store is a repository of its own ===\n${own}`,
      `=== the store's refs ===\n${own ? refs(store) : '(none)'}`,
      `=== the declared pin's commit is in the store ===\n${pin}`,
   ].join('\n');
}
const UPDATE_PIN_FETCH_ENV = {
   GIT_CONFIG_COUNT: '1',
   GIT_CONFIG_KEY_0: `url.${UPDATE_PIN_SOURCE}.insteadOf`,
   GIT_CONFIG_VALUE_0: ACME_SOURCE,
};
const UPDATE_PIN_UNREACHABLE_ENV = {
   GIT_CONFIG_COUNT: '1',
   GIT_CONFIG_KEY_0: `url.${UPDATE_PIN_SOURCE}-never-created.insteadOf`,
   GIT_CONFIG_VALUE_0: ACME_SOURCE,
};

/** The witness tip the setup left on the sibling's main: what `--to` names. */
const siblingTip = (dir: string): string => git(path.join(dir, 'sibling'), 'rev-parse', 'refs/heads/main');
/** The commit the prepared manifest declares: what the current-pin act retains. */
function declaredPin(dir: string): string {
   const found = /"pin": "([0-9a-f]{40,64})"/.exec(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
   if (found === null) throw new Error('the prepared manifest declares no pin');
   return found[1];
}
const ABSENT_OID = 'f'.repeat(40);
const UP = ['mounts', 'update-pin', 'acme-product-context'];

const UPDATE_PIN_SCENARIOS_ENABLED = true;
const UPDATE_PIN_SCENARIOS: Scenario[] = [
   // --- the offline matrix ---
   { name: 'mounts update-pin (witness ahead, human)', mode: 'real', setup: managedBehind, args: UP },
   { name: 'mounts update-pin --json (witness ahead)', mode: 'real', setup: managedBehind, args: [...UP, '--json'] },
   {
      name: 'mounts update-pin --json (already the target)',
      mode: 'real',
      setup: managedUpToDate,
      args: [...UP, '--json'],
   },
   {
      name: 'mounts update-pin --json (diverged, refused)',
      mode: 'real',
      setup: managedDiverged,
      args: [...UP, '--json'],
   },
   {
      name: 'mounts update-pin --json (unrelated, refused)',
      mode: 'real',
      setup: managedUnrelated,
      args: [...UP, '--json'],
   },
   {
      name: 'mounts update-pin --json (no witness resolves)',
      mode: 'real',
      setup: storeWithoutWitness,
      args: [...UP, '--json'],
   },
   {
      name: 'mounts update-pin --json (no reachable pin)',
      mode: 'real',
      setup: unresolvedMount,
      args: [...UP, '--json'],
   },
   {
      name: 'mounts update-pin --json (shallow store, ancestry incomplete)',
      mode: 'real',
      setup: managedShallowBehind,
      args: [...UP, '--json'],
   },
   {
      name: 'mounts update-pin --json (no trackingRef, offline)',
      mode: 'real',
      setup: witnesslessMount,
      args: [...UP, '--json'],
   },
   {
      name: 'mounts update-pin --json (unknown mount)',
      mode: 'real',
      setup: managedBehind,
      args: ['mounts', 'update-pin', 'no-such-mount', '--json'],
   },
   {
      name: 'mounts update-pin --json (--dry-run writes nothing)',
      mode: 'real',
      setup: managedBehind,
      args: [...UP, '--dry-run', '--json'],
   },
   // --- an explicit target, and the narrow override ---
   {
      name: 'mounts update-pin --json (--to a held descendant)',
      mode: 'real',
      setup: managedBehind,
      args: [...UP, '--json', '--to'],
      extraArgs: (dir) => [siblingTip(dir)],
   },
   {
      name: 'mounts update-pin --json (--to=<oid>, the attached spelling)',
      mode: 'real',
      setup: managedBehind,
      args: [...UP, '--json'],
      extraArgs: (dir) => [`--to=${siblingTip(dir)}`],
   },
   {
      name: 'mounts update-pin --json (--to nothing holds)',
      mode: 'real',
      setup: managedBehind,
      args: [...UP, '--json', '--to', ABSENT_OID],
   },
   {
      name: 'mounts update-pin --json (--to + --allow-non-fast-forward on a diverged pin)',
      mode: 'real',
      setup: managedDiverged,
      args: [...UP, '--json', '--allow-non-fast-forward', '--to'],
      extraArgs: (dir) => [siblingTip(dir)],
   },
   {
      // A dry run still exercises the override: same warning, same override:true,
      // and the manifest is byte-identical in all three.
      name: 'mounts update-pin --json (--dry-run with the non-fast-forward override)',
      mode: 'real',
      setup: managedDiverged,
      args: [...UP, '--json', '--dry-run', '--allow-non-fast-forward', '--to'],
      extraArgs: (dir) => [siblingTip(dir)],
   },
   // --- `--fetch`: the declared source, and nothing else ---
   {
      name: 'mounts update-pin --json (--fetch establishes the managed comparison)',
      mode: 'real',
      setup: fetchableHintOnly,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   {
      name: 'mounts update-pin --json (--fetch, an entry standing at leji.json.leji-tmp is left alone)',
      mode: 'real',
      setup: (dir) => {
         fetchableHintOnly(dir);
         fs.symlinkSync('leji.json', path.join(dir, 'leji.json.leji-tmp'));
      },
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   {
      name: 'mounts update-pin --json (--fetch --dry-run: the store acts happen, the rewrite does not)',
      mode: 'real',
      setup: fetchableHintOnly,
      args: [...UP, '--fetch', '--dry-run', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   {
      name: 'mounts update-pin --json (--fetch resolves the advertised default ref)',
      mode: 'real',
      setup: fetchableWitnessless,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   {
      name: 'mounts update-pin --json (--fetch cannot retain the current pin, refused)',
      mode: 'real',
      setup: unresolvedMount,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_UNREACHABLE_ENV,
   },
   {
      name: 'mounts update-pin --json (--fetch cannot refresh the witness, refused)',
      mode: 'real',
      setup: fetchUnreachableWithStore,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_UNREACHABLE_ENV,
   },
   // --- which act failed, and the route past the one that has one ---
   {
      name: 'mounts update-pin --json (--fetch, the source no longer serves the current pin)',
      mode: 'real',
      setup: fetchPinPrunedFromSource,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   {
      // The same refusal for a person: one line, the route, and the act.
      name: 'mounts update-pin (--fetch, the source no longer serves the current pin, human)',
      mode: 'real',
      setup: fetchPinPrunedFromSource,
      args: [...UP, '--fetch'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   {
      name: 'mounts update-pin --json (--fetch, the target cannot be retained by a ref)',
      mode: 'real',
      setup: fetchableHintOnly,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
      envFor: (dir) => ({ LEJI_TEST_FAIL_PIN_REF: siblingTip(dir) }),
   },
   {
      // One hook, aimed at the other act: the same rule id, a different act, and a
      // route only this one has.
      name: 'mounts update-pin --json (--fetch, the current pin cannot be retained by a ref)',
      mode: 'real',
      setup: fetchableHintOnly,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
      envFor: (dir) => ({ LEJI_TEST_FAIL_PIN_REF: declaredPin(dir) }),
   },
   {
      name: 'mounts update-pin --json (--fetch, the source does not advertise the tracking ref)',
      mode: 'real',
      setup: fetchWithoutTrackingRef,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   {
      // The store's directory inside the repository that holds the layer: the fetch lands
      // in a bare store at its own path, and the host keeps its one branch.
      name: "mounts update-pin --fetch --json (a layer inside a git repository: the host's .git and the store's shape)",
      mode: 'real',
      setup: fetchableInsideRepository,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
      alsoSnapshot: snapshotHostAndStore,
   },
   {
      // The same layout with git's safe.bareRepository=explicit in the global
      // configuration: the store is filled and read, and the host keeps its one branch.
      name: "mounts update-pin --fetch --json (git's safe.bareRepository=explicit: the store is filled and read)",
      mode: 'real',
      setup: fetchableInsideRepositoryBareExplicit,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
      envFor: (dir) => ({ GIT_CONFIG_GLOBAL: path.join(path.dirname(dir), 'bare-repository-explicit.gitconfig') }),
      alsoSnapshot: snapshotHostAndStore,
   },
   {
      // Variables a parent can hand the run name another repository: the fetch fills the
      // store, and that repository keeps its one commit, its objects and its configuration.
      name: "mounts update-pin --fetch --json (inherited GIT_DIR, GIT_COMMON_DIR, GIT_OBJECT_DIRECTORY and GIT_ALTERNATE_OBJECT_DIRECTORIES naming another repository: that repository and the store's shape)",
      mode: 'real',
      setup: fetchableBesideElsewhere,
      args: [...UP, '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
      envFor: (dir) => {
         const gitDir = path.join(dir, 'elsewhere', '.git');
         return {
            GIT_DIR: gitDir,
            GIT_COMMON_DIR: gitDir,
            GIT_OBJECT_DIRECTORY: path.join(gitDir, 'objects'),
            GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(gitDir, 'objects'),
         };
      },
      alsoSnapshot: snapshotElsewhereAndStore,
   },
   {
      // The best-effort command over the same source: the finding names the act, the
      // outcome row is the row it has always been.
      name: 'mounts hydrate --json (--fetch, the source no longer serves the current pin)',
      mode: 'real',
      setup: fetchPinPrunedFromSource,
      args: ['mounts', 'hydrate', '--fetch', '--json'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   // --- the route the current-pin refusal advertises, both halves ---
   {
      // Offline, through a hint that holds both operands: the move the refusal says
      // is still available, with the manifest rewrite compared in the tree.
      name: 'mounts update-pin --json (--to + --allow-non-fast-forward through a hint, no --fetch)',
      mode: 'real',
      setup: hintHoldsBothPrunedSource,
      args: [...UP, '--json', '--allow-non-fast-forward', '--to'],
      extraArgs: (dir) => [siblingTip(dir)],
   },
   {
      // The same command, the same hint, with `--fetch`: the source is asked for the
      // current pin first, and that is the act that fails.
      name: 'mounts update-pin --json (--to + --allow-non-fast-forward with --fetch, refused at the current pin)',
      mode: 'real',
      setup: hintHoldsBothPrunedSource,
      args: [...UP, '--fetch', '--json', '--allow-non-fast-forward', '--to'],
      extraArgs: (dir) => [siblingTip(dir)],
      env: UPDATE_PIN_FETCH_ENV,
   },
   // --- the command surface: every rejection, in all three ---
   { name: 'mounts update-pin (missing name)', mode: 'real', setup: managedBehind, args: ['mounts', 'update-pin'] },
   { name: 'mounts update-pin (surplus positional)', mode: 'real', setup: managedBehind, args: [...UP, 'extra'] },
   {
      name: 'mounts update-pin --allow-non-fast-forward alone (reject)',
      mode: 'real',
      setup: managedBehind,
      args: [...UP, '--allow-non-fast-forward'],
   },
   { name: 'mounts update-pin --to xyz (reject)', setup: seedLayer, args: [...UP, '--to', 'xyz'] },
   { name: 'mounts update-pin --to (missing value)', setup: seedLayer, args: [...UP, '--to'] },
   {
      name: 'mounts update-pin --to (an abbreviated id, reject)',
      setup: seedLayer,
      args: [...UP, '--to', '7d3f2a19c4e8'],
   },
   { name: 'mounts update-pin --to (uppercase hex, reject)', setup: seedLayer, args: [...UP, '--to', 'A'.repeat(40)] },
   { name: 'mounts update-pin --to (41 hex, reject)', setup: seedLayer, args: [...UP, '--to', '0'.repeat(41)] },
   {
      name: 'mounts update-pin --to (64 hex, accepted shape)',
      mode: 'real',
      setup: managedBehind,
      args: [...UP, '--json', '--to', '0'.repeat(64)],
   },
   { name: 'mounts update-pin --endpoint (reject)', setup: seedLayer, args: [...UP, '--endpoint', 'x'] },
   { name: 'mounts update-pin --check-integrity (reject)', setup: seedLayer, args: [...UP, '--check-integrity'] },
   { name: 'mounts status --to (reject)', setup: seedLayer, args: ['mounts', 'status', '--to', '0'.repeat(40)] },
   {
      name: 'mounts status --allow-non-fast-forward (reject)',
      setup: seedLayer,
      args: ['mounts', 'status', '--allow-non-fast-forward'],
   },
   // The sub-guard's accepted and rejected spellings, in one place.
   { name: 'mounts update-pin --help', setup: seedLayer, args: ['mounts', 'update-pin', '--help'] },
   { name: 'mounts updatepin (reject)', setup: seedLayer, args: ['mounts', 'updatepin', 'x'] },
   { name: 'mounts update-pins (reject)', setup: seedLayer, args: ['mounts', 'update-pins', 'x'] },
   { name: 'mounts Update-Pin (reject)', setup: seedLayer, args: ['mounts', 'Update-Pin', 'x'] },
   { name: 'mounts update (reject)', setup: seedLayer, args: ['mounts', 'update', 'x'] },
   { name: 'mounts (bare, reject)', setup: seedLayer, args: ['mounts'] },
];

/**
 * Planted dependency roots for the `detect` ecosystem scenarios. Each is one of
 * the miniature repositories `fixtures/ecosystem/` pins, planted here so that the
 * three CLIs are compared on the same human line and the same `--json` block:
 * the fixtures pin what the report SAYS, these pin that all three say it
 * identically. Lockfiles are presence-only, so every one of them is empty.
 */
const ECOSYSTEM_ROOTS: { name: string; plant: (dir: string) => void }[] = [
   {
      name: 'npm lockfile, CLI declared',
      plant: (d) => {
         fs.writeFileSync(
            path.join(d, 'package.json'),
            '{\n  "name": "demo",\n  "devDependencies": { "@leji-org/leji": "^1" }\n}\n',
         );
         fs.writeFileSync(path.join(d, 'package-lock.json'), '');
      },
   },
   {
      name: 'pnpm lockfile, CLI undeclared',
      plant: (d) => {
         fs.writeFileSync(path.join(d, 'package.json'), '{\n  "name": "demo"\n}\n');
         fs.writeFileSync(path.join(d, 'pnpm-lock.yaml'), '');
      },
   },
   {
      name: 'uv',
      plant: (d) => {
         fs.writeFileSync(path.join(d, 'pyproject.toml'), '[project]\nname = "demo"\nversion = "0.1.0"\n');
         fs.writeFileSync(path.join(d, 'uv.lock'), '');
      },
   },
   {
      name: 'go 1.24, tool declared',
      plant: (d) =>
         fs.writeFileSync(
            path.join(d, 'go.mod'),
            'module example.com/demo\n\ngo 1.24.0\n\ntool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n',
         ),
   },
   {
      name: 'two Node lockfiles',
      plant: (d) => {
         fs.writeFileSync(path.join(d, 'package.json'), '{\n  "name": "demo"\n}\n');
         fs.writeFileSync(path.join(d, 'package-lock.json'), '');
         fs.writeFileSync(path.join(d, 'yarn.lock'), '');
      },
   },
   {
      name: 'Node and Python',
      plant: (d) => {
         fs.writeFileSync(path.join(d, 'package.json'), '{\n  "name": "demo"\n}\n');
         fs.writeFileSync(path.join(d, 'package-lock.json'), '');
         fs.writeFileSync(path.join(d, 'pyproject.toml'), '[project]\nname = "demo"\nversion = "0.1.0"\n');
         fs.writeFileSync(path.join(d, 'uv.lock'), '');
      },
   },
   { name: 'no manifest', plant: () => {} },
];

const ECOSYSTEM_SCENARIOS: Scenario[] = ECOSYSTEM_ROOTS.flatMap((root) => [
   { name: `detect --json (${root.name})`, setup: root.plant, args: ['detect', '--json'] },
   { name: `detect (${root.name})`, setup: root.plant, args: ['detect'] },
]);

/**
 * The declaration step over the same planted roots. `--yes` is never a consent, so
 * no package manager runs in any of these: what is compared is the block all three
 * SDKs print, the plan-then-block order under `--dry-run`, and the single `--json`
 * document. A divergence here is a divergence in the words an adopter is told to
 * run, which is the whole contract of the step.
 */
/** `adopt` reaches the same declaration step as `init`, from a repository that
 * already has docs: same block, same suppression under `--json`, and it must not
 * diverge between the two commands or across the SDKs. */
const ADOPT_SCENARIOS: Scenario[] = ECOSYSTEM_ROOTS.flatMap((root) => {
   const setup = (d: string): void => {
      fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(d, 'docs', 'README.md'), '# Docs\n');
      root.plant(d);
   };
   return [
      { name: `adopt --yes (${root.name})`, setup, args: ['adopt', '--yes'] },
      { name: `adopt --yes --json (${root.name})`, setup, args: ['adopt', '--yes', '--json'] },
   ];
});

const DEPENDENCY_SCENARIOS: Scenario[] = ECOSYSTEM_ROOTS.flatMap((root) => [
   {
      name: `init --yes (${root.name})`,
      setup: root.plant,
      args: ['init', '--yes', '--name', 'demo-context'],
   },
   {
      name: `init --yes --dry-run (${root.name})`,
      setup: root.plant,
      args: ['init', '--yes', '--dry-run', '--name', 'demo-context'],
   },
   {
      name: `init --yes --json (${root.name})`,
      setup: root.plant,
      args: ['init', '--yes', '--json', '--name', 'demo-context'],
   },
]);

/**
 * `leji ci` over planted roots, for every provider. What is compared is the
 * generated bytes (the file tree is part of every capture), the action reported,
 * and the ownership decision: an owned legacy file is upgraded, a foreign one is
 * left alone with a snippet. Nothing here runs a package manager or a CI tool.
 */
const CI_ROOTS: { name: string; plant: (dir: string) => void }[] = [
   {
      name: 'pnpm declared + locked',
      plant: (d) => {
         fs.writeFileSync(path.join(d, 'package.json'), '{\n  "devDependencies": { "@leji-org/leji": "^1" }\n}\n');
         fs.writeFileSync(path.join(d, 'pnpm-lock.yaml'), '');
      },
   },
   {
      name: 'npm declared + locked',
      plant: (d) => {
         fs.writeFileSync(path.join(d, 'package.json'), '{\n  "devDependencies": { "@leji-org/leji": "^1" }\n}\n');
         fs.writeFileSync(path.join(d, 'package-lock.json'), '');
      },
   },
   {
      name: 'uv declared + locked',
      plant: (d) => {
         fs.writeFileSync(
            path.join(d, 'pyproject.toml'),
            '[project]\nname = "demo"\nversion = "0.1.0"\ndependencies = ["leji"]\n',
         );
         fs.writeFileSync(path.join(d, 'uv.lock'), '');
      },
   },
   {
      name: 'go 1.24 tool declared',
      plant: (d) =>
         fs.writeFileSync(
            path.join(d, 'go.mod'),
            'module example.com/demo\n\ngo 1.24.0\n\ntool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n',
         ),
   },
   {
      name: 'undeclared',
      plant: (d) => {
         fs.writeFileSync(path.join(d, 'package.json'), '{\n  "name": "demo"\n}\n');
         fs.writeFileSync(path.join(d, 'package-lock.json'), '');
      },
   },
   { name: 'no manifest', plant: () => {} },
];

const CI_PROVIDER_NAMES = ['github', 'gitlab', 'circleci', 'azure'] as const;

/** Where each provider's generated artifact lives, and what an existing file at
 * that path can be. Ownership is provider-scoped, so every plant has to be too: a
 * legacy GitHub workflow sitting at the Azure path is a FOREIGN file there. */
const CI_TARGET: Record<(typeof CI_PROVIDER_NAMES)[number], string> = {
   github: '.github/workflows/leji.yml',
   gitlab: '.gitlab-ci.yml',
   circleci: '.circleci/config.yml',
   azure: '.azure-pipelines/leji.yml',
};

function writeAt(dir: string, rel: string, body: string): void {
   const abs = path.join(dir, rel);
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   fs.writeFileSync(abs, body);
}

function goldenBytes(name: string): string {
   return fs.readFileSync(path.join(repoRoot, 'fixtures', 'ci-goldens', name), 'utf8');
}

/** A repository that declares the CLI, so the upgrade lands on a manager job that
 * differs from whatever was standing there. */
function declaredPnpm(d: string): void {
   fs.writeFileSync(path.join(d, 'package.json'), '{\n  "devDependencies": { "@leji-org/leji": "^1" }\n}\n');
   fs.writeFileSync(path.join(d, 'pnpm-lock.yaml'), '');
}

/** Ownership scenarios, per provider: what leji generated in 1.3.x or 1.4.0 is upgraded;
 * what someone else wrote is never touched. GitLab owns a marked block inside a
 * shared file, so its two cases are a foreign pipeline WITH our block (merged in
 * place) and a foreign pipeline without one (block appended). */
const CI_OWNERSHIP_SCENARIOS: Scenario[] = CI_PROVIDER_NAMES.flatMap((provider) => {
   const owned: Scenario =
      provider === 'gitlab'
         ? {
              name: 'ci --provider gitlab (foreign job plus our block)',
              setup: (d) => {
                 seedLayer(d);
                 declaredPnpm(d);
                 writeAt(
                    d,
                    CI_TARGET.gitlab,
                    'stages:\n  - test\n\ntheirs:\n  stage: test\n  script:\n    - echo mine\n\n' +
                       goldenBytes('gitlab-node-fallback.yml'),
                 );
              },
              args: ['ci', '--provider', 'gitlab'],
           }
         : {
              name: `ci --provider ${provider} (legacy owned file at its own path)`,
              setup: (d) => {
                 seedLayer(d);
                 declaredPnpm(d);
                 writeAt(d, CI_TARGET[provider], goldenBytes(`legacy-1.3-${provider}-fallback.yml`));
              },
              args: ['ci', '--provider', provider],
           };
   const foreign: Scenario = {
      name: `ci --provider ${provider} (foreign file at its own path)`,
      setup: (d) => {
         seedLayer(d);
         declaredPnpm(d);
         writeAt(
            d,
            CI_TARGET[provider],
            provider === 'gitlab'
               ? 'stages:\n  - test\ntheirs:\n  script:\n    - echo mine\n'
               : 'name: someone-elses-pipeline\n',
         );
      },
      args: ['ci', '--provider', provider],
   };
   // A file another provider's generator wrote is foreign here: same bytes, wrong
   // path, never replaced.
   const crossed: Scenario[] =
      provider === 'gitlab'
         ? []
         : [
              {
                 name: `ci --provider ${provider} (another provider's legacy bytes at this path)`,
                 setup: (d) => {
                    seedLayer(d);
                    declaredPnpm(d);
                    const other = provider === 'github' ? 'circleci' : 'github';
                    writeAt(d, CI_TARGET[provider], goldenBytes(`legacy-1.3-${other}-local.yml`));
                 },
                 args: ['ci', '--provider', provider],
              },
           ];
   // The 1.4.0 shape, whose pins differ from the current job's, is recognized too.
   const owned14: Scenario[] =
      provider === 'gitlab'
         ? []
         : [
              {
                 name: `ci --provider ${provider} (1.4 owned file at its own path)`,
                 setup: (d) => {
                    seedLayer(d);
                    declaredPnpm(d);
                    writeAt(d, CI_TARGET[provider], goldenBytes(`legacy-1.4-${provider}-node-fallback.yml`));
                 },
                 args: ['ci', '--provider', provider],
              },
           ];
   return [owned, ...owned14, foreign, ...crossed];
});

const CI_SCENARIOS: Scenario[] = CI_ROOTS.flatMap((root) =>
   CI_PROVIDER_NAMES.map((provider) => ({
      name: `ci --provider ${provider} (${root.name})`,
      setup: (d: string) => {
         seedLayer(d);
         root.plant(d);
      },
      args: ['ci', '--provider', provider],
   })),
);

/** `ci --hooks` needs a real git repository, so it runs in the real-env mode the
 * git-backed scenarios use. The hook body carries the detected runner. */
const CI_HOOK_SCENARIOS: Scenario[] = [
   {
      name: 'ci --hooks (pnpm declared)',
      mode: 'real',
      setup: (d) => {
         gitInitSeeded(d);
         fs.writeFileSync(path.join(d, 'package.json'), '{\n  "devDependencies": { "@leji-org/leji": "^1" }\n}\n');
         fs.writeFileSync(path.join(d, 'pnpm-lock.yaml'), '');
      },
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (go tool declared)',
      mode: 'real',
      setup: (d) => {
         gitInitSeeded(d);
         fs.writeFileSync(
            path.join(d, 'go.mod'),
            'module example.com/demo\n\ngo 1.24.0\n\ntool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n',
         );
      },
      args: ['ci', '--hooks'],
   },
];

// --- `leji start` preflight (fixtures/start-preflight) ------------------------
// Each case is ONE argv over a seeded root: the state is set up, the CLI reports it,
// and the three SDKs must print the same bytes. No case is a multi-step harness and
// no case is produced by one CLI for the others; the "after fixes" state is seeded
// like every other one. Every run gets a PATH of its OWN stubs plus git, so what the
// probe and host detection find is exactly what the case declares and never whatever
// the machine running the suite has installed.

/** A stub directory: one `sh` script per name, plus a link to the real git. */
function startStubs(spec: Record<string, string>): string {
   const dir = mkAbs('leji-parity-start-');
   for (const [name, body] of Object.entries(spec)) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
   }
   fs.symlinkSync(path.join(gitDir(), 'git'), path.join(dir, 'git'));
   return dir;
}

const VERSION_STUB = 'echo 1.4.0';
const OLD_VERSION_STUB = 'echo 0.9.3';
/** A shim that prints its version and exits while a process it started still holds its
 * stdout. That process writes a newline a second to it, so its first write after the
 * CLI has let go of the pipe ends it (by SIGPIPE, or by the failed write where the
 * signal is ignored); nothing ends it by process id. Its 30 turns outlast the probe's
 * 10 s deadline. `/bin/sleep` is named by its path because the probe's PATH holds only
 * the Node directory. */
const HOLDER_VERSION_STUB =
   'echo 1.4.0\n( i=0; while [ $i -lt 30 ] && /bin/sleep 1; do echo || exit 0; i=$((i+1)); done ) &\nexit 0';
/** The same shim, exiting 3. */
const HOLDER_FAILING_STUB =
   'echo 1.4.0\n( i=0; while [ $i -lt 30 ] && /bin/sleep 1; do echo || exit 0; i=$((i+1)); done ) &\nexit 3';

/** The bin shim a Node package manager's install puts in the tree. The `cli` probe
 * executes this file directly and never asks a package manager to run a script for it,
 * so a declared Node fixture answers through this and through nothing else. */
function installNodeBin(dir: string, body: string): void {
   const binDir = path.join(dir, 'node_modules', '.bin');
   fs.mkdirSync(binDir, { recursive: true });
   fs.writeFileSync(path.join(binDir, 'leji'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** The CLI resolves and answers; one host is on PATH and reports the server as
 * unregistered. The ordinary joiner state. `leji` here is the AMBIENT binary, what an
 * undeclared repository reaches; a declared Node repository answers through its own
 * installed shim instead, which the setup writes into the tree. */
const STUBS_RESOLVABLE = startStubs({ leji: VERSION_STUB, claude: 'exit 1' });
/** Nothing answers: every probe fails closed. */
const STUBS_UNRESOLVABLE = startStubs({ claude: 'exit 1' });
/** A resolvable CLI older than the minimum for the layer's spec line. */
const STUBS_OLD = startStubs({ leji: OLD_VERSION_STUB, claude: 'exit 1' });
/** Two launchable hosts, neither reporting the server registered, and no `--agent`: the
 * unresolved MCP row, unless the tree commits a registration. */
const STUBS_TWO_HOSTS = startStubs({ leji: VERSION_STUB, claude: 'exit 1', codex: 'exit 1' });
/** Two launchable hosts and no `--agent`, with the registrations the rows infer from. */
const STUBS_TWO_ONE_REGISTERED = startStubs({ leji: VERSION_STUB, claude: 'exit 0', codex: 'exit 1' });
const STUBS_TWO_BOTH_REGISTERED = startStubs({ leji: VERSION_STUB, claude: 'exit 0', codex: 'exit 0' });
/** The state after the personal fixes: the host reports the server registered. */
const STUBS_REGISTERED = startStubs({ leji: VERSION_STUB, claude: 'exit 0' });
/** A host that answers its version at once and never its registration query. The query
 * outlasts its 10 s bound and ends by itself after 60, so nothing here holds the run. The
 * comparison fails when one CLI waits for it and another does not. It passes when all
 * three wait, which each SDK's own tests of the bound catch. */
const STUBS_QUERY_HANGS = startStubs({
   leji: VERSION_STUB,
   claude: '[ "$1" = mcp ] && exec /bin/sleep 60\necho 1.0.0',
});
/** The Python and Go variants, where the runner is the manager's own. */
const STUBS_UV = startStubs({ uv: VERSION_STUB, leji: VERSION_STUB, claude: 'exit 1' });
const STUBS_GO = startStubs({ go: VERSION_STUB, leji: VERSION_STUB, claude: 'exit 1' });

/** One seeded root from `fixtures/start-preflight/`, committed, with the state a
 * committed fixture cannot carry: the installed Node bin shim (`node_modules` is not
 * committable), the git-side hooks configuration, and an installed clone hook. Every
 * one of them is written statically, by a file copy or a `git config`, never by running
 * a CLI, so no implementation ever produces another's input. */
function preflightFixture(
   name: string,
   after?: (dir: string) => void,
   shim: string | null = VERSION_STUB,
): (dir: string) => void {
   return (dir) => {
      fs.cpSync(path.join(repoRoot, 'fixtures', 'start-preflight', name), dir, { recursive: true });
      const pkg = path.join(dir, 'package.json');
      if (shim !== null && fs.existsSync(pkg) && fs.readFileSync(pkg, 'utf8').includes('@leji-org/leji')) {
         installNodeBin(dir, shim);
      }
      const git = (...a: string[]): void => {
         execFileSync('git', a, { cwd: dir, env: { ...realEnv, GIT_DIR: undefined }, stdio: 'ignore' });
      };
      git('init', '-q');
      git('add', '-A');
      git('-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'seed');
      after?.(dir);
   };
}

/** `core.hooksPath` pointing at a directory inside the working tree: husky's, or a
 * plain `githooks/`. Both are committed state, so both are shared gaps. */
function hooksPathAt(value: string): (dir: string) => void {
   return (dir) => execFileSync('git', ['config', 'core.hooksPath', value], { cwd: dir, stdio: 'ignore' });
}

/** The clone hook already installed. The bytes come from the committed golden the CI
 * generator is checked against, copied in as a file: the "after the fixes" state is
 * seeded like every other one, never produced by running one CLI for the other two. */
function installedHook(dir: string): void {
   const hooks = path.join(dir, '.git', 'hooks');
   fs.mkdirSync(hooks, { recursive: true });
   const target = path.join(hooks, 'pre-commit');
   fs.copyFileSync(path.join(repoRoot, 'fixtures', 'ci-goldens', 'hook-npm.sh'), target);
   fs.chmodSync(target, 0o755);
}

/** `core.hooksPath githooks`, its committed pre-commit replaced by these bytes. */
function committedHookAt(body: () => string): (dir: string) => void {
   return (dir) => {
      hooksPathAt('githooks')(dir);
      writeAt(dir, 'githooks/pre-commit', body());
   };
}

/** A pre-commit of the clone's own in `.git/hooks`, which leji did not write. */
function cloneHookOfItsOwn(dir: string): void {
   writeAt(dir, '.git/hooks/pre-commit', '#!/bin/sh\necho mine\n');
   fs.chmodSync(path.join(dir, '.git', 'hooks', 'pre-commit'), 0o755);
}

/** Enabled with the Go and Python ports: the definitions were the contract, and all
 * three implementations now satisfy it. */
const START_PREFLIGHT_SCENARIOS_ENABLED = true;

/** One state, both output modes: the human block and the machine document. */
function startCases(name: string, setup: (dir: string) => void, stubs: string): Scenario[] {
   return [
      { name: `start (${name})`, mode: 'real', setup, args: ['start'], env: { PATH: stubs } },
      { name: `start --json (${name})`, mode: 'real', setup, args: ['start', '--json'], env: { PATH: stubs } },
   ];
}

/** The same state through `leji doctor`: the report start prints, with no launch. */
function doctorCases(name: string, setup: (dir: string) => void, stubs: string): Scenario[] {
   return [
      { name: `doctor (${name})`, mode: 'real', setup, args: ['doctor'], env: { PATH: stubs } },
      { name: `doctor --json (${name})`, mode: 'real', setup, args: ['doctor', '--json'], env: { PATH: stubs } },
   ];
}

/** Every seeded state; each runs through both `start` and `doctor`, in both modes. */
const START_PREFLIGHT_STATES: [string, (dir: string) => void, string][] = [
   ['declared, resolvable', preflightFixture('node-declared'), STUBS_RESOLVABLE],
   // No installed shim at all: the row says the CLI is not installed here, and no
   // package manager is invoked to find out.
   ['declared, not installed', preflightFixture('node-declared', undefined, null), STUBS_UNRESOLVABLE],
   // Installed, but the shim itself fails: the same fail-closed row, one step later.
   ['declared, unresolvable', preflightFixture('node-declared', undefined, 'exit 1'), STUBS_UNRESOLVABLE],
   ['declared, below the spec line minimum', preflightFixture('node-declared', undefined, OLD_VERSION_STUB), STUBS_OLD],
   // The shim answers and exits while a process it started still holds its output: the
   // row is the shim's own exit, in both directions.
   [
      'declared, a process left holding the output',
      preflightFixture('node-declared', undefined, HOLDER_VERSION_STUB),
      STUBS_UNRESOLVABLE,
   ],
   [
      'declared, a process left holding the output, exit 3',
      preflightFixture('node-declared', undefined, HOLDER_FAILING_STUB),
      STUBS_UNRESOLVABLE,
   ],
   ['undeclared', preflightFixture('node-undeclared'), STUBS_RESOLVABLE],
   ['several hosts, none registered', preflightFixture('node-declared'), STUBS_TWO_HOSTS],
   ['several hosts, Claude Code registered', preflightFixture('node-declared'), STUBS_TWO_ONE_REGISTERED],
   ['several hosts, both registered', preflightFixture('node-declared'), STUBS_TWO_BOTH_REGISTERED],
   // The committed `.mcp.json` names the server, so it registers Claude Code although
   // its query fails: the MCP row is `ok` here and in the next state, deliberately.
   ['several hosts, .mcp.json committed', preflightFixture('node-mcp-json'), STUBS_TWO_HOSTS],
   ['.mcp.json present', preflightFixture('node-mcp-json'), STUBS_RESOLVABLE],
   ['hook shared via husky', preflightFixture('husky', hooksPathAt('.husky/_')), STUBS_RESOLVABLE],
   ['hooksPath inside the worktree', preflightFixture('githooks', hooksPathAt('githooks')), STUBS_RESOLVABLE],
   // The committed hook's bytes are written by the state itself, after the commit: the
   // block copied from its golden, the gates written out by hand, a Python hook.
   [
      'hooksPath inside the worktree, the block merged',
      preflightFixture(
         'githooks',
         committedHookAt(() => `#!/bin/sh\n${goldenBytes('husky-npm.sh')}\necho mine\n`),
      ),
      STUBS_RESOLVABLE,
   ],
   [
      'hooksPath inside the worktree, the gates without the block',
      preflightFixture(
         'githooks',
         committedHookAt(
            () =>
               "#!/bin/sh\n'npx' '--no-install' '@leji-org/leji' validate || exit 1\n'npx' '--no-install' '@leji-org/leji' index --check || exit 1\n",
         ),
      ),
      STUBS_RESOLVABLE,
   ],
   [
      'hooksPath inside the worktree, a Python hook carrying the block',
      preflightFixture(
         'githooks',
         committedHookAt(() => `#!/usr/bin/env python3\n${goldenBytes('husky-npm.sh')}print("mine")\n`),
      ),
      STUBS_RESOLVABLE,
   ],
   ['a clone hook of its own', preflightFixture('node-declared', cloneHookOfItsOwn), STUBS_RESOLVABLE],
   ['after the fixes', preflightFixture('node-mcp-json', installedHook), STUBS_REGISTERED],
   ['uv', preflightFixture('python-uv'), STUBS_UV],
   ['go tool', preflightFixture('go-tool'), STUBS_GO],
];

const START_PREFLIGHT_SCENARIOS: Scenario[] = [
   ...START_PREFLIGHT_STATES.flatMap(([name, setup, stubs]) => [
      ...startCases(name, setup, stubs),
      ...doctorCases(name, setup, stubs),
   ]),
   // `--agent` pins the host the MCP rows answer for, in both modes.
   {
      name: 'start --agent claude-code --json (declared)',
      mode: 'real',
      setup: preflightFixture('node-declared'),
      args: ['start', '--agent', 'claude-code', '--json'],
      env: { PATH: STUBS_TWO_HOSTS },
   },
   {
      name: 'start --agent bogus --json (usage error)',
      mode: 'real',
      setup: preflightFixture('node-declared'),
      args: ['start', '--agent', 'bogus', '--json'],
      env: { PATH: STUBS_RESOLVABLE },
   },
   {
      name: 'doctor --json (host query never answers)',
      mode: 'real',
      setup: preflightFixture('node-declared'),
      args: ['doctor', '--json'],
      env: { PATH: STUBS_QUERY_HANGS },
   },
   // A root named with a space, inspected from the directory above it: each fix names
   // that root single-quoted, so it runs as printed.
   {
      name: 'doctor --root (a root named with a space, several hosts, none registered)',
      mode: 'real',
      setup: (dir) => {
         fs.mkdirSync(path.join(dir, 'a b'));
         preflightFixture('node-declared')(path.join(dir, 'a b'));
      },
      args: ['doctor', '--root', 'a b'],
      env: { PATH: STUBS_TWO_HOSTS },
   },
   // A hooks path holding a character outside ASCII: each document writes it as itself,
   // in UTF-8.
   ...(['start', 'doctor'] as const).map((command): Scenario => ({
      name: `${command} --json (a hooks path holding a character outside ASCII)`,
      mode: 'real',
      setup: preflightFixture('node-declared', hooksPathAt('gitöhooks')),
      args: [command, '--json'],
      env: { PATH: STUBS_RESOLVABLE },
   })),
];

// --- control characters, and names a shell would read, in `leji start` and `leji doctor`
// The boot profile's name and git's report of the hooks path reach the terminal with
// every control character written as an escape, and each printed command passes each
// word as one argument. Each scenario pins whichever form the host's platform prints,
// the same in the three CLIs.

/** Enabled with the Go and Python ports: the definitions were the contract, and all
 * three implementations now satisfy it. The scenarios run with the start preflight ones. */
const CONTROL_TEXT_START_SCENARIOS_ENABLED = true;

/** The manifest's bootProfilePath set to `name` after the fixture's commit; `present`
 * renames the boot profile to it. */
function bootProfileAt(name: string, present: boolean): (dir: string) => void {
   return (dir) => {
      const at = path.join(dir, 'leji.json');
      const manifest = JSON.parse(fs.readFileSync(at, 'utf8')) as Record<string, unknown>;
      manifest.bootProfilePath = name;
      fs.writeFileSync(at, JSON.stringify(manifest, null, 2) + '\n');
      if (present) fs.renameSync(path.join(dir, 'docs', 'boot-profile.md'), path.join(dir, name));
   };
}

const CONTROL_BOOT_MISSING = 'a boot profile path holding control characters, naming no file';
const controlBootMissing = preflightFixture(
   'node-declared',
   bootProfileAt('docs/boot\u001b[2J\t\u007f\u009bprofile.md', false),
);

const CONTROL_HOOKS_AND_NAME = 'control characters in the hooks path, and a boot profile name the shell would read';
/** The hooks path holds control characters, and the boot profile is named with control
 * characters and a `$`, so the escape and the single-quoted prompt are pinned together. */
const controlHooksAndName = preflightFixture('node-declared', (dir) => {
   hooksPathAt('git\u001b[31mhooks\u007f\u009b')(dir);
   bootProfileAt('docs/boot\u007f\u009b$x-profile.md', true)(dir);
});

const CONTROL_TEXT_START_SCENARIOS: Scenario[] = [
   ...startCases(CONTROL_BOOT_MISSING, controlBootMissing, STUBS_RESOLVABLE),
   ...doctorCases(CONTROL_BOOT_MISSING, controlBootMissing, STUBS_RESOLVABLE),
   ...startCases(CONTROL_HOOKS_AND_NAME, controlHooksAndName, STUBS_RESOLVABLE),
   ...doctorCases(CONTROL_HOOKS_AND_NAME, controlHooksAndName, STUBS_RESOLVABLE),
   // The arguments after `--` take the same quoting as the prompt: a trailing backslash,
   // and a single quote, a double quote, a `;` and a command substitution.
   {
      name: `start -- host arguments a shell would read (${CONTROL_HOOKS_AND_NAME})`,
      mode: 'real',
      setup: controlHooksAndName,
      args: ['start', '--', '--model', 'opus', 'x\\', 'a\'b"c; $(touch marker)'],
      env: { PATH: STUBS_RESOLVABLE },
   },
];
if (CONTROL_TEXT_START_SCENARIOS_ENABLED) START_PREFLIGHT_SCENARIOS.push(...CONTROL_TEXT_START_SCENARIOS);

// --- hand-off to a repository's own CLI (fixtures/handoff) --------------------
// What the three CLIs can be compared on here is the NON-delegating outcome only: a
// successful hand-off is per-runtime by construction (a Node repository's installed
// copy is a Node CLI, and only the Node CLI would reach it), so it is proved in each
// SDK's own suite over these same committed roots. What every runtime owes, and what
// these cases assert, is that a repository which does not qualify is answered by the
// CLI that was invoked, byte for byte identically.

/** One seeded root from `fixtures/handoff/`, with the installed state a committed
 * fixture cannot carry: `node_modules` is not committable, so the package metadata,
 * its entry, and the manager's bin shim are written here, statically. */
function handoffFixture(name: string, version: string | null): (dir: string) => void {
   return (dir) => {
      fs.cpSync(path.join(repoRoot, 'fixtures', 'handoff', name), dir, { recursive: true });
      if (version === null) return;
      const pkgDir = path.join(dir, 'node_modules', '@leji-org', 'leji');
      const entry = path.join(pkgDir, 'dist', 'cli.js');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      // The marker no case here may reach: if one ever does, its output is nothing
      // any of the three CLIs prints, so the comparison fails loudly.
      fs.writeFileSync(entry, "#!/usr/bin/env node\nconsole.log('handoff:node');\nprocess.exit(3);\n", {
         mode: 0o755,
      });
      fs.writeFileSync(
         path.join(pkgDir, 'package.json'),
         JSON.stringify({ name: '@leji-org/leji', version, bin: { leji: 'dist/cli.js' } }, null, 2) + '\n',
      );
      const binDir = path.join(dir, 'node_modules', '.bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.symlinkSync(path.relative(binDir, entry), path.join(binDir, 'leji'));
   };
}

const HANDOFF_SCENARIOS: Scenario[] = [
   // Installed, but never declared: the repository asked for nothing.
   // git on PATH (and nothing else): the checkout build marker needs it in Node and
   // Python, while the Go binary reads its own build info.
   {
      name: '--version (handoff: undeclared)',
      setup: handoffFixture('node-undeclared', '1.4.0'),
      args: ['--version'],
      env: { PATH: gitDir() },
   },
   // Declared and installed, but older than the layer's spec line requires.
   {
      name: '--version (handoff: below the minimum)',
      setup: handoffFixture('node-below-minimum', '0.9.3'),
      args: ['--version'],
      env: { PATH: gitDir() },
   },
   // Go declares the tool and has no installed executable: the not-applicable branch.
   {
      name: '--version (handoff: go tool)',
      setup: handoffFixture('go-tool', null),
      args: ['--version'],
      env: { PATH: gitDir() },
   },
];

// --- a repository where git gives no answer ------------------------------------
// Where a `.git` entry stands and git is missing or fails, the outputs that say whether
// the root is in a repository say that git gave no answer, and `conformance` reports its
// `git` item `unknown`. A directory with no `.git` reads as not a repository, as the
// neutral scenarios on an uncommitted layer show, and so does one whose `.git` is a file
// naming a directory that is not there.

/** A stub directory as `startStubs` writes it, whose `git` is this script in place of the
 * link to the real one, or is not there at all. */
function stubsWithGit(spec: Record<string, string>, git: string | null): string {
   const dir = startStubs(spec);
   fs.rmSync(path.join(dir, 'git'));
   if (git !== null) fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${git}\n`, { mode: 0o755 });
   return dir;
}
/** The host stubs of the `declared, resolvable` state, with no git among them. */
const STUBS_RESOLVABLE_NO_GIT = stubsWithGit({ leji: VERSION_STUB, claude: 'exit 1' }, null);
/** Nothing but a `git` that exits 1 and prints nothing. */
const STUBS_GIT_FAILS = stubsWithGit({}, 'exit 1');

/** The example layer as a copied linked worktree whose repository did not come along: its
 * `.git` is a file naming a directory that is not there. */
function gitfileToNowhere(dir: string): void {
   copyExample(dir);
   fs.writeFileSync(path.join(dir, '.git'), 'gitdir: ../main/.git/worktrees/repo\n');
}

const GIT_NO_ANSWER_SCENARIOS: Scenario[] = [
   // A committed layer, in the default environment, whose PATH holds no git.
   { name: 'validate --json (a repository, no git on the path)', setup: gitLayer, args: ['validate', '--json'] },
   { name: 'validate (a repository, no git on the path)', setup: gitLayer, args: ['validate'] },
   { name: 'conformance --json (a repository, no git on the path)', setup: gitLayer, args: ['conformance', '--json'] },
   {
      name: 'conformance --explain (a repository, no git on the path)',
      setup: gitLayer,
      args: ['conformance', '--explain'],
   },
   { name: 'changelog check (a repository, no git on the path)', setup: gitLayer, args: ['changelog', 'check'] },
   { name: 'ci --hooks (a repository, no git on the path)', setup: gitLayer, args: ['ci', '--hooks'] },
   { name: 'badge --json (a repository, no git on the path)', setup: gitLayer, args: ['badge', '--json'] },
   // The `declared, resolvable` start state with its own host stubs and no git: only the
   // Git hook row reads differently from `doctor --json (declared, resolvable)`.
   {
      name: 'doctor --json (a repository, no git on the path)',
      mode: 'real',
      setup: preflightFixture('node-declared'),
      args: ['doctor', '--json'],
      env: { PATH: STUBS_RESOLVABLE_NO_GIT },
   },
   // The same committed layer, with a PATH that holds only a `git` that exits 1.
   {
      name: 'validate --json (a repository, git fails)',
      setup: gitLayer,
      args: ['validate', '--json'],
      env: { PATH: STUBS_GIT_FAILS },
   },
   {
      name: 'conformance --json (a repository, git fails)',
      setup: gitLayer,
      args: ['conformance', '--json'],
      env: { PATH: STUBS_GIT_FAILS },
   },
   // Not a repository, in the real environment: the `git` item fails as it does for a
   // directory with no `.git`.
   {
      name: 'validate --json (a .git file that names a missing directory)',
      mode: 'real',
      setup: gitfileToNowhere,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (a .git file that names a missing directory)',
      mode: 'real',
      setup: gitfileToNowhere,
      args: ['conformance', '--json'],
   },
];

/** A fixture working copy with every seed its `expected.json` declares materialized,
 * for the self-managed `.leji/.gitignore` family. The three per-SDK harnesses each
 * answer the fixture's declared questions against their own constants; what only a
 * cross-SDK run can settle is that the FROZEN NOTICE and the preserved bytes are the
 * same bytes in all three, which is what this scenario compares. The created form of the
 * file rides every existing `init` and `export` scenario's tree comparison already. */
function lejiIgnoreFixture(name: string, plant?: (dir: string) => void): (dir: string) => void {
   return (dir: string): void => {
      const from = path.join(repoRoot, 'fixtures', name);
      fs.cpSync(from, dir, { recursive: true });
      const declared = JSON.parse(fs.readFileSync(path.join(from, 'expected.json'), 'utf8')) as {
         seeds?: { from: string; to: string }[];
      };
      for (const seed of declared.seeds ?? []) {
         fs.cpSync(path.join(dir, ...seed.from.split('/')), path.join(dir, ...seed.to.split('/')), {
            recursive: true,
         });
      }
      plant?.(dir);
   };
}

/** The directory scenario (E) points its `.leji` symlink at: beside the captured
 * repository, so it is genuinely outside it. */
function lejiOutsideDir(dir: string): string {
   return path.join(dir, '..', 'outside');
}

/** Scenario (E): `.leji` symlinked OUT of the repository. The target is made beside the
 * run directory and the link is written RELATIVE, so the link text the snapshot records
 * is the same in all three captures: an absolute target would carry a per-capture temp
 * path and every SDK would "diverge" on the scaffolding.
 *
 * The sentinel is what makes the outside directory's state COMPARABLE. Without it the
 * directory is empty, and an empty snapshot is indistinguishable from a snapshot of the
 * wrong path: all three SDKs would agree on nothing at all and the check would pass
 * vacuously. With it, every capture carries one known entry, so the comparison is
 * demonstrably live, and an SDK that wrote through the refused link adds a second. */
function plantLejiOutside(dir: string): void {
   plantOutsideSentinel(dir);
   fs.symlinkSync('../outside', path.join(dir, '.leji'));
}
/** The tool's own `.leji/.gitignore`, `*` with CRLF: recognized, so no notice. */
function plantLejiIgnoreCrlf(dir: string): void {
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.writeFileSync(path.join(dir, '.leji', '.gitignore'), '*\r\n');
}

/** The outside directory beside the run directory, holding the one known entry. */
function plantOutsideSentinel(dir: string): void {
   const outside = lejiOutsideDir(dir);
   fs.mkdirSync(outside, { recursive: true });
   fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'outside the repository\n');
}

/** The example layer with one `machine` path spelled with a trailing slash, and the file
 * it named replaced by a committed relative link to `target`, which does not exist. */
function slashedMachinePath(field: 'indexPath' | 'changelogPath', target: string): (dir: string) => void {
   return (dir) => {
      copyExample(dir);
      const mp = path.join(dir, 'leji.json');
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      const rel: string = m.machine[field];
      m.machine[field] = `${rel}/`;
      fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
      const abs = path.join(dir, ...rel.split('/'));
      fs.rmSync(abs);
      fs.symlinkSync(target, abs);
   };
}

/** The slashed index path over a link to a missing file beside the repository, with the
 * sentinel there, so a write through the link shows in the outside snapshot. */
function slashedIndexPathOut(dir: string): void {
   slashedMachinePath('indexPath', '../../outside/planted.json')(dir);
   plantOutsideSentinel(dir);
}

/** The example layer with the file at its index path replaced by a relative link that
 * climbs out of the repository, enters the outside directory, steps back and names a
 * file in the repository again, with the sentinel outside: the link leads back inside
 * only by passing outside, so a write through it must be refused. */
function indexPathOutAndBack(dir: string): void {
   copyExample(dir);
   const m = JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
   const rel: string = m.machine.indexPath;
   const parent = path.posix.dirname(rel);
   const climb = '../'.repeat(rel.split('/').length);
   const abs = path.join(dir, ...rel.split('/'));
   fs.rmSync(abs);
   fs.symlinkSync(`${climb}outside/../${path.basename(dir)}/${parent}/index-elsewhere.json`, abs);
   plantOutsideSentinel(dir);
}

/** Scenario (E)'s evidence, which `snapshot(dir)` cannot reach: what the refused target
 * holds after the run. A `.leji` resolving out of the repository must be refused, not
 * followed, so an SDK that followed it would leave `.gitignore` here, emit the exit code
 * and stderr the others emit, and pass a comparison that only walked the repository.
 * Paths are relative to the outside directory, so nothing per-capture enters the text. */
function snapshotLejiOutside(dir: string): string {
   return `=== (outside the repository) ===\n${snapshot(lejiOutsideDir(dir))}`;
}

/** Scenario (F): `.leji/.gitignore` itself symlinked onto ordinary content INSIDE the
 * repository, so "the target is left untouched" is compared across the SDKs (decoy.txt
 * is part of the snapshot) rather than only asserted inside each one. */
function plantIgnoreSymlink(dir: string): void {
   fs.writeFileSync(path.join(dir, 'decoy.txt'), 'not the ignore file\n');
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.symlinkSync('../decoy.txt', path.join(dir, '.leji', '.gitignore'));
}

// --- hand-written frontmatter, read alike by the three readers ---

/** A document at `rel` whose frontmatter holds `lines`, under one heading. */
function writeFrontmatter(dir: string, rel: string, lines: string[]): void {
   const heading = path.posix.basename(rel, '.md');
   fs.writeFileSync(path.join(dir, ...rel.split('/')), ['---', ...lines, '---', '', `# ${heading}`, ''].join('\n'));
}

/** Explicit `!!timestamp`, `!!binary` and `!!set` tags, as values and as keys. The three
 * readers read a tagged scalar as its text and a tagged mapping as that mapping, so each
 * finding quotes the same key or value, in any time zone, and also under a `%YAML 1.1`
 * directive, whose schema has tags of its own by these names. */
function explicitTags(dir: string): void {
   copyExample(dir);
   const profile = (n: number) => [`id: tag-${n}`, `name: Tag ${n}`, 'role: reviewer', 'inherits: core'];
   writeFrontmatter(dir, 'docs/agents/tag-1.md', [...profile(1), 'purpose: !!timestamp 2001-01-01']);
   writeFrontmatter(dir, 'docs/agents/tag-2.md', [...profile(2), 'purpose: !!binary aGk=']);
   writeFrontmatter(dir, 'docs/agents/tag-3.md', [
      ...profile(3),
      'purpose: Tagged keys.',
      '? !!timestamp 2001-01-01',
      ': a',
      '? !!timestamp 2001-12-14t21:59:43.10-05:00',
      ': b',
      '? !!timestamp 2001-12-14 21:59:43',
      ': c',
      '? !!binary aGk=',
      ': d',
      '? !!timestamp x',
      ': e',
   ]);
   writeFrontmatter(dir, 'docs/agents/tag-4.md', [...profile(4), 'purpose: A set as a key.', '? !!set {a, b}', ': a']);
   writeFrontmatter(dir, 'docs/agents/tag-5.md', [
      ...profile(5),
      'purpose: One key twice.',
      '? !!timestamp 2001-01-01',
      ': a',
      '2001-01-01: b',
   ]);
   // Words the core schema types when no tag is written: under these tags each is its text.
   writeFrontmatter(dir, 'docs/agents/tag-6.md', [
      'id: tag-6',
      'name: !!binary 1234',
      'role: reviewer',
      'inherits: core',
      'purpose: !!timestamp true',
   ]);
   writeFrontmatter(dir, 'docs/agents/tag-7.md', [
      ...profile(7),
      'purpose: Typed words as keys.',
      '? !!binary 0x1f',
      ': a',
      '? !!timestamp 1e3',
      ': b',
      '? !!binary TRUE',
      ': c',
      '? !!timestamp null',
      ': d',
      '? !!binary ~',
      ': e',
   ]);
   [
      '!!timestamp 2001-01-01',
      '!!timestamp 2001-12-14t21:59:43.10-05:00',
      '!!timestamp 2001-12-14 21:59:43',
      '!!timestamp x',
      '!!binary aGk=',
      '!!set {a, b}',
      '!!set {a: 1}',
      '!!timestamp true',
      '!!binary 1234',
      '!!binary',
      '!!timestamp "0x1f"',
   ].forEach((kind, i) => writeFrontmatter(dir, `docs/domain/tag-kind-${i + 1}.md`, [`kind: ${kind}`]));
   // A directive document opens with `--- !!map`, since a bare `---` line would end the
   // frontmatter.
   const yaml11 = ['%YAML 1.1', '--- !!map'];
   writeFrontmatter(dir, 'docs/agents/tag-8.md', [
      ...yaml11,
      ...profile(8),
      'purpose: !!binary aGk=',
      '? !!binary aGk=',
      ': a',
      '? !!timestamp 2001-01-01',
      ': b',
   ]);
   ['!!binary aGk=', '!!set {a: 1}', '!!set {a, b}'].forEach((kind, i) =>
      writeFrontmatter(dir, `docs/domain/tag-kind-${i + 12}.md`, [...yaml11, `kind: ${kind}`]),
   );
}

/** Plain words whose type the three readers must agree on, then three leading-zero
 * runs and a long one. The SDKs' frontmatter suites check the same profile. */
const PLAIN_WORDS = [
   ...['08', '09', '0o17', '0o0', '0b11', '0b0', '-0b11', '+0b11', '-0x1f', '+0x1f'],
   ...['1_000', '1__', '0_7', '0_', '-1_0', '0x1_f', '0b1_1'],
   ...['-.5', '+.5', '1e3', '1E3', '1e+3', '1e-3', '1.5e3', '1.e3', '.5e3', '1e999'],
   ...['1_0.5', '1_.', '1._', '1.5_', '.5_', '1_000.5e+3'],
   ...['.inf', '.Inf', '.INF', '-.inf', '+.inf', '-.Inf', '+.INF', '.nan', '.NaN', '.NAN'],
   ...['1:30', '12:30:45', '1:5', '1:59', '-1:30', '+1:30', '1_0:30', '1:30.5', '1:30.', '0:30.5', '0:30.'],
   ...['1:2:3.4', '10:10', '100:00', '<<', '=', '0e0'],
   ...['0123', '017', '-017', `${'0'.repeat(4400)}17`],
];

/** The words as a profile's owners, and eleven of them as governed documents' kind. */
function plainWords(dir: string): void {
   copyExample(dir);
   writeFrontmatter(dir, 'docs/agents/plain-words.md', [
      'id: plain-words',
      'name: Plain words',
      'role: reviewer',
      'inherits: core',
      'owners:',
      ...PLAIN_WORDS.map((word) => `  - ${word}`),
   ]);
   const kinds = ['017', '0o17', '08', '1e3', '-.5', '0b11', '1_000', '1:30', '.inf', '1e999', '<<'];
   kinds.forEach((kind, i) => {
      writeFrontmatter(dir, `docs/domain/kind-${String(i + 1).padStart(2, '0')}.md`, [`kind: ${kind}`]);
   });
}

/** A governed document whose summary and owners hold words no reader types. */
function plainSummary(dir: string): void {
   copyExample(dir);
   writeFrontmatter(dir, 'docs/domain/plain-summary.md', ['summary: 0b_', 'owners:', '  - 0x_', '  - 1:30']);
}

/** A profile extending the example's core whose name holds U+0001. */
function controlCharacter(dir: string): void {
   copyExample(dir);
   writeFrontmatter(dir, 'docs/agents/control-character.md', [
      'id: control-character',
      'name: Con\u0001trol',
      'role: reviewer',
      'inherits: core',
   ]);
}

/** Nine profiles, each extending the example's core with keys the three readers must
 * spell and compare alike. */
function mappingKeys(dir: string): void {
   copyExample(dir);
   const extra = [
      ['false: a', '0e0: b'],
      ['0: a', '"0": b'],
      ['null: a', '"": b'],
      ['true: a', '"true": b'],
      ['1e3: a', '"1000": b'],
      ['-0.0: a', '0: b'],
      ['017: a', '15: b'],
      ['[a, b]: a'],
      ['true: a', '1e6: b', 'null: c'],
   ];
   extra.forEach((lines, i) => {
      const n = i + 1;
      writeFrontmatter(dir, `docs/agents/key-${n}.md`, [
         `id: key-${n}`,
         `name: Key ${n}`,
         'role: reviewer',
         'purpose: Mapping keys.',
         'inherits: core',
         ...lines,
      ]);
   });
}

/** A cycle in a profile and in a governed document, anchors ten to a level to level 6,
 * an alias to a scalar, a sequence nested 100 deep (101 levels with the frontmatter's
 * own mapping), and an alias chain of 1,200 entries as a governed document's kind. */
function aliasesAndDepth(dir: string): void {
   copyExample(dir);
   const profile = (n: number) => [`id: alias-${n}`, `name: Alias ${n}`, 'role: reviewer', 'inherits: core'];
   const copies = (count: number, item: string) => `[${Array<string>(count).fill(item).join(', ')}]`;
   const laughs = [`l0: &l0 ${copies(10, 'x')}`];
   for (let i = 1; i <= 6; i++) laughs.push(`l${i}: &l${i} ${copies(10, `*l${i - 1}`)}`);
   const chain = ['a0: &a0 x'];
   for (let i = 1; i <= 1200; i++) chain.push(`a${i}: &a${i} [*a${i - 1}]`);
   writeFrontmatter(dir, 'docs/agents/alias-1.md', [...profile(1), 'owners: &a [*a]']);
   writeFrontmatter(dir, 'docs/domain/alias-2.md', ['kind: &a [*a]']);
   writeFrontmatter(dir, 'docs/agents/alias-3.md', [...profile(3), ...laughs]);
   writeFrontmatter(dir, 'docs/agents/alias-4.md', [...profile(4), 'owners: [&o Jo, *o]']);
   writeFrontmatter(dir, 'docs/agents/alias-5.md', [...profile(5), `purpose: ${'['.repeat(100)}x${']'.repeat(100)}`]);
   writeFrontmatter(dir, 'docs/domain/alias-6.md', [...chain, 'kind: *a1200']);
}

/** Three profiles nested deeper than a YAML library composes: 10,001 block sequences,
 * past every library; 3,000, past the TypeScript and Python ones; and 800 flow
 * sequences, past the Python one and, by what the process has read, the TypeScript one. */
function nestedPastLibraries(dir: string): void {
   copyExample(dir);
   const profile = (n: number) => [`id: nested-${n}`, `name: Nested ${n}`, 'role: reviewer', 'inherits: core'];
   writeFrontmatter(dir, 'docs/agents/nested-1.md', [...profile(1), 'purpose:', `${'- '.repeat(10001)}x`]);
   writeFrontmatter(dir, 'docs/agents/nested-2.md', [...profile(2), 'purpose:', `${'- '.repeat(3000)}x`]);
   writeFrontmatter(dir, 'docs/agents/nested-3.md', [...profile(3), `purpose: ${'['.repeat(800)}x${']'.repeat(800)}`]);
}

/** Five governed documents: three whose frontmatter block the readers refuse in the
 * same words (no closing fence, a sequence, a cycle), one whose block parses, and one
 * with no block. */
function documentFrontmatter(dir: string): void {
   copyExample(dir);
   const domain = path.join(dir, 'docs', 'domain');
   fs.writeFileSync(path.join(domain, 'frontmatter-open.md'), '---\nid: frontmatter-open\nsummary: Open.\n\n# Open\n');
   writeFrontmatter(dir, 'docs/domain/frontmatter-list.md', ['- one', '- two']);
   writeFrontmatter(dir, 'docs/domain/frontmatter-cycle.md', ['kind: &a [*a]']);
   writeFrontmatter(dir, 'docs/domain/frontmatter-valid.md', [
      'id: frontmatter-valid',
      'summary: A block that parses.',
   ]);
   fs.writeFileSync(path.join(domain, 'frontmatter-none.md'), '# None\n\nNo block.\n');
}

// Escapes, so no editor or tool can normalize the two spellings into one string.
const HORIZON_NFC = 'p-caf\u{e9}.md';
const HORIZON_NFD = 'p-cafe\u{301}.md';

interface HorizonFileSystem {
   caseFolds: boolean;
   nfdOpensNfc: boolean;
   symlinks: boolean;
   hardLinks: boolean;
}
let horizonFileSystemMemo: HorizonFileSystem | undefined;
/** What this machine's file system does with a spelling, measured once per run on files
 * written for the purpose, so the three captures build one context layer. */
function horizonFileSystem(): HorizonFileSystem {
   if (horizonFileSystemMemo) return horizonFileSystemMemo;
   const dir = mkAbs('leji-parity-horizon-fs-');
   const sameFile = (a: string, b: string): boolean => {
      const x = fs.statSync(path.join(dir, a), { bigint: true, throwIfNoEntry: false });
      const y = fs.statSync(path.join(dir, b), { bigint: true, throwIfNoEntry: false });
      return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
   };
   const can = (act: () => void): boolean => {
      try {
         act();
         return true;
      } catch {
         return false;
      }
   };
   fs.writeFileSync(path.join(dir, 'case.md'), 'a');
   fs.writeFileSync(path.join(dir, HORIZON_NFC), 'a');
   horizonFileSystemMemo = {
      caseFolds: sameFile('case.md', 'CASE.md'),
      nfdOpensNfc: sameFile(HORIZON_NFC, HORIZON_NFD),
      symlinks: can(() => fs.symlinkSync('case.md', path.join(dir, 'link.md'))),
      hardLinks: can(() => fs.linkSync(path.join(dir, 'case.md'), path.join(dir, 'hard.md'))),
   };
   return horizonFileSystemMemo;
}
/** A seeded context layer for the one review horizon rule: on intent documents, every
 * value the rule decides; a record and a profile whose horizons keep their own checks;
 * and one profile file reaching the category scan under each other spelling the file
 * system here allows (a spelling it does not allow is left out, never written as a
 * missing file). The only horizons are 2020-01-01, 2026-02-30 and 2999-01-01, so the
 * output is the same for any current date from 2026-03-01 to late 2998. */
function horizonLayer(dir: string): void {
   seedLayer(dir);
   const domain = seededFolder(dir, 'domain');
   const can = horizonFileSystem();
   const write = (rel: string, text: string): void => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
   };
   const link = (target: string, rel: string): void => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.symlinkSync(target, path.join(dir, rel));
   };
   const horizon = (value: string): string => `freshness:\n  reviewAfter:${value === '' ? '' : ` ${value}`}\n`;
   const doc = (title: string, value: string): string => `---\ntitle: ${title}\n${horizon(value)}---\n\n# ${title}\n`;
   const profile = (id: string): string =>
      `---\nid: ${id}\nname: ${id}\nrole: ${id}\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - never\n${horizon('"2020"')}---\n\n# ${id}\n`;
   const values: [string, string][] = [
      ['year', '"2020"'],
      ['year-month', '2026-06'],
      ['year-month-ahead', '2027-06'],
      ['unpadded', '"2020-1-5"'],
      ['month-13', '"2020-13-45"'],
      ['february-30', '"2026-02-30"'],
      ['date-time', '"2020-01-01T00:00:00Z"'],
      ['empty', '""'],
      ['text', '"x"'],
      ['number', '2020'],
      ['past', '2020-01-01'],
      ['future', '2999-01-01'],
      ['no-value', ''],
      ['final-newline', '"2020-01-01\\n"'],
      ['non-ascii-year', '"\u{662}\u{660}\u{662}\u{660}-01-01"'],
   ];
   for (const [name, value] of values) write(`${domain}${name}.md`, doc(name, value));
   write(`${domain}year-record.md`, `---\nkind: record\ndate: 2026-07-01\n${horizon('"2020"')}---\n\n# Year record\n`);
   write('docs/agents/year-profile.md', profile('year-profile'));
   // The profiles directory declared with an inner `./`, and a category entry over a
   // directory below it; the other profiles there stay outside the categories.
   write('docs/agents/cat/p-x.md', profile('p-x'));
   const agents: Record<string, string> = {
      'r-dot': `${domain}./p-dot.md`,
      'r-slash': `${domain}/p-slash.md`,
      'r-fe': 'docs/extra/p-fe.md',
      'r-lead': 'docs/extra/p-lead.md',
   };
   const entries = ['docs/agents/cat/', 'docs/extra/./p-fe.md', './docs/extra/p-lead.md', 'docs/agents//p-in.md'];
   write(`${domain}p-dot.md`, profile('p-dot'));
   write(`${domain}p-slash.md`, profile('p-slash'));
   write('docs/extra/p-fe.md', profile('p-fe'));
   write('docs/extra/p-lead.md', profile('p-lead'));
   write('docs/agents/p-in.md', profile('p-in'));
   if (can.caseFolds) {
      agents['r-case'] = `${domain}P-Case.md`;
      write(`${domain}p-case.md`, profile('p-case'));
      entries.push('docs/Agents/p-in-case.md');
      write('docs/agents/p-in-case.md', profile('p-in-case'));
   }
   if (can.nfdOpensNfc) {
      agents['r-nfd'] = `${domain}${HORIZON_NFD}`;
      write(`${domain}${HORIZON_NFC}`, profile('p-cafe'));
   }
   if (can.symlinks) {
      agents['r-link'] = 'docs/shelf/p-link.md';
      write(`${domain}p-linked.md`, profile('p-linked'));
      link(path.posix.relative('docs/shelf', `${domain}p-linked.md`), 'docs/shelf/p-link.md');
      agents['r-rtarget'] = 'docs/shelf/p-rtarget.md';
      write('docs/shelf/p-rtarget.md', profile('p-rtarget'));
      link('../shelf/p-rtarget.md', 'docs/links/p-rlink.md');
      entries.push('docs/links/p-rlink.md');
      // Not a profile: a link to an intent document outside the categories.
      write('docs/outside/n-target.md', doc('n-target', '"2020"'));
      link('../outside/n-target.md', 'docs/links/n-link.md');
      entries.push('docs/links/n-link.md');
   }
   if (can.hardLinks) {
      agents['r-hard'] = 'docs/shelf/p-hard-src.md';
      write('docs/shelf/p-hard-src.md', profile('p-hard'));
      fs.linkSync(path.join(dir, 'docs/shelf/p-hard-src.md'), path.join(dir, `${domain}p-hard.md`));
   }
   const mp = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(mp, 'utf8')) as {
      machine?: Record<string, string>;
      agents?: Record<string, string>;
      categories: { domain: { indexes: string[] } };
   };
   m.machine = { ...(m.machine ?? {}), agentProfilesPath: 'docs/./agents/' };
   m.agents = { ...(m.agents ?? {}), ...agents };
   fs.writeFileSync(mp, `${JSON.stringify(m, null, 2)}\n`);
   const ip = path.join(dir, m.categories.domain.indexes[0]);
   const block = entries.map((e) => `- path: ${e}`).join('\n');
   fs.writeFileSync(ip, `${fs.readFileSync(ip, 'utf8')}\n\`\`\`leji-index\n${block}\n\`\`\`\n`);
}

/** The two routes by which a {@link horizonLayer} reaches its files, each path as it is
 * declared: what its domain category selects, and what its `agents` map binds. A file on
 * both is reported once, under the bound path. */
function horizonRoutes(): { selected: string[]; bound: string[] } {
   const can = horizonFileSystem();
   return {
      selected: [
         './docs/extra/p-lead.md',
         'docs/agents//p-in.md',
         'docs/agents/cat/p-x.md',
         'docs/extra/./p-fe.md',
         'docs/product/date-time.md',
         'docs/product/empty.md',
         'docs/product/february-30.md',
         'docs/product/final-newline.md',
         'docs/product/future.md',
         'docs/product/glossary.md',
         'docs/product/month-13.md',
         'docs/product/no-value.md',
         'docs/product/non-ascii-year.md',
         'docs/product/number.md',
         'docs/product/p-dot.md',
         'docs/product/p-slash.md',
         'docs/product/past.md',
         'docs/product/text.md',
         'docs/product/unpadded.md',
         'docs/product/year-month-ahead.md',
         'docs/product/year-month.md',
         'docs/product/year-record.md',
         'docs/product/year.md',
         ...(can.caseFolds ? ['docs/Agents/p-in-case.md', 'docs/product/p-case.md'] : []),
         ...(can.nfdOpensNfc ? [`docs/product/${HORIZON_NFC}`] : []),
         ...(can.symlinks ? ['docs/links/n-link.md', 'docs/links/p-rlink.md', 'docs/product/p-linked.md'] : []),
         ...(can.hardLinks ? ['docs/product/p-hard.md'] : []),
      ],
      bound: [
         'docs/product/./p-dot.md',
         'docs/product//p-slash.md',
         'docs/extra/p-fe.md',
         'docs/extra/p-lead.md',
         ...(can.caseFolds ? ['docs/product/P-Case.md'] : []),
         ...(can.nfdOpensNfc ? [`docs/product/${HORIZON_NFD}`] : []),
         ...(can.symlinks ? ['docs/shelf/p-link.md', 'docs/shelf/p-rtarget.md'] : []),
         ...(can.hardLinks ? ['docs/shelf/p-hard-src.md'] : []),
      ],
   };
}
/** `freshness --json` over a {@link horizonLayer}: of the values its documents hold, three
 * are horizons, and two of those have passed. */
const HORIZON_FRESHNESS =
   JSON.stringify(
      {
         command: 'freshness',
         ok: true,
         findings: [
            ['docs/product/february-30.md', '2026-02-30'],
            ['docs/product/past.md', '2020-01-01'],
         ].map(([at, day]) => ({
            rule: 'freshness-expired',
            severity: 'warning',
            path: at,
            message: `review horizon ${day} has passed`,
         })),
         summary: { errors: 0, warnings: 2 },
         declared: 3,
         expired: [
            { path: 'docs/product/past.md', reviewAfter: '2020-01-01' },
            { path: 'docs/product/february-30.md', reviewAfter: '2026-02-30' },
         ],
         upcoming: [],
      },
      null,
      2,
   ) + '\n';

const SCENARIOS: Scenario[] = [
   // --- init / adopt (neutralized) ---
   {
      name: 'init core',
      setup: () => {},
      args: ['init', '--yes', '--name', 'demo-context'],
      expectTree: WRITTEN_BY_DEFAULT.team,
      expectEntries: { 'docs/context/guardrails.md': GUARDRAILS_PAGE },
   },
   { name: 'init indexed', setup: () => {}, args: ['init', '--yes', '--level', 'indexed', '--name', 'demo-context'] },
   { name: 'init --agent', setup: () => {}, args: ['init', '--yes', '--name', 'demo', '--agent', 'claude-code'] },
   {
      name: 'init --agent + agent (post-init reviewer)',
      setup: seedLayer,
      args: ['agent', '--host', 'codex', '--name', 'reviewer'],
   },
   {
      name: 'agent --json (post-init reviewer)',
      setup: seedLayer,
      args: ['agent', '--host', 'codex', '--name', 'reviewer', '--json'],
   },
   {
      name: 'agent appends a second binding (--role)',
      setup: seedWithAgent,
      args: ['agent', '--host', 'claude-code', '--name', 'thought-partner', '--role', 'advisor'],
   },
   {
      name: 'agent is idempotent (re-run same args)',
      setup: seedWithAgent,
      args: ['agent', '--host', 'codex', '--name', 'reviewer'],
   },
   // The layouts of `agents` a line-by-line edit gets wrong, and the repeat that is refused.
   { name: 'agent (agents is {})', setup: layerWithAgents('  "agents": {},'), args: ['agent', '--name', 'reviewer'] },
   { name: 'agent (agents is { })', setup: layerWithAgents('  "agents": { },'), args: ['agent', '--name', 'reviewer'] },
   {
      name: 'agent (agents holds one entry on one line)',
      setup: layerWithAgents('  "agents": { "core": "docs/agents/core.md" },'),
      args: ['agent', '--name', 'reviewer'],
   },
   {
      name: 'agent (a repeated agents is refused and nothing is written)',
      setup: layerWithAgents('  "agents": {},\n  "agents": { "core": "docs/agents/core.md" },'),
      args: ['agent', '--name', 'reviewer'],
   },
   // A name bound to another file: that file is the profile, and nothing is written.
   {
      name: 'agent (the name is bound to another file that stands)',
      setup: reviewerBoundTo('docs/agents/custom-reviewer.md', true),
      args: ['agent', '--name', 'reviewer'],
   },
   {
      name: 'agent --json (the name is bound to another file that stands)',
      setup: reviewerBoundTo('docs/agents/custom-reviewer.md', true),
      args: ['agent', '--name', 'reviewer', '--json'],
   },
   {
      name: 'agent (the name is bound to another file that is missing)',
      setup: reviewerBoundTo('docs/agents/custom-reviewer.md', false),
      args: ['agent', '--name', 'reviewer'],
   },
   {
      name: 'agent --json (the name is bound to another file that is missing)',
      setup: reviewerBoundTo('docs/agents/custom-reviewer.md', false),
      args: ['agent', '--name', 'reviewer', '--json'],
   },
   {
      name: 'agent (the name is bound to a missing path the message escapes)',
      setup: reviewerBoundTo('docs/agents/\u001b "\u00e9".md', false),
      args: ['agent', '--name', 'reviewer'],
   },
   {
      name: 'agent (the name is bound to a path with a null character in it)',
      setup: reviewerBoundTo('docs/agents/custom\u0000-reviewer.md', false),
      args: ['agent', '--name', 'reviewer'],
   },
   // The default path in another spelling: its missing profile is written.
   {
      name: 'agent (the name is bound to the default path spelled with a dot and repeated slashes)',
      setup: reviewerBoundTo('docs//agents/./reviewer.md', false),
      args: ['agent', '--name', 'reviewer'],
   },
   {
      name: 'agent (the name is bound to the default path through a linked folder)',
      setup: (d) => {
         reviewerBoundTo('docs/profiles/reviewer.md', false)(d);
         fs.symlinkSync('agents', path.join(d, 'docs', 'profiles'));
      },
      args: ['agent', '--name', 'reviewer'],
   },
   // A manifest that is not valid UTF-8 is refused before it is loaded.
   {
      name: 'agent (leji.json holds a byte that is not UTF-8 inside a string)',
      setup: manifestWithBytes('"demo-context"', '"demo\xff"'),
      args: ['agent', '--name', 'reviewer'],
   },
   {
      name: 'agent --json (leji.json holds a byte that is not UTF-8 inside a string)',
      setup: manifestWithBytes('"demo-context"', '"demo\xff"'),
      args: ['agent', '--name', 'reviewer', '--json'],
   },
   {
      name: 'agent (leji.json holds a byte that is not UTF-8 outside a string)',
      setup: manifestWithBytes('  "owners"', '\xff "owners"'),
      args: ['agent', '--name', 'reviewer'],
   },
   { name: 'agent with no manifest', setup: () => {}, args: ['agent', '--host', 'codex', '--name', 'reviewer'] },
   { name: 'agent without --host (resident, no vendor file)', setup: seedLayer, args: ['agent', '--name', 'porter'] },
   // The agents.default selects-vs-loads guidance must be byte-identical across
   // SDKs, in the human line and in the JSON `note` field alike.
   { name: 'agent --name default (selects-vs-loads note)', setup: seedLayer, args: ['agent', '--name', 'default'] },
   {
      name: 'agent --name default --json (note field)',
      setup: seedLayer,
      args: ['agent', '--name', 'default', '--json'],
   },
   // The core profile's first requiredRead entry and the boot profile's profiles directory.
   {
      name: 'adopt --yes (boot-profile and agents names taken: the core profile lists the chosen boot profile)',
      setup: takenScaffoldNames,
      args: ['adopt', '--yes'],
   },
   // The new profile's two requiredRead entries on an adopted layer with moved names.
   {
      name: "agent (after an adopt over taken names: the manifest's boot profile and the core profile's path)",
      setup: (d) => {
         takenScaffoldNames(d);
         nodeRun(['adopt', '--yes'], d);
      },
      args: ['agent', '--name', 'porter'],
   },
   // The entries read from the manifest's own boot path and from a profile bound outside the directory.
   {
      name: 'agent (boot profile moved by hand, core profile bound only through agents)',
      setup: (d) => {
         seedLayer(d);
         fs.renameSync(path.join(d, 'docs', 'boot-profile.md'), path.join(d, 'docs', 'boot.md'));
         fs.mkdirSync(path.join(d, 'docs', 'roles'));
         fs.renameSync(path.join(d, 'docs', 'agents', 'core.md'), path.join(d, 'docs', 'roles', 'base.md'));
         const mp = path.join(d, 'leji.json');
         const m = JSON.parse(fs.readFileSync(mp, 'utf8')) as Record<string, unknown>;
         m.bootProfilePath = 'docs/boot.md';
         const out: Record<string, unknown> = {};
         for (const [key, value] of Object.entries(m)) {
            if (key === 'owners') out.agents = { base: 'docs/roles/base.md' };
            out[key] = value;
         }
         fs.writeFileSync(mp, JSON.stringify(out, null, 2) + '\n');
      },
      args: ['agent', '--name', 'porter'],
   },
   // The second entry when two profiles declare `id: core`: the default.
   {
      name: 'agent (two profiles with id core: the second entry stays the default)',
      setup: (d) => {
         seedLayer(d);
         fs.copyFileSync(path.join(d, 'docs', 'agents', 'core.md'), path.join(d, 'docs', 'agents', 'twin.md'));
      },
      args: ['agent', '--name', 'porter'],
   },
   // The second entry when the only core profile is not valid UTF-8: the strict decode passes it over.
   {
      name: 'agent (a core profile that is not valid UTF-8 is passed over)',
      setup: (d) => {
         seedLayer(d);
         const base = path.join(d, 'docs', 'agents', 'base.md');
         fs.renameSync(path.join(d, 'docs', 'agents', 'core.md'), base);
         fs.appendFileSync(base, Buffer.from([0xff, 0xfe, 0x0a]));
      },
      args: ['agent', '--name', 'porter'],
   },
   // The boot profile's profiles-directory and index names, as the manifest declares them.
   {
      name: 'adopt --yes (every scaffold name taken: the boot profile names the profiles directory and index the manifest declares)',
      setup: everyScaffoldNameTaken,
      args: ['adopt', '--yes'],
   },
   // The archive, the rewired entrypoint and the manifest's vendorAdapters.
   {
      name: 'adopt --yes --wire-adapters (a CLAUDE.md that redirects to the older boot file is migrated and rewired to the chosen one)',
      setup: vendorRedirectTo('docs/boot-profile.md'),
      args: ['adopt', '--yes', '--wire-adapters'],
   },
   // The archive and the adoption-draft notice.
   {
      name: 'adopt --yes (a CLAUDE.md that redirects to the older boot file makes an adoption draft)',
      setup: vendorRedirectTo('docs/boot-profile.md'),
      args: ['adopt', '--yes'],
   },
   // No archive, no decision record and no draft notice.
   {
      name: 'adopt --yes (a CLAUDE.md already the redirect to the chosen boot file is left alone)',
      setup: vendorRedirectTo('docs/leji-boot-profile.md'),
      args: ['adopt', '--yes'],
   },
   // No archive, and the one-sentence redirect rewritten to the full one.
   {
      name: 'adopt --wire-adapters against an existing layer whose boot profile has the resuming section (a one-sentence CLAUDE.md redirect is rewritten to the full one, with no archive)',
      setup: adoptedThenOneSentenceRedirect,
      args: ['adopt', '--yes', '--wire-adapters'],
   },
   // The context root is asked for, never passed, so the answers are piped. "&ctx"
   // reads back as an anchor if written plain, so the profiles' requiredRead entries
   // are double-quoted; the category index line keeps the index grammar's plain form.
   {
      name: 'init with piped answers (a root that needs quoting: the profiles quote their entries)',
      setup: () => {},
      args: ['init'],
      stdin:
         ['demo-context', 'A demo layer.', '&ctx', 'Demo Owner', 'owner@example.invalid', 'y', 'y', 'y', 'y', 'y'].join(
            '\n',
         ) + '\n',
   },
   // The index grammar has no quoted form and reads a "#" after a space as the start of
   // a comment, so no category index could name a directory under "ctx #1". init stops
   // after the prompts: the same message and exit in the three, and an empty tree.
   {
      name: 'init with piped answers (a context root no index entry can name is refused before anything is written)',
      setup: () => {},
      args: ['init'],
      stdin:
         [
            'demo-context',
            'A demo layer.',
            'ctx #1',
            'Demo Owner',
            'owner@example.invalid',
            'y',
            'y',
            'y',
            'y',
            'y',
         ].join('\n') + '\n',
   },
   // The new profile's entries double-quoted, one with an escaped quote, and its manifest line escaped as JSON.
   {
      name: "agent (paths that need quoting: the profile's entries are double-quoted and the manifest line is escaped)",
      setup: (d) => layerWithMovedProfiles(d, 'docs/boot #1.md', 'docs/my "roles" #2/'),
      args: ['agent', '--name', 'porter'],
   },
   // Paths near the rule's edges that read back plain: the new profile's entries are written plain.
   {
      name: 'agent (unusual paths that read back plain are written plain)',
      setup: (d) => layerWithMovedProfiles(d, "docs/it's boot.md", 'docs/my roles & co/'),
      args: ['agent', '--name', 'porter'],
   },
   // The owner's name is asked for, never passed, so the answers are piped. "@jane"
   // cannot start a plain YAML scalar, so the first decision record lists it
   // double-quoted; leji.json and the prose keep the name as given.
   {
      name: 'init with piped answers (an owner name that needs quoting: the decision record quotes it)',
      setup: () => {},
      args: ['init'],
      stdin:
         ['demo-context', 'A demo layer.', 'docs', '@jane', 'jane@example.invalid', 'y', 'y', 'n', 'n', 'n'].join(
            '\n',
         ) + '\n',
   },
   // The agent-token rule admits "123" and "true", which YAML resolves to a number and
   // a boolean: the profile's id, name and role are double-quoted so they stay strings.
   {
      name: 'agent --name 123 --role true (a name and a role YAML resolves are written quoted)',
      setup: seedLayer,
      args: ['agent', '--name', '123', '--role', 'true'],
   },
   {
      name: 'init --dry-run with existing vendor file',
      setup: (d) => fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'pre-existing config\n'),
      args: ['init', '--yes', '--dry-run'],
   },
   {
      name: 'init refusal (layer already exists)',
      setup: (d) => seedLayer(d),
      args: ['init', '--yes'],
   },
   {
      name: 'init --agent cursor (directory-style)',
      setup: () => {},
      args: ['init', '--yes', '--name', 'demo', '--agent', 'cursor'],
   },
   // The context root is asked for, never passed, so the answers are piped. "." is the
   // repository root, which the manifest schema admits as `rootPath`: the layer is
   // scaffolded at the top of the repository with no prefix on any path, `context/`
   // and never `.context/`. Every category and the indexed level are chosen, so each
   // file init writes under the root in team mode, the mode a piped run takes, is in
   // the compared tree.
   {
      name: 'init with piped answers (the context root "." scaffolds at the repository root)',
      setup: () => {},
      args: ['init'],
      stdin:
         ['demo-context', 'A demo layer.', '.', 'Demo Owner', 'owner@example.invalid', 'y', 'y', 'y', 'y', 'y'].join(
            '\n',
         ) + '\n',
   },
   // `--level indexed` is the level question's default answer, so an empty tenth line
   // claims the indexed level and the machine changelog is written.
   {
      name: 'init --level indexed with piped answers (an empty answer to the level question claims indexed)',
      setup: () => {},
      args: ['init', '--level', 'indexed'],
      stdin:
         ['demo-context', 'A demo layer.', 'docs', 'Demo Owner', 'owner@example.invalid', 'y', 'y', 'y', 'y', ''].join(
            '\n',
         ) + '\n',
   },
   {
      name: 'adopt draft (existing docs + mixed vendor file)',
      setup: (d) => {
         fs.mkdirSync(path.join(d, 'docs'));
         fs.writeFileSync(path.join(d, 'docs', 'README.md'), '# Docs\n');
         fs.writeFileSync(
            path.join(d, 'CLAUDE.md'),
            'Read docs/boot-profile.md first. Never deploy Fridays.\nRun tests.\n',
         );
      },
      args: ['adopt', '--yes'],
   },
   {
      name: 'adopt --wire-adapters',
      setup: (d) => fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'Always run tests.\n'),
      args: ['adopt', '--yes', '--wire-adapters'],
   },
   // The second step of the two-step adoption, against a layer that already exists.
   // The whole sequence is user-facing output no scenario covered: the wiring run,
   // the conformant end state it produces, the idempotent re-run, and the archive
   // skip that keeps a re-wire from bumping the migration doc to `-2`.
   {
      name: 'adopt --wire-adapters against an existing layer',
      setup: adoptedWithUnwiredEntrypoint,
      args: ['adopt', '--yes', '--wire-adapters'],
   },
   {
      name: 'adopt --wire-adapters --dry-run against an existing layer (wire-only header)',
      setup: adoptedWithUnwiredEntrypoint,
      args: ['adopt', '--yes', '--wire-adapters', '--dry-run'],
   },
   { name: 'validate after wiring an existing layer', setup: adoptedAndWired, args: ['validate'] },
   {
      name: 'adopt --wire-adapters is idempotent (nothing left to wire)',
      setup: adoptedAndWired,
      args: ['adopt', '--yes', '--wire-adapters'],
   },
   {
      name: 'adopt --wire-adapters skips a byte-identical existing archive',
      setup: adoptedWiredThenEntrypointRestored,
      args: ['adopt', '--yes', '--wire-adapters'],
   },
   {
      name: 'adopt --wire-adapters skips an existing archive with CRLF line endings',
      setup: adoptedWiredThenEntrypointRestoredWithCrlf,
      args: ['adopt', '--yes', '--wire-adapters'],
   },
   {
      name: 'adopt --wire-adapters against a layer adopted before the entrypoint existed (governance mapped, the entrypoint listed)',
      setup: adoptedBeforeEntrypointExisted,
      args: ['adopt', '--yes', '--wire-adapters'],
      expectTree: [
         '.gitignore',
         '.leji/.gitignore',
         '.leji/work/onboarding-brief.md',
         'AGENTS.md',
         'CLAUDE.md',
         'docs/agents/core.md',
         'docs/boot-profile.md',
         'docs/context-index.json',
         'docs/context/decisions.md',
         'docs/context/domain.md',
         'docs/context/governance.md',
         'docs/context/system.md',
         'docs/decisions/0001-adopt-leji.md',
         'docs/domain/glossary.md',
         'docs/governance/imported-claude.md',
         'docs/system/invariants.md',
         'leji.json',
      ],
      expectEntries: { 'docs/context/governance.md': RELEASED_GOVERNANCE_PAGE },
   },
   {
      name: 'adopt --dry-run',
      setup: (d) => fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'x\n'),
      args: ['adopt', '--yes', '--dry-run'],
   },
   // An index already on disk. `adopt` does not overwrite it: it points the manifest
   // at a fresh non-colliding path, so the plan reads `create docs/leji-context-index.json`.
   // This pins that rename across the three SDKs.
   {
      name: 'adopt --dry-run over an existing index',
      setup: (d) => {
         fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
         fs.writeFileSync(path.join(d, 'docs', 'glossary.md'), '# Glossary\n\nTenant: an account.\n');
         fs.writeFileSync(path.join(d, 'docs', 'context-index.json'), '{}\n');
      },
      args: ['adopt', '--yes', '--dry-run'],
   },
   // Both boot-profile names already on disk. `adopt` takes the next free name with its
   // counter before the extension, so the manifest declares `docs/boot-profile-2.md`,
   // a path the manifest schema accepts. This pins that name, and the tree written
   // around it, across the three SDKs.
   {
      name: 'adopt --yes (both boot-profile names taken: the third is numbered before its extension)',
      setup: (d) => {
         fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
         fs.writeFileSync(path.join(d, 'docs', 'boot-profile.md'), '# An older boot document\n');
         fs.writeFileSync(path.join(d, 'docs', 'leji-boot-profile.md'), '# Another older boot document\n');
      },
      args: ['adopt', '--yes'],
   },
   // `init` does the same: an index that stands is the team's until leji.json declares it.
   {
      name: 'init --dry-run over an existing index',
      setup: (d) => {
         fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
         fs.writeFileSync(path.join(d, 'docs', 'context-index.json'), '{}\n');
      },
      args: ['init', '--yes', '--name', 'demo-context', '--dry-run'],
      expectTree: ['docs/context-index.json'],
      expectOut: planCreates('docs/leji-context-index.json'),
   },
   // `leji index` on a tree that cannot be indexed. The generator declines to write,
   // so no SDK may claim the file as written or seed a changelog off it. TypeScript
   // had this rule and the other two did not, which is invisible to a comparison
   // harness only while the divergence is absent.
   {
      name: 'index on a tree that cannot be indexed',
      setup: (d) => {
         fs.mkdirSync(path.join(d, 'docs', 'domain'), { recursive: true });
         fs.writeFileSync(
            path.join(d, 'docs', 'domain', 'glossary.md'),
            '---\nid: Not_Valid_ID\n---\n\n# Glossary\n\nTenant: an account.\n',
         );
      },
      args: ['index'],
   },
   // A tree that cannot be indexed: the frontmatter id is not lowercase-hyphen, so
   // generation fails. All three must decline to write the index, decline to claim
   // it, print the finding, and exit nonzero. Without this the failure path is
   // pinned in one SDK only and the other two can regress while parity stays green.
   {
      name: 'adopt a tree that cannot be indexed',
      // An entrypoint to import maps docs/governance/ whole, what it already holds included.
      setup: (d) => {
         fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'Ask before a deploy.\n');
         fs.mkdirSync(path.join(d, 'docs', 'governance'), { recursive: true });
         fs.writeFileSync(
            path.join(d, 'docs', 'governance', 'glossary.md'),
            '---\nid: Not_Valid_ID\n---\n\n# Glossary\n\nTenant: an account.\n',
         );
      },
      args: ['adopt', '--yes'],
   },
   { name: 'detect --json (no hosts)', setup: () => {}, args: ['detect', '--json'] },
   // `detect` also reports the repository's own dependency ecosystem, so both of
   // its output forms are compared over planted roots.
   ...ECOSYSTEM_SCENARIOS,
   // The declaration offer prints in every mode except --json, and runs nothing
   // under --yes: all three SDKs must say the same words in the same order.
   ...DEPENDENCY_SCENARIOS,
   ...ADOPT_SCENARIOS,
   // The generated CI job and hook: bytes, action, and the ownership decision.
   ...CI_SCENARIOS,
   ...CI_OWNERSHIP_SCENARIOS,
   {
      name: "ci --provider github (an earlier release's workflow with CRLF line endings is updated)",
      setup: seedLayerWithLegacyGithubCrlf,
      args: ['ci', '--provider', 'github'],
   },
   ...CI_HOOK_SCENARIOS,
   { name: 'start with no manifest', setup: () => {}, args: ['start'] },
   // --- working mode (solo / team) ---
   {
      name: 'init --mode solo',
      setup: () => {},
      args: ['init', '--yes', '--mode', 'solo', '--name', 'demo-context'],
      expectTree: WRITTEN_BY_DEFAULT.solo,
   },
   ...MODES.map((mode): Scenario => ({
      name: `adopt --yes --mode ${mode} (nothing stands, and nothing is imported)`,
      setup: () => {},
      args: ['adopt', '--yes', '--mode', mode],
      expectTree: WRITTEN_BY_DEFAULT[mode],
   })),
   {
      name: 'adopt --yes --mode solo (an AGENTS.md is imported)',
      setup: standing({ 'AGENTS.md': 'Ask before a deploy.\n' }),
      args: ['adopt', '--yes', '--mode', 'solo'],
      expectTree: WRITTEN_BY_DEFAULT.soloImport,
      expectEntries: { 'AGENTS.md': 'Ask before a deploy.\n' },
   },
   {
      name: 'init with piped answers (an empty line for every question gives the files of --yes)',
      setup: () => {},
      args: ['init'],
      stdin: '\n'.repeat(10),
      expectTree: WRITTEN_BY_DEFAULT.team,
   },
   {
      name: 'init --mode team (explicit)',
      setup: () => {},
      args: ['init', '--yes', '--mode', 'team', '--name', 'demo-context'],
   },
   {
      name: 'init --mode solo --level indexed (seeded changelog, no dot-paths)',
      setup: () => {},
      args: ['init', '--yes', '--mode', 'solo', '--level', 'indexed', '--name', 'demo-context'],
   },
   {
      name: 'init --mode solo --dry-run',
      setup: () => {},
      args: ['init', '--yes', '--mode', 'solo', '--dry-run', '--name', 'demo-context'],
   },
   { name: 'init --mode bogus (reject)', setup: () => {}, args: ['init', '--yes', '--mode', 'bogus'] },
   { name: 'init --mode (missing value)', setup: () => {}, args: ['init', '--yes', '--mode'] },
   {
      name: 'adopt --mode solo (existing docs root)',
      setup: (d) => {
         fs.mkdirSync(path.join(d, 'docs'));
         fs.writeFileSync(path.join(d, 'docs', 'README.md'), '# Docs\n');
      },
      args: ['adopt', '--yes', '--mode', 'solo'],
   },
   {
      name: 'adopt --mode solo (doc/ root variant)',
      setup: (d) => {
         fs.mkdirSync(path.join(d, 'doc'));
         fs.writeFileSync(path.join(d, 'doc', 'README.md'), '# Docs\n');
      },
      args: ['adopt', '--yes', '--mode', 'solo'],
   },
   {
      name: 'adopt --mode solo --dry-run',
      setup: (d) => fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'x\n'),
      args: ['adopt', '--yes', '--mode', 'solo', '--dry-run'],
   },
   {
      name: 'adopt --mode solo (an existing business folder is left alone)',
      setup: standing({ 'docs/business/identity.md': '# Mine already\n' }),
      args: ['adopt', '--yes', '--mode', 'solo'],
      expectTree: [
         ...WRITTEN_BY_DEFAULT.solo.map((rel) => rel.replace('docs/business/', 'docs/leji-business/')),
         'docs/business/identity.md',
      ],
      expectOut: [passedOverTopic('business')],
   },
   // --- folders and files that stand at the scaffold's names ---
   ...(['init', 'adopt'] as const).flatMap((command): Scenario[] => [
      ...MODES.map((mode): Scenario => ({
         name: `${command} --yes --mode ${mode} (existing content is left alone and the next names are used)`,
         setup: standing(EXISTING_CONTENT),
         args: [command, '--yes', '--mode', mode],
         expectTree: [...Object.keys(EXISTING_CONTENT), ...WRITTEN_BESIDE_EXISTING[mode]],
         expectEntries: EXISTING_CONTENT,
         expectOut: EXISTING_CONTENT_LINES[mode],
      })),
      {
         name: `${command} --dry-run (existing content: the plan and the lines name the next names)`,
         setup: standing(EXISTING_CONTENT),
         args: [command, '--yes', '--dry-run'],
         expectTree: Object.keys(EXISTING_CONTENT),
         expectOut: [
            ...planCreates(...WRITTEN_BESIDE_EXISTING.team.filter((rel) => rel.startsWith('docs/leji-'))),
            ...EXISTING_CONTENT_LINES.team,
         ],
      },
      {
         name: `${command} --dry-run --json (existing content: the document carries no line)`,
         setup: standing(EXISTING_CONTENT),
         args: [command, '--yes', '--dry-run', '--json'],
         expectTree: Object.keys(EXISTING_CONTENT),
      },
      {
         name: `${command} --yes (a folder in another letter case is left alone)`,
         setup: standing({ 'docs/Engineering/invariants.md': '# Our invariants\n' }),
         args: [command, '--yes'],
         expectTree: [
            ...WRITTEN_BY_DEFAULT.team.map((rel) => rel.replace('docs/engineering/', 'docs/leji-engineering/')),
            'docs/Engineering/invariants.md',
         ],
         expectOut: [passedOverLine('docs/Engineering/', 'docs/leji-engineering/', 'docs/context/engineering.md')],
      },
   ]),
   {
      name: 'init --yes (a boot profile that stands is kept, and the last line names what it may point to)',
      setup: standing({
         'docs/boot-profile.md': '# Ours\n\n## Identity\n\nAcme sends invoices.\n',
         'docs/decisions/0001-use-postgres.md': '# Use Postgres\n',
      }),
      args: ['init', '--yes', '--name', 'demo-context'],
      expectTree: [
         ...WRITTEN_BY_DEFAULT.team.map((rel) => rel.replace('docs/decisions/', 'docs/leji-decisions/')),
         'docs/decisions/0001-use-postgres.md',
      ],
      expectOut: [
         passedOverTopic('decisions'),
         'docs/boot-profile.md already exists and is kept as the boot profile. It may point to files outside the layer: docs/decisions/.',
      ],
   },
   ...(
      [
         ['a governance folder is left outside, and the last line names it', GOVERNANCE_NOTES],
         ['the AGENTS.md that points to it is kept too', { 'AGENTS.md': FULL_REDIRECT }],
      ] as [string, Record<string, string>][]
   ).map(([what, beside]): Scenario => {
      const files = { 'docs/boot-profile.md': '# Ours\n\n## Identity\n\nAcme sends invoices.\n', ...beside };
      const left = beside === GOVERNANCE_NOTES;
      return {
         name: `init --yes (a boot profile that stands is kept: ${what})`,
         setup: standing(files),
         args: ['init', '--yes', '--name', 'demo-context'],
         expectTree: left
            ? [...withoutGuardrails(WRITTEN_BY_DEFAULT.team), ...Object.keys(beside)]
            : WRITTEN_BY_DEFAULT.team,
         expectEntries: files,
         expectOut: left
            ? [
                 governanceLeft('docs/governance/'),
                 'docs/boot-profile.md already exists and is kept as the boot profile. It may point to files outside the layer: docs/governance/.',
              ]
            : [],
      };
   }),
   {
      name: 'init --yes (two engineering folders that stand: the third name is numbered)',
      setup: standing({ 'docs/engineering/a.md': '# A\n', 'docs/leji-engineering/b.md': '# B\n' }),
      args: ['init', '--yes', '--name', 'demo-context'],
      expectTree: [
         ...WRITTEN_BY_DEFAULT.team.map((rel) => rel.replace('docs/engineering/', 'docs/engineering-2/')),
         'docs/engineering/a.md',
         'docs/leji-engineering/b.md',
      ],
      expectOut: ['docs/engineering/', 'docs/leji-engineering/'].map((dir) =>
         passedOverLine(dir, 'docs/engineering-2/', 'docs/context/engineering.md'),
      ),
   },
   {
      name: 'init --mode solo (business and work folders that stand: the starters go in the next names)',
      setup: standing({ 'docs/business/identity.md': '# Us\n', 'docs/work/notes.md': '# Notes\n' }),
      args: ['init', '--yes', '--mode', 'solo', '--name', 'demo-context'],
      expectTree: [
         ...WRITTEN_BY_DEFAULT.solo.map((rel) => rel.replace(/^docs\/(business|work)\//, 'docs/leji-$1/')),
         'docs/business/identity.md',
         'docs/work/notes.md',
      ],
      expectOut: ['business', 'work'].map((topic) => passedOverTopic(topic)),
   },
   {
      name: 'init with piped answers (no system category: the boot profile names no invariants file)',
      setup: () => {},
      args: ['init'],
      stdin: answering('y', 'n', 'n', 'n', 'n'),
      expectTree: [
         '.gitignore',
         '.leji/.gitignore',
         '.leji/work/onboarding-brief.md',
         'AGENTS.md',
         'docs/agents/core.md',
         'docs/boot-profile.md',
         'docs/context-index.json',
         'docs/context/decisions.md',
         'docs/context/product.md',
         'docs/decisions/0001-adopt-leji.md',
         'docs/product/glossary.md',
         'leji.json',
      ],
   },
   // The description names a folder the run also passes over, and holds the characters a
   // replacement text can read as a pattern. It is written as typed.
   {
      name: 'init with piped answers (a description that names a standing folder is written as typed)',
      setup: standing({ 'docs/decisions/0001-use-postgres.md': '# Use Postgres\n' }),
      args: ['init'],
      stdin:
         [
            'demo-context',
            'Our ADRs live in `docs/decisions/`, and $& costs $$5.',
            'docs',
            'Demo Owner',
            'owner@example.invalid',
            'y',
            'y',
            'n',
            'n',
            'n',
         ].join('\n') + '\n',
      expectTree: [
         ...WRITTEN_WITHOUT_WORK_AND_GUARDRAILS.map((rel) => rel.replace('docs/decisions/', 'docs/leji-decisions/')),
         'docs/decisions/0001-use-postgres.md',
      ],
      expectOut: [passedOverTopic('decisions')],
   },
   // --- what stands where Guardrails keeps its documents ---
   // A plain folder is selected only where the person said yes, Enter included, or where an
   // entrypoint is imported into it; else it is left outside, with one line.
   ...(
      [
         { how: 'init --yes', args: ['init', '--yes'] },
         { how: 'adopt --yes, nothing to import', args: ['adopt', '--yes'] },
         { how: 'init, a typed yes', args: ['init'], stdin: answering('y', 'y', 'y', 'yes', 'n'), selected: true },
         { how: 'init, an empty line for every question', args: ['init'], stdin: '\n'.repeat(10), selected: true },
         { how: 'adopt --yes, an AGENTS.md is imported', args: ['adopt', '--yes'], imports: true, selected: true },
      ] as { how: string; args: string[]; stdin?: string; imports?: boolean; selected?: boolean }[]
   ).flatMap(({ how, args, stdin, imports = false, selected = false }): Scenario[] => {
      const files = { ...GOVERNANCE_NOTES, ...(imports ? { 'AGENTS.md': 'Ask before a deploy.\n' } : {}) };
      const written = imports ? WRITTEN_BY_DEFAULT.teamImport : WRITTEN_BY_DEFAULT.team;
      const line = selected ? GOVERNANCE_SELECTED : governanceLeft('docs/governance/');
      const run = { setup: standing(files), stdin, expectEntries: files };
      return [
         {
            ...run,
            name: `a standing docs/governance/ is ${selected ? 'selected' : 'left outside'} (${how})`,
            args,
            expectTree: [...(selected ? written : withoutGuardrails(written)), ...Object.keys(GOVERNANCE_NOTES)],
            expectOut: [line],
            expectIndexed: {
               governance: selected
                  ? [
                       ...Object.keys(GOVERNANCE_NOTES),
                       ...(imports ? ['docs/governance/imported-agents.md'] : []),
                       'docs/governance/operating-rules.md',
                    ]
                  : [],
            },
         },
         {
            ...run,
            name: `a standing docs/governance/ is ${selected ? 'selected' : 'left outside'} (${how}, --dry-run)`,
            args: [...args, '--dry-run'],
            expectTree: Object.keys(files),
            expectOut: [
               line,
               ...planCreates('docs/context/work.md', ...(selected ? ['docs/context/guardrails.md'] : [])),
            ],
         },
      ];
   }),
   {
      name: 'init --yes (a governance folder in another letter case is left outside)',
      setup: standing({ 'docs/Governance/notes.md': '# Notes\n' }),
      args: ['init', '--yes', '--name', 'demo-context'],
      expectTree: [...withoutGuardrails(WRITTEN_BY_DEFAULT.team), 'docs/Governance/notes.md'],
      expectEntries: { 'docs/Governance/notes.md': '# Notes\n' },
      expectOut: [governanceLeft('docs/Governance/')],
      expectIndexed: { governance: [] },
   },
   // An import goes into a plain folder of exactly that name or a new one. Over anything
   // else the command ends before its first write.
   ...(
      [
         ['a governance folder in another letter case', 'docs/Governance', { 'docs/Governance/notes.md': '# Notes\n' }],
         ['docs/governance links to another folder', 'docs/governance', { 'docs/work/notes.md': '# Notes\n' }],
      ] as [string, string, Record<string, string>][]
   ).map(([what, stands, notes]): Scenario => {
      const files = { ...notes, 'AGENTS.md': 'Ask before a deploy.\n' };
      const links: Record<string, string> = stands === 'docs/governance' ? { [stands]: 'work' } : {};
      return {
         name: `adopt --yes (${what}: an import is refused, and nothing is written)`,
         setup: linkedEntrypoint(files, links),
         args: ['adopt', '--yes'],
         expectTree: [...Object.keys(files), ...Object.keys(links)],
         expectEntries: {
            ...files,
            ...Object.fromEntries(Object.entries(links).map(([rel, target]) => [rel, `symlink -> ${target}`])),
         },
         expectRun: {
            exit: 2,
            stdout: '',
            stderr: `leji: ${stands} already exists, and leji adopt puts imported entrypoints in docs/governance/. Rename or move it, then run the command again. Nothing was written.\n`,
         },
      };
   }),
   // --- a page that cannot be written ---
   // What stands at a planned page's own name can mean that no write makes the page: the dry
   // run and the run both end there, before the first write.
   ...(
      [
         ['a broken link', { [RULES_PAGE]: 'gone.md' }, {}],
         ['a link outside', { [RULES_PAGE]: ESCAPE_TARGET }, {}],
         ['a folder', {}, { [`${RULES_PAGE}/notes.md`]: '# Notes\n' }],
      ] as [string, Record<string, string>, Record<string, string>][]
   ).flatMap(([what, links, held]): Scenario[] =>
      (['init', 'adopt'] as const).flatMap((command) => {
         const imports = command === 'adopt' ? { 'AGENTS.md': 'Ask before a deploy.\n' } : {};
         const files = { ...GOVERNANCE_NOTES, ...imports, ...held };
         return refusedAtPage(`${what} at the operating rules`, RULES_PAGE, files, links, {
            args: command === 'init' ? ['init'] : ['adopt', '--yes'],
            stdin: command === 'init' ? '\n'.repeat(10) : undefined,
         });
      }),
   ),
   ...(
      [
         ['a broken link at AGENTS.md', 'AGENTS.md', { 'AGENTS.md': 'nothing-here.md' }],
         ['a broken link at the boot profile', BOOT_PAGE, { [BOOT_PAGE]: 'gone.md' }],
         [
            'broken links at AGENTS.md and leji.json, to one missing file',
            'AGENTS.md',
            { 'AGENTS.md': 'missing.md', 'leji.json': 'missing.md' },
         ],
         [
            'broken links at AGENTS.md and .gitignore, to one missing file',
            'AGENTS.md',
            { 'AGENTS.md': 'missing.md', '.gitignore': 'missing.md' },
         ],
         ['a link to itself', BOOT_PAGE, { [BOOT_PAGE]: 'boot-profile.md' }],
         ['a link to a child of a file', BOOT_PAGE, { [BOOT_PAGE]: '../README.md/child.md' }],
         ['a link to the index, not yet written', BOOT_PAGE, { [BOOT_PAGE]: 'context-index.json' }],
         ['a link to a child of leji.json', 'AGENTS.md', { 'AGENTS.md': 'leji.json/child.md' }],
      ] as [string, string, Record<string, string>][]
   ).flatMap(([what, rel, links]) =>
      refusedAtPage(what, rel, { 'README.md': '# Ours\n' }, links, { args: ['init', '--yes'] }),
   ),
   // The context root is a link to a file the run writes first, or into leji's private folder.
   ...(['init', 'adopt'] as const).flatMap((command) =>
      ['leji.json', '.gitignore', '.leji/mounts'].flatMap((target) =>
         [false, true].flatMap((linked) =>
            refusedAtPage(
               `docs is a link to ${target}${linked ? ', and AGENTS.md to the boot profile there' : ''}`,
               BOOT_PAGE,
               { 'README.md': '# Ours\n', ...(target === '.leji/mounts' ? { '.leji/mounts/a.md': 'A\n' } : {}) },
               { docs: target, ...(linked ? { 'AGENTS.md': BOOT_PAGE } : {}) },
               { args: [command, '--yes'] },
            ),
         ),
      ),
   ),
   // A link that gives the page, now or once the run has written the file it leads to, is
   // left as it is.
   ...(
      [
         ['AGENTS.md links to the boot profile', { 'AGENTS.md': BOOT_PAGE }, false],
         ['the operating rules link to the boot profile', { [RULES_PAGE]: '../boot-profile.md' }, true],
         ['the operating rules link to leji.json', { [RULES_PAGE]: '../../leji.json' }, true],
         ['the operating rules link to a file of the repository', { [RULES_PAGE]: '../../README.md' }, true],
      ] as [string, Record<string, string>, boolean][]
   ).flatMap(([what, links, asks]) => {
      const files = { 'README.md': '# Ours\n' };
      const run = {
         setup: linkedPages(files, links),
         stdin: asks ? '\n'.repeat(10) : undefined,
         expectEntries: entriesOf(files, links),
      };
      const args = asks ? ['init'] : ['init', '--yes'];
      return [
         {
            ...run,
            name: `${args.join(' ')} --dry-run (${what})`,
            args: [...args, '--dry-run'],
            expectTree: [...Object.keys(files), ...Object.keys(links)],
            expectRun: { exit: 0, stderr: '' },
         },
         {
            ...run,
            name: `${args.join(' ')} (${what})`,
            args,
            expectTree: [...WRITTEN_BY_DEFAULT.team, ...Object.keys(files)],
            expectRun: { exit: 0, stderr: '' },
         },
      ];
   }),
   // What the write makes of these two depends on the disk, so the dry run alone is compared:
   // it refuses neither.
   ...(
      [
         ['in another letter case', 'docs', 'docs/BOOT-PROFILE.md'],
         ['in another letter case outside ASCII', '\u00c9quipe', '\u00e9quipe/boot-profile.md'],
      ] as const
   ).map(([what, root, target]): Scenario => ({
      name: `init --dry-run with piped answers (AGENTS.md links to the boot profile ${what})`,
      setup: linkedPages({}, { 'AGENTS.md': target }),
      args: ['init', '--dry-run'],
      stdin: ['demo-context', '', root, ...Array<string>(7).fill('')].join('\n') + '\n',
      expectTree: ['AGENTS.md'],
      expectEntries: { 'AGENTS.md': `symlink -> ${target}` },
      expectRun: { exit: 0, stderr: '' },
   })),
   // A repository folder that is not there yet holds no page to refuse.
   ...(['init', 'adopt'] as const).flatMap((command): Scenario[] => {
      const args = [command, '--yes', '--dir', 'new'];
      return [
         {
            name: `${command} --yes --dry-run (the repository folder does not exist yet)`,
            setup: () => {},
            args: [...args, '--dry-run'],
            expectTree: [],
            expectRun: { exit: 0, stderr: '' },
         },
         {
            name: `${command} --yes (the repository folder does not exist yet)`,
            setup: () => {},
            args,
            expectTree: WRITTEN_BY_DEFAULT.team.map((rel) => `new/${rel}`),
            expectRun: { exit: 0, stderr: '' },
         },
      ];
   }),
   // A byte order mark at the start of an entrypoint is white space, so it is no content of
   // its own and the archive does not hold it.
   {
      name: 'adopt --yes (a byte order mark before the redirect: nothing is imported, and docs/governance/ is left outside)',
      setup: standing({ ...GOVERNANCE_NOTES, 'AGENTS.md': '\u{FEFF}' + FULL_REDIRECT }),
      args: ['adopt', '--yes'],
      expectTree: [...withoutGuardrails(WRITTEN_BY_DEFAULT.team), ...Object.keys(GOVERNANCE_NOTES)],
      expectEntries: { ...GOVERNANCE_NOTES, 'AGENTS.md': '\u{FEFF}' + FULL_REDIRECT },
      expectOut: [governanceLeft('docs/governance/')],
      expectIndexed: { governance: [] },
   },
   {
      name: 'adopt --yes (a byte order mark before content: the archive starts at the content)',
      setup: standing({ 'AGENTS.md': '\u{FEFF}# Rules\n\nAsk before a deploy.\n' }),
      args: ['adopt', '--yes'],
      expectTree: WRITTEN_BY_DEFAULT.teamImport,
      expectEntries: {
         'AGENTS.md': '\u{FEFF}# Rules\n\nAsk before a deploy.\n',
         'docs/governance/imported-agents.md': agentsArchive('# Rules\n\nAsk before a deploy.'),
      },
   },
   // An archive the released Python or Go CLI wrote is still that entrypoint's archive, so no
   // other is written beside it.
   ...(['python', 'go'] as const).map((writer): Scenario => ({
      name: `adopt --wire-adapters (an archive that the released ${writer === 'go' ? 'Go' : 'Python'} CLI wrote is used)`,
      setup: (d) => {
         fs.writeFileSync(path.join(d, 'AGENTS.md'), RELEASED_ARCHIVE.entrypoint);
         nodeRun(['adopt', '--yes'], d);
         const archive = path.join(d, 'docs', 'governance', 'imported-agents.md');
         if (!fs.existsSync(archive)) throw new Error('setup: adopt wrote no archive');
         fs.writeFileSync(archive, RELEASED_ARCHIVE[writer]);
      },
      args: ['adopt', '--yes', '--wire-adapters'],
      expectTree: WRITTEN_BY_DEFAULT.teamImport,
      expectEntries: {
         'AGENTS.md': FULL_REDIRECT,
         'docs/governance/imported-agents.md': RELEASED_ARCHIVE[writer],
      },
   })),
   // The index is written after the archives, so an archive that leads to it is gone when the
   // run ends, and the next free name takes the words.
   {
      name: 'adopt --wire-adapters (an archive that is a link to the index is not used)',
      setup: (d) => {
         fs.writeFileSync(path.join(d, 'AGENTS.md'), '# Rules\n');
         nodeRun(['adopt', '--yes'], d);
         const archive = path.join(d, 'docs', 'governance', 'imported-agents.md');
         fs.renameSync(archive, path.join(d, 'docs', 'context-index.json'));
         fs.symlinkSync('../context-index.json', archive);
      },
      args: ['adopt', '--yes', '--wire-adapters'],
      expectTree: [...WRITTEN_BY_DEFAULT.teamImport, 'docs/governance/imported-agents-2.md'],
      expectEntries: {
         'AGENTS.md': FULL_REDIRECT,
         'docs/governance/imported-agents-2.md': agentsArchive('# Rules'),
         'docs/governance/imported-agents.md': 'symlink -> ../context-index.json',
      },
   },
   // An index to come in another folder is another file, so the archive keeps its name there.
   {
      name: 'adopt --wire-adapters (an index to come in another folder leaves the archive its name)',
      setup: (d) => {
         seedLayer(d);
         const page = seededPage(d, 'governance');
         const file = path.join(d, 'leji.json');
         const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
         manifest.machine = { ...manifest.machine, indexPath: INDEX_NAMED_AS_AN_ARCHIVE };
         fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
         fs.rmSync(path.join(d, 'docs', 'context-index.json'));
         fs.mkdirSync(path.join(d, 'docs', 'other'));
         const selected = '```leji-index\n- path: docs/governance/imported-agents.md\n```\n';
         fs.writeFileSync(path.join(d, page), `# Guardrails\n\n${selected}`);
         fs.writeFileSync(path.join(d, 'AGENTS.md'), '# Rules\n');
      },
      args: ['adopt', '--yes', '--wire-adapters'],
      expectTree: [
         ...WRITTEN_BY_DEFAULT.team.filter((rel) => rel !== 'docs/context-index.json'),
         'docs/governance/imported-agents.md',
         INDEX_NAMED_AS_AN_ARCHIVE,
      ],
      expectEntries: {
         'AGENTS.md': FULL_REDIRECT,
         'docs/governance/imported-agents.md': agentsArchive('# Rules'),
      },
      expectRun: { exit: 0 },
   },
   // The white space round an answer: a byte order mark is, and U+0085 is not.
   ...[
      { what: 'a byte order mark before a yes is a yes', answer: '\u{FEFF}yes', selected: true },
      { what: 'U+0085 alone is no yes', answer: '\u0085', selected: false },
      // A line ends at LF alone, so what follows one of these is in the same answer.
      { what: 'a no after a lone CR is a no', answer: '\rn', selected: false },
      { what: 'a no after U+2028 is a no', answer: '\u2028n', selected: false },
      { what: 'a yes between U+2029 and U+2028 is a yes', answer: '\u2029yes\u2028', selected: true },
   ].map(({ what, answer, selected }): Scenario => ({
      name: `init with piped answers (${what}: docs/governance/ is ${selected ? 'selected' : 'not asked for'})`,
      setup: standing(GOVERNANCE_NOTES),
      args: ['init'],
      stdin: answering('y', 'y', 'y', answer, 'n'),
      expectTree: [
         ...(selected ? WRITTEN_BY_DEFAULT.team : withoutGuardrails(WRITTEN_BY_DEFAULT.team)),
         ...Object.keys(GOVERNANCE_NOTES),
      ],
      expectOut: selected ? [GOVERNANCE_SELECTED] : [],
   })),
   {
      name: 'init with piped answers (a byte order mark before the context root is no part of it)',
      setup: () => {},
      args: ['init'],
      stdin:
         ['demo-context', '', '\u{FEFF}kb', 'Demo Owner', 'owner@example.invalid', '', '', '', '', ''].join('\n') +
         '\n',
      expectTree: WRITTEN_BY_DEFAULT.team.map((rel) => rel.replace(/^docs\//, 'kb/')),
   },
   {
      name: 'init with piped answers (U+2029 before the context root is no line end)',
      setup: () => {},
      args: ['init'],
      stdin:
         ['demo-context', '', '\u2029kb', 'Demo Owner', 'owner@example.invalid', '', '', '', '', ''].join('\n') + '\n',
      expectTree: WRITTEN_BY_DEFAULT.team.map((rel) => rel.replace(/^docs\//, 'kb/')),
   },
   // The brief is filled in one pass, so a context root that has a placeholder's text stays.
   {
      name: 'init --mode solo with piped answers (a context root named as a placeholder of the brief is written as it is)',
      setup: () => {},
      args: ['init', '--mode', 'solo'],
      stdin:
         [
            'demo-context',
            '',
            '<writing-style-from-repository>',
            'Demo Owner',
            'owner@example.invalid',
            '',
            '',
            '',
         ].join('\n') + '\n',
      expectTree: WRITTEN_BY_DEFAULT.solo.map((rel) => rel.replace(/^docs\//, '<writing-style-from-repository>/')),
      expectEntries: { [BRIEF]: soloBrief('<writing-style-from-repository>') },
   },
   // A later import into the new layer's own folder: the Guardrails page lists it whole.
   ...[false, true].map((imported): Scenario => {
      const first = imported ? 'an adopt that imported an AGENTS.md' : 'init --yes';
      return {
         name: `adopt --wire-adapters (a CLAUDE.md added after ${first}: archived, in the index, and the Guardrails page unchanged)`,
         setup: (d) => {
            if (imported) fs.writeFileSync(path.join(d, 'AGENTS.md'), 'Run the tests.\n');
            nodeRun(imported ? ['adopt', '--yes'] : ['init', '--yes', '--name', 'demo-context'], d);
            if (!fs.existsSync(path.join(d, 'leji.json'))) throw new Error(`setup: ${first} wrote no layer`);
            fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'Ask before a deploy.\n');
         },
         args: ['adopt', '--yes', '--wire-adapters'],
         expectTree: [
            ...(imported ? WRITTEN_BY_DEFAULT.teamImport : WRITTEN_BY_DEFAULT.team),
            'CLAUDE.md',
            'docs/governance/imported-claude.md',
         ],
         expectEntries: {
            'docs/context/guardrails.md': GUARDRAILS_PAGE,
            'AGENTS.md': FULL_REDIRECT,
            'CLAUDE.md': FULL_REDIRECT,
         },
         expectIndexed: {
            governance: [
               ...(imported ? ['docs/governance/imported-agents.md'] : []),
               'docs/governance/imported-claude.md',
               'docs/governance/operating-rules.md',
            ],
         },
      };
   }),
   // --- a layer that 1.5.3 set up, or wired ---
   ...(['LF', 'CRLF'] as const).flatMap((eol) =>
      ACROSS_VERSIONS.wired.flatMap((wired): Scenario[] => {
         const { before, ends } = acrossVersions(wired, eol);
         const wire = ['adopt', '--yes', '--wire-adapters'];
         if (!wired.layer.startsWith('topics/')) {
            // The files a stopped 1.5.3 left: none of them, then its archive, then its page too
            // where it writes one.
            const [archive, page] = ['docs/governance/imported-claude.md', 'docs/context/governance.md'];
            const stops = !wired.adds ? [[]] : page in wired.files ? [[], [archive], [archive, page]] : [[], [archive]];
            return stops.map((left) => ({
               name:
                  `adopt --wire-adapters (${wired.layer}${wired.adds ? ` with ${wired.adds} added` : ''}, ${eol}` +
                  `${left.length ? `, its own wire step stopped after ${left.at(-1)}` : ''}: ends as 1.5.3 ends)`,
               setup: standing({ ...before, ...Object.fromEntries(left.map((rel) => [rel, ends[rel]])) }),
               args: wire,
               ...wiredAs153(ends),
            }));
         }
         // Of the layers with topic pages, those that hold an entrypoint of each kind: one
         // imported at setup, and one added after it.
         if (!wired.layer.includes('/adopt') || !wired.adds) return [];
         const what = `(${wired.layer}, ${eol}, wired by 1.5.3`;
         return [
            {
               name: `adopt --wire-adapters ${what}: nothing is left to wire)`,
               setup: standing(ends),
               args: wire,
               expectOut: ['Every vendor entrypoint already redirects to the boot profile; nothing to wire.'],
               ...wiredAs153(ends),
            },
            ...[['validate'], ['index', '--check']].map((args) => ({
               name: `${args.join(' ')} ${what})`,
               setup: standing(ends),
               args,
               expectTree: Object.keys(ends),
               expectRun: { exit: 0 },
            })),
         ];
      }),
   ),
   // --- the context root in another letter case ---
   ...[
      { how: '--yes', args: ['init', '--yes', '--name', 'demo-context'], written: WRITTEN_BY_DEFAULT.team },
      {
         how: 'with piped answers, "docs/" among them',
         args: ['init'],
         stdin:
            [
               'demo-context',
               'A demo layer.',
               'docs/',
               'Demo Owner',
               'owner@example.invalid',
               'y',
               'y',
               'n',
               'n',
               'n',
            ].join('\n') + '\n',
         written: WRITTEN_WITHOUT_WORK_AND_GUARDRAILS,
      },
   ].map(({ how, written, ...run }): Scenario => ({
      name: `init ${how} (a folder Docs that stands is the context root)`,
      setup: standing(NOTES_UNDER_DOCS),
      ...run,
      expectTree: [...written.map((rel) => rel.replace(/^docs\//, 'Docs/')), ...Object.keys(NOTES_UNDER_DOCS)],
      expectEntries: { 'AGENTS.md': FULL_REDIRECT.replace('docs/', 'Docs/') },
   })),
   {
      name: 'init --yes --dry-run (an AGENTS.md that names docs/boot-profile.md keeps the root docs/ beside a folder Docs)',
      setup: standing({ ...NOTES_UNDER_DOCS, 'AGENTS.md': FULL_REDIRECT }),
      args: ['init', '--yes', '--dry-run'],
      expectTree: [...Object.keys(NOTES_UNDER_DOCS), 'AGENTS.md'],
      expectOut: planCreates('docs/boot-profile.md'),
   },
   {
      // On a disk that folds letter case the files land in the folder that stands.
      name: 'init --yes (an AGENTS.md that names docs/boot-profile.md keeps the root docs/ beside a folder Docs)',
      setup: standing({ ...NOTES_UNDER_DOCS, 'AGENTS.md': FULL_REDIRECT }),
      args: ['init', '--yes', '--name', 'demo-context'],
      expectTree: [
         ...WRITTEN_BY_DEFAULT.team.map((rel) =>
            horizonFileSystem().caseFolds ? rel.replace(/^docs\//, 'Docs/') : rel,
         ),
         ...Object.keys(NOTES_UNDER_DOCS),
      ],
      expectEntries: { 'AGENTS.md': FULL_REDIRECT },
      expectOut: ['   docs/boot-profile.md'],
   },
   // --- an onboarding brief from an earlier run ---
   ...(['init', 'adopt'] as const).flatMap((command): Scenario[] => [
      {
         name: `${command} --yes (an earlier onboarding brief is left, and this run's takes the next name)`,
         setup: standing({ [BRIEF]: 'An earlier brief.\n' }),
         args: [command, '--yes'],
         expectTree: [...WRITTEN_BY_DEFAULT.team, NEXT_BRIEF],
         expectEntries: { [BRIEF]: 'An earlier brief.\n' },
         expectOut: [EARLIER_BRIEF_LINE, `   claude "Read ./${NEXT_BRIEF} and follow it."`],
      },
      {
         name: `${command} --yes --dry-run (an earlier onboarding brief: the plan and the line name the next name)`,
         setup: standing({ [BRIEF]: 'An earlier brief.\n' }),
         args: [command, '--yes', '--dry-run'],
         expectTree: [BRIEF],
         expectOut: [...planCreates(NEXT_BRIEF), EARLIER_BRIEF_LINE],
      },
      {
         name: `${command} --yes (an earlier onboarding brief that links to a document: both are left)`,
         setup: (d) => {
            standing({ 'handbook/onboarding.md': LINKED_DOCUMENT })(d);
            fs.mkdirSync(path.join(d, '.leji', 'work'), { recursive: true });
            fs.symlinkSync('../../handbook/onboarding.md', path.join(d, BRIEF));
         },
         args: [command, '--yes'],
         expectTree: [...WRITTEN_BY_DEFAULT.team, NEXT_BRIEF, 'handbook/onboarding.md'],
         expectEntries: {
            [BRIEF]: 'symlink -> ../../handbook/onboarding.md',
            'handbook/onboarding.md': LINKED_DOCUMENT,
         },
         expectOut: [EARLIER_BRIEF_LINE],
      },
   ]),
   {
      name: 'adopt --wire-adapters (a CLAUDE.md added after an init that declined governance over existing content)',
      setup: (d) => {
         standing(EXISTING_CONTENT)(d);
         initWithoutGovernance(d);
         fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'Ask before a deploy.\n');
      },
      args: ['adopt', '--yes', '--wire-adapters'],
      expectTree: [
         ...Object.keys(EXISTING_CONTENT),
         ...withoutGuardrails(WRITTEN_BESIDE_EXISTING.team),
         'CLAUDE.md',
         'docs/governance/imported-claude.md',
         'docs/leji-context/governance.md',
      ],
      expectEntries: { 'docs/leji-context/governance.md': RELEASED_GOVERNANCE_PAGE },
   },
   // An entrypoint that leads through a link to a document is left, in the adopting run and
   // in the later one: the document, the link and, where nothing else is to convert, every
   // other file.
   ...[[], ['--dry-run']].map((flags): Scenario => ({
      name: `${['adopt --yes --wire-adapters', ...flags].join(' ')} (a CLAUDE.md that links to a document is left)`,
      setup: linkedEntrypoint(
         { 'docs/handbook.md': LINKED_DOCUMENT, 'GEMINI.md': 'Ask before a deploy.\n' },
         { 'CLAUDE.md': 'docs/handbook.md' },
      ),
      args: ['adopt', '--yes', '--wire-adapters', ...flags],
      expectTree:
         flags.length > 0
            ? ['CLAUDE.md', 'GEMINI.md', 'docs/handbook.md']
            : [
                 ...WRITTEN_BY_DEFAULT.team,
                 'CLAUDE.md',
                 'GEMINI.md',
                 'docs/decisions/0002-adopt-existing-agent-context.md',
                 'docs/governance/imported-claude.md',
                 'docs/governance/imported-gemini.md',
                 'docs/handbook.md',
              ],
      expectEntries: {
         'CLAUDE.md': 'symlink -> docs/handbook.md',
         'docs/handbook.md': LINKED_DOCUMENT,
         'GEMINI.md': flags.length > 0 ? 'Ask before a deploy.\n' : FULL_REDIRECT,
      },
      expectOut: [leftLinkedLine('CLAUDE.md', 'docs/handbook.md'), ...(flags.length > 0 ? [] : [NOT_REDIRECTING])],
   })),
   ...[[], ['--dry-run']].map((flags): Scenario => ({
      name: `${['adopt --wire-adapters', ...flags].join(' ')} against an existing layer (a CLAUDE.md that links to a document is left, and nothing is written)`,
      setup: linkedEntrypoint({ 'docs/handbook.md': LINKED_DOCUMENT }, { 'CLAUDE.md': 'docs/handbook.md' }, true),
      args: ['adopt', '--yes', '--wire-adapters', ...flags],
      expectTree: [...WRITTEN_BY_DEFAULT.team, 'CLAUDE.md', 'docs/handbook.md'],
      expectEntries: {
         'CLAUDE.md': 'symlink -> docs/handbook.md',
         'docs/handbook.md': LINKED_DOCUMENT,
         'AGENTS.md': FULL_REDIRECT,
      },
      expectOut: [leftLinkedLine('CLAUDE.md', 'docs/handbook.md'), ...(flags.length > 0 ? [] : [NOT_REDIRECTING])],
   })),
   {
      name: 'adopt --wire-adapters against an existing layer that maps no governance (a linked .github is left and a plain GEMINI.md converted)',
      setup: (d) => {
         initWithoutGovernance(d);
         linkedEntrypoint(
            { 'shared/github/copilot-instructions.md': LINKED_DOCUMENT, 'GEMINI.md': 'Ask before a deploy.\n' },
            { '.github': 'shared/github' },
         )(d);
      },
      args: ['adopt', '--yes', '--wire-adapters'],
      expectTree: [
         ...withoutGuardrails(WRITTEN_BY_DEFAULT.team),
         '.github',
         'GEMINI.md',
         'docs/context/governance.md',
         'docs/governance/imported-gemini.md',
         'shared/github/copilot-instructions.md',
      ],
      expectEntries: {
         '.github': 'symlink -> shared/github',
         'docs/context/governance.md': RELEASED_GOVERNANCE_PAGE,
         'shared/github/copilot-instructions.md': LINKED_DOCUMENT,
         'GEMINI.md': FULL_REDIRECT,
      },
      expectOut: [
         leftLinkedLine('.github/copilot-instructions.md', 'shared/github/copilot-instructions.md'),
         NOT_REDIRECTING.replace('CLAUDE.md', '.github/copilot-instructions.md'),
      ],
   },
   {
      name: 'adopt --wire-adapters against an existing layer (the context index would replace the document a CLAUDE.md links to, so the run stops and nothing is written)',
      setup: linkedEntrypoint(
         { 'docs/handbook.md': LINKED_DOCUMENT, 'GEMINI.md': 'Ask before a deploy.\n' },
         { 'docs/context-index.json': 'handbook.md', 'CLAUDE.md': 'docs/handbook.md' },
         true,
      ),
      args: ['adopt', '--yes', '--wire-adapters'],
      expectTree: [...WRITTEN_BY_DEFAULT.team, 'CLAUDE.md', 'GEMINI.md', 'docs/handbook.md'],
      expectEntries: {
         'CLAUDE.md': 'symlink -> docs/handbook.md',
         'docs/context-index.json': 'symlink -> handbook.md',
         'docs/handbook.md': LINKED_DOCUMENT,
         'GEMINI.md': 'Ask before a deploy.\n',
      },
      expectRun: {
         exit: 2,
         stdout: '',
         stderr:
            'leji: wiring writes the context index to "docs/context-index.json", and the file there is "docs/handbook.md", ' +
            'the document "CLAUDE.md" leads to through a link; ' +
            'give the index or the document a file of its own and run again; nothing was written\n',
      },
   },
   {
      name: 'adopt --yes --wire-adapters (a CLAUDE.md that links to AGENTS.md is converted with it)',
      setup: linkedEntrypoint({ 'AGENTS.md': 'Ask before a deploy.\n' }, { 'CLAUDE.md': 'AGENTS.md' }),
      args: ['adopt', '--yes', '--wire-adapters'],
      expectEntries: { 'CLAUDE.md': 'symlink -> AGENTS.md', 'AGENTS.md': FULL_REDIRECT },
   },
   {
      name: 'adopt --wire-adapters against an existing layer (a CLAUDE.md that links to a file listed in vendorAdapters is converted)',
      setup: (d) => {
         linkedEntrypoint({ 'team/agents.md': 'Ask first.\n' }, { 'CLAUDE.md': 'team/agents.md' }, true)(d);
         const at = path.join(d, 'leji.json');
         const manifest = JSON.parse(fs.readFileSync(at, 'utf8'));
         fs.writeFileSync(at, JSON.stringify({ ...manifest, vendorAdapters: ['team/agents.md'] }, null, 2) + '\n');
      },
      args: ['adopt', '--yes', '--wire-adapters'],
      expectEntries: { 'CLAUDE.md': 'symlink -> team/agents.md', 'team/agents.md': FULL_REDIRECT },
      expectOut: ['Listed CLAUDE.md in vendorAdapters in leji.json.'],
   },
   {
      name: 'adopt --wire-adapters against an existing layer (a CLAUDE.md that links to a document that is already the redirect is left with no line)',
      setup: linkedEntrypoint({ 'team/pointer.md': FULL_REDIRECT }, { 'CLAUDE.md': 'team/pointer.md' }, true),
      args: ['adopt', '--yes', '--wire-adapters'],
      expectTree: [...WRITTEN_BY_DEFAULT.team, 'CLAUDE.md', 'team/pointer.md'],
      expectEntries: { 'CLAUDE.md': 'symlink -> team/pointer.md', 'team/pointer.md': FULL_REDIRECT },
      expectOut: ['Every vendor entrypoint already redirects to the boot profile; nothing to wire.'],
   },
   // --- read commands on the indexed example (neutralized) ---
   { name: 'validate --content', setup: seedLayer, args: ['validate', '--content'] },
   // A layer exactly as init scaffolds it, placeholders and fallback owner included, is
   // leji's own output: the three CLIs give one answer and one exported tree for it.
   { name: 'export --strict on a freshly scaffolded layer', setup: seedLayer, args: ['export', '--strict', '--json'] },
   {
      name: 'validate --content with unconfirmed inferences',
      setup: (d) => {
         seedLayer(d);
         fs.writeFileSync(
            path.join(d, seededFolder(d, 'system'), 'invariants.md'),
            '# System Invariants\n\n- TODO(confirm-invariant): money is integer minor units\n',
         );
      },
      args: ['validate', '--content'],
   },
   { name: 'conformance --explain', setup: seedLayer, args: ['conformance', '--explain'] },
   { name: 'validate', setup: copyExample, args: ['validate'] },
   { name: 'validate --json', setup: copyExample, args: ['validate', '--json'] },
   {
      // A fixture whose errors carry Leji's OWN messages (exit 1 + error JSON).
      // We avoid fixtures that trip a JSON-schema enum/type error: that message
      // text is generated by each SDK's schema library (ajv / Go / jsonschema)
      // and intentionally is NOT required to match (the shared-fixtures harness
      // compares rule/severity/path for those, not the library message).
      name: 'validate (error fixture, Leji messages)',
      setup: (d) => fs.cpSync(path.join(repoRoot, 'fixtures', 'invalid-missing-boot-profile'), d, { recursive: true }),
      args: ['validate', '--json'],
   },
   {
      // The boot-agents-default warning message must be byte-identical across SDKs.
      name: 'validate (boot-agents-default warning)',
      setup: (d) => fs.cpSync(path.join(repoRoot, 'fixtures', 'warn-boot-agents-default'), d, { recursive: true }),
      args: ['validate', '--json'],
   },
   {
      // A 1.3.x docs/.leji/ tree, materialized from the fixture's seed: the
      // legacy-leji-dir warning must be the same bytes in all three SDKs.
      name: 'validate --json (legacy docs/.leji)',
      setup: lejiIgnoreFixture('valid-leji-ignore-legacy'),
      args: ['validate', '--json'],
   },
   {
      // The committed link dangles outside the root: containment is judged before
      // existence, so all three SDKs report the escape, never a missing file.
      name: 'validate --json (a boot profile symlinked to a missing file outside the root)',
      setup: lejiIgnoreFixture('invalid-boot-profile-escapes-root'),
      args: ['validate', '--json'],
   },
   {
      // A README-only directory entry is clean when the index lists its README and
      // warns when it does not: the warning's bytes, and its absence, in all three SDKs.
      name: 'validate --json (a governed README counts for an empty directory entry)',
      setup: lejiIgnoreFixture('valid-directory-entry-readme-governed'),
      args: ['validate', '--json'],
   },
   {
      // A file entry spelled with a trailing slash fails the markdown test, never the existence one, in all three SDKs.
      name: 'validate --json (a file entry spelled with a trailing slash is not markdown)',
      setup: lejiIgnoreFixture('invalid-file-entry-trailing-slash'),
      args: ['validate', '--json'],
   },
   {
      // The dangling target is read from the outside directory the alias really names, so all three report the escape.
      name: 'validate --json (a dangling link reached through a link to an outside directory is the escape)',
      setup: lejiIgnoreFixture('invalid-link-alias-dangling-outside'),
      args: ['validate', '--json'],
   },
   {
      // The link is judged by its target text, so all three report the escape whatever stands outside.
      name: 'validate (a link that leaves the layer root and comes back is the escape)',
      setup: lejiIgnoreFixture('invalid-link-outside-and-back'),
      args: ['validate'],
   },
   {
      // The same two findings as --json: each field and their order the same bytes in all three SDKs.
      name: 'validate --json (a link that leaves the layer root and comes back is the escape)',
      setup: lejiIgnoreFixture('invalid-link-outside-and-back'),
      args: ['validate', '--json'],
   },
   {
      // Four profile-read-missing warnings, the text lines the same bytes in all three SDKs.
      name: 'validate (a requiredRead entry that names nothing in the layer)',
      setup: lejiIgnoreFixture('warn-profile-read-missing'),
      args: ['validate'],
   },
   {
      // The same four warnings as --json: each finding's fields and their order the same bytes in all three SDKs.
      name: 'validate --json (a requiredRead entry that names nothing in the layer)',
      setup: lejiIgnoreFixture('warn-profile-read-missing'),
      args: ['validate', '--json'],
   },
   {
      // A trailing slash never hides the dangling link: all three refuse, and nothing joins the sentinel outside.
      name: 'index (a trailing separator on the index path does not hide a dangling link out of the repository)',
      setup: slashedIndexPathOut,
      args: ['index'],
      alsoSnapshot: snapshotLejiOutside,
   },
   {
      // A slashed changelog path over a standing link is an existing changelog: no seed is written through it.
      name: 'index (a trailing separator on the changelog path does not let the seed write through a standing link)',
      setup: slashedMachinePath('changelogPath', 'seeded-elsewhere.json'),
      args: ['index'],
   },
   {
      // The index path's link passes outside before it names the repository again: all three refuse, and nothing is written.
      name: 'index (an index path linked out of the repository and back is refused, and nothing is written through it)',
      setup: indexPathOutAndBack,
      args: ['index'],
      alsoSnapshot: snapshotLejiOutside,
   },
   // Agent-profile inheritance: single level, to exactly one `role: core` base that
   // declares none itself, resolved against the whole roster (bound out-of-directory
   // profiles included). Each error case must agree on rule, severity, path and exit
   // code; the clean case is the `validate --json` scenario above, whose example
   // layer already carries a profile that inherits and resolves.
   {
      name: 'validate --json (inherits an id no profile declares)',
      setup: inheritsTarget('nope'),
      args: ['validate', '--json'],
   },
   {
      name: 'validate --json (inherits an ambiguous target)',
      setup: ambiguousInheritsTarget,
      args: ['validate', '--json'],
   },
   {
      name: 'validate --json (inherits a target whose role is not core)',
      setup: inheritsTarget('thought-partner'),
      args: ['validate', '--json'],
   },
   {
      name: 'validate --json (a core profile declares inherits)',
      setup: coreDeclaresInherits,
      args: ['validate', '--json'],
   },
   {
      name: 'validate --json (out-of-directory bound base, not core)',
      setup: outOfDirectoryBase,
      args: ['validate', '--json'],
   },
   { name: 'conformance', setup: copyExample, args: ['conformance'] },
   { name: 'conformance --json', setup: copyExample, args: ['conformance', '--json'] },
   // --- federation (distribution.md Pattern 3): host that mounts a sibling ---
   { name: 'validate federated host', setup: copyFederatedHost, args: ['validate'] },
   { name: 'validate (duplicate mount name + availability)', setup: duplicateMounts, args: ['validate', '--json'] },
   // Mount surfacing (boot-profile.md requirement 9). `validate` reports every
   // condition and `conformance` reports the FIRST of them as `mount-discovery`'s
   // detail, so each fixture pins the finding set and the order it arrives in. The
   // clean pass and the no-mounts/no-block not-applicable case are the federated-host
   // and example-layer scenarios already here.
   {
      name: 'validate --json (mount surfacing: a declared mount has no entry)',
      setup: surfacingMissingEntry,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (mount surfacing: a declared mount has no entry)',
      setup: surfacingMissingEntry,
      args: ['conformance', '--json'],
   },
   {
      name: 'validate --json (mount surfacing: entry names an undeclared mount)',
      setup: surfacingUnknownEntry,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (mount surfacing: entry names an undeclared mount)',
      setup: surfacingUnknownEntry,
      args: ['conformance', '--json'],
   },
   {
      name: 'validate --json (mount surfacing: owner differs from the declaration)',
      setup: surfacingOwnerMismatch,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (mount surfacing: owner differs from the declaration)',
      setup: surfacingOwnerMismatch,
      args: ['conformance', '--json'],
   },
   {
      name: 'validate --json (mount surfacing: two-token fence info string)',
      setup: surfacingFenceTokens,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (mount surfacing: two-token fence info string)',
      setup: surfacingFenceTokens,
      args: ['conformance', '--json'],
   },
   {
      name: 'validate --json (mount surfacing: a padded declared mount name)',
      setup: surfacingPaddedName,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (mount surfacing: a padded declared mount name)',
      setup: surfacingPaddedName,
      args: ['conformance', '--json'],
   },
   {
      name: 'validate (control characters in a finding are printed as escapes)',
      setup: controlCharactersInFindings,
      args: ['validate'],
   },
   {
      name: 'validate --json (control characters in a finding are unchanged in JSON)',
      setup: controlCharactersInFindings,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --explain (control characters on the checklist and in the explanation are printed as escapes)',
      setup: controlCharactersOnRepositoryLines,
      args: ['conformance', '--explain'],
   },
   {
      name: 'status (a control character in a dangling index entry is printed as an escape)',
      setup: controlCharactersOnRepositoryLines,
      args: ['status'],
   },
   {
      name: 'mounts status (control characters in a mount name are printed as escapes)',
      setup: controlCharactersOnRepositoryLines,
      args: ['mounts', 'status'],
   },
   {
      name: 'conformance --json (control characters on the checklist are unchanged in JSON)',
      setup: controlCharactersOnRepositoryLines,
      args: ['conformance', '--json'],
   },
   {
      name: 'status --json (a control character in a dangling index entry is unchanged in JSON)',
      setup: controlCharactersOnRepositoryLines,
      args: ['status', '--json'],
   },
   {
      name: 'mounts status --json (control characters in a mount name are unchanged in JSON)',
      setup: controlCharactersOnRepositoryLines,
      args: ['mounts', 'status', '--json'],
   },
   // A context root init refuses is echoed in JSON's form, which leaves U+007F and U+0080 to
   // U+009F as they are, so they take the escapes text output writes. U+202E is not a
   // control character and is echoed as it is. init stops after the prompts, and writes nothing.
   {
      name: 'init with piped answers (control characters in a context root that is refused are printed as escapes)',
      setup: () => {},
      args: ['init'],
      stdin:
         [
            'demo-context',
            'A demo context layer.',
            'ctx\u007f\u009b\u202e #1',
            'Demo Owner',
            'owner@example.invalid',
            'y',
            'y',
            'y',
            'y',
            'y',
         ].join('\n') + '\n',
   },
   {
      name: 'validate --json (mount surfacing: a block with no mounts declared)',
      setup: surfacingBlockWithoutMounts,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (mount surfacing: a block with no mounts declared)',
      setup: surfacingBlockWithoutMounts,
      args: ['conformance', '--json'],
   },
   {
      name: 'mounts hydrate (hint object store)',
      mode: 'real',
      setup: mountedFederatedHost,
      args: ['mounts', 'hydrate'],
   },
   {
      name: 'mounts hydrate --json (cached second run)',
      mode: 'real',
      setup: hydratedFederatedHost,
      args: ['mounts', 'hydrate', '--json'],
   },
   // The projection closure and its failure classes. The closure is the union of the
   // manifest, the rootPath tree, the boot profile, the machine artifacts, the bound
   // profiles, the category indexes and the pinned index's governed paths, wherever
   // they live. The class decides the outcome: a pinned layer that is absent or
   // malformed leaves the mount `unavailable` (hydrate stays best-effort, exit 0),
   // while a safety guard the projection refuses to cross is an `error` (exit 1).
   {
      // The tree compare is the assertion: every out-of-rootPath closure member is
      // projected and `noise/unselected.md` is not.
      name: 'mounts hydrate --json (closure reaches outside rootPath)',
      mode: 'real',
      setup: siblingHost(closureSibling(closureManifest())),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (dangling agents binding -> unavailable)',
      mode: 'real',
      setup: siblingHost(
         closureSibling(closureManifest({ agents: { core: 'profiles/core.md', reviewer: 'profiles/missing.md' } })),
      ),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      // Two missing bindings: the named one is the byte-lesser path, which pins a
      // deterministic first failure across Go's randomized map iteration.
      name: 'mounts hydrate --json (two dangling bindings name the byte-lesser path)',
      mode: 'real',
      setup: siblingHost(
         closureSibling(closureManifest({ agents: { alpha: 'profiles/zzz.md', beta: 'profiles/aaa.md' } })),
      ),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (escaping bootProfilePath -> error)',
      mode: 'real',
      setup: siblingHost(closureSibling(closureManifest({ bootProfilePath: '../escape.md' }))),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (machine.indexPath is not a string -> unavailable)',
      mode: 'real',
      setup: siblingHost(
         closureSibling(closureManifest({ machine: { indexPath: 7, agentProfilesPath: 'profiles/' } })),
      ),
      args: ['mounts', 'hydrate', '--json'],
   },
   // Projected links: each link is judged by where it resolves, following every
   // projected link on the way, and the cache entry's own files are never written
   // through a link. Every link here leads to a place inside the run directory.
   {
      // The tree compare is the assertion: the published links are the pinned targets.
      name: 'mounts hydrate --json (projected links that resolve inside)',
      mode: 'real',
      setup: linkSibling({ 'docs/back.md': 'dl/../file.md', 'docs/dl': 'sub/', 'docs/via-dl.md': 'dl/page.md' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (a link at a cache file name -> error)',
      mode: 'real',
      setup: linkSibling({ complete: 'docs/file.md' }, { rootPath: '.' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (a path beneath a link in another letter case -> error)',
      mode: 'real',
      setup: linkSibling({ 'docs/Dl': 'sub', 'docs/dl/inner.md': '../file.md' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (a link that steps above the top through another link -> error)',
      mode: 'real',
      setup: linkSibling({ 'docs/esc.md': 'sub/up/../../outside.md', 'docs/sub/up': '..' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (a link that ends at the top through another link -> error)',
      mode: 'real',
      setup: linkSibling({ 'docs/sub/up': '..', 'docs/top': 'sub/up/..' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (a link named in another letter case -> error)',
      mode: 'real',
      setup: linkSibling({ 'docs/Dir': 'sub', 'docs/x.md': 'dir/page.md' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (two links that lead to each other -> error)',
      mode: 'real',
      setup: linkSibling({ 'docs/a': 'b', 'docs/b': 'a' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (a directory at a cache file name -> error)',
      mode: 'real',
      setup: linkSibling({}, { rootPath: '.' }, { 'complete/held.md': '# Held\n' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (a drive-qualified link target -> error)',
      mode: 'real',
      setup: linkSibling({ 'docs/l.md': 'C:/x' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate --json (a link that steps out of a missing name -> error)',
      mode: 'real',
      setup: linkSibling({ 'docs/l.md': 'missing/../file.md' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      // Safety before availability: the link at the cache file name decides the outcome
      // even though the closure also misses a bound profile.
      name: 'mounts hydrate --json (a link at a cache file name in an incomplete closure -> error)',
      mode: 'real',
      setup: linkSibling(
         { complete: 'docs/file.md' },
         { rootPath: '.', agents: { core: 'profiles/core.md', reviewer: 'profiles/missing.md' } },
      ),
      args: ['mounts', 'hydrate', '--json'],
   },
   // A regular file at a cache file name in the projection's top directory is refused;
   // the same names below the top are ordinary files.
   {
      name: "mounts hydrate --json (a file at metadata.json in the projection's top directory -> error)",
      mode: 'real',
      setup: linkSibling({}, { rootPath: '.' }, { 'metadata.json': '{ "own": true }\n' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: "mounts hydrate --json (a file at complete in the projection's top directory -> error)",
      mode: 'real',
      setup: linkSibling({}, { rootPath: '.' }, { complete: 'own\n' }),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      // The tree compare is the assertion: the files below the top keep their bytes, and
      // the top-level file in no selection is not projected.
      name: 'mounts hydrate --json (files at the cache file names below the top -> hydrated)',
      mode: 'real',
      setup: linkSibling(
         {},
         {},
         { 'docs/metadata.json': '{ "own": true }\n', 'docs/complete': 'own\n', 'metadata.json': '{ "top": true }\n' },
      ),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      // Safety before availability, as for a link at the name.
      name: 'mounts hydrate --json (a file at complete in an incomplete closure -> error)',
      mode: 'real',
      setup: linkSibling(
         {},
         { rootPath: '.', agents: { core: 'profiles/core.md', reviewer: 'profiles/missing.md' } },
         { complete: 'own\n' },
      ),
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts locate --json (hydrated)',
      mode: 'real',
      setup: hydratedFederatedHost,
      args: ['mounts', 'locate', 'acme-product-context', '--json'],
   },
   {
      name: 'mounts status (up-to-date witness)',
      mode: 'real',
      setup: hydratedFederatedHost,
      args: ['mounts', 'status'],
   },
   // `mounts status --json` across the availability matrix: the managed witness
   // and every drift state it reports, the unmanaged fallback, and each degraded
   // row (stable reason code, omitted counts, three-valued fields).
   {
      name: 'mounts status --json (managed witness, up-to-date)',
      mode: 'real',
      setup: managedUpToDate,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (managed witness, behind)',
      mode: 'real',
      setup: managedBehind,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (managed witness, ahead)',
      mode: 'real',
      setup: managedAhead,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (managed witness, diverged)',
      mode: 'real',
      setup: managedDiverged,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (managed witness, unrelated)',
      mode: 'real',
      setup: managedUnrelated,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (managed witness follows a force-push)',
      mode: 'real',
      setup: managedForcePushed,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (shallow store, ancestry incomplete)',
      mode: 'real',
      setup: managedShallow,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (unmanaged witness via the hint)',
      mode: 'real',
      setup: hydratedFederatedHost,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (no reachable pin, counts omitted)',
      mode: 'real',
      setup: unresolvedMount,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (no trackingRef declared)',
      mode: 'real',
      setup: witnesslessMount,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts status --json (ambiguous submodules)',
      mode: 'real',
      setup: ambiguousSubmodules,
      args: ['mounts', 'status', '--json'],
   },
   {
      // A fixed divergence. The scenario above has no candidate resolving the pin,
      // so it never reaches the branch where ambiguity outranks one: this fixture
      // does, and all three must answer unknown / mount-source-ambiguous.
      name: 'mounts status --json (ambiguity outranks a pin-only candidate)',
      mode: 'real',
      setup: ambiguousWithResolvingCandidate,
      args: ['mounts', 'status', '--json'],
   },
   // Text identity: one UTF-8 byte order on every sorted surface (mount rows,
   // findings, resolver state keys), raw UTF-8 for every scalar, and no
   // non-scalar string reaching hashing, sorting, or output at all.
   {
      name: 'validate --json (findings sort by UTF-8 bytes, not UTF-16 code units)',
      setup: byteOrderMounts,
      args: ['validate', '--json'],
   },
   {
      name: 'mounts status --json (rows sort by UTF-8 bytes, not UTF-16 code units)',
      mode: 'real',
      setup: byteOrderMounts,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'mounts hydrate --json (resolver state keys sort by UTF-8 bytes)',
      mode: 'real',
      setup: byteOrderMountsHydrated,
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts status --json (U+2028/U+2029 carried as raw UTF-8, never escaped)',
      mode: 'real',
      setup: separatorMount,
      args: ['mounts', 'status', '--json'],
   },
   {
      name: 'validate --json (a lone surrogate in the manifest is refused)',
      setup: loneSurrogateManifest,
      args: ['validate', '--json'],
   },
   {
      name: 'validate (a manifest that repeats the categories key reads the last member)',
      setup: repeatedCategoriesManifest,
      args: ['validate'],
      // The page the last member names is there: no finding says it is missing.
      expectRun: {
         stdout:
            'error   categories-minimum leji.json: a layer must map at least domain or system, plus decisions, to claim any conformance level\n' +
            'warning git-required leji.json: context layer is not in a git repository; core conformance requires git (a degraded, no-git copy cannot claim conformance)\n' +
            'failed (1 error, 1 warning)\n',
      },
   },
   {
      // A text and a number spelled alike are two different items: the fault is the
      // number's type, and no CLI calls the list a repeat.
      name: 'validate (a list holding "1" and 1 has a wrong type and no duplicate)',
      setup: layerWithAgents('  "actors": { "primary": { "roles": ["1", 1], "commands": { "1": "run <prompt>" } } },'),
      args: ['validate'],
      expectRun: {
         exit: 1,
         stdout:
            'error   manifest-schema leji.json: /actors/primary/roles/1 must be of type string\n' +
            'failed (1 error, 0 warnings)\n',
      },
   },
   {
      name: 'validate --federation=available (unhydrated)',
      mode: 'real',
      setup: mountedFederatedHost,
      args: ['validate', '--federation=available', '--json'],
   },
   {
      name: 'validate --federation=required --paths (hydrated)',
      mode: 'real',
      setup: hydratedFederatedHost,
      args: ['validate', '--federation=required', '--paths', 'docs/domain/'],
   },
   {
      // A fixed divergence. A projection directory without its completion marker is
      // not a cache entry, and enforcement must say so in all three: the directory
      // existing proves nothing.
      name: 'validate --federation=available (projection dir without its marker)',
      mode: 'real',
      setup: hydratedWithoutMarker,
      args: ['validate', '--federation=available', '--json'],
   },
   // The `leji-index` grammar's whitespace alphabet: ASCII space and tab, with a
   // leading BOM stripped before parsing. The three CLIs must give one answer for both
   // inputs.
   {
      name: 'validate --json (BOM and U+00A0 in an index file: one grammar, one answer)',
      setup: seedLayerNonAsciiIndexWhitespace,
      args: ['validate', '--json'],
      expectOut: ['      "message": "entry \\"docs/product/\u00a0# a note\\" does not exist"'],
   },
   {
      name: 'index --check --json (BOM and U+00A0 in an index file)',
      setup: seedLayerNonAsciiIndexWhitespace,
      args: ['index', '--check', '--json'],
      expectOut: ['      "message": "entry \\"docs/product/\u00a0# a note\\" does not exist"'],
   },
   // The `leji-index` grammar's line rule: lines split on LF alone, so a carriage return
   // that no line feed follows, U+2028 or U+2029 inside an entry is part of its path.
   // `validate` and `index` read such an entry whole, and index its document, in each
   // SDK.
   {
      name: 'validate --json (an index entry holding a carriage return alone: the path is read whole)',
      setup: seedLayerIndexEntryHolding('\r'),
      args: ['validate', '--json'],
   },
   {
      name: 'index (an index entry holding a carriage return alone: its document is indexed)',
      setup: seedLayerIndexEntryHolding('\r'),
      args: ['index'],
      expectIndexed: { domain: ['docs/product/k\rx/note.md'] },
   },
   {
      name: 'validate --json (an index entry holding U+2028: the path is read whole)',
      setup: seedLayerIndexEntryHolding('\u2028'),
      args: ['validate', '--json'],
   },
   {
      name: 'index (an index entry holding U+2028: its document is indexed)',
      setup: seedLayerIndexEntryHolding('\u2028'),
      args: ['index'],
      expectIndexed: { domain: ['docs/product/k\u2028x/note.md'] },
   },
   {
      name: 'validate --json (an index entry holding U+2029: the path is read whole)',
      setup: seedLayerIndexEntryHolding('\u2029'),
      args: ['validate', '--json'],
   },
   {
      name: 'index (an index entry holding U+2029: its document is indexed)',
      setup: seedLayerIndexEntryHolding('\u2029'),
      args: ['index'],
      expectIndexed: { domain: ['docs/product/k\u2029x/note.md'] },
   },
   // Task-path normalization (Requirement 6). `./x` and `x/` used to route nothing
   // and signal no category, which is how `--federation=required` passed open.
   {
      name: 'route --paths ./ spelling --json',
      setup: copyExample,
      args: ['route', '--paths', './docs/system/invariants.md', '--as-of', '2026-06-27', '--json'],
   },
   {
      name: 'route --paths trailing-slash spelling --json',
      setup: copyExample,
      args: ['route', '--paths', 'docs/system/invariants.md/', '--as-of', '2026-06-27', '--json'],
   },
   {
      name: 'route --paths absolute (rejected, exit 2)',
      setup: copyExample,
      args: ['route', '--paths', '/etc/passwd', '--as-of', '2026-06-27', '--json'],
   },
   {
      name: 'validate --federation=required --paths ./ spelling (gate must not pass open)',
      mode: 'real',
      setup: hydratedFederatedHost,
      args: ['validate', '--federation=required', '--paths', './docs/domain/'],
   },
   {
      name: 'validate --federation=required --paths trailing slash (gate must not pass open)',
      mode: 'real',
      setup: hydratedFederatedHost,
      args: ['validate', '--federation=required', '--paths', 'docs/domain//'],
   },
   // Federation declaration validity: an unnormalizable source and a tracking ref
   // the schema accepts but the resolver refuses are both manifest errors now, and
   // conformance's sibling-mounts item tests the source it claims to test.
   {
      name: 'validate --json (unnormalizable mount source is an error, not availability)',
      setup: unnormalizableMountSource,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (unnormalizable mount source fails sibling-mounts)',
      setup: unnormalizableMountSource,
      args: ['conformance', '--json'],
   },
   {
      name: 'validate --json (a tracking ref the resolver refuses is an error)',
      setup: resolverIllegalTrackingRef,
      args: ['validate', '--json'],
   },
   {
      name: 'conformance --json (all four mount items reported when none are declared)',
      setup: copyExample,
      args: ['conformance', '--json'],
   },
   // A non-ASCII id reaches the message formatters as authored text. Go's `%q`
   // escaped it to a `\u` sequence; Node and Python interpolated it raw.
   {
      name: 'validate --json (non-ASCII supersession ids are interpolated raw)',
      setup: seedLayerNonAsciiSupersessionIds,
      args: ['validate', '--json'],
   },
   {
      name: 'validate (non-ASCII supersession ids, human output)',
      setup: seedLayerNonAsciiSupersessionIds,
      args: ['validate'],
   },
   // `--explain` is presentation, so it stays out of the machine payload: Node used
   // to add an `explanation` field that Go and Python never emitted, and no scenario
   // combined the two flags, so the gate never saw it.
   {
      name: 'conformance --json --explain (explanation is not in the machine payload)',
      setup: copyExample,
      args: ['conformance', '--json', '--explain'],
   },
   {
      name: 'conformance --explain (human output still renders it)',
      setup: copyExample,
      args: ['conformance', '--explain'],
   },
   // One scenario per normalized schema-violation kind. Each was un-comparable
   // before: the three validators phrase and order these differently, and no fixture
   // reached any of them.
   {
      name: 'schema kinds: required (manifest missing every required key)',
      setup: (d) => seedLayerWithArtifact(d, 'leji.json', '{}\n'),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: additionalProperties + required (1.2-shaped categories.<id>.paths)',
      setup: (d) =>
         seedLayerWithManifest(d, (m) => {
            m.categories = { domain: { paths: ['docs/domain/'] } };
         }),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: pattern on a non-ASCII decision id',
      setup: (d) =>
         seedLayerWithArtifact(
            d,
            'docs/decisions/bad-id.md',
            '---\nid: caf\u00e9-r\u00e9sum\u00e9\ntitle: T\ndate: 2026-06-20\nstatus: accepted\n---\n\n# T\n\n## Context\nc\n\n## Decision\nd\n\n## Consequences\ne\n',
         ),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: type (schemaVersion as a number)',
      setup: (d) =>
         seedLayerWithArtifact(
            d,
            'docs/context-index.json',
            '{"schemaVersion": 1, "generatedAt": "2026-01-01T00:00:00Z", "rootPath": "docs/", "entries": []}\n',
         ),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: enum (an unknown decision status)',
      setup: (d) =>
         seedLayerWithArtifact(
            d,
            'docs/decisions/bad-status.md',
            '---\nid: bad-status\ntitle: T\ndate: 2026-06-20\nstatus: partially-accepted\n---\n\n# T\n\n## Context\nc\n\n## Decision\nd\n\n## Consequences\ne\n',
         ),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: minItems + minLength (empty changelog, empty index title)',
      setup: (d) => {
         seedLayerWithArtifact(d, 'docs/context-changelog.json', '{"schemaVersion": "1.0", "entries": []}\n');
         fs.writeFileSync(
            path.join(d, 'docs', 'context-index.json'),
            '{"schemaVersion": "1.0", "generatedAt": "2026-01-01T00:00:00Z", "rootPath": "docs/", "entries": [{"id": "a", "path": "docs/domain/glossary.md", "title": "", "category": "domain"}]}\n',
         );
      },
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: minProperties (categories declared empty)',
      setup: (d) =>
         seedLayerWithManifest(d, (m) => {
            m.categories = {};
         }),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: minimum + maximum (viewer.port out of range)',
      setup: (d) =>
         seedLayerWithManifest(d, (m) => {
            m.viewer = { port: 0 };
         }),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: uniqueItems (an actor declaring one role twice)',
      setup: (d) =>
         seedLayerWithManifest(d, (m) => {
            m.actors = { codex: { roles: ['reviewer', 'reviewer'], commands: { reviewer: { run: 'x' } } } };
         }),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: propertyNames (an unknown viewer.categoryEmojis key)',
      setup: (d) =>
         seedLayerWithManifest(d, (m) => {
            m.viewer = { categoryEmojis: { nope: 'x' } };
         }),
      args: ['validate', '--json'],
   },
   {
      // anyOf is a wrapper like `if`: the branch failures beneath it are what is
      // wrong, and the three validators disagreed about whether the wrapper itself
      // was reported (Node emitted it, Go dropped it, Python emitted only it).
      name: 'schema kinds: anyOf branches (a non-string, non-object viewer pin)',
      setup: (d) =>
         seedLayerWithManifest(d, (m) => {
            m.viewer = { pins: [123] };
         }),
      args: ['validate', '--json'],
   },
   {
      name: 'schema kinds: several at once, ordering is a total order',
      setup: (d) =>
         seedLayerWithManifest(d, (m) => {
            m.categories = { domain: { paths: ['docs/domain/'] } };
            m.viewer = { port: 99999, categoryEmojis: { nope: 'x' } };
            delete m.owners;
         }),
      args: ['validate', '--json'],
   },
   { name: 'index --check federated host', setup: copyFederatedHost, args: ['index', '--check'] },
   { name: 'conformance federated host --json', setup: copyFederatedHost, args: ['conformance', '--json'] },
   // The unindexed nudge, both cases: this layer is fully indexed, so the run ends
   // at the `ok (...)` summary and no SDK may add a line; the pair below carries
   // the nonzero count, whose line is compared byte for byte like any other stdout.
   { name: 'index generate', setup: copyExample, args: ['index'] },
   {
      name: 'index (documents that are not valid UTF-8, LF and CRLF copies)',
      setup: exampleWithNotUtf8Documents,
      args: ['index'],
      alsoSnapshot: (dir) =>
         ['stray-lf.md', 'stray-crlf.md'].map((name) => snapshotFileSha256(`docs/domain/${name}`)(dir)).join('\n'),
   },
   // The one scenario in which a port writes the index of a context layer with mounts:
   // every other federated setup takes the committed index or has the reference CLI
   // write it. The mount records are its subject, so the index's bytes are compared too.
   {
      name: 'index generate federated host (mount records, the written bytes)',
      setup: copyFederatedHost,
      args: ['index'],
      alsoSnapshot: snapshotIndexBytes('docs/context-index.json'),
   },
   { name: 'index generate (unindexed count reported)', setup: unindexedUnderRoot, args: ['index'] },
   { name: 'index --json (unindexed count, no trailing line)', setup: unindexedUnderRoot, args: ['index', '--json'] },
   { name: 'index generate (in-repo symlinked md skipped)', setup: symlinkedMdInCategory, args: ['index'] },
   { name: 'index generate (id vanished warning)', setup: vanishedId, args: ['index'] },
   {
      name: 'index leaves out a decisions folder linked to a private folder',
      setup: privateDecisionsFolder,
      args: ['index'],
   },
   { name: 'index leaves out one file linked to a private folder', setup: privateDecisionFile, args: ['index'] },
   { name: 'index leaves out a private decision records path', setup: privateRecordsPath, args: ['index'] },
   { name: 'index with a decisions folder linked to an ordinary folder', setup: ordinaryFolderLink, args: ['index'] },
   ...[['validate'], ['index'], ['export', '--out', 'site']].map((args): Scenario => ({
      name: `${args[0]} refuses a leji.json that links into the private folder`,
      setup: manifestLinkedTo('.leji/work/private/leji.json'),
      args,
      expectOut: ["error   manifest-parse leji.json: leji.json leads into leji's private folder"],
   })),
   {
      name: 'viewer with a leji.json that links to an ordinary file',
      setup: manifestLinkedTo('config/leji.json'),
      args: ['viewer'],
   },
   { name: 'index --check', setup: copyExample, args: ['index', '--check'] },
   {
      name: 'index --check (governed documents with CRLF line endings, an index written from LF)',
      setup: governedDocsWithCrlf,
      args: ['index', '--check'],
   },
   {
      name: 'validate --json (governed documents with CRLF line endings, an index written from LF)',
      setup: governedDocsWithCrlf,
      args: ['validate', '--json'],
   },
   {
      name: 'validate --json (documents whose lines end in a carriage return alone: no frontmatter is read)',
      setup: exampleWithCarriageReturnLines,
      args: ['validate', '--json'],
   },
   {
      name: 'index (documents whose lines end in a carriage return alone: indexed without frontmatter)',
      setup: exampleWithCarriageReturnLines,
      args: ['index'],
      alsoSnapshot: snapshotIndexBytes('docs/context-index.json'),
   },
   {
      name: 'index --check (stale)',
      setup: (d) => fs.cpSync(path.join(repoRoot, 'fixtures', 'invalid-stale-index'), d, { recursive: true }),
      args: ['index', '--check', '--json'],
   },
   { name: 'freshness', setup: copyExample, args: ['freshness'] },
   { name: 'freshness --json', setup: copyExample, args: ['freshness', '--json'] },
   // route: --as-of is fixed so document expiry is deterministic across SDKs.
   {
      name: 'route --paths (with freshness)',
      setup: copyExample,
      args: ['route', '--paths', 'docs/system/invariants.md', '--as-of', '2026-06-27', '--json'],
   },
   {
      name: 'route --paths (expired horizon)',
      setup: copyExample,
      args: ['route', '--paths', 'docs/system/invariants.md', '--as-of', '2999-01-02', '--json'],
   },
   {
      name: 'route --categories (human)',
      setup: copyExample,
      args: ['route', '--categories', 'domain', '--as-of', '2026-06-27'],
   },
   { name: 'route empty scope --json', setup: copyExample, args: ['route', '--as-of', '2026-06-27', '--json'] },
   {
      name: 'route federated host (mounts) --json',
      setup: copyFederatedHost,
      args: ['route', '--categories', 'domain', '--as-of', '2026-06-27', '--json'],
   },
   // One review horizon rule over route, freshness, the index and validate, on a
   // context layer holding every value the rule decides and each spelling by which one
   // profile file also reaches the category scan.
   {
      name: 'route --json reads a review horizon by one rule',
      setup: horizonLayer,
      args: ['route', '--categories', 'domain', '--as-of', '2026-06-27', '--json'],
   },
   {
      name: 'route (human) reads a review horizon by one rule',
      setup: horizonLayer,
      args: ['route', '--categories', 'domain', '--as-of', '2026-06-27'],
   },
   {
      name: 'freshness --json reads a review horizon by one rule',
      setup: horizonLayer,
      args: ['freshness', '--json'],
      expectRun: { stdout: HORIZON_FRESHNESS },
   },
   {
      name: 'freshness --json reports a core profile bound outside every category',
      setup: expiredBoundCore('docs/roles/core.md'),
      args: ['freshness', '--json'],
   },
   {
      name: 'freshness --json reports a core profile bound from a category directory once',
      setup: expiredBoundCore('docs/domain/core.md'),
      args: ['freshness', '--json'],
   },
   {
      name: 'index reads a review horizon by one rule',
      setup: horizonLayer,
      args: ['index'],
      expectIndexed: { domain: horizonRoutes().selected },
   },
   {
      name: 'validate --json reports a value that is not a review horizon',
      setup: horizonLayer,
      args: ['validate', '--json'],
      expectOut: horizonRoutes().bound.map((rel) => `      "path": "${rel}",`),
      expectEntries: horizonFileSystem().symlinks
         ? { 'docs/shelf/p-link.md': 'symlink -> ../product/p-linked.md' }
         : {},
   },
   {
      name: 'validate --json reports a value that is not a review horizon after index',
      setup: (d) => {
         horizonLayer(d);
         nodeRun(['index', '--root', d], d);
      },
      args: ['validate', '--json'],
   },
   // The routing semantics settled for 1.3: a path selects the entries it reaches and
   // SIGNALS their category without expanding it; only a named category expands one.
   // Each of these pins a distinct half of that split across all three SDKs.
   {
      name: 'route --paths directory (selects beneath, expands nothing)',
      setup: copyExample,
      args: ['route', '--paths', 'docs/system/', '--as-of', '2026-06-27', '--json'],
   },
   {
      name: 'route --paths directory without trailing slash (identical)',
      setup: copyExample,
      args: ['route', '--paths', 'docs/system', '--as-of', '2026-06-27', '--json'],
   },
   {
      name: 'route --paths and --categories together (signalled beside expanded)',
      setup: copyExample,
      args: [
         'route',
         '--paths',
         'docs/system/invariants.md',
         '--categories',
         'domain',
         '--as-of',
         '2026-06-27',
         '--json',
      ],
   },
   {
      // A path scope must still reach its mounts: mounts match the SIGNALLED set, so
      // narrowing expansion must not narrow federated sibling selection.
      name: 'route federated host, path-scoped (mounts via signals) --json',
      setup: copyFederatedHost,
      // The path must signal the category the mount declares, or the scenario passes
      // with an empty mounts array and proves nothing.
      args: ['route', '--paths', 'docs/domain/glossary.md', '--as-of', '2026-06-27', '--json'],
   },
   { name: 'route with no manifest', setup: () => {}, args: ['route', '--as-of', '2026-06-27', '--json'] },
   // Topic routing: a task-named topic matches a mount's declared `topics` by exact
   // string equality and selects the mount ALONE: no category expands, no document
   // or record loads, no decision routes. Each occurrence of the repeatable flag is
   // one whole topic: never comma-split, never trimmed.
   {
      name: 'route --topics selects a mount by topic alone (no paths, no categories)',
      setup: copyFederatedHost,
      args: ['route', '--topics', 'billing', '--as-of', '2026-06-27', '--json'],
   },
   {
      name: 'route --categories + --topics (both signals match, one mount row)',
      setup: copyFederatedHost,
      args: ['route', '--categories', 'domain', '--topics', 'billing', '--as-of', '2026-06-27', '--json'],
   },
   {
      // Two occurrences, one of them multi-word: the space-bearing topic must reach
      // the comparison whole, so a port that splits or trims matches nothing.
      name: 'route --topics repeated, a multi-word topic survives whole',
      setup: copyFederatedHost,
      args: ['route', '--topics', 'product surface', '--topics', 'billing', '--as-of', '2026-06-27', '--json'],
   },
   {
      // The no-topics half of the same layer: adding the signal must not have moved
      // a byte of the answer a caller who names none still gets.
      name: 'route --json without --topics on a mounts-declaring layer',
      setup: copyFederatedHost,
      args: ['route', '--as-of', '2026-06-27', '--json'],
   },
   { name: 'route --topics "" (empty occurrence rejected)', setup: copyFederatedHost, args: ['route', '--topics', ''] },
   {
      // A topic that is not a well-formed scalar sequence, carried as a JSON escape
      // in the manifest. All three refuse the layer whole at the manifest gate, so
      // the defect never reaches routing: what this pins is that the error path is
      // the SAME one in every SDK, message and exit code included. Routing's own
      // `invalid mount topic` message is unreachable through the CLI (the other
      // defect class, an empty topic, is a schema error whose text is the schema
      // library's and is deliberately outside this harness) and is a unit-suite case.
      name: 'route (a lone surrogate in a declared mount topic is refused)',
      setup: loneSurrogateTopic,
      args: ['route', '--topics', 'billing', '--as-of', '2026-06-27', '--json'],
   },
   { name: 'status', setup: copyExample, args: ['status'] },
   { name: 'status --strict --json', setup: copyExample, args: ['status', '--strict', '--json'] },
   {
      name: 'status --strict --json (stale index fixture)',
      setup: (d) => fs.cpSync(path.join(repoRoot, 'fixtures', 'invalid-stale-index'), d, { recursive: true }),
      args: ['status', '--strict', '--json'],
   },
   // `status`' projection section: would this layer, at HEAD, project completely if a
   // host mounted it? Judged against the object store, so it sees what a host's
   // hydrate would see, which is not what the working tree shows.
   {
      name: 'status --json (committed layer, projection ok)',
      mode: 'real',
      setup: committedLayer,
      args: ['status', '--json'],
   },
   {
      name: 'status --json (unborn repo, no commit to judge)',
      mode: 'real',
      setup: unbornLayer,
      args: ['status', '--json'],
   },
   {
      name: 'validate (untracked bound profile: clean)',
      mode: 'real',
      setup: untrackedBoundProfile,
      args: ['validate'],
   },
   {
      name: 'status --json (untracked bound profile: projection fails)',
      mode: 'real',
      setup: untrackedBoundProfile,
      args: ['status', '--json'],
   },
   { name: 'changelog check', setup: copyExample, args: ['changelog', 'check'] },
   { name: 'changelog check --strict', setup: copyExample, args: ['changelog', 'check', '--strict'] },
   { name: 'changelog compact --keep', setup: copyExample, args: ['changelog', 'compact', '--keep', '1'] },
   { name: 'changelog compact --before', setup: copyExample, args: ['changelog', 'compact', '--before', '2030-01-01'] },
   { name: 'changelog compact (no flag) errors', setup: copyExample, args: ['changelog', 'compact'] },
   // Core layer with no declared machine paths: index/changelog resolve to defaults.
   { name: 'index on a core layer (default path)', setup: seedLayer, args: ['index'] },
   { name: 'ci writes the workflow (seeded layer)', setup: seedLayer, args: ['ci'] },
   { name: 'ci --provider github (explicit)', setup: seedLayer, args: ['ci', '--provider', 'github'] },
   { name: 'ci --provider github (create, --json)', setup: seedLayer, args: ['ci', '--provider', 'github', '--json'] },
   { name: 'ci --provider github (already present)', setup: seedLayerWithGithub, args: ['ci', '--provider', 'github'] },
   {
      name: 'ci --provider github (a generated workflow with CRLF line endings is unchanged)',
      setup: seedLayerWithGithubCrlf,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (already present, --json)',
      setup: seedLayerWithGithub,
      args: ['ci', '--provider', 'github', '--json'],
   },
   {
      name: 'ci --provider github (edited generated workflow)',
      setup: seedLayerWithGithubEdited,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (edited generated workflow, --json)',
      setup: seedLayerWithGithubEdited,
      args: ['ci', '--provider', 'github', '--json'],
   },
   {
      name: 'ci --provider github (foreign workflow)',
      setup: seedLayerWithGithubForeign,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (foreign workflow, --json)',
      setup: seedLayerWithGithubForeign,
      args: ['ci', '--provider', 'github', '--json'],
   },
   {
      name: 'ci --provider github (a foreign workflow that is not UTF-8 is left alone)',
      setup: seedLayerWithGithubForeignNotUtf8,
      args: ['ci', '--provider', 'github'],
      alsoSnapshot: snapshotFileSha256('.github/workflows/leji.yml'),
   },
   {
      name: 'ci --provider github (a foreign workflow that is not UTF-8 is left alone, --json)',
      setup: seedLayerWithGithubForeignNotUtf8,
      args: ['ci', '--provider', 'github', '--json'],
      alsoSnapshot: snapshotFileSha256('.github/workflows/leji.yml'),
   },
   {
      name: 'ci --provider github (an edited generated workflow that is not UTF-8 is left alone)',
      setup: seedLayerWithGithubEditedNotUtf8,
      args: ['ci', '--provider', 'github'],
      alsoSnapshot: snapshotFileSha256('.github/workflows/leji.yml'),
   },
   {
      name: 'ci --provider github (an edited generated workflow that is not UTF-8 is left alone, --json)',
      setup: seedLayerWithGithubEditedNotUtf8,
      args: ['ci', '--provider', 'github', '--json'],
      alsoSnapshot: snapshotFileSha256('.github/workflows/leji.yml'),
   },
   { name: 'ci --provider gitlab (create)', setup: seedLayer, args: ['ci', '--provider', 'gitlab'] },
   { name: 'ci --provider gitlab (create, --json)', setup: seedLayer, args: ['ci', '--provider', 'gitlab', '--json'] },
   {
      name: 'ci --provider gitlab (merge, trailing nl)',
      setup: seedLayerWithGitlab,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider gitlab (merge -> updated, --json)',
      setup: seedLayerWithGitlab,
      args: ['ci', '--provider', 'gitlab', '--json'],
   },
   {
      name: 'ci --provider gitlab (merge, no trailing nl)',
      setup: seedLayerWithGitlabNoNl,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider gitlab (merge, no trailing nl, --json)',
      setup: seedLayerWithGitlabNoNl,
      args: ['ci', '--provider', 'gitlab', '--json'],
   },
   {
      name: 'ci --provider gitlab (merge into empty file)',
      setup: seedLayerWithGitlabEmpty,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider gitlab (merge into empty file, --json)',
      setup: seedLayerWithGitlabEmpty,
      args: ['ci', '--provider', 'gitlab', '--json'],
   },
   {
      name: 'ci --provider gitlab (replace stale managed block)',
      setup: seedLayerWithGitlabStale,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider gitlab (collapse duplicate managed blocks)',
      setup: seedLayerWithGitlabDuplicate,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider gitlab (a start marker between two blocks -> one block, team job kept)',
      setup: seedLayerWithGitlabStrayStart,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider gitlab (collapse duplicate managed blocks, --json)',
      setup: seedLayerWithGitlabDuplicate,
      args: ['ci', '--provider', 'gitlab', '--json'],
   },
   {
      name: 'ci --provider gitlab (replace stale managed block, --json)',
      setup: seedLayerWithGitlabStale,
      args: ['ci', '--provider', 'gitlab', '--json'],
   },
   {
      name: 'ci --provider gitlab (idempotent on managed block)',
      setup: seedLayerWithGitlabManaged,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider gitlab (a managed block with CRLF line endings is unchanged)',
      setup: seedLayerWithGitlabManagedCrlf,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider gitlab (bytes that are not UTF-8 are kept)',
      setup: seedLayerWithGitlabNotUtf8,
      args: ['ci', '--provider', 'gitlab'],
      alsoSnapshot: snapshotFileSha256('.gitlab-ci.yml'),
   },
   {
      name: 'ci --provider gitlab (bytes that are not UTF-8 are kept, --json)',
      setup: seedLayerWithGitlabNotUtf8,
      args: ['ci', '--provider', 'gitlab', '--json'],
      alsoSnapshot: snapshotFileSha256('.gitlab-ci.yml'),
   },
   {
      name: 'ci --provider gitlab (symlinked target refused)',
      setup: seedLayerGitlabSymlink,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider github (escaping parent dir refused)',
      setup: seedLayerGithubParentSymlink,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (escaping target symlink refused)',
      setup: seedLayerGithubTargetSymlink,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (unwritable target dir)',
      setup: seedLayerGithubUnwritable,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (unwritable parent dir, mkdir fails)',
      setup: seedLayerGithubUnwritableParent,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (write fails after temp; cleans up, no partial)',
      setup: seedLayer,
      args: ['ci', '--provider', 'github'],
      env: { LEJI_TEST_FAIL_RENAME: '1' },
   },
   {
      name: 'ci --provider gitlab (merge write fails after temp; original intact)',
      setup: seedLayerWithGitlab,
      args: ['ci', '--provider', 'gitlab'],
      env: { LEJI_TEST_FAIL_RENAME: '1' },
   },
   {
      name: 'ci --provider circleci (escaping parent dir refused)',
      setup: seedLayerCircleParentSymlink,
      args: ['ci', '--provider', 'circleci'],
   },
   {
      name: 'ci --provider circleci (escaping target symlink refused)',
      setup: seedLayerCircleTargetSymlink,
      args: ['ci', '--provider', 'circleci'],
   },
   { name: 'ci --provider circleci (create)', setup: seedLayer, args: ['ci', '--provider', 'circleci'] },
   {
      name: 'ci --provider circleci (create, --json)',
      setup: seedLayer,
      args: ['ci', '--provider', 'circleci', '--json'],
   },
   {
      name: 'ci --provider circleci (exists -> manual)',
      setup: seedLayerWithCircle,
      args: ['ci', '--provider', 'circleci'],
   },
   {
      name: 'ci --provider circleci (exists -> manual, --json)',
      setup: seedLayerWithCircle,
      args: ['ci', '--provider', 'circleci', '--json'],
   },
   { name: 'ci --provider azure (create)', setup: seedLayer, args: ['ci', '--provider', 'azure'] },
   { name: 'ci --provider azure (create, --json)', setup: seedLayer, args: ['ci', '--provider', 'azure', '--json'] },
   { name: 'ci --provider azure (idempotent)', setup: seedLayerWithAzure, args: ['ci', '--provider', 'azure'] },
   {
      name: 'ci --provider azure (idempotent, --json)',
      setup: seedLayerWithAzure,
      args: ['ci', '--provider', 'azure', '--json'],
   },
   {
      name: 'ci --provider azure (escaping parent dir refused)',
      setup: seedLayerAzureParentSymlink,
      args: ['ci', '--provider', 'azure'],
   },
   {
      name: 'ci --provider azure (escaping target symlink refused)',
      setup: seedLayerAzureTargetSymlink,
      args: ['ci', '--provider', 'azure'],
   },
   {
      name: 'ci --provider github (a link at <destination>.leji-tmp is left alone)',
      setup: seedLayerTempSymlink('.github/workflows/leji.yml'),
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider gitlab (a link at <destination>.leji-tmp is left alone)',
      setup: seedLayerTempSymlink('.gitlab-ci.yml'),
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider circleci (a link at <destination>.leji-tmp is left alone)',
      setup: seedLayerTempSymlink('.circleci/config.yml'),
      args: ['ci', '--provider', 'circleci'],
   },
   {
      name: 'ci --provider azure (a link at <destination>.leji-tmp is left alone)',
      setup: seedLayerTempSymlink('.azure-pipelines/leji.yml'),
      args: ['ci', '--provider', 'azure'],
   },
   { name: 'ci --provider bogus (reject)', setup: seedLayer, args: ['ci', '--provider', 'bogus'] },
   {
      name: 'ci --provider bogus (reject before manifest, no layer)',
      setup: () => {},
      args: ['ci', '--provider', 'bogus'],
   },
   { name: 'ci (valid provider, no manifest)', setup: () => {}, args: ['ci'] },
   { name: 'ci (valid provider, no manifest, --json)', setup: () => {}, args: ['ci', '--json'] },
   { name: 'ci --provider (missing value)', setup: seedLayer, args: ['ci', '--provider'] },
   // Local-first CI: a package.json declaring @leji-org/leji picks the lockfile-pinned
   // install for every provider; a repo without one (the scenarios above) stays on npx@1.
   {
      name: 'ci --provider github (local-first, dep declared)',
      setup: seedLayerWithDep,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider gitlab (local-first, dep declared)',
      setup: seedLayerWithDep,
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider circleci (local-first, dep declared)',
      setup: seedLayerWithDep,
      args: ['ci', '--provider', 'circleci'],
   },
   {
      name: 'ci --provider azure (local-first, dep declared)',
      setup: seedLayerWithDep,
      args: ['ci', '--provider', 'azure'],
   },
   {
      name: 'ci --provider github (local-first via BOM package.json)',
      setup: seedLayerWithDepBom,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (array dependencies -> fallback)',
      setup: seedLayerWithDepArray,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider github (unparseable package.json -> fallback)',
      setup: seedLayerWithBadPkg,
      args: ['ci', '--provider', 'github'],
   },
   // ci --hooks: hook resolution shells out to git, so these run in the real env.
   { name: 'ci --hooks (default .git/hooks)', mode: 'real', setup: gitInitSeeded, args: ['ci', '--hooks'] },
   { name: 'ci --hooks (default, --json)', mode: 'real', setup: gitInitSeeded, args: ['ci', '--hooks', '--json'] },
   { name: 'ci --hooks (custom in-repo hooksPath)', mode: 'real', setup: hooksCustom, args: ['ci', '--hooks'] },
   {
      // Handed the unresolved spelling, every SDK writes the hook in the run directory and reports it root-relative.
      name: 'ci --hooks (an absolute hooksPath spelled through an unresolved root)',
      mode: 'real',
      setup: hooksThroughUnresolvedRoot,
      args: ['ci', '--hooks'],
      extraArgs: (dir) => ['--root', path.join(path.dirname(dir), 'via')],
   },
   { name: 'ci --hooks (husky .husky/_)', mode: 'real', setup: hooksHuskyV9, args: ['ci', '--hooks'] },
   {
      name: 'ci --hooks (husky .husky/_, --json)',
      mode: 'real',
      setup: hooksHuskyV9,
      args: ['ci', '--hooks', '--json'],
   },
   { name: 'ci --hooks (direct .husky v8)', mode: 'real', setup: hooksHuskyV8, args: ['ci', '--hooks'] },
   {
      name: 'ci --hooks (direct .husky v8, non-exec -> mode correction)',
      mode: 'real',
      setup: hooksV8NonExec,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (existing hook without the block -> merged)',
      mode: 'real',
      setup: hooksForeign,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (existing hook without the block -> merged, --json)',
      mode: 'real',
      setup: hooksForeign,
      args: ['ci', '--hooks', '--json'],
   },
   {
      name: 'ci --hooks (existing hook, block current -> unchanged)',
      mode: 'real',
      setup: hooksOwnCurrent,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (existing hook, stale block -> replaced in place)',
      mode: 'real',
      setup: hooksOwnStale,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (existing hook, block at the end -> unchanged)',
      mode: 'real',
      setup: hooksOwnBlockAtEnd,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (existing hook, no final newline)',
      mode: 'real',
      setup: hooksOwnNoFinalNewline,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (existing hook without a #! line)',
      mode: 'real',
      setup: hooksOwnNoShebang,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (gates without the block -> left as it is)',
      mode: 'real',
      setup: hooksOwnGates,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (gates without the block -> left as it is, --json)',
      mode: 'real',
      setup: hooksOwnGates,
      args: ['ci', '--hooks', '--json'],
   },
   {
      name: 'doctor --json (gates without the block -> the hook row is ok)',
      mode: 'real',
      setup: hooksOwnGates,
      args: ['doctor', '--json'],
      env: { PATH: STUBS_RESOLVABLE },
   },
   {
      name: 'ci --hooks (existing hook at 0700 -> merged, mode kept)',
      mode: 'real',
      setup: hooksOwn0700,
      args: ['ci', '--hooks'],
      alsoSnapshot: permissionBits('githooks/pre-commit'),
   },
   {
      name: 'ci --hooks (merged hook lost its exec bit -> mode correction)',
      mode: 'real',
      setup: hooksOwnCurrentNonExec,
      args: ['ci', '--hooks'],
      alsoSnapshot: permissionBits('githooks/pre-commit'),
   },
   {
      name: 'ci --hooks (standalone marker off the second line -> merged)',
      mode: 'real',
      setup: hooksOwnMarkerOffLine2,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (start marker without an end marker before the block -> unchanged)',
      mode: 'real',
      setup: hooksOwnStrayStart,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (duplicate blocks around a team line -> one block)',
      mode: 'real',
      setup: hooksOwnDuplicates,
      args: ['ci', '--hooks'],
   },
   { name: 'ci --hooks (non-shell hook -> manual)', mode: 'real', setup: hooksNonShell, args: ['ci', '--hooks'] },
   {
      name: 'ci --hooks (non-shell hook -> manual, --json)',
      mode: 'real',
      setup: hooksNonShell,
      args: ['ci', '--hooks', '--json'],
   },
   {
      name: 'ci --hooks (non-shell hook carrying the block -> manual)',
      mode: 'real',
      setup: hooksNonShellBlock,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (env option before the shell -> manual)',
      mode: 'real',
      setup: hooksEnvOption,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (env option before the shell -> manual, --json)',
      mode: 'real',
      setup: hooksEnvOption,
      args: ['ci', '--hooks', '--json'],
   },
   { name: 'ci --hooks (binary hook -> manual)', mode: 'real', setup: hooksBinary, args: ['ci', '--hooks'] },
   {
      name: 'ci --hooks (plain .git/hooks hook without the block -> merged)',
      mode: 'real',
      setup: hooksPlainGitOwn,
      args: ['ci', '--hooks'],
      alsoSnapshot: snapshotPlainGitHook,
   },
   {
      name: 'ci --hooks (hook bytes that are not UTF-8 are kept)',
      mode: 'real',
      setup: hooksNonUtf8,
      args: ['ci', '--hooks'],
      alsoSnapshot: snapshotHookSha256,
   },
   {
      name: 'ci --hooks (symlinked hook inside the repository -> merged into its target)',
      mode: 'real',
      setup: hooksSymlinkInRoot,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (out-of-root hooksPath -> manual)',
      mode: 'real',
      setup: hooksOutOfRoot,
      args: ['ci', '--hooks'],
   },
   { name: 'ci --hooks (idempotent second run)', mode: 'real', setup: hooksIdempotentV9, args: ['ci', '--hooks'] },
   {
      name: 'ci --provider github (NaN dependency -> fallback)',
      setup: seedLayerWithDepNaN,
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --hooks (husky hooksPath with .. normalized)',
      mode: 'real',
      setup: hooksHuskyV9Dotdot,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (custom dir non-exec -> standalone mode correction)',
      mode: 'real',
      setup: hooksCustomNonExec,
      args: ['ci', '--hooks'],
   },
   {
      name: 'ci --hooks (out-of-root hooksPath -> manual, --json)',
      mode: 'real',
      setup: hooksOutOfRoot,
      args: ['ci', '--hooks', '--json'],
   },
   {
      name: 'ci --hooks (tilde core.hooksPath -> manual out-of-root)',
      mode: 'real',
      setup: hooksTilde,
      args: ['ci', '--hooks'],
      // A HOME inside the run's private directory, which nothing creates, so the
      // expanded hooks path stays out of the repository and absent.
      env: { HOME: path.join(runRoot, 'leji-parity-tilde-home') },
   },
   {
      name: 'ci --hooks (linked worktree resolves shared hooks dir)',
      mode: 'real',
      setup: hooksLinkedWorktree,
      args: ['ci', '--hooks', '--root', 'wt'],
   },
   { name: 'validate --provider (scope reject)', setup: seedLayer, args: ['validate', '--provider', 'github'] },
   { name: 'index auto-seeds the changelog (indexed claim, none yet)', setup: indexedNoChangelog, args: ['index'] },
   { name: 'changelog check on a core layer (default path)', setup: seedLayer, args: ['changelog', 'check'] },
   { name: 'viewer', setup: copyExample, args: ['viewer'] },
   { name: 'viewer with links inside the content root', setup: linksInContent, args: ['viewer'] },
   {
      name: 'viewer labels a private pin and a private index file by file name',
      setup: privatePinAndIndexFile,
      args: ['viewer'],
   },
   {
      name: 'viewer names the categories in the map and the page as the sidebar does',
      setup: categoriesNamedByTheSidebar,
      args: ['viewer'],
   },
   {
      name: 'viewer keeps the fixed category names where the sidebar gives none',
      setup: categoriesWithFixedNames,
      args: ['viewer'],
   },
   { name: 'viewer leaves out a private decision records path', setup: privateRecordsPath, args: ['viewer'] },
   { name: 'viewer with a decisions folder linked to an ordinary folder', setup: ordinaryFolderLink, args: ['viewer'] },
   {
      name: 'viewer (empty theme primary warns, default accent)',
      setup: (d) =>
         seedLayerWithManifest(d, (m) => {
            m.viewer = { theme: { primary: '' } };
         }),
      args: ['viewer'],
   },
   {
      name: 'viewer (mermaid disabled)',
      setup: (d) => {
         copyExample(d);
         const mp = path.join(d, 'leji.json');
         const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
         m.viewer = { ...(m.viewer ?? {}), mermaid: false };
         fs.writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
      },
      args: ['viewer'],
   },
   { name: 'export --out site (static export)', setup: copyExample, args: ['export', '--out', 'site'] },
   { name: 'export default out (.leji/dist)', setup: copyExample, args: ['export'] },
   {
      // The static export writes the RESOLVED page for an inheriting profile, so the
      // viewer artifacts are byte-compared like any other written tree. The resolved
      // page rides the two scenarios above (the example layer's profile inherits and
      // resolves); this one pins the other half: a profile that does not resolve
      // exports its findings page, never the derived file as if it were effective.
      name: 'export (unresolved inheriting profile exports a findings page)',
      setup: inheritsTarget('nope'),
      args: ['export'],
   },
   {
      name: 'export --out ../escape (reject)',
      setup: copyExample,
      args: ['export', '--out', '../escape'],
   },
   { name: 'export --out . (root, reject)', setup: copyExample, args: ['export', '--out', '.'] },
   {
      name: 'export --out absolute (reject)',
      setup: copyExample,
      // Inside the run's private directory, so the refused target cannot exist.
      args: ['export', '--out', path.join(runRoot, 'leji-parity-out-abs')],
   },
   { name: 'export skips a symlinked content file', setup: symlinkInContent, args: ['export'] },
   { name: 'export with links inside the content root', setup: linksInContent, args: ['export'] },
   {
      name: 'export names the categories in the map and the page as the sidebar does',
      setup: categoriesNamedByTheSidebar,
      args: ['export'],
   },
   {
      name: 'export keeps the fixed category names where the sidebar gives none',
      setup: categoriesWithFixedNames,
      args: ['export'],
   },
   {
      name: 'export after index, with a decisions folder linked to a private folder',
      setup: (dir) => {
         privateDecisionsFolder(dir);
         nodeRun(['index'], dir);
      },
      args: ['export'],
   },
   {
      name: 'export stops at a stored index that lists private documents',
      setup: (dir) => {
         privateDecisionsFolder(dir);
         fs.mkdirSync(path.join(dir, 'site'));
      },
      args: ['export', '--out', 'site'],
   },
   {
      name: 'export (a carried file of a profile that inherits is written as its page)',
      setup: carriedInheritingProfiles,
      args: ['export'],
   },
   { name: 'export aborts on an escaping viewer dir', setup: symlinkedViewerDir, args: ['export'] },
   // The two names are one operation: each SDK's `viewer build` run must match
   // its own `export` run byte for byte, and all three must agree with each other.
   {
      name: 'export and viewer build are the same operation (alias equivalence)',
      setup: copyExample,
      args: ['export'],
      alias: ['viewer', 'build'],
   },
   // A refused strict export, as a person reads it: the findings lines and the line that
   // closes them are the same bytes in the three CLIs, the exit is 1, and the tree holds
   // the regenerated chrome and the seeded overview and no export. Each CLI's `viewer
   // build --strict` must match its own `export --strict`.
   {
      name: 'export --strict (a refusal says the export is not written, human)',
      setup: (d) => fs.cpSync(path.join(repoRoot, 'fixtures', 'valid-render-lint-strict'), d, { recursive: true }),
      args: ['export', '--strict'],
      alias: ['viewer', 'build', '--strict'],
   },
   // --- the trust boundary, command by command ---
   {
      name: 'export (.leji/dist symlinked out of the repository)',
      setup: distSymlinkedOutside,
      args: ['export'],
   },
   {
      name: 'export --out published (symlinked out of the repository)',
      setup: outSymlinkedOutside,
      args: ['export', '--out', 'published'],
   },
   {
      name: 'viewer (.leji/viewer symlinked out of the repository)',
      setup: viewerSymlinkedOutside,
      args: ['viewer'],
   },
   {
      name: 'export (.leji/viewer symlinked out of the repository)',
      setup: viewerSymlinkedOutside,
      args: ['export'],
   },
   {
      name: 'viewer (.leji/viewer linked to a folder of the repository)',
      setup: viewerLinkedInside,
      args: ['viewer'],
      expectEntries: { 'team/index.html': 'a page of the team\n', '.leji/viewer': 'symlink -> ../team' },
      expectRun: {
         exit: 1,
         stdout:
            'error   viewer-target-refused .leji/viewer: refusing to generate the viewer: .leji/viewer/ resolves outside .leji/viewer/; remove the symlink\n' +
            'failed (1 error, 0 warnings)\n',
      },
   },
   {
      name: 'export (dangling .leji/dist refused before it is resolved)',
      setup: distDangling,
      args: ['export'],
   },
   {
      name: 'export --out published (dangling symlink refused)',
      setup: outDangling,
      args: ['export', '--out', 'published'],
   },
   {
      name: 'export --out site (an escaping index.html is not a previous export)',
      setup: outMarkerSymlinked,
      args: ['export', '--out', 'site'],
   },
   {
      name: 'export --strict --json (an HTML block ends at a line the reference trims to nothing, and at no other)',
      setup: seedLayerBlankLineCharacters,
      args: ['export', '--strict', '--json'],
   },
   {
      name: 'export --strict --json (a raw-text tag name matches in ASCII letters only)',
      setup: seedLayerNonAsciiRawTextTag,
      args: ['export', '--strict', '--json'],
   },
   {
      // Refused before generation: the previous export keeps its stale file, and no CLI writes .leji/viewer.
      name: 'export (the default output directory linked out of the repository and back is refused, and nothing is cleared or written)',
      setup: distOutAndBack,
      args: ['export'],
      alsoSnapshot: snapshotLejiOutside,
   },
   {
      name: 'export --out (a parent directory linked out of the repository and back is refused)',
      setup: outParentOutAndBack,
      args: ['export', '--out', 'via-out/site'],
      alsoSnapshot: snapshotLejiOutside,
   },
   // The private tree under another spelling, and an output that is the context root under
   // another spelling or through the default's link: refused where the disk takes the two
   // for one entry, ordinary where it holds them apart, and alike in the three either way.
   {
      name: 'init (docs linked into a stored .LEJI/mounts)',
      setup: docsLinkedIntoLejiVariant,
      args: ['init', '--yes', '--name', 'demo-context'],
   },
   {
      name: 'init (docs linked into an absent .leji spelled with ignored characters)',
      setup: docsLinkedIntoAbsentLejiVariant,
      args: ['init', '--yes', '--name', 'demo-context'],
   },
   { name: 'export (a stored .LEJI beside the layer)', setup: exampleWithLejiVariant, args: ['export'] },
   {
      name: 'export --out .LEJI/dist (a stored .LEJI)',
      setup: exampleWithLejiVariant,
      args: ['export', '--out', '.LEJI/dist'],
   },
   {
      name: 'badge --out .LEJI/x.svg (a stored .LEJI)',
      setup: exampleWithLejiVariant,
      args: ['badge', '--out', '.LEJI/x.svg'],
   },
   {
      name: 'export --out (the context root in another letter case)',
      setup: docsWithAnEarlierExport,
      args: ['export', '--out', DOCS_VARIANT],
   },
   {
      name: 'export --out (a folder inside the context root in another letter case)',
      setup: docsWithAnEarlierExport,
      args: ['export', '--out', `${DOCS_VARIANT}/site`],
   },
   {
      name: 'export --out site (the context root in a loop of links)',
      setup: docsInALoop,
      args: ['export', '--out', 'site'],
   },
   { name: 'export (.leji/dist linked to the context root)', setup: distLinkedToDocs, args: ['export'] },
   {
      name: 'export (.leji/dist linked to a folder of a layer that is the repository)',
      setup: wholeRepositoryDistLinked,
      args: ['export'],
   },
   // Each refusal that says what to do, in a layer that leaves room for another output
   // folder and in one that is the repository, where the advice is the default output's.
   {
      name: 'export (.leji/dist linked into a private role)',
      setup: distLinked(copyExample, 'work'),
      args: ['export'],
   },
   { name: 'export (.leji/dist occupied)', setup: distOccupied(copyExample), args: ['export'] },
   {
      name: 'export (a layer that is the repository, .leji/dist dangling)',
      setup: distLinked(wholeRepository, '../missing'),
      args: ['export'],
   },
   {
      name: 'export (a layer that is the repository, .leji/dist linked into a private role)',
      setup: distLinked(wholeRepository, 'work'),
      args: ['export'],
   },
   {
      name: 'export (a layer that is the repository, .leji/dist occupied)',
      setup: distOccupied(wholeRepository),
      args: ['export'],
   },
   {
      name: 'export --out .leji/dist (a layer that is the repository, a dangling link)',
      setup: distLinked(wholeRepository, '../missing'),
      args: ['export', '--out', '.leji/dist'],
   },
   {
      name: 'export --out .leji/work (a layer that is the repository)',
      setup: distOccupied(wholeRepository),
      args: ['export', '--out', '.leji/work'],
   },
   {
      name: 'export --out site (a layer that is the repository)',
      setup: wholeRepository,
      args: ['export', '--out', 'site'],
   },
   // --- the layer map is rendered, not written ---
   // The committed overview.md is never written after its seed, and the map lives in
   // the pages the tool RENDERS: the served one (unit-tested per SDK, since the
   // harness compares CLI runs and not servers) and the exported one, which is a
   // written tree and therefore compared here byte for byte.
   {
      name: 'viewer (a stale layer map in overview.md is left as authored)',
      setup: overviewAuthored(OVERVIEW_STALE_MAP),
      args: ['viewer'],
   },
   {
      name: 'export --out site (the overview is exported with the map rendered in)',
      setup: overviewAuthored(OVERVIEW_STALE_MAP),
      args: ['export', '--out', 'site'],
   },
   {
      name: 'viewer (overview.md without markers warns and is left as authored)',
      setup: overviewAuthored(OVERVIEW_NO_MARKERS),
      args: ['viewer'],
   },
   {
      name: 'export --out site (an overview without markers exports as its source)',
      setup: overviewAuthored(OVERVIEW_NO_MARKERS),
      args: ['export', '--out', 'site'],
   },
   {
      name: 'viewer (a seeded overview.md is not rewritten by a later run)',
      setup: overviewSeeded,
      args: ['viewer'],
   },
   {
      name: 'index (a new document changes the index, never overview.md)',
      setup: overviewAuthored(OVERVIEW_STALE_MAP),
      args: ['index'],
   },
   {
      name: 'viewer (overview.md is a dangling symlink)',
      setup: overviewStanding((abs) => fs.symlinkSync('never-created.md', abs)),
      args: ['viewer'],
   },
   {
      name: 'viewer (overview.md is a directory)',
      setup: overviewStanding((abs) => fs.mkdirSync(abs)),
      args: ['viewer'],
   },
   {
      name: 'init (.gitignore symlinked out of the repository)',
      setup: gitignoreSymlinkedOutside,
      args: ['init', '--yes', '--name', 'demo-context'],
   },
   {
      name: 'init (.gitignore bytes that are not UTF-8 are kept)',
      setup: gitignoreNotUtf8,
      args: ['init', '--yes', '--name', 'demo-context'],
      alsoSnapshot: snapshotFileSha256('.gitignore'),
   },
   {
      name: 'init (a .gitignore whose .leji/ line ends in CRLF gets no second line)',
      setup: gitignoreLejiLineCrlf,
      args: ['init', '--yes', '--name', 'demo-context'],
   },
   {
      name: 'init (a dangling leji.json is an existing layer)',
      setup: manifestNameDangling,
      args: ['init', '--yes', '--name', 'demo-context'],
   },
   {
      name: 'agent (a dangling profile name writes neither half)',
      setup: agentProfileDangling,
      args: ['agent', '--host', 'codex', '--name', 'reviewer'],
   },
   {
      name: 'agent (agent-profiles dir symlinked out of the repository)',
      setup: agentProfilesDirOutside,
      args: ['agent', '--host', 'codex', '--name', 'reviewer'],
   },
   {
      name: 'agent (leji.json symlinked out of the repository)',
      setup: agentManifestOutside,
      args: ['agent', '--host', 'codex', '--name', 'reviewer'],
   },
   {
      name: 'index (a dangling changelog link is already present)',
      setup: indexedDanglingChangelog,
      args: ['index'],
   },
   {
      name: 'ci --provider github (dangling target refused)',
      setup: ciTargetDangling('.github/workflows/leji.yml'),
      args: ['ci', '--provider', 'github'],
   },
   {
      name: 'ci --provider gitlab (dangling target refused)',
      setup: ciTargetDangling('.gitlab-ci.yml'),
      args: ['ci', '--provider', 'gitlab'],
   },
   {
      name: 'ci --provider circleci (dangling target refused)',
      setup: ciTargetDangling('.circleci/config.yml'),
      args: ['ci', '--provider', 'circleci'],
   },
   {
      name: 'ci --provider azure (dangling target refused)',
      setup: ciTargetDangling('.azure-pipelines/leji.yml'),
      args: ['ci', '--provider', 'azure'],
   },
   {
      name: 'adopt --wire-adapters (a dangling vendor entrypoint is absent)',
      mode: 'real',
      setup: adoptedWithDanglingEntrypoint,
      args: ['adopt', '--yes', '--wire-adapters'],
   },
   {
      name: 'mounts hydrate (.leji/mounts aliased into another private role)',
      mode: 'real',
      setup: mountsRoleAliasedIntoAnotherRole,
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts hydrate (.leji/mounts aliased out of the repository)',
      mode: 'real',
      setup: mountsRoleAliasedOutside,
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'symlinked agent outside profiles dir (validate)',
      setup: symlinkedAgentOutsideProfiles,
      args: ['validate'],
   },
   { name: 'symlinked leji.json refused (manifest confinement)', setup: symlinkOver('leji.json'), args: ['validate'] },
   { name: 'symlinked boot profile (validate)', setup: symlinkOver('docs/boot-profile.md'), args: ['validate'] },
   { name: 'symlinked boot profile (conformance)', setup: symlinkOver('docs/boot-profile.md'), args: ['conformance'] },
   {
      name: 'symlinked context-index.json (artifact confinement)',
      setup: symlinkOver('docs/context-index.json'),
      args: ['index', '--check'],
   },
   {
      name: 'symlinked agent profile (validate)',
      setup: symlinkOver('docs/agents/thought-partner.md'),
      args: ['validate'],
   },
   {
      name: 'boot profile linked back to itself (validate)',
      setup: selfLinkOverUnread('docs/boot-profile.md'),
      args: ['validate'],
   },
   // --- meta ---
   // Real mode: the checkout build marker reads the revision through git, which the
   // neutral PATH does not carry, while the Go binary reads its own build info.
   { name: '--version', mode: 'real', setup: () => {}, args: ['--version'] },
   { name: '-v', mode: 'real', setup: () => {}, args: ['-v'] },
   { name: '--help', setup: () => {}, args: ['--help'] },
   // Per-command help (`leji <command> --help`): adopt covers description + details
   // + options + examples; the two-word form covers the changelog subcommand path.
   { name: 'adopt --help', setup: () => {}, args: ['adopt', '--help'] },
   { name: 'changelog compact --help', setup: () => {}, args: ['changelog', 'compact', '--help'] },
   // `start` is the only command whose flag column contains a multibyte character
   // ("-- <host flags…>"), so it is the one fixture that catches a help renderer
   // measuring column width in bytes rather than runes.
   { name: 'start --help', setup: () => {}, args: ['start', '--help'] },
   { name: 'doctor --help', setup: () => {}, args: ['doctor', '--help'] },
   // An alias has help of its own (`view` is `viewer serve`), so the renderer that
   // folds it into one line in the top-level list must still resolve it here.
   { name: 'view --help', setup: () => {}, args: ['view', '--help'] },
   {
      name: 'index file with rejected path shapes',
      setup: seedLayerBadIndexPaths,
      args: ['validate'],
      expectOut: [
         ...['docs\\bad.md', '/abs/bad.md', '../up/bad.md'].map(
            (rel, i) => `line ${i + 4}: invalid path "${rel}" (must be a repository-relative POSIX path)`,
         ),
         'line 8: duplicate path "docs/product/"',
      ].map((message) => `error   index-file-parse docs/context/product.md: ${message}`),
   },
   // Input the documented contract forbids. These silently produced a plausible,
   // empty result before: the caller could not tell "nothing routes here" from "you
   // typed it wrong", which the routing rules explicitly forbid presenting as scoped.
   // Surplus positionals: Python rejected them, the other two ignored them, so a typo
   // was accepted by two implementations out of three.
   { name: 'surplus positional after a command', setup: () => {}, args: ['validate', 'extra'] },
   { name: 'surplus positional after a two-word command', setup: () => {}, args: ['changelog', 'check', 'extra'] },
   { name: 'route --as-of a non-date', setup: () => {}, args: ['route', '--as-of', 'not-a-date'] },
   { name: 'route --as-of a date that does not exist', setup: () => {}, args: ['route', '--as-of', '2026-02-30'] },
   { name: 'route --categories a typo', setup: () => {}, args: ['route', '--categories', 'domian'] },
   {
      name: 'changelog compact --before a date that does not exist',
      setup: () => {},
      args: ['changelog', 'compact', '--before', '2026-99-99'],
   },
   { name: 'unknown command', setup: () => {}, args: ['frobnicate'] },
   // Unknown *option* is a different path from unknown command, and it is decided
   // by the argv parser ahead of every other check. These pin that ordering: an
   // undeclared flag beats --help, beats an unknown command, and beats the
   // per-command allow-list, while a flag that is merely wrong for this command
   // still reports "is not valid for". Python reached the allow-list for all four
   // until 1.3.0, so it said `--zzz is not valid for "route"` where Node and Go
   // said `unknown option --zzz`.
   { name: 'unknown option', setup: () => {}, args: ['route', '--zzz'] },
   { name: 'unknown option beats --help', setup: () => {}, args: ['route', '--zzz', '--help'] },
   { name: 'unknown option beats unknown command', setup: () => {}, args: ['frobnicate', '--zzz'] },
   { name: 'unknown option with an inline value', setup: () => {}, args: ['route', '--zzz=1'] },
   { name: 'known flag on the wrong command', setup: () => {}, args: ['route', '--content'] },
   // Left-to-right: whichever error comes first in argv wins, so an unknown flag
   // before a valueless value flag reports the unknown one, and after it doesn't.
   { name: 'unknown option before a valueless value flag', setup: () => {}, args: ['route', '--zzz', '--root'] },
   { name: 'valueless value flag before an unknown option', setup: () => {}, args: ['route', '--root', '--zzz'] },
   // Numeric-flag range guards reject pre-dispatch (exit 2, no writes) in all
   // three SDKs; the empty setup + tree compare also asserts nothing is written.
   { name: 'view --port out of range (range error)', setup: () => {}, args: ['view', '--port', '99999'] },
   { name: 'changelog compact --keep 0 (range error)', setup: () => {}, args: ['changelog', 'compact', '--keep', '0'] },
   // A numeric flag takes a plain decimal integer and nothing else. Each of these
   // was accepted by exactly one or two of the three: Node's `Number()` also reads
   // 0x10, 1e3, and ' 8 '; Python's `int()` reads ' 8 ' and '1_0'; Go's Atoi reads
   // none of them but overflowed where the other two kept counting.
   { name: 'view --port hex', setup: () => {}, args: ['view', '--port', '0x10'] },
   { name: 'view --port exponent', setup: () => {}, args: ['view', '--port', '1e3'] },
   { name: 'view --port padded with spaces', setup: () => {}, args: ['view', '--port', ' 8 '] },
   { name: 'view --port underscore separator', setup: () => {}, args: ['view', '--port', '1_0'] },
   { name: 'changelog compact --keep a float', setup: () => {}, args: ['changelog', 'compact', '--keep', '1.5'] },
   {
      name: 'changelog compact --keep beyond every SDK integer',
      setup: () => {},
      args: ['changelog', 'compact', '--keep', '999999999999999999999'],
   },
   // The numeric guard is part of the argv scan, so it is decided ahead of the
   // per-command allow-list: `--port` is not valid for `viewer build` either way,
   // but all three must report the same one of the two errors.
   {
      name: 'bad --port on a command that does not take it',
      setup: () => {},
      args: ['viewer', 'build', '--port', 'abc'],
   },
   // The enum flags carried the same ordering split as the numeric ones: Python
   // checked the word after the per-command allow-list, so a command that does not
   // declare the flag reported `is not valid for` where Node and Go named the enum.
   {
      name: 'bad --mode on a command that does not take it',
      setup: () => {},
      args: ['viewer', 'build', '--mode', 'bogus'],
   },
   {
      name: 'bad --level on a command that does not take it',
      setup: () => {},
      args: ['index', '--level', 'bogus'],
   },
   // `--` is declared on `start` only. It was accepted on every command and
   // silently swallowed what followed, so `leji validate -- --bogus` exited 0 on a
   // layer that validates: a typo'd flag reported success on a validation command.
   { name: 'validate -- swallows a typo (rejected)', setup: seedLayer, args: ['validate', '--', '--bogus'] },
   { name: 'changelog check -- (rejected)', setup: seedLayer, args: ['changelog', 'check', '--', '--bogus'] },
   { name: 'start -- host flags (declared, accepted)', setup: seedLayer, args: ['start', '--', '--chrome'] },
   // Globals written before the command. Node and Go scan a flat argv and take them
   // anywhere; Python's argparse bound each option to the parser declaring it, so
   // these were `unrecognized arguments` exit 2 there and exit 0 in the other two.
   { name: 'global --json before the command', setup: seedLayer, args: ['--json', 'validate'] },
   { name: 'global --root before the command', setup: seedLayer, args: ['--root', '.', 'validate'] },
   { name: 'global before a two-word command', setup: seedLayer, args: ['--json', 'changelog', 'check'] },
   { name: 'command flag before the command', setup: seedLayer, args: ['--strict', 'status'] },
   // cli.json used to say `--dry-run` is never blocked; the existing-layer refusal
   // blocks it in all three, deliberately, and only the dirty-tree refusal exempts it.
   { name: 'adopt --dry-run on a layer that already exists', setup: seedLayer, args: ['adopt', '--yes', '--dry-run'] },
   // --- real env: detection + git-backed behavior ---
   { name: 'detect --json (real PATH+HOME stubs)', mode: 'real', setup: () => {}, args: ['detect', '--json'] },
   {
      name: 'init in a real git repo (owner from git)',
      mode: 'real',
      setup: () => {},
      args: ['init', '--yes', '--name', 'demo-context'],
   },
   // The harness runs every CLI with stdin on the null device, which is a character
   // device: Go's stat-based TTY test called that interactive, so it printed the host
   // menu and blocked on a line that never arrives, where Node's isTTY and Python's
   // isatty printed the fallback. Only `real` mode detects hosts, and no scenario
   // reached host detection before, so nothing caught it. `leji start < /dev/zero`
   // hung forever on the same path.
   {
      name: 'start on a seeded layer with hosts detected (non-TTY stdin)',
      mode: 'real',
      setup: seedLayer,
      args: ['start'],
   },
   {
      name: 'init refuses on a dirty git tree',
      mode: 'real',
      setup: dirtyGitRepo,
      args: ['init', '--yes', '--name', 'demo'],
   },
   {
      name: 'init --dry-run is allowed on a dirty git tree',
      mode: 'real',
      setup: dirtyGitRepo,
      args: ['init', '--yes', '--name', 'demo', '--dry-run'],
   },
   { name: 'adopt refuses on a dirty git tree', mode: 'real', setup: dirtyGitRepo, args: ['adopt', '--yes'] },
   // The three CLIs can agree on the wrong owner, so the owner is judged as well as compared.
   {
      name: 'init --dir from a repository with another git identity (the owner is the identity of the repository set up)',
      mode: 'real',
      setup: (d) => {
         const inner = path.join(d, 'inner');
         fs.mkdirSync(inner);
         for (const [repo, name] of [
            [d, 'Outer'],
            [inner, 'Inner'],
         ]) {
            git(repo, 'init', '-q');
            git(repo, 'config', 'user.name', name);
            git(repo, 'config', 'user.email', `${name.toLowerCase()}@example.invalid`);
         }
      },
      args: ['init', '--dir', 'inner', '--yes', '--name', 'inner'],
      alsoSnapshot: (d) => {
         const { owners } = JSON.parse(fs.readFileSync(path.join(d, 'inner', 'leji.json'), 'utf8'));
         const owner = `${owners.primary.name} <${owners.primary.contact}>`;
         if (owner !== 'Inner <inner@example.invalid>') throw new Error(`init --dir inner named the owner ${owner}`);
         return `=== owner ===\n${owner}`;
      },
   },
   {
      name: 'init --mode solo in a real git repo',
      mode: 'real',
      setup: () => {},
      args: ['init', '--yes', '--mode', 'solo', '--name', 'demo-context'],
   },
   {
      name: 'init refuses while .leji/ files are tracked',
      mode: 'real',
      setup: trackedLejiRepo,
      args: ['init', '--yes', '--mode', 'solo', '--name', 'demo'],
   },
   { name: 'validate on a committed git layer', mode: 'real', setup: gitLayer, args: ['validate'] },
   { name: 'conformance on a committed git layer', mode: 'real', setup: gitLayer, args: ['conformance', '--json'] },
   { name: 'changelog check on a committed git layer', mode: 'real', setup: gitLayer, args: ['changelog', 'check'] },
   ...(BADGE_SCENARIOS_ENABLED ? BADGE_SCENARIOS : []),
   ...(UPDATE_PIN_SCENARIOS_ENABLED ? UPDATE_PIN_SCENARIOS : []),
   ...(START_PREFLIGHT_SCENARIOS_ENABLED ? START_PREFLIGHT_SCENARIOS : []),
   ...HANDOFF_SCENARIOS,
   ...GIT_NO_ANSWER_SCENARIOS,
   // The self-managed `.leji/.gitignore`, scenario (D) of `fixtures/README.md`: somebody
   // else's file is left byte-identical, the frozen line is said once on stderr, and the
   // `--json` document on stdout never carries it. One invocation, two roles established.
   {
      name: 'leji-ignore: an existing .leji/.gitignore is preserved and noticed once',
      setup: lejiIgnoreFixture('valid-leji-ignore-existing'),
      args: ['export', '--json'],
   },
   {
      name: "leji-ignore: a .leji/.gitignore holding * with CRLF is leji's own, with no notice",
      setup: lejiIgnoreFixture('valid-leji-ignore-fresh', plantLejiIgnoreCrlf),
      args: ['export', '--json'],
   },
   // Scenario (E): the refusal is the one it has always been, and no file is written
   // through the link. Exit code, stderr and the tree are all compared across the SDKs.
   {
      name: 'leji-ignore: a .leji symlinked out of the repository is refused',
      setup: lejiIgnoreFixture('valid-leji-ignore-fresh', plantLejiOutside),
      args: ['viewer', 'build'],
      alsoSnapshot: snapshotLejiOutside,
   },
   // Scenario (F): the refusal rendering this change introduced, plus the preserved
   // bytes of the file the link points at.
   {
      name: 'leji-ignore: a symlinked .leji/.gitignore is refused and its target untouched',
      setup: lejiIgnoreFixture('valid-leji-ignore-fresh', plantIgnoreSymlink),
      args: ['viewer', 'build'],
   },
   // Hand-written frontmatter the three readers must read one way. A plain word is
   // typed by the YAML 1.2 core schema in all three, so a string field fails or passes
   // alike and a governed document's kind is quoted as one value.
   {
      name: 'validate --json (plain words in hand-written frontmatter are typed alike)',
      setup: plainWords,
      args: ['validate', '--json'],
   },
   // A word no reader types is indexed as the text it is, in all three.
   {
      name: 'index (a hand-written value no reader types is indexed as written)',
      setup: plainSummary,
      args: ['index'],
   },
   {
      name: 'validate --json (a character YAML does not allow in hand-written frontmatter)',
      setup: controlCharacter,
      args: ['validate', '--json'],
   },
   // Every key is a string spelled one way, and two keys with one spelling are a
   // duplicate in all three.
   {
      name: 'validate --json (mapping keys in hand-written frontmatter are one set of keys)',
      setup: mappingKeys,
      args: ['validate', '--json'],
   },
   // The cycle, the expansion and the depth are one frontmatter error in all three, and
   // no command stops.
   {
      name: 'validate --json (an alias that would make a value contain itself, aliases past the bound, and a block nested past the depth bound)',
      setup: aliasesAndDepth,
      args: ['validate', '--json'],
   },
   // A repository that commits its managed store: `update-pin --fetch` gives hydrate's
   // refusal, and the store's hook never runs, so no `hook-ran` appears in the tree.
   {
      name: 'mounts update-pin --fetch (a store the repository tracks is refused)',
      mode: 'real',
      setup: trackedManagedStore,
      args: ['mounts', 'update-pin', 'acme-product-context', '--fetch'],
      env: UPDATE_PIN_FETCH_ENV,
   },
   // The same repository, which git will not list for a user it takes for another
   // owner: the refusal of its own, with git's exit status as the cause.
   {
      name: 'mounts update-pin --fetch (a repository git will not list is refused)',
      mode: 'real',
      setup: trackedManagedStore,
      args: ['mounts', 'update-pin', 'acme-product-context', '--fetch'],
      env: { ...UPDATE_PIN_FETCH_ENV, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' },
   },
   // Each YAML library gives up at a depth of its own; past it, the block is the depth
   // error in all three, as it is from 101 levels.
   {
      name: 'validate --json (a block nested deeper than a YAML library composes)',
      setup: nestedPastLibraries,
      args: ['validate', '--json'],
   },
   // A block the reader refuses is one error at the document: the rule, severity, path
   // and message the same bytes in all three SDKs, and none on the two it reads.
   {
      name: 'validate --json (a governed document whose frontmatter does not parse)',
      setup: documentFrontmatter,
      args: ['validate', '--json'],
   },
   // The same layer indexes: each refused document under its file name's id.
   {
      name: "index (a governed document whose frontmatter does not parse is indexed under its file name's id)",
      setup: documentFrontmatter,
      args: ['index'],
   },
   // The harness passes its CLIs no time zone, so each zone a reader could consult is named.
   {
      name: 'validate --json (explicit !!timestamp, !!binary and !!set tags read alike, in New York)',
      setup: explicitTags,
      args: ['validate', '--json'],
      env: { TZ: 'America/New_York' },
   },
   {
      name: 'validate --json (explicit !!timestamp, !!binary and !!set tags read alike, in Tokyo)',
      setup: explicitTags,
      args: ['validate', '--json'],
      env: { TZ: 'Asia/Tokyo' },
   },
   // A root spelled with a `..` after a link beside the run directory gives what the plain
   // root gives, in every SDK, with each candidate in turn the only repository. The ceiling
   // keeps git's search inside the run's own parent, and the snapshot shows a write in
   // `other/repo`.
   {
      name: 'validate --json (a root spelled ../x/../repo, x a link; only the run directory is a repository)',
      mode: 'real',
      setup: rootThroughLinkBeside('run'),
      args: ['validate', '--json', '--root', '../x/../repo'],
      alias: ['validate', '--json', '--root', '.'],
      envFor: (dir) => ({ GIT_CEILING_DIRECTORIES: path.dirname(dir) }),
      alsoSnapshot: (dir) => `=== other/repo ===\n${snapshot(path.join(path.dirname(dir), 'other', 'repo'))}`,
   },
   {
      name: 'validate --json (a root spelled ../x/../repo, x a link; only other/repo is a repository)',
      mode: 'real',
      setup: rootThroughLinkBeside('other'),
      args: ['validate', '--json', '--root', '../x/../repo'],
      alias: ['validate', '--json', '--root', '.'],
      envFor: (dir) => ({ GIT_CEILING_DIRECTORIES: path.dirname(dir) }),
      alsoSnapshot: (dir) => `=== other/repo ===\n${snapshot(path.join(path.dirname(dir), 'other', 'repo'))}`,
   },
   {
      name: 'conformance --json (a root spelled ../x/../repo, x a link; only the run directory is a repository)',
      mode: 'real',
      setup: rootThroughLinkBeside('run'),
      args: ['conformance', '--json', '--root', '../x/../repo'],
      alias: ['conformance', '--json', '--root', '.'],
      envFor: (dir) => ({ GIT_CEILING_DIRECTORIES: path.dirname(dir) }),
      alsoSnapshot: (dir) => `=== other/repo ===\n${snapshot(path.join(path.dirname(dir), 'other', 'repo'))}`,
   },
   {
      name: 'conformance --json (a root spelled ../x/../repo, x a link; only other/repo is a repository)',
      mode: 'real',
      setup: rootThroughLinkBeside('other'),
      args: ['conformance', '--json', '--root', '../x/../repo'],
      alias: ['conformance', '--json', '--root', '.'],
      envFor: (dir) => ({ GIT_CEILING_DIRECTORIES: path.dirname(dir) }),
      alsoSnapshot: (dir) => `=== other/repo ===\n${snapshot(path.join(path.dirname(dir), 'other', 'repo'))}`,
   },
   // The mounts directory passes outside before it names the repository again, so the cache
   // through it is not there: all three report the mount not hydrated, and nothing joins the
   // sentinel outside.
   {
      name: 'validate --federation=available (the mounts directory linked out of the repository and back reads as not hydrated)',
      mode: 'real',
      setup: mountsOutAndBack,
      args: ['validate', '--federation=available', '--json'],
      alsoSnapshot: snapshotLejiOutside,
   },
   // A file name holding a byte that is not UTF-8. Every command reads the file under its
   // name on disk, every line and `--json` document names it with one U+FFFD for each such
   // byte, and no command exits 2 for it. Each skips, with its reason, where the platform
   // refuses the name, and fails the run on Linux if it does.
   {
      name: 'validate (a document named with a byte that is not UTF-8)',
      requires: acceptsNameBytes,
      setup: bogusByteName,
      args: ['validate'],
   },
   {
      name: 'validate --json (a document named with a byte that is not UTF-8)',
      requires: acceptsNameBytes,
      setup: bogusByteName,
      args: ['validate', '--json'],
   },
   {
      name: 'validate (a document named with a byte that is not UTF-8, under PYTHONIOENCODING=ascii)',
      requires: acceptsNameBytes,
      setup: bogusByteName,
      args: ['validate'],
      env: { PYTHONIOENCODING: 'ascii' },
   },
   {
      name: 'validate (six names that differ in bytes that are not UTF-8 are six findings, in the order of their bytes)',
      requires: acceptsNameBytes,
      setup: sixByteNames,
      args: ['validate'],
   },
   {
      name: 'index (a committed document named with a byte that is not UTF-8: its entry, its id and its commit date)',
      mode: 'real',
      requires: acceptsNameBytes,
      setup: committedByteName,
      args: ['index'],
      env: namesEnv,
   },
   ...[['index', '--check'], ['validate'], ['conformance'], ['status'], ['status', '--json'], ['freshness']].map(
      (args): Scenario => ({
         name: `${args.join(' ')} (a document named with a byte that is not UTF-8, after the index is written)`,
         mode: 'real',
         requires: acceptsNameBytes,
         setup: committedByteNameIndexed,
         args,
         env: namesEnv,
      }),
   ),
   {
      name: 'index (twins: a name with a byte that is not UTF-8 beside the name with U+FFFD itself)',
      requires: acceptsNameBytes,
      setup: byteNameTwins,
      args: ['index'],
   },
   {
      name: 'validate (twins: a name with a byte that is not UTF-8 beside the name with U+FFFD itself)',
      requires: acceptsNameBytes,
      setup: byteNameTwins,
      args: ['validate'],
   },
   {
      name: 'index --check (names in one order by their bytes and in another as shown, twins among them, after the index is written)',
      requires: acceptsNameBytes,
      setup: byteNamesInTwoOrdersIndexed,
      args: ['index', '--check'],
   },
   {
      name: 'export (a document named with a byte that is not UTF-8: the copy under its name on disk)',
      mode: 'real',
      requires: acceptsNameBytes,
      setup: committedByteNameIndexed,
      args: ['export'],
      env: namesEnv,
   },
   {
      name: 'export over an earlier export (a document named with a byte that is not UTF-8)',
      mode: 'real',
      requires: acceptsNameBytes,
      setup: committedByteNameExported,
      args: ['export'],
      env: namesEnv,
   },
   {
      name: 'index (git dates for names that are not UTF-8: a line feed, a pattern beside a renamed neighbour, a bracket across a merge, a dirty file, below the worktree root)',
      mode: 'real',
      requires: acceptsNameBytes,
      setup: byteNameHistory,
      args: ['index', '--root', 'sub'],
      env: namesEnv,
   },
   ...[{}, { PYTHONIOENCODING: 'ascii' }].flatMap((encoding): Scenario[] => {
      const under = 'PYTHONIOENCODING' in encoding ? ', under PYTHONIOENCODING=ascii' : '';
      return [
         {
            name: `export (a link named with a byte that is not UTF-8 and a line feed, into a private role${under})`,
            requires: acceptsNameBytes,
            setup: privateLinkByteName,
            args: ['export'],
            env: encoding,
         },
         {
            name: `route --categories domain (a document named with a byte that is not UTF-8${under})`,
            requires: acceptsNameBytes,
            setup: byteNameDoc,
            args: ['route', '--categories', 'domain', '--as-of', '2026-06-27'],
            env: encoding,
         },
         {
            name: `status (a README under a directory named with a byte that is not UTF-8${under})`,
            requires: acceptsNameBytes,
            setup: readmeUnderByteDir,
            args: ['status'],
            env: encoding,
         },
         {
            name: `status (the projection names a committed path cut short, e2 82${under})`,
            mode: 'real',
            requires: acceptsNameBytes,
            setup: committedCutShortName,
            args: ['status'],
            env: { ...namesEnv, ...encoding },
         },
      ];
   }),
];

// --- control characters on the other lines of text output that carry repository text
// A stored index entry, a decision's id, a mount name, the index path, the profiles path
// and a link's target reach the terminal with every control character written as an
// escape, the same bytes in the three CLIs, on standard output and on the error line
// alike; `--json` keeps the exact string.

/** Whether the scenarios below run: true adds them to SCENARIOS; false leaves them
 * defined and not run. */
const CONTROL_TEXT_LINES_SCENARIOS_ENABLED = false;

/** A mount name holding one control character of each kind text output writes. */
const CONTROL_MOUNT_NAME = 'acme\u001b[2J\tname\nline\u007f\u009bcontext';

/** The example with one of its manifest's `machine` paths set to `value`. */
function exampleWithMachinePath(key: string, value: string): (dir: string) => void {
   return (dir) => {
      copyExample(dir);
      const at = path.join(dir, 'leji.json');
      const m = JSON.parse(fs.readFileSync(at, 'utf8')) as { machine: Record<string, string> };
      m.machine[key] = value;
      fs.writeFileSync(at, JSON.stringify(m, null, 2) + '\n');
   };
}

/** The example with one more entry in its stored index, whose path holds U+001B, `[2J`,
 * U+007F and U+009B and names no file, so `status` lists it as stale. */
function staleEntryWithControlCharacters(dir: string): void {
   copyExample(dir);
   const at = path.join(dir, 'docs', 'context-index.json');
   const index = JSON.parse(fs.readFileSync(at, 'utf8'));
   index.entries.push({
      id: 'gone',
      path: 'docs/domain/go\u001b[2J\u007f\u009bne.md',
      title: 'Gone',
      category: 'domain',
      kind: 'intent',
      lastModified: '2026-06-17',
      contentHash: 'sha256:0000000000000000',
   });
   fs.writeFileSync(at, JSON.stringify(index, null, 2) + '\n');
}

/** The federated host with its mount named with control characters. */
function mountNamedWithControlCharacters(dir: string): void {
   copyFederatedHost(dir);
   renameMounts(dir, [CONTROL_MOUNT_NAME]);
}

/** The same host, its decision record's `id` holding U+001B, `[2J`, U+007F and U+009B. */
function decisionIdWithControlCharacters(dir: string): void {
   mountNamedWithControlCharacters(dir);
   const at = path.join(dir, 'docs', 'decisions', '0001-adopt-leji.md');
   fs.writeFileSync(at, fs.readFileSync(at, 'utf8').replace(/^id: .*$/m, 'id: "adopt\\u001b[2J\\u007f\\u009bleji"'));
}

/** The example's `.leji/dist` a link to a directory at the root whose name holds U+007F
 * and U+009B and which holds a file, so the export refuses it by that name. */
function distLinkedToOccupiedTarget(dir: string): void {
   copyExample(dir);
   const target = 'out\u007f\u009bdir';
   fs.mkdirSync(path.join(dir, target));
   fs.writeFileSync(path.join(dir, target, 'kept.txt'), 'kept\n');
   fs.mkdirSync(path.join(dir, '.leji'));
   fs.symlinkSync(path.join('..', target), path.join(dir, '.leji', 'dist'));
}

const indexPathWithControlCharacters = exampleWithMachinePath('indexPath', 'docs/x\u007f\u009bcontext-index.json');
const profilesPathWithControlCharacters = exampleWithMachinePath('agentProfilesPath', 'docs/ag\u007f\u009bents/');

const CONTROL_TEXT_LINES_SCENARIOS: Scenario[] = [
   {
      name: 'status (control characters in a stale index entry are printed as escapes)',
      setup: staleEntryWithControlCharacters,
      args: ['status'],
   },
   {
      name: 'status --json (control characters in a stale index entry are unchanged in JSON)',
      setup: staleEntryWithControlCharacters,
      args: ['status', '--json'],
   },
   {
      name: "route (control characters in a decision's id and a mount name are printed as escapes)",
      setup: decisionIdWithControlCharacters,
      args: ['route', '--categories', 'domain,governance', '--as-of', '2026-07-01'],
   },
   {
      name: "route --json (control characters in a decision's id and a mount name are unchanged in JSON)",
      setup: decisionIdWithControlCharacters,
      args: ['route', '--categories', 'domain,governance', '--as-of', '2026-07-01', '--json'],
   },
   {
      name: 'mounts hydrate (control characters in a mount name are printed as escapes on its row)',
      setup: mountNamedWithControlCharacters,
      args: ['mounts', 'hydrate'],
   },
   {
      name: 'mounts hydrate --json (control characters in a mount name are unchanged in JSON)',
      setup: mountNamedWithControlCharacters,
      args: ['mounts', 'hydrate', '--json'],
   },
   {
      name: 'mounts locate (control characters in a mount name are printed as escapes)',
      setup: mountNamedWithControlCharacters,
      args: ['mounts', 'locate', CONTROL_MOUNT_NAME],
   },
   {
      name: 'mounts locate --json (control characters in a mount name are unchanged in JSON)',
      setup: mountNamedWithControlCharacters,
      args: ['mounts', 'locate', CONTROL_MOUNT_NAME, '--json'],
   },
   {
      name: 'index (control characters in the index path are printed as escapes on the summary line)',
      setup: indexPathWithControlCharacters,
      args: ['index'],
   },
   {
      name: 'index --json (control characters in the index path are unchanged in JSON)',
      setup: indexPathWithControlCharacters,
      args: ['index', '--json'],
   },
   {
      name: 'agent (control characters in the profiles path are printed as escapes)',
      setup: profilesPathWithControlCharacters,
      args: ['agent', '--name', 'reviewer'],
   },
   {
      name: 'agent --json (control characters in the profiles path are unchanged in JSON)',
      setup: profilesPathWithControlCharacters,
      args: ['agent', '--name', 'reviewer', '--json'],
   },
   {
      name: "export (control characters in a refused target's name are printed as escapes on the error line)",
      setup: distLinkedToOccupiedTarget,
      args: ['export'],
   },
   {
      name: 'export --json (the same refusal prints the same error line and no document)',
      setup: distLinkedToOccupiedTarget,
      args: ['export', '--json'],
   },
];
if (CONTROL_TEXT_LINES_SCENARIOS_ENABLED) SCENARIOS.push(...CONTROL_TEXT_LINES_SCENARIOS);

/**
 * The mounted host with its managed store committed, and a `reference-transaction`
 * hook in the store. The hook would leave `hook-ran` in the run directory, through a
 * path relative to the store (a bare repository's hooks run in it), so no absolute path
 * enters the tree. The store's source is published so a fetch could reach it.
 */
function trackedManagedStore(dir: string): void {
   mountedFederatedHost(dir);
   managedStore(dir, git(path.join(dir, 'sibling'), 'rev-parse', 'HEAD'), 'refs/heads/main');
   publishUpdatePinSource(dir);
   const hooks = path.join(dir, '.leji', 'mounts', 'store', sha256hex(ACME_SOURCE), 'hooks');
   fs.mkdirSync(hooks, { recursive: true });
   fs.writeFileSync(
      path.join(hooks, 'reference-transaction'),
      '#!/bin/sh\ncat > /dev/null\necho ran >> ../../../../hook-ran\n',
      { mode: 0o755 },
   );
   git(dir, 'init', '-q', '-b', 'main');
   git(dir, 'add', '-f', '.leji/mounts', 'leji.json');
   git(dir, '-c', 'user.name=Parity Tester', '-c', 'user.email=parity@example.com', 'commit', '-q', '-m', 'the layer');
}

/**
 * The hydrated host with `.leji/mounts` moved to `elsewhere` in the run directory, and a
 * relative link in its place that climbs to the run directory's parent, enters the outside
 * directory, steps back and names `elsewhere`, with the sentinel outside. The moved
 * sidecar's `hydratedAt` is fixed here, because the snapshot fixes it only at the cache's
 * own path and the three captures hydrate at different times.
 */
function mountsOutAndBack(dir: string): void {
   hydratedFederatedHost(dir);
   const mounts = path.join(dir, '.leji', 'mounts');
   fs.renameSync(mounts, path.join(dir, 'elsewhere'));
   fs.symlinkSync(`../../outside/../${path.basename(dir)}/elsewhere`, mounts);
   const cache = path.join(dir, 'elsewhere', 'cache');
   for (const key of fs.readdirSync(cache)) {
      const sidecar = path.join(cache, key, 'projection', 'metadata.json');
      const metadata = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
      metadata.hydratedAt = '<HYDRATED_AT>';
      fs.writeFileSync(sidecar, JSON.stringify(metadata, null, 2) + '\n');
   }
   plantOutsideSentinel(dir);
}

function firstDiff(a: string, b: string): string {
   const al = a.split('\n');
   const bl = b.split('\n');
   for (let i = 0; i < Math.max(al.length, bl.length); i++) {
      if (al[i] !== bl[i]) {
         return `  line ${i + 1}:\n    node:  ${JSON.stringify(al[i])}\n    other: ${JSON.stringify(bl[i])}`;
      }
   }
   return '  (no line diff; lengths differ)';
}

interface Captured {
   exit: number;
   stdout: string;
   stderr: string;
   tree: string;
}

function capture(runner: Runner, sc: Scenario, env: NodeJS.ProcessEnv): Captured {
   const dir = path.join(mkAbs(`leji-parity-`), 'repo');
   fs.mkdirSync(dir);
   sc.setup(dir);
   const argv = sc.extraArgs ? [...sc.args, ...sc.extraArgs(dir)] : sc.args;
   const extra = sc.envFor ? { ...sc.env, ...sc.envFor(dir) } : sc.env;
   const r = runner(argv, dir, extra ? { ...env, ...extra } : env, sc.stdin);
   // Absolute run-dir paths in output (e.g. `mounts locate`) are per-capture by
   // construction; normalize so byte comparison sees the same text. `observedAt`
   // is the second declared non-deterministic field (after the index's
   // `generatedAt`), normalized field-aware by the same rule.
   const norm = (s: string): string =>
      s
         .split(dir)
         .join('<ROOT>')
         .replace(/("observedAt": ")[^"]*"/g, '$1<OBSERVED_AT>"');
   const tree = sc.alsoSnapshot ? `${snapshot(dir)}\n${sc.alsoSnapshot(dir)}` : snapshot(dir);
   return { exit: r.exit, stdout: norm(r.stdout), stderr: norm(r.stderr), tree };
}

function diffProblems(ref: Captured, other: Captured, sdk: string): string[] {
   const problems: string[] = [];
   if (other.exit !== ref.exit) problems.push(`${sdk}: exit ${other.exit} != node ${ref.exit}`);
   if (other.stdout !== ref.stdout) problems.push(`${sdk}: stdout differs\n${firstDiff(ref.stdout, other.stdout)}`);
   if (other.stderr !== ref.stderr) problems.push(`${sdk}: stderr differs\n${firstDiff(ref.stderr, other.stderr)}`);
   if (other.tree !== ref.tree) problems.push(`${sdk}: file tree differs\n${firstDiff(ref.tree, other.tree)}`);
   return problems;
}

/** Today's date in UTC (`YYYY-MM-DD`), read the way the three CLIs read it. */
function utcDate(): string {
   return new Date().toISOString().slice(0, 10);
}

/** Two captures to compare, and the name a difference between them is reported under. */
interface Pair {
   ref: Captured;
   other: Captured;
   sdk: string;
}

/** One comparison of a scenario: a capture per SDK, each over its own setup, and a
 * second per SDK where the scenario names an alias. Returns the pairs it compares, in
 * the order their differences are reported. */
function compare(sc: Scenario, env: NodeJS.ProcessEnv, sdks: Record<string, Runner>): Pair[] {
   const captures: Record<string, Captured> = {
      node: capture(sdks.node, sc, env),
      go: capture(sdks.go, sc, env),
      py: capture(sdks.py, sc, env),
   };
   const pairs: Pair[] = [
      { ref: captures.node, other: captures.go, sdk: 'go' },
      { ref: captures.node, other: captures.py, sdk: 'py' },
   ];
   if (sc.alias) {
      const aliased: Scenario = { ...sc, args: sc.alias };
      for (const sdk of Object.keys(sdks)) {
         const other = capture(sdks[sdk], aliased, env);
         pairs.push({ ref: captures[sdk], other, sdk: `${sdk} \`${sc.alias.join(' ')}\`` });
      }
   }
   return pairs;
}

/** What the snapshot holds for `rel`: a file's text without its mode, or a link's target
 * line. Undefined when it has no such entry. */
function entryIn(tree: string, rel: string): string | undefined {
   const header = `=== ${rel} ===\n`;
   const from = tree.startsWith(header) ? 0 : tree.indexOf(`\n${header}`) + 1;
   if (!tree.startsWith(header, from)) return undefined;
   const body = tree.slice(from + header.length);
   const next = body.search(/\n=== .* ===(\n|$)/);
   return (next < 0 ? body : body.slice(0, next)).replace(/^\[[x-]\]\n/, '');
}

/** The paths a snapshot's context index holds for a category, sorted. The index is the one
 * its `leji.json` declares. Undefined when it has none to read. */
function indexedPaths(tree: string, category: string): string[] | undefined {
   const manifest = entryIn(tree, 'leji.json');
   if (manifest === undefined) return undefined;
   const { rootPath, machine } = JSON.parse(manifest);
   const index = entryIn(tree, machine?.indexPath ?? `${rootPath}context-index.json`);
   if (index === undefined) return undefined;
   const { entries } = JSON.parse(index) as { entries: { path: string; category: string }[] };
   return entries
      .filter((e) => e.category === category)
      .map((e) => e.path)
      .sort();
}

/** What a scenario expects of Node's own capture and does not find: the files, read from
 * the snapshot's header lines, what named entries hold, the paths the index holds, the
 * output lines, and the exit code and whole streams. */
function expectationProblems(sc: Scenario, node: Captured): string[] {
   const problems: string[] = [];
   if (sc.expectTree) {
      const want = [...sc.expectTree].sort().join('\n');
      const got = [...node.tree.matchAll(/^=== (.*) ===$/gm)].map((m) => m[1]).sort();
      if (got.join('\n') !== want) {
         const missing = sc.expectTree.filter((rel) => !got.includes(rel));
         const extra = got.filter((rel) => !sc.expectTree!.includes(rel));
         problems.push(
            `node: the files are not the expected ones (missing: ${missing.join(', ')}; extra: ${extra.join(', ')})`,
         );
      }
   }
   for (const [rel, want] of Object.entries(sc.expectEntries ?? {})) {
      const got = entryIn(node.tree, rel);
      if (got !== want) problems.push(`node: ${rel} holds ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
   }
   const lines = node.stdout.split('\n');
   for (const line of sc.expectOut ?? []) {
      if (!lines.includes(line)) problems.push(`node: no output line is ${JSON.stringify(line)}`);
   }
   for (const [category, paths] of Object.entries(sc.expectIndexed ?? {})) {
      const got = JSON.stringify(indexedPaths(node.tree, category));
      const want = JSON.stringify([...paths].sort());
      if (got !== want) problems.push(`node: the index holds ${got} for ${category}, not ${want}`);
   }
   for (const [part, want] of Object.entries(sc.expectRun ?? {})) {
      const got = node[part as keyof RunResult];
      if (got !== want) problems.push(`node: ${part} is ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
   }
   return problems;
}

/** Every difference found between the captures of each pair. */
function differences(pairs: Pair[]): string[] {
   return pairs.flatMap((p) => diffProblems(p.ref, p.other, p.sdk));
}

/** A capture read without the given dates: each of them, and the value of every content
 * hash an index holds, as a placeholder. A document that carries the date hashes
 * differently on each date; the document itself is read under the same rule. */
function datesMasked(c: Captured, dates: string[]): Captured {
   const mask = (s: string): string =>
      dates
         .reduce((text, date) => text.split(date).join('<UTC_DATE>'), s)
         .replace(/("contentHash":\s*")sha256:[0-9a-f]{16}"/g, '$1<CONTENT_HASH>"');
   return { exit: c.exit, stdout: mask(c.stdout), stderr: mask(c.stderr), tree: mask(c.tree) };
}

interface Compared {
   problems: string[];
   /** Set when the scenario was captured again: the dates its first comparison began and
    * ended on, how many differences that comparison found, and how many of them the
    * change of date explains. */
   again?: { from: string; to: string; found: number; explained: number };
}

/** A scenario's result, judged on captures taken on one UTC date. The CLIs read today's
 * date (the dates of a scaffold, an index entry's `lastModified` outside git, whether a
 * review horizon has passed) and take no fixed one, so captures on two sides of 00:00 UTC
 * differ where the CLIs agree. The date is read before the first capture and after the
 * last. When the two differ, the first comparison is read again with both dates, and
 * every index content hash, as placeholders: a difference that remains is a divergence
 * and fails. The scenario is then compared once more on fresh captures, which decide
 * when the date explained every difference; a date that changes during that comparison
 * as well fails. */
function compareOnOneDate(
   sc: Scenario,
   env: NodeJS.ProcessEnv,
   sdks: Record<string, Runner>,
   today: () => string,
): Compared {
   const began = today();
   const first = compare(sc, env, sdks);
   const ended = today();
   if (ended === began) return { problems: [...expectationProblems(sc, first[0].ref), ...differences(first)] };
   const found = differences(first).length;
   const masked = first.map((p) => ({
      ...p,
      ref: datesMasked(p.ref, [began, ended]),
      other: datesMasked(p.other, [began, ended]),
   }));
   const kept = differences(masked);
   const again = { from: began, to: ended, found, explained: found - kept.length };
   const problems = kept.map((p) => `first comparison, dates masked: ${p}`);
   const second = compare(sc, env, sdks);
   const last = today();
   if (last === ended) {
      problems.push(...expectationProblems(sc, second[0].ref), ...differences(second));
   } else {
      problems.push(
         `the UTC date changed during both comparisons (${began} to ${ended}, then to ${last}); no comparison was taken on one date`,
      );
   }
   return { problems, again };
}

/** Prove the comparator can fail: two deliberately different captures must be
 * reported as divergent. Guards against a refactor that makes compare a no-op. */
function selfTest(): void {
   const a: Captured = { exit: 0, stdout: 'x', stderr: '', tree: '=== f ===\n[-]\nA' };
   const b: Captured = { exit: 0, stdout: 'y', stderr: '', tree: '=== f ===\n[-]\nB' };
   if (diffProblems(a, b, 'self').length === 0) {
      throw new Error('parity self-test failed: the comparator did not detect a known divergence');
   }
   // A raw byte that is not UTF-8 and the U+FFFD a decoder would put in its place are
   // two outputs, and two names.
   const rawByte = { ...a, stdout: textOrBytes(Buffer.from([0x61, 0x9b, 0x0a])) };
   const replaced = { ...a, stdout: textOrBytes(Buffer.from('a\u{FFFD}\n')) };
   if (diffProblems(rawByte, replaced, 'self').length === 0) {
      throw new Error('parity self-test failed: a raw byte compared equal to U+FFFD');
   }
   if (shownBytes(Buffer.from([0x61, 0x9b])) === shownBytes(Buffer.from('a\u{FFFD}'))) {
      throw new Error('parity self-test failed: a name that is not UTF-8 read as the name holding U+FFFD');
   }
   if (textOrBytes(Buffer.from('a\u{FFFD}\n')) !== 'a\u{FFFD}\n') {
      throw new Error('parity self-test failed: output that is valid UTF-8 was not compared as text');
   }
   // A scenario's expectations: the exact files, and each line whole.
   const expecting = (expectTree: string[], expectOut: string[]): number =>
      expectationProblems({ name: 'self-test', setup: () => {}, args: [], expectTree, expectOut }, a).length;
   if (expecting(['f'], ['x']) !== 0 || expecting(['g'], []) !== 1 || expecting([], ['']) !== 2) {
      throw new Error('parity self-test failed: a scenario expectation was not held against the Node capture');
   }
   // What named entries hold: each file whole, first, between others and last, and a link.
   const holding: Captured = { ...a, tree: '=== a ===\n[-]\nA\n\n=== b ===\nsymlink -> a\n=== c ===\n[x]\nC' };
   const wrongEntries = (expectEntries: Record<string, string>): number =>
      expectationProblems({ name: 'self-test', setup: () => {}, args: [], expectEntries }, holding).length;
   if (
      wrongEntries({ a: 'A\n', b: 'symlink -> a', c: 'C' }) !== 0 ||
      wrongEntries({ a: 'A', b: 'symlink -> c', c: 'C\n', d: '' }) !== 4
   ) {
      throw new Error('parity self-test failed: an expected entry was not held against the Node capture');
   }
   // What the index holds, where it stands by default and where leji.json declares it, and
   // the exit code and streams whole.
   const indexed = (machine: string, at: string): Captured => ({
      ...a,
      tree: `=== ${at} ===\n[-]\n{"entries":[{"path":"docs/b.md","category":"domain"},{"path":"docs/a.md","category":"domain"}]}\n=== leji.json ===\n[-]\n{"rootPath":"docs/"${machine}}`,
   });
   const wrong = (expected: Pick<Scenario, 'expectIndexed' | 'expectRun'>, c: Captured): number =>
      expectationProblems({ name: 'self-test', setup: () => {}, args: [], ...expected }, c).length;
   for (const c of [
      indexed('', 'docs/context-index.json'),
      indexed(',"machine":{"indexPath":"docs/other-index.json"}', 'docs/other-index.json'),
   ]) {
      if (
         wrong({ expectIndexed: { domain: ['docs/a.md', 'docs/b.md'], system: [] } }, c) !== 0 ||
         wrong({ expectIndexed: { domain: ['docs/a.md'], system: ['docs/b.md'] } }, c) !== 2
      ) {
         throw new Error('parity self-test failed: the expected index paths were not held against the Node capture');
      }
   }
   if (
      wrong({ expectIndexed: { domain: [] } }, a) !== 1 ||
      wrong({ expectRun: { exit: 0, stdout: 'x', stderr: '' } }, a) !== 0 ||
      wrong({ expectRun: { exit: 2, stdout: '', stderr: 'x' } }, a) !== 3
   ) {
      throw new Error('parity self-test failed: an expected exit or stream was not held against the Node capture');
   }
   // The one-date rule, on captures that carry a date as the CLIs' do: the setup writes
   // a record holding it and an index holding that record's content hash, and each
   // stand-in prints it. `turns` names the stand-in calls, counted from 1 across the
   // three, after which the date moves on a day. The Go stand-in prints other text on
   // every call, on its first call only, or on its second call only (its capture in the
   // second comparison).
   const rig = (turns: number[], diverges?: 'always' | 'first' | 'second') => {
      let day = 1;
      let calls = 0;
      const today = (): string => `2001-01-0${day}`;
      const standIn =
         (sdk: string): Runner =>
         () => {
            const call = ++calls;
            const off =
               sdk === 'go' &&
               (diverges === 'always' || (diverges === 'first' && call === 2) || (diverges === 'second' && call === 5));
            const result = { exit: 0, stdout: off ? 'not the date' : today(), stderr: '' };
            if (turns.includes(call)) day++;
            return result;
         };
      const sc: Scenario = {
         name: 'self-test',
         setup: (dir) => {
            const record = `date: ${today()}\n`;
            const hash = crypto.createHash('sha256').update(record).digest('hex').slice(0, 16);
            fs.writeFileSync(path.join(dir, 'record.md'), record);
            fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ contentHash: `sha256:${hash}` }, null, 2));
         },
         args: [],
      };
      return { sc, sdks: { node: standIn('node'), go: standIn('go'), py: standIn('py') }, today };
   };
   const ruled = (turns: number[], diverges?: 'always' | 'first' | 'second'): Compared => {
      const r = rig(turns, diverges);
      return compareOnOneDate(r.sc, neutralEnv, r.sdks, r.today);
   };
   const straddling = rig([1]);
   if (differences(compare(straddling.sc, neutralEnv, straddling.sdks)).length === 0) {
      throw new Error('parity self-test failed: captures on two dates compared equal');
   }
   const steady = ruled([]);
   if (steady.problems.length > 0 || steady.again) {
      throw new Error('parity self-test failed: captures on one date were not accepted as they stood');
   }
   const explained = ruled([1]);
   const counted = explained.again;
   if (
      explained.problems.length > 0 ||
      !counted ||
      counted.from !== '2001-01-01' ||
      counted.to !== '2001-01-02' ||
      counted.found !== 4 ||
      counted.explained !== 4
   ) {
      throw new Error(
         'parity self-test failed: differences the date explains were not set aside for a comparison on one date',
      );
   }
   if (ruled([], 'always').problems.length === 0) {
      throw new Error('parity self-test failed: a divergence on one date passed');
   }
   const diverged = ruled([1], 'always');
   if (diverged.problems.length === 0 || !diverged.again) {
      throw new Error('parity self-test failed: a divergence passed after a date change');
   }
   const once = ruled([1], 'first');
   if (
      once.problems.length !== 1 ||
      !once.problems[0].startsWith('first comparison, dates masked: go: stdout differs') ||
      once.again?.found !== 4 ||
      once.again?.explained !== 3
   ) {
      throw new Error('parity self-test failed: a divergence in the first comparison alone passed');
   }
   const recaptured = ruled([1], 'second');
   if (
      recaptured.problems.length !== 1 ||
      !recaptured.problems[0].startsWith('go: stdout differs') ||
      recaptured.again?.found !== 4 ||
      recaptured.again?.explained !== 4
   ) {
      throw new Error('parity self-test failed: a divergence in the re-capture alone passed');
   }
   const twice = ruled([1, 4]);
   if (
      twice.problems.length !== 1 ||
      twice.problems[0] !==
         'the UTC date changed during both comparisons (2001-01-01 to 2001-01-02, then to 2001-01-03); no comparison was taken on one date'
   ) {
      throw new Error('parity self-test failed: a date that changed during both comparisons did not fail');
   }
}

function main(): number {
   // `--list` names the registered scenarios and runs none: the battery builds three
   // CLIs, and checking that a case is registered should not cost that.
   if (process.argv.includes('--list')) {
      for (const sc of SCENARIOS) console.log(sc.name);
      console.log(`\n${SCENARIOS.length} scenarios registered.`);
      return 0;
   }
   // `--self-test` proves the comparator can fail, and builds and runs nothing else.
   if (process.argv.includes('--self-test')) {
      selfTest();
      console.log('parity self-test passed.');
      return 0;
   }
   selfTest();
   build();
   let failures = 0;
   let again = 0;
   let skipped = 0;
   for (const sc of SCENARIOS) {
      const cannot = sc.requires?.(mkAbs('leji-parity-requires-')) ?? null;
      if (cannot !== null) {
         skipped++;
         console.log(`SKIP  ${sc.name}: ${cannot}`);
         continue;
      }
      const env = sc.mode === 'real' ? realEnv : neutralEnv;
      const result = compareOnOneDate(sc, env, runners, utcDate);
      if (result.again) {
         const { from, to, found, explained } = result.again;
         again++;
         console.log(
            `AGAIN ${sc.name} (the UTC date changed from ${from} to ${to} during its captures; ` +
               `${found} difference${found === 1 ? '' : 's'} in the first comparison, ${explained} explained by the date)`,
         );
      }
      const problems = result.problems;
      if (problems.length === 0) {
         console.log(`PASS  ${sc.name}`);
      } else {
         failures++;
         console.log(`FAIL  ${sc.name}`);
         for (const p of problems) console.log('   ' + p.replace(/\n/g, '\n   '));
      }
   }
   if (again > 0)
      console.log(`\n${again} scenario${again === 1 ? '' : 's'} captured again after the UTC date changed.`);
   const passed = SCENARIOS.length - failures - skipped;
   const skips = skipped === 0 ? '' : `; ${skipped} skipped`;
   console.log(`\n${passed}/${SCENARIOS.length} scenarios in parity across node/go/python${skips}.`);
   // Linux accepts every name these scenarios create, so a skip there is a run that did
   // not test what it names.
   if (skipped > 0 && process.platform === 'linux') {
      console.log(`${skipped} scenario${skipped === 1 ? '' : 's'} skipped on Linux, where each must run.`);
      return 1;
   }
   return failures === 0 ? 0 : 1;
}

// The exit code is set and the process ends on its own, so output still queued for a
// pipe is written first; process.exit() can end the process before it is.
process.exitCode = main();
