"""Shared layer scanning: category docs, agent profiles, decision records."""

from __future__ import annotations

import json
import os
import posixpath
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from .diskname import name_key
from .findings import Finding
from .frontmatter import parse_frontmatter
from .fsx import (
    is_contained,
    private_paths,
    resolved_within_root,
    rooted,
    under_path,
    walk_md,
)
from .indexfile import DOC_KINDS, parse_index_file
from .manifest import (
    CATEGORY_IDS,
    MANIFEST_FILENAME,
    Manifest,
    effective_agent_profiles_path,
    effective_decision_records_path,
)
from .schemas import schema_errors


@dataclass
class ScannedDoc:
    rel_path: str
    category: str
    # The document's resolved kind (winning selector, then frontmatter
    # override; decision-category documents are inherently records).
    kind: str
    frontmatter: dict[str, Any] | None
    body: str
    # The reader's error when the document opens a frontmatter block it refused;
    # `frontmatter` is None beside it. Validation reports it; nothing else reads it.
    frontmatter_error: str | None = None


@dataclass
class ScannedProfile:
    rel_path: str
    frontmatter: dict[str, Any] | None
    # Document body after the frontmatter block; inheritance composes it.
    body: str = ""
    findings: list[Finding] = field(default_factory=list)


@dataclass
class CategoryScan:
    docs: list[ScannedDoc]
    findings: list[Finding]


def excluded_from_categories(manifest: Manifest) -> Callable[[str], bool]:
    """Files validate/index must not treat as category content (layer chrome).
    READMEs are NOT chrome: a directory expansion skips them (repo furniture by
    default), but an explicit file selector governs one deliberately, because in
    real repositories section READMEs are often the section's landing document."""
    profiles_dir = effective_agent_profiles_path(manifest)

    def excluded(rel_path: str) -> bool:
        if rel_path == manifest["bootProfilePath"]:
            return True
        return bool(under_path(rel_path, profiles_dir))

    return excluded


# How a governed document's text is decoded. Bytes that are not UTF-8 are read as U+FFFD,
# one for each maximal invalid sequence, which is what the reference SDK's `utf8` read
# yields: the three SDKs then derive the same text from the same bytes, and a document
# with a stray byte is read, where the strict handler would end the command. A file that
# is valid UTF-8 reads exactly as it does under the strict handler. Nothing read this way is
# written back, and a content hash is taken over the bytes, never this text. The scan
# here, and the validator's and the viewer's reads of a governed document, read with it.
GOVERNED_TEXT_ERRORS = "replace"

_CRLF_NOT_AFTER_CR = re.compile(r"(?<!\r)\r\n")


def governed_newlines(text: str) -> str:
    """A governed document's text, decoded with nothing translated, as its readers take
    it: each CRLF read as LF, except a pair directly after a carriage return, and a
    carriage return with no line feed after it kept. The Node and Go reads hand their
    frontmatter readers the bytes' own text, in which a line ending in a carriage return
    alone ends no fence; this keeps that decision, and a document with no such carriage
    return reads as text mode reads it. A text with no carriage return, and one where no
    CRLF follows a carriage return, are the same rule where it has nothing else to do."""
    if "\r" not in text:
        return text
    if "\r\r\n" not in text:
        return text.replace("\r\n", "\n")
    return _CRLF_NOT_AFTER_CR.sub("\n", text)


def read_governed_text(abs_path: Path) -> str:
    """A governed document's text, decoded as :data:`GOVERNED_TEXT_ERRORS` says, with its
    line endings read as :func:`governed_newlines` reads them."""
    with abs_path.open(encoding="utf-8", errors=GOVERNED_TEXT_ERRORS, newline="") as f:
        return governed_newlines(f.read())


def _read_text_within(root: str, abs_path: Path, *, keep_line_endings: bool = False) -> str | None:
    """Read a file only when it resolves (following symlinks) within the layer
    root; mirrors Node's readTextWithin (returns None on escape or missing).

    Containment is judged first and existence second, the order the link resolver
    already uses, so the trust-boundary idiom reads the same way everywhere. Both
    must pass, so the returned value is unchanged either way.

    Read-side, so it takes the lenient containment form: see
    :func:`~leji.fsx.is_contained` for why this port cannot use the fail-closed one
    here without refusing layers the reference SDK reads.

    The default read is Python's text mode, which turns CRLF and a carriage return
    on its own into a line feed before a caller sees the text. The ``leji-index``
    grammar splits lines on LF alone, so its reader asks for the endings kept: once
    translated, a carriage return inside an entry would end the entry here and in no
    other SDK."""
    if not is_contained(root, abs_path):
        return None
    if not abs_path.is_file():
        return None
    try:
        if keep_line_endings:
            with abs_path.open(encoding="utf-8", errors=GOVERNED_TEXT_ERRORS, newline="") as f:
                return f.read()
        return abs_path.read_text(encoding="utf-8", errors=GOVERNED_TEXT_ERRORS)
    except OSError:
        return None


