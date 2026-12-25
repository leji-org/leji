"""Mirrors agent-bind.test.ts: the manifest edit ``leji agent`` makes, over the layouts in
``fixtures/agent-bind/``. Each case holds the manifest (``input.json``), the binding and its
outcome (``case.json``), and, where the edit is made, the exact bytes it leaves
(``expected.json``). ``stands`` names a file the case needs in the repository."""

from __future__ import annotations

import json
import os
import re
import sys
from collections.abc import Callable
from pathlib import Path

import pytest

from leji.cli import main
from leji.init_cmd import add_agent
from leji.manifest import bind_agent_in_manifest_text, load_manifest

CORPUS = Path(__file__).resolve().parents[3] / "fixtures" / "agent-bind"


@pytest.mark.parametrize("case_id", sorted(p.name for p in CORPUS.iterdir()))
def test_agent_bind(case_id: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    def read(file: str) -> str:
        return (CORPUS / case_id / file).read_bytes().decode("utf-8")

    spec = json.loads(read("case.json"))
    name, profile, outcome = spec["name"], spec["profile"], spec["outcome"]
    given = read("input.json")
    expected = read("expected.json") if outcome == "bound" else given
    if outcome == "bound":
        assert bind_agent_in_manifest_text(given, name, profile) == (expected, True)
        manifest = json.loads(expected)
        assert manifest["agents"][name] == profile
        assert name not in manifest, "the entry is inside the map"
    if outcome != "error":
        assert bind_agent_in_manifest_text(expected, name, profile) == (expected, False)

    (tmp_path / "leji.json").write_bytes(given.encode("utf-8"))
    if "stands" in spec:
        (tmp_path / spec["stands"]).parent.mkdir(parents=True)
        (tmp_path / spec["stands"]).write_text("# A profile\n", encoding="utf-8")
    code = main(["agent", "--name", name, "--root", str(tmp_path)])
    err = capsys.readouterr().err
    assert err == (f"leji: {spec['error']}\n" if outcome == "error" else "")
    assert code == (2 if outcome == "error" else 0)
    assert (tmp_path / "leji.json").read_bytes().decode("utf-8") == expected
    if outcome == "error":
        assert [p.name for p in tmp_path.iterdir()] == ["leji.json"], "nothing was written"
    if "stands" in spec:
        assert not (tmp_path / profile).exists(), "no second profile was written"


@pytest.mark.parametrize("bound", ["reviewer", "core"])
def test_agent_bind_refuses_a_trailing_comma_as_json(bound: str) -> None:
    text = f'{{"agents": {{"{bound}": "docs/agents/{bound}.md",}}, "owners": {{}}}}'
    with pytest.raises(json.JSONDecodeError):
        bind_agent_in_manifest_text(text, "reviewer", "docs/agents/reviewer.md")


# What the command does before either write: a name bound to another file, the default
# path however it is spelled, and a manifest that is not valid UTF-8.

CUSTOM = "docs/agents/custom-reviewer.md"
DEFAULT = "docs/agents/reviewer.md"
NOT_UTF8 = "leji.json is not valid UTF-8; nothing was written"
CLOSED = pytest.mark.skipif(
    sys.platform == "win32" or os.geteuid() == 0, reason="the file stays readable here"
)

Leji = Callable[..., tuple[int, str, str]]


@pytest.fixture
def leji(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> Leji:
    def run(*args: str) -> tuple[int, str, str]:
        capsys.readouterr()
        code = main([*args, "--root", str(tmp_path)])
        said = capsys.readouterr()
        return code, said.out, said.err

    return run


def _layer(root: Path, agents: str) -> None:
    """A new context layer whose ``leji.json`` holds ``agents`` directly before ``owners``."""
    assert main(["init", "--yes", "--name", "demo", "--dir", str(root)]) == 0
    text = (root / "leji.json").read_bytes()
    block = f'  "agents": {agents},\n  "owners":'
    (root / "leji.json").write_bytes(text.replace(b'  "owners":', block.encode("utf-8")))


def _bound_to(rel: str) -> str:
    return json.dumps({"reviewer": rel})


def _tree(root: Path) -> list[tuple[str, str | bytes]]:
    """Every entry under ``root``: a link by its target, a file by its bytes."""

    def held(p: Path) -> str | bytes:
        if p.is_symlink():
            return os.readlink(p)
        return p.read_bytes() if p.is_file() else ""

    return sorted((str(p), held(p)) for p in root.rglob("*"))


def _refuses(root: Path, leji: Leji, message: str) -> None:
    """Both forms of the command exit 2 with ``message`` and write nothing."""
    before = _tree(root)
    for flags in ([], ["--json"]):
        assert leji("agent", "--name", "reviewer", *flags) == (2, "", f"leji: {message}\n")
        assert _tree(root) == before, "nothing was written"


@pytest.mark.parametrize(
    "agents",
    [_bound_to(CUSTOM), f'{{ "reviewer": "{DEFAULT}", "reviewer": "{CUSTOM}" }}'],
    ids=["bound to another file", "given twice, the last bound to another file"],
)
def test_agent_bind_a_name_bound_to_another_file(tmp_path: Path, leji: Leji, agents: str) -> None:
    _layer(tmp_path, agents)
    core = (tmp_path / "docs/agents/core.md").read_text(encoding="utf-8")
    profile = re.sub(r"^(id|role): core$", r"\1: reviewer", core, flags=re.MULTILINE)
    (tmp_path / CUSTOM).write_text(profile, encoding="utf-8")
    before = _tree(tmp_path)
    validated = leji("validate")
    assert validated[0] == 0, validated[1]

    text = leji("agent", "--name", "reviewer")
    code, out, err = leji("agent", "--name", "reviewer", "--json")

    said = (
        f'{CUSTOM} already present\nagent "reviewer" already bound in leji.json; nothing to do.\n'
    )
    assert text == (0, said, "")
    assert (code, err) == (0, "")
    assert json.loads(out) == {
        "command": "agent",
        "ok": True,
        "name": "reviewer",
        "role": "reviewer",
        "host": None,
        "profile": CUSTOM,
        "created": {"profile": False, "manifest": False},
    }
    assert _tree(tmp_path) == before, "nothing was written"
    assert leji("validate") == validated


def _no_file(rel: str) -> str:
    return (
        f'leji.json binds agent "reviewer" to {json.dumps(rel, ensure_ascii=False)}, '
        "where no readable file stands; nothing was written"
    )


def _in_tool_tree(p: Path) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("", encoding="utf-8")


@pytest.mark.parametrize(
    ("rel", "make"),
    [
        (CUSTOM, lambda p: None),
        ("docs/agents/\u001b\u00e9.md", lambda p: None),
        ("docs/agents/custom\u0000-reviewer.md", lambda p: None),
        (CUSTOM, lambda p: p.mkdir()),
        (CUSTOM, lambda p: p.symlink_to("never-created.md")),
        (CUSTOM, lambda p: p.symlink_to(CORPUS / "tabs" / "case.json")),
        (".leji/work/reviewer.md", _in_tool_tree),
    ],
    ids=[
        "missing",
        "missing, in a path the message escapes",
        "a null character in its path",
        "a directory",
        "a link to nothing",
        "a link out of the repository",
        "in the tool's own tree",
    ],
)
def test_agent_bind_a_bound_file_that_does_not_stand_is_refused(
    tmp_path: Path, leji: Leji, rel: str, make: Callable[[Path], None]
) -> None:
    _layer(tmp_path, _bound_to(rel))
    make(tmp_path / rel)
    _refuses(tmp_path, leji, _no_file(rel))


@CLOSED
def test_agent_bind_a_bound_file_that_cannot_be_opened_is_refused(
    tmp_path: Path, leji: Leji
) -> None:
    _layer(tmp_path, _bound_to(CUSTOM))
    (tmp_path / CUSTOM).write_text("", encoding="utf-8")
    (tmp_path / CUSTOM).chmod(0o000)
    said = leji("agent", "--name", "reviewer")
    (tmp_path / CUSTOM).chmod(0o644)
    assert said == (2, "", f"leji: {_no_file(CUSTOM)}\n")
    assert not (tmp_path / DEFAULT).exists()


def test_agent_bind_a_repeated_agents_is_refused_before_a_binding_to_another_file_is_read(
    tmp_path: Path, leji: Leji
) -> None:
    _layer(tmp_path, f'{{}},\n  "agents": {_bound_to(CUSTOM)}')
    (tmp_path / CUSTOM).write_text("", encoding="utf-8")
    _refuses(
        tmp_path,
        leji,
        'leji.json: "agents" appears more than once; keep one and run leji agent again',
    )


@pytest.mark.parametrize(
    "rel",
    ["docs/agents/./reviewer.md", "docs//agents///reviewer.md", "docs/profiles/reviewer.md"],
)
def test_agent_bind_the_default_path_however_it_is_spelled(
    tmp_path: Path, leji: Leji, rel: str
) -> None:
    _layer(tmp_path, _bound_to(rel))
    (tmp_path / "docs/profiles").symlink_to("agents", target_is_directory=True)
    manifest = (tmp_path / "leji.json").read_bytes()
    bound = 'agent "reviewer" already bound in leji.json; nothing to do.\n'
    for said in (f"Wrote {DEFAULT}\n{bound}", f"{DEFAULT} already present\n{bound}"):
        assert leji("agent", "--name", "reviewer") == (0, said, "")
    assert (tmp_path / DEFAULT).is_file()
    assert (tmp_path / "leji.json").read_bytes() == manifest


def test_agent_bind_the_default_path_keeps_its_own_refusal(tmp_path: Path, leji: Leji) -> None:
    # Spelled with a dot, under a profiles folder linked out of the repository.
    _layer(tmp_path, _bound_to("docs/agents/./reviewer.md"))
    (tmp_path / "docs/agents").rename(tmp_path / "docs/moved")
    (tmp_path / "docs/agents").symlink_to(CORPUS, target_is_directory=True)
    _refuses(
        tmp_path,
        leji,
        f'refusing to write through a symlink that escapes the target: "{DEFAULT}"',
    )


def _minified(text: bytes) -> bytes:
    return json.dumps(json.loads(text), separators=(",", ":")).encode("utf-8")


@pytest.mark.parametrize("agents", ["{}", _bound_to(DEFAULT)], ids=["unbound", "bound"])
@pytest.mark.parametrize(
    "spoil",
    [
        lambda text: text.replace(b'"demo"', b'"de\xffmo"'),
        lambda text: text.replace(b'  "owners"', b'\xff "owners"'),
        lambda text: _minified(text).replace(b'"demo"', b'"de\xffmo"'),
        lambda text: text + b"\xe2\x82",
    ],
    ids=["inside a string", "outside a string", "minified", "a sequence cut short"],
)
def test_agent_bind_a_manifest_that_is_not_utf8_is_refused(
    tmp_path: Path, leji: Leji, spoil: Callable[[bytes], bytes], agents: str
) -> None:
    _layer(tmp_path, agents)
    text = (tmp_path / "leji.json").read_bytes()
    assert spoil(text) != text
    (tmp_path / "leji.json").write_bytes(spoil(text))
    _refuses(tmp_path, leji, NOT_UTF8)


def test_agent_bind_add_agent_from_code_refuses_a_manifest_that_is_not_utf8(
    tmp_path: Path,
) -> None:
    _layer(tmp_path, "{}")
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    text = (tmp_path / "leji.json").read_bytes()
    (tmp_path / "leji.json").write_bytes(text.replace(b'"demo"', b'"de\xffmo"'))
    before = _tree(tmp_path)
    with pytest.raises(RuntimeError, match=f"^{re.escape(NOT_UTF8)}$"):
        add_agent(str(tmp_path), manifest, host=None, name="reviewer")
    assert _tree(tmp_path) == before, "nothing was written"


@pytest.mark.parametrize(
    "make",
    [lambda p: p.mkdir(), lambda p: p.symlink_to("never-created.json")],
    ids=["a directory", "a link to nothing"],
)
def test_agent_bind_a_manifest_that_is_no_readable_file_is_the_loaders(
    tmp_path: Path, leji: Leji, make: Callable[[Path], None]
) -> None:
    _layer(tmp_path, "{}")
    (tmp_path / "leji.json").unlink()
    make(tmp_path / "leji.json")
    code, out, err = leji("agent", "--name", "reviewer")
    assert (code, err) == (1, "")
    first = "error   manifest-missing leji.json: no leji.json at the repository root\n"
    assert out.startswith(first)


@CLOSED
def test_agent_bind_a_manifest_that_cannot_be_opened_ends_as_the_loader_ends(
    tmp_path: Path, leji: Leji
) -> None:
    _layer(tmp_path, "{}")
    (tmp_path / "leji.json").chmod(0o000)
    agent, validate = leji("agent", "--name", "reviewer"), leji("validate")
    (tmp_path / "leji.json").chmod(0o644)
    assert agent == validate
    assert not (tmp_path / DEFAULT).exists()
