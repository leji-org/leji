import * as crypto from 'node:crypto';
import fs from '../lib/diskfs.js';
import * as path from 'node:path';
import { type Finding, finding } from '../lib/findings.js';
import {
   guardRoot,
   type StoredPlace,
   isFile,
   privatePaths,
   resolvedWithinRoot,
   storedPlaces,
   verifiedTargetRead,
   writeFileGuarded,
} from '../lib/fsx.js';
import { gitLastModified, gitToplevel } from '../lib/git.js';
import { readReviewAfter } from '../lib/horizon.js';
import { duplicateIdFindings, scanCategories } from '../lib/layer.js';
import { type Manifest, effectiveIndexPath } from '../lib/manifest.js';
import { SDK_VERSION, SUPPORTED_LINES, schemaErrors } from '../lib/schemas.js';
import { byteCompare } from '../lib/text.js';
import { jsonText, shownName } from '../lib/diskname.js';

/** One artifact's entry in the generated context index. */
export interface IndexEntry {
   id: string;
   path: string;
   title: string;
   category: string;
   /** The document's kind. Always emitted; consumers treat an absent
    * value (older indexes) as `intent`. */
   kind: 'intent' | 'record';
   /** A record's date, sourced only from valid frontmatter `date`. */
   date?: string;
   summary?: string;
   tags?: string[];
   owners?: string[];
   lastModified?: string;
   contentHash?: string;
   freshness?: { reviewAfter: string };
   links?: string[];
}

/** One federated sibling's routing record in the generated index, derived from
 * the manifest's federation.mounts. Routing metadata only, never sibling content. */
export interface IndexMount {
   name: string;
   source: string;
   pin: string;
   trackingRef?: string;
   owner: { name: string; contact?: string };
   role?: string;
   categories?: string[];
   topics?: string[];
   requiredWhen?: string[];
}

/** The generated machine index: every indexed artifact in the layer. */
export interface ContextIndex {
   $schema?: string;
   schemaVersion: string;
   generatedAt: string;
   generator?: { name?: string; version?: string };
   rootPath: string;
   entries: IndexEntry[];
   mounts?: IndexMount[];
}

export interface IndexResult {
   index: ContextIndex | null;
   findings: Finding[];
   /** Set by check(): true when the stored index no longer matches the tree. */
   stale?: boolean;
}

const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function slugify(stem: string): string {
   return stem
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
}

/** The document's first heading: a line that is `#`, then whitespace, then text, read
 * to the end of that line and trimmed. Whitespace here is JavaScript's `\s` without
 * its line terminators, so the match never crosses a line break, and the text must
 * start on a non-whitespace character, so a `#` line with nothing after it is not a
 * heading and the next qualifying line decides. What this returns is never empty. */
export function firstHeading(body: string): string | null {
   const m = /^#[^\S\n\r\u2028\u2029]+(\S.*)$/m.exec(body);
   return m ? m[1].trim() : null;
}

/** A document's bytes as its content hash takes them: each CRLF read as LF. A checkout
 * that converts line endings hands back with CRLF a document committed with LF, and it
 * is the same document, so it has to hash the same on every checkout. Only the pair is
 * read this way: a carriage return with no line feed directly after it stays, and so
 * does every other byte. The bytes are never decoded, so a file that is not valid
 * UTF-8 is read by the same rule; latin1 maps each byte to one character and back. */
