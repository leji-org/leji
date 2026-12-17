"""The viewer's local preview server: the virtual mounts, the route table, and the
policy headers a browser sees. Every network import the CLI makes lives here and
nowhere else: the static export is a separate module whose transitive imports carry
none of them, which is what makes the export's no-network guarantee checkable rather
than asserted. Mirrors the Node SDK's `commands/serve.ts`.
"""

from __future__ import annotations

import os
import posixpath
import re
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .diskname import text_bytes
from .fsx import (
    guard_root,
    join_under_root,
    open_verified_source,
    read_all,
    resolved_under_root,
    rooted,
    strip_slash,
)
from .indexgen import generate_index, serialize_index
from .layout import VIEWER_REL, role_abs, servable_path, writable_target
from .manifest import Manifest, effective_index_path, load_manifest

# The chrome generation and the layer helpers the served responses compose, shared
# with the export exactly as the reference's serve.ts shares them with export.ts.
from .viewer_cmd import (
    ACTIVE_EXTENSIONS,
    DECISIONS_REL,
    NOT_FOUND_REL,
    OVERVIEW_REL,
    ROUTES_REL,
    _assemble_sidebar,
    _relative_to_root,
    _served_profile_page,
    build_routes_json,
    enumerate_live_routes,
    render_overview,
    resolved_profile_page,
    served_location,
    walk_live_routes,
)

# The SPA shell's policy, sent as a response header on every chrome response so it
# holds for documents reached outside the shell too. Mirrors the meta in
# templates/viewer/index.html; keep the two in step.
CSP_CHROME = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; font-src 'self' data:; connect-src 'self'; "
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'none'"
)

# The policy for everything served out of the layer itself. `sandbox` with no
# tokens puts a /content/ document in an opaque origin with scripting off, so a
# governed file framed or opened directly is inert rather than same-origin code.
CSP_CONTENT = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox"

# The host names the local preview answers to.
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "[::1]"})

# C0/C1 control characters, stripped from anything attacker-controlled before it
# reaches an operator's terminal through the access log.
_LOG_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")

# A percent sign that does not begin a complete escape: the malformed form Node and
# Go reject with a 400 and Python's unquote silently keeps as a literal.
_BAD_PERCENT_RE = re.compile(r"%(?![0-9A-Fa-f]{2})")


def _log_safe(s: str) -> str:
    """Neutralize control bytes in a logged request line: a raw request target can
    carry terminal escape sequences, and the access log prints straight to a TTY."""
    return _LOG_CONTROL_RE.sub("?", s)


def _loopback_host(host: str | None) -> bool:
    """True when the Host header names the loopback interface: hostname only, since
    the port a request arrives on is already fixed by the loopback bind. A missing
    Host is accepted (an HTTP/1.0 client omits it)."""
    if not host:
        return True
    name = host[: host.find("]") + 1] if host.startswith("[") else host.split(":")[0]
    return name.lower() in LOOPBACK_HOSTS


CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
}


def _url_path_to_rel(url_path: str) -> str:
    """A request URL path as a clean relative route key.

    Separators fold to "/" and the path is cleaned against a root, so one request
    has one route key on any platform. os.path.normpath follows the host and
    answered differently on Windows, missing every "content/" route test.
    Canonicalization only; the mount enforces containment.
    """
    return posixpath.normpath("/" + url_path.replace("\\", "/")).lstrip("/")


