"""`leji start` preflight tests, mirroring packages/sdk/test/preflight.test.ts: the
report is read-only, every probe failure fails closed, and only per-clone or per-user
state is ever offered."""

from __future__ import annotations

import dataclasses
import errno
import json
import os
import re
import selectors
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from test_doctor import _stubs

from leji import init_cmd
from leji.detect import DetectedHost
from leji.ecosystem import detect_ecosystem
from leji.init_cmd import (
    HandoffIO,
    LaunchResult,
    McpOfferOptions,
    McpOfferOutcome,
    RunOptions,
    StartHost,
    _capture_run,
    _default_handoff_io,
    ensure_local_hook,
    hook_status,
    offer_mcp_install,
    resolve_start_host,
)
from leji.preflight import (
    Check,
    PreflightResult,
    _node_bin_dir,
    _shell_quote,
    check_document,
    color_decision,
    offer_preflight_fixes,
    render_preflight,
    run_preflight,
)

MANIFEST = {"leji": "1.0", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md"}

CLAUDE_HOST = StartHost(id="claude-code", bin="claude", name="Claude Code")
CODEX_HOST = StartHost(id="codex", bin="codex", name="Codex")


def host(host_id: str, name: str) -> DetectedHost:
    return DetectedHost(
        id=host_id,
        name=name,
        strength="confirmed",
        on_path=True,
        in_repo=False,
        user_config=False,
        adapter=None,
    )


DETECTED_CLAUDE = host("claude-code", "Claude Code")
DETECTED_CODEX = host("codex", "Codex")
DETECTED_CURSOR = host("cursor", "Cursor")
DETECTED_COPILOT = host("copilot", "GitHub Copilot")


def install_node_bin(root: str) -> str:
    """The bin shim a Node package manager's install puts in the tree. The probe executes
    this file directly, so every Node case that expects a version has to have it."""
    bin_dir = Path(root) / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    shim = bin_dir / "leji"
    shim.write_text("#!/bin/sh\necho 1.4.0\n")
    shim.chmod(0o755)
    return str(shim)


def git_layer(tmp_path: Path, name: str = "repo") -> str:
    """A committed example layer in its own git repository: the shape every hook class
    is derived from."""
    dir_path = tmp_path / name
    (dir_path / "docs").mkdir(parents=True)
    (dir_path / "docs" / "boot-profile.md").write_text("# boot\n")
    run = lambda *a: subprocess.run(["git", *a], cwd=str(dir_path), check=True, capture_output=True)
    run("init", "-q")
    run("add", "-A")
    run("-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-qm", "seed")
    return str(dir_path)


def probe_io(
    results: list[LaunchResult] | None = None, answers: list[str] | None = None
) -> tuple[HandoffIO, list[tuple[str, list[str], str | None, RunOptions]], list[str]]:
    """A scripted IO: ``results`` answers each run in order (the last one repeats), and
    every call is recorded so a probe's argv, cwd and bounds can be asserted."""
    runs: list[tuple[str, list[str], str | None, RunOptions]] = []
    questions: list[str] = []
    scripted = results if results else [LaunchResult(started=True, stdout="1.4.0\n")]
    replies = list(answers or ["y"])

    def read_line(question: str, _fallback: str) -> str:
        questions.append(question)
        return replies.pop(0) if len(replies) > 1 else replies[0]

    def launch(*_args: object, **_kwargs: object) -> LaunchResult:
        raise AssertionError("the preflight never launches")

    def run(bin_name: str, args: list[str], cwd: str | None, opts: RunOptions) -> LaunchResult:
        runs.append((bin_name, args, cwd, opts))
        idx = len(runs) - 1
        return scripted[idx] if idx < len(scripted) else scripted[-1]

    return HandoffIO(read_line=read_line, launch=launch, run=run), runs, questions


def preflight(
    root: str,
    io: HandoffIO,
    host_sel: StartHost | None = None,
    detected: list[DetectedHost] | None = None,
) -> PreflightResult:
    return run_preflight(root, MANIFEST, host_sel, detected or [], detect_ecosystem(root), io)


def row(result: PreflightResult, check_id: str) -> Check:
    found = next((c for c in result.checks if c.id == check_id), None)
    assert found is not None, f"no {check_id} check"
    return found


def git_config(root: str, key: str, value: str) -> None:
    subprocess.run(["git", "config", key, value], cwd=root, check=True, capture_output=True)


# --- hook_status: one class per ownership -------------------------------------


def test_hook_status_ordinary_clone_is_personal_and_absent(tmp_path: Path) -> None:
    s = hook_status(git_layer(tmp_path), ["leji"])
    assert (s.ownership, s.state, s.path, s.managed) == (
        "personal",
        "absent",
        ".git/hooks/pre-commit",
        "file",
    )


def test_hook_status_managed_is_current_and_foreign_is_foreign(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    ensure_local_hook(root, ["leji"])
    assert hook_status(root, ["leji"]).state == "current"
    (Path(root) / ".git" / "hooks" / "pre-commit").write_bytes(b"#!/bin/sh\necho mine\n")
    s = hook_status(root, ["leji"])
    assert (s.state, s.ownership) == ("foreign", "personal")


def test_hook_status_husky_is_shared(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    git_config(root, "core.hooksPath", ".husky/_")
    s = hook_status(root, ["leji"])
    assert (s.ownership, s.state, s.path, s.managed) == (
        "shared",
        "absent",
        ".husky/pre-commit",
        "block",
    )


def test_hook_status_worktree_hooks_path_is_shared(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    git_config(root, "core.hooksPath", "githooks")
    s = hook_status(root, ["leji"])
    assert (s.ownership, s.path) == ("shared", "githooks/pre-commit")


def test_hook_status_global_hooks_path_is_external_and_report_only(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    git_config(root, "core.hooksPath", str(outside))
    assert hook_status(root, ["leji"]).ownership == "external"
    io, _runs, _q = probe_io()
    hook = row(preflight(root, io), "hook")
    assert hook.status == "missing"
    assert (hook.fix or [""])[0] == "# >>> leji hooks (managed) >>>", "the block is the fix"
    assert "#!/bin/sh" not in "\n".join(hook.fix or []), "the block, not a whole hook file"
    assert not (outside / "pre-commit").exists(), "nothing was written there"


def test_hook_status_linked_worktree_resolves_shared_hooks_dir_as_personal(
    tmp_path: Path,
) -> None:
    main = git_layer(tmp_path, "main")
    wt = str(tmp_path / "wt")
    subprocess.run(["git", "worktree", "add", "-q", wt], cwd=main, check=True, capture_output=True)
    s = hook_status(wt, ["leji"])
    # The hooks git runs live in the COMMON dir, outside this worktree. It is still
    # per-clone state, but the writer refuses everything outside the repository root,
    # so it is reported rather than offered.
    assert (s.ownership, s.state) == ("outside-root", "absent")
    io, _runs, questions = probe_io(answers=["y"])
    result = preflight(wt, io)
    hook = row(result, "hook")
    assert hook.status == "missing"
    assert "hooks dir is outside this worktree" in hook.detail
    assert (hook.fix or [""])[0] == "# >>> leji hooks (managed) >>>", "the block is the fix"
    assert "#!/bin/sh" not in "\n".join(hook.fix or []), "the block, not a whole hook file"
    offer_preflight_fixes(wt, None, result, ["leji"], True, io)
    assert questions == [], "a target outside the worktree is never offered"
    assert not (Path(main) / ".git" / "hooks" / "pre-commit").exists()


def test_hook_status_non_repository_is_no_git(tmp_path: Path) -> None:
    s = hook_status(str(tmp_path), ["leji"])
    assert (s.ownership, s.path) == ("no-git", "")


# --- hook_status: what stands in a pre-commit that already exists -------------------
# Mirrors the same group in preflight.test.ts.

# The block for the plain `leji` on PATH, from its committed golden.
BLOCK = (
    Path(__file__).resolve().parents[3] / "fixtures" / "ci-goldens" / "husky-fallback.sh"
).read_text(encoding="utf-8")
PYTHON_HOOK = '#!/usr/bin/env python3\nprint("mine")\n'


def layer_with_hook(tmp_path: Path, rel: str, body: str, hooks_path: str | None = None) -> str:
    """A layer whose pre-commit at ``rel`` holds ``body``, with ``core.hooksPath`` set when given."""
    root = git_layer(tmp_path)
    if hooks_path is not None:
        git_config(root, "core.hooksPath", hooks_path)
    target = Path(root) / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(body.encode())
    target.chmod(0o755)
    return root


def test_hook_status_hook_carrying_the_block_reads_current(tmp_path: Path) -> None:
    for i, (rel, hooks_path) in enumerate(
        [("githooks/pre-commit", "githooks"), (".git/hooks/pre-commit", None)]
    ):
        root = layer_with_hook(
            tmp_path / str(i), rel, f"#!/bin/sh\n{BLOCK}\necho mine\n", hooks_path
        )
        s = hook_status(root, ["leji"])
        assert (s.state, s.managed, s.non_shell) == ("current", "block", False), rel
        io, _runs, _q = probe_io()
        assert row(preflight(root, io), "hook").status == "ok", rel


def test_hook_status_gates_without_the_block_read_current_personal_and_shared(
    tmp_path: Path,
) -> None:
    gates = "#!/bin/sh\n'leji' validate || exit 1\n'leji' index --check || exit 1\n"
    for rel, hooks_path, ownership in [
        ("githooks/pre-commit", "githooks", "shared"),
        (".git/hooks/pre-commit", None, "personal"),
    ]:
        root = layer_with_hook(tmp_path / ownership, rel, gates, hooks_path)
        s = hook_status(root, ["leji"])
        assert (s.ownership, s.state, s.managed, s.non_shell) == (
            ownership,
            "current",
            "none",
            False,
        )
        io, _runs, _q = probe_io()
        hook = row(preflight(root, io), "hook")
        assert (hook.status, hook.fix) == ("ok", None)
        assert hook.detail == f"runs leji checks from its own lines: {rel}"


def test_hook_status_guarded_read_failing_after_the_first_gets_the_answer_of_any_other_hook(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    gates = "#!/bin/sh\nleji validate\nleji index --check\n"
    root = layer_with_hook(tmp_path, ".git/hooks/pre-commit", gates)
    assert hook_status(root, ["leji"]).managed == "none"

    def fails(*_args: object) -> None:
        raise OSError(errno.EIO, "Input/output error")

    monkeypatch.setattr("leji.init_cmd.verified_target_read", fails)
    s = hook_status(root, ["leji"])
    assert (s.ownership, s.state, s.managed) == ("personal", "foreign", "block")


def test_hook_status_personal_shell_hook_names_the_command(tmp_path: Path) -> None:
    root = layer_with_hook(tmp_path, ".git/hooks/pre-commit", "#!/bin/sh\necho mine\n")
    io, _runs, _q = probe_io()
    hook = row(preflight(root, io), "hook")
    assert hook.status == "missing"
    assert hook.detail == "not leji-managed; add the block to .git/hooks/pre-commit"
    assert (hook.fix, hook.fix_kind) == (["leji ci --hooks"], "command")


def test_hook_status_personal_python_hook_carries_the_block(tmp_path: Path) -> None:
    root = layer_with_hook(tmp_path, ".git/hooks/pre-commit", PYTHON_HOOK)
    s = hook_status(root, ["leji"])
    assert (s.state, s.non_shell, s.snippet) == ("foreign", True, BLOCK)
    io, _runs, _q = probe_io()
    hook = row(preflight(root, io), "hook")
    assert hook.status == "missing"
    assert hook.detail == "not leji-managed; add the block to .git/hooks/pre-commit"
    assert (hook.fix, hook.fix_kind) == (BLOCK.split("\n"), "snippet")


def test_hook_status_shared_python_hook_is_a_shared_gap_with_the_block(tmp_path: Path) -> None:
    root = layer_with_hook(tmp_path, "githooks/pre-commit", PYTHON_HOOK, "githooks")
    io, _runs, _q = probe_io()
    hook = row(preflight(root, io), "hook")
    assert hook.status == "shared-gap"
    assert hook.detail == "not leji-managed; add the block to githooks/pre-commit"
    assert (hook.fix, hook.fix_kind) == (BLOCK.split("\n"), "snippet")


def test_hook_status_shared_python_hook_carrying_both_markers_is_never_ok(
    tmp_path: Path,
) -> None:
    body = f'#!/usr/bin/env python3\n{BLOCK}print("mine")\n'
    root = layer_with_hook(tmp_path, "githooks/pre-commit", body, "githooks")
    s = hook_status(root, ["leji"])
    assert (s.state, s.non_shell) == ("foreign", True)
    io, _runs, _q = probe_io()
    hook = row(preflight(root, io), "hook")
    assert hook.status == "shared-gap"
    assert hook.detail == "not leji-managed; add the block to githooks/pre-commit"
    assert (hook.fix, hook.fix_kind) == (BLOCK.split("\n"), "snippet")


def test_hook_status_managed_is_file_for_standalone_and_block_for_merged(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)
    ensure_local_hook(root, ["leji"])
    standalone = hook_status(root, ["leji"])
    assert (standalone.state, standalone.managed) == ("current", "file")
    (Path(root) / ".git" / "hooks" / "pre-commit").write_bytes(b"#!/bin/sh\necho mine\n")
    ensure_local_hook(root, ["leji"])
    merged = hook_status(root, ["leji"])
    assert (merged.state, merged.managed) == ("current", "block")


def test_hook_status_husky_start_marker_without_end_marker_is_not_a_block(
    tmp_path: Path,
) -> None:
    body = "#!/bin/sh\n# >>> leji hooks (managed) >>>\nnpm test\n"
    root = layer_with_hook(tmp_path, ".husky/pre-commit", body, ".husky/_")
    assert hook_status(root, ["leji"]).state == "foreign"


def test_hook_status_husky_never_judges_the_shebang(tmp_path: Path) -> None:
    root = layer_with_hook(tmp_path, ".husky/pre-commit", PYTHON_HOOK, ".husky/_")
    s = hook_status(root, ["leji"])
    assert (s.state, s.non_shell) == ("foreign", False)


# --- the version probe --------------------------------------------------------


def test_cli_undeclared_is_a_shared_gap_carrying_the_declare_command(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text('{"name":"app","packageManager":"pnpm@9.0.0"}\n')
    io, _r, _q = probe_io([LaunchResult(started=False, error="spawn leji ENOENT")])
    result = preflight(root, io)
    cli = row(result, "cli")
    assert cli.status == "shared-gap"
    assert cli.fix == ["pnpm add -D @leji-org/leji"]
    assert result.ready is False, "a shared cli gap still leaves the clone unready"


def test_cli_undeclared_names_an_ambient_leji_as_your_own_install(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text('{"name":"app"}\n')
    io, _r, _q = probe_io()
    cli = row(preflight(root, io), "cli")
    assert cli.detail == "not declared here (PATH has your own 1.4.0)"


def test_cli_declared_node_is_probed_by_executing_the_installed_shim(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text(
        '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
    )
    (Path(root) / "pnpm-lock.yaml").write_text("lockfileVersion: 9\n")
    shim = install_node_bin(root)
    io, runs, _q = probe_io()
    result = preflight(root, io)
    cli = row(result, "cli")
    assert cli.status == "ok"
    assert cli.detail == "1.4.0 (node_modules/.bin/leji)"
    assert cli.fix is None
    bin_name, args, cwd, opts = runs[0]
    # The shim itself, by absolute path: no `pnpm exec`, no `npx`, no shell.
    assert (bin_name, args) == (shim, ["--version"])
    assert cwd == os.path.abspath(root), "the probe runs in the repository root"
    assert (opts.capture, opts.quiet, opts.timeout_ms, opts.max_bytes) == (True, True, 10000, 4096)
    # The environment REPLACES this process's: no inherited PATH, no HOME of the user's.
    assert opts.env is not None
    assert opts.env["PATH"] == _node_bin_dir()
    assert opts.env["HOME"] != os.environ.get("HOME")
    for leaked in ("NODE_OPTIONS", "LD_PRELOAD", "GOPATH"):
        assert leaked not in opts.env, f"{leaked} must not reach the probe"
    # The clone still has no hook, so one ok row is not readiness.
    assert result.ready is False
    assert row(result, "hook").status == "missing"


def test_cli_node_without_the_installed_shim_is_missing_and_runs_no_manager(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text(
        '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
    )
    (Path(root) / "package-lock.json").write_text('{"lockfileVersion":3}\n')
    io, runs, _q = probe_io()
    cli = row(preflight(root, io), "cli")
    assert cli.status == "missing"
    assert cli.detail == "not installed yet (node_modules/.bin/leji)"
    assert cli.fix == [
        "npm install",
        "npx --no-install @leji-org/leji --version",
    ]
    # Nothing was executed at all: a missing shim is answered from the filesystem.
    assert runs == []


def test_cli_shim_resolving_outside_the_repository_is_refused(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text(
        '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
    )
    (Path(root) / "package-lock.json").write_text('{"lockfileVersion":3}\n')
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    target = outside / "leji"
    target.write_text("#!/bin/sh\necho 9.9.9\n")
    target.chmod(0o755)
    bin_dir = Path(root) / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True)
    (bin_dir / "leji").symlink_to(target)
    io, runs, _q = probe_io()
    cli = row(preflight(root, io), "cli")
    assert cli.status == "missing", "a shim pointing out of the repository is not the declared CLI"
    assert runs == []


def test_cli_probe_overrides_for_uv_and_go(tmp_path: Path) -> None:
    uv_root = git_layer(tmp_path, "uv")
    (Path(uv_root) / "pyproject.toml").write_text(
        '[project]\nname = "app"\ndependencies = ["leji"]\n'
    )
    (Path(uv_root) / "uv.lock").write_text("version = 1\n")
    io, runs, _q = probe_io()
    preflight(uv_root, io)
    assert runs[0][1] == ["run", "--no-sync", "leji", "--version"], "uv never syncs for a probe"

    go_root = git_layer(tmp_path, "go")
    (Path(go_root) / "go.mod").write_text(
        "module example.com/app\n\ngo 1.24\n\n"
        "tool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n"
    )
    gio, gruns, _gq = probe_io()
    preflight(go_root, gio)
    assert gruns[0][1] == ["tool", "leji", "--version"]
    go_env = gruns[0][3].env or {}
    assert go_env["GOFLAGS"] == "-mod=readonly"
    assert go_env["GOTOOLCHAIN"] == "local"
    assert go_env["GOPROXY"] == "off"
    assert go_env["GOWORK"] == "off", "a workspace file must not redirect the probe"
    # A manager has to be found on PATH, so PATH survives; nothing unrelated does.
    assert go_env["PATH"] == os.environ.get("PATH")
    for leaked in ("NODE_OPTIONS", "LD_PRELOAD", "GOPRIVATE"):
        assert leaked not in go_env, f"{leaked} must not reach the probe"


def test_cli_every_probe_failure_fails_closed(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text(
        '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
    )
    (Path(root) / "package-lock.json").write_text('{"lockfileVersion":3}\n')
    install_node_bin(root)
    failures = [
        LaunchResult(started=False, error="spawn npx ENOENT"),  # never started
        LaunchResult(started=True, error="timed out"),  # timed out
        LaunchResult(started=True, error="exit 1"),  # ran, failed
        LaunchResult(started=True, stdout="leji version one\n"),  # malformed
        LaunchResult(started=True, stdout="\n"),  # empty
        LaunchResult(started=True, error="probe output exceeded the cap"),  # over the cap
    ]
    for outcome in failures:
        io, _r, _q = probe_io([outcome])
        cli = row(preflight(root, io), "cli")
        assert cli.status == "missing", outcome
        assert cli.fix == [
            "npm install",
            "npx --no-install @leji-org/leji --version",
        ], outcome


def test_cli_below_the_spec_line_minimum_is_missing(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text(
        '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
    )
    install_node_bin(root)
    io, _r, _q = probe_io([LaunchResult(started=True, stdout="0.9.3\n")])
    cli = row(preflight(root, io), "cli")
    assert cli.status == "missing"
    assert "is below 1.0.0 for spec 1.0" in cli.detail


# --- MCP rows -----------------------------------------------------------------


def test_mcp_registered_is_ok_and_unregistered_offers_the_user_scope(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    ok_io, _r, _q = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True)]
    )
    assert row(preflight(root, ok_io, CLAUDE_HOST, [DETECTED_CLAUDE]), "mcp").status == "ok"

    miss_io, _r2, _q2 = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True, error="exit 1")]
    )
    mcp = row(preflight(root, miss_io, CLAUDE_HOST, [DETECTED_CLAUDE]), "mcp")
    assert mcp.status == "missing"
    assert mcp.fix == ["claude mcp add leji --scope user -- npx -y @leji-org/mcp"]


def test_mcp_codex_registers_at_user_level_and_has_no_shared_form(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    io, _r, _q = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True, error="exit 1")]
    )
    result = preflight(root, io, CODEX_HOST, [DETECTED_CODEX])
    assert row(result, "mcp").fix == ["codex mcp add leji -- npx -y @leji-org/mcp"]
    assert row(result, "mcp-shared").status == "n/a"


def query_io(status: dict[str, int]) -> tuple[HandoffIO, list[str]]:
    """An IO whose host binaries answer the registration query with the status given for
    their bin (an unlisted bin is not registered), and whose every other run is a version
    probe answering 1.4.0. The queries are recorded in the order they ran."""
    queried: list[str] = []

    def read_line(_question: str, _fallback: str) -> str:
        return "n"

    def launch(*_args: object, **_kwargs: object) -> LaunchResult:
        raise AssertionError("the preflight never launches")

    def run(bin_name: str, args: list[str], _cwd: str | None, _opts: RunOptions) -> LaunchResult:
        if args != ["mcp", "get", "leji"]:
            return LaunchResult(started=True, stdout="1.4.0\n")
        queried.append(bin_name)
        code = status.get(bin_name, 1)
        return LaunchResult(started=True, error=None if code == 0 else f"exit {code}")

    return HandoffIO(read_line=read_line, launch=launch, run=run), queried


TWO_HOSTS = [DETECTED_CLAUDE, DETECTED_CODEX]
LEJI_MCP_JSON = '{"mcpServers":{"leji":{"command":"npx","args":["-y","@leji-org/mcp"]}}}\n'


def row_of(c: Check) -> tuple[str, str, list[str] | None]:
    return (c.status, c.detail, c.fix)


def test_mcp_several_hosts_and_none_registered_is_unresolved_naming_the_commands_that_pick(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)
    io, queried = query_io({})
    result = preflight(root, io, None, TWO_HOSTS)
    # This root is not the working directory, so each command names it.
    assert row_of(row(result, "mcp")) == (
        "unresolved",
        "pick one: Claude Code, Codex",
        [
            f"leji start --root {root}",
            f"leji doctor --agent claude-code --root {root}",
            f"leji doctor --agent codex --root {root}",
        ],
    )
    assert queried == ["claude", "codex"], "each host's own query ran, in launch order"
    assert row_of(row(result, "mcp-shared")) == ("n/a", "no host selected", None)


def test_shell_quote_prints_a_safe_root_bare_and_single_quotes_any_other() -> None:
    for safe in ("/tmp/leji-x", "a@b%c_d+e=f:g,h.i/j-k", "Repo2"):
        assert _shell_quote(safe) == safe
    assert _shell_quote("a b") == "'a b'"
    assert _shell_quote("it's") == "'it'\\''s'"
    for s in ("$HOME", "a;b", "*", "a\tb", "café"):
        assert _shell_quote(s) == f"'{s}'"
    assert _shell_quote("") == "''"


def test_mcp_several_hosts_and_no_pick_answers_for_the_one_registered_here(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)
    claude = preflight(root, query_io({"claude": 0})[0], None, TWO_HOSTS)
    assert row_of(row(claude, "mcp")) == ("ok", "registered for Claude Code", None)
    # The shared row answers for the registered host that has a shared form.
    assert row(claude, "mcp-shared").status == "shared-gap"

    codex = preflight(root, query_io({"codex": 0})[0], None, TWO_HOSTS)
    assert row_of(row(codex, "mcp")) == ("ok", "registered for Codex", None)
    assert row_of(row(codex, "mcp-shared")) == ("n/a", "none for this host", None)


def test_mcp_both_hosts_registered_is_one_ok_row_naming_both_in_launch_order(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)
    result = preflight(root, query_io({"claude": 0, "codex": 0})[0], None, TWO_HOSTS)
    assert row_of(row(result, "mcp")) == ("ok", "registered for Claude Code, Codex", None)
    assert [c.id for c in result.checks] == ["cli", "mcp", "mcp-shared", "hook"]


def test_mcp_mcp_json_at_the_repository_root_carrying_leji_registers_claude_code_whatever_its_query_answers(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)
    (Path(root) / ".mcp.json").write_text(LEJI_MCP_JSON)
    inferred = preflight(root, query_io({})[0], None, TWO_HOSTS)
    assert row_of(row(inferred, "mcp")) == ("ok", "registered for Claude Code", None)
    assert row_of(row(inferred, "mcp-shared")) == (
        "ok",
        "found at the repository root: .mcp.json",
        None,
    )
    # The same definition holds when the host was selected.
    pinned = preflight(root, query_io({})[0], CLAUDE_HOST, [DETECTED_CLAUDE])
    assert row_of(row(pinned, "mcp")) == ("ok", "registered for Claude Code", None)


@pytest.mark.parametrize(
    "body",
    [
        '{"mcpServers":{}}\n',
        '{"mcpServers":{"other":{}}}\n',
        '{"leji":{}}\n',
        '{"mcpServers":["leji"]}\n',
        "{ not json\n",
    ],
)
def test_mcp_mcp_json_without_the_leji_key_or_not_json_registers_nothing_and_adds_no_finding(
    tmp_path: Path, body: str
) -> None:
    root = git_layer(tmp_path)
    (Path(root) / ".mcp.json").write_text(body)
    inferred = preflight(root, query_io({})[0], None, TWO_HOSTS)
    assert row(inferred, "mcp").status == "unresolved"
    assert [c.id for c in inferred.checks] == ["cli", "mcp", "mcp-shared", "hook"]
    pinned = preflight(root, query_io({})[0], CLAUDE_HOST, [DETECTED_CLAUDE])
    assert row_of(row(pinned, "mcp")) == (
        "missing",
        "not registered for Claude Code",
        ["claude mcp add leji --scope user -- npx -y @leji-org/mcp"],
    )
    # The Team MCP row asks only whether the file is present at the root, so it is unchanged.
    assert row(pinned, "mcp-shared").status == "ok"


_SHARED_CAP = 1024 * 1024
_HEAD = b'{"mcpServers":{"leji":{}},"note":"'
_TAIL = b'"}\n'


def _padded(size: int) -> bytes:
    return _HEAD + b"x" * (size - len(_HEAD) - len(_TAIL)) + _TAIL


@pytest.mark.parametrize(
    ("body", "status"),
    [
        pytest.param(
            _HEAD + b"\xff" + _TAIL, "unresolved", id="an invalid byte in an unrelated string"
        ),
        pytest.param(b"\xef\xbb\xbf" + _padded(64), "unresolved", id="a leading byte-order mark"),
        pytest.param(_padded(_SHARED_CAP + 1), "unresolved", id="one byte past 1 MiB"),
        pytest.param(_padded(_SHARED_CAP), "ok", id="exactly 1 MiB"),
    ],
)
def test_mcp_mcp_json_carrying_leji_registers_only_within_the_size_cap_and_as_strict_utf8(
    tmp_path: Path, body: bytes, status: str
) -> None:
    root = git_layer(tmp_path)
    (Path(root) / ".mcp.json").write_bytes(body)
    inferred = preflight(root, query_io({})[0], None, TWO_HOSTS)
    assert row(inferred, "mcp").status == status
    assert [c.id for c in inferred.checks] == ["cli", "mcp", "mcp-shared", "hook"]


def test_mcp_mcp_json_symlinked_outside_the_repository_is_never_read(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    outside = tmp_path / "outside" / "mcp.json"
    outside.parent.mkdir()
    outside.write_text(LEJI_MCP_JSON)
    (Path(root) / ".mcp.json").symlink_to(outside)
    inferred = preflight(root, query_io({})[0], None, TWO_HOSTS)
    assert row(inferred, "mcp").status == "unresolved"
    pinned = preflight(root, query_io({})[0], CLAUDE_HOST, [DETECTED_CLAUDE])
    assert row(pinned, "mcp").status == "missing"


def test_mcp_agent_still_pins_the_host_the_rows_answer_for_and_an_unknown_one_is_a_usage_error(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)
    (Path(root) / ".mcp.json").write_text(LEJI_MCP_JSON)
    pinned = resolve_start_host(TWO_HOSTS, agent="codex", interactive=False)
    assert pinned == CODEX_HOST
    # Claude Code is registered twice over here, and the rows still answer for Codex alone.
    io, queried = query_io({"claude": 0})
    result = preflight(root, io, pinned, TWO_HOSTS)
    assert row_of(row(result, "mcp")) == (
        "missing",
        "not registered for Codex",
        ["codex mcp add leji -- npx -y @leji-org/mcp"],
    )
    assert queried == ["codex"], "no other host is asked"
    assert row(result, "mcp-shared").status == "n/a"
    with pytest.raises(RuntimeError, match="--agent must be a launchable host"):
        resolve_start_host(TWO_HOSTS, agent="nosuchhost", interactive=False)


# --- a host whose registration query does not answer --------------------------

# What the real run returns when the query's deadline ended it.
NO_ANSWER = LaunchResult(started=True, error="timed out", timed_out=True)
NOT_REGISTERED = LaunchResult(started=True, error="exit 1")
REGISTERED = LaunchResult(started=True)
CLAUDE_SILENT = "claude mcp get leji did not answer within 10 s"
CODEX_SILENT = "codex mcp get leji did not answer within 10 s"
BOTH_SILENT = "claude mcp get leji, codex mcp get leji did not answer within 10 s"


def answering_io(
    claude: LaunchResult, codex: LaunchResult, reply: str = "n"
) -> tuple[HandoffIO, list[tuple[str, str | None, RunOptions]], list[str]]:
    """An IO that answers each host's query as given, and any other run as a version
    probe; every query is recorded with its options."""
    queries: list[tuple[str, str | None, RunOptions]] = []
    questions: list[str] = []

    def read_line(question: str, _fallback: str) -> str:
        questions.append(question)
        return reply

    def launch(*_args: object, **_kwargs: object) -> LaunchResult:
        raise AssertionError("nothing here launches")

    def run(bin_name: str, args: list[str], cwd: str | None, opts: RunOptions) -> LaunchResult:
        if args != ["mcp", "get", "leji"]:
            return LaunchResult(started=True, stdout="1.4.0\n")
        queries.append((bin_name, cwd, opts))
        return claude if bin_name == "claude" else codex

    return HandoffIO(read_line=read_line, launch=launch, run=run), queries, questions


def test_a_registration_query_is_bounded_captures_nothing_and_inherits_the_environment(
    tmp_path: Path,
) -> None:
    """From the report and from the offer alike."""
    bounded = RunOptions(quiet=True, capture=False, timeout_ms=10000, max_bytes=0, env=None)
    root = git_layer(tmp_path)
    io, queries, _q = answering_io(NOT_REGISTERED, NOT_REGISTERED)
    preflight(root, io, None, TWO_HOSTS)
    preflight(root, io, CODEX_HOST, TWO_HOSTS)
    assert queries == [(name, root, bounded) for name in ("claude", "codex", "codex")]
    io, queries, questions = answering_io(NOT_REGISTERED, NOT_REGISTERED)
    offer_mcp_install(
        McpOfferOptions(root="/repo", detected=[DETECTED_CLAUDE], interactive=True, io=io)
    )
    assert queries == [("claude", "/repo", bounded)]
    assert len(questions) == 1, "a query that answered no is followed by the offer"


@pytest.mark.parametrize(
    ("selected", "claude", "codex", "file", "status", "detail"),
    [
        pytest.param(
            CLAUDE_HOST, NO_ANSWER, NO_ANSWER, False, "unresolved", CLAUDE_SILENT, id="claude alone"
        ),
        pytest.param(
            CLAUDE_HOST,
            NO_ANSWER,
            NO_ANSWER,
            True,
            "ok",
            f"registered for Claude Code; {CLAUDE_SILENT}",
            id="claude alone, the shared file naming the server",
        ),
        pytest.param(
            CODEX_HOST,
            NO_ANSWER,
            NO_ANSWER,
            True,
            "unresolved",
            CODEX_SILENT,
            id="codex pinned: the shared file is not its registration",
        ),
        pytest.param(
            None, NO_ANSWER, NO_ANSWER, False, "unresolved", BOTH_SILENT, id="neither answered"
        ),
        pytest.param(
            None,
            NO_ANSWER,
            NOT_REGISTERED,
            False,
            "unresolved",
            CLAUDE_SILENT,
            id="claude silent, codex not registered",
        ),
        pytest.param(
            None,
            NOT_REGISTERED,
            NO_ANSWER,
            False,
            "unresolved",
            CODEX_SILENT,
            id="claude not registered, codex silent",
        ),
        pytest.param(
            None,
            NO_ANSWER,
            REGISTERED,
            False,
            "ok",
            f"registered for Codex; {CLAUDE_SILENT}",
            id="claude silent, codex registered",
        ),
        pytest.param(
            None,
            REGISTERED,
            NO_ANSWER,
            False,
            "ok",
            f"registered for Claude Code; {CODEX_SILENT}",
            id="claude registered, codex silent",
        ),
        pytest.param(
            None,
            NO_ANSWER,
            NO_ANSWER,
            True,
            "ok",
            f"registered for Claude Code; {BOTH_SILENT}",
            id="neither answered, the shared file naming the server",
        ),
    ],
)
def test_mcp_a_query_that_did_not_answer_is_unresolved_with_no_fix_unless_something_registers(
    tmp_path: Path,
    selected: StartHost | None,
    claude: LaunchResult,
    codex: LaunchResult,
    file: bool,
    status: str,
    detail: str,
) -> None:
    root = git_layer(tmp_path)
    if file:
        (Path(root) / ".mcp.json").write_text(LEJI_MCP_JSON)
    io, _queries, _q = answering_io(claude, codex)
    result = preflight(root, io, selected, TWO_HOSTS)
    mcp = row(result, "mcp")
    assert row_of(mcp) == (status, detail, None)
    if status == "unresolved":
        assert result.ready is False
        # The row counts for the reader, so a run holding it never reads as complete.
        assert render_preflight([mcp], launch=False).endswith("\n  1 fix for you.")


def test_mcp_shared_a_query_that_did_not_answer_leaves_the_team_mcp_row_as_it_is(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)

    def shared(claude: LaunchResult) -> Check:
        io, _queries, _q = answering_io(claude, NOT_REGISTERED)
        return row(preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE]), "mcp-shared")

    assert shared(NO_ANSWER) == shared(NOT_REGISTERED)
    assert shared(NO_ANSWER).status == "shared-gap"


def test_the_offers_a_query_that_did_not_answer_skips_the_registration(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    io, _queries, questions = answering_io(NO_ANSWER, NO_ANSWER, "y")
    outcome = offer_mcp_install(
        McpOfferOptions(root="/repo", detected=[DETECTED_CLAUDE], interactive=True, io=io)
    )
    assert capsys.readouterr().out == f"{CLAUDE_SILENT}\n"
    assert outcome == McpOfferOutcome()
    assert questions == []
    # The repair `start` offers is for a missing registration, which this is not.
    root = git_layer(tmp_path)
    ensure_local_hook(root, ["leji"])
    io, _queries, questions = answering_io(NO_ANSWER, NO_ANSWER, "y")
    result = preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE])
    offer_preflight_fixes(root, CLAUDE_HOST, result, ["leji"], True, io)
    assert questions == []


def test_mcp_unregisterable_host_gets_the_standard_config_and_its_path(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    io, _r, _q = probe_io()
    mcp = row(preflight(root, io, None, [DETECTED_CURSOR]), "mcp")
    assert mcp.status == "missing"
    assert mcp.fix is not None and mcp.fix[0] == ".cursor/mcp.json (project scope)"
    assert '"@leji-org/mcp"' in "\n".join(mcp.fix)


def test_mcp_printed_block_takes_the_shape_the_host_config_file_uses(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    # VS Code, which is how GitHub Copilot reads MCP servers, spells the map
    # `servers`; pasting the common `mcpServers` block into .vscode/mcp.json leaves
    # the editor with a file it ignores.
    io, _r, _q = probe_io()
    copilot = row(preflight(root, io, None, [DETECTED_COPILOT]), "mcp")
    assert copilot.status == "missing"
    assert copilot.fix == [
        ".vscode/mcp.json (project scope)",
        "{",
        '  "servers": {',
        '    "leji": { "command": "npx", "args": ["-y", "@leji-org/mcp"] }',
        "  }",
        "}",
    ]
    # Every other host Leji cannot register for takes the common shape.
    cio, _r2, _q2 = probe_io()
    cursor = row(preflight(root, cio, None, [DETECTED_CURSOR]), "mcp")
    assert cursor.fix is not None and '  "mcpServers": {' in cursor.fix


def test_mcp_no_detected_host_is_skipped_and_never_counts_against_ready(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text(
        '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
    )
    install_node_bin(root)
    ensure_local_hook(root, ["leji"])
    io, _r, _q = probe_io()
    result = preflight(root, io)
    assert row(result, "mcp").status == "skipped"
    assert result.ready is True


def test_mcp_shared_presence_and_absence(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    absent_io, _r, _q = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True)]
    )
    absent = preflight(root, absent_io, CLAUDE_HOST, [DETECTED_CLAUDE])
    gap = row(absent, "mcp-shared")
    assert gap.status == "shared-gap"
    assert gap.detail == "not found at the repository root: .mcp.json"
    assert gap.fix == ["claude mcp add leji --scope project -- npx -y @leji-org/mcp"]
    assert absent.ready is False, "ready is decided by cli, mcp and hook"

    (Path(root) / ".mcp.json").write_text('{"mcpServers":{}}\n')
    present_io, _r2, _q2 = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True)]
    )
    present = preflight(root, present_io, CLAUDE_HOST, [DETECTED_CLAUDE])
    assert row(present, "mcp-shared").status == "ok"
    assert row(present, "mcp-shared").detail == "found at the repository root: .mcp.json"


def test_mcp_shared_never_decides_ready_on_its_own(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text(
        '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
    )
    install_node_bin(root)
    ensure_local_hook(root, ["npx", "--no-install", "@leji-org/leji"])
    io, _r, _q = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True)]
    )
    result = preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE])
    assert row(result, "mcp-shared").status == "shared-gap"
    assert result.ready is True, "cli, mcp and hook are all ok"


