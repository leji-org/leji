"""A context layer that one version set up and another wires. fixtures/wired-1.5.3/ holds
the layers, and what ``leji adopt --yes --wire-adapters`` of the released 1.5.3 left of
each, in a checkout with LF and in one with CRLF.

Mirrors packages/sdk/test/across-versions.test.ts.
"""

import hashlib
import json
import os
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest
from helpers.seeds import init_repository

from leji import SDK_VERSION, adopt_layer, init_layer
from leji.cli import main

FIXTURES = Path(__file__).resolve().parents[3] / "fixtures"
RECORDED: dict[str, Any] = json.loads(
    (FIXTURES / "wired-1.5.3" / "recorded.json").read_text(encoding="utf-8")
)
TOPICS = "topics/"
ARCHIVE = "docs/governance/imported-claude.md"
GOVERNANCE_PAGE = "docs/context/governance.md"
GUARDRAILS_PAGE = "docs/context/guardrails.md"
INDEX = "docs/context-index.json"
EOLS = pytest.mark.parametrize("eol", ["LF", "CRLF"])

Files = dict[str, str]


def files_in(directory: Path) -> Files:
    """Every file under ``directory`` with its text, but git's own and leji's private
    folder, which no checkout has."""
    out: Files = {}
    for at, folders, names in os.walk(directory):
        if Path(at) == directory:
            folders[:] = [name for name in folders if name not in (".git", ".leji", ".leji-seed")]
        for name in names:
            entry = Path(at) / name
            out[entry.relative_to(directory).as_posix()] = entry.read_bytes().decode("utf-8")
    return out


def put(directory: Path, files: Files) -> None:
    for rel, text in files.items():
        at = directory / rel
        at.parent.mkdir(parents=True, exist_ok=True)
        at.write_bytes(text.encode("utf-8"))


def layer_files(layer: str) -> Files:
    """The files of a recorded layer: its own, over those of the layer it is told apart
    from."""
    own = RECORDED["layers"].get(layer)
    if own is None:
        return files_in(FIXTURES / layer)
    files = {**(layer_files(own["over"]) if "over" in own else {}), **own["files"]}
    return {rel: text for rel, text in files.items() if rel not in own.get("without", [])}


def checkout(at: Path, wired: dict[str, Any], eol: str) -> Path:
    """A checkout of the layer, with the entrypoint a team added to it."""
    files = layer_files(wired["layer"])
    if "adds" in wired:
        files[wired["adds"]] = RECORDED["entrypoints"][wired["adds"]]
    if eol == "CRLF":
        files = {rel: text.replace("\n", "\r\n") for rel, text in files.items()}
    put(at, files)
    init_repository(at)
    return at


def wired_files(wired: dict[str, Any], eol: str) -> Files:
    """The files 1.5.3 wrote over that checkout."""
    return {**wired["files"], **(wired["crlf"] if eol == "CRLF" else {})}


def index_version(files: Files) -> str:
    version: str = json.loads(files[INDEX])["generator"]["version"]
    return version


def by_this_version(files: Files) -> Files:
    """The files with the recorded index under the version that runs here, whose own name
    an index carries."""
    assert index_version(files) == "1.5.3", "the recorded index"
    index = files[INDEX].replace('"version": "1.5.3"', f'"version": "{SDK_VERSION}"')
    return {**files, INDEX: index}


def ends_here(before: Files, wired: dict[str, Any], eol: str) -> Files:
    """What this version leaves of a checkout: the files as 1.5.3 left them, and its own
    version in the index where the wire step writes one."""
    files = {**before, **wired_files(wired, eol)}
    return by_this_version(files) if INDEX in wired["files"] else files


def undated(files: Files) -> Files:
    """The files without the dates of the run that wrote the index."""
    index = re.sub(r'"(generatedAt|lastModified)": "[^"]*"', r'"\1": ""', files[INDEX])
    return {**files, INDEX: index}


def leji(capsys: pytest.CaptureFixture[str], *argv: str) -> str:
    capsys.readouterr()
    code = main(list(argv))
    printed = capsys.readouterr()
    assert code == 0, f"leji {' '.join(argv)}: {printed.out}{printed.err}"
    return printed.out


def wire(capsys: pytest.CaptureFixture[str], directory: Path) -> str:
    return leji(capsys, "adopt", "--dir", str(directory), "--yes", "--wire-adapters")


def assert_wired(
    capsys: pytest.CaptureFixture[str], directory: Path, wired: dict[str, Any]
) -> None:
    """One archive for each entrypoint, in the index; one governance page; both checks
    pass."""
    layer = wired["layer"]
    files = files_in(directory)
    archives = sorted(rel for rel in files if rel.startswith("docs/governance/imported-"))
    imported = ["docs/governance/imported-agents.md"] if "/adopt" in layer else []
    assert archives == [*imported, *([ARCHIVE] if "adds" in wired else [])], layer
    entries = json.loads(files[INDEX])["entries"]
    governance = {entry["path"] for entry in entries if entry["category"] == "governance"}
    assert governance >= set(archives), layer
    page = GUARDRAILS_PAGE if layer.startswith(TOPICS) else GOVERNANCE_PAGE
    manifest = json.loads(files["leji.json"])
    assert manifest["categories"]["governance"] == {"indexes": [page]}, layer
    assert [rel for rel in files if re.match("docs/context/(governance|guardrails)", rel)] == [page]
    assert len(manifest["vendorAdapters"]) == len(archives), layer
    leji(capsys, "validate", "--root", str(directory))
    leji(capsys, "index", "--check", "--root", str(directory))


