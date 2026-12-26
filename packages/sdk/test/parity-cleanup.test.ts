import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The parity harness, `scripts/parity-test.ts`, keeps everything it creates in one
// directory of its own and removes it when the process exits. A full run builds three
// CLIs and takes minutes, so three cases drive the real script through exits that build
// nothing and run no CLI, each with a temp directory of its own that must be empty once
// the script has gone: `--list`; a run whose first build step cannot start; and a run
// whose Go build writes the binary and then fails.
//
// The update-pin mirror and the paths three scenarios name are reached only after the
// three CLIs are built and the scenarios before them have run, so no cheap run reaches
// them. What keeps them inside the run's directory is that the script names the temp
// directory in one place, the line that makes that directory, and the fourth case reads
// the script for that.
//
// The harness runs on POSIX only (a login shell, sh stubs), as its CI job does, so the
// three runs do too.

const testDir = path.dirname(fileURLToPath(import.meta.url));
const harness = path.resolve(testDir, '..', '..', '..', 'scripts', 'parity-test.ts');
const skip = process.platform === 'win32' ? 'the parity harness runs on POSIX only' : false;

const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The harness's temp directory, `tmp`, and beside it `bin`, its whole PATH: no login
 * shell or build tool is found but the stubs a case writes, so nothing but the harness
 * and those stubs can write to `tmp`. */
function scratch(): { base: string; tmp: string; bin: string; env: NodeJS.ProcessEnv } {
   const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-test-parity-')));
   temps.push(base);
   const tmp = path.join(base, 'tmp');
   const bin = path.join(base, 'bin');
   fs.mkdirSync(tmp);
   fs.mkdirSync(bin);
   return { base, tmp, bin, env: { ...process.env, TMPDIR: tmp, PATH: bin, MARKS: base } };
}

/** A build tool on the case's PATH: a shell script of builtins only, since PATH holds
 * nothing else. */
function stub(bin: string, name: string, body: string): void {
   fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** One run to its end, its output written to files, which take every byte the script
 * writes, so a case reads the whole of it. */
function runToEnd(base: string, env: NodeJS.ProcessEnv, args: string[]) {
   const out = path.join(base, 'stdout');
   const err = path.join(base, 'stderr');
   const fds = [fs.openSync(out, 'w'), fs.openSync(err, 'w')];
   const r = spawnSync(process.execPath, [harness, ...args], { env, stdio: ['ignore', fds[0], fds[1]] });
   for (const fd of fds) fs.closeSync(fd);
   return { status: r.status, stdout: fs.readFileSync(out, 'utf8'), stderr: fs.readFileSync(err, 'utf8') };
}

test('--list leaves the temp directory as it found it', { skip }, () => {
   const { base, tmp, env } = scratch();
   const r = runToEnd(base, env, ['--list']);
   assert.equal(r.status, 0, r.stderr);
   assert.match(r.stdout, /\n\d+ scenarios registered\.\n$/);
   assert.deepEqual(fs.readdirSync(tmp), []);
});

test('a run whose build cannot start fails, and leaves the temp directory as it found it', { skip }, () => {
   const { base, tmp, env } = scratch();
   const r = runToEnd(base, env, []);
   assert.equal(r.status, 1);
   assert.equal(r.stdout, 'building CLIs...\n');
   assert.match(r.stderr, /ENOENT/);
   assert.doesNotMatch(r.stderr, /parity: could not remove/);
   assert.deepEqual(fs.readdirSync(tmp), []);
});

test('a run whose Go build writes the binary and fails leaves the temp directory as it found it', { skip }, () => {
   const { base, tmp, bin, env } = scratch();
   // `npm` succeeds. `go` creates the file it is told to write with -o, records where,
   // and fails, so the binary's path is written to without building anything.
   stub(bin, 'npm', 'exit 0');
   stub(
      bin,
      'go',
      [
         'while [ $# -gt 0 ]; do',
         '   if [ "$1" = -o ]; then : > "$2"; printf %s "$2" > "$MARKS/go-out"; fi',
         '   shift',
         'done',
         'exit 1',
      ].join('\n'),
   );
   const r = runToEnd(base, env, []);
   const marked = path.join(base, 'go-out');
   assert.ok(fs.existsSync(marked), `the Go build step never wrote its binary\n${r.stderr}`);
   assert.ok(fs.readFileSync(marked, 'utf8').startsWith(tmp + path.sep), 'the binary is not in the temp directory');
   assert.equal(r.status, 1);
   assert.equal(r.stdout, 'building CLIs...\n');
   assert.match(r.stderr, /Command failed: go build/);
   assert.doesNotMatch(r.stderr, /parity: could not remove/);
   assert.deepEqual(fs.readdirSync(tmp), []);
});

test('the harness names the temp directory once, where it makes the run directory', () => {
   const source = fs.readFileSync(harness, 'utf8');
   // Case-insensitive, so `os.tmpdir()`, an imported `tmpdir` and `TMPDIR` all count.
   const lines = source.split('\n').filter((l) => /tmpdir/i.test(l));
   const named = source.match(/tmpdir/gi) ?? [];
   assert.equal(named.length, 1, `the temp directory is named outside the run directory:\n${lines.join('\n')}`);
   assert.match(lines[0], /mkdtempSync\(/);
   assert.doesNotMatch(source, /['"`]\/tmp(\/|['"`])/, 'a fixed path under /tmp');
});
