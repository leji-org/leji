"""A finding's line in text output.

Mirrors packages/sdk/test/finding-lines.test.ts. A finding's path, message and detail can
hold text taken from a file or a file name, and a terminal obeys a control character it is
sent, so every control character in the line is written as an escape, in the form
``--json`` uses, and a finding with none prints verbatim. Each case runs the CLI in
process on a temp copy of an example, but for the three that read the bytes standard output
emits, which run it as a subprocess.
"""

from __future__ import annotations

import codecs
import io
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from helpers.copytree import copy_tree

from leji.cli import _print_findings, main
from leji.findings import Finding

REPO_ROOT = Path(__file__).resolve().parents[3]
HOST_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "core-context"
MONOREPO_EXAMPLE = REPO_ROOT / "examples" / "monorepo"

# U+0000 to U+001F, U+007F and U+0080 to U+009F: the characters text output escapes.
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")

NAME_LINE = (
    "declares a name no leji-mounts entry could carry: "
    "the value carries a control or line-separator character"
)


def layer(tmp_path: Path, example: Path) -> Path:
    dest = tmp_path / "layer"
    copy_tree(example, dest)
    return dest


def edit_manifest(directory: Path, edit: Any) -> None:
    p = directory / "leji.json"
    m = json.loads(p.read_text(encoding="utf-8"))
    edit(m)
    p.write_text(json.dumps(m, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def host_with_mount(tmp_path: Path, name: str) -> Path:
    """The federated host with its one declared mount renamed to `name`."""
    directory = layer(tmp_path, HOST_EXAMPLE)

    def rename(m: dict[str, Any]) -> None:
        m["federation"]["mounts"][0]["name"] = name

    edit_manifest(directory, rename)
    return directory


def write_file(directory: Path, rel: str, text: str) -> None:
    at = directory / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_bytes(text.encode("utf-8"))


def run_cli(capsys: pytest.CaptureFixture[str], argv: list[str]) -> tuple[int, list[str], str]:
    """The CLI run in process: each line it wrote, without its line ending, and the text
    of its standard output."""
    code = main(argv)
    out = capsys.readouterr().out
    return code, out.split("\n")[:-1], out


def line_of(lines: list[str], prefix: str) -> str | None:
    """The one line that starts with `prefix`, or None."""
    found = [line for line in lines if line.startswith(prefix)]
    assert len(found) <= 1, f"at most one line starts with {prefix!r}"
    return found[0] if found else None


def with_control(lines: list[str]) -> list[str]:
    """The lines that hold a control character. A line's own ending is not part of it."""
    return [line for line in lines if CONTROL.search(line)]


def written(code: int) -> str:
    """How text output writes one code point from U+0000 to U+009F, as the contract states
    it: the five short forms, a backslash, `u` and four lowercase hexadecimal digits for
    every other control character, and a printable character as it is."""
    if 0x20 <= code < 0x7F:
        return chr(code)
    short = {0x08: "\\b", 0x09: "\\t", 0x0A: "\\n", 0x0C: "\\f", 0x0D: "\\r"}
    return short.get(code, f"\\u{code:04x}")


def run_subprocess(directory: Path, env: dict[str, str]) -> bytes:
    """`leji validate` as its own process, its standard output as bytes."""
    result = subprocess.run(
        [sys.executable, "-m", "leji.cli", "validate", "--root", str(directory)],
        env={**os.environ, **env},
        capture_output=True,
        check=False,
    )
    return result.stdout


def test_a_mount_name_holding_u001b_prints_as_an_escape(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = host_with_mount(tmp_path, "acme\x1b[2Jcontext")
    _, lines, _ = run_cli(capsys, ["validate", "--root", str(directory)])
    assert line_of(lines, "error   mount-name-line ") == (
        f'error   mount-name-line leji.json: mount "acme\\u001b[2Jcontext" {NAME_LINE}'
    )
    assert with_control(lines) == []


def test_every_control_character_from_u0000_to_u009f_prints_in_its_escape_form(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    # For U+0000 to U+001F the form is the one this SDK's JSON writer gives, so the two
    # outputs spell a character one way.
    for code in range(0x20):
        assert written(code) == json.dumps(chr(code), ensure_ascii=False)[1:-1], hex(code)
    codes = range(0xA0)
    directory = host_with_mount(tmp_path, "T" + "".join(chr(c) for c in codes) + "Z")
    _, lines, out = run_cli(capsys, ["validate", "--root", str(directory)])
    expected = "T" + "".join(written(c) for c in codes) + "Z"
    assert line_of(lines, "error   mount-name-line ") == (
        f'error   mount-name-line leji.json: mount "{expected}" {NAME_LINE}'
    )
    assert with_control(lines) == []
    # A line feed in a finding does not split it, so the count of lines is the count of
    # findings and the summary.
    _, _, document = run_cli(capsys, ["validate", "--json", "--root", str(directory)])
    findings = json.loads(document)["findings"]
    assert len(out.split("\n")) - 1 == len(findings) + 1


def test_a_path_from_leji_json_holding_u001b_prints_as_an_escape(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = layer(tmp_path, MONOREPO_EXAMPLE)

    def agent(m: dict[str, Any]) -> None:
        m["agents"]["thought-partner"] = "docs/agents/th\x1b[31mought.md"

    edit_manifest(directory, agent)
    _, lines, _ = run_cli(capsys, ["validate", "--root", str(directory)])
    assert line_of(lines, "error   missing-declared-file ") == (
        "error   missing-declared-file docs/agents/th\\u001b[31mought.md: "
        "agents.thought-partner profile declared in leji.json does not exist"
    )
    assert with_control(lines) == []


def test_a_path_from_a_file_name_holding_u001b_prints_as_an_escape(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = layer(tmp_path, MONOREPO_EXAMPLE)
    try:
        write_file(
            directory,
            "docs/domain/a\x1b[31mb.md",
            "---\nkind: bogus\n---\n\n# A\n\n[x](./nowhere.md)\n",
        )
    except OSError:
        # Windows refuses a control character in a file name.
        pytest.skip("this platform refuses U+001B in a file name")
    _, lines, _ = run_cli(capsys, ["validate", "--root", str(directory)])
    assert line_of(lines, "error   kind-invalid ") == (
        "error   kind-invalid docs/domain/a\\u001b[31mb.md: "
        'frontmatter kind must be intent or record; got "bogus"'
    )
    assert line_of(lines, "error   link-unresolved ") == (
        "error   link-unresolved docs/domain/a\\u001b[31mb.md:7: "
        'link target "./nowhere.md" does not resolve'
    )
    assert with_control(lines) == []


def test_the_path_message_and_detail_of_one_finding_print_as_escapes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    # No command builds a detail from a repository's text, so the printer is called with
    # a finding whose three fields each hold a control character.
    finding = Finding(
        "a-rule", "error", "the\tmessage", path="the\x1bpath", line=3, detail="the\x9bdetail"
    )
    _print_findings([finding])
    assert capsys.readouterr().out == (
        "error   a-rule the\\u001bpath:3: the\\tmessage (detail: the\\u009bdetail)\n"
    )


def test_a_byte_that_is_not_utf8_prints_as_ufffd(capsys: pytest.CaptureFixture[str]) -> None:
    # A byte that is not UTF-8 reaches a Python string as a lone surrogate: U+DC9B and
    # U+DCE9 are the bytes 0x9B and 0xE9 as a file name gives them. U+DC1B and U+D800 can
    # come from a JSON artifact. Each is written as U+FFFD.
    _print_findings([Finding("a-rule", "error", "a\udc9bb\udce9c\udc1bd\ud800e")])
    assert capsys.readouterr().out == "error   a-rule: a\ufffdb\ufffdc\ufffdd\ufffde\n"


def test_a_finding_with_no_control_character_prints_verbatim(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    # The three errors a padded mount name raises, each printed verbatim.
    padded = host_with_mount(tmp_path / "padded", "acme-product-context ")
    _, lines, _ = run_cli(capsys, ["validate", "--root", str(padded)])
    for want in [
        (
            "error   mount-surfacing-missing docs/boot-profile.md: "
            'declared mount "acme-product-context " has no entry in the leji-mounts block'
        ),
        (
            "error   mount-surfacing-unknown docs/boot-profile.md: line 26: "
            'entry names "acme-product-context", which this layer does not declare as a mount'
        ),
        (
            'error   mount-name-line leji.json: mount "acme-product-context " '
            "declares a name no leji-mounts entry could carry: "
            "the value has leading or trailing whitespace"
        ),
    ]:
        assert want in lines, want

    # A backslash, a quotation mark, U+00E9, U+200E, U+202E and U+1F600 are not control
    # characters: each is written as it is, and a backslash is not doubled.
    name = 'a\\b"c\u00e9\u200e\u202e\U0001f600'
    directory = host_with_mount(tmp_path / "plain", name)
    _, lines, _ = run_cli(capsys, ["validate", "--root", str(directory)])
    assert line_of(lines, "error   mount-surfacing-missing ") == (
        "error   mount-surfacing-missing docs/boot-profile.md: "
        f'declared mount "{name}" has no entry in the leji-mounts block'
    )


def test_validate_json_writes_a_control_character_as_it_does_today(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = host_with_mount(tmp_path, "acme\x1b[2Jcontext")
    _, _, out = run_cli(capsys, ["validate", "--json", "--root", str(directory)])
    assert "acme\\u001b[2Jcontext" in out, "the JSON text holds the escape"
    assert "\x1b" not in out, "the JSON text holds no raw U+001B"
    named = [f for f in json.loads(out)["findings"] if f["rule"] == "mount-name-line"]
    assert [f["message"] for f in named] == [f'mount "acme\x1b[2Jcontext" {NAME_LINE}']


def test_a_duplicated_frontmatter_key_holding_u001b_prints_as_an_escape(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    directory = layer(tmp_path, MONOREPO_EXAMPLE)
    # The key is written as its author would: a backslash and `e` inside double quotes,
    # which the reader decodes to U+001B.
    write_file(
        directory,
        "docs/domain/duplicate-key.md",
        '---\n"k\\e[2J": 1\n"k\\e[2J": 2\n---\n\n# Duplicate key\n',
    )
    _, lines, _ = run_cli(capsys, ["validate", "--root", str(directory)])
    assert line_of(lines, "error   document-frontmatter ") == (
        "error   document-frontmatter docs/domain/duplicate-key.md: "
        "invalid YAML: duplicate key: k\\u001b[2J"
    )
    assert with_control(lines) == []


def test_a_byte_that_is_not_utf8_in_a_file_name_reaches_standard_output_as_ufffd(
    tmp_path: Path,
) -> None:
    # Under UTF-8 mode standard output takes a lone surrogate from U+DC80 to U+DCFF back to
    # its byte, so the byte 0x9B in a file name would reach the terminal as a control.
    directory = layer(tmp_path, MONOREPO_EXAMPLE)
    name = os.fsencode(directory / "docs" / "domain") + b"/a\x9b[2J.md"
    try:
        with open(name, "wb") as f:
            f.write(b"---\nkind: bogus\n---\n\n# A\n")
    except (OSError, UnicodeDecodeError):
        # macOS refuses a file name that is not UTF-8 with OSError. On Windows, Python
        # decodes a bytes path as UTF-8 before the system sees it, and raises
        # UnicodeDecodeError.
        pytest.skip("a file name that is not UTF-8 cannot be created on this platform")
    out = run_subprocess(directory, {"PYTHONUTF8": "1"})
    assert b"error   kind-invalid docs/domain/a\xef\xbf\xbd[2J.md: " in out
    assert not re.search(rb"[\x80-\x9f]", out.replace(b"\xef\xbf\xbd", b""))


def test_a_finding_line_is_utf8_on_a_standard_output_in_another_encoding(
    tmp_path: Path,
) -> None:
    # In cp1252, U+203A, U+20AC and U+2014 encode to the bytes 0x9B, 0x80 and 0x97, which a
    # terminal reads as controls. A finding line is written as UTF-8 whatever the encoding.
    name = "a\u203ab\u20acc\u2014d"
    directory = host_with_mount(tmp_path, name)
    out = run_subprocess(directory, {"PYTHONIOENCODING": "cp1252", "PYTHONUTF8": "0"})
    want = (
        "error   mount-surfacing-missing docs/boot-profile.md: "
        f'declared mount "{name}" has no entry in the leji-mounts block{os.linesep}'
    )
    assert want.encode("utf-8") in out
    # Every byte from 0x80 to 0x9F stands inside a UTF-8 sequence.
    text = out.decode("utf-8")
    assert not re.search(r"[\x80-\x9f]", text)


@pytest.mark.skipif(sys.platform != "win32", reason="a pipe in the ANSI code page is Windows only")
def test_a_finding_line_is_utf8_on_a_pipe_in_the_default_code_page(tmp_path: Path) -> None:
    # The run above with neither encoding variable set, so the pipe takes the code page
    # Python gives it here. Where that is already UTF-8, nothing can be measured, and the
    # skip names the encoding and the mode.
    env = {k: v for k, v in os.environ.items() if k not in ("PYTHONIOENCODING", "PYTHONUTF8")}
    probe = subprocess.run(
        [sys.executable, "-c", "import sys; print(sys.stdout.encoding, sys.flags.utf8_mode)"],
        env=env,
        capture_output=True,
        check=True,
    )
    encoding, mode = probe.stdout.decode("ascii").split()
    if codecs.lookup(encoding).name == "utf-8":
        pytest.skip(f"standard output on a pipe is UTF-8 here: {encoding}, UTF-8 mode {mode}")
    name = "a\u203ab\u20acc\u2014d"
    directory = host_with_mount(tmp_path, name)
    out = subprocess.run(
        [sys.executable, "-m", "leji.cli", "validate", "--root", str(directory)],
        env=env,
        capture_output=True,
        check=False,
    ).stdout
    want = (
        "error   mount-surfacing-missing docs/boot-profile.md: "
        f'declared mount "{name}" has no entry in the leji-mounts block{os.linesep}'
    )
    assert want.encode("utf-8") in out, encoding
    assert not re.search(r"[\x80-\x9f]", out.decode("utf-8")), encoding


@pytest.mark.parametrize("newline", ["", "\n", "\r\n"])
def test_a_finding_line_ends_as_a_printed_line_ends_on_the_same_stream(
    monkeypatch: pytest.MonkeyPatch, newline: str
) -> None:
    # A finding line's text goes to the binary stream, and its line ending goes through the
    # text stream, so it ends as every printed line around it does: CRLF where the stream
    # translates to CRLF (a Windows standard output), LF where it does not (a capture with
    # newline=""). Each stream is built here, so every case runs on every platform, and the
    # lines keep their order.
    raw = io.BytesIO()
    stream = io.TextIOWrapper(raw, encoding="utf-8", newline=newline)
    monkeypatch.setattr(sys, "stdout", stream)
    print("before")
    _print_findings(
        [Finding("b-rule", "error", "the\x1bsecond"), Finding("a-rule", "error", "the\x1bfirst")]
    )
    print("after")
    stream.flush()
    end = (newline or "\n").encode("ascii")
    want = [b"before", b"error   a-rule: the\\u001bfirst", b"error   b-rule: the\\u001bsecond"]
    assert raw.getvalue() == b"".join(line + end for line in [*want, b"after"])


def test_a_finding_line_and_its_ending_are_utf8_on_a_standard_output_in_utf16(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # UTF-16 writes a line feed as two bytes, one of them NUL, so a finding line's ending
    # goes out as UTF-8 with the line: os.linesep, the ending a printed line takes on this
    # platform, which is what this stream's default newline writes too. The stream is
    # built here, so the case runs on every platform, and two findings pin each line's
    # ending and their order.
    raw = io.BytesIO()
    stream = io.TextIOWrapper(raw, encoding="utf-16-le")
    monkeypatch.setattr(sys, "stdout", stream)
    _print_findings(
        [Finding("b-rule", "error", "the\x1bsecond"), Finding("a-rule", "error", "the\x1bfirst")]
    )
    stream.flush()
    assert b"\x00" not in raw.getvalue()
    want = ["error   a-rule: the\\u001bfirst", "error   b-rule: the\\u001bsecond"]
    assert raw.getvalue() == "".join(line + os.linesep for line in want).encode("utf-8")


def test_a_finding_line_and_its_ending_are_utf8_on_a_standard_output_in_idna(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # An idna encoder writes a line feed as the one byte 0x0A when it encodes it alone,
    # but the stream's own encoder holds text back until a label ends, and a flush does
    # not make it write, so a line feed sent through the stream could stay there and two
    # lines run together. Each line ends with os.linesep as UTF-8 instead, written with
    # it. The stream is built here, so the case runs on every platform, and two findings
    # pin each line's ending and their order.
    raw = io.BytesIO()
    stream = io.TextIOWrapper(raw, encoding="idna", write_through=True)
    monkeypatch.setattr(sys, "stdout", stream)
    _print_findings(
        [Finding("b-rule", "error", "the\x1bsecond"), Finding("a-rule", "error", "the\x1bfirst")]
    )
    stream.flush()
    assert raw.getvalue().count(b"\n") == 2
    want = ["error   a-rule: the\\u001bfirst", "error   b-rule: the\\u001bsecond"]
    assert raw.getvalue() == "".join(line + os.linesep for line in want).encode("utf-8")


def test_a_finding_line_and_its_ending_are_utf8_after_a_shifted_write_in_iso2022_jp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # After text in another character set, an iso2022_jp encoder stays shifted, and writes
    # its reset sequence, which starts with ESC, before the next ASCII character it is sent,
    # so a line feed sent through the stream would put that sequence after a finding line.
    # Each line ends with os.linesep as UTF-8 instead, written with it, and what the
    # printer writes holds no ESC. The stream is built here, so the case runs on every
    # platform, and two findings pin each line's ending and their order.
    raw = io.BytesIO()
    stream = io.TextIOWrapper(raw, encoding="iso2022_jp", write_through=True)
    monkeypatch.setattr(sys, "stdout", stream)
    stream.write("\u3042")
    stream.flush()
    head = raw.getvalue()
    # The caller's own write left the encoder shifted: its bytes hold the shift sequence.
    assert b"\x1b" in head
    _print_findings(
        [Finding("b-rule", "error", "the\x1bsecond"), Finding("a-rule", "error", "the\x1bfirst")]
    )
    stream.flush()
    tail = raw.getvalue()[len(head) :]
    assert b"\x1b" not in tail
    want = ["error   a-rule: the\\u001bfirst", "error   b-rule: the\\u001bsecond"]
    assert tail == "".join(line + os.linesep for line in want).encode("utf-8")


def test_a_standard_output_with_no_binary_stream_takes_the_lines_as_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A library caller can set standard output to a text stream with no binary one under
    # it. The escaped lines go through it as text, and a run with no finding reads nothing
    # of it.
    out = io.StringIO()
    monkeypatch.setattr(sys, "stdout", out)
    _print_findings([])
    _print_findings([Finding("a-rule", "error", "the\x1bmessage\udc9b")])
    assert out.getvalue() == "error   a-rule: the\\u001bmessage\\ufffd\n"


def test_a_standard_output_that_encodes_with_no_binary_stream_takes_the_lines_as_ascii(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A codec writer over a pipe has no binary stream under it, but it encodes, and in
    # cp1252 U+203A is the byte 0x9B, which a terminal reads as a control. Each character
    # beyond ASCII reaches such a stream as an escape, one beyond U+FFFF as its two
    # surrogates, so the bytes are the ASCII line in any encoding that writes ASCII as
    # itself. The writer replaces what it cannot encode rather than failing, so the exact
    # bytes show nothing needed replacing.
    sink = io.BytesIO()
    monkeypatch.setattr(sys, "stdout", codecs.getwriter("cp1252")(sink, "replace"))
    _print_findings([Finding("a-rule", "error", "a\u203a2J b\U0001f600")])
    data = sink.getvalue()
    assert not re.search(rb"[\x80-\x9f]", data)
    assert b"\\u203a" in data
    assert b"\\ud83d\\ude00" in data
    assert data == b"error   a-rule: a\\u203a2J b\\ud83d\\ude00\n"
