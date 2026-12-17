"""The Python SDK's file writes put on disk the bytes they are given, on every platform.

A text-mode file in Python writes each line feed as the platform's line separator, which
is a carriage return and a line feed on Windows, so text handed to such a file reaches
the disk changed there and unchanged everywhere else. These tests have no counterpart in
the Node or Go suites, because neither runtime's file API has a text mode.

Every written file is read back with ``read_bytes()`` and compared with a bytes literal:
a text-mode read turns each carriage return and line feed back into a line feed, and
would hide what was written. On Linux and macOS these pin the bytes written today; only
a run on Windows shows a translating write, and the source scan at the end makes one
visible on any host.

The file also covers how a governed document's line endings are read. Text mode reads a
carriage return with no line feed after it as a line feed, where the Node and Go reads
hand their frontmatter readers the bytes' own text, in which a line so ended ends no
fence. The reader table below has its counterpart in the Node and Go frontmatter tests;
the command tests after it check that each read of a governed document hands the reader
the frontmatter fences the bytes hold. Every document they use is written as bytes.
"""

from __future__ import annotations

import ast
import json
import os
from collections.abc import Callable
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import load_manifest, mounts, validate_layer
from leji.cli import main
from leji.frontmatter import parse_frontmatter
from leji.fsx import write_file_atomic_guarded, write_file_guarded
from leji.indexgen import _content_hash, check_index, serialize_index
from leji.layer import (
    _CRLF_NOT_AFTER_CR,
    GOVERNED_TEXT_ERRORS,
    governed_newlines,
    read_governed_text,
    scan_categories,
    scan_profile_set,
)
from leji.layout import TargetVerdict
from leji.manifest import Manifest
from leji.viewer_cmd import _doc_title, _sidebar_label

SRC_DIR = Path(__file__).resolve().parents[1] / "src" / "leji"
FIXTURE = Path(__file__).resolve().parents[3] / "fixtures" / "valid-minimal-core"

WRITERS: dict[str, Callable[..., TargetVerdict]] = {
    "write_file_guarded": write_file_guarded,
    "write_file_atomic_guarded": write_file_atomic_guarded,
}

CONTENTS: dict[str, tuple[str | bytes, bytes]] = {
    "line_feeds": ("a\nb\n", b"a\nb\n"),
    "carriage_return_line_feeds": ("a\r\nb\r\n", b"a\r\nb\r\n"),
    "non_ascii": ("café\n", b"caf\xc3\xa9\n"),
    "bytes_not_utf8": (b"a\nb\xff\n", b"a\nb\xff\n"),
}


@pytest.mark.parametrize("content_name", list(CONTENTS))
@pytest.mark.parametrize("writer_name", list(WRITERS))
def test_a_writer_keeps_the_content_it_is_given(
    tmp_path: Path, writer_name: str, content_name: str
) -> None:
    root = Path(os.path.realpath(tmp_path))
    content, expected = CONTENTS[content_name]
    target = root / "written.txt"
    assert WRITERS[writer_name](str(root), str(target), None, content).ok
    assert target.read_bytes() == expected


def test_the_mount_sidecar_is_written_as_given(tmp_path: Path) -> None:
    cache = Path(os.path.realpath(tmp_path)) / "cache"
    staging = cache / "staging"
    staging.mkdir(parents=True)
    status = mounts._publish_cache_entry(
        str(cache.parent), str(cache), str(staging), '{\n  "name": "m"\n}\n'
    )
    assert status == ("hydrated", None)
    assert (cache / "projection" / "metadata.json").read_bytes() == b'{\n  "name": "m"\n}\n'
    assert (cache / "projection" / "complete").read_bytes() == b""


# Beside the byte tests: on Linux and macOS a translating write and a binary
# write produce the same bytes, so this scan is what shows a translating write on such a
# host. A call is a hit when it writes content through a text-mode stream whose newline
# argument is neither "" nor "\n": both of those write each line feed as itself. The scan
# is bounded to the calls below; a stream made any other way is read where the source
# audit names every raw write site.

_READ_MODES = {"r", "rb", "rt", "br", "tr"}
_MODULE_RECEIVERS = {"io", "os", "builtins"}


def _argument(call: ast.Call, keyword: str, position: int) -> ast.expr | None:
    for k in call.keywords:
        if k.arg == keyword:
            return k.value
    return call.args[position] if len(call.args) > position else None


def _keeps_line_feeds(newline: ast.expr | None) -> bool:
    return isinstance(newline, ast.Constant) and newline.value in ("", "\n")