@dataclass(eq=False)
class _Selector:
    """An index entry as a selector: what it covers, and what the covered documents
    are assigned (category from the manifest's index-file binding, kind from the
    entry's block). Specificity: a direct file selector beats any directory
    selector; between directory selectors, deeper beats shallower."""

    path: str
    category: str
    kind: str
    index_rel: str
    is_file_selector: bool
    depth: int
    # 0-based position of the entry within its index file's authored order (the
    # leji-index blocks concatenated in document order). Curation the viewer
    # renders; resolution never reads it.
    pos: int
    # Markdown paths this selector resolves to.
    covered: list[str]


# JavaScript's Number.MAX_SAFE_INTEGER, the Node SDK's file-selector rank.
_FILE_SELECTOR_RANK = 2**53 - 1


def _rank(s: _Selector) -> int:
    """Ordered specificity rank; higher wins. File selectors outrank every
    directory selector regardless of depth."""
    return _FILE_SELECTOR_RANK if s.is_file_selector else s.depth


def _normalize_entry_path(p: str) -> str:
    """An entry path with ``./`` segments and doubled or trailing slashes folded, so
    two spellings of one path compare equal; case is left as authored. The parser
    has already refused a leading ``/``, a ``..`` segment and a backslash."""
    return posixpath.normpath(p)


def _identity(root: str, rel_path: str) -> tuple[int, int] | None:
    """The file's device and file number, following links, or None when it cannot be
    read. A path the runtime refuses before any call (a NUL, a name the file system
    encoding cannot carry) raises ``ValueError``, and names no file."""
    try:
        st = os.stat(rooted(root, rel_path))
    except (OSError, ValueError):
        return None
    return st.st_dev, st.st_ino


class FileSet:
    """A set of files in the context layer. A path names a file of the set when it equals
    a member's path after ``_normalize_entry_path``'s fold, or is one file with it by
    identity, the ``(st_dev, st_ino)`` pair ``os.path.samestat`` compares. One file can
    reach two scans under spellings the fold does not reach (another letter case or
    Unicode normalization, a link), and the file system that opened both paths is what
    says they are one file."""

    def __init__(self, root: str) -> None:
        self._root = root
        self._paths: set[str] = set()
        self._identities: set[tuple[int, int]] = set()

    def add(self, rel_path: str) -> None:
        self._paths.add(_normalize_entry_path(rel_path))
        ident = _identity(self._root, rel_path)
        if ident is not None:
            self._identities.add(ident)

    def __contains__(self, rel_path: str) -> bool:
        if _normalize_entry_path(rel_path) in self._paths:
            return True
        ident = _identity(self._root, rel_path)
        return ident is not None and ident in self._identities


def entry_standing(root: str, entry_path: str) -> str:
    """The standing of one authored entry, an index entry or a profile's ``requiredRead``
    entry alike: ``escapes``, ``missing``, ``file``, ``directory`` or ``other``. Every
    entry a layer authors is judged in this one order, so the order cannot drift between
    the rules that read them."""
    abs_path = rooted(root, entry_path)
    # Judged once, before any existence or kind test, by both forms of the containment
    # walk: the strict one fails closed on every walk it cannot settle, the lenient one
    # also accepts a walk that stopped inside the root where the existence test below
    # stops at the same place (a loop, a name under a regular file, a name too long). An
    # entry is the escape only when neither form places it inside the root, and a link
    # out of the root fails both.
    try:
        contained = resolved_within_root(root, abs_path) or is_contained(root, abs_path)
    except ValueError:
        # A spelling the runtime cannot hand to the operating system (a NUL) fails
        # closed, as the other two SDKs' resolvers do.
        return "escapes"
    if not contained:
        return "escapes"
    try:
        if not abs_path.exists():
            return "missing"
        if abs_path.is_file():
            return "file"
        if abs_path.is_dir():
            return "directory"
    except OSError:
        # An existence test the filesystem cannot answer (a name too long, a directory
        # the run cannot search) reads as absent, as Python 3.14's pathlib already reads
        # it, so every supported version gives one answer and none ends the command.
        # Containment has already placed the entry inside the root.
        return "missing"
    return "other"


def _left_out_finding(
    declared: str, how: Literal["leads into", "holds a path into"], at: str
) -> Finding:
    """The warning for a declared path whose documents are left out because they are in
    leji's private folder: ``leads into`` it itself, or ``holds a path into`` it."""
    return Finding(
        "index-entry-missing",
        "warning",
        f"{declared} {how} leji's private folder; its documents are left out",
        at,
    )