# --- the report ---------------------------------------------------------------


def test_the_checks_are_always_the_same_four_ids_in_order(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    io, _r, _q = probe_io()
    result = preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE])
    assert [c.id for c in result.checks] == ["cli", "mcp", "mcp-shared", "hook"]


def test_the_document_projection_publishes_exactly_the_four_keys(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    io, _r, _q = probe_io()
    for c in preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE]).checks:
        doc = check_document(c)
        assert list(doc.keys()) == ["id", "status", "detail", "fix"]
        assert doc == {"id": c.id, "status": c.status, "detail": c.detail, "fix": c.fix}
        assert "fix_kind" not in json.dumps(doc)


# --- the Setup block ------------------------------------------------------------
# The three scenarios the layout was cut against, as exact bytes: the other two SDKs
# print these same strings, so the render is pinned here rather than described.

MCP_USER_FIX = "claude mcp add leji --scope user -- npx -y @leji-org/mcp"
MCP_PROJECT_FIX = "claude mcp add leji --scope project -- npx -y @leji-org/mcp"

# Nothing is this clone's to fix: the CLI, the shared server and the hook are all the
# repository's own state.
ALL_TEAM = [
    Check("cli", "shared-gap", "not declared in this repository", ["npm i -D @leji-org/leji"]),
    Check("mcp", "ok", "registered for Claude Code", None),
    Check(
        "mcp-shared", "shared-gap", "not found at the repository root: .mcp.json", [MCP_PROJECT_FIX]
    ),
    Check("hook", "shared-gap", "no leji block in .husky/pre-commit", ["leji ci --hooks"]),
]