def _translating_write(call: ast.Call) -> str | None:
    """The callee's last name when ``call`` writes through a translating text stream."""
    func = call.func
    if isinstance(func, ast.Name):
        name, receiver = func.id, None
    elif isinstance(func, ast.Attribute):
        name = func.attr
        receiver = func.value.id if isinstance(func.value, ast.Name) else ""
    else:
        return None
    if name == "write_text":
        # Path.write_text(data, encoding, errors, newline). An empty text has no line
        # ending to translate.
        first = call.args[0] if call.args else None
        if isinstance(first, ast.Constant) and first.value == "":
            return None
        return None if _keeps_line_feeds(_argument(call, "newline", 3)) else name
    if receiver is None or receiver in _MODULE_RECEIVERS:
        if name == "open" and receiver == "os":
            return None  # a descriptor, not a stream
        if name != "open" and not (name == "fdopen" and receiver is not None):
            return None
        # open(file, mode, buffering, encoding, errors, newline), and fdopen alike.
        mode, newline = _argument(call, "mode", 1), _argument(call, "newline", 5)
    elif name == "open":
        # Path.open(mode, buffering, encoding, errors, newline).
        mode, newline = _argument(call, "mode", 0), _argument(call, "newline", 4)
    else:
        return None
    if mode is None:
        return None
    if (
        isinstance(mode, ast.Constant)
        and isinstance(mode.value, str)
        and (mode.value in _READ_MODES or "b" in mode.value)
    ):
        return None
    return None if _keeps_line_feeds(newline) else name


def test_no_production_source_writes_content_through_a_translating_text_stream() -> None:
    files = sorted(SRC_DIR.rglob("*.py"))
    assert files, "the scan loaded no source files"
    hits = [
        f"{path.relative_to(SRC_DIR).as_posix()}:{node.lineno} {name}"
        for path in files
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
        if isinstance(node, ast.Call) and (name := _translating_write(node)) is not None
    ]
    assert hits == [], (
        f"content written through a translating text stream: {', '.join(hits)}\n"
        "Encode the text and write bytes, which write_file_guarded and "
        'write_file_atomic_guarded do for a caller, or pass newline="" or newline="\\n".'
    )


# How a governed document's line endings are read. The document is six lines with no
# blank line between them, so no terminator pairs with a neighbour, and each case ends
# its lines its own way.

DECLARED = ("---", "id: declared", "title: Declared title", "---", "# Heading", "Text.")
QUOTED = ("---", "id: declared", 'title: "one\r  two"', "---", "# Heading", "Text.")


def _ended(
    ending: str, at: dict[int, str] | None = None, lines: tuple[str, ...] = DECLARED
) -> bytes:
    """``lines``, each ended by ``ending``, except the lines (counted from 1) ``at`` names."""
    return "".join(f"{line}{(at or {}).get(n, ending)}" for n, line in enumerate(lines, 1)).encode()


ENDINGS: dict[str, bytes] = {
    "lf": _ended("\n"),
    "crlf": _ended("\r\n"),
    "cr": _ended("\r"),
    "cr_ending_the_opening_fence": _ended("\n", {1: "\r"}),
    "cr_ending_the_closing_fence": _ended("\n", {4: "\r"}),
    "cr_ending_the_line_before_the_closing_fence": _ended("\n", {3: "\r"}),
    "cr_cr_lf": _ended("\r\r\n"),
    "cr_inside_a_quoted_value": _ended("\n", lines=QUOTED),
}
DECLARED_FIELDS = {"id": "declared", "title": "Declared title"}
UNTERMINATED = "unterminated frontmatter block"
MISSING = "missing YAML frontmatter"
# What the reader gives for each case's bytes decoded with nothing translated. Inside a
# double-quoted value, PyYAML reads a carriage return as a line break and folds it into a
# space; the Node SDK's library keeps it as a character.
READER: dict[str, tuple[dict | None, str | None]] = {
    "lf": (DECLARED_FIELDS, None),
    "crlf": (DECLARED_FIELDS, None),
    "cr": (None, None),
    "cr_ending_the_opening_fence": (None, None),
    "cr_ending_the_closing_fence": (None, UNTERMINATED),
    "cr_ending_the_line_before_the_closing_fence": (None, UNTERMINATED),
    "cr_cr_lf": (None, None),
    "cr_inside_a_quoted_value": ({"id": "declared", "title": "one two"}, None),
}
CASE = "docs/domain/case.md"
INDEX = "docs/context-index.json"


