"""``leji export --out`` through the CLI on Windows, for the spellings of an output path that
the Windows path rules read differently from POSIX: rooted with no drive, drive-relative,
forward-slashed, with a namespace prefix, on a share, and through the root as the command
received it. The root is given through a junction, so a spelling through the received root
is rebased onto the resolved one. Every case is refused before anything is written, and
the refusal says where the path landed: a directory that holds a file is the occupied
target, a path that leaves the root is outside it, and the root itself is the usage
refusal. The Go and Node CLIs run the same cases.

Mirrors packages/sdk/test/out-command.test.ts.
"""

from __future__ import annotations

import importlib
import os
import sys
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from helpers.copytree import copy_tree

from leji.cli import main

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures" / "valid-unified-leji-fresh"

WINDOWS_ONLY = pytest.mark.skipif(
    sys.platform != "win32", reason="Windows only: these spellings are Windows paths"
)

KEEP = "a file the export did not write\n"
OCCUPIED = (
    "the target exists and is neither empty nor a previous viewer export; "
    "remove it or pick another --out"
)
OUTSIDE = (
    "it resolves outside the repository; every write stays inside the repository root, "
    "so copy the exported folder to your host instead"
)
UNRESOLVED = "the output path cannot be resolved (permission or I/O error)"
ROOT = (
    "--out must be a path inside the repository, and must not be the repository root, the "
    "context root, inside the context root, or a directory containing the context root"
)


@dataclass
class Fixture:
    """``T\\base\\repo`` holding the layer and ``occupied\\keep.txt``, and the junction
    ``T\\base\\via`` to it, which every command is given as its root."""

    T: Path
    #: The resolved root.
    R: Path
    #: The root as the command receives it.
    Rv: Path
    #: T's drive, as ``X:``.
    X: str
    #: A drive other than T's.
    Y: str
    #: A name no earlier run left behind.
    n: str


def _fixture(tmp_path: Path) -> Fixture:
    T = tmp_path.resolve()
    assert str(T)[1:3] == ":\\", f"the temporary directory is on a drive: {T}"
    R = T / "base" / "repo"
    copy_tree(FIXTURE, R)
    (R / "occupied").mkdir()
    (R / "occupied" / "keep.txt").write_bytes(KEEP.encode())
    Rv = T / "base" / "via"
    # Imported by name at the call: the module exists only on Windows, and a plain import
    # would stop this file from being collected anywhere else.
    importlib.import_module("_winapi").CreateJunction(str(R), str(Rv))
    X = str(T)[:2]
    return Fixture(T, R, Rv, X, "D:" if X.upper() == "C:" else "C:", uuid.uuid4().hex[:8])


def _rooted(p: Path | str) -> str:
    """A path without its drive."""
    return str(p)[2:]


def _forward(p: str) -> str:
    return p.replace("\\", "/")


@dataclass
class Case:
    name: str
    op: str
    reason: str
    #: A path the refused export must not have made.
    absent: str | None = None


def _check(f: Fixture, capsys: pytest.CaptureFixture[str], cases: list[Case]) -> None:
    """Run each case and compare all of them at once, so one red run names every case it
    moves: the exit, the whole of standard error, ``keep.txt`` as it was, no viewer
    chrome regenerated under the root, and nothing made where the path would have
    landed."""
    keep = f.R / "occupied" / "keep.txt"
    got: list[dict[str, Any]] = []
    want: list[dict[str, Any]] = []
    for c in cases:
        capsys.readouterr()
        code = main(["export", "--root", str(f.Rv), "--out", c.op])
        err = capsys.readouterr().err
        got.append(
            {
                "case": c.name,
                "exit": code,
                "stderr": err,
                "keep": keep.read_bytes().decode() if keep.exists() else None,
                "viewer": (f.R / ".leji" / "viewer").exists(),
                "absent": None if c.absent is None else not os.path.exists(c.absent),
            }
        )
        want.append(
            {
                "case": c.name,
                "exit": 2,
                "stderr": f'leji: refusing to build the viewer into "{c.op}": {c.reason}\n',
                "keep": KEEP,
                "viewer": False,
                "absent": None if c.absent is None else True,
            }
        )
    assert got == want, f"R: {f.R}"
    print(f"R: {f.R}")


