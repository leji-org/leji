"""Filesystem helpers; all returned paths are repository-root-relative POSIX."""

from __future__ import annotations

import errno
import os
import re
import secrets
import shutil
import stat
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from .diskname import name_key, text_bytes
from .layout import (
    LEJI_IGNORE_REL,
    TargetVerdict,
    leji_role,
    role_abs,
    rooted_text,
    servable_path,
    writable_target,
)


def to_posix(p: str) -> str:
    return p.replace(os.sep, "/")


def rooted(root: str | os.PathLike[str], rel: str) -> Path:
    """``rel``, a path a layer authors, under ``root`` as text (:func:`rooted_text`):
    a drive, a leading separator or a UNC prefix in it cannot replace the root, as it
    can in a ``Path`` join. The result is judged by the walk like any other path.

    The root part is cleaned first, as a join cleans it in the other SDKs: the walk holds
    the root by its cleaned spelling, so a root spelled ``sub/../repo`` would otherwise
    give candidates no spelling of the root begins with. The authored part is appended
    as written and left to the walk, which reads it as the kernel does."""
    return Path(rooted_text(os.path.normpath(os.fspath(root)), rel, os.sep))


#: The stops at which the kernel's own next call on the caller's spelling stops at or
#: before the place the walk stopped, through the same links the walk judged inside: a
#: loop and the hop budget (the kernel's own link limit is lower), a name, ``.`` or
#: ``..`` under a regular file (``ENOTDIR`` there), and a component name too long (the
#: kernel refuses that same component).
_LENIENT_STOPS = frozenset({"a loop", "the hop budget", "under a non-directory", "a name too long"})


def is_contained(root: str, candidate: Path) -> bool:
    """True when ``candidate`` stays under ``root``, answered by the containment walk
    alone (:func:`_walk_within_root`): inside, or stopped inside the root on a shape at
    which the caller's own kernel call stops at or before the same place.

    The LENIENT containment form, and READ-side only: it never guards a write, a
    clear, or any decision a write depends on: those go through
    :func:`resolved_within_root` and the chokepoint, which fail closed. It survives
    because a caller that follows it with an existence test (``is_file``, ``exists``)
    must still read a layer whose entry the walk could not settle for a reason that
    proves nothing outside the root is reached, where the strict form says no. A
    permission or input/output failure, an unreadable link, a path too long as a whole
    and, on Windows, an entry the walk cannot classify prove nothing about where a later
    call stops, so they are False, as is every escape and a root that never stood."""
    root_real = _standing_root(root)
    if root_real is None:
        return False
    walk = _walk_within_root(os.fspath(root), root_real, os.fspath(candidate), True)
    if walk.outcome == "inside":
        return True
    return walk.outcome == "unsettled" and walk.entered and walk.stop in _LENIENT_STOPS


#: Linux, where a name can be asked of one opened directory without listing it.
_LINUX = sys.platform == "linux"


def _swapped_spelling(name: str) -> str | None:
    """``name`` with each ASCII letter's case swapped, or None when a lookup cannot
    confirm the name's spelling: it is empty, holds a character outside ASCII, or holds
    ``K``, ``;`` or a backtick, the ASCII characters another code point decomposes to
    canonically."""
    if name == "" or not name.isascii() or any(c in "K;`" for c in name):
        return None
    return name.swapcase()


def _held_as_given(directory: str, name: str, swapped: str) -> bool:
    """True when ``directory``, opened for reading and asked relative to its descriptor,
    holds ``name`` and holds nothing under ``swapped``, the name with its letters' case
    swapped; a name with no letter is held once the directory opens. False means "read
    the listing". ``<directory>/.`` opens only a directory, and the descriptor is closed
    before this returns."""
    try:
        fd = os.open(_below(directory, ["."]), os.O_RDONLY | os.O_CLOEXEC | _O_BINARY)
    except OSError:
        return False
    try:
        if swapped == name:
            return True
        os.lstat(name, dir_fd=fd)
        try:
            os.lstat(swapped, dir_fd=fd)
        except FileNotFoundError:
            return True
        return False
    except OSError:
        return False
    finally:
        try:
            os.close(fd)
        except OSError:
            pass  # the answer is already decided; closing cannot change it


def _entry_reached(directory: str, name: str, entries: list[str], link: bool = False) -> str:
    """The entry of ``entries``, which ``directory`` holds, that the system reaches at
    ``name``: every entry is asked, without following it, and exactly one may be no link
    and have the device and file number ``name`` has, since two that look the same cannot
    be told apart. ``link`` lets that one be a link, for a caller that has typed it as
    one. Raises ``OSError`` when none or several do, or when a lookup fails or gives no
    file number, which Windows does for an entry it cannot open. An entry gone since the
    listing is passed over."""
    at = os.lstat(_below(directory, [name]))
    if at.st_ino == 0:
        raise OSError(f"no file number for {name!r}")
    same = []
    for entry in entries:
        try:
            st = os.lstat(_below(directory, [entry]))
        except FileNotFoundError:
            continue
        if (link or not stat.S_ISLNK(st.st_mode)) and (st.st_dev, st.st_ino) == (
            at.st_dev,
            at.st_ino,
        ):
            same.append(entry)
    if len(same) != 1:
        raise OSError(f"no single entry answers to {name!r}")
    return same[0]


def _real_name(directory: str, name: str, link: bool = False) -> str:
    """The filesystem's own spelling of ``name`` inside ``directory``: ``name``
    itself when the directory holds it verbatim or holds no entry that differs from it
    only in case, otherwise the entry the system reaches at it (:func:`_entry_reached`):
    an entry equal only in letters can be another one, a link elsewhere included. On
    Windows it is the first entry that differs only in case.

    This is what closes case-variant role aliasing, which Node closes with
    ``realpathSync.native``: on a case-insensitive volume ``.LEJI/mounts`` opens the
    very directory ``.leji/mounts`` names, yet compares unequal to it as a string,
    so a decision made on the spelling is not a decision about the file.
    ``os.path.realpath`` hands back the spelling it was given, so the canonical name
    is read from the directory itself. A directory that denies enumeration (permission
    or I/O) makes the canonical spelling unknowable, so the error propagates and the
    whole path is unresolvable: a directory can refuse to be listed while still
    allowing traversal and writes through it, and falling back to the caller's
    spelling would let a ``.LEJI/`` alias be judged as a location outside the roles it
    actually opens. Mere nonexistence is not a failure: that is the not-yet-created
    target the caller rebuilds lexically. ``link`` lets the entry reached be a link."""
    try:
        entries = os.listdir(directory)
    except FileNotFoundError:
        return name
    folded = ""
    for entry in entries:
        if entry == name:
            return name  # the volume holds this exact spelling
        if folded == "" and entry.casefold() == name.casefold():
            folded = entry
    if folded and not _WINDOWS:
        return _entry_reached(directory, name, entries, link)
    return folded or name


def _canonical_case(base: str, abs_path: str) -> str:
    """``abs_path`` (existing and symlink-free) with each component below ``base``
    spelled as the filesystem holds it.

    ``base`` is a prefix already known to be canonical (the resolved repository
    root at every check-before-act call site), so the walk stays inside the tree the decision is
    about instead of reading every directory from the filesystem root down. An
    empty base, or a path outside it, canonicalizes from the volume root. The
    ``OSError`` a component's directory raises travels out: a spelling that cannot be
    read back is not a spelling to decide on.

    On Linux a name :func:`_swapped_spelling` accepts is first asked of its directory
    (:func:`_held_as_given`), and a name held as given needs no listing. After the first
    answer that does not confirm a name, every later name of this call is listed."""
    if base and abs_path == base:
        return base
    if base and abs_path.startswith(base + os.sep):
        current, rest = base, abs_path[len(base) + 1 :]
    else:
        drive, tail = os.path.splitdrive(abs_path)
        current, rest = drive + os.sep, tail.lstrip(os.sep)
    if rest == "":
        return current
    asking = _LINUX
    for segment in rest.split(os.sep):
        if segment:
            swapped = _swapped_spelling(segment) if asking else None
            if swapped is not None and _held_as_given(current, segment, swapped):
                current = _below(current, [segment])
                continue
            asking = asking and swapped is None
            current = os.path.join(current, _real_name(current, segment))
    return current


def _native_realpath(base: str, abs_path: str) -> str:
    """Resolve every symlink in ``abs_path`` AND canonicalize the case of each
    component below ``base``, the two halves of Node's ``realpathSync.native``.
    Raises ``OSError`` exactly as a strict resolution does: from either half, since
    either failing fails the whole resolution."""
    return _canonical_case(base, os.path.realpath(abs_path, strict=True))


def _bare(abs_path: str) -> str:
    """``abs_path`` as the kernel reads its components: every run of separators after
    the drive folded to one, then a trailing separator dropped, the filesystem root
    kept. A run names no component, so the fold never adds, removes or reorders a
    ``.`` or a ``..``."""
    drive, rest = os.path.splitdrive(abs_path)
    if os.altsep:
        rest = rest.replace(os.altsep, os.sep)
    names = [name for name in rest.split(os.sep) if name]
    return drive + (os.sep if rest.startswith(os.sep) else "") + os.sep.join(names)


def _spelled_under(directory: str, names: list[str]) -> str:
    """``directory`` with ``names`` appended by separator and never normalized, so what
    they spell is left to the next native resolution."""
    tail = os.sep.join(names)
    return directory + tail if directory.endswith(os.sep) else directory + os.sep + tail


def _link_next(link: str) -> str | None:
    """Where a write through the link at ``link`` goes next: its target text as
    written when it is absolute, else appended unresolved to the link's directory as
    spelled. None when the link cannot be read."""
    try:
        target = os.readlink(link)
    except OSError:
        return None
    if os.path.isabs(target):
        return target
    return _spelled_under(os.path.dirname(link), [target])


def resolved_path(abs_path: str) -> str | None:
    """``abs_path`` with every symlink in it resolved, and with the filesystem's own
    spelling of each existing component, so a case-variant path on a
    case-insensitive filesystem comes back canonical. A path that does not exist yet
    resolves through its nearest existing ancestor, with the remainder re-appended,
    so a caller can judge a write target before anything is created under it. None
    when even the ancestor cannot be resolved.

    Judge with this whenever a decision and the write it guards must be about the
    same path: a lexical comparison answers for the spelling, not for the file."""
    return resolved_path_under("", abs_path)


#: The most links one resolution follows by hand: the largest finite follow budget
#: among the three SDKs' native resolvers (Go's ``filepath.EvalSymlinks``), the same in
#: all three, and far inside the interpreter's default recursion limit.
_MAX_LINK_HOPS = 255


