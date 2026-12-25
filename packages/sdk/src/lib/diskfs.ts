import nodeFs from 'node:fs';
import type * as NodeFs from 'node:fs';
import { diskBytes, diskPath, nameFromDisk } from './diskname.js';
import { isScalarString } from './text.js';

/**
 * The SDK's one import of `node:fs`: every module reads and writes the filesystem
 * through this object, which carries a name read from disk as `lib/diskname.ts` says.
 *
 * Each synchronous function is the runtime's own, looked up on `node:fs` when it is
 * called, so a replacement of a `node:fs` function is observed. Every string argument
 * except file content is a path, a flag, a type or an encoding name, and goes through
 * `diskPath`: the last three are ASCII, and a well-formed string is passed as it is,
 * so a call on a name that is valid UTF-8 is the call `node:fs` would get. A path the
 * rule refuses is answered as an absent entry, and nothing is called. A string handed
 * to a write as its content is written as `diskBytes` gives it. The functions that
 * hand back names (a listing, a directory handle, a link's target, a resolved path)
 * ask for bytes and return carried names, unless the caller asked for bytes itself.
 * The callback and promise forms, the classes and the constants are the runtime's own.
 *
 * On Windows, where a name is a string the platform holds, this is `node:fs` unchanged.
 */

/** The functions whose result is one or more names. */
const NAMES_BACK: ReadonlySet<string> = new Set(['readdirSync', 'opendirSync', 'readlinkSync', 'realpathSync']);

/** A function whose second argument is file content rather than a path. */
const WRITES_CONTENT = /^(write|append)/;

type Fn = (...args: unknown[]) => unknown;

/** The encoding a call names in its options, a string or an object's `encoding`. */
function encodingOf(options: unknown): unknown {
   if (typeof options === 'string') return options;
   if (options !== null && typeof options === 'object') return (options as { encoding?: unknown }).encoding;
   return undefined;
}

function isUtf8Encoding(encoding: unknown): boolean {
   return encoding === undefined || encoding === null || encoding === 'utf8' || encoding === 'utf-8';
}

/** File content: a string that is not well-formed is written as its carried bytes when
 * the call writes it as UTF-8. The content's encoding is the first string, or options
 * object, after it. */
function content(args: unknown[], at: number): void {
   const text = args[at];
   if (typeof text !== 'string' || isScalarString(text)) return;
   const rest = args.slice(at + 1).find((a) => typeof a === 'string' || (a !== null && typeof a === 'object'));
   if (isUtf8Encoding(encodingOf(rest))) args[at] = diskBytes(text);
}

/** What a call gives for an absent entry, for a path the rule refuses: `existsSync`
 * false, a stat asked not to throw nothing, a forced removal nothing, any other the
 * error. */
function absent(name: string, args: unknown[], error: unknown): unknown {
   if (name === 'existsSync') return false;
   const options = args.find((a): a is Record<string, unknown> => a !== null && typeof a === 'object');
   if (options?.throwIfNoEntry === false) return undefined;
   if (name.startsWith('rm') && options?.force === true) return undefined;
   throw error;
}

/** A listed entry, its name (and the directory it was listed in) as carried strings. */
function entry<T>(dirent: T): T {
   const fields = dirent as unknown as Record<string, unknown>;
   for (const key of ['name', 'parentPath', 'path']) {
      const own = Object.getOwnPropertyDescriptor(fields, key);
      if (own !== undefined && 'value' in own && Buffer.isBuffer(own.value)) fields[key] = nameFromDisk(own.value);
   }
   return dirent;
}

/** A directory handle whose path is the carried string and whose reads give carried names. */
function handle(dir: NodeFs.Dir): NodeFs.Dir {
   const readSync = dir.readSync.bind(dir);
   const read = dir.read.bind(dir) as () => Promise<NodeFs.Dirent | null>;
   const readNamed = async (): Promise<NodeFs.Dirent | null> => {
      const found = await read();
      return found === null ? null : entry(found);
   };
   async function* entries(): AsyncGenerator<NodeFs.Dirent> {
      try {
         for (let found = await readNamed(); found !== null; found = await readNamed()) yield found;
      } finally {
         await dir.close();
      }
   }
   const opened: unknown = dir.path;
   if (Buffer.isBuffer(opened)) Object.defineProperty(dir, 'path', { value: nameFromDisk(opened) });
   Object.assign(dir, {
      readSync: (): NodeFs.Dirent | null => {
         const found = readSync();
         return found === null ? null : entry(found);
      },
      read: (callback?: (err: Error | null, found: NodeFs.Dirent | null) => void): Promise<unknown> | void => {
         if (callback === undefined) return readNamed();
         readNamed().then(
            (found) => callback(null, found),
            (err: Error) => callback(err, null),
         );
      },
      [Symbol.asyncIterator]: entries,
   });
   return dir;
}

/** A result handed back as bytes, as carried strings. */
function named(value: unknown): unknown {
   if (Buffer.isBuffer(value)) return nameFromDisk(value);
   if (Array.isArray(value)) return value.map((v) => (v instanceof nodeFs.Dirent ? entry(v) : named(v)));
   if (value instanceof nodeFs.Dir) return handle(value);
   return value;
}

/** The runtime's function `lookup` finds at call time, under the rule above. */
function wrap(name: string, lookup: () => Fn): Fn {
   const contentAt = WRITES_CONTENT.test(name) ? 1 : -1;
   const namesBack = NAMES_BACK.has(name);
   return function (this: unknown, ...args: unknown[]): unknown {
      for (let i = 0; i < args.length; i++) {
         if (i === contentAt) content(args, i);
         else if (typeof args[i] === 'string') {
            try {
               args[i] = diskPath(args[i] as string);
            } catch (e) {
               return absent(name, args, e);
            }
         }
      }
      const fn = lookup();
      if (!namesBack || !isUtf8Encoding(encodingOf(args[1]))) return Reflect.apply(fn, this, args);
      const options = args[1];
      args[1] =
         options !== null && typeof options === 'object' ? { ...options, encoding: 'buffer' } : { encoding: 'buffer' };
      return named(Reflect.apply(fn, this, args));
   };
}

function build(): typeof NodeFs {
   const runtime = nodeFs as unknown as Record<string, unknown>;
   const out: Record<string, unknown> = {};
   for (const key of Object.keys(runtime)) {
      if (key.endsWith('Sync') && typeof runtime[key] === 'function') {
         out[key] = wrap(key, () => runtime[key] as Fn);
      } else {
         Object.defineProperty(out, key, { enumerable: true, get: () => runtime[key] });
      }
   }
   const real = out.realpathSync as Fn & { native?: Fn };
   real.native = wrap('realpathSync', () => (runtime.realpathSync as { native: Fn }).native);
   return out as unknown as typeof NodeFs;
}

const fs: typeof NodeFs = process.platform === 'win32' ? nodeFs : build();

// The types a module names through its `fs` import.
declare namespace fs {
   type Stats = NodeFs.Stats;
   type BigIntStats = NodeFs.BigIntStats;
   type Dirent<Name extends string | Buffer = string> = NodeFs.Dirent<Name>;
   type Dir = NodeFs.Dir;
}

export default fs;
