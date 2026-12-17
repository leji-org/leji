"""A file name holding a byte that is not UTF-8.

Mirrors packages/sdk/test/disk-names.test.ts. The runtime carries such a byte as the code
point U+DC00 plus the byte (``surrogateescape``): an order and a file's content see the
bytes, and a writer of text sees U+FFFD, one for each such byte. The vectors in
``fixtures/name-bytes/vectors.json`` hold the names as hexadecimal, since no such name can
be committed, and run on every platform. The cases that create such a file run where the
platform accepts the name and skip with its reason elsewhere; each runs the CLI as its own
process, so its output is read as the bytes it wrote.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

REPO_ROOT = Path(__file__).resolve().parents[3]
MONOREPO_EXAMPLE = REPO_ROOT / "examples" / "monorepo"
VECTORS = json.loads((REPO_ROOT / "fixtures" / "name-bytes" / "vectors.json").read_text("utf-8"))
REPLACEMENT = "\N{REPLACEMENT CHARACTER}"
WINDOWS = sys.platform == "win32"

DOC = "---\nsummary: {0}.\n---\n\n# {0}\n\nA document.\n"
BOGUS = "---\nkind: bogus\n---\n\n# A\n"
NAME = b"docs/domain/a\x9b[2J.md"
TWIN = b"docs/domain/a\xef\xbf\xbd[2J.md"
SHOWN = f"docs/domain/a{REPLACEMENT}[2J.md"
COMMITTED = "2021-03-04"
ENVIRONMENTS = {
    "PYTHONUTF8=1": {"PYTHONUTF8": "1"},
    "PYTHONUTF8=0": {"PYTHONUTF8": "0"},
    "PYTHONIOENCODING=utf-8:strict": {"PYTHONIOENCODING": "utf-8:strict"},
}


def code_points(points: list[str]) -> str:
    return "".join(chr(int(p, 16)) for p in points)


def test_cpython_decodes_every_vector_as_the_fixture_states() -> None:
    for v in VECTORS["names"]:
        raw = bytes.fromhex(v["hex"])
        assert raw.decode("utf-8", "surrogateescape") == code_points(v["carried"]), v["hex"]
        try:
            raw.decode("utf-8")
            valid = True
        except UnicodeDecodeError:
            valid = False
        assert valid == v["utf8"], v["hex"]


@pytest.mark.skipif(WINDOWS, reason="on Windows a name is the platform's string")
def test_the_vectors_carry_order_and_show_as_the_fixture_states() -> None:
    from leji.diskname import name_key, shown_name, text_bytes

    for v in VECTORS["names"]:
        carried = code_points(v["carried"])
        assert name_key(carried) == bytes.fromhex(v["hex"]), v["hex"]
        assert text_bytes(carried) == bytes.fromhex(v["hex"]), v["hex"]
        assert shown_name(carried) == v["shown"], v["hex"]
    ordered = sorted((code_points(v["carried"]) for v in VECTORS["names"]), key=name_key)
    assert [name_key(s) for s in ordered] == sorted(
        bytes.fromhex(v["hex"]) for v in VECTORS["names"]
    )
    for v in VECTORS["notNames"]:
        text = code_points(v["codePoints"])
        assert shown_name(text) == code_points(v["shownCodePoints"])
        if all(0xDC80 <= ord(c) <= 0xDCFF for c in text):
            assert text_bytes(text) == bytes.fromhex(v["hex"])
        else:
            # A lone surrogate that carries no byte raises, as the strict encode does.
            with pytest.raises(UnicodeEncodeError):
                name_key(text)
            with pytest.raises(UnicodeEncodeError):
                text_bytes(text)


def layer(tmp_path: Path, files: list[tuple[bytes, str]], commit: bool = False) -> Path:
    """A copy of the example layer with ``files`` written under their names as bytes,
    committed on a pinned date with ``commit``. Skips where the platform refuses a name
    that is not UTF-8."""
    directory = tmp_path / "layer"
    copy_tree(MONOREPO_EXAMPLE, directory)
    for rel, text in files:
        at = os.fsencode(directory) + b"/" + rel
        try:
            os.makedirs(os.path.dirname(at), exist_ok=True)
            with open(at, "wb") as f:
                f.write(text.encode("utf-8"))
        except (OSError, UnicodeDecodeError):
            pytest.skip("a file name that is not UTF-8 cannot be created on this platform")
    if commit:
        if shutil.which("git") is None:
            pytest.skip("git is not on the path")
        at = f"{COMMITTED}T05:06:07Z"
        env = {**os.environ, "GIT_AUTHOR_DATE": at, "GIT_COMMITTER_DATE": at}
        ident = ["-c", "user.email=t@example.invalid", "-c", "user.name=t"]
        for argv in (["init", "-q"], [*ident, "add", "-A"], [*ident, "commit", "-qm", "layer"]):
            subprocess.run(["git", "-C", str(directory), *argv], env=env, check=True)
    return directory


def run(directory: Path, argv: list[str], env: dict[str, str]) -> subprocess.CompletedProcess:
    """The CLI as its own process in ``directory``, its output as bytes."""
    return subprocess.run(
        [sys.executable, "-m", "leji.cli", *argv, "--root", str(directory)],
        env={**os.environ, "LEJI_NO_LOCAL": "1", **env},
        capture_output=True,
        check=False,
    )


def terminal_safe(out: bytes) -> str:
    """Output that is valid UTF-8 and holds no byte from 0x80 to 0x9F outside a UTF-8
    sequence, nor an escaped surrogate, as its text."""
    text = out.decode("utf-8")
    assert not any(0x80 <= ord(c) <= 0x9F for c in text), "a C1 control"
    assert "\\udc" not in text.lower(), "an escaped surrogate"
    return text


def test_on_windows_an_order_is_the_strings_own_and_a_strict_order_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from leji import diskname

    # As on Windows, where a name is the platform's string and can hold any lone surrogate.
    monkeypatch.setattr(diskname, "_WINDOWS", True)
    monkeypatch.setattr(diskname, "_ERRORS", "strict")
    names = ["b\udc9b", "a\ud800", "a", f"a{REPLACEMENT}", "\U0001f600", "z", "a\udcff"]
    assert sorted(names, key=diskname.name_key) == sorted(names)
    for name in ("a\udc9b", "a\ud800"):
        with pytest.raises(UnicodeEncodeError):
            diskname.name_key(name, strict=True)


@pytest.mark.parametrize("env", ENVIRONMENTS.values(), ids=ENVIRONMENTS.keys())
def test_validate_json_names_the_file_with_ufffd(tmp_path: Path, env: dict[str, str]) -> None:
    directory = layer(tmp_path, [(NAME, BOGUS)])
    r = run(directory, ["validate", "--json"], env)
    assert r.returncode == 1, r.stderr
    doc = json.loads(terminal_safe(r.stdout))
    assert [f["path"] for f in doc["findings"] if f["rule"] == "kind-invalid"] == [SHOWN]
    terminal_safe(r.stderr)


@pytest.mark.parametrize("env", ENVIRONMENTS.values(), ids=ENVIRONMENTS.keys())
def test_index_and_status_json_read_the_file_under_its_name(
    tmp_path: Path, env: dict[str, str]
) -> None:
    directory = layer(tmp_path, [(NAME, DOC.format("A"))], commit=True)
    r = run(directory, ["index"], env)
    assert r.returncode == 0, r.stderr
    terminal_safe(r.stdout)
    written = (directory / "docs" / "context-index.json").read_bytes()
    entry = next(e for e in json.loads(terminal_safe(written))["entries"] if e["id"] == "a-2j")
    assert entry["path"] == SHOWN
    assert entry["lastModified"] == COMMITTED, "the date git gives for the name on disk"
    status = run(directory, ["status", "--json"], env)
    assert status.returncode == 0, status.stderr
    assert json.loads(terminal_safe(status.stdout))["pending"] == [SHOWN]
    assert run(directory, ["index", "--check"], env).returncode == 0


def test_six_names_are_six_findings_in_the_order_of_their_bytes(tmp_path: Path) -> None:
    names = [b"o\x9b", b"o\xc3\xa9", b"o\xef\xbf\xbd", b"oz", b"o\xf0\x9f\x98\x80", b"o\xe2\x82"]
    directory = layer(tmp_path, [(b"docs/domain/" + n + b".md", BOGUS) for n in names])
    r = run(directory, ["validate"], {"PYTHONUTF8": "1"})
    assert r.returncode == 1, r.stderr
    lines = [ln for ln in terminal_safe(r.stdout).split("\n") if ln.startswith("error   kind-")]
    r1, e = REPLACEMENT, "\N{LATIN SMALL LETTER E WITH ACUTE}"
    shown = ["oz", f"o{r1}", f"o{e}", f"o{r1}{r1}", f"o{r1}", "o\U0001f600"]
    want = 'frontmatter kind must be intent or record; got "bogus"'
    assert lines == [f"error   kind-invalid docs/domain/{n}.md: {want}" for n in shown]


def test_twins_are_two_index_entries_with_one_path_string(tmp_path: Path) -> None:
    directory = layer(tmp_path, [(NAME, DOC.format("Byte")), (TWIN, DOC.format("Replacement"))])
    assert run(directory, ["index"], {}).returncode == 0
    index = json.loads((directory / "docs" / "context-index.json").read_text("utf-8"))
    twins = [(e["id"], e["title"]) for e in index["entries"] if e["path"] == SHOWN]
    assert twins == [("a-2j", "Byte"), ("domain-a-2j", "Replacement")]
    assert run(directory, ["validate"], {}).returncode == 0


def test_an_index_just_written_reads_current_where_names_differ_past_such_a_byte(
    tmp_path: Path,
) -> None:
    # In bytes a<80> comes before a<c3 a9>; shown, a<ef bf bd> comes after it.
    files = [
        (b"docs/domain/a\x80.md", DOC.format("Byte")),
        (b"docs/domain/a\xc3\xa9.md", DOC.format("Accent")),
        (NAME, DOC.format("Twin byte")),
        (TWIN, DOC.format("Twin replacement")),
    ]
    directory = layer(tmp_path, files)
    assert run(directory, ["index"], {}).returncode == 0
    check = run(directory, ["index", "--check"], {})
    assert check.returncode == 0, check.stdout.decode("utf-8", "replace")


def test_export_twice_carries_the_name_on_disk(tmp_path: Path) -> None:
    directory = layer(tmp_path, [(NAME, DOC.format("A"))])
    assert run(directory, ["index"], {}).returncode == 0
    for _ in range(2):
        r = run(directory, ["export", "--out", "site"], {})
        assert r.returncode == 0, r.stderr
        terminal_safe(r.stdout)
    content = os.fsencode(directory / "site" / "content")
    assert sorted(os.listdir(content + b"/domain")) == [b"a\x9b[2J.md", b"glossary.md"]
    with open(content + b"/_routes.json", "rb") as f:
        assert f'"domain/a{REPLACEMENT}[2J.md"'.encode() in f.read()
    with open(content + b"/_sidebar.md", "rb") as f:
        assert b"  - [A\xef\xbf\xbd\\[2J](/domain/a\x9b[2J.md)\n" in f.read()


def test_route_writes_the_name_as_utf8_under_an_ascii_standard_output(tmp_path: Path) -> None:
    directory = layer(tmp_path, [(NAME, DOC.format("A"))])
    r = run(directory, ["route", "--categories", "domain"], {"PYTHONIOENCODING": "ascii"})
    assert r.returncode == 0, r.stderr
    assert f"   {SHOWN} [domain]" in terminal_safe(r.stdout).split("\n")