def _expand_entry(
    root: str,
    index_rel: str,
    entry_path: str,
    is_private: Callable[[str], bool],
    findings: list[Finding],
) -> tuple[list[str], bool, list[str]] | None:
    """Expand one parsed entry to its markdown paths, with per-entry diagnostics
    (a typo and a non-markdown file each get a distinct finding instead of
    collapsing to one warning). What ``is_private`` says yes to is left out, with one
    warning. Whether a directory that yields no markdown is empty is the caller's
    decision: it depends on the rest of the index."""
    standing = entry_standing(root, entry_path)
    if standing == "escapes":
        findings.append(
            Finding(
                "index-entry-missing",
                "error",
                f'entry "{entry_path}" escapes the layer root',
                index_rel,
            )
        )
        return None
    if standing == "missing":
        findings.append(
            Finding(
                "index-entry-missing",
                "error",
                f'entry "{entry_path}" does not exist',
                index_rel,
            )
        )
        return None
    left_out: list[str] = []

    def leave_out(rel_path: str) -> bool:
        if not is_private(rel_path):
            return False
        left_out.append(rel_path)
        return True

    if standing == "file":
        if not entry_path.endswith(".md"):
            findings.append(
                Finding(
                    "index-entry-not-markdown",
                    "error",
                    f'entry "{entry_path}" is not a markdown file',
                    index_rel,
                )
            )
            return None
        # [entry_path] unless private, or a symlink escapes root
        md = walk_md(root, entry_path, leave_out)
        if left_out:
            findings.append(_left_out_finding(f'entry "{entry_path}"', "leads into", index_rel))
            return None
        if not md:
            findings.append(
                Finding(
                    "index-entry-missing",
                    "error",
                    f'entry "{entry_path}" escapes the layer root',
                    index_rel,
                )
            )
            return None
        return md, True, []
    if standing == "directory":
        # Directory expansion skips READMEs (repo furniture by default); an
        # explicit file selector includes one deliberately. The skips are reported
        # so the carve-out is never silent (leji status surfaces them). An empty
        # result is not judged here: _collect_selectors decides it against the index.
        all_md = walk_md(root, entry_path, leave_out)
        if left_out and left_out[0] == entry_path:
            findings.append(_left_out_finding(f'entry "{entry_path}"', "leads into", index_rel))
            return None
        if left_out:
            findings.append(
                _left_out_finding(f'entry "{entry_path}"', "holds a path into", index_rel)
            )
        md = [p for p in all_md if posixpath.basename(p).lower() != "readme.md"]
        skipped_readmes = [p for p in all_md if posixpath.basename(p).lower() == "readme.md"]
        return md, False, skipped_readmes
    findings.append(
        Finding(
            "index-entry-missing",
            "error",
            f'entry "{entry_path}" is neither a file nor a directory',
            index_rel,
        )
    )
    return None


def _collect_selectors(
    root: str, manifest: Manifest
) -> tuple[list[_Selector], list[Finding], list[tuple[str, str]]]:
    """Collect every selector across every mapped category, with parse/expansion
    findings. Category order (CATEGORY_IDS) and entry order are preserved so
    diagnostics are deterministic across the three SDKs."""
    selectors: list[_Selector] = []
    findings: list[Finding] = []
    skipped_readmes: list[tuple[str, str]] = []
    is_private = private_paths(root)
    for category in CATEGORY_IDS:
        mapping = manifest["categories"].get(category)
        if not mapping:
            continue
        for index_rel in mapping["indexes"]:
            text = _read_text_within(root, rooted(root, index_rel), keep_line_endings=True)
            if text is None:
                findings.append(
                    Finding(
                        "index-file-missing",
                        "error",
                        f"{category} index file is missing or escapes the layer root",
                        index_rel,
                    )
                )
                continue
            parsed = parse_index_file(text)
            for err in parsed.errors:
                findings.append(Finding("index-file-parse", "error", err, index_rel))
            # README files this index lists, spelled canonically. A README-only directory
            # entry is empty unless the index names a README file under it: the README's
            # own file selector governs it, so the decision reads the index's entries,
            # never the walk, which skips READMEs and symlinks. A listed path counts only
            # when its own file entry accepts it. The authored spelling must pass that
            # entry's case-sensitive `.md` test, before folding, so a `README.MD` or a
            # `README.md/.` entry, which errors as not markdown, governs nothing; then
            # containment and the stat keep the rule to files inside the root: a link
            # out of the tree, a directory named README.md, a dangling link or a missing
            # path governs nothing either, and neither does a README left out as private.
            listed_readmes = [
                p
                for p in (
                    _normalize_entry_path(e.path) for e in parsed.entries if e.path.endswith(".md")
                )
                if posixpath.basename(p).lower() == "readme.md"
                and resolved_within_root(root, rooted(root, p))
                and rooted(root, p).is_file()
                and not is_private(p)
            ]
            # The entry's own index carries its authored position, so an entry that
            # fails to expand still spends its place and the others keep theirs.
            # Positions enumerate PARSED entries: a malformed, invalid or duplicate
            # line produced no entry above and so spends no place.
            for pos, entry in enumerate(parsed.entries):
                expanded = _expand_entry(root, index_rel, entry.path, is_private, findings)
                if expanded is None:
                    continue
                covered, is_file_selector, skipped = expanded
                if not is_file_selector and not covered:
                    directory = _normalize_entry_path(entry.path)
                    under = "" if directory == "." else directory + "/"
                    if not any(p.startswith(under) for p in listed_readmes):
                        findings.append(
                            Finding(
                                "index-entry-empty",
                                "warning",
                                f'directory entry "{entry.path}" contains no markdown',
                                index_rel,
                            )
                        )
                selectors.append(
                    _Selector(
                        path=entry.path,
                        category=category,
                        kind=entry.kind,
                        index_rel=index_rel,
                        is_file_selector=is_file_selector,
                        depth=len(entry.path.rstrip("/").split("/")),
                        pos=pos,
                        covered=covered,
                    )
                )
                for rel in skipped:
                    skipped_readmes.append((index_rel, rel))
    # The decision records path is no index entry, and the scan that reads it returns only
    # records, so what it leaves out is said here, where every command takes its findings.
    records = (manifest.get("machine") or {}).get("decisionRecordsPath")
    if records is not None and is_private(records):
        standing = entry_standing(root, records)
        if standing == "directory" or (standing == "file" and records.endswith(".md")):
            findings.append(
                _left_out_finding(
                    f'decisionRecordsPath "{records}"', "leads into", MANIFEST_FILENAME
                )
            )
    return selectors, findings, skipped_readmes


