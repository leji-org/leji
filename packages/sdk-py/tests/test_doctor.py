"""`leji doctor` end to end, mirroring packages/sdk/test/proc/doctor.test.ts.

The report `leji start` prints before it launches, as a command of its own. The central
cases run both commands on the same inputs (the same seeded root from
fixtures/start-preflight/, the same stub PATH, a non-TTY so start launches nothing) and
compare what they print. Everything outside the repository is a stub, as in
test_start_preflight.py."""

from __future__ import annotations

import errno
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji.cli import entry, main
from leji.init_cmd import HookReport

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES = REPO_ROOT / "fixtures" / "start-preflight"

VERSION_STUB = "echo 1.4.0"
LAUNCH_SENTENCE = " The agent starts either way."
# How every question the CLI asks ends: `<question> [<default>]: `.
PROMPT = re.compile(r"\[[^\]\n]*\]: ")


def _git_bin() -> str:
    """The real git binary, the one program these runs cannot stub: the hook check asks
    git where hooks live."""
    found = shutil.which("git")
    if found is None:
        pytest.skip("git not available")
    return found


def _stubs(tmp_path: Path, spec: dict[str, str]) -> str:
    """A directory of executable stubs plus a link to the real git: the WHOLE PATH of
    every run below, so detection finds exactly what a case declares."""
    stub_dir = tmp_path / "stubs"
    stub_dir.mkdir(exist_ok=True)
    for bin_name, body in spec.items():
        path = stub_dir / bin_name
        path.write_text(f"#!/bin/sh\n{body}\n")
        path.chmod(0o755)
    link = stub_dir / "git"
    if not link.exists():
        link.symlink_to(_git_bin())
    return str(stub_dir)


def _fixture(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    stubs: dict[str, str],
    shim: str = VERSION_STUB,
) -> str:
    """One seeded root from fixtures/start-preflight/, committed, with the environment
    the case declares. A root that declares the CLI gets the bin shim its install would
    have produced, which is what makes the `cli` row `ok`: the probe executes that shim
    directly and it answers 1.4.0. `shim` replaces its body (a case that records the
    probe)."""
    root = tmp_path / "repo"
    copy_tree(FIXTURES / name, root)
    pkg = root / "package.json"
    if pkg.exists() and "@leji-org/leji" in pkg.read_text():
        bin_dir = root / "node_modules" / ".bin"
        bin_dir.mkdir(parents=True)
        shim_path = bin_dir / "leji"
        shim_path.write_text(f"#!/bin/sh\n{shim}\n")
        shim_path.chmod(0o755)
    monkeypatch.setenv("PATH", _stubs(tmp_path, stubs))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    (tmp_path / "home").mkdir(exist_ok=True)
    run = lambda *a: subprocess.run(["git", *a], cwd=str(root), check=True, capture_output=True)
    run("init", "-q")
    run("add", "-A")
    # Git's automatic maintenance runs detached after a commit, writing under .git while
    # a test snapshots the tree, so this fixture turns it off.
    run(
        "-c",
        "user.email=t@e.com",
        "-c",
        "user.name=T",
        "-c",
        "maintenance.auto=false",
        "commit",
        "-qm",
        "seed",
    )
    return str(root)


def _ready(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys) -> str:
    """The ready state test_start_preflight.py uses: the CLI declared and answering,
    the host reporting the server registered, `.mcp.json` committed, and the clone hook
    installed."""
    root = _fixture(
        tmp_path, monkeypatch, "node-mcp-json", {"leji": VERSION_STUB, "claude": "exit 0"}
    )
    assert _run(capsys, ["ci", "--hooks", "--root", root])[0] == 0
    return root


def _run(capsys, argv: list[str]) -> tuple[int, str, str]:
    code = main(argv)
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def _doc(out: str) -> dict:
    parsed = json.loads(out)
    assert isinstance(parsed, dict)
    return parsed


def _above_launch(stdout: str) -> str:
    """Start's output above its launch line: the Setup block, as start printed it."""
    cut = stdout.find("No coding agent was launched.")
    assert cut > 0, f"start printed its entry instructions: {stdout}"
    return stdout[:cut].rstrip() + "\n"


def _assert_same_block(doctor: str, start: str) -> None:
    """Doctor's block equals start's, line for line, except the closing line, which is
    start's with the agent sentence removed."""
    d = doctor.split("\n")
    s = _above_launch(start).split("\n")
    assert len(d) == len(s), f"same number of lines:\n{doctor}\n---\n{start}"
    closing = len(d) - 2  # the last element is the empty string after the final newline
    assert d[:closing] == s[:closing], "every line above the closing line is identical"
    assert s[closing].endswith(LAUNCH_SENTENCE), s[closing]
    assert d[closing] == s[closing][: -len(LAUNCH_SENTENCE)], "only the sentence is dropped"
    assert d[closing + 1] == ""


# --- doctor against start, on identical inputs ------------------------------------------


def test_doctor_prints_start_block_except_the_closing_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    # One host reporting the server unregistered, no `.mcp.json`, no hook: a fix for this
    # user and one for a maintainer, so the closing line has both counts.
    root = _fixture(
        tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB, "claude": "exit 1"}
    )
    start_code, start_out, start_err = _run(capsys, ["start", "--root", root])
    doctor_code, doctor_out, _ = _run(capsys, ["doctor", "--root", root])
    assert start_code == 0, start_err
    assert doctor_code == 1, "the clone is not ready"
    _assert_same_block(doctor_out, start_out)
    assert "\n  2 fixes for you, 1 for a maintainer.\n" in doctor_out


