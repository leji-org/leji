"""``leji export`` (and ``leji viewer build``, its co-equal name for the same
operation): the static export pipeline, in its own module so its transitive import
set can be checked. Nothing here (and nothing it imports) pulls in
``http.server``, ``socket``, ``socketserver`` or ``urllib.request``; the local
preview server keeps all of that in ``serve_cmd``. The only subprocess the pipeline
reaches is ``git``, through the mount status the manifest page renders, with lazy
fetch disabled. An import-inspection test pins the first claim.

Mirrors the Node SDK's `commands/export.ts`.
"""

from __future__ import annotations

import os
import stat
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from .diskname import name_key, text_bytes
from .findings import Finding, sort_findings
from .fsx import (
    JudgedTarget,
    _located_within_root,
    _reserved_before_normalizing,
    guard_root,
    guarded_write,
    join_under_root,
    mkdirp_guarded,
    open_verified_source,
    open_write_guarded,
    placed_on_disk,
    placed_under_root,
    read_all,
    resolved_under_root,
    resolved_within_root,
    rm_guarded,
    rooted,
    same_file,
    standing_entry,
    strip_slash,
    verified_target_read,
    write_file_guarded,
)
from .indexgen import stored_index_lists_private
from .layout import (
    DIST_REL,
    LEJI_DIR,
    LEJI_IGNORE_REL,
    VIEWER_REL,
    TargetVerdict,
    leji_role,
    role_abs,
    servable_path,
    writable_target,
)
from .leji_ignore import (
    LejiIgnoreContext,
    ensure_leji_ignore_file,
    new_leji_ignore_context,
)
from .manifest import Manifest, effective_index_path
from .renderlint import RENDER_UNSUPPORTED_RULE, render_lint_findings
from .viewer_cmd import (
    ACTIVE_EXTENSIONS,
    DECISIONS_REL,
    EXPORT_BASE,
    NOT_FOUND_REL,
    OVERVIEW_REL,
    ROUTES_REL,
    _build_index_html,
    _resolved_profile_pages,
    _served_profile_page,
    generate_viewer,
    has_decisions_page,
    render_overview,
)

# The protect-your-context warning shown by `leji export` and embedded in the
# exported index.html: a context layer is sensitive and the static export should not
# be hosted somewhere public.
PROTECT_WARNING = (
    "This is your context layer (identity, invariants, decisions, sometimes sensitive "
    "internal knowledge). Host the exported folder behind internal authentication, not a "
    "public or shared bucket where it could be indexed or leaked. Active file types "
    "(.htm, .html, .js, .mjs, .xhtml) are left out of the exported content: a static "
    "host would serve them as same-origin documents that execute with no policy."
)

# The first bytes an export writes into its index.html, under either of the
# command's names. A target directory carrying this marker is a previous export and
# may be cleared; any other non-empty directory is somebody's content and is never
# removed. The marker is a byte contract shared with the Node and Go SDKs, so it
# reads as it has always read: an export written by any of the three, under either
# name, is clearable by any of the three.
EXPORT_MARKER = "<!--\n  Leji viewer (leji viewer build).\n"

# The lint-class rules ``--strict`` promotes to a failed run. The gate is
# rule-scoped rather than "any finding": ordinary viewer warnings (an unresolved
# ``viewer.homepage``, say) stay warnings under ``--strict``, and error findings fail
# the run with or without it. The rendering lint's ``render-unsupported`` is the
# class the flag exists for; a later lint rule joins it here.
STRICT_LINT_RULES = frozenset({RENDER_UNSUPPORTED_RULE})

#: Copy chunk for the descriptor-to-descriptor stream below.
_COPY_CHUNK = 64 * 1024


def _clearable_export(root_abs: Path, out_abs: Path, entry: os.stat_result | None) -> bool:
    """True when the export may clear out_abs, where ``entry`` stands: nothing, an empty
    directory, or a previous export. Anything else (a file, a populated directory the
    exporter did not write) is content the tool has no business deleting. The lookup that
    gave ``entry`` is the only thing that shows absence: a listing that fails, for any
    reason, shows nothing about what the folder holds, so it is not clearable.

    The marker decides a recursive delete, so it is read through the verified read: the
    bytes that authorize clearing the tree come from the descriptor the rule cleared,
    never from a pathname that a planted ``index.html`` link could point elsewhere. A
    marker file that cannot be verified is simply not a previous export, and neither is a
    link: the page it leads to marks the folder that page is in, not this one."""
    if entry is None:
        return True
    if not stat.S_ISDIR(entry.st_mode):
        return False
    page = str(out_abs / "index.html")
    try:
        if not os.listdir(out_abs):
            return True
        page_entry = standing_entry(page)
    except OSError:
        return False
    if page_entry is None or stat.S_ISLNK(page_entry.st_mode):
        return False
    marker = verified_target_read(str(root_abs), page, DIST_REL)
    if marker.status != "regular":
        return False
    try:
        return marker.text().startswith(EXPORT_MARKER)
    except UnicodeDecodeError:
        return False