def resolve_category_paths(
    root: str, manifest: Manifest, category: str
) -> tuple[list[str], list[Finding]]:
    """Resolve one category's index files to the repo-relative markdown paths they
    include, honoring selector specificity: a document covered by this category's
    selectors but won by a more-specific selector of another category is excluded.
    Problems surface as findings, never raises."""
    assignments, findings, _shadowed = resolve_category_assignments(
        root, manifest, include_excluded=True
    )
    paths = [rel_path for rel_path, a in assignments.items() if a.category == category]
    return paths, findings


@dataclass
class Assignment:
    """A document's resolved assignment: its single category, the winning
    selector's kind (before any frontmatter override), the index file that
    declared the winning selector (the viewer groups by it), and that selector's
    declared position (the viewer orders by it)."""

    category: str
    kind: str
    index_rel: str
    # The winning selector's pos: where the entry that won this document sits in
    # its index file's authored order. Every document a directory entry expands
    # to shares that entry's single position.
    order: int


def resolve_category_assignments_with_skips(
    root: str, manifest: Manifest, include_excluded: bool = False
) -> tuple[dict[str, Assignment], list[Finding], list[tuple[str, str]], list[tuple[str, str]]]:
    """Resolve the governed set without reading document frontmatter: each governed
    path mapped to its single category and block kind by the most-specific
    selector (file beats directory, deeper directory beats ancestor). Selectors of
    equal specificity that disagree on category or kind are hard errors; identical
    assignments resolve once. Broad selectors fully displaced by more-specific
    ones are reported as ``(index_rel, path)`` shadowed pairs (informational;
    ``leji status`` surfaces them), and READMEs skipped by directory expansion as
    ``(index_rel, path)`` skipped pairs. ``scan_categories`` adds frontmatter on
    top."""
    excluded = excluded_from_categories(manifest)
    selectors, findings, raw_skips = _collect_selectors(root, manifest)

    # Group candidate selectors per document.
    by_doc: dict[str, list[_Selector]] = {}
    for s in selectors:
        for rel_path in s.covered:
            if not include_excluded and excluded(rel_path):
                continue
            by_doc.setdefault(rel_path, []).append(s)

    assignments: dict[str, Assignment] = {}
    winners: set[_Selector] = set()
    for rel_path in sorted(by_doc, key=name_key):
        cands = by_doc[rel_path]
        top = max(_rank(s) for s in cands)
        best = [s for s in cands if _rank(s) == top]
        first = best[0]
        conflicting = [s for s in best if s.category != first.category or s.kind != first.kind]
        if conflicting:
            # Deterministic message: name the two clashing assignments in category order.
            other = conflicting[0]
            findings.append(
                Finding(
                    "category-conflict",
                    "error",
                    f"{rel_path} is selected with equal specificity as "
                    f"{first.category}/{first.kind} ({first.index_rel}) and "
                    f"{other.category}/{other.kind} ({other.index_rel}); "
                    "a document resolves to exactly one category and kind",
                    rel_path,
                )
            )
            continue
        for s in best:
            winners.add(s)
        assignments[rel_path] = Assignment(
            category=first.category,
            kind=first.kind,
            index_rel=first.index_rel,
            order=first.pos,
        )

    # A selector that covered documents but won none is fully shadowed by
    # more-specific selectors: dead weight worth surfacing, never an error.
    shadowed: list[tuple[str, str]] = []
    for s in selectors:
        covered_governed = [p for p in s.covered if include_excluded or not excluded(p)]
        if not covered_governed:
            continue
        if s not in winners:
            shadowed.append((s.index_rel, s.path))

    # A README skipped by directory expansion is only reportable while it stays
    # ungoverned: an explicit file selector elsewhere resolves the carve-out, under
    # whatever spelling its entry authored (the keys fold as the emptiness decision
    # folds; case does not).
    governed = {_normalize_entry_path(k) for k in assignments}
    seen_skip: set[tuple[str, str]] = set()
    skipped_readmes: list[tuple[str, str]] = []
    for index_rel, rel in raw_skips:
        if rel in governed:
            continue
        key = (index_rel, rel)
        if key in seen_skip:
            continue
        seen_skip.add(key)
        skipped_readmes.append(key)

    return assignments, findings, shadowed, skipped_readmes


