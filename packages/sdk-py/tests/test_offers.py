"""Every offer leji makes asks [y/N] and runs only on a typed ``y`` or ``yes``: an empty
line and the end of input both decline. Mirrors packages/sdk/test/offers.test.ts.

The offers: 1. the package manager's add, 2. the MCP registration before the hand-off,
3. the onboarding guard, 4. the hand-off to one host, 5. and 6. ``leji start``'s repairs
(the MCP registration for this user, and the clone's pre-commit hook)."""

from __future__ import annotations

import builtins
import contextlib
import io
import json
import os
import selectors
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import pytest

from leji.dependency import AddResult, DependencyIO, default_dependency_io, offer_dependency
from leji.detect import DetectedHost
from leji.ecosystem import detect_ecosystem
from leji.init_cmd import (
    GuardOfferOptions,
    HandoffIO,
    HookReport,
    LaunchResult,
    McpOfferOptions,
    RunOptions,
    StartHost,
    _default_handoff_io,
    handoff_offer,
    offer_approval_guard,
    offer_mcp_install,
)
from leji.preflight import Check, PreflightResult, offer_preflight_fixes

REPO_ROOT = Path(__file__).resolve().parents[3]
PNPM_REPO = REPO_ROOT / "fixtures" / "ecosystem" / "node-pnpm-lock"
DEADLINE = 60
NEEDS_A_TERMINAL = pytest.mark.skipif(
    sys.platform == "win32", reason="POSIX: standard input on a pseudo-terminal"
)

# Nothing here may reach a program on this machine. The one binary an offer's code
# starts in this process is git, which the pre-commit hook's writer asks where the
# hooks live, so the PATH holds only a stub of it that answers for a clone whose hooks
# are `.git/hooks`. Every child gets a PATH of its own stubs and a home of its own.
GIT_STUB = """#!/bin/sh
case "$*" in
   *"rev-parse --git-path hooks") echo .git/hooks ;;
   *"rev-parse --git-dir --git-common-dir") printf '.git\\n.git\\n' ;;
   *) exit 1 ;;
esac
"""


@pytest.fixture(autouse=True)
def _no_program_of_this_machine(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    stubs = tmp_path / "stubs"
    stubs.mkdir()
    git = stubs / "git"
    git.write_text(GIT_STUB, encoding="utf-8")
    git.chmod(0o755)
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("PATH", str(stubs))
    monkeypatch.setenv("HOME", str(home))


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


CLAUDE = host("claude-code", "Claude Code")
CODEX = host("codex", "Codex")
CLAUDE_HOST = StartHost(id="claude-code", bin="claude", name="Claude Code")
MANIFEST = {"rootPath": "docs/"}
MCP_CHECK = ["mcp", "get", "leji"]
PROJECT_ADD = ["mcp", "add", "leji", "--scope", "project", "--", "npx", "-y", "@leji-org/mcp"]
USER_ADD = ["mcp", "add", "leji", "--scope", "user", "--", "npx", "-y", "@leji-org/mcp"]
GUARD_FILES = [".claude/settings.json", ".leji/work/hooks/approval-guard.mjs"]
HOOK_FILE = ".git/hooks/pre-commit"


@dataclass
class Fake:
    """A scripted offer I/O: the answers in turn (the last one repeats), with every
    question, the hint it was asked with, every run and every launch recorded."""

    answers: list[str]
    run_results: list[LaunchResult] = field(default_factory=list)
    questions: list[str] = field(default_factory=list)
    hints: list[str] = field(default_factory=list)
    runs: list[tuple[str, list[str]]] = field(default_factory=list)
    launches: list[str] = field(default_factory=list)

    def read_line(self, question: str, hint: str) -> str:
        self.questions.append(question)
        self.hints.append(hint)
        return self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]

    def run(
        self, bin_name: str, args: list[str], _cwd: str | None, _opts: RunOptions
    ) -> LaunchResult:
        self.runs.append((bin_name, args))
        index = len(self.runs) - 1
        if index < len(self.run_results):
            return self.run_results[index]
        return LaunchResult(started=True)

    def launch(
        self,
        bin_name: str,
        _prompt_arg: str,
        _cwd: str | None = None,
        _host_args: list[str] | None = None,
    ) -> LaunchResult:
        self.launches.append(bin_name)
        return LaunchResult(started=True)

    def handoff_io(self) -> HandoffIO:
        return HandoffIO(read_line=self.read_line, launch=self.launch, run=self.run)

    def dependency_io(self) -> DependencyIO:
        def run(bin_name: str, args: list[str], _cwd: str) -> AddResult:
            self.runs.append((bin_name, args))
            return AddResult(started=True)

        return DependencyIO(read_line=self.read_line, run=run)


