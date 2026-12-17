"""How the installed console script ends when a reader closes the pipe early, that a run
takes no answer to a question it could not show, and that ``viewer serve --json`` hands a
reader of the pipe its whole document while the server runs. Mirrors
packages/sdk-go/internal/cli/pipe_test.go and viewer_serve_json_test.go.

The process tests run ``python -m leji.cli``, which ends with ``sys.exit(entry())`` as the
console script does, in a child whose standard output or standard error is a pipe made
here with ``os.pipe``, so the test is its reader and can close it early, as
``head -c 100`` does. Every child runs with a PATH holding only the test's own stub
directory, so no git and no package manager on the machine is reachable, and is ended
at a deadline."""

from __future__ import annotations

import errno
import io
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import IO, Any

import pytest
from helpers.copytree import copy_tree

from leji import cli, dependency

EXAMPLE = Path(__file__).resolve().parents[3] / "examples" / "monorepo"
DEADLINE = 300
# The tests that do not run on Windows, each for its own reason.
NEEDS_A_TERMINAL = pytest.mark.skipif(
    sys.platform == "win32", reason="POSIX: standard input and output on a pseudo-terminal"
)
NEEDS_SHELL_STUBS = pytest.mark.skipif(
    sys.platform == "win32", reason="POSIX: its stub agent hosts are shell scripts"
)
EXIT_FLUSH_ON_POSIX = pytest.mark.skipif(
    sys.platform == "win32",
    reason="POSIX: the interpreter's own message at exit is pinned where it was measured",
)
NEEDS_A_UNIX_SOCKET = pytest.mark.skipif(
    sys.platform == "win32", reason="POSIX: a Unix stream socket's descriptor"
)
# The line the boundary prints when the question's stream has no reader: POSIX reports
# EPIPE; Windows reports EPIPE or EINVAL, by the moment the reader closed.
CLOSED_READER_LINES = ("leji: [Errno 32] Broken pipe\n", "leji: [Errno 22] Invalid argument\n")
PACKAGE = {
    "package.json": '{\n  "name": "probe",\n  "version": "1.0.0"\n}\n',
    "package-lock.json": '{\n  "name": "probe",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n  "packages": {}\n}\n',
}


