"""``leji init`` and ``leji adopt`` choose the folders and file names they place under the
context root against what stands there: a name that is taken, letter case ignored, is left
alone, the next one is used, and one line says so.

Mirrors packages/sdk/test/scaffold-layout.test.ts.
"""

import errno
import hashlib
import importlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

import pytest
from helpers.seeds import init_repository

from leji import (
    AdoptResult,
    InitResult,
    adapter_content,
    adopt_layer,
    init_cmd,
    init_layer,
    load_manifest,
)
from leji.cli import main
from leji.detect import short_adapter_content
from leji.init_cmd import ensure_approval_guard, pick_root_spelling
from leji.writeplan import PlannedWrite

RELEASED = Path(__file__).resolve().parents[3] / "fixtures" / "scaffold-1.5.3"
#: What the released Python and Go CLIs archived of an ``AGENTS.md``, by its text.
RELEASED_ARCHIVES: list[dict[str, str]] = json.loads(
    (RELEASED.parent / "archives-1.5.3" / "recorded.json").read_text(encoding="utf-8")
)["archives"]
WINDOWS = os.name == "nt"
BOTH = pytest.mark.parametrize("command", ["init", "adopt"])
MODES = pytest.mark.parametrize("mode", ["team", "solo"])

BRIEF = ".leji/work/onboarding-brief.md"
PLACEHOLDER_READ = "- \\<path>: \\<why every task needs it>\n"
KEPT_SENTENCE = (
    "`docs/boot-profile.md` was here before this layer and is the team's own. This run scaffolded no boot profile, "
    "so what this brief says about the scaffolded boot profile does not apply to it: never delete or replace it "
    "without the owner's yes."
)


def write(directory: Path, rel: str, text: str) -> None:
    at = directory / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_bytes(text.encode("utf-8"))


def repo(at: Path, files: dict[str, str] | None = None) -> Path:
    """A directory holding ``files``."""
    at.mkdir(parents=True, exist_ok=True)
    for rel, text in (files or {}).items():
        write(at, rel, text)
    return at


def read(directory: Path, rel: str) -> str:
    return (directory / rel).read_bytes().decode("utf-8")


def stands(directory: Path, rel: str) -> bool:
    return os.path.lexists(directory / rel)


def imported_into(directory: Path) -> list[str]:
    """The entrypoints a run archived in ``docs/governance/``."""
    names = os.listdir(directory / "docs" / "governance")
    return sorted(name for name in names if name.startswith("imported-"))


def hashes(directory: Path) -> dict[str, str]:
    """Every file under ``directory`` with its hash, and every link with its target."""
    out: dict[str, str] = {}
    for at, folders, names in os.walk(directory):
        for name in (*folders, *names):
            entry = Path(at) / name
            rel = entry.relative_to(directory).as_posix()
            if entry.is_symlink():
                out[rel] = f"-> {os.readlink(entry)}"
            elif name in names:
                out[rel] = hashlib.sha256(entry.read_bytes()).hexdigest()
    return out


def assert_kept(directory: Path, before: dict[str, str]) -> None:
    """Fail unless every file of ``before`` still has its bytes."""
    now = hashes(directory)
    assert {rel: now.get(rel) for rel in before} == before


def leji(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    """The CLI in this process: its status and its two streams."""
    capsys.readouterr()
    code = main(list(argv))
    printed = capsys.readouterr()
    return code, printed.out, printed.err


def typed_lines(
    description: str = "",
    root: str = "",
    system: str = "",
    practice: str = "",
    governance: str = "",
    mode: str = "team",
) -> str:
    """The lines a person types for ``leji init``'s questions: Enter where nothing is
    given."""
    # Name, description, context root, owner, contact; then domain, system, practice,
    # governance and the indexed level. Solo mode asks neither domain nor practice.
    categories = [system, governance] if mode == "solo" else ["", system, practice, governance]
    lines = ["acme-context", description, root, "Ada", "ada@example.com", *categories, ""]
    return "\n".join(lines) + "\n"


def init_answering(directory: Path, mode: str = "team", **answers: str) -> str:
    """``leji init`` in a process of its own, its questions answered."""
    r = subprocess.run(
        [sys.executable, "-m", "leji.cli", "init", "--dir", str(directory), "--mode", mode],
        input=typed_lines(mode=mode, **answers).encode("utf-8"),
        capture_output=True,
        check=False,
    )
    assert r.returncode == 0, r.stdout + r.stderr
    return r.stdout.decode("utf-8").replace("\r\n", "\n")


def scaffold(command: str, directory: Path, **more: Any) -> InitResult:
    layer: Callable[..., InitResult] = init_layer if command == "init" else adopt_layer
    return layer(str(directory), yes=True, **more)


def manifest_of(directory: Path) -> dict[str, Any]:
    manifest = load_manifest(str(directory)).manifest
    assert manifest is not None
    return manifest


def assert_valid(capsys: pytest.CaptureFixture[str], directory: Path) -> None:
    for command in (["validate"], ["index", "--check"]):
        code, out, err = leji(capsys, *command, "--root", str(directory))
        assert code == 0, out + err


def link(target: Path | str, at: Path, junction: bool = False) -> None:
    """Make a link, or skip the test where the platform refuses one. A junction is a link
    to a directory on Windows and a symbolic link elsewhere."""
    if junction and WINDOWS:
        # CPython's own junction maker, which the type stubs leave out off Windows.
        importlib.import_module("_winapi").CreateJunction(str(target), str(at))
        return
    try:
        at.symlink_to(target, target_is_directory=True)
    except OSError:
        pytest.skip("this platform cannot make the link")


def through_a_link(directory: Path) -> Path:
    """``directory`` spelled through a link beside it to the folder that holds it."""
    above = directory.with_name(f"{directory.name}-above")
    link(directory.parent, above, junction=True)
    return above / directory.name


#: A team's own documents at the names a layer takes where nothing stands.
EXISTING = {
    "docs/engineering/invariants.md": "# Our invariants\n",
    "docs/business/identity.md": "# Who we are\n",
    "docs/decisions/0001-use-postgres.md": "# Use Postgres\n",
    "docs/context/engineering.md": "# Our engineering\n",
    "docs/context-index.json": '{"ours": true}\n',
}
EXISTING_NOTICES = [
    (
        "docs/engineering/ already exists and is left outside the layer; docs/leji-engineering/ is used instead. "
        "To include it, add it to docs/leji-context/engineering.md."
    ),
    (
        "docs/decisions/ already exists and is left outside the layer; docs/leji-decisions/ is used instead. "
        "To include it, add it to docs/leji-context/decisions.md; its records need leji's frontmatter and numbers of "
        "their own."
    ),
]


#: Solo mode has a business folder, which team mode does not place.
EXISTING_NOTICES_SOLO = [
    (
        "docs/business/ already exists and is left outside the layer; docs/leji-business/ is used instead. "
        "To include it, add it to docs/leji-context/business.md."
    ),
    *EXISTING_NOTICES,
]


@BOTH
def test_scaffold_layout_existing_content_is_left_alone(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    for mode, notices in (("team", EXISTING_NOTICES), ("solo", EXISTING_NOTICES_SOLO)):
        directory = repo(tmp_path / mode, EXISTING)
        before = hashes(directory)
        lines = "\n".join(notices)
        argv = [command, "--dir", str(directory), "--yes", "--mode", mode]

        code, out, err = leji(capsys, *argv, "--dry-run")
        assert code == 0, err
        assert f"(left untouched).\n\n{lines}\n\nNo files written" in out
        assert hashes(directory) == before, "the preview writes nothing"

        code, out, err = leji(capsys, *argv)
        assert code == 0, err
        assert f"   leji.json\n\n{lines}\n\n" in out
        assert_kept(directory, before)

        assert manifest_of(directory)["machine"] == {
            "indexPath": "docs/leji-context-index.json",
            "decisionRecordsPath": "docs/leji-decisions/",
        }
        index = json.loads(read(directory, "docs/leji-context-index.json"))
        indexed = {entry["path"] for entry in index["entries"]}
        assert not indexed & set(before), "no standing document is in the index"
        assert_valid(capsys, directory)

        for rel in hashes(directory):
            if rel in before:
                continue
            text = read(directory, rel)
            for name in (
                "engineering/",
                "business/",
                "decisions/",
                "context/",
                "context-index.json",
            ):
                assert f"docs/{name}" not in text, f"{rel} names docs/{name}"


@BOTH
def test_scaffold_layout_a_folder_in_another_letter_case_is_left_alone(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"docs/Engineering/invariants.md": "# Our invariants\n"})
    before = hashes(tmp_path)
    assert scaffold(command, tmp_path).notices == [
        (
            "docs/Engineering/ already exists and is left outside the layer; docs/leji-engineering/ is used instead. "
            "To include it, add it to docs/context/engineering.md."
        ),
    ]
    assert_kept(tmp_path, before)
    assert stands(tmp_path, "docs/leji-engineering/invariants.md")
    names = [n for n in os.listdir(tmp_path / "docs") if n.lower() == "engineering"]
    assert names == ["Engineering"]
    assert_valid(capsys, tmp_path)


@BOTH
def test_scaffold_layout_an_agents_folder_that_stands_is_left_alone(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"docs/agents/reviewer.md": "# How we review\n"})
    before = hashes(tmp_path)
    assert scaffold(command, tmp_path).notices == []
    assert_kept(tmp_path, before)
    assert stands(tmp_path, "docs/agent-profiles/core.md")
    assert manifest_of(tmp_path)["machine"] == {"agentProfilesPath": "docs/agent-profiles/"}
    assert "lives in `docs/agent-profiles/` (start" in read(tmp_path, "docs/boot-profile.md")
    # The team's file has no profile frontmatter: read as a profile, it would be a finding.
    assert_valid(capsys, tmp_path)


@BOTH
def test_scaffold_layout_a_repository_directory_that_does_not_exist_yet_takes_the_default_names(
    command: str, tmp_path: Path
) -> None:
    directory = tmp_path / "new"
    assert scaffold(command, directory).notices == []
    assert "machine" not in manifest_of(directory)
    for rel in (
        "docs/boot-profile.md",
        "docs/engineering/invariants.md",
        "docs/context/product.md",
    ):
        assert stands(directory, rel), rel


@BOTH
def test_scaffold_layout_json_keeps_its_keys_and_carries_no_notice(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, EXISTING)
    run = ["command", "ok", "findings", "summary", "written", "ecosystem"]
    preview = ["command", "ok", "findings", "summary", "dryRun", "written", "ecosystem"]
    for flags, keys in ((["--dry-run"], preview), ([], run)):
        code, out, err = leji(capsys, command, "--dir", str(tmp_path), "--yes", *flags, "--json")
        assert code == 0
        assert err == ""
        assert list(json.loads(out)) == keys
        assert "already exists" not in out


@BOTH
@pytest.mark.skipif(WINDOWS, reason="what a lookup under a file answers differs on Windows")
def test_scaffold_layout_a_regular_file_at_the_context_root_ends_the_command_before_any_write(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"docs": "not a folder\n"})
    before = hashes(tmp_path)
    code, _, _ = leji(capsys, command, "--dir", str(tmp_path), "--yes")
    assert code == 2
    assert hashes(tmp_path) == before


@BOTH
def test_scaffold_layout_a_context_root_outside_the_repository_tells_the_run_nothing(
    command: str, tmp_path: Path
) -> None:
    outcomes = []
    for name, held in (
        ("empty", []),
        ("held", ["engineering", "leji-engineering", "context", "governance", "work"]),
    ):
        outside = repo(tmp_path / name / "outside")
        if held:
            repo(outside, {"context-index.json": "{}\n", "boot-profile.md": "# Theirs\n"})
        for folder in held:
            (outside / folder).mkdir()
        directory = repo(tmp_path / name / "repo")
        link(outside, directory / "docs", junction=True)
        result = scaffold(command, directory, dry_run=True)
        outcomes.append(
            {
                "boot": result.manifest["bootProfilePath"],
                "machine": result.manifest.get("machine"),
                "categories": result.manifest["categories"],
                "plan": [e.rel for e in result.plan],
                "notices": result.notices,
            }
        )
    # The names of the two repositories are the same, so nothing but the outside differs.
    assert outcomes[1] == outcomes[0]


def test_scaffold_layout_a_boot_profile_in_another_letter_case_is_found_as_the_filesystem_finds_it(
    tmp_path: Path,
) -> None:
    repo(
        tmp_path,
        {
            "docs/Boot-Profile.md": "# Ours\n",
            "AGENTS.md": adapter_content("docs/boot-profile.md"),
        },
    )
    before = hashes(tmp_path)
    folds_case = stands(tmp_path, "docs/boot-profile.md")
    result = adopt_layer(str(tmp_path), yes=True)
    chosen = "docs/leji-boot-profile.md" if folds_case else "docs/boot-profile.md"
    assert result.manifest["bootProfilePath"] == chosen
    # Where the two names are different files, the redirect already points at this layer's
    # boot profile, so it is not archived as a document of the team's.
    assert result.migrated == (["AGENTS.md"] if folds_case else [])
    assert imported_into(tmp_path) == (["imported-agents.md"] if folds_case else [])
    assert_kept(tmp_path, before)


# --- a filesystem call that fails once ---


def each_failure(
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    directory: Path,
    rel: str,
    files: dict[str, str],
    act: Callable[[], tuple[int, str, str]],
) -> Iterator[tuple[dict[str, str], int, str, str]]:
    """Run ``act`` over a ``directory`` that holds exactly ``files``, once for each call of
    ``os``'s ``name`` on ``rel`` there, that one call failing with an I/O error, and once
    with none. After each run: the hashes of ``files`` before it, and what the run gave."""
    target = str(directory / rel)
    original = getattr(os, name)
    failing = 0
    seen = 0

    def call(path: Any, *args: Any, **kwargs: Any) -> Any:
        nonlocal seen
        if not isinstance(path, int) and os.fspath(path) == target:
            seen += 1
            if seen == failing:
                raise OSError(errno.EIO, os.strerror(errno.EIO), target)
        return original(path, *args, **kwargs)

    while seen >= failing:
        failing += 1
        seen = 0
        for entry in list(directory.iterdir()):
            if entry.is_dir():
                shutil.rmtree(entry)
            else:
                entry.unlink()
        before = hashes(repo(directory, files))
        with monkeypatch.context() as patched:
            patched.setattr(os, name, call)
            printed = act()
        yield before, *printed


UNSETTLED = 'leji: cannot tell what stands at "docs/"; nothing was written\n'