# The CLI and the hook are the maintainer's; both MCP registrations are already there.
TEAM_CLI_AND_HOOK = [
    Check(
        "cli",
        "shared-gap",
        "not declared here (PATH has your own 1.4.0)",
        ["npm i -D @leji-org/leji"],
    ),
    Check("mcp", "ok", "registered for Claude Code", None),
    Check("mcp-shared", "ok", "found at the repository root: .mcp.json", None),
    Check("hook", "shared-gap", "no leji block in .husky/pre-commit", ["leji ci --hooks"]),
]

# One fix each: this user's own registration, and the one a maintainer commits.
PERSONAL_AND_TEAM_MCP = [
    Check("cli", "ok", "1.4.0 (node_modules/.bin/leji)", None),
    Check("mcp", "missing", "not registered for Claude Code", [MCP_USER_FIX]),
    Check(
        "mcp-shared", "shared-gap", "not found at the repository root: .mcp.json", [MCP_PROJECT_FIX]
    ),
    Check("hook", "ok", "runs leji checks before each commit: .git/hooks/pre-commit", None),
]

SCENARIOS = [
    (
        "every gap belongs to a maintainer",
        ALL_TEAM,
        "\n".join(
            [
                "Setup for this clone",
                "",
                "  team  Leji CLI    not declared in this repository",
                "        $ npm i -D @leji-org/leji",
                "  ok    MCP server  registered for Claude Code",
                "  team  Team MCP    not found at the repository root: .mcp.json",
                f"        $ {MCP_PROJECT_FIX}",
                "  team  Git hook    no leji block in .husky/pre-commit",
                "        $ leji ci --hooks",
                "",
                "  3 fixes for a maintainer. The agent starts either way.",
            ]
        ),
    ),
    (
        "the CLI and the hook are a maintainer's, both MCP rows ok",
        TEAM_CLI_AND_HOOK,
        (
            "Setup for this clone\n"
            "\n"
            "  team  Leji CLI    not declared here (PATH has your own 1.4.0)\n"
            "        $ npm i -D @leji-org/leji\n"
            "  ok    MCP server  registered for Claude Code\n"
            "  ok    Team MCP    found at the repository root: .mcp.json\n"
            "  team  Git hook    no leji block in .husky/pre-commit\n"
            "        $ leji ci --hooks\n"
            "\n"
            "  2 fixes for a maintainer. The agent starts either way."
        ),
    ),
    (
        "one fix for this user and one for a maintainer",
        PERSONAL_AND_TEAM_MCP,
        "\n".join(
            [
                "Setup for this clone",
                "",
                "  ok    Leji CLI    1.4.0 (node_modules/.bin/leji)",
                "  you   MCP server  not registered for Claude Code",
                f"        $ {MCP_USER_FIX}",
                "  team  Team MCP    not found at the repository root: .mcp.json",
                f"        $ {MCP_PROJECT_FIX}",
                "  ok    Git hook    runs leji checks before each commit: .git/hooks/pre-commit",
                "",
                "  1 fix for you, 1 for a maintainer. The agent starts either way.",
            ]
        ),
    ),
]


