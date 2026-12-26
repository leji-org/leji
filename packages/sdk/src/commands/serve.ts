import { spawn } from 'node:child_process';
import fs from '../lib/diskfs.js';
import { jsonText } from '../lib/diskname.js';
import * as http from 'node:http';
import * as path from 'node:path';
import {
   guardRoot,
   joinUnderRoot,
   openVerifiedSource,
   placedUnderRoot,
   resolvedUnderRoot,
   sameFile,
   stripSlash,
} from '../lib/fsx.js';
import { resolveCategoryAssignments } from '../lib/layer.js';
import { VIEWER_REL, servablePath, writableTarget } from '../lib/layout.js';
import { type Manifest, effectiveIndexPath, loadManifest } from '../lib/manifest.js';
import { generateIndex, indexBytesListPrivate } from './indexgen.js';
import {
   type CategoryNames,
   type IndexEntryLite,
   ACTIVE_EXTENSIONS,
   DECISIONS_REL,
   NOT_FOUND_REL,
   OVERVIEW_REL,
   ROUTES_REL,
   assembleSidebar,
   buildRoutesJson,
   enumerateLiveRoutes,
   relativeToRoot,
   renderOverview,
   resolvedProfilePage,
   servedLocation,
   servedProfilePage,
   walkLiveRoutes,
} from './viewer.js';

/**
 * The local preview server: the ONE module that speaks HTTP. The export pipeline
 * lives in `export.ts` and the chrome generation in `viewer.ts`, neither of which
 * imports this file or any network module. That separation is what makes the
 * export's no-network guarantee checkable by a module-graph test rather than by
 * reading the code.
 */

/** The SPA shell's policy, sent as a response header on every chrome response so
 * it holds for documents reached outside the shell too. Mirrors the meta in
 * templates/viewer/index.html; keep the two in step. */
const CSP_CHROME =
   "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'none'";

/** The policy for everything served out of the layer itself. `sandbox` with no
 * tokens puts a /content/ document in an opaque origin with scripting off, so a
 * governed file framed or opened directly is inert rather than same-origin code. */
const CSP_CONTENT = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox";

/** The host names the local preview answers to. A missing Host is accepted (an
 * HTTP/1.0 client omits it); anything else is a request that reached the loopback
 * socket under somebody else's name. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True when the Host header names the loopback interface: hostname only, since
 * the port a request arrives on is already fixed by the loopback bind. */
export function loopbackHost(host: string | undefined): boolean {
   if (host === undefined || host === '') return true;
   const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
   return LOOPBACK_HOSTS.has(name.toLowerCase());
}

const CONTENT_TYPES: Record<string, string> = {
   '.html': 'text/html; charset=utf-8',
   '.md': 'text/markdown; charset=utf-8',
   '.js': 'text/javascript; charset=utf-8',
   '.mjs': 'text/javascript; charset=utf-8',
   '.css': 'text/css; charset=utf-8',
   '.json': 'application/json; charset=utf-8',
   '.svg': 'image/svg+xml',
   '.png': 'image/png',
   '.jpg': 'image/jpeg',
   '.jpeg': 'image/jpeg',
   '.gif': 'image/gif',
   '.ico': 'image/x-icon',
   '.txt': 'text/plain; charset=utf-8',
   '.woff': 'font/woff',
   '.woff2': 'font/woff2',
};

/**
 * A request URL path as a clean relative route key. Separators fold to `/` and
 * the path is cleaned against a root, so one request has one route key on any
 * platform. `path.normalize` follows the host and answered differently on
 * Windows, missing every `content/` route test. Canonicalization only; the mount
 * enforces containment.
 */
export function urlPathToRel(urlPath: string): string {
   const cleaned = path.posix.normalize('/' + urlPath.replaceAll('\\', '/'));
   // Trimmed by index rather than by regex. `normalize` has already collapsed every
   // run of separators, so an anchored `/\/+$/` could only ever match one character
   // here, but that is an invariant of another function: a linear scan holds on its
   // own and does not read as a polynomial regex over a request path.
   let start = 0;
   let end = cleaned.length;
   while (start < end && cleaned.charCodeAt(start) === 47) start++;
   while (end > start && cleaned.charCodeAt(end - 1) === 47) end--;
   return cleaned.slice(start, end);
}