def resolve_category_assignments(
    root: str, manifest: Manifest, include_excluded: bool = False
) -> tuple[dict[str, Assignment], list[Finding], list[tuple[str, str]]]:
    """The assignment resolution without the skipped-README report; see
    ``resolve_category_assignments_with_skips`` (kept as a stable 3-tuple for
    callers that only need assignments/findings/shadowed)."""
    assignments, findings, shadowed, _skipped = resolve_category_assignments_with_skips(
        root, manifest, include_excluded=include_excluded
    )
    return assignments, findings, shadowed


def _json_stringify(value: Any) -> str:
    """JSON-encode a frontmatter value the way JS ``JSON.stringify`` does (an
    integral float collapses: YAML ``1.0`` reads back as the number 1)."""

    def normalize(v: Any) -> Any:
        if isinstance(v, float) and v.is_integer():
            return int(v)
        if isinstance(v, dict):
            return {k: normalize(x) for k, x in v.items()}
        if isinstance(v, list):
            return [normalize(x) for x in v]
        return v

    return json.dumps(normalize(value), separators=(",", ":"), ensure_ascii=False)


def scan_categories(root: str, manifest: Manifest) -> CategoryScan:
    """Collect governed category documents with their resolved kind: the
    winning selector's block kind, overridden by valid frontmatter ``kind``
    (decision-category documents are inherently records)."""
    assignments, findings, _shadowed = resolve_category_assignments(root, manifest)
    docs: list[ScannedDoc] = []
    for rel_path in sorted(assignments, key=name_key):
        a = assignments[rel_path]
        text = read_governed_text(rooted(root, rel_path))
        fm = parse_frontmatter(text)
        # Decision-category documents are inherently records; their (closed)
        # schema rejects an explicit `kind`, so no override applies.
        kind = "record" if a.category == "decisions" else a.kind
        if fm.data is not None and "kind" in fm.data and a.category != "decisions":
            fm_kind = fm.data["kind"]
            if isinstance(fm_kind, str) and fm_kind in DOC_KINDS:
                # Frontmatter overrides the block kind, never the category.
                kind = fm_kind
            else:
                findings.append(
                    Finding(
                        "kind-invalid",
                        "error",
                        "frontmatter kind must be intent or record; "
                        f"got {_json_stringify(fm_kind)}",
                        rel_path,
                    )
                )
        docs.append(
            ScannedDoc(
                rel_path=rel_path,
                category=a.category,
                kind=kind,
                frontmatter=fm.data,
                body=fm.body,
                frontmatter_error=fm.error,
            )
        )
    return CategoryScan(docs=docs, findings=findings)


def _scan_frontmatter_artifact(
    text: str, rel_path: str, schema_name: str, rule: str
) -> ScannedProfile:
    """One frontmatter artifact's text parsed and validated: an unparseable block,
    a missing block, and every schema violation, each under the caller's rule name.
    The single per-file path, so every scan that produces a ``ScannedProfile``
    produces the same findings for the same bytes and no caller can hand back an
    artifact whose validity was never established."""
    fm = parse_frontmatter(text)
    findings: list[Finding] = []
    if fm.error:
        findings.append(Finding(rule, "error", fm.error, rel_path))
    elif fm.data is None:
        findings.append(Finding(rule, "error", "missing YAML frontmatter", rel_path))
    else:
        for err in schema_errors(schema_name, fm.data):
            findings.append(Finding(rule, "error", err, rel_path))
    return ScannedProfile(rel_path=rel_path, frontmatter=fm.data, body=fm.body, findings=findings)


#: How a scan gets one artifact's bytes, and whether it may have them at all. The
#: default reads by path; a caller composing something it will serve or export
#: passes a reader that binds the check to the read (check-before-act), and returns None for a
#: source it refuses: missing, not a regular file, or resolving somewhere it may
#: not be read from. A refused artifact is dropped from the scan, exactly as the
#: whitelist filter it replaces dropped it, so validation (which passes no reader)
#: is unaffected.
ArtifactReader = Callable[[str], str | None]


def _scan_frontmatter_artifacts(
    root: str,
    directory: str,
    schema_name: str,
    rule: str,
    read: ArtifactReader | None = None,
) -> list[ScannedProfile]:
    out: list[ScannedProfile] = []
    for rel_path in walk_md(root, directory):
        if posixpath.basename(rel_path).lower() == "readme.md":
            continue
        text = read_governed_text(rooted(root, rel_path)) if read is None else read(rel_path)
        if text is None:
            continue
        out.append(_scan_frontmatter_artifact(text, rel_path, schema_name, rule))
    return out


def scan_agent_profiles(
    root: str, manifest: Manifest, read: ArtifactReader | None = None
) -> list[ScannedProfile]:
    directory = effective_agent_profiles_path(manifest)
    return _scan_frontmatter_artifacts(
        root, directory, "agent-profile", "profile-frontmatter", read
    )


