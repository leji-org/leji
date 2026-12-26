"""``leji adopt --wire-adapters`` never rewrites, through a link, a file that is not itself
an agent entrypoint: it leaves the entrypoint, says so in one line, and does not claim the
layer is core-conformant. The adopting run and the later run follow one rule.

Mirrors packages/sdk/test/linked-entrypoint.test.ts.
"""

import dataclasses
import errno
import importlib
import itertools
import json
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest

from leji import AdoptResult, adapter_content, adopt_layer, init_cmd, load_manifest, validate_layer
from leji.cli import main
from leji.detect import short_adapter_content
from leji.init_cmd import InitPathError, entering_adopted

WINDOWS = os.name == "nt"
RUNS = pytest.mark.parametrize("which", ["adopting", "later"])

BOOT = "docs/boot-profile.md"
REDIRECT = adapter_content(BOOT)
DOCUMENT = "# Our invariants\n\nEvery invoice is immutable.\n"
COPILOT = ".github/copilot-instructions.md"
DONE = "Every vendor entrypoint already redirects to the boot profile; nothing to wire."


def write(directory: Path, rel: str, text: str) -> None:
    at = directory / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_bytes(text.encode("utf-8"))


def read(directory: Path, rel: str) -> str:
    return (directory / rel).read_bytes().decode("utf-8")


def link(target: str, at: Path) -> None:
    """Make a link with this target text, in the place of a file that stands there, or skip
    the test where the platform refuses."""
    at.parent.mkdir(parents=True, exist_ok=True)
    at.unlink(missing_ok=True)
    try:
        at.symlink_to(target, target_is_directory=(at.parent / target).is_dir())
    except OSError:
        pytest.skip("this platform cannot make the link")


def repo(at: Path, which: str, files: dict[str, str], links: dict[str, str] | None = None) -> Path:
    """A repository as each run meets it: ``files`` and ``links`` (name to target text)
    alone for the adopting run, and beside a layer that already stands for the later."""
    at.mkdir(parents=True)
    if which == "later":
        adopt_layer(str(at), yes=True)
    for rel, text in files.items():
        write(at, rel, text)
    for rel, target in (links or {}).items():
        link(target, at / rel)
    return at


def can_look_up(at: Path) -> bool:
    """Whether a lookup of ``at`` succeeds."""
    try:
        os.lstat(at)
    except OSError:
        return False
    return True


def tree(directory: Path) -> dict[str, str]:
    """Every entry under ``directory``: a file by its bytes, one character each, a link by its
    target, and a folder."""
    out: dict[str, str] = {}
    for at, folders, names in os.walk(directory):
        for name in [*folders, *names]:
            entry = Path(at) / name
            rel = entry.relative_to(directory).as_posix()
            if entry.is_symlink():
                out[rel] = f"-> {os.readlink(entry)}"
            elif entry.is_file():
                out[rel] = entry.read_bytes().decode("latin-1")
            elif entry.is_dir():
                out[f"{rel}/"] = "a folder"
    return out


def leji(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    """The CLI in this process: its status and its two streams."""
    capsys.readouterr()
    code = main(list(argv))
    printed = capsys.readouterr()
    return code, printed.out, printed.err


def wire(directory: Path, dry_run: bool = False) -> AdoptResult:
    return adopt_layer(str(directory), yes=True, wire_adapters=True, dry_run=dry_run)


def line_for(rel: str, document: str) -> str:
    return (
        f"{rel} leads through a link to {document}, so leji does not convert it. To wire it, "
        f"replace the link so that {rel} is a file of its own, then run leji adopt "
        "--wire-adapters in this repository."
    )


def not_yet(*names: str) -> str:
    return (
        f"The layer is not yet core-conformant: {', '.join(names)} "
        f"{'does' if len(names) == 1 else 'do'} not redirect to the boot profile."
    )


def errors_in(directory: Path) -> list[str]:
    return [
        f"{f.rule} {f.path}"
        for f in validate_layer(str(directory)).findings
        if f.severity == "error"
    ]


def unredirected(*rels: str) -> list[str]:
    return [f"vendor-adapter-redirect {rel}" for rel in rels]


def archives(directory: Path) -> list[str]:
    return sorted(p.name for p in (directory / "docs" / "governance").glob("imported-*"))


def link_lines(result: AdoptResult) -> list[str]:
    """The lines a run gives about entrypoints, without the ones about standing folders."""
    return [line for line in result.notices if "leads through a link" in line]


def manifest_of(directory: Path) -> dict[str, Any]:
    manifest = load_manifest(str(directory)).manifest
    assert manifest is not None
    return dict(manifest)


def declare(directory: Path, *rels: str) -> None:
    """List ``rels`` in ``vendorAdapters``."""
    manifest = {**json.loads(read(directory, "leji.json")), "vendorAdapters": list(rels)}
    write(directory, "leji.json", json.dumps(manifest, indent=2) + "\n")


# --- an entrypoint that leads to a document is left ---

LEFT = {
    "a link to a document": (
        # One the layer governs, where the layer stands first.
        {"docs/engineering/invariants.md": DOCUMENT},
        {"CLAUDE.md": "docs/engineering/invariants.md"},
        {"CLAUDE.md": "docs/engineering/invariants.md"},
    ),
    "a linked folder on the path": (
        {"shared/github/copilot-instructions.md": DOCUMENT},
        {".github": "shared/github"},
        {COPILOT: "shared/github/copilot-instructions.md"},
    ),
    "a chain that ends at a document": (
        {"docs/system/invariants.md": DOCUMENT},
        {"notes.md": "docs/system/invariants.md", "CLAUDE.md": "notes.md"},
        {"CLAUDE.md": "docs/system/invariants.md"},
    ),
    "a chain through another entrypoint that is itself a link": (
        {"docs/system/invariants.md": DOCUMENT},
        {"GEMINI.md": "docs/system/invariants.md", "CLAUDE.md": "GEMINI.md"},
        {"CLAUDE.md": "docs/system/invariants.md", "GEMINI.md": "docs/system/invariants.md"},
    ),
}


@RUNS
@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("case", LEFT)
def test_linked_entrypoint_to_a_document_is_left(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], case: str, dry_run: bool, which: str
) -> None:
    files, links, left = LEFT[case]
    names = list(left)
    lines = [line_for(rel, document) for rel, document in left.items()]
    directory = repo(tmp_path / "one", which, files, links)
    before = tree(directory)
    result = wire(directory, dry_run)
    assert link_lines(result) == lines
    assert (result.wired, result.left_linked, result.draft) == ([], names, True)
    assert "vendorAdapters" not in result.manifest
    now = tree(directory)
    assert {rel: now.get(rel) for rel in before} == before
    if dry_run or which == "later":
        assert now == before
        assert result.written == []
    else:
        assert len(archives(directory)) == len(names)
        for name in archives(directory):
            assert DOCUMENT in read(directory, f"docs/governance/{name}")
    if not dry_run:
        assert errors_in(directory) == unredirected(*names)

    again = repo(tmp_path / "two", which, files, links)
    flags = ["--dry-run"] if dry_run else []
    code, out, err = leji(capsys, "adopt", "--dir", str(again), "--yes", "--wire-adapters", *flags)
    assert code == 0, err
    printed = out.split("\n")
    assert [printed.count(line) for line in lines] == [1] * len(lines)
    assert (not_yet(*names) in printed) is not dry_run
    for claim in ("Finish with", "should now be core-conformant", "already redirects"):
        assert claim not in out