def _layer(tmp_path: Path, files: dict[str, bytes], manifest: dict | None = None) -> Path:
    """A copy of the minimal core layer with ``files`` written and ``manifest`` merged in."""
    root = Path(os.path.realpath(tmp_path)) / "layer"
    copy_tree(FIXTURE, root)
    for rel, data in files.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_bytes(data)
    if manifest is not None:
        merged = {**json.loads((root / "leji.json").read_bytes()), **manifest}
        (root / "leji.json").write_bytes(json.dumps(merged, indent=2).encode() + b"\n")
    return root


def _manifest(root: Path) -> Manifest:
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None
    return manifest


def _found_at(root: Path, rel: str) -> list[tuple[str, str, str]]:
    """What ``leji validate`` reports at ``rel``: each finding's rule, severity and message."""
    found = validate_layer(str(root)).findings
    return [(f.rule, f.severity, f.message) for f in found if f.path == rel]


def _indexed(root: Path, rel: str) -> tuple[str, str]:
    """The id and title of the entry ``leji index`` writes for ``rel``."""
    assert main(["index", "--root", str(root)]) == 0
    entries = json.loads((root / INDEX).read_bytes())["entries"]
    entry = next(e for e in entries if e["path"] == rel)
    return entry["id"], entry["title"]


@pytest.mark.parametrize("case", list(ENDINGS))
def test_a_line_that_ends_in_a_carriage_return_alone_ends_no_frontmatter_fence(case: str) -> None:
    text = ENDINGS[case].decode("utf-8")
    fm = parse_frontmatter(text)
    assert (fm.data, fm.error) == READER[case]
    if case == "cr":
        assert fm.body == text


@pytest.mark.parametrize(
    "data",
    [ENDINGS["lf"], ENDINGS["crlf"], b"a\nb\r\nc\n\r\n", b"a\r\nb\nc\r\n\n"],
    ids=["lf", "crlf", "lf_then_crlf", "crlf_then_lf"],
)
def test_a_document_with_no_carriage_return_alone_reads_as_text_mode_reads_it(
    tmp_path: Path, data: bytes
) -> None:
    path = Path(os.path.realpath(tmp_path)) / "doc.md"
    path.write_bytes(data)
    text_mode = path.read_text(encoding="utf-8", errors=GOVERNED_TEXT_ERRORS)
    assert read_governed_text(path) == text_mode


@pytest.mark.parametrize(
    "text",
    [
        ENDINGS["lf"].decode(),
        ENDINGS["crlf"].decode(),
        "a\nb\r\nc\n\r\n",
        "a\r\nb\nc\r\n\n",
        ENDINGS["cr_cr_lf"].decode(),
        "\r\r\n\r\n",
        "a\r\nb\r",
        "no carriage return\n",
        "",
    ],
    ids=[
        "lf",
        "crlf",
        "lf_then_crlf",
        "crlf_then_lf",
        "cr_cr_lf",
        "cr_cr_lf_crlf",
        "ends_in_cr",
        "no_cr",
        "empty",
    ],
)
def test_the_governed_newlines_are_the_rule_on_every_text(text: str) -> None:
    assert governed_newlines(text) == _CRLF_NOT_AFTER_CR.sub("\n", text)


@pytest.mark.parametrize("case", list(ENDINGS))
def test_the_scan_reads_the_frontmatter_the_reader_reads_from_the_bytes(
    tmp_path: Path, case: str
) -> None:
    root = _layer(tmp_path, {CASE: ENDINGS[case]})
    doc = next(d for d in scan_categories(str(root), _manifest(root)).docs if d.rel_path == CASE)
    fm = parse_frontmatter(ENDINGS[case].decode("utf-8"))
    assert (doc.frontmatter, doc.frontmatter_error) == (fm.data, fm.error)


INDEXED = {
    "lf": ("declared", "Declared title"),
    "crlf": ("declared", "Declared title"),
    "cr": ("case", "Heading"),
    "cr_ending_the_opening_fence": ("case", "Heading"),
    "cr_cr_lf": ("case", "Heading"),
}


@pytest.mark.parametrize("case", list(INDEXED))
def test_leji_index_takes_the_entry_from_the_frontmatter_the_fences_open(
    tmp_path: Path, case: str
) -> None:
    root = _layer(tmp_path, {CASE: ENDINGS[case]})
    assert _indexed(root, CASE) == INDEXED[case]


FOUND = {
    "cr": [],
    "cr_ending_the_opening_fence": [],
    "cr_cr_lf": [],
    "cr_ending_the_closing_fence": [("document-frontmatter", "error", UNTERMINATED)],
    "cr_ending_the_line_before_the_closing_fence": [
        ("document-frontmatter", "error", UNTERMINATED)
    ],
}