class _SafeViewerHandler(BaseHTTPRequestHandler):
    """Virtual-mount handler, no symlinks: the generated viewer chrome
    (`.leji/viewer/`) is served at `/`, and the layer's markdown (rootPath/) under
    `/content/`. Everything else under `.leji/` is denied by name, so the private
    roles are reachable by no URL at all. A local preview, not a host.

    The generated sidebar and the stored context index are served live from the
    tree behind a fingerprint cache, so a long-running viewer never shows a
    deleted or moved document."""

    root_abs: str = ""
    base: str = ""
    content_abs: str = ""
    viewer_abs: str = ""
    # The content mount as it really is on disk: the boundary a resolved source is
    # judged against has to be resolved itself, or a symlinked rootPath component would
    # put every legitimate document outside its own mount.
    content_real: str = ""
    access_log: Callable[[str], None] | None = None
    # Live-sidebar cache shared across requests (class attribute on the bound
    # subclass), guarded by a lock: ThreadingHTTPServer handles concurrently.
    _cache: dict | None = None
    _cache_lock: threading.Lock = threading.Lock()
    # The layer map is process state, not a file: the last index that generated
    # cleanly, so a tree caught mid-edit still shows the map it last had rather than a
    # page with a hole in it. Guarded by the same lock.
    _last_good: tuple[Manifest, list[dict]] | None = None

    def log_message(self, *args):  # type: ignore[override]
        pass

    _status_code: int = 200
    # The policy sent with the current response: the shell policy by default, the
    # inert one once the route is known to be under the content mount.
    _csp: str = CSP_CHROME

    def send_response(self, code, message=None):  # type: ignore[override]
        self._status_code = code
        super().send_response(code, message)

    def end_headers(self) -> None:  # type: ignore[override]
        """Policy headers ride every response, not just the SPA shell: a document
        served straight out of /content/ is same-origin and would otherwise run with
        no policy at all. Overridden here so no response path can forget them."""
        self.send_header("x-content-type-options", "nosniff")
        self.send_header("content-security-policy", self._csp)
        super().end_headers()

    def _write_body(self, body: bytes) -> None:
        """Write a response body, except on HEAD, which carries headers only. Node
        and Go suppress the body themselves; BaseHTTPRequestHandler does not."""
        if self.command != "HEAD":
            self.wfile.write(body)

    def _load(self) -> Manifest | None:
        """The manifest as it reads now, or None; read only once a file needs it."""
        return load_manifest(self.root_abs).manifest

    def _serve_from(
        self,
        mount_root: str,
        mount_rel: str,
        sub: str,
        inert: bool = False,
        claimed: bool = False,
    ) -> None:
        # Reject absolute/drive/parent-traversal paths, then walk the target from the root
        # and contain its location under the mount's own location, so a symlink can't
        # escape and nothing outside the root is followed to decide: a path the walk cannot
        # place inside the root is forbidden. `mount_rel` is the mount's repository
        # spelling. `inert` marks the layer's own content mount, whose files are never
        # given an active content type however they are named.
        #
        # A file that declares `inherits` is never sent as authored unless it is no
        # profile of the layer: after every check and selection here, the bytes about to
        # be sent are judged by `_served_profile_page`, and a page goes out in their
        # place. `claimed` marks the content mount, where a spelling the manifest claims
        # as a profile whose file lies outside the mount is answered with its own
        # profile's page rather than refused; any route added later that sends a file
        # makes the same judgment.
        #
        # An embedded NUL (e.g. GET /content/%00) makes every path call below raise
        # ValueError; it is a spelling the walk cannot settle, so it gets the walk's
        # refusal, 403, as in the Node CLI, rather than letting the handler blow up.
        if "\x00" in sub:
            self.send_response(403)
            self.end_headers()
            self._write_body(b"forbidden")
            return
        root_abs = self.root_abs
        norm = os.path.normpath(sub).replace(os.sep, "/") if sub else ""
        if norm in (".", "/"):
            norm = ""
        if norm and (
            os.path.isabs(sub)
            or sub.startswith(("/", "\\"))
            or re.match(r"^[A-Za-z]:", sub) is not None
            or norm == ".."
            or norm.startswith("../")
        ):
            self.send_response(403)
            self.end_headers()
            self._write_body(b"forbidden")
            return
        target = (
            os.path.join(mount_root, "index.html") if norm == "" else os.path.join(mount_root, norm)
        )
        # The servable-roots whitelist: under `.leji/`, only `viewer/` is servable.
        # Judged by name on the requested path and again on the resolved one, so a
        # symlink under the content root cannot reach a private role either.
        if not servable_path(self.root_abs, target):
            self.send_response(404)
            self.end_headers()
            self._write_body(b"not found")
            return
        name = norm or "index.html"
        repo_rel = f"{mount_rel}/{name}" if mount_rel else name
        mount = resolved_under_root(root_abs, mount_root)

        def place(candidate: str) -> str | int:
            return served_location(root_abs, mount, candidate)

        real = place(target)
        if isinstance(real, str) and os.path.isdir(real):
            real = place(os.path.join(real, "index.html"))
        if real == 403 and claimed:
            # A claimed spelling is judged by that spelling. A manifest that cannot be
            # read, or anything that fails here, leaves the mount's refusal.
            claimed_page: str | None = None
            try:
                manifest = self._load()
                if manifest is not None:
                    claimed_page = resolved_profile_page(root_abs, manifest, repo_rel)
            except Exception:  # noqa: BLE001, S110 - the mount's refusal
                pass
            if claimed_page is not None:
                self._serve_text("text/markdown; charset=utf-8", claimed_page)
                return
        if not isinstance(real, str):
            self.send_response(real)
            self.end_headers()
            self._write_body(b"forbidden" if real == 403 else b"not found")
            return
        try:
            with open(real, "rb") as fh:
                body = fh.read()
        except OSError:
            self.send_response(404)
            self.end_headers()
            self._write_body(b"not found")
            return
        page = _served_profile_page(root_abs, self._load, real, body, repo_rel)
        if page is not None:
            self._serve_text("text/markdown; charset=utf-8", page)
            return
        ext = os.path.splitext(real)[1].lower()
        ct = CONTENT_TYPES.get(ext, "application/octet-stream")
        if inert and ext in ACTIVE_EXTENSIONS:
            ct = "text/plain; charset=utf-8"
        self.send_response(200)
        self.send_header("content-type", ct)
        self.end_headers()
        self._write_body(body)

    def _serve_text(self, content_type: str, body: str) -> None:
        self.send_response(200)
        self.send_header("content-type", content_type)
        self.end_headers()
        self._write_body(text_bytes(body))

    @classmethod
    def _tree_fingerprint(cls) -> str:
        """One stat pass over leji.json, every markdown file the live route list walks
        under the content root, and every ``agents``-bound profile path, each keyed by
        its location and by what stands there (paths, mtimes, sizes, no content reads). That
        covers every input of the route list, whose walk is wider than the sidebar's,
        and of the sidebar with it. The walk skips dot entries, so the viewer's own
        artifacts never invalidate the cache."""
        parts: list[str] = []
        root_abs = cls.root_abs

        # The metadata of a location the route walk gave, read without following anything.
        def meta(loc: str) -> str:
            try:
                st = os.lstat(loc)
                return f"{st.st_mtime_ns}\x00{st.st_size}"
            except OSError:
                return "gone"

        # A path the layer spells (the manifest, a bound profile), which may be a link, is
        # keyed as a listed name is: by its spelling, the location the walk from the root
        # gives it, what stands there, and its own entry's metadata, so a link retargeted
        # between two files alike in size and mtime still changes the key. A spelling the
        # walk cannot place, such as a link that leaves the root, reads as gone.
        def add(rel: str) -> None:
            try:
                spelled = str(rooted(root_abs, rel))
                loc = resolved_under_root(root_abs, spelled)
                parent = resolved_under_root(root_abs, os.path.dirname(spelled))
                if loc is None or parent is None:
                    raise FileNotFoundError(spelled)
                own = str(rooted(parent, os.path.basename(spelled)))
                parts.append("\x00".join([rel, loc, meta(loc), meta(own)]))
            except Exception:  # noqa: BLE001 - a spelling the walk cannot place
                parts.append(f"{rel}\x00gone")

        add("leji.json")
        manifest = load_manifest(cls.root_abs).manifest
        if manifest is not None:
            # Each listed name is keyed by where it is served from as well as by what
            # stands there, and a link by its own metadata too, so a link retargeted
            # between two files alike in size and mtime still changes the key.
            entries, capped = walk_live_routes(cls.root_abs, manifest)
            for e in entries:
                part = [join_under_root(manifest["rootPath"], e.rel), e.loc, meta(e.loc)]
                if e.link is not None:
                    part.append(meta(e.link))
                parts.append("\x00".join(part))
            if capped:
                parts.append("capped")
            for bound in (manifest.get("agents") or {}).values():
                add(bound)
        return "\n".join(parts)

    @classmethod
    def _refresh_cache(cls, key: str) -> dict | None:
        """Rebuild the live cache for key; None when the manifest is missing or
        the tree will not index cleanly (callers then fall back to the generated
        artifact). The manifest and entries ride along, so the overview map is a
        projection of this same generation rather than a second one."""
        load = load_manifest(cls.root_abs)
        if load.manifest is None:
            return None
        idx = generate_index(cls.root_abs, load.manifest)
        if any(f.severity == "error" for f in idx.findings):
            return None
        entries = (idx.index or {}).get("entries", [])
        body = _assemble_sidebar(cls.root_abs, load.manifest, entries, [])
        routes = enumerate_live_routes(cls.root_abs, load.manifest)
        cache = {
            "key": key,
            "body": body,
            "index_json": serialize_index(idx.index) if idx.index is not None else None,
            # None when the live route walk reached its cap: the route then has no list.
            "routes_json": build_routes_json(routes) if routes is not None else None,
            "manifest": load.manifest,
            "entries": entries,
        }
        cls._cache = cache
        return cache

    @classmethod
    def _live_index(cls) -> dict | None:
        """One live index generation behind every generated route, cached by the same
        fingerprint: the sidebar, the served context index, the route list, and the
        overview map are projections of ONE tree state, never of four. None when the layer
        cannot be indexed right now (no manifest, an error finding, or a generator that
        raised), which is each route's cue to fall back."""
        try:
            with cls._cache_lock:
                key = cls._tree_fingerprint()
                cache = cls._cache
                if cache is None or cache["key"] != key:
                    cache = cls._refresh_cache(key)
                return cache
        except Exception:  # noqa: BLE001 - a tree that cannot be walked is a fallback
            return None

    @classmethod
    def _within_content(cls, resolved: str) -> bool:
        """True when a RESOLVED path lies under the content mount."""
        return resolved.startswith(cls.content_real + os.sep)

    def _serve_overview(self) -> None:
        """The overview homepage, rendered: see the route's comment for why every check
        is bound to the verified target rather than to a path resolved beforehand."""
        root_abs = self.root_abs
        abs_path = os.path.join(self.content_abs, OVERVIEW_REL)
        # By name first, exactly as _serve_from does, before anything is resolved.
        if not servable_path(self.root_abs, abs_path):
            self.send_response(404)
            self.end_headers()
            self._write_body(b"not found")
            return
        # The overview is walked from the root before anything is opened: a path the walk
        # cannot place inside the root is forbidden, decided here and never by the shape
        # of the open's answer.
        if resolved_under_root(root_abs, abs_path) is None:
            self.send_response(403)
            self.end_headers()
            self._write_body(b"forbidden")
            return
        source: bytes | None = None
        landed: str | None = None
        try:
            src = open_verified_source(
                abs_path,
                lambda resolved: (
                    self._within_content(resolved)
                    and servable_path(self.root_abs, resolved)
                    and writable_target(self.root_abs, resolved, None).ok
                ),
                resolve=lambda p: resolved_under_root(root_abs, p),
            )
            landed = src.real
            if src.fd is not None:
                try:
                    source = read_all(src.fd)
                finally:
                    os.close(src.fd)
        except OSError:
            source = None
        if source is None:
            # The refusal names where the source resolves NOW: outside the content mount
            # is the mount's own answer (403), and everything else (a private role, a
            # directory, an absent or unresolvable entry) is a plain miss.
            outside = landed is not None and not self._within_content(landed)
            self.send_response(403 if outside else 404)
            self.end_headers()
            self._write_body(b"forbidden" if outside else b"not found")
            return
        # A start page that declares `inherits` is never sent as authored unless it is no
        # profile of the layer: the verified bytes are judged by `_served_profile_page`
        # after every check and refusal here, before the map is rendered.
        repo_rel = f"{self.base}/{OVERVIEW_REL}" if self.base else OVERVIEW_REL
        page = _served_profile_page(root_abs, self._load, str(landed), source, repo_rel)
        if page is not None:
            self._serve_text("text/markdown; charset=utf-8", page)
            return
        # A live generation that fails outright (an unreadable content root, an invalid
        # manifest, a document the walk cannot read) serves the last map that did
        # generate; before the first one ever did, the source bytes as they are. A
        # source without markers is served unchanged whatever the index says.
        cache = self._live_index()
        cls = type(self)
        with cls._cache_lock:
            if cache is not None:
                cls._last_good = (cache["manifest"], cache["entries"])
            layer_map = cls._last_good
        body = source
        if layer_map is not None:
            # `errors="replace"` because Node's Buffer.toString('utf8') substitutes
            # rather than throwing: an overview.md that is not valid UTF-8 renders the
            # same way in all three SDKs instead of failing the request here.
            rendered = render_overview(
                source.decode("utf-8", errors="replace"), layer_map[0], layer_map[1]
            )
            if rendered.markers_found:
                body = text_bytes(rendered.text)
        self.send_response(200)
        self.send_header("content-type", "text/markdown; charset=utf-8")
        self.end_headers()
        self._write_body(body)

    def do_GET(self) -> None:
        from urllib.parse import unquote, urlsplit

        try:
            self._do_get_inner(unquote, urlsplit)
        finally:
            if self.access_log is not None:
                log = type(self).access_log
                if log is not None:
                    # The method and request target are attacker-controlled bytes;
                    # sanitized so terminal escapes never reach the operator's
                    # console. Node's parser rejects them outright and Go re-encodes
                    # the target, so this is the Python leg of the same guarantee.
                    log(f"{_log_safe(self.command)} {_log_safe(self.path)} {self._status_code}")

    # HEAD answers exactly like GET with the body suppressed (see _write_body), the
    # way the Node and Go servers do; the default handler would 501 instead.
    def do_HEAD(self) -> None:
        self.do_GET()

    def _do_get_inner(self, unquote, urlsplit) -> None:
        # One handler instance serves every request on a kept-alive connection, so
        # the per-response policy starts from the shell default each time.
        self._csp = CSP_CHROME
        # Loopback binding alone does not stop DNS rebinding: a hostile page whose
        # name resolves to 127.0.0.1 reaches this server with its own Host. Only the
        # loopback names the viewer is actually addressed by are answered. The port is
        # deliberately not part of the test: a rebound request carries the right port
        # anyway, so matching it adds nothing. Don't "fix" this by checking it.
        if not _loopback_host(self.headers.get("Host")):
            self.send_response(403)
            self.end_headers()
            self._write_body(b"forbidden")
            return
        try:
            # A malformed percent-encoding throws; answer 400 rather than crash. A
            # `%` not followed by two hex digits is malformed too: Node's
            # decodeURIComponent and Go's PathUnescape both reject it, while Python's
            # unquote passes it through as a literal, so it is rejected explicitly.
            raw_path = urlsplit(self.path).path
            if _BAD_PERCENT_RE.search(raw_path):
                raise ValueError("malformed percent-encoding")
            url_path = unquote(raw_path, errors="strict")
        except (ValueError, UnicodeDecodeError):
            self.send_response(400)
            self.end_headers()
            self._write_body(b"bad request")
            return
        rel = _url_path_to_rel(url_path)
        # The content mount serves the layer's own files; they get the inert policy.
        if rel == "content" or rel.startswith("content/"):
            self._csp = CSP_CONTENT
        # Refuse any dotfile or VCS-internal segment in the REQUEST path: the .leji
        # viewer dir is reached only through the mounts below, never by direct URL.
        for seg in re.split(r"[/\\]", rel):
            if seg == ".git" or (seg.startswith(".") and seg not in (".", "")):
                self.send_response(404)
                self.end_headers()
                self._write_body(b"not found")
                return
        # The generated sidebar lives in the viewer dir but is served as if at the
        # content root, so Docsify's basePath /content/ + _sidebar alias resolve it.
        # Docsify fetches it once per page load, so it is rebuilt from the live tree
        # on every request: a long-running server never shows a deleted or moved
        # document. When the tree is mid-edit and will not index cleanly, fall back
        # to the last generated artifact rather than failing the dashboard.
        if rel == "content/_sidebar.md":
            cache = self._live_index()
            if cache is not None:
                self._serve_text("text/markdown; charset=utf-8", cache["body"])
                return
            self._serve_from(self.viewer_abs, VIEWER_REL, "_sidebar.md")
            return
        # The route list the boot script reads before each document fetch: the live list,
        # from the sidebar's own generation so the two never disagree about what exists,
        # or computed from the manifest when the tree will not index. Never the generated
        # file, which is the export's list and leaves out the pages this server serves
        # through a link. With no list to give (the manifest cannot be read, the walk
        # fails, or it reached its cap) the answer is 503, which the boot script reads as
        # no list, letting every route through for that navigation.
        if rel == f"content/{ROUTES_REL}":
            routes_json: str | None = None
            cache = self._live_index()
            if cache is not None:
                routes_json = cache["routes_json"]
            else:
                try:
                    manifest = load_manifest(self.root_abs).manifest
                    routes = (
                        enumerate_live_routes(self.root_abs, manifest)
                        if manifest is not None
                        else None
                    )
                    if routes is not None:
                        routes_json = build_routes_json(routes)
                except Exception:  # noqa: BLE001, S110 - no list
                    pass
            if routes_json is None:
                self.send_response(503)
                self.send_header("content-type", "text/plain; charset=utf-8")
                self.end_headers()
                self._write_body(b"unavailable")
                return
            self._serve_text("application/json; charset=utf-8", routes_json)
            return
        # The stored context index is served live (same fingerprint cache as the
        # sidebar), so per-page classification badges never disagree with the tree.
        if rel.startswith("content/"):
            try:
                load = load_manifest(self.root_abs)
                idx_rel = (
                    _relative_to_root(
                        effective_index_path(load.manifest), load.manifest["rootPath"]
                    )
                    if load.manifest is not None
                    else None
                )
                if (
                    load.manifest is not None
                    and idx_rel is not None
                    and rel == f"content/{idx_rel}"
                ):
                    cache = self._live_index()
                    if cache is not None and cache["index_json"] is not None:
                        self._serve_text("application/json; charset=utf-8", cache["index_json"])
                        return
            except Exception:  # noqa: BLE001, S110 - fall through to the stored artifact
                pass
        # The generated Manifest, Decisions, and not-found pages live in the viewer dir
        # (gitignored chrome) but are fetched under the content root, like _sidebar.md.
        # Reserved underscore names; served from the last generation, so a layer that
        # generated no Decisions page 404s here.
        if rel in ("content/_manifest.md", f"content/{DECISIONS_REL}", f"content/{NOT_FOUND_REL}"):
            self._serve_from(self.viewer_abs, VIEWER_REL, rel[len("content/") :])
            return
        # The overview homepage is served RENDERED: the source bytes with the layer map
        # substituted between the author's markers, so the counts a reader sees are the
        # ones the tree has right now and the committed file is never rewritten to say
        # so. The route is a content route first: it makes every check _serve_from makes
        # on this path, with the same answers, plus the generation guards (repository
        # containment, no private `.leji/` role), because this is the one content path
        # the tool also writes.
        #
        # EVERY one of those checks is bound to the VERIFIED target, not to a path
        # resolved beforehand: the guarded read judges the resolved location, opens it,
        # proves the descriptor is that same regular file, and the bytes come from that
        # descriptor. A pre-read realpath plus a separate read leaves the window this
        # closes: a link swapped in between resolves somewhere else (inside the
        # repository, outside the content mount) and the read follows it past a check
        # that judged the old target.
        if rel == f"content/{OVERVIEW_REL}":
            self._serve_overview()
            return
        if rel == "content" or rel.startswith("content/"):
            sub = "" if rel == "content" else rel[len("content/") :]
            self._serve_from(self.content_abs, self.base, sub, inert=True, claimed=True)
            return
        # Everything else (`/`, /index.html, /assets/*) is viewer chrome.
        self._serve_from(self.viewer_abs, VIEWER_REL, rel)