def test_linked_entrypoint_a_standing_declaration_stays_and_permits_nothing_through_a_link(
    tmp_path: Path,
) -> None:
    # The second declared file is itself a link, so it is no entrypoint read through no link.
    directory = repo(
        tmp_path / "r",
        "later",
        {"docs/handbook.md": DOCUMENT},
        {"team.md": "docs/handbook.md", "CLAUDE.md": "team.md"},
    )
    declare(directory, "CLAUDE.md", "team.md")
    before = tree(directory)
    result = wire(directory)
    assert result.notices == [line_for("CLAUDE.md", "docs/handbook.md")]
    assert result.manifest["vendorAdapters"] == ["CLAUDE.md", "team.md"]
    assert tree(directory) == before


@RUNS
def test_linked_entrypoint_a_document_that_names_the_boot_profile_is_left_and_no_draft(
    tmp_path: Path, which: str
) -> None:
    text = f"# Handbook\n\nStart at {BOOT}.\n"
    directory = repo(
        tmp_path / "r", which, {"docs/handbook.md": text}, {"CLAUDE.md": "docs/handbook.md"}
    )
    result = wire(directory)
    assert result.notices == [line_for("CLAUDE.md", "docs/handbook.md")]
    assert (result.left_linked, result.draft) == (["CLAUDE.md"], False)
    assert read(directory, "docs/handbook.md") == text
    assert errors_in(directory) == []
    closing = entering_adopted(result)
    assert "not yet core-conformant" not in closing and "NOT yet" not in closing
    if which == "later":
        assert closing == DONE


@RUNS
@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("text", [REDIRECT, short_adapter_content(BOOT)])
def test_linked_entrypoint_a_document_that_is_already_the_redirect_is_left_with_no_line(
    tmp_path: Path, text: str, dry_run: bool, which: str
) -> None:
    directory = repo(
        tmp_path / "r", which, {"team/pointer.md": text}, {"CLAUDE.md": "team/pointer.md"}
    )
    before = tree(directory)
    result = wire(directory, dry_run)
    assert (result.notices, result.wired, result.left_linked) == ([], [], [])
    assert not result.draft
    assert "vendorAdapters" not in result.manifest
    assert "overwrite" not in [entry.status for entry in result.plan], "no conversion is planned"
    assert archives(directory) == []
    now = tree(directory)
    assert {rel: now.get(rel) for rel in before} == before
    if dry_run or which == "later":
        assert now == before
    if which == "later":
        assert entering_adopted(result) == DONE
    if not dry_run:
        assert errors_in(directory) == []


def test_linked_entrypoint_without_wire_adapters_the_adopting_run_says_nothing_of_the_link(
    tmp_path: Path,
) -> None:
    directory = repo(
        tmp_path / "r",
        "adopting",
        {"docs/handbook.md": DOCUMENT},
        {"CLAUDE.md": "docs/handbook.md"},
    )
    result = adopt_layer(str(directory), yes=True)
    assert (result.notices, result.left_linked, result.draft) == ([], [], True)
    closing = entering_adopted(result)
    assert "Migrated CLAUDE.md into docs/governance/ (originals untouched); refine" in closing
    assert "Finish with:\n\n   leji adopt --wire-adapters   #" in closing
    with pytest.raises(Exception, match=r"leji\.json already exists here"):
        adopt_layer(str(directory), yes=True)
    assert wire(directory).notices == [line_for("CLAUDE.md", "docs/handbook.md")]
    assert read(directory, "docs/handbook.md") == DOCUMENT


# --- a link to another entrypoint is converted ---


@RUNS
@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize(
    "links", [{"CLAUDE.md": "AGENTS.md"}, {"hop.md": "AGENTS.md", "CLAUDE.md": "hop.md"}]
)
@pytest.mark.parametrize("text", ["Ask before a deploy.\n", short_adapter_content(BOOT), ""])
def test_linked_entrypoint_to_a_known_entrypoint_is_converted(
    tmp_path: Path, text: str, links: dict[str, str], dry_run: bool, which: str
) -> None:
    directory = repo(tmp_path / "r", which, {"AGENTS.md": text}, links)
    result = wire(directory, dry_run)
    assert result.wired == ["CLAUDE.md", "AGENTS.md"]
    assert (result.notices, result.left_linked, result.draft) == ([], [], False)
    assert result.manifest["vendorAdapters"] == ["CLAUDE.md", "AGENTS.md"]
    assert read(directory, "AGENTS.md") == (text if dry_run else REDIRECT)
    assert os.readlink(directory / "CLAUDE.md") == links["CLAUDE.md"]
    if not dry_run:
        assert len(archives(directory)) == (2 if text.startswith("Ask") else 0)
        assert errors_in(directory) == []


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("declared", [True, False])
def test_linked_entrypoint_to_a_declared_file_is_converted(
    tmp_path: Path, declared: bool, dry_run: bool
) -> None:
    directory = repo(
        tmp_path / "r",
        "later",
        {"team/agents.md": "Ask first.\n"},
        {"CLAUDE.md": "team/agents.md"},
    )
    if declared:
        declare(directory, "team/agents.md")
    before = tree(directory)
    result = wire(directory, dry_run)
    assert result.wired == (["CLAUDE.md"] if declared else [])
    assert result.notices == ([] if declared else [line_for("CLAUDE.md", "team/agents.md")])
    assert result.manifest.get("vendorAdapters") == (
        ["team/agents.md", "CLAUDE.md"] if declared else None
    )
    if dry_run:
        assert tree(directory) == before
        return
    assert read(directory, "team/agents.md") == (REDIRECT if declared else "Ask first.\n")
    assert manifest_of(directory).get("vendorAdapters") == (
        ["team/agents.md", "CLAUDE.md"] if declared else None
    )
    assert errors_in(directory) == ([] if declared else unredirected("CLAUDE.md"))