@pytest.mark.parametrize("name,checks,expected", SCENARIOS)
def test_render_preflight_scenarios(name: str, checks: list[Check], expected: str) -> None:
    block = render_preflight(checks)
    assert block == expected, name
    assert "\u2013" not in block and "\u2014" not in block, "no en or em dash reaches the terminal"


# Only this clone's own gaps: the user's registration and the per-clone hook.
PERSONAL_ONLY = [
    Check("cli", "ok", "1.4.0 (node_modules/.bin/leji)", None),
    Check("mcp", "missing", "not registered for Claude Code", [MCP_USER_FIX]),
    Check("mcp-shared", "ok", "found at the repository root: .mcp.json", None),
    Check("hook", "missing", "none yet (per clone)", ["leji ci --hooks"]),
]

# Nothing owed by anyone.
COMPLETE = [
    Check("cli", "ok", "1.4.0 (node_modules/.bin/leji)", None),
    Check("mcp", "ok", "registered for Claude Code", None),
    Check("mcp-shared", "ok", "found at the repository root: .mcp.json", None),
    Check("hook", "ok", "runs leji checks before each commit: .git/hooks/pre-commit", None),
]

# `leji doctor`'s closing line in each of the four summary branches: the counts alone,
# because doctor launches nothing.
DOCTOR_CLOSING = [
    ("personal only", PERSONAL_ONLY, "  2 fixes for you."),
    ("maintainer only", ALL_TEAM, "  3 fixes for a maintainer."),
    ("mixed", PERSONAL_AND_TEAM_MCP, "  1 fix for you, 1 for a maintainer."),
    ("complete", COMPLETE, "  Setup complete."),
]


