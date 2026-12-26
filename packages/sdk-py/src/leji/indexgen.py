"""Context index generation, currency checking, and serialization."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import posixpath
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, NoReturn

from .diskname import shown_name
from .findings import Finding
from .fsx import (
    StoredPlace,
    guard_root,
    private_paths,
    resolved_within_root,
    rooted,
    stored_places,
    verified_target_read,
    write_file_guarded,
)
from .gitutil import git_last_modified, git_toplevel
from .horizon import read_review_after
from .layer import duplicate_id_findings, scan_categories
from .manifest import Manifest, effective_index_path
from .schemas import SDK_VERSION, SUPPORTED_LINES, schema_errors

ID_PATTERN = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")

ENTRY_KEY_ORDER = [
    "id",
    "path",
    "title",
    "category",
    "kind",
    "date",
    "summary",
    "tags",
    "owners",
    "lastModified",
    "contentHash",
    "freshness",
    "links",
]

# The keys of a mount record, in the order the index writes them: the keys the index
# schema defines, in the Node SDK's order. serialize_index writes only the keys listed
# here, so a key the record carries and this list lacks never reaches the index.
MOUNT_KEY_ORDER = [
    "name",
    "source",
    "pin",
    "trackingRef",
    "owner",
    "role",
    "categories",
    "topics",
    "requiredWhen",
]

_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# The characters JavaScript's String.prototype.trim strips and its \s matches
# (WhiteSpace and LineTerminator), so a title or a label is the same string whichever
# SDK produced it. Python's own str.strip and \s cover a different set (U+0085 in,
# U+FEFF out), and its re breaks lines only at U+000A where JavaScript also breaks at
# U+000D, U+2028 and U+2029.
JS_WHITESPACE = (
    "\t\n\x0b\x0c\r \xa0"
    + "\u1680"
    + "".join(chr(c) for c in range(0x2000, 0x200B))
    + "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_JS_LINE_TERMINATORS = "\n\r\u2028\u2029"
_JS_SEPARATOR = "".join(c for c in JS_WHITESPACE if c not in _JS_LINE_TERMINATORS)

# A line that is `#`, then whitespace that is not a line terminator, then text whose
# first character is not whitespace, read to the end of that line: the Node SDK's
# /^#[^\S\n\r\u2028\u2029]+(\S.*)$/m spelled with the sets above.
_FIRST_HEADING_RE = re.compile(
    r"(?:^|(?<=["
    + re.escape(_JS_LINE_TERMINATORS)
    + r"]))#["
    + re.escape(_JS_SEPARATOR)
    + r"]+([^"
    + re.escape(JS_WHITESPACE)
    + r"][^"
    + re.escape(_JS_LINE_TERMINATORS)
    + r"]*)"
)


@dataclass
class IndexResult:
    index: dict | None
    findings: list[Finding]
    stale: bool | None = None


def _slugify(stem: str) -> str:
    return re.sub(r"^-+|-+$", "", re.sub(r"[^a-z0-9]+", "-", stem.lower()))


def _js_trim(s: str) -> str:
    """JavaScript ``String.prototype.trim``."""
    return s.strip(JS_WHITESPACE)


def first_heading(body: str) -> str | None:
    """The document's first heading, trimmed, or None when it has none. A `#` line with
    nothing after it is not a heading, so the next qualifying line decides, and what this
    returns is never empty."""
    m = _FIRST_HEADING_RE.search(body)
    return _js_trim(m.group(1)) if m else None


def _crlf_as_lf(data: bytes) -> bytes:
    """A document's bytes as its content hash takes them: each CRLF read as LF. A
    checkout that converts line endings hands back with CRLF a document committed with
    LF, and it is the same document, so it has to hash the same on every checkout. Only
    the pair is read this way: a carriage return with no line feed directly after it
    stays, and so does every other byte. The bytes are never decoded."""
    return data.replace(b"\r\n", b"\n")


def _sha16(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()[:16]


def _content_hash(root: str, rel_path: str) -> tuple[str, str]:
    """The content hash the index stores, and the hash of the bytes exactly as read,
    which only the carry across a move matches (see generate_index)."""
    data = rooted(root, rel_path).read_bytes()
    lf = _crlf_as_lf(data)
    digest = _sha16(lf)
    return digest, (digest if len(lf) == len(data) else _sha16(data))


def _str(v: Any) -> str | None:
    return v if isinstance(v, str) and v != "" else None


def _str_array(v: Any) -> list[str] | None:
    if not isinstance(v, list):
        return None
    out = [x for x in v if isinstance(x, str)]
    return out or None


def _stored_index_bytes(root: str, rel: str) -> bytes | None:
    """The stored index at ``rel`` as :func:`load_stored_index` reads it, or None when there
    is none this run can act on."""
    root_real = guard_root(root)
    read = verified_target_read(root_real, str(rooted(root_real, rel)), None)
    return read.data if read.status == "regular" else None


def load_stored_index(root: str, manifest: Manifest) -> dict | None:
    """The stored index, or None when there is none this run can act on. Read through
    the verified read, not by pathname: generation carries ids out of these bytes into
    the index it writes back to this same path, so the file that was judged must be
    the file that is read. Absent, unparsable, or a standing entry that cannot be
    verified all mean "no stored index": nothing is carried, and the write chokepoint
    judges the destination again on its own."""
    stored = _stored_index_bytes(root, effective_index_path(manifest))
    if stored is None:
        return None
    try:
        data = json.loads(stored.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _no_constant(name: str) -> NoReturn:
    raise ValueError(f"{name} is not JSON")


def index_bytes_list_private(
    root: str, data: bytes, load: Callable[[], Manifest | None]
) -> StoredPlace | None:
    """Whether a stored index, given as its bytes, has an entry whose path leads into leji's
    private folder and is not one the layer indexes today, which no layer does when ``load``
    gives no manifest: None when it has none. ``unknown`` when it has one whose path could not
    be looked up, so what stands there has to be opened first, whatever its other entries are.
    ``entries`` that is not a list holds no entry, and an element
    that is not an object is passed over: the index is asked for its paths here, and is not
    judged otherwise. So it is read as the Node SDK reads it: a byte that is no UTF-8 is
    replaced, a number of any size is one, and ``NaN`` and ``Infinity`` are not JSON. An
    index nested deeper than this runtime reads cannot be asked, and counts as one that has
    such an entry."""
    try:
        text = data.decode("utf-8", errors="replace")
        stored = json.loads(text, parse_int=float, parse_constant=_no_constant)
    except ValueError:
        return None
    except RecursionError:
        return "private"
    entries = stored.get("entries") if isinstance(stored, dict) else None
    if not isinstance(entries, list):
        return None
    placed = stored_places(root)
    paths = [e.get("path") for e in entries if isinstance(e, dict)]
    listed = {p: place for p in paths if isinstance(p, str) and (place := placed(p)) is not None}
    if not listed:
        return None
    manifest = load()
    docs = [] if manifest is None else scan_categories(root, manifest).docs
    indexed = {shown_name(doc.rel_path) for doc in docs}
    left = {place for p, place in listed.items() if p not in indexed}
    if not left:
        return None
    return "unknown" if "unknown" in left else "private"


def stored_index_lists_private(
    root: str, manifest: Manifest, rel: str | None = None
) -> StoredPlace | None:
    """The question of :func:`index_bytes_list_private`, of the index ``leji export`` would
    carry: the declared one, or the file at ``rel``, which the caller found to be that one."""
    data = _stored_index_bytes(root, effective_index_path(manifest) if rel is None else rel)
    return None if data is None else index_bytes_list_private(root, data, lambda: manifest)


def generate_index(root: str, manifest: Manifest) -> IndexResult:
    """Generate the context index from the tree.

    Id stability, in priority order: document frontmatter ``id``, the stored
    index's id for the same path, the stored id of the one entry whose path is
    gone that this document's content matches, when no other document's content
    matches that entry alone (a pure move), then a filename slug, de-collided
    with the parent directory and then a number against the ids already given
    and every id not taken from a file name.
    """
    findings: list[Finding] = []
    scan = scan_categories(root, manifest)
    findings.extend(scan.findings)
    docs = scan.docs
    stored = load_stored_index(root, manifest)
    current_paths = {d.rel_path for d in docs}
    stored_by_path: dict[str, dict] = {}
    # A document at a new path may take the id of a stored entry whose path is gone,
    # when it holds that entry's content: a pure move. An entry whose path is still in
    # the context layer keeps its id there, so it is never a candidate, and a copy gets
    # an id of its own. An entry whose path is private is passed over, since an earlier
    # release may have read it there: no document in the scan is at its path, it is no
    # candidate for one that holds its content, and no finding names it.
    vanished: list[dict] = []
    vanished_by_hash: dict[str, list[dict]] = {}
    is_private = private_paths(root, stored=True)
    for stored_entry in (stored or {}).get("entries", []):
        stored_path = stored_entry.get("path", "")
        stored_by_path[stored_path] = stored_entry
        if stored_path in current_paths or (
            isinstance(stored_path, str) and is_private(stored_path)
        ):
            continue
        vanished.append(stored_entry)
        if stored_entry.get("contentHash"):
            vanished_by_hash.setdefault(stored_entry["contentHash"], []).append(stored_entry)
    # A document matches a gone entry by its hash, or by the hash of its bytes as read,
    # the hash earlier releases stored for a document that had CRLF. Neither match wins:
    # a document whose content matches two gone entries is ambiguous, and so is one gone
    # entry that two documents would each take, so neither is carried. Every document is
    # matched before any id is given, so the answer does not depend on the order the
    # documents come in. A stored entry is a dict, which is not hashable, so the set and
    # the count key on the parsed entry's id(), which lives for the whole call.
    hashes = [_content_hash(root, d.rel_path) for d in docs]
    moved_from: list[dict | None] = []
    for doc, (digest, raw) in zip(docs, hashes, strict=True):
        found = {id(e): e for e in vanished_by_hash.get(digest, []) + vanished_by_hash.get(raw, [])}
        alone = not stored_by_path.get(doc.rel_path) and len(found) == 1
        moved_from.append(next(iter(found.values())) if alone else None)
    claims: dict[int, int] = {}
    for moved in moved_from:
        if moved is not None:
            claims[id(moved)] = claims.get(id(moved), 0) + 1
    # Every id that is not taken from a file name is known before any id is given: a
    # frontmatter `id`, the stored id at a document's own path, and the id the carry
    # gives. They are reserved, so a document that takes its file name's id never takes
    # one another document holds, whichever of the two comes first.
    reserved: set[str] = set()
    for doc, moved in zip(docs, moved_from, strict=True):
        sole = moved if moved is not None and claims[id(moved)] == 1 else None
        carried = stored_by_path.get(doc.rel_path) or sole
        held = _str((doc.frontmatter or {}).get("id")) or _str((carried or {}).get("id"))
        if held:
            reserved.add(held)

    in_git = git_toplevel(root) is not None
    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    used: dict[str, str] = {}
    entries: list[dict] = []

    for doc, (content_hash, _raw), moved in zip(docs, hashes, moved_from, strict=True):
        fm = doc.frontmatter or {}
        sole = moved if moved is not None and claims[id(moved)] == 1 else None
        carried = stored_by_path.get(doc.rel_path) or sole

        entry_id = _str(fm.get("id")) or (carried or {}).get("id")
        if not entry_id:
            stem = posixpath.basename(doc.rel_path).removesuffix(".md")
            entry_id = _slugify(stem)
            # A file-name id gives way to an id already given and to one reserved above.
            if entry_id in used or entry_id in reserved:
                parent = _slugify(posixpath.basename(posixpath.dirname(doc.rel_path)))
                entry_id = f"{parent}-{entry_id}" if parent else entry_id
            candidate, n = entry_id, 2
            while candidate in used or candidate in reserved:
                candidate = f"{entry_id}-{n}"
                n += 1
            entry_id = candidate
        if not ID_PATTERN.fullmatch(entry_id):
            findings.append(
                Finding(
                    "id-pattern",
                    "error",
                    f'derived id "{entry_id}" is not lowercase-hyphen',
                    doc.rel_path,
                )
            )
        if entry_id in used:
            findings.append(
                Finding(
                    "id-duplicate",
                    "error",
                    f'index id "{entry_id}" already used by {used[entry_id]}',
                    doc.rel_path,
                )
            )
        used[entry_id] = doc.rel_path

        entry: dict = {
            "id": entry_id,
            "path": doc.rel_path,
            "title": _str(fm.get("title"))
            or first_heading(doc.body)
            or posixpath.basename(doc.rel_path).removesuffix(".md")
            or posixpath.basename(doc.rel_path),
            "category": doc.category,
            "kind": doc.kind,
        }
        if doc.kind == "record":
            # A record's date comes only from explicit, valid frontmatter; nothing
            # is scraped from prose or filename conventions.
            date = _str(fm.get("date"))
            if date and _DATE.fullmatch(date):
                entry["date"] = date
        summary = _str(fm.get("summary")) or (carried or {}).get("summary")
        if summary:
            entry["summary"] = summary
        tags = _str_array(fm.get("tags"))
        if tags:
            entry["tags"] = tags
        owners = _str_array(fm.get("owners"))
        if owners:
            entry["owners"] = owners
        entry["lastModified"] = (git_last_modified(root, doc.rel_path) if in_git else None) or today
        entry["contentHash"] = content_hash
        _, review_after = read_review_after(fm)
        if review_after:
            entry["freshness"] = {"reviewAfter": review_after}
        links = _str_array(fm.get("links"))
        if links:
            entry["links"] = links
        entries.append(entry)

    # Id churn: a stored id whose path is gone and that did not reappear has vanished: its
    # document was removed, or moved with no frontmatter id and not carried, because its
    # content, as it is and with each CRLF read as LF, matched no gone entry, or more than
    # one, or another moved document matched that entry alone. Inbound references to the
    # old id now dangle; warn so it is caught, not silent. A frontmatter id makes ids
    # move-proof.
    new_ids = {e["id"] for e in entries}
    for stored_entry in vanished:
        p = stored_entry.get("path", "")
        sid = stored_entry.get("id", "")
        if sid not in new_ids:
            findings.append(
                Finding(
                    "id-vanished",
                    "warning",
                    f'stored id "{sid}" (was {p}) did not reappear; references to it now dangle. '
                    "Declare a frontmatter id to keep ids stable across moves.",
                    p,
                )
            )

    mounts: list[dict] = []
    federation = manifest.get("federation") or {}
    for mt in federation.get("mounts") or []:
        rec: dict = {"name": mt["name"], "source": mt["source"], "pin": mt["pin"]}
        if mt.get("trackingRef"):
            rec["trackingRef"] = mt["trackingRef"]
        rec["owner"] = mt["owner"]
        if mt.get("role"):
            rec["role"] = mt["role"]
        if mt.get("categories"):
            rec["categories"] = mt["categories"]
        if mt.get("topics"):
            rec["topics"] = mt["topics"]
        if mt.get("requiredWhen"):
            rec["requiredWhen"] = mt["requiredWhen"]
        mounts.append(rec)

    index = {
        "$schema": "https://leji.org/schemas/v1.0/context-index.schema.json",
        "schemaVersion": "1.0",
        "generatedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        "generator": {"name": "leji", "version": SDK_VERSION},
        "rootPath": manifest["rootPath"],
        "entries": entries,
    }
    if mounts:
        index["mounts"] = mounts
    return IndexResult(index=index, findings=findings)


def _comparable(entry: dict) -> dict:
    """Currency-comparison view of an entry; volatile fields excluded."""
    return {k: v for k, v in entry.items() if k != "lastModified"}


def _stable_stringify(value: object) -> str:
    """Key-order-insensitive serialization, mirrored by the Node SDK. A name read from
    disk is serialized as the index writes it."""
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return shown_name(text)


def check_index(root: str, manifest: Manifest) -> IndexResult:
    """Check the stored index against a regeneration.

    ``generatedAt``, ``generator``, and ``lastModified`` are excluded from the
    comparison: content drift is what ``contentHash`` catches deterministically.
    """
    rel = effective_index_path(manifest)
    findings: list[Finding] = []
    # Containment first: an index linked out of the tree is the escape even when its
    # target is missing, never an index to regenerate in place.
    if not resolved_within_root(root, rooted(root, rel)):
        findings.append(
            Finding(
                "artifact-parse", "error", f"artifact {rel} resolves outside the layer root", rel
            )
        )
        return IndexResult(index=None, findings=findings, stale=True)
    if not rooted(root, rel).is_file():
        findings.append(
            Finding(
                "index-required",
                "error",
                f"index {rel} does not exist; run `leji index`",
                rel,
            )
        )
        return IndexResult(index=None, findings=findings, stale=True)

    stored = load_stored_index(root, manifest)
    if stored is None:
        findings.append(Finding("artifact-parse", "error", "stored index is not valid JSON", rel))
        return IndexResult(index=None, findings=findings, stale=True)
    for err in schema_errors("context-index", stored):
        findings.append(Finding("artifact-schema", "error", err, rel))
    stored_version = stored.get("schemaVersion")
    if isinstance(stored_version, str) and stored_version not in SUPPORTED_LINES:
        findings.append(
            Finding(
                "schema-version",
                "error",
                f'schemaVersion "{stored_version}" is not supported by this SDK',
                rel,
            )
        )
    if findings:
        return IndexResult(index=stored, findings=findings, stale=True)

    regen = generate_index(root, manifest)
    assert regen.index is not None  # generate_index always produces an index
    # A regeneration that itself errors (missing/malformed index file, a
    # category-conflict, a dangling entry) means the tree cannot be indexed
    # cleanly, so the stored index cannot be current: fail rather than compare a
    # partial regen against it and falsely pass.
    regen_errors = [f for f in regen.findings if f.severity == "error"]
    if regen_errors:
        findings.extend(regen_errors)
        return IndexResult(index=stored, findings=findings, stale=True)
    # Both sides in the order of the path as the index shows it, stably, so two names
    # shown alike keep the order they were written in.
    want = _stable_stringify(
        {
            "rootPath": regen.index["rootPath"],
            "entries": [
                _comparable(e)
                for e in sorted(regen.index["entries"], key=lambda e: shown_name(e["path"]))
            ],
            "mounts": regen.index.get("mounts", []),
        }
    )
    got = _stable_stringify(
        {
            "rootPath": stored.get("rootPath"),
            "entries": [
                _comparable(e)
                for e in sorted(stored.get("entries", []), key=lambda e: e.get("path", ""))
            ],
            "mounts": stored.get("mounts", []),
        }
    )
    if want != got:
        want_paths = {e["path"] for e in regen.index["entries"]}
        got_paths = {e.get("path") for e in stored.get("entries", [])}
        missing = len(want_paths - got_paths)
        extra = len(got_paths - want_paths)
        detail = (
            f" (missing: {missing}, removed: {extra})"
            if (missing or extra)
            else " (entry content drifted)"
        )
        findings.append(
            Finding(
                "index-stale",
                "error",
                f"index no longer matches the tree{detail}; run `leji index`",
                rel,
            )
        )
        return IndexResult(index=stored, findings=findings, stale=True)
    dup = duplicate_id_findings(
        [(e.get("id"), e.get("path", "")) for e in stored.get("entries", [])], "index"
    )
    return IndexResult(index=stored, findings=[*regen.findings, *dup], stale=False)


def _ordered_mount(m: dict) -> dict:
    out: dict = {}
    for key in MOUNT_KEY_ORDER:
        if key not in m:
            continue
        if key == "owner":
            owner = m["owner"]
            owner_out = {"name": owner["name"]}
            if owner.get("contact") is not None:
                owner_out["contact"] = owner["contact"]
            out["owner"] = owner_out
        else:
            out[key] = m[key]
    return out


def serialize_index(index: dict) -> str:
    """Stable key order, 2-space indent, trailing newline."""
    out = {
        "$schema": index.get("$schema"),
        "schemaVersion": index["schemaVersion"],
        "generatedAt": index["generatedAt"],
        "generator": index.get("generator"),
        "rootPath": index["rootPath"],
        "entries": [{key: e[key] for key in ENTRY_KEY_ORDER if key in e} for e in index["entries"]],
    }
    if index.get("mounts"):
        out["mounts"] = [_ordered_mount(m) for m in index["mounts"]]
    return shown_name(json.dumps(out, indent=2, ensure_ascii=False)) + "\n"


def write_index(root: str, manifest: Manifest) -> IndexResult:
    rel = effective_index_path(manifest)
    result = generate_index(root, manifest)
    # Refuse to write a partial or incorrect index when generation hit a hard
    # error (e.g. category-conflict, index-file-parse, a dangling entry): writing
    # would persist a half-correct artifact that later reads trust.
    if any(f.severity == "error" for f in result.findings):
        return result
    if result.index is not None:
        abs_path = rooted(guard_root(root), rel)
        # Contain before creating any directory: resolved_within_root resolves the
        # nearest existing ancestor, so a symlinked ancestor of this not-yet-existing
        # target is caught before mkdir/write can escape the layer root.
        # The write chokepoint judges the RESOLVED destination immediately before the
        # write, catching a symlinked ancestor before anything is created under it.
        if not write_file_guarded(
            guard_root(root), str(abs_path), None, serialize_index(result.index)
        ).ok:
            return IndexResult(
                index=result.index,
                findings=[
                    *result.findings,
                    Finding(
                        "artifact-parse",
                        "error",
                        f"index path {rel} resolves outside the layer root",
                        rel,
                    ),
                ],
            )
    return result