@WINDOWS_ONLY
def test_windows_out_command_reaches_the_directory_under_the_root(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    f = _fixture(tmp_path)
    other = f.X.lower() if f.X[0].isupper() else f.X.upper()

    def occupied(name: str, op: str) -> Case:
        return Case(name, op, OCCUPIED)

    _check(
        f,
        capsys,
        [
            occupied("rooted, through the received root", f"{_rooted(f.Rv)}\\occupied"),
            occupied("rooted, forward slashes", _forward(f"{_rooted(f.Rv)}\\occupied")),
            occupied("rooted, with a step back", f"{_rooted(f.Rv)}\\hop\\..\\occupied"),
            occupied("rooted, through the resolved root", f"{_rooted(f.R)}\\occupied"),
            occupied("drive-relative, the root's drive", f"{f.X}occupied"),
            occupied("drive-relative, the root's drive in the other case", f"{other}occupied"),
            occupied("absolute, through the received root", f"{f.Rv}\\occupied"),
            occupied("absolute, forward slashes", _forward(f"{f.Rv}\\occupied")),
            occupied("a namespace prefix on the resolved root", f"\\\\?\\{f.R}\\occupied"),
            occupied("relative, no drive", "occupied"),
            occupied("relative, with a dot and a step back", ".\\hop\\..\\occupied"),
            occupied("absolute, through the resolved root", f"{f.R}\\occupied"),
            occupied(
                "drive-relative, climbing out and back by the received root's name",
                f"{f.X}..\\via\\occupied",
            ),
        ],
    )


@WINDOWS_ONLY
def test_windows_out_command_refuses_a_spelling_outside_the_root(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    f = _fixture(tmp_path)
    away = str(f.T / "base" / f"out-{f.n}")
    other_drive = f"{f.Y}out-{f.n}"
    _check(
        f,
        capsys,
        [
            Case("rooted, outside the root", _rooted(away), OUTSIDE, away),
            Case("rooted, forward slashes", _forward(_rooted(away)), OUTSIDE, away),
            # Where the walk reads it: against that drive's own working directory.
            Case(
                "drive-relative, another drive",
                other_drive,
                OUTSIDE,
                os.path.abspath(other_drive),
            ),
            # Decided by its volume as text. The host is under a reserved name, so nothing
            # is made there, and it is not looked up afterwards either.
            Case("a share", f"\\\\leji-no-such-host.invalid\\share\\out-{f.n}", OUTSIDE),
            # A namespace prefix is not a spelling of the received root, so it is not
            # rebased.
            Case("a namespace prefix on the received root", f"\\\\?\\{f.Rv}\\occupied", OUTSIDE),
        ],
    )


@WINDOWS_ONLY
def test_windows_out_command_refuses_a_name_ending_in_a_dot_or_a_space(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    f = _fixture(tmp_path)
    # The folders stand, each an entry of its own that only a path taken as written opens.
    folders = [f"\\\\?\\{f.R}\\{name}" for name in ("hop.", "hop ")]
    for folder in folders:
        os.mkdir(folder)
    try:
        site = str(f.R / "site")
        cases = {
            "at the end, a dot": "site.",
            "at the end, a space": "site ",
            "dropped by a step back, a dot": "hop./../site",
            "dropped by a step back, a space": "hop /../site",
            "backslashes": "hop.\\..\\site",
            "absolute, through the received root": f"{f.Rv}\\hop.\\..\\site",
            "absolute, through the resolved root": f"{f.R}\\hop.\\..\\site",
            "rooted": f"{_rooted(f.Rv)}\\hop.\\..\\site",
            "drive-relative, the root's drive": f"{f.X}hop.\\..\\site",
        }
        _check(f, capsys, [Case(name, op, UNRESOLVED, site) for name, op in cases.items()])
    finally:
        for folder in folders:
            os.rmdir(folder)


@WINDOWS_ONLY
def test_windows_out_command_reads_a_rooted_received_root_as_the_repository_root(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    f = _fixture(tmp_path)
    _check(f, capsys, [Case("rooted, the received root", _rooted(f.Rv), ROOT)])