def test_doctor_json_is_start_json_apart_from_command(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(
        tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB, "claude": "exit 1"}
    )
    start_code, start_out, start_err = _run(capsys, ["start", "--root", root, "--json"])
    doctor_code, doctor_out, _ = _run(capsys, ["doctor", "--root", root, "--json"])
    assert start_code == 0, start_err
    assert doctor_code == 1, "the exit status agrees with `ready`"
    assert doctor_out == start_out.replace('"command": "start"', '"command": "doctor"')
    doc = _doc(doctor_out)
    assert (doc["command"], doc["ok"], doc["ready"]) == ("doctor", True, False)


def test_several_hosts_both_comparisons_hold_and_the_unresolved_fix_is_starts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(
        tmp_path,
        monkeypatch,
        "node-declared",
        {"leji": VERSION_STUB, "claude": "exit 1", "codex": "exit 1"},
    )
    # Run from the root itself, as a person in the clone would: the fixes stay bare.
    monkeypatch.chdir(root)
    _, start_out, _ = _run(capsys, ["start", "--root", root])
    doctor_code, doctor_out, _ = _run(capsys, ["doctor", "--root", root])
    assert doctor_code == 1
    _assert_same_block(doctor_out, start_out)
    assert "\n        $ leji start\n" in doctor_out

    _, start_json, _ = _run(capsys, ["start", "--root", root, "--json"])
    _, doctor_json, _ = _run(capsys, ["doctor", "--root", root, "--json"])
    assert doctor_json == start_json.replace('"command": "start"', '"command": "doctor"')
    mcp = next(c for c in _doc(doctor_json)["checks"] if c["id"] == "mcp")
    assert mcp["status"] == "unresolved"
    assert mcp["fix"] == [
        "leji start",
        "leji doctor --agent claude-code",
        "leji doctor --agent codex",
    ]


def test_doctor_root_from_another_directory_prints_fixes_that_name_that_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(
        tmp_path,
        monkeypatch,
        "node-declared",
        {"leji": VERSION_STUB, "claude": "exit 1", "codex": "exit 1"},
    )
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    fixes = [
        f"leji start --root {root}",
        f"leji doctor --agent claude-code --root {root}",
        f"leji doctor --agent codex --root {root}",
    ]
    code, out, err = _run(capsys, ["doctor", "--json", "--root", root])
    assert code == 1, err
    mcp = next(c for c in _doc(out)["checks"] if c["id"] == "mcp")
    assert mcp["status"] == "unresolved"
    assert mcp["fix"] == fixes
    code, out, err = _run(capsys, ["doctor", "--root", root])
    assert code == 1, err
    for fix in fixes:
        assert f"$ {fix}\n" in out, out


def test_doctor_root_holding_a_space_is_single_quoted_so_each_fix_runs_as_printed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    spaced = tmp_path / "a b"
    spaced.mkdir()
    root = _fixture(
        spaced,
        monkeypatch,
        "node-declared",
        {"leji": VERSION_STUB, "claude": "exit 1", "codex": "exit 1"},
    )
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    fixes = [
        f"leji start --root '{root}'",
        f"leji doctor --agent claude-code --root '{root}'",
        f"leji doctor --agent codex --root '{root}'",
    ]
    code, out, err = _run(capsys, ["doctor", "--json", "--root", root])
    assert code == 1, err
    mcp = next(c for c in _doc(out)["checks"] if c["id"] == "mcp")
    assert mcp["status"] == "unresolved"
    assert mcp["fix"] == fixes
    code, out, err = _run(capsys, ["doctor", "--root", root])
    assert code == 1, err
    for fix in fixes:
        assert f"$ {fix}\n" in out, out


# --- what doctor does on its own --------------------------------------------------------


def test_doctor_offers_nothing_and_launches_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(
        tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB, "claude": "exit 1"}
    )
    _, out, _ = _run(capsys, ["doctor", "--root", root])
    assert "Setup for this clone" in out
    assert "No coding agent was launched." not in out, "no entry instructions"
    assert "Starting " not in out, "no launch"
    assert "Register the Leji MCP server" not in out, "no MCP offer"
    assert "Install the pre-commit hook" not in out, "no hook offer"
    assert "either way" not in out, "no promise about an agent"


def test_doctor_exits_1_on_a_clone_with_no_hook_in_both_modes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    code, out, err = _run(capsys, ["doctor", "--root", root])
    assert code == 1, err
    assert "\n  you   Git hook    none yet (per clone)\n" in out
    assert "\n  1 fix for you.\n" in out
    code, out, _ = _run(capsys, ["doctor", "--root", root, "--json"])
    assert code == 1
    assert _doc(out)["ready"] is False


def test_doctor_exits_0_on_a_ready_clone_in_both_modes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _ready(tmp_path, monkeypatch, capsys)
    code, out, err = _run(capsys, ["doctor", "--root", root, "--json"])
    assert code == 0, err
    doc = _doc(out)
    assert doc["ready"] is True
    assert [c["status"] for c in doc["checks"]] == ["ok", "ok", "ok", "ok"]
    # The `cli` row is `ok` because the declared CLI resolves in this context layer: the
    # probe runs the installed shim, not whatever `leji` the machine has.
    assert doc["checks"][0]["detail"] == "1.4.0 (node_modules/.bin/leji)"
    code, out, err = _run(capsys, ["doctor", "--root", root])
    assert code == 0, err
    assert "\n  Setup complete.\n" in out


# --- a pre-commit the repository already has ---------------------------------------
# Mirrors the same group in doctor.test.ts.

# The block for the plain `leji` on PATH, from its committed golden.
BLOCK = (REPO_ROOT / "fixtures" / "ci-goldens" / "husky-fallback.sh").read_text(encoding="utf-8")


def _with_hook(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, body: str) -> tuple[str, Path]:
    """An undeclared root whose committed hooks directory (``core.hooksPath=.githooks``)
    holds this pre-commit."""
    root = _fixture(tmp_path, monkeypatch, "node-undeclared", {"leji": VERSION_STUB})
    subprocess.run(
        ["git", "config", "core.hooksPath", ".githooks"], cwd=root, check=True, capture_output=True
    )
    hook = Path(root) / ".githooks" / "pre-commit"
    hook.parent.mkdir(parents=True)
    hook.write_bytes(body.encode())
    hook.chmod(0o755)
    return root, hook