def scan_profile_set(root: str, manifest: Manifest) -> list[ScannedProfile]:
    """The profile set inheritance resolves against: the ``agentProfilesPath`` scan
    plus any ``agents``-bound profile living outside that directory (a bound profile
    is part of the layer's roster wherever it sits, so it can be an inheritance
    target and it counts toward target ambiguity). Sorted by path so ambiguity
    messages and finding order are deterministic.

    The directory walk takes no links, so a bound path under the directory that it did
    not collect is read as an outside one is. One that names a file the set already
    holds adds nothing: a second member with the same id would make that id ambiguous.
    These paths are taken last and in byte order, so where several name one file, the
    member does not depend on the order of the ``agents`` map.

    Bound entries are validated here, by the same per-file path the
    directory scan uses, so every profile in the set carries its own findings. A
    profile whose validity was never established is exactly the one a resolver
    would compose into an effective profile and a viewer would render as governing
    posture. The agents-map check validates these files too and emits
    byte-identical findings, so ``profile_inheritance_findings`` collapses the pair
    rather than reporting either twice."""
    profiles = scan_profile_set_with(root, manifest)
    directory = effective_agent_profiles_path(manifest)
    files = FileSet(root)
    for p in profiles:
        files.add(p.rel_path)
    # A path that names no file is dropped before the sort, whose key cannot encode them all.
    bound = [
        rel
        for rel in (manifest.get("agents") or {}).values()
        if under_path(rel, directory) and _identity(root, rel) is not None
    ]
    for rel in sorted(bound, key=lambda r: name_key(r, strict=True)):
        if rel in files:
            continue
        text = _read_bound_profile(root, rel)
        if text is None:
            continue
        files.add(rel)
        profiles.append(
            _scan_frontmatter_artifact(text, rel, "agent-profile", "profile-frontmatter")
        )
    return sorted(profiles, key=lambda p: name_key(p.rel_path, strict=True))


def _read_bound_profile(root: str, rel: str) -> str | None:
    """A bound profile's text, or None when it is missing, leaves the root or cannot be
    read, a path too long or one the runtime refuses (:func:`_identity`) included: the
    agents-map check owns that."""
    try:
        text = _read_text_within(root, rooted(root, rel), keep_line_endings=True)
    except (OSError, ValueError):
        return None
    return None if text is None else governed_newlines(text)


def scan_profile_set_with(
    root: str, manifest: Manifest, read: ArtifactReader | None = None
) -> list[ScannedProfile]:
    """The directory scan and the profiles bound outside it, through a caller's reader:
    the seam a viewer or export needs and nobody else does. A None reader reads by path.
    A bound path under the directory that the walk did not collect is not in it."""
    profiles = scan_agent_profiles(root, manifest, read)
    directory = effective_agent_profiles_path(manifest)
    seen = {p.rel_path for p in profiles}
    for rel in (manifest.get("agents") or {}).values():
        if rel in seen or under_path(rel, directory):
            continue
        text = _read_bound_profile(root, rel) if read is None else read(rel)
        if text is None:
            continue  # the agents-map check owns that
        seen.add(rel)
        profiles.append(
            _scan_frontmatter_artifact(text, rel, "agent-profile", "profile-frontmatter")
        )
    # Encoding to UTF-8 makes the sort key the one byte order every ordered
    # canonical surface uses across the three SDKs.
    return sorted(profiles, key=lambda p: name_key(p.rel_path, strict=True))


# Frontmatter arrays that compose across an inheritance edge. Every other field is
# the derived profile's own; none of them is ever inherited.
POSTURE_KEYS = ("requiredRead", "defaultContext", "mustAskWhen", "mustRefuseWhen")


@dataclass
class ResolvedProfile:
    """The effective profile after single-level inheritance resolution. On a
    resolution error ``frontmatter`` and ``body`` are None: there is no partial
    effective profile to apply, only findings."""

    frontmatter: dict[str, Any] | None
    body: str | None
    # ``[base_id, derived_id]`` when inheritance resolved, ``[id]`` when the
    # profile stands alone, empty on a resolution error.
    source_ids: list[str]
    findings: list[Finding]


def _body_half(raw: str) -> str:
    """One body as the effective profile carries it. Both bodies are normative, so
    only two things are canonicalized: line endings become LF, and the boundary
    blank lines (the newline the frontmatter fence leaves in front, any run of
    newlines at the end) collapse to one trailing newline. Nothing else is touched:
    no whitespace is stripped from a line, so a leading indented code block and a
    trailing hard break both survive resolution byte for byte."""
    return raw.replace("\r\n", "\n").lstrip("\n").rstrip("\n") + "\n"


# A profile id as the schema patterns it. Resolution interpolates ids into the
# effective body's comment markers, so an id that is not identifier-shaped is
# refused before interpolation rather than allowed to close or forge a marker.
_PROFILE_ID = re.compile(r"[a-z0-9]+(-[a-z0-9]+)*")


# U+001F (ASCII UNIT SEPARATOR), written as an escape so every source file stays
# plain ASCII text: three literal NUL bytes used to sit in the Node reference, which
# made every ``grep`` treat the whole file as binary and skip it without saying so.
# It is also why the relation has to be spelled the same in all three SDKs, where a
# space stood in for it. A control character cannot appear in a governed path, a rule
# id, or a severity, so unlike any graphic character it cannot make two different
# findings key alike.
_FINDING_KEY_SEP = "\u001f"


