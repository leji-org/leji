#!/usr/bin/env node
import fs from './lib/diskfs.js';
import { fileURLToPath } from 'node:url';
import { run } from './index.js';
import { launchLocalCli, resolveLocalCli } from './lib/localcli.js';

/** This file, with every symlink resolved: the one path the hand-off must never
 * select, or a repository whose install points back here would run us forever. An
 * entry that cannot be resolved refuses the hand-off rather than risking that. */
function selfEntry(): string | null {
   try {
      return fs.realpathSync.native(fileURLToPath(import.meta.url));
   } catch {
      return null;
   }
}

// Before anything is parsed: inside a repository that declares the Leji CLI and has
// it installed, this invocation belongs to that pinned copy rather than to whichever
// global PATH found. Only the installed executable does this; `run()` is a library
// call and never hands work to another program.
const local = resolveLocalCli(process.argv.slice(2), process.env, process.platform, selfEntry());

// The exit code is set and the process ends on its own: Node writes to a pipe
// asynchronously on Linux and macOS, and `process.exit()` does not wait for those
// writes, so it would drop whatever the pipe has not yet taken. A hand-off that could
// not run its target returns its status here too, after its one line, so that line
// reaches a full pipe whole; it never reaches `run()`, so this CLI does not run the
// command in the pinned copy's place. A write error on either stream is the reader's
// choice (a reader that closed the pipe early), while the command runs as well as after
// it returns, and must not replace the command's work and status with Node's
// uncaught-error exit. So the listeners go on before the command runs: a line the
// reader no longer takes is dropped, and the command finishes. The one write that must
// not be dropped is a question, which checks its own write before any answer is read
// (`showQuestion` in commands/init.ts).
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
const code = local.kind === 'handoff' ? launchLocalCli(local) : await run(process.argv.slice(2));
process.exitCode = code;
