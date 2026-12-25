"""A layer scaffolded by a released CLI keeps reading as it did for that release. The
layers under fixtures/scaffold-1.5.3/ were written by the published 1.5.3, and
recorded.json holds what that same CLI printed over each of them.

Mirrors packages/sdk/test/released-scaffold.test.ts.
"""

import json
from pathlib import Path

import pytest
from helpers.copytree import copy_tree
from helpers.seeds import init_repository

from leji.cli import main

FAMILY = Path(__file__).resolve().parents[3] / "fixtures" / "scaffold-1.5.3"
RECORDED = json.loads((FAMILY / "recorded.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("layer", ["init", "init-solo", "adopt"])
def test_layer_written_by_1_5_3_validates_and_checks_as_1_5_3_printed(
    layer: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    copy_tree(FAMILY / layer, tmp_path, dirs_exist_ok=True)
    (tmp_path / ".leji-seed").rename(tmp_path / ".leji")
    (tmp_path / ".leji" / "gitignore").rename(tmp_path / ".leji" / ".gitignore")
    init_repository(tmp_path)
    for command in ("validate --json", "index --check"):
        code = main([*command.split(" "), "--root", str(tmp_path)])
        printed = capsys.readouterr()
        got = {"exit": code, "stdout": printed.out, "stderr": printed.err}
        want = RECORDED["layers"][layer]["output"][command]
        assert got == want, f"leji {command}"
        # `False == 0` in Python, so a recorded `false` would pass the comparison above.
        assert type(want["exit"]) is int, f"leji {command}: the recorded exit is not an integer"
