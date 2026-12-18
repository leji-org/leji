"""Lines of text output, outside the findings printer, that carry text from the repository.

Mirrors packages/sdk/test/repository-lines.test.ts. The checklist of ``leji conformance`` and
the text ``--explain`` adds, the unindexed, dangling and pending lines of ``leji status``, the
row ``leji mounts status`` prints for each mount, and the context root ``leji init`` echoes when
it refuses one carry text taken from the repository. A terminal obeys a control character it is
sent, so each of these writes every control character as a finding's line does, in the form
``--json`` uses, and a line with none prints verbatim. Each case runs the CLI in process on a
temp copy of an example, except those that read the bytes a stream receives, which run it as a
subprocess; the refused root's cases answer ``init``'s prompts, which it reads the root from.
"""

from __future__ import annotations

import dataclasses
import datetime as dt
import io
import itertools
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import pytest
from helpers.copytree import copy_tree

from leji.cli import main
from leji.conformance import conformance_report, render_explain
from leji.export_cmd import build_viewer
from leji.init_cmd import AdoptResult, entering_adopted, init_layer
from leji.manifest import load_manifest
from leji.writeplan import PlanEntry, render_write_plan

REPO_ROOT = Path(__file__).resolve().parents[3]
HOST_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "core-context"
MONOREPO_EXAMPLE = REPO_ROOT / "examples" / "monorepo"

# U+0000 to U+001F, U+007F and U+0080 to U+009F: the characters text output escapes.
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")

# A mount name holding one control character of each kind text output writes.
KINDS = "acme\x1b[2J\tname\nline\x7f\x9bcontext"
MISSING = "docs/domain/mis\x1b[31msing.md"
CATEGORIES = (
    "at least domain or system mapped and populated with at least one intent document, "
    "plus decisions with a real record"
)
INDEX_CURRENT = "a generated context index, current with the tree"
ROUTING = "each mount carries routing metadata: categories, plus topics or requiredWhen"
ROW_TAIL = " @ 7d3f2a19c4e8 \u00b7 present: false \u00b7 pin: unknown"
NO_SOURCE = "   no reachable object store holds the pin (declare a hint, or pass --fetch)"
UNINDEXED = "Unindexed (present, in no category index; reference): 1"
DANGLING = "Dangling index entries (listed but unresolved): 1"
PENDING = "Pending index entries (governed, not yet in the stored index; run `leji index`): 1"
CONTENT_QUALITY = (
    "Content quality (not a conformance gate): run `leji validate --content` for placeholder "
    "and thin-content warnings."
)


def layer(tmp_path: Path, example: Path, name: str = "layer") -> Path:
    dest = tmp_path / name
    copy_tree(example, dest)
    return dest