def finding_key(f: Finding) -> str:
    """Identity of a finding, so resolution never re-reports one a scan carries."""
    return _FINDING_KEY_SEP.join([f.path or "", f.rule, f.severity, f.message])


def _posture_key(value: Any) -> str:
    """A posture entry's identity for duplicate removal: the decoded string
    compared by its UTF-8 encoding (Python string equality is the same relation for
    scalar strings). Non-string entries are schema violations; key them
    structurally so resolution stays total rather than raising on an invalid
    profile."""
    return f"s{value}" if isinstance(value, str) else f"j{_json_stringify(value)}"


def _compose_posture(base_value: Any, derived_value: Any) -> Any:
    """Base entries in their authored order, then the derived entries that the base
    does not already carry, in theirs. No sorting: authored order is loading intent.
    A derived value that is not an array is a schema violation the
    authored-frontmatter check already reports; it contributes nothing here rather
    than replacing the base."""
    if not isinstance(derived_value, list):
        return list(base_value) if isinstance(base_value, list) else derived_value
    if not isinstance(base_value, list):
        return derived_value
    in_base = {_posture_key(v) for v in base_value}
    return [*base_value, *[v for v in derived_value if _posture_key(v) not in in_base]]


def resolve_agent_profile(
    derived: ScannedProfile, profiles: list[ScannedProfile]
) -> ResolvedProfile:
    """Resolve one agent profile's ``inherits`` against the layer's profile set:
    single level, to exactly one ``role: core`` base that itself inherits nothing.
    Posture arrays union base-first with exact duplicates dropped; every other
    field, ``inherits`` included, is the derived profile's own; both bodies are
    operative, base first, each behind a marker naming its source. A profile that
    declares no ``inherits`` resolves to itself.

    Resolution is all-or-nothing. A source profile carrying an error finding, an
    inheritance that does not satisfy the single-level rules, or an effective
    profile that would still lack ``requiredRead`` or ``mustAskWhen`` all come back
    as findings with ``frontmatter`` and ``body`` None: there is no half-resolved
    profile for a caller to apply. Never raises."""
    fm = derived.frontmatter
    raw_id = fm.get("id") if fm else None
    derived_id = raw_id if isinstance(raw_id, str) else ""
    inherits = fm.get("inherits") if fm else None

    def refuse(findings: list[Finding]) -> ResolvedProfile:
        return ResolvedProfile(frontmatter=None, body=None, source_ids=[], findings=findings)

    def unresolved(rule: str, message: str, at: str | None = None) -> ResolvedProfile:
        return refuse([Finding(rule, "error", message, at or derived.rel_path)])

    # A source the scan already found invalid is not resolvable material: its
    # findings carry forward rather than being restated in resolution's own words.
    def errors_on(p: ScannedProfile) -> list[Finding]:
        return [f for f in p.findings if f.severity == "error"]

    if fm is None:
        return refuse(errors_on(derived))
    if not isinstance(inherits, str):
        own = errors_on(derived)
        if own:
            return refuse(own)
        return ResolvedProfile(
            frontmatter=fm, body=_body_half(derived.body), source_ids=[derived_id], findings=[]
        )
    derived_errors = errors_on(derived)
    if derived_errors:
        return refuse(derived_errors)

    # A core profile is the base of the single level, so it inherits nothing. This
    # also covers a core profile naming itself.
    if fm.get("role") == "core":
        return unresolved(
            "inherits-on-core",
            f'role is core but inherits "{inherits}"; a core profile is the base of '
            "the single inheritance level and inherits nothing",
        )
    targets = [p for p in profiles if (p.frontmatter or {}).get("id") == inherits]
    if not targets:
        return unresolved(
            "inherits-unknown", f'inherits "{inherits}" but no profile declares that id'
        )
    if len(targets) > 1:
        joined = ", ".join(t.rel_path for t in targets)
        return unresolved(
            "inherits-ambiguous-target",
            f'inherits "{inherits}" but {len(targets)} profiles declare that id '
            f"({joined}); the target must be unique",
        )
    base = targets[0]
    base_fm = base.frontmatter or {}
    # Covers a non-core profile naming itself: its own role is not core.
    if base_fm.get("role") != "core":
        return unresolved(
            "inherits-target-not-core",
            f'inherits "{inherits}" ({base.rel_path}), whose role is '
            f'{_json_stringify(base_fm.get("role"))}, not "core"; a profile may only '
            "extend a core profile",
        )
    # The base must be a leaf of the single level. Without this, a derived profile
    # would resolve through an inheriting core and get an effective profile that the
    # single-level rule says cannot exist. The base carries its own
    # `inherits-on-core` from its own resolution; this one says why the derived
    # profile is unusable, so both files are flagged.
    base_inherits = base_fm.get("inherits")
    if isinstance(base_inherits, str):
        return unresolved(
            "inherits-on-core",
            f'inherits "{inherits}" ({base.rel_path}), which itself declares inherits '
            f'"{base_inherits}"; resolution is single level, so the base of an '
            "inheritance declares none",
        )
    base_errors = errors_on(base)
    if base_errors:
        return refuse(base_errors)
    for p in (base, derived):
        pid = (p.frontmatter or {}).get("id")
        if not isinstance(pid, str) or not _PROFILE_ID.fullmatch(pid):
            return unresolved(
                "profile-frontmatter",
                f"id {_json_stringify(pid)} is not a valid profile identifier; the "
                "resolved profile interpolates ids into its body's source markers",
                p.rel_path,
            )

    effective: dict[str, Any] = {}
    for key, value in fm.items():
        if key == "inherits":
            continue  # a resolution directive, never effective frontmatter
        effective[key] = _compose_posture(base_fm.get(key), value) if key in POSTURE_KEYS else value
    # Posture the derived profile omits entirely still comes from the base.
    for key in POSTURE_KEYS:
        if key in effective or not isinstance(base_fm.get(key), list):
            continue
        effective[key] = list(base_fm[key])
    # The resolved profile is what the spec's requirement binds, so it is checked
    # here too: a base that supplies neither leaves the role without the two fields
    # every profile must carry, and half a posture is worse than a refusal.
    for key in ("requiredRead", "mustAskWhen"):
        value = effective.get(key)
        if not isinstance(value, list) or len(value) == 0:
            return unresolved(
                "profile-frontmatter",
                f"the resolved profile has no {key}: this profile omits it and its "
                f"base {base.rel_path} does not supply it",
            )
    return ResolvedProfile(
        frontmatter=effective,
        body=f"<!-- inherited from: {inherits} -->\n\n{_body_half(base.body)}\n"
        f"<!-- {derived_id} -->\n\n{_body_half(derived.body)}",
        source_ids=[inherits, derived_id],
        findings=[],
    )