@pytest.mark.parametrize("case", list(FOUND))
def test_leji_validate_reports_only_a_block_the_fences_leave_unclosed(
    tmp_path: Path, case: str
) -> None:
    root = _layer(tmp_path, {CASE: ENDINGS[case]})
    assert _found_at(root, CASE) == FOUND[case]


def test_a_decision_record_so_written_is_missing_its_frontmatter(tmp_path: Path) -> None:
    # Read as a block, its fields make a valid record.
    lines = ("---", "id: case-record", "title: Case record", "status: accepted")
    lines += ("date: 2026-06-12", "---", "# Case record", "Text.")
    record = "docs/decisions/0002-case.md"
    root = _layer(tmp_path, {record: _ended("\r", lines=lines)})
    assert _found_at(root, record) == [("decision-frontmatter", "error", MISSING)]


def test_an_agent_profile_so_written_is_missing_its_frontmatter(tmp_path: Path) -> None:
    # Read as a block, its fields break the profile schema.
    profile = "docs/agents/case.md"
    root = _layer(tmp_path, {profile: ENDINGS["cr"]})
    assert _found_at(root, profile) == [("profile-frontmatter", "error", MISSING)]


def test_a_profile_bound_outside_the_profiles_directory_so_written_is_missing_its_frontmatter(
    tmp_path: Path,
) -> None:
    # The profile set and the agents-map check each read the file. `leji validate` reports
    # what the second finds; inheritance resolves against what the first finds.
    bound = "docs/roles/case.md"
    root = _layer(tmp_path, {bound: ENDINGS["cr"]}, {"agents": {"reviewer": bound}})
    profile = next(p for p in scan_profile_set(str(root), _manifest(root)) if p.rel_path == bound)
    assert [(f.rule, f.severity, f.message) for f in profile.findings] == [
        ("profile-frontmatter", "error", MISSING)
    ]
    assert _found_at(root, bound) == [("profile-frontmatter", "error", MISSING)]


ACTOR_PROFILE = ("---", "id: reviewer", "name: Reviewer", "role: reviewer", "invocation:")
ACTOR_PROFILE += ("  command: codex exec <prompt>", "requiredRead:", "  - docs/boot-profile.md")
ACTOR_PROFILE += ("mustAskWhen:", "  - always", "---", "# Reviewer")


@pytest.mark.parametrize(("ending", "declared"), [("\n", True), ("\r", False)], ids=["lf", "cr"])
def test_an_actor_backed_profile_declares_invocation_only_in_a_block_its_fences_open(
    tmp_path: Path, ending: str, declared: bool
) -> None:
    profile = "docs/agents/reviewer.md"
    actor = {"roles": ["reviewer"], "commands": {"reviewer": "codex exec <prompt>"}}
    manifest = {"agents": {"reviewer": profile}, "actors": {"codex": actor}}
    root = _layer(tmp_path, {profile: _ended(ending, lines=ACTOR_PROFILE)}, manifest)
    rules = [rule for rule, _, _ in _found_at(root, profile)]
    assert ("actor-profile-invocation" in rules) is declared


def test_the_link_gate_reads_such_a_documents_first_block_as_prose(tmp_path: Path) -> None:
    lines = ("---", "id: declared", "title: See [the notes](./missing.md)", *DECLARED[3:])
    root = _layer(tmp_path, {CASE: _ended("\r", lines=lines)})
    links = [f for f in validate_layer(str(root)).findings if f.path == CASE]
    assert [(f.rule, f.line, f.construct) for f in links] == [
        ("link-unresolved", 1, "./missing.md")
    ]


@pytest.mark.parametrize(
    ("target", "found"),
    [("overview.md", []), ("missing.md", [("link-unresolved", 8, "missing.md")])],
    ids=["present", "absent"],
)
def test_a_crlf_documents_reference_definition_resolves_without_the_carriage_return(
    tmp_path: Path, target: str, found: list
) -> None:
    root = _layer(tmp_path, {CASE: _ended("\r\n", lines=(*DECLARED, "", f"[ref]: {target}"))})
    links = [f for f in validate_layer(str(root)).findings if f.path == CASE]
    assert [(f.rule, f.line, f.construct) for f in links] == found


def test_the_viewer_titles_and_labels_such_a_document_without_its_frontmatter(
    tmp_path: Path,
) -> None:
    root = _layer(tmp_path, {CASE: ENDINGS["cr"]})
    assert _doc_title(str(root), CASE) == "Heading"
    assert _sidebar_label(str(root), CASE, "domain/case.md") == "Case"