def the_add(answer: str) -> tuple[Fake, bool, str]:
    """Offer 1, the package manager's add, in a repository that pnpm manages."""
    fake = Fake([answer])
    out = io.StringIO()
    outcome = offer_dependency(
        str(PNPM_REPO), detect_ecosystem(str(PNPM_REPO)), True, fake.dependency_io(), out
    )
    return fake, outcome.ran, out.getvalue()


def the_registration(answer: str) -> Fake:
    """Offer 2, the MCP registration before the hand-off, for one host whose presence
    check reports the server absent."""
    fake = Fake([answer], [LaunchResult(started=True, error="exit 1"), LaunchResult(started=True)])
    with contextlib.redirect_stdout(io.StringIO()):
        offer_mcp_install(
            McpOfferOptions(root="/repo", detected=[CLAUDE], interactive=True, io=fake.handoff_io())
        )
    return fake


def the_guard(answer: str, root: Path) -> tuple[Fake, list[str], str]:
    """Offer 3, the onboarding guard, for a Claude Code hand-off in a new repository."""
    root.mkdir()
    fake = Fake([answer])
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        offer_approval_guard(
            GuardOfferOptions(
                root=str(root),
                root_path="docs/",
                detected=[CLAUDE],
                interactive=True,
                io=fake.handoff_io(),
            )
        )
    written = [rel for rel in GUARD_FILES if (root / rel).exists()]
    return fake, written, out.getvalue()


def the_handoff(answer: str) -> tuple[Fake, bool]:
    """Offer 4, the hand-off to the one detected host."""
    fake = Fake([answer])
    with contextlib.redirect_stdout(io.StringIO()):
        launched = handoff_offer(MANIFEST, [CLAUDE], True, fake.handoff_io(), None, "/repo")
    return fake, launched


def the_repairs(answers: list[str], root: Path) -> tuple[Fake, bool, bool]:
    """Offers 5 and 6, ``leji start``'s repairs, in a clone whose report found the
    user's registration missing and the clone's own hook absent."""
    (root / ".git" / "hooks").mkdir(parents=True)
    result = PreflightResult(
        ready=False,
        checks=[Check(id="mcp", status="missing", detail="", fix=None)],
        hook=HookReport(
            ownership="personal", state="absent", path=HOOK_FILE, managed="file", snippet=""
        ),
    )
    fake = Fake(list(answers))
    with contextlib.redirect_stdout(io.StringIO()):
        offer_preflight_fixes(str(root), CLAUDE_HOST, result, ["leji"], True, fake.handoff_io())
    registered = ("claude", USER_ADD) in fake.runs
    return fake, registered, (root / HOOK_FILE).exists()


def test_the_add_declines_on_an_empty_answer() -> None:
    fake, ran, out = the_add("")
    assert fake.runs == [], "the manager did not run"
    assert ran is False
    assert "Skipped; declare it later with:\n   pnpm add -D @leji-org/leji\n" in out, out
    assert fake.hints == ["y/N"]


def test_the_hand_off_to_one_host_declines_on_an_empty_answer() -> None:
    fake, launched = the_handoff("")
    assert launched is False, "the caller falls back to the printed commands"
    assert fake.launches == []
    assert fake.hints == ["y/N"]


def test_the_mcp_registration_before_the_hand_off_declines_on_an_empty_answer() -> None:
    fake = the_registration("")
    assert fake.runs == [("claude", MCP_CHECK)], "only the presence check ran"
    assert fake.hints == ["y/N"]


def test_the_onboarding_guard_declines_on_an_empty_answer(tmp_path: Path) -> None:
    fake, written, out = the_guard("", tmp_path / "repo")
    assert written == [], "neither file was written"
    assert out == "", "nothing is printed"
    assert fake.hints == ["y/N"]


def test_starts_repairs_decline_on_an_empty_answer(tmp_path: Path) -> None:
    fake, _registered, hooked = the_repairs(["", ""], tmp_path / "clone")
    assert fake.runs == [], "nothing ran"
    assert hooked is False, "no hook file"
    assert len(fake.questions) == 2, "both repairs were asked"
    assert "Register the Leji MCP server for Claude Code" in fake.questions[0]
    assert "Install the pre-commit hook" in fake.questions[1]
    assert fake.hints == ["y/N", "y/N"]