def profile_inheritance_findings(profiles: list[ScannedProfile]) -> list[Finding]:
    """Resolution findings for every profile in the set that declares ``inherits``.
    Findings the scan already carries are dropped: resolution propagates a source's
    errors to its own callers, but a validator has reported those from the scan."""
    already_reported = {finding_key(f) for p in profiles for f in p.findings}
    findings: list[Finding] = []
    for p in profiles:
        if not isinstance((p.frontmatter or {}).get("inherits"), str):
            continue
        for f in resolve_agent_profile(p, profiles).findings:
            if finding_key(f) not in already_reported:
                findings.append(f)
    return findings


def scan_decision_records(root: str, manifest: Manifest) -> list[ScannedProfile]:
    # Decision records are scanned from the declared records path and from the
    # decisions category's resolved index entries; a layer may use either or both. Neither
    # gives a record in leji's private folder.
    rel_paths: set[str] = set()
    for rel in walk_md(root, effective_decision_records_path(manifest), private_paths(root)):
        rel_paths.add(rel)
    for rel in resolve_category_paths(root, manifest, "decisions")[0]:
        rel_paths.add(rel)
    out: list[ScannedProfile] = []
    for rel_path in sorted(rel_paths, key=name_key):
        if posixpath.basename(rel_path).lower() == "readme.md":
            continue
        text = read_governed_text(rooted(root, rel_path))
        fm = parse_frontmatter(text)
        findings: list[Finding] = []
        if fm.error:
            findings.append(Finding("decision-frontmatter", "error", fm.error, rel_path))
        elif fm.data is None:
            findings.append(
                Finding("decision-frontmatter", "error", "missing YAML frontmatter", rel_path)
            )
        else:
            for err in schema_errors("decision-record", fm.data):
                findings.append(Finding("decision-frontmatter", "error", err, rel_path))
        out.append(
            ScannedProfile(rel_path=rel_path, frontmatter=fm.data, body=fm.body, findings=findings)
        )
    return out


def duplicate_id_findings(items: list[tuple[Any, str]], scope: str) -> list[Finding]:
    """Duplicate-id findings across (id, rel_path) pairs."""
    seen: dict[str, str] = {}
    findings: list[Finding] = []
    for item_id, rel_path in items:
        if not isinstance(item_id, str) or item_id == "":
            continue
        first = seen.get(item_id)
        if first is not None and first != rel_path:
            findings.append(
                Finding(
                    "id-duplicate",
                    "error",
                    f'{scope} id "{item_id}" already used by {first}',
                    rel_path,
                )
            )
        else:
            seen[item_id] = rel_path
    return findings


def read_json_artifact(root: str, rel_path: str) -> tuple[object | None, Finding | None]:
    abs_path = rooted(root, rel_path)
    # Containment first: an artifact linked out of the tree is the escape even when
    # its target is missing, never an absent artifact.
    if not resolved_within_root(root, abs_path):
        return None, Finding(
            "artifact-parse",
            "error",
            f"artifact {rel_path} resolves outside the layer root",
            rel_path,
        )
    if not abs_path.is_file():
        return None, None
    try:
        return json.loads(abs_path.read_text(encoding="utf-8")), None
    except json.JSONDecodeError as e:
        return None, Finding("artifact-parse", "error", f"invalid JSON: {e}", rel_path)