def test_an_index_holding_such_a_documents_earlier_entry_reads_stale_once_and_keeps_its_id(
    tmp_path: Path,
) -> None:
    root = _layer(tmp_path, {CASE: ENDINGS["lf"]})
    assert main(["index", "--root", str(root)]) == 0
    # The entry an index written by reading the block holds for the lone-CR bytes.
    (root / CASE).write_bytes(ENDINGS["cr"])
    stored = json.loads((root / INDEX).read_bytes())
    entry = next(e for e in stored["entries"] if e["path"] == CASE)
    entry["contentHash"] = _content_hash(str(root), CASE)[0]
    (root / INDEX).write_bytes(serialize_index(stored).encode())
    assert (entry["id"], entry["title"]) == ("declared", "Declared title")
    assert check_index(str(root), _manifest(root)).stale is True
    assert _indexed(root, CASE) == ("declared", "Heading")
    assert check_index(str(root), _manifest(root)).stale is False


def test_a_carriage_return_alone_inside_a_double_quoted_value_folds_into_one_line(
    tmp_path: Path,
) -> None:
    root = _layer(tmp_path, {CASE: ENDINGS["cr_inside_a_quoted_value"]})
    assert _indexed(root, CASE) == ("declared", "one two")


# Hardening, as the write scan above is: a text-mode read turns a carriage return alone
# into a line feed before the frontmatter reader sees it. A call is a hit when it reads
# with the governed decode through such a stream: `read_text` with that handler; `open`
# with it and no `newline=""`; `read_text_within` with it and no
# `keep_line_endings=True`; `_read_text_within` with no `keep_line_endings=True`; and
# `TextIOWrapper` with no `newline=""`. A hit is named by its file and function.

KEPT_TRANSLATING_READS = {
    "layer.py _read_text_within": "its own default branch, which no caller takes",
    "validate.py content_findings": "the content lint, whose text no frontmatter reader reads",
}


def _keyword(call: ast.Call, keyword: str) -> ast.expr | None:
    return next((k.value for k in call.keywords if k.arg == keyword), None)


def _governed_decode(errors: ast.expr | None) -> bool:
    if isinstance(errors, ast.Name):
        return errors.id == "GOVERNED_TEXT_ERRORS"
    return isinstance(errors, ast.Attribute) and errors.attr == "GOVERNED_TEXT_ERRORS"


def _is_constant(arg: ast.expr | None, value: object) -> bool:
    return isinstance(arg, ast.Constant) and arg.value == value and type(arg.value) is type(value)


def _translating_read(call: ast.Call) -> bool:
    func = call.func
    if isinstance(func, ast.Name):
        name, receiver = func.id, None
    elif isinstance(func, ast.Attribute):
        name = func.attr
        receiver = func.value.id if isinstance(func.value, ast.Name) else ""
    else:
        return False
    kept = _is_constant(_keyword(call, "keep_line_endings"), True)
    if name == "read_text":
        # Path.read_text(encoding, errors).
        return _governed_decode(_argument(call, "errors", 1))
    if name == "open" and receiver != "os":
        # open(file, mode, buffering, encoding, errors, newline), and Path.open without file.
        at = 4 if receiver is None or receiver in _MODULE_RECEIVERS else 3
        newline = _argument(call, "newline", at + 1)
        return _governed_decode(_argument(call, "errors", at)) and not _is_constant(newline, "")
    if name == "read_text_within":
        return _governed_decode(_keyword(call, "errors")) and not kept
    if name == "_read_text_within":
        return not kept
    if name == "TextIOWrapper":
        # TextIOWrapper(buffer, encoding, errors, newline).
        return not _is_constant(_argument(call, "newline", 3), "")
    return False


def _translating_reads(tree: ast.AST) -> list[str]:
    """The function around each translating read in ``tree``, in source order."""
    found: list[str] = []

    def visit(node: ast.AST, where: str) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.Call) and _translating_read(child):
                found.append(where)
            inner = (
                child.name if isinstance(child, ast.FunctionDef | ast.AsyncFunctionDef) else where
            )
            visit(child, inner)

    visit(tree, "<module>")
    return found


def test_no_production_source_reads_a_governed_document_through_a_translating_text_stream() -> None:
    files = sorted(SRC_DIR.rglob("*.py"))
    assert files, "the scan loaded no source files"
    hits = sorted(
        f"{path.relative_to(SRC_DIR).as_posix()} {where}"
        for path in files
        for where in _translating_reads(ast.parse(path.read_text(encoding="utf-8")))
    )
    assert hits == sorted(KEPT_TRANSLATING_READS), (
        f"governed documents read through a translating text stream: {', '.join(hits)}"
    )
