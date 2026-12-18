"""Direct unit coverage for the ``leji-index`` block parser, mirroring
packages/sdk/test/indexfile.test.ts and the Go parser tests. The shared fixtures
exercise it end to end; what is pinned here is the whitespace alphabet, which is the
porting contract and the one thing three runtimes cannot be trusted to agree on by
themselves."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from leji.indexfile import parse_index_file
from leji.layer import _read_text_within, resolve_category_assignments
from leji.manifest import load_manifest


def _paths(parsed) -> list[str]:
    return [e.path for e in parsed.entries]


def test_a_leading_bom_does_not_decide_whether_the_fence_exists() -> None:
    # Reproduced divergence: the BOM survived into the first line, and each runtime's
    # own trim disagreed about whether it was whitespace, so the same file parsed in
    # Node and failed with ``index-file-parse`` here and in Go.
    parsed = parse_index_file("\ufeff```leji-index\n- path: docs/a.md\n```\n")
    assert parsed.errors == []
    assert _paths(parsed) == ["docs/a.md"]


def test_whitespace_in_the_grammar_is_ascii_space_and_tab_only() -> None:
    # Reproduced divergence: an NBSP before a trailing ``#`` opened a comment under
    # JavaScript's and Python's ``\s`` but not Go's, so one entry named two different
    # paths depending on which SDK read it. Under the ASCII alphabet all three keep
    # the ``#`` in the path, and the layer reports it missing rather than inventing
    # one.
    nbsp = parse_index_file("```leji-index\n- path: docs/a.md\u00a0# note\n```\n")
    assert nbsp.errors == []
    assert _paths(nbsp) == ["docs/a.md\u00a0# note"]
    # A space-preceded ``#`` is still a comment, and padding is still stripped.
    ascii_line = parse_index_file("```leji-index\n   - path: docs/a.md \t# note\t \n```\n")
    assert _paths(ascii_line) == ["docs/a.md"]
    # Non-ASCII padding around an entry is not padding: the line does not parse.
    padded = parse_index_file("```leji-index\n\u00a0- path: docs/a.md\n```\n")
    assert padded.entries == []
    assert len(padded.errors) == 1
    assert padded.errors[0].startswith("line 2: unparseable entry ")
    # A fence line padded with U+00A0 is not a fence line either, in any SDK.
    assert parse_index_file("\u00a0```leji-index\n- path: docs/a.md\n```\n").errors == [
        "no leji-index block found in this index file"
    ]


def test_a_fence_carrying_junk_after_the_tag_is_a_reportable_block() -> None:
    # The ``leji-mounts`` behavior, now shared: the fence opens and the grammar
    # rejects what follows, instead of the whole block vanishing from the scan.
    parsed = parse_index_file("```leji-index record extra\n- path: docs/a.md\n```\n")
    assert parsed.errors == [
        'line 1: unknown leji-index block kind "record extra" (expected intent or record)'
    ]
    assert _paths(parsed) == ["docs/a.md"]
    assert parsed.entries[0].kind == "intent"


# The grammar splits lines on LF, with one CR directly before it tolerated, so a
# carriage return that no line feed follows, U+2028 and U+2029 are characters of the
# line they stand in. The rows are the reference suite's, in its order, and the Go
# suite holds them too. Each character is written as an escape, so a row is legible in
# a diff.
_FENCE = "```"
_UNTERMINATED = "unterminated leji-index block (no closing fence)"
_NO_BLOCK = "no leji-index block found in this index file"


def _index_block(*lines: str) -> str:
    return f"{_FENCE}leji-index\n" + "\n".join(lines) + f"\n{_FENCE}\n"


_LINE_ROWS = [
    pytest.param(
        (_index_block("- path: docs/k\rx/"),),
        ["docs/k\rx/"],
        [],
        id="a carriage return inside a path is part of the path",
    ),
    pytest.param(
        (_index_block("- path: docs/k\u2028x/"),),
        ["docs/k\u2028x/"],
        [],
        id="U+2028 inside a path is part of the path",
    ),
    pytest.param(
        (_index_block("- path: docs/k\u2029x/"),),
        ["docs/k\u2029x/"],
        [],
        id="U+2029 inside a path is part of the path",
    ),
    pytest.param(
        (f"{_FENCE}leji-index\n- path: docs/t\r\r\n{_FENCE}\n",),
        ["docs/t\r"],
        [],
        id="an entry line ending CR, CR, LF keeps the first CR in the path",
    ),
    pytest.param(
        (f"{_FENCE}leji-index\n- path: docs/t\r",),
        ["docs/t\r"],
        [_UNTERMINATED],
        id="a last line ending in a CR with no LF keeps the CR, and the block is unterminated",
    ),
    pytest.param(
        (_index_block("- path: docs/a/ # x\ry"),),
        ["docs/a/"],
        [],
        id="a carriage return inside a trailing comment is part of the comment",
    ),
    pytest.param(
        (_index_block("- path: docs/a/ # x\u2028y"),),
        ["docs/a/"],
        [],
        id="U+2028 inside a trailing comment is part of the comment",
    ),
    pytest.param(
        (_index_block("- path: docs/k\u2029x/ # c"),),
        ["docs/k\u2029x/"],
        [],
        id="U+2029 inside a path before a trailing comment is part of the path",
    ),
    pytest.param(
        (_index_block("- path: docs/a/\u2028"),),
        ["docs/a/\u2028"],
        [],
        id="U+2028 as the last character of an entry line is part of the path",
    ),
    pytest.param(
        (f"{_FENCE}leji-index\n- path: docs/a/\r\n{_FENCE}\n",),
        ["docs/a/"],
        [],
        id="pin: a CRLF entry line loses the CR before its LF",
    ),
    pytest.param(
        (_index_block("- path:\rdocs/a/"),),
        [],
        ['line 2: unparseable entry "- path:\\rdocs/a/" (expected "- path: <path>")'],
        id='pin: a carriage return between "- path:" and the path is not padding',
    ),
    pytest.param(
        (f"{_FENCE}leji-index\r- path: docs/a/\n{_FENCE}\n",),
        [],
        [_NO_BLOCK],
        id="pin: a carriage return after the tag opens no block",
    ),
    pytest.param(
        (f"{_FENCE}leji-index\u2028\n- path: docs/a/\n{_FENCE}\n",),
        [],
        [_NO_BLOCK],
        id="pin: U+2028 after the tag opens no block",
    ),
    pytest.param(
        (f"{_FENCE}leji-index\n- path: docs/a/\n\r{_FENCE}\n",),
        ["docs/a/"],
        ['line 3: unparseable entry "\\r```" (expected "- path: <path>")', _UNTERMINATED],
        id="pin: a carriage return before the closing backticks makes no closing fence",
    ),
    pytest.param(
        (f"{_FENCE}leji-index\r- path: docs/a/\r- path: docs/b/\r{_FENCE}\r",),
        [],
        [_NO_BLOCK],
        id="pin: a file whose every line ends in a CR alone holds no block",
    ),
    pytest.param(
        ("# D\rmore\n\n" + _index_block("- path: docs/a/", "not an entry"),),
        ["docs/a/"],
        ['line 5: unparseable entry "not an entry" (expected "- path: <path>")'],
        id="pin: a carriage return in the prose above a block adds nothing to a line number",
    ),
    pytest.param(
        (_index_block("# a\u2029b", "- path: docs/a/"),),
        ["docs/a/"],
        [],
        id="pin: U+2029 inside a full-line comment is part of the comment",
    ),
    pytest.param(
        (
            _index_block("- path: docs/a/", "- path: docs/b/"),
            _index_block("- path: docs/a/", "- path: docs/b/").replace("\n", "\r\n"),
        ),
        ["docs/a/", "docs/b/"],
        [],
        id="pin: a two-entry file reads the same with LF and with CRLF endings",
    ),
]


@pytest.mark.parametrize(("texts", "entries", "errors"), _LINE_ROWS)
def test_a_line_is_split_on_lf_alone_so_a_lone_cr_u2028_and_u2029_stay_in_it(
    texts: tuple[str, ...], entries: list[str], errors: list[str]
) -> None:
    for text in texts:
        parsed = parse_index_file(text)
        assert _paths(parsed) == entries
        assert parsed.errors == errors


def _layer_with_domain_index(directory: Path, index: bytes) -> list[tuple[str, str]]:
    """A minimal context layer whose one domain index file holds ``index`` as written
    (bytes, so no line ending is translated on the way to disk), with one document
    under ``docs/domain/``: the index findings the context layer's read gives, as
    (rule, message), and then each assigned document's path, as ("assigned", path)."""
    (directory / "docs" / "context").mkdir(parents=True)
    (directory / "docs" / "domain").mkdir(parents=True)
    (directory / "leji.json").write_text(
        json.dumps(
            {
                "leji": "1.0",
                "name": "fixture",
                "rootPath": "docs/",
                "bootProfilePath": "docs/boot-profile.md",
                "categories": {"domain": {"indexes": ["docs/context/domain.md"]}},
                "owners": {"primary": {"name": "Fixture Owner"}},
            }
        ),
        encoding="utf-8",
    )
    (directory / "docs" / "boot-profile.md").write_text(
        "# Boot Profile\n\n## Identity\n\nA fixture.\n", encoding="utf-8"
    )
    (directory / "docs" / "domain" / "note.md").write_text("# Note\n\nbody\n", encoding="utf-8")
    (directory / "docs" / "context" / "domain.md").write_bytes(index)
    manifest = load_manifest(str(directory)).manifest
    assert manifest is not None
    assignments, findings, _shadowed = resolve_category_assignments(str(directory), manifest)
    return [(f.rule, f.message) for f in findings if f.rule.startswith("index-")] + [
        ("assigned", rel) for rel in sorted(assignments)
    ]


