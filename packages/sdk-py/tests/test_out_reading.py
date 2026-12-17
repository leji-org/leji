"""How ``leji export --out`` is read on Windows, pinned on every platform through Python's
own Windows path rules: ``build_viewer`` keeps an absolute ``--out`` as typed and joins any
other under the root, each cleaned, and on Windows ``Path`` and ``os.path`` are
``PureWindowsPath`` and ``ntpath``. The Node and Go CLIs are held to the same reading, and
their tables carry the same operands.

Mirrors packages/sdk/test/out-reading.test.ts.
"""

from __future__ import annotations

import ast
import ntpath
from pathlib import Path, PureWindowsPath

import pytest

import leji

EXPORT_SRC = Path(leji.__file__).parent / "export_cmd.py"

REPO = "C:\\repo"
SHARE = "\\\\server\\share\\repo"

#: Root, operand, and the path the export forms from them: the operand set, then the
#: neighbours whose reading follows from the same rules.
READINGS = [
    (REPO, "\\x", "C:\\x"),
    (REPO, "/x", "C:\\x"),
    (REPO, "\\repo\\hop\\..\\site", "C:\\repo\\site"),
    (REPO, "C:x", "C:\\repo\\x"),
    (REPO, "c:x", "c:\\repo\\x"),
    (REPO, "D:x", "D:x"),
    (REPO, "\\\\server\\share\\x", "\\\\server\\share\\x"),
    (REPO, "C:\\repo\\x", "C:\\repo\\x"),
    (REPO, "C:/repo/x", "C:\\repo\\x"),
    (REPO, "\\\\?\\C:\\repo\\x", "\\\\?\\C:\\repo\\x"),
    (REPO, "C:", REPO),
    (REPO, "C:.", REPO),
    (REPO, "C:..\\x", "C:\\x"),
    (REPO, "\\", "C:\\"),
    (REPO, "\\repo", REPO),
    (SHARE, "\\x", "\\\\server\\share\\x"),
    (SHARE, "C:x", "C:x"),
    (SHARE, "\\repo\\site", "\\\\server\\share\\repo\\site"),
]


def _reading(root: str, op: str) -> str:
    """The requested path as ``build_viewer`` forms it, under the Windows rules."""
    if PureWindowsPath(op).is_absolute():
        return ntpath.normpath(op)
    return ntpath.normpath(ntpath.join(root, op))


@pytest.mark.parametrize(("root", "op", "expected"), READINGS)
def test_out_reading_gives_the_path_the_windows_rules_give(
    root: str, op: str, expected: str
) -> None:
    assert _reading(root, op) == expected


def test_out_reading_a_drive_relative_operand_on_another_drive_keeps_its_own_drive() -> None:
    assert _reading(REPO, "D:x") == "D:x"
    assert PureWindowsPath("D:x").drive != PureWindowsPath(REPO).drive


def test_out_reading_the_rebase_takes_every_requested_path() -> None:
    tree = ast.parse(EXPORT_SRC.read_text(encoding="utf-8"))
    fn = next(
        n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "build_viewer"
    )
    # Each is a statement of the function body itself, so no test on the operand stands
    # around the rebase: it reads whatever requested path either arm or the default gave.
    body = [ast.unparse(s) for s in fn.body]
    forming = body.index(
        "if out_rel is None:\n    requested = str(dist_abs)\n"
        "elif Path(out_rel).is_absolute():\n    requested = os.path.normpath(out_rel)\n"
        "else:\n    requested = os.path.normpath(os.path.join(root_abs, out_rel))"
    )
    rebase = body.index(
        "if requested == received:\n    requested_out = root_abs\n"
        "elif requested.startswith(received + os.sep):\n"
        "    requested_out = root_abs / requested[len(received) + 1:]\n"
        "else:\n    requested_out = Path(requested)"
    )
    assert forming < body.index("received = os.path.abspath(root)") < rebase
    assert "out_rel" not in body[rebase], "the rebase tests the requested path only"