def _env(tmp_path: Path, path: str | None) -> dict[str, str]:
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    empty = tmp_path / "empty-path"
    empty.mkdir(exist_ok=True)
    env = {
        "PATH": path if path is not None else str(empty),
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


def _child(
    tmp_path: Path,
    args: list[str],
    cwd: Path,
    *,
    stdin: Any = None,
    stdout: Any = None,
    stderr: Any = None,
    path: str | None = None,
    env: dict[str, str] | None = None,
) -> subprocess.Popen[bytes]:
    return subprocess.Popen(
        [sys.executable, "-m", "leji.cli", *args],
        cwd=cwd,
        env={**_env(tmp_path, path), **(env or {})},
        stdin=stdin if stdin is not None else subprocess.DEVNULL,
        stdout=stdout if stdout is not None else subprocess.DEVNULL,
        stderr=stderr if stderr is not None else subprocess.DEVNULL,
    )


def _wait(proc: subprocess.Popen[bytes]) -> int:
    try:
        return proc.wait(timeout=DEADLINE)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        pytest.fail(f"the CLI was killed at the {DEADLINE} s deadline")


def _read_by_deadline(proc: subprocess.Popen[bytes], read: Callable[[], bytes]) -> bytes:
    """What read returns, read in a thread joined at the deadline: a child that stalls
    with its pipe open is killed, and the test fails with what was read."""
    got: list[bytes] = []
    thread = threading.Thread(target=lambda: got.append(read()), daemon=True)
    thread.start()
    thread.join(DEADLINE)
    if thread.is_alive():
        proc.kill()
        proc.wait()
        thread.join(DEADLINE)
        pytest.fail(f"the CLI was killed at the {DEADLINE} s deadline; read: {b''.join(got)!r}")
    return got[0] if got else b""


def _out(
    tmp_path: Path,
    args: list[str],
    cwd: Path,
    reader: Callable[[IO[bytes]], bytes] | None,
    **kw: Any,
) -> tuple[int, str]:
    """Standard output on a pipe whose read end goes to reader, which owns it. With no
    reader the read end is closed before the child starts, so the reader has gone
    before the child can write anything."""
    r, w = os.pipe()
    if reader is None:
        os.close(r)
    err = tmp_path / "stderr.txt"
    with open(err, "wb") as err_file:
        proc = _child(tmp_path, args, cwd, stdout=w, stderr=err_file, **kw)
        os.close(w)
        if reader is not None:
            stdout = os.fdopen(r, "rb")
            _read_by_deadline(proc, lambda: reader(stdout))
        code = _wait(proc)
    return code, err.read_text(encoding="utf-8")


def _err_gone(tmp_path: Path, args: list[str], cwd: Path, **kw: Any) -> int:
    """Standard error on a pipe whose reader has gone."""
    r, w = os.pipe()
    os.close(r)
    proc = _child(tmp_path, args, cwd, stderr=w, **kw)
    os.close(w)
    return _wait(proc)


def _read_all(into: list[bytes]) -> Callable[[IO[bytes]], bytes]:
    def read(r: IO[bytes]) -> bytes:
        with r:
            into.append(r.read())
        return into[-1]

    return read


def _close_after(n: int) -> Callable[[IO[bytes]], bytes] | None:
    """Read n bytes and close the pipe, as ``head -c n`` does. With n zero it is no
    reader at all, so ``_out`` closes the pipe before the child starts: a reader closed
    only after the start could still take a short report the child had already
    written."""
    if not n:
        return None

    def read(r: IO[bytes]) -> bytes:
        with r:
            return r.read(n)

    return read


def _drain(fd: int) -> bytes:
    """Everything written to a pseudo-terminal's other end, until no process holds it."""
    chunks: list[bytes] = []
    while True:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            # Linux reports EIO once the last process holding the terminal has gone.
            break
        if not chunk:
            break
        chunks.append(chunk)
    return b"".join(chunks)


def _on_a_terminal(
    tmp_path: Path, args: list[str], cwd: Path, line: str, stderr: Any, **kw: Any
) -> tuple[int, bytes]:
    """A run with standard input and standard output on one pseudo-terminal, every
    question answered with line: its status and what the terminal showed. The terminal
    is read while the run goes on, so its output never fills it. POSIX."""
    master, slave = os.openpty()
    try:
        try:
            os.write(master, ((line + "\n") * 16).encode())
            proc = _child(tmp_path, args, cwd, stdin=slave, stdout=slave, stderr=stderr, **kw)
        finally:
            os.close(slave)
        shown = _read_by_deadline(proc, lambda: _drain(master))
        code = _wait(proc)
    finally:
        os.close(master)
    return code, shown


def _fixture(tmp_path: Path, big: bool, with_error: bool) -> Path:
    """A scaffolded context layer. With big, its ``validate --json`` report is past any
    pipe's buffer: 3,000 entries the core profile requires and the context layer does
    not have, each a warning, so the command returns 0. with_error adds one profile
    whose id is a number, an error, so the command returns 1."""
    root = tmp_path / f"layer-{int(big)}{int(with_error)}"
    root.mkdir()
    out: list[bytes] = []
    code, err = _out(tmp_path, ["init", "--yes", "--name", "pipe-fixture"], root, _read_all(out))
    assert code == 0, err
    if big:
        core = root / "docs" / "agents" / "core.md"
        text = core.read_text(encoding="utf-8")
        assert "requiredRead:\n" in text
        entries = "".join(f"  - docs/{'a' * 180}{i}.md\n" for i in range(3000))
        core.write_text(
            text.replace("requiredRead:\n", "requiredRead:\n" + entries, 1), encoding="utf-8"
        )
    if with_error:
        (root / "docs" / "agents" / "p.md").write_text(
            "---\nid: 123\nname: P\nrole: p\npurpose: probe.\nrequiredRead:\n  - docs/boot-profile.md\n---\n\n# P\n",
            encoding="utf-8",
        )
    return root


def _stubs(tmp_path: Path, *names: str) -> tuple[str, Path]:
    """One stub program per name, each recording its argv in the returned log. POSIX."""
    stub = tmp_path / "stub"
    stub.mkdir()
    log = tmp_path / "ran.log"
    for name in names:
        program = stub / name
        program.write_text(f"#!/bin/sh\necho \"{name} $*\" >> '{log}'\n", encoding="utf-8")
        program.chmod(0o755)
    return str(stub), log


@pytest.fixture
def answering() -> Iterator[Callable[[str], Any]]:
    """Standard input for a run that must count as interactive: on POSIX a
    pseudo-terminal answering every question with line; on Windows the null device,
    which isatty counts as a terminal there and which answers with an empty line. Each
    terminal's two descriptors are closed when the test ends."""
    opened: list[int] = []

    def make(line: str) -> Any:
        if sys.platform == "win32":
            return subprocess.DEVNULL
        master, slave = os.openpty()
        opened.extend((master, slave))
        os.write(master, ((line + "\n") * 16).encode())
        return slave

    yield make
    for fd in opened:
        os.close(fd)


def _close_at(tmp_path: Path, cwd: Path, shown: str, answered: int) -> tuple[int, str, str]:
    """``init`` with standard input and standard output on pipes. The first answered
    answers are given ahead; the reader reads until the question whose text holds shown
    has been written whole, closes the pipe, and only then answers that question, so the
    next one is written to a reader that has gone. Standard input stays open, with no
    further answer, until the run ends: a run that wrote the next question unseen and
    read on would wait there for an answer, and the deadline would end it. So the test
    holds the next question's own site, whatever a later question does."""
    r_in, w_in = os.pipe()
    r_out, w_out = os.pipe()
    os.write(w_in, b"\n" * answered)
    err = tmp_path / "stderr.txt"
    with open(err, "wb") as err_file:
        proc = _child(
            tmp_path,
            ["init", "--name", "pipe-fixture"],
            cwd,
            stdin=r_in,
            stdout=w_out,
            stderr=err_file,
        )
    os.close(r_in)
    os.close(w_out)
    stdout = os.fdopen(r_out, "rb")

    def read() -> bytes:
        seen = b""
        with stdout:
            while not (shown.encode() in seen and seen.endswith(b": ")):
                chunk = stdout.read1(4096)
                if not chunk:
                    break
                seen += chunk
        return seen

    try:
        seen = _read_by_deadline(proc, read)
        try:
            os.write(w_in, b"\n")
        except BrokenPipeError:
            pass  # the run has already ended, which the caller's assertions report
        code = _wait(proc)
    finally:
        os.close(w_in)
    return code, err.read_text(encoding="utf-8"), seen.decode("utf-8")


# --- the frame: a reader that has gone ---------------------------------------------


@pytest.mark.parametrize(("with_error", "want"), [(False, 0), (True, 1)])
def test_a_reader_that_closes_the_pipe_early_leaves_the_exit_status_as_the_command_returned_it(
    tmp_path: Path, with_error: bool, want: int
) -> None:
    root = _fixture(tmp_path, True, with_error)
    for n in (100, 0):
        code, err = _out(tmp_path, ["validate", "--json"], root, _close_after(n))
        assert (code, err) == (want, ""), f"reader closed after {n} bytes"


@pytest.mark.parametrize(("with_error", "want"), [(False, 0), (True, 1)])
def test_a_reader_that_closes_the_pipe_early_on_the_findings_leaves_the_exit_status(
    tmp_path: Path, with_error: bool, want: int
) -> None:
    # Text output is its own case: the findings printer writes each line's bytes to the
    # binary stream under the text stream, which meets the reader that has gone too.
    root = _fixture(tmp_path, True, with_error)
    for n in (100, 0):
        code, err = _out(tmp_path, ["validate"], root, _close_after(n))
        assert (code, err) == (want, ""), f"reader closed after {n} bytes"


def test_a_report_under_the_pipes_buffer_ends_the_same_way(tmp_path: Path) -> None:
    root = _fixture(tmp_path, False, False)
    for n in (100, 0):
        code, err = _out(tmp_path, ["validate", "--json"], root, _close_after(n))
        assert (code, err) == (0, ""), f"reader closed after {n} bytes"


def test_a_reader_that_reads_to_the_end_gets_every_byte_a_file_gets(tmp_path: Path) -> None:
    root = _fixture(tmp_path, True, True)
    piped: list[bytes] = []
    code, err = _out(tmp_path, ["validate", "--json"], root, _read_all(piped))
    report = tmp_path / "report.json"
    with open(report, "wb") as file:
        filed_code = _wait(_child(tmp_path, ["validate", "--json"], root, stdout=file))
    assert (code, filed_code, err) == (1, 1, "")
    filed = report.read_bytes()
    assert len(filed) >= 1 << 20
    assert piped[0] == filed


def test_standard_error_closed_early_leaves_the_exit_status(tmp_path: Path) -> None:
    assert _err_gone(tmp_path, ["nosuch"], tmp_path) == 2


# --- a run that serves --------------------------------------------------------------


def test_viewer_serve_json_hands_a_reader_its_whole_document_while_the_server_runs(
    tmp_path: Path,
) -> None:
    """Under ``--json`` standard output, read from a pipe, is the whole JSON document while
    the server runs, and nothing after it: the serving line, which gives the address, is on
    standard error. No order between the two streams is asserted."""
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    manifest = json.loads((layer / "leji.json").read_text(encoding="utf-8"))
    manifest["viewer"] = {**manifest.get("viewer", {}), "mermaid": False}
    (layer / "leji.json").write_text(json.dumps(manifest), encoding="utf-8")
    out, err = bytearray(), bytearray()
    r_out, w_out = os.pipe()
    r_err, w_err = os.pipe()
    args = ["viewer", "serve", "--json", "--port", "0", "--root", str(layer)]
    proc = _child(tmp_path, args, layer, stdout=w_out, stderr=w_err)
    os.close(w_out)
    os.close(w_err)

    def collect(fd: int, into: bytearray) -> None:
        with os.fdopen(fd, "rb", buffering=0) as stream:
            while chunk := stream.read(4096):
                into.extend(chunk)

    readers = [
        threading.Thread(target=collect, args=(r_out, out), daemon=True),
        threading.Thread(target=collect, args=(r_err, err), daemon=True),
    ]
    for reader in readers:
        reader.start()

    def until(ready: Callable[[], bool], seconds: float) -> bool:
        end = time.monotonic() + seconds
        while not ready():
            if time.monotonic() > end:
                return False
            time.sleep(0.02)
        return True

    def document() -> Any:
        try:
            return json.loads(bytes(out))
        except ValueError:
            return None

    serving = re.compile(rb"viewer \S+ http://localhost:\d+/")
    try:
        assert until(lambda: bool(serving.search(bytes(out) + bytes(err))), DEADLINE), (
            f"the server never reported serving: {bytes(out)!r} {bytes(err)!r}"
        )
        assert proc.poll() is None, "the server is running"
        whole = until(lambda: isinstance(d := document(), dict) and d.get("command") == "viewer", 5)
        assert proc.poll() is None, "the server is still running after standard output was read"
        assert whole, f"standard output is one JSON document while the server runs: {bytes(out)!r}"
        assert serving.search(bytes(err)), bytes(err)
        served = document()
        # An interrupt where the platform delivers one, a kill otherwise.
        if sys.platform == "win32":
            proc.kill()
        else:
            proc.send_signal(signal.SIGINT)
        _wait(proc)
        for reader in readers:
            reader.join(DEADLINE)
        # Read to its end, standard output is still that document and nothing after it.
        assert bytes(out) and json.loads(bytes(out)) == served
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


@pytest.mark.parametrize("encoding", ["cp1252", "ascii"])
def test_python_the_serving_line_under_json_is_written_as_utf8_whatever_the_encoding_of_standard_error(
    encoding: str, tmp_path: Path
) -> None:
    """In cp1252 the title's U+203A is the byte 0x9B, which a terminal reads as a control,
    and ASCII writes neither it nor the line's own arrow: the line is UTF-8 in both."""
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    manifest = json.loads((layer / "leji.json").read_text(encoding="utf-8"))
    manifest["viewer"] = {**manifest.get("viewer", {}), "mermaid": False, "title": "Acme›"}
    (layer / "leji.json").write_text(json.dumps(manifest), encoding="utf-8")
    out, err = bytearray(), bytearray()
    r_out, w_out = os.pipe()
    r_err, w_err = os.pipe()
    args = ["viewer", "serve", "--json", "--port", "0", "--root", str(layer)]
    env = {"PYTHONIOENCODING": encoding, "PYTHONUTF8": "0"}
    proc = _child(tmp_path, args, layer, stdout=w_out, stderr=w_err, env=env)
    os.close(w_out)
    os.close(w_err)

    def collect(fd: int, into: bytearray) -> None:
        with os.fdopen(fd, "rb", buffering=0) as stream:
            while chunk := stream.read(4096):
                into.extend(chunk)

    readers = [
        threading.Thread(target=collect, args=(r_out, out), daemon=True),
        threading.Thread(target=collect, args=(r_err, err), daemon=True),
    ]
    for reader in readers:
        reader.start()
    serving = re.compile(
        rb"Acme\xe2\x80\xba viewer \xe2\x86\x92 http://localhost:\d+/   \(Ctrl\+C to stop\)"
    )
    try:
        end = time.monotonic() + DEADLINE
        while b"(Ctrl+C to stop)" not in err and proc.poll() is None and time.monotonic() < end:
            time.sleep(0.02)
        assert serving.search(bytes(err)), (bytes(out), bytes(err))
    finally:
        if sys.platform == "win32":
            proc.kill()
        elif proc.poll() is None:
            proc.send_signal(signal.SIGINT)
        _wait(proc)
        for reader in readers:
            reader.join(DEADLINE)
    assert json.loads(bytes(out))["command"] == "viewer"


# --- a run that asks ----------------------------------------------------------------


def test_a_refusal_before_any_question_keeps_its_status(
    tmp_path: Path, answering: Callable[[str], Any]
) -> None:
    """A run that would ask, refused before its first question, is a run that asks
    nothing: its own status stands when standard error's reader has gone."""
    existing = tmp_path / "existing"
    existing.mkdir()
    (existing / "leji.json").write_text("{}\n", encoding="utf-8")
    assert _err_gone(tmp_path, ["init", "--name", "pipe-fixture"], existing) == 2
    no_boot = _fixture(tmp_path, False, False)
    (no_boot / "docs" / "boot-profile.md").unlink()
    assert _err_gone(tmp_path, ["start"], no_boot, stdin=answering("")) == 1


def test_init_takes_no_answer_to_a_question_it_could_not_show(tmp_path: Path) -> None:
    answers = tmp_path / "answers"
    answers.write_text("\n" * 20, encoding="utf-8")
    with open(answers, "rb") as stdin:
        code, err = _out(
            tmp_path, ["init", "--name", "pipe-fixture"], tmp_path, _close_after(0), stdin=stdin
        )
    assert code == 2 and err in CLOSED_READER_LINES, err
    assert not (tmp_path / "leji.json").exists(), (
        "the scaffold was written on answers nobody was asked for"
    )


def test_init_takes_no_answer_to_a_second_question_it_could_not_show(tmp_path: Path) -> None:
    """The first question is shown and answered; the reader leaves before the second."""
    code, err, seen = _close_at(tmp_path, tmp_path, "Layer name", 0)
    assert "Layer name" in seen, seen
    assert code == 2 and err in CLOSED_READER_LINES, err
    assert not (tmp_path / "leji.json").exists(), (
        "the scaffold was written on answers nobody was asked for"
    )


def test_init_takes_no_answer_to_a_yes_no_question_it_could_not_show(tmp_path: Path) -> None:
    """The five text questions are shown and answered; the reader leaves before the
    first yes or no question, whose empty answer would be its default."""
    code, err, seen = _close_at(tmp_path, tmp_path, "Primary owner (contact)", 4)
    assert "Primary owner (contact)" in seen, seen
    assert code == 2 and err in CLOSED_READER_LINES, err
    assert not (tmp_path / "leji.json").exists(), (
        "the scaffold was written on answers nobody was asked for"
    )


def test_adopt_takes_no_answer_to_a_question_it_could_not_show(
    tmp_path: Path, answering: Callable[[str], Any]
) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    for name, text in PACKAGE.items():
        (repo / name).write_text(text, encoding="utf-8")
    path, log = (None, None) if sys.platform == "win32" else _stubs(tmp_path, "npm")
    # The first question is the package manager's offer, which a typed yes would run.
    code, err = _out(tmp_path, ["adopt"], repo, _close_after(0), stdin=answering("y"), path=path)
    assert code == 2 and err in CLOSED_READER_LINES, err
    assert log is None or not log.exists(), (
        "the package manager ran on an answer to a question nobody saw"
    )


@NEEDS_SHELL_STUBS
def test_start_takes_no_answer_to_a_question_it_could_not_show(
    tmp_path: Path, answering: Callable[[str], Any]
) -> None:
    root = _fixture(tmp_path, False, False)
    path, log = _stubs(tmp_path, "claude", "codex")
    # Two hosts, so the first question is which one to launch; every answer picks the first.
    code, err = _out(tmp_path, ["start"], root, _close_after(0), stdin=answering("1"), path=path)
    assert code == 2 and err in CLOSED_READER_LINES, err
    assert not log.exists() or "boot-profile" not in log.read_text(encoding="utf-8")


@NEEDS_A_TERMINAL
def test_a_question_at_a_terminal_is_written_to_standard_output_and_nothing_to_standard_error(
    tmp_path: Path,
) -> None:
    """With standard input and standard output on a terminal, each question is shown on
    the terminal, where the Node and Go CLIs show it, and nothing reaches standard error.
    So a question is shown and answered with standard error a file, or a pipe whose
    reader has gone."""
    err = tmp_path / "stderr.txt"
    layer = tmp_path / "layer"
    layer.mkdir()
    with open(err, "wb") as stderr:
        code, shown = _on_a_terminal(
            tmp_path, ["init", "--name", "pipe-fixture"], layer, "", stderr
        )
    assert (code, err.read_bytes()) == (0, b""), shown
    assert b"Layer name (pipe-fixture): " in shown, shown
    assert (layer / "leji.json").exists()

    repo = tmp_path / "repo"
    repo.mkdir()
    for name, text in PACKAGE.items():
        (repo / name).write_text(text, encoding="utf-8")
    path, log = _stubs(tmp_path, "npm")
    with open(err, "wb") as stderr:
        code, shown = _on_a_terminal(tmp_path, ["adopt"], repo, "n", stderr, path=path)
    assert (code, err.read_bytes()) == (0, b""), shown
    assert b"Run it now? " in shown, shown
    assert not log.exists(), "the package manager ran on a declined offer"

    gone = tmp_path / "gone"
    gone.mkdir()
    r, w = os.pipe()
    os.close(r)
    try:
        code, shown = _on_a_terminal(tmp_path, ["init", "--name", "pipe-fixture"], gone, "", w)
    finally:
        os.close(w)
    assert code == 0, shown
    assert b"Layer name (pipe-fixture): " in shown, shown
    assert (gone / "leji.json").exists()


@NEEDS_A_TERMINAL
def test_a_question_on_the_terminal_path_is_written_in_standard_outputs_encoding(
    tmp_path: Path,
) -> None:
    """At a terminal the question is written to standard output with that stream's
    encoding and error handler, the bytes input gave it there, and nothing reaches
    standard error."""
    err = tmp_path / "stderr.txt"
    with open(err, "wb") as stderr:
        _, shown = _on_a_terminal(
            tmp_path,
            ["init", "--name", "caf\u00e9"],
            tmp_path,
            "",
            stderr,
            env={"PYTHONIOENCODING": "ascii:replace"},
        )
    assert b"Layer name (caf?): " in shown and b"caf\\xe9" not in shown, shown
    assert err.read_bytes() == b""


def test_a_question_that_cannot_be_written_takes_no_answer(tmp_path: Path) -> None:
    """A question whose write fails for any reason takes no answer: here standard output
    is a file open for reading only."""
    answers = tmp_path / "answers"
    answers.write_text("\n" * 20, encoding="utf-8")
    read_only = tmp_path / "read-only"
    read_only.write_bytes(b"")
    err = tmp_path / "stderr.txt"
    with open(answers, "rb") as stdin, open(read_only, "rb") as stdout, open(err, "wb") as stderr:
        code = _wait(
            _child(
                tmp_path,
                ["init", "--name", "pipe-fixture"],
                tmp_path,
                stdin=stdin,
                stdout=stdout,
                stderr=stderr,
            )
        )
    text = err.read_text(encoding="utf-8")
    # 2 from the boundary; 120 where the interpreter's own flush at exit then meets the
    # same error on the question left in the stream's buffer, and says so in its words.
    assert code in (2, 120) and text.startswith("leji: [Errno "), text
    assert not (tmp_path / "leji.json").exists(), (
        "the scaffold was written on answers nobody was asked for"
    )


def test_python_a_write_error_at_a_member_line_ends_the_command_at_that_line(
    tmp_path: Path,
) -> None:
    """A line of text output that carries text from the repository is written when it is
    printed, so a write that fails ends the command there: here standard output is a file
    open for reading only, and the line is the stale entry of ``status``."""
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    at = layer / "docs" / "context-index.json"
    index = json.loads(at.read_text(encoding="utf-8"))
    index["entries"].append(
        {
            "id": "gone",
            "path": "docs/domain/go\x1b[2J\x7f\x9bne.md",
            "title": "Gone",
            "category": "domain",
            "kind": "intent",
            "lastModified": "2026-06-17",
            "contentHash": "sha256:0000000000000000",
        }
    )
    at.write_text(json.dumps(index, indent=2) + "\n", encoding="utf-8")
    read_only = tmp_path / "read-only"
    read_only.write_bytes(b"")
    err = tmp_path / "stderr.txt"
    with open(read_only, "rb") as stdout, open(err, "wb") as stderr:
        code = _wait(
            _child(tmp_path, ["status", "--root", str(layer)], layer, stdout=stdout, stderr=stderr)
        )
    text = err.read_text(encoding="utf-8")
    # 2 from the boundary; 120 where the interpreter's own flush at exit then meets the
    # same error on what the failed flush left in the stream's buffer.
    assert code in (2, 120) and text.startswith("leji: [Errno "), (code, text)


# --- the interpreter's exit, and the guards in process ----------------------------------


@EXIT_FLUSH_ON_POSIX
def test_another_write_error_at_the_interpreters_exit_is_reported_in_its_own_words(
    tmp_path: Path,
) -> None:
    """A write error that is not a closed reader, met only at the interpreter's exit
    flush, is reported in the interpreter's own words: the stream is handed back
    first."""
    read_only = tmp_path / "read-only"
    read_only.write_bytes(b"")
    err = tmp_path / "stderr.txt"
    with open(read_only, "rb") as stdout, open(err, "wb") as stderr:
        code = _wait(_child(tmp_path, ["--version"], tmp_path, stdout=stdout, stderr=stderr))
    text = err.read_text(encoding="utf-8")
    assert code == 120
    assert (
        text.startswith("Exception ignored")
        and "_ReaderGuard" not in text
        and "Traceback" not in text
    ), text


class _Failing(io.StringIO):
    def __init__(self, exc: OSError, on: str) -> None:
        super().__init__()
        self._exc, self._on = exc, on

    def write(self, s: str) -> int:
        if self._on == "write":
            raise self._exc
        return super().write(s)

    def flush(self) -> None:
        if self._on == "flush":
            raise self._exc


@pytest.mark.parametrize("on", ["write", "flush"])
def test_a_write_error_that_is_not_a_closed_reader_is_raised(on: str) -> None:
    guard = cli._ReaderGuard(
        _Failing(OSError(errno.ENOSPC, "No space left on device"), on), sys.platform
    )
    with pytest.raises(OSError) as raised:
        guard.write("x")
        guard.flush()
    assert raised.value.errno == errno.ENOSPC and guard.gone is None


def test_windows_reports_a_closed_reader_as_epipe_or_einval() -> None:
    assert cli._reader_gone(BrokenPipeError(errno.EPIPE, "Broken pipe"), "linux")
    assert cli._reader_gone(BrokenPipeError(errno.EPIPE, "Broken pipe"), "win32")
    assert cli._reader_gone(OSError(errno.EINVAL, "Invalid argument"), "win32")
    assert not cli._reader_gone(OSError(errno.EINVAL, "Invalid argument"), "linux")


class _FailingOver(_Failing):
    """As _Failing, on a descriptor, which is what tells the guard the stream's kind."""

    def __init__(self, exc: OSError, on: str, fd: int) -> None:
        super().__init__(exc, on)
        self._fd = fd

    def fileno(self) -> int:
        return self._fd


class _FailingBytes(io.BytesIO):
    def __init__(self, exc: OSError, on: str) -> None:
        super().__init__()
        self._exc, self._on = exc, on

    def write(self, b: bytes) -> int:
        if self._on == "write":
            raise self._exc
        return super().write(b)

    def flush(self) -> None:
        if self._on == "flush":
            raise self._exc


class _OverBytes(io.StringIO):
    """A text stream with a binary stream under it, on one descriptor, as a standard
    stream has."""

    def __init__(self, buffer: io.BytesIO, fd: int) -> None:
        super().__init__()
        self.buffer = buffer
        self._fd = fd

    def fileno(self) -> int:
        return self._fd


@NEEDS_A_UNIX_SOCKET
def test_enotconn_on_a_socket_reads_as_a_reader_that_has_gone() -> None:
    not_connected = OSError(errno.ENOTCONN, "Socket is not connected")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        stream = _FailingOver(not_connected, "write", sock.fileno())
        for platform in ("darwin", "linux", "win32"):
            assert cli._reader_gone(not_connected, platform, stream)


def test_enotconn_on_anything_but_a_socket_is_not_a_reader_that_has_gone(
    tmp_path: Path,
) -> None:
    """On anything but a socket ENOTCONN is a write error like any other, and so it is
    where there is no stream, or its descriptor cannot be read."""
    not_connected = OSError(errno.ENOTCONN, "Socket is not connected")
    with open(tmp_path / "report", "w", encoding="utf-8") as file:
        unreadable = _FailingOver(not_connected, "write", -1)
        for stream in (file, io.StringIO(), unreadable, None):
            for platform in ("darwin", "linux", "win32"):
                assert not cli._reader_gone(not_connected, platform, stream), stream


@NEEDS_A_UNIX_SOCKET
@pytest.mark.parametrize("on", ["write", "flush"])
def test_the_guard_drops_enotconn_on_a_socket_and_keeps_it(on: str) -> None:
    not_connected = OSError(errno.ENOTCONN, "Socket is not connected")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        guard = cli._ReaderGuard(_FailingOver(not_connected, on, sock.fileno()), sys.platform)
        assert guard.write("x") == 1
        guard.flush()
        assert guard.gone is not_connected
        # The binary stream under it keeps the same rule, on the text guard's one gone.
        over = _OverBytes(_FailingBytes(not_connected, on), sock.fileno())
        under = cli._ReaderGuard(over, sys.platform)
        assert under.buffer.write(b"x") == 1
        under.buffer.flush()
        assert under.gone is not_connected


@pytest.mark.parametrize("on", ["write", "flush"])
def test_the_guard_raises_enotconn_on_a_stream_that_is_not_a_socket(
    tmp_path: Path, on: str
) -> None:
    not_connected = OSError(errno.ENOTCONN, "Socket is not connected")
    with open(tmp_path / "report", "wb") as file:
        guard = cli._ReaderGuard(_FailingOver(not_connected, on, file.fileno()), sys.platform)
        with pytest.raises(OSError) as raised:
            guard.write("x")
            guard.flush()
        assert raised.value is not_connected and guard.gone is None
        over = _OverBytes(_FailingBytes(not_connected, on), file.fileno())
        under = cli._ReaderGuard(over, sys.platform)
        with pytest.raises(OSError) as raised:
            under.buffer.write(b"x")
            under.buffer.flush()
        assert raised.value is not_connected and under.gone is None


@NEEDS_A_UNIX_SOCKET
def test_a_stream_socket_nobody_connects_leaves_the_exit_status(tmp_path: Path) -> None:
    """A write to a stream socket nobody connects fails with ENOTCONN, as a write to the
    socket pair a Node program gives a child sometimes does when its reader closes
    early. It reads as a reader that has gone: a report keeps the command's exit status,
    at a flush inside the command and at the closing flush alike, and a run ends at a
    question it cannot show."""
    root = _fixture(tmp_path, False, True)
    asking = tmp_path / "asking"
    asking.mkdir()
    answers = tmp_path / "answers"
    answers.write_text("\n" * 20, encoding="utf-8")
    err = tmp_path / "stderr.txt"

    def run(args: list[str], cwd: Path, **kw: Any) -> tuple[int, str]:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            with pytest.raises(OSError) as refused:
                os.write(sock.fileno(), b"x")
            assert refused.value.errno == errno.ENOTCONN
            with open(err, "wb") as err_file:
                code = _wait(_child(tmp_path, args, cwd, stdout=sock, stderr=err_file, **kw))
        return code, err.read_text(encoding="utf-8")

    assert run(["validate"], root) == (1, "")
    assert run(["--version"], root) == (0, "")
    not_connected = OSError(errno.ENOTCONN, os.strerror(errno.ENOTCONN))
    with open(answers, "rb") as stdin:
        ended = run(["init", "--name", "pipe-fixture"], asking, stdin=stdin)
    assert ended == (2, f"leji: {not_connected}\n")
    assert not (asking / "leji.json").exists(), (
        "the scaffold was written on answers nobody was asked for"
    )


def test_a_question_is_not_answered_once_its_stream_has_lost_its_reader(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    guard = cli._ReaderGuard(
        _Failing(BrokenPipeError(errno.EPIPE, "Broken pipe"), "flush"), sys.platform
    )
    monkeypatch.setattr(sys, "stdout", guard)

    def no_answer(_prompt: str) -> str:
        raise AssertionError("an answer was read to a question that could not be shown")

    monkeypatch.setattr("builtins.input", no_answer)
    with pytest.raises(BrokenPipeError):
        dependency.read_answer("Run it now? [Y/n]: ")


def test_a_question_is_not_written_when_a_standard_stream_is_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """input refuses to read when the process was started without one of its three
    standard streams, before it writes anything, so the question is handed to it
    unwritten and it refuses."""
    prompts: list[str] = []

    def refuse(prompt: str) -> str:
        prompts.append(prompt)
        raise RuntimeError("input(): lost a standard stream")

    monkeypatch.setattr("builtins.input", refuse)
    for missing in ("stdin", "stdout", "stderr"):
        present = {name: io.StringIO() for name in ("stdin", "stdout", "stderr") if name != missing}
        monkeypatch.setattr(sys, missing, None)
        for name, stream in present.items():
            monkeypatch.setattr(sys, name, stream)
        prompts.clear()
        with pytest.raises(RuntimeError):
            dependency.read_answer("Layer name: ")
        assert prompts == ["Layer name: "], f"{missing} missing: input was handed {prompts}"
        written = {name: s.getvalue() for name, s in present.items() if s.getvalue()}
        assert written == {}, f"{missing} missing: the question was written first"


def test_the_hand_offs_failure_line_is_dropped_when_standard_errors_reader_has_gone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from leji import localcli

    def launch(_local: object) -> None:
        print("leji: the repository's own copy could not be started", file=sys.stderr)
        sys.exit(2)

    monkeypatch.setattr(localcli, "resolve_local_cli", lambda *_a: object())
    monkeypatch.setattr(localcli, "launch_local_cli", launch)
    # entry replaces both streams; each is set here, so each is restored however the
    # test ends.
    monkeypatch.setattr(sys, "stdout", io.StringIO())
    monkeypatch.setattr(
        sys, "stderr", _Failing(BrokenPipeError(errno.EPIPE, "Broken pipe"), "write")
    )
    monkeypatch.setattr(sys, "argv", ["leji", "validate"])
    with pytest.raises(SystemExit) as ended:
        cli.entry()
    assert ended.value.code == 2


def test_entry_leaves_a_missing_stream_missing_and_hands_back_the_rest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from leji import localcli

    # No hand-off, whatever repository the suite runs in.
    monkeypatch.setattr(localcli, "resolve_local_cli", lambda *_a: None)
    out = io.StringIO()
    monkeypatch.setattr(sys, "stdout", out)
    monkeypatch.setattr(sys, "stderr", None)
    monkeypatch.setattr(sys, "argv", ["leji", "--version"])
    assert cli.entry() == 0
    assert sys.stdout is out and sys.stderr is None and out.getvalue()


def _raising(ending: BaseException) -> Callable[[list[str]], int]:
    def end(_argv: list[str]) -> int:
        raise ending

    return end


def test_entry_hands_back_the_streams_when_the_command_ends_by_raising(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A command that ends by raising, as a usage error's SystemExit or an interrupt
    does, still has each stream whose reader is there handed back, so a write error the
    interpreter meets at exit is reported in its own words."""
    from leji import localcli

    monkeypatch.setattr(localcli, "resolve_local_cli", lambda *_a: None)
    monkeypatch.setattr(sys, "argv", ["leji", "validate"])
    for ending in (SystemExit(2), KeyboardInterrupt()):
        out, err = io.StringIO(), io.StringIO()
        monkeypatch.setattr(sys, "stdout", out)
        monkeypatch.setattr(sys, "stderr", err)
        monkeypatch.setattr(cli, "main", _raising(ending))
        with pytest.raises(type(ending)):
            cli.entry()
        assert sys.stdout is out and sys.stderr is err, f"after {type(ending).__name__}"