def test_the_layer_reads_an_index_file_with_its_line_endings_kept(tmp_path: Path) -> None:
    # Read in text mode, a carriage return on its own would become a line feed before the
    # parser saw it: one entry would read as two lines, a file whose lines end in a CR
    # alone as a block, and every later line number would be one too high. The expected
    # findings are the Node and Go CLIs' on the same files.
    assert _layer_with_domain_index(
        tmp_path / "entry", f"{_FENCE}leji-index\n- path: docs/k\rx/\n{_FENCE}\n".encode()
    ) == [("index-entry-missing", 'entry "docs/k\rx/" does not exist')]
    assert _layer_with_domain_index(
        tmp_path / "cr-only",
        f"{_FENCE}leji-index\r- path: docs/a/\r- path: docs/b/\r{_FENCE}\r".encode(),
    ) == [("index-file-parse", _NO_BLOCK)]
    assert _layer_with_domain_index(
        tmp_path / "prose",
        ("# D\rmore\n\n" + _index_block("- path: docs/domain/", "not an entry")).encode(),
    ) == [
        (
            "index-file-parse",
            'line 5: unparseable entry "not an entry" (expected "- path: <path>")',
        ),
        ("assigned", "docs/domain/note.md"),
    ]


def test_a_crlf_index_file_reads_as_its_lf_copy(tmp_path: Path) -> None:
    # The table's two-entry file, through the context layer's read: keeping the endings
    # changes nothing for a file without the three characters, CRLF or not.
    lf = _index_block("- path: docs/a/", "- path: docs/b/")
    expected = [
        ("index-entry-missing", 'entry "docs/a/" does not exist'),
        ("index-entry-missing", 'entry "docs/b/" does not exist'),
    ]
    assert _layer_with_domain_index(tmp_path / "lf", lf.encode()) == expected
    assert (
        _layer_with_domain_index(tmp_path / "crlf", lf.replace("\n", "\r\n").encode()) == expected
    )