@BOTH
@pytest.mark.parametrize(
    ("call", "rel"),
    [
        pytest.param("lstat", "docs", id="the walk to the context root"),
        pytest.param("stat", ".", id="the repository's own lookup"),
    ],
)
def test_scaffold_layout_a_failure_never_becomes_a_default_name(
    call: str,
    rel: str,
    command: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for flags in ([], ["--dry-run"]):
        argv = [command, "--dir", str(tmp_path), "--yes", *flags]
        ended = 0
        for before, code, out, err in each_failure(
            monkeypatch, call, tmp_path, rel, EXISTING, partial(leji, capsys, *argv)
        ):
            assert_kept(tmp_path, before)
            if err == UNSETTLED:
                ended += 1
                assert code == 2
                assert hashes(tmp_path) == before, "nothing was written"
            elif code == 0:
                assert "\n".join(EXISTING_NOTICES) in out
        assert ended > 0, "a failure of the call the names depend on ends the command"


def test_scaffold_layout_a_failure_of_the_lookup_of_a_standing_boot_profile_never_reads_as_absent(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    boot = "docs/boot-profile.md"
    pointing = {
        boot: "# Ours\n",
        "docs/decisions/0001-use-postgres.md": "# Use Postgres\n",
        "AGENTS.md": adapter_content(boot),
    }
    line = f"{boot} already exists and is kept as the boot profile. "
    for flags in ([], ["--dry-run"], ["--no-agents"], ["--no-agents", "--dry-run"]):
        argv = ["init", "--dir", str(tmp_path), "--yes", *flags]
        ended = 0
        for before, code, out, err in each_failure(
            monkeypatch, "lstat", tmp_path, boot, pointing, partial(leji, capsys, *argv)
        ):
            assert_kept(tmp_path, before)
            if code == 0:
                assert line in out
                if "--dry-run" not in flags:
                    assert read(tmp_path, BRIEF).count(KEPT_SENTENCE) == 1
            elif len(hashes(tmp_path)) == len(before):
                ended += 1
                assert code == 2
                assert os.strerror(errno.EIO) in err
        assert ended > 0, "the failure ends the command before any write"


# --- a boot profile that stands ---


def test_scaffold_layout_init_keeps_a_boot_profile_that_stands_and_the_brief_says_it_is_the_teams(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    standing = {
        "docs/boot-profile.md": "# Ours\n\n## Identity\n\nAcme sends invoices.\n",
        "AGENTS.md": adapter_content("docs/boot-profile.md"),
    }
    for no_agents in (False, True):
        directory = repo(tmp_path / f"init-{no_agents}", standing)
        before = hashes(directory)
        result = init_layer(str(directory), yes=True, no_agents=no_agents)
        assert result.notices == []
        assert result.manifest["bootProfilePath"] == "docs/boot-profile.md"
        assert_kept(directory, before)
        brief = read(directory, BRIEF)
        assert brief.count(KEPT_SENTENCE) == 1
        assert f"**Working mode:** team\n\n{KEPT_SENTENCE}\n\nIn `solo` mode" in brief
        assert_valid(capsys, directory)
    adopted = repo(tmp_path / "adopt", standing)
    assert (
        adopt_layer(str(adopted), yes=True).manifest["bootProfilePath"]
        == "docs/leji-boot-profile.md"
    )
    brief = read(adopted, BRIEF)
    assert "was here before this layer" not in brief
    assert "- **leji-boot-profile.md**: the entrypoint" in brief
    assert "the scaffolded `leji-boot-profile.md` are competing" in brief


def test_scaffold_layout_a_last_line_names_what_a_kept_boot_profile_may_still_point_to(
    tmp_path: Path,
) -> None:
    repo(tmp_path, {"docs/boot-profile.md": "# Ours\n", **EXISTING})
    assert init_layer(str(tmp_path), yes=True).notices == [
        *EXISTING_NOTICES,
        (
            "docs/boot-profile.md already exists and is kept as the boot profile. It may point to files outside the "
            "layer: docs/context/, docs/context-index.json, docs/engineering/, docs/decisions/."
        ),
    ]


# --- answers given to init's questions ---


def test_scaffold_layout_with_no_system_category_the_boot_profile_names_no_invariants_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"docs/work/notes.md": "# Notes\n"})
    out = init_answering(tmp_path, system="n", practice="n")
    assert not stands(tmp_path, "docs/engineering")
    assert not stands(tmp_path, "docs/context/engineering.md")
    boot = read(tmp_path, "docs/boot-profile.md")
    assert f"every task):\n\n{PLACEHOLDER_READ}\nLoad by task type" in boot
    assert "invariants.md" not in boot
    assert "already exists" not in out, "a folder of a category the run does not map gets no line"
    code, printed, err = leji(capsys, "validate", "--root", str(tmp_path))
    assert code == 0, printed + err


def test_scaffold_layout_the_description_is_written_as_typed(tmp_path: Path) -> None:
    description = "Our ADRs live in `docs/decisions/`, and $& costs $$5."
    standing = repo(
        tmp_path / "standing", {"docs/decisions/0001-use-postgres.md": "# Use Postgres\n"}
    )
    init_answering(standing, description=description)
    boot = read(standing, "docs/boot-profile.md")
    assert f"## Identity\n\n{description}\n" in boot
    assert boot.count("`docs/leji-decisions/`") == 2
    assert boot.count("`docs/decisions/`") == 1

    moved = repo(tmp_path / "moved")
    init_answering(moved, description=description, root="ctx/")
    assert f"## Identity\n\n{description}\n" in read(moved, "ctx/boot-profile.md")


def test_scaffold_layout_a_context_root_that_holds_two_dollars_is_written_as_it_is(
    tmp_path: Path,
) -> None:
    repo(tmp_path, {"a$$b/decisions/0001-use-postgres.md": "# Use Postgres\n"})
    out = init_answering(tmp_path, root="a$$b")
    assert (
        "\na$$b/decisions/ already exists and is left outside the layer; a$$b/leji-decisions/ is"
        in out
    )
    assert read(tmp_path, "a$$b/boot-profile.md").count("`a$$b/leji-decisions/`") == 2
    core = read(tmp_path, "a$$b/agents/core.md")
    assert "a$$b/boot-profile.md\n  - a$$b/governance/\n" in core
    brief = read(tmp_path, BRIEF)
    assert "copy the shape of\n  `leji-decisions/0001-adopt-leji.md`, which" in brief
    assert "by default one topic page each in `a$$b/context/`)" in brief


@pytest.mark.skipif(WINDOWS, reason="no folder has such a name here")
@MODES
def test_scaffold_layout_a_context_root_that_holds_a_placeholders_text_is_written_as_it_is(
    mode: str, tmp_path: Path
) -> None:
    template = Path(init_cmd.__file__).parent / "_assets" / "templates" / "onboarding-brief.md"
    roots = set(re.findall("<[a-z-]+>", template.read_text(encoding="utf-8"))) - {"<id>"}
    assert len(roots) == 10
    plain = repo(tmp_path / "plain")
    init_answering(plain, mode, root="plain-root")
    # The last one is no placeholder: its backtick ends a code span the boot profile's
    # changelog line is found by, and a core layer keeps no such line.
    for n, root in enumerate([*sorted(roots), "a`b"]):
        directory = repo(tmp_path / str(n))
        init_answering(directory, mode, root=root)
        for rel, of in (
            (BRIEF, BRIEF),
            (f"{root}/boot-profile.md", "plain-root/boot-profile.md"),
            (f"{root}/agents/core.md", "plain-root/agents/core.md"),
        ):
            assert read(directory, rel) == read(plain, of).replace("plain-root/", f"{root}/"), rel


def test_scaffold_layout_a_context_root_of_dot_is_the_repository_itself(tmp_path: Path) -> None:
    repo(tmp_path, {"decisions/0001-use-postgres.md": "# Use Postgres\n"})
    out = init_answering(tmp_path, root=".")
    assert (
        "\ndecisions/ already exists and is left outside the layer; leji-decisions/ is used instead. To include it, "
        "add it to context/decisions.md; its records need leji's frontmatter and numbers of their own.\n"
        in out
    )
    assert stands(tmp_path, "leji-decisions/0001-adopt-leji.md")


# --- the other generated names ---


@pytest.mark.parametrize(
    ("mode", "layer", "pages"),
    [
        (
            "team",
            "init",
            [
                ("`docs/domain/identity.md`", "the identity page", 1),
                ("`docs/practice/writing-style.md`", "the writing-style page", 1),
                ("`domain/identity.md`", "the identity page", 2),
                ("`practice/writing-style.md`", "the writing-style page", 2),
            ],
        ),
        (
            "solo",
            "init-solo",
            [
                ("`docs/domain/identity.md`", "`docs/business/identity.md`", 1),
                ("`docs/practice/writing-style.md`", "`docs/work/writing-style.md`", 1),
                ("`domain/identity.md`", "`business/identity.md`", 2),
                ("`practice/writing-style.md`", "`work/writing-style.md`", 2),
            ],
        ),
    ],
)
def test_scaffold_layout_where_nothing_stands_the_brief_is_the_one_1_5_3_wrote_but_for_the_names_of_the_pages(
    mode: str, layer: str, pages: list[tuple[str, str, int]], tmp_path: Path
) -> None:
    lines = [
        (
            "by default `docs/context/<id>.md`)",
            "by default one topic page each in `docs/context/`)",
            1,
        ),
        ("- **context/<id>.md** (one per", "- **The topic pages in `context/`** (one per", 1),
        (
            "document to the right `context/<id>.md`:",
            "document to its category's index file:",
            1,
        ),
        (
            "contribute documents to more than one category.\n",
            (
                "contribute documents to more than one category.\n\n"
                "Categories classify and topic pages organize: a category says what a document is for, and a\n"
                "topic page is an index file that lists the documents of one topic. A new context layer\n"
                "starts with one topic page per mapped category. Add pages as topics appear, and list each one\n"
                "under its category's `indexes` in `leji.json`. A topic that spans categories takes one page per\n"
                "category: for example, an engineering page for `system` beside an engineering-practice page for\n"
                "`practice`. A topic page is not a mount's `topics`, which route a task to a sibling context\n"
                "layer.\n"
            ),
            1,
        ),
    ]
    init_layer(str(tmp_path), yes=True, mode=mode)
    want = read(RELEASED / layer / ".leji-seed" / "work", "onboarding-brief.md")
    for was, now, count in (*pages, *lines):
        assert want.count(was) == count, was
        want = want.replace(was, now)
    assert read(tmp_path, BRIEF) == want


def test_scaffold_layout_a_changelog_that_stands_is_left_alone_at_the_indexed_level(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"docs/context-changelog.json": '{"ours": true}\n'})
    before = hashes(tmp_path)
    result = init_layer(str(tmp_path), yes=True, level="indexed")
    assert_kept(tmp_path, before)
    assert result.manifest["machine"] == {"changelogPath": "docs/leji-context-changelog.json"}
    boot = read(tmp_path, "docs/boot-profile.md")
    assert "- Append an entry to `docs/leji-context-changelog.json`:" in boot
    assert "`docs/context-changelog.json`" not in boot
    assert_valid(capsys, tmp_path)


@BOTH
def test_scaffold_layout_solo_starters_go_in_the_folders_the_run_chose(
    command: str, tmp_path: Path
) -> None:
    repo(tmp_path, {"docs/work/writing-style.md": "# How we write\n"})
    before = hashes(tmp_path)
    scaffold(command, tmp_path, mode="solo")
    assert_kept(tmp_path, before)
    assert stands(tmp_path, "docs/leji-work/writing-style.md")
    boot = read(tmp_path, "docs/boot-profile.md")
    assert "communication → `docs/leji-work/writing-style.md`\n" in boot
    brief = read(tmp_path, BRIEF)
    assert "(`docs/business/identity.md`, `docs/leji-work/writing-style.md`)" in brief
    assert brief.count("`leji-work/writing-style.md`") == 2
    assert "`work/" not in brief


# --- what can stand at a name ---


def short_line(standing: str, used: str) -> str:
    return f"{standing} already exists and is left outside the layer; {used} is used instead."


def test_scaffold_layout_an_entry_that_is_no_real_directory_gets_the_short_line(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"docs/product": "a file\n", "docs/architecture/a.md": "# A\n"})
    link("architecture", tmp_path / "docs" / "engineering")
    link("nothing-here", tmp_path / "docs" / "decisions")
    assert init_layer(str(tmp_path), yes=True).notices == [
        short_line("docs/product", "docs/leji-product/"),
        short_line("docs/engineering", "docs/leji-engineering/"),
        short_line("docs/decisions", "docs/leji-decisions/"),
    ]
    assert read(tmp_path, "docs/product") == "a file\n"
    assert os.readlink(tmp_path / "docs" / "engineering") == "architecture"
    assert not stands(tmp_path, "docs/nothing-here")
    assert not stands(tmp_path, "docs/architecture/invariants.md")
    assert_valid(capsys, tmp_path)


@pytest.mark.skipif(not WINDOWS, reason="only Windows has junctions")
def test_scaffold_layout_a_junction_gets_the_short_line(tmp_path: Path) -> None:
    repo(tmp_path, {"docs/architecture/a.md": "# A\n"})
    link(tmp_path / "docs" / "architecture", tmp_path / "docs" / "engineering", junction=True)
    notices = init_layer(str(tmp_path), yes=True).notices
    assert notices == [short_line("docs/engineering", "docs/leji-engineering/")]
    assert not stands(tmp_path, "docs/architecture/invariants.md")


def test_scaffold_layout_every_name_passed_over_gets_its_line_then_a_number_is_used(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"docs/engineering/a.md": "# A\n", "docs/leji-engineering/b.md": "# B\n"})
    before = hashes(tmp_path)
    assert init_layer(str(tmp_path), yes=True).notices == [
        f"{short_line(rel, 'docs/engineering-2/')} To include it, add it to docs/context/engineering.md."
        for rel in ("docs/engineering/", "docs/leji-engineering/")
    ]
    assert_kept(tmp_path, before)
    assert stands(tmp_path, "docs/engineering-2/invariants.md")
    boot = read(tmp_path, "docs/boot-profile.md")
    assert "- `docs/engineering-2/invariants.md`: the constraints" in boot
    assert_valid(capsys, tmp_path)


def test_scaffold_layout_a_name_only_the_lookup_finds_is_taken(tmp_path: Path) -> None:
    # U+017F, which some filesystems hold as the same name as `s`. The listing shows it as
    # it is, and ASCII folding leaves it alone.
    repo(tmp_path, {"docs/deci\u017fions/a.md": "# A\n"})
    if not stands(tmp_path, "docs/decisions"):
        pytest.skip("this filesystem has no such name")
    before = hashes(tmp_path)
    notices = init_layer(str(tmp_path), yes=True).notices
    assert notices == [short_line("docs/decisions", "docs/leji-decisions/")]
    assert_kept(tmp_path, before)


@BOTH
@pytest.mark.skipif(
    WINDOWS or getattr(os, "getuid", lambda: 0)() == 0, reason="this account lists any folder"
)
def test_scaffold_layout_in_a_folder_that_cannot_be_listed_the_lookup_alone_decides(
    command: str, tmp_path: Path
) -> None:
    repo(tmp_path, {"docs/engineering/a.md": "# A\n"})
    docs = tmp_path / "docs"
    docs.chmod(0o311)
    try:
        result = scaffold(command, tmp_path, dry_run=True)
    finally:
        docs.chmod(0o755)
    assert result.notices == [short_line("docs/engineering", "docs/leji-engineering/")]
    planned = {e.rel: e.status for e in result.plan}
    assert planned["docs/leji-engineering/invariants.md"] == "create"


# --- the context root's own spelling ---

BOOT = "docs/boot-profile.md"
READS_ALL = WINDOWS or getattr(os, "getuid", lambda: 0)() == 0


def roots_in(directory: Path) -> list[str]:
    return sorted(name for name in os.listdir(directory) if name.lower() == "docs")


def test_scaffold_layout_pick_root_spelling_reads_the_listing_alone() -> None:
    def folder(name: str) -> tuple[str, bool]:
        return name, True

    def other(name: str) -> tuple[str, bool]:
        return name, False

    rows: list[tuple[str, list[tuple[str, bool]], str | None]] = [
        ("docs", [], None),
        ("docs", [folder("src"), folder("docs-old")], None),
        ("docs", [folder("Docs")], "Docs"),
        ("Docs", [folder("docs")], "docs"),
        ("docs", [folder("Docs"), folder("docs")], None),
        ("docs", [folder("Docs"), other("docs")], None),
        ("docs", [folder("Docs"), folder("DOCS"), folder("dOCS")], "DOCS"),
        ("docs", [folder("dOCS"), other("DOCS"), folder("Docs")], "Docs"),
        ("docs", [other("Docs")], None),
        ("kb", [folder("\u212ab")], None),
        ("caf\u00e9", [folder("CAF\u00c9")], None),
        ("caf\u00e9", [folder("CAF\u00e9")], "CAF\u00e9"),
        # Never leji's own folder, nor git's.
        (".LEJI", [folder(".leji")], None),
        (".leji", [folder(".LEJI")], None),
        (".Git", [folder(".git")], None),
    ]
    for asked, entries, want in rows:
        assert pick_root_spelling(asked, entries) == want, (asked, entries)
        assert pick_root_spelling(asked, entries[::-1]) == want, (asked, entries, "reversed")