def test_every_offer_runs_on_y_and_yes_in_any_letter_case(tmp_path: Path) -> None:
    # Each answer's directories are numbered: on a file system that ignores letter
    # case, "y" and "Y" would name one directory.
    for i, answer in enumerate(("y", "yes", "Y", "YES")):
        add, _ran, _out = the_add(answer)
        assert add.runs == [("pnpm", ["add", "-D", "@leji-org/leji"])], f"the add, {answer!r}"
        registration = the_registration(answer)
        assert registration.runs[1:] == [("claude", PROJECT_ADD)], f"the registration, {answer!r}"
        _guard, written, _out = the_guard(answer, tmp_path / f"guard-{i}")
        assert written == GUARD_FILES, f"the guard, {answer!r}"
        handoff, _launched = the_handoff(answer)
        assert handoff.launches == ["claude"], f"the hand-off, {answer!r}"
        _repairs, registered, hooked = the_repairs([answer], tmp_path / f"clone-{i}")
        assert registered is True, f"start's registration, {answer!r}"
        assert hooked is True, f"start's hook, {answer!r}"


def test_an_answer_that_is_not_y_or_yes_declines(tmp_path: Path) -> None:
    for i, answer in enumerate(("n", "no", "yep", "1")):
        add, _ran, _out = the_add(answer)
        assert add.runs == [], f"the add, {answer!r}"
        assert len(the_registration(answer).runs) == 1, f"the registration, {answer!r}"
        _guard, written, _out = the_guard(answer, tmp_path / f"guard-{i}")
        assert written == [], f"the guard, {answer!r}"
        handoff, _launched = the_handoff(answer)
        assert handoff.launches == [], f"the hand-off, {answer!r}"
        repairs, _registered, hooked = the_repairs([answer], tmp_path / f"clone-{i}")
        assert len(repairs.questions) == 2, f"start's repairs were both asked, {answer!r}"
        assert repairs.runs == [], f"start's registration, {answer!r}"
        assert hooked is False, f"start's hook, {answer!r}"