@pytest.mark.skipif(
    WINDOWS or not hasattr(os, "getuid") or os.getuid() == 0, reason="this account reads any file"
)
def test_linked_entrypoint_a_declared_file_that_cannot_be_read_permits_nothing(
    tmp_path: Path,
) -> None:
    directory = repo(
        tmp_path / "r",
        "later",
        {"docs/handbook.md": DOCUMENT, "team/agents.md": ""},
        {"CLAUDE.md": "docs/handbook.md"},
    )
    declare(directory, "team/agents.md")
    (directory / "team" / "agents.md").chmod(0o000)
    assert wire(directory).notices == [line_for("CLAUDE.md", "docs/handbook.md")]
    assert read(directory, "docs/handbook.md") == DOCUMENT


def test_linked_entrypoint_a_declared_path_with_a_null_character_permits_nothing(
    tmp_path: Path,
) -> None:
    directory = repo(
        tmp_path / "r", "later", {"docs/handbook.md": DOCUMENT}, {"CLAUDE.md": "docs/handbook.md"}
    )
    declare(directory, "team\0/agents.md")
    assert wire(directory).notices == [line_for("CLAUDE.md", "docs/handbook.md")]
    assert read(directory, "docs/handbook.md") == DOCUMENT


def changes_after_the_first_load(
    monkeypatch: pytest.MonkeyPatch, directory: Path, then: str | None
) -> list[str]:
    """leji.json holds ``then``, or is gone where that is None, from right after its first
    load on, so the verified read that follows finds that. Gives the roots it was loaded
    from, one for each load."""
    loads: list[str] = []

    def load(root: str) -> Any:
        loaded = load_manifest(root)
        if not loads and then is None:
            (directory / "leji.json").unlink()
        elif not loads and then is not None:
            write(directory, "leji.json", then)
        loads.append(root)
        return loaded

    monkeypatch.setattr("leji.init_cmd.load_manifest", load)
    return loads


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("verified", [True, False])
def test_linked_entrypoint_only_the_verified_read_of_the_manifest_says_what_is_declared(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, verified: bool, dry_run: bool
) -> None:
    directory = repo(
        tmp_path / "r", "later", {"team/agents.md": DOCUMENT}, {"CLAUDE.md": "team/agents.md"}
    )
    undeclared = read(directory, "leji.json")
    declare(directory, "team/agents.md")
    declared = read(directory, "leji.json")
    write(directory, "leji.json", undeclared if verified else declared)
    then = declared if verified else undeclared
    loads = changes_after_the_first_load(monkeypatch, directory, then)
    result = wire(directory, dry_run)
    assert len(loads) == 1, "nothing is taken from another load"
    assert result.wired == (["CLAUDE.md"] if verified else [])
    assert result.notices == ([] if verified else [line_for("CLAUDE.md", "team/agents.md")])
    assert read(directory, "team/agents.md") == (REDIRECT if verified and not dry_run else DOCUMENT)
    # The returned manifest is the file's, or under --dry-run what the file would hold.
    listed = ["team/agents.md", "CLAUDE.md"] if verified else None
    assert result.manifest.get("vendorAdapters") == listed
    if dry_run:
        assert read(directory, "leji.json") == then
    else:
        assert result.manifest == load_manifest(str(directory)).manifest


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("links", [{"CLAUDE.md": "docs/handbook.md"}, {}])
@pytest.mark.parametrize(
    ("changed", "tail"),
    [
        pytest.param({"vendorAdapters": ["/docs/handbook.md"]}, "", id="no relative path"),
        pytest.param({"VendorAdapters": ["docs/handbook.md"]}, "", id="another letter case"),
        pytest.param({"vendorAdapters": "docs/handbook.md"}, "", id="no list"),
        pytest.param({"leji": "99.0"}, "", id="spec line"),
        pytest.param({}, ",", id="not JSON"),
    ],
)
def test_linked_entrypoint_a_manifest_the_verified_read_finds_invalid_ends_the_run(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    changed: dict[str, Any],
    tail: str,
    links: dict[str, str],
    dry_run: bool,
) -> None:
    directory = repo(tmp_path / "r", "later", {"docs/handbook.md": DOCUMENT}, links)
    then = json.dumps({**json.loads(read(directory, "leji.json")), **changed}) + tail
    before = tree(directory)
    changes_after_the_first_load(monkeypatch, directory, then)
    with pytest.raises(RuntimeError) as stopped:
        wire(directory, dry_run)
    assert str(stopped.value) == (
        "leji.json is not a readable layer manifest; run `leji validate` for detail"
    )
    assert tree(directory) == {**before, "leji.json": then}


@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_a_manifest_the_verified_read_finds_not_utf_8_ends_the_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dry_run: bool
) -> None:
    """With the decoder's message, as this SDK's manifest loader ends every command."""
    directory = repo(tmp_path / "r", "later", {"CLAUDE.md": "Ask before a deploy.\n"})
    loaded = load_manifest(str(directory))
    raw = (directory / "leji.json").read_bytes()
    (directory / "leji.json").write_bytes(raw.replace(b'"name": "', b'"name": "\xff', 1))
    monkeypatch.setattr("leji.init_cmd.load_manifest", lambda _root: loaded)
    with pytest.raises(UnicodeDecodeError, match="can't decode byte 0xff"):
        wire(directory, dry_run)
    assert read(directory, "CLAUDE.md") == "Ask before a deploy.\n"
    assert archives(directory) == []


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize(
    ("files", "links"),
    [
        pytest.param({}, {}, id="nothing to write"),
        pytest.param(
            {"docs/handbook.md": REDIRECT}, {"CLAUDE.md": "docs/handbook.md"}, id="the redirect"
        ),
        pytest.param(
            {"docs/handbook.md": DOCUMENT}, {"CLAUDE.md": "docs/handbook.md"}, id="one to leave"
        ),
        pytest.param({"CLAUDE.md": "Ask before a deploy.\n"}, {}, id="one to convert"),
    ],
)
def test_linked_entrypoint_a_manifest_gone_by_the_verified_read_ends_the_run(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    files: dict[str, str],
    links: dict[str, str],
    dry_run: bool,
) -> None:
    directory = repo(tmp_path / "r", "later", files, links)
    rest = tree(directory)
    del rest["leji.json"]
    changes_after_the_first_load(monkeypatch, directory, None)
    with pytest.raises(InitPathError) as stopped:
        wire(directory, dry_run)
    assert str(stopped.value) == (
        'refusing to write through a symlink that escapes the target: "leji.json"'
    )
    assert tree(directory) == rest