@pytest.mark.parametrize("how", ["--yes", "an answer"])
def test_scaffold_layout_the_context_root_takes_the_spelling_that_stands(
    how: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"Docs/handbook/notes.md": "# Notes\n"})
    before = hashes(tmp_path)
    if how == "--yes":
        code, out, err = leji(capsys, "init", "--dir", str(tmp_path), "--yes")
        assert code == 0, err
    else:
        # Past the questions, one of which offers `docs/`.
        out = init_answering(tmp_path, root="docs/").split("\nWrote ")[1]
    assert "docs/" not in out
    assert "already exists" not in out
    assert_kept(tmp_path, before)
    assert roots_in(tmp_path) == ["Docs"]
    assert manifest_of(tmp_path)["rootPath"] == "Docs/"
    standing = hashes(tmp_path)
    for rel in (
        "Docs/boot-profile.md",
        "Docs/engineering/invariants.md",
        "Docs/context-index.json",
    ):
        assert rel in standing, rel
    for rel in standing:
        assert not rel.startswith("docs/"), rel
        # The brief's own examples name `docs/` whatever the root is.
        assert rel == BRIEF or "docs/" not in read(tmp_path, rel), rel
    brief = read(tmp_path, BRIEF)
    assert "by default one topic page each in `Docs/context/`)" in brief
    assert "docs/context" not in brief
    assert_valid(capsys, tmp_path)


def test_scaffold_layout_an_entrypoint_that_names_the_root_asked_for_keeps_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"Docs/handbook/notes.md": "# Notes\n", "AGENTS.md": adapter_content(BOOT)})
    before = hashes(tmp_path)
    folds_case = stands(tmp_path, "docs")
    manifest = init_layer(str(tmp_path), yes=True).manifest
    assert manifest["rootPath"] == "docs/"
    assert manifest["bootProfilePath"] == BOOT
    assert_kept(tmp_path, before)
    assert roots_in(tmp_path) == (["Docs"] if folds_case else ["Docs", "docs"])
    assert_valid(capsys, tmp_path)


def test_scaffold_layout_which_entrypoints_keep_the_root_asked_for(tmp_path: Path) -> None:
    names = f"Read ./{BOOT} first.\n"
    outside = repo(tmp_path / "outside", {"agents.md": names})

    def linked(
        target: Path | str, files: dict[str, str], rel: str = "AGENTS.md"
    ) -> Callable[[Path], None]:
        def setup(directory: Path) -> None:
            repo(directory, files)
            (directory / rel).symlink_to(target)

        return setup

    def closed(directory: Path) -> None:
        write(directory, "CLAUDE.md", names)
        (directory / "CLAUDE.md").chmod(0)

    def holding(rel: str, text: str) -> Callable[[Path], None]:
        return lambda directory: write(directory, rel, text)

    rows: list[tuple[str, str, Callable[[Path], object]]] = [
        ("none", "Docs/", lambda _: None),
        ("one in a folder", "docs/", holding(".github/copilot-instructions.md", names)),
        (
            "one that names both",
            "Docs/",
            holding("CLAUDE.md", f"{names}Then ./Docs/boot-profile.md.\n"),
        ),
        (
            "one that names another file",
            "Docs/",
            holding("CLAUDE.md", "Read ./docs/handbook/notes.md.\n"),
        ),
        ("a file that is no entrypoint", "Docs/", holding("README.md", names)),
        ("a folder at the name", "Docs/", holding("CLAUDE.md/notes.md", names)),
        (
            "one that is not UTF-8",
            "docs/",
            lambda d: (d / "CLAUDE.md").write_bytes(f"caf\u00e9: {names}".encode("latin-1")),
        ),
    ]
    if not WINDOWS:
        rows += [
            ("one linked outside", "Docs/", linked(outside / "agents.md", {})),
            ("one that dangles", "Docs/", linked("nothing-here.md", {}, "CLAUDE.md")),
            ("one linked inside", "docs/", linked("team/agents.md", {"team/agents.md": names})),
        ]
        # A file in leji's own folder is not read here, whatever it names.
        for own in (BRIEF, ".leji/mounts/agents.md", ".leji/.gitignore"):
            rows.append((f"one linked to {own}", "Docs/", linked(own, {own: names})))
    if not READS_ALL:
        rows.append(("one that cannot be read", "Docs/", closed))
    for n, (label, want, setup) in enumerate(rows):
        directory = repo(tmp_path / f"repo-{n}", {"Docs/handbook/notes.md": "# Notes\n"})
        setup(directory)
        # Leji writes in its own folder, so the rows linked into it are run for real too.
        for dry_run in (True, False) if label.startswith("one linked to") else (True,):
            result = init_layer(str(directory), yes=True, dry_run=dry_run)
            assert result.manifest["rootPath"] == want, label


@pytest.mark.parametrize(
    ("root", "standing", "want"),
    [(".", "Docs", "."), ("handbook/team", "Handbook", "handbook/team/")],
)
def test_scaffold_layout_a_root_of_dot_or_of_several_names_stays_as_asked(
    root: str, standing: str, want: str, tmp_path: Path
) -> None:
    repo(tmp_path, {f"{standing}/notes.md": "# Notes\n"})
    init_answering(tmp_path, root=root)
    assert manifest_of(tmp_path)["rootPath"] == want


def test_scaffold_layout_the_root_asked_for_is_not_respelled_to_lejis_own_folder(
    tmp_path: Path,
) -> None:
    repo(tmp_path, {".leji/mounts/held.md": "Held.\n"})
    if stands(tmp_path, ".LEJI"):
        pytest.skip("this filesystem folds letter case, so the two names are one folder")
    init_answering(tmp_path, root=".LEJI/")
    assert manifest_of(tmp_path)["rootPath"] == ".LEJI/"
    assert stands(tmp_path, ".LEJI/boot-profile.md")
    assert sorted(os.listdir(tmp_path / ".leji")) == [".gitignore", "mounts", "work"]


@pytest.mark.parametrize("kind", ["a file", "a link"])
def test_scaffold_layout_a_link_or_a_file_in_another_letter_case_is_not_taken_for_the_root(
    kind: str, tmp_path: Path
) -> None:
    if kind == "a link":
        repo(tmp_path, {"team/notes.md": "# Notes\n"})
        link(tmp_path / "team", tmp_path / "Docs", junction=True)
    else:
        repo(tmp_path, {"Docs": "a file\n"})
        if stands(tmp_path, "docs"):
            pytest.skip("this filesystem folds letter case, so the file is at the root itself")
    assert init_layer(str(tmp_path), yes=True, dry_run=True).manifest["rootPath"] == "docs/"