@EOLS
def test_across_versions_a_layer_1_5_3_set_up_is_wired_as_1_5_3_wires_it(
    eol: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cases = [wired for wired in RECORDED["wired"] if not wired["layer"].startswith(TOPICS)]
    assert len(cases) == 6
    for n, wired in enumerate(cases):
        directory = checkout(tmp_path / str(n), wired, eol)
        before = files_in(directory)
        wire(capsys, directory)
        assert undated(files_in(directory)) == undated(ends_here(before, wired, eol))
        assert_wired(capsys, directory, wired)


@EOLS
def test_across_versions_a_wire_step_1_5_3_left_after_its_archive_or_its_page_is_finished_as_1_5_3_finishes_it(
    eol: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cases = [w for w in RECORDED["wired"] if not w["layer"].startswith(TOPICS) and "adds" in w]
    assert len(cases) == 4
    for n, wired in enumerate(cases):
        # A layer 1.5.3 adopted has its governance page, so its wire step writes none.
        adopted = "/adopt" in wired["layer"]
        assert (GOVERNANCE_PAGE in wired["files"]) is not adopted, wired["layer"]
        for written in [[ARCHIVE]] if adopted else [[ARCHIVE], [ARCHIVE, GOVERNANCE_PAGE]]:
            directory = checkout(tmp_path / f"{n}-{len(written)}", wired, eol)
            before = files_in(directory)
            left = wired_files(wired, eol)
            put(directory, {rel: left[rel] for rel in written})
            wire(capsys, directory)
            ends = undated(ends_here(before, wired, eol))
            assert undated(files_in(directory)) == ends, written[-1]
            assert_wired(capsys, directory, wired)


@EOLS
def test_across_versions_a_layer_with_topic_pages_that_1_5_3_wired_passes_its_checks(
    eol: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cases = [wired for wired in RECORDED["wired"] if wired["layer"].startswith(TOPICS)]
    assert len(cases) == 6
    for n, wired in enumerate(cases):
        directory = checkout(tmp_path / str(n), wired, eol)
        page = files_in(directory)[GUARDRAILS_PAGE]
        put(directory, wired_files(wired, eol))
        left = files_in(directory)
        assert index_version(left) == "1.5.3", "the recorded index stands"
        assert left[GUARDRAILS_PAGE] == page, "the Guardrails page keeps its bytes"
        assert_wired(capsys, directory, wired)
        assert "nothing to wire" in wire(capsys, directory)
        assert files_in(directory) == left, "a second wire step changes nothing"


def between_runs(files: Files, days: list[str]) -> Files:
    """The files of a new layer without what tells two runs apart, and nothing else: each of
    the run's ``days`` where a file holds it, the time in the index's generatedAt, and the
    hash the index holds of a document with such a day, once it is seen to be that
    document's. A file that holds what stands for one of them here would pass for a file
    that holds a date."""
    for rel, text in files.items():
        for mark in ("<day>", "<time>", "<hash>"):
            assert mark not in text, f"{rel} holds {mark}"
    index = files[INDEX]
    for entry in json.loads(index)["entries"]:
        text = files[entry["path"]]
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
        assert entry["contentHash"] == f"sha256:{digest}", entry["path"]
        if any(day in text for day in days):
            index = index.replace(entry["contentHash"], "<hash>")
    index = re.sub(r'("generatedAt": "[0-9-]{10})T[0-9:.]+Z"', r'\1T<time>"', index)
    out = {**files, INDEX: index}
    for day in days:
        out = {rel: text.replace(day, "<day>") for rel, text in out.items()}
    return out


def test_across_versions_a_new_layer_is_file_for_file_the_one_1_5_3_was_run_over(
    tmp_path: Path,
) -> None:
    layers = [name for name in RECORDED["layers"] if name.startswith(TOPICS)]
    assert len(layers) == 4
    for n, layer in enumerate(layers):
        # The folder and the git identity of the recorded run, which name the layer and its owner.
        directory = tmp_path / str(n) / "acme-billing"
        directory.mkdir(parents=True)
        # Git here reads the settings and the ignore list of an empty home, not the user's.
        home = directory.parent
        env = {
            **os.environ,
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home),
            "GIT_CONFIG_GLOBAL": str(home / "gitconfig"),
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        (home / "gitconfig").touch()

        def git(*args: str, cwd: Path = directory, env: dict[str, str] = env) -> None:
            subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True)

        git("init", "-q")
        git("config", "user.name", "Acme Platform Team")
        git("config", "user.email", "platform@acme.example")
        mode = "solo" if layer.endswith("-solo") else "team"
        days = [datetime.now(timezone.utc).date().isoformat()]
        if "/adopt" in layer:
            put(directory, {"AGENTS.md": RECORDED["entrypoints"]["AGENTS.md"]})
            git("add", "-A")
            git("commit", "-qm", "start")
            adopt_layer(str(directory), yes=True, mode=mode)
        else:
            init_layer(str(directory), yes=True, mode=mode)
        days.append(datetime.now(timezone.utc).date().isoformat())
        want = layer_files(layer)
        recorded_day = json.loads(want[INDEX])["generatedAt"][:10]
        got = between_runs(files_in(directory), days)
        assert got == between_runs(by_this_version(want), [recorded_day]), layer