def resolved_path_under(
    base: str, abs_path: str, *, seen: set[str] | None = None, hops: int = 0
) -> str | None:
    """:func:`resolved_path` with a prefix already known to be canonical (the
    resolved repository root, which every check-before-act call site holds), so only the
    components below it are read back from the filesystem. Semantics are identical;
    a path that resolves outside ``base`` is canonicalized in full.

    Where the native resolution stops at a missing component, the hand-follow below
    does only what it cannot: it follows a link whose target is missing, and rebuilds
    what lies below the nearest existing ancestor. A link's target text is never
    interpreted here, only appended, unresolved, to the link's directory as spelled,
    so the next native resolution reads it the way the kernel does, each link in it
    before the ``..`` after it: normalizing it first judges a path no write would
    reach. Every component the hand-follow inspects is read at its bare spelling
    (:func:`_bare`), because ``lstat`` of a spelling that ends in a separator follows
    the final link it names, and a run of separators is no component. It is one loop,
    not a recursion, so the interpreter's recursion limit is never what bounds it.

    ``seen`` and ``hops`` carry one resolution's state across the links it follows by
    hand; every caller passes ``base`` and ``abs_path`` alone."""
    at = abs_path

    # realpath refuses a loop it can follow to its end (it raises, refused below), but a
    # chain with a missing component is reported absent before any loop in it is seen,
    # so each spelling this resolution enters is tracked exactly as produced: one that
    # leads back to a spelling already entered is refused as the loop it is, and a chain
    # that never repeats but never settles (a component added per hop) is refused once
    # the hops reach _MAX_LINK_HOPS.
    def enter(next_path: str) -> bool:
        nonlocal seen, at
        if seen is None:
            seen = {abs_path}
        if next_path in seen:
            return False
        seen.add(next_path)
        at = next_path
        return True

    while True:
        try:
            return _native_realpath(base, at)  # path exists (overwrite target, vendor file)
        except FileNotFoundError:
            pass
        except (OSError, RecursionError):
            # Only genuine nonexistence is rebuilt from the nearest existing ancestor. A
            # permission or I/O error (EACCES, EIO, ELOOP, ENOTDIR, …) means the path
            # exists but cannot be resolved: it FAILS the check rather than being
            # reconstructed as if it were an absent write target: a resolved decision
            # and the write it guards must be about the same real path. A chain realpath
            # cannot finish within the recursion limit (it recurses once per link before
            # Python 3.13) cannot be resolved either.
            return None
        bare = _bare(at)
        # A dangling symlink at the final component: realpath cannot follow it to a
        # missing target, but a write WOULD follow it there, so follow the link rather
        # than treating its own name as the location. The location checked is then the
        # location a write through this path reaches. A missing final component that is
        # not a symlink falls through to the ancestor walk, the normal not-yet-created
        # write target.
        if os.path.islink(bare):
            if hops >= _MAX_LINK_HOPS:
                return None
            next_path = _link_next(bare)
            if next_path is None or not enter(next_path):
                return None
            hops += 1
            continue
        # Walk to the nearest existing ancestor. A dangling symlink in an INTERMEDIATE
        # component is not "absent": a write would follow it, so the walk follows it too
        # and re-roots the remainder onto the link's target, rather than climbing past it
        # and rebuilding the link's own name. The location checked is then the location a
        # write through this path reaches.
        p = os.path.dirname(bare)
        below = [os.path.basename(bare)]
        relinked: str | None = None
        while not os.path.exists(p) and os.path.dirname(p) != p:
            try:
                mode = os.lstat(p).st_mode
            except FileNotFoundError:
                mode = 0
            except OSError:
                return None  # p is present but cannot be lstat'd (permission/I/O)
            if stat.S_ISLNK(mode):
                if hops >= _MAX_LINK_HOPS:
                    return None
                next_path = _link_next(p)
                if next_path is None:
                    return None
                relinked = _spelled_under(next_path, below)
                break
            below.insert(0, os.path.basename(p))
            p = os.path.dirname(p)
        if relinked is not None:
            if not enter(relinked):
                return None
            hops += 1
            continue
        try:
            ancestor = _native_realpath(base, p)
        except (OSError, RecursionError):
            return None
        # Every name kept lies below the first missing component, which is not a link, so
        # nothing can stand under it and a `..` there drops the name before it, as the
        # kernel would. A `..` that climbs back to the ancestor is in a directory where
        # links can stand, so the rest is handed to the native resolution again: no link
        # is followed, so no hop is counted, and every such entry consumes a name.
        names: list[str] = []
        rest: list[str] | None = None
        for i, name in enumerate(below):
            if name in ("", "."):
                continue
            if name != "..":
                names.append(name)
            elif not names:
                rest = below[i:]
                break
            else:
                names.pop()
                if not names:
                    rest = below[i + 1 :]
                    break
        if not rest:
            return os.path.join(ancestor, *names)
        if not enter(_spelled_under(ancestor, rest)):
            return None


#: The creation mode a guarded write hands the OS when the caller names none.
#: Spelled out because ``os.open`` defaults to ``0o777`` while the reference SDK's
#: write defaults to ``0o666``: taking Python's default would leave every generated
#: file executable, and the three SDKs would disagree on the modes they leave behind.
#: The process umask narrows it exactly as it does there.
_DEFAULT_CREATE_MODE = 0o666

#: The binary-mode flag, on every descriptor this module hands out to be read or written
#: with ``os.read`` and ``os.write``. Windows opens a descriptor in text mode unless told
#: otherwise: a raw read then drops the carriage return of each line ending and stops at
#: the first ``0x1a`` byte, and a raw write adds a carriage return before each line feed.
#: With the flag the bytes are the file's own. It is 0 where the platform has no text mode.
_O_BINARY: int = getattr(os, "O_BINARY", 0)


def guard_root(root: str) -> str:
    """The repository root as every guard judges it: absolute and realpath-resolved,
    falling back to the absolute spelling when it cannot be resolved at all. Both
    sides of the containment rule must come through the same resolver, or a root
    reached through a symlinked ancestor (``/tmp`` -> ``/private/tmp``) compares
    unequal to its own children and every write under it reads as an escape."""
    abs_path = os.path.abspath(root)
    return _resolve_root(abs_path) or abs_path


def _resolve_root(root: str) -> str | None:
    """The root's own resolution, the one place a native resolver is handed a path a
    containment check judges: the root's ancestors are the machine's, so resolving them
    natively reads nothing a repository controls. Every path below the root is resolved
    by :func:`_walk_within_root` instead."""
    return resolved_path(os.path.abspath(root))


def _standing_root(root: str | os.PathLike[str]) -> str | None:
    """The resolved root an entry that is handed an unresolved one walks from, or None
    when the root cannot be resolved or nothing stands there: such a root was never
    entered, so nothing under it is judged inside."""
    root_real = _resolve_root(os.fspath(root))
    if root_real is None:
        return None
    try:
        os.lstat(root_real)
    except OSError:
        return None
    return root_real


def resolved_within_root(root: str, candidate: Path) -> bool:
    """True when ``candidate`` resolves within ``root``, even when it does not yet
    exist, so a link that escapes the root is caught before a write creates anything
    under it. The path is walked from the resolved root and each link is judged by its
    target text before it is followed (:func:`_walk_within_root`), so the answer
    depends only on what is inside the root. The caller then acts on its own spelling,
    which the walk read the way the kernel will.

    Fails CLOSED: a path the walk cannot settle (permission or I/O error, a loop, a
    name under a regular file) is not within root. A containment check under a
    security contract answers "provably inside" or nothing."""
    root_real = _standing_root(root)
    if root_real is None:
        return False
    return _walk_within_root(os.fspath(root), root_real, os.fspath(candidate), True).outcome == (
        "inside"
    )


def resolved_under_root(root: str, abs_path: str) -> str | None:
    """The link-free location ``abs_path`` resolves to under ``root``, with each
    existing component spelled as the filesystem holds it, or None when the walk leaves
    the root or cannot settle. The location form for a caller that must act on the path
    the containment check judged rather than on its own spelling."""
    root_real = _standing_root(root)
    if root_real is None:
        return None
    walk = _located_within_root(root, root_real, abs_path)
    return walk.location if walk.outcome == "inside" else None


@dataclass(frozen=True)
class Placement:
    """Where a path resolves under a root, as :func:`placed_under_root` reads it:
    ``inside``, with the location :func:`resolved_under_root` gives and whether nothing
    stands there; or, with no location, ``escapes`` when the walk leaves the root,
    ``unplaceable`` when it loops or runs past the hop budget (it reaches no file), and
    ``unsettled`` when a step or a listing fails or the root cannot be resolved. A step
    below a file is unsettled too, and ``absent``: nothing can stand there."""

    outcome: Literal["inside", "escapes", "unplaceable", "unsettled"]
    location: str | None = None
    absent: bool = False


#: The walk's stops that prove it reaches no file.
_UNPLACEABLE_STOPS = frozenset({"a loop", "the hop budget"})

#: The walk's stop at a name below a file.
_BELOW_A_FILE = "under a non-directory"


def _lookup_failed(walk: _Walk) -> bool:
    """True when the walk stopped because it could not look something up, so what stands at
    the path cannot be told: any stop but the ones that prove nothing can be reached
    there."""
    proved = walk.stop == _BELOW_A_FILE or walk.stop in _UNPLACEABLE_STOPS
    return walk.outcome == "unsettled" and not proved


def placed_under_root(root: str, abs_path: str) -> Placement:
    """:func:`resolved_under_root`'s walk, with the reason it gives no location when it
    gives none: the same location when it gives one. A walk that loops or runs past the
    hop budget is unplaceable; one with a step or a listing that fails, or from a root
    that cannot be resolved or at which nothing stands, is unsettled."""
    root_real = _standing_root(root)
    if root_real is None:
        return Placement("unsettled")
    walk = _located_within_root(root, root_real, abs_path)
    if walk.outcome == "escapes":
        return Placement("escapes")
    if walk.outcome == "unsettled":
        if walk.stop in _UNPLACEABLE_STOPS:
            return Placement("unplaceable")
        return Placement("unsettled", absent=walk.stop == _BELOW_A_FILE)
    return Placement("inside", walk.location, walk.kind == "absent")


@dataclass(frozen=True)
class EntryUnderRoot:
    """What stands at a path's own name, as :func:`entry_under_root` reads it: the entry's
    kind and location, and for a link those of what it leads to, ``absent`` where nothing
    stands at its end. A link with no such end is ``escapes`` when it leaves the root,
    ``unreachable`` when it can reach nothing whatever is written under the root (a loop, the
    hop budget, a name below a file, a target text the walk refuses), and ``unsettled`` when
    a lookup fails; none of the three has a location."""

    kind: Literal["file", "dir", "other", "absent", "link", "escapes", "unreachable", "unsettled"]
    location: str = ""