def edit_manifest(directory: Path, edit: Any) -> None:
    p = directory / "leji.json"
    m = json.loads(p.read_text(encoding="utf-8"))
    edit(m)
    p.write_text(json.dumps(m, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def host_with_mount(
    tmp_path: Path, name: str, drop: tuple[str, ...] = (), dest: str = "layer"
) -> Path:
    """The federated host with its one declared mount renamed to `name`, and `drop` removed
    from the mount."""
    directory = layer(tmp_path, HOST_EXAMPLE, dest)

    def rename(m: dict[str, Any]) -> None:
        mount = m["federation"]["mounts"][0]
        mount["name"] = name
        for key in drop:
            del mount[key]

    edit_manifest(directory, rename)
    return directory


def monorepo_with_entries(tmp_path: Path, entries: list[str | bytes], dest: str = "layer") -> Path:
    """The monorepo example with its domain index written whole, as committed and then
    `entries`. Written whole rather than edited in place, so the edit cannot miss."""
    directory = layer(tmp_path, MONOREPO_EXAMPLE, dest)
    parts = ["# \U0001f4d6 Domain\n```leji-index\n- path: docs/domain/\n".encode()]
    for entry in entries:
        raw = entry if isinstance(entry, bytes) else entry.encode("utf-8")
        parts.append(b"- path: " + raw + b"\n")
    parts.append(b"```\n")
    (directory / "docs" / "context" / "domain.md").write_bytes(b"".join(parts))
    return directory


def write_file(directory: Path, rel: str, text: str) -> None:
    at = directory / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_bytes(text.encode("utf-8"))


def run_cli(capsys: pytest.CaptureFixture[str], argv: list[str]) -> tuple[int, str, list[str]]:
    """The CLI run in process: the text of its standard output, and that text's lines, as a
    terminal shows them."""
    code = main(argv)
    out = capsys.readouterr().out
    return code, out, out.split("\n")[:-1]


def run_subprocess(
    args: list[str], env: dict[str, str], stdin: bytes | None = None, cwd: Path | None = None
) -> subprocess.CompletedProcess[bytes]:
    """The CLI as its own process, its streams as bytes."""
    return subprocess.run(
        [sys.executable, "-m", "leji.cli", *args],
        env={**os.environ, **env},
        input=stdin,
        cwd=cwd,
        capture_output=True,
        check=False,
    )


def with_control(lines: list[str]) -> list[str]:
    """The lines that hold a control character. A line's own ending is not part of it."""
    return [line for line in lines if CONTROL.search(line)]


def line_after(lines: list[str], header: str) -> str | None:
    """The line after the one that reads `header`."""
    assert header in lines, f"a line reads {header!r}"
    at = lines.index(header)
    return lines[at + 1] if at + 1 < len(lines) else None


def written(code: int) -> str:
    """How text output writes one code point from U+0000 to U+009F, as the contract states
    it: the five short forms, a backslash, `u` and four lowercase hexadecimal digits for
    every other control character, and a printable character as it is."""
    if 0x20 <= code < 0x7F:
        return chr(code)
    short = {0x08: "\\b", 0x09: "\\t", 0x0A: "\\n", 0x0C: "\\f", 0x0D: "\\r"}
    return short.get(code, f"\\u{code:04x}")


def test_the_checklist_line_an_index_entry_holding_u001b_prints_as_an_escape(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = monorepo_with_entries(tmp_path, [MISSING])
    _, _, lines = run_cli(capsys, ["conformance", "--root", str(directory)])
    detail = 'entry "docs/domain/mis\\u001b[31msing.md" does not exist'
    assert f"FAIL    [core] {CATEGORIES}: {detail}" in lines, "\n".join(lines)
    # Index currency fails on the same entry, and its line carries the same detail.
    assert f"FAIL    [indexed] {INDEX_CURRENT}: {detail}" in lines, "\n".join(lines)
    assert with_control(lines) == []


def test_the_checklist_line_a_mount_name_holding_a_control_character_of_each_kind_stays_one_line(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    # Without its routing fields the mount fails the routing item, whose line quotes its name.
    directory = host_with_mount(tmp_path, KINDS, ("categories", "topics", "requiredWhen"))
    _, _, lines = run_cli(capsys, ["conformance", "--root", str(directory)])
    want = (
        f"FAIL    [federated] {ROUTING}: "
        'mount "acme\\u001b[2J\\tname\\nline\\u007f\\u009bcontext" '
        "lacks categories and/or topics or requiredWhen"
    )
    assert want in lines, "\n".join(lines)
    # The checklist ends at the first empty line, and holds one line for each item.
    _, out, _ = run_cli(capsys, ["conformance", "--json", "--root", str(directory)])
    assert lines.index("") == len(json.loads(out)["items"])
    assert with_control(lines) == []


def test_the_explanation_a_blockers_detail_prints_as_an_escape_and_the_text_keeps_its_own_lines(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = monorepo_with_entries(tmp_path, [MISSING])
    _, _, lines = run_cli(capsys, ["conformance", "--explain", "--root", str(directory)])
    blocker = f'   - {CATEGORIES}: entry "docs/domain/mis\\u001b[31msing.md" does not exist'
    assert blocker in lines, "\n".join(lines)
    # The explanation's own line feeds still break its lines: its heading stands alone
    # after an empty line, and its blockers follow it up to the next empty line.
    assert 'To reach "core":' in lines, "the explanation names the next level on a line of its own"
    at = lines.index('To reach "core":')
    assert at > 0
    assert lines[at - 1] == ""
    end = lines.index("", at)
    assert blocker in lines[at + 1 : end]
    assert all(line.startswith("   - ") for line in lines[at + 1 : end])
    assert lines[end + 1] == CONTENT_QUALITY
    assert with_control(lines) == []


def test_the_dangling_line_an_index_entry_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = monorepo_with_entries(tmp_path, ["docs/domain/mis\x1b[31m\tsi\x7f\x9bng.md"])
    _, _, lines = run_cli(capsys, ["status", "--root", str(directory)])
    assert line_after(lines, DANGLING) == (
        '  docs/context/domain.md: entry "docs/domain/mis\\u001b[31m\\tsi\\u007f\\u009bng.md" '
        "does not exist"
    )
    assert with_control(lines) == []


def test_the_unindexed_line_a_file_name_holding_u001b_prints_as_an_escape(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = layer(tmp_path, MONOREPO_EXAMPLE)
    try:
        # No category index lists `docs/notes/`, so the file is unindexed.
        write_file(directory, "docs/notes/un\x1b[31mlisted.md", "# Unlisted\n\nA document.\n")
    except OSError:
        # Windows refuses a control character in a file name.
        pytest.skip("this platform refuses U+001B in a file name")
    _, _, lines = run_cli(capsys, ["status", "--root", str(directory)])
    assert line_after(lines, UNINDEXED) == "  docs/notes/un\\u001b[31mlisted.md"
    assert with_control(lines) == []


def test_the_pending_line_a_governed_file_name_holding_u001b_prints_as_an_escape(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = layer(tmp_path, MONOREPO_EXAMPLE)
    try:
        # The domain index lists `docs/domain/`, so the file is governed, and pending until
        # `leji index` runs.
        write_file(directory, "docs/domain/un\x1b[31mlisted.md", "# Unlisted\n\nA document.\n")
    except OSError:
        # Windows refuses a control character in a file name.
        pytest.skip("this platform refuses U+001B in a file name")
    _, _, lines = run_cli(capsys, ["status", "--root", str(directory)])
    assert line_after(lines, PENDING) == "  docs/domain/un\\u001b[31mlisted.md"
    assert with_control(lines) == []


def test_the_mount_row_every_control_character_from_u0000_to_u009f_prints_in_its_escape_form(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    codes = range(0xA0)
    # After them, characters that are not control characters, each written as it is: a
    # no-break space, format characters, the two separators, a byte order mark, U+FFFD,
    # a character beyond U+FFFF, a backslash and a quotation mark.
    rest = '\u00a0\u061c\u200b\u200e\u202e\u2028\u2029\u2066\ufeff\ufffd\U0001f600\\"'
    name = "".join(chr(c) for c in codes) + rest
    directory = host_with_mount(tmp_path, name)
    _, _, lines = run_cli(capsys, ["mounts", "status", "--root", str(directory)])
    assert lines[0] == "".join(written(c) for c in codes) + rest + ROW_TAIL
    # The row and the reason under it: a line feed in the name does not split the row.
    assert len(lines) == 2
    assert lines[1] == NO_SOURCE
    assert with_control(lines) == []


def test_a_line_with_no_control_character_prints_verbatim(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    # The federated host as committed.
    host = layer(tmp_path, HOST_EXAMPLE, "host")
    _, out, _ = run_cli(capsys, ["mounts", "status", "--root", str(host)])
    assert out == f"acme-product-context{ROW_TAIL}\n{NO_SOURCE}\n"

    # The six characters `\u001b`, a backslash, quotation marks, U+00E9, U+200E, U+202E,
    # U+2066 and U+1F600 are not control characters: each is written as it is, and a
    # backslash is not doubled, on the row and on the checklist line that quotes the name.
    name = 'acme\\u001b back\\slash "quote" \u00e9\u200e\u202e\u2066\U0001f600'
    directory = host_with_mount(tmp_path, name, ("categories",), "named")
    _, _, row = run_cli(capsys, ["mounts", "status", "--root", str(directory)])
    assert row[0] == f"{name}{ROW_TAIL}"
    _, _, checklist = run_cli(capsys, ["conformance", "--root", str(directory)])
    want = (
        f'FAIL    [federated] {ROUTING}: mount "{name}" '
        "lacks categories and/or topics or requiredWhen"
    )
    assert want in checklist, "\n".join(checklist)

    # The rejected index path shapes: each dangling line keeps its path as written, the
    # backslash included.
    shapes = monorepo_with_entries(
        tmp_path, ["docs\\bad.md", "/abs/bad.md", "../up/bad.md"], "shapes"
    )
    _, _, lines = run_cli(capsys, ["status", "--root", str(shapes)])
    header = "Dangling index entries (listed but unresolved): 3"
    assert header in lines, "\n".join(lines)
    at = lines.index(header)
    invalid = "(must be a repository-relative POSIX path)"
    assert lines[at + 1 : at + 4] == [
        f'  docs/context/domain.md: line 4: invalid path "docs\\bad.md" {invalid}',
        f'  docs/context/domain.md: line 5: invalid path "/abs/bad.md" {invalid}',
        f'  docs/context/domain.md: line 6: invalid path "../up/bad.md" {invalid}',
    ]


def test_json_is_unchanged_a_control_character_keeps_its_json_form(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = monorepo_with_entries(tmp_path, [MISSING])
    detail = f'entry "{MISSING}" does not exist'

    _, out, _ = run_cli(capsys, ["conformance", "--json", "--root", str(directory)])
    assert "mis\\u001b[31msing.md" in out, "the JSON text holds the escape"
    assert "\x1b" not in out, "the JSON text holds no raw U+001B"
    items = json.loads(out)["items"]
    assert next(i for i in items if i["id"] == "categories").get("detail") == detail

    _, out, _ = run_cli(capsys, ["status", "--json", "--root", str(directory)])
    assert "mis\\u001b[31msing.md" in out, "the JSON text holds the escape"
    assert "\x1b" not in out, "the JSON text holds no raw U+001B"
    assert [d["detail"] for d in json.loads(out)["dangling"]] == [detail]

    kinds = host_with_mount(tmp_path, KINDS, dest="kinds")
    _, out, _ = run_cli(capsys, ["mounts", "status", "--json", "--root", str(kinds)])
    assert "acme\\u001b[2J\\tname\\nline" in out, "the JSON text holds the escapes"
    assert "\x1b" not in out, "the JSON text holds no raw U+001B"
    assert [m["name"] for m in json.loads(out)["mounts"]] == [KINDS]


def test_the_librarys_explanation_is_unchanged_render_explain_returns_a_detail_as_it_is(
    tmp_path: Path,
) -> None:
    # The text the library returns is read by programs as well as people, so it keeps the
    # detail as the report carries it.
    text = render_explain(conformance_report(str(monorepo_with_entries(tmp_path, [MISSING]))))
    assert f'   - {CATEGORIES}: entry "{MISSING}" does not exist' in text, text


def test_a_byte_that_is_not_utf8_from_a_files_name_prints_as_ufffd(tmp_path: Path) -> None:
    # Under UTF-8 mode a file name's byte that is not UTF-8 arrives as a lone surrogate, and
    # standard output would take it back to that byte, a terminal control from 0x80 to 0x9F.
    directory = layer(tmp_path, MONOREPO_EXAMPLE)
    notes = os.fsencode(directory / "docs" / "notes")
    try:
        os.makedirs(notes, exist_ok=True)
        with open(notes + b"/un\x9b[31mlisted.md", "wb") as f:
            f.write(b"# Unlisted\n\nA document.\n")
    except (OSError, UnicodeDecodeError):
        # macOS refuses a file name that is not UTF-8 with OSError. On Windows, Python
        # decodes a bytes path as UTF-8 before the system sees it, and raises
        # UnicodeDecodeError.
        pytest.skip("a file name that is not UTF-8 cannot be created on this platform")
    out = run_subprocess(["status", "--root", str(directory)], {"PYTHONUTF8": "1"}).stdout
    assert b"  docs/notes/un\xef\xbf\xbd[31mlisted.md" + os.linesep.encode() in out
    assert not re.search(r"[\x80-\x9f]", out.decode("utf-8"))


def test_the_lines_are_utf8_on_a_standard_output_in_another_encoding(tmp_path: Path) -> None:
    # In cp1252, U+203A, U+20AC and U+2014 encode to the bytes 0x9B, 0x80 and 0x97, which a
    # terminal reads as controls, and U+00B7 to 0xB7. These lines are written as UTF-8
    # whatever the encoding, each ended as the lines around it are.
    env = {"PYTHONIOENCODING": "cp1252", "PYTHONUTF8": "0"}
    name = "a\u203ab\u20acc\u2014d"
    host = host_with_mount(tmp_path, name)
    out = run_subprocess(["mounts", "status", "--root", str(host)], env).stdout
    assert f"{name}{ROW_TAIL}{os.linesep}".encode() in out
    assert not re.search(r"[\x80-\x9f]", out.decode("utf-8"))

    entry = "docs/domain/mis\u203a2Jsing.md"
    directory = monorepo_with_entries(tmp_path, [entry], "monorepo")
    out = run_subprocess(["conformance", "--explain", "--root", str(directory)], env).stdout
    # Every byte from 0x80 to 0x9F stands inside a UTF-8 sequence.
    text = out.decode("utf-8")
    assert f'   - {CATEGORIES}: entry "{entry}" does not exist' in text.split(os.linesep)
    assert not re.search(r"[\x80-\x9f]", text)


# --- the context root `leji init` refuses ---


def _init_in_new_dir(
    parent: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    root: str,
    flags: tuple[str, ...] = (),
) -> tuple[int, str, bool]:
    """``leji init`` into a directory that does not exist yet, the context root answered
    at the prompt: the exit code, stderr, and whether the directory was created."""
    dir_ = parent / "repo"
    answers = iter(
        [
            "demo-context",
            "A demo context layer.",
            root,
            "Jo",
            "jo@acme.example",
            "y",
            "y",
            "y",
            "y",
            "y",
        ]
    )
    monkeypatch.setattr("builtins.input", lambda _prompt: next(answers))
    code = main(["init", "--dir", str(dir_), *flags])
    return code, capsys.readouterr().err, dir_.exists()


def test_the_root_echo_a_refused_context_root_prints_its_control_characters_as_escapes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    tail = (
        " is not a path a leji-index entry can name: "
        'an entry\'s path ends at a "#" that follows a space or a tab'
    )
    # The root is echoed in JSON's form, which already writes U+0000 to U+001F as escapes;
    # U+007F and U+0080 to U+009F take the same form. U+202E is a format character, not a
    # control character, and is written as it is.
    rows: list[tuple[str, tuple[str, ...], str]] = [
        ("ctx\x7f\x9b\u202e #1", (), '"ctx\\u007f\\u009b\u202e #1/"'),
        ("ctx\x7f\x9b\u202e #1", ("--json",), '"ctx\\u007f\\u009b\u202e #1/"'),
        ("c\x1b[2Jt\x85x #1", (), '"c\\u001b[2Jt\\u0085x #1/"'),
    ]
    for i, (root, flags, quoted) in enumerate(rows):
        label = repr((root, *flags))
        code, err, created = _init_in_new_dir(tmp_path / str(i), monkeypatch, capsys, root, flags)
        assert err == f"leji: context root {quoted}{tail}\n", label
        assert code == 2, label
        assert not CONTROL.search(err[:-1]), label
        assert not created, label

    # A byte of the answer that is not UTF-8 arrives as a lone surrogate under UTF-8 mode,
    # which standard error would write as the six characters of its escape; it is U+FFFD,
    # as the other two CLIs write it.
    parent = tmp_path / "bytes"
    parent.mkdir()
    answers = [b"demo-context", b"A demo context layer.", b"ctx\x9b #1", b"Jo", b"jo@acme.example"]
    stdin = b"\n".join([*answers, b"y", b"y", b"y", b"y", b"y"]) + b"\n"
    args = ["init", "--dir", str(parent / "repo")]
    result = run_subprocess(args, {"PYTHONUTF8": "1"}, stdin=stdin, cwd=parent)
    want = f'leji: context root "ctx\ufffd #1/"{tail}{os.linesep}'.encode()
    assert result.stderr == want
    assert b"\\udc9b" not in result.stderr
    assert result.returncode == 2
    assert not (parent / "repo").exists()


# --- `leji start` and `leji doctor` on a terminal ---

HOOKS_PATH = "git\x1b[31mhooks\x7f\x9b"


class _Terminal(io.StringIO):
    """Stdin reporting a terminal, each line it gives the answer `answer`."""

    def __init__(self, answer: str = "") -> None:
        super().__init__(f"{answer}\n" * 16)

    def isatty(self) -> bool:
        return True


class _TerminalOut(io.TextIOWrapper):
    """Stdout reporting a terminal, over bytes in the encoding given."""

    def isatty(self) -> bool:
        return True


def start_layer(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    hooks_path: str,
    boot_name: str | None = None,
    hosts: dict[str, str] | None = None,
) -> Path:
    """The monorepo example in a git repository of its own, its hooks path set, its boot
    profile renamed to `boot_name` when one is given, and a PATH of git and the stub hosts
    given, each a `sh` script with that body."""
    directory = layer(tmp_path, MONOREPO_EXAMPLE, "start")
    if boot_name is not None:
        edit_manifest(directory, lambda m: m.update(bootProfilePath=boot_name))
        (directory / "docs" / "boot-profile.md").rename(directory / boot_name)
    git = lambda *a: subprocess.run(["git", *a], cwd=directory, check=True, capture_output=True)
    git("init", "-q")
    git("config", "core.hooksPath", hooks_path)
    stubs = tmp_path / "path"
    stubs.mkdir()
    for name, body in (hosts or {}).items():
        (stubs / name).write_text(f"#!/bin/sh\n{body}\n")
        (stubs / name).chmod(0o755)
    (stubs / "git").symlink_to(shutil.which("git") or "/usr/bin/git")
    monkeypatch.setenv("PATH", str(stubs))
    monkeypatch.setenv("HOME", str(tmp_path))
    return directory


def recording_host(log: Path) -> dict[str, str]:
    """The one host: it reports the server registered, so nothing is offered, and records
    how many arguments each launch was given and the first of them."""
    return {"claude": f'[ "$1" = mcp ] && exit 0\nprintf \'%s|%s\\n\' "$#" "$1" >> \'{log}\''}


def test_the_launch_line_a_boot_profile_named_with_control_characters_prints_them_as_escapes_and_the_agent_is_given_the_name_as_it_is(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    name = "docs/boot\x7f\x9b$x-profile.md"
    log = tmp_path / "launches"
    directory = start_layer(tmp_path, monkeypatch, "githooks", name, recording_host(log))
    monkeypatch.setattr(sys, "stdin", _Terminal())
    code, out, lines = run_cli(capsys, ["start", "--root", str(directory)])
    assert code == 0, out
    shown = (
        '"Read ./docs/boot\\u007f\\u009b`$x-profile.md, follow it, and tell me when you\'re ready."'
        if sys.platform == "win32"
        else "'Read ./docs/boot\\u007f\\u009b$x-profile.md, follow it, and tell me when you'\\''re ready.'"
    )
    assert f"Starting Claude Code: claude {shown}" in lines, out
    assert with_control(lines) == []
    assert log.read_text() == f"1|Read ./{name}, follow it, and tell me when you're ready.\n"


def test_the_setup_rows_with_color_on_the_status_words_keep_their_color_and_nothing_else_is_styled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = start_layer(tmp_path, monkeypatch, HOOKS_PATH)
    monkeypatch.delenv("NO_COLOR", raising=False)
    monkeypatch.setenv("TERM", "xterm")
    stdout = _TerminalOut(io.BytesIO(), encoding="utf-8")
    monkeypatch.setattr(sys, "stdout", stdout)
    code = main(["doctor", "--root", str(directory)])
    stdout.flush()
    out = stdout.buffer.getvalue().decode("utf-8")
    assert code == 1, out
    assert "no leji block in git\\u001b[31mhooks\\u007f\\u009b/pre-commit" in out, out
    assert len(re.findall("\x1b\\[(?:32|33|36|2)m(?:ok|you|team|n/a)\x1b\\[0m", out)) == 4, out
    assert out.count("\x1b") == 8, "the status words hold every U+001B"


# --- python: lines the encoding of standard output cannot write ---


def test_python_a_launch_line_the_encoding_of_standard_output_cannot_write_is_printed_and_the_agent_starts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    name = "docs/b\u00f6ot.md"
    log = tmp_path / "launches"
    directory = start_layer(tmp_path, monkeypatch, "githooks", name, recording_host(log))
    monkeypatch.setattr(sys, "stdin", _Terminal())
    stdout = io.TextIOWrapper(io.BytesIO(), encoding="ascii")
    monkeypatch.setattr(sys, "stdout", stdout)
    code = main(["start", "--root", str(directory)])
    stdout.flush()
    assert (code, log.exists()) == (0, True), "the exit status, and whether the agent started"
    prompt = f"Read ./{name}, follow it, and tell me when you're ready."
    assert f'Starting Claude Code: claude "{prompt}"\n'.encode() in stdout.buffer.getvalue()
    assert log.read_text() == f"1|{prompt}\n", "the agent started once"


def test_python_a_hook_written_line_the_encoding_of_standard_output_cannot_write_is_printed_and_the_run_goes_on(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    hooks = ".git/h\u00f6oks"
    log = tmp_path / "launches"
    directory = start_layer(tmp_path, monkeypatch, hooks, hosts=recording_host(log))
    monkeypatch.setattr(sys, "stdin", _Terminal("y"))
    stdout = io.TextIOWrapper(io.BytesIO(), encoding="ascii")
    monkeypatch.setattr(sys, "stdout", stdout)
    code = main(["start", "--root", str(directory)])
    stdout.flush()
    written = stdout.buffer.getvalue()
    assert (directory / hooks / "pre-commit").is_file(), "the hook was written"
    assert (code, log.exists()) == (0, True), "the exit status, and whether the agent started"
    wrote = f"Wrote {hooks}/pre-commit; it runs before every commit in this clone.\n".encode()
    assert wrote in written, written
    assert written.index(wrote) < written.index(b"Starting Claude Code: claude ")
    prompt = "Read ./docs/boot-profile.md, follow it, and tell me when you're ready."
    assert log.read_text() == f"1|{prompt}\n", "the agent started once"


# --- the other lines of text output that carry text from the repository ---
#
# The error line that ends a command, and the lines of `mounts hydrate`, `mounts locate`,
# `status`, `freshness`, `route`, `index`, `agent`, `adopt`, `ci` and `export` that name a
# path, a manifest value, frontmatter text or git's configuration. Each writes its control
# characters in the form above, on standard output and standard error alike. The TypeScript
# and Go test files carry the same cases under the same names.

# A value read from a manifest, frontmatter, git's configuration or a URL.
VALUE = "\x1b[2J\x7f\x9b"
VALUE_SHOWN = "\\u001b[2J\\u007f\\u009b"
# Part of a name that must exist on disk: every platform the suites run on accepts it.
DISK = "\x7f\x9b"
DISK_SHOWN = "\\u007f\\u009b"
COMMIT = ("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q")


def _disk_names() -> list[str]:
    """The disk fixture, and with U+001B added where this platform accepts that in a name."""
    with tempfile.TemporaryDirectory() as probe:
        try:
            (Path(probe) / f"probe\x1b{DISK}").write_bytes(b"")
        except OSError:
            return [DISK]
    return [DISK, f"\x1b{DISK}"]


DISK_NAMES = _disk_names()
_FRESH = itertools.count()


def shown(text: str) -> str:
    """Text as a line of text output writes it."""
    return "".join(written(ord(c)) if ord(c) < 0xA0 else c for c in text)


def fresh(tmp_path: Path, example: Path = MONOREPO_EXAMPLE) -> Path:
    """A copy of the example under a name no other copy in the test takes."""
    return layer(tmp_path, example, f"fresh-{next(_FRESH)}")


def git_in(directory: Path, *args: str, stdin: bytes | None = None) -> bytes:
    return subprocess.run(
        ["git", *args], cwd=directory, input=stdin, capture_output=True, check=True
    ).stdout


@dataclasses.dataclass
class Both:
    code: int
    stdout: str
    stderr: str
    lines: list[str]
    err_lines: list[str]


def run_both(capsys: pytest.CaptureFixture[str], argv: list[str]) -> Both:
    """The CLI run in process with both streams captured, each as text and as the lines a
    terminal shows."""
    code = main(argv)
    out, err = capsys.readouterr()
    return Both(code, out, err, out.split("\n")[:-1], err.split("\n")[:-1])


def assert_no_control(r: Both) -> None:
    """No line of either stream holds a control character."""
    assert with_control(r.lines) == [], r.stdout
    assert with_control(r.err_lines) == [], r.stderr


def dist_through_link(tmp_path: Path, name: str, files: list[str]) -> Path | None:
    """The monorepo example whose `.leji/dist` is a link to the directory `name` at the
    root, holding `files`; None where this platform cannot make the link."""
    directory = fresh(tmp_path)
    try:
        (directory / name).mkdir()
    except OSError:
        return None
    for file in files:
        (directory / name / file).write_bytes(b"kept\n")
    (directory / ".leji").mkdir(parents=True, exist_ok=True)
    try:
        (directory / ".leji" / "dist").symlink_to(Path("..") / name, target_is_directory=True)
    except OSError:
        return None
    return directory


def monorepo_with_stored_entry(tmp_path: Path, entry_path: str, ascii_only: bool = False) -> Path:
    """The monorepo example with one more entry in its stored index, at `entry_path`."""
    directory = fresh(tmp_path)
    at = directory / "docs" / "context-index.json"
    index = json.loads(at.read_text(encoding="utf-8"))
    index["entries"].append(
        {
            "id": "gone",
            "path": entry_path,
            "title": "Gone",
            "category": "domain",
            "kind": "intent",
            "lastModified": "2026-06-17",
            "contentHash": "sha256:0000000000000000",
        }
    )
    text = json.dumps(index, indent=2, ensure_ascii=ascii_only) + "\n"
    at.write_bytes(text.encode("utf-8"))
    return directory


def committed_layer(tmp_path: Path) -> Path:
    """The monorepo example in a git repository of its own, with its first commit."""
    directory = fresh(tmp_path)
    git_in(directory, "init", "-q")
    git_in(directory, "add", "-A")
    git_in(directory, *COMMIT, "-m", "seed")
    return directory


def layer_under_root(tmp_path: Path, root_name: str) -> Path:
    """The monorepo example with its context root moved to `root_name`, every path that
    names it rewritten, and a `CLAUDE.md` that does not redirect to the boot profile."""
    directory = fresh(tmp_path)
    if root_name != "docs":
        (directory / "docs").rename(directory / root_name)
    for rel in (
        "leji.json",
        "context-index.json",
        "context/domain.md",
        "context/system.md",
        "context/decisions.md",
    ):
        at = directory / rel if rel == "leji.json" else directory / root_name / rel
        # JSON text takes the name in its own escaped form.
        name = (
            json.dumps(root_name, ensure_ascii=False)[1:-1] if rel.endswith(".json") else root_name
        )
        text = at.read_bytes().decode("utf-8").replace("docs/", f"{name}/")
        at.write_bytes(text.encode("utf-8"))
    (directory / "CLAUDE.md").write_bytes(b"# Notes\n\nPost to the ledger only.\n")
    return directory


def test_the_error_line_a_message_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = dist_through_link(tmp_path, f"out{DISK}dir", ["kept.txt"])
    if directory is None:
        pytest.skip("this platform cannot make a symbolic link")
    for flags in ([], ["--json"]):
        r = run_both(capsys, ["export", *flags, "--root", str(directory)])
        assert r.stderr == (
            f'leji: refusing to build the viewer into "out{DISK_SHOWN}dir": the target exists '
            "and is neither empty nor a previous viewer export; remove it or pick another --out\n"
        ), flags
        assert r.stdout == "", flags
        assert r.code == 2, flags
        assert_no_control(r)


def test_the_hydrate_row_a_mount_name_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    r = run_both(capsys, ["mounts", "hydrate", "--root", str(host_with_mount(tmp_path, KINDS))])
    assert r.lines[0] == (
        "unavailable acme\\u001b[2J\\tname\\nline\\u007f\\u009bcontext: no reachable object "
        "store holds the pin (declare a hint, or pass --fetch)"
    )
    assert r.code == 0
    assert_no_control(r)


def test_the_locate_lines_a_mount_name_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    host = host_with_mount(tmp_path, KINDS)
    r = run_both(capsys, ["mounts", "locate", KINDS, "--root", str(host)])
    assert r.lines[0] == f"name: {shown(KINDS)}"
    assert "path: (not hydrated)" in r.lines, r.stdout
    assert r.code == 1
    assert_no_control(r)


def test_the_stale_line_a_stored_index_entry_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = monorepo_with_stored_entry(tmp_path, f"docs/domain/go{VALUE}ne.md")
    r = run_both(capsys, ["status", "--root", str(directory)])
    header = "Stale index entries (in stored index, no longer resolved): 1"
    assert line_after(r.lines, header) == f"  docs/domain/go{VALUE_SHOWN}ne.md"
    assert r.code == 0
    assert_no_control(r)


def test_the_shadowed_and_skipped_lines_a_path_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    for i, name in enumerate(DISK_NAMES):
        sub = f"docs/domain/di{name}r"
        directory = monorepo_with_entries(tmp_path, [f"{sub}/", f"{sub}/a.md"], f"entries-{i}")
        write_file(directory, f"{sub}/README.md", "# Readme\n")
        write_file(directory, f"{sub}/a.md", "# A\n\nA document.\n")
        r = run_both(capsys, ["status", "--root", str(directory)])
        shadowed = "Shadowed selectors (fully displaced by more-specific ones): 1"
        assert line_after(r.lines, shadowed) == f"  docs/context/domain.md: {shown(sub)}/", name
        skipped = (
            "READMEs skipped by directory expansion (govern with an explicit entry, or leave as "
            "reference): 1"
        )
        assert line_after(r.lines, skipped) == f"  docs/context/domain.md: {shown(sub)}/README.md"
        assert r.code == 0, name
        assert_no_control(r)


def test_the_projection_line_a_committed_path_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    # A path that is not UTF-8 is committed through git's index, so no platform is asked to
    # hold the name on disk; the projection is judged against the commit.
    directory = committed_layer(tmp_path)
    blob = git_in(directory, "hash-object", "-w", "--stdin", stdin=b"# X\n").decode().strip()
    raw = b"docs/domain/x\x1b[2J\x9b.md"
    git_in(
        directory,
        "update-index",
        "-z",
        "--index-info",
        stdin=f"100644 {blob}\t".encode() + raw + b"\x00",
    )
    git_in(directory, *COMMIT, "-m", "x")
    head = git_in(directory, "rev-parse", "HEAD").decode().strip()
    r = run_both(capsys, ["status", "--root", str(directory)])
    assert (
        f"Projection (as a mounted sibling, at {head[:12]}): FAILS: non-UTF-8 path in the "
        "pinned tree: docs/domain/x\\u001b[2J�.md"
    ) in r.lines, r.stdout
    assert_no_control(r)


def test_the_upcoming_line_a_document_path_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    date = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=7)).date().isoformat()
    for name in DISK_NAMES:
        directory = fresh(tmp_path)
        rel = f"docs/domain/up{name}coming.md"
        write_file(
            directory,
            rel,
            f"---\nsummary: Upcoming.\nfreshness:\n  reviewAfter: {date}\n---\n\n"
            "# Upcoming\n\nA document.\n",
        )
        r = run_both(capsys, ["freshness", "--root", str(directory)])
        assert f"upcoming {shown(rel)}: review after {date}" in r.lines, r.stdout
        assert r.code == 0, name
        assert_no_control(r)


def routed_host(tmp_path: Path, doc_rel: str) -> Path:
    """The federated host with its mount named `KINDS`, its decision record's `id` holding
    the value fixture, and a domain document at `doc_rel`."""
    directory = host_with_mount(tmp_path, KINDS, dest=f"routed-{next(_FRESH)}")
    record = directory / "docs" / "decisions" / "0001-adopt-leji.md"
    text = re.sub(
        r"^id: .*$",
        lambda _m: 'id: "adopt\\u001b[2J\\u007f\\u009bleji"',
        record.read_bytes().decode("utf-8"),
        count=1,
        flags=re.MULTILINE,
    )
    record.write_bytes(text.encode("utf-8"))
    write_file(directory, doc_rel, "---\nsummary: A note.\n---\n\n# Note\n\nA document.\n")
    return directory


def test_the_route_lines_paths_a_decisions_id_and_a_mount_name_holding_control_characters_print_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    for name in DISK_NAMES:
        doc = f"docs/domain/no{name}te.md"
        directory = routed_host(tmp_path, doc)
        argv = ["route", "--categories", "domain,governance", "--root", str(directory)]
        r = run_both(capsys, argv)
        assert f"   {shown(doc)} [domain]" in r.lines, r.stdout
        assert f"   adopt{VALUE_SHOWN}leji [accepted] (category)" in r.lines, r.stdout
        assert f"   {shown(KINDS)} @ 7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1" in r.lines, r.stdout
        assert r.code == 0, name
        assert_no_control(r)


def test_the_summary_line_an_index_path_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    for name in DISK_NAMES:
        directory = fresh(tmp_path)
        rel = f"docs/x{name}context-index.json"
        edit_manifest(directory, lambda m, rel=rel: m["machine"].update(indexPath=rel))
        r = run_both(capsys, ["index", "--root", str(directory)])
        entries = len(json.loads((directory / rel).read_text(encoding="utf-8"))["entries"])
        want = f"ok (0 errors, 0 warnings; written: {shown(rel)}, entries: {entries})"
        assert want in r.lines, r.stdout
        assert r.code == 0, name
        assert_no_control(r)


def test_the_agent_lines_a_profile_path_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    for name in DISK_NAMES:
        directory = fresh(tmp_path)
        profiles = f"docs/ag{name}ents/"
        edit_manifest(directory, lambda m, p=profiles: m["machine"].update(agentProfilesPath=p))
        r = run_both(capsys, ["agent", "--name", "reviewer", "--root", str(directory)])
        assert r.lines[0] == f"Wrote {shown(profiles)}reviewer.md"
        assert r.code == 0, name
        assert_no_control(r)


def test_the_adopt_lines_a_context_root_and_a_boot_profile_path_holding_control_characters_print_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    for name in DISK_NAMES:
        # The same run over a context root named `docs` gives every line; the fixture's run
        # gives the same lines with the root written as text output writes it.
        root = f"do{name}cs"
        for flags in (["--dry-run"], []):
            plain_dir = layer_under_root(tmp_path, "docs")
            plain = run_both(capsys, ["adopt", "--wire-adapters", *flags, "--dir", str(plain_dir)])
            directory = layer_under_root(tmp_path, root)
            r = run_both(capsys, ["adopt", "--wire-adapters", *flags, "--dir", str(directory)])
            assert r.lines == [line.replace("docs/", f"{shown(root)}/") for line in plain.lines]
            if not flags:
                wired = f"Wired CLAUDE.md to redirect to {shown(root)}/boot-profile.md."
                assert wired in r.lines, r.stdout
            assert r.code == plain.code, flags
            assert_no_control(r)


def git_layer(tmp_path: Path, hooks_path: str) -> Path:
    """The monorepo example in a git repository, its hooks path `hooks_path`."""
    directory = fresh(tmp_path)
    git_in(directory, "init", "-q")
    git_in(directory, "config", "core.hooksPath", hooks_path)
    return directory


def test_the_hook_lines_a_hooks_path_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    plain = run_both(capsys, ["ci", "--hooks", "--root", str(git_layer(tmp_path, "hookdir"))])
    for name in DISK_NAMES:
        directory = git_layer(tmp_path, f"hook{name}dir")
        r = run_both(capsys, ["ci", "--hooks", "--root", str(directory)])
        assert r.lines == [line.replace("hookdir", f"hook{shown(name)}dir") for line in plain.lines]
        assert f"hook{shown(name)}dir" in r.lines[0], r.stdout
        assert r.code == 0, name
        assert_no_control(r)


def layer_with_origin(tmp_path: Path, url: str) -> Path:
    """The monorepo example in a git repository whose origin remote is `url`."""
    directory = fresh(tmp_path)
    git_in(directory, "init", "-q")
    git_in(directory, "remote", "add", "origin", url)
    return directory


def test_the_origin_line_an_origin_url_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = layer_with_origin(tmp_path, f"https://github.com/acme/{VALUE}.git")
    r = run_both(capsys, ["ci", "--root", str(directory)])
    assert r.lines[0] == (
        f"No --provider given; origin remote (https://github.com/acme/{VALUE_SHOWN}.git) → github."
    )
    assert list((directory / ".github" / "workflows").iterdir()), "the workflow is written"
    assert r.code == 0
    assert_no_control(r)


def test_the_export_line_an_output_reached_through_a_link_prints_the_link_targets_name_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = dist_through_link(tmp_path, f"out{DISK}dir", [])
    if directory is None:
        pytest.skip("this platform cannot make a symbolic link")
    r = run_both(capsys, ["export", "--root", str(directory)])
    assert r.lines[0] == f"Exported the static viewer to out{DISK_SHOWN}dir/"
    assert r.code == 0
    assert_no_control(r)
    as_json = run_both(capsys, ["export", "--json", "--root", str(directory)])
    assert json.loads(as_json.stdout)["out"] == f"out{DISK}dir"
    assert as_json.code == 0


def link_into_work(tmp_path: Path, link_rel: str) -> Path | None:
    """The monorepo example with a link at `link_rel` to a file under `.leji/work/`; None
    where this platform cannot make the link."""
    directory = fresh(tmp_path)
    write_file(directory, ".leji/work/private.md", "# Private\n\nA working note.\n")
    at = directory / link_rel
    target = directory / ".leji" / "work" / "private.md"
    try:
        at.symlink_to(os.path.relpath(target, at.parent))
    except OSError:
        return None
    return directory


def test_the_skipped_line_a_content_path_holding_control_characters_prints_them_as_escapes(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    for name in DISK_NAMES:
        directory = link_into_work(tmp_path, f"docs/li{name}nk.md")
        if directory is None:
            pytest.skip("this platform cannot make a symbolic link")
        r = run_both(capsys, ["export", "--root", str(directory)])
        # The line names the source by its path under the context root.
        want = f"skipped li{shown(name)}nk.md: resolves into .leji/work (private); not served or exported"
        assert want in r.err_lines, r.stderr
        assert r.code == 0, name
        assert_no_control(r)


def identity_repository(tmp_path: Path, name: str, email: str | None) -> Path:
    """A fresh repository with one commit, its own configuration's `user.name` set to
    `name` and `user.email` to `email` when one is given."""
    directory = tmp_path / f"identity-{next(_FRESH)}" / "repo"
    directory.mkdir(parents=True)
    git_in(directory, "init", "-q")
    git_in(directory, "config", "user.name", name)
    if email is not None:
        git_in(directory, "config", "user.email", email)
    (directory / "README.md").write_bytes(b"# Repo\n")
    git_in(directory, "add", "-A")
    git_in(directory, *COMMIT, "-m", "seed")
    return directory


def test_the_init_questions_a_git_identity_holding_control_characters_is_shown_as_escapes(
    tmp_path: Path,
) -> None:
    directory = identity_repository(tmp_path, VALUE, VALUE)
    # Run inside the repository, whose own configuration git reads for the defaults. Every
    # question takes its default.
    args = ["init", "--dir", str(directory)]
    result = run_subprocess(args, {"PYTHONUTF8": "1"}, stdin=b"\n" * 12, cwd=directory)
    stdout = result.stdout.decode("utf-8")
    assert f"Primary owner (name) ({VALUE_SHOWN}): " in stdout, stdout
    assert f"Primary owner (contact) ({VALUE_SHOWN}): " in stdout, stdout
    assert with_control(re.split(r"\r?\n", stdout)) == []
    owner = json.loads((directory / "leji.json").read_text(encoding="utf-8"))["owners"]["primary"]
    assert owner == {"name": VALUE, "contact": VALUE}
    assert result.returncode == 0, result.stderr


def test_the_agent_refusal_a_profile_path_holding_control_characters_is_named_as_escapes_in_the_same_forms(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    outside = tmp_path / "outside" / "outside.md"
    outside.parent.mkdir()
    outside.write_bytes(b"# Outside\n")
    # The value fixture, or the disk fixture where this platform refuses U+001B in a name.
    for part in (VALUE, DISK):
        directory = fresh(tmp_path)
        profiles = f"docs/ag{part}ents/"
        try:
            (directory / profiles).mkdir()
            break
        except OSError:
            continue
    edit_manifest(directory, lambda m: m["machine"].update(agentProfilesPath=profiles))
    try:
        (directory / profiles / "reviewer.md").symlink_to(outside)
    except OSError:
        pytest.skip("this platform cannot make a symbolic link")
    manifest = (directory / "leji.json").read_bytes()
    for flags in ([], ["--json"]):
        argv = ["agent", "--name", "reviewer", *flags, "--root", str(directory)]
        r = run_both(capsys, argv)
        assert r.stderr == (
            "leji: refusing to write through a symlink that escapes the target: "
            f'"{shown(profiles)}reviewer.md"\n'
        ), (profiles, flags)
        assert r.stdout == "", flags
        assert r.code == 2, flags
        assert_no_control(r)
        assert outside.read_bytes() == b"# Outside\n"
        assert (directory / "leji.json").read_bytes() == manifest


# --- what stays as it is ---


def strings(value: object) -> list[str]:
    """Every string a JSON document holds, at any depth."""
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for v in value.values() for s in strings(v)]
    if isinstance(value, list):
        return [s for v in value for s in strings(v)]
    return []


def test_json_is_unchanged_for_each_of_these_commands(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    date = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=7)).date().isoformat()
    freshness = fresh(tmp_path)
    write_file(
        freshness,
        f"docs/domain/up{DISK}coming.md",
        f"---\nsummary: U.\nfreshness:\n  reviewAfter: {date}\n---\n\n# U\n\nA document.\n",
    )
    index = fresh(tmp_path)
    edit_manifest(index, lambda m: m["machine"].update(indexPath=f"docs/x{DISK}context-index.json"))
    agent = fresh(tmp_path)
    edit_manifest(agent, lambda m: m["machine"].update(agentProfilesPath=f"docs/ag{DISK}ents/"))
    stale = monorepo_with_stored_entry(tmp_path, f"docs/domain/go{VALUE}ne.md")
    hydrate = host_with_mount(tmp_path, KINDS, dest="json-hydrate")
    locate = host_with_mount(tmp_path, KINDS, dest="json-locate")
    routed = routed_host(tmp_path, f"docs/domain/no{DISK}te.md")
    cases: list[tuple[str, list[str], str, int]] = [
        ("hydrate", ["mounts", "hydrate", "--root", str(hydrate)], KINDS, 0),
        ("locate", ["mounts", "locate", KINDS, "--root", str(locate)], KINDS, 1),
        ("status", ["status", "--root", str(stale)], f"docs/domain/go{VALUE}ne.md", 0),
        (
            "route",
            ["route", "--categories", "domain,governance", "--root", str(routed)],
            f"adopt{VALUE}leji",
            0,
        ),
        (
            "ci --hooks",
            ["ci", "--hooks", "--root", str(git_layer(tmp_path, f"hook{DISK}dir"))],
            f"hook{DISK}dir",
            0,
        ),
        (
            "adopt",
            ["adopt", "--wire-adapters", "--dir", str(layer_under_root(tmp_path, f"do{DISK}cs"))],
            f"do{DISK}cs/",
            0,
        ),
        ("freshness", ["freshness", "--root", str(freshness)], f"up{DISK}coming", 0),
        ("index", ["index", "--root", str(index)], f"x{DISK}context", 0),
        ("agent", ["agent", "--name", "reviewer", "--root", str(agent)], f"ag{DISK}ents", 0),
    ]
    exported = dist_through_link(tmp_path, f"out{DISK}dir", [])
    if exported is not None:
        cases.append(("export", ["export", "--root", str(exported)], f"out{DISK}dir", 0))
    for label, args, holds, code in cases:
        r = run_both(capsys, [*args, "--json"])
        doc = json.loads(r.stdout)
        assert any(holds in s for s in strings(doc)), f"{label}: the document holds {holds!r}"
        assert r.code == code, label


def test_the_librarys_plan_and_closing_text_are_unchanged_render_write_plan_and_entering_adopted_return_a_path_as_it_is(
    tmp_path: Path,
) -> None:
    rel = f"do{VALUE}cs/governance/CLAUDE.md"
    plan = render_write_plan([PlanEntry(rel=rel, status="create")])
    assert f"   create      {rel}" in plan.split("\n"), plan
    manifest = load_manifest(str(layer_under_root(tmp_path, f"do{DISK}cs"))).manifest
    assert manifest is not None
    result = AdoptResult(
        manifest={**manifest, "bootProfilePath": f"do{VALUE}cs/boot-profile.md"},
        wired_only=True,
        wired=[f"CLAU{VALUE}DE.md"],
        migrated=[],
    )
    wired = f"Wired CLAU{VALUE}DE.md to redirect to do{VALUE}cs/boot-profile.md."
    assert wired in entering_adopted(result).split("\n")


def test_the_closing_text_keeps_its_own_lines(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    plain_dir = layer_under_root(tmp_path, "docs")
    plain = run_both(capsys, ["adopt", "--wire-adapters", "--dir", str(plain_dir)])
    directory = layer_under_root(tmp_path, f"do{DISK}cs")
    r = run_both(capsys, ["adopt", "--wire-adapters", "--dir", str(directory)])

    def closing(lines: list[str]) -> list[str]:
        return lines[next(i for i, line in enumerate(lines) if line.startswith("Wired ")) :]

    assert len(closing(plain.lines)) > 1, plain.stdout
    assert len(closing(r.lines)) == len(closing(plain.lines)), r.stdout


def test_the_export_and_init_called_with_no_line_printer_or_question_form_write_as_before(
    capsys: pytest.CaptureFixture[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = link_into_work(tmp_path, f"docs/li{DISK}nk.md")
    if directory is None:
        pytest.skip("this platform cannot make a symbolic link")
    manifest = load_manifest(str(directory)).manifest
    assert manifest is not None
    build_viewer(str(directory), manifest)
    err = capsys.readouterr().err
    want = f"skipped li{DISK}nk.md: resolves into .leji/work (private); not served or exported\n"
    assert want in err, err

    # `init_layer` with no question form, reading its answers from standard input, run
    # inside the repository, whose own configuration git reads for the defaults: the
    # question shows the default as it is.
    repo = identity_repository(tmp_path, VALUE, None)
    monkeypatch.chdir(repo)
    monkeypatch.setattr(sys, "stdin", io.StringIO("\n" * 12))
    init_layer(str(repo), dry_run=True)
    out = capsys.readouterr().out
    assert f"Primary owner (name) ({VALUE}): " in out, out


def test_the_summary_line_with_no_extras_prints_as_before(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    r = run_both(capsys, ["validate", "--root", str(committed_layer(tmp_path))])
    assert r.lines[-1] == "ok (0 errors, 0 warnings)"
    assert r.code == 0


# --- python: the bytes of these lines, and the course of the command ---

# A standard error, or a standard output, whose encoding is not UTF-8: U+203A is the byte
# 0x9B in cp1252, which a terminal reads as a control, and ASCII cannot write it at all.
NOT_UTF8 = (
    {"PYTHONIOENCODING": "cp1252", "PYTHONUTF8": "0"},
    {"PYTHONIOENCODING": "ascii", "PYTHONUTF8": "0"},
)
LINE_END = os.linesep.encode()


def test_python_an_error_line_is_written_as_utf8_whatever_the_encoding_of_standard_error(
    tmp_path: Path,
) -> None:
    # The catch-all: the export's refusal names the link's target.
    target = "out›\x1bdir"
    exported = dist_through_link(tmp_path, target, ["kept.txt"])
    if exported is None:
        target = "out›dir"
        exported = dist_through_link(tmp_path, target, ["kept.txt"])
    if exported is None:
        pytest.skip("this platform cannot make a symbolic link")
    refusal = (
        f'leji: refusing to build the viewer into "{shown(target)}": the target exists and is '
        "neither empty nor a previous viewer export; remove it or pick another --out"
    )
    # A command's own error line: the refusal of a tracked mounts cache names the file.
    tracked = layer(tmp_path, HOST_EXAMPLE, "tracked")
    git_in(tracked, "init", "-q")
    name = "x-›\x7f\x9b.txt"
    write_file(tracked, f".leji/mounts/{name}", "x\n")
    git_in(tracked, "add", "-f", f".leji/mounts/{name}")
    cache = (
        f"leji: git-tracked files under .leji/mounts/ (.leji/mounts/{shown(name)}); the cache "
        "is never committed"
    )
    for env in NOT_UTF8:
        result = run_subprocess(["export", "--root", str(exported)], env)
        assert result.stderr == refusal.encode("utf-8") + LINE_END, env
        assert result.returncode == 2, env
        result = run_subprocess(["mounts", "status", "--root", str(tracked)], env)
        assert result.stderr == cache.encode("utf-8") + LINE_END, env
        assert result.returncode == 1, env


def test_python_the_skipped_line_is_written_as_utf8_whatever_the_encoding_of_standard_error(
    tmp_path: Path,
) -> None:
    directory = link_into_work(tmp_path, "docs/li›nk.md")
    if directory is None:
        pytest.skip("this platform cannot make a symbolic link")
    line = "skipped li›nk.md: resolves into .leji/work (private); not served or exported"
    for env in NOT_UTF8:
        result = run_subprocess(["export", "--root", str(directory)], env)
        assert line.encode("utf-8") + LINE_END in result.stderr, (env, result.stderr)
        assert result.returncode == 0, env


def test_python_a_line_the_encoding_cannot_write_is_written_as_utf8_and_the_command_keeps_its_exit_status(
    tmp_path: Path,
) -> None:
    directory = monorepo_with_stored_entry(tmp_path, "docs/domain/goĀne.md")
    result = run_subprocess(["status", "--root", str(directory)], NOT_UTF8[0])
    assert result.returncode == 0, result.stderr
    assert "  docs/domain/goĀne.md".encode() + LINE_END in result.stdout, result.stdout


@pytest.mark.parametrize(
    "env",
    [{"PYTHONUTF8": "1"}, {"PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "0"}],
    ids=["utf-8 mode", "strict utf-8"],
)
def test_python_a_file_names_byte_that_is_not_utf8_prints_as_ufffd(
    env: dict[str, str], tmp_path: Path
) -> None:
    # The domain index selects `docs/domain/`, whose expansion walks the directory on disk
    # and skips the README under it, so the skipped line names the README by the file
    # system's own name. An index entry cannot carry the byte: index text is read with
    # each byte that is not UTF-8 as U+FFFD, so such an entry names another path.
    sub = b"docs/domain/di\x9br"
    directory = monorepo_with_entries(tmp_path, [])
    base = os.fsencode(directory)
    try:
        os.makedirs(base + b"/" + sub)
        with open(base + b"/" + sub + b"/README.md", "wb") as f:
            f.write(b"# Readme\n")
    except (OSError, UnicodeDecodeError):
        # macOS refuses a file name that is not UTF-8 with OSError. On Windows, Python
        # decodes a bytes path as UTF-8 before the system sees it, and raises
        # UnicodeDecodeError.
        pytest.skip("a file name that is not UTF-8 cannot be created on this platform")
    result = run_subprocess(["status", "--root", str(directory)], env)
    assert result.returncode == 0, result.stderr
    skipped = "  docs/context/domain.md: docs/domain/di�r/README.md"
    assert skipped.encode() + LINE_END in result.stdout, result.stdout
    assert not re.search(r"[\x80-\x9f]", result.stdout.decode("utf-8"))


@pytest.mark.parametrize(
    "env",
    [{"PYTHONUTF8": "1"}, {"PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "0"}],
    ids=["utf-8 mode", "strict utf-8"],
)
def test_python_a_lone_surrogate_from_a_stored_index_prints_as_ufffd_and_the_command_keeps_its_exit_status(
    env: dict[str, str], tmp_path: Path
) -> None:
    # The stored index holds the six characters of JSON's escape, which its reader takes
    # back to the lone surrogate.
    directory = monorepo_with_stored_entry(tmp_path, "docs/domain/go\ud800ne.md", ascii_only=True)
    assert "go\\ud800ne" in (directory / "docs" / "context-index.json").read_text("utf-8")
    result = run_subprocess(["status", "--root", str(directory)], env)
    assert result.returncode == 0, result.stderr
    assert "  docs/domain/go�ne.md".encode() + LINE_END in result.stdout, result.stdout


def test_python_ci_writes_the_workflow_when_the_origin_line_holds_a_character_the_encoding_cannot_write(
    tmp_path: Path,
) -> None:
    directory = layer_with_origin(tmp_path, "https://github.com/acme/repo.git")
    result = run_subprocess(["ci", "--root", str(directory)], NOT_UTF8[1])
    assert result.returncode == 0, result.stderr
    line = "No --provider given; origin remote (https://github.com/acme/repo.git) → github."
    assert line.encode("utf-8") + LINE_END in result.stdout, result.stdout
    assert list((directory / ".github" / "workflows").iterdir()), "the workflow is written"


def test_python_adopt_goes_on_to_the_closing_text_when_its_lines_hold_a_character_the_encoding_cannot_write(
    tmp_path: Path,
) -> None:
    root = "döcs"
    directory = layer_under_root(tmp_path, root)
    args = ["adopt", "--wire-adapters", "--yes", "--dir", str(directory)]
    result = run_subprocess(args, NOT_UTF8[1])
    assert result.returncode == 0, result.stderr
    out = result.stdout
    wrote = f"files (context root: {root}/):".encode() + LINE_END
    assert re.search(rb"Wrote \d+ " + re.escape(wrote), out), out
    assert b"   CLAUDE.md" + LINE_END in out, out
    wired = f"Wired CLAUDE.md to redirect to {root}/boot-profile.md.".encode() + LINE_END
    assert wired in out, out
    assert out.index(wrote) < out.index(wired)
