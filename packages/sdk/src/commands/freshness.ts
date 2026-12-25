import { type Finding, finding, sortFindings } from '../lib/findings.js';
import { readReviewAfter } from '../lib/horizon.js';
import { fileSet, scanCategories, scanProfileSet } from '../lib/layer.js';
import { type Manifest } from '../lib/manifest.js';
import { byteCompare } from '../lib/text.js';

export interface FreshnessItem {
   path: string;
   reviewAfter: string;
}

/** Freshness scan results: expired and upcoming review horizons. */
export interface FreshnessReport {
   /** reviewAfter date in the past. */
   expired: FreshnessItem[];
   /** reviewAfter within the next 30 days. */
   upcoming: FreshnessItem[];
   /** Total documents carrying a freshness horizon. */
   declared: number;
   findings: Finding[];
}

/** Report-only by default (warnings); --strict raises expired horizons to errors.
 * Scans documents directly so it works at any conformance level. */
export function freshnessReport(root: string, manifest: Manifest, strict = false): FreshnessReport {
   const today = new Date().toISOString().slice(0, 10);
   const horizon = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);

   const items: FreshnessItem[] = [];
   // Two paths can reach one file: each file is one item, under the first path.
   const files = fileSet(root);
   const add = (relPath: string, reviewAfter: string): void => {
      if (files.has(relPath)) return;
      items.push({ path: relPath, reviewAfter });
      files.add(relPath);
   };
   for (const doc of scanCategories(root, manifest).docs) {
      // Freshness is an intent mechanism: records are dated evidence and carry
      // no review horizon (a horizon on a record is a validation error).
      if (doc.kind === 'record') continue;
      const reviewAfter = readReviewAfter(doc.frontmatter).horizon;
      if (reviewAfter) add(doc.relPath, reviewAfter);
   }
   for (const profile of scanProfileSet(root, manifest)) {
      const reviewAfter = readReviewAfter(profile.frontmatter).horizon;
      if (reviewAfter) add(profile.relPath, reviewAfter);
   }
   // Date first, then the path in byte order: the tiebreak the Python tuple key and
   // the Go comparator already give. Dates are ASCII so `<` answers for them; a path
   // is not, and UTF-16 code units disagree with bytes above the BMP.
   items.sort((a, b) =>
      a.reviewAfter !== b.reviewAfter ? (a.reviewAfter < b.reviewAfter ? -1 : 1) : byteCompare(a.path, b.path),
   );

   const expired = items.filter((i) => i.reviewAfter < today);
   const upcoming = items.filter((i) => i.reviewAfter >= today && i.reviewAfter <= horizon);
   const findings = expired.map((i) =>
      finding('freshness-expired', strict ? 'error' : 'warning', `review horizon ${i.reviewAfter} has passed`, i.path),
   );
   return { expired, upcoming, declared: items.length, findings: sortFindings(findings) };
}
