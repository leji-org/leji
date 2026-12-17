"""A seeded fixture's working copy, and the refusal its covered copiers call first:
the fixture runner's and the canary and leji-ignore suites'.

Mirrors packages/sdk/test/helpers/seeds.ts.
"""

from __future__ import annotations

import os
import posixpath
import shutil
import subprocess
from pathlib import Path

from helpers.copytree import copy_tree
from helpers.snapshot import snapshot_tree


def _refused_entries(root: Path) -> list[str]:
    """The entries a seeded fixture may not carry: a root ``.git`` of any kind, which the
    snapshot walk skips as scaffolding and so is looked up by name, then every
    non-regular entry the walk reports, in its order."""
    refused = [".git"] if os.path.lexists(root / ".git") else []
    suffix = "\tnon-regular"
    refused.extend(line[: -len(suffix)] for line in snapshot_tree(root) if line.endswith(suffix))
    return refused


def assert_seedable_fixture(source: Path) -> None:
    """Refuse a fixture that declares seeds unless it carries regular files and
    directories only, and no ``.git`` at its root.

    No copy in a temp directory reads every link as the fixture in place does: a link
    kept as written resolves a relative target that leaves the fixture against the temp
    directory, a link rewritten to an absolute target reads the unseeded source, and a
    link followed is no longer a link. A root ``.git`` stands where a working copy's own
    repository goes. Called on the source fixture before anything is copied, so a
    refusal leaves nothing behind. It raises explicitly rather than by an ``assert``
    statement, so the message is exact whatever assertion rewriting or ``-O`` does.
    """
    refused = _refused_entries(source)
    if refused:
        raise AssertionError(
            "a fixture that declares seeds carries regular files and directories only, "
            "and no .git at its root; refused: " + ", ".join(refused)
        )


def _fixture_rel(value: str, what: str) -> str:
    """A fixture-declared path, as the README fixes it: repository-root-relative
    POSIX, normalized, no `..` segment, never absolute. A violation is a harness
    error: the fixture is the contract, so a malformed one fails loudly rather than
    being repaired here."""
    assert not posixpath.isabs(value), f"{what} must be relative: {value}"
    normalized = posixpath.normpath(value).rstrip("/")
    assert normalized == value.rstrip("/"), f"{what} must be normalized: {value}"
    assert ".." not in normalized.split("/"), f"{what} must not escape the fixture: {value}"
    return normalized


def _copy_seed(src: Path, dest: Path) -> None:
    """Copy a committed seed's CONTENTS into `dest`, which the harness creates.
    Regular files and directories only: a symlink anywhere inside a seed is a harness
    error, and no seed file is ever executed, so modes stay the platform's default."""
    dest.mkdir(parents=True, exist_ok=True)
    for entry in sorted(src.iterdir(), key=lambda p: p.name):
        assert not entry.is_symlink(), f"seed carries a symlink: {entry}"
        target = dest / entry.name
        if entry.is_dir():
            assert entry.name not in (".leji", "dist"), (
                f'seed path component "{entry.name}" is gitignored at any depth; '
                "spell it under the seed name"
            )
            _copy_seed(entry, target)
        else:
            assert entry.is_file(), f"seed carries a non-regular file: {entry}"
            shutil.copy2(entry, target)


def materialize(source: Path, seeds: list[dict], directory: Path) -> None:
    """Fill `directory`, an existing empty directory, with a copy of the fixture at
    `source` and every declared seed applied in array order. It creates no temp
    directory, so the caller owns the copy's lifetime."""
    assert_seedable_fixture(source)
    copy_tree(source, directory, dirs_exist_ok=True)
    targets: list[str] = []
    for seed in seeds:
        src = _fixture_rel(seed["from"], "seed.from")
        to = _fixture_rel(seed["to"], "seed.to")
        to_abs = directory.joinpath(*to.split("/"))
        # A pre-existing target means the working copy is not what the harness thinks
        # it is; overlapping targets are a fixture-authoring error, not something to
        # resolve by ordering.
        assert not to_abs.exists(), f"seed target already exists: {to}"
        for other in targets:
            assert to != other and not to.startswith(other + "/"), (
                f"seed targets overlap: {to} and {other}"
            )
        targets.append(to)
        _copy_seed(directory.joinpath(*src.split("/")), to_abs)


def init_repository(directory: Path) -> None:
    """Make `directory` a git repository of its own, with nothing added or committed."""
    subprocess.run(["git", "init", "-q"], cwd=directory, check=True, capture_output=True, text=True)
