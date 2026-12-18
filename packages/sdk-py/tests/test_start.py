"""`leji start` (enter_layer) tests, mirroring packages/sdk/test/onboarding.test.ts."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

from leji.detect import DetectedHost
from leji.init_cmd import (
    HandoffIO,
    LaunchResult,
    StartOptions,
    _quote_argument,
    enter_layer,
)

BOOT_PROMPT = "Read ./docs/boot-profile.md, follow it, and tell me when you're ready."


def host(host_id: str, name: str, on_path: bool = True) -> DetectedHost:
    return DetectedHost(
        id=host_id,
        name=name,
        strength="confirmed" if on_path else "project-present",
        on_path=on_path,
        in_repo=not on_path,
        user_config=False,
        adapter=None,
    )


CLAUDE = host("claude-code", "Claude Code")
CODEX = host("codex", "Codex")
CURSOR = host("cursor", "Cursor")  # directory-style: no inline-prompt CLI


def fake_io(answer: str, result: LaunchResult | None = None):
    """A scripted HandoffIO: every prompt returns `answer`; launches (with cwd) are
    recorded. `result` overrides the launch outcome (default: clean exit)."""
    launches: list[tuple[str, str]] = []
    cwds: list[str | None] = []

    def launch(
        bin_name: str,
        prompt_arg: str,
        cwd: str | None = None,
        host_args: list[str] | None = None,
    ) -> LaunchResult:
        launches.append((bin_name, prompt_arg))
        cwds.append(cwd)
        return result if result is not None else LaunchResult(started=True)

    return HandoffIO(read_line=lambda _q, _fb: answer, launch=launch), launches, cwds


def boot_layer(tmp_path: Path) -> tuple[str, dict]:
    """A minimal real layer dir with a boot profile, for enter_layer's existence check."""
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "boot-profile.md").write_text("# boot\n")
    return str(tmp_path), {"rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md"}


def test_single_host_launches_directly_from_layer_root(tmp_path: Path) -> None:
    root, manifest = boot_layer(tmp_path)
    io, launches, cwds = fake_io("")
    outcome = enter_layer(
        StartOptions(root=root, manifest=manifest, detected=[CLAUDE], interactive=True, io=io)
    )
    assert outcome == "launched"
    assert launches == [("claude", BOOT_PROMPT)]
    assert cwds[0] == os.path.abspath(root), "agent is launched from the layer root"


def test_multiple_hosts_ask_then_launch(tmp_path: Path) -> None:
    root, manifest = boot_layer(tmp_path)
    io, launches, _ = fake_io("2")
    outcome = enter_layer(
        StartOptions(
            root=root, manifest=manifest, detected=[CLAUDE, CODEX], interactive=True, io=io
        )
    )
    assert outcome == "launched"
    assert launches == [("codex", BOOT_PROMPT)]


def test_falls_back_no_agent_or_non_interactive(tmp_path: Path) -> None:
    root, manifest = boot_layer(tmp_path)
    # directory-only host: nothing to launch.
    io, _, _ = fake_io("y")
    assert (
        enter_layer(
            StartOptions(root=root, manifest=manifest, detected=[CURSOR], interactive=True, io=io)
        )
        == "fallback"
    )
    # single host but non-interactive.
    io, _, _ = fake_io("y")
    assert (
        enter_layer(
            StartOptions(root=root, manifest=manifest, detected=[CLAUDE], interactive=False, io=io)
        )
        == "fallback"
    )
    # multiple hosts but non-interactive.
    io, _, _ = fake_io("2")
    assert (
        enter_layer(
            StartOptions(
                root=root, manifest=manifest, detected=[CLAUDE, CODEX], interactive=False, io=io
            )
        )
        == "fallback"
    )


def test_boot_missing_when_profile_absent(tmp_path: Path) -> None:
    manifest = {"rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md"}
    io, _, _ = fake_io("y")
    outcome = enter_layer(
        StartOptions(
            root=str(tmp_path), manifest=manifest, detected=[CLAUDE], interactive=True, io=io
        )
    )
    assert outcome == "boot-missing"