@pytest.mark.parametrize("name,checks,closing", DOCTOR_CLOSING)
def test_render_preflight_with_launch_off(name: str, checks: list[Check], closing: str) -> None:
    doctor = render_preflight(checks, launch=False).split("\n")
    start = render_preflight(checks).split("\n")
    assert doctor[-1] == closing
    # Every other line is start's, and start's closing line is this one plus the agent
    # sentence (none when nothing is owed).
    assert doctor[:-1] == start[:-1]
    assert start[-1] == (
        closing if name == "complete" else f"{closing} The agent starts either way."
    )
    # The default is start's block.
    assert render_preflight(checks, launch=True).split("\n") == start


def test_no_row_of_any_scenario_wraps_at_80_columns() -> None:
    for name, checks, _expected in SCENARIOS:
        for line in render_preflight(checks).split("\n"):
            # Commands and snippets are exact and exempt: they are what a person pastes.
            if line.startswith(" " * 8):
                continue
            assert len(line) <= 80, f"{name}: {len(line)} columns: {line}"


def test_render_preflight_snippet_is_pasted_and_a_command_carries_the_prompt() -> None:
    snippet = render_preflight(
        [
            Check(
                "hook",
                "missing",
                "add it yourself; hooks run from /etc/hooks",
                ["#!/bin/sh", "leji ci"],
                "snippet",
            )
        ]
    )
    assert "\n        #!/bin/sh\n        leji ci\n" in snippet, snippet
    # A check built without a fix kind, the shape an older caller passes, is a command.
    legacy = render_preflight(
        [Check("hook", "missing", "none yet (per clone)", ["leji ci --hooks"])]
    )
    assert "\n        $ leji ci --hooks\n" in legacy, legacy


def test_render_preflight_nothing_owed_is_one_closing_line() -> None:
    block = render_preflight(
        [
            Check("cli", "ok", "1.4.0 (node_modules/.bin/leji)", None),
            Check("mcp", "skipped", "no coding agent detected", None),
        ]
    )
    assert block.split("\n")[-1] == "  Setup complete."


# --- the color convention -------------------------------------------------------


def test_color_off_is_the_default_and_leaves_not_one_escape_byte() -> None:
    for _name, checks, _expected in SCENARIOS:
        assert "\x1b" not in render_preflight(checks)
        assert "\x1b" not in render_preflight(checks, False)


def test_color_on_wraps_the_status_word_only_and_the_columns_do_not_move() -> None:
    block = render_preflight(
        [
            Check("cli", "ok", "1.4.0 (node_modules/.bin/leji)", None),
            Check("mcp", "missing", "not registered for Claude Code", None),
            Check("mcp-shared", "shared-gap", "not found at the repository root: .mcp.json", None),
            Check("hook", "n/a", "not a git repository", None),
        ],
        True,
    )
    assert block == (
        "Setup for this clone\n"
        "\n"
        "  \x1b[32mok\x1b[0m    Leji CLI    1.4.0 (node_modules/.bin/leji)\n"
        "  \x1b[33myou\x1b[0m   MCP server  not registered for Claude Code\n"
        "  \x1b[36mteam\x1b[0m  Team MCP    not found at the repository root: .mcp.json\n"
        "  \x1b[2mn/a\x1b[0m   Git hook    not a git repository\n"
        "\n"
        "  1 fix for you, 1 for a maintainer. The agent starts either way."
    )


@pytest.mark.parametrize(
    "is_tty,env,expected",
    [
        (True, {}, True),
        (False, {}, False),
        (True, {"NO_COLOR": "1"}, False),
        (True, {"NO_COLOR": ""}, False),
        (False, {"NO_COLOR": ""}, False),
        (True, {"TERM": "dumb"}, False),
        (True, {"TERM": "xterm-256color"}, True),
        (False, {"TERM": "xterm-256color"}, False),
    ],
)
def test_color_decision(is_tty: bool, env: dict[str, str], expected: bool) -> None:
    assert color_decision(is_tty, env) is expected


# --- the consented repairs ----------------------------------------------------


def test_offer_writes_nothing_non_interactively(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    io, runs, questions = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True, error="exit 1")]
    )
    result = preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE])
    before = len(runs)
    offer_preflight_fixes(root, CLAUDE_HOST, result, ["leji"], False, io)
    assert questions == []
    assert len(runs) == before
    assert not (Path(root) / ".git" / "hooks" / "pre-commit").exists()


def test_offer_registers_then_installs_in_that_order(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    io, runs, questions = probe_io(
        [
            LaunchResult(started=True, stdout="1.4.0\n"),
            LaunchResult(started=True, error="exit 1"),
            LaunchResult(started=True),
        ],
        ["y"],
    )
    result = preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE])
    offer_preflight_fixes(root, CLAUDE_HOST, result, ["leji"], True, io)
    assert len(questions) == 2, questions
    assert "Register the Leji MCP server for Claude Code" in questions[0]
    assert "Install the pre-commit hook" in questions[1]
    assert runs[-1][1] == [
        "mcp",
        "add",
        "leji",
        "--scope",
        "user",
        "--",
        "npx",
        "-y",
        "@leji-org/mcp",
    ]
    assert (Path(root) / ".git" / "hooks" / "pre-commit").exists()


def test_offer_never_offers_a_shared_gap(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    git_config(root, "core.hooksPath", ".husky/_")
    io, _runs, questions = probe_io(answers=["y"])
    result = preflight(root, io)
    assert row(result, "hook").status == "shared-gap"
    offer_preflight_fixes(root, None, result, ["leji"], True, io)
    assert questions == [], "a committed hook is a maintainer decision"
    assert not (Path(root) / ".husky" / "pre-commit").exists()


def test_offer_declines_cleanly(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    io, _runs, questions = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True, error="exit 1")],
        ["n"],
    )
    result = preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE])
    offer_preflight_fixes(root, CLAUDE_HOST, result, ["leji"], True, io)
    assert len(questions) == 2
    assert not (Path(root) / ".git" / "hooks" / "pre-commit").exists()


