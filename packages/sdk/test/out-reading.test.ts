import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// How `leji export --out` is read on Windows, pinned on every platform through Node's own
// Windows path rules: the export joins a typed `--out` under the root with `path.resolve`,
// which on Windows is `path.win32.resolve`. The Go and Python CLIs are held to this
// reading, and their tables carry the same operands.

const exportSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'commands', 'export.ts');

const REPO = String.raw`C:\repo`;
const SHARE = String.raw`\\server\share\repo`;

/** Root, operand, and the path the export forms from them: the operand set, then the
 * neighbours whose reading follows from the same rules. */
const READINGS: [string, string, string][] = [
   [REPO, String.raw`\x`, String.raw`C:\x`],
   [REPO, '/x', String.raw`C:\x`],
   [REPO, String.raw`\repo\hop\..\site`, String.raw`C:\repo\site`],
   [REPO, 'C:x', String.raw`C:\repo\x`],
   [REPO, 'c:x', String.raw`c:\repo\x`],
   [REPO, String.raw`\\server\share\x`, String.raw`\\server\share\x`],
   [REPO, String.raw`C:\repo\x`, String.raw`C:\repo\x`],
   [REPO, 'C:/repo/x', String.raw`C:\repo\x`],
   [REPO, String.raw`\\?\C:\repo\x`, String.raw`\\?\C:\repo\x`],
   [REPO, 'C:', REPO],
   [REPO, 'C:.', REPO],
   [REPO, String.raw`C:..\x`, String.raw`C:\x`],
   [REPO, '\\', 'C:\\'],
   [REPO, String.raw`\repo`, REPO],
   [SHARE, String.raw`\x`, String.raw`\\server\share\x`],
   [SHARE, String.raw`\repo\site`, String.raw`\\server\share\repo\site`],
];

test('out reading: each operand gives the path the Windows rules give', () => {
   for (const [root, op, expected] of READINGS) {
      assert.equal(path.win32.resolve(root, op), expected, `${op} under ${root}`);
   }
});

test('out reading: a drive-relative operand on another drive leaves the root', () => {
   // Read against that drive's own working directory, which the process holds, so only
   // its drive and its last name are fixed; either way it is not under the root.
   for (const [root, op, drive] of [
      [REPO, 'D:x', 'D:'],
      [SHARE, 'C:x', 'C:'],
   ]) {
      const read = path.win32.resolve(root, op);
      assert.ok(read.startsWith(`${drive}\\`), `${op} under ${root} is on ${drive}: ${read}`);
      assert.ok(read.endsWith('\\x'), `${op} under ${root} names x: ${read}`);
      assert.ok(!read.toLowerCase().startsWith(`${root.toLowerCase()}\\`), `${op} is not under ${root}: ${read}`);
   }
});

test('out reading: the export joins --out by path.resolve once and rebases every requested path', () => {
   const source = ts.createSourceFile(exportSrc, fs.readFileSync(exportSrc, 'utf8'), ts.ScriptTarget.Latest, true);
   const text = (node: ts.Node): string => node.getText(source).replace(/\s+/g, ' ');
   const joins: string[] = [];
   const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && text(node) === 'path.resolve(rootAbs, outRel)') joins.push(text(node));
      ts.forEachChild(node, visit);
   };
   visit(source);
   assert.equal(joins.length, 1, 'the export joins a typed --out at one site');
   const fn = source.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'buildViewer');
   assert.ok(fn !== undefined && ts.isFunctionDeclaration(fn) && fn.body !== undefined, 'buildViewer is declared');
   // Each is a statement of the function body itself, so no test on the operand stands
   // around either: the rebase reads whatever requested path the join or the default gave.
   const declared = new Map<string, string>();
   for (const statement of fn.body.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const d of statement.declarationList.declarations) {
         if (ts.isIdentifier(d.name) && d.initializer !== undefined) declared.set(d.name.text, text(d.initializer));
      }
   }
   assert.equal(declared.get('requested'), 'outRel === undefined ? distAbs : path.resolve(rootAbs, outRel)');
   assert.equal(
      declared.get('requestedOut'),
      'requested === received || requested.startsWith(received + path.sep) ' +
         '? path.join(rootAbs, requested.slice(received.length)) : requested',
   );
   assert.ok(!text(fn).includes('isAbsolute'), 'no absolute test on --out in buildViewer');
});
