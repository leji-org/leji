// A document's or profile's review horizon (spec/governance.md, Freshness): the one
// reading route, freshness and the index writer share, and the test validate uses to
// leave a profile's horizon to the profile schema check.
import { fileSet, scanProfileSet } from './layer.js';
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

/** Whether a path in the context layer names a file of the profile set, the files the
 * profile checks read. */
export function profileFileMatcher(root: string, manifest: Manifest): (relPath: string) => boolean {
   const files = fileSet(root);
   for (const p of scanProfileSet(root, manifest)) files.add(p.relPath);
   return files.has;
}