@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_the_context_root_and_the_boot_profile_come_from_the_verified_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dry_run: bool
) -> None:
    directory = repo(tmp_path / "r", "later", {"CLAUDE.md": "Ask before a deploy.\n"})
    then = read(directory, "leji.json")
    first = {**json.loads(then), "rootPath": "old/", "bootProfilePath": "old/boot.md"}
    write(directory, "leji.json", json.dumps(first))
    assert load_manifest(str(directory)).manifest == first
    changes_after_the_first_load(monkeypatch, directory, then)
    result = wire(directory, dry_run)
    assert result.detected_root == "docs/"
    assert (result.manifest["rootPath"], result.manifest["bootProfilePath"]) == ("docs/", BOOT)
    planned = [e.rel for e in result.plan]
    assert "docs/governance/imported-claude.md" in planned
    assert not [rel for rel in planned if rel.startswith("old/")]
    if not dry_run:
        assert read(directory, "CLAUDE.md") == REDIRECT
        assert result.manifest == load_manifest(str(directory)).manifest
        assert errors_in(directory) == []


@pytest.mark.skipif(
    WINDOWS or (hasattr(os, "getuid") and os.getuid() == 0),
    reason="this account reads any folder",
)
@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_an_archive_folder_that_cannot_be_read_is_named_before_an_uneditable_manifest(
    tmp_path: Path, dry_run: bool
) -> None:
    files = {"CLAUDE.md": "Ask before a deploy.\n", "docs/governance/kept.md": "# Kept\n"}
    directory = repo(tmp_path / "r", "later", files)
    manifest = read(directory, "leji.json")
    write(directory, "leji.json", manifest.replace("{", '{\n  "rootPath": "docs/",', 1))
    before = tree(directory)
    folder = directory / "docs" / "governance"
    folder.chmod(0o000)
    try:
        with pytest.raises(PermissionError):
            wire(directory, dry_run)
    finally:
        folder.chmod(0o755)
    assert tree(directory) == before


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize(
    ("text", "declared", "refused"),
    [
        (DOCUMENT, False, True),
        (short_adapter_content(BOOT), True, True),
        (short_adapter_content(BOOT), False, False),
        (REDIRECT, True, False),
    ],
)
def test_linked_entrypoint_a_manifest_that_cannot_be_edited_ends_the_run_where_one_converts_or_is_left(
    tmp_path: Path, text: str, declared: bool, refused: bool, dry_run: bool
) -> None:
    directory = repo(
        tmp_path / "r", "later", {"team/agents.md": text}, {"CLAUDE.md": "team/agents.md"}
    )
    if declared:
        declare(directory, "team/agents.md")
    manifest = read(directory, "leji.json")
    write(directory, "leji.json", manifest.replace("{", '{\n  "rootPath": "docs/",', 1))
    before = tree(directory)
    if refused:
        with pytest.raises(RuntimeError) as stopped:
            wire(directory, dry_run)
        assert str(stopped.value) == (
            'leji.json: the key "rootPath" appears more than once in the manifest root, so the '
            "manifest cannot be edited in place to record this run; nothing was written"
        )
    else:
        result = wire(directory, dry_run)
        assert (result.notices, result.wired, result.left_linked) == ([], [], [])
        assert entering_adopted(result) == DONE
    assert tree(directory) == before


def test_linked_entrypoint_the_new_result_fields_follow_every_earlier_one() -> None:
    names = [f.name for f in dataclasses.fields(AdoptResult) if not f.kw_only]
    assert names[-2:] == ["left_linked", "left_unredirected"]


# --- one run that leaves one and converts another ---


@RUNS
def test_linked_entrypoint_a_run_that_also_converts_a_plain_one_says_of_each_what_it_did(
    tmp_path: Path, which: str
) -> None:
    files = {"docs/handbook.md": DOCUMENT, "GEMINI.md": "Ask before a deploy.\n"}
    directory = repo(tmp_path / "r", which, files, {"CLAUDE.md": "docs/handbook.md"})
    result = wire(directory)
    assert (result.wired, result.left_linked, result.draft) == (["GEMINI.md"], ["CLAUDE.md"], True)
    assert result.notices == [line_for("CLAUDE.md", "docs/handbook.md")]
    assert read(directory, "docs/handbook.md") == DOCUMENT
    assert os.readlink(directory / "CLAUDE.md") == "docs/handbook.md"
    assert read(directory, "GEMINI.md") == REDIRECT
    assert manifest_of(directory)["vendorAdapters"] == ["GEMINI.md"]
    assert errors_in(directory) == unredirected("CLAUDE.md")
    closing = entering_adopted(result)
    if which == "later":
        assert archives(directory) == ["imported-gemini.md"]
        assert closing.startswith(f"Wired GEMINI.md to redirect to {BOOT}.\n")
        assert closing.endswith(f"\n\n{not_yet('CLAUDE.md')}")
        assert "should now be core-conformant" not in closing
    else:
        assert archives(directory) == ["imported-claude.md", "imported-gemini.md"]
        assert closing.endswith(
            "\n\nMigrated CLAUDE.md, GEMINI.md into docs/governance/ (originals untouched: "
            "CLAUDE.md); refine into the right categories.\n\n"
            "This is an adoption draft: NOT yet core-conformant, because an existing vendor "
            "entrypoint\ndoes not redirect to the boot profile (the spec requires it).\n"
            + not_yet("CLAUDE.md")
        )


def test_linked_entrypoint_a_run_that_converts_every_original_says_none_is_untouched(
    tmp_path: Path,
) -> None:
    result = wire(repo(tmp_path / "r", "adopting", {"CLAUDE.md": "Ask before a deploy.\n"}))
    assert entering_adopted(result).endswith(
        "\n\nMigrated CLAUDE.md into docs/governance/; refine into the right categories."
    )


@RUNS
def test_linked_entrypoint_the_json_document_carries_nothing_of_the_entrypoint_left(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], which: str
) -> None:
    directory = repo(
        tmp_path / "r", which, {"docs/handbook.md": DOCUMENT}, {"CLAUDE.md": "docs/handbook.md"}
    )
    plain = repo(tmp_path / "plain", "adopting", {})
    flags = ["--yes", "--wire-adapters", "--json"]
    code, out, err = leji(capsys, "adopt", "--dir", str(directory), *flags)
    assert code == 0, err
    _, plain_out, _ = leji(capsys, "adopt", "--dir", str(plain), *flags)
    assert list(json.loads(out)) == list(json.loads(plain_out))
    assert "leads through a link" not in out + err
    assert "not yet core-conformant" not in out + err