/** True when the file at `loc`, a location the walk gave, opens for reading now. Asked by
 * opening it, the one question that answers alike for a mode, an access list and Windows;
 * nothing is read. */
function opens(loc: string): boolean {
   try {
      const { fd } = openVerifiedSource(
         loc,
         () => true,
         (at) => at,
      );
      if (fd !== null) fs.closeSync(fd);
      return fd !== null;
   } catch {
      return false;
   }
}

/** One clean generation of the layer: what the overview's map is rendered from. The names
 * are the ones that generation's sidebar gives the categories. */
interface LayerIndex {
   manifest: Manifest;
   entries: IndexEntryLite[];
   names: CategoryNames;
}

/**
 * Serve the viewer at the web root, bound to 127.0.0.1 (local preview, never
 * hosting). Two virtual mounts and nothing else (the servable roots): chrome
 * (`.leji/viewer/`) at `/`, layer markdown (`rootPath/`) under `/content/`;
 * `/content/_sidebar.md` maps to the generated sidebar in viewer/. Everything else
 * under `.leji/` is denied by name, so the private roles are unreachable however
 * the request is spelled and whatever a symlink under the content root points at.
 * Returns the listening server; port 0 picks free.
 *
 * `opts.entries` is an index snapshot for the initial layer map: a caller that has
 * just generated the viewer hands over what it projected, and a caller that passes
 * none gets one live generation at startup instead. `opts.names` are the category names
 * of that same generation; entries without names give the initial map the fixed ones.
 */
