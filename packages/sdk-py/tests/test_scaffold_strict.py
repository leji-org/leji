"""A freshly scaffolded layer passes the strict export, mirroring
packages/sdk/test/scaffold-strict.test.ts.

A layer exactly as `leji init` or `leji adopt` writes it is leji's own output, so it has
to pass leji's own strict gate, while `leji validate --content` still says it is
unfilled. The scaffold's angle-bracket placeholders are written with a backslash before
their `<`: CommonMark then reads them as text, which the rendering lint accepts and a
viewer shows, and the placeholder pattern still matches them in the raw file.

The scaffold reads the owner from `git config user.name` in the process's working
directory, so a machine with a git identity never sees the fallback owner. Each case sets
the identity it needs through git's environment configuration.
"""

import json
import re
import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest

from leji import adopt_layer, init_layer, validate_layer
from leji.cli import main
from leji.frontmatter import parse_frontmatter

# The fallback the scaffold writes when git has no `user.name`.
FALLBACK = "<named owner>"
NAMED = "Ada Example"


def _owner(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    """Force git's `user.name` to `name`; an empty name is no identity."""
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "user.name")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", name)


def _vendor_repo(directory: Path) -> None:
    """A committed repository holding a vendor entrypoint with content, for `leji adopt`."""
    subprocess.run(["git", "init", "-q"], cwd=directory, check=True)
    (directory / "CLAUDE.md").write_text(
        "# Project notes\n\nUse pnpm for every install.\n", encoding="utf-8"
    )
    subprocess.run(["git", "add", "-A"], cwd=directory, check=True)
    subprocess.run(
        ["git", "-c", "user.name=T", "-c", "user.email=t@e.com", "commit", "-q", "-m", "seed"],
        cwd=directory,
        check=True,
    )


def _adopt(directory: Path) -> None:
    _vendor_repo(directory)
    adopt_layer(str(directory), yes=True)


SHAPES: list[tuple[str, Callable[[Path], object]]] = [
    ("init", lambda d: init_layer(str(d), yes=True)),
    ("init --level indexed", lambda d: init_layer(str(d), yes=True, level="indexed")),
    ("init --mode solo", lambda d: init_layer(str(d), yes=True, mode="solo")),
    ("adopt", _adopt),
]


def _read(directory: Path, rel: str) -> str:
    return (directory / rel).read_text(encoding="utf-8")


# The five placeholders the boot profile template carries.
STUBS = ["task type", "paths or category", "defaults", "escalation triggers", "hard lines"]
UNESCAPED_STUB = re.compile(r"(?<!\\)<(?:" + "|".join(STUBS) + ")>")
ANY_STUB = re.compile(r"\\?<(?:" + "|".join(STUBS) + ")>")

ROUTE_STUB = "- \\<task type> \u2192 \\<paths or category>"
POSTURE = [
    "- Proceed without asking when: \\<defaults>",
    "- Stop and ask when: \\<escalation triggers>",
    "- Never: \\<hard lines>",
]