def test_boot_missing_when_path_unsafe(tmp_path: Path) -> None:
    root, _ = boot_layer(tmp_path)
    manifest = {"rootPath": "docs/", "bootProfilePath": "../escape.md"}
    io, _, _ = fake_io("y")
    outcome = enter_layer(
        StartOptions(root=root, manifest=manifest, detected=[CLAUDE], interactive=True, io=io)
    )
    assert outcome == "boot-missing"


def test_agent_forces_launchable_host(tmp_path: Path) -> None:
    root, manifest = boot_layer(tmp_path)
    io, launches, _ = fake_io("y")
    outcome = enter_layer(
        StartOptions(
            root=root, manifest=manifest, detected=[], agent="codex", interactive=True, io=io
        )
    )
    assert outcome == "launched"
    assert launches == [("codex", BOOT_PROMPT)]


def test_agent_rejects_non_launchable_host(tmp_path: Path) -> None:
    root, manifest = boot_layer(tmp_path)
    io, _, _ = fake_io("y")
    with pytest.raises(RuntimeError, match="launchable host"):
        enter_layer(
            StartOptions(
                root=root, manifest=manifest, detected=[], agent="gemini", interactive=True, io=io
            )
        )
    with pytest.raises(RuntimeError):
        enter_layer(
            StartOptions(
                root=root, manifest=manifest, detected=[], agent="nope", interactive=True, io=io
            )
        )


def test_falls_back_when_launch_fails(tmp_path: Path) -> None:
    root, manifest = boot_layer(tmp_path)
    io, launches, _ = fake_io("", LaunchResult(started=True, error="exit 1"))
    outcome = enter_layer(
        StartOptions(root=root, manifest=manifest, detected=[CLAUDE], interactive=True, io=io)
    )
    assert outcome == "fallback"
    assert len(launches) == 1, "a launch was attempted"