# --- the context index and a document in one file ---

INDEX = "docs/context-index.json"
HANDBOOK = "docs/handbook.md"
#: An entrypoint to convert, beside the one that is left.
PLAIN = {"GEMINI.md": "Ask before a deploy.\n"}


def over_a_document(document: str, rel: str = "CLAUDE.md") -> str:
    return (
        f'wiring writes the context index to "{INDEX}", and the file there is "{document}", '
        f'the document "{rel}" leads to through a link; '
        "give the index or the document a file of its own and run again; nothing was written"
    )


def cannot_tell(document: str) -> str:
    return (
        f'wiring writes the context index to "{INDEX}", and leji could not tell whether the '
        f'file there is "{document}", the document "CLAUDE.md" leads to through a link; '
        "check that both can be read and run again; nothing was written"
    )


def holds_the_index(directory: Path, rel: str) -> bool:
    """Whether the file at ``rel`` is the index a run generated after it archived
    GEMINI.md."""
    index = json.loads(read(directory, rel))
    paths = [entry["path"] for entry in index["entries"]]
    return "generator" in index and "docs/governance/imported-gemini.md" in paths


CHANGELOG = {
    "schemaVersion": "1.0",
    "entries": [
        {
            "id": "one",
            "date": "2026-01-01",
            "type": "added",
            "summary": "Our first entry.",
            "paths": [HANDBOOK],
        }
    ],
}

STOPS = {
    "a text document": (HANDBOOK, DOCUMENT, {INDEX: "handbook.md"}),
    "the context changelog": (
        "docs/context-changelog.json",
        json.dumps(CHANGELOG, indent=2) + "\n",
        {INDEX: "context-changelog.json"},
    ),
    "a JSON file that holds entries alone": (
        "team.json",
        '{"entries":[],"notes":"Ours."}\n',
        {INDEX: "../team.json"},
    ),
    "a JSON file that names no generator": (
        "team.json",
        '{"generatedAt":"2026-01-01","entries":[]}\n',
        {INDEX: "../team.json"},
    ),
    "a JSON file that does not say when it was generated": (
        "team.json",
        '{"generator":"Ours.","entries":[]}\n',
        {INDEX: "../team.json"},
    ),
    "a document at the end of two links": (
        HANDBOOK,
        DOCUMENT,
        {"docs/hop.json": "handbook.md", INDEX: "hop.json"},
    ),
    "a document at the index's own path": (INDEX, DOCUMENT, {}),
}


def stops_before_it_writes(
    directory: Path, capsys: pytest.CaptureFixture[str], document: str, dry_run: bool
) -> None:
    """The run in ``directory`` stops with the one sentence and writes nothing."""
    before = tree(directory)
    with pytest.raises(InitPathError) as stopped:
        wire(directory, dry_run)
    assert str(stopped.value) == over_a_document(document)
    assert tree(directory) == before
    flags = ["--dry-run"] if dry_run else []
    ran = leji(capsys, "adopt", "--dir", str(directory), "--yes", "--wire-adapters", *flags)
    assert ran == (2, "", f"leji: {over_a_document(document)}\n")
    assert tree(directory) == before


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("case", STOPS)
def test_linked_entrypoint_the_index_would_replace_a_document_so_the_run_stops(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], case: str, dry_run: bool
) -> None:
    document, text, links = STOPS[case]
    files = {**PLAIN, document: text}
    directory = repo(tmp_path / "r", "later", files, {**links, "CLAUDE.md": document})
    stops_before_it_writes(directory, capsys, document, dry_run)


@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_the_index_would_replace_a_document_spelled_another_way(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], dry_run: bool
) -> None:
    composed, decomposed = "r\u00e9sum\u00e9.md", "re\u0301sume\u0301.md"
    document = f"docs/{composed}"
    links = {INDEX: decomposed, "CLAUDE.md": document}
    directory = repo(tmp_path / "r", "later", {**PLAIN, document: DOCUMENT}, links)
    if not (directory / "docs" / decomposed).exists():
        pytest.skip("this disk keeps the two spellings apart")
    stops_before_it_writes(directory, capsys, document, dry_run)


@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_the_index_would_replace_a_document_by_a_hard_link(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], dry_run: bool
) -> None:
    files = {**PLAIN, HANDBOOK: DOCUMENT}
    directory = repo(tmp_path / "r", "later", files, {"CLAUDE.md": HANDBOOK})
    (directory / INDEX).unlink()
    try:
        os.link(directory / HANDBOOK, directory / INDEX)
    except OSError:
        pytest.skip("this platform cannot make the link")
    stops_before_it_writes(directory, capsys, HANDBOOK, dry_run)


@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_a_document_that_cannot_be_read_at_the_index_stops_the_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dry_run: bool
) -> None:
    links = {INDEX: "handbook.md", "CLAUDE.md": HANDBOOK}
    directory = repo(tmp_path / "r", "later", {**PLAIN, HANDBOOK: DOCUMENT}, links)
    before = tree(directory)
    verified_target_read = init_cmd.verified_target_read
    reads: list[str] = []

    def fails_once_at_the_index(root: str, target: str, role: str | None) -> Any:
        reads.append(Path(target).relative_to(root).as_posix())
        if reads[-1] == INDEX and reads.count(INDEX) == 1:
            raise OSError(errno.EIO, os.strerror(errno.EIO), target)
        return verified_target_read(root, target, role)

    monkeypatch.setattr("leji.init_cmd.verified_target_read", fails_once_at_the_index)
    with pytest.raises(InitPathError) as stopped:
        wire(directory, dry_run)
    assert str(stopped.value) == over_a_document(HANDBOOK)
    assert reads.index("CLAUDE.md") < reads.index(INDEX), "the entrypoint was read first"
    assert tree(directory) == before