def test_read_text_within_translates_line_endings_unless_asked_to_keep_them(
    tmp_path: Path,
) -> None:
    # The default read is the one every other caller keeps; the index read asks for
    # the endings kept. Containment and the file test come first either way.
    base = Path(os.path.realpath(tmp_path))
    root = base / "layer"
    root.mkdir()
    (base / "away.md").write_bytes(b"a\rb\r\nc")
    (root / "mixed.md").write_bytes(b"a\rb\r\nc")
    (root / "escape.md").symlink_to(base / "away.md")
    (root / "bad.md").write_bytes(b"\xff")

    assert _read_text_within(str(root), root / "mixed.md") == "a\nb\nc"
    assert _read_text_within(str(root), root / "mixed.md", keep_line_endings=True) == "a\rb\r\nc"
    assert _read_text_within(str(root), root / "escape.md") is None
    assert _read_text_within(str(root), root / "escape.md", keep_line_endings=True) is None
    # A governed document that is not valid UTF-8 reads with U+FFFD, as the reference reads it.
    assert _read_text_within(str(root), root / "bad.md") == "\N{REPLACEMENT CHARACTER}"
    assert (
        _read_text_within(str(root), root / "bad.md", keep_line_endings=True)
        == "\N{REPLACEMENT CHARACTER}"
    )