def test_second_run_of_an_all_ok_clone_offers_nothing(tmp_path: Path) -> None:
    root = git_layer(tmp_path)
    (Path(root) / "package.json").write_text(
        '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
    )
    (Path(root) / ".mcp.json").write_text('{"mcpServers":{}}\n')
    install_node_bin(root)
    ensure_local_hook(root, ["npx", "--no-install", "@leji-org/leji"])
    io, _runs, questions = probe_io(
        [LaunchResult(started=True, stdout="1.4.0\n"), LaunchResult(started=True)], ["y"]
    )
    result = preflight(root, io, CLAUDE_HOST, [DETECTED_CLAUDE])
    assert [c.status for c in result.checks] == ["ok", "ok", "ok", "ok"]
    assert result.ready is True
    offer_preflight_fixes(root, CLAUDE_HOST, result, ["leji"], True, io)
    assert questions == []


def _accept_hook_offer(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], with_printer: bool
) -> tuple[str, list[str], str]:
    """The clone's hook written under a hooks path holding control characters, the offer
    accepted: what the run prints, and each line it hands to the IO's line printer when
    `with_printer` gives it one."""
    hooks = ".git/git\x1b[31mhooks\x7f\x9b"
    root = git_layer(tmp_path, "printer" if with_printer else "plain")
    git_config(root, "core.hooksPath", hooks)
    io, _runs, _questions = probe_io(answers=["y"])
    printed: list[str] = []
    if with_printer:
        io.print_line = printed.append
    result = preflight(root, io)
    capsys.readouterr()
    offer_preflight_fixes(root, None, result, ["leji"], True, io)
    assert (Path(root) / hooks / "pre-commit").is_file(), "the clone hook was written"
    return capsys.readouterr().out, printed, hooks


def test_the_hook_line_a_hooks_path_holding_control_characters_prints_them_as_escapes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The library hands the line to the caller's printer, which escapes it, and prints
    # nothing of it itself.
    out, printed, hooks = _accept_hook_offer(tmp_path, capsys, True)
    line = f"Wrote {hooks}/pre-commit; it runs before every commit in this clone."
    assert printed == [line]
    assert out == ""
    # Without a printer the line is printed as it is.
    assert _accept_hook_offer(tmp_path, capsys, False)[0] == line + "\n"


def test_the_librarys_setup_block_is_unchanged_render_preflight_returns_a_detail_as_it_is(
    tmp_path: Path,
) -> None:
    root = git_layer(tmp_path)
    git_config(root, "core.hooksPath", "git\x1b[31mhooks\x7f\x9b")
    text = render_preflight(preflight(root, probe_io()[0]).checks)
    assert "no leji block in git\x1b[31mhooks\x7f\x9b/pre-commit" in text, text


# --- the capture bounds, against a real child ---------------------------------


# The deadline a run that must NOT reach it is given: generous enough that a loaded
# runner cannot trip it, so finishing early can only mean the cap cut the child off.
OVERFLOW_TIMEOUT_MS = 30000

# The bound a terminated run has to finish inside: far below the deadline above, and far
# above anything scheduling delay on a busy machine can add. What it proves is which
# mechanism ended the run, not how fast the machine is.
PROMPT_WITHIN_S = 15

# How long a stub holds stdout open after it has said its piece: longer than every
# deadline in this file, so a run that ended early ended because leji ended it and not
# because the child happened to exit.
STUB_HOLD = "sleep 60"


def test_capture_kills_a_child_that_streams_past_the_cap(tmp_path: Path) -> None:
    """The cap is a bound on THIS process's memory, so it has to hold whatever the child
    does: a program that never stops printing is cut off and killed, well inside the
    timeout, rather than being read to completion and measured afterwards."""
    stub = tmp_path / "flood"
    # 1 MiB in 1 KiB lines, far past the 4 KiB cap, then a slow tail so a run that did
    # not kill the child would still be waiting.
    stub.write_text(
        "#!/bin/sh\ni=0\nwhile [ $i -lt 1024 ]; do printf '%1024s' ''; i=$((i+1)); done\n"
        f"exec {STUB_HOLD}\n"
    )
    stub.chmod(0o755)
    started = time.monotonic()
    res = _capture_run(
        str(stub),
        [],
        str(tmp_path),
        RunOptions(capture=True, timeout_ms=OVERFLOW_TIMEOUT_MS, max_bytes=4096),
    )
    elapsed = time.monotonic() - started
    assert res.started is True
    assert res.error == "probe output exceeded the cap"
    assert len(res.stdout.encode("utf-8")) <= 4096, "no more than the cap is ever held"
    assert elapsed < PROMPT_WITHIN_S, (
        f"the cap did not cut the child off: {elapsed:.1f}s, "
        f"against a {OVERFLOW_TIMEOUT_MS}ms deadline"
    )


CAPTURE_CANARY = "LEJI_PROBE_CANARY"


def test_capture_replaces_the_environment_rather_than_extending_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The probe's environment is built from empty: what the caller names is present,
    and nothing else of this process's is, however it was set."""
    stub = tmp_path / "echo-canary"
    stub.write_text(f"#!/bin/sh\nprintf '%s' \"${{{CAPTURE_CANARY}:-}}\"\n")
    stub.chmod(0o755)
    monkeypatch.setenv(CAPTURE_CANARY, "leaked")
    opts = RunOptions(capture=True, timeout_ms=10000, max_bytes=4096, env={"PATH": "/usr/bin:/bin"})
    res = _capture_run(str(stub), [], str(tmp_path), opts)
    assert (res.started, res.error) == (True, None)
    assert res.stdout == "", f"the parent's {CAPTURE_CANARY} reached the probe: {res.stdout!r}"
    # The positive control: what the caller names IS present, so the empty result above
    # is replacement rather than a stub that cannot see any environment.
    kept = _capture_run(
        str(stub),
        [],
        str(tmp_path),
        RunOptions(
            capture=True,
            timeout_ms=10000,
            max_bytes=4096,
            env={"PATH": "/usr/bin:/bin", CAPTURE_CANARY: "named"},
        ),
    )
    assert kept.stdout == "named"


def test_capture_cap_boundary(tmp_path: Path) -> None:
    """Exactly the cap is not overflow; one byte past it is."""
    cap = 64
    for size, capped in ((cap - 1, False), (cap, False), (cap + 1, True)):
        stub = tmp_path / f"size-{size}"
        stub.write_text(f"#!/bin/sh\nprintf '%{size}s' ''\n")
        stub.chmod(0o755)
        res = _capture_run(
            str(stub), [], str(tmp_path), RunOptions(capture=True, timeout_ms=10000, max_bytes=cap)
        )
        got = res.error == "probe output exceeded the cap"
        assert got is capped, f"{size} bytes: capped={got}, want {capped} ({res})"
        if not capped:
            assert len(res.stdout.encode("utf-8")) == size


def test_capture_ends_a_sparse_overflow_promptly(tmp_path: Path) -> None:
    """One byte past the cap, then a child that holds stdout open and does nothing.

    This is the case a buffered read cannot see: it would wait for a full chunk that
    never arrives and only give up at the deadline. The reader asks for exactly the
    remaining allowance plus one, so the byte past the cap arrives on its own and ends
    the run at once."""
    cap = 64
    stub = tmp_path / "trickle"
    stub.write_text(f"#!/bin/sh\nprintf '%{cap + 1}s' ''\nexec {STUB_HOLD}\n")
    stub.chmod(0o755)
    started = time.monotonic()
    res = _capture_run(
        str(stub),
        [],
        str(tmp_path),
        RunOptions(capture=True, timeout_ms=OVERFLOW_TIMEOUT_MS, max_bytes=cap),
    )
    elapsed = time.monotonic() - started
    assert (res.started, res.error) == (True, "probe output exceeded the cap")
    assert elapsed < PROMPT_WITHIN_S, (
        f"a sparse overflow waited for the deadline: {elapsed:.1f}s, "
        f"against a {OVERFLOW_TIMEOUT_MS}ms deadline"
    )


def test_capture_returns_bounded_output_for_a_well_behaved_child(tmp_path: Path) -> None:
    stub = tmp_path / "ok"
    stub.write_text("#!/bin/sh\necho 1.4.0\n")
    stub.chmod(0o755)
    res = _capture_run(
        str(stub), [], str(tmp_path), RunOptions(capture=True, timeout_ms=10000, max_bytes=4096)
    )
    assert (res.started, res.error, res.stdout.strip()) == (True, None, "1.4.0")


def test_capture_times_out_a_child_that_never_finishes(tmp_path: Path) -> None:
    stub = tmp_path / "hang"
    stub.write_text(f"#!/bin/sh\nexec {STUB_HOLD}\n")
    stub.chmod(0o755)
    started = time.monotonic()
    res = _capture_run(
        str(stub), [], str(tmp_path), RunOptions(capture=True, timeout_ms=500, max_bytes=4096)
    )
    elapsed = time.monotonic() - started
    assert (res.started, res.error) == (True, "timed out")
    # Here the deadline IS the mechanism under test; the bound only has to separate it
    # from the child's own 60s, with room for a loaded runner.
    assert elapsed < PROMPT_WITHIN_S, f"the timeout did not end the run ({elapsed:.1f}s)"


# --- a probe that leaves a process holding its stdout -------------------------
# The run's result is the direct child's own exit. Once it has exited, the capture
# reads on for a short grace and then lets go of the pipe, whatever still holds the
# other end; a bound while the child runs ends the probe's group with no grace at all.

# The process a probe leaves behind: it writes a newline a second to the stdout it
# inherited. It ignores SIGPIPE, so the first write after leji has let go of the pipe
# fails, creates ``<stub>.released`` beside the stub and ends it, which lets a test see
# the release without a process id. The first write comes a second in, past the grace,
# so a healthy run captures none of it, and after 30 turns it gives up, so a capture
# that never lets go fails an assertion instead of leaving it behind.
HOLDER = (
    "( trap '' PIPE; i=0; while [ $i -lt 30 ] && /bin/sleep 1; do "
    'echo 2>/dev/null || { : > "$0.released"; exit 0; }; i=$((i+1)); done ) &'
)

# A grace far longer than every other time in these tests, so that what ends a run
# inside it can only be the deadline or the cap, never the grace.
LONG_GRACE_S = 20.0


def holder_stub(tmp_path: Path, name: str, body: str, tail: str) -> str:
    """A stub that runs ``body``, starts the holder, and ends with ``tail``."""
    stub = tmp_path / name
    stub.write_text(f"#!/bin/sh\n{body}\n{HOLDER}\n{tail}\n")
    stub.chmod(0o755)
    return str(stub)