def entry_under_root(root: str, abs_path: str) -> EntryUnderRoot | None:
    """What stands at ``abs_path``'s own name, a link there followed by the walk a guarded
    write resolves its target by, so never given as a ``link``. None when nothing stands at
    the name, and when its folder is absent, leaves the root or cannot be settled, so the
    name cannot be looked at. Nothing is opened to be read."""
    root_real = _standing_root(root)
    if root_real is None:
        return None
    own = _walk_within_root(root, root_real, abs_path, False)
    if own.outcome != "inside" or own.kind == "absent":
        return None
    if own.kind != "link":
        return EntryUnderRoot(own.kind, own.location)
    walk = _located_within_root(root, root_real, abs_path)
    if walk.outcome == "escapes":
        return EntryUnderRoot("escapes")
    if walk.outcome == "unsettled":
        refused_text = walk.stop in (_REREAD, _DOTDOT_AFTER_NAME)
        failed = _lookup_failed(walk) and not refused_text
        return EntryUnderRoot("unsettled" if failed else "unreachable")
    return EntryUnderRoot(walk.kind, walk.location)


@dataclass(frozen=True)
class DiskPlace:
    """Where the disk takes a path: the file or folder that stands there, with its location,
    nothing, or a lookup on the way that failed, so it cannot be told."""

    outcome: Literal["stands", "nothing", "unknown"]
    location: str | None = None


def placed_on_disk(root: str, abs_path: str) -> DiskPlace:
    """:func:`placed_under_root`, and where a link leads out of the root, where the disk
    takes it (:func:`_way_on_disk`). For a caller that asks which file a path is, and acts on
    no path it is given back outside the root."""
    placed = placed_under_root(root, abs_path)
    if placed.outcome == "unplaceable" or placed.absent:
        return DiskPlace("nothing")
    if placed.outcome == "inside":
        return DiskPlace("stands", placed.location)
    root_real = _standing_root(root)
    if placed.outcome == "unsettled" or root_real is None:
        return DiskPlace("unknown")
    _, failed, location = _way_on_disk(root_real, abs_path)
    if failed:
        return DiskPlace("unknown")
    return DiskPlace("nothing") if location is None else DiskPlace("stands", location)


def same_file(a: str, b: str) -> bool:
    """True when the two locations are one file, by its device and number. A file that cannot
    be asked counts as the same: this decides what is withheld."""
    try:
        return os.path.samestat(os.lstat(a), os.lstat(b))
    except OSError:
        return True


#: Windows reads paths by its own rules (volumes, prefixes, device names, lexical
#: normalization), so the walk applies them there and nowhere else.
_WINDOWS = os.sep == "\\"

#: The reparse tag of a junction, which the walk follows as a link.
_IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003

#: The name-surrogate bit: a reparse point that names another location, which ``lstat``
#: never opens through and the walk cannot judge unless it is a link or a junction.
_NAME_SURROGATE = 0x20000000

#: The longest name one directory entry holds: 255 bytes on POSIX filesystems, 255
#: UTF-16 units on Windows.
_NAME_MAX = 255


@dataclass
class _Walk:
    """One walk's outcome. ``escapes``: a step left the root. ``unsettled``: the walk
    could not finish, with the kind of stop and whether the root had been entered,
    which only the lenient form reads. ``inside``: the link-free location, what stands
    there, and the facts the metadata exception reads: the candidate's components after
    the root spelling it began with, the links followed, the missing names at the end,
    and whether the candidate's own final component was a link. ``names`` and
    ``existing`` are the location's components below the root and how many of them
    stand."""

    outcome: Literal["inside", "escapes", "unsettled"]
    stop: str = ""
    entered: bool = False
    root: str = ""
    location: str = ""
    kind: Literal["absent", "file", "dir", "other", "link"] = "absent"
    remainder: list[str] = field(default_factory=list)
    links: int = 0
    missing: int = 0
    final_link: bool = False
    names: list[str] = field(default_factory=list)
    existing: int = 0


def _escapes() -> _Walk:
    return _Walk("escapes")


def _unsettled(stop: str, entered: bool = True) -> _Walk:
    return _Walk("unsettled", stop=stop, entered=entered)


#: A path as the walk compares it: its volume (empty on POSIX; a drive or a UNC server
#: and share on Windows) and its components, ``.`` and ``..`` kept as written.
_Spelling = tuple[str, list[str]]


def _components(text: str) -> list[str]:
    """The components of a text, split at the platform's separators, empty ones dropped."""
    return [n for n in (text.replace("\\", "/") if _WINDOWS else text).split("/") if n]


def _spelling_of(abs_path: str) -> _Spelling:
    """An absolute path as a spelling. On Windows the volume is set aside by
    :func:`_split_root_win`, so a rooted path without one has an empty volume."""
    if not _WINDOWS:
        return "", _components(abs_path)
    drive, _, tail = _split_root_win(abs_path)
    return drive.replace("/", "\\"), _components(tail)


def _below(root_real: str, names: list[str]) -> str:
    """``root_real`` with ``names`` appended, one separator each."""
    if not names:
        return root_real
    base = root_real if root_real.endswith(os.sep) else root_real + os.sep
    return base + os.sep.join(names)


def _enter_root(candidate: _Spelling, held: list[_Spelling]) -> list[str] | None:
    """The candidate's components after the held spelling it begins with, the longest
    of several, as spelled; None when it begins with none. Compared as text: nothing is
    read to decide it, so nothing above the root is touched. ``.`` components are
    ignored on both sides, a ``..`` before entry is leaving the root, and letter case
    counts, except in a Windows volume."""
    volume, names = candidate
    best: tuple[int, list[str]] | None = None
    for held_volume, held_names in held:
        if _WINDOWS and volume.lower() != held_volume.lower():
            continue
        i = 0
        matched = 0
        ok = True
        for name in held_names:
            if name == ".":
                continue
            while i < len(names) and names[i] == ".":
                i += 1
            if i >= len(names) or names[i] != name:
                ok = False
                break
            i += 1
            matched += 1
        if ok and (best is None or matched > best[0]):
            best = (matched, names[i:])
    return None if best is None else best[1]


def _one_spelling(candidate: str) -> str:
    """The candidate as one absolute spelling, by one rule per platform, the one the
    kernel reads it by. On POSIX an absolute candidate is kept as given; a relative one
    is joined to the working directory, which ``getcwd`` returns with no link in it, so
    its leading run of ``.`` and ``..`` is reduced against that directory's components
    exactly as the kernel would climb them, and nothing after its first name is
    cleaned. On Windows it is the platform's full-path normalization, the reading every
    Win32 call makes, looked up at the call so a recorder sees what it is handed."""
    if _WINDOWS:
        return os.path.abspath(candidate)
    if os.path.isabs(candidate):
        return candidate
    base = _components(os.getcwd())
    names = _components(candidate)
    first = 0
    while first < len(names) and names[first] in (".", ".."):
        if names[first] == ".." and base:
            base.pop()  # at the filesystem root, `..` stays there
        first += 1
    return os.sep + os.sep.join(base + names[first:])


#: The device names Win32 reserves in every directory.
_RESERVED_DEVICE_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"}
    | {f"{prefix}{d}" for prefix in ("COM", "LPT") for d in "123456789\u00b9\u00b2\u00b3"}
)


def _reserved_device_name(name: str) -> bool:
    """True when Win32 would read ``name`` as a device: cut at its first ``.`` or ``:``,
    its trailing spaces stripped, upper-cased, it is a reserved name. Whatever follows
    the cut does not matter, an extension included, so the answer does not depend on
    the Windows version. Text only: ``ntpath.isreserved`` is 3.13 and later and refuses
    other characters too."""
    cuts = [i for i in (name.find("."), name.find(":")) if i != -1]
    base = (name[: min(cuts)] if cuts else name).rstrip(" ")
    return base.upper() in _RESERVED_DEVICE_NAMES


def _reread_by_win32(name: str) -> bool:
    """True when Win32 would read ``name`` as something other than what is written: a
    device (:func:`_reserved_device_name`), or, when it ends in a dot or a space, the name
    without that ending. ``.`` and ``..`` are read as written."""
    ended = name not in (".", "..") and name.endswith((".", " "))
    return ended or _reserved_device_name(name)


def _split_root_win(text: str) -> tuple[str, str, str]:
    """A Windows path text split into its drive, its root and the rest, by text alone, as
    CPython's ``ntpath.splitroot`` splits it, which is 3.12 and later: a UNC or device
    drive up to the separator that ends its second component, a drive letter with its
    colon, the root separator when one follows."""
    norm = text.replace("/", "\\")
    if norm.startswith("\\"):
        if norm.startswith("\\\\"):
            start = 8 if norm[:8].upper() == "\\\\?\\UNC\\" else 2
            index = norm.find("\\", start)
            if index == -1:
                return text, "", ""
            index2 = norm.find("\\", index + 1)
            if index2 == -1:
                return text, "", ""
            return text[:index2], text[index2 : index2 + 1], text[index2 + 1 :]
        return "", text[:1], text[1:]
    if norm[1:2] == ":":
        if norm[2:3] == "\\":
            return text[:2], text[2:3], text[3:]
        return text[:2], "", text[2:]
    return "", "", text


def _reserved_before_normalizing(root_arg: str, candidate: str) -> bool:
    """Whether the candidate holds a name Win32 would not read as written, tested before
    any call sees the candidate: what follows its drive or UNC root, except the leading names that
    spell the root argument itself, which are the root's own and resolved with it."""
    drive, rooted_sep, tail = _split_root_win(candidate)
    names = _components(tail)
    root_drive, root_sep, root_tail = _split_root_win(root_arg)
    if drive.lower() == root_drive.lower() and (rooted_sep == "") == (root_sep == ""):
        rest = _enter_root(("", names), [("", _components(root_tail))])
        if rest is not None:
            names = rest
    return any(_reread_by_win32(n) for n in names)


def _rewrite_prefix(text: str) -> str | None:
    """A Windows path with its extended-length or NT prefix rewritten to the plain form
    (``\\\\?\\C:\\x`` and ``\\??\\C:\\x`` to ``C:\\x``, their ``UNC\\server\\share``
    forms to ``\\\\server\\share``), or None for any other device or volume form, which
    no root spelling can begin with: the escape, decided by text."""
    norm = text.replace("/", "\\")
    if norm.startswith(("\\\\?\\", "\\??\\")):
        rest = norm[4:]
        if len(rest) >= 3 and rest[0].isascii() and rest[0].isalpha() and rest[1:3] == ":\\":
            return rest
        if rest[:4].upper() == "UNC\\":
            return "\\\\" + rest[4:]
        return None
    return None if norm.startswith("\\\\.\\") else text