def _entry_at(abs_path: str) -> os.stat_result | None:
    """What stands at ``abs_path``, its link not followed, or None when nothing does."""
    try:
        return os.lstat(abs_path)
    except FileNotFoundError:
        return None


def _stands_in(root_abs: str, inner: str, folder: str) -> bool:
    """True when ``folder`` is ``inner`` or stands above it, compared as entries: by device
    and file number, ``folder`` with ``inner`` and with each folder above it up to the
    repository root, the root itself aside. Both are locations the walk gave, so no link
    stands in either, and none is followed. An absent folder is passed over; a lookup that
    fails for another reason, or gives no file number, counts as true, since what it would
    show cannot be ruled out."""
    try:
        held = _entry_at(folder)
        if held is None:
            return False
        at = inner
        while at not in (root_abs, os.path.dirname(at)):
            st = _entry_at(at)
            if st is not None and (
                0 in (held.st_ino, st.st_ino)
                or (st.st_dev, st.st_ino) == (held.st_dev, held.st_ino)
            ):
                return True
            at = os.path.dirname(at)
        return False
    except OSError:
        return True


def _refused_dest(root_abs: Path, dest_abs: Path, verdict: TargetVerdict) -> RuntimeError:
    """The one refusal every export destination act raises: a hard stop mid-run, since
    a destination that stopped being writable can only mean the tree moved under the
    export."""
    if verdict.unresolvable:
        why = "cannot be resolved (permission or I/O error)"
    elif verdict.outside_root:
        why = "resolves outside the repository"
    else:
        why = f"resolves into {LEJI_DIR}/{verdict.role} (private)"
    rel = os.path.relpath(dest_abs, root_abs)
    return RuntimeError(f'refusing to write "{rel}": it {why}; the export is incomplete')


def _copy_from_descriptor(fd: int, root_abs: Path, dest: Path, held: bytes | None = None) -> None:
    """Stream a source's bytes from the descriptor a check already judged, rather
    than reopening its path: only the linted markdown is held in memory, with one file
    at a time that opens with ``---``, and the bytes still come from the checked inode.
    ``held``, when given, is written in place of the stream. A write may be short (a
    pipe-backed or unusual destination), so each chunk is written to completion or the
    copy would silently truncate the file.

    The destination is judged and opened by the chokepoint; the bytes then go into
    that descriptor, so the copy can never reopen (or redirect to) a path."""
    mode = os.fstat(fd).st_mode & 0o777
    opened = open_write_guarded(str(root_abs), str(dest), DIST_REL, mode)
    if not opened.ok or opened.fd is None:
        raise _refused_dest(root_abs, dest, opened.verdict)
    out_fd = opened.fd
    try:
        if held is not None:
            view = memoryview(held)
            written = 0
            while written < len(view):
                written += os.write(out_fd, view[written:])
            return
        while True:
            chunk = os.read(fd, _COPY_CHUNK)
            if not chunk:
                return
            written = 0
            while written < len(chunk):
                written += os.write(out_fd, chunk[written:])
    finally:
        os.close(out_fd)


@dataclass
class BuildResult:
    """One export run's result: the relative output dir, the findings the run
    reports, and whether the tree was written. ``wrote`` is False when a pre-write
    check stopped the run (an error finding, or a lint finding under ``--strict``),
    in which case a pre-existing target is byte-untouched. A refusal never returns:
    it raises."""

    out: str
    findings: list[Finding] = field(default_factory=list)
    wrote: bool = False


@dataclass
class _Carried:
    """One entry the content walk enumerated: a rootPath-relative POSIX path, and
    whether it is a directory."""

    rel: str
    is_dir: bool