export function serveViewer(
   root: string,
   port: number,
   rootRel = '',
   opts: { log?: (line: string) => void; entries?: IndexEntryLite[]; names?: CategoryNames } = {},
): Promise<http.Server> {
   const rootAbs = guardRoot(root);
   const base = stripSlash(rootRel);
   const contentAbs = base && base !== '.' ? path.join(rootAbs, base) : rootAbs;
   // The content mount as it really is on disk: the boundary a resolved source is
   // judged against has to be a location itself, or a symlinked `rootPath` component
   // would put every legitimate document outside its own mount. The CLI passes a
   // validated rootPath, but a direct SDK caller could pass an escaping rootRel (e.g.
   // ".."); refuse to mount content outside the layer root.
   const contentReal = resolvedUnderRoot(rootAbs, contentAbs);
   if (contentReal === null) {
      throw new Error(`viewer root "${rootRel}" escapes the layer root`);
   }
   const viewerAbs = path.join(rootAbs, VIEWER_REL);
   /** The content mount's repository spelling: '' when it is the repository root. */
   const contentRel = base && base !== '.' ? base : '';
   /** True when a RESOLVED path lies under the content mount. */
   const withinContent = (resolved: string): boolean => resolved.startsWith(contentReal + path.sep);
   /** The manifest as it reads now, or null; read only once a file is known to need it. */
   const load = (): Manifest | null => loadManifest(rootAbs).manifest;
   /** The repository spelling of `name` under a mount spelled `mountRel`. */
   const repoSpelling = (mountRel: string, name: string): string => (mountRel === '' ? name : `${mountRel}/${name}`);
   /** Send a profile page, or a profile's findings page, in place of a file. */
   const sendPage = (res: http.ServerResponse, page: string): void => {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
      res.end(page);
   };

   // The declared index, as the manifest names it: its repository path, and its own route,
   // null when it is outside the content root. Both are cleaned, as a request's path is. A
   // manifest that cannot be read right now leaves what was last known, and before the first
   // one was read, the default.
   let lastIndex: { rel: string; route: string | null } = {
      rel: repoSpelling(contentRel, 'context-index.json'),
      route: 'content/context-index.json',
   };
   const declaredIndex = (): { rel: string; route: string | null } => {
      try {
         const manifest = load();
         if (manifest !== null) {
            const rel = stripSlash(path.posix.normalize(effectiveIndexPath(manifest)));
            const below = relativeToRoot(rel, path.posix.normalize(manifest.rootPath));
            lastIndex = { rel, route: below === null ? null : `content/${below}` };
         }
      } catch {
         // what was last known
      }
      return lastIndex;
   };
   declaredIndex();

   /** True when `bytes`, read at the location `real`, are the stored index and it lists a
    * document in leji's private folder: what an earlier release read there is not sent, and
    * the request is answered as one for a file that is not there. The file decides it, by its
    * place or its device and number, whatever spelling the request and the manifest use. A
    * declared path at which nothing stands, a link loop included, is no other file; one that
    * cannot be looked up for another reason cannot be told apart, and counts as this file.
    * When the manifest or a document it indexes cannot be opened, no path counts as indexed
    * today, so the listed one is private. */
   const withheldIndex = (real: string, bytes: Buffer): boolean => {
      try {
         if (!indexBytesListPrivate(rootAbs, bytes, load)) return false;
      } catch {
         // it lists a path that leads there, and what the layer indexes cannot be told
      }
      const declared = placedUnderRoot(rootAbs, path.join(rootAbs, declaredIndex().rel));
      if (declared.outcome === 'unplaceable' || ('absent' in declared && declared.absent)) return false;
      if (declared.outcome !== 'inside') return true;
      return declared.location === real || sameFile(declared.location, real);
   };

   // Serve `sub` (a clean relative path) from under `mountRoot`, whose repository
   // spelling is `mountRel`; '' -> index.html. The target is walked from the root and
   // its location is contained under the mount's own location, so a symlink can't
   // escape, and nothing outside the root is followed to decide: a path the walk
   // cannot place inside the root is forbidden. `inert` marks the layer's own content
   // mount, whose files are never given an active content type however they are named.
   //
   // A file that declares `inherits` is never sent as authored unless it is no profile
   // of the layer: after every check and selection here, the bytes about to be sent
   // are judged by `servedProfilePage`, and a page goes out in their place. `claimed`
   // marks the content mount, where a spelling the manifest claims as a profile whose
   // file lies outside the mount is answered with its own profile's page rather than
   // refused; any route added later that sends a file makes the same judgment.
   const serveFrom = (
      res: http.ServerResponse,
      mountRoot: string,
      mountRel: string,
      sub: string,
      inert = false,
      claimed = false,
   ): void => {
      const abs = sub === '' ? path.join(mountRoot, 'index.html') : path.join(mountRoot, sub);
      if (abs !== mountRoot && !abs.startsWith(mountRoot + path.sep)) {
         res.writeHead(403).end('forbidden');
         return;
      }
      // The servable-roots whitelist: under `.leji/`, only `viewer/` is servable.
      // Judged by name on the requested path and again on the resolved one, so a
      // symlink under the content root cannot reach a private role either.
      if (!servablePath(rootAbs, abs)) {
         res.writeHead(404).end('not found');
         return;
      }
      const repoRel = repoSpelling(mountRel, sub === '' ? 'index.html' : sub);
      try {
         const mount = resolvedUnderRoot(rootAbs, mountRoot);
         const place = (candidate: string): string | 403 | 404 => servedLocation(rootAbs, mount, candidate);
         let real = place(abs);
         if (typeof real === 'string' && fs.statSync(real).isDirectory()) real = place(path.join(real, 'index.html'));
         if (real === 403) {
            // A claimed spelling is judged by that spelling. A manifest that cannot be
            // read, or anything that fails here, leaves the mount's refusal.
            let page: string | null = null;
            if (claimed) {
               try {
                  const manifest = load();
                  if (manifest !== null) page = resolvedProfilePage(rootAbs, manifest, repoRel);
               } catch {
                  // the mount's refusal
               }
            }
            if (page !== null) {
               sendPage(res, page);
               return;
            }
            res.writeHead(403).end('forbidden');
            return;
         }
         if (real === 404) {
            res.writeHead(404).end('not found');
            return;
         }
         const body = fs.readFileSync(real);
         if (withheldIndex(real, body)) {
            res.writeHead(404).end('not found');
            return;
         }
         const page = servedProfilePage(rootAbs, load, real, body, repoRel);
         if (page !== null) {
            sendPage(res, page);
            return;
         }
         const ext = path.extname(real).toLowerCase();
         res.writeHead(200, {
            'content-type':
               inert && ACTIVE_EXTENSIONS.has(ext)
                  ? 'text/plain; charset=utf-8'
                  : (CONTENT_TYPES[ext] ?? 'application/octet-stream'),
         });
         res.end(body);
      } catch {
         res.writeHead(404).end('not found');
      }
   };

   // Live-sidebar cache, invalidated by a tree fingerprint: one pass over leji.json, every
   // markdown file the live route list walks under the content root, the stored index, every
   // category index file and document the index is made from wherever it stands, and every
   // `agents`-bound profile path, each keyed by its location and by what stands there
   // (paths, mtimes, sizes, and whether the file opens). For that it reads leji.json and every
   // category index file, on each request, and no document. These are the inputs of the live
   // index, of the route list, whose walk is wider than the sidebar's, and of the sidebar with
   // it. The common unchanged-tree reload serves the cached string at that cost; a create, a
   // delete, or an edit lands on the very next fetch, and so does a change of permissions that
   // takes a file away from this process or gives it back. The key does not see an edit that
   // keeps a file's size and mtime, a commit that dates a document again, or any change behind
   // a path the walk cannot place, such as a link that leaves the root or one through a folder
   // that cannot be listed: that path is keyed as gone, whatever stands there. The route walk
   // skips dot entries, so the viewer's own artifacts never invalidate the cache.
   let sidebarCache: {
      key: string;
      body: string;
      indexJson: string | null;
      /** Null when the live route walk reached its cap: the route then has no list. */
      routesJson: string | null;
      index: LayerIndex;
   } | null = null;
   const treeFingerprint = (): string => {
      const parts: string[] = [];
      // The metadata of a location the route walk gave, read without following anything, and
      // whether the file there opens: closing one changes neither its mtime nor its size.
      const meta = (loc: string): string => {
         try {
            const st = fs.lstatSync(loc);
            return `${st.mtimeMs}\u0000${st.size}\u0000${st.isFile() && opens(loc)}`;
         } catch {
            return 'gone';
         }
      };
      // A path the layer spells (the manifest, a bound profile), which may be a link, is
      // keyed as a listed name is: by its spelling, the location the walk from the root
      // gives it, what stands there, and its own entry's metadata, so a link retargeted
      // between two files alike in size and mtime still changes the key. A spelling the
      // walk cannot place, such as a link that leaves the root, reads as gone.
      const add = (rel: string): void => {
         try {
            const abs = path.join(rootAbs, rel);
            const loc = resolvedUnderRoot(rootAbs, abs);
            const dir = resolvedUnderRoot(rootAbs, path.dirname(abs));
            if (loc === null || dir === null) throw new Error('not placed');
            parts.push([rel, loc, meta(loc), meta(path.join(dir, path.basename(abs)))].join('\u0000'));
         } catch {
            parts.push(`${rel}\u0000gone`);
         }
      };
      add('leji.json');
      const { manifest } = loadManifest(rootAbs);
      if (manifest !== null) {
         // Each listed name is keyed by where it is served from as well as by what stands
         // there, and a link by its own metadata too, so a link retargeted between two
         // files alike in size and mtime still changes the key.
         const { entries, capped } = walkLiveRoutes(rootAbs, manifest);
         for (const e of entries) {
            const part = [joinUnderRoot(manifest.rootPath, e.rel), e.loc, meta(e.loc)];
            if (e.link !== null) part.push(meta(e.link));
            parts.push(part.join('\u0000'));
         }
         if (capped) parts.push('capped');
         // What the index is made from and the route walk does not list: the stored index, whose
         // ids and summaries are carried, and an index file or a document outside the content root,
         // or behind a link the server refuses.
         const listed = new Set(entries.map((e) => joinUnderRoot(manifest.rootPath, e.rel)));
         const indexes = Object.values(manifest.categories).flatMap((mapping) => mapping.indexes);
         const { assignments } = resolveCategoryAssignments(rootAbs, manifest);
         for (const rel of [effectiveIndexPath(manifest), ...indexes, ...assignments.keys()]) {
            if (!listed.has(rel)) add(rel);
         }
         for (const bound of Object.values(manifest.agents ?? {})) add(bound);
      }
      return parts.join('\n');
   };

   /** One live index generation behind every generated route, cached by the same
    * fingerprint: the sidebar, the served context index, the route list, and the
    * overview map are projections of ONE tree state, never of four. Null when the layer
    * cannot be indexed right now (no manifest, an error finding, or a generator that
    * threw), which is each route's cue to fall back. */
   const liveIndex = (cachedKey?: string): LayerIndex | null => {
      try {
         // Inside the guard, never in a default argument: a fingerprint pass over an
         // unreadable tree throws like anything else here, and that is a fallback.
         const key = cachedKey ?? treeFingerprint();
         if (sidebarCache !== null && sidebarCache.key === key) return sidebarCache.index;
         const { manifest } = loadManifest(rootAbs);
         if (manifest === null) return null;
         const idx = generateIndex(rootAbs, manifest);
         if (idx.findings.some((f) => f.severity === 'error')) return null;
         const entries = idx.index?.entries ?? [];
         const routes = enumerateLiveRoutes(rootAbs, manifest);
         const { text: body, names } = assembleSidebar(rootAbs, manifest, entries, []);
         const index = { manifest, entries, names };
         sidebarCache = {
            key,
            body,
            indexJson: idx.index ? jsonText(idx.index, 2) + '\n' : null,
            routesJson: routes === null ? null : buildRoutesJson(routes),
            index,
         };
         return index;
      } catch {
         return null;
      }
   };

   // The layer map is process state, not a file. The overview route renders it into
   // the page's markers per fetch, from the live index above; the last index that
   // generated cleanly is kept, so a tree caught mid-edit still shows the map it last
   // had rather than a page with a hole in it. The initial one is computed here, by
   // the same generation the sidebar route makes per fetch, unless the caller handed
   // over the snapshot its own generation just produced.
   let lastGoodMap: LayerIndex | null = ((): LayerIndex | null => {
      if (opts.entries === undefined) return liveIndex();
      try {
         const { manifest } = loadManifest(rootAbs);
         return manifest === null ? null : { manifest, entries: opts.entries, names: opts.names ?? {} };
      } catch {
         return null;
      }
   })();

   const server = http.createServer((req, res) => {
      // Access log: one terse line per request, after the status is known.
      if (opts.log) {
         res.on('finish', () => opts.log!(`${req.method ?? 'GET'} ${req.url ?? '/'} ${res.statusCode}`));
      }
      // Policy headers ride every response, not just the SPA shell: a document
      // served straight out of /content/ is same-origin and would otherwise run
      // with no policy at all. Set before any write; the content mount downgrades
      // to the inert policy once the route is known.
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('content-security-policy', CSP_CHROME);
      // Loopback binding alone does not stop DNS rebinding: a hostile page whose
      // name resolves to 127.0.0.1 reaches this server with its own Host. Only the
      // loopback names the viewer is actually addressed by are answered. The port is
      // deliberately not part of the test: a rebound request carries the right port
      // anyway, so matching it adds nothing. Don't "fix" this by checking it.
      if (!loopbackHost(req.headers.host)) {
         res.writeHead(403).end('forbidden');
         return;
      }
      let urlPath: string;
      try {
         // Concatenated, not resolved against a base: a target beginning with "//"
         // parses as protocol-relative, which moves its first segment into the host
         // and loses it. A malformed percent-encoding (e.g. GET /%E0%A4%A) throws
         // URIError; answer 400 rather than letting it crash the server.
         urlPath = decodeURIComponent(new URL('http://localhost' + (req.url ?? '/')).pathname);
      } catch {
         res.writeHead(400).end('bad request');
         return;
      }
      const rel = urlPathToRel(urlPath);
      if (rel === 'content' || rel.startsWith('content/')) res.setHeader('content-security-policy', CSP_CONTENT);
      // Refuse any dotfile or VCS-internal segment in the request path: the .leji
      // viewer dir is reached only through the mounts below, never by direct URL.
      if (rel.split(/[/\\]/).some((seg) => seg === '.git' || (seg.startsWith('.') && seg !== '.' && seg !== ''))) {
         res.writeHead(404).end('not found');
         return;
      }
      // The generated sidebar lives in the viewer dir but is served as if at the
      // content root, so Docsify's basePath /content/ + _sidebar alias resolves it.
      // Docsify fetches it once per page load, so it is rebuilt from the live tree
      // on every request: a long-running server never shows a deleted or moved
      // document. When the tree is mid-edit and will not index cleanly, fall back
      // to the last generated artifact rather than failing the dashboard.
      if (rel === 'content/_sidebar.md') {
         if (liveIndex() !== null && sidebarCache !== null) {
            res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
            res.end(sidebarCache.body);
            return;
         }
         serveFrom(res, viewerAbs, VIEWER_REL, '_sidebar.md');
         return;
      }
      // The route list the boot script reads before each document fetch: the live list,
      // from the sidebar's own generation so the two never disagree about what exists,
      // or computed from the manifest when the tree will not index. Never the generated
      // file, which is the export's list and leaves out the pages this server serves
      // through a link. With no list to give (the manifest cannot be read, the walk
      // fails, or it reached its cap) the answer is 503, which the boot script reads as
      // no list, letting every route through for that navigation.
      if (rel === `content/${ROUTES_REL}`) {
         let body: string | null = null;
         if (liveIndex() !== null && sidebarCache !== null) {
            body = sidebarCache.routesJson;
         } else {
            try {
               const { manifest } = loadManifest(rootAbs);
               const routes = manifest === null ? null : enumerateLiveRoutes(rootAbs, manifest);
               if (routes !== null) body = buildRoutesJson(routes);
            } catch {
               // no list
            }
         }
         if (body === null) {
            res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('unavailable');
            return;
         }
         res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
         res.end(body);
         return;
      }
      // The stored context index is served live (same fingerprint cache as the
      // sidebar), so per-page classification badges never disagree with the tree. When
      // there is no live one, the stored artifact is sent below as any file is.
      if (rel.startsWith('content/') && rel === declaredIndex().route) {
         try {
            const key = treeFingerprint();
            liveIndex(key);
            if (sidebarCache !== null && sidebarCache.key === key && sidebarCache.indexJson !== null) {
               res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
               res.end(sidebarCache.indexJson);
               return;
            }
         } catch {
            // fall through to the stored artifact
         }
      }
      // The generated Manifest, Decisions, and not-found pages live in the viewer dir
      // (gitignored chrome) but are fetched under the content root, like _sidebar.md.
      // Reserved underscore names; served from the last generation, so a layer that
      // generated no Decisions page 404s here.
      if (rel === 'content/_manifest.md' || rel === `content/${DECISIONS_REL}` || rel === `content/${NOT_FOUND_REL}`) {
         serveFrom(res, viewerAbs, VIEWER_REL, rel.slice('content/'.length));
         return;
      }
      // The overview homepage is served RENDERED: the source bytes with the layer map
      // substituted between the author's markers, so the counts a reader sees are the
      // ones the tree has right now and the committed file is never rewritten to say
      // so. The route is a content route first: it makes every check `serveFrom` makes
      // on this path, with the same answers, plus the generation guards (repository
      // containment, no private `.leji/` role), because this is the one content path
      // the tool also writes.
      //
      // EVERY one of those checks is bound to the VERIFIED target, not to a path
      // resolved beforehand: the guarded read judges the resolved location, opens it,
      // proves the descriptor is that same regular file, and the bytes come from that
      // descriptor. A pre-read `realpath` plus a separate read leaves the window this
      // closes: a link swapped in between resolves somewhere else (inside the
      // repository, outside the content mount) and the read follows it past a check
      // that judged the old target.
      //
      // A start page that declares `inherits` is never sent as authored unless it is
      // no profile of the layer: the verified bytes are judged by `servedProfilePage`
      // after every check and refusal here, before the map is rendered.
      if (rel === `content/${OVERVIEW_REL}`) {
         const abs = path.join(contentAbs, OVERVIEW_REL);
         // By name first, exactly as `serveFrom` does, before anything is resolved.
         if (!servablePath(rootAbs, abs)) {
            res.writeHead(404).end('not found');
            return;
         }
         // The overview is walked from the root before anything is opened: a path the
         // walk cannot place inside the root is forbidden, decided here and never by
         // the shape of the open's answer.
         if (resolvedUnderRoot(rootAbs, abs) === null) {
            res.writeHead(403).end('forbidden');
            return;
         }
         let source: Buffer | null = null;
         let landed: string | null = null;
         try {
            const { fd, real } = openVerifiedSource(
               abs,
               (resolved) =>
                  withinContent(resolved) &&
                  servablePath(rootAbs, resolved) &&
                  writableTarget(rootAbs, resolved, null).ok,
               (p) => resolvedUnderRoot(rootAbs, p),
            );
            landed = real;
            if (fd !== null) {
               try {
                  source = fs.readFileSync(fd);
               } finally {
                  fs.closeSync(fd);
               }
            }
         } catch {
            source = null;
         }
         if (source === null) {
            // The refusal names where the source resolves NOW: outside the content
            // mount is the mount's own answer (403), and everything else (a private
            // role, a directory, an absent or unresolvable entry) is a plain miss.
            res.writeHead(landed !== null && !withinContent(landed) ? 403 : 404).end(
               landed !== null && !withinContent(landed) ? 'forbidden' : 'not found',
            );
            return;
         }
         if (withheldIndex(landed!, source)) {
            res.writeHead(404).end('not found');
            return;
         }
         const page = servedProfilePage(rootAbs, load, landed!, source, repoSpelling(contentRel, OVERVIEW_REL));
         if (page !== null) {
            sendPage(res, page);
            return;
         }
         // A live generation that fails outright (an unreadable content root, an
         // invalid manifest, a document the walk cannot read) serves the last map that
         // did generate; before the first one ever did, the source bytes as they are.
         // A source without markers is served unchanged whatever the index says.
         const index = liveIndex();
         if (index !== null) lastGoodMap = index;
         const map = index ?? lastGoodMap;
         const rendered =
            map === null ? null : renderOverview(source.toString('utf8'), map.manifest, map.entries, map.names);
         res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
         res.end(rendered !== null && rendered.markersFound ? rendered.text : source);
         return;
      }
      if (rel === 'content' || rel.startsWith('content/')) {
         const sub = rel === 'content' ? '' : rel.slice('content/'.length);
         serveFrom(res, contentAbs, contentRel, sub, true, true);
         return;
      }
      // Everything else (`/`, /index.html, /assets/*) is viewer chrome.
      serveFrom(res, viewerAbs, VIEWER_REL, rel);
   });
   return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server));
   });
}

/**
 * Best-effort open of `url` in the default browser (`--open` / `leji view`). Never
 * throws or blocks; a missing opener is a silent no-op.
 */
export function openBrowser(url: string): void {
   const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
   const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
   try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
   } catch {
      /* opening the browser is best-effort */
   }
}