def _stop_kind(error: OSError, name: str) -> str:
    """The kind of stop an error from a non-following probe of ``name`` is."""
    if error.errno in (errno.EACCES, errno.EPERM):
        return "permission"
    if error.errno == errno.ENAMETOOLONG:
        too_long = (
            len(name.encode("utf-16-le")) // 2 > _NAME_MAX
            if _WINDOWS
            else len(os.fsencode(name)) > _NAME_MAX
        )
        return "a name too long" if too_long else "a path too long"
    return "an input or output error"


#: The stop at a name Win32 would not read as written, at a target text with a ``..`` after
#: a name, and at a name that no single entry of its directory can be said to answer to.
_REREAD = "a name Win32 rereads"
_DOTDOT_AFTER_NAME = "a .. after a name in a target text"
_NO_SINGLE_ENTRY = "a name no single entry answers to"

#: How one name at the walk's location reads, without following it: the kind and the
#: name as the directory holds it, or a stop.
_Classified = tuple[Literal["absent", "dir", "file", "other", "link", "stop"], str]


def _classify_posix(directory: str, name: str) -> _Classified:
    """``name`` at ``directory`` on POSIX: one ``lstat``. A link's target is read only
    when the walk follows it. A spelling the runtime refuses before any call (a NUL)
    raises its ``ValueError``, which the callers that can meet one already catch."""
    try:
        st = os.lstat(_below(directory, [name]))
    except FileNotFoundError:
        return "absent", name
    except OSError as e:
        return "stop", _stop_kind(e, name)
    if stat.S_ISLNK(st.st_mode):
        return "link", name
    if stat.S_ISDIR(st.st_mode):
        return "dir", name
    return ("file" if stat.S_ISREG(st.st_mode) else "other"), name


def _classify_windows(directory: str, name: str, listings: dict[str, list[str]]) -> _Classified:
    """``name`` at ``directory`` on Windows: found in the directory's listing, by exact
    name, else ignoring letter case, so the name is the one the filesystem holds; then
    typed by ``lstat``, which opens a reparse point without following it, and its
    reparse tag. A symbolic link or a junction is a link; any other tag with the
    name-surrogate bit names another location the walk cannot judge; a name the listing
    does not hold is absent only when ``lstat`` says so, a name too long when the kernel
    refuses a name past the longest one, and otherwise an alias the walk cannot judge,
    such as an 8.3 short name.

    A name the listing holds only in another letter case is judged by the one entry equal
    to it, and two or more are unsettled. A directory can tell letter case apart, so once
    that entry is typed the name itself is asked: absent when nothing stands there, that
    entry when :func:`_entry_reached` finds it is the one reached, and otherwise
    unsettled."""
    listing = listings.get(directory)
    if listing is None:
        try:
            with os.scandir(directory) as entries:
                listing = [e.name for e in entries]
        except OSError:
            return "stop", "permission"
        listings[directory] = listing
    exact = name in listing
    lower = name.lower()
    equal = [name] if exact else [n for n in listing if n.lower() == lower]
    if len(equal) > 1:
        return "stop", _NO_SINGLE_ENTRY
    if not equal:
        try:
            os.lstat(_below(directory, [name]))
        except FileNotFoundError:
            return "absent", name
        except OSError as e:
            # Windows refuses a component past the longest name as an invalid name (123).
            units = len(name.encode("utf-16-le", "surrogatepass")) // 2
            if getattr(e, "winerror", None) == 123 and units > _NAME_MAX:
                return "stop", "a name too long"
        return "stop", "an alias the listing does not hold"
    held = equal[0]
    if _reread_by_win32(held):
        return "stop", _REREAD
    typed = _typed_windows(directory, held)
    if typed[0] == "stop" or exact:
        return typed
    try:
        _entry_reached(directory, name, [held], link=typed[0] == "link")
    except FileNotFoundError:
        return "absent", name
    except OSError:
        return "stop", _NO_SINGLE_ENTRY
    return typed


def _typed_windows(directory: str, held: str) -> _Classified:
    """``held``, which the listing of ``directory`` holds, typed as
    :func:`_classify_windows` says."""
    try:
        st = os.lstat(_below(directory, [held]))
    except OSError as e:
        return "stop", _stop_kind(e, held)
    tag = getattr(st, "st_reparse_tag", 0)
    if stat.S_ISLNK(st.st_mode) or tag == _IO_REPARSE_TAG_MOUNT_POINT:
        return "link", held
    if tag & _NAME_SURROGATE:
        return "stop", "unclassifiable"
    if stat.S_ISDIR(st.st_mode):
        return "dir", held
    return ("file" if stat.S_ISREG(st.st_mode) else "other"), held


def _dotdot_after_name(names: list[str]) -> bool:
    """On Windows, a ``..`` with a name of its own text before it: Win32 reads such a
    text lexically, cancelling the name unread, while the walk reads each name, so the
    two can reach different places. Only the text's leading run of ``.`` and ``..`` is
    safe."""
    named = False
    for n in names:
        if n == "..":
            if named:
                return True
        elif n != ".":
            named = True
    return False


#: The most links one walk follows: the largest finite budget of the three SDKs'
#: native resolvers (Go's ``filepath.EvalSymlinks``), the same in all three.
_MAX_WALK_HOPS = _MAX_LINK_HOPS


def _walk_within_root(
    root_arg: str,
    root_real: str,
    candidate: str,
    follow_final: bool,
    on_name: Callable[[list[str]], object] | None = None,
) -> _Walk:
    """Resolve ``candidate`` by walking it from the resolved root ``root_real``, with
    text, ``lstat`` and ``readlink`` (and, on Windows, a listing of a directory at or
    under the root), never a native resolver. It reads nothing outside the root:

    - **Entry** is by text: the candidate, made absolute by one rule, must begin with
      the root argument made absolute or with the resolved root. Anything else is the
      escape, with no call. No spelling remembered from another call is held.
    - **Inside**, each component is classified at the location without following it.
      A ``..`` with a missing name stacked drops that name, else climbs, and at the root
      it is the escape. A name, ``.`` or ``..`` after a regular file is unsettled, as the
      kernel's lookup fails there. A missing name starts the not-yet-created target, and
      every name after it is stacked too.
    - **A link** is judged by its target text before anything it names is touched: a
      relative text is read from the link's directory, an absolute one must enter the
      root by text again or it is the escape. At most 255 links are followed, and a
      state the walk has already entered is a loop: both unsettled.
    - **On Windows**, a name Win32 does not read as written (a device, or one ending in a
      dot or a space) is unsettled before any call names it, one past a missing folder or
      in a link's target text included; a target text with a ``..`` after one of its own
      names is unsettled when read; and a prefix form no root spelling can begin with is
      the escape.

    ``follow_final`` False stops at the candidate's own final component when it is a
    link, for the exclusive create, which is decided on the standing entry.

    ``on_name`` is told each name's place, as the names from the root to it, before the name
    is read."""
    if _WINDOWS:
        # Before any call sees the candidate: the normalization below would turn a final
        # device name into the device path, and drop a name's final dots and spaces.
        if _reserved_before_normalizing(root_arg, candidate):
            return _unsettled(_REREAD, entered=False)
        rewritten = _rewrite_prefix(candidate)
        if rewritten is None:
            return _escapes()
        abs_path = _one_spelling(rewritten)
    else:
        abs_path = _one_spelling(candidate)

    # On POSIX each held spelling is the root made absolute and cleaned, the spelling the
    # root's own resolution starts from: the kernel reads it, and a candidate beginning
    # with it, at the resolved root.
    def held_spelling(spelling: str) -> _Spelling | None:
        if not _WINDOWS:
            return _spelling_of(os.path.abspath(spelling))
        plain = _rewrite_prefix(spelling)
        return None if plain is None else _spelling_of(_one_spelling(plain))

    held = [h for h in (held_spelling(root_arg), held_spelling(root_real)) if h is not None]
    spelled = _spelling_of(abs_path)
    remainder = _enter_root(spelled, held)
    if _WINDOWS and any(
        _reread_by_win32(n) for n in (remainder if remainder is not None else spelled[1])
    ):
        return _unsettled(_REREAD, entered=False)
    if remainder is None:
        return _escapes()

    names: list[str] = []
    loc_kind = "dir"
    missing: list[str] = []
    # A stack, consumed from its end: a link's target text goes on top of what is left.
    pending = list(reversed(remainder))
    own = len(pending)
    hops = 0
    final_link = False
    final_kind_link = False
    listings: dict[str, list[str]] = {}
    seen = {(tuple(names), tuple(pending), tuple(missing))}

    while pending:
        name = pending.pop()
        own_final = len(pending) < own and not pending
        own = min(own, len(pending))
        if not missing and loc_kind != "dir":
            return _unsettled(_BELOW_A_FILE)
        if name == ".":
            continue
        if name == "..":
            if missing:
                missing.pop()
            elif not names:
                return _escapes()
            else:
                names.pop()
                loc_kind = "dir"
            continue
        if missing:
            missing.append(name)
            continue
        directory = _below(root_real, names)
        if on_name is not None:
            on_name([*names, name])
        kind, held_name = (
            _classify_windows(directory, name, listings)
            if _WINDOWS
            else _classify_posix(directory, name)
        )
        if kind == "stop":
            return _unsettled(held_name)
        if kind == "absent":
            missing.append(name)
            continue
        if kind != "link":
            names.append(held_name)
            loc_kind = kind
            continue
        if own_final:
            final_link = True
            if not follow_final:
                names.append(held_name)
                final_kind_link = True
                break
        if hops >= _MAX_WALK_HOPS:
            return _unsettled("the hop budget")
        hops += 1
        try:
            target = os.readlink(_below(directory, [held_name]))
        except OSError:
            return _unsettled("an unreadable link")
        if _WINDOWS:
            plain = _rewrite_prefix(target)
            if plain is None:
                return _escapes()
            drive, rooted_sep, tail = _split_root_win(plain)
            if drive != "" and rooted_sep == "":
                return _escapes()  # `C:x`: another drive's working directory
            if drive == "" and rooted_sep == "":
                nxt = _components(plain)
                if any(_reread_by_win32(n) for n in nxt):
                    return _unsettled(_REREAD)
            else:
                volume = drive if drive != "" else _spelling_of(root_real)[0]
                target_spelling = (volume.replace("/", "\\"), _components(tail))
                entered = _enter_root(target_spelling, held)
                if any(
                    _reread_by_win32(n)
                    for n in (entered if entered is not None else target_spelling[1])
                ):
                    return _unsettled(_REREAD)
                if entered is None:
                    return _escapes()
                nxt = entered
                names.clear()
                loc_kind = "dir"
            if _dotdot_after_name(nxt):
                return _unsettled(_DOTDOT_AFTER_NAME)
        elif os.path.isabs(target):
            entered = _enter_root(_spelling_of(target), held)
            if entered is None:
                return _escapes()
            nxt = entered
            names.clear()
            loc_kind = "dir"
        else:
            nxt = _components(target)
        pending.extend(reversed(nxt))
        key = (tuple(names), tuple(pending), tuple(missing))
        if key in seen:
            return _unsettled("a loop")
        seen.add(key)

    kind_at: Literal["absent", "file", "dir", "other", "link"]
    if missing:
        kind_at = "absent"
    elif final_kind_link:
        kind_at = "link"
    elif not names:
        kind_at = "dir"
    else:
        kind_at = "file" if loc_kind == "file" else "other" if loc_kind == "other" else "dir"
    everything = names + missing
    return _Walk(
        "inside",
        root=root_real,
        location=_below(root_real, everything),
        kind=kind_at,
        remainder=remainder,
        links=hops,
        missing=len(missing),
        final_link=final_link,
        names=everything,
        existing=len(names),
    )