@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_the_index_would_replace_a_document_that_is_not_utf_8(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], dry_run: bool
) -> None:
    """The read of the entrypoint ends the run before the index is looked at, and such a
    document is no generated index either."""
    text = '{"generator":"Ours.","generatedAt":"2026-01-01","entries":[],"notes":"caf\u00e9"}\n'
    links = {INDEX: "../team.json", "CLAUDE.md": "team.json"}
    directory = repo(tmp_path / "r", "later", {**PLAIN, "team.json": text}, links)
    (directory / "team.json").write_bytes(text.encode("latin-1"))
    before = tree(directory)
    with pytest.raises(UnicodeDecodeError, match="can't decode byte 0xe9"):
        wire(directory, dry_run)
    flags = ["--dry-run"] if dry_run else []
    code, _, err = leji(
        capsys, "adopt", "--dir", str(directory), "--yes", "--wire-adapters", *flags
    )
    assert (code, "can't decode byte 0xe9" in err) == (2, True)
    assert tree(directory) == before
    assert init_cmd._is_generated_index(text.encode("utf-8"))
    assert not init_cmd._is_generated_index(text.encode("latin-1"))


def one_lookup_fails(monkeypatch: pytest.MonkeyPatch, at: Path, placed: bool) -> list[str]:
    """Make one lookup of ``at`` fail: the first while the index path is placed, or the first
    after it is ``placed``. The list holds it once it was made."""
    failed: list[str] = []
    armed = [False]
    lstat, placed_under_root = os.lstat, init_cmd.placed_under_root

    def fails_once(path: Any, **more: Any) -> os.stat_result:
        if armed[0] and not failed and os.fspath(path) == str(at):
            failed.append(str(at))
            raise OSError(errno.EIO, os.strerror(errno.EIO), str(at))
        return lstat(path, **more)

    def places(root: str, target: str) -> Any:
        ours = Path(target).relative_to(root).as_posix() == INDEX
        armed[0] = armed[0] or (ours and not placed)
        try:
            return placed_under_root(root, target)
        finally:
            armed[0] = armed[0] or ours

    monkeypatch.setattr(os, "lstat", fails_once)
    monkeypatch.setattr("leji.init_cmd.placed_under_root", places)
    return failed


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("target", ["handbook.md", "other.md"])
@pytest.mark.parametrize(
    ("rel", "placed"),
    [(INDEX, False), (HANDBOOK, True)],
    ids=["the index's name", "the document's file numbers"],
)
def test_linked_entrypoint_a_failed_lookup_leaves_the_file_at_the_index_open_so_the_run_stops(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    rel: str,
    placed: bool,
    target: str,
    dry_run: bool,
) -> None:
    files = {**PLAIN, HANDBOOK: DOCUMENT, "docs/other.md": "Other.\n"}
    links = {INDEX: target, "CLAUDE.md": HANDBOOK}
    directory = repo(tmp_path.resolve() / "r", "later", files, links)
    before = tree(directory)
    with monkeypatch.context() as patch:
        failed = one_lookup_fails(patch, directory / rel, placed)
        with pytest.raises(InitPathError) as stopped:
            wire(directory, dry_run)
    assert str(stopped.value) == cannot_tell(HANDBOOK)
    assert len(failed) == 1, "the lookup that fails is made"
    assert tree(directory) == before


@pytest.mark.parametrize("name", ["os.path.realpath", "os.lstat"])
def test_linked_entrypoint_no_failed_answer_for_the_root_loses_the_document_or_names_another_place(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    """Each call that asks for the root fails once, in a run of its own."""
    files = {**PLAIN, HANDBOOK: DOCUMENT}
    directory = repo(tmp_path / "r", "later", files, {INDEX: "handbook.md", "CLAUDE.md": HANDBOOK})
    root = tmp_path / "linked"
    link("r", root)
    before = tree(directory)
    original = os.path.realpath if name == "os.path.realpath" else os.lstat
    roots = {str(root), str(directory)}
    said: set[str] = set()
    asked: list[str] = []
    failing = [0]

    def fails_once(path: Any, *args: Any, **more: Any) -> Any:
        if str(path) in roots:
            asked.append(str(path))
            if len(asked) == failing[0]:
                raise OSError(errno.EIO, os.strerror(errno.EIO), str(path))
        return original(path, *args, **more)

    for nth in itertools.count(1):
        asked.clear()
        failing[0] = nth
        with (
            monkeypatch.context() as patch,
            pytest.raises((InitPathError, RuntimeError)) as stopped,
        ):
            patch.setattr(name, fails_once)
            wire(root)
        said.add(str(stopped.value))
        assert tree(directory) == before, f"call {nth}"
        if len(asked) < nth:
            break
    # An answer that fails before the check ends the run where the manifest is read.
    said.discard("leji.json is not a readable layer manifest; run `leji validate` for detail")
    sentences = {over_a_document(HANDBOOK), cannot_tell(HANDBOOK)}
    assert sentences <= said <= {*sentences, over_a_document("handbook.md")}


@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_a_document_shown_to_be_at_the_index_comes_before_one_not_told(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dry_run: bool
) -> None:
    other = "docs/other.md"
    files = {**PLAIN, HANDBOOK: DOCUMENT, other: "Other.\n"}
    links = {INDEX: "other.md", "CLAUDE.md": HANDBOOK, COPILOT: "../docs/other.md"}
    directory = repo(tmp_path.resolve() / "r", "later", files, links)
    before = tree(directory)
    with monkeypatch.context() as patch:
        failed = one_lookup_fails(patch, directory / HANDBOOK, True)
        with pytest.raises(InitPathError) as stopped:
            wire(directory, dry_run)
    assert str(stopped.value) == over_a_document(other, COPILOT)
    assert len(failed) == 1, "the lookup that fails is made"
    assert tree(directory) == before


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("linked", [True, False])
def test_linked_entrypoint_an_index_path_through_a_closed_folder(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], linked: bool, dry_run: bool
) -> None:
    """The run stops only where a document could be there."""
    files = {**PLAIN, HANDBOOK: DOCUMENT, "closed/index.json": "Ours.\n"}
    links = {INDEX: "../closed/index.json", **({"CLAUDE.md": HANDBOOK} if linked else {})}
    directory = repo(tmp_path / "r", "later", files, links)
    closed = directory / "closed"
    before = tree(directory)
    closed.chmod(0)
    try:
        if can_look_up(closed / "index.json"):
            pytest.skip("this user or platform looks through a closed folder")
        if linked:
            with pytest.raises(InitPathError) as stopped:
                wire(directory, dry_run)
            assert str(stopped.value) == cannot_tell(HANDBOOK)
            flags = ["--dry-run"] if dry_run else []
            ran = leji(capsys, "adopt", "--dir", str(directory), "--yes", "--wire-adapters", *flags)
            assert ran == (2, "", f"leji: {cannot_tell(HANDBOOK)}\n")
        else:
            result = wire(directory, dry_run)
            assert (result.notices, result.wired) == ([], ["GEMINI.md"])
    finally:
        closed.chmod(0o755)
    if linked or dry_run:
        assert tree(directory) == before
    else:
        assert read(directory, "GEMINI.md") == REDIRECT
    assert read(directory, "closed/index.json") == "Ours.\n"