def pipe_released(stub: str) -> bool:
    """Whether the holder saw the pipe released within ``PROMPT_WITHIN_S``."""
    until = time.monotonic() + PROMPT_WITHIN_S
    while time.monotonic() < until:
        if Path(f"{stub}.released").exists():
            return True
        time.sleep(0.05)
    return False


def capture_long_grace(stub: str, cwd: str, opts: RunOptions) -> LaunchResult:
    return _capture_run(stub, [], cwd, opts, grace_s=LONG_GRACE_S)


def test_capture_a_probe_that_leaves_a_holder_returns_its_own_exit(tmp_path: Path) -> None:
    stub = holder_stub(tmp_path, "holder", "echo 1.4.0", "exit 0")
    started = time.monotonic()
    res = _capture_run(
        stub,
        [],
        str(tmp_path),
        RunOptions(capture=True, timeout_ms=OVERFLOW_TIMEOUT_MS, max_bytes=4096),
    )
    elapsed = time.monotonic() - started
    assert (res.started, res.error) == (True, None)
    assert res.stdout.split("\n")[0] == "1.4.0"
    assert elapsed < PROMPT_WITHIN_S, f"the run waited on the holder: {elapsed:.1f}s"
    assert pipe_released(stub), "the run never let go of the pipe"


def test_capture_a_failing_probe_that_leaves_a_holder_is_its_exit(tmp_path: Path) -> None:
    stub = holder_stub(tmp_path, "holder", "echo 1.4.0", "exit 3")
    started = time.monotonic()
    res = _capture_run(
        stub,
        [],
        str(tmp_path),
        RunOptions(capture=True, timeout_ms=OVERFLOW_TIMEOUT_MS, max_bytes=4096),
    )
    elapsed = time.monotonic() - started
    assert (res.started, res.error) == (True, "exit 3")
    assert elapsed < PROMPT_WITHIN_S, f"the run waited on the holder: {elapsed:.1f}s"


def test_capture_a_deadline_inside_the_grace_ends_the_reading(tmp_path: Path) -> None:
    """The child exits at once and the holder keeps the pipe; the deadline then falls
    inside the grace. It ends the reading there, and the result is still the exit."""
    stub = holder_stub(tmp_path, "holder", "echo 1.4.0", "exit 0")
    started = time.monotonic()
    res = capture_long_grace(
        stub, str(tmp_path), RunOptions(capture=True, timeout_ms=2000, max_bytes=4096)
    )
    elapsed = time.monotonic() - started
    assert (res.started, res.error) == (True, None), "the deadline made the answer a failure"
    assert res.stdout.split("\n")[0] == "1.4.0"
    assert elapsed < PROMPT_WITHIN_S, f"the grace outlasted the deadline: {elapsed:.1f}s"


def test_capture_bytes_past_the_cap_inside_the_grace_are_the_cap_failure(tmp_path: Path) -> None:
    """The child exits at once; a second later what it left behind writes past the cap."""
    cap = 64
    stub = tmp_path / "late-flood"
    stub.write_text(f"#!/bin/sh\necho 1.4.0\n( /bin/sleep 1; printf '%{cap * 2}s' '' ) &\nexit 0\n")
    stub.chmod(0o755)
    started = time.monotonic()
    res = capture_long_grace(
        str(stub),
        str(tmp_path),
        RunOptions(capture=True, timeout_ms=OVERFLOW_TIMEOUT_MS, max_bytes=cap),
    )
    elapsed = time.monotonic() - started
    assert (res.started, res.error) == (True, "probe output exceeded the cap")
    assert elapsed < PROMPT_WITHIN_S, f"the cap was not checked inside the grace: {elapsed:.1f}s"


def test_capture_a_bound_with_a_holder_on_the_pipe_returns_at_the_bound(tmp_path: Path) -> None:
    """The child itself hangs, so the deadline ends it, and no grace follows a bound. On
    POSIX the bound ends the probe's process group, the holder with it, so the holder
    never sees the pipe released."""
    stub = holder_stub(tmp_path, "holder", ":", "exec /bin/sleep 60")
    started = time.monotonic()
    res = _capture_run(
        stub, [], str(tmp_path), RunOptions(capture=True, timeout_ms=500, max_bytes=4096)
    )
    elapsed = time.monotonic() - started
    assert (res.started, res.error) == (True, "timed out")
    assert elapsed < PROMPT_WITHIN_S, f"the deadline did not hold: {elapsed:.1f}s, against 500ms"
    time.sleep(3)
    assert not Path(f"{stub}.released").exists(), "the holder outlived the group's end"


def test_cli_row_for_a_shim_that_leaves_a_holder_is_its_own_exit(tmp_path: Path) -> None:
    for code, status, detail in (
        (0, "ok", "1.4.0 (node_modules/.bin/leji)"),
        (3, "missing", "node_modules/.bin/leji reported no version here"),
    ):
        root = git_layer(tmp_path, f"repo-{code}")
        Path(root, "package.json").write_text(
            '{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}\n'
        )
        Path(root, "package-lock.json").write_text('{"lockfileVersion":3}\n')
        Path(install_node_bin(root)).write_text(f"#!/bin/sh\necho 1.4.0\n{HOLDER}\nexit {code}\n")
        cli = row(preflight(root, _default_handoff_io()), "cli")
        assert (cli.status, cli.detail) == (status, detail), f"exit {code}"
        if code == 0:
            assert cli.fix is None


def test_capture_the_deadline_is_time_not_polls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The deadline is an instant on a monotonic clock, not a count of polls: under a
    clock that moves an hour after its first reading the run is past its deadline at once.
    The elapsed time is measured on a clock the capture does not read."""
    stub = tmp_path / "hang"
    stub.write_text("#!/bin/sh\nexec /bin/sleep 60\n")
    stub.chmod(0o755)
    readings = [0]

    def jumping() -> float:
        readings[0] += 1
        return time.monotonic() + (0.0 if readings[0] == 1 else 3600.0)

    # Only the capture's own view of the clock moves; ``raising=False`` lets the same test
    # judge a capture that reads no clock at all.
    monkeypatch.setattr(
        init_cmd, "time", SimpleNamespace(monotonic=jumping, sleep=time.sleep), raising=False
    )
    started = time.perf_counter()
    res = _capture_run(
        str(stub), [], str(tmp_path), RunOptions(capture=True, timeout_ms=30000, max_bytes=4096)
    )
    elapsed = time.perf_counter() - started
    assert (res.started, res.error) == (True, "timed out")
    assert elapsed < PROMPT_WITHIN_S, f"the deadline counted polls: {elapsed:.1f}s"


def _recording_popen(
    monkeypatch: pytest.MonkeyPatch, interrupt: bool
) -> list[subprocess.Popen[bytes]]:
    """Wrap ``subprocess.Popen`` for one test: the real call, kept, so the test asks its
    own unreaped child and never a recycled pid; with ``interrupt``, SIGINT is raised the
    moment it returns."""
    made: list[subprocess.Popen[bytes]] = []
    real = subprocess.Popen

    def popen(*args: object, **kwargs: object) -> subprocess.Popen[bytes]:
        proc = real(*args, **kwargs)  # type: ignore[call-overload]
        made.append(proc)
        if interrupt:
            signal.raise_signal(signal.SIGINT)
        return proc

    monkeypatch.setattr(subprocess, "Popen", popen)
    return made


def test_capture_an_interrupt_as_the_probe_starts_leaves_no_probe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub = tmp_path / "hang"
    stub.write_text("#!/bin/sh\nexec /bin/sleep 5\n")
    stub.chmod(0o755)
    made = _recording_popen(monkeypatch, interrupt=True)
    with pytest.raises(KeyboardInterrupt):
        _capture_run(
            str(stub), [], str(tmp_path), RunOptions(capture=True, timeout_ms=30000, max_bytes=4096)
        )
    monkeypatch.undo()
    assert len(made) == 1
    assert made[0].poll() is not None, "the interrupt left the probe running"


def test_capture_an_interrupt_during_the_wait_leaves_no_probe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub = tmp_path / "hang"
    stub.write_text("#!/bin/sh\nexec /bin/sleep 5\n")
    stub.chmod(0o755)
    made = _recording_popen(monkeypatch, interrupt=False)
    timer = threading.Timer(0.2, signal.raise_signal, args=(signal.SIGINT,))
    timer.start()
    try:
        with pytest.raises(KeyboardInterrupt):
            _capture_run(
                str(stub),
                [],
                str(tmp_path),
                RunOptions(capture=True, timeout_ms=30000, max_bytes=4096),
            )
    finally:
        timer.join()
    monkeypatch.undo()
    assert len(made) == 1
    assert made[0].poll() is not None, "the interrupt left the probe running"


def test_capture_nothing_outlives_the_run(tmp_path: Path) -> None:
    """No thread is left behind by a run that returns through the grace, the cap or the
    deadline, and the run's end of the pipe is closed by then."""
    cap = 64
    over = tmp_path / "over"
    over.write_text(f"#!/bin/sh\nprintf '%{cap + 1}s' ''\nexec /bin/sleep 60\n")
    over.chmod(0o755)
    hang = tmp_path / "hang"
    hang.write_text("#!/bin/sh\nexec /bin/sleep 60\n")
    hang.chmod(0o755)
    for name, stub, opts, error in (
        (
            "the grace",
            holder_stub(tmp_path, "holder", "echo 1.4.0", "exit 0"),
            RunOptions(capture=True, timeout_ms=OVERFLOW_TIMEOUT_MS, max_bytes=4096),
            None,
        ),
        (
            "the cap",
            str(over),
            RunOptions(capture=True, timeout_ms=OVERFLOW_TIMEOUT_MS, max_bytes=cap),
            "probe output exceeded the cap",
        ),
        (
            "the deadline",
            str(hang),
            RunOptions(capture=True, timeout_ms=500, max_bytes=4096),
            "timed out",
        ),
    ):
        before = threading.active_count()
        res = _capture_run(stub, [], str(tmp_path), opts)
        assert res.error == error, name
        assert threading.active_count() == before, f"a thread outlived the run through {name}"