def _canonical_below(root_real: str, abs_path: str) -> str:
    """``abs_path`` (existing, link-free, at or under ``root_real``) with each component
    below the root spelled as its directory holds it (:func:`_canonical_case` from the
    root): only the root and directories under it are listed. Raises ``OSError`` when an
    entry reached is not equal to the name walked ignoring letter case. A path outside the
    root is a caller's error, never a reason to list from the volume root."""
    if abs_path != root_real and not abs_path.startswith(_below(root_real, [""])):
        raise ValueError(f"{abs_path} is not under {root_real}")
    spelled = _canonical_case(root_real, abs_path)
    if spelled.casefold() != abs_path.casefold():
        raise OSError(f"{abs_path} is reached under other letters")
    return spelled


def _located_within_root(root_arg: str, root_real: str, candidate: str) -> _Walk:
    """The walk, with each existing component of the location below the root spelled
    as its directory holds it: the name itself when the listing holds it exactly, or
    when no entry is equal to it ignoring letter case; else the one entry the walk
    reached (:func:`_entry_reached`), and unsettled when that cannot be told. A listing
    that fails is unsettled: a spelling that cannot be known is not one to decide on. On
    Windows the walk's own listing has already given each name."""
    walk = _walk_within_root(root_arg, root_real, candidate, True)
    if walk.outcome != "inside" or _WINDOWS:
        return walk
    try:
        prefix = _canonical_below(root_real, _below(root_real, walk.names[: walk.existing]))
    except OSError:
        return _unsettled("an unlistable directory, or a name no single entry answers to")
    walk.location = _below(prefix, walk.names[walk.existing :])
    return walk


def _spelled_below(root_real: str, names: list[str], known: int) -> str:
    """The place of ``names`` below the root, spelled as its directories hold it: the first
    ``known`` of them stand and are no links, and the next one, when there is one, may be a
    link or nothing. Raises ``OSError`` when a spelling cannot be told."""
    at = _canonical_below(root_real, _below(root_real, names[:known]))
    for name in names[known : known + 1]:
        held = _real_name(at, name, link=True)
        if held.casefold() != name.casefold():
            raise OSError(f"{name!r} is reached under other letters")
        at = _below(at, [held])
    return _below(at, names[known + 1 :])


#: A place a walk read: its names below the root, the first known of which stand and are no
#: links. The next one, when there is one, may be a link or nothing.
_WalkedPlace = tuple[list[str], int]


def _way_on_disk(root_real: str, candidate: str) -> tuple[list[_WalkedPlace], bool, str | None]:
    """The way the disk takes from the root to ``candidate``, for the one question the walk
    cannot answer: where a link that leads out of the root goes. Each name is looked up where
    it stands, outside the root too, and each link is followed by its text, as the kernel
    does; at the top of a volume a ``..`` stays there. A folder is the root when it has the
    root's device and number, so a way back in is seen under any spelling.

    Gives the places read in the root, as :func:`_walk_within_root` names them to its
    ``on_name``, and its last one; whether a lookup failed for another reason than absence;
    and the location, None where nothing stands, a name below a file, a loop and a way past
    the hop budget included.

    Nothing is opened and no folder is listed: a name outside the root is only looked up, and
    the answer is for a comparison, never to be read, written or named."""
    places: list[_WalkedPlace] = []
    rest = _enter_root(_spelling_of(_one_spelling(candidate)), [_spelling_of(root_real)])
    if rest is None:
        return places, False, None
    try:
        own = os.lstat(root_real)
        volume, names = _spelling_of(root_real)

        def at(*extra: str) -> str:
            return volume + os.sep + os.sep.join([*names, *extra])

        # The depths at which the root stands, as counts of names from the volume's top.
        roots = [len(names)]
        is_dir = True
        missing: list[str] = []
        pending = rest[::-1]
        seen: set[tuple[str, tuple[str, ...], tuple[str, ...]]] = set()
        hops = 0
        while pending:
            name = pending.pop()
            if not missing and not is_dir:
                return places, False, None
            if name == ".":
                continue
            if name == "..":
                if missing:
                    missing.pop()
                else:
                    names = names[:-1]
                    roots = [depth for depth in roots if depth <= len(names)]
                    is_dir = True
                continue
            if missing:
                missing.append(name)
                continue
            if roots:
                below = names[roots[-1] :]
                places.append(([*below, name], len(below)))
            try:
                st = os.lstat(at(name))
            except FileNotFoundError:
                missing.append(name)
                continue
            # A junction is a link too: Windows types it as a folder.
            tag = getattr(st, "st_reparse_tag", 0)
            if not stat.S_ISLNK(st.st_mode) and tag != _IO_REPARSE_TAG_MOUNT_POINT:
                if tag & _NAME_SURROGATE:
                    return places, True, None
                names = [*names, name]
                is_dir = stat.S_ISDIR(st.st_mode)
                if os.path.samestat(st, own):
                    roots.append(len(names))
                continue
            hops += 1
            if hops > _MAX_WALK_HOPS:
                return places, False, None
            text = os.readlink(at(name))
            is_rooted = os.path.isabs(text)
            tail = text
            if _WINDOWS:
                # A volume named by its identifier is kept so; every other prefix is rewritten.
                plain = _rewrite_prefix(text)
                text = re.sub(r"^[\\/]\?\?[\\/]", r"\\\\?\\", text) if plain is None else plain
                drive, separator, tail = _split_root_win(text)
                is_rooted = bool(drive or separator)
                # Where the working directory of a drive decides, or Win32 would not read the
                # text as written, the walk cannot tell the way.
                if len(drive) == 2 and drive[1] == ":" and not separator:
                    return places, True, None
                following = _components(tail)
                if any(_reread_by_win32(n) for n in following) or _dotdot_after_name(following):
                    return places, True, None
                if drive:
                    volume = drive.replace("/", "\\")
            if is_rooted:
                names = []
                roots = [0] if os.path.samestat(os.lstat(at()), own) else []
            pending.extend(reversed(_components(tail)))
            state = (volume, tuple(names), tuple(pending))
            if state in seen:
                return places, False, None
            seen.add(state)
        if roots:
            below = names[roots[-1] :]
            places.append(([*below, *missing], len(below)))
        return places, False, None if missing else at()
    except (OSError, ValueError):
        return places, True, None


def private_paths(root: str, stored: bool = False) -> Callable[[str], bool]:
    """The question whether a path under ``root`` leads into leji's private folder: yes
    where :func:`~leji.layout.servable_path` refuses the path as asked, or at the place it
    is located. A reader whose result leji publishes asks it before it takes anything from
    the path. A path that leaves the root or that the walk cannot settle is not private: its
    reader refuses it for its own reason. The walk is the readers' own, handed the root as
    they are handed it, so a link that names the root by that spelling is followed here as
    it is there. The root is resolved once, so one answer costs a walk.

    The walk's own location decides first, and one that ``servable_path`` allows is not
    private: no directory is listed for it, so a folder that cannot be listed reads as it
    did. It can differ from the located one only in the spelling of a name. ``.leji`` is
    known under any spelling, and where a disk takes another letter case of
    ``.leji/viewer`` for that name, the two are one folder, leji's viewer. A refused
    location is located by listing, since ``.leji/viewer`` may be spelled another way there.
    Where that listing fails, the refusal stands.

    ``stored`` asks it of a path that a stored index holds and the layer does not index
    today, where an earlier run may have read a private document. It is private when the walk
    read any name in the private folder, however the walk went on and whatever stands at its
    end, and when a lookup failed, since what the path leads to cannot be told then. Where a
    link leads out of the root, both are asked of the way the disk takes from there
    (:func:`_way_on_disk`), since an earlier release followed it: so a link that names the
    root by any spelling gives one answer, whichever spelling the root is asked by. Each
    name is judged by the spelling the disk holds, the path as asked included. Nothing at the
    path is opened. :func:`stored_places` says which of the two it was."""
    if stored:
        placed = stored_places(root)
        return lambda rel_path: placed(rel_path) is not None
    asked = private_place(root)
    return lambda rel_path: asked(rel_path) is True


def private_place(root: str) -> Callable[[str], bool | None]:
    """:func:`private_paths`, with None where it found no place to judge: the root cannot be
    resolved, or the walk leaves it or cannot settle, a failed lookup included. For a reader
    that refuses such a path rather than leave that to a later read, whose lookups may
    work."""
    root_abs = os.path.abspath(root)
    root_real = _standing_root(root_abs)

    def is_private(rel_path: str) -> bool | None:
        if root_real is None:
            return None
        abs_path = str(rooted(root_real, rel_path))
        try:
            if not servable_path(root_real, abs_path):
                return True
            walk = _walk_within_root(root_abs, root_real, abs_path, True)
            if walk.outcome != "inside":
                return None
            if servable_path(root_real, walk.location):
                return False
            located = _located_within_root(root_abs, root_real, abs_path)
            return located.outcome != "inside" or not servable_path(root_real, located.location)
        except ValueError:
            # A spelling the runtime cannot hand to the operating system (a NUL) names no
            # file, so its reader reads nothing.
            return None

    return is_private