#: A link's target text at the index's own path, or an index path the manifest declares.
REFUSED_PLACES = {
    "through a missing folder and ..": ("nosuch/../other.md", None),
    "a loop": ("context-index.json", None),
    "out of the repository": ("../../outside.json", None),
    "below a file": ("other.md/index.json", None),
    "a name longer than a disk takes": (None, f"docs/{'n' * 300}.json"),
    "a null character": (None, "docs/a\0b.json"),
}


@pytest.mark.parametrize("case", REFUSED_PLACES)
def test_linked_entrypoint_an_index_path_that_is_refused_or_leads_to_nothing_ends_no_run(
    tmp_path: Path, case: str
) -> None:
    target, declared = REFUSED_PLACES[case]
    files = {"GEMINI.md": "", HANDBOOK: DOCUMENT, "docs/other.md": "Other.\n"}
    directory = repo(tmp_path / "r", "later", files, {"CLAUDE.md": HANDBOOK})
    (directory / INDEX).unlink()
    if target is not None:
        link(target, directory / INDEX)
    else:
        manifest = json.loads(read(directory, "leji.json"))
        manifest["machine"] = {**manifest.get("machine", {}), "indexPath": declared}
        write(directory, "leji.json", json.dumps(manifest, indent=2) + "\n")
    before = tree(directory)
    assert wire(directory, True).wired == ["GEMINI.md"]
    assert tree(directory) == before
    if case == "a null character":
        # The preview shows that the check passes it over; the run stops at the index itself.
        return
    result = wire(directory)
    assert (result.notices, result.wired) == ([line_for("CLAUDE.md", HANDBOOK)], ["GEMINI.md"])
    assert read(directory, HANDBOOK) == DOCUMENT


#: What stands, the links, the entrypoint's document where a line names it, and where the
#: index is after the run.
GOES_ON: dict[str, tuple[dict[str, str], dict[str, str], str | None, str]] = {
    "a current index": ({}, {"CLAUDE.md": INDEX}, INDEX, INDEX),
    "a stale index": (
        {
            "shared/index.json": '{"generator":"an earlier one",'
            '"generatedAt":"2026-01-01T00:00:00Z","entries":[]}\n'
        },
        {INDEX: "../shared/index.json", "CLAUDE.md": "shared/index.json"},
        "shared/index.json",
        "shared/index.json",
    ),
    "an index that is a link to another file": (
        {HANDBOOK: DOCUMENT, "docs/other.md": "Other.\n"},
        {INDEX: "other.md", "CLAUDE.md": HANDBOOK},
        HANDBOOK,
        "docs/other.md",
    ),
    "a document that is already the redirect": (
        {"team/pointer.md": REDIRECT},
        {INDEX: "../team/pointer.md", "CLAUDE.md": "team/pointer.md"},
        None,
        "team/pointer.md",
    ),
}


@pytest.mark.parametrize("case", GOES_ON)
def test_linked_entrypoint_where_the_index_would_replace_no_document_the_run_goes_on(
    tmp_path: Path, case: str
) -> None:
    files, links, document, index = GOES_ON[case]
    directory = repo(tmp_path / "r", "later", {**PLAIN, **files}, links)
    before = tree(directory)
    lines = [] if document is None else [line_for("CLAUDE.md", document)]
    assert wire(directory, True).notices == lines
    assert tree(directory) == before
    result = wire(directory)
    assert (result.notices, result.wired) == (lines, ["GEMINI.md"])
    assert read(directory, "GEMINI.md") == REDIRECT
    assert holds_the_index(directory, index)
    now = tree(directory)
    assert {rel: now[rel] for rel in links} == {rel: before[rel] for rel in links}
    if document is not None and document != index:
        assert read(directory, document) == files[document]


@pytest.mark.parametrize("dry_run", [True, False])
def test_linked_entrypoint_where_nothing_is_to_convert_no_index_is_written(
    tmp_path: Path, dry_run: bool
) -> None:
    links = {INDEX: "handbook.md", "CLAUDE.md": HANDBOOK}
    directory = repo(tmp_path / "r", "later", {HANDBOOK: DOCUMENT}, links)
    before = tree(directory)
    result = wire(directory, dry_run)
    assert result.notices == [line_for("CLAUDE.md", HANDBOOK)]
    assert (result.wired, result.written) == ([], [])
    assert tree(directory) == before


def test_linked_entrypoint_the_index_given_a_file_of_its_own_the_run_keeps_the_document(
    tmp_path: Path,
) -> None:
    links = {INDEX: "handbook.md", "CLAUDE.md": HANDBOOK}
    directory = repo(tmp_path / "r", "later", {**PLAIN, HANDBOOK: DOCUMENT}, links)
    with pytest.raises(InitPathError):
        wire(directory)
    (directory / INDEX).unlink()
    result = wire(directory)
    assert (result.notices, result.wired) == ([line_for("CLAUDE.md", HANDBOOK)], ["GEMINI.md"])
    assert read(directory, HANDBOOK) == DOCUMENT
    assert holds_the_index(directory, INDEX)


def test_linked_entrypoint_the_document_given_a_file_of_its_own_the_run_keeps_it(
    tmp_path: Path,
) -> None:
    directory = repo(tmp_path / "r", "later", {**PLAIN, INDEX: DOCUMENT}, {"CLAUDE.md": INDEX})
    with pytest.raises(InitPathError):
        wire(directory)
    (directory / INDEX).rename(directory / "docs" / "ours.md")
    link("docs/ours.md", directory / "CLAUDE.md")
    result = wire(directory)
    assert (result.notices, result.wired) == (
        [line_for("CLAUDE.md", "docs/ours.md")],
        ["GEMINI.md"],
    )
    assert read(directory, "docs/ours.md") == DOCUMENT
    assert holds_the_index(directory, INDEX)


# --- the advice ---