function crlfAsLf(buf: Buffer): Buffer {
   return Buffer.from(buf.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
}

function sha16(buf: Buffer): string {
   return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

/** The content hash the index stores, and the hash of the bytes exactly as read. The
 * second is only matched, by the carry across a move: it is the hash earlier releases
 * stored for a document that had CRLF. The two are one value when the document has no
 * CRLF. */
function contentHash(root: string, relPath: string): { hash: string; raw: string } {
   const buf = fs.readFileSync(path.join(root, relPath));
   const lf = crlfAsLf(buf);
   const hash = sha16(lf);
   return { hash, raw: lf.length === buf.length ? hash : sha16(buf) };
}

function str(v: unknown): string | undefined {
   return typeof v === 'string' && v !== '' ? v : undefined;
}

function strArray(v: unknown): string[] | undefined {
   if (!Array.isArray(v)) return undefined;
   const out = v.filter((x): x is string => typeof x === 'string');
   return out.length > 0 ? out : undefined;
}

/** The stored index, or null when there is none this run can act on. Read through
 * the verified read, not by pathname: generation carries ids out of these bytes into
 * the index it writes back to this same path, so the file that was judged must be the
 * file that is read. Absent, unparsable, or a standing entry that cannot be verified
 * all mean "no stored index": nothing is carried, and the write chokepoint judges the
 * destination again on its own. */
export function loadStoredIndex(root: string, manifest: Manifest): ContextIndex | null {
   return storedIndexAt(root, effectiveIndexPath(manifest));
}

function storedIndexAt(root: string, rel: string): ContextIndex | null {
   const rootReal = guardRoot(root);
   const read = verifiedTargetRead(rootReal, path.join(rootReal, rel), null);
   return read.status === 'regular' ? parseStoredIndex(read.bytes) : null;
}

function parseStoredIndex(bytes: Buffer): ContextIndex | null {
   let data: unknown;
   try {
      data = JSON.parse(bytes.toString('utf8'));
   } catch {
      return null;
   }
   if (!data || typeof data !== 'object') return null;
   return data as ContextIndex;
}

/** Whether a stored index has an entry whose path leads into leji's private folder and is
 * not one the layer indexes today, which no layer does when `load` gives no manifest: null
 * when it has none. `unknown` when it has one whose path could not be looked up, so what
 * stands there has to be opened first, whatever its other entries are.
 * `entries` that is not a list holds no entry, and an element that is not an object is
 * passed over: the index is asked for its paths here, and is not judged otherwise. */
function listsPrivate(
   root: string,
   stored: { entries?: unknown } | null,
   load: () => Manifest | null,
): StoredPlace | null {
   if (!Array.isArray(stored?.entries)) return null;
   const placed = storedPlaces(root);
   const listed = new Map<string, StoredPlace>();
   for (const entry of stored.entries) {
      const place = typeof entry?.path === 'string' ? placed(entry.path) : null;
      if (place !== null) listed.set(entry.path, place);
   }
   if (listed.size === 0) return null;
   const manifest = load();
   const indexed = new Set(
      manifest === null ? [] : scanCategories(root, manifest).docs.map((d) => shownName(d.relPath)),
   );
   const left = [...listed].filter(([p]) => !indexed.has(p)).map(([, place]) => place);
   return left.includes('unknown') ? 'unknown' : (left[0] ?? null);
}

/** The question of {@link listsPrivate}, of the index `leji export` would carry: the
 * declared one, or the file at `rel`, which the caller found to be that one. */
export function storedIndexListsPrivate(
   root: string,
   manifest: Manifest,
   rel: string = effectiveIndexPath(manifest),
): StoredPlace | null {
   return listsPrivate(root, storedIndexAt(root, rel), () => manifest);
}

/** The question of {@link listsPrivate}, of the bytes the local server is about to send. */
export function indexBytesListPrivate(root: string, bytes: Buffer, load: () => Manifest | null): boolean {
   return listsPrivate(root, parseStoredIndex(bytes), load) !== null;
}

/**
 * Generate the context index from the tree. Id stability priority: frontmatter
 * `id`, stored id for the same path, stored id of the one entry whose path is gone
 * that this document's content matches, when no other document's content matches
 * that entry alone (a pure move), then a filename slug, de-collided with the parent
 * directory and then a number against the ids already given and every id not taken
 * from a file name.
 */
export function generateIndex(root: string, manifest: Manifest): IndexResult {
   const findings: Finding[] = [];
   const scan = scanCategories(root, manifest);
   findings.push(...scan.findings);
   const docs = scan.docs;
   const stored = loadStoredIndex(root, manifest);
   const currentPaths = new Set(docs.map((d) => d.relPath));
   const storedByPath = new Map<string, IndexEntry>();
   // A document at a new path may take the id of a stored entry whose path is gone, when
   // it holds that entry's content: a pure move. An entry whose path is still in the
   // context layer keeps its id there, so it is never a candidate, and a copy gets an id
   // of its own. An entry whose path is private is passed over, since an earlier release may
   // have read it there: no document in the scan is at its path, it is no candidate for one
   // that holds its content, and no finding names it.
   const vanished: IndexEntry[] = [];
   const vanishedByHash = new Map<string, IndexEntry[]>();
   const isPrivate = privatePaths(root, true);
   for (const entry of stored?.entries ?? []) {
      storedByPath.set(entry.path, entry);
      if (currentPaths.has(entry.path) || (typeof entry.path === 'string' && isPrivate(entry.path))) continue;
      vanished.push(entry);
      if (entry.contentHash) {
         const arr = vanishedByHash.get(entry.contentHash) ?? [];
         arr.push(entry);
         vanishedByHash.set(entry.contentHash, arr);
      }
   }
   // A document matches a gone entry by its hash, or by the hash of its bytes as read,
   // the hash earlier releases stored for a document that had CRLF. Neither match wins:
   // a document whose content matches two gone entries is ambiguous, and so is one gone
   // entry that two documents would each take, so neither is carried. Every document is
   // matched before any id is given, so the answer does not depend on the order the
   // documents come in.
   const hashes = docs.map((d) => contentHash(root, d.relPath));
   const movedFrom = docs.map((d, i): IndexEntry | undefined => {
      if (storedByPath.has(d.relPath)) return undefined;
      const found = new Set([
         ...(vanishedByHash.get(hashes[i].hash) ?? []),
         ...(vanishedByHash.get(hashes[i].raw) ?? []),
      ]);
      return found.size === 1 ? [...found][0] : undefined;
   });
   const claims = new Map<IndexEntry, number>();
   for (const e of movedFrom) if (e) claims.set(e, (claims.get(e) ?? 0) + 1);
   // Every id that is not taken from a file name is known before any id is given: a
   // frontmatter `id`, the stored id at a document's own path, and the id the carry gives.
   // They are reserved, so a document that takes its file name's id never takes one another
   // document holds, whichever of the two comes first.
   const reserved = new Set<string>();
   for (const [i, d] of docs.entries()) {
      const moved = movedFrom[i];
      const carried = storedByPath.get(d.relPath) ?? (moved && claims.get(moved) === 1 ? moved : undefined);
      const held = str(d.frontmatter?.id) ?? str(carried?.id);
      if (held) reserved.add(held);
   }

   const inGit = gitToplevel(root) !== null;
   const today = new Date().toISOString().slice(0, 10);
   const used = new Map<string, string>();
   const entries: IndexEntry[] = [];

   for (const [i, doc] of docs.entries()) {
      const fm = doc.frontmatter ?? {};
      const { hash } = hashes[i];
      const moved = movedFrom[i];
      const carried = storedByPath.get(doc.relPath) ?? (moved && claims.get(moved) === 1 ? moved : undefined);

      let id = str(fm.id) ?? carried?.id;
      if (!id) {
         const stem = path.posix.basename(doc.relPath).replace(/\.md$/, '');
         id = slugify(stem);
         // A file-name id gives way to an id already given and to one reserved above.
         if (used.has(id) || reserved.has(id)) {
            const parent = slugify(path.posix.basename(path.posix.dirname(doc.relPath)));
            id = parent ? `${parent}-${id}` : id;
         }
         let candidate = id;
         let n = 2;
         while (used.has(candidate) || reserved.has(candidate)) candidate = `${id}-${n++}`;
         id = candidate;
      }
      if (!ID_PATTERN.test(id)) {
         findings.push(finding('id-pattern', 'error', `derived id "${id}" is not lowercase-hyphen`, doc.relPath));
      }
      if (used.has(id)) {
         findings.push(
            finding('id-duplicate', 'error', `index id "${id}" already used by ${used.get(id)}`, doc.relPath),
         );
      }
      used.set(id, doc.relPath);

      const entry: IndexEntry = {
         id,
         path: doc.relPath,
         title:
            str(fm.title) ??
            firstHeading(doc.body) ??
            (path.posix.basename(doc.relPath).replace(/\.md$/, '') || path.posix.basename(doc.relPath)),
         category: doc.category,
         kind: doc.kind,
      };
      if (doc.kind === 'record') {
         // A record's date comes only from explicit, valid frontmatter; nothing
         // is scraped from prose or filename conventions.
         const d = str(fm.date);
         if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) entry.date = d;
      }
      const summary = str(fm.summary) ?? carried?.summary;
      if (summary) entry.summary = summary;
      const tags = strArray(fm.tags);
      if (tags) entry.tags = tags;
      const owners = strArray(fm.owners);
      if (owners) entry.owners = owners;
      entry.lastModified = (inGit ? gitLastModified(root, doc.relPath) : null) ?? today;
      entry.contentHash = hash;
      const reviewAfter = readReviewAfter(fm).horizon;
      if (reviewAfter) entry.freshness = { reviewAfter };
      const links = strArray(fm.links);
      if (links) entry.links = links;
      entries.push(entry);
   }

   // Id churn: a stored id whose path is gone and that didn't reappear has vanished: its
   // document was removed, or moved with no frontmatter `id` and not carried, because its
   // content, as it is and with each CRLF read as LF, matched no gone entry, or more than
   // one, or another moved document matched that entry alone. Inbound references now
   // dangle; warn. A frontmatter `id` makes ids move-proof.
   const newIds = new Set(entries.map((e) => e.id));
   for (const entry of vanished) {
      if (!newIds.has(entry.id)) {
         findings.push(
            finding(
               'id-vanished',
               'warning',
               `stored id "${entry.id}" (was ${entry.path}) did not reappear; references to it now dangle. Declare a frontmatter id to keep ids stable across moves.`,
               entry.path,
            ),
         );
      }
   }

   const mounts: IndexMount[] = (manifest.federation?.mounts ?? []).map((m) => {
      const rec: IndexMount = { name: m.name, source: m.source, pin: m.pin, owner: m.owner };
      if (m.trackingRef) rec.trackingRef = m.trackingRef;
      if (m.role) rec.role = m.role;
      if (m.categories && m.categories.length > 0) rec.categories = m.categories;
      if (m.topics && m.topics.length > 0) rec.topics = m.topics;
      if (m.requiredWhen && m.requiredWhen.length > 0) rec.requiredWhen = m.requiredWhen;
      return rec;
   });

   const index: ContextIndex = {
      $schema: 'https://leji.org/schemas/v1.0/context-index.schema.json',
      schemaVersion: '1.0',
      generatedAt: new Date().toISOString(),
      generator: { name: 'leji', version: SDK_VERSION },
      rootPath: manifest.rootPath,
      entries,
   };
   if (mounts.length > 0) index.mounts = mounts;
   return { index, findings };
}

/** Fields compared for currency; volatile fields are deliberately excluded. */
function comparable(entry: IndexEntry): Omit<IndexEntry, 'lastModified'> {
   const { lastModified: _lastModified, ...rest } = entry;
   return rest;
}

/** Key-order-insensitive serialization, mirrored by the Python SDK. A name read from
 * disk is serialized as the index writes it. */
export function stableStringify(value: unknown): string {
   if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
   if (value !== null && typeof value === 'object') {
      const keys = Object.keys(value as Record<string, unknown>).sort();
      return `{${keys
         .map((k) => `${jsonText(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
         .join(',')}}`;
   }
   return jsonText(value);
}

/**
 * Check the stored index against a regeneration. `generatedAt`, `generator`, and
 * `lastModified` are excluded; `contentHash` catches drift deterministically.
 */
export function checkIndex(root: string, manifest: Manifest): IndexResult {
   const rel = effectiveIndexPath(manifest);
   const findings: Finding[] = [];
   // Containment first: an index linked out of the tree is the escape even when its
   // target is missing, never an index to regenerate in place.
   if (!resolvedWithinRoot(path.resolve(root), path.join(root, rel))) {
      findings.push(finding('artifact-parse', 'error', `artifact ${rel} resolves outside the layer root`, rel));
      return { index: null, findings, stale: true };
   }
   if (!isFile(path.join(root, rel))) {
      findings.push(finding('index-required', 'error', `index ${rel} does not exist; run \`leji index\``, rel));
      return { index: null, findings, stale: true };
   }

   const stored = loadStoredIndex(root, manifest);
   if (!stored) {
      findings.push(finding('artifact-parse', 'error', 'stored index is not valid JSON', rel));
      return { index: null, findings, stale: true };
   }
   for (const err of schemaErrors('context-index', stored)) {
      findings.push(finding('artifact-schema', 'error', err, rel));
   }
   if (typeof stored.schemaVersion === 'string' && !SUPPORTED_LINES.includes(stored.schemaVersion)) {
      findings.push(
         finding(
            'schema-version',
            'error',
            `schemaVersion "${stored.schemaVersion}" is not supported by this SDK`,
            rel,
         ),
      );
   }
   if (findings.length > 0) return { index: stored, findings, stale: true };

   const regen = generateIndex(root, manifest);
   // If regeneration itself errors, the tree can't be indexed cleanly, so the stored
   // index can't be current: fail rather than compare a partial regen and falsely pass.
   const regenErrors = regen.findings.filter((f) => f.severity === 'error');
   if (regenErrors.length > 0) {
      findings.push(...regenErrors);
      return { index: stored, findings, stale: true };
   }
   // Both sides in the order of the path as the index shows it, stably, so two names
   // shown alike keep the order they were written in.
   const want = stableStringify({
      rootPath: regen.index!.rootPath,
      entries: [...regen.index!.entries]
         .sort((a, b) => byteCompare(shownName(a.path), shownName(b.path)))
         .map(comparable),
      mounts: regen.index!.mounts ?? [],
   });
   const got = stableStringify({
      rootPath: stored.rootPath,
      entries: [...stored.entries].sort((a, b) => byteCompare(a.path, b.path)).map(comparable),
      mounts: stored.mounts ?? [],
   });
   if (want !== got) {
      const wantPaths = new Set(regen.index!.entries.map((e) => e.path));
      const gotPaths = new Set(stored.entries.map((e) => e.path));
      const missing = [...wantPaths].filter((p) => !gotPaths.has(p));
      const extra = [...gotPaths].filter((p) => !wantPaths.has(p));
      const detail =
         missing.length > 0 || extra.length > 0
            ? ` (missing: ${missing.length}, removed: ${extra.length})`
            : ' (entry content drifted)';
      findings.push(
         finding('index-stale', 'error', `index no longer matches the tree${detail}; run \`leji index\``, rel),
      );
      return { index: stored, findings, stale: true };
   }
   return {
      index: stored,
      findings: [
         ...regen.findings,
         ...duplicateIdFindings(
            stored.entries.map((e) => ({ id: e.id, relPath: e.path })),
            'index',
         ),
      ],
      stale: false,
   };
}