#: Why a stored path counts as private: it leads into the private folder, or a lookup on its
#: way failed.
StoredPlace = Literal["private", "unknown"]


def stored_places(root: str) -> Callable[[str], StoredPlace | None]:
    """:func:`private_paths` asked of a stored path, with the reason; None when it is not
    private."""
    root_abs = os.path.abspath(root)
    root_real = _standing_root(root_abs)

    def entered(R: str, places: list[_WalkedPlace]) -> bool:
        for i, (names, known) in enumerate(places):
            # A folder the walk only went through is judged by the next name, which stands
            # below it: `.leji` holds the viewer too.
            after = _below(R, places[i + 1][0]) if i + 1 < len(places) else ""

            def is_open(at: str, after: str = after) -> bool:
                return servable_path(R, at) or after.startswith(at + os.sep)

            if is_open(_below(R, names)):
                continue
            try:
                if not is_open(_spelled_below(R, names, known)):
                    return True
            except OSError:
                return True
        return False

    def placed(rel_path: str) -> StoredPlace | None:
        if root_real is None:
            return None
        abs_path = str(rooted(root_real, rel_path))
        refused = False
        places: list[_WalkedPlace] = []
        walk: _Walk | None = None
        try:
            refused = not servable_path(root_real, abs_path)
            walk = _walk_within_root(
                root_abs,
                root_real,
                abs_path,
                True,
                lambda names: places.append((names, len(names) - 1)),
            )
            if walk.outcome == "inside":
                places.append((walk.names, walk.existing))
        except ValueError:
            # A spelling the runtime cannot hand to the operating system names no file; the
            # names before it were read. A NUL is a failed lookup, as the other two SDKs'
            # runtimes refuse it at the lookup.
            pass
        if entered(root_real, places) if places else refused:
            return "private"
        if walk is None:
            return "unknown" if "\0" in rel_path else None
        if _lookup_failed(walk):
            return "unknown"
        if walk.outcome != "escapes" or not places:
            return None
        way, failed, _ = _way_on_disk(root_real, abs_path)
        if entered(root_real, way):
            return "private"
        return "unknown" if failed else None

    return placed


def _metadata_file_verdict(
    root_abs: str, walk: _Walk, own_role_rel: str | None
) -> TargetVerdict | None:
    """The ONE declared exception to the role rule, and the only place a
    ``metadata_file`` verdict is constructed: ``<root>/.leji/.gitignore``, the ignore
    file the tool keeps for its own tree. It belongs to no role, so
    :func:`~leji.layout.writable_target` refuses it and cannot be the judge here: the
    rule it needs is about the REQUESTED entry, which ``writable_target`` never sees.

    None means "not this path": every other target falls through to the rule
    unchanged. Otherwise the verdict is allowed on all three conditions, each read off
    the walk that resolved the target, so the exception makes no filesystem call and
    reads the path no second way:

    1. the requested path is exactly ``<root>/.leji/.gitignore``: the candidate's
       components after the root are ``.leji`` and ``.gitignore``, spelled so (a
       ``.LEJI/`` spelling is not this path);
    2. it resolves to itself through a real ``<root>/.leji`` directory: no link was
       followed, at most the final name is missing, and the location is that path;
    3. the entry is absent or a regular file.

    When a condition fails the exception REFUSES rather than falling back to an
    allowance: the rule's verdict stands when it already refuses (a ``.leji`` symlinked
    out of the repository never reaches here, since the walk is the escape), and a
    redirect that happens to land on ordinary content is refused as the requested
    path's own role, never written through. The exception can only narrow, never
    widen."""
    requested = [n for n in walk.remainder if n != "."]
    if requested != LEJI_IGNORE_REL.split("/"):
        return None
    expected = role_abs(root_abs, LEJI_IGNORE_REL)
    itself = walk.links == 0 and walk.missing <= 1 and walk.location == expected
    if itself and walk.kind in ("absent", "file"):
        return TargetVerdict(ok=True, metadata_file=True)
    verdict = writable_target(root_abs, walk.location, own_role_rel)
    return TargetVerdict(role=leji_role(root_abs, expected)) if verdict.ok else verdict


def _judge_target(
    root_abs: str, target_abs: str, own_role_rel: str | None
) -> tuple[TargetVerdict, str | None]:
    """One judged target: the location the walk resolved plus the verdict the rule
    returned for it, which is :func:`~leji.layout.writable_target`'s except at the one
    declared exception above. The root is the one handed, which every caller has from
    :func:`guard_root`. The location is None when the walk left the root or could not
    settle; leaving it is the verdict the rule gives any path outside the root."""
    walk = _located_within_root(root_abs, root_abs, target_abs)
    if walk.outcome == "escapes":
        return TargetVerdict(outside_root=True), None
    if walk.outcome == "unsettled":
        return TargetVerdict(unresolvable=True), None
    exception = _metadata_file_verdict(walk.root, walk, own_role_rel)
    if exception is not None:
        return exception, walk.location
    return writable_target(walk.root, walk.location, own_role_rel), walk.location


def guarded_write(
    root_abs: str,
    target_abs: str,
    own_role_rel: str | None,
    op: Callable[[str], None],
) -> TargetVerdict:
    """The single guarded-write chokepoint (check-before-act). Realpath-resolve
    ``target_abs``, run :func:`~leji.layout.writable_target` on the resolved path,
    and perform the write or clear (through ``op``, on that resolved path) ONLY
    when the target is allowed to land there, which means all of: it resolves at all;
    it resolves INSIDE the repository root, with no exceptions; and it lands outside
    root ``.leji/`` or inside the one role ``own_role_rel`` names. On refusal nothing
    is touched: the verdict is returned (unresolvable, outside the repository, or the
    private ``.leji/`` role the target crossed into) so the caller renders the
    mandated hard refusal in its own channel (a generation ``Finding``, or a raised
    build error) before any byte is written.

    ``root_abs`` must already be realpath-resolved (:func:`guard_root`).
    ``own_role_rel`` names the one ``.leji/`` role this write may legitimately land
    in, or None when the target has no ``.leji/`` role at all (user content such as
    overview.md). One home for every write whose target derives from
    user-influenceable input, so a new write site is guarded by construction rather
    than by remembering to guard it, and the guarded conveniences below are how
    command modules reach it, so no command spells a raw write primitive of its own.

    The recorded check-before-act limit (``docs/practice/trust-boundary.md``) stands:
    the act is by pathname, immediately after the resolved decision, because no
    portable descriptor-bound directory walk exists here. An attacker must win the
    race between the two."""
    verdict, resolved = _judge_target(root_abs, target_abs, own_role_rel)
    if verdict.ok and resolved is not None:
        op(resolved)
    return verdict


def write_file_guarded(
    root_abs: str,
    target_abs: str,
    own_role_rel: str | None,
    content: str | bytes,
    mode: int | None = None,
    exclusive: bool = False,
    location: str | None = None,
    within: str | None = None,
) -> TargetVerdict:
    """Write ``content`` to a guarded target, creating its parent directories only
    when the write itself happens (a refused run establishes nothing). ``mode`` sets
    the mode at creation; ``exclusive`` creates with ``O_EXCL``, so a target that
    already exists comes back as the ``exists`` verdict rather than being overwritten
    or followed through a planted symlink. ``location`` is where a verified read found
    the target: a target this write's own walk resolves anywhere else is refused before
    anything is created or opened, so bytes decided from one file never replace another.
    ``within`` is a resolved directory: a target that resolves anywhere but below it is
    refused the same way, for a caller that writes only in a directory of its own, where
    the rule alone would let a link inside it lead to ordinary content.

    An exclusive create is decided on the ORIGINAL directory entry before anything is
    resolved: ANY standing entry (a regular file, a directory, a symlink whether it
    dangles or not) is ``exists``. Resolving first would defeat the point, because a
    dangling symlink resolves to its missing destination, and ``O_EXCL`` on that
    destination would happily create the file the link points at. Nothing stands
    there ⇒ the resolved path is judged (its parents included) and ``O_EXCL`` makes the
    create fail if anything stands at the name when it runs. The entry is read by the
    walk up to the final component, which it does not follow, so a trailing separator
    never makes a standing link read as nothing standing, and a target under a link out
    of the root is the escape, whatever stands where that link leads. A walk that cannot
    settle is refused before anything else is called."""
    if exclusive:
        standing = _walk_within_root(root_abs, root_abs, target_abs, False)
        if standing.outcome == "escapes":
            return TargetVerdict(outside_root=True)
        if standing.outcome == "unsettled":
            return TargetVerdict(unresolvable=True)
        if standing.kind != "absent":
            return TargetVerdict(exists=True)
    data = text_bytes(content) if isinstance(content, str) else content
    already_there = False
    moved = False

    def op(resolved: str) -> None:
        nonlocal already_there, moved
        if location is not None and resolved != location:
            moved = True
            return
        if within is not None and not resolved.startswith(within + os.sep):
            moved = True
            return
        os.makedirs(os.path.dirname(resolved), exist_ok=True)
        flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
        try:
            fd = os.open(resolved, flags, _DEFAULT_CREATE_MODE if mode is None else mode)
        except FileExistsError:
            already_there = True
            return
        with os.fdopen(fd, "wb") as f:
            f.write(data)

    verdict = guarded_write(root_abs, target_abs, own_role_rel, op)
    if moved:
        return TargetVerdict(unresolvable=True)
    return TargetVerdict(exists=True) if already_there else verdict


@dataclass
class GuardedDir:
    """A guarded directory: the RESOLVED directory the rule judged, so every act that
    follows works from the path that was checked rather than re-joining its own.
    ``real`` is set only when ``verdict.ok``."""

    verdict: TargetVerdict
    real: str | None = None

    @property
    def ok(self) -> bool:
        return self.verdict.ok and self.real is not None


def mkdirp_guarded(root_abs: str, target_abs: str, own_role_rel: str | None) -> GuardedDir:
    """Create a guarded directory and every missing parent, and hand back the
    resolved path it was created at."""
    verdict, resolved = _judge_target(root_abs, target_abs, own_role_rel)
    if not verdict.ok or resolved is None:
        return GuardedDir(verdict=verdict)
    os.makedirs(resolved, exist_ok=True)
    return GuardedDir(verdict=verdict, real=resolved)