def test_capture_a_cleanup_that_raises_still_releases_the_pipe_and_the_interrupt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A kill that fails at the deadline raises out of the run, and every later cleanup
    step still runs: the selector and the pipe are closed and SIGINT is given back."""
    stub = tmp_path / "hang"
    stub.write_text("#!/bin/sh\nexec /bin/sleep 5\n")
    stub.chmod(0o755)
    popen_class = subprocess.Popen
    made = _recording_popen(monkeypatch, interrupt=False)
    selectors_made: list[selectors.BaseSelector] = []
    real_selector = init_cmd.selectors.DefaultSelector

    def recording_selector() -> selectors.BaseSelector:
        sel = real_selector()
        selectors_made.append(sel)
        return sel

    def denied(*_args: object) -> None:
        raise PermissionError("signal delivery denied")

    monkeypatch.setattr(init_cmd.selectors, "DefaultSelector", recording_selector)
    monkeypatch.setattr(init_cmd.os, "killpg", denied)
    monkeypatch.setattr(popen_class, "kill", denied)
    try:
        with pytest.raises(PermissionError):
            _capture_run(
                str(stub),
                [],
                str(tmp_path),
                RunOptions(capture=True, timeout_ms=300, max_bytes=4096),
            )
        handler = signal.getsignal(signal.SIGINT)
    finally:
        monkeypatch.undo()
        # The probe was never ended by the run, so the test ends its own child, and a
        # handler the run failed to give back is not left for the rest of the session.
        for proc in made:
            proc.kill()
            proc.wait()
        signal.signal(signal.SIGINT, signal.default_int_handler)
    assert handler is signal.default_int_handler, "the interrupt was left held"
    assert len(made) == 1 and made[0].stdout is not None and made[0].stdout.closed, (
        "the pipe was left open"
    )
    assert len(selectors_made) == 1 and selectors_made[0].get_map() is None, (
        "the selector was left open"
    )


# --- the quiet run's deadline, against a real child ---------------------------
# A registration query is read for its exit alone, so nothing it prints is held, and
# what ends it at the deadline is told apart from every other failure.


def sh_stub(path: Path, body: str) -> str:
    """An executable ``/bin/sh`` stub, and its path."""
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o755)
    return str(path)


def quiet_run(stub: str, cwd: Path, timeout_ms: int = OVERFLOW_TIMEOUT_MS) -> LaunchResult:
    run = _default_handoff_io().run
    assert run is not None
    return run(stub, [], str(cwd), RunOptions(quiet=True, timeout_ms=timeout_ms))


def still_running(pid_file: Path) -> bool:
    """Whether the process recorded there still runs. A process the run did not start
    itself ends a moment after it is signalled, so this waits for that. One that has ended
    and that nothing has reaped keeps its entry, in state Z, and does not run."""
    pid = pid_file.read_text().strip()
    until = time.monotonic() + 5
    while time.monotonic() < until:
        ps = ["/bin/ps", "-o", "stat=", "-p", pid]
        state = subprocess.run(ps, capture_output=True, text=True, check=False).stdout.strip()
        if not state or state.startswith("Z"):
            return False
        time.sleep(0.05)
    return True


def test_still_running_does_not_count_a_process_that_ended_and_was_not_reaped(
    tmp_path: Path,
) -> None:
    pid_file = tmp_path / "pid"
    child = subprocess.Popen(["/bin/sleep", "60"])
    try:
        pid_file.write_text(f"{child.pid}\n")
        ps = ["/bin/ps", "-o", "stat=", "-p", str(child.pid)]
        assert subprocess.run(ps, capture_output=True, text=True, check=True).stdout.strip()
        os.kill(child.pid, signal.SIGKILL)
        assert not still_running(pid_file)
        os.kill(child.pid, 0)  # its entry is still there
    finally:
        child.kill()
        child.wait()


# Records its pid and a child's, ignores SIGTERM, and becomes a sleep; both sleeps end by
# themselves.
HANG = """/bin/sleep 60 &
echo $! > "$0.child.pid"
echo $$ > "$0.pid"
trap '' TERM
exec /bin/sleep 60"""


def test_quiet_run_returns_the_exit_of_a_child_that_answered(tmp_path: Path) -> None:
    assert quiet_run(sh_stub(tmp_path / "ok", "exit 0"), tmp_path) == LaunchResult(started=True)
    failing = quiet_run(sh_stub(tmp_path / "failing", "exit 3"), tmp_path)
    assert failing == LaunchResult(started=True, error="exit 3")
    absent = quiet_run(str(tmp_path / "absent"), tmp_path)
    assert (absent.started, absent.timed_out) == (False, False)
    # Ended by the same signal the deadline uses, before the deadline.
    killed = quiet_run(sh_stub(tmp_path / "killed", "kill -KILL $$"), tmp_path)
    assert killed == LaunchResult(started=True, error="exit -9")


def test_quiet_run_the_deadline_ends_the_process_group_and_is_its_own_result(
    tmp_path: Path,
) -> None:
    stub = sh_stub(tmp_path / "hung", HANG)
    started = time.monotonic()
    res = quiet_run(stub, tmp_path, 1000)
    elapsed = time.monotonic() - started
    assert res == LaunchResult(started=True, error="timed out", timed_out=True)
    assert elapsed < PROMPT_WITHIN_S, f"the deadline did not hold: {elapsed:.1f}s"
    assert not still_running(Path(f"{stub}.pid")), "the host was left running"
    assert not still_running(Path(f"{stub}.child.pid")), "what the host started was left running"


def test_quiet_run_of_a_native_child_keeps_its_exit_and_ends_at_the_deadline() -> None:
    """Python itself is the child, so this runs on every platform."""
    run = _default_handoff_io().run
    assert run is not None

    def python(program: str, timeout_ms: int) -> LaunchResult:
        opts = RunOptions(quiet=True, timeout_ms=timeout_ms)
        return run(sys.executable, ["-c", program], None, opts)

    ok = python("raise SystemExit(0)", OVERFLOW_TIMEOUT_MS)
    assert ok == LaunchResult(started=True)
    failing = python("raise SystemExit(3)", OVERFLOW_TIMEOUT_MS)
    assert failing == LaunchResult(started=True, error="exit 3")
    started = time.monotonic()
    late = python("import time; time.sleep(45)", 1000)
    elapsed = time.monotonic() - started
    assert late == LaunchResult(started=True, error="timed out", timed_out=True)
    assert elapsed < PROMPT_WITHIN_S, f"the deadline did not hold: {elapsed:.1f}s"


@pytest.mark.parametrize(
    ("signum", "expected"),
    [
        (signal.SIGTERM, LaunchResult(started=True, error="exit -15")),
        # The deadline's own signal.
        (9, LaunchResult(started=True, error="timed out", timed_out=True)),
    ],
)
def test_quiet_run_a_child_that_another_signal_ends_as_the_deadline_passes_did_not_time_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, signum: int, expected: LaunchResult
) -> None:
    """The child runs when the deadline passes and is ended by a known signal before the
    run's own can reach it."""

    def ends_first(proc: subprocess.Popen[bytes]) -> None:
        proc.send_signal(signum)
        proc.wait()

    monkeypatch.setattr(init_cmd, "_end_probe", ends_first)
    assert quiet_run(sh_stub(tmp_path / "slow", "exec /bin/sleep 45"), tmp_path, 200) == expected


def test_quiet_run_an_interrupt_leaves_no_host_running(tmp_path: Path) -> None:
    """The host has a session of its own, so the terminal's interrupt does not reach it:
    the run ends it."""
    stub = sh_stub(tmp_path / "hung", HANG)
    timer = threading.Timer(0.5, signal.raise_signal, args=(signal.SIGINT,))
    timer.start()
    started = time.monotonic()
    try:
        with pytest.raises(KeyboardInterrupt):
            quiet_run(stub, tmp_path)
    finally:
        timer.join()
    assert time.monotonic() - started < PROMPT_WITHIN_S
    assert not still_running(Path(f"{stub}.pid")), "the interrupt left the host running"


def test_quiet_run_holds_nothing_a_child_prints_and_gives_it_the_whole_environment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    flood = "i=0\nwhile [ $i -lt 1024 ]; do printf '%1024s' ''; i=$((i+1)); done\nexit 0"
    assert quiet_run(sh_stub(tmp_path / "flood", flood), tmp_path) == LaunchResult(started=True)
    # A host finds its configuration through HOME.
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    needs_home = sh_stub(tmp_path / "needs-home", '[ -f "$HOME/registered" ]')
    assert quiet_run(needs_home, tmp_path).error == "exit 1"
    (home / "registered").write_text("")
    assert quiet_run(needs_home, tmp_path).error is None


def short_deadline_io() -> HandoffIO:
    """The real IO with the registration query's deadline shortened, so a test does not
    wait for the real one. A question is answered with the first choice."""
    io = _default_handoff_io()
    real = io.run
    assert real is not None

    def run(bin_name: str, args: list[str], cwd: str | None, opts: RunOptions) -> LaunchResult:
        return real(
            bin_name, args, cwd, opts if opts.capture else dataclasses.replace(opts, timeout_ms=500)
        )

    return dataclasses.replace(io, read_line=lambda _question, _fallback: "1", run=run)


def test_a_host_that_never_answers_holds_up_neither_the_report_nor_the_offer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    root = git_layer(tmp_path)
    stubs = Path(_stubs(tmp_path, {"claude": HANG, "codex": HANG}))
    monkeypatch.setenv("PATH", str(stubs))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    started = time.monotonic()
    for detected, detail, asked in (
        ([DETECTED_CLAUDE], CLAUDE_SILENT, ["claude"]),
        (TWO_HOSTS, BOTH_SILENT, ["claude", "codex"]),
    ):
        io = short_deadline_io()
        selected = resolve_start_host(detected, None, False, io)
        result = preflight(root, io, selected, detected)
        assert result.ready is False
        # The row, and right after it the next row: no fix line under it.
        block = render_preflight(result.checks, launch=False)
        assert re.search(rf"\n  you   MCP server  {detail}\n  \S+ +Team MCP", block), block
        for name in asked:
            assert not still_running(stubs / f"{name}.pid"), f"{name} was left running"
        # The offer asks the one host picked.
        offer_mcp_install(McpOfferOptions(root=root, detected=detected, interactive=True, io=io))
        assert capsys.readouterr().out.splitlines()[-1] == CLAUDE_SILENT
        assert not still_running(stubs / "claude.pid"), "claude was left running"
    elapsed = time.monotonic() - started
    assert elapsed < PROMPT_WITHIN_S, f"the hosts held the run: {elapsed:.1f}s"