@pytest.mark.skipif(READS_ALL, reason="this account lists any folder")
def test_scaffold_layout_a_repository_folder_that_cannot_be_listed_keeps_the_root_asked_for(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    directory = repo(tmp_path / "repo", {"Docs/notes.md": "# Notes\n"})
    directory.chmod(0o311)
    try:
        code, out, err = leji(capsys, "init", "--dir", str(directory), "--yes", "--dry-run")
    finally:
        directory.chmod(0o755)
    # On a disk that folds letter case the later look at the root itself then ends the run.
    if code == 0:
        assert "create      docs/boot-profile.md" in out
    else:
        assert err == UNSETTLED


@pytest.mark.skipif(WINDOWS, reason="a link needs a privilege")
def test_scaffold_layout_the_root_is_read_through_links_spelled_by_the_path_that_was_typed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    named = {"Docs/notes.md": "# Notes\n", "team.md": "Read docs/boot-profile.md.\n"}
    directory = repo(tmp_path / "named", named)
    typed = through_a_link(directory)
    link(typed / "team.md", directory / "CLAUDE.md")
    for dry_run in (True, False):
        manifest = init_layer(str(typed), yes=True, dry_run=dry_run).manifest
        assert manifest["rootPath"] == "docs/"

    # A context root that is such a link is looked in as well, though its write is refused.
    for command, boot in (
        ("init", "skip        docs/boot-profile.md"),
        ("adopt", "create      docs/leji-boot-profile.md"),
    ):
        handbook = {"handbook/engineering/a.md": "# A\n", "handbook/boot-profile.md": "# Ours\n"}
        directory = repo(tmp_path / command, handbook)
        typed = through_a_link(directory)
        link(typed / "handbook", directory / "docs")
        code, out, err = leji(capsys, command, "--dir", str(typed), "--yes", "--dry-run")
        assert code == 0, err
        assert "   create      docs/leji-engineering/invariants.md\n" in out
        assert f"   {boot}\n" in out


# --- a brief that stands from an earlier run ---


def brief_at(n: int) -> str:
    return BRIEF.replace(".md", f"-{n}.md")


def earlier_line(n: int) -> str:
    return f"The name {BRIEF} is taken; this run's brief is {brief_at(n)}."


EARLIER_BRIEF = (
    RELEASED / "init" / ".leji-seed" / "work" / "onboarding-brief.md"
).read_bytes().decode("utf-8") + "\nA note of ours.\n"


def assert_own_brief(directory: Path, rel: str) -> None:
    """Fail unless the brief at ``rel`` is this run's, and names itself as the file to
    delete."""
    text = read(directory, rel)
    assert f"this brief (`{rel}`)" in text
    assert text.count(".leji/work/onboarding-brief") == 1, "it names no other brief"


GUARD = ".leji/work/hooks/approval-guard.mjs"
SETTINGS = ".claude/settings.json"
IGNORE = ".leji/.gitignore"


def over_a_brief(rel: str) -> str:
    return f'refusing to write through a symlink that leads to an onboarding brief: "{rel}"'


@BOTH
@pytest.mark.parametrize("n", [2, 3])
def test_scaffold_layout_an_earlier_brief_is_left_and_this_runs_takes_the_next_name(
    n: int, command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {BRIEF: EARLIER_BRIEF, **({brief_at(2): "Another.\n"} if n == 3 else {})})
    before = hashes(tmp_path)

    code, out, err = leji(capsys, command, "--dir", str(tmp_path), "--yes", "--dry-run")
    assert code == 0, err
    assert f"   create      {brief_at(n)}\n" in out
    assert f"\n\n{earlier_line(n)}\n\nNo files written" in out
    assert hashes(tmp_path) == before, "the preview writes nothing"

    code, out, err = leji(capsys, command, "--dir", str(tmp_path), "--yes")
    assert code == 0, err
    assert f"   leji.json\n\n{earlier_line(n)}\n\n" in out
    assert f"   {brief_at(n)}\n" in out, "the written list names it"
    for host in ("claude", "codex"):
        assert f'   {host} "Read ./{brief_at(n)} and follow it."\n' in out
    assert out.count(BRIEF) == 1, "only the line names the earlier brief"
    assert_kept(tmp_path, before)
    assert_own_brief(tmp_path, brief_at(n))
    assert_valid(capsys, tmp_path)


@BOTH
def test_scaffold_layout_the_line_about_an_earlier_brief_is_the_last_and_json_has_none(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {BRIEF: EARLIER_BRIEF, "docs/engineering/a.md": "# A\n"})
    preview = scaffold(command, tmp_path, dry_run=True)
    code, out, err = leji(capsys, command, "--dir", str(tmp_path), "--yes", "--json")
    assert code == 0, err
    assert "is taken" not in out
    assert brief_at(2) in json.loads(out)["written"]
    assert len(preview.notices) == 2
    assert preview.notices[-1] == earlier_line(2)
    assert preview.brief_path == brief_at(2)


class _Terminal(io.StringIO):
    """Standard input that reports a terminal."""

    def isatty(self) -> bool:
        return True


@BOTH
@pytest.mark.skipif(WINDOWS, reason="the stand-in for the agent is a shell script")
@pytest.mark.skipif(shutil.which("node") is None, reason="the guard is a Node script")
def test_scaffold_layout_the_agent_and_the_guard_are_given_this_runs_brief(
    command: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    directory = repo(tmp_path / "repo", {BRIEF: EARLIER_BRIEF})
    # The earlier run's guard, which names the earlier brief: this run rewrites it.
    ensure_approval_guard(str(directory), "docs/")
    log = tmp_path / "calls"
    agent = repo(tmp_path / "bin", {"claude": f"#!/bin/sh\necho \"$*\" >> '{log}'\n"}) / "claude"
    agent.chmod(0o755)
    monkeypatch.setenv("PATH", f"{agent.parent}{os.pathsep}{os.environ['PATH']}")
    # Yes to the approval guard, and Enter, the default, to every other question.
    monkeypatch.setattr(sys, "stdin", _Terminal())
    monkeypatch.setattr(init_cmd, "read_answer", lambda q: "y" if "onboarding guard" in q else "")
    code, out, err = leji(capsys, command, "--dir", str(directory), "--agent", "claude")
    assert code == 0, out + err
    assert log.read_text().splitlines()[-1] == f"Read ./{brief_at(2)} and follow it."

    def guarded() -> int:
        guard = directory / ".leji" / "work" / "hooks" / "approval-guard.mjs"
        env = {**os.environ, "CLAUDE_PROJECT_DIR": str(directory)}
        return subprocess.run(
            ["node", str(guard)], input=b"{}", env=env, capture_output=True, check=False
        ).returncode

    assert guarded() == 2, "the question waits for the proposal"
    (directory / brief_at(2)).unlink()
    assert guarded() == 0, "the guard ends with this run's brief, though the earlier one stands"
    assert read(directory, BRIEF) == EARLIER_BRIEF


TEAM_BRIEF = "handbook/onboarding.md"


def held_by(kind: str, directory: Path, outside: Path) -> None:
    """Make what ``kind`` names stand at the brief's name."""
    at = directory / BRIEF
    at.parent.mkdir(parents=True)
    links: dict[str, Path | str] = {
        "a link to a team file": f"../../{TEAM_BRIEF}",
        "a link into .leji/mounts": "../mounts/held.md",
        "a link to nothing in .leji/mounts": "../mounts/none.md",
        "a link outside": outside / "theirs.md",
        "a dangling link": "../../nothing-here.md",
        "a link to itself": "onboarding-brief.md",
    }
    if kind in links:
        at.symlink_to(links[kind])
    elif kind == "a folder":
        write(at, "notes.md", "# Notes\n")
    elif kind == "a hard link":
        os.link(directory / TEAM_BRIEF, at)
    elif kind == "a junction":
        link(directory / "handbook", at, junction=True)
    else:
        at.write_bytes(b"Ours.\n")
        at.chmod(0 if kind == "an unreadable file" else 0o444)


@BOTH
@pytest.mark.parametrize(
    "kind",
    [
        "a folder",
        "a read-only file",
        "a hard link",
        "a junction",
        *(
            pytest.param(kind, marks=pytest.mark.skipif(WINDOWS, reason="a link needs a privilege"))
            for kind in (
                "a link to a team file",
                "a link into .leji/mounts",
                "a link to nothing in .leji/mounts",
                "a link outside",
                "a dangling link",
                "a link to itself",
            )
        ),
        pytest.param(
            "an unreadable file",
            marks=pytest.mark.skipif(READS_ALL, reason="this account reads any file"),
        ),
    ],
)
def test_scaffold_layout_whatever_stands_at_the_briefs_name_is_left(
    kind: str, command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    outside = repo(tmp_path / "outside", {"theirs.md": "Theirs.\n"})
    directory = repo(
        tmp_path / "repo", {TEAM_BRIEF: "# How we start\n", ".leji/mounts/held.md": "Held.\n"}
    )
    held_by(kind, directory, outside)

    def entries() -> list[tuple[object, ...]]:
        held = [directory / rel for rel in (BRIEF, TEAM_BRIEF, ".leji/mounts/held.md")]
        stats = [(at, at.lstat()) for at in (*held, outside / "theirs.md")]
        return [
            (st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, at.is_symlink() and os.readlink(at))
            for at, st in stats
        ]

    before = entries()
    code, out, err = leji(capsys, command, "--dir", str(directory), "--yes", "--dry-run")
    assert code == 0, err
    assert f"   create      {brief_at(2)}\n" in out
    assert f"\n\n{earlier_line(2)}\n\n" in out
    code, out, err = leji(capsys, command, "--dir", str(directory), "--yes")
    assert code == 0, err
    assert entries() == before
    assert not stands(directory, "nothing-here.md")
    assert not stands(directory, ".leji/mounts/none.md")
    assert sorted(os.listdir(directory / ".leji" / "work")) == [
        "onboarding-brief-2.md",
        "onboarding-brief.md",
    ]
    assert f"\n\n{earlier_line(2)}\n\n" in out
    assert_own_brief(directory, brief_at(2))


@BOTH
@pytest.mark.skipif(WINDOWS, reason="a link needs a privilege")
@pytest.mark.parametrize(
    ("standing", "target", "n", "line"),
    [
        pytest.param({}, BRIEF, 2, False, id="the first name"),
        pytest.param({}, ".leji/work/Onboarding-Brief.md", 2, False, id="another letter case"),
        pytest.param({BRIEF: EARLIER_BRIEF}, brief_at(2), 3, True, id="a numbered name"),
        pytest.param({}, brief_at(2), 1, False, id="a name past the free one"),
        pytest.param({brief_at(2): "Another.\n"}, BRIEF, 3, False, id="the next one taken"),
        pytest.param({}, "team.md", 2, False, id="through a second link"),
        pytest.param({}, f"../outside/{BRIEF}", 1, False, id="outside the repository"),
    ],
)
def test_scaffold_layout_a_name_a_broken_entrypoint_leads_to_is_not_used(
    standing: dict[str, str],
    target: str,
    n: int,
    line: bool,
    command: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    (tmp_path / "outside").mkdir()
    directory = repo(tmp_path / "repo", standing)
    (directory / "CLAUDE.md").symlink_to(target)
    if target == "team.md":
        (directory / "team.md").symlink_to(f"./{BRIEF}")
    rel = BRIEF if n == 1 else brief_at(n)
    preview = leji(capsys, command, "--dir", str(directory), "--yes", "--dry-run")
    run = leji(capsys, command, "--dir", str(directory), "--yes")
    for code, out, err in (preview, run):
        assert code == 0, err
        assert out.count("is taken") == line
        assert not line or f"\n\n{earlier_line(n)}\n\n" in out
    assert f"   create      {rel}\n" in preview[1]
    assert f'   claude "Read ./{rel} and follow it."\n' in run[1]
    assert_own_brief(directory, rel)
    assert not (directory / "CLAUDE.md").exists(), "the entrypoint stays broken"
    # What validate says is what it says with no brief there at all.
    after = leji(capsys, "validate", "--root", str(directory))
    (directory / rel).unlink()
    assert after == leji(capsys, "validate", "--root", str(directory))
    assert after[0] == 0, after[1]


@BOTH
@pytest.mark.skipif(WINDOWS, reason="a link needs a privilege")
def test_scaffold_layout_a_link_spelled_by_the_path_that_was_typed_reaches_a_brief_too(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    waiting = repo(tmp_path / "waiting")
    typed = through_a_link(waiting)
    link(typed / BRIEF, waiting / "CLAUDE.md")
    code, out, err = leji(capsys, command, "--dir", str(typed), "--yes", "--dry-run")
    assert code == 0, err
    assert f"   create      {brief_at(2)}\n" in out
    code, _, err = leji(capsys, command, "--dir", str(typed), "--yes")
    assert code == 0, err
    assert_own_brief(waiting, brief_at(2))
    assert not stands(waiting, BRIEF)
    assert not (waiting / "CLAUDE.md").exists(), "it stays broken"

    # The in-place check finds the workspace and `.gitignore` through such a link as well.
    one = (
        f'".gitignore" and "{BRIEF}" are one file on disk, so adding the ".leji/" line would '
        "change the brief too; make them separate files and run again; nothing was written"
    )
    refused = 'refusing to write through a symlink that escapes the target: ".gitignore"'
    for file, held, at, target, error in (
        (".gitignore", "notes", ".leji/work", "notes", one),
        ("ignored", ".leji/work", ".gitignore", "ignored", refused),
    ):
        directory = repo(tmp_path / file.strip("."), {file: "node_modules/\n"})
        typed = through_a_link(directory)
        (directory / ".leji").mkdir()
        work = directory / held
        work.mkdir()
        os.link(directory / file, work / Path(BRIEF).name)
        link(typed / target, directory / at)
        for flags in (["--dry-run"], []):
            ended = leji(capsys, command, "--dir", str(typed), "--yes", *flags)
            assert ended == (2, "", f"leji: {error}\n")
            assert os.listdir(work) == [Path(BRIEF).name]
            assert not stands(directory, "leji.json")
            assert not stands(directory, "docs")
            assert read(directory, file) == "node_modules/\n"


@BOTH
@pytest.mark.parametrize("text", ["node_modules/\n", "node_modules/\r\n.leji/\r\n"])
@pytest.mark.parametrize(
    ("rel", "mode"),
    [
        pytest.param(BRIEF, 0o755, id="the first name"),
        pytest.param(brief_at(2), 0o755, id="a numbered name with the first one free"),
        pytest.param(".leji/work/Onboarding-Brief.md", 0o755, id="another letter case"),
        pytest.param(
            BRIEF,
            0o311,
            id="a folder that cannot be listed",
            marks=pytest.mark.skipif(READS_ALL, reason="this account lists any folder"),
        ),
    ],
)
def test_scaffold_layout_a_brief_that_is_one_file_with_gitignore_ends_the_run(
    rel: str,
    mode: int,
    text: str,
    command: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    repo(tmp_path, {".gitignore": text, "src/a.md": "# A\n"})
    work = tmp_path / ".leji" / "work"
    work.mkdir(parents=True)
    os.link(tmp_path / ".gitignore", tmp_path / rel)
    before = hashes(tmp_path)
    work.chmod(mode)
    preview = leji(capsys, command, "--dir", str(tmp_path), "--yes", "--dry-run")
    run = leji(capsys, command, "--dir", str(tmp_path), "--yes")
    work.chmod(0o755)
    if ".leji/" in text:
        assert (preview[0], run[0]) == (0, 0), preview[2] + run[2]
        assert_kept(tmp_path, before)
        return
    message = (
        f'leji: ".gitignore" and "{rel}" are one file on disk, so adding the ".leji/" line would '
        "change the brief too; make them separate files and run again; nothing was written\n"
    )
    assert preview == (2, "", message)
    assert run == (2, "", message)
    assert hashes(tmp_path) == before


TEAM_GUIDE = "team/guide.md"


@pytest.mark.parametrize(
    ("rel", "text", "flags", "refused"),
    [
        pytest.param("CLAUDE.md", "# Ours\n", ["--wire-adapters"], True, id="being converted"),
        pytest.param(
            "CLAUDE.md",
            short_adapter_content(BOOT),
            ["--wire-adapters"],
            True,
            id="a redirect in the shorter form",
        ),
        pytest.param("CLAUDE.md", "# Ours\n", [], False, id="left alone"),
        pytest.param(
            "CLAUDE.md", adapter_content(BOOT), ["--wire-adapters"], False, id="already redirects"
        ),
        pytest.param(
            TEAM_GUIDE,
            "# Ours\n",
            ["--wire-adapters"],
            False,
            id="a document an entrypoint links to",
            marks=pytest.mark.skipif(WINDOWS, reason="a link needs a privilege"),
        ),
    ],
)
def test_scaffold_layout_a_brief_that_is_one_file_with_an_entrypoint_being_converted_ends_the_run(
    rel: str,
    text: str,
    flags: list[str],
    refused: bool,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    repo(tmp_path, {rel: text})
    if rel == TEAM_GUIDE:
        (tmp_path / "CLAUDE.md").symlink_to(rel)
    (tmp_path / ".leji" / "work").mkdir(parents=True)
    os.link(tmp_path / rel, tmp_path / BRIEF)
    before = hashes(tmp_path)
    preview = leji(capsys, "adopt", "--dir", str(tmp_path), "--yes", "--dry-run", *flags)
    assert hashes(tmp_path) == before
    run = leji(capsys, "adopt", "--dir", str(tmp_path), "--yes", *flags)
    if not refused:
        assert (preview[0], run[0]) == (0, 0), preview[2] + run[2]
        assert_kept(tmp_path, before)
        assert_own_brief(tmp_path, brief_at(2))
        return
    message = (
        f'leji: "CLAUDE.md" and "{BRIEF}" are one file on disk, so writing the redirect would '
        "change the brief too; make them separate files and run again; nothing was written\n"
    )
    assert preview == (2, "", message)
    assert run == (2, "", message)
    assert hashes(tmp_path) == before


LINE = 'adding the ".leji/" line'
REDIRECT = "writing the redirect"


@pytest.mark.skipif(READS_ALL, reason="this account lists any folder")
@pytest.mark.parametrize(
    ("command", "mode", "second", "text", "act"),
    [
        pytest.param(command, *row, id=f"{command}, {label}")
        for command in ("init", "adopt")
        for label, *row in [
            ("a workspace that cannot be listed", 0o311, "a brief", "node_modules/\n", LINE),
            ("one whose files cannot be looked at", 0o444, "a brief", "node_modules/\n", LINE),
            ("another file is the second name", 0o311, "copy", "node_modules/\n", LINE),
            ("one name", 0o311, None, "node_modules/\n", None),
            ("the line is there", 0o311, "a brief", ".leji/\n", None),
            ("no workspace", None, "copy", "node_modules/\n", None),
            ("an entrypoint", 0o311, "a brief", "# Ours\n", REDIRECT),
            ("an entrypoint with one name", 0o311, None, "# Ours\n", None),
        ]
        if command == "adopt" or row[2] != "# Ours\n"
    ],
)
def test_scaffold_layout_a_file_with_more_names_ends_the_run_where_briefs_cannot_be_seen(
    command: str,
    mode: int | None,
    second: str | None,
    text: str,
    act: str | None,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    file, flags = (".gitignore", []) if text != "# Ours\n" else ("CLAUDE.md", ["--wire-adapters"])
    repo(tmp_path, {file: text})
    work = tmp_path / ".leji" / "work"
    if mode is not None:
        work.mkdir(parents=True)
    if second is not None:
        os.link(tmp_path / file, tmp_path / (brief_at(2) if second == "a brief" else second))
    before = hashes(tmp_path)
    if mode is not None:
        work.chmod(mode)
    preview = leji(capsys, command, "--dir", str(tmp_path), "--yes", "--dry-run", *flags)
    ran = leji(capsys, command, "--dir", str(tmp_path), "--yes", *flags)
    work.chmod(0o755)
    if act is None:
        assert preview[0] == 0, preview[2]
        assert ran[0] == 0, ran[2]
        assert_own_brief(tmp_path, BRIEF)
        return
    error = (
        f'leji: "{file}" has more than one name on disk and not every file in ".leji/work" can be '
        f"looked at, so {act} could change an earlier brief; make that folder readable and run "
        "again; nothing was written\n"
    )
    assert preview == (2, "", error)
    assert ran == (2, "", error)
    assert hashes(tmp_path) == before


@BOTH
@pytest.mark.skipif(READS_ALL, reason="this account lists any folder")
def test_scaffold_layout_a_closed_folder_above_the_workspace_ends_the_run_too(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {".gitignore": "node_modules/\n"})
    (tmp_path / ".leji" / "work").mkdir(parents=True)
    os.link(tmp_path / ".gitignore", tmp_path / brief_at(2))
    before = hashes(tmp_path)
    (tmp_path / ".leji").chmod(0o311)
    ended = [
        leji(capsys, command, "--dir", str(tmp_path), "--yes", *flags)
        for flags in (["--dry-run"], [])
    ]
    (tmp_path / ".leji").chmod(0o755)
    # Whether the workspace can still be listed is the system's to say, so either reason may
    # be given.
    for code, out, err in ended:
        assert (code, out) == (2, "")
        assert err.startswith('leji: ".gitignore" ')
        assert err.endswith(" nothing was written\n")
    assert hashes(tmp_path) == before


@BOTH
@pytest.mark.skipif(WINDOWS, reason="a link needs a privilege")
@pytest.mark.parametrize(
    "to", ["../onboarding-brief.md", "../onboarding-brief-2.md", "the path that was typed"]
)
def test_scaffold_layout_the_guard_is_not_written_over_a_brief(
    to: str,
    command: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    directory = repo(tmp_path / "repo", {BRIEF: EARLIER_BRIEF})
    typed = through_a_link(directory)
    target = to if to.startswith("..") else str(typed / BRIEF)
    (directory / GUARD).parent.mkdir()
    link(target, directory / GUARD)
    agent = repo(tmp_path / "bin", {"claude": "#!/bin/sh\n"}) / "claude"
    agent.chmod(0o755)
    monkeypatch.setenv("PATH", f"{agent.parent}{os.pathsep}{os.environ['PATH']}")
    code, out, err = leji(capsys, command, "--dir", str(typed), "--yes", "--dry-run")
    assert code == 0, err
    assert f"   create      {brief_at(2)}\n" in out
    monkeypatch.setattr(sys, "stdin", _Terminal())
    monkeypatch.setattr(init_cmd, "read_answer", lambda q: "y" if "onboarding guard" in q else "")
    code, out, err = leji(capsys, command, "--dir", str(typed), "--agent", "claude")
    assert code == 2, out
    assert err == f"leji: {over_a_brief(GUARD)}\n"
    assert read(directory, BRIEF) == EARLIER_BRIEF
    assert_own_brief(directory, brief_at(2))
    assert os.readlink(directory / GUARD) == target
    assert not stands(directory, SETTINGS)


@pytest.mark.skipif(WINDOWS, reason="a link needs a privilege")
@pytest.mark.parametrize(
    ("links", "refused"),
    [
        # Each link is made from its name to its target, in a repository that has `notes/`.
        pytest.param([(GUARD, "../onboarding-brief-7.md")], GUARD, id="a name nothing stands at"),
        pytest.param([(GUARD, "../../../next"), ("next", BRIEF)], GUARD, id="a second link"),
        pytest.param(
            [(".leji/work/hooks", "../../kept"), ("kept/approval-guard.mjs", f"../{BRIEF}")],
            GUARD,
            id="a hooks folder that is a link",
        ),
        pytest.param(
            [(brief_at(3), "../../notes/a.json"), (GUARD, "../../../notes/a.json")],
            GUARD,
            id="the file a brief links to",
        ),
        pytest.param(
            [(brief_at(3), "../../notes/a.json"), (SETTINGS, "../notes/a.json")],
            SETTINGS,
            id="the settings, to the file a brief links to",
        ),
        pytest.param([(SETTINGS, f"../{BRIEF}")], SETTINGS, id="the settings, to a brief"),
        pytest.param([(IGNORE, "work/onboarding-brief.md")], IGNORE, id="the ignore file"),
        pytest.param(
            [(IGNORE, "work/onboarding-brief-7.md")],
            IGNORE,
            id="the ignore file, to a name nothing stands at",
        ),
        pytest.param([(GUARD, "../../../notes/a.json")], None, id="elsewhere"),
        pytest.param([(GUARD, "../onboarding-brief.txt")], None, id="elsewhere in the workspace"),
    ],
)
def test_scaffold_layout_neither_file_of_the_guard_is_written_over_a_brief(
    links: list[tuple[str, str]], refused: str | None, tmp_path: Path
) -> None:
    repo(tmp_path, {BRIEF: EARLIER_BRIEF, "notes/a.json": "{}\n"})
    for at, target in links:
        (tmp_path / at).parent.mkdir(parents=True, exist_ok=True)
        link(target, tmp_path / at)
    if refused is None:
        assert ensure_approval_guard(str(tmp_path), "docs/") == "installed"
        assert "AskUserQuestion" in read(tmp_path, GUARD)
    else:
        with pytest.raises(RuntimeError) as raised:
            ensure_approval_guard(str(tmp_path), "docs/")
        escapes = f'refusing to write through a symlink that escapes the target: "{refused}"'
        escaping = refused == IGNORE or (SETTINGS, f"../{BRIEF}") in links
        assert str(raised.value) == (escapes if escaping else over_a_brief(refused))
        assert read(tmp_path, "notes/a.json") == "{}\n"
        assert not stands(tmp_path, brief_at(7))
        if refused == SETTINGS:
            assert not stands(tmp_path, GUARD), "no script is written"
    assert read(tmp_path, BRIEF) == EARLIER_BRIEF


@BOTH
@pytest.mark.skipif(WINDOWS, reason="a link needs a privilege")
def test_scaffold_layout_settings_that_hold_the_guard_are_no_reason_to_refuse_it(
    command: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    directory = repo(tmp_path / "repo", {})
    settings = directory / SETTINGS
    # The earlier run's guard; its settings are the file the earlier brief links to.
    ensure_approval_guard(str(directory), "docs/")
    link("../../.claude/settings.json", directory / BRIEF)
    held = (settings.read_bytes(), settings.lstat().st_ino)
    log = tmp_path / "calls"
    agent = repo(tmp_path / "bin", {"claude": f"#!/bin/sh\necho \"$*\" >> '{log}'\n"}) / "claude"
    agent.chmod(0o755)
    monkeypatch.setenv("PATH", f"{agent.parent}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setattr(sys, "stdin", _Terminal())
    monkeypatch.setattr(init_cmd, "read_answer", lambda q: "y" if "onboarding guard" in q else "")
    code, out, err = leji(capsys, command, "--dir", str(directory), "--agent", "claude")
    assert code == 0, out + err
    present = "Onboarding guard already present in this repository; refreshed the script.\n"
    assert present in out
    assert (settings.read_bytes(), settings.lstat().st_ino) == held
    assert os.readlink(directory / BRIEF) == "../../.claude/settings.json"
    assert f"'{Path(brief_at(2)).name}'" in read(directory, GUARD), "the script is this run's"
    assert log.read_text().splitlines()[-1] == f"Read ./{brief_at(2)} and follow it."


@pytest.mark.skipif(WINDOWS, reason="a link needs a privilege")
def test_scaffold_layout_a_script_of_the_guard_that_needs_no_write_is_no_reason_to_refuse_it(
    tmp_path: Path,
) -> None:
    repo(tmp_path, {"notes/a.md": "# A\n"})
    kept = tmp_path / "notes" / "guard.mjs"
    ensure_approval_guard(str(tmp_path), "docs/")
    (tmp_path / GUARD).rename(kept)
    link("../../../notes/guard.mjs", tmp_path / GUARD)
    link("../../notes/guard.mjs", tmp_path / brief_at(3))
    inode = kept.stat().st_ino
    assert ensure_approval_guard(str(tmp_path), "docs/") == "unchanged"
    assert kept.stat().st_ino == inode, "the file is not written"
    # Another brief's name changes the script, so now it would be written.
    with pytest.raises(RuntimeError) as raised:
        ensure_approval_guard(str(tmp_path), "docs/", None, brief_at(2))
    assert str(raised.value) == over_a_brief(GUARD)
    assert kept.stat().st_ino == inode


@BOTH
def test_scaffold_layout_a_workspace_linked_to_a_team_folder_keeps_the_teams_file(
    command: str, tmp_path: Path
) -> None:
    repo(tmp_path, {"handbook/onboarding-brief.md": "# Ours\n", ".leji/mounts/held.md": "Held.\n"})
    link(tmp_path / "handbook", tmp_path / ".leji" / "work", junction=True)
    result = scaffold(command, tmp_path)
    assert result.brief_path == brief_at(2)
    assert result.notices == [earlier_line(2)]
    assert read(tmp_path, "handbook/onboarding-brief.md") == "# Ours\n"
    assert_own_brief(tmp_path, brief_at(2))


@BOTH
@pytest.mark.parametrize(
    ("place", "error"),
    [
        ("linked outside", "leji: refusing to write through a symlink"),
        ("linked into mounts", "leji: refusing to write"),
        pytest.param(
            "closed to writing",
            os.strerror(errno.EACCES),
            marks=pytest.mark.skipif(READS_ALL, reason="this account writes in any folder"),
        ),
        pytest.param(
            "closed",
            "leji: refusing to write",
            marks=pytest.mark.skipif(READS_ALL, reason="this account reads any folder"),
        ),
    ],
)
def test_scaffold_layout_a_workspace_the_brief_may_not_be_written_in_is_refused_as_before(
    place: str, error: str, command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    outside = repo(tmp_path / "outside", {"onboarding-brief.md": "Theirs.\n"})
    # What stands behind a workspace the brief is refused in decides no name.
    directory = repo(tmp_path / "repo", {".leji/mounts/onboarding-brief.md": "Held.\n"})
    work = directory / ".leji" / "work"
    if place.startswith("closed"):
        work.mkdir()
        work.chmod(0 if place == "closed" else 0o555)
    else:
        link(outside if place == "linked outside" else work.parent / "mounts", work, junction=True)
    theirs = hashes(outside)
    code, out, err = leji(capsys, command, "--dir", str(directory), "--yes", "--dry-run")
    assert code == 0, err
    assert f"   create      {BRIEF}\n" in out
    assert "onboarding-brief-" not in out
    assert "is taken" not in out
    code, _, err = leji(capsys, command, "--dir", str(directory), "--yes")
    assert code == 2
    assert error in err
    assert hashes(outside) == theirs
    assert os.listdir(directory / ".leji" / "mounts") == ["onboarding-brief.md"]


# --- a page that cannot be written ---

RULES = "docs/governance/operating-rules.md"
BOOT_PAGE = "docs/boot-profile.md"
#: Every question of ``leji init`` answered with Enter.
ENTER = "\n" * 20
NEEDS_LINKS = pytest.mark.skipif(WINDOWS, reason="a link needs a privilege")


def page_refused(rel: str) -> str:
    return f'leji: refusing to write through a symlink that escapes the target: "{rel}"\n'


def tree(directory: Path) -> list[str]:
    """Every name under ``directory``, folders included: a link with its target, a file with
    its bytes, and any other entry, which a read could wait on, with its kind alone."""
    out: list[str] = []
    for at, folders, names in os.walk(directory):
        for name in (*folders, *names):
            entry = Path(at) / name
            if entry.is_symlink():
                held = f"-> {os.readlink(entry)}"
            elif entry.is_file():
                held = repr(entry.read_bytes())
            else:
                held = "folder" if entry.is_dir() else "other"
            out.append(f"{entry.relative_to(directory).as_posix()} {held}")
    return sorted(out)


def link_at(directory: Path, rel: str, target: Path | str) -> None:
    (directory / rel).parent.mkdir(parents=True, exist_ok=True)
    (directory / rel).symlink_to(target)


def chain(directory: Path, count: int, end: str) -> None:
    """``count`` links from ``l000.md`` on, the last of them to ``end``."""
    for n in range(count):
        link_at(directory, f"l{n:03}.md", end if n == count - 1 else f"l{n + 1:03}.md")


@dataclass
class Ran:
    """One run of the CLI: what it returned and printed, and whether the tree is as it was."""

    what: str
    code: int
    out: str
    err: str
    same: bool
    directory: Path


def dry_and_real(
    at: Path, argv: list[str], setup: Callable[[Path], object], lines: str = ""
) -> list[Ran]:
    """The CLI in a process of its own, over a repository of its own that ``setup`` lays
    out, as a dry run and for real, ``lines`` on its standard input."""
    runs: list[Ran] = []
    for what in ("dry", "real"):
        directory = repo(at / what / "repo")
        setup(directory)
        before = tree(directory)
        r = subprocess.run(
            [sys.executable, "-m", "leji.cli", *argv, "--dir", str(directory)]
            + (["--dry-run"] if what == "dry" else []),
            input=lines.encode("utf-8"),
            capture_output=True,
            check=False,
        )
        out, err = (s.decode("utf-8").replace("\r\n", "\n") for s in (r.stdout, r.stderr))
        runs.append(Ran(what, r.returncode, out, err, tree(directory) == before, directory))
    return runs


def assert_page_refused(label: str, rel: str, runs: list[Ran]) -> None:
    """Fail unless the dry run and the run both end at ``rel`` with nothing changed."""
    for run in runs:
        assert (run.code, run.err, run.same) == (2, page_refused(rel), True), f"{label}, {run.what}"


def over_governance(command: str, at: Path, setup: Callable[[Path], object]) -> list[Ran]:
    """``command`` over a repository with a page under docs/governance/, so that it plans the
    operating rules: ``init`` asks, and ``adopt`` has an entrypoint to import."""

    def lay_out(directory: Path) -> None:
        write(directory, "docs/governance/notes.md", "# Notes\n")
        if command == "adopt":
            write(directory, "AGENTS.md", "# Rules\n")
        setup(directory)

    return dry_and_real(at, ["init"] if command == "init" else ["adopt", "--yes"], lay_out, ENTER)


@BOTH
def test_scaffold_layout_a_folder_at_a_pages_name_ends_the_run_before_its_first_write(
    command: str, tmp_path: Path
) -> None:
    runs = over_governance(command, tmp_path, lambda d: (d / RULES).mkdir())
    assert_page_refused("a folder", RULES, runs)


@BOTH
def test_scaffold_layout_a_repository_folder_that_does_not_exist_yet_has_no_page_to_refuse(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    directory = tmp_path / "new"
    code, _, err = leji(capsys, command, "--dir", str(directory), "--yes", "--dry-run")
    assert (code, err) == (0, "")
    assert not directory.exists(), "the preview makes no folder"
    code, _, err = leji(capsys, command, "--dir", str(directory), "--yes")
    assert (code, err) == (0, "")
    assert stands(directory, BOOT_PAGE)


@NEEDS_LINKS
@BOTH
def test_scaffold_layout_a_link_at_a_pages_name_that_leads_to_no_page_ends_the_run_before_its_first_write(
    command: str, tmp_path: Path
) -> None:
    outside = repo(
        tmp_path / "outside", {"there.md": "# Theirs\n", "secret.md": "Nobody reads this.\n"}
    )
    outputs: list[list[str]] = []
    for n, target in enumerate(
        ["gone.md", *(outside / name for name in ("there.md", "secret.md", "missing.md"))]
    ):
        at = tmp_path / str(n)
        runs = over_governance(command, at, lambda d, target=target: link_at(d, RULES, target))
        assert_page_refused(str(target), RULES, runs)
        outputs.append([run.out.replace(str(at), "") for run in runs])
    # What the outside file holds, and whether it is there, is told by nothing.
    assert outputs[1:] == [outputs[1]] * 3


def _broken_with_gitignore_outside(directory: Path) -> None:
    link_at(directory, BOOT_PAGE, "gone.md")
    link_at(directory, ".gitignore", directory.parent / "elsewhere")


@NEEDS_LINKS
@pytest.mark.parametrize(
    ("rel", "setup"),
    [
        pytest.param(BOOT_PAGE, lambda d: link_at(d, BOOT_PAGE, "gone.md"), id="a broken boot"),
        pytest.param(
            "AGENTS.md", lambda d: link_at(d, "AGENTS.md", "nothing-here.md"), id="a broken AGENTS"
        ),
        pytest.param(
            BOOT_PAGE, lambda d: link_at(d, BOOT_PAGE, "boot-profile.md"), id="a link to itself"
        ),
        pytest.param(
            "AGENTS.md",
            lambda d: (write(d, "team/a.md", "A\n"), link_at(d, "AGENTS.md", "team")),
            id="a link to a folder",
        ),
        pytest.param(
            BOOT_PAGE,
            lambda d: (
                write(d, "README.md", "# Ours\n"),
                link_at(d, BOOT_PAGE, "../README.md/child.md"),
            ),
            id="a child of a file",
        ),
        pytest.param(
            "AGENTS.md",
            lambda d: link_at(d, "AGENTS.md", "leji.json/child.md"),
            id="a child of leji.json",
        ),
        # The run cannot create a file at a name where a link stands, so that file is not to
        # come.
        *(
            pytest.param(
                "AGENTS.md",
                lambda d, earlier=earlier: (
                    link_at(d, earlier, "missing.md"),
                    link_at(d, "AGENTS.md", "missing.md"),
                ),
                id=f"beside a broken {earlier}",
            )
            for earlier in ("leji.json", ".gitignore")
        ),
        pytest.param(
            BOOT_PAGE, lambda d: link_at(d, BOOT_PAGE, "context-index.json"), id="the index"
        ),
        pytest.param(
            BOOT_PAGE, lambda d: link_at(d, BOOT_PAGE, "../AGENTS.md"), id="a page written later"
        ),
        pytest.param(
            "AGENTS.md",
            lambda d: (chain(d, 255, "leji.json"), link_at(d, "AGENTS.md", "l000.md")),
            id="a chain past the hop budget",
        ),
        pytest.param(
            "AGENTS.md", lambda d: os.mkfifo(d / "AGENTS.md"), id="an entry of another kind"
        ),
        pytest.param(BOOT_PAGE, _broken_with_gitignore_outside, id="the page before .gitignore"),
    ],
)
def test_scaffold_layout_init_yes_ends_before_its_first_write_at_a_page_no_write_can_make(
    rel: str, setup: Callable[[Path], object], tmp_path: Path
) -> None:
    assert_page_refused(rel, rel, dry_and_real(tmp_path, ["init", "--yes"], setup))


@NEEDS_LINKS
def test_scaffold_layout_a_page_linked_to_the_changelog_is_refused_at_the_indexed_level(
    tmp_path: Path,
) -> None:
    runs = dry_and_real(
        tmp_path,
        ["init", "--yes", "--level", "indexed"],
        lambda d: link_at(d, BOOT_PAGE, "context-changelog.json"),
    )
    assert_page_refused("the changelog", BOOT_PAGE, runs)


@NEEDS_LINKS
@pytest.mark.parametrize(
    ("argv", "rel", "target"),
    [
        (["init", "--yes"], "AGENTS.md", BOOT_PAGE),
        (["adopt", "--yes"], "AGENTS.md", BOOT_PAGE),
        (["init"], RULES, "../boot-profile.md"),
        (["init"], RULES, "../../leji.json"),
        (["init"], RULES, "../../.gitignore"),
        (["init"], RULES, "../../README.md"),
        (["init", "--yes"], "AGENTS.md", "l000.md"),
    ],
)
def test_scaffold_layout_a_page_that_a_link_gives_now_or_once_the_run_has_written_it_is_left_alone(
    argv: list[str], rel: str, target: str, tmp_path: Path
) -> None:
    def setup(directory: Path) -> None:
        write(directory, "README.md", "# Ours\n")
        if target == "l000.md":
            chain(directory, 254, "leji.json")
        link_at(directory, rel, target)

    for run in dry_and_real(tmp_path, argv, setup, ENTER):
        assert (run.code, run.err, run.same) == (0, "", run.what == "dry"), run.what
        assert os.readlink(run.directory / rel) == target
        assert read(run.directory, "README.md") == "# Ours\n"


@NEEDS_LINKS
@pytest.mark.parametrize("command", ["init", "adopt"])
@pytest.mark.parametrize("linked", [False, True], ids=["alone", "with AGENTS.md"])
@pytest.mark.parametrize("target", ["leji.json", ".gitignore", ".leji/mounts"])
def test_scaffold_layout_a_context_root_linked_to_where_no_page_can_be_made_ends_the_run_before_its_first_write(
    tmp_path: Path, target: str, linked: bool, command: str
) -> None:
    def setup(d: Path) -> None:
        if target == ".leji/mounts":
            write(d, ".leji/mounts/a.md", "A\n")
        link_at(d, "docs", target)
        if linked:
            link_at(d, "AGENTS.md", BOOT_PAGE)

    assert_page_refused(target, BOOT_PAGE, dry_and_real(tmp_path, [command, "--yes"], setup))


@NEEDS_LINKS
@pytest.mark.parametrize("command", ["init", "adopt"])
@pytest.mark.parametrize("target", ["kept", "gone", "LEJI.json"])
def test_scaffold_layout_a_context_root_linked_to_a_folder_there_or_not_gets_its_pages(
    tmp_path: Path, target: str, command: str
) -> None:
    def setup(d: Path) -> None:
        if target != "gone":
            write(d, f"{target}/ours.md", "Ours\n")
        link_at(d, "docs", target)
        link_at(d, "AGENTS.md", BOOT_PAGE)

    dry, real = dry_and_real(tmp_path, [command, "--yes"], setup)
    if target == "LEJI.json" and stands(dry.directory, "leji.json"):
        pytest.skip("this disk folds letter case")
    assert (dry.code, dry.err, dry.same) == (0, "", True)
    assert (real.code, real.err) == (0, "")
    assert stands(real.directory, f"{target}/boot-profile.md")


@NEEDS_LINKS
@pytest.mark.parametrize(
    ("root", "target"),
    [
        pytest.param("", "docs/BOOT-PROFILE.md", id="another letter case"),
        pytest.param("\u00c9quipe/", "\u00e9quipe/boot-profile.md", id="beyond ASCII"),
        pytest.param("\u00c9quipe/", "E\u0301quipe/boot-profile.md", id="decomposed"),
        pytest.param("doc\u212a/", "dock/boot-profile.md", id="a root that folds to ASCII"),
    ],
)
def test_scaffold_layout_a_page_linked_to_another_spelling_of_a_file_to_come_is_as_the_disk_takes_it(
    root: str, target: str, tmp_path: Path
) -> None:
    dry, real = dry_and_real(
        tmp_path, ["init"], lambda d: link_at(d, "AGENTS.md", target), typed_lines(root=root)
    )
    assert (dry.code, dry.err, dry.same) == (0, "", True)
    # The run came as far as its boot profile, so a refusal after it is the write's own: an
    # earlier one would leave the other spelling absent on any disk.
    for rel in ("leji.json", f"{root or 'docs/'}boot-profile.md"):
        assert stands(real.directory, rel), rel
    if not stands(real.directory, target):
        assert (real.code, real.err) == (2, page_refused("AGENTS.md")), "the write decides"
        pytest.skip("this disk tells the two spellings apart")
    assert (real.code, real.err) == (0, "")


@NEEDS_LINKS
def test_scaffold_layout_a_page_linked_to_a_file_to_come_is_left_alone_however_many_folders_are_missing_above_it(
    tmp_path: Path,
) -> None:
    # ``docs`` leads through 20 links to 9,000 folders, none of which stands.
    for n in range(20):
        below = "/".join(["a"] * 450)
        link_at(tmp_path, f"k{n}" if n else "docs", below if n == 19 else f"k{n + 1}/{below}")
    # Some systems refuse so long a path to the command before it looks at the pages, so the
    # look itself is called.
    writes = [PlannedWrite(rel, "") for rel in ("leji.json", BOOT_PAGE, "AGENTS.md")]
    for target in (BOOT_PAGE, "docs/BOOT-PROFILE.md"):
        (tmp_path / "AGENTS.md").unlink(missing_ok=True)
        link_at(tmp_path, "AGENTS.md", target)
        init_cmd._assert_pages_writable(str(tmp_path), writes, ["leji.json"])


@NEEDS_LINKS
@pytest.mark.parametrize(
    ("err", "setup"),
    [
        pytest.param(
            page_refused("AGENTS.md"),
            lambda d: link_at(d, "AGENTS.md", "leji.json/."),
            id="a text that goes on after a file to come",
        ),
        pytest.param(
            page_refused("AGENTS.md"),
            lambda d: (
                write(d, "README.md", "# Ours\n"),
                link_at(d, "AGENTS.md", "leji.json/../README.md"),
            ),
            id="a text that steps back from a file to come",
        ),
        pytest.param(
            page_refused(BOOT_PAGE),
            lambda d: (
                write(d, ".leji/mounts/a.md", "A\n"),
                link_at(d, BOOT_PAGE, "../.leji/mounts/a.md"),
            ),
            id="a file in the folder of leji",
        ),
        pytest.param(
            page_refused(BOOT_PAGE),
            lambda d: (
                (d.parent / "outside").mkdir(),
                link_at(d, "docs", d.parent / "outside"),
            ),
            id="a folder that links outside",
        ),
        # The first page makes a folder of that name, so no file is made there.
        pytest.param(
            page_refused("AGENTS.md"),
            lambda d: link_at(d, "docs", "AGENTS.md"),
            id="a context root that links to a page written later",
        ),
        pytest.param(
            page_refused(BOOT_PAGE),
            lambda d: (
                write(d, ".leji/mounts/boot-profile.md", "A\n"),
                link_at(d, "docs", ".leji/mounts"),
            ),
            id="a context root in the folder of leji where its boot profile stands",
        ),
        pytest.param(
            "leji: leji.json already exists here; init refuses to overwrite an existing layer\n",
            lambda d: link_at(d, "leji.json", "gone.json"),
            id="a broken leji.json",
        ),
        pytest.param(
            page_refused(brief_at(2)),
            lambda d: (
                write(d, ".leji/mounts/onboarding-brief.md/a.md", "A\n"),
                link_at(d, ".leji/work", "mounts"),
            ),
            id="a folder at the name of the brief",
        ),
    ],
)
def test_scaffold_layout_what_the_look_at_the_pages_cannot_tell_is_left_to_the_write(
    err: str, setup: Callable[[Path], object], tmp_path: Path
) -> None:
    dry, real = dry_and_real(tmp_path, ["init", "--yes"], setup)
    assert (dry.code, dry.err, dry.same) == (0, "", True)
    assert (real.code, real.err) == (2, err)
    # The refusal is the write's own: the manifest is written before it, but where the
    # manifest is what cannot be written.
    manifest = real.directory / "leji.json"
    assert manifest.is_symlink() == ("leji.json already" in err)
    assert manifest.is_file() == ("leji.json already" not in err)


@pytest.mark.skipif(READS_ALL, reason="this account looks in any folder")
def test_scaffold_layout_a_page_linked_into_a_folder_that_cannot_be_looked_in_is_left_to_the_write(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    for flags, want in ((["--dry-run"], (0, "")), ([], (2, page_refused(BOOT_PAGE)))):
        directory = repo(tmp_path / f"repo{len(flags)}", {"shut/rules.md": "# Rules\n"})
        link_at(directory, BOOT_PAGE, "../shut/rules.md")
        (directory / "shut").chmod(0)
        try:
            code, _, err = leji(capsys, "init", "--yes", "--dir", str(directory), *flags)
        finally:
            (directory / "shut").chmod(0o755)
        assert (code, err) == want, flags
        assert stands(directory, "leji.json") == (not flags), "the refusal is the write's own"


@NEEDS_LINKS
@pytest.mark.skipif(READS_ALL, reason="this account looks in any folder")
def test_scaffold_layout_a_broken_link_is_left_to_the_write_where_a_file_to_come_cannot_be_placed(
    tmp_path: Path,
) -> None:
    # The shut folder may hold a link that puts its page where AGENTS.md leads.
    link_at(tmp_path, "AGENTS.md", "missing.md")
    (tmp_path / "shut").mkdir()
    writes = [PlannedWrite(rel, "") for rel in ("shut/page.md", "AGENTS.md")]
    (tmp_path / "shut").chmod(0)
    try:
        init_cmd._assert_pages_writable(str(tmp_path), writes, [])
    finally:
        (tmp_path / "shut").chmod(0o755)
    with pytest.raises(init_cmd.InitPathError, match="AGENTS.md"):
        init_cmd._assert_pages_writable(str(tmp_path), writes, [])


@pytest.mark.skipif(READS_ALL, reason="this account reads any file")
def test_scaffold_layout_a_page_that_stands_and_cannot_be_read_is_no_reason_to_refuse_the_preview(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    directory = repo(tmp_path / "repo", {BOOT_PAGE: "# Ours\n"})
    (directory / BOOT_PAGE).chmod(0)
    code, out, err = leji(capsys, "init", "--yes", "--dry-run", "--dir", str(directory))
    assert (code, err) == (0, "")
    assert f"   skip        {BOOT_PAGE}\n" in out


# --- imports ---


@pytest.mark.parametrize(
    ("command", "present"),
    [
        pytest.param("adopt", True, id="adopt imports it, then wires"),
        pytest.param("adopt", False, id="adopt, then it is added and wired"),
        pytest.param("init", False, id="init, then it is added and wired"),
    ],
)
def test_scaffold_layout_an_entrypoint_is_imported_and_wired_into_a_layer_whose_names_moved(
    command: str, present: bool, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, EXISTING)
    before = hashes(tmp_path)
    if present:
        write(tmp_path, "CLAUDE.md", "Ask before a deploy.\n")
    scaffold(command, tmp_path)
    if not present:
        write(tmp_path, "CLAUDE.md", "Ask before a deploy.\n")

    result: AdoptResult = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert result.notices == []
    assert result.wired == ["CLAUDE.md"]
    assert_kept(tmp_path, before)
    assert "Ask before a deploy." in read(tmp_path, "docs/governance/imported-claude.md")
    assert manifest_of(tmp_path)["categories"]["governance"] == {
        "indexes": ["docs/leji-context/guardrails.md"]
    }
    index = read(tmp_path, "docs/leji-context-index.json")
    assert "docs/governance/imported-claude.md" in index
    assert_valid(capsys, tmp_path)


@pytest.mark.parametrize("flow", ["adopt", "adopt and wire", "wire into a layer"])
@pytest.mark.parametrize(
    ("text", "archived", "left"),
    [
        pytest.param("\ufeff" + adapter_content(BOOT), None, True, id="the redirect after a mark"),
        pytest.param("\ufeff", None, False, id="a mark alone"),
        pytest.param(
            "\ufeff# Rules\n\nPrefer small diffs.\n",
            "# Rules\n\nPrefer small diffs.",
            False,
            id="content after a mark",
        ),
        pytest.param("\x85", "\x85", False, id="U+0085 alone"),
        pytest.param(
            "\x85Prefer small diffs.\x1c\n",
            "\x85Prefer small diffs.\x1c",
            False,
            id="content between U+0085 and U+001C",
        ),
        pytest.param(
            "\x85" + adapter_content(BOOT),
            "\x85" + adapter_content(BOOT).removesuffix("\n"),
            False,
            id="the redirect after U+0085",
        ),
    ],
)
def test_scaffold_layout_the_text_of_an_entrypoint_is_trimmed_as_the_node_cli_trims_it(
    text: str, archived: str | None, left: bool, flow: str, tmp_path: Path
) -> None:
    """A byte order mark counts as white space, and U+0085 and U+001C, which ``str.strip``
    drops, do not. ``archived`` is the text between the archive's fences, and ``left`` is
    true where wiring finds the redirect it would write."""
    rel = "CLAUDE.md" if flow == "wire into a layer" else "AGENTS.md"
    if flow == "wire into a layer":
        scaffold("init", tmp_path)
    else:
        write(tmp_path, "docs/governance/notes.md", "# Notes\n")
    write(tmp_path, rel, text)
    adopt_layer(str(tmp_path), yes=True, wire_adapters=flow != "adopt")

    archive = f"imported-{rel.lower()}"
    assert imported_into(tmp_path) == ([] if archived is None else [archive])
    if archived is not None:
        document = read(tmp_path, f"docs/governance/{archive}")
        assert document.endswith(f" -->\n\n```\n{archived}\n```\n")
    if rel == "AGENTS.md":
        # A governance folder that stands is selected only where something is imported.
        assert stands(tmp_path, "docs/context/guardrails.md") == (archived is not None)
    kept = flow == "adopt" or left
    assert read(tmp_path, rel) == (text if kept else adapter_content(BOOT))


ARCHIVE = "docs/governance/imported-agents.md"


def archive_counts(directory: Path, text: str, archive: str) -> bool:
    """Wires ``AGENTS.md`` where ``archive`` stands at its archive's name, and tells whether
    that one counted. It stays as it is either way."""
    repo(directory, {"AGENTS.md": "# Rules\n"})
    scaffold("adopt", directory)
    write(directory, "AGENTS.md", text)
    write(directory, ARCHIVE, archive)
    wired = adopt_layer(str(directory), yes=True, wire_adapters=True)
    assert wired.wired == ["AGENTS.md"]
    others = ["imported-agents-2.md"] if wired.migrated else []
    assert imported_into(directory) == [*others, "imported-agents.md"]
    assert read(directory, ARCHIVE) == archive
    return not wired.migrated


@pytest.mark.parametrize(
    "recorded", RELEASED_ARCHIVES, ids=[ascii(a["entrypoint"]) for a in RELEASED_ARCHIVES]
)
def test_scaffold_layout_an_archive_a_released_cli_wrote_counts_as_that_archive(
    recorded: dict[str, str], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    text = recorded["entrypoint"]
    archives = {recorded["python"], recorded["go"]}
    if "\r\n" in text:
        # A checkout that converts line endings gives the archive CRLF on every line.
        archives.add(re.sub(r"\r?\n", "\r\n", recorded["python"]))
    for n, archive in enumerate(sorted(archives)):
        assert archive_counts(tmp_path / str(n), text, archive), ascii(archive)
        assert_valid(capsys, tmp_path / str(n))


def test_scaffold_layout_an_archive_with_any_other_difference_is_not_that_archive(
    tmp_path: Path,
) -> None:
    text = "\ufeff# Rules\n"
    archive = next(a["python"] for a in RELEASED_ARCHIVES if a["entrypoint"] == text)
    other_word = archive.replace("# Rules", "# Rulez")
    assert not archive_counts(tmp_path / "word", text, other_word)
    assert not archive_counts(tmp_path / "end", text, archive.replace("# Rules", "# Rules\n"))
    # A mark the entrypoint has not.
    assert not archive_counts(tmp_path / "mark", "# Rules\n", archive)


@pytest.mark.parametrize("steps", [[True], [False, True]])
def test_scaffold_layout_an_entrypoint_that_is_not_utf_8_is_never_converted(
    steps: list[bool], tmp_path: Path
) -> None:
    (tmp_path / "AGENTS.md").write_bytes(b"# Caf\xe9 rules\n")
    for wire in steps:
        with pytest.raises(UnicodeDecodeError):
            adopt_layer(str(tmp_path), yes=True, wire_adapters=wire)
    assert [p.name for p in tmp_path.iterdir()] == ["AGENTS.md"]
    assert (tmp_path / "AGENTS.md").read_bytes() == b"# Caf\xe9 rules\n"


def test_scaffold_layout_an_entrypoint_that_is_not_utf_8_ends_the_wiring_of_a_layer(
    tmp_path: Path,
) -> None:
    scaffold("init", tmp_path)
    (tmp_path / "AGENTS.md").write_bytes(b"# Caf\xe9 rules\n")
    before = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    assert tmp_path / "leji.json" in before
    with pytest.raises(UnicodeDecodeError):
        adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()} == before


INDEX = "docs/context-index.json"
ANOTHER = ["imported-agents-2.md", "imported-agents.md"]


def _move(directory: Path, rel: str, to: str) -> None:
    (directory / rel).rename(directory / to)


def _index_at(directory: Path, rel: str) -> None:
    manifest = json.loads(read(directory, "leji.json"))
    manifest["machine"] = {**manifest.get("machine", {}), "indexPath": rel}
    write(directory, "leji.json", json.dumps(manifest))


def _links_to(directory: Path, rel: str, target: str) -> None:
    """The archive's text at ``rel``, and its name a link to it by ``target``."""
    _move(directory, ARCHIVE, rel)
    (directory / ARCHIVE).symlink_to(target)


def _hard_link_to_index(directory: Path) -> None:
    _move(directory, ARCHIVE, INDEX)
    os.link(directory / INDEX, directory / ARCHIVE)


def _index_links_to(directory: Path) -> None:
    (directory / INDEX).unlink()
    (directory / INDEX).symlink_to("governance/imported-agents.md")


def _index_to_come(directory: Path) -> None:
    (directory / ARCHIVE).unlink()
    _index_at(directory, "docs/governance/Imported-Agents.md")


def _index_to_come_by_a_link(directory: Path) -> None:
    (directory / ARCHIVE).unlink()
    (directory / "docs/other").symlink_to("governance")
    _index_at(directory, "docs/other/Imported-Agents.md")


def _index_and_folder_to_come(directory: Path) -> None:
    shutil.rmtree(directory / "docs/governance")
    _index_at(directory, "docs/Governance/Imported-Agents.md")


def _linked_docs(directory: Path) -> None:
    _move(directory, "docs", "pages")
    (directory / "docs").symlink_to("pages")


@pytest.mark.parametrize(
    ("archives", "setup"),
    [
        pytest.param(ANOTHER, lambda d: _links_to(d, INDEX, "../context-index.json"), id="link"),
        pytest.param(ANOTHER, _hard_link_to_index, id="hard-link"),
        pytest.param(ANOTHER, _index_links_to, id="index-links-to-it"),
        pytest.param(ANOTHER, lambda d: _index_at(d, ARCHIVE), id="index-at-its-name"),
        pytest.param(ANOTHER[:1], _index_to_come, id="index-to-come-in-another-letter-case"),
        pytest.param(ANOTHER[:1], _index_to_come_by_a_link, id="index-to-come-by-a-link"),
        pytest.param(ANOTHER[:1], _index_and_folder_to_come, id="index-and-folder-to-come"),
        pytest.param(
            [*ANOTHER, "imported-claude.md"],
            lambda d: _links_to(d, "CLAUDE.md", "../../CLAUDE.md"),
            id="link-to-an-entrypoint",
        ),
        pytest.param(
            [*ANOTHER, "imported-claude.md"],
            lambda d: os.link(d / ARCHIVE, d / "CLAUDE.md"),
            id="hard-link-to-an-entrypoint",
        ),
        pytest.param(
            ["imported-agents.md"],
            lambda d: _links_to(d, "docs/a.md", "../a.md"),
            id="link-to-a-page-of-its-own-counts",
        ),
        pytest.param(["imported-agents.md"], _linked_docs, id="under-a-linked-docs-counts"),
    ],
)
def test_scaffold_layout_an_archive_the_wiring_run_writes_over_is_not_that_archive(
    archives: list[str], setup: Callable[[Path], None], tmp_path: Path
) -> None:
    repo(tmp_path, {"AGENTS.md": "# Rules\n"})
    scaffold("adopt", tmp_path)
    archive = read(tmp_path, ARCHIVE)
    setup(tmp_path)
    wired = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert "AGENTS.md" in wired.wired
    assert read(tmp_path, "AGENTS.md") == adapter_content(BOOT)
    assert read(tmp_path, f"docs/governance/{archives[0]}") == archive
    assert imported_into(tmp_path) == archives


def test_scaffold_layout_an_index_to_come_in_another_folder_leaves_an_archive_its_name(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    scaffold("init", tmp_path)
    index = "docs/other/imported-agents.md"
    page = json.loads(read(tmp_path, "leji.json"))["categories"]["governance"]["indexes"][0]
    _index_at(tmp_path, index)
    (tmp_path / INDEX).unlink()
    (tmp_path / "docs/other").mkdir()
    write(tmp_path, page, f"# Guardrails\n\n```leji-index\n- path: {ARCHIVE}\n```\n")
    write(tmp_path, "AGENTS.md", "# Rules\n")
    wired = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert wired.findings == []
    assert imported_into(tmp_path) == ["imported-agents.md"]
    assert "# Rules\n" in read(tmp_path, ARCHIVE)
    assert ARCHIVE in read(tmp_path, index)
    assert_valid(capsys, tmp_path)


@pytest.mark.parametrize(
    "setup",
    [
        pytest.param(lambda d: _links_to(d, INDEX, "../context-index.json"), id="link"),
        pytest.param(_hard_link_to_index, id="hard-link"),
        pytest.param(_index_links_to, id="index-links-to-it"),
    ],
)
def test_scaffold_layout_an_archive_that_is_not_utf_8_is_never_written_over(
    setup: Callable[[Path], None], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    repo(tmp_path, {"AGENTS.md": "# Rules\n"})
    scaffold("adopt", tmp_path)
    (tmp_path / ARCHIVE).write_bytes(b"# Older rules \xff\n")
    setup(tmp_path)

    def standing() -> dict[Path, bytes | str]:
        return {
            p: os.readlink(p) if p.is_symlink() else p.read_bytes()
            for p in tmp_path.rglob("*")
            if p.is_symlink() or p.is_file()
        }

    before = standing()
    capsys.readouterr()
    assert main(["adopt", "--dir", str(tmp_path), "--yes", "--wire-adapters"]) == 2
    assert "can't decode byte 0xff" in capsys.readouterr().err
    assert standing() == before


def test_scaffold_layout_an_archive_that_is_not_utf_8_ends_the_run_before_it_converts(
    tmp_path: Path,
) -> None:
    repo(tmp_path, {"AGENTS.md": "# Use \ufffd here\n"})
    scaffold("adopt", tmp_path)
    archive = (tmp_path / ARCHIVE).read_bytes().replace("\ufffd".encode(), b"\xff")
    (tmp_path / ARCHIVE).write_bytes(archive)
    with pytest.raises(UnicodeDecodeError):
        adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert read(tmp_path, "AGENTS.md") == "# Use \ufffd here\n"


# --- the five topic pages ---

#: What each topic page says, by category: its file, title, sentence and folder.
SHARED_PAGES = [
    (
        "engineering.md",
        "system",
        "\U0001f527 Engineering",
        "How it is built: the architecture and the constraints every change lives with.",
        "engineering",
    ),
    (
        "work.md",
        "practice",
        "\U0001f5c2\ufe0f Work",
        "How work gets done here: the conventions and patterns that have proven out.",
        "work",
    ),
    (
        "guardrails.md",
        "governance",
        "\U0001f6e1\ufe0f Guardrails",
        "What an agent may do on its own, what needs a person, and how this layer itself changes.",
        "governance",
    ),
]
PAGES = {
    "team": [
        (
            "product.md",
            "domain",
            "\U0001f4e6 Product",
            "What the product is and what its words mean: the terms, the people it serves, and what it promises them.",
            "product",
        ),
        *SHARED_PAGES,
    ],
    "solo": [
        (
            "business.md",
            "domain",
            "\U0001f4bc Business",
            "Who is behind this work and what it offers: the identity, the audience, the positioning and the words used for them.",
            "business",
        ),
        *SHARED_PAGES,
    ],
}

#: Every file a run writes where nothing stands.
WRITTEN = {
    "team": [
        ".leji/work/onboarding-brief.md",
        "AGENTS.md",
        "docs/agents/core.md",
        "docs/boot-profile.md",
        "docs/context-index.json",
        "docs/context/decisions.md",
        "docs/context/engineering.md",
        "docs/context/guardrails.md",
        "docs/context/product.md",
        "docs/context/work.md",
        "docs/decisions/0001-adopt-leji.md",
        "docs/engineering/invariants.md",
        "docs/governance/operating-rules.md",
        "docs/product/glossary.md",
        "docs/work/conventions.md",
        "leji.json",
    ],
    "solo": [
        ".leji/work/onboarding-brief.md",
        "AGENTS.md",
        "docs/agents/core.md",
        "docs/boot-profile.md",
        "docs/business/glossary.md",
        "docs/business/identity.md",
        "docs/context-index.json",
        "docs/context/business.md",
        "docs/context/decisions.md",
        "docs/context/engineering.md",
        "docs/context/guardrails.md",
        "docs/context/work.md",
        "docs/decisions/0001-adopt-leji.md",
        "docs/engineering/invariants.md",
        "docs/governance/operating-rules.md",
        "docs/work/conventions.md",
        "docs/work/writing-style.md",
        "leji.json",
    ],
}
#: What the Guardrails page brings with it.
GUARDRAILS = ["docs/context/guardrails.md", "docs/governance/operating-rules.md"]
ADOPTION = "docs/decisions/0002-adopt-existing-agent-context.md"


def written_but(mode: str, without: list[str], *more: str) -> list[str]:
    return sorted([*(rel for rel in WRITTEN[mode] if rel not in without), *more])


def added(directory: Path, before: dict[str, str]) -> list[str]:
    """The files a run added to ``before``, without the two ignore files it keeps to
    itself."""
    ignore = {".gitignore", ".leji/.gitignore"}
    return sorted(rel for rel in hashes(directory) if rel not in before and rel not in ignore)


@BOTH
@MODES
def test_scaffold_layout_each_topic_page_holds_its_topic_its_category_and_its_folder(
    mode: str, command: str, tmp_path: Path
) -> None:
    assert [len(WRITTEN["team"]), len(WRITTEN["solo"])] == [16, 18]
    scaffold(command, tmp_path, mode=mode)
    for file, category, title, sentence, folder in PAGES[mode]:
        assert read(tmp_path, f"docs/context/{file}") == (
            f"# {title}\n\n{sentence}\n\nThis topic page is assigned to the `{category}` category in "
            "`leji.json`. Content lives where it sits; the index block below declares what belongs to this "
            f"topic.\n\n```leji-index\n- path: docs/{folder}/\n```\n"
        )
    recorded = RELEASED / "init" / "docs" / "context" / "decisions.md"
    assert (tmp_path / "docs/context/decisions.md").read_bytes() == recorded.read_bytes()
    assert manifest_of(tmp_path)["categories"] == {
        **{page[1]: {"indexes": [f"docs/context/{page[0]}"]} for page in PAGES[mode]},
        "decisions": {"indexes": ["docs/context/decisions.md"]},
    }


@MODES
@pytest.mark.parametrize(
    ("commands", "standing", "without", "more"),
    [
        pytest.param(["init", "adopt"], {}, [], [], id="nothing stands"),
        pytest.param(
            ["adopt"],
            {"AGENTS.md": "Prefer small diffs.\n"},
            ["AGENTS.md"],
            [ADOPTION, "docs/governance/imported-agents.md"],
            id="an AGENTS.md to import",
        ),
        pytest.param(
            ["adopt"],
            {"CLAUDE.md": "Prefer small diffs.\n"},
            [],
            [ADOPTION, "docs/governance/imported-claude.md"],
            id="a CLAUDE.md to import",
        ),
        pytest.param(
            ["init", "adopt"],
            {"AGENTS.md": adapter_content("docs/boot-profile.md")},
            ["AGENTS.md"],
            [],
            id="an AGENTS.md that already redirects",
        ),
        pytest.param(
            ["init", "adopt"],
            {"docs/governance/notes.md": "# Notes\n"},
            GUARDRAILS,
            [],
            id="a governance folder, and nothing to import",
        ),
    ],
)
def test_scaffold_layout_the_whole_list_of_files_a_run_writes(
    commands: list[str],
    standing: dict[str, str],
    without: list[str],
    more: list[str],
    mode: str,
    tmp_path: Path,
) -> None:
    want = written_but(mode, without, *more)
    for command in commands:
        directory = repo(tmp_path / command, standing)
        before = hashes(directory)
        assert scaffold(command, directory, mode=mode).written == want, command
        assert added(directory, before) == want, command
        assert_kept(directory, before)


@BOTH
@MODES
def test_scaffold_layout_in_an_empty_git_repository_the_new_layer_passes_its_own_checks(
    mode: str, command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    init_repository(tmp_path)
    before = hashes(tmp_path)
    code, out, err = leji(capsys, command, "--dir", str(tmp_path), "--yes", "--mode", mode)
    assert code == 0, err
    root = " (context root: docs/)" if command == "adopt" else ""
    listed = "\n   ".join(WRITTEN[mode])
    assert f"Wrote {len(WRITTEN[mode])} files{root}:\n   {listed}\n\n" in out
    assert "already exists" not in out
    assert added(tmp_path, before) == WRITTEN[mode]
    assert_valid(capsys, tmp_path)


@BOTH
@MODES
def test_scaffold_layout_the_boot_profile_the_core_profile_and_the_brief_name_no_document_the_run_did_not_write(
    mode: str, command: str, tmp_path: Path
) -> None:
    # The repository's own files and the names the brief gives as examples, which are no
    # document of the layer.
    others = {
        ".github/copilot-instructions.md",
        ".leji/work/proposal.md",
        "Agent.md",
        "CLAUDE.md",
        "README.md",
        "_sidebar.md",
        "docs/architecture/overview.md",
    }
    written = scaffold(command, tmp_path, mode=mode).written
    named: set[str] = set()
    for rel in (BOOT, "docs/agents/core.md", BRIEF):
        for name in set(re.findall(r"[\w.<>/-]+\.md\b", read(tmp_path, rel))) - others:
            named.add(name)
            # Named from the repository, from the context root, or beside its folder.
            assert any(w in (name, f"docs/{name}") or w.endswith(f"/{name}") for w in written), (
                f"{rel} names {name}"
            )
    assert "docs/engineering/invariants.md" in named
    for name in ("docs/business/identity.md", "docs/work/writing-style.md", "business/identity.md"):
        assert (name in named) == (mode == "solo"), name
    assert re.findall("\u2192 `[^`]+`", read(tmp_path, BOOT)) == (
        ["\u2192 `docs/business/identity.md`", "\u2192 `docs/work/writing-style.md`"]
        if mode == "solo"
        else []
    )
    core = read(tmp_path, "docs/agents/core.md")
    assert f"requiredRead:\n  - {BOOT}\n  - docs/governance/\n" in core


# --- the questions about the categories ---


def test_scaffold_layout_enter_throughout_gives_the_files_of_yes_and_a_no_leaves_its_page_out(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    questions = {
        "team": ["domain", "system", "practice", "governance"],
        "solo": ["system", "governance"],
    }
    for mode, asked in questions.items():
        directory = repo(tmp_path / mode)
        out = init_answering(directory, mode=mode)
        assert added(directory, {}) == WRITTEN[mode]
        by_default = repo(tmp_path / f"{mode}-default")
        scaffold("init", by_default, mode=mode)
        for page in PAGES[mode]:
            rel = f"docs/context/{page[0]}"
            assert read(directory, rel) == read(by_default, rel)
        assert re.findall(r"Map (\w+) \([^)]*\)\? \[(\w/\w)\]: ", out) == [
            (category, "Y/n") for category in asked
        ]
        assert out.count(" [y/N]: ") == 1, "the level question alone defaults to no"

        ungoverned = repo(tmp_path / f"{mode}-ungoverned")
        init_answering(ungoverned, governance="n", mode=mode)
        assert added(ungoverned, {}) == written_but(mode, GUARDRAILS)
        core = read(ungoverned, "docs/agents/core.md")
        assert f"requiredRead:\n  - {BOOT}\n  - docs/decisions/\n" in core
        assert_valid(capsys, ungoverned)
    unpracticed = repo(tmp_path / "unpracticed")
    init_answering(unpracticed, practice="n")
    without = ["docs/context/work.md", "docs/work/conventions.md"]
    assert added(unpracticed, {}) == written_but("team", without)
    assert_valid(capsys, unpracticed)


@pytest.mark.parametrize(
    ("answer", "mapped"),
    [
        ("\ufeffyes", True),
        ("y\u00a0", True),
        ("\ufeff", True),
        ("\x85", False),
        ("\x1c", False),
        ("\x85yes", False),
    ],
)
def test_scaffold_layout_the_white_space_round_a_yes_is_what_the_node_cli_takes_for_it(
    answer: str, mapped: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A byte order mark is white space, and U+0085 and U+001C, which ``str.strip`` drops,
    are not."""
    write(tmp_path, "docs/governance/notes.md", "# Notes\n")
    monkeypatch.setattr(sys, "stdin", io.StringIO(typed_lines(governance=answer)))
    init_layer(str(tmp_path), mode="team")
    assert stands(tmp_path, "docs/context/guardrails.md") == mapped


@pytest.mark.parametrize(
    ("answer", "mapped"),
    [("\rn", False), ("\u2028n", False), ("\u2029n", False), ("\x85n", False), ("y\r", True)],
)
def test_scaffold_layout_a_typed_line_ends_at_lf_alone(
    answer: str, mapped: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Standard input as the interpreter opens it on Windows, where a lone CR ends a line."""
    write(tmp_path, "docs/governance/notes.md", "# Notes\n")
    typed = io.BytesIO(typed_lines(description="a\rb", governance=answer).encode())
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(typed, encoding="utf-8", newline=None))
    init_layer(str(tmp_path), mode="team")
    assert manifest_of(tmp_path)["description"] == "a\rb"
    assert stands(tmp_path, "docs/context/guardrails.md") == mapped


@pytest.mark.parametrize(
    ("answer", "root"), [("\ufeffkb", "kb/"), ("\ufeff", "docs/"), ("kb\x85", "kb\x85/")]
)
def test_scaffold_layout_the_white_space_round_a_context_root_is_what_the_node_cli_takes_for_it(
    answer: str, root: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(sys, "stdin", io.StringIO(typed_lines(root=answer)))
    init_layer(str(tmp_path), mode="team")
    assert manifest_of(tmp_path)["rootPath"] == root


@MODES
@pytest.mark.parametrize("imported", [False, True])
def test_scaffold_layout_a_work_folder_that_stands_is_left_alone_by_adopt_whether_it_imports_or_not(
    imported: bool, mode: str, tmp_path: Path
) -> None:
    repo(tmp_path, {"docs/work/conventions.md": "# How we work\n"})
    if imported:
        write(tmp_path, "AGENTS.md", "Prefer small diffs.\n")
    before = hashes(tmp_path)
    assert adopt_layer(str(tmp_path), yes=True, mode=mode).notices == [
        (
            "docs/work/ already exists and is left outside the layer; docs/leji-work/ is used instead. "
            "To include it, add it to docs/context/work.md."
        )
    ]
    assert_kept(tmp_path, before)
    assert stands(tmp_path, "docs/leji-work/conventions.md")
    page = read(tmp_path, "docs/context/work.md")
    assert page.endswith("```leji-index\n- path: docs/leji-work/\n```\n")
    assert '"docs/work/' not in read(tmp_path, "docs/context-index.json")


# --- what stands where Guardrails keeps its documents ---


@dataclass
class Way:
    """A way a run comes to the governance category: what it runs, the answer it gives to
    the governance question, and whether an entrypoint stands to be imported."""

    label: str
    command: str
    answer: str | None = None
    imports: bool = False


WAYS = [
    Way("init --yes", "init"),
    Way("adopt --yes, nothing to import", "adopt"),
    Way("a typed yes", "init", answer="y"),
    Way("Enter", "init", answer=""),
    Way("adopt --yes over an AGENTS.md", "adopt", imports=True),
]


@dataclass
class AtGovernance:
    #: What stands, as the line about it spells it: with a slash where it is a real
    #: directory. None where nothing stands.
    standing: str | None
    setup: Callable[[Path], object]
    #: A ``docs/work/`` stands too: a line about it comes first, and the run writes its own
    #: files for that topic elsewhere.
    beside_work: bool = False
    #: The listing of the context root fails, so the filesystem's lookup alone finds it.
    unlisted: bool = False


def with_files(files: dict[str, str]) -> Callable[[Path], object]:
    return lambda directory: repo(directory, files)


def linked_to(target: str, files: dict[str, str] | None = None) -> Callable[[Path], object]:
    def setup(directory: Path) -> None:
        repo(directory, files)
        (directory / "docs").mkdir(exist_ok=True)
        link(target, directory / "docs" / "governance")

    return setup


def first_listing_fails(folder: Path) -> Callable[..., Any]:
    """``os.scandir``, but for its first call on ``folder``, which fails."""
    original = os.scandir
    failed = False

    def scandir(path: Any = ".") -> Any:
        nonlocal failed
        if failed or isinstance(path, int) or os.fspath(path) != str(folder):
            return original(path)
        failed = True
        raise PermissionError(errno.EACCES, os.strerror(errno.EACCES), str(folder))

    return scandir


MAPPED_LINE = (
    "docs/governance/ already exists and is selected for the governance category; "
    "check what it holds."
)


def left_line(rel: str) -> str:
    line = f"{rel} already exists and is left outside the layer; no Guardrails page is written."
    if rel.endswith("/"):
        line += (
            " To include it, list it in an index page and map that page to governance in leji.json."
        )
    return line


def refusal(rel: str) -> str:
    return (
        f"leji: {rel.removesuffix('/')} already exists, and leji adopt puts imported entrypoints in "
        "docs/governance/. Rename or move it, then run the command again. Nothing was written.\n"
    )


def assert_governance(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    at: AtGovernance,
    ways: list[Way] = WAYS,
) -> None:
    """Run every way of ``ways`` over ``at``, each under --dry-run and then for real, and
    hold what it printed and wrote to the rule."""
    for n, way in enumerate(ways):
        directory = repo(tmp_path / f"repo-{n}")
        at.setup(directory)
        if way.imports:
            write(directory, "AGENTS.md", "Prefer small diffs.\n")
        before = hashes(directory)

        def go(*flags: str, way: Way = way, directory: Path = directory) -> tuple[int, str, str]:
            argv = [way.command, "--dir", str(directory), *flags]
            lines = ""
            if way.answer is None:
                argv.append("--yes")
            else:
                lines = typed_lines(governance=way.answer)
            with monkeypatch.context() as patched:
                patched.setattr(sys, "stdin", io.StringIO(lines))
                if at.unlisted:
                    patched.setattr(os, "scandir", first_listing_fails(directory / "docs"))
                return leji(capsys, *argv)

        whole = at.standing == "docs/governance/" and not at.unlisted
        preview = go("--dry-run")
        assert hashes(directory) == before, f"{way.label}: the preview writes nothing"

        if way.imports and at.standing is not None and not whole:
            assert preview == (2, "", refusal(at.standing)), way.label
            for flags in (["--dry-run", "--json"], ["--json"], []):
                assert go(*flags) == (2, "", refusal(at.standing)), way.label
                assert hashes(directory) == before, f"{way.label}: nothing is written"
            continue

        asked = way.answer is not None or way.imports
        mapped = at.standing is None or (whole and asked)
        lines = []
        if at.beside_work:
            lines.append(
                "docs/work/ already exists and is left outside the layer; docs/leji-work/ is used instead. "
                "To include it, add it to docs/context/work.md."
            )
        if at.standing is not None:
            lines.append(MAPPED_LINE if mapped else left_line(at.standing))
        run = go()
        for (code, out, err), start, end in (
            (preview, "(left untouched).\n\n", "\n\nNo files written"),
            (run, "   leji.json\n\n", "\n\n"),
        ):
            assert code == 0, out + err
            assert not lines or start + "\n".join(lines) + end in out, way.label
            assert out.count("already exists") == len(lines), way.label
        assert_kept(directory, before)

        without = [*([] if mapped else GUARDRAILS), *(["AGENTS.md"] if way.imports else [])]
        more = [ADOPTION, "docs/governance/imported-agents.md"] if way.imports else []
        want = written_but("team", without, *more)
        if at.beside_work:
            want = sorted(rel.replace("docs/work/", "docs/leji-work/") for rel in want)
        assert added(directory, before) == want, way.label
        assert manifest_of(directory)["categories"].get("governance") == (
            {"indexes": ["docs/context/guardrails.md"]} if mapped else None
        ), way.label
        if mapped:
            page = read(directory, "docs/context/guardrails.md")
            assert page.endswith("```leji-index\n- path: docs/governance/\n```\n")
        second = "governance" if mapped else "decisions"
        core = read(directory, "docs/agents/core.md")
        assert f"requiredRead:\n  - {BOOT}\n  - docs/{second}/\n" in core, way.label
        # A team's note is in the index exactly where its folder is selected.
        entries = json.loads(read(directory, "docs/context-index.json"))["entries"]
        indexed = [entry["path"] for entry in entries]
        notes = [rel for rel in before if rel.endswith("/notes.md")]
        assert [rel for rel in indexed if rel in notes] == (notes if mapped else []), way.label
        if way.imports:
            code, out, err = leji(capsys, "index", "--check", "--root", str(directory))
            assert code == 0, out + err
            assert "docs/governance/imported-agents.md" in indexed
            _, out, _ = leji(capsys, "validate", "--root", str(directory), "--json")
            assert [
                (f["rule"], f["path"])
                for f in json.loads(out)["findings"]
                if f["severity"] == "error"
            ] == [("vendor-adapter-redirect", "AGENTS.md")]
            adopt_layer(str(directory), yes=True, wire_adapters=True)
        assert_valid(capsys, directory)


@pytest.mark.parametrize(
    "at",
    [
        pytest.param(AtGovernance(None, lambda _: None), id="nothing"),
        pytest.param(
            AtGovernance("docs/governance/", with_files({"docs/governance/notes.md": "# Notes\n"})),
            id="a plain folder",
        ),
        pytest.param(
            AtGovernance("docs/governance", with_files({"docs/governance": "a file\n"})),
            id="a file",
        ),
        pytest.param(
            AtGovernance(
                "docs/governance",
                linked_to("work", {"docs/work/notes.md": "# Notes\n"}),
                beside_work=True,
            ),
            id="a link to a folder another line leaves outside",
        ),
        pytest.param(
            AtGovernance("docs/governance", linked_to("nothing-here.md")), id="a link to nothing"
        ),
        pytest.param(
            AtGovernance("docs/governance", linked_to("missing/folder")),
            id="a link to nothing in a folder that is missing",
        ),
        pytest.param(
            AtGovernance(
                "docs/governance",
                with_files({"docs/governance/notes.md": "# Notes\n"}),
                unlisted=True,
            ),
            id="a folder only the lookup finds",
        ),
        pytest.param(
            AtGovernance("docs/GOVERNANCE", with_files({"docs/GOVERNANCE": "a file\n"})),
            id="a file in another letter case",
        ),
    ],
)
def test_scaffold_layout_at_the_governance_folder(
    at: AtGovernance,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert_governance(tmp_path, capsys, monkeypatch, at)


@BOTH
def test_scaffold_layout_a_governance_folder_in_another_letter_case_is_left_outside_and_refuses_an_import(
    command: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # `adopt` alone imports; `init` meets the same folder by each of its answers.
    at = AtGovernance("docs/Governance/", with_files({"docs/Governance/notes.md": "# Notes\n"}))
    ways = [way for way in WAYS if way.command == command]
    assert_governance(tmp_path, capsys, monkeypatch, at, ways)


@pytest.mark.skipif(not WINDOWS, reason="only Windows has junctions")
def test_scaffold_layout_a_junction_at_governance_gets_the_short_line(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    def setup(directory: Path) -> None:
        repo(directory, {"docs/work/notes.md": "# Notes\n"})
        docs = directory / "docs"
        link(docs / "work", docs / "governance", junction=True)

    at = AtGovernance("docs/governance", setup, beside_work=True)
    assert_governance(tmp_path, capsys, monkeypatch, at)


def test_scaffold_layout_a_governance_folder_beside_one_in_another_letter_case(
    tmp_path: Path,
) -> None:
    if stands(repo(tmp_path / "folds", {"Docs": "a file\n"}), "docs"):
        pytest.skip("this disk folds letter case")
    other = "docs/Governance/"
    standing = {f"{other}ours.md": "# Ours\n", "docs/governance/notes.md": "# Notes\n"}
    by_default = repo(tmp_path / "default", standing)
    assert init_layer(str(by_default), yes=True).notices == [
        left_line(other),
        left_line("docs/governance/"),
    ]
    lines = (
        f"{other} already exists and is left outside the layer; docs/governance/ is used instead. "
        f"To include it, add it to docs/context/guardrails.md.\n{MAPPED_LINE}"
    )
    asked = repo(tmp_path / "asked", standing)
    assert f"   leji.json\n\n{lines}\n\n" in init_answering(asked, governance="y")
    adopted = repo(tmp_path / "adopted", {**standing, "AGENTS.md": "Prefer small diffs.\n"})
    assert "\n".join(adopt_layer(str(adopted), yes=True).notices) == lines
    for directory in (asked, adopted):
        assert f"{other}ours.md" not in read(directory, "docs/context-index.json")


def test_scaffold_layout_a_no_to_governance_says_nothing_of_the_folder_that_stands(
    tmp_path: Path,
) -> None:
    repo(tmp_path, {"docs/governance/notes.md": "# Notes\n"})
    before = hashes(tmp_path)
    assert "already exists" not in init_answering(tmp_path, governance="n")
    assert added(tmp_path, before) == written_but("team", GUARDRAILS)


def test_scaffold_layout_the_last_line_of_a_kept_boot_profile_names_a_governance_folder_left_outside(
    tmp_path: Path,
) -> None:
    standing = {
        "docs/boot-profile.md": "# Ours\n",
        "docs/engineering/a.md": "# A\n",
        "docs/governance/notes.md": "# Notes\n",
        "docs/decisions/0001-use-postgres.md": "# Use Postgres\n",
    }
    notices = init_layer(str(repo(tmp_path / "default", standing)), yes=True).notices
    assert len(notices) == 4
    assert notices[1] == left_line("docs/governance/")
    assert notices[3] == (
        "docs/boot-profile.md already exists and is kept as the boot profile. It may point to files outside the "
        "layer: docs/engineering/, docs/governance/, docs/decisions/."
    )
    asked = repo(
        tmp_path / "asked",
        {"docs/boot-profile.md": "# Ours\n", "docs/governance/notes.md": "# Notes\n"},
    )
    out = init_answering(asked, governance="y")
    assert f"   leji.json\n\n{MAPPED_LINE}\n\n" in out, "a selected folder is not outside"


@BOTH
@pytest.mark.parametrize(
    ("standing", "context_dir"),
    [({}, "docs/context/"), ({"docs/context/ours.md": "# Ours\n"}, "docs/leji-context/")],
)
def test_scaffold_layout_a_layer_without_guardrails_is_wired_with_the_governance_page_1_5_3_wrote(
    standing: dict[str, str],
    context_dir: str,
    command: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    repo(tmp_path, {**standing, "docs/governance/notes.md": "# Notes\n"})
    scaffold(command, tmp_path)
    assert not stands(tmp_path, f"{context_dir}guardrails.md")
    write(tmp_path, "CLAUDE.md", "Ask before a deploy.\n")
    assert adopt_layer(str(tmp_path), yes=True, wire_adapters=True).wired == ["CLAUDE.md"]
    recorded = RELEASED / "adopt" / "docs" / "context" / "governance.md"
    assert (tmp_path / f"{context_dir}governance.md").read_bytes() == recorded.read_bytes()
    assert not stands(tmp_path, f"{context_dir}guardrails.md")
    assert imported_into(tmp_path) == ["imported-claude.md"]
    assert_valid(capsys, tmp_path)
