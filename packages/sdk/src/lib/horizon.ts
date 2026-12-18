// A document's or profile's review horizon (spec/governance.md, Freshness): the one
// reading route, freshness and the index writer share, and the test validate uses to
// leave a profile's horizon to the profile schema check.
import fs from './diskfs.js';
import * as path from 'node:path';
import { scanProfileSet } from './layer.js';
import { type Manifest } from './manifest.js';

/** The `freshness.reviewAfter` pattern of the agent-profile and context-index schemas,
 * byte for byte. */
export const REVIEW_AFTER_PATTERN = '^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$';

// No flags: `\d` is the ten ASCII digits and `$` is the end of the string, as the
// schemas read the pattern.
const REVIEW_AFTER = new RegExp(REVIEW_AFTER_PATTERN);

/**
 * Whether frontmatter declares `freshness.reviewAfter` (whatever its value, null
 * included), and the review horizon: that value when it is a string the pattern
 * accepts, otherwise null.
 */
export function readReviewAfter(frontmatter: Record<string, unknown> | null | undefined): {
   declared: boolean;
   horizon: string | null;
} {
   const fr = frontmatter?.freshness;
   if (typeof fr !== 'object' || fr === null || Array.isArray(fr) || !Object.hasOwn(fr, 'reviewAfter')) {
      return { declared: false, horizon: null };
   }
   const value = (fr as Record<string, unknown>).reviewAfter;
   return { declared: true, horizon: typeof value === 'string' && REVIEW_AFTER.test(value) ? value : null };
}

/** `normalizeEntryPath`'s fold: `./` segments and doubled or trailing slashes removed. */
function fold(p: string): string {
   return path.posix.normalize(p).replace(/\/+$/, '');
}

/** The file's device and file number, following links, or null when it cannot be read.
 * Read as bigints, because a file number above 2^53 loses its low bits as a number. */
function identity(root: string, relPath: string): string | null {
   try {
      const s = fs.statSync(path.join(root, relPath), { bigint: true, throwIfNoEntry: false });
      return s === undefined ? null : `${s.dev}:${s.ino}`;
   } catch {
      return null;
   }
}

/**
 * Whether a path in the context layer names a file of the profile set, the files the profile checks
 * read: equal to a member's path after the fold, or one file with it by identity. One
 * file can reach the category scan under a spelling the fold does not reach (another
 * letter case or Unicode normalization, a link), and the file system that opened both
 * paths is what says they are one file.
 */
export function profileFileMatcher(root: string, manifest: Manifest): (relPath: string) => boolean {
   const paths = new Set<string>();
   const identities = new Set<string>();
   for (const p of scanProfileSet(root, manifest)) {
      paths.add(fold(p.relPath));
      const id = identity(root, p.relPath);
      if (id !== null) identities.add(id);
   }
   return (relPath) => {
      if (paths.has(fold(relPath))) return true;
      const id = identity(root, relPath);
      return id !== null && identities.has(id);
   };
}