def _clearable_below(target: str) -> bool:
    """Whether everything below ``target`` can be cleared without following anything.
    Only a plain directory is listed. On Windows each entry is decided from what its
    directory's listing carries, its attributes and reparse tag, before any call names
    it: ``lstat`` opens a reparse point whose tag names nothing else by following it, so
    it is never called here. A symbolic link or a junction is removed as itself; another
    tag that names a location, a reparse point that presents a directory, and a name the
    platform's path rules would rewrite (a trailing dot or space, a device name) cannot
    be classified. Elsewhere each entry is read as the walk reads a path component."""
    pending = [target]
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as listed:
                entries = list(listed)
        except FileNotFoundError:
            continue
        except OSError:
            return False
        for entry in entries:
            name = entry.name
            if _WINDOWS:
                if _reread_by_win32(name):
                    return False
                st = entry.stat(follow_symlinks=False)
                tag = getattr(st, "st_reparse_tag", 0)
                if stat.S_ISLNK(st.st_mode) or tag == _IO_REPARSE_TAG_MOUNT_POINT:
                    continue
                if tag & _NAME_SURROGATE:
                    return False
                if stat.S_ISDIR(st.st_mode):
                    if getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        return False
                    pending.append(_below(directory, [name]))
                continue
            kind, held = _classify_posix(directory, name)
            if kind == "stop":
                return False
            if kind == "dir":
                pending.append(_below(directory, [held]))
    return True


def standing_entry(abs_path: str) -> os.stat_result | None:
    """The entry at ``abs_path``, its link not followed, or None when nothing stands there,
    which only "no such file" shows. A lookup that fails for another reason, or gives no file
    number, raises ``OSError``: what stands there is not known."""
    try:
        st = os.lstat(abs_path)
    except FileNotFoundError:
        return None
    if st.st_ino == 0:
        raise OSError(f"no file number for {abs_path!r}")
    return st


@dataclass(frozen=True)
class JudgedTarget:
    """A target a caller has judged by a rule of its own: where it was, and what stood
    there."""

    location: str
    entry: os.stat_result | None


def _as_judged(judged: JudgedTarget, resolved: str) -> bool:
    """True when a clear at ``resolved`` would meet what ``judged`` names: the same location,
    and the entry that stood there or nothing."""
    if resolved != judged.location:
        return False
    try:
        found = standing_entry(resolved)
    except OSError:
        return False
    if found is None:
        return True
    was = judged.entry
    return was is not None and (found.st_dev, found.st_ino) == (was.st_dev, was.st_ino)


def rm_guarded(
    root_abs: str,
    target_abs: str,
    own_role_rel: str | None,
    judged: JudgedTarget | None = None,
) -> TargetVerdict:
    """Clear a guarded target: recursive, and absent is success (the clean-rebuild
    form every generator uses). Nothing below the target is followed: an entry that
    cannot be classified refuses the clear before anything is removed, and a removal
    that fails is raised, never ignored.

    ``judged`` is the target as a caller has already judged it by a rule of its own. Where the
    walk lands elsewhere, or another entry stands there, or one where there was none, that
    rule did not allow what stands at the target now, so the clear is refused before anything
    is listed or removed."""
    refused = False

    def op(resolved: str) -> None:
        nonlocal refused
        if judged is not None and not _as_judged(judged, resolved):
            refused = True
            return
        try:
            entry = os.lstat(resolved)
        except FileNotFoundError:
            return  # absent is success
        if stat.S_ISDIR(entry.st_mode):
            if not _clearable_below(resolved):
                refused = True
                return
            shutil.rmtree(resolved)
        else:
            try:
                os.remove(resolved)
            except FileNotFoundError:
                pass

    verdict = guarded_write(root_abs, target_abs, own_role_rel, op)
    return TargetVerdict(unresolvable=True) if refused else verdict


def rename_guarded(
    root_abs: str, from_abs: str, to_abs: str, own_role_rel: str | None
) -> TargetVerdict:
    """Rename with BOTH ends judged before either is touched, so neither the source
    nor the destination can be redirected out of the rule by a planted symlink."""
    from_verdict, from_real = _judge_target(root_abs, from_abs, own_role_rel)
    if not from_verdict.ok or from_real is None:
        return from_verdict
    to_verdict, to_real = _judge_target(root_abs, to_abs, own_role_rel)
    if not to_verdict.ok or to_real is None:
        return to_verdict
    os.replace(from_real, to_real)
    return TargetVerdict(ok=True)


def chmod_guarded(
    root_abs: str, target_abs: str, own_role_rel: str | None, mode: int
) -> TargetVerdict:
    """Set the mode of a guarded target."""
    return guarded_write(
        root_abs, target_abs, own_role_rel, lambda resolved: os.chmod(resolved, mode)
    )


@dataclass
class GuardedOpen:
    """A guarded destination opened for writing: the descriptor and the resolved path
    it is bound to, or the refusal verdict. The caller writes into ``fd`` and closes
    it; the bytes then land in the file the rule judged, never in a path reopened
    afterwards."""

    verdict: TargetVerdict
    fd: int | None = None
    real: str | None = None

    @property
    def ok(self) -> bool:
        return self.verdict.ok and self.fd is not None


def open_write_guarded(
    root_abs: str, target_abs: str, own_role_rel: str | None, mode: int | None = None
) -> GuardedOpen:
    """Open a guarded destination for writing (truncating), creating its parent
    directories only when the open actually happens."""
    verdict, resolved = _judge_target(root_abs, target_abs, own_role_rel)
    if not verdict.ok or resolved is None:
        return GuardedOpen(verdict=verdict)
    os.makedirs(os.path.dirname(resolved), exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | _O_BINARY
    fd = os.open(resolved, flags, _DEFAULT_CREATE_MODE if mode is None else mode)
    return GuardedOpen(verdict=verdict, fd=fd, real=resolved)


def write_file_atomic_guarded(
    root_abs: str, target_abs: str, own_role_rel: str | None, content: str | bytes
) -> TargetVerdict:
    """Write a guarded target atomically: a new file in the destination's directory, then a
    rename onto the destination, so an interrupted write never leaves a partial file.

    The new file is this call's own. Its name is a dot and nine hexadecimal digits from the
    system's random source: the same length whatever the destination is called, and never
    longer than the destination's name with ``.leji-tmp`` after it, so a path the filesystem
    held before still fits. It is created exclusively, so an entry already standing at that
    name is an error and is never opened. The bytes go through the descriptor that create
    returned, and a failure removes that one name and nothing else: one unlink, never a
    path reached through a link and never a directory. No other entry beside the
    destination is followed, written, renamed or removed, whatever stands there.

    The role rule is read for this write at ``<target>.leji-tmp`` in the destination's
    directory, without following anything standing there, and that verdict allows or
    refuses the destination. It is also read at the new file's own place, so that file never lands outside the
    caller's role. The destination itself is judged as every guarded write is."""
    sibling = target_abs + ".leji-tmp"
    standing = _walk_within_root(root_abs, root_abs, sibling, False)
    if standing.outcome == "escapes":
        return TargetVerdict(outside_root=True)
    if standing.outcome == "unsettled":
        return TargetVerdict(unresolvable=True)
    dir_verdict, dir_real = _judge_target(root_abs, os.path.dirname(sibling), own_role_rel)
    if dir_real is None:
        return dir_verdict
    dir_abs = dir_real
    place = writable_target(
        root_abs, os.path.join(dir_abs, os.path.basename(sibling)), own_role_rel
    )
    if not place.ok:
        return place
    dest_verdict, dest_real = _judge_target(root_abs, target_abs, own_role_rel)
    if not dest_verdict.ok or dest_real is None:
        return dest_verdict

    # The name is never the destination: a destination reached through a link can name a
    # missing entry spelled like this one in the same directory, and creating it there
    # would write the destination in place. Letter case is folded, as a case-insensitive
    # volume folds it, and only for ASCII letters, as the other SDKs fold it.
    def fold(p: str) -> str:
        return "".join(chr(ord(c) + 32) if "A" <= c <= "Z" else c for c in p)

    def draw() -> str:
        return os.path.join(dir_abs, "." + secrets.token_hex(5)[:9])

    tmp = draw()
    if fold(tmp) == fold(dest_real):
        tmp = draw()
    if fold(tmp) == fold(dest_real):
        raise FileExistsError(errno.EEXIST, os.strerror(errno.EEXIST), tmp)
    own = writable_target(root_abs, tmp, own_role_rel)
    if not own.ok:
        return own
    os.makedirs(os.path.dirname(dest_real), exist_ok=True)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, _DEFAULT_CREATE_MODE)
    try:
        # A binary file, so the bytes on disk are the text's UTF-8 bytes on every platform:
        # a text-mode file writes each line feed as the platform's line separator. The text
        # is encoded at the write, inside the `with`, so a text that cannot be encoded fails
        # where a text-mode write fails. Bytes are written as given, so a byte that is not
        # UTF-8 reaches the disk as itself.
        with os.fdopen(fd, "wb") as f:
            f.write(text_bytes(content) if isinstance(content, str) else content)
        _maybe_inject_write_failure()
        os.replace(tmp, dest_real)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass  # best-effort cleanup; the caller reports the original failure
        raise
    return TargetVerdict(ok=True)


def _maybe_inject_write_failure() -> None:
    """Test-only fault injection for :func:`write_file_atomic_guarded`: with
    LEJI_TEST_FAIL_RENAME set, fail after the temp file exists but before the rename,
    to exercise the cleanup and the caller's normalized-error path."""
    if os.environ.get("LEJI_TEST_FAIL_RENAME"):
        raise OSError("injected write failure")


def nothing_stands_at(abs_path: str) -> bool:
    """True when NOTHING stands at ``abs_path``, which is what makes a name free.

    The ORIGINAL directory entry decides it, exactly as an exclusive create does:
    ``Path.exists()`` follows symlinks, so a dangling link reads as a free name and
    the write that follows lands at the link's missing destination. Any standing
    entry, a dangling link included, is occupied. The entry is read at its bare
    spelling, the one the resolver reads: ``lstat`` of ``link/`` follows ``link``, so a
    dangling link spelled with a trailing separator would read as a free name, and the
    create would land where it points."""
    try:
        os.lstat(_bare(abs_path))
    except FileNotFoundError:
        return True
    return False


@dataclass
class VerifiedSource:
    """An opened source: the descriptor when the source passed every check (the
    caller closes it), else None, with the resolved path, when it could be resolved
    at all, so a refusal can name where the source actually landed."""

    fd: int | None = None
    real: str | None = None