def _child_env(tmp_path: Path, path: Path) -> dict[str, str]:
    home = tmp_path / "child-home"
    home.mkdir(exist_ok=True)
    env = {
        "PATH": str(path),
        "HOME": str(home),
        "USERPROFILE": str(home),
        "LEJI_NO_LOCAL": "1",
        "NO_COLOR": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    for name in ("SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "PYTHONPATH"):
        if name in os.environ:
            env[name] = os.environ[name]
    return env


def test_the_numbered_choice_and_leji_inits_own_questions_keep_their_defaults(
    tmp_path: Path,
) -> None:
    # The numbered choice between several hosts skips on an empty answer.
    menu = Fake([""])
    with contextlib.redirect_stdout(io.StringIO()):
        assert (
            handoff_offer(MANIFEST, [CLAUDE, CODEX], True, menu.handoff_io(), None, "/repo")
            is False
        )
    assert menu.launches == []
    assert menu.hints == ["skip"]

    # `leji init`'s own questions take their defaults on empty lines: every category is
    # mapped, and each of those questions shows [Y/n]. Standard input is not a terminal, so
    # there are ten questions and no working-mode question.
    empty = tmp_path / "empty-path"
    empty.mkdir()
    directory = tmp_path / "repo"
    proc = subprocess.run(
        [sys.executable, "-m", "leji.cli", "init", "--dir", str(directory)],
        cwd=tmp_path,
        env=_child_env(tmp_path, empty),
        input=b"\n" * 10,
        capture_output=True,
        timeout=DEADLINE,
        check=False,
    )
    stdout = proc.stdout.decode("utf-8")
    assert proc.returncode == 0, proc.stderr.decode("utf-8")
    assert "Map domain (business language, product semantics)? [Y/n]: " in stdout, stdout
    assert "Map system (architecture, invariants)? [Y/n]: " in stdout, stdout
    assert "Map practice (conventions, proven patterns)? [Y/n]: " in stdout, stdout
    assert "Map governance (agent guardrails, operating rules)? [Y/n]: " in stdout, stdout
    manifest = json.loads((directory / "leji.json").read_text(encoding="utf-8"))
    assert list(manifest["categories"]) == [
        "domain",
        "system",
        "practice",
        "governance",
        "decisions",
    ]


@pytest.mark.parametrize(
    ("typed", "answers"),
    [
        ("\ufeffy\n", ["y", ""]),
        ("\x85y\n", ["\x85y", ""]),
        ("\ry\n", ["y", ""]),
        ("\u2028y\n", ["y", ""]),
        ("n\u2029y\n", ["n\u2029y", ""]),
        ("y\r\nn\n", ["y", "n"]),
        ("y", ["y", ""]),
    ],
)
def test_the_real_line_reader_ends_an_answer_at_lf_alone_and_trims_it_as_node_does(
    typed: str, answers: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    for read_line in (default_dependency_io().read_line, _default_handoff_io().read_line):
        # As the interpreter opens standard input on Windows, where a lone CR ends a line.
        stdin = io.TextIOWrapper(io.BytesIO(typed.encode()), encoding="utf-8", newline=None)
        monkeypatch.setattr(sys, "stdin", stdin)
        assert [read_line("Which?", "skip"), read_line("Which?", "skip")] == answers


def test_the_real_line_reader_gives_an_offer_no_answer_at_the_end_of_input_and_the_next_offer_too(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def end_of_input(_prompt: str = "") -> str:
        raise EOFError

    monkeypatch.setattr(builtins, "input", end_of_input)
    recorded = Fake([""])
    dependency_io = DependencyIO(
        read_line=default_dependency_io().read_line, run=recorded.dependency_io().run
    )
    handoff_io = HandoffIO(
        read_line=_default_handoff_io().read_line, launch=recorded.launch, run=recorded.run
    )
    outcome = offer_dependency(
        str(PNPM_REPO), detect_ecosystem(str(PNPM_REPO)), True, dependency_io, io.StringIO()
    )
    launched = handoff_offer(MANIFEST, [CLAUDE], True, handoff_io, None, str(PNPM_REPO))
    shown = capsys.readouterr().out
    assert (outcome.ran, launched, recorded.runs, recorded.launches) == (False, False, [], [])
    assert "Run it now? [y/N]: " in shown, shown
    assert "Hand the scaffold to Claude Code now (" in shown, shown


def _adopt_on_a_terminal(tmp_path: Path, answer: bytes) -> tuple[int, str, bool]:
    """``adopt`` in a repository npm manages, standard input on a pseudo-terminal and
    standard output on a pipe, the PATH a stub npm that logs. Each time a question's
    hint appears, answer is written to the terminal. Returns the status, the output,
    and whether the stub ran."""
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "package.json").write_text(
        '{\n  "name": "probe",\n  "version": "1.0.0"\n}\n', encoding="utf-8"
    )
    (repo / "package-lock.json").write_text(
        '{\n  "name": "probe",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n'
        '  "packages": {}\n}\n',
        encoding="utf-8",
    )
    stub = tmp_path / "npm-stub"
    stub.mkdir()
    log = tmp_path / "ran.log"
    npm = stub / "npm"
    npm.write_text(f"#!/bin/sh\necho \"npm $*\" >> '{log}'\n", encoding="utf-8")
    npm.chmod(0o755)
    master, slave = os.openpty()
    r, w = os.pipe()
    try:
        proc = subprocess.Popen(
            [sys.executable, "-m", "leji.cli", "adopt"],
            cwd=repo,
            env=_child_env(tmp_path, stub),
            stdin=slave,
            stdout=w,
            stderr=subprocess.STDOUT,
        )
        os.close(slave)
        slave = -1
        os.close(w)
        w = -1
        seen = b""
        answered = 0
        deadline = time.monotonic() + DEADLINE
        with selectors.DefaultSelector() as selector:
            selector.register(r, selectors.EVENT_READ, "out")
            selector.register(master, selectors.EVENT_READ, "echo")
            done = False
            while not done:
                left = deadline - time.monotonic()
                if left <= 0:
                    proc.kill()
                    proc.wait()
                    pytest.fail(f"adopt was killed at the {DEADLINE} s deadline; read: {seen!r}")
                for key, _events in selector.select(left):
                    try:
                        chunk = os.read(key.fd, 4096)
                    except OSError:
                        chunk = b""
                    if key.data == "echo":
                        if not chunk:
                            selector.unregister(master)
                        continue
                    if not chunk:
                        done = True
                        break
                    seen += chunk
                    if seen.count(b"]: ") > answered:
                        answered = seen.count(b"]: ")
                        os.write(master, answer)
        code = proc.wait(timeout=DEADLINE)
    finally:
        for fd in (master, slave, r, w):
            if fd >= 0:
                os.close(fd)
    return code, seen.decode("utf-8"), log.exists()


@NEEDS_A_TERMINAL
def test_adopt_at_a_terminal_runs_the_add_only_on_a_typed_yes(tmp_path: Path) -> None:
    # An empty line, then the terminal's end-of-file character, then a typed yes.
    for label, answer in (("empty", b"\n"), ("end", b"\x04"), ("yes", b"y\n")):
        run = tmp_path / label
        run.mkdir()
        code, out, ran = _adopt_on_a_terminal(run, answer)
        assert code == 0, f"{label}: {out}"
        if label == "yes":
            assert ran, f"{label}: the add did not run: {out}"
            continue
        assert not ran, f"{label}: the add ran: {out}"
        assert "Run it now? [y/N]: " in out, f"{label}: {out}"
        assert "Skipped; declare it later with:" in out, f"{label}: {out}"