def test_ci_hooks_merges_into_the_repositorys_own_pre_commit_and_doctor_reads_it_ok(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root, hook = _with_hook(tmp_path, monkeypatch, "#!/bin/sh\necho mine\n")
    code, out, err = _run(capsys, ["ci", "--hooks", "--root", root])
    assert code == 0, err
    assert out.startswith(
        "Merged leji hook block into .githooks/pre-commit (validate + index --check before "
        "every commit; remove the leji block to opt out).\n"
    ), out
    assert hook.read_text(encoding="utf-8") == f"#!/bin/sh\n{BLOCK}\necho mine\n"
    code, out, err = _run(capsys, ["ci", "--hooks", "--root", root])
    assert code == 0, err
    assert out.startswith("Hook block already current in .githooks/pre-commit"), out
    _code, out, _err = _run(capsys, ["doctor", "--root", root])
    assert (
        "\n  ok    Git hook    runs leji checks before each commit: .githooks/pre-commit\n" in out
    )


def test_ci_hooks_leaves_a_python_pre_commit_and_doctor_prints_the_block(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    own = '#!/usr/bin/env python3\nprint("mine")\n'
    root, hook = _with_hook(tmp_path, monkeypatch, own)
    code, out, err = _run(capsys, ["ci", "--hooks", "--root", root])
    assert code == 0, err
    lead = (
        ".githooks/pre-commit was not modified (its #! line runs python3, not a POSIX shell "
        "leji recognizes); have the hook run these two checks itself:"
    )
    assert out.startswith(f"{lead}\n\n{BLOCK}\n"), out
    assert hook.read_text(encoding="utf-8") == own, "left byte for byte"
    code, out, err = _run(capsys, ["ci", "--hooks", "--root", root, "--json"])
    assert code == 0, err
    doc = _doc(out)
    assert list(doc) == [
        "command",
        "ok",
        "hook",
        "action",
        "reason",
        "interpreter",
        "snippet",
        "ecosystem",
    ]
    assert (doc["action"], doc["reason"], doc["interpreter"], doc["snippet"]) == (
        "manual",
        "non-shell-hook",
        "python3",
        BLOCK,
    )
    assert hook.read_text(encoding="utf-8") == own
    _code, out, _err = _run(capsys, ["doctor", "--root", root])
    assert "\n  team  Git hook    not leji-managed; add the block to .githooks/pre-commit\n" in out
    pasted = "\n".join(f"        {line}" for line in BLOCK.rstrip("\n").split("\n"))
    assert pasted in out, f"the row prints the block to paste:\n{out}"
    assert "$ leji ci --hooks" not in out, "never the command that declines this hook"


# Three hooks of fixtures/hook-detect that run both checks from their own lines.
OWN_CHECK_HOOKS = [
    (REPO_ROOT / "fixtures" / "hook-detect" / name).read_text(encoding="utf-8")
    for name in ("or-exit.sh", "joined.sh", "quoted-runner.sh")
]


def _plant(hook: Path, body: str, mode: int = 0o755) -> None:
    hook.parent.mkdir(parents=True, exist_ok=True)
    hook.write_bytes(body.encode())
    hook.chmod(mode)


# The `pre-commit` husky writes in `.husky/_`, which git runs and which runs the user's own.
HUSKY_DISPATCHER = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"'

# Windows has no execute bits.
POSIX_ONLY = pytest.mark.skipif(sys.platform == "win32", reason="POSIX modes")


def _set_hooks_path(root: str, value: str) -> None:
    subprocess.run(
        ["git", "config", "core.hooksPath", value], cwd=root, check=True, capture_output=True
    )


def _hook_row(capsys, command: str, root: str) -> dict:
    _code, out, _err = _run(capsys, [command, "--root", root, "--json"])
    return next(c for c in _doc(out)["checks"] if c["id"] == "hook")


@pytest.mark.parametrize(
    ("rel", "hooks_path", "mode"),
    [
        (".git/hooks/pre-commit", None, 0o755),
        (".githooks/pre-commit", ".githooks", 0o755),
        (".husky/pre-commit", ".husky", 0o755),
        # Husky's dispatcher runs this one through `sh`, so it needs no execute bit.
        (".husky/pre-commit", ".husky/_", 0o644),
    ],
)
def test_ci_hooks_leaves_a_pre_commit_that_already_runs_both_checks(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys,
    rel: str,
    hooks_path: str | None,
    mode: int,
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-undeclared", {"leji": VERSION_STUB})
    if hooks_path is not None:
        _set_hooks_path(root, hooks_path)
    if hooks_path == ".husky/_":
        _plant(Path(root) / hooks_path / "pre-commit", HUSKY_DISPATCHER)
    hook = Path(root) / rel
    for own in OWN_CHECK_HOOKS:
        _plant(hook, own, mode)
        for _ in range(2):
            code, out, err = _run(capsys, ["ci", "--hooks", "--root", root])
            assert code == 0, err
            assert out.startswith(
                f"{rel} already runs `leji validate` and `leji index --check`; "
                "no leji block added.\n"
            ), out
        _code, out, _err = _run(capsys, ["ci", "--hooks", "--root", root, "--json"])
        doc = _doc(out)
        assert list(doc) == ["command", "ok", "hook", "action", "managed", "reason", "ecosystem"]
        assert (doc["hook"], doc["action"], doc["managed"], doc["reason"]) == (
            rel,
            "unchanged",
            "none",
            "runs-checks",
        )
        assert hook.read_text(encoding="utf-8") == own
        if sys.platform != "win32":
            assert hook.stat().st_mode & 0o777 == mode
        for command in ("doctor", "start"):
            assert _hook_row(capsys, command, root) == {
                "id": "hook",
                "status": "ok",
                "detail": f"runs leji checks from its own lines: {rel}",
                "fix": None,
            }


@POSIX_ONLY
@pytest.mark.parametrize(("before", "after"), [(0o644, 0o755), (0o655, 0o655)])
def test_a_pre_commit_with_both_checks_its_owner_cannot_execute_gets_the_block(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, before: int, after: int
) -> None:
    """The execute bits come with it where there were none at all."""
    own = OWN_CHECK_HOOKS[0]
    root = _fixture(tmp_path, monkeypatch, "node-undeclared", {"leji": VERSION_STUB})
    hook = Path(root) / ".git" / "hooks" / "pre-commit"
    _plant(hook, own, before)
    row = _hook_row(capsys, "doctor", root)
    assert (row["status"], row["detail"], row["fix"]) == (
        "missing",
        "not leji-managed; add the block to .git/hooks/pre-commit",
        ["leji ci --hooks"],
    )
    _code, out, _err = _run(capsys, ["ci", "--hooks", "--root", root, "--json"])
    assert _doc(out)["action"] == "updated"
    lines = own.removeprefix("#!/bin/sh\n")
    assert hook.read_text(encoding="utf-8") == f"#!/bin/sh\n{BLOCK}\n{lines}"
    assert hook.stat().st_mode & 0o777 == after


@POSIX_ONLY
@pytest.mark.parametrize("dispatcher", [None, 0o644])
def test_a_husky_pre_commit_with_both_checks_and_no_dispatcher_git_can_run_gets_the_block(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, dispatcher: int | None
) -> None:
    own = OWN_CHECK_HOOKS[0]
    root = _fixture(tmp_path, monkeypatch, "node-undeclared", {"leji": VERSION_STUB})
    _set_hooks_path(root, ".husky/_")
    if dispatcher is not None:
        _plant(Path(root) / ".husky" / "_" / "pre-commit", HUSKY_DISPATCHER, dispatcher)
    hook = Path(root) / ".husky" / "pre-commit"
    _plant(hook, own)
    row = _hook_row(capsys, "doctor", root)
    assert (row["status"], row["detail"], row["fix"]) == (
        "shared-gap",
        "no leji block in .husky/pre-commit",
        ["leji ci --hooks"],
    )
    _code, out, _err = _run(capsys, ["ci", "--hooks", "--root", root, "--json"])
    assert _doc(out)["action"] == "updated"
    assert hook.read_text(encoding="utf-8") == f"{own}\n{BLOCK}"


@pytest.mark.parametrize("where", ["worktree", "external"])
def test_a_pre_commit_with_both_checks_outside_the_repository_stays_manual(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, where: str
) -> None:
    own = OWN_CHECK_HOOKS[0]
    root = _fixture(tmp_path, monkeypatch, "node-undeclared", {"leji": VERSION_STUB})
    if where == "worktree":
        hook = Path(root) / ".git" / "hooks" / "pre-commit"
        worktree = str(tmp_path / "wt")
        subprocess.run(
            ["git", "worktree", "add", "-q", worktree], cwd=root, check=True, capture_output=True
        )
        root, detail = worktree, "hooks dir is outside this worktree: "
    else:
        hook = tmp_path / "hooks" / "pre-commit"
        _set_hooks_path(root, str(hook.parent))
        detail = "add it yourself; hooks run from "
    _plant(hook, own)
    _code, out, _err = _run(capsys, ["ci", "--hooks", "--root", root, "--json"])
    doc = _doc(out)
    assert (doc["action"], doc["reason"], doc["snippet"]) == ("manual", "outside-root", BLOCK)
    assert hook.read_text(encoding="utf-8") == own
    row = _hook_row(capsys, "doctor", root)
    assert row["detail"].startswith(detail), row["detail"]
    assert (row["status"], row["fix"]) == ("missing", BLOCK.split("\n"))


def test_a_direct_husky_python_hook_holding_both_checks_in_a_string_gets_the_block(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    lines = OWN_CHECK_HOOKS[0].removeprefix("#!/bin/sh\n")
    own = f'#!/usr/bin/env python3\nprint("""\n{lines}""")\n'
    root = _fixture(tmp_path, monkeypatch, "node-undeclared", {"leji": VERSION_STUB})
    _set_hooks_path(root, ".husky")
    hook = Path(root) / ".husky" / "pre-commit"
    _plant(hook, own)
    row = _hook_row(capsys, "doctor", root)
    assert (row["status"], row["detail"], row["fix"]) == (
        "shared-gap",
        "no leji block in .husky/pre-commit",
        ["leji ci --hooks"],
    )
    _code, out, _err = _run(capsys, ["ci", "--hooks", "--root", root, "--json"])
    assert _doc(out)["action"] == "updated"
    assert hook.read_text(encoding="utf-8") == f"{own}\n{BLOCK}"


def test_doctor_agent_bogus_is_a_usage_error_in_both_modes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    for extra in ([], ["--json"]):
        code, out, err = _run(capsys, ["doctor", "--root", root, "--agent", "bogus", *extra])
        assert code == 2, extra
        assert "--agent must be a launchable host" in err
        assert out.strip() == "", "nothing is reported for a rejected argument"


def test_doctor_boot_missing_exits_1_in_both_modes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    (Path(root) / "docs" / "boot-profile.md").unlink()
    code, out, _ = _run(capsys, ["doctor", "--root", root, "--json"])
    assert code == 1
    doc = _doc(out)
    assert list(doc.keys()) == ["command", "ok", "ready", "error", "checks", "ecosystem"]
    assert (doc["command"], doc["ok"], doc["ready"], doc["error"], doc["checks"]) == (
        "doctor",
        False,
        False,
        "boot-missing",
        [],
    )
    code, out, err = _run(capsys, ["doctor", "--root", root])
    assert code == 1
    assert "boot profile docs/boot-profile.md is missing or invalid; run leji validate" in err
    assert out == "", "no block for a context layer with nothing to enter"


def test_doctor_no_manifest_is_the_findings_envelope(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = tmp_path / "bare"
    root.mkdir()
    monkeypatch.setenv("PATH", _stubs(tmp_path, {}))
    monkeypatch.setenv("HOME", str(tmp_path))
    code, out, _ = _run(capsys, ["doctor", "--root", str(root), "--json"])
    assert code == 1
    doc = _doc(out)
    assert doc["command"] == "doctor"
    assert doc["ok"] is False
    assert isinstance(doc["findings"], list)


def test_doctor_rejects_undeclared_flags_yes_included(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    for flag in ("--yes", "-y", "--dry-run", "--strict", "--", "--frobnicate"):
        code, out, err = _run(capsys, ["doctor", "--root", root, flag])
        assert code == 2, f"{flag}: {out}{err}"
        assert "Setup for this clone" not in out, f"{flag} runs nothing"


# --- the --json document's bytes ---------------------------------------------------------


def _hooks_at(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hooks_path: str) -> str:
    """A declared root whose ``core.hooksPath`` is ``hooks_path``, inside the working tree:
    the hook row's detail names it."""
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    subprocess.run(
        ["git", "config", "core.hooksPath", hooks_path], cwd=root, check=True, capture_output=True
    )
    return root


def _json_bytes(
    monkeypatch: pytest.MonkeyPatch, argv: list[str], encoding: str = "utf-8"
) -> tuple[int, bytes]:
    """``main`` over a standard output that is a text stream in ``encoding`` above a byte
    stream, as a pipe's is: the exit status and the bytes the byte stream received."""
    raw = io.BytesIO()
    stream = io.TextIOWrapper(raw, encoding=encoding)
    monkeypatch.setattr(sys, "stdout", stream)
    code = main(argv)
    stream.flush()
    return code, raw.getvalue()


@pytest.mark.parametrize(
    ("hooks_path", "written"),
    [
        ("gitöhooks", b"git\xc3\xb6hooks"),
        ("git\x1b[31mhooks\x7f\x9b", b"git\\u001b[31mhooks\x7f\xc2\x9b"),
    ],
)
def test_doctor_json_writes_each_character_as_the_node_and_go_clis_do(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hooks_path: str, written: bytes
) -> None:
    # ESC stays escaped, as JSON escapes every C0 control; U+007F, and every character
    # beyond ASCII, U+0080 to U+009F included, is written as itself in UTF-8.
    root = _hooks_at(tmp_path, monkeypatch, hooks_path)
    code, out = _json_bytes(monkeypatch, ["doctor", "--root", root, "--json"])
    assert code == 1
    assert b'"detail": "no leji block in ' + written + b'/pre-commit"' in out, out
    hook = _doc(out.decode("utf-8"))["checks"][3]
    assert hook["detail"] == f"no leji block in {hooks_path}/pre-commit"


def test_doctor_json_writes_utf8_over_a_standard_output_in_ascii(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _hooks_at(tmp_path, monkeypatch, "gitöhooks")
    argv = ["doctor", "--root", root, "--json"]
    utf8 = _json_bytes(monkeypatch, argv)
    assert b"git\xc3\xb6hooks" in utf8[1]
    assert _json_bytes(monkeypatch, argv, "ascii") == utf8, "the same exit status and bytes"


def test_doctor_json_on_a_standard_output_with_no_binary_stream_keeps_its_escapes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A library caller's text stream gets every character beyond ASCII as \u and four
    # hexadecimal digits; U+007F, which is ASCII, is written as itself.
    hooks_path = "gitöhooks\x1b\x7f\x9b"
    root = _hooks_at(tmp_path, monkeypatch, hooks_path)
    out = io.StringIO()
    monkeypatch.setattr(sys, "stdout", out)
    assert main(["doctor", "--root", root, "--json"]) == 1
    assert '"detail": "no leji block in git\\u00f6hooks\\u001b\x7f\\u009b/pre-commit"' in (
        out.getvalue()
    )
    hook = _doc(out.getvalue())["checks"][3]
    assert hook["detail"] == f"no leji block in {hooks_path}/pre-commit"


@pytest.mark.parametrize(("command", "status"), [("doctor", 1), ("start", 0)])
def test_json_writes_a_lone_surrogate_in_a_checks_text_as_the_replacement_character(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str, status: int
) -> None:
    # A byte of a file name that is not UTF-8 arrives as U+DC80 to U+DCFF. Not every
    # file system takes such a name, so the hook row's report carries one here.
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    path = "git\udc80hooks/pre-commit"
    report = HookReport(ownership="shared", state="absent", path=path, managed="file", snippet="")
    monkeypatch.setattr("leji.preflight.hook_status", lambda *_a: report)
    code, out = _json_bytes(monkeypatch, [command, "--root", root, "--json"])
    assert code == status
    assert b'"detail": "no leji block in git\xef\xbf\xbdhooks/pre-commit"' in out, out


class _FailingBytes(io.BytesIO):
    """A byte stream whose every write and flush fails with ``error`` until it is
    cleared."""

    def __init__(self, error: OSError) -> None:
        super().__init__()
        self.error: OSError | None = error

    def write(self, data: bytes) -> int:
        if self.error is not None:
            raise self.error
        return super().write(data)

    def flush(self) -> None:
        if self.error is not None:
            raise self.error


def test_doctor_json_exits_2_on_a_write_error_and_keeps_its_status_for_a_gone_reader(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _hooks_at(tmp_path, monkeypatch, "gitöhooks")
    argv = ["doctor", "--root", root, "--json"]
    # The installed CLI drops a write that finds the reader gone, and its status stands.
    gone = _FailingBytes(BrokenPipeError(errno.EPIPE, "Broken pipe"))
    gone_out = io.TextIOWrapper(gone, encoding="utf-8")
    monkeypatch.setattr(sys, "stdout", gone_out)
    monkeypatch.setattr("leji.localcli.resolve_local_cli", lambda *_a: None)
    monkeypatch.setattr(sys, "argv", ["leji", *argv])
    assert entry() == 1
    full = _FailingBytes(OSError(errno.ENOSPC, "No space left on device"))
    full_out = io.TextIOWrapper(full, encoding="utf-8")
    monkeypatch.setattr(sys, "stdout", full_out)
    assert main(argv) == 2
    assert "No space left on device" in capsys.readouterr().err
    full.error = gone.error = None


# --- a terminal: never a prompt, never a write ------------------------------------------


class _Terminal(io.StringIO):
    """Stdin reporting a terminal: the one input `start` reads to decide it may prompt,
    offer, and launch. Every line it gives is Enter (a question's default), so a
    regression that asks one fails on the assertions below instead of waiting on input."""

    def __init__(self) -> None:
        super().__init__("\n" * 16)

    def isatty(self) -> bool:
        return True


def _recording(log: Path, name: str, then: str) -> str:
    """A stub body that appends its own argv to `log` before answering."""
    return f"echo \"{name} $*\" >> '{log}'\n{then}"


def _snapshot(root: str) -> list[tuple[str, str]]:
    """Every file under root, `.git` included (the clone hook lives there): relpath and
    sha256."""
    base = Path(root)
    return sorted(
        (str(p.relative_to(base)), hashlib.sha256(p.read_bytes()).hexdigest())
        for p in base.rglob("*")
        if p.is_file()
    )


def test_on_a_terminal_with_two_hosts_and_no_agent_doctor_prompts_for_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    log = tmp_path / "calls"
    root = _fixture(
        tmp_path,
        monkeypatch,
        "node-declared",
        {
            "leji": VERSION_STUB,
            "claude": _recording(log, "claude", "exit 1"),
            "codex": _recording(log, "codex", "exit 1"),
        },
        shim=_recording(log, "shim", VERSION_STUB),
    )
    monkeypatch.setattr(sys, "stdin", _Terminal())
    code, out, err = _run(capsys, ["doctor", "--root", root])
    assert code == 1, err
    # A host prompt would print its question and then resolve a host; neither happened.
    assert not PROMPT.search(out), f"no prompt was printed: {out}"
    assert "\n  you   MCP server  pick one: Claude Code, Codex\n" in out
    # With no host selected, each launchable host's own registration query runs
    # after the version probe, and nothing is registered or launched.
    assert log.read_text().split("\n")[:-1] == [
        "shim --version",
        "claude mcp get leji",
        "codex mcp get leji",
    ]


def test_on_a_terminal_with_one_host_doctor_queries_and_offers_nothing_more(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    # The state where `start` on a terminal offers both personal fixes: the host
    # registration and the clone hook.
    log = tmp_path / "calls"
    root = _fixture(
        tmp_path,
        monkeypatch,
        "node-declared",
        {"leji": VERSION_STUB, "claude": _recording(log, "claude", "exit 1")},
        shim=_recording(log, "shim", VERSION_STUB),
    )
    before = _snapshot(root)
    monkeypatch.setattr(sys, "stdin", _Terminal())
    code, out, err = _run(capsys, ["doctor", "--root", root])
    assert code == 1, err
    assert not PROMPT.search(out), f"no offer was printed: {out}"
    assert "\n  you   MCP server  not registered for Claude Code\n" in out
    # The version probe and the host's registration query, and nothing else: no
    # `claude mcp add`, and no launch.
    assert log.read_text().split("\n")[:-1] == ["shim --version", "claude mcp get leji"]
    assert _snapshot(root) == before, "the tree, .git included, is byte-identical"


# --- text from the repository, and the printed commands ---------------------------------
# The boot profile's name and git's report of the hooks path reach the terminal with every
# control character written as an escape, and each printed command passes each word as one
# argument to the shell of the platform it runs on.

WINDOWS = sys.platform == "win32"
# U+0000 to U+001F, U+007F and U+0080 to U+009F, the line feed excepted.
CONTROL_BUT_LF = re.compile(r"[\x00-\x09\x0b-\x1f\x7f-\x9f]")
BOOT_PROMPT = "Read ./docs/boot-profile.md, follow it, and tell me when you're ready."
MISSING_BOOT = "docs/boot\x1b[2J\t\x7f\x9bprofile.md"
HOOKS_PATH = "git\x1b[31mhooks\x7f\x9b"
HOOK_ROW = "  team  Git hook    no leji block in git\\u001b[31mhooks\\u007f\\u009b/pre-commit"
# A name holding a command substitution, a backtick pair, a double quote and a single quote.
SHELL_NAME = "docs/a$(touch marker)b`touch marker`c\"d'e.md"
# A trailing backslash, and a single quote, a double quote, a `;` and a command substitution.
HOST_ARGS = ["--model", "opus", "x\\", "a'b\"c; $(touch marker)"]


def _boot_profile_at(root: str, name: str, present: bool) -> None:
    """The manifest's bootProfilePath set to `name`; `present` renames the boot profile to
    it."""
    at = Path(root) / "leji.json"
    manifest = json.loads(at.read_text(encoding="utf-8"))
    manifest["bootProfilePath"] = name
    at.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    if present:
        (Path(root) / "docs" / "boot-profile.md").rename(Path(root) / name)


def _in(tmp_path: Path, name: str) -> Path:
    """A directory of its own under tmp_path, for a case that seeds more than one root."""
    directory = tmp_path / name
    directory.mkdir()
    return directory


def _git_config(root: str, key: str, value: str) -> None:
    subprocess.run(["git", "config", key, value], cwd=root, check=True, capture_output=True)


def _entry_commands(shown) -> str:
    """The two entry commands, each printed as `shown` writes it for its host."""
    return f"   {shown('claude')}\n   {shown('codex')}\n"


def test_the_boot_profile_line_a_path_holding_control_characters_prints_them_as_escapes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _boot_profile_at(root, MISSING_BOOT, False)
    for command in ("start", "doctor"):
        code, out, err = _run(capsys, [command, "--root", root])
        assert err == (
            "leji: boot profile docs/boot\\u001b[2J\\t\\u007f\\u009bprofile.md "
            "is missing or invalid; run leji validate\n"
        ), command
        assert out == "", command
        assert code == 1, command


def test_the_boot_profile_line_json_is_unchanged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _boot_profile_at(root, MISSING_BOOT, False)
    for command in ("start", "doctor"):
        code, out, _ = _run(capsys, [command, "--root", root, "--json"])
        assert code == 1, command
        assert _doc(out)["command"] == command
        assert _doc(out)["error"] == "boot-missing"
        assert "docs/boot" not in out, "the document holds no path"


def test_the_setup_rows_a_hooks_path_holding_control_characters_prints_them_as_escapes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(
        tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB, "claude": "exit 1"}
    )
    _git_config(root, "core.hooksPath", HOOKS_PATH)
    code, doctor, err = _run(capsys, ["doctor", "--root", root])
    assert code == 1, err
    assert HOOK_ROW in doctor.split("\n"), doctor
    assert not CONTROL_BUT_LF.search(doctor)
    code, start, err = _run(capsys, ["start", "--root", root])
    assert code == 0, err
    _assert_same_block(doctor, start)
    assert not CONTROL_BUT_LF.search(start)
    # The fixture's boot profile name is printed in double quotes on every platform.
    assert _entry_commands(lambda b: f'{b} "{BOOT_PROMPT}"') in start, start


def test_the_setup_rows_a_root_holding_a_control_character_prints_it_as_an_escape_in_each_fix_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    parent = tmp_path / "a\x7fb"
    parent.mkdir()
    root = _fixture(
        parent,
        monkeypatch,
        "node-declared",
        {"leji": VERSION_STUB, "claude": "exit 1", "codex": "exit 1"},
    )
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    shown = "'" + root.replace("\x7f", "\\u007f") + "'"
    code, out, err = _run(capsys, ["doctor", "--root", root])
    assert code == 1, err
    for fix in (
        f"leji start --root {shown}",
        f"leji doctor --agent claude-code --root {shown}",
        f"leji doctor --agent codex --root {shown}",
    ):
        assert f"        $ {fix}\n" in out, out
    assert not CONTROL_BUT_LF.search(out)


def test_the_setup_rows_json_keeps_the_exact_strings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    hooks = _fixture(
        _in(tmp_path, "hooks"),
        monkeypatch,
        "node-declared",
        {"leji": VERSION_STUB, "claude": "exit 1"},
    )
    _git_config(hooks, "core.hooksPath", HOOKS_PATH)
    code, out, err = _run(capsys, ["doctor", "--json", "--root", hooks])
    assert code == 1, err
    assert "\x1b" not in out, "the JSON text holds no U+001B itself"
    doc = _doc(out)
    assert doc["ready"] is False
    hook = next(c for c in doc["checks"] if c["id"] == "hook")
    assert hook["detail"] == f"no leji block in {HOOKS_PATH}/pre-commit"
    assert hook["fix"] == ["leji ci --hooks"]

    parent = tmp_path / "a\x7fb"
    parent.mkdir()
    root = _fixture(
        parent,
        monkeypatch,
        "node-declared",
        {"leji": VERSION_STUB, "claude": "exit 1", "codex": "exit 1"},
    )
    monkeypatch.chdir(tmp_path)
    code, out, err = _run(capsys, ["doctor", "--json", "--root", root])
    assert code == 1, err
    mcp = next(c for c in _doc(out)["checks"] if c["id"] == "mcp")
    assert mcp["fix"] == [
        f"leji start --root '{root}'",
        f"leji doctor --agent claude-code --root '{root}'",
        f"leji doctor --agent codex --root '{root}'",
    ]


def test_the_entry_commands_a_boot_profile_named_with_control_characters_prints_them_as_escapes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    first = _fixture(_in(tmp_path, "first"), monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _boot_profile_at(first, "docs/boot\x7f\x9bprofile.md", True)
    code, out, err = _run(capsys, ["start", "--root", first, "--", "x\x7fy"])
    assert code == 0, err
    # Escapes alone keep the double quotes, on Windows as elsewhere.
    prompt = (
        '"Read ./docs/boot\\u007f\\u009bprofile.md, follow it, and tell me when you\'re ready."'
    )
    assert _entry_commands(lambda b: f'{b} "x\\u007fy" {prompt}') in out, out
    assert not CONTROL_BUT_LF.search(out)

    second = _fixture(_in(tmp_path, "second"), monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _boot_profile_at(second, "docs/boot\x7f\x9b$x-profile.md", True)
    code, out, err = _run(capsys, ["start", "--root", second])
    assert code == 0, err
    shown = (
        '"Read ./docs/boot\\u007f\\u009b`$x-profile.md, follow it, and tell me when you\'re ready."'
        if WINDOWS
        else "'Read ./docs/boot\\u007f\\u009b$x-profile.md, follow it, and tell me when you'\\''re ready.'"
    )
    assert _entry_commands(lambda b: f"{b} {shown}") in out, out
    assert not CONTROL_BUT_LF.search(out)


def test_the_entry_commands_a_boot_profile_named_with_u001b_prints_it_as_an_escape(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    try:
        _boot_profile_at(root, "docs/boot\x1b[31m\x7f\x9bprofile.md", True)
    except OSError:
        # Windows refuses a control character in a file name.
        pytest.skip("this platform refuses U+001B in a file name")
    code, out, err = _run(capsys, ["start", "--root", root])
    assert code == 0, err
    prompt = (
        "\"Read ./docs/boot\\u001b[31m\\u007f\\u009bprofile.md, follow it, and tell me when you're "
        'ready."'
    )
    assert _entry_commands(lambda b: f"{b} {prompt}") in out, out
    assert not CONTROL_BUT_LF.search(out)


@pytest.mark.skipif(WINDOWS, reason="on Windows the printed commands are written for PowerShell")
def test_the_entry_commands_pasted_into_sh_each_runs_the_host_with_the_arguments_given_after_dash_dash_and_the_prompt_each_as_one_argument(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    system_path = os.environ["PATH"]
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _boot_profile_at(root, SHELL_NAME, True)
    code, out, err = _run(capsys, ["start", "--root", root, "--", *HOST_ARGS])
    assert code == 0, err
    words = (
        "--model opus 'x'\\\\'' 'a'\\''b\"c; $(touch marker)' "
        "'Read ./docs/a$(touch marker)b`touch marker`c\"d'\\''e.md, follow it, and tell me "
        "when you'\\''re ready.'"
    )
    assert _entry_commands(lambda b: f"{b} {words}") in out, out
    for bin_name in ("claude", "codex"):
        line = next(s for s in out.split("\n") if s.startswith(f"   {bin_name} "))
        # A stub host that records how many arguments it was given, then each one.
        log = tmp_path / f"{bin_name}-args"
        hosts = tmp_path / f"{bin_name}-hosts"
        hosts.mkdir()
        stub = hosts / bin_name
        stub.write_text(
            f"#!/bin/sh\necho \"$#\" >> '{log}'\n"
            f"for a in \"$@\"; do printf '%s\\n' \"$a\" >> '{log}'; done\n"
        )
        stub.chmod(0o755)
        work = tmp_path / f"{bin_name}-work"
        work.mkdir()
        subprocess.run(
            ["sh", "-c", line.lstrip()],
            cwd=work,
            env={**os.environ, "PATH": f"{hosts}{os.pathsep}{system_path}"},
            check=True,
        )
        prompt = f"Read ./{SHELL_NAME}, follow it, and tell me when you're ready."
        assert log.read_text().split("\n") == ["5", *HOST_ARGS, prompt, ""], bin_name
        assert list(work.iterdir()) == [], "nothing but the host ran"


# --- python: lines a stream's encoding cannot write ---
# The Python CLI writes these lines as UTF-8 whatever the encoding of the stream, as the
# Node and Go CLIs do, so a run goes on, and exits, as it does in those two.


def _cli(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[bytes]:
    """The CLI as its own process, its streams as bytes."""
    return subprocess.run(
        [sys.executable, "-m", "leji.cli", *args],
        env={**os.environ, **env},
        capture_output=True,
        check=False,
    )


ASCII = {"PYTHONIOENCODING": "ascii"}


def test_python_text_output_a_standard_outputs_encoding_cannot_write_is_printed_and_the_exit_status_is_the_other_clis(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    named = _fixture(_in(tmp_path, "named"), monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _boot_profile_at(named, "docs/b\u00f6ot.md", True)
    r = _cli(["start", "--root", named], ASCII)
    assert r.returncode == 0, r.stderr
    prompt = "Read ./docs/b\u00f6ot.md, follow it, and tell me when you're ready."
    text = r.stdout.decode("utf-8").replace(os.linesep, "\n")
    assert _entry_commands(lambda b: f'{b} "{prompt}"') in text, text

    hooks = _fixture(_in(tmp_path, "hooks"), monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _git_config(hooks, "core.hooksPath", "git\u00f6hooks")
    r = _cli(["doctor", "--root", hooks], ASCII)
    assert r.returncode == 1, r.stderr
    text = r.stdout.decode("utf-8").replace(os.linesep, "\n")
    assert "  team  Git hook    no leji block in git\u00f6hooks/pre-commit\n" in text, text


def test_python_a_setup_block_the_encoding_of_standard_output_cannot_write_is_printed_and_start_goes_on_to_the_entry_commands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _git_config(root, "core.hooksPath", "git\u00f6hooks")
    reported = subprocess.run(
        ["git", "rev-parse", "--git-path", "hooks"], cwd=root, capture_output=True, check=True
    ).stdout
    if reported.decode("utf-8", "replace").strip() != "git\u00f6hooks":
        pytest.skip("git does not store and report this hooks path as given")
    r = _cli(["start", "--root", root], ASCII)
    assert r.returncode == 0, r.stderr
    text = r.stdout.decode("utf-8").replace(os.linesep, "\n")
    assert "  team  Git hook    no leji block in git\u00f6hooks/pre-commit\n" in text, text
    assert text.index("Git hook") < text.index(_entry_commands(lambda b: f'{b} "{BOOT_PROMPT}"'))
    assert b"leji:" not in r.stderr


@pytest.mark.parametrize(
    "env", [{"PYTHONIOENCODING": "cp1252", "PYTHONUTF8": "0"}, ASCII], ids=["cp1252", "ascii"]
)
def test_python_the_boot_profile_line_is_written_as_utf8_whatever_the_encoding_of_standard_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, env: dict[str, str]
) -> None:
    root = _fixture(tmp_path, monkeypatch, "node-declared", {"leji": VERSION_STUB})
    _boot_profile_at(root, "docs/boot\u203a\x1bprofile.md", False)
    line = (
        "leji: boot profile docs/boot\u203a\\u001bprofile.md is missing or invalid; "
        "run leji validate"
    )
    for command in ("start", "doctor"):
        r = _cli([command, "--root", root], env)
        assert r.stderr == (line + os.linesep).encode("utf-8"), command
        assert r.returncode == 1, command