def serve_viewer(
    root: str,
    port: int,
    root_rel: str = "",
    log: Callable[[str], None] | None = None,
    entries: list[dict] | None = None,
) -> ThreadingHTTPServer:
    """Serve the viewer at the web root, bound to 127.0.0.1 (local preview, never
    hosting). Two virtual mounts and nothing else (the servable roots): chrome
    (`.leji/viewer/`) at `/`, the layer's markdown (rootPath/) under `/content/`.
    Everything else under `.leji/` is denied by name, so the private roles are
    unreachable however the request is spelled and whatever a symlink under the
    content root points at. `log`, when set, receives one terse access-log line per
    request. Caller runs serve_forever() / shutdown().

    `entries` is an index snapshot for the initial layer map: a caller that has just
    generated the viewer hands over what it projected, and a caller that passes none
    gets one live generation at startup instead."""
    root_abs = guard_root(root)
    base = strip_slash(root_rel)
    content_abs = str(rooted(root_abs, base)) if base and base != "." else root_abs
    # The content mount as it really is on disk: the boundary a resolved source is judged
    # against has to be a location itself, or a symlinked `rootPath` component would put
    # every legitimate document outside its own mount. The CLI passes a schema-validated
    # rootPath, but a direct SDK caller could pass an escaping root_rel (e.g. ".."); refuse
    # to mount content outside the layer root.
    content_real = resolved_under_root(root_abs, content_abs)
    if content_real is None:
        raise ValueError(f'viewer root "{root_rel}" escapes the layer root')
    viewer_abs = role_abs(root_abs, VIEWER_REL)
    handler_cls: type[_SafeViewerHandler] = type(
        "_BoundSafeViewerHandler",
        (_SafeViewerHandler,),
        {
            "root_abs": root_abs,
            "base": base if base != "." else "",
            "content_abs": content_abs,
            "viewer_abs": viewer_abs,
            "content_real": content_real,
            "access_log": staticmethod(log) if log is not None else None,
            "_cache": None,
            "_cache_lock": threading.Lock(),
            "_last_good": None,
        },
    )
    # The initial layer map, by the same generation the sidebar route makes per fetch,
    # unless the caller handed over the snapshot its own generation just produced.
    if entries is None:
        cache = handler_cls._live_index()
        if cache is not None:
            handler_cls._last_good = (cache["manifest"], cache["entries"])
    else:
        load = load_manifest(root_abs)
        if load.manifest is not None:
            handler_cls._last_good = (load.manifest, entries)
    return ThreadingHTTPServer(("127.0.0.1", port), handler_cls)


def open_browser(url: str) -> None:
    """Best-effort open of url in the default browser (--open / `leji view`). Never
    raises or blocks: opening is a convenience, not part of serving. Mirrors the Node
    opener (open / cmd start / xdg-open), spawned detached."""
    import subprocess
    import sys

    if sys.platform == "darwin":
        cmd = ["open", url]
    elif sys.platform.startswith("win"):
        cmd = ["cmd", "/c", "start", "", url]
    else:
        cmd = ["xdg-open", url]
    try:
        subprocess.Popen(  # fixed opener, url is local
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError:
        pass  # opening the browser is best-effort
