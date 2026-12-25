"""The write boundary at its own level: the strict within-root primitive, the rule
``guarded_write`` applies through every convenience, and the verified read that
decides what is standing at a target before anything acts on it. The canary suite
pins the same rule through the commands; these pin the mechanism, so a port has a
per-case oracle rather than an end-to-end one.

Mirrors packages/sdk/test/fsx.test.ts.
"""

from __future__ import annotations

import errno
import importlib
import json
import ntpath
import os
import shutil
import socket
import stat
import subprocess
import sys
import unicodedata
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from helpers.copytree import copy_tree

import leji
import leji.fsx as fsx_module
from leji.cli import main
from leji.fsx import (
    JudgedTarget,
    chmod_guarded,
    guard_root,
    is_contained,
    mkdirp_guarded,
    open_write_guarded,
    rename_guarded,
    resolved_path,
    resolved_within_root,
    rm_guarded,
    standing_entry,
    verified_target_read,
    walk_md,
    write_file_atomic_guarded,
    write_file_guarded,
)
from leji.layout import DIST_REL, LEJI_IGNORE_REL, WORK_REL, TargetVerdict, writable_target


def _repo(factory: pytest.TempPathFactory) -> Path:
    """A temp repository root, realpath-resolved (macOS hands out /var -> /private/var)."""
    return Path(os.path.realpath(factory.mktemp("leji-fsx")))


def _outside(factory: pytest.TempPathFactory) -> Path:
    """A destination outside any repository, for the escape cases."""
    return Path(os.path.realpath(factory.mktemp("leji-outside")))


def _listing(directory: Path) -> list[str]:
    """Every entry under ``directory``, recursively and sorted: what shows that nothing
    changed there."""
    return sorted(
        os.path.relpath(os.path.join(top, name), directory)
        for top, dirs, files in os.walk(directory)
        for name in dirs + files
    )


def _spelled(root: Path, rel: str) -> str:
    """``rel`` under ``root`` by concatenation, so a ``..`` or a run of separators in it
    reaches the resolver as spelled: ``os.path.join`` and ``Path`` would fold a run."""
    return str(root) + os.sep + rel


_CHILD_DEADLINE_S = 30

# The child prints one line per path: the resolution, containment, and the verified
# read of the same spelling. A call that raised reports ``{"threw": ...}`` in place of
# its answer, so a raise never reads as a refusal.
_CHILD = """
import json
import sys
from pathlib import Path

from leji.fsx import resolved_path, resolved_within_root, verified_target_read


def settled(f):
    try:
        return f()
    except Exception as e:
        return {"threw": repr(e)}


def read(root, abs_path):
    r = verified_target_read(root, abs_path, None)
    return {"status": r.status, "reason": r.reason}


root = sys.argv[1]
for abs_path in sys.argv[2:]:
    answer = {
        "resolved": settled(lambda: resolved_path(abs_path)),
        "within": settled(lambda: resolved_within_root(root, Path(abs_path))),
        "read": settled(lambda: read(root, abs_path)),
    }
    print(json.dumps(answer), flush=True)
"""


def _resolve_in_child(root: Path, rels: list[str]) -> list[dict[str, object]]:
    """Resolve each of ``rels`` under ``root`` in a child process killed at a deadline.
    A resolution whose end rests on the resolver's own rules (the hop budget, the
    re-entry set) never yields to the test runner, so a resolution that never returns
    would hang the run instead of failing it. The deadline turns that into a red test.
    The child imports the same ``leji`` package this test did."""
    package_dir = str(Path(leji.__file__).parent.parent)
    inherited = os.environ.get("PYTHONPATH", "")
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(p for p in (package_dir, inherited) if p)}
    try:
        r = subprocess.run(
            [sys.executable, "-c", _CHILD, str(root), *(_spelled(root, rel) for rel in rels)],
            capture_output=True,
            check=False,
            text=True,
            timeout=_CHILD_DEADLINE_S,
            env=env,
        )
    except subprocess.TimeoutExpired:
        pytest.fail(
            f"the child was killed at the {_CHILD_DEADLINE_S}-second deadline: "
            "a resolution never returned"
        )
    assert r.returncode == 0, f"the child failed: {r.stderr}"
    return [json.loads(line) for line in r.stdout.splitlines()]


# --- the strict within-root primitive ----------------------------------------


def test_resolved_within_root_existing_absent_dangling_escaping_case_variant(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "file.md").write_text("x\n", encoding="utf-8")
    assert resolved_within_root(str(root), root / "file.md"), "an existing file inside root"
    assert resolved_within_root(str(root), root / "not-yet" / "file.md"), "a not-yet-created target"

    away = _outside(tmp_path_factory)
    (root / "dangling.md").symlink_to(away / "gone.md")
    assert not resolved_within_root(str(root), root / "dangling.md"), "a dangling link out of root"

    (away / "real.md").write_text("x\n", encoding="utf-8")
    (root / "escape.md").symlink_to(away / "real.md")
    assert not resolved_within_root(str(root), root / "escape.md"), "a link resolving out of root"

    (root / "dir").mkdir()
    (root / "dir" / "up").symlink_to(away)
    assert not resolved_within_root(str(root), root / "dir" / "up" / "new.md"), (
        "a symlinked ancestor"
    )

    # A `.LEJI/` spelling on a case-insensitive filesystem resolves to the directory
    # the filesystem actually holds, which is what the `.leji/` rule then judges.
    (root / ".leji" / "dist").mkdir(parents=True)
    if (root / ".LEJI").exists():
        verdict = write_file_guarded(str(root), str(root / ".LEJI" / "dist" / "x.html"), None, "x")
        assert not verdict.ok, "a .LEJI/ spelling is judged as the .leji/ role it opens"
        assert verdict.role == "dist"


