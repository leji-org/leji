"""Generating the viewer writes in ``.leji/viewer/`` and in no other folder, whatever links
stand in the repository. A viewer folder that is somewhere else ends the run before a byte
is written; a link below it that leads out keeps that one file from being written. Each
refusal is read by its rule and its whole message, and the tree is compared before and
after. The Node and Go CLIs run the same cases.

Mirrors packages/sdk/test/viewer-folder.test.ts.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from helpers.copytree import copy_tree
from helpers.snapshot import snapshot_tree

from leji.cli import main

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures" / "valid-unified-leji-fresh"

#: Every command that generates the viewer and ends, the export to the folder an earlier
#: export stands in among them.
COMMANDS = [["viewer"], ["viewer", "build", "--out", "site"], ["export", "--out", "site"]]


@pytest.fixture
def command(capsys: pytest.CaptureFixture[str]) -> Callable[..., tuple[int, list[dict[str, Any]]]]:
    """One command under --json: its exit code and its error findings."""

    def run(directory: Path, *args: str) -> tuple[int, list[dict[str, Any]]]:
        capsys.readouterr()
        code = main([*args, "--json", "--root", str(directory)])
        findings = json.loads(capsys.readouterr().out)["findings"]
        return code, [f for f in findings if f["severity"] == "error"]

    return run


@pytest.fixture
def layer(tmp_path: Path, command: Callable[..., Any]) -> Callable[[str], Path]:
    """A layer with an earlier export at ``site``, a folder ``team/`` with pages of its
    own, and no ``.leji/``."""

    def make(name: str = "base") -> Path:
        directory = tmp_path.resolve() / name / "repo"
        copy_tree(FIXTURE, directory)
        assert command(directory, "export", "--out", "site") == (0, []), "the earlier export"
        shutil.rmtree(directory / ".leji")
        (directory / "docs" / "overview.md").unlink()
        put(directory, "site/content/earlier.md", "from the earlier export\n")
        put(directory, "team/index.html", "a page of the team\n")
        put(directory, "team/viewer/index.html", "another page of the team\n")
        return directory

    return make


def put(directory: Path, rel: str, body: str) -> None:
    at = directory / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_bytes(body.encode())


def link(directory: Path, rel: str, target: str) -> None:
    at = directory / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.symlink_to(target)


def refused(why: str) -> list[dict[str, Any]]:
    return [
        {
            "rule": "viewer-target-refused",
            "severity": "error",
            "path": ".leji/viewer",
            "message": f"refusing to generate the viewer: .leji/viewer/ {why}; remove the symlink",
        }
    ]


def _an_empty_folder(directory: Path) -> None:
    (directory / "empty").mkdir()
    link(directory, ".leji/viewer", "../empty")


def _through_two_links(directory: Path) -> None:
    link(directory, "hop", "team")
    link(directory, ".leji/viewer", "../hop")


@pytest.mark.parametrize(
    "plant",
    [
        pytest.param(lambda d: link(d, ".leji/viewer", "../team"), id="a-folder-with-a-page"),
        pytest.param(_an_empty_folder, id="an-empty-folder"),
        pytest.param(_through_two_links, id="a-folder-through-two-links"),
        pytest.param(lambda d: link(d, ".leji/viewer", "../nowhere"), id="nothing"),
        pytest.param(lambda d: link(d, ".leji", "team"), id="leji-itself-the-link"),
    ],
)
def test_viewer_folder_linked_elsewhere_is_refused_and_nothing_is_written(
    plant: Callable[[Path], None],
    layer: Callable[..., Path],
    command: Callable[..., Any],
) -> None:
    directory = layer()
    plant(directory)
    before = snapshot_tree(directory)
    for args in COMMANDS:
        assert command(directory, *args) == (1, refused("resolves outside .leji/viewer/")), args
        assert snapshot_tree(directory) == before, args


def test_viewer_folder_no_server_starts_for_one_that_is_somewhere_else(
    layer: Callable[..., Path],
) -> None:
    directory = layer()
    link(directory, ".leji/viewer", "../team")
    before = snapshot_tree(directory)
    argv = ["viewer", "serve", "--port", "0", "--root", str(directory)]
    r = subprocess.run(
        [sys.executable, "-m", "leji.cli", *argv],
        capture_output=True,
        encoding="utf-8",
        timeout=60,
        check=False,
    )
    message = refused("resolves outside .leji/viewer/")[0]["message"]
    assert (r.returncode, r.stdout + r.stderr) == (
        1,
        f"error   viewer-target-refused .leji/viewer: {message}\nfailed (1 error, 0 warnings)\n",
    )
    assert snapshot_tree(directory) == before


def outside(rel: str) -> dict[str, Any]:
    """The error of a generated file whose place is outside the viewer folder."""
    return {
        "rule": "artifact-parse",
        "severity": "error",
        "path": rel,
        "message": f"viewer path {rel} resolves outside .leji/viewer/",
    }


def beside_the_viewer(directory: Path) -> list[str]:
    """The tree without ``.leji/`` and without the page the viewer may add to the
    content."""
    return [
        line
        for line in snapshot_tree(directory)
        if not line.startswith((".leji/", "docs/overview.md\t"))
    ]


def test_viewer_folder_a_linked_assets_folder_outside_it_gets_no_asset(
    layer: Callable[..., Path], command: Callable[..., Any]
) -> None:
    plain = layer("plain")
    assert command(plain, "viewer") == (0, [])
    assets = sorted(os.listdir(plain / ".leji" / "viewer" / "assets"))
    assert "docsify.min.js" in assets
    directory = layer()
    put(directory, "team/docsify.min.js", "a script of the team\n")
    link(directory, ".leji/viewer/assets", "../../team")
    before = beside_the_viewer(directory)
    for args in COMMANDS:
        code, errors = command(directory, *args)
        assert code == 1, args
        assert sorted(errors, key=lambda f: f["path"]) == [
            outside(f".leji/viewer/assets/{name}") for name in assets
        ], args
        assert beside_the_viewer(directory) == before, args


@pytest.mark.parametrize("target", ["team/index.html", "team/new.html"])
def test_viewer_folder_a_generated_file_linked_outside_it_is_not_written(
    target: str, layer: Callable[..., Path], command: Callable[..., Any]
) -> None:
    directory = layer()
    link(directory, ".leji/viewer/index.html", f"../../{target}")
    before = beside_the_viewer(directory)
    for args in COMMANDS:
        assert command(directory, *args) == (1, [outside(".leji/viewer/index.html")]), args
        assert beside_the_viewer(directory) == before, args


def test_viewer_folder_a_first_run_a_second_one_and_links_inside_it_are_generated(
    layer: Callable[..., Path], command: Callable[..., Any]
) -> None:
    plain = layer("plain")
    assert command(plain, "viewer") == (0, []), "the first run"
    first = snapshot_tree(plain)
    assert command(plain, "viewer") == (0, []), "the second run"
    assert snapshot_tree(plain) == first

    directory = layer()
    put(directory, ".leji/viewer/alternate.html", "an earlier page\n")
    (directory / ".leji" / "viewer" / "vendor").mkdir()
    link(directory, ".leji/viewer/index.html", "alternate.html")
    link(directory, ".leji/viewer/_sidebar.md", "sidebar.md")
    link(directory, ".leji/viewer/assets", "vendor")
    assert command(directory, "viewer") == (0, []), "the links inside"
    linked, generated = directory / ".leji" / "viewer", plain / ".leji" / "viewer"
    for name in ("index.html", "_sidebar.md", "assets"):
        assert (linked / name).is_symlink(), f"{name} is still the link"
    assert (linked / "alternate.html").read_bytes() == (generated / "index.html").read_bytes()
    assert (linked / "sidebar.md").read_bytes() == (generated / "_sidebar.md").read_bytes()
    assert snapshot_tree(linked / "vendor") == snapshot_tree(generated / "assets")


@pytest.mark.parametrize(
    ("why", "target"),
    [
        ("resolves outside the repository", "../../away"),
        ("cannot be resolved (permission or I/O error)", "viewer"),
        ("resolves into .leji/work (private)", "work/chrome"),
    ],
)
def test_viewer_folder_the_three_other_refusals_keep_their_words(
    why: str, target: str, layer: Callable[..., Path], command: Callable[..., Any]
) -> None:
    directory = layer()
    (directory.parent / "away").mkdir()
    put(directory, ".leji/work/chrome/index.html", "a private page\n")
    link(directory, ".leji/viewer", target)
    before = snapshot_tree(directory.parent)
    for args in COMMANDS:
        assert command(directory, *args) == (1, refused(why)), args
        assert snapshot_tree(directory.parent) == before, args