def test_a_fresh_scaffold_passes_the_strict_export_in_every_shape(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    for owner in ("", NAMED):
        _owner(monkeypatch, owner)
        for index, (shape, make) in enumerate(SHAPES):
            label = f"{shape}, {'no git user.name' if owner == '' else 'a git user.name'}"
            directory = tmp_path / f"{index}-{'named' if owner else 'fallback'}"
            directory.mkdir()
            make(directory)
            capsys.readouterr()
            code = main(["export", "--root", str(directory), "--strict", "--json"])
            doc = json.loads(capsys.readouterr().out)
            lint = [f for f in doc["findings"] if f["rule"] == "render-unsupported"]
            assert lint == [], f"{label}: the scaffold holds nothing the rendering lint reports"
            assert code == 0, f"{label}: the strict export exits 0"
            assert (directory / ".leji" / "dist" / "index.html").exists(), (
                f"{label}: the export is written"
            )


@pytest.mark.parametrize("solo", [False, True], ids=["init", "init --mode solo"])
def test_the_scaffolded_boot_profile_escapes_each_placeholder(tmp_path: Path, solo: bool) -> None:
    init_layer(str(tmp_path), yes=True, mode="solo" if solo else None)
    boot = _read(tmp_path, "docs/boot-profile.md")
    lines = boot.split("\n")
    routes = (
        [
            "- identity, positioning, or public claims \u2192 `docs/domain/identity.md`",
            "- writing or outward-facing communication \u2192 `docs/practice/writing-style.md`",
            ROUTE_STUB,
        ]
        if solo
        else [ROUTE_STUB, ROUTE_STUB]
    )
    assert routes[0] in lines, f"the routing list is there:\n{boot}"
    at = lines.index(routes[0])
    assert lines[at : at + len(routes) + 1] == [*routes, ""], "the routing list"
    assert POSTURE[0] in lines, f"the posture list is there:\n{boot}"
    posture = lines.index(POSTURE[0])
    assert lines[posture : posture + len(POSTURE) + 1] == [*POSTURE, ""], "the posture"
    assert not UNESCAPED_STUB.search(boot), "no placeholder is left unescaped"


def test_the_fallback_owner_is_escaped_in_prose_and_kept_as_data_elsewhere(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _owner(monkeypatch, "")
    init_layer(str(tmp_path), yes=True, level="indexed")
    core = _read(tmp_path, "docs/agents/core.md")
    assert "\nAsk the primary owner (\\<named owner>) whenever mustAskWhen applies; " in core, (
        f"the core profile's escalation line:\n{core}"
    )
    record = _read(tmp_path, "docs/decisions/0001-adopt-leji.md")
    assert ", and \\<named owner> owns the layer. " in record, (
        f"the first decision record's consequences:\n{record}"
    )
    # The name is data in the manifest, the record's deciders and the changelog, and a
    # backslash there would become part of it.
    assert json.loads(_read(tmp_path, "leji.json"))["owners"]["primary"]["name"] == FALLBACK
    data = parse_frontmatter(record).data
    assert data is not None
    assert data["deciders"] == [FALLBACK]
    changelog = json.loads(_read(tmp_path, "docs/context-changelog.json"))
    assert changelog["entries"][0]["approvedBy"] == FALLBACK


def test_an_owner_name_from_git_is_written_into_prose_as_given(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _owner(monkeypatch, NAMED)
    init_layer(str(tmp_path), yes=True)
    core = _read(tmp_path, "docs/agents/core.md")
    assert "\nAsk the primary owner (Ada Example) whenever mustAskWhen applies; " in core, core
    record = _read(tmp_path, "docs/decisions/0001-adopt-leji.md")
    assert ", and Ada Example owns the layer. " in record, record
    assert "\\" not in core, "no backslash in the core profile"
    assert "\\" not in record, "no backslash in the first decision record"


def test_validate_content_still_flags_the_boot_profile_placeholders_and_nothing_else(
    tmp_path: Path,
) -> None:
    init_layer(str(tmp_path), yes=True)
    boot_path = tmp_path / "docs" / "boot-profile.md"
    scaffolded = boot_path.read_text(encoding="utf-8")

    def at_boot(findings: list) -> list:
        return [
            f
            for f in findings
            if f.rule == "content-placeholder" and f.path == "docs/boot-profile.md"
        ]

    def placeholder_at_boot() -> list:
        return at_boot(validate_layer(str(tmp_path), content=True).findings)

    # The Federated siblings comment is removed first, so the warning below can only come
    # from the placeholders themselves.
    comment = re.compile(r"<!-- Federated siblings\.[\s\S]*?-->\n\n")
    assert comment.search(scaffolded), "the scaffold carries the Federated siblings comment"
    without_comment = comment.sub("", scaffolded, count=1)
    boot_path.write_text(without_comment, encoding="utf-8")
    findings = validate_layer(str(tmp_path), content=True).findings
    assert [f.severity for f in at_boot(findings)] == ["warning"], (
        "the placeholders are still placeholders"
    )
    assert [f for f in findings if f.severity == "error"] == []

    boot_path.write_text(ANY_STUB.sub("filled in", without_comment), encoding="utf-8")
    assert placeholder_at_boot() == [], "filled in, the boot profile has no placeholder"

    # The comment is the template's own text, not a placeholder: a boot profile with
    # every placeholder filled in and the comment kept is not reported.
    boot_path.write_text(ANY_STUB.sub("filled in", scaffolded), encoding="utf-8")
    assert placeholder_at_boot() == [], (
        "the comment kept, the filled boot profile has no placeholder"
    )