def open_verified_source(
    abs_path: str,
    allow: Callable[[str], bool],
    base: str = "",
    *,
    resolve: Callable[[str], str | None] | None = None,
) -> VerifiedSource:
    """The guarded-READ counterpart of :func:`guarded_write` (check-before-act),
    for every source whose bytes are about to be served, linted, or exported.
    Resolve ``abs_path``, judge the RESOLVED path with ``allow``, then open that path
    and prove the DESCRIPTOR is a regular file with ``fstat``, so the file the check
    judged is the file the read gets. A path-based check leaves two windows open: an
    ancestor directory swapped to a symlink after enumeration (an ``lstat`` of the
    final component follows it and reports an ordinary file), and the gap between any
    check and a later read or copy by path. Reading from the descriptor closes both:
    the inode is pinned by the open.

    The open itself is by path, so one window survives that: a swap landing between
    the resolve above and the open makes the open follow the new link, and ``fstat``
    sees only an ordinary regular file. So the source is resolved ONCE MORE after the
    open and the descriptor is required to be that same location and that same file
    identity (``os.path.samestat``, the portable (st_dev, st_ino) comparison): the
    bytes about to be read are then provably the ones ``allow`` judged. What remains
    is the recorded check-before-act limit: an attacker must swap AND revert within the
    open→recheck span to pass both resolutions. The reference implementation states
    the same limit for the same reason, so this port keeps the
    resolve→open→fstat→recheck order rather than reaching for a platform ``openat``:
    the observable behavior is the contract, and it must be identical in all three
    SDKs.

    The caller closes ``fd`` when it is not None, and owns the refusal semantics (a
    silent drop, a boundary warning, or an error), since only it knows which the
    source deserves. A source that vanished between the check and the open is one
    such refusal; any other I/O error on an allowed path is the filesystem failing
    rather than the boundary refusing, so it raises as a read by path always has.

    ``base`` is the canonical-prefix optimization :func:`resolved_path_under` takes:
    a resolved repository root the caller already holds. ``resolve`` is how the source
    is located, at the check and at the recheck: root-less callers leave it to
    :func:`resolved_path_under`; the root-carrying verified read hands it the
    containment walk, so no path below the root reaches a native resolver."""

    def locate(p: str) -> str | None:
        return resolved_path_under(base, p) if resolve is None else resolve(p)

    real = locate(abs_path)
    if real is None or not allow(real):
        return VerifiedSource(fd=None, real=real)
    try:
        fd = os.open(real, os.O_RDONLY | _O_BINARY)
    except FileNotFoundError:
        return VerifiedSource(fd=None, real=real)  # gone between the check and the open
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            os.close(fd)
            return VerifiedSource(fd=None, real=real)
        # The recheck. A refusal names where the source resolves NOW, not where it
        # resolved before the swap, so the caller's boundary message points at the
        # role the bytes would actually have come from.
        recheck = locate(abs_path)
        landed = None if recheck is None else os.stat(recheck)
        if recheck != real or landed is None or not os.path.samestat(opened, landed):
            os.close(fd)
            return VerifiedSource(fd=None, real=recheck if recheck is not None else real)
    except OSError:
        os.close(fd)
        return VerifiedSource(fd=None, real=real)
    return VerifiedSource(fd=fd, real=real)


def read_all(fd: int) -> bytes:
    """Every byte of an open descriptor, read from the descriptor itself rather than
    reopened by path: the bytes a check judged are the bytes a caller gets."""
    chunks: list[bytes] = []
    while True:
        chunk = os.read(fd, 64 * 1024)
        if not chunk:
            return b"".join(chunks)
        chunks.append(chunk)


#: Why a standing entry was refused, byte-identical to the reference SDK's union.
RefusalReason = Literal["outside-root", "other-role", "not-regular", "unverifiable"]


@dataclass
class VerifiedTargetRead:
    """What stood at a read-then-act target, judged by the same rule the write will
    be: nothing (``absent``), a regular file whose verified bytes are carried along with
    whether the walk followed a link to it (``regular``), or a standing entry this run
    refuses to act through (``refused``, with the reason and where it resolved, when it
    resolved at all)."""

    status: Literal["absent", "regular", "refused"]
    real: str | None = None
    data: bytes = b""
    reason: RefusalReason | None = None
    linked: bool = False

    def text(self) -> str:
        """The verified bytes as UTF-8 text (``regular`` only)."""
        return self.data.decode("utf-8")


def verified_target_read(
    root_abs: str, target_abs: str, own_role_rel: str | None
) -> VerifiedTargetRead:
    """Read a target that is about to be written, under the write rule itself: the
    shape every "look at what is there, then act on it" command needs, so none of
    them re-composes it.

    The walk decides first, before anything is opened or stat'd: a target that leaves
    the root is ``outside-root``, and one the walk cannot settle is ``unverifiable``,
    with no location and no further call. Then the kind of what stands at the walk's
    location: a socket, a FIFO, a device node or a directory is refused rather than
    opened. A regular file is judged against :func:`~leji.layout.writable_target` for
    this role, then :func:`open_verified_source` opens the location, proves the
    descriptor is a regular file, walks the target again and requires the same location
    and the same file, so the bytes come back from the inode the rule cleared.

    ``absent`` is nothing standing at the location, unless the target itself is a
    link: a dangling link resolves to a missing destination while the link is still
    standing, and a standing entry this run could not verify is
    ``refused/unverifiable``, never a write through it. Operational I/O failures on an
    allowed path PROPAGATE, as they do for any read by path; only containment, entry kind,
    and verification become refusals."""
    walk = _located_within_root(root_abs, root_abs, target_abs)
    if walk.outcome == "escapes":
        return VerifiedTargetRead(status="refused", real=None, reason="outside-root")
    if walk.outcome == "unsettled":
        return VerifiedTargetRead(status="refused", real=None, reason="unverifiable")
    if walk.kind == "absent":
        if walk.final_link:
            return VerifiedTargetRead(status="refused", real=walk.location, reason="unverifiable")
        return VerifiedTargetRead(status="absent", real=walk.location)
    if walk.kind != "file":
        return VerifiedTargetRead(status="refused", real=walk.location, reason="not-regular")
    # The same rule the write will be judged by, the declared exception included: the
    # read-then-act pair must agree, or the one target that belongs to no role could be
    # read here and refused at the write (or the reverse).
    exception = _metadata_file_verdict(walk.root, walk, own_role_rel)
    verdict = (
        exception
        if exception is not None
        else writable_target(walk.root, walk.location, own_role_rel)
    )
    if not verdict.ok:
        reason: RefusalReason = "outside-root" if verdict.outside_root else "other-role"
        return VerifiedTargetRead(status="refused", real=walk.location, reason=reason)

    def walked(p: str) -> str | None:
        again = _located_within_root(root_abs, root_abs, p)
        return again.location if again.outcome == "inside" and again.kind == "file" else None

    src = open_verified_source(target_abs, lambda real: real == walk.location, resolve=walked)
    if src.fd is not None and src.real is not None:
        try:
            return VerifiedTargetRead(
                status="regular", real=src.real, data=read_all(src.fd), linked=walk.links > 0
            )
        finally:
            os.close(src.fd)
    # What the walk judged did not stay put long enough to be read: a refusal, never a
    # read of whatever stands there now.
    return VerifiedTargetRead(
        status="refused",
        real=src.real if src.real is not None else walk.location,
        reason="unverifiable",
    )


def walk_md(root: str, rel_path: str, leave_out: Callable[[str], bool] | None = None) -> list[str]:
    """Markdown files under a declared path (file or directory), sorted.

    The declared path is judged by the walk before anything is listed, and a directory
    is listed at the location the walk resolved, never at its spelling, so a declared
    path that links out of the root lists nothing. Each child is typed from the
    listing's own data, without following it: a symbolic-link child is neither
    collected nor descended, and every other child is judged by the walk before it is
    kept. Output paths are the declared path plus each child's place below it, so they
    read as declared.

    ``leave_out``, when given, is asked the declared path and then each directory before it
    is entered, by its output path; what it says yes to contributes nothing. A collected
    file below them is a plain file in its directory, so it leads nowhere else and is not
    asked."""
    abs_path = rooted(root, rel_path)
    root_abs = os.path.abspath(root)
    root_real = _standing_root(root_abs)
    if root_real is None:
        return []
    declared = _walk_within_root(root_abs, root_real, str(abs_path), True)
    if declared.outcome != "inside":
        return []
    if declared.kind not in ("file", "dir"):
        return []
    if leave_out is not None and leave_out(rel_path):
        return []
    if declared.kind == "file":
        return [to_posix(rel_path)] if rel_path.endswith(".md") else []

    def within(full: str) -> bool:
        return _walk_within_root(root_abs, root_real, full, True).outcome == "inside"

    out: list[str] = []
    # Each directory as the location it is listed at and its place below the declared path.
    stack: list[tuple[str, list[str]]] = [(declared.location, [])]
    while stack:
        directory, below = stack.pop()
        try:
            with os.scandir(directory) as entries:
                children = list(entries)
        except OSError:
            continue
        for entry in children:
            name = entry.name
            if name.startswith(".") or entry.is_symlink():
                continue
            full = os.path.join(directory, name)
            folder = entry.is_dir(follow_symlinks=False)
            if folder and name == "node_modules":
                continue
            if not folder and not (entry.is_file(follow_symlinks=False) and name.endswith(".md")):
                continue
            if not within(full):
                continue
            placed = to_posix(str(Path(abs_path, *below, name).relative_to(os.path.normpath(root))))
            if not folder:
                out.append(placed)
            elif leave_out is None or not leave_out(placed):
                stack.append((full, [*below, name]))
    return sorted(out, key=name_key)


def walk_tree(
    root: str, rel_path: str, leave_out: Callable[[str], bool] | None = None
) -> list[str]:
    """All markdown files under a context path, repo-relative POSIX, sorted.

    The viewer uses this to build the directory browse zone of the sidebar; it
    shares walk_md's dotfile/node_modules skip and symlink containment, so the
    ``.leji`` viewer dir is never traversed."""
    return walk_md(root, rel_path, leave_out)


def strip_slash(p: str) -> str:
    return p.removesuffix("/")


def join_under_root(root_path: str, sub: str) -> str:
    """Join a sub-path under a context root with POSIX semantics, treating a ``.``
    or empty root as the repository root. ``join_under_root('docs/', 'context/')``
    is ``docs/context/``, and ``join_under_root('.', 'context/')`` is
    ``context/``, never the hidden ``.context/`` a bare concatenation produces."""
    base = strip_slash(root_path)
    return sub if base in ("", ".") else f"{base}/{sub}"


def under_path(rel_path: str, declared: str) -> bool:
    """True when rel_path is the declared path itself or falls under it."""
    base = strip_slash(declared)
    # An empty or "." root means the repository root: everything is under it.
    if base in ("", "."):
        return True
    return rel_path == base or rel_path.startswith(base + "/")