def build_viewer(
    root: str,
    manifest: Manifest,
    out_rel: str | None = None,
    strict: bool = False,
    ignore_context: LejiIgnoreContext | None = None,
    # Writes one line the export reports on standard error, a source it did not carry.
    # Without it the line is written to standard error as it is.
    print_line: Callable[[str], None] | None = None,
) -> BuildResult:
    """Export a self-contained static viewer into out_rel with the same URL contract
    the local server serves (chrome at the web root, layer markdown under /content/),
    so any static host serves it as-is. The pipeline is fixed: judge the output path,
    regenerate the chrome (server flavor, always), run the pre-write checks, and only on
    a clean result judge the output path again, then clear and write the target. An export
    refused by the first judgment writes nothing anywhere. One refused by the second,
    which reads what generation or anything else changed since, leaves the generated
    viewer and an ``overview.md`` it created, and clears nothing. A failing check leaves a
    pre-existing export byte-untouched. ``strict`` is the gate: a lint finding fails the
    run before the target is cleared, mirroring ``status --strict``. The exported index.html
    carries the protect-your-context warning as a comment. ``ignore_context`` is the invocation's notice state for the self-managed
    ``.leji/.gitignore``, passed through to the generation pass this run nests so one
    invocation notices once; a direct SDK call that omits it notices at most once for
    that call."""
    # One context for the whole run, whether the caller supplied it or not: this command
    # establishes two roles (the chrome it regenerates and its own output), and a caller
    # that passes none is still one call.
    ignore_context = ignore_context or new_leji_ignore_context()
    # Every path below is resolved by the containment walk from the root, so the path a
    # check judges is the location the write lands on, and nothing outside the root
    # decides it: a symlinked component (or a case-variant spelling of a reserved role on
    # a case-insensitive filesystem) resolves to its real name here, before the
    # reservation and containment rules are applied to it.
    root_abs = Path(guard_root(root))
    root_dir = strip_slash(manifest["rootPath"]) or "."
    content_abs = root_abs if root_dir == "." else rooted(root_abs, root_dir)
    # None when the content root's walk leaves the root or cannot settle: such a content
    # root carries nothing into the export.
    content_loc = resolved_under_root(str(root_abs), str(content_abs))
    dist_abs = Path(role_abs(str(root_abs), DIST_REL))
    # `--out` is read by its text: joined under the root and cleaned, so a `..` cancels
    # the name before it, whatever stands at that name. A path spelled through the root as
    # the command received it (an absolute `--out`, or a relative one that climbs out and
    # back in by the root's own name) is then rebased onto the resolved root, the one
    # spelling of the root the walk below is handed.
    if out_rel is None:
        requested = str(dist_abs)
    elif Path(out_rel).is_absolute():
        requested = os.path.normpath(out_rel)
    else:
        requested = os.path.normpath(os.path.join(root_abs, out_rel))
    received = os.path.abspath(root)
    if requested == received:
        requested_out = root_abs
    elif requested.startswith(received + os.sep):
        requested_out = root_abs / requested[len(received) + 1 :]
    else:
        requested_out = Path(requested)
    refused = out_rel if out_rel is not None else DIST_REL
    unresolved_refusal = (
        f'refusing to build the viewer into "{refused}": '
        "the output path cannot be resolved (permission or I/O error)"
    )
    # On Windows a name can open another entry than it spells, one ending in a dot or a space
    # among them, and the cleaning above drops such a name where a `..` follows it. So the
    # text is asked as it was given, as the walk asks any path it is handed.
    if (
        os.sep == "\\"
        and out_rel is not None
        and _reserved_before_normalizing(received, out_rel)
        and _reserved_before_normalizing(str(root_abs), out_rel)
    ):
        raise RuntimeError(unresolved_refusal)
    outside_refusal = (
        f'refusing to build the viewer into "{refused}": it resolves outside the repository; '
        "every write stays inside the repository root, so copy the exported folder to your "
        "host instead"
    )

    # Every check of the output path, whole: the location it resolves to now with what stands
    # there, or the refusal it raises. It runs before anything is generated and again before
    # the clear.
    def judge_output() -> JudgedTarget:
        # Check-before-act: the output target is walked from the root BEFORE it is judged or
        # written. A walk that leaves the root or cannot settle has no location, and the
        # guarded write, handed the same root and the same path, says which of the two it
        # was; its operation never runs, since the walk refused. An unresolvable path
        # (permission/I/O error, a loop, not mere absence) fails the check rather than being
        # rebuilt lexically and written to.
        resolved_out = resolved_under_root(str(root_abs), str(requested_out))
        if resolved_out is None:
            verdict = guarded_write(str(root_abs), str(requested_out), DIST_REL, lambda _p: None)
            raise RuntimeError(outside_refusal if verdict.outside_root else unresolved_refusal)
        # What stands at that location, read once and before every check below, so the entry
        # they allow is the entry the clear is handed. A lookup that fails for another reason
        # than absence says nothing about it, and refuses.
        try:
            standing = standing_entry(resolved_out)
            requested_entry = standing_entry(str(requested_out))
        except OSError:
            raise RuntimeError(unresolved_refusal) from None
        # Placed only now, after the output's entry is read: documents moved to the output
        # before that are found there by this, and ones moved there later are another entry to
        # the clear.
        #
        # Every folder of the repository is inside a context root that is the repository, and
        # none can be compared with one that cannot be placed. There no `--out` is left to
        # pass, so a refusal advises one only elsewhere; with the repository as the context
        # root, what is left is the default output, with no link in its place.
        content = placed_under_root(str(root_abs), str(content_abs))
        inside = content.location is not None
        content_at = content.location or str(content_abs)
        placed = inside or content.outcome == "escapes"
        default_only = out_rel is not None and content_at == str(root_abs)

        def advice(undo: str, other: str) -> str:
            if default_only:
                at_default = str(requested_out) == str(dist_abs)
                return f"{undo} and leave out --out" if at_default else "leave out --out"
            return f"{undo} or {other}" if placed and content_at != str(root_abs) else undo

        # The ORIGINAL entry is judged as well as its location, because a dangling symlink is
        # a standing entry and never an absence: judged by its location alone,
        # `.leji/dist -> missing` hands every check below the link's MISSING destination,
        # which reads as an unoccupied target the export then clears and creates: a write
        # through the link.
        if (
            standing is None
            and requested_entry is not None
            and stat.S_ISLNK(requested_entry.st_mode)
        ):
            raise RuntimeError(
                f'refusing to build the viewer into "{refused}": it is a dangling symlink; '
                f"{advice('remove the symlink', 'pass --out')}"
            )
        out_abs = Path(resolved_out)

        # Check-before-act: the output target is validated against the write rule
        # BEFORE any clean or write, UNCONDITIONALLY: the default `.leji/dist` and a
        # caller `--out` alike, with no out_rel-is-None fast path around it. It must resolve
        # INSIDE the repository (a `.leji/dist` symlinked out of the tree is refused, not
        # followed: the export folder is yours to copy wherever your host reads it from),
        # and either to its own role (`.leji/dist/`) or clear of `.leji/` altogether; a
        # DIFFERENT private role (`mounts`, `work`, `viewer`, a future one) is refused.
        # Resolved-vs-resolved, so neither a redirecting symlink nor a `.LEJI/` spelling
        # reaches a private role by looking like something else.
        out_verdict = writable_target(str(root_abs), str(out_abs), DIST_REL)
        if not out_verdict.ok:
            if out_verdict.outside_root:
                raise RuntimeError(outside_refusal)
            raise RuntimeError(
                f'refusing to build the viewer into "{refused}": it resolves into '
                f"{LEJI_DIR}/{out_verdict.role} (private), reserved for the tool's own "
                f"roles; {advice('remove the symlink', 'pass --out')}"
            )
        # The role reservation is EXACT for a caller-supplied `--out`: `.leji/dist` is the
        # one reserved name it may resolve to, never a path underneath it. (The check-before-act check
        # above allows a target anywhere inside its own role, which is what a generation
        # target needs; an export target is the single directory the role names.)
        if out_rel is not None and str(out_abs).startswith(str(dist_abs) + os.sep):
            raise RuntimeError(
                f'refusing to build the viewer into "{out_rel}": {DIST_REL} is the '
                "reserved export target itself, never a path inside it"
            )
        # The output must stay clear of the context root in BOTH directions, so an export
        # never deletes governed content or the layer that contains it, and it says so as a
        # usage error before work starts. The default `.leji/dist` is held to it as a `--out`
        # is, since a link can put it anywhere in the repository; where it stands at its own
        # place, it may stand inside the context root, as it does in a layer whose root is the
        # repository. A location is compared with a location: the content root's, or its
        # spelling when its walk left the repository. A context root that cannot be placed
        # refuses, since nothing can be compared with it; and two locations spelled apart are
        # compared as entries, since the disk can take one for the other.
        out_at = str(out_abs)
        own_place = out_rel is None and out_at == str(dist_abs)
        collides = (
            out_at == str(root_abs)
            or out_at == content_at
            or not resolved_within_root(str(root_abs), out_abs)
            or (not own_place and out_at.startswith(content_at + os.sep))
            or content_at.startswith(out_at + os.sep)
        )
        if not collides and inside:
            collides = _stands_in(str(root_abs), content_at, out_at) or (
                not own_place and _stands_in(str(root_abs), out_at, content_at)
            )
        if collides or not placed:
            rule = (
                "must be a path inside the repository, and must not be the repository root, the "
                "context root, inside the context root, or a directory containing the context root"
            )
            raise RuntimeError(
                f'refusing to build the viewer into "{DIST_REL}": it {rule}; '
                f"{advice('remove the symlink', 'pass --out')}"
                if out_rel is None
                else f'refusing to build the viewer into "{out_rel}": --out {rule}'
                f"{'; leave out --out' if default_only else ''}"
            )
        # Never remove a directory this command did not write: the export clears a
        # previous export, and refuses anything else that is already occupied.
        if not _clearable_export(root_abs, out_abs, standing):
            shown = out_rel if out_rel is not None else os.path.relpath(out_abs, root_abs)
            raise RuntimeError(
                f'refusing to build the viewer into "{shown}": the target exists and is '
                "neither empty nor a previous viewer export; "
                f"{advice('remove it', 'pick another --out')}"
            )
        return JudgedTarget(resolved_out, standing)

    out_abs = Path(judge_output().location)
    out_display = os.path.relpath(out_abs, root_abs)

    # The output path has passed every check, so the chrome is regenerated only now: an
    # export refused above has written nothing, the viewer included.
    gen = generate_viewer(root, manifest, ignore_context)
    # Never run the destructive export when generation failed (e.g. a symlinked rootPath
    # escaping the layer): the viewer was not written, so there is nothing to export.
    if any(f.severity == "error" for f in gen.findings):
        return BuildResult(out=out_display, findings=gen.findings, wrote=False)
    # The export reads the chrome by name, at the viewer directory's location; each file is
    # checked against the servable whitelist in copy_chrome below, and the generation pass
    # above has already refused a `.leji/viewer/` that does not resolve inside its own role.
    viewer_loc = resolved_under_root(str(root_abs), role_abs(str(root_abs), VIEWER_REL))
    out_content = out_abs / "content"

    # Every destination act below goes through the write chokepoint with the export's
    # own role, one resolved check per act rather than one verdict inherited by a whole
    # tree: a descendant of the output directory swapped to a symlink after the target
    # was judged is caught at the file it would have redirected. A refusal is a hard
    # stop mid-run, since it can only mean the tree moved under the export.
    def mkdir_dest(dest_abs: Path) -> None:
        made = mkdirp_guarded(str(root_abs), str(dest_abs), DIST_REL)
        if not made.ok:
            raise _refused_dest(root_abs, dest_abs, made.verdict)

    def write_dest(dest_abs: Path, content: bytes | str) -> None:
        verdict = write_file_guarded(str(root_abs), str(dest_abs), DIST_REL, content)
        if not verdict.ok:
            raise _refused_dest(root_abs, dest_abs, verdict)

    # Check-before-act level-2 (boundary skip): a real, otherwise-servable read source withheld
    # because its RESOLVED path lands in a private role says why exactly once (on
    # stderr, never on stdout, never in the `--json` object), so the boundary answers
    # the "why isn't my doc showing?" question instead of dropping silently. A routine
    # dot-entry or ordinary symlink stays silent (a clean build has dozens of those);
    # this speaks only when the whitelist actually withheld something servable-looking.
    boundary_skipped: set[str] = set()

    def boundary_skip(child_rel: str, real: str) -> None:
        if child_rel in boundary_skipped:
            return
        boundary_skipped.add(child_rel)
        line = (
            f"skipped {child_rel}: resolves into "
            f"{LEJI_DIR}/{leji_role(str(root_abs), real)} (private); not served or exported"
        )
        if print_line is not None:
            print_line(line)
        else:
            sys.stderr.write(f"{line}\n")

    # Enumerate the content root (every file and directory /content will carry),
    # skipping ALL dotfiles/dot-dirs and symlinks: an export is a self-contained
    # snapshot, and a symlink or dot-path (.git, .secret.md) must never leak into it.
    # Explicit walk, not copytree, so the default output dir under the content root
    # isn't copied into itself. Enumerating BEFORE the clean below is what lets the
    # rendering lint read exactly the set the export will carry while the target is
    # still untouched; the copy then replays this list. Each directory is listed at the
    # location the walk gave it, so a child is that location plus its name, with no link
    # above it.
    carried: list[_Carried] = []

    def walk_content(rel: str, src_dir: str) -> None:
        with os.scandir(src_dir) as it:
            entries = sorted(it, key=lambda e: name_key(e.name))
        for entry in entries:
            if entry.name.startswith("."):
                continue
            child_rel = entry.name if rel == "" else f"{rel}/{entry.name}"
            child_abs = Path(src_dir) / entry.name
            # A symlink is never exported (snapshot semantics). An ordinary one is a
            # routine, silent exclusion; one resolving into a private role is a
            # boundary skip: a servable-looking source withheld, named once on stderr.
            # One whose walk leaves the root has no location and is left out silently.
            if entry.is_symlink():
                real = resolved_under_root(str(root_abs), str(child_abs))
                if real is not None and not servable_path(str(root_abs), real):
                    boundary_skip(child_rel, real)
                continue
            # Second line of defense behind the --out containment above: the export
            # never walks into itself, whatever the output path turns out to be.
            if child_abs == out_abs:
                continue
            # The servable-roots whitelist, mirrored on the export side: the only
            # `.leji/` content an export may read is `viewer/`, and it reads that by
            # name below. Independent of the dot-skip above, which also covers it; a
            # withheld servable-looking source is named once, exactly as a boundary skip.
            if not servable_path(str(root_abs), str(child_abs)):
                real = resolved_under_root(str(root_abs), str(child_abs))
                if real is not None and not servable_path(str(root_abs), real):
                    boundary_skip(child_rel, real)
                continue
            if entry.is_dir(follow_symlinks=False):
                # Entering a directory follows it, so it is walked before it is listed;
                # one the walk refuses contributes nothing.
                child_loc = resolved_under_root(str(root_abs), str(child_abs))
                if child_loc is None:
                    continue
                # On Windows a junction reads as a directory here, so the place it leads to
                # is asked before it is listed: the skip names the folder, and no name in it.
                if not servable_path(str(root_abs), child_loc):
                    boundary_skip(child_rel, child_loc)
                    continue
                carried.append(_Carried(rel=child_rel, is_dir=True))
                walk_content(child_rel, child_loc)
            elif entry.is_file(follow_symlinks=False):
                # Active types never ride along: the export is meant to be hosted, and
                # a static host would serve them as same-origin documents with no policy.
                if child_abs.suffix.lower() in ACTIVE_EXTENSIONS:
                    continue
                carried.append(_Carried(rel=child_rel, is_dir=False))

    if content_loc is not None:
        walk_content("", content_loc)

    # The stored index is copied as it stands, so one that lists a document in leji's
    # private folder would publish what an earlier run read there. It is refused before
    # anything is cleared; an index the export does not carry is not asked. Which carried file
    # is the index is asked of the disk, by device and number, so any spelling the disk takes
    # for the file is that file; on Windows the numbers are the volume's serial number and the
    # file's index on it. A file whose numbers cannot be read counts as the index. When the
    # declared path cannot be looked up, no carried file can be told from the index, so the
    # export stops.
    index_rel = effective_index_path(manifest)
    declared = placed_on_disk(str(root_abs), str(rooted(root_abs, index_rel)))
    if content_loc is not None and declared.outcome == "unknown":
        raise RuntimeError(
            f"{index_rel} cannot be looked up; check the permissions on its path, then export again"
        )
    if content_loc is not None and declared.location is not None:
        for item in carried:
            if item.is_dir or not same_file(declared.location, str(rooted(content_loc, item.rel))):
                continue
            listed = stored_index_lists_private(root, manifest, join_under_root(root_dir, item.rel))
            if listed == "private":
                raise RuntimeError(
                    f"{index_rel} lists documents in leji's private folder; "
                    "run leji index, then export again"
                )
            if listed == "unknown":
                raise RuntimeError(
                    f"{index_rel} lists documents that cannot be looked up; check the "
                    "permissions on their paths, run leji index, then export again"
                )

    # A carried source is BOUND to its bytes at the moment it is used, not trusted from
    # the walk: between enumeration and use, the file (or any directory above it) can
    # become a symlink, and a read or copy by path then follows it past every check the
    # walk made. So each source is resolved by the walk from the root, the RESOLVED path
    # is judged against the content root's location and the servable whitelist, and its
    # bytes come from the descriptor fstat proved a regular file: check and use hold the
    # same inode. A source that fails is dropped from the export with the same
    # check-before-act semantics the walk applies: silent for an ordinary redirect, a
    # vanished file or a path whose walk leaves the root, named once on stderr when it
    # resolves into a private role.
    def carried_source(real: str) -> bool:
        return (
            content_loc is not None
            and servable_path(str(root_abs), real)
            and (real == content_loc or real.startswith(content_loc + os.sep))
        )

    # The walk a carried source takes, at the check and at the recheck: the location
    # form's walk, under the root this run judged and held for the run, as every guarded
    # act of the export holds it. The location form would resolve the root again on each
    # call, and that resolution reads back the letter case of every name above the root,
    # once per walk.
    def carried_location(p: str) -> str | None:
        walk = _located_within_root(str(root_abs), str(root_abs), p)
        return walk.location if walk.outcome == "inside" else None

    def open_carried(child_rel: str) -> tuple[int, str] | None:
        src = open_verified_source(
            str(content_abs / child_rel),
            carried_source,
            resolve=carried_location,
        )
        if src.fd is None and src.real is not None and not servable_path(str(root_abs), src.real):
            boundary_skip(child_rel, src.real)
        return None if src.fd is None or src.real is None else (src.fd, src.real)

    # The rendering lint (`adoption/rendering.md`): every markdown document the export
    # will carry under content/, governed and reference alike, since anything served
    # can diverge across renderers. It reads the layer's own files (the author's bytes
    # at the author's line numbers, which is what a finding must point at), never the
    # generated chrome pages, which no one edits and every run rewrites. Each document
    # is read EXACTLY ONCE, and the bytes read are the bytes exported below: the lint's
    # verdict and the exported file are then the same document, with no window in which
    # one is judged and the other written. Only markdown is held here (the set the lint
    # reads), with the location it was read from; every other file goes through the
    # copy.
    lint: list[Finding] = []
    linted: dict[str, tuple[bytes, str]] = {}
    for item in carried:
        if item.is_dir or not item.rel.lower().endswith(".md"):
            continue
        opened = open_carried(item.rel)
        if opened is None:
            continue
        fd, real = opened
        try:
            data = read_all(fd)
        finally:
            os.close(fd)
        linted[item.rel] = (data, real)
        repo_rel = item.rel if root_dir == "." else f"{root_dir}/{item.rel}"
        lint.extend(render_lint_findings(repo_rel, data.decode("utf-8", "replace")))
    # Canonical order for the whole result: (path, line, rule, construct). The walk is
    # directory order, so the sort is what makes two runs (and three SDKs) report the
    # same sequence.
    findings = sort_findings([*gen.findings, *lint])

    # The `--strict` gate, and the last thing before the first byte moves: the refusals
    # above are about the destination (exit 2, whatever the flags say), while strict is
    # about the layer: a lint finding fails the run, and because the gate sits ahead of
    # the clean below, a pre-existing export is left exactly as it was. The pipeline is
    # regenerate -> check -> clear-and-write, in that order, so the promise holds for
    # every check that lands in it later.
    if strict and any(f.rule in STRICT_LINT_RULES for f in findings):
        return BuildResult(out=out_display, findings=findings, wrote=False)

    # The output is judged again, whole, directly before the clear: generation can create
    # the context root, and what stands at either place can change while it runs. Both
    # locations are found afresh, and the clear is handed the output judged here with what
    # stood there, so it refuses where its own walk finds another. A refusal here clears
    # nothing; the generated viewer, and an `overview.md` generation created, stay.
    judged_out = judge_output()
    out_abs = Path(judged_out.location)
    out_content = out_abs / "content"
    # Clean rebuild so a removed source file never lingers in the export.
    cleared = rm_guarded(str(root_abs), str(out_abs), DIST_REL, judged_out)
    if not cleared.ok:
        raise _refused_dest(root_abs, out_abs, cleared)
    mkdir_dest(out_content)
    # The output role exists: ensure the tool's own ignore file, as every role
    # establisher does. The generation pass above shares this run's context, so an
    # existing file is noticed once for the whole invocation rather than per role.
    if ensure_leji_ignore_file(str(root_abs), ignore_context) == "refused":
        raise RuntimeError(
            f'refusing to write "{LEJI_IGNORE_REL}": it does not resolve to a regular '
            f"file inside {LEJI_DIR}/; remove the symlink"
        )
    # Each inheriting profile's resolved page, by its own path under the content root.
    own_pages = _resolved_profile_pages(str(root_abs), manifest)
    own_page = dict(own_pages)

    def judged(rel: str, real: str, data: bytes) -> str | None:
        return _served_profile_page(
            str(root_abs),
            lambda: manifest,
            real,
            data,
            rel if root_dir == "." else f"{root_dir}/{rel}",
        )

    # Only a file that opens with `---` can declare `inherits`, so any other streams. One
    # that does is held, judged like a markdown file, written with its source's mode, and
    # released before the next file. The three bytes are read and the descriptor set
    # back to its start, so the stream or the whole read that follows begins at the
    # first byte.
    def held_bytes(rel: str, fd: int, real: str) -> bytes | None:
        own = own_page.get(rel)
        if own is not None:
            return text_bytes(own)
        head = os.read(fd, 3)
        os.lseek(fd, 0, os.SEEK_SET)
        if head != b"---":
            return None
        data = read_all(fd)
        page = judged(rel, real, data)
        return data if page is None else text_bytes(page)

    # A carried file that declares `inherits` is written as authored only when it is no
    # profile of the layer. Otherwise it is written as the page the local server answers
    # for it: the resolved profile, or its findings. A file at a path a resolved profile
    # page is written for takes that page. Every other file is judged on the bytes about
    # to be written, by the function the server calls before it sends a file.
    for item in carried:
        dest = out_content / item.rel
        if item.is_dir:
            mkdir_dest(dest)
            continue
        # Markdown was read once already: the exported file is that snapshot, so what
        # the lint judged is what the export carries. A document the re-check dropped
        # has no snapshot and is not exported.
        #
        # The overview homepage, when it is no page, is the one path whose exported copy
        # is not its source: the layer map is substituted between its markers here, after
        # the lint has judged the source bytes, from the entries the generation above
        # already projected. The layer's own file is not touched, and the map an export
        # carries is the map the local server renders from the same function.
        if item.rel.lower().endswith(".md"):
            held = linted.get(item.rel)
            if held is not None:
                snapshot, real = held
                page = own_page.get(item.rel)
                if page is None:
                    page = judged(item.rel, real, snapshot)
                if page is not None:
                    write_dest(dest, page)
                    continue
                if item.rel == OVERVIEW_REL:
                    # `errors="replace"` mirrors Node's Buffer.toString('utf8'), which
                    # substitutes rather than throwing on invalid bytes.
                    rendered = render_overview(
                        snapshot.decode("utf-8", errors="replace"),
                        manifest,
                        gen.index_entries,
                        gen.category_names,
                    )
                    if rendered.markers_found:
                        snapshot = text_bytes(rendered.text)
                write_dest(dest, snapshot)
            continue
        opened = open_carried(item.rel)
        if opened is None:
            continue
        fd, real = opened
        try:
            _copy_from_descriptor(fd, root_abs, dest, held_bytes(item.rel, fd, real))
        finally:
            os.close(fd)
    # Every inheriting profile's page is also written at its own path, exactly as the
    # local server renders it, a path the walk does not carry (a link, or one behind a
    # link) included. Each page is judged as a location under the root and kept only
    # inside the export's own content directory, itself a location: the output location
    # plus the directory this run created after clearing it.
    for rel, page in own_pages:
        target = resolved_under_root(str(root_abs), str(rooted(out_content, rel)))
        if target is None or not target.startswith(str(out_content) + os.sep):
            continue
        write_dest(Path(target), page)

    # One generated chrome file into the export, by its directory's location plus its
    # name, so no link stands above it; ``src_rel`` names it in a refusal. The file is
    # walked from the root first, before any test that follows a link: a file with no
    # location is refused. A symlink is not a generated file: the link test reads the
    # name without following it, the file test reads the location, and the bytes come
    # from the same guarded open the content copy uses (the location the walk resolves
    # judged by the whitelist, the descriptor proved to be that file), so nothing planted
    # inside the chrome tree can pull a private role's bytes along, and no copy reopens a
    # checked path.
    def copy_chrome(src_abs: Path | None, src_rel: str, dest_abs: Path) -> None:
        refusal = RuntimeError(
            f'refusing to export "{src_rel}": '
            f"the export carries only generated files from {VIEWER_REL}/"
        )
        located = None if src_abs is None else resolved_under_root(str(root_abs), str(src_abs))
        if src_abs is None or located is None:
            raise refusal
        if src_abs.is_symlink() or not Path(located).is_file():
            raise refusal
        fd = open_verified_source(
            str(src_abs),
            lambda real: servable_path(str(root_abs), real),
            resolve=lambda p: resolved_under_root(str(root_abs), p),
        ).fd
        if fd is None:
            raise refusal
        try:
            _copy_from_descriptor(fd, root_abs, dest_abs)
        finally:
            os.close(fd)

    # The chrome asset tree, entry by entry rather than a blanket tree copy:
    # dot-entries and symlinks are skipped exactly as the content walk skips them.
    # Entering a directory follows it, so each is walked before it is listed and is
    # listed at its location; one the walk refuses contributes nothing.
    def copy_chrome_tree(src_abs: Path | None, src_rel: str, dest_abs: Path) -> None:
        dir_loc = None if src_abs is None else resolved_under_root(str(root_abs), str(src_abs))
        if dir_loc is None:
            return
        mkdir_dest(dest_abs)
        with os.scandir(dir_loc) as it:
            entries = sorted(it, key=lambda e: name_key(e.name))
        for entry in entries:
            if entry.name.startswith(".") or entry.is_symlink():
                continue
            child_src = Path(dir_loc) / entry.name
            child_rel = f"{src_rel}/{entry.name}"
            child_dest = dest_abs / entry.name
            if entry.is_dir(follow_symlinks=False):
                copy_chrome_tree(child_src, child_rel, child_dest)
            elif entry.is_file(follow_symlinks=False):
                copy_chrome(child_src, child_rel, child_dest)

    def copy_named(name: str, dest_abs: Path) -> None:
        src_abs = None if viewer_loc is None else Path(viewer_loc) / name
        copy_chrome(src_abs, f"{VIEWER_REL}/{name}", dest_abs)

    # The generated sidebar and Manifest page are served as if at the content root.
    copy_named("_sidebar.md", out_content / "_sidebar.md")
    copy_named("_manifest.md", out_content / "_manifest.md")
    # The route list and the not-found page the boot script reads, frozen with the tree.
    copy_named(ROUTES_REL, out_content / ROUTES_REL)
    copy_named(NOT_FOUND_REL, out_content / NOT_FOUND_REL)
    # The Decisions page exists only where the layer declares a decisions category,
    # so the copy is conditional on the same predicate the generation used.
    if has_decisions_page(manifest):
        copy_named(DECISIONS_REL, out_content / DECISIONS_REL)
    # The viewer assets at the web root.
    assets = None if viewer_loc is None else Path(viewer_loc) / "assets"
    copy_chrome_tree(assets, f"{VIEWER_REL}/assets", out_abs / "assets")
    # index.html at the web root, with the protect-your-context warning prepended. The
    # export flavor is GENERATED here, by the same code path that wrote the served one,
    # with the base that lets the tree host under a subpath: the servable area never
    # holds export-flavored bytes, and no emitted HTML is rewritten after the fact. Its
    # resolution warnings were reported by the generation run above, so this pass
    # discards them; its category names are that run's too.
    index_html = _build_index_html(root, manifest, EXPORT_BASE, [], gen.category_names)
    write_dest(
        out_abs / "index.html",
        f"<!--\n  Leji viewer (leji viewer build).\n  {PROTECT_WARNING}\n-->\n{index_html}",
    )

    return BuildResult(out=os.path.relpath(out_abs, root_abs), findings=findings, wrote=True)