def test_the_librarys_launch_line_is_unchanged_without_a_line_printer(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root, manifest = boot_layer(tmp_path)
    launches: list[tuple[str, str, list[str] | None]] = []

    def launch(
        bin_name: str, prompt_arg: str, cwd: str | None = None, host_args: list[str] | None = None
    ) -> LaunchResult:
        launches.append((bin_name, prompt_arg, host_args))
        return LaunchResult(started=True)

    io = HandoffIO(read_line=lambda _q, _fb: "", launch=launch)
    outcome = enter_layer(
        StartOptions(
            root=root,
            manifest=manifest,
            detected=[CLAUDE],
            interactive=True,
            host_args=["--chrome"],
            io=io,
        )
    )
    assert outcome == "launched"
    assert capsys.readouterr().out == f'\nStarting Claude Code: claude --chrome "{BOOT_PROMPT}"\n\n'
    assert launches == [("claude", BOOT_PROMPT, ["--chrome"])]


# --- the printed commands' quoting ---


def prompt_for(name: str) -> str:
    return f"Read ./{name}, follow it, and tell me when you're ready."


def in_double_quotes(name: str) -> str:
    """The prompt for `name` in plain double quotes."""
    return '"' + prompt_for(name) + '"'


# A name holding a command substitution, a backtick pair, a double quote and a single quote.
SHELL_NAME = "docs/a$(touch marker)b`touch marker`c\"d'e.md"
# A trailing backslash, and a single quote, a double quote, a `;` and a command substitution.
PASTE_ARGS = ["--model", "opus", "x\\", "a'b\"c; $(touch marker)"]

# Each word, its printed form where the platform is not Windows, and its printed form on
# Windows.
QUOTING: list[tuple[str, str, str]] = [
    (
        prompt_for("docs/boot-profile.md"),
        in_double_quotes("docs/boot-profile.md"),
        in_double_quotes("docs/boot-profile.md"),
    ),
    (
        prompt_for("docs/a%b&c'd.md"),
        in_double_quotes("docs/a%b&c'd.md"),
        in_double_quotes("docs/a%b&c'd.md"),
    ),
    (
        prompt_for("docs/a!b.md"),
        "'Read ./docs/a!b.md, follow it, and tell me when you'\\''re ready.'",
        in_double_quotes("docs/a!b.md"),
    ),
    (
        prompt_for("docs/a\u201cb.md"),
        in_double_quotes("docs/a\u201cb.md"),
        '"Read ./docs/a`\u201cb.md, follow it, and tell me when you\'re ready."',
    ),
    (
        prompt_for("docs/a$b.md"),
        "'Read ./docs/a$b.md, follow it, and tell me when you'\\''re ready.'",
        '"Read ./docs/a`$b.md, follow it, and tell me when you\'re ready."',
    ),
    (
        prompt_for(SHELL_NAME),
        (
            "'Read ./docs/a$(touch marker)b`touch marker`c\"d'\\''e.md, follow it, and tell me "
            "when you'\\''re ready.'"
        ),
        (
            '"Read ./docs/a`$(touch marker)b``touch marker``c""d\'e.md, follow it, and tell me '
            "when you're ready.\""
        ),
    ),
    ("--chrome", "--chrome", "--chrome"),
    ("opus", "opus", "opus"),
    ("--model", "--model", "--model"),
    ("--model=gpt-5.1", "--model=gpt-5.1", '"--model=gpt-5.1"'),
    ("=x", '"=x"', '"=x"'),
    ("", '""', '""'),
    ("a b", '"a b"', '"a b"'),
    ("a,b", '"a,b"', '"a,b"'),
    ("@x", '"@x"', '"@x"'),
    ("a\\b", '"a\\b"', '"a\\b"'),
    ("x\\", "'x'\\\\''", '"x\\"'),
    ("a\\'b", "'a'\\\\''\\''b'", '"a\\\'b"'),
    ("!x", "'!x'", '"!x"'),
    ("a'b\"c; $(touch marker)", "'a'\\''b\"c; $(touch marker)'", '"a\'b""c; `$(touch marker)"'),
    ("x\\u007fy", '"x\\u007fy"', '"x\\u007fy"'),
]


@pytest.mark.parametrize("word,posix,windows", QUOTING)
def test_the_quoting_each_platforms_form_passes_each_word_as_one_argument(
    word: str, posix: str, windows: str
) -> None:
    assert _quote_argument(word, False) == posix
    assert _quote_argument(word, True) == windows


def test_the_quoting_each_platforms_form_passes_each_word_as_one_argument_the_powershell_run(
    tmp_path: Path,
) -> None:
    # The Windows form, run by PowerShell where it starts a program with each argument as
    # given: off Windows, or on Windows from PowerShell 7.3, for a program it starts
    # directly rather than as a batch file.
    command = ["pwsh", "-NoProfile", "-NonInteractive", "-Command"]
    try:
        probe = subprocess.run(
            [*command, "$PSVersionTable.PSVersion.ToString()"],
            check=False,
            capture_output=True,
            text=True,
        )
    except OSError:
        pytest.skip("pwsh is not on PATH")
    if probe.returncode != 0:
        pytest.skip("pwsh is not on PATH")
    version = probe.stdout.strip()
    if sys.platform == "win32":
        major, minor = (int(p) for p in version.split(".")[:2])
        if (major, minor) < (7, 3):
            pytest.skip(
                f"pwsh {version} rebuilds a command line that does not keep each argument as given"
            )
        pytest.skip(
            f"pwsh {version}: the suite writes no stub host that PowerShell starts directly on Windows"
        )
    hosts = tmp_path / "hosts"
    hosts.mkdir()
    log = tmp_path / "args"
    stub = hosts / "claude"
    stub.write_text(f"#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\" >> '{log}'; done\n")
    stub.chmod(0o755)
    work = tmp_path / "work"
    work.mkdir()

    def received(words: list[str]) -> list[str]:
        log.unlink(missing_ok=True)
        line = " ".join(["claude", *(_quote_argument(w, True) for w in words)])
        env = {**os.environ, "PATH": f"{hosts}{os.pathsep}{os.environ['PATH']}"}
        r = subprocess.run(
            [*command, line], check=False, cwd=work, env=env, capture_output=True, text=True
        )
        assert r.returncode == 0, f"pwsh {version}: {r.stderr}"
        return log.read_text().split("\n")[:-1]

    words = [*PASTE_ARGS, prompt_for(SHELL_NAME)]
    assert received(words) == words, f"pwsh {version}"
    assert list(work.iterdir()) == [], "nothing but the host ran"
    as_typed = [
        "--chrome",
        "--model=opus-4",
        "-p",
        "opus",
        "0x10",
        "1e3",
        "a:b",
        "-a:b",
        "a/b",
        "a+b",
        "a=b",
    ]
    assert received(as_typed) == as_typed, f"pwsh {version}"
