import { isUtf8 } from 'node:buffer';

/**
 * How a file name read from disk is carried in a string, and what each boundary does
 * with it. A name's bytes are read as UTF-8, and every byte that is not part of a valid
 * UTF-8 sequence is carried as the single code unit U+DC00 plus the byte (0x9B is
 * U+DC9B): the form the Python runtime gives the same name. Valid UTF-8 never encodes a
 * surrogate, so the form is exact in both directions. A filesystem call and a sort see
 * the bytes; a writer of text sees U+FFFD, one for each such byte, as the Go CLI writes.
 *
 * "Unpaired" means, in every function here, a code unit from U+DC00 to U+DFFF not
 * directly preceded by one from U+D800 to U+DBFF, or one from U+D800 to U+DBFF not
 * directly followed by one from U+DC00 to U+DFFF. A low surrogate inside a valid pair
 * (U+1F49B is U+D83D U+DC9B) is part of a character and never a carried byte.
 */

/** Any unpaired surrogate: a `u` pattern reads a valid pair as one code point. */
const UNPAIRED = /\p{Surrogate}/u;

/** The length of the valid UTF-8 sequence that starts at `i`, or 0 where none does. */
function sequenceAt(b: Uint8Array, i: number): number {
   const c = b[i];
   if (c < 0x80) return 1;
   const next = (k: number, lo = 0x80, hi = 0xbf): boolean => i + k < b.length && b[i + k] >= lo && b[i + k] <= hi;
   if (c >= 0xc2 && c <= 0xdf) return next(1) ? 2 : 0;
   if (c === 0xe0) return next(1, 0xa0) && next(2) ? 3 : 0;
   if (c === 0xed) return next(1, 0x80, 0x9f) && next(2) ? 3 : 0;
   if (c >= 0xe1 && c <= 0xef) return next(1) && next(2) ? 3 : 0;
   if (c === 0xf0) return next(1, 0x90) && next(2) && next(3) ? 4 : 0;
   if (c >= 0xf1 && c <= 0xf3) return next(1) && next(2) && next(3) ? 4 : 0;
   if (c === 0xf4) return next(1, 0x80, 0x8f) && next(2) && next(3) ? 4 : 0;
   return 0;
}

/** The byte the code unit at `i` carries, or -1: an unpaired U+DC80 to U+DCFF. */
function carriedAt(text: string, i: number): number {
   const c = text.charCodeAt(i);
   if (c < 0xdc80 || c > 0xdcff) return -1;
   const before = i > 0 ? text.charCodeAt(i - 1) : 0;
   return before >= 0xd800 && before <= 0xdbff ? -1 : c - 0xdc00;
}

/** The carried string for a name's bytes. A string is returned as it is, which is what
 * a Windows listing gives. */
export function nameFromDisk(bytes: Buffer | string): string {
   if (typeof bytes === 'string') return bytes;
   if (isUtf8(bytes)) return bytes.toString('utf8');
   let out = '';
   let i = 0;
   while (i < bytes.length) {
      const n = sequenceAt(bytes, i);
      if (n === 0) {
         out += String.fromCharCode(0xdc00 + bytes[i]);
         i += 1;
      } else {
         out += bytes.toString('utf8', i, i + n);
         i += n;
      }
   }
   return out;
}

/** The bytes for ordering and for file content: each carried byte as itself, anything
 * else as the runtime encodes it (an unpaired surrogate that carries no byte as U+FFFD). */
export function diskBytes(text: string): Buffer {
   if (!UNPAIRED.test(text)) return Buffer.from(text, 'utf8');
   const parts: Buffer[] = [];
   let start = 0;
   for (let i = 0; i < text.length; i++) {
      const byte = carriedAt(text, i);
      if (byte < 0) continue;
      parts.push(Buffer.from(text.slice(start, i), 'utf8'), Buffer.of(byte));
      start = i + 1;
   }
   parts.push(Buffer.from(text.slice(start), 'utf8'));
   return Buffer.concat(parts);
}

/** The error a filesystem call raises for a path it refuses: as if nothing stood there. */
function refused(text: string): NodeJS.ErrnoException {
   return Object.assign(new Error(`ENOENT: no such file or directory, '${shownName(text)}'`), {
      code: 'ENOENT',
      errno: -2,
   });
}

/**
 * What a filesystem call is handed for `text`. A well-formed string is returned as it
 * is. A string holding carried bytes that reads back as itself is returned as its
 * bytes. Any other string, one holding an unpaired surrogate that does not read back as
 * itself, is refused with `ENOENT`: such a string comes only from text, never from a
 * listing, and no encoding of it names one file, so the judgment of a path and the act
 * on it both find nothing.
 */
export function diskPath(text: string): string | Buffer {
   if (!UNPAIRED.test(text)) return text;
   const bytes = diskBytes(text);
   if (nameFromDisk(bytes) !== text) throw refused(text);
   return bytes;
}

/** The text a writer shows for a name: each unpaired U+DC80 to U+DCFF as U+FFFD. */
export function shownName(text: string): string {
   if (!UNPAIRED.test(text)) return text;
   let out = '';
   let start = 0;
   for (let i = 0; i < text.length; i++) {
      if (carriedAt(text, i) < 0) continue;
      out += text.slice(start, i) + '\u{FFFD}';
      start = i + 1;
   }
   return out + text.slice(start);
}

/** `JSON.stringify` writes an unpaired surrogate as a lowercase `\u` escape and every
 * other character as itself, so an escape from `\udc80` to `\udcff` that follows no
 * backslash of its own is a carried byte. An escaped backslash is matched as a unit. */
const CARRIED_ESCAPE = /\\(\\|udc[89a-f][0-9a-f])/g;

/**
 * A JSON document with every string value and member name shown as `shownName` shows
 * it: one U+FFFD for each carried byte, never the six characters of its escape. A
 * member name keeps its place even where two read as one, as the Go CLI writes both.
 * What `JSON.stringify` gives no text for (`undefined`) is given back as it gives it.
 */
export function jsonText(value: unknown, indent?: number): string {
   const text: string | undefined = JSON.stringify(value, null, indent);
   if (text === undefined || !text.includes('\\udc')) return text as string;
   return text.replace(CARRIED_ESCAPE, (escape: string, unit: string) => (unit === '\\' ? escape : '\u{FFFD}'));
}