const ENTRY_KEY_ORDER: (keyof IndexEntry)[] = [
   'id',
   'path',
   'title',
   'category',
   'kind',
   'date',
   'summary',
   'tags',
   'owners',
   'lastModified',
   'contentHash',
   'freshness',
   'links',
];

function orderedEntry(entry: IndexEntry): Record<string, unknown> {
   const out: Record<string, unknown> = {};
   for (const key of ENTRY_KEY_ORDER) {
      if (entry[key] !== undefined) out[key] = entry[key];
   }
   return out;
}

const MOUNT_KEY_ORDER: (keyof IndexMount)[] = [
   'name',
   'source',
   'pin',
   'trackingRef',
   'owner',
   'role',
   'categories',
   'topics',
   'requiredWhen',
];

function orderedMount(m: IndexMount): Record<string, unknown> {
   const out: Record<string, unknown> = {};
   for (const key of MOUNT_KEY_ORDER) {
      if (m[key] === undefined) continue;
      if (key === 'owner') {
         const o: Record<string, unknown> = { name: m.owner.name };
         if (m.owner.contact !== undefined) o.contact = m.owner.contact;
         out.owner = o;
      } else {
         out[key] = m[key];
      }
   }
   return out;
}

/** Serialize an index with stable key order, 2-space indent, trailing newline. */
export function serializeIndex(index: ContextIndex): string {
   const out: Record<string, unknown> = {
      $schema: index.$schema,
      schemaVersion: index.schemaVersion,
      generatedAt: index.generatedAt,
      generator: index.generator,
      rootPath: index.rootPath,
      entries: index.entries.map(orderedEntry),
   };
   if (index.mounts && index.mounts.length > 0) out.mounts = index.mounts.map(orderedMount);
   return jsonText(out, 2) + '\n';
}

/** Generate and write the index to the effective path. */
export function writeIndex(root: string, manifest: Manifest): IndexResult {
   const rel = effectiveIndexPath(manifest);
   const result = generateIndex(root, manifest);
   // Refuse to write when generation hit a hard error: persisting a half-correct
   // index would be trusted by later reads.
   if (result.findings.some((f) => f.severity === 'error')) {
      return result;
   }
   if (result.index) {
      const abs = path.join(guardRoot(root), rel);
      // The write chokepoint judges the RESOLVED destination immediately before the
      // write, catching a symlinked ancestor before anything is created under it.
      if (!writeFileGuarded(guardRoot(root), abs, null, serializeIndex(result.index)).ok) {
         return {
            index: result.index,
            findings: [
               ...result.findings,
               finding('artifact-parse', 'error', `index path ${rel} resolves outside the layer root`, rel),
            ],
         };
      }
   }
   return result;
}