def test_resolved_within_root_unreadable_directory_is_unresolvable(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    if hasattr(os, "getuid") and os.getuid() == 0:
        pytest.skip("running as root: a 0o000 directory is still traversable")
    root = _repo(tmp_path_factory)
    closed = root / "closed"
    closed.mkdir()
    (closed / "target.md").write_text("x\n", encoding="utf-8")
    closed.chmod(0o000)
    try:
        # os.path.exists, not Path.exists: this must answer False on EACCES rather
        # than raising, exactly as the reference SDK's existsSync does.
        if os.path.exists(closed / "target.md"):
            pytest.skip("this platform allows traversal of a 0o000 directory")
        assert not resolved_within_root(str(root), closed / "target.md"), (
            "unresolvable fails closed"
        )
        verdict = write_file_guarded(str(root), str(closed / "target.md"), None, "x")
        assert not verdict.ok
        assert verdict.unresolvable, "and the chokepoint refuses it as unresolvable"
    finally:
        closed.chmod(0o700)


# A link whose target is missing is followed by hand, to where a write would land,
# and realpath reports such a chain absent before it can see a loop in it. These are
# the shapes that would never settle that way: the resolver refuses them by its own
# rule, in the child, while the write side keeps following a dangling link to a
# genuinely absent target.
def test_resolved_within_root_refuses_a_dangling_link_that_leads_back_to_itself(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "a.md").symlink_to("missing/../a.md")
    (root / "x").symlink_to("missing/../x")
    (root / "p.md").symlink_to("missing/../q.md")
    (root / "q.md").symlink_to("missing/../p.md")
    (root / "g").symlink_to("missing/../g/y")
    a, under_x, x, p, q, g = _resolve_in_child(
        root, ["a.md", os.path.join("x", "a.md"), "x", "p.md", "q.md", "g"]
    )
    assert a["resolved"] is None, "a final component that cleans back to itself"
    assert a["within"] is False
    assert under_x["within"] is False, "a path under a self-linked directory"
    assert x["within"] is False, "the self-linked directory itself"
    assert p["within"] is False, "a two-link dangling cycle"
    assert q["within"] is False, "entered from its other end"
    assert g["within"] is False, "a target that grows a component per hop"

    (root / "d.md").symlink_to("missing.md")
    assert resolved_path(str(root / "d.md")) == str(root / "missing.md"), (
        "a dangling link to an absent target"
    )
    assert resolved_within_root(str(root), root / "d.md")
    (root / "dir").symlink_to("absent-dir")
    assert resolved_path(str(root / "dir" / "f.md")) == str(root / "absent-dir" / "f.md"), (
        "a path under a dangling directory link"
    )
    assert resolved_within_root(str(root), root / "dir" / "f.md")

    (root / "l").symlink_to("l")
    assert not resolved_within_root(str(root), root / "l"), "a plain loop, refused natively"


# The loop rule compares the exact spelling each entry is given, seeded with the entry
# as given, never cleaned. realpath reads `..` after the symlinked prefix (`alias/..`
# is `sub`), and so does the hand-follow: a link's target is appended to the spelling
# that reached it, so `alias/../a.md` is `sub/a.md` to both. Through `missing/../a.md`
# that is the kernel's self-loop via `sub/missing`, refused; through `../a.md` it is
# the root's `a.md`.
def test_resolved_path_keeps_the_entry_spelling_as_the_seed(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    def shape(target: str) -> Path:
        root = _repo(tmp_path_factory)
        (root / "sub" / "dir").mkdir(parents=True)
        (root / "alias").symlink_to("sub/dir")
        (root / "sub" / "a.md").symlink_to(target)
        return root

    # Joined by hand, so nothing cleans the `..` away before the resolver sees it.
    rel = os.sep.join(["alias", "..", "a.md"])

    loop = shape("missing/../a.md")
    (loop / "a.md").write_text("x\n", encoding="utf-8")
    [present] = _resolve_in_child(loop, [rel])
    assert present["resolved"] is None, "the self-loop the kernel reaches, with a.md present"
    assert present["within"] is False
    (loop / "a.md").unlink()
    [absent] = _resolve_in_child(loop, [rel])
    assert absent["resolved"] is None, "and with a.md absent"
    assert absent["within"] is False

    up = shape("../a.md")
    entry = _spelled(up, rel)
    (up / "a.md").write_text("x\n", encoding="utf-8")
    assert resolved_path(entry) == str(up / "a.md"), "the existing target the kernel reaches"
    assert resolved_within_root(str(up), Path(entry))
    (up / "a.md").unlink()
    assert resolved_path(entry) == str(up / "a.md"), (
        "a genuinely absent target, through its ancestor"
    )
    assert resolved_within_root(str(up), Path(entry))


# Every link in the `missing/../` form, so each native resolution stops at the missing
# component after one link: the count that refuses is the resolver's.
def test_resolved_path_hand_followed_chain_boundary(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    def chain(links: int) -> Path:
        root = _repo(tmp_path_factory)
        (root / "end.md").write_text("x\n", encoding="utf-8")
        for i in range(1, links + 1):
            target = "end.md" if i == links else f"c{i + 1}"
            (root / f"c{i}").symlink_to(f"missing/../{target}")
        return root

    within = chain(255)
    assert resolved_path(str(within / "c1")) == str(within / "end.md"), "255 links followed by hand"
    assert resolved_within_root(str(within), within / "c1")
    over = chain(256)
    assert resolved_path(str(over / "c1")) is None, "one link more is refused"
    assert not resolved_within_root(str(over), over / "c1")


def _write_open(root: str, target: str) -> TargetVerdict:
    opened = open_write_guarded(root, target, None)
    if opened.fd is not None:
        os.close(opened.fd)
    return opened.verdict


#: The guarded writes that follow a link to where it points, each reduced to its verdict.
_FOLLOWING_WRITES: list[tuple[str, Callable[[str, str], TargetVerdict]]] = [
    ("the plain write", lambda root, target: write_file_guarded(root, target, None, "x")),
    ("the open write", _write_open),
    ("the atomic write", lambda root, target: write_file_atomic_guarded(root, target, None, "x")),
]


def _alias_repo(factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """``docs/domain/alias`` linked to a directory outside the repository, whose entries
    link onward, relatively and absolutely, out and back in, some through a further
    link in their own target text."""
    root = _repo(factory)
    away = _outside(factory)
    domain = root / "docs" / "domain"
    d = away / "d"
    (domain / "deep").mkdir(parents=True)
    (root / "inside" / "dir").mkdir(parents=True)
    d.mkdir()
    (domain / "alias").symlink_to(d)
    (d / "end").symlink_to("../absent.md")
    (d / "back").symlink_to(domain / "missing.md")
    (d / "home").symlink_to(os.path.relpath(domain / "x.md", d))
    (d / "sub").symlink_to("../x")
    (d / "end2").symlink_to("../sub/../missing.md")
    (d / "end3").symlink_to("../bridge/../x.md")
    (d / "sub3").symlink_to("../bridge/../nodir")
    (away / "sub").symlink_to(root / "inside" / "dir")
    (away / "bridge").symlink_to(domain / "deep")
    (away / "sub2").symlink_to(root / "inside" / "dir")
    (domain / "abs").symlink_to(os.sep.join([str(away), "sub2", "..", "m.md"]))
    return root, away


# The kernel reads a link's target from the directory the link really stands in,
# never the one it was spelled through. Through an alias to a directory outside the
# repository, `../absent.md` is outside too: the escape, never a missing file. The
# containment checks judge the alias itself, which leaves the root, so everything
# through it is the escape, wherever its entries lead back to; the root-less resolver
# still reports where the kernel would land.
def test_resolved_path_reads_a_relative_target_from_the_links_real_parent(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root, away = _alias_repo(tmp_path_factory)
    domain = root / "docs" / "domain"
    alias = domain / "alias"
    assert resolved_path(str(alias / "end")) == str(away / "absent.md"), (
        "where the kernel reads the target"
    )
    assert not resolved_within_root(str(root), alias / "end"), "the escape, never a missing file"
    assert resolved_path(str(alias / "back")) == str(domain / "missing.md"), (
        "an absolute target inside"
    )
    assert not resolved_within_root(str(root), alias / "back"), "reached only by passing outside"
    assert resolved_path(str(alias / "home")) == str(domain / "x.md"), (
        "a target back inside, where the link points"
    )
    assert not resolved_within_root(str(root), alias / "home"), "reached only by passing outside"
    assert resolved_path(str(alias / "sub" / "f.md")) == str(away / "x" / "f.md"), (
        "under a dangling link in the alias"
    )
    assert not resolved_within_root(str(root), alias / "sub" / "f.md")

    for name, write in _FOLLOWING_WRITES:
        fresh, fresh_away = _alias_repo(tmp_path_factory)
        before = _listing(fresh_away)
        verdict = write(str(fresh), str(fresh / "docs" / "domain" / "alias" / "end"))
        assert not verdict.ok, f"{name}: refused"
        assert verdict.outside_root, f"{name}: as outside the repository"
        assert _listing(fresh_away) == before, f"{name}: nothing outside changed"

    home, _ = _alias_repo(tmp_path_factory)
    home_domain = home / "docs" / "domain"
    through = write_file_guarded(str(home), str(home_domain / "alias" / "home"), None, "x")
    assert through == TargetVerdict(outside_root=True), "the plain write is refused as the escape"
    assert not (home_domain / "x.md").exists(), "and nothing is written where it points"


# Nothing in a target text is collapsed ahead of resolution: a `..` after a link in it
# is read past that link, as the kernel reads it, wherever that lands. The root-less
# resolver reports that place; the containment checks refuse every one of these, since
# each passes outside the root on the way.
def test_resolved_path_never_collapses_a_target_text_ahead_of_resolution(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root, _ = _alias_repo(tmp_path_factory)
    domain = root / "docs" / "domain"
    alias = domain / "alias"
    assert resolved_path(str(alias / "end2")) == str(root / "inside" / "missing.md"), (
        "back inside through a link"
    )
    assert not resolved_within_root(str(root), alias / "end2")
    assert resolved_path(str(alias / "end3")) == str(domain / "x.md"), (
        "back inside through a link to a sibling"
    )
    assert not resolved_within_root(str(root), alias / "end3")
    assert resolved_path(str(alias / "sub3" / "f.md")) == str(domain / "nodir" / "f.md"), (
        "an intermediate link whose text crosses a link"
    )
    assert not resolved_within_root(str(root), alias / "sub3" / "f.md")
    assert resolved_path(str(domain / "abs")) == str(root / "inside" / "m.md"), (
        "an absolute target that crosses a link back in"
    )
    assert not resolved_within_root(str(root), domain / "abs"), "its text is spelled outside"

    fresh, _ = _alias_repo(tmp_path_factory)
    refused = write_file_guarded(str(fresh), str(fresh / "docs" / "domain" / "abs"), None, "x")
    assert refused == TargetVerdict(outside_root=True), "the write is refused as the escape"
    assert not (fresh / "inside" / "m.md").exists(), "and nothing is written there"


def _slash_repo(factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """A root holding the entries the trailing-separator cases spell: dangling links out
    of the repository, absolute and relative, one to a contained name and one back to
    itself, and a regular file."""
    root = _repo(factory)
    away = _outside(factory)
    (root / "dl").symlink_to(away / "none.md")
    (root / "dlr").symlink_to(os.path.relpath(away / "none.md", root))
    (root / "dli").symlink_to(root / "none.md")
    (root / "sd.md").symlink_to("missing/../sd.md")
    (root / "file").write_text("x\n", encoding="utf-8")
    return root, away


# `lstat` of `dl/` follows the link `dl`, so a resolver that asked it would see nothing
# standing and rebuild the link's own name, and a write there would follow the link
# out of the repository. The resolver reads the final link off the bare spelling.
# Containment takes a `Path`, which drops the separator before the resolver sees it, so
# the slashed spelling reaches the resolver through `resolved_path` and the writes.
def test_resolved_path_a_trailing_separator_does_not_hide_a_dangling_final_link(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    for rel in ["dl/", "dl//", "dlr/"]:
        root, away = _slash_repo(tmp_path_factory)
        assert resolved_path(_spelled(root, rel)) == str(away / "none.md"), (
            f"{rel}: the link's target"
        )
        assert not resolved_within_root(str(root), Path(_spelled(root, rel))), (
            f"{rel}: outside the repository"
        )
        for name, write in _FOLLOWING_WRITES:
            fresh, fresh_away = _slash_repo(tmp_path_factory)
            verdict = write(str(fresh), _spelled(fresh, rel))
            assert not verdict.ok, f"{rel}, {name}: refused"
            assert verdict.outside_root, f"{rel}, {name}: as outside the repository"
            assert _listing(fresh_away) == [], f"{rel}, {name}: nothing was created outside"

    root, _ = _slash_repo(tmp_path_factory)
    assert resolved_path(_spelled(root, "dli/")) == str(root / "none.md"), (
        "a dangling link to a contained name"
    )
    [loop] = _resolve_in_child(root, ["sd.md/"])
    assert loop["resolved"] is None, "a link back to itself is still refused"
    assert loop["within"] is False
    assert resolved_path(_spelled(root, "new/")) == str(root / "new"), (
        "nothing standing: a target not yet made"
    )
    assert resolved_within_root(str(root), Path(_spelled(root, "new/")))

    fresh, _ = _slash_repo(tmp_path_factory)
    assert write_file_guarded(str(fresh), _spelled(fresh, "dli/"), None, "y").ok
    assert (fresh / "none.md").read_text(encoding="utf-8") == "y", (
        "the plain write lands where it points"
    )


# What stands at a target is read at the spelling the resolver reads, so a standing
# link is standing under every spelling of it: the exclusive create never writes
# through it, and the verified read gives it the verdict of its plain spelling.
def test_a_standing_entry_behind_a_trailing_separator_is_a_standing_entry(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    for rel in ["dli/", "dl/", "sd.md/", "file/"]:
        root, away = _slash_repo(tmp_path_factory)
        before = _listing(root)
        verdict = write_file_guarded(str(root), _spelled(root, rel), None, "y", exclusive=True)
        assert not verdict.ok, f"{rel}: refused"
        assert verdict.exists, f"{rel}: as an existing target"
        assert _listing(root) == before, f"{rel}: nothing was created in the repository"
        assert (root / "file").read_text(encoding="utf-8") == "x\n", (
            f"{rel}: nor anything overwritten"
        )
        assert _listing(away) == [], f"{rel}: nor outside it"

    root, _ = _slash_repo(tmp_path_factory)
    for rel, reason in [("dli/", "unverifiable"), ("dl/", "outside-root")]:
        slashed = verified_target_read(str(root), _spelled(root, rel), None)
        assert slashed.status == "refused", f"{rel}: never read as absent"
        assert slashed.reason == reason
        assert slashed == verified_target_read(str(root), _spelled(root, rel[:-1]), None), (
            f"{rel}: as unslashed"
        )
    slashed_answer, plain_answer = _resolve_in_child(root, ["sd.md/", "sd.md"])
    assert slashed_answer["read"] == {"status": "refused", "reason": "unverifiable"}, (
        "sd.md/: never read as absent"
    )
    assert slashed_answer["read"] == plain_answer["read"], "sd.md/: as unslashed"


# A run of separators names no component, so it is one separator to the kernel and to
# the hand-follow alike: after each shape of intermediate link, `//` and `///` resolve
# as `/` does, whether the path is handed in or reached through a link's target text.
def test_resolved_path_a_run_of_separators_is_one_separator_to_the_hand_follow(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    runs = ["/", "//", "///"]
    spellings = [s for i, run in enumerate(runs) for s in (f"hop{run}f.md", f"start{i + 1}.md")]

    def plant(root: Path, hop: str) -> None:
        (root / "hop").symlink_to(hop)
        for i, run in enumerate(runs):
            (root / f"start{i + 1}.md").symlink_to(f"hop{run}f.md")

    # Each shape names the directory `hop` links to; the live ones make it first.
    shapes: list[tuple[str, Callable[[Path, Path], Path], bool]] = [
        ("a dangling link out of the repository", lambda root, away: away / "absent-dir", False),
        ("a dangling link inside it", lambda root, away: root / "absent-dir", False),
        ("a live link out of it", lambda root, away: away / "dir", True),
        ("a live link inside it", lambda root, away: root / "dir", True),
    ]
    for name, target, live in shapes:
        root = _repo(tmp_path_factory)
        away = _outside(tmp_path_factory)
        directory = target(root, away)
        if live:
            directory.mkdir()
        plant(root, str(directory))
        within = str(directory).startswith(str(root) + os.sep)
        for rel in spellings:
            assert resolved_path(_spelled(root, rel)) == str(directory / "f.md"), f"{name}, {rel}"
            assert resolved_within_root(str(root), Path(_spelled(root, rel))) is within, (
                f"{name}, {rel}: contained as `/` is"
            )

    loop = _repo(tmp_path_factory)
    plant(loop, "missing/../hop")
    for rel, answer in zip(spellings, _resolve_in_child(loop, spellings)):
        assert answer["resolved"] is None, f"a link back to itself, {rel}: refused"
        assert answer["within"] is False

    # After a dangling link out of the repository, reached through a link's target
    # text, a run is outside like `/`: the write is refused and nothing lands.
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    plant(root, str(away / "absent-dir"))
    verdict = write_file_guarded(str(root), _spelled(root, "start2.md"), None, "x")
    assert not verdict.ok, "hop//f.md: refused"
    assert verdict.outside_root, "hop//f.md: as outside the repository"
    assert _listing(away) == [], "hop//f.md: nothing was created outside"

    # A leading run in an absolute target text is the filesystem root.
    lead = _repo(tmp_path_factory)
    lead_away = _outside(tmp_path_factory)
    (lead / "lead.md").symlink_to(os.sep + str(lead_away / "none.md"))
    assert resolved_path(str(lead / "lead.md")) == str(lead_away / "none.md"), (
        "a leading run, resolved"
    )
    assert not resolved_within_root(str(lead), lead / "lead.md")


def _frame_depth() -> int:
    depth = 0
    frame = sys._getframe()
    while frame.f_back is not None:
        depth += 1
        frame = frame.f_back
    return depth


# Before Python 3.13 realpath recurses once per link it follows, so a chain of real
# links can exhaust the recursion limit inside the native resolution itself. A
# resolution that cannot finish is one that cannot settle: refused, never raised. The
# containment checks walk a chain below the root in a loop of their own instead, so a
# chain inside the root, within the hop budget, resolves there whatever the limit.
@pytest.mark.skipif(sys.version_info >= (3, 13), reason="realpath is iterative from 3.13")
def test_native_realpath_recursion_fails_closed(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "target.md").write_text("x\n", encoding="utf-8")
    for i in range(1, 121):
        (root / f"c{i}").symlink_to("target.md" if i == 120 else f"c{i + 1}")
    limit = sys.getrecursionlimit()
    sys.setrecursionlimit(_frame_depth() + 60)
    try:
        within = resolved_within_root(str(root), root / "c1")
        resolved = resolved_path(str(root / "c1"))
        contained = is_contained(str(root), root / "c1")
    finally:
        sys.setrecursionlimit(limit)
    assert within is True
    assert resolved is None
    assert contained is True


# The root side of the same check: the candidate is canonical and resolves first, so
# the chain is met only in the root's own resolution.
@pytest.mark.skipif(sys.version_info >= (3, 13), reason="realpath is iterative from 3.13")
def test_native_realpath_recursion_in_the_root_is_refused(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "real").mkdir()
    (root / "real" / "f.md").write_text("x\n", encoding="utf-8")
    for i in range(1, 121):
        (root / f"r{i}").symlink_to("real" if i == 120 else f"r{i + 1}")
    limit = sys.getrecursionlimit()
    sys.setrecursionlimit(_frame_depth() + 60)
    try:
        within = resolved_within_root(str(root / "r1"), root / "real" / "f.md")
    finally:
        sys.setrecursionlimit(limit)
    assert within is False


# The same refusal on every interpreter, the recursion supplied by the patch.
def test_native_realpath_recursion_error_is_refused(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    (root / "target.md").write_text("x\n", encoding="utf-8")
    (root / "c1").symlink_to("target.md")
    (root / "f.md").write_text("x\n", encoding="utf-8")
    real_realpath = os.path.realpath

    def recursing(path: str, *args: object, **kwargs: object) -> str:
        raise RecursionError("maximum recursion depth exceeded")

    monkeypatch.setattr(os.path, "realpath", recursing)
    assert resolved_within_root(str(root), root / "c1") is False
    assert resolved_path(str(root / "c1")) is None
    assert is_contained(str(root), root / "c1") is False

    def recursing_in_the_root(path: str, *args: object, **kwargs: object) -> str:
        if os.fspath(path) == str(root):
            raise RecursionError("maximum recursion depth exceeded")
        return real_realpath(path, *args, **kwargs)

    monkeypatch.setattr(os.path, "realpath", recursing_in_the_root)
    assert resolved_within_root(str(root), root / "f.md") is False, "the root's own resolution"


# --- the rule, through the conveniences ---------------------------------------


def test_the_write_rule_refuses_outside_the_repository_whatever_the_role(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / ".leji").mkdir(parents=True)
    (root / ".leji" / "dist").symlink_to(away)

    verdict = write_file_guarded(str(root), str(root / DIST_REL / "index.html"), DIST_REL, "x")
    assert not verdict.ok, "an own-role target relocated out of the repository is refused"
    assert verdict.outside_root
    assert list(away.iterdir()) == [], "and nothing was written outside"

    cleared = rm_guarded(str(root), str(root / DIST_REL), DIST_REL)
    assert cleared.outside_root, "the clear is refused the same way"
    assert away.exists(), "the out-of-tree directory still stands"


def test_the_write_rule_own_role_other_role_and_content(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / WORK_REL).mkdir(parents=True)

    crossed = write_file_guarded(str(root), str(root / WORK_REL / "stolen.md"), DIST_REL, "x")
    assert not crossed.ok, "the export role may not write into the work role"
    assert crossed.role == "work"
    assert not (root / WORK_REL / "stolen.md").exists(), "nothing was written"

    assert write_file_guarded(str(root), str(root / DIST_REL / "index.html"), DIST_REL, "x").ok, (
        "own role"
    )
    assert write_file_guarded(str(root), str(root / "overview.md"), None, "x").ok, "content"

    roleless = write_file_guarded(str(root), str(root / DIST_REL / "other.html"), None, "x")
    assert not roleless.ok, "content has no legitimate .leji/ landing"
    assert roleless.role == "dist"

    bare = write_file_guarded(str(root), str(root / ".leji" / "loose.md"), DIST_REL, "x")
    assert not bare.ok, "a file loose in .leji/ is not the export role"
    assert bare.role == "loose.md", "the role is the first segment under .leji/"
    leji_itself = rm_guarded(str(root), str(root / ".leji"), DIST_REL)
    assert not leji_itself.ok, ".leji/ itself is never the export role"
    assert leji_itself.role == ""
    assert (root / WORK_REL).exists(), "and the trust domain still stands"


def test_a_parent_symlinked_out_of_root_is_caught_before_the_file_is_created(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / "redirect").symlink_to(away)
    verdict = write_file_guarded(str(root), str(root / "redirect" / "planted.md"), None, "x")
    assert not verdict.ok
    assert verdict.outside_root
    assert list(away.iterdir()) == [], "the parent was not written through"


def test_the_conveniences(tmp_path_factory: pytest.TempPathFactory) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)

    created = write_file_guarded(str(root), str(root / "leji.json"), None, "{}\n", exclusive=True)
    assert created.ok
    again = write_file_guarded(
        str(root), str(root / "leji.json"), None, '{"other":1}\n', exclusive=True
    )
    assert not again.ok
    assert again.exists, "an existing target is its own verdict, never an overwrite"
    assert (root / "leji.json").read_text(encoding="utf-8") == "{}\n", "the bytes are untouched"

    made = mkdirp_guarded(str(root), str(root / DIST_REL / "content"), DIST_REL)
    assert made.ok
    assert made.real == str(root / DIST_REL / "content"), "the checked resolved path comes back"

    (root / "out").symlink_to(away)
    assert not mkdirp_guarded(str(root), str(root / "out" / "deep"), None).ok, "mkdirp is guarded"
    assert list(away.iterdir()) == []

    assert not rename_guarded(
        str(root), str(root / "leji.json"), str(root / "out" / "leji.json"), None
    ).ok, "a rename with an escaping destination is refused"
    assert (root / "leji.json").exists(), "and the source is still there"
    assert rename_guarded(str(root), str(root / "leji.json"), str(root / "moved.json"), None).ok

    assert write_file_atomic_guarded(str(root), str(root / "ci.yml"), None, "jobs:\n").ok
    assert (root / "ci.yml").read_text(encoding="utf-8") == "jobs:\n"
    assert not (root / "ci.yml.leji-tmp").exists(), "the temp sibling is gone"
    assert not write_file_atomic_guarded(str(root), str(root / "out" / "ci.yml"), None, "x").ok, (
        "an escaping atomic destination is refused"
    )

    opened = open_write_guarded(
        str(root), str(root / DIST_REL / "assets" / "app.css"), DIST_REL, 0o644
    )
    assert opened.ok and opened.fd is not None and opened.real is not None
    with os.fdopen(opened.fd, "wb") as f:
        f.write(b"body{}\n")
    assert Path(opened.real).read_text(encoding="utf-8") == "body{}\n"
    refused_open = open_write_guarded(str(root), str(root / "out" / "app.css"), None)
    assert not refused_open.ok
    assert list(away.iterdir()) == [], "nothing landed outside the repository"


def test_an_exclusive_create_is_decided_on_the_standing_entry(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    # O_EXCL on the RESOLVED path is not enough: a dangling symlink resolves to its
    # missing destination, so resolving first would let `leji.json -> nowhere` create
    # the file the link points at. ANY standing entry is `exists`, and nothing anywhere
    # is created.
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / WORK_REL).mkdir(parents=True)
    (root / WORK_REL / "private.json").write_text("private\n", encoding="utf-8")
    target = root / "leji.json"
    content = '{"schemaVersion":"1.0"}\n'

    cases: list[tuple[str, object, Path]] = [
        (
            "a dangling link to a contained path",
            lambda: target.symlink_to(root / "missing.json"),
            root / "missing.json",
        ),
        (
            "a dangling link out of the repository",
            lambda: target.symlink_to(away / "missing.json"),
            away / "missing.json",
        ),
        (
            "a link into another role",
            lambda: target.symlink_to(root / WORK_REL / "planted.json"),
            root / WORK_REL / "planted.json",
        ),
        (
            # its destination stands already; the bytes are checked below
            "a link to a standing file in another role",
            lambda: target.symlink_to(root / WORK_REL / "private.json"),
            target,
        ),
        ("a directory", lambda: target.mkdir(), target),
    ]
    for name, plant, landing in cases:
        plant()  # type: ignore[operator]
        verdict = write_file_guarded(str(root), str(target), None, content, exclusive=True)
        assert not verdict.ok, f"{name}: refused"
        assert verdict.exists, f"{name}: reported as an existing target"
        if landing != target:
            assert not landing.exists(), f"{name}: the link's destination was not created"
        if target.is_dir() and not target.is_symlink():
            target.rmdir()
        else:
            target.unlink()
    assert (root / WORK_REL / "private.json").read_text(encoding="utf-8") == "private\n", (
        "the other role's file was never written through"
    )

    # A standing regular file is the ordinary case, and its bytes stay as they were.
    target.write_text("original\n", encoding="utf-8")
    over_existing = write_file_guarded(str(root), str(target), None, content, exclusive=True)
    assert over_existing.exists, "an existing regular file is never overwritten"
    assert target.read_text(encoding="utf-8") == "original\n"
    target.unlink()

    # Nothing standing: the resolved path is judged, its parents included, and created.
    assert write_file_guarded(str(root), str(target), None, content, exclusive=True).ok
    assert target.read_text(encoding="utf-8") == content
    assert list(away.iterdir()) == [], "nothing was created outside the repository at any point"
    assert [p.name for p in (root / WORK_REL).iterdir()] == ["private.json"], "nor in another role"


def test_a_refused_write_establishes_no_directory(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / WORK_REL).mkdir(parents=True)
    verdict = write_file_guarded(
        str(root), str(root / WORK_REL / "deep" / "nested" / "x.md"), DIST_REL, "x"
    )
    assert not verdict.ok
    assert not (root / WORK_REL / "deep").exists(), "no parent was created for a refused write"


# --- the verified read ---------------------------------------------------------


def test_a_guarded_write_with_an_expected_location_refuses_a_target_that_resolves_elsewhere(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    at, file, other = root / "entry.md", root / "file.md", root / "other.md"
    file.write_bytes(b"file\n")
    other.write_bytes(b"other\n")
    at.symlink_to("file.md")
    read = verified_target_read(str(root), str(at), None)
    plain = verified_target_read(str(root), str(file), None)
    assert (read.status, read.linked) == ("regular", True), "the walk followed a link"
    assert (plain.status, plain.linked) == ("regular", False), "and here it followed none"
    assert read.real == plain.real, "one location, however it is reached"

    assert write_file_guarded(str(root), str(at), None, "new\n", location=read.real).ok
    assert file.read_bytes() == b"new\n", "written where it was read"

    stays = sorted(p.name for p in root.iterdir())
    for target in ("other.md", "made/none.md"):
        at.unlink()
        at.symlink_to(target)
        verdict = write_file_guarded(str(root), str(at), None, "x", location=read.real)
        assert (verdict.ok, verdict.unresolvable) == (False, True), target
    assert (other.read_bytes(), file.read_bytes()) == (b"other\n", b"new\n")
    assert sorted(p.name for p in root.iterdir()) == stays, "no folder was made for the refusal"


def test_verified_target_read_a_linked_folder_is_a_link_and_the_root_s_own_is_not(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "real").mkdir()
    (root / "real" / "a.md").write_bytes(b"a\n")
    (root / "folder").symlink_to("real", target_is_directory=True)
    through = verified_target_read(str(root), str(root / "folder" / "a.md"), None)
    assert (through.status, through.linked) == ("regular", True)
    link = tmp_path_factory.mktemp("beside") / "root"
    link.symlink_to(root, target_is_directory=True)
    base = guard_root(str(link))
    under = verified_target_read(base, os.path.join(base, "real", "a.md"), None)
    assert (under.status, under.linked) == ("regular", False)


def test_verified_target_read_kinds(tmp_path_factory: pytest.TempPathFactory) -> None:
    root = _repo(tmp_path_factory)
    target = root / "leji-badge.svg"

    assert verified_target_read(str(root), str(target), None).status == "absent"

    target.write_text("svg\n", encoding="utf-8")
    regular = verified_target_read(str(root), str(target), None)
    assert regular.status == "regular"
    assert regular.text() == "svg\n"
    target.unlink()

    target.symlink_to(root / "missing.svg")
    dangling = verified_target_read(str(root), str(target), None)
    assert dangling.status == "refused", "a standing dangling link is never read as absent"
    assert dangling.reason == "unverifiable"
    target.unlink()

    sock_path = root / "sock"
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        server.bind(str(sock_path))
        direct = verified_target_read(str(root), str(sock_path), None)
        assert direct.status == "refused"
        assert direct.reason == "not-regular"
        target.symlink_to(sock_path)
        linked = verified_target_read(str(root), str(target), None)
        assert linked.status == "refused", "a link to a socket is settled on what it resolves to"
        assert linked.reason == "not-regular"
        target.unlink()
    finally:
        server.close()
        sock_path.unlink(missing_ok=True)

    target.mkdir()
    directory = verified_target_read(str(root), str(target), None)
    assert directory.status == "refused"
    assert directory.reason == "not-regular"
    target.rmdir()


def test_verified_target_read_outside_root_other_role_and_symlinked_parent(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (away / "real.svg").write_text("svg\n", encoding="utf-8")

    escaping = root / "escape.svg"
    escaping.symlink_to(away / "real.svg")
    out = verified_target_read(str(root), str(escaping), None)
    assert out.status == "refused"
    assert out.reason == "outside-root"

    (root / WORK_REL).mkdir(parents=True)
    (root / WORK_REL / "private.svg").write_text("svg\n", encoding="utf-8")
    crossing = root / "crossing.svg"
    crossing.symlink_to(root / WORK_REL / "private.svg")
    role = verified_target_read(str(root), str(crossing), None)
    assert role.status == "refused"
    assert role.reason == "other-role"
    assert verified_target_read(str(root), str(crossing), WORK_REL).status == "regular", (
        "its own role reads through"
    )

    (root / "redirect").symlink_to(away)
    parent = verified_target_read(str(root), str(root / "redirect" / "real.svg"), None)
    assert parent.status == "refused"
    assert parent.reason == "outside-root"


def test_guard_root_resolves_a_root_reached_through_a_symlinked_ancestor(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    parent = Path(os.path.realpath(tmp_path_factory.mktemp("leji-link")))
    link = parent / "repo"
    link.symlink_to(root)
    assert guard_root(str(link)) == str(root), "both sides of the rule come through one resolver"
    handed = guard_root(str(link))
    assert write_file_guarded(handed, os.path.join(handed, "x.md"), None, "x").ok
    assert (root / "x.md").read_text(encoding="utf-8") == "x", "spelled under the root it is handed"
    # The write is handed the resolved root and nothing else, so a candidate spelled
    # through the link is a spelling of the root this call was not handed: the escape.
    raw = write_file_guarded(handed, str(link / "y.md"), None, "y")
    assert raw == TargetVerdict(outside_root=True), "spelled under the raw link"
    assert not (root / "y.md").exists(), "and nothing is written"


def test_verified_target_read_a_symlink_through_a_regular_file(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    # `link -> somefile/child`, where `somefile` is a regular file: following the link
    # is ENOTDIR, not absence. The reference SDK's `statSync(..., {throwIfNoEntry:
    # false})` hands ENOTDIR back as `undefined` (unlike `lstatSync`, which throws it),
    # so the entry-kind pass falls through; its `resolvedPath` then refuses the path as
    # unresolvable and the whole read is `refused/unverifiable` with nothing raised.
    # Verified against the frozen reference by driving `verifiedTargetRead` from
    # packages/sdk/dist over this exact tree, and end to end (`leji ci --provider
    # gitlab` with a `.gitlab-ci.yml` shaped this way exits 2 in both SDKs with the
    # same byte). Mutation that reddens: propagate NotADirectoryError from the
    # symlink-follow stat: this port then raises where the reference refuses.
    root = _repo(tmp_path_factory)
    (root / "somefile").write_text("x\n", encoding="utf-8")
    (root / "link").symlink_to(root / "somefile" / "child")

    read = verified_target_read(str(root), str(root / "link"), None)

    assert read.status == "refused", "an ENOTDIR follow is a refusal, never a raise"
    assert read.reason == "unverifiable"
    assert read.real is None, "the path could not be resolved at all"


# --- the containment walk -------------------------------------------------------
#
# Every root-carrying entry resolves its path by walking it from the root, reading
# each link's target text before following it, so a verdict depends only on what is
# inside the root. These tests share one prefix so a platform's run can select them by
# name; a test that does not apply on the host is skipped through the runner.

_WINDOWS = sys.platform == "win32"
_AS_ROOT = hasattr(os, "getuid") and os.getuid() == 0
_WINDOWS_ONLY = pytest.mark.skipif(not _WINDOWS, reason="Windows only")
# Why a directory closed by a deny entry was not: an account that may bypass the entry,
# as an administrator may, still lists it.
_DENY_IGNORED = "this account lists a directory its deny entry closes"


def _lists_anyway(directory: Path) -> bool:
    """Whether this run can still list ``directory``."""
    try:
        os.listdir(directory)
    except OSError:
        return False
    return True


_OUTSIDE = TargetVerdict(outside_root=True)
_UNRESOLVABLE = TargetVerdict(unresolvable=True)
_EXISTS = TargetVerdict(exists=True)
_READ_OUTSIDE = ("refused", "outside-root", None)
_READ_UNVERIFIABLE = ("refused", "unverifiable", None)
#: The write and read verdicts of a relative link that climbs out of the root and back.
#: On POSIX the climb leaves the root: the escape. Windows resolves a relative target's
#: ``..`` by text, never by disk, so the link never leaves the root, and the walk refuses
#: the ``..`` after a name in its text as unsettled.
_OUT_AND_BACK = _UNRESOLVABLE if _WINDOWS else _OUTSIDE
_READ_OUT_AND_BACK = _READ_UNVERIFIABLE if _WINDOWS else _READ_OUTSIDE


def _locate(root: str, abs_path: str) -> str | None:
    """The exported location form, looked up by name so a build without it fails the
    tests that call it rather than every test here."""
    found: Callable[[str, str], str | None] = fsx_module.resolved_under_root  # type: ignore[attr-defined]
    return found(root, abs_path)


def _read(root: str, target: str) -> tuple[str, str | None, str | None]:
    r = verified_target_read(root, target, None)
    return (r.status, r.reason, r.real)


def _is_under(p: str, directory: str) -> bool:
    return p == directory or p.startswith(
        directory if directory.endswith(os.sep) else directory + os.sep
    )


def _split(p: str) -> list[str]:
    return [n for n in (p.replace("\\", "/") if _WINDOWS else p).split("/") if n]


@dataclass
class _Call:
    """One call the recorder saw: which entry point, the path it named, whether the
    root's own resolution or the metadata exception was on its stack, and every location
    a kernel following the links in that path by hand from the root would reach."""

    op: int
    fn: str
    path: str
    root: bool
    meta: bool
    follows: bool
    sim: list[str] = field(default_factory=list)
    fd: bool = False  # a lookup relative to an open directory's descriptor


#: The entry points the module calls, and whether each follows a final link.
_FOLLOWS = {
    "lstat": False,
    "readlink": False,
    "stat": True,
    "listdir": True,
    "open": True,
    "scandir": True,
}


class _Recorder:
    """Replaces the ``os`` entry points ``fsx`` calls, records every call with the frame
    names it was made from, and runs operations one by one, attributing each call to the
    operation that made it. ``os.scandir`` hands back entries that record their own
    ``DirEntry`` calls, which go below the ``os`` functions. Its kernel simulator
    follows each recorded path's links by hand from the root with the original
    functions, so what it reaches is what a following call would reach; it judges
    nothing. ``os.walk`` fails the test outright. A ``dir_fd`` lookup reads as the opened
    directory plus the name; ``fold`` and ``no_fd`` make such lookups ignore case or answer
    ENOENT. A hook ``(event, dir, n, after, act)`` acts at the nth ``open``, ``question``
    or ``listing`` at ``dir``; hooks fire in order, each once."""

    def __init__(
        self,
        monkeypatch: pytest.MonkeyPatch,
        root: Path | str,
        fail: list[tuple[str, str, int]] | None = None,
        fold: bool = False,
        no_fd: bool = False,
    ) -> None:
        self.R = str(root)
        self.calls: list[_Call] = []
        self.normalized: list[tuple[int, str]] = []
        self.op = -1
        self.fail = fail or []
        self.fold, self.no_fd = fold, no_fd
        self.opened: dict[int, str] = {}
        self.hooks: list[tuple[str, str, int, bool, Callable[[], object]]] = []
        self.fired: list[int] = []
        self._events: dict[tuple[str, str], int] = {}
        self._lstat = os.lstat
        self._readlink = os.readlink
        self._listdir = os.listdir
        for name, follows in _FOLLOWS.items():
            monkeypatch.setattr(os, name, self._wrap(name, getattr(os, name), follows))
        real_close = os.close

        def close(fd: int) -> None:
            given = self.opened.pop(fd, None)
            if given is not None:
                self.record("close", given, False)
            real_close(fd)

        monkeypatch.setattr(os, "close", close)
        real_realpath = os.path.realpath

        def realpath(path: Any, *args: Any, **kwargs: Any) -> str:
            self.record("realpath", path, True)
            return real_realpath(path, *args, **kwargs)

        monkeypatch.setattr(os.path, "realpath", realpath)
        if _WINDOWS:
            real_abspath = os.path.abspath

            def abspath(path: Any) -> str:
                if self.op >= 0 and isinstance(path, str):
                    self.normalized.append((self.op, path))
                return real_abspath(path)

            monkeypatch.setattr(os.path, "abspath", abspath)

        real_walk = os.walk

        def no_walk(*args: Any, **kwargs: Any) -> Any:
            if self.op >= 0:
                pytest.fail(f"os.walk was called: {args}")
            return real_walk(*args, **kwargs)

        monkeypatch.setattr(os, "walk", no_walk)

    def _wrap(self, name: str, original: Callable[..., Any], follows: bool) -> Callable[..., Any]:
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            path = args[0] if args else kwargs.get("path", ".")
            fd = kwargs.get("dir_fd")
            asked = self.opened.get(fd) if fd is not None else None
            if asked is not None:
                path = os.path.join(asked, path)
            self.record(name, path, follows, fd is not None)
            if self.op >= 0 and isinstance(path, (str, os.PathLike)):
                for fn, at, code in self.fail:
                    if fn == name and os.fspath(path) == at:
                        raise OSError(code, os.strerror(code), at)
            event = self._event(name, path, asked)
            self._hook(event, False)
            if fd is not None and self.no_fd:
                raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), path)
            if self.fold and args and isinstance(args[0], str):
                args = (self._folded(args[0], fd), *args[1:])
            try:
                result = original(*args, **kwargs)
            finally:
                self._hook(event, True)
            if name == "open" and isinstance(path, str):
                self.opened[result] = path.removesuffix(os.sep + ".")
            if name == "scandir":
                return _Scan(self, result)
            return result

        return wrapper

    def _event(self, name: str, path: Any, asked: str | None) -> tuple[str, str] | None:
        if self.op < 0 or not isinstance(path, str):
            return None
        if name == "open" and path.endswith(os.sep + "."):
            return ("open", path[:-2])
        if name == "listdir":
            return ("listing", path)
        return ("question", asked) if name == "lstat" and asked is not None else None

    def _hook(self, event: tuple[str, str] | None, after: bool) -> None:
        if event is None or len(self.fired) == len(self.hooks):
            return
        count = self._events[event] = self._events.get(event, 0) + (not after)
        if self.hooks[len(self.fired)][:4] == (*event, count, after):
            self.fired.append(len(self.fired))
            self.hooks[len(self.fired) - 1][4]()

    def _folded(self, p: str, fd: int | None) -> str:
        def fold(at: str | int, name: str) -> str:
            try:
                held = self._listdir(at)
            except OSError:
                held = []
            hit = [h for h in held if h.lower() == name.lower()]
            return name if name in held or name in (".", "..") or not hit else hit[0]

        if fd is not None or not _is_under(p, self.R):
            return fold(fd, p) if fd is not None else p
        at = self.R
        for name in _split(p[len(self.R) :]):
            at = os.path.join(at, fold(at, name))
        return at

    def record(self, fn: str, path: Any, follows: bool, fd: bool = False) -> None:
        if self.op < 0 or not isinstance(path, (str, os.PathLike)):
            return
        p = os.fspath(path)
        if not isinstance(p, str):
            return
        names = []
        frame = sys._getframe(1)
        while frame is not None:
            names.append(frame.f_code.co_name)
            frame = frame.f_back  # type: ignore[assignment]
        self.calls.append(
            _Call(
                op=self.op,
                fn=fn,
                path=p,
                root="_resolve_root" in names,
                meta="_metadata_file_verdict" in names,
                follows=follows,
                sim=self.simulate(p, follows),
                fd=fd,
            )
        )

    def simulate(self, p: str, follow_final: bool) -> list[str]:
        R = self.R
        if not _is_under(p, R):
            return [p]
        out: list[str] = []
        rest = _split(p[len(R) :])
        loc = R
        hops = 0
        while rest:
            name = rest.pop(0)
            if name == ".":
                continue
            if name == "..":
                loc = os.path.dirname(loc)
                out.append(loc)
                if not _is_under(loc, R):
                    return out
                continue
            nxt = os.path.join(loc, name)
            out.append(nxt)
            try:
                st: os.stat_result | None = self._lstat(nxt)
            except (OSError, ValueError):
                st = None
            linked = st is not None and (
                stat.S_ISLNK(st.st_mode) or getattr(st, "st_reparse_tag", 0) == 0xA0000003
            )
            if linked and (rest or follow_final) and hops < 64:
                hops += 1
                try:
                    t = self._readlink(nxt)
                except OSError:
                    return out
                t = t.removeprefix("\\\\?\\")
                if os.path.isabs(t):
                    if not _is_under(t, R):
                        out.append(t)
                        return out
                    rest[0:0] = _split(t[len(R) :])
                    loc = R
                else:
                    rest[0:0] = _split(t)
                continue
            loc = nxt
        return out

    def run(
        self, ops: list[Callable[[], object]], quiet: frozenset[int] = frozenset()
    ) -> list[object]:
        results: list[object] = []
        for i, op in enumerate(ops):
            self.op = -1 if i in quiet else i
            try:
                results.append(op())
            except Exception as e:  # noqa: BLE001 - a raise is an answer here, never a refusal
                results.append(("threw", repr(e)))
        self.op = -1
        return results


class _Scan:
    """A recording ``os.scandir`` iterator."""

    def __init__(self, rec: _Recorder, it: Any) -> None:
        self._rec = rec
        self._it = it

    def __iter__(self) -> _Scan:
        return self

    def __next__(self) -> _Entry:
        return _Entry(self._rec, next(self._it))

    def __enter__(self) -> _Scan:  # noqa: PYI034 - the wrapper is never subclassed
        return self

    def __exit__(self, *exc: object) -> None:
        self._it.close()

    def close(self) -> None:
        self._it.close()


class _Entry:
    """A recording ``DirEntry``: each typing call is recorded with whether it follows."""

    def __init__(self, rec: _Recorder, entry: os.DirEntry[str]) -> None:
        self._rec = rec
        self._e = entry
        self.name = entry.name
        self.path = entry.path

    def is_dir(self, *, follow_symlinks: bool = True) -> bool:
        self._rec.record("DirEntry.is_dir", self.path, follow_symlinks)
        return self._e.is_dir(follow_symlinks=follow_symlinks)

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        self._rec.record("DirEntry.is_file", self.path, follow_symlinks)
        return self._e.is_file(follow_symlinks=follow_symlinks)

    def is_symlink(self) -> bool:
        self._rec.record("DirEntry.is_symlink", self.path, False)
        return self._e.is_symlink()

    def stat(self, *, follow_symlinks: bool = True) -> os.stat_result:
        self._rec.record("DirEntry.stat", self.path, follow_symlinks)
        return self._e.stat(follow_symlinks=follow_symlinks)


def _assert_contained(calls: list[_Call], R: Path | str, away: Path | None, what: str) -> None:
    """The proof's predicates over every recorded call. Every call made outside the
    root's own resolution names the root or a path under it, and every location a kernel
    would reach from it is under the root; every listing is the root or under it; no
    native resolution names a path outside the root's own resolution; nothing named or
    reached lies in the outside directory."""
    root = str(R)
    for c in calls:
        if away is not None:
            assert not _is_under(c.path, str(away)), f"{what}: {c.fn} names outside: {c.path}"
            for s in c.sim:
                assert not _is_under(s, str(away)), f"{what}: {c.fn}({c.path}) reaches {s}"
        if c.root:
            continue
        assert _is_under(c.path, root), f"{what}: {c.fn} names a path outside the root: {c.path}"
        for s in c.sim:
            assert _is_under(s, root), f"{what}: {c.fn}({c.path}) would reach {s}"
        assert c.fn != "realpath", f"{what}: a native resolution below the root: {c.path}"


def _assert_no_later_call(calls: list[_Call], what: str) -> None:
    """The calls a refusal may make before it decides: the walk's non-following probes
    and the root's own resolution. Anything else after an unsettled walk is a later
    call."""
    for c in calls:
        if c.root:
            continue
        assert c.fn in ("lstat", "readlink", "listdir", "scandir"), (
            f"{what}: {c.fn}({c.path}) after the walk"
        )


def _beside_repo(factory: pytest.TempPathFactory) -> tuple[Path, Path, Path]:
    """A repository ``repo`` beside a directory ``elsewhere`` under one resolved parent,
    so a relative link can climb out of the repository and name it again.
    ``docs/probe.md`` and ``docs/abs.md`` lead out and back to ``docs/real.md``,
    relatively and absolutely; ``docs/probedir`` and ``docs/absdir`` lead out and back
    to the directory ``docs/sub``."""
    parent = _repo(factory)
    root = parent / "repo"
    away = parent / "elsewhere"
    (root / "docs" / "sub").mkdir(parents=True)
    away.mkdir()
    (root / "docs" / "real.md").write_text("real\n", encoding="utf-8")
    (root / "docs" / "sub" / "existing.md").write_text("existing\n", encoding="utf-8")
    (away / "x.md").write_text("outside\n", encoding="utf-8")

    def back(*rel: str) -> str:
        return os.sep.join(["..", "..", "elsewhere", "..", "repo", "docs", *rel])

    def abs_back(*rel: str) -> str:
        return os.sep.join([str(away), "..", "repo", "docs", *rel])

    os.symlink(back("real.md"), root / "docs" / "probe.md")
    _link_as_written(abs_back("real.md"), root / "docs" / "abs.md")
    os.symlink(back("sub"), root / "docs" / "probedir", target_is_directory=True)
    _link_as_written(abs_back("sub"), root / "docs" / "absdir", directory=True)
    return parent, root, away


def _link_as_written(text: str, at: Path, directory: bool = False) -> None:
    """A symbolic link ``at`` that stores ``text`` as written. On POSIX the plain call
    does, and on Windows it does for a relative text: the stored target is read back and
    must be the text exactly. On Windows the plain call folds an absolute target's ``..``,
    and stores a final device name as the device, so an absolute text is handed over in
    its extended-length form, which the system stores as given. The stored target is then
    the text, a leading extended-length or NT prefix aside on both, its ``..`` included."""
    if not _WINDOWS or not os.path.isabs(text):
        os.symlink(text, at, target_is_directory=directory)
        got = os.readlink(at)
        assert got == text, f"{at}: the stored target is the text as written: {got!r}"
        return

    def bare(p: str) -> str:
        for prefix in ("\\\\?\\", "\\??\\"):
            if p.startswith(prefix):
                return p[len(prefix) :]
        return p

    stored = f"\\\\?\\{text}" if bare(text) == text else text
    os.symlink(stored, at, target_is_directory=directory)
    got = os.readlink(at)
    assert bare(got) == bare(text), f"{at}: the stored target is the text as written: {got!r}"


def _judge_outside_and_back(root: Path, state: str) -> None:
    """The outside-and-back links judged through every entry, in one state of the tree."""
    for rel in ["probe.md", "abs.md"]:
        target = root / "docs" / rel
        what = f"{rel}, {state}"
        assert resolved_within_root(str(root), target) is False, (
            f"{what}: the within-root primitive"
        )
        # The escape is the verdict the rule gives any path outside the root.
        escape = writable_target(str(root), str(root.parent), None)
        verdict = write_file_guarded(str(root), str(target), None, "x")
        assert verdict == (_OUT_AND_BACK if rel == "probe.md" else escape), f"{what}: the write"
        read = _READ_OUT_AND_BACK if rel == "probe.md" else _READ_OUTSIDE
        assert _read(str(root), str(target)) == read, f"{what}: the verified read"
        assert _locate(str(root), str(target)) is None, f"{what}: the location form"
        assert (root / "docs" / "real.md").read_text(encoding="utf-8") == "real\n", what


def test_containment_walk_a_link_that_leaves_the_root_and_comes_back_is_the_escape_whatever_stands_outside(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    _, present, _ = _beside_repo(tmp_path_factory)
    _judge_outside_and_back(present, "the outside directory present")
    _, absent, absent_away = _beside_repo(tmp_path_factory)
    shutil.rmtree(absent_away)
    _judge_outside_and_back(absent, "the outside directory absent")
    _, removed, removed_away = _beside_repo(tmp_path_factory)
    _judge_outside_and_back(removed, "before the outside directory is removed")
    shutil.rmtree(removed_away)
    _judge_outside_and_back(removed, "after it is removed, on the same tree")


def _entry_ops(root: Path, candidate: str, boolean: bool = True) -> list[Callable[[], object]]:
    """The five entries on one candidate: the within-root primitive (a ``Path``), the
    plain write, the exclusive write, the verified read, the location form."""
    r = str(root)
    ops: list[Callable[[], object]] = []
    if boolean:
        ops.append(lambda: resolved_within_root(r, Path(candidate)))
    ops += [
        lambda: write_file_guarded(r, candidate, None, "x"),
        lambda: write_file_guarded(r, candidate, None, "x", exclusive=True),
        lambda: _read(r, candidate),
        lambda: _locate(r, candidate),
    ]
    return ops


def test_containment_walk_nothing_outside_the_root_is_named_or_reached(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, root, away = _beside_repo(tmp_path_factory)
    docs = root / "docs"
    os.symlink(str(away / "none.md"), docs / "dl-abs.md")
    os.symlink(os.sep.join(["..", "..", "elsewhere", "none.md"]), docs / "dl-rel.md")
    os.symlink(os.sep.join(["..", "..", "elsewhere"]), docs / "outdir", target_is_directory=True)
    finals = ["probe.md", "abs.md", "dl-abs.md", "dl-rel.md"]
    shapes = [*finals, os.path.join("outdir", "x.md")]
    ops = [op for rel in shapes for op in _entry_ops(root, str(docs / rel))]
    ops.append(lambda: walk_md(str(root), "docs/outdir"))
    ops.append(lambda: walk_md(str(root), "docs/probedir"))
    rec = _Recorder(monkeypatch, root)
    results = rec.run(ops)
    for i, rel in enumerate(shapes):
        within, write, exclusive, read, location = results[i * 5 : i * 5 + 5]
        out_and_back = rel == "probe.md"
        assert within is False, f"{rel}: the within-root primitive"
        assert write == (_OUT_AND_BACK if out_and_back else _OUTSIDE), f"{rel}: the plain write"
        assert exclusive == (_EXISTS if rel in finals else _OUTSIDE), f"{rel}: the exclusive write"
        assert read == (_READ_OUT_AND_BACK if out_and_back else _READ_OUTSIDE), (
            f"{rel}: the verified read"
        )
        assert location is None, f"{rel}: the location form"
    assert results[-2:] == [[], []], "the declared-path walk lists nothing through either link"
    _assert_contained(rec.calls, root, away, "the five shapes")
    assert _listing(away) == ["x.md"], "nothing was created outside"


def _open_write(root: str, target: str) -> TargetVerdict:
    opened = open_write_guarded(root, target, None)
    if opened.fd is not None:
        os.close(opened.fd)
    return opened.verdict


#: Every guarded write, handed a candidate under a link that leaves the root and comes
#: back, reduced to its verdict.
_WRITES_UNDER: list[tuple[str, Callable[[str, str], TargetVerdict]]] = [
    (
        "the plain write",
        lambda r, link: write_file_guarded(r, os.path.join(link, "new.md"), None, "x"),
    ),
    (
        "mkdirp_guarded",
        lambda r, link: mkdirp_guarded(r, os.path.join(link, "newdir"), None).verdict,
    ),
    ("rm_guarded", lambda r, link: rm_guarded(r, os.path.join(link, "existing.md"), None)),
    (
        "rename_guarded, as the source",
        lambda r, link: rename_guarded(
            r, os.path.join(link, "existing.md"), os.path.join(r, "docs", "moved.md"), None
        ),
    ),
    (
        "rename_guarded, as the destination",
        lambda r, link: rename_guarded(
            r, os.path.join(r, "docs", "real.md"), os.path.join(link, "moved.md"), None
        ),
    ),
    (
        "chmod_guarded",
        lambda r, link: chmod_guarded(r, os.path.join(link, "existing.md"), None, 0o600),
    ),
    ("open_write_guarded", lambda r, link: _open_write(r, os.path.join(link, "new.md"))),
    (
        "write_file_atomic_guarded",
        lambda r, link: write_file_atomic_guarded(r, os.path.join(link, "new.md"), None, "x"),
    ),
    (
        "the exclusive write, the link a parent",
        lambda r, link: write_file_guarded(
            r, os.path.join(link, "new.md"), None, "x", exclusive=True
        ),
    ),
]


def test_containment_walk_every_guarded_write_through_the_outside_and_back_link_is_refused_and_changes_nothing(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    for name in ["probedir", "absdir"]:
        refusal = _OUT_AND_BACK if name == "probedir" else _OUTSIDE
        said = "unresolvable" if refusal.unresolvable else "outside the root"
        for what, write in _WRITES_UNDER:
            _, root, away = _beside_repo(tmp_path_factory)
            existing = root / "docs" / "sub" / "existing.md"
            before = (_listing(root), _listing(away), existing.stat().st_mode)
            verdict = write(str(root), str(root / "docs" / name))
            assert not verdict.ok, f"{name}, {what}: refused"
            refused_as = verdict.unresolvable if refusal.unresolvable else verdict.outside_root
            assert refused_as, f"{name}, {what}: as {said}"
            after = (_listing(root), _listing(away), existing.stat().st_mode)
            assert after == before, f"{name}, {what}: nothing changed, the mode included"
        # Something standing where the link leads back: still the escape, never `exists`.
        _, root, away = _beside_repo(tmp_path_factory)
        (root / "docs" / "sub" / "new.md").write_text("standing\n", encoding="utf-8")
        before_both = (_listing(root), _listing(away))
        verdict = write_file_guarded(
            str(root), str(root / "docs" / name / "new.md"), None, "x", exclusive=True
        )
        assert verdict == refusal, f"{name}: the exclusive write, an entry standing where it leads"
        assert (_listing(root), _listing(away)) == before_both, f"{name}: nothing changed"
        assert (root / "docs" / "sub" / "new.md").read_text(encoding="utf-8") == "standing\n"
    # The link as the final component is the standing entry an exclusive create refuses.
    _, root, _ = _beside_repo(tmp_path_factory)
    for name in ["probe.md", "abs.md"]:
        verdict = write_file_guarded(
            str(root), str(root / "docs" / name), None, "x", exclusive=True
        )
        assert verdict == _EXISTS, name
    assert (root / "docs" / "real.md").read_text(encoding="utf-8") == "real\n"


def test_containment_walk_a_chain_inside_the_root_resolves_to_its_location(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "sub").mkdir()
    (root / "file.md").write_text("f\n", encoding="utf-8")
    os.symlink("l2", root / "l1")
    os.symlink(os.sep.join(["sub", "l3"]), root / "l2")
    os.symlink(os.sep.join(["..", "file.md"]), root / "sub" / "l3")
    # The root handed through a symlinked ancestor: `handed` is a link to the root.
    parent = _repo(tmp_path_factory)
    handed = parent / "handed"
    os.symlink(str(root), handed, target_is_directory=True)
    os.symlink(str(handed / "file.md"), root / "abs-handed")
    os.symlink(str(root / "file.md"), root / "abs-real")
    os.symlink("missing.md", root / "dl")
    os.symlink(os.sep.join(["missing", "..", "file.md"]), root / "md")
    folds = (root / "SUB").exists()
    # (what, the root argument, the candidate, the location, the plain write's verdict)
    rows: list[tuple[str, Path, Path, Path, TargetVerdict]] = [
        ("a relative chain", root, root / "l1", root / "file.md", TargetVerdict(ok=True)),
        (
            "an absolute target under R",
            handed,
            handed / "abs-real",
            root / "file.md",
            TargetVerdict(ok=True),
        ),
        # The write is handed the resolved root alone, so a target spelled through the
        # root as the command was given it is a spelling that call does not hold.
        (
            "an absolute target under the handed root",
            handed,
            handed / "abs-handed",
            root / "file.md",
            _OUTSIDE,
        ),
        (
            "a dangling link to a contained name",
            root,
            root / "dl",
            root / "missing.md",
            TargetVerdict(ok=True),
        ),
        (
            "a not-yet-created target",
            root,
            root / "new" / "deep.md",
            root / "new" / "deep.md",
            TargetVerdict(ok=True),
        ),
        (
            "the root itself a link",
            handed,
            handed / "file.md",
            root / "file.md",
            TargetVerdict(ok=True),
        ),
    ]
    if not _WINDOWS:
        rows.append(
            ("a missing/.. target", root, root / "md", root / "file.md", TargetVerdict(ok=True))
        )
    if folds:
        rows.append(
            (
                "another case below the root",
                root,
                root / "SUB" / "x.md",
                root / "sub" / "x.md",
                TargetVerdict(ok=True),
            )
        )
    for what, root_arg, candidate, location, write in rows:
        assert _locate(str(root_arg), str(candidate)) == str(location), f"{what}: the location form"
        assert resolved_within_root(str(root_arg), candidate) is True, (
            f"{what}: the within-root primitive"
        )
        # The write family is handed guard_root's result, so its candidate is spelled under it.
        write_root = guard_root(str(root_arg))
        spelled_for_write = os.path.join(write_root, os.path.relpath(candidate, root_arg))
        assert write_file_guarded(write_root, spelled_for_write, None, what) == write, (
            f"{what}: the write"
        )
        if write.ok:
            assert location.read_text(encoding="utf-8") == what, f"{what}: it lands at the location"


def test_containment_walk_entry_and_absolute_targets_are_judged_as_text_against_the_two_held_spellings(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    (root / "x.md").write_text("x\n", encoding="utf-8")
    parent = _repo(tmp_path_factory)
    handed = parent / "handed"
    os.symlink(str(root), handed, target_is_directory=True)
    second = _repo(tmp_path_factory)
    (second / "x.md").write_text("second\n", encoding="utf-8")
    base = root.name
    variant = str(root.parent / base.swapcase() / "x.md")
    climbing = os.sep.join([str(root), "..", base, "x.md"])
    r, h, s = str(root), str(handed), str(second)
    ops: list[Callable[[], object]] = [
        lambda: resolved_within_root(h, Path(h, "x.md")),
        lambda: resolved_within_root(h, Path(r, "x.md")),
        lambda: _locate(h, os.path.join(h, "x.md")),
        lambda: _locate(h, os.path.join(r, "x.md")),
        # 4..: the escapes, each decided with no call but the root's own resolution.
        lambda: resolved_within_root(r, Path(variant)),
        lambda: write_file_guarded(r, variant, None, "x"),
        lambda: resolved_within_root(r, Path(climbing)),
        lambda: write_file_guarded(r, climbing, None, "x"),
        # The handed spelling resolved earlier in this process, then judged from the root.
        lambda: guard_root(h),
        lambda: _locate(h, os.path.join(h, "x.md")),
        lambda: resolved_within_root(r, Path(h, "x.md")),
        lambda: write_file_guarded(r, os.path.join(h, "x.md"), None, "x"),
        lambda: _locate(r, os.path.join(h, "x.md")),
        # A second root resolved earlier, then a target under it judged from the first.
        lambda: _locate(s, os.path.join(s, "x.md")),
        lambda: resolved_within_root(r, Path(s, "x.md")),
        lambda: write_file_guarded(r, os.path.join(s, "x.md"), None, "x"),
    ]
    rec = _Recorder(monkeypatch, root)
    results = rec.run(ops, quiet=frozenset({8, 9, 13}))
    x = os.path.join(r, "x.md")
    assert results[0:4] == [True, True, x, x], "inside under the handed spelling and under R"
    # A climb before entry is the escape on POSIX. Windows reads a candidate by its
    # full-path normalization first, which cancels the climb lexically, so there it is
    # R\x.md, inside, and the write lands there.
    climb = [True, TargetVerdict(ok=True)] if _WINDOWS else [False, _OUTSIDE]
    assert results[4:8] == [False, _OUTSIDE, *climb], "another case, and a climb on POSIX"
    assert results[8] == r
    assert results[9] == x
    assert results[10:13] == [False, _OUTSIDE, None], "a spelling this call was not handed"
    assert results[13] == os.path.join(s, "x.md")
    assert results[14:] == [False, _OUTSIDE], "a root resolved earlier is not held"
    for c in rec.calls:
        # On Windows the climb is inside, so its walk makes the calls any inside walk makes.
        if _WINDOWS and c.op in (6, 7):
            continue
        if c.op >= 4:
            assert c.root or (c.fn == "lstat" and c.path == r), (
                f"an escape made a call: {c.fn}({c.path})"
            )
        if c.op in (5, 7, 11, 15):
            pytest.fail(f"the write family made a call deciding an escape: {c.fn}({c.path})")
    want = "x" if _WINDOWS else "x\n"
    assert (root / "x.md").read_text(encoding="utf-8") == want
    assert (second / "x.md").read_text(encoding="utf-8") == "second\n"


#: The child for the limits: each path's location form, containment and plain write,
#: one JSON line each, so a resolution that never returns turns into a red test at
#: the deadline rather than a hung run.
_LIMITS_CHILD = """
import json
import sys
from pathlib import Path

from leji.fsx import resolved_under_root, resolved_within_root, write_file_guarded

root = sys.argv[1]
for p in sys.argv[2:]:
    verdict = write_file_guarded(root, p, None, "x")
    print(json.dumps([
        resolved_under_root(root, p),
        resolved_within_root(root, Path(p)),
        [verdict.ok, verdict.unresolvable],
    ]), flush=True)
"""


def _limits_in_child(factory: pytest.TempPathFactory, root: Path, rels: list[str]) -> list[Any]:
    script = Path(factory.mktemp("leji-child")) / "limits_child.py"
    script.write_text(_LIMITS_CHILD, encoding="utf-8")
    package_dir = str(Path(leji.__file__).parent.parent)
    inherited = os.environ.get("PYTHONPATH", "")
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(p for p in (package_dir, inherited) if p)}
    try:
        r = subprocess.run(
            [sys.executable, str(script), str(root), *(str(root / rel) for rel in rels)],
            capture_output=True,
            check=False,
            text=True,
            timeout=_CHILD_DEADLINE_S,
            env=env,
        )
    except subprocess.TimeoutExpired:
        pytest.fail(f"the child was killed at the {_CHILD_DEADLINE_S}-second deadline")
    assert r.returncode == 0, f"the child failed: {r.stderr}"
    return [json.loads(line) for line in r.stdout.splitlines()]


def test_containment_walk_the_walk_owns_the_link_limits(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    def chain(links: int, end: str, exists: bool) -> Path:
        root = _repo(tmp_path_factory)
        if exists:
            (root / end).write_text("end\n", encoding="utf-8")
        for i in range(1, links + 1):
            os.symlink(end if i == links else f"c{i + 1}", root / f"c{i}")
        return root

    existing = chain(64, "end.md", True)
    dangling = chain(255, "missing.md", False)
    over = chain(256, "missing.md", False)
    [a] = _limits_in_child(tmp_path_factory, existing, ["c1"])
    assert a[:2] == [str(existing / "end.md"), True], "an existing chain of 64"
    [b] = _limits_in_child(tmp_path_factory, dangling, ["c1"])
    assert b[:2] == [str(dangling / "missing.md"), True], "a dangling chain of 255"
    [c] = _limits_in_child(tmp_path_factory, over, ["c1"])
    assert c == [None, False, [False, True]], "a dangling chain of 256"
    loops = _repo(tmp_path_factory)
    (loops / "f.md").write_text("f\n", encoding="utf-8")
    os.symlink("q", loops / "p")
    os.symlink("p", loops / "q")
    os.symlink(os.sep.join(["missing", "..", "a.md"]), loops / "a.md")
    os.symlink(os.sep.join(["missing", "..", "g", "y"]), loops / "g")
    answers = _limits_in_child(
        tmp_path_factory, loops, ["p", "a.md", "g", os.path.join("g", "z.md")]
    )
    assert answers == [[None, False, [False, True]]] * 4, (
        "a loop of existing links and the self-referential dangling shapes are refused"
    )


def test_containment_walk_the_exclusive_create_and_the_verified_read_under_a_link_out_of_the_root(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (away / "x.md").write_text("outside\n", encoding="utf-8")
    os.symlink(str(away), root / "out", target_is_directory=True)
    exclusive = write_file_guarded(str(root), str(root / "out" / "x.md"), None, "x", exclusive=True)
    assert exclusive == _OUTSIDE, "something stands at the outside location: the escape, not exists"
    assert _read(str(root), str(root / "out")) == _READ_OUTSIDE, "a link to an outside directory"
    assert (away / "x.md").read_text(encoding="utf-8") == "outside\n"


def test_containment_walk_the_directory_walks_classify_before_following(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (away / "a.md").write_text("a\n", encoding="utf-8")
    docs = root / "docs"
    (docs / "tree").mkdir(parents=True)
    (docs / "inner" / "sub").mkdir(parents=True)
    (docs / "tree" / "own.md").write_text("own\n", encoding="utf-8")
    (docs / "inner" / "b.md").write_text("b\n", encoding="utf-8")
    (docs / "inner" / "sub" / "c.md").write_text("c\n", encoding="utf-8")
    os.symlink(str(away), docs / "outdir", target_is_directory=True)
    os.symlink(str(away), docs / "tree" / "linkout", target_is_directory=True)
    os.symlink(os.sep.join(["..", "inner"]), docs / "tree" / "linkin", target_is_directory=True)
    os.symlink("inner", docs / "alias", target_is_directory=True)
    rec = _Recorder(monkeypatch, root)
    results = rec.run(
        [
            lambda: walk_md(str(root), "docs/outdir"),
            lambda: walk_md(str(root), "docs/tree"),
            lambda: walk_md(str(root), "docs/alias"),
        ]
    )
    assert results[0] == [], "a declared path linked to an outside directory"
    assert results[1] == ["docs/tree/own.md"], "link children are neither listed nor descended"
    assert results[2] == ["docs/alias/b.md", "docs/alias/sub/c.md"], "a contained link, as declared"
    _assert_contained(rec.calls, root, away, "the directory walks")
    for c in rec.calls:
        if c.fn.startswith("DirEntry.") and c.follows:
            assert not stat.S_ISLNK(os.lstat(c.path).st_mode), f"{c.fn} follows a link: {c.path}"


def test_containment_walk_an_unsettled_walk_withholds_every_later_call(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / "real.md").write_text("real\n", encoding="utf-8")
    (root / "regular").write_text("regular\n", encoding="utf-8")
    (root / "victim.md").write_text("victim\n", encoding="utf-8")
    os.symlink("real.md", root / "flaky")
    os.symlink("loop", root / "loop")
    os.symlink(os.sep.join(["regular", "..", "victim.md"]), root / "probe")
    os.symlink(os.sep.join(["regular", "."]), root / "probe2")
    closed = root / "closed"
    closed.mkdir()
    (closed / "x.md").write_text("x\n", encoding="utf-8")
    r = str(root)
    # (what, the candidate, a final link the exclusive create stops at, a text candidate)
    shapes: list[tuple[str, str, bool, bool]] = [
        ("an unreadable link", str(root / "flaky"), True, False),
        ("under an unreadable link", str(root / "flaky" / "new.md"), False, False),
        ("a loop", str(root / "loop"), True, False),
        ("under a loop", str(root / "loop" / "new.md"), False, False),
        ("a name under a regular file", os.sep.join([r, "real.md", "child.md"]), False, False),
        ("a link stepping back out of a file", str(root / "probe"), True, False),
        ("under it", str(root / "probe" / "new.md"), False, False),
        ("a link to a file and a dot", str(root / "probe2"), True, False),
        ("under it", str(root / "probe2" / "new.md"), False, False),
    ]
    if not _WINDOWS:
        # Raw text candidates, absolute and relative to the working directory: Windows
        # normalizes both before any call, so there they are ordinary paths. This SDK's
        # boolean entries take a `Path`, which keeps a `..` and drops a `.`, so the text
        # reaches the entries that take text.
        for text in ["regular/../victim.md", "regular/."]:
            shapes += [
                (f"the raw {text}", f"{r}/{text}", False, True),
                (f"the relative {text}", text, False, True),
            ]
    closed_skip = _AS_ROOT or _WINDOWS
    if not closed_skip:
        shapes.append(
            ("under a directory the run cannot search", str(closed / "x.md"), False, False)
        )
    ops: list[Callable[[], object]] = []
    spans: list[tuple[int, int]] = []
    for _, candidate, _, text in shapes:
        start = len(ops)
        ops += _entry_ops(root, candidate, boolean=not text)
        spans.append((start, len(ops)))
    monkeypatch.chdir(root)
    if not closed_skip:
        closed.chmod(0o000)
    rec = _Recorder(monkeypatch, root, fail=[("readlink", str(root / "flaky"), errno.EIO)])
    try:
        results = rec.run(ops)
    finally:
        if not closed_skip:
            closed.chmod(0o700)
    for (what, _, final_link, text), (start, end) in zip(shapes, spans):
        got = results[start:end]
        if not text:
            assert got.pop(0) is False, f"{what}: the within-root primitive"
        write, exclusive, read, location = got
        assert write == _UNRESOLVABLE, f"{what}: the plain write"
        assert exclusive == (_EXISTS if final_link else _UNRESOLVABLE), (
            f"{what}: the exclusive write"
        )
        assert read == _READ_UNVERIFIABLE, f"{what}: the verified read, never a raise"
        assert location is None, f"{what}: the location form"
        _assert_no_later_call([c for c in rec.calls if start <= c.op < end], what)
    for c in rec.calls:
        assert not c.path.endswith("victim.md"), f"a call named victim.md: {c.fn}"
    assert (root / "victim.md").read_text(encoding="utf-8") == "victim\n", "victim.md is unchanged"
    assert (root / "regular").read_text(encoding="utf-8") == "regular\n", "regular is unchanged"

    # This SDK's `Path` inputs: pathlib keeps a `..` and drops a `.` before any entry
    # sees them. On Windows the `..` is normalized away first, as Win32 reads it.
    back = Path(r, "regular", "..", "victim.md")
    assert Path(r, "regular", ".") == Path(r, "regular"), "pathlib drops the dot"
    assert resolved_within_root(r, Path(r, "regular", ".")) is True, "a regular file inside"
    assert resolved_within_root(r, back) is _WINDOWS, "a `..` right after a regular file"
    assert fsx_module.is_contained(r, back) is True, "a lenient shape: the kernel stops at the file"

    # The lenient form, this SDK's read-side reader: True only where the walk entered
    # the root and stopped on a shape at which the kernel's own next call stops at or
    # before the same place, so the caller's existence test reaches nothing outside.
    for i in range(1, 257):
        os.symlink("missing.md" if i == 256 else f"h{i + 1}", root / f"h{i}")
    (root / "eio").write_text("e\n", encoding="utf-8")
    (root / "long").write_text("l\n", encoding="utf-8")
    nolist = root / "nolist"
    nolist.mkdir()
    (nolist / "x.md").write_text("x\n", encoding="utf-8")
    lenient: list[tuple[str, Path, bool]] = [
        ("a loop", root / "loop", True),
        ("the hop budget", root / "h1", True),
        ("a name under a regular file", root / "real.md" / "child.md", True),
        ("a 300-byte component", root / ("a" * 300), True),
        ("a link stepping back out of a file", root / "probe", not _WINDOWS),
        ("a link to a file and a dot", root / "probe2", True),
        ("an unreadable link", root / "flaky", False),
        ("an injected input or output error", root / "eio", False),
        ("a path too long as a whole", root / "long", False),
    ]
    if not closed_skip:
        lenient += [
            ("under a directory the run cannot search", closed / "x.md", False),
            ("under a directory the run can traverse but not list", nolist / "x.md", True),
        ]
    lenient_ops: list[Callable[[], object]] = []
    for _, candidate_path, _ in lenient:
        lenient_ops += [
            lambda c=candidate_path: fsx_module.is_contained(r, c),
            lambda c=candidate_path: os.path.isfile(c),
        ]
    if not closed_skip:
        lenient_ops += [
            lambda: resolved_within_root(r, nolist / "x.md"),
            lambda: write_file_guarded(r, str(nolist / "x.md"), None, "x"),
            lambda: _locate(r, str(nolist / "x.md")),
        ]
    first_calls = list(rec.calls)
    rec.calls.clear()
    rec.fail = [
        ("readlink", str(root / "flaky"), errno.EIO),
        ("lstat", str(root / "eio"), errno.EIO),
        ("lstat", str(root / "long"), errno.ENAMETOOLONG),
    ]
    if not closed_skip:
        closed.chmod(0o000)
        nolist.chmod(0o300)
    try:
        answers = rec.run(lenient_ops)
    finally:
        if not closed_skip:
            closed.chmod(0o700)
            nolist.chmod(0o700)
    for i, (what, _, expected) in enumerate(lenient):
        assert answers[i * 2] is expected, f"{what}: the lenient form"
    if not closed_skip:
        assert answers[len(lenient) * 2 :] == [True, _UNRESOLVABLE, None], (
            "an unlistable directory: the boolean entries pass, the location entries refuse"
        )
    _assert_contained(rec.calls, root, away, "the lenient shapes and the caller's own test")
    # The root's own resolution is the only native resolution: a path below the root
    # never reaches one.
    for c in first_calls + rec.calls:
        if c.fn == "realpath":
            assert c.root and c.path == r, f"realpath({c.path}) outside the root's own resolution"


def test_containment_walk_one_candidate_spelling_read_as_the_platform_reads_it(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / "sub" / "deep").mkdir(parents=True)
    (root / "sub" / "target").write_text("t\n", encoding="utf-8")
    os.symlink(os.sep.join(["sub", "deep"]), root / "alias", target_is_directory=True)
    os.symlink(str(away), root / "target", target_is_directory=True)
    rel = os.sep.join(["alias", "..", "target"])
    raw = str(root) + os.sep + rel
    r = str(root)
    monkeypatch.chdir(root)
    rec = _Recorder(monkeypatch, root)
    results = rec.run(
        [
            lambda: resolved_within_root(r, Path(rel)),
            lambda: resolved_within_root(r, Path(raw)),
            lambda: _locate(r, rel),
            lambda: _locate(r, raw),
        ]
    )
    if _WINDOWS:
        assert results == [False, False, None, None], "normalized to the root-level link out"
        for c in rec.calls:
            assert not _is_under(c.path, str(root / "sub")), f"{c.fn} names {c.path}"
        _assert_contained(rec.calls, root, away, "the Windows reading")
        return
    inside = str(root / "sub" / "target")
    assert results == [True, True, inside, inside], "read through the link, as the kernel reads it"
    for op in (0, 1):
        seen = [
            f"{c.fn} {c.path}"
            for c in rec.calls
            if c.op == op and not c.root and not (c.fn == "lstat" and c.path == r)
        ]
        assert seen == [
            f"lstat {root / 'alias'}",
            f"readlink {root / 'alias'}",
            f"lstat {root / 'sub'}",
            f"lstat {root / 'sub' / 'deep'}",
            f"lstat {root / 'sub' / 'target'}",
        ], f"the walk's own calls, in order ({'relative' if op == 0 else 'absolute'})"
    assert not any(_is_under(c.path, str(root / "target")) for c in rec.calls), (
        "nothing names the root-level target"
    )


def test_containment_walk_a_markdown_link_spelled_outside_the_root_names_nothing_outside(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    from leji.links import link_findings

    parent = _repo(tmp_path_factory)
    root = parent / "repo"
    away = parent / "outside"
    (root / "docs").mkdir(parents=True)
    away.mkdir()
    (root / "docs" / "x.md").write_text("x\n", encoding="utf-8")
    (away / "x.md").write_text("outside\n", encoding="utf-8")
    text = "[out](../../outside/x.md)\n\n[back](../../outside/../repo/docs/x.md)\n"
    r = str(root)
    rec = _Recorder(monkeypatch, root)
    [found] = rec.run([lambda: [f.construct for f in link_findings(r, r, "docs/page.md", text)]])
    assert found == ["../../outside/x.md"], "the first is unresolved; the second is under the root"
    _assert_contained(rec.calls, root, away, "the link scan")


def test_containment_walk_case_recovery_lists_only_under_the_root(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    deep = root / "a" / "b" / "c" / "d"
    deep.mkdir(parents=True)
    (deep / "e.md").write_text("e\n", encoding="utf-8")
    target = str(deep / "e.md")
    r = str(root)
    rec = _Recorder(monkeypatch, root)
    results = rec.run(
        [
            lambda: resolved_within_root(r, Path(target)),
            lambda: write_file_guarded(r, target, None, "f\n"),
            lambda: _read(r, target),
            lambda: _locate(r, target),
        ]
    )
    assert results == [True, TargetVerdict(ok=True), ("regular", None, target), target]
    for c in rec.calls:
        if c.fn in ("listdir", "scandir"):
            assert c.root or _is_under(c.path, r), (
                f"a listing outside the root's own resolution: {c.path}"
            )
    _assert_contained(rec.calls, root, None, "five levels deep")


@pytest.mark.skipif(_WINDOWS or _AS_ROOT, reason="POSIX only, and not as root")
def test_containment_walk_an_unsearchable_outside_directory_changes_nothing(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    _, present, away = _beside_repo(tmp_path_factory)
    away.chmod(0o000)
    try:
        _judge_outside_and_back(present, "the outside directory unsearchable")
    finally:
        away.chmod(0o700)


def _junction(target: Path, at: Path) -> None:
    """A Windows junction at ``at`` to the directory ``target``."""
    importlib.import_module("_winapi").CreateJunction(str(target), str(at))


@_WINDOWS_ONLY
def test_containment_walk_windows_volumes_and_prefixes(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "x.md").write_text("x\n", encoding="utf-8")
    drive = str(root)[:2]
    other = "D:" if drive.upper() == "C:" else "C:"
    escapes = [
        f"{other}\\x.md",
        "\\\\server\\share\\x.md",
        f"{drive}x.md",
        "\\\\?\\UNC\\server\\share\\x",
        f"\\\\.\\{drive}\\x",
        "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\x",
    ]
    # The plain call stores the last row's absolute target with its ``..`` folded: the link
    # is the in-root link the folded text names.
    inside = [
        f"{str(root)[2:]}\\x.md",
        f"\\\\?\\{root}\\x.md",
        f"\\??\\{root}\\x.md",
        f"{root}\\gone\\..\\x.md",
    ]
    for i, text in enumerate([*escapes, *inside]):
        at = root / f"l{i}"
        os.symlink(text, at)
        expected = None if i < len(escapes) else str(root / "x.md")
        assert _locate(str(root), str(at)) == expected, f"{text}: the location form"
        assert resolved_within_root(str(root), at) is (expected is not None), text


@_WINDOWS_ONLY
def test_containment_walk_windows_junctions_are_links(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / "docs").mkdir()
    (root / "sub").mkdir()
    (root / "sub" / "a.md").write_text("a\n", encoding="utf-8")
    _junction(root / "docs", away / "back")
    _junction(away, root / "docs" / "probe")
    _junction(away, root / "docs" / "out")
    _junction(root / "sub", root / "j")
    through = root / "docs" / "probe" / "back" / "x.md"
    r = str(root)
    assert resolved_within_root(r, through) is False, "out through a junction and back"
    assert write_file_guarded(r, str(through), None, "x") == _OUTSIDE
    assert walk_md(r, "docs/probe") == [], "the declared-path walk lists nothing through it"
    assert resolved_within_root(r, root / "docs" / "out") is False, "a final junction out"
    assert rm_guarded(r, str(root / "docs" / "out"), None) == _OUTSIDE, "and its clear"
    assert away.exists(), "the outside directory stands"
    assert fsx_module.is_contained(r, through) is False
    assert _locate(r, str(root / "j" / "a.md")) == str(root / "sub" / "a.md"), (
        "a contained junction"
    )
    assert write_file_guarded(r, str(root / "j" / "new.md"), None, "n").ok
    assert (root / "sub" / "new.md").read_text(encoding="utf-8") == "n", "it lands at its target"
    assert walk_md(r, "j") == ["j/a.md", "j/new.md"], "the declared junction yields its files"
    # A root reached through a junction, or below one, resolves to where it leads.
    via = away / "via"
    (root / "sub" / "deep").mkdir()
    _junction(root, via)
    assert guard_root(str(via)) == r, "a root given as a junction"
    assert guard_root(str(via / "sub" / "deep")) == str(root / "sub" / "deep"), (
        "a root below a junction"
    )


@_WINDOWS_ONLY
def test_containment_walk_windows_refuses_a_dotdot_after_a_name_in_a_target_text(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    def tree(m: str) -> Path:
        root = _repo(tmp_path_factory)
        away = _outside(tmp_path_factory)
        docs = root / "docs"
        (docs / "sub" / "deep" / "b").mkdir(parents=True)
        (docs / "sub" / "escape").mkdir(parents=True)
        (docs / "sub" / "escape" / "secret.md").write_text("inside\n", encoding="utf-8")
        (docs / "regular").write_text("r\n", encoding="utf-8")
        (docs / "x.md").write_text("x\n", encoding="utf-8")
        os.symlink(os.path.join("sub", "deep"), docs / "a", target_is_directory=True)
        os.symlink(str(away), docs / "escape", target_is_directory=True)
        if m == "junction":
            _junction(docs / "sub", docs / "m")
        if m == "symlink":
            os.symlink("sub", docs / "m", target_is_directory=True)
        if m == "dir":
            (docs / "m").mkdir()
        return root

    refused = [
        ("junction", "m\\..\\x.md"),
        ("symlink", "m\\..\\x.md"),
        ("dir", "m\\..\\x.md"),
        ("missing", "m\\..\\x.md"),
        ("dir", "regular\\..\\x.md"),
        ("dir", "a\\b\\..\\..\\escape\\secret.md"),
        ("dir", "a\\.\\..\\escape\\secret.md"),
        ("dir", "regular\\child\\..\\..\\escape\\x"),
        ("dir", f"{'t' * 300}\\..\\escape\\x"),
        ("dir", "..\\docs\\a\\..\\x.md"),
    ]
    for m, text in refused:
        root = tree(m)
        link = root / "docs" / "l"
        os.symlink(text, link)
        ops: list[Callable[[], object]] = []
        for candidate in (str(link), str(link / "new.md")):
            ops += _entry_ops(root, candidate)
            ops.append(lambda c=candidate, at=str(root): fsx_module.is_contained(at, Path(c)))
        rec = _Recorder(monkeypatch, root)
        results = rec.run(ops)
        assert results == [
            False,
            _UNRESOLVABLE,
            _EXISTS,
            _READ_UNVERIFIABLE,
            None,
            False,
            False,
            _UNRESOLVABLE,
            _UNRESOLVABLE,
            _READ_UNVERIFIABLE,
            None,
            False,
        ], f"{text} ({m}): refused when the text is read"
        docs = str(root / "docs")
        for c in rec.calls:
            if c.root:
                continue
            below = c.path[len(docs) + 1 :]
            assert not _is_under(c.path, docs) or below in ("", "l") or below.startswith("l\\"), (
                f"{text}: a call after the text was read: {c.fn}({c.path})"
            )
        assert not (root / "docs" / "sub" / "escape" / "new.md").exists()
    for text in ["..\\x.md", ".\\..\\x.md", "..\\.\\x.md"]:
        root = tree("dir")
        up = root / "docs" / "sub" / "up"
        os.symlink(text, up)
        assert _locate(str(root), str(up)) == str(root / "docs" / "x.md"), f"{text}: a leading run"
        assert write_file_guarded(str(root), str(up), None, "w").ok
        assert (root / "docs" / "x.md").read_text(encoding="utf-8") == "w"


def test_containment_walk_a_link_retargeted_between_two_calls_cannot_reach_outside(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    def round_trip(retarget: str, second: str) -> None:
        _, root, away = _beside_repo(tmp_path_factory)
        alias = root / "docs" / "alias"
        os.symlink("sub", alias, target_is_directory=True)
        target = str(alias / "existing.md")
        r = str(root)

        def relink() -> bool:
            os.remove(alias)
            os.symlink(second, alias, target_is_directory=True)
            return True

        rec = _Recorder(monkeypatch, root)
        results = rec.run(
            [
                lambda: resolved_within_root(r, Path(target)),
                lambda: write_file_guarded(r, target, None, "first\n"),
                relink,
                lambda: resolved_within_root(r, Path(target)),
                lambda: write_file_guarded(r, target, None, "second\n"),
                lambda: _read(r, target),
                lambda: _locate(r, target),
            ],
            quiet=frozenset({2}),
        )
        assert results[:2] == [True, TargetVerdict(ok=True)], f"{retarget}: inside, written through"
        refused = (
            [_OUT_AND_BACK, _READ_OUT_AND_BACK]
            if retarget == "out and back"
            else [_OUTSIDE, _READ_OUTSIDE]
        )
        assert results[3:] == [False, *refused, None], f"{retarget}: then refused"
        existing = root / "docs" / "sub" / "existing.md"
        assert existing.read_text(encoding="utf-8") == "first\n"
        _assert_contained(
            [c for c in rec.calls if c.op >= 3], root, away, f"{retarget}: second round"
        )

    round_trip("out and back", os.sep.join(["..", "..", "elsewhere", "..", "repo", "docs", "sub"]))
    round_trip("dangling out", os.sep.join(["..", "..", "elsewhere", "gone"]))


def test_containment_walk_the_walk_owns_the_trailing_separator(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / "file").write_text("x\n", encoding="utf-8")
    os.symlink(str(away / "none.md"), root / "dl")
    r = str(root)
    slashed = _spelled(root, f"file{os.sep}")
    assert fsx_module.resolved_within_root(r, Path(slashed)) is True, "file/: inside"
    assert _locate(r, slashed) == str(root / "file"), "file/: its location"
    assert write_file_guarded(r, slashed, None, "y").ok
    assert (root / "file").read_text(encoding="utf-8") == "y", "file/: the plain write writes it"
    dl = _spelled(root, f"dl{os.sep}")
    assert resolved_within_root(r, Path(dl)) is False, "dl/: the escape"
    assert write_file_guarded(r, dl, None, "y") == _OUTSIDE
    assert _locate(r, _spelled(root, f"new{os.sep}")) == str(root / "new"), "new/: not yet created"
    for spelling in (slashed, dl):
        assert write_file_guarded(r, spelling, None, "z", exclusive=True) == _EXISTS, spelling
    assert _listing(away) == [], "nothing outside"


@_WINDOWS_ONLY
def test_containment_walk_windows_classifies_by_the_directory_listing(
    tmp_path_factory: pytest.TempPathFactory,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    root = _repo(tmp_path_factory)
    (root / "sub").mkdir()
    (root / "longdirectoryname").mkdir()
    (root / "longdirectoryname" / "a.md").write_text("a\n", encoding="utf-8")
    (root / "sub" / "a.md").write_text("a\n", encoding="utf-8")
    _junction(root / "sub", root / "j")
    os.symlink("sub", root / "s", target_is_directory=True)
    r = str(root)
    rec = _Recorder(monkeypatch, root)
    results = rec.run(
        [lambda: _locate(r, str(root / "j" / "a.md")), lambda: _locate(r, str(root / "s" / "a.md"))]
    )
    assert results == [str(root / "sub" / "a.md")] * 2
    assert any(c.fn == "readlink" and c.path == str(root / "j") for c in rec.calls), (
        "the junction is read as a link"
    )
    assert any(c.fn == "scandir" and c.path == r for c in rec.calls), "classified from the listing"
    # An 8.3 spelling of a directory below the root is an alias the listing does not hold.
    # The command line reaches cmd as written: quoted for it by the runtime, it echoes a quote.
    short = subprocess.run(
        f'cmd /d /s /c "for %I in ("{root / "longdirectoryname"}") do @echo %~sI"',
        capture_output=True,
        text=True,
        check=False,
    ).stdout.strip()
    short_name = os.path.basename(short)
    # An answer with no short form (the long name, or nothing) means this volume makes none.
    if "~" not in short_name:
        with capsys.disabled():
            print("\nthe short-name row did not run: this volume makes no short names")
    else:
        assert _locate(r, str(root / short_name / "a.md")) is None, "an 8.3 alias is unsettled"
        assert resolved_within_root(r, root / short_name / "a.md") is False
    # A directory the run can traverse but not list.
    closed = root / "closed"
    closed.mkdir()
    (closed / "x.md").write_text("x\n", encoding="utf-8")
    deny = subprocess.run(
        ["icacls", str(closed), "/deny", "*S-1-1-0:(RD)"], capture_output=True, check=False
    )
    try:
        if deny.returncode != 0:
            pytest.skip(f"icacls refused the deny entry: {deny.stderr!r}")
        if _lists_anyway(closed):
            with capsys.disabled():
                print(f"\nthe unlistable-directory row did not run: {_DENY_IGNORED}")
            return
        assert resolved_within_root(r, closed / "x.md") is False, "an unlistable directory"
        assert fsx_module.is_contained(r, closed / "x.md") is False
        assert write_file_guarded(r, str(closed / "x.md"), None, "y") == _UNRESOLVABLE
    finally:
        subprocess.run(
            ["icacls", str(closed), "/remove:d", "*S-1-1-0"], capture_output=True, check=False
        )


_RESERVED_NAMES = [
    "NUL",
    "nul.txt",
    "Con",
    "AUX .md",
    "prn.",
    "COM1",
    "com9.log",
    "COM\u00b3",
    "LPT\u00b9",
    "CONIN$",
    "conout$",
    "NUL:x",
    "CON\u0131N$",
]


def _reserved_base(name: str) -> bool:
    cut = [i for i, ch in enumerate(name) if ch in ".:"]
    base = (name[: cut[0]] if cut else name).rstrip(" ").upper()
    devices = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"}
    devices |= {f"{p}{d}" for p in ("COM", "LPT") for d in "123456789\u00b9\u00b2\u00b3"}
    return base in devices


@_WINDOWS_ONLY
def test_containment_walk_windows_refuses_a_reserved_device_name_by_text(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    from leji.layer import entry_standing

    root = _repo(tmp_path_factory)
    docs = root / "docs"
    docs.mkdir()
    (docs / "regular").write_text("r\n", encoding="utf-8")
    candidates: list[str] = []
    for i, name in enumerate(_RESERVED_NAMES):
        os.symlink(name, docs / f"dev{i}")
        candidates += [str(docs / f"dev{i}"), str(docs / name), str(docs / "new" / name)]
    os.symlink("regular\\NUL", docs / "devr")
    _link_as_written(str(docs / "NUL"), docs / "deva")
    candidates += [
        str(docs / "regular" / "NUL"),
        str(docs / "regular" / "con.txt"),
        str(docs / "devr"),
        str(docs / "deva"),
        f"{str(root)[0].upper()}:NUL",
        f"{str(root)[0].lower()}:con.txt",
    ]
    r = str(root)
    ops: list[Callable[[], object]] = []
    for candidate in candidates:
        ops += [
            lambda c=candidate: resolved_within_root(r, Path(c)),
            lambda c=candidate: write_file_guarded(r, c, None, "x"),
            lambda c=candidate: _read(r, c),
            lambda c=candidate: _locate(r, c),
            lambda c=candidate: fsx_module.is_contained(r, Path(c)),
        ]
    ops.append(lambda: entry_standing(r, "docs/regular/NUL"))
    ops.append(lambda: entry_standing(r, "docs/regular/con.txt"))
    # The device root on its own is the escape by its prefix, before any normalization:
    # recorded too, so the normalization's own record shows it was never handed one.
    device = len(ops)
    ops += [
        lambda: resolved_within_root(r, Path("\\\\.\\NUL")),
        lambda: write_file_guarded(r, "\\\\.\\NUL", None, "x"),
        lambda: _read(r, "\\\\.\\NUL"),
        lambda: _locate(r, "\\\\.\\NUL"),
        lambda: fsx_module.is_contained(r, Path("\\\\.\\NUL")),
    ]
    rec = _Recorder(monkeypatch, root)
    results = rec.run(ops)
    for i, candidate in enumerate(candidates):
        assert results[i * 5 : i * 5 + 5] == [
            False,
            _UNRESOLVABLE,
            _READ_UNVERIFIABLE,
            None,
            False,
        ], f"{candidate}: refused by text"
    assert results[device - 2 : device] == ["escapes", "escapes"], (
        "a reserved name under a regular file"
    )
    assert results[device:] == [False, _OUTSIDE, _READ_OUTSIDE, None, False], "the device root"
    # A link stored as the device leaves the root for it: the escape.
    stored = docs / "device"
    os.symlink("\\\\.\\NUL", stored)
    assert resolved_within_root(r, stored) is False, "a link stored as a device"
    assert write_file_guarded(r, str(stored), None, "x") == _OUTSIDE, (
        "a link stored as a device: the write"
    )
    assert _read(r, str(stored)) == _READ_OUTSIDE, "a link stored as a device: the read"
    assert _locate(r, str(stored)) is None, "a link stored as a device: the location form"
    # Each device operation normalizes its own root first, the root's own reading; what
    # it must never hand the normalization is the device spelling. The loop below holds
    # these operations' normalizations to the reserved-name rule as well.
    device_normalized = [h for op, h in rec.normalized if op >= device]
    assert not any(h.replace("/", "\\").startswith("\\\\.\\") for h in device_normalized), (
        f"the device root reached the normalization: {device_normalized}"
    )
    for c in rec.calls:
        if c.root:
            continue
        for n in _split(c.path[len(r) :]):
            assert not _reserved_base(n), f"{c.fn} names a reserved device name: {c.path}"
    # Rule one's normalization never sees a reserved name after the drive or UNC root.
    split_root = fsx_module._split_root_win  # type: ignore[attr-defined]
    for _, handed in rec.normalized:
        assert not any(_reserved_base(n) for n in _split(split_root(handed)[2])), (
            f"the normalization was handed {handed}"
        )
    # Names the rule does not reserve are ordinary not-yet-created targets.
    for name in ["COM10", "CONSOLE", "nul_", ".nul", "LPT"]:
        assert resolved_within_root(r, docs / name) is True, name
        assert write_file_guarded(r, str(docs / name), None, name).ok, name
        assert (docs / name).read_text(encoding="utf-8") == name


def test_containment_walk_the_metadata_exception_reads_only_the_walk(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / "sub" / "deep").mkdir(parents=True)
    (root / "sub" / ".leji").mkdir()
    (root / "sub" / ".leji" / ".gitignore").write_text("inner\n", encoding="utf-8")
    (away / ".gitignore").write_text("outside\n", encoding="utf-8")
    os.symlink(os.sep.join(["sub", "deep"]), root / "alias", target_is_directory=True)
    os.symlink(str(away), root / ".leji", target_is_directory=True)
    candidate = os.sep.join([str(root), "alias", "..", ".leji", ".gitignore"])
    r = str(root)
    rec = _Recorder(monkeypatch, root)
    results = rec.run(
        [lambda: write_file_guarded(r, candidate, None, "written\n"), lambda: _read(r, candidate)]
    )
    leji_dir = str(root / ".leji")
    if _WINDOWS:
        assert results == [_OUTSIDE, _READ_OUTSIDE], "normalized to the root .leji, linked out"
    else:
        inner = str(root / "sub" / ".leji" / ".gitignore")
        assert results == [TargetVerdict(ok=True), ("regular", None, inner)], (
            "judged where it leads"
        )
        assert Path(inner).read_text(encoding="utf-8") == "written\n", "the write lands there"
        # The role rule asks which entry the root's .leji is, and follows no link to do it.
        named = {c.fn for c in rec.calls if c.path == leji_dir}
        assert named == {"lstat"}, "only the role rule names the root .leji"
    for c in rec.calls:
        assert c.meta is False, f"a call from the metadata exception: {c.fn}({c.path})"
        assert not _is_under(c.path, leji_dir) or c.path == leji_dir, f"{c.fn}({c.path})"
    _assert_contained(rec.calls, root, away, "the metadata exception")
    assert (away / ".gitignore").read_text(encoding="utf-8") == "outside\n"

    # The helper's own cases, through the plain write and the verified read.
    def helper(
        plant: Callable[[Path], object], rel: str
    ) -> tuple[TargetVerdict, tuple[str, str | None]]:
        fresh = _repo(tmp_path_factory)
        plant(fresh)
        t = str(fresh) + os.sep + rel
        read = verified_target_read(str(fresh), t, None)
        return write_file_guarded(str(fresh), t, None, "w\n"), (read.status, read.reason)

    own = os.sep.join(LEJI_IGNORE_REL.split("/"))
    role = TargetVerdict(role=".gitignore")
    absent_entry = helper(lambda f: (f / ".leji").mkdir(), own)
    assert absent_entry == (TargetVerdict(ok=True, metadata_file=True), ("absent", None))

    def regular_plant(f: Path) -> None:
        (f / ".leji").mkdir()
        (f / ".leji" / ".gitignore").write_text("g\n", encoding="utf-8")

    regular = helper(regular_plant, own)
    assert regular == (TargetVerdict(ok=True, metadata_file=True), ("regular", None))
    assert helper(lambda f: None, own)[0] == role, ".leji absent"

    def linked_dir(f: Path) -> None:
        (f / "realdir").mkdir()
        os.symlink("realdir", f / ".leji", target_is_directory=True)

    assert helper(linked_dir, own)[0] == role, ".leji linked to a contained directory"

    def linked_entry(f: Path) -> None:
        (f / ".leji").mkdir()
        (f / "plain.txt").write_text("p\n", encoding="utf-8")
        os.symlink(os.path.join("..", "plain.txt"), f / ".leji" / ".gitignore")

    assert helper(linked_entry, own) == (role, ("refused", "other-role")), ".gitignore linked in"
    if (root / "SUB").exists():
        variant = helper(lambda f: (f / ".leji").mkdir(), os.sep.join([".LEJI", ".gitignore"]))
        assert variant[0] == role, ".LEJI/.gitignore: refused by the role rule"
    if not _WINDOWS:

        def climbed_plant(f: Path) -> None:
            (f / "x").mkdir()
            (f / ".leji").mkdir()

        climbed = helper(climbed_plant, os.sep.join(["x", "..", ".leji", ".gitignore"]))
        assert climbed[0] == role, "x/../.leji/.gitignore: refused by the role rule"


#: The probe rows the Windows root split was measured on against CPython's
#: ``ntpath.splitroot``; the split is text only, so the table runs on every host.
_SPLIT_ROWS: list[tuple[str, tuple[str, str, str]]] = [
    ("C:NUL", ("C:", "", "NUL")),
    ("c:con.txt", ("c:", "", "con.txt")),
    ("C:docs\\NUL", ("C:", "", "docs\\NUL")),
    ("C:\\NUL", ("C:", "\\", "NUL")),
    ("C:\\repo\\docs\\nul.txt", ("C:", "\\", "repo\\docs\\nul.txt")),
    ("docs\\NUL", ("", "", "docs\\NUL")),
    ("NUL", ("", "", "NUL")),
    ("\\NUL", ("", "\\", "NUL")),
    ("\\\\server\\share\\NUL", ("\\\\server\\share", "\\", "NUL")),
    ("\\\\server\\NUL\\x", ("\\\\server\\NUL", "\\", "x")),
    ("//server/share/aux.md", ("//server/share", "/", "aux.md")),
    ("\\\\?\\C:\\repo\\NUL", ("\\\\?\\C:", "\\", "repo\\NUL")),
    ("\\\\?\\UNC\\server\\share\\NUL", ("\\\\?\\UNC\\server\\share", "\\", "NUL")),
    ("\\\\.\\NUL", ("\\\\.\\NUL", "", "")),
    ("\\??\\C:\\repo\\NUL", ("", "\\", "??\\C:\\repo\\NUL")),
    ("C:", ("C:", "", "")),
    ("C:\\", ("C:", "\\", "")),
    ("\\\\server", ("\\\\server", "", "")),
    ("\\\\server\\share", ("\\\\server\\share", "", "")),
    ("docs\\C:NUL", ("", "", "docs\\C:NUL")),
]


def test_the_windows_root_split_agrees_with_ntpath_splitroot_on_the_probe_rows() -> None:
    split_root = fsx_module._split_root_win  # type: ignore[attr-defined]
    for text, want in _SPLIT_ROWS:
        assert split_root(text) == want, text


# A relative path is read from the working directory the kernel holds, which has no
# link in it, so a leading run of `.` and `..` climbs exactly as its spelling says. A
# `..` after a name is still read past that name, as the walk reads every other one.
def test_a_relative_root_or_candidate_that_climbs_from_the_working_directory_is_read_as_the_kernel_reads_it(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The working directory entered through a symlinked ancestor reads as its resolution.
    outer = _repo(tmp_path_factory)
    (outer / "real" / "inner").mkdir(parents=True)
    os.symlink("real", outer / "alias", target_is_directory=True)
    monkeypatch.chdir(outer / "alias" / "inner")
    assert os.getcwd() == os.path.realpath(os.getcwd()), "the working directory holds no link"
    assert os.getcwd() == str(outer / "real" / "inner")

    # From a sibling directory, a root spelled `../repo` and a candidate joined under it.
    parent = _repo(tmp_path_factory)
    root = parent / "repo"
    (root / "docs").mkdir(parents=True)
    (root / "docs" / "a.md").write_text("a\n", encoding="utf-8")
    (parent / "sibling").mkdir()
    monkeypatch.chdir(parent / "sibling")
    rel = os.path.join("..", "repo")
    assert resolved_within_root(rel, Path(rel, "docs", "a.md")) is True, "../repo/docs/a.md: inside"
    assert _locate(rel, os.path.join(rel, "docs", "a.md")) == str(root / "docs" / "a.md")
    written = write_file_guarded(guard_root(rel), os.path.join(rel, "docs", "b.md"), None, "b\n")
    assert written == TargetVerdict(ok=True), "../repo/docs/b.md: the guarded write is allowed"
    assert (root / "docs" / "b.md").read_text(encoding="utf-8") == "b\n", "and lands under the root"
    read = verified_target_read(guard_root(rel), os.path.join(rel, "docs", "b.md"), None)
    assert read.status == "regular" and read.text() == "b\n", "and the verified read reads it"

    # A root argument `x/../repo`, `x` a link elsewhere: the root is the cleaned spelling
    # the root's own resolution starts from, and nothing under the link's target is
    # looked at. A candidate joined the way a link resolver joins it is cleaned; the raw
    # spelling enters by no held spelling on POSIX, where the kernel would read it
    # through `x`, and is normalized on Windows, where Win32 reads it lexically.
    elsewhere = _outside(tmp_path_factory)
    (elsewhere / "repo" / "docs").mkdir(parents=True)
    (elsewhere / "repo" / "docs" / "a.md").write_text("elsewhere\n", encoding="utf-8")
    (elsewhere / "down").mkdir()
    os.symlink(str(elsewhere / "down"), parent / "x", target_is_directory=True)
    climbing = os.sep.join(["x", "..", "repo"])
    joined = os.path.normpath(os.path.join(climbing, "docs", "a.md"))
    raw = os.sep.join([climbing, "docs", "a.md"])
    monkeypatch.chdir(parent)
    rec = _Recorder(monkeypatch, root)
    results = rec.run(
        [
            lambda: resolved_within_root(climbing, Path(joined)),
            lambda: _locate(climbing, joined),
            lambda: resolved_within_root(climbing, Path(raw)),
        ]
    )
    assert results == [True, str(root / "docs" / "a.md"), _WINDOWS], (
        "x/../repo: inside at the resolved root; raw, not held"
    )
    _assert_contained(rec.calls, root, elsewhere, "x/../repo")

    # A `..` after a name of the candidate is read past that name: after a regular file,
    # the walk cannot settle.
    monkeypatch.chdir(root)
    after_file = os.sep.join(["docs", "a.md", "..", "b.md"])
    assert resolved_within_root(str(root), Path(after_file)) is _WINDOWS, "docs/a.md/../b.md"
    if not _WINDOWS:
        assert write_file_guarded(str(root), after_file, None, "x") == _UNRESOLVABLE, "unsettled"
        assert (root / "docs" / "b.md").read_text(encoding="utf-8") == "b\n", "b.md is unchanged"


# A root spelled with a `..` after one of its names, link or not, names the directory its
# cleaned spelling names, as the other SDKs' joins read it: a path a layer authors is
# appended under that cleaned spelling, never under the raw one, which no held spelling
# of the root begins with.
def test_a_root_spelled_with_a_dotdot_after_a_name_is_read_as_its_cleaned_spelling(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    parent = _repo(tmp_path_factory)
    root = parent / "repo"
    (root / "docs" / "inner").mkdir(parents=True)
    (root / "docs" / "a.md").write_text("a\n", encoding="utf-8")
    (root / "docs" / "inner" / "b.md").write_text("b\n", encoding="utf-8")
    (parent / "sub").mkdir()
    monkeypatch.chdir(parent)
    plain = walk_md("repo", "docs")
    assert plain == ["docs/a.md", "docs/inner/b.md"]
    for spelled in (
        os.path.join("sub", "..", "repo"),
        os.path.join(str(parent), "sub", "..", "repo"),
    ):
        assert fsx_module.rooted(spelled, "docs/a.md") == Path(
            os.path.normpath(spelled), "docs", "a.md"
        )
        assert walk_md(spelled, "docs") == plain, f"{spelled}: the declared directory's files"
        candidate = fsx_module.rooted(spelled, "docs/a.md")
        assert resolved_within_root(spelled, candidate) is True, f"{spelled}: inside"
        assert is_contained(spelled, candidate) is True, f"{spelled}: inside, the lenient form"


# --- names Win32 reads as another, and letter case it can tell apart --------------------
#
# The Windows branch of the walk, run on every host: the module is handed the Windows path
# rules and a planted disk. The planted disk answers as Win32 does: a name loses its final
# dots and spaces unless the path is an extended-length one, and a directory ignores letter
# case unless it is marked to tell it apart. The Windows job runs the same rules on real
# directories, in the tests named for Windows below.


@dataclass
class _Planted:
    """One planted entry: a file, a link by its text, or a directory. A directory can tell
    letter case apart, hold entries only a lookup finds, and fail lookups by name."""

    held: dict[str, _Planted] | None = None
    link: str | None = None
    exact: bool = False
    unlisted: dict[str, _Planted] = field(default_factory=dict)
    fails: dict[str, OSError] = field(default_factory=dict)
    numbers: tuple[int, int] | None = None
    tag: int = 0

    def stat(self) -> Any:
        kind = stat.S_IFLNK if self.link is not None else stat.S_IFREG
        dev, ino = self.numbers if self.numbers is not None else (1, id(self))
        return SimpleNamespace(
            st_mode=stat.S_IFDIR if self.held is not None else kind,
            st_dev=dev,
            st_ino=ino,
            st_reparse_tag=self.tag,
            st_file_attributes=0,
        )


def _file(**given: Any) -> _Planted:
    return _Planted(**given)


def _dir(held: dict[str, _Planted] | None = None, **given: Any) -> _Planted:
    return _Planted(held=held or {}, **given)


class _Win32:
    """The planted disk, standing at `C:\\repo`, in place of the `os` the walk calls."""

    sep = "\\"
    fsencode = staticmethod(os.fsencode)

    def __init__(self, tree: _Planted, cwd: str) -> None:
        self.disk = _dir({"repo": tree})
        self.cwd = cwd
        self.calls: list[str] = []
        self.path = SimpleNamespace(
            abspath=self.abspath, isabs=ntpath.isabs, join=ntpath.join, dirname=ntpath.dirname
        )

    def abspath(self, text: str) -> str:
        """The full-path reading, which drops the final dots and spaces of each name."""
        full = ntpath.normpath(ntpath.join(self.cwd, text))
        return "\\".join(n.rstrip(". ") for n in full.split("\\"))

    def at(self, path: str) -> _Planted:
        self.calls.append(path)
        extended = path.startswith("\\\\?\\")
        node = self.disk
        for raw in (path[4:] if extended else path).split("\\")[1:]:
            name = raw if extended else raw.rstrip(". ")
            if name in node.fails:
                raise node.fails[name]
            entries = {**(node.held or {}), **node.unlisted}
            found = entries.get(name)
            if found is None and not node.exact:
                found = next((e for n, e in entries.items() if n.lower() == name.lower()), None)
            if found is None:
                raise FileNotFoundError(path)
            node = found
        return node

    def lstat(self, path: str) -> Any:
        return self.at(path).stat()

    def readlink(self, path: str) -> str:
        link = self.at(path).link
        assert link is not None
        return link

    @contextmanager
    def scandir(self, path: str) -> Iterator[Any]:
        held = self.at(path).held or {}
        yield [SimpleNamespace(name=n, stat=lambda e=e, **_: e.stat()) for n, e in held.items()]


@pytest.fixture
def win32(monkeypatch: pytest.MonkeyPatch) -> Callable[..., tuple[str | None, list[str]]]:
    """The location the walk gives for a path with a tree planted at `C:\\repo`, None when
    it is unsettled, and the paths it named."""

    def walk(tree: _Planted, asked: str, cwd: str = "C:\\repo") -> tuple[str | None, list[str]]:
        disk = _Win32(tree, cwd)
        with monkeypatch.context() as planted:
            planted.setattr(fsx_module, "_WINDOWS", True)
            planted.setattr(fsx_module, "os", disk)
            found = fsx_module._located_within_root("C:\\repo", "C:\\repo", asked)
        assert found.outcome in ("inside", "unsettled"), f"{asked}: {found.outcome}"
        return (found.location if found.outcome == "inside" else None), disk.calls

    return walk


def test_win32_names_planted_an_ending_dot_or_space_is_unsettled_wherever_it_is_met(
    win32: Callable[..., tuple[str | None, list[str]]],
) -> None:
    tree = _dir(
        {
            "docs": _dir({"kept": _file(), "kept.": _file()}),
            "sub": _dir(),
            "cwd.": _dir(),
            "relative": _file(link="sub."),
            "past": _file(link="sub\\new\\x "),
            "rooted": _file(link="C:\\repo\\sub."),
            "outside": _file(link="C:\\repo.\\sub"),
        }
    )
    given = [
        "docs\\kept.",
        "docs\\kept ",
        "docs\\kept. .",
        "docs.\\kept",
        "gone\\x.",
        "gone.\\x",
        "docs\\...",
    ]
    for asked in [
        *given,
        *(f"C:\\repo\\{g}" for g in given),
        "C:/repo/docs/kept.",
        "\\\\?\\C:\\repo\\docs\\kept.",
        # Judged before any normalizing: a `..` after the name would cancel it unread.
        "docs.\\..\\docs\\kept",
        "C:\\repo\\gone \\..\\docs\\kept",
    ]:
        assert win32(tree, asked) == (None, []), f"{asked}: no call names it"
    for asked in ["relative", "past", "rooted", "outside"]:
        assert win32(tree, asked)[0] is None, asked
    # `.` and `..` are read as written, and so is a dot or a space elsewhere in a name.
    for asked, want in [
        ("docs\\.\\kept", "docs\\kept"),
        ("sub\\..\\docs\\kept", "docs\\kept"),
        ("docs\\a. b", "docs\\a. b"),
        (".x", ".x"),
    ]:
        assert win32(tree, asked)[0] == f"C:\\repo\\{want}", asked


def test_win32_names_planted_a_name_met_after_entry_is_judged_too(
    win32: Callable[..., tuple[str | None, list[str]]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # The working directory's own names are met once the candidate is spelled whole, by a
    # full-path reading that keeps them.
    monkeypatch.setattr(_Win32, "abspath", lambda self, text: ntpath.join(self.cwd, text))
    tree = _dir({"cwd.": _dir()})
    assert win32(tree, "x", "C:\\repo\\cwd.") == (None, [])


def test_win32_names_planted_a_listed_name_is_judged_before_it_is_used(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name in ["kept.", "kept ", "NUL"]:
        disk = _Win32(_dir({"out": _dir({"sub": _dir({name: _file()})})}), "C:\\repo")
        with monkeypatch.context() as planted:
            planted.setattr(fsx_module, "_WINDOWS", True)
            planted.setattr(fsx_module, "os", disk)
            listings = {"C:\\repo\\out\\sub": [name]}
            got = fsx_module._classify_windows("C:\\repo\\out\\sub", name, listings)
            assert (got[0], disk.calls) == ("stop", []), f"{name}: the walk"
            assert fsx_module._clearable_below("C:\\repo\\out") is False, f"{name}: the clear"


def test_win32_names_planted_another_letter_case_is_that_entry_absent_or_unsettled(
    win32: Callable[..., tuple[str | None, list[str]]],
) -> None:
    def taken(box: _Planted, asked: str = "name") -> str | None:
        return win32(_dir({"box": box, "away": _dir()}), f"box\\{asked}")[0]

    one = _file(numbers=(1, 7))
    held = {"NAME": one}
    box = "C:\\repo\\box\\"
    assert taken(_dir(held)) == box + "NAME", "one entry, reached under the name"
    assert taken(_dir(held, exact=True)) == box + "name", "one entry, the name absent"
    assert taken(_dir({"NAME": _dir()}), "name\\x") == box + "NAME\\x", "a directory"
    link = _dir({"NAME": _file(link="..\\away")})
    assert taken(link, "name\\x") == "C:\\repo\\away\\x", "a link"
    for what, numbers in [("number", (1, 8)), ("device", (2, 7))]:
        other = _dir(held, unlisted={"name": _file(numbers=numbers)})
        assert taken(other) is None, f"another file reached: {what}"
    unread = _file(numbers=(1, 0))
    assert taken(_dir({"NAME": unread})) is None, "no file number to tell it by"
    for error in [PermissionError(13, "planted"), OSError(5, "planted")]:
        assert taken(_dir(held, fails={"name": error})) is None, f"the lookup fails: {error}"
    surrogate = _dir({"NAME": _file(tag=0x20000001)}, exact=True)
    assert taken(surrogate) is None, "an entry that cannot be typed"
    two = {"NAME": _file(), "Name": _file()}
    assert taken(_dir(two, exact=True)) is None, "two entries equal to it"
    both = {"NAME": _file(), "name": _file()}
    assert taken(_dir(both, exact=True)) == box + "name", "the exact one"
    assert taken(_dir({"other": _file()})) == box + "name", "no entry equal to it"


@_WINDOWS_ONLY
def test_containment_walk_windows_refuses_a_name_ending_in_a_dot_or_a_space(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    docs = root / "docs"
    docs.mkdir()
    plain = docs / "kept.md"
    plain.write_text("plain\n", encoding="utf-8")
    ended = ["kept.md.", "kept.md "]
    for name in ended:
        with open(_verbatim(docs, name), "w", encoding="utf-8") as f:
            f.write("ended\n")
    os.mkdir(_verbatim(root, "docs."))
    try:
        # The tree is what the test needs: each name is an entry of its own, and an
        # ordinary path to it opens the plain name's file.
        assert sorted(os.listdir(docs)) == sorted(["kept.md", *ended]), "the entries stand apart"
        assert sorted(os.listdir(root)) == ["docs", "docs."]
        for name in ended:
            with open(f"{docs}\\{name}", encoding="utf-8") as f:
                assert f.read() == "plain\n", f"{name!r}: opened as the plain name"
        # Two links made the same way, whose target texts differ in the final dot alone.
        _link_as_written("kept.md.", docs / "link")
        plain_link = docs / "plain-link"
        _link_as_written("kept.md", plain_link)
        assert _locate(str(root), str(plain_link)) == str(plain), "the link to the plain name"
        through = verified_target_read(str(root), str(plain_link), None)
        assert (through.status, through.real) == ("regular", str(plain))
        assert through.data == plain.read_bytes(), "the plain file's own bytes"
        for target in [
            *(f"{docs}\\{name}" for name in ended),
            f"{root}\\docs.\\kept.md",
            f"{docs}\\gone\\new.",
            f"{docs}\\link",
        ]:
            assert _locate(str(root), target) is None, f"{target}: the location form"
            wrote = write_file_guarded(str(root), target, None, "x")
            assert wrote == _UNRESOLVABLE, f"{target}: the write"
            assert _read(str(root), target) == _READ_UNVERIFIABLE, f"{target}: the read"
        assert plain.read_text(encoding="utf-8") == "plain\n", "the plain file is unchanged"
        for name in ended:
            with open(_verbatim(docs, name), encoding="utf-8") as f:
                assert f.read() == "ended\n"
        assert write_file_guarded(str(root), str(plain), None, "written\n").ok
    finally:
        for name in ended:
            os.unlink(_verbatim(docs, name))
        os.rmdir(_verbatim(root, "docs."))


@_WINDOWS_ONLY
def test_containment_walk_windows_creates_an_absent_name_beside_one_in_another_letter_case(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    apart, plain = root / "apart", root / "plain"
    for directory in (apart, plain):
        directory.mkdir()
    made = subprocess.run(
        ["fsutil", "file", "setCaseSensitiveInfo", str(apart), "enable"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert made.returncode == 0, f"fsutil tells letter case apart: {made.stdout}{made.stderr}"
    for directory in (apart, plain):
        (directory / ".GITIGNORE").write_bytes(b"upper\n")
    # The tree is what the test needs: the name is absent in one directory only.
    assert not os.path.lexists(f"{apart}\\.gitignore"), "letter case is told apart"
    assert os.path.lexists(f"{plain}\\.gitignore"), "letter case is ignored"

    own = f"{apart}\\.gitignore"
    assert _locate(str(root), own) == own, "the name as asked"
    assert verified_target_read(str(root), own, None).status == "absent"
    assert write_file_guarded(str(root), own, None, "lower\n") == TargetVerdict(ok=True)
    assert sorted(os.listdir(apart)) == [".GITIGNORE", ".gitignore"], "a file of its own"
    assert Path(own).read_bytes() == b"lower\n"
    assert (apart / ".GITIGNORE").read_bytes() == b"upper\n", "the other keeps its bytes"
    assert _locate(str(root), f"{apart}\\.GitIgnore") is None, "two equal to a third spelling"

    same = f"{plain}\\.gitignore"
    assert _locate(str(root), same) == f"{plain}\\.GITIGNORE", "the one entry, as held"
    assert write_file_guarded(str(root), same, None, "lower\n") == TargetVerdict(ok=True)
    assert os.listdir(plain) == [".GITIGNORE"], "no second file"
    assert (plain / ".GITIGNORE").read_bytes() == b"lower\n"


# --- the guarded clear ------------------------------------------------------------
#
# A clear removes what lies under its judged target without following anything there:
# a link is removed as the entry itself, only a plain directory is entered, and an entry
# that cannot be classified refuses the clear before anything is removed. These tests
# share one prefix so a platform's run can select them by name; a test that does not
# apply on the host is skipped through the runner. Each tree that holds a link leads it
# to an outside directory and sentinel of its own, so one removal that reached outside
# could not hide behind another.

_EXAMPLE = Path(__file__).resolve().parents[3] / "examples" / "monorepo"
_OK = TargetVerdict(ok=True)


def _sentinel_dir(factory: pytest.TempPathFactory) -> Path:
    """A fresh directory outside any repository, holding only ``sentinel.txt``."""
    away = _outside(factory)
    (away / "sentinel.txt").write_text("sentinel\n", encoding="utf-8")
    return away


def _assert_sentinel(away: Path, what: str) -> None:
    """``away`` still holds its sentinel and nothing else, unchanged."""
    assert _listing(away) == ["sentinel.txt"], f"{what}: the outside directory changed"
    assert (away / "sentinel.txt").read_text(encoding="utf-8") == "sentinel\n", what


def _verbatim(p: Path, name: str) -> str:
    """``name`` under ``p`` as an extended-length path, which Win32 takes without
    normalizing its names."""
    return "\\\\?\\" + str(p) + "\\" + name


def _guid_junction(target: Path, at: Path) -> None:
    """A junction at ``at`` to ``target``, spelled through the GUID path of the target's
    volume. Made with ``mklink``, since whether ``_winapi.CreateJunction`` takes such a
    target is not known."""
    drive = os.path.splitdrive(str(target))[0] + "\\"
    listed = subprocess.run(["mountvol", drive, "/L"], capture_output=True, text=True, check=False)
    volume = listed.stdout.strip()
    assert volume.startswith("\\\\?\\Volume{") and volume.endswith("}\\"), f"mountvol: {volume!r}"
    made = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(at), volume + str(target)[len(drive) :]],
        capture_output=True,
        text=True,
        check=False,
    )
    assert made.returncode == 0, f"mklink /J takes the volume GUID path: {made.stdout}{made.stderr}"


def _close_to_listing(directory: Path) -> Callable[[], None]:
    """Close ``directory`` to listing for this run (no permission bits on POSIX, a deny
    entry on Windows) and hand back what reopens it. A platform that refuses, or an account
    that lists the directory through the entry, skips."""
    if _WINDOWS:

        def reopen() -> None:
            subprocess.run(
                ["icacls", str(directory), "/remove:d", "*S-1-1-0"],
                capture_output=True,
                check=False,
            )

        deny = subprocess.run(
            ["icacls", str(directory), "/deny", "*S-1-1-0:(RD)"], capture_output=True, check=False
        )
        if deny.returncode != 0:
            reopen()
            pytest.skip(f"icacls refused the deny entry: {deny.stderr!r}")
        if _lists_anyway(directory):
            reopen()
            pytest.skip(_DENY_IGNORED)
        return reopen
    mode = stat.S_IMODE(directory.stat().st_mode)
    directory.chmod(0o000)
    return lambda: directory.chmod(mode)


@dataclass
class _StandInStat:
    """The fields a listing's own record of an entry carries."""

    st_mode: int
    st_reparse_tag: int
    st_file_attributes: int


@dataclass
class _StandIn:
    """A listing entry no runner can make: a name and the listing's own record of it."""

    name: str
    path: str
    record: _StandInStat

    def stat(self, *, follow_symlinks: bool = True) -> _StandInStat:
        return self.record

    def is_dir(self, *, follow_symlinks: bool = True) -> bool:
        return stat.S_ISDIR(self.record.st_mode)

    def is_symlink(self) -> bool:
        return False

    def is_junction(self) -> bool:
        return False


class _Listed:
    """An ``os.scandir`` result over a fixed list of entries."""

    def __init__(self, entries: list[Any]) -> None:
        self._it = iter(entries)

    def __iter__(self) -> _Listed:
        return self

    def __next__(self) -> Any:
        return next(self._it)

    def __enter__(self) -> _Listed:  # noqa: PYI034 - the wrapper is never subclassed
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def close(self) -> None:
        return None


def test_guarded_clear_removes_a_symbolic_link_below_the_target_as_itself(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    assert rm_guarded(str(root), str(root / "absent"), None) == _OK, "an absent target"
    file = root / "file.txt"
    file.write_text("file\n", encoding="utf-8")
    assert rm_guarded(str(root), str(file), None) == _OK, "a file target"
    assert not os.path.lexists(file), "the file target is removed"
    away = _sentinel_dir(tmp_path_factory)
    target = root / "out"
    for directory in (target, target / "sub"):
        directory.mkdir(parents=True)
        (directory / "plain.txt").write_text("plain\n", encoding="utf-8")
        os.symlink(away, directory / "to-dir", target_is_directory=True)
        os.symlink(away / "sentinel.txt", directory / "to-file")
        os.symlink(away / "none", directory / "dangling")
    assert rm_guarded(str(root), str(target), None) == _OK, "a target holding links"
    assert not os.path.lexists(target), "the target is gone"
    _assert_sentinel(away, "the links")


def test_guarded_clear_a_target_that_is_not_the_location_and_the_entry_judged_is_not_cleared(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    # The last stands below a folder, since the role rule reads the first name under the root
    # itself.
    docs, out, below = root / "docs", root / "out", root / "in" / "docs"
    link = root / "link"
    for directory in (docs, out, below):
        directory.mkdir(parents=True)
        (directory / "kept.txt").write_text("kept\n", encoding="utf-8")
    os.symlink("docs", link, target_is_directory=True)

    def at(location: Path) -> JudgedTarget:
        return JudgedTarget(str(location), standing_entry(str(location)))

    def numbered(dev: int, ino: int) -> Any:
        return SimpleNamespace(st_dev=dev, st_ino=ino)

    own = standing_entry(str(out))
    assert own is not None
    here = str(out)
    for what, target, judged in [
        ("a link to another location", link, at(out)),
        ("another location", docs, at(out)),
        ("another location with the entry judged", out, JudgedTarget(str(docs), own)),
        ("another entry", out, JudgedTarget(here, standing_entry(str(docs)))),
        ("another device", out, JudgedTarget(here, numbered(own.st_dev + 1, own.st_ino))),
        ("another number", out, JudgedTarget(here, numbered(own.st_dev, own.st_ino + 1))),
        ("an entry where there was none", out, JudgedTarget(here, None)),
    ]:
        assert rm_guarded(str(root), str(target), None, judged) == _UNRESOLVABLE, what
        for directory in (docs, out):
            assert (directory / "kept.txt").exists(), f"{what}: {directory.name} stands"
    assert rm_guarded(str(root), here, None, at(out)) == _OK, "the location and entry judged"
    assert not out.exists()
    assert rm_guarded(str(root), here, None, JudgedTarget(here, own)) == _OK, "gone since"
    assert rm_guarded(str(root), here, None, at(out)) == _OK, "nothing, then and now"
    # A lookup of the entry that fails, or gives no number, leaves what stands there unread.
    was = at(below)
    assert was.entry is not None
    for error in (OSError(5, "planted"), None):

        def unread(_path: str, error: OSError | None = error) -> Any:
            if error is not None:
                raise error
            return numbered(1, 0)

        def standing(path: str, unread: Callable[[str], Any] = unread) -> Any:
            with monkeypatch.context() as planted:
                planted.setattr(os, "lstat", unread)
                return standing_entry(path)

        with pytest.raises(OSError):
            standing(str(below))
        with monkeypatch.context() as outer:
            outer.setattr(fsx_module, "standing_entry", standing)
            for judged in (was, JudgedTarget(str(below), numbered(1, 0))):
                assert rm_guarded(str(root), str(below), None, judged) == _UNRESOLVABLE, "unread"
        assert (below / "kept.txt").exists(), "what could not be read stands"
    assert rm_guarded(str(root), str(link), None, at(docs)) == _OK, "reached through a link"
    assert not docs.exists()


@_WINDOWS_ONLY
def test_guarded_clear_removes_a_junction_below_the_target_as_itself(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    target = root / "out"
    target.mkdir()
    by_drive, by_volume = _sentinel_dir(tmp_path_factory), _sentinel_dir(tmp_path_factory)
    _junction(by_drive, target / "drive")
    _guid_junction(by_volume, target / "guid")
    for name in ("drive", "guid"):
        assert os.listdir(target / name) == ["sentinel.txt"], f"{name}: leads to its sentinel"
    assert rm_guarded(str(root), str(target), None) == _OK, "a target holding junctions"
    assert not os.path.lexists(target), "the target is gone"
    _assert_sentinel(by_drive, "the drive-letter junction")
    _assert_sentinel(by_volume, "the volume-GUID junction")


@pytest.mark.skipif(_AS_ROOT, reason="running as root: a closed directory is still traversable")
def test_guarded_clear_refuses_a_directory_that_cannot_be_listed(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    target = root / "out"
    shut = target / "shut"
    shut.mkdir(parents=True)
    (shut / "inner.txt").write_text("inner\n", encoding="utf-8")
    (target / "keep.txt").write_text("keep\n", encoding="utf-8")
    before = _listing(target)
    reopen = _close_to_listing(shut)
    try:
        verdict = rm_guarded(str(root), str(target), None)
    finally:
        reopen()
    assert verdict == _UNRESOLVABLE
    assert _listing(target) == before, "nothing was removed"


@_WINDOWS_ONLY
def test_guarded_clear_refuses_a_reparse_point_it_cannot_classify(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Entries no runner can make, handed to the scan beside the target's real ones; the
    # scan's native read of a real reparse point is the listing test's.
    rows = [
        (
            "another tag that names a location",
            _StandInStat(stat.S_IFREG | 0o644, 0xA000001D, stat.FILE_ATTRIBUTE_REPARSE_POINT),
        ),
        (
            "a tag that names nothing, on a directory",
            _StandInStat(
                stat.S_IFDIR | 0o755,
                0x9000001A,
                stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_DIRECTORY,
            ),
        ),
    ]
    real_scandir = os.scandir
    for what, record in rows:
        root = _repo(tmp_path_factory)
        away = _sentinel_dir(tmp_path_factory)
        target = root / "out"
        target.mkdir()
        (target / "keep.txt").write_text("keep\n", encoding="utf-8")
        _junction(away, target / "j")
        stand_in = _StandIn("stand-in", str(target / "stand-in"), record)

        def scandir(path: Any = ".", at: str = str(target), extra: _StandIn = stand_in) -> Any:
            if os.fspath(path) == at:
                with real_scandir(path) as listed:
                    return _Listed([*listed, extra])
            return real_scandir(path)

        before = sorted(os.listdir(target))
        with monkeypatch.context() as m:
            m.setattr(os, "scandir", scandir)
            verdict = rm_guarded(str(root), str(target), None)
        assert verdict == _UNRESOLVABLE, what
        assert sorted(os.listdir(target)) == before, f"{what}: nothing was removed"
        _assert_sentinel(away, what)


@_WINDOWS_ONLY
def test_guarded_clear_refuses_a_name_windows_would_rewrite(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    away = _sentinel_dir(tmp_path_factory)
    # Each name is made, and removed afterwards, through an extended-length path: an
    # ordinary path to it names another entry, or a device.
    rows = [
        ("a directory beside a junction of its name less the dot", "d.", True),
        ("a file whose name ends in a space", "f ", False),
        ("a file named as a device", "CON", False),
    ]
    for i, (what, name, is_directory) in enumerate(rows):
        target = root / f"t{i}"
        target.mkdir()
        (target / "keep.txt").write_text("keep\n", encoding="utf-8")
        if name == "d.":
            _junction(away, target / "d")
        at = _verbatim(target, name)
        if is_directory:
            os.mkdir(at)
        else:
            with open(at, "w", encoding="utf-8") as f:
                f.write("x\n")
        try:
            before = sorted(os.listdir(target))
            assert rm_guarded(str(root), str(target), None) == _UNRESOLVABLE, what
            assert sorted(os.listdir(target)) == before, f"{what}: nothing was removed"
        finally:
            if is_directory:
                os.rmdir(at)
            else:
                os.unlink(at)
    _assert_sentinel(away, "the junction beside the dotted name")


def test_guarded_clear_scan_lists_nothing_through_a_link(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(tmp_path_factory)
    away = _sentinel_dir(tmp_path_factory)
    target = root / "out"
    plain = target / "plain"
    plain.mkdir(parents=True)
    (plain / "a.txt").write_text("a\n", encoding="utf-8")
    os.symlink(away, target / "link", target_is_directory=True)
    rec = _Recorder(monkeypatch, root)
    # The scan alone, so every listing recorded is its own.
    results = rec.run([lambda: fsx_module._clearable_below(str(target))])
    assert results == [True], "a target holding a link and a plain directory is clearable"
    listed = sorted(c.path for c in rec.calls if c.fn == "scandir")
    assert listed == sorted([str(target), str(plain)]), "the target and its plain directory"
    _assert_contained(rec.calls, root, away, "the scan")
    if _WINDOWS:
        # The listing's own records decide each entry: no call names an entry by its path.
        for c in rec.calls:
            assert c.fn == "scandir" or (c.fn == "DirEntry.stat" and not c.follows), (
                f"{c.fn}({c.path}) is not the listing's own record"
            )
    _assert_sentinel(away, "the link")


@pytest.mark.skipif(_WINDOWS or _AS_ROOT, reason="POSIX only, and not as root")
def test_guarded_clear_reports_a_removal_that_fails(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    closed = root / "out" / "closed"
    closed.mkdir(parents=True)
    (closed / "f.txt").write_text("f\n", encoding="utf-8")
    closed.chmod(0o555)
    try:
        with pytest.raises(OSError):
            rm_guarded(str(root), str(root / "out"), None)
    finally:
        closed.chmod(0o755)
    assert (closed / "f.txt").read_text(encoding="utf-8") == "f\n", "the entry stands"


@pytest.mark.skipif(_AS_ROOT, reason="running as root: a closed directory is still traversable")
def test_guarded_clear_export_refuses_with_exit_2_and_leaves_its_previous_export_as_found(
    tmp_path_factory: pytest.TempPathFactory, capsys: pytest.CaptureFixture[str]
) -> None:
    root = _repo(tmp_path_factory)
    copy_tree(_EXAMPLE, root, dirs_exist_ok=True)
    assert main(["export", "--root", str(root)]) == 0, capsys.readouterr().err
    capsys.readouterr()
    dist = root.joinpath(*DIST_REL.split("/"))
    before = _listing(dist)
    reopen = _close_to_listing(dist / "content")
    try:
        code = main(["export", "--root", str(root)])
    finally:
        reopen()
    assert code == 2, "the exit status"
    shown = os.path.join(*DIST_REL.split("/"))
    assert capsys.readouterr().err == (
        f'leji: refusing to write "{shown}": it cannot be resolved (permission or I/O error); '
        "the export is incomplete\n"
    )
    assert _listing(dist) == before, "the previous export is as found"


@pytest.mark.skipif(_WINDOWS or _AS_ROOT, reason="POSIX only, and not as root")
def test_guarded_clear_a_name_not_valid_utf8_is_read_by_its_bytes(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    target = root / "closed"
    target.mkdir()
    # A listed name keeps its bytes, escaped, so every call made with it names the entry
    # listed.
    shut = os.path.join(os.fsencode(target), b"\xff")
    try:
        os.mkdir(shut)
    except OSError as e:
        if e.errno != errno.EILSEQ:
            raise
        pytest.skip(f"the platform refuses a name that is not valid UTF-8: {e}")
    with open(os.path.join(shut, b"inner.txt"), "w", encoding="utf-8") as f:
        f.write("inner\n")
    (target / "keep.txt").write_text("keep\n", encoding="utf-8")
    before = sorted(os.listdir(os.fsencode(target)))
    reopen = _close_to_listing(Path(os.fsdecode(shut)))
    try:
        verdict = rm_guarded(str(root), str(target), None)
    finally:
        reopen()
    assert verdict == _UNRESOLVABLE
    assert sorted(os.listdir(os.fsencode(target))) == before, "nothing was removed"
    assert os.listdir(shut) == [b"inner.txt"], "nothing was removed inside it"


def _placed(root: str, abs_path: str) -> tuple[str, str | None, bool]:
    """The placement, looked up by name so a build without it fails only these tests."""
    found: Callable[[str, str], Any] = fsx_module.placed_under_root  # type: ignore[attr-defined]
    p = found(root, abs_path)
    return (p.outcome, p.location, p.absent)


def test_location_form_the_placement_says_why_a_path_has_no_location(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    away = _outside(tmp_path_factory)
    (root / "docs").mkdir()
    (root / "docs" / "a.md").write_text("a\n", encoding="utf-8")
    os.symlink(away, root / "out")
    cases = [
        ("docs/a.md", ("inside", str(root / "docs" / "a.md"), False)),
        ("docs/gone.md", ("inside", str(root / "docs" / "gone.md"), True)),
        ("out/x.md", ("escapes", None, False)),
    ]
    for rel, want in cases:
        abs_path = str(root.joinpath(*rel.split("/")))
        assert _placed(str(root), abs_path) == want, rel
        assert _locate(str(root), abs_path) == want[1], f"{rel}: the location form agrees"


@pytest.mark.skipif(_WINDOWS or _AS_ROOT, reason="POSIX, and not as the superuser")
def test_location_form_a_step_the_walk_cannot_take_is_unsettled(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "shut").mkdir()
    os.symlink(os.path.join("shut", "hop.md"), root / "via.md")
    (root / "shut").chmod(0o000)
    try:
        abs_path = str(root / "via.md")
        assert _placed(str(root), abs_path) == ("unsettled", None, False)
        assert _locate(str(root), abs_path) is None, "the location form gives none"
    finally:
        (root / "shut").chmod(0o700)


def test_location_form_what_stands_at_a_paths_own_name_a_link_there_followed(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root, away = _repo(tmp_path_factory), _outside(tmp_path_factory)
    docs = root / "docs"
    docs.mkdir()
    (docs / "a.md").write_text("a\n", encoding="utf-8")
    for rel, target in {
        "out": away,
        "to-file.md": Path("docs", "a.md"),
        "to-folder.md": Path("docs"),
        "to-nothing.md": Path("docs", "gone.md"),
        "to-outside.md": away / "gone.md",
        "to-itself.md": Path("to-itself.md"),
        "below-a-file.md": Path("docs", "a.md", "b.md"),
    }.items():
        (root / rel).symlink_to(target)
    for rel, want in {
        "docs/gone.md": None,
        "gone/a.md": None,
        "out/a.md": None,
        "docs/a.md": ("file", str(docs / "a.md")),
        "docs": ("dir", str(docs)),
        "to-file.md": ("file", str(docs / "a.md")),
        "to-folder.md": ("dir", str(docs)),
        "to-nothing.md": ("absent", str(docs / "gone.md")),
        "to-outside.md": ("escapes", ""),
        "to-itself.md": ("unreachable", ""),
        "below-a-file.md": ("unreachable", ""),
    }.items():
        found = fsx_module.entry_under_root(str(root), str(root / rel))
        assert (found and (found.kind, found.location)) == want, rel
    nowhere = root / "nowhere"
    assert fsx_module.entry_under_root(str(nowhere), str(nowhere / "a.md")) is None


@pytest.mark.skipif(
    os.name == "nt" or getattr(os, "getuid", lambda: 0)() == 0,
    reason="POSIX, and not as the superuser",
)
def test_location_form_a_link_that_a_failed_lookup_stops_is_told_apart_from_one_that_can_reach_nothing(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    shut = root / "shut"
    shut.mkdir()
    (root / "via.md").symlink_to(Path("shut", "hop.md"))
    shut.chmod(0)
    try:
        found = fsx_module.entry_under_root(str(root), str(root / "via.md"))
        assert found == fsx_module.EntryUnderRoot("unsettled")
        assert fsx_module.entry_under_root(str(root), str(shut / "hop.md")) is None
    finally:
        shut.chmod(0o700)


def test_location_form_a_loop_or_a_chain_past_the_hop_budget_is_unplaceable(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    os.symlink("two.md", root / "one.md")
    os.symlink("one.md", root / "two.md")
    # 256 links, one more than the walk follows, ending at a file.
    (root / "end.md").write_text("end\n", encoding="utf-8")
    for i in range(256):
        os.symlink("end.md" if i == 255 else f"l{i + 1:03d}.md", root / f"l{i:03d}.md")
    for rel in ("one.md", "l000.md"):
        abs_path = str(root / rel)
        assert _placed(str(root), abs_path) == ("unplaceable", None, False), rel
        assert _locate(str(root), abs_path) is None, f"{rel}: the location form gives none"
    assert _placed(str(root), str(root / "l001.md")) == ("inside", str(root / "end.md"), False), (
        "a chain of 255 links is followed"
    )


# --- confirming a name through the open directory ------------------------------------
#
# On Linux an existing name is asked of its opened directory, as given and case-swapped;
# held as given, it costs no listing. The root's resolution and the rest are two passes.

_LINUX_ONLY = pytest.mark.skipif(sys.platform != "linux", reason="Linux only")
_NOT_LINUX = pytest.mark.skipif(sys.platform == "linux" or _WINDOWS, reason="not Linux")


def _confirmations(calls: list[_Call], op: int, root_pass: bool = False) -> dict[str, list[str]]:
    """What one operation's pass asked relative to descriptors, opened and listed."""
    mine = [c for c in calls if c.op == op and c.root == root_pass]
    return {
        "questions": [c.path for c in mine if c.fd],
        "opens": [c.path for c in mine if c.fn == "open"],
        "listings": [c.path for c in mine if c.fn in ("listdir", "scandir")],
    }


def _holding(factory: pytest.TempPathFactory, *rels: str) -> Path:
    root = _repo(factory)
    for rel in rels:
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text("x\n", encoding="utf-8")
    return root


def _opening(directory: Path | str) -> str:
    return os.path.join(str(directory), ".")


def test_confirming_a_name_the_name_table_and_the_characters_it_rests_on() -> None:
    swapped = fsx_module._swapped_spelling  # type: ignore[attr-defined]
    asked = ["Note.md", ".leji", "README", "2026-12-15", "_", ".123"]
    assert [swapped(n) for n in asked] == ["nOTE.MD", ".LEJI", "readme", *asked[3:]]
    listed = ["Kernel.md", "a;b", "a`b", "café.md", "Key.md", ""]
    assert [swapped(n) for n in listed] == [None] * len(listed)
    # Only `K`, `;` and the backtick are another code point's canonical decomposition, and
    # nothing outside ASCII casefolds to an ASCII non-letter: other tables fail here.
    decomposed, folds = set[str](), list[str]()
    for c in map(chr, range(0x110000)):
        nfd, folded = unicodedata.normalize("NFD", c), c.casefold()
        if nfd != c and nfd.isascii():
            decomposed.add(nfd)
        if not c.isascii() and len(folded) == 1 and folded.isascii() and not folded.isalpha():
            folds.append(c)
    assert (sorted(decomposed), folds) == ([";", "K", "`"], [])


@_LINUX_ONLY
def test_confirming_a_name_a_name_held_as_given_is_confirmed_with_no_listing_whatever_the_directory_size(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    parent = _repo(tmp_path_factory)
    root, docs = parent / "repo", parent / "repo" / "docs"
    sub = docs / "sub"
    sub.mkdir(parents=True)
    for i in range(2000):
        if i:
            (parent / f"Wide-{i}.md").write_text("")
            (docs / f"Page-{i}.md").write_text("")
        (sub / f"Note-{i}.md").write_text("")
    target = str(sub / "Note-5.md")
    rec = _Recorder(monkeypatch, root)
    assert rec.run([lambda: _locate(str(root), target)]) == [target]
    fns = [c.fn for c in rec.calls]
    assert "listdir" not in fns and fns.count("open") == fns.count("close"), "no listing at all"
    seen = _confirmations(rec.calls, 0)
    assert seen["opens"] == [_opening(d) for d in (root, docs, sub)]
    asked = [docs, root / "DOCS", sub, docs / "SUB", target, sub / "nOTE-5.MD"]
    assert seen["questions"] == [str(p) for p in asked], "two in each opened directory"
    _assert_contained(rec.calls, root, None, "the wide layer")


@_LINUX_ONLY
@pytest.mark.parametrize("history", ["moved away and back", "swapped", "removed", "no descriptor"])
def test_confirming_a_name_while_the_path_changes_or_no_descriptor_answers_the_open_or_the_listing_decides(
    history: str, tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _holding(tmp_path_factory, "docs/Note.md")
    docs, away, target = root / "docs", root / "docs-away", str(root / "docs" / "Note.md")

    def change() -> None:
        os.rename(docs, away)
        if history == "swapped":  # for a directory holding the swapped spelling
            docs.mkdir()
            (docs / "nOTE.MD").write_text("")
        elif history == "removed":
            os.unlink(away / "Note.md")
            os.rmdir(away)

    rec = _Recorder(monkeypatch, root, no_fd=history == "no descriptor")
    if history != "no descriptor":
        rec.hooks = [("question", str(docs), 1, False, change)]
    if history == "moved away and back":
        rec.hooks.append(("question", str(docs), 2, True, lambda: os.rename(away, docs)))
    # The opened directory's answer; once removed, the vanished directory's rule.
    assert rec.run([lambda: _locate(str(root), target)]) == [target]
    assert rec.fired == list(range(len(rec.hooks))), "each change at its moment"
    seen = _confirmations(rec.calls, 0)
    if history == "no descriptor":
        assert (seen["opens"], seen["questions"]) == ([_opening(root)], [str(docs)])
        assert seen["listings"] == [str(root), str(docs)], "one open, then each listing"
    elif history == "removed":
        assert (seen["questions"][-1:], seen["listings"]) == ([target], [str(docs)])
    else:
        assert seen["questions"][-2:] == [target, str(docs / "nOTE.MD")], "both of the open"
        assert seen["listings"] == []


@_LINUX_ONLY
def test_confirming_a_name_in_a_folding_directory_the_listing_decides_and_the_alias_is_still_refused(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A directory whose name has no letter is held unasked, so the name under it is asked.
    root = _holding(tmp_path_factory, "2026/name.md", ".leji/dist/kept")
    year, away = root / "2026", root / "away"
    rec = _Recorder(monkeypatch, root, fold=True)
    rec.hooks = [
        ("open", str(year), 1, True, lambda: os.rename(year, away)),
        ("listing", str(year), 1, False, lambda: os.rename(away, year)),
    ]
    assert rec.run([lambda: _locate(str(root), str(year / "NAME.md"))]) == [str(year / "name.md")]
    assert rec.fired == [0, 1]
    assert str(year) in _confirmations(rec.calls, 0)["listings"]
    # The root itself in the same history: `.LEJI/` is judged as the `.leji/` it opens.
    parked = Path(f"{root}-away")
    rec = _Recorder(monkeypatch, root, fold=True)
    rec.hooks = [
        ("open", str(root), 1, True, lambda: os.rename(root, parked)),
        ("listing", str(root), 1, False, lambda: os.rename(parked, root)),
    ]
    # A directory that answers to both spellings is listed, and the alias is still refused.
    writes = [str(root / ".LEJI" / rel) for rel in ("dist/x.html", ".gitignore")]
    verdicts = rec.run([lambda w=w: write_file_guarded(str(root), w, None, "x") for w in writes])
    assert verdicts == [TargetVerdict(role="dist"), TargetVerdict(role=".gitignore")]
    assert rec.fired == [0, 1] and str(root) in _confirmations(rec.calls, 1)["listings"]
    assert _listing(root / ".leji") == ["dist", "dist/kept"], "nothing was written"


@_LINUX_ONLY
def test_confirming_a_name_asking_stops_within_each_pass_after_the_first_unconfirmed_answer(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _holding(tmp_path_factory, "a/b/c/d.md", "café/b/c.md", "2026/b/c.md")
    r = str(root)
    targets = [str(root / t) for t in ("a/b/c/d.md", "café/b/c.md", "2026/b/c.md")]
    rec = _Recorder(monkeypatch, root, fold=True)
    assert rec.run([lambda t=t: _locate(r, t) for t in targets]) == targets
    a, b, c = (_confirmations(rec.calls, op) for op in (0, 1, 2))
    assert _confirmations(rec.calls, 0, root_pass=True)["opens"] == [_opening(os.sep)], (
        "the root's own pass stops asking at its first answer"
    )
    assert a["opens"] == [_opening(root)], "and the pass below the root asks again, once"
    assert a["questions"] == [str(root / "a"), str(root / "A")]
    assert a["listings"] == [r, *(str(root / p) for p in ("a", "a/b", "a/b/c"))]
    cafe = root / "café"
    assert b["opens"] == [_opening(cafe)], "a name outside ASCII is listed, and asking stays on"
    assert b["questions"] == [str(cafe / "b"), str(cafe / "B")]
    year = root / "2026"
    assert c["opens"] == [_opening(root), _opening(year)], "a name with no letter costs one open"
    assert c["questions"] == [str(year / "b"), str(year / "B")]


@_LINUX_ONLY
@pytest.mark.skipif(_AS_ROOT, reason="not as root")
def test_confirming_a_name_in_a_directory_the_run_cannot_list_a_name_is_unsettled_and_never_asked(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _holding(tmp_path_factory, "closed/x.md", "closed/2026")
    closed = root / "closed"
    closed.chmod(0o311)
    rec = _Recorder(monkeypatch, root)
    results = rec.run([lambda n=n: _locate(str(root), str(closed / n)) for n in ("x.md", "2026")])
    closed.chmod(0o700)
    assert results == [None, None], "a name with letters and one without: unsettled"
    for op in (0, 1):
        seen = _confirmations(rec.calls, op)
        assert _opening(closed) in seen["opens"] and seen["listings"] == [str(closed)]
        assert [q for q in seen["questions"] if os.path.dirname(q) == str(closed)] == []


@_LINUX_ONLY
def test_confirming_a_name_a_fifo_at_a_directorys_path_fails_the_helpers_open_at_once(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    fifo = _repo(tmp_path_factory) / "docs"
    os.mkfifo(fifo)
    rec = _Recorder(monkeypatch, fifo.parent)
    held = fsx_module._held_as_given  # type: ignore[attr-defined]
    assert rec.run([lambda: held(str(fifo), "Note.md", "nOTE.MD")]) == [False], "read the listing"
    assert [(c.fn, c.path) for c in rec.calls] == [("open", _opening(fifo))], "nothing else"


@_LINUX_ONLY
def test_confirming_a_name_a_descriptor_that_fails_to_close_does_not_discard_the_answer(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The close comes after the answer and cannot change it. The injected close closes the
    # descriptor for real before it fails, so nothing leaks.
    docs = _holding(tmp_path_factory, "docs/Note.md") / "docs"
    held = fsx_module._held_as_given  # type: ignore[attr-defined]
    close, failed = os.close, list[int]()

    def failing(fd: int) -> None:
        close(fd)
        failed.append(fd)
        raise OSError(errno.EIO, "injected close failure")

    asked = (("Note.md", "nOTE.MD"), ("nOTE.MD", "Note.md"))
    with monkeypatch.context() as m:
        m.setattr(os, "close", failing)
        answers = [held(str(docs), n, s) for n, s in asked]
    assert (answers, len(failed)) == ([True, False], 2), "each answer stands, and each close failed"


@_NOT_LINUX
def test_confirming_a_name_elsewhere_than_linux_the_location_form_opens_nothing_and_lists_each_directory_call_for_call(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _holding(tmp_path_factory, "docs/sub/Note.md")
    rec = _Recorder(monkeypatch, root)
    assert rec.run([lambda: _locate(str(root), str(root / "docs/sub/Note.md"))]) != [None]
    walked = ["", "/docs", "/docs/sub", "/docs/sub/Note.md"]
    want = [f"lstat {root}{p}" for p in walked] + [f"listdir {root}{p}" for p in walked[:3]]
    assert [f"{c.fn} {c.path}" for c in rec.calls if not c.root] == want


# --- spelling a name its directory does not hold exactly -------------------------------
#
# A name whose directory holds only an entry equal to it ignoring letter case is spelled as
# the one entry the walk reached, and is unsettled when that cannot be told. The listing and
# the lookups are stood in for: each row says what the directory lists and which file behind
# it each name reads as, so no row depends on how the disk reads names.

#: What a name reads as: a file made for the row, the answer itself, or the code its lookup
#: fails with.
_Behind = str | os.stat_result | int


@dataclass
class _StandIns:
    """``box`` lists the names of ``held``, each lookup of a name there reads what ``held``
    puts behind it, and ``NAME`` reads the ``walked`` ones in turn, the last one from then
    on. ``lookups`` is the names looked up."""

    box: str
    behind: str
    held: dict[str, _Behind] = field(default_factory=dict)
    walked: list[_Behind] = field(default_factory=list)
    lookups: list[str] = field(default_factory=list)

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        lstat, listdir = os.lstat, os.listdir

        def stand_in(path: Any, **kwargs: Any) -> os.stat_result:
            at: _Behind | None = None
            name = os.path.basename(path) if os.path.dirname(path) == self.box else ""
            if name == "NAME":
                at = self.walked[min(self.lookups.count(name), len(self.walked) - 1)]
            elif name:
                at = self.held.get(name)
            if at is None:
                return lstat(path, **kwargs)
            self.lookups.append(name)
            if isinstance(at, int):
                raise OSError(at, os.strerror(at), path)
            return lstat(os.path.join(self.behind, at)) if isinstance(at, str) else at

        monkeypatch.setattr(os, "lstat", stand_in)
        monkeypatch.setattr(
            os, "listdir", lambda path: [*self.held] if path == self.box else listdir(path)
        )

    def during(
        self, walked: list[_Behind], held: dict[str, _Behind], act: Callable[[], object]
    ) -> object:
        self.walked, self.held, self.lookups = walked, held, []
        return act()


def _boxed(
    factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> tuple[Path, _StandIns]:
    """A root holding an empty directory ``box``, and beside the root what names can read
    as: two files, a second name of the first, two directories and a link."""
    root, behind = _repo(factory), _outside(factory)
    for directory in (root / "box", behind / "dir", behind / "otherdir"):
        directory.mkdir()
    for name in ("file", "another"):
        (behind / name).write_text(name, encoding="utf-8")
    os.link(behind / "file", behind / "second")
    os.symlink("dir", behind / "link")
    stand_ins = _StandIns(str(root / "box"), str(behind))
    stand_ins.install(monkeypatch)
    return root, stand_ins


@pytest.mark.skipif(_WINDOWS, reason="POSIX only")
def test_spelling_a_name_the_one_entry_the_walk_reached_is_taken_and_anything_else_is_unsettled(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, box = _boxed(tmp_path_factory, monkeypatch)
    r, target, gone, broken = str(root), str(root / "box" / "NAME"), errno.ENOENT, errno.EIO
    mode, number, device, *rest = os.lstat(os.path.join(box.behind, "file"))
    elsewhere = os.stat_result((mode, number, device + 1, *rest))
    rows: list[tuple[str, list[_Behind], dict[str, _Behind], str | None]] = [
        ("one entry, its file named elsewhere too", ["file"], {"name": "file"}, "name"),
        ("after another equal one", ["file"], {"Name": "another", "name": "file"}, "name"),
        ("a directory beside a link", ["dir"], {"Name": "link", "name": "dir"}, "name"),
        ("an entry gone since the listing", ["file"], {"left": gone, "name": "file"}, "name"),
        ("a number of another device", ["file"], {"name": "file", "other": elsewhere}, "name"),
        ("a link", ["dir"], {"name": "link"}, None),
        ("another directory", ["dir"], {"name": "otherdir"}, None),
        ("reached under other letters", ["dir"], {"name": "otherdir", "other": "dir"}, None),
        ("a link beside other letters", ["dir"], {"name": "link", "other": "dir"}, None),
        ("two names of one file", ["file"], {"name": "file", "other": "second"}, None),
        ("two equal names of one file", ["file"], {"Name": "file", "name": "second"}, None),
        ("two that read as one directory", ["dir"], {"name": "dir", "other": "dir"}, None),
        ("an entry whose lookup fails", ["file"], {"name": "file", "other": broken}, None),
        ("the name failing after the walk", ["file", broken], {"name": "file"}, None),
        ("the name gone after the walk", ["file", gone], {"name": "file"}, None),
        ("a link put at the name after the walk", ["dir", "link"], {"name": "link"}, None),
    ]
    for what, walked, held, want in rows:
        found = box.during(walked, held, lambda: _locate(r, target))
        assert found == (None if want is None else str(root / "box" / want)), what
        if want is None:
            wrote = box.during(walked, held, lambda: write_file_guarded(r, target, None, "x"))
            assert wrote == _UNRESOLVABLE, f"{what}: the write"
            read = box.during(walked, held, lambda: _read(r, target))
            assert read == _READ_UNVERIFIABLE, f"{what}: the read"
    assert _listing(root / "box") == [], "nothing was written"

    # A name held exactly, or with no entry equal to it, is taken with no lookup more.
    given: list[dict[str, _Behind]] = [{"name": broken, "NAME": "file"}, {"other": broken}]
    for held in given:
        assert box.during(["file"], held, lambda: _locate(r, target)) == target, f"as given: {held}"
        assert box.lookups == ["NAME"], f"as given: {held}"


@pytest.mark.skipif(_WINDOWS, reason="POSIX only")
def test_spelling_a_name_of_a_root_the_one_entry_reached_is_taken_and_anything_else_is_unresolved(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A root is spelled by every folder from the volume root down. Its entry may have any
    # letters: it is where the system goes. A root that is not resolved keeps the path as
    # typed, and nothing under it is judged inside.
    _, box = _boxed(tmp_path_factory, monkeypatch)
    typed, broken = f"{box.box}/NAME", errno.EIO
    realpath, listdir = os.path.realpath, os.listdir
    monkeypatch.setattr(os.path, "realpath", lambda p, **kw: p if p == typed else realpath(p, **kw))
    rows: list[tuple[str, dict[str, _Behind], str | None]] = [
        ("beside a link equal only in letters", {"Name": "link", "name": "dir"}, "name"),
        ("under other letters, a link", {"name": "link", "other": "dir"}, "other"),
        ("under other letters, a directory", {"name": "otherdir", "other": "dir"}, "other"),
        ("two that read as one directory", {"name": "dir", "other": "dir"}, None),
        ("a link alone", {"name": "link"}, None),
        ("another directory alone", {"name": "otherdir"}, None),
        ("an entry whose lookup fails", {"name": "dir", "other": broken}, None),
        ("held exactly", {"name": broken, "NAME": "dir"}, "NAME"),
        ("no entry equal", {"other": broken}, "NAME"),
    ]
    for what, held, want in rows:
        found = box.during(["dir"], held, lambda: guard_root(typed))
        assert found == f"{box.box}/{want or 'NAME'}", what
        assert (box.lookups == []) is (want == "NAME"), f"{what}: the names looked up"
        own = Path(f"{box.box}/{want or 'NAME'}")
        inside = box.during(["dir"], held, partial(resolved_within_root, typed, own))
        assert inside is (want is not None), f"{what}: judged inside"

    def unlistable(path: Any) -> list[str]:
        if path == box.box:
            raise PermissionError(errno.EACCES, "stood in", path)
        return listdir(path)

    monkeypatch.setattr(os, "listdir", unlistable)
    assert box.during(["dir"], {"name": "dir"}, lambda: guard_root(typed)) == typed
    assert not resolved_within_root(typed, Path(typed)), "a parent that cannot be listed"
    assert box.lookups == [], "a parent that cannot be listed: the names looked up"


def test_spelling_a_name_of_a_root_in_another_letter_case_gives_the_stored_one(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    root = _repo(tmp_path_factory)
    (root / "Up" / "Layer").mkdir(parents=True)
    if not (root / "uP").exists():
        pytest.skip("needs a disk that ignores letter case")
    held = guard_root(str(root / "uP" / "LAYER"))
    assert held == str(root / "Up" / "Layer")
    assert write_file_guarded(held, os.path.join(held, "x.md"), None, "x").ok
    assert _listing(root / "Up" / "Layer") == ["x.md"]


def test_spelling_a_name_a_link_out_of_the_root_equal_only_in_letters_is_never_written_or_read_through(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    # `docs` leads to a directory stored in decomposed form through its composed spelling;
    # the entry equal to that spelling ignoring letter case leads out of the root.
    root = _repo(tmp_path_factory)
    away = _sentinel_dir(tmp_path_factory)
    (root / "e\u0301").mkdir()
    try:
        os.symlink(away, root / "\u00c9", target_is_directory=True)
        alike = stat.S_ISDIR(os.lstat(root / "\u00e9").st_mode)
    except OSError:
        alike = False
    if not alike:
        pytest.skip("needs a disk that tells letter case apart and Unicode forms alike")
    os.symlink("\u00e9", root / "docs", target_is_directory=True)
    r, fresh, sentinel = str(root), str(root / "docs" / "x.md"), str(root / "docs" / "sentinel.txt")
    assert _locate(r, fresh) is None, "the location form"
    assert write_file_guarded(r, fresh, None, "x") == _UNRESOLVABLE, "the plain write"
    assert write_file_atomic_guarded(r, fresh, None, "x") == _UNRESOLVABLE, "the atomic write"
    assert rm_guarded(r, str(root / "docs"), None) == _UNRESOLVABLE, "the clear"
    assert _read(r, sentinel) == _READ_UNVERIFIABLE, "the verified read"
    # As a root, the same path is the directory the system reaches.
    held = guard_root(str(root / "docs"))
    assert held == str(root / "e\u0301"), "the root"
    assert write_file_guarded(held, os.path.join(held, "x.md"), None, "x").ok, "under the root"
    assert _listing(root / "e\u0301") == ["x.md"], "under the root"
    assert resolved_within_root(str(root / "docs"), Path(held, "x.md")), "its own spelling"
    _assert_sentinel(away, "the link out of the root")