@RUNS
@pytest.mark.parametrize(
    ("rel", "document", "target", "link_at"),
    [
        ("CLAUDE.md", "docs/handbook.md", "docs/handbook.md", "CLAUDE.md"),
        (COPILOT, "shared/copilot-instructions.md", "shared", ".github"),
    ],
)
def test_linked_entrypoint_following_the_line_ends_in_a_valid_layer(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    rel: str,
    document: str,
    target: str,
    link_at: str,
    which: str,
) -> None:
    directory = repo(tmp_path / "r", which, {document: DOCUMENT}, {link_at: target})
    wire(directory)
    (directory / link_at).unlink()
    write(directory, rel, "")
    result = wire(directory)
    assert (result.wired, result.notices, result.draft) == ([rel], [], False)
    assert read(directory, rel) == REDIRECT
    assert read(directory, document) == DOCUMENT
    assert errors_in(directory) == []
    code, out, err = leji(capsys, "validate", "--root", str(directory))
    assert code == 0, out + err


# --- the location changes between the read and the write ---


@RUNS
@pytest.mark.parametrize(
    ("first", "then"),
    [("AGENTS.md", "docs/handbook.md"), ("AGENTS.md", "GEMINI.md"), (None, "docs/handbook.md")],
)
def test_linked_entrypoint_a_conversion_is_written_only_where_its_own_text_was_read(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    first: str | None,
    then: str,
    which: str,
) -> None:
    files = {"docs/handbook.md": DOCUMENT, "AGENTS.md": "Agents.\n", "GEMINI.md": "Gemini.\n"}
    own = {"CLAUDE.md": "Claude.\n"} if first is None else {}
    links = {} if first is None else {"CLAUDE.md": first}
    directory = repo(tmp_path / "r", which, {**files, **own}, links)
    at = directory / "CLAUDE.md"
    original = os.lstat
    moved = False

    # The lookup of the archive's name comes after every entrypoint was read and before
    # anything is written.
    def lstat(path: Any, *args: Any, **kwargs: Any) -> os.stat_result:
        nonlocal moved
        if not moved and str(path).endswith("imported-claude.md"):
            moved = True
            at.unlink()
            link(then, at)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(os, "lstat", lstat)
    with pytest.raises(InitPathError) as refused:
        wire(directory)
    monkeypatch.undo()
    assert str(refused.value) == (
        'refusing to write through a symlink that escapes the target: "CLAUDE.md"'
    )
    assert moved
    assert {rel: read(directory, rel) for rel in files} == files
    assert "imported-claude.md" in archives(directory)


# --- letter case ---


def tells_case_apart(directory: Path) -> bool:
    """Whether ``directory`` holds two names that differ by letter case as two files."""
    (directory / "case-probe").write_bytes(b"")
    apart = not os.path.lexists(directory / "CASE-PROBE")
    (directory / "case-probe").unlink()
    return apart


@RUNS
@pytest.mark.parametrize("beside", [True, False])
def test_linked_entrypoint_a_teams_agents_md_is_not_agents_md_where_case_tells_them_apart(
    tmp_path: Path, beside: bool, which: str
) -> None:
    if not tells_case_apart(tmp_path):
        pytest.skip("this filesystem folds letter case")
    directory = repo(tmp_path / "r", which, {"agents.md": DOCUMENT}, {"CLAUDE.md": "agents.md"})
    if beside:
        write(directory, "AGENTS.md", "Ask before a deploy.\n")
    else:
        (directory / "AGENTS.md").unlink(missing_ok=True)
    result = wire(directory)
    assert result.wired == (["AGENTS.md"] if beside else [])
    assert result.notices == [line_for("CLAUDE.md", "agents.md")]
    assert read(directory, "agents.md") == DOCUMENT
    assert errors_in(directory) == unredirected("CLAUDE.md")


@RUNS
@pytest.mark.parametrize("linked", [True, False])
def test_linked_entrypoint_stored_in_another_case_is_converted_where_case_is_folded(
    tmp_path: Path, linked: bool, which: str
) -> None:
    if tells_case_apart(tmp_path):
        pytest.skip("this filesystem tells letter case apart")
    links = {"GEMINI.md": "claude.md"} if linked else {}
    directory = repo(tmp_path / "r", which, {"Claude.md": "Ask before a deploy.\n"}, links)
    result = wire(directory)
    assert result.wired == (["CLAUDE.md", "GEMINI.md"] if linked else ["CLAUDE.md"])
    assert result.notices == []
    assert read(directory, "Claude.md") == REDIRECT
    stored = os.listdir(directory)
    assert "Claude.md" in stored and "CLAUDE.md" not in stored
    assert errors_in(directory) == []


# --- Windows ---


@pytest.mark.skipif(not WINDOWS, reason="only Windows has junctions")
@RUNS
def test_linked_entrypoint_a_junction_at_github_is_a_link(tmp_path: Path, which: str) -> None:
    document = "shared/github/copilot-instructions.md"
    directory = repo(tmp_path / "r", which, {document: DOCUMENT})
    junction = directory / ".github"
    # The target's real path, its long names included: a junction stores an absolute path.
    real = str((directory / "shared" / "github").resolve())
    # CPython's own junction maker, which the type stubs leave out off Windows.
    importlib.import_module("_winapi").CreateJunction(real, str(junction))
    stored = os.readlink(junction)
    # Printed with whichever check below fails.
    print(f"the junction stores {stored}, and the real path is {real}")
    assert stored.removeprefix("\\\\?\\").removeprefix("\\??\\") == real
    result = wire(directory)
    assert read(directory, document) == DOCUMENT
    assert os.readlink(junction) == stored
    assert result.wired == []
    assert result.notices == [line_for(COPILOT, document)]
    assert (result.left_linked, result.draft) == ([COPILOT], True)
    assert errors_in(directory) == unredirected(COPILOT)


@pytest.mark.skipif(not WINDOWS, reason="only Windows sets letter case by folder")
@RUNS
def test_linked_entrypoint_agents_md_alone_in_a_case_sensitive_windows_folder(
    tmp_path: Path, which: str
) -> None:
    for dry_run in (True, False):
        directory = repo(tmp_path / f"r{dry_run}", "adopting", {})
        made = subprocess.run(
            ["fsutil.exe", "file", "setCaseSensitiveInfo", str(directory), "enable"],
            capture_output=True,
            check=False,
        )
        if made.returncode != 0 or not tells_case_apart(directory):
            pytest.skip("this machine cannot make a case-sensitive folder")
        if which == "later":
            adopt_layer(str(directory), yes=True, no_agents=True)
        write(directory, "agents.md", DOCUMENT)
        link("agents.md", directory / "CLAUDE.md")
        result = wire(directory, dry_run)
        assert read(directory, "agents.md") == DOCUMENT
        assert result.wired == []
        assert result.notices == [line_for("CLAUDE.md", "agents.md")]
        assert os.readlink(directory / "CLAUDE.md") == "agents.md"
