"""Mirrors document-frontmatter.test.ts: a governed document whose frontmatter block the
reader refuses is an error at the document, ``document-frontmatter``, with the reader's
own message. A file another frontmatter rule already reads (a bound profile, a decision
record) keeps that rule's one finding. Each case edits a temp copy of the minimal layer,
whose domain and decisions indexes each hold one directory entry."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import load_manifest, validate_layer, write_index
from leji.findings import Finding
from leji.frontmatter import parse_frontmatter
from leji.layer import scan_categories

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES = REPO_ROOT / "fixtures"

CASE = "docs/domain/case.md"
DOMAIN_INDEX = "docs/context/domain.md"
DECISIONS_INDEX = "docs/context/decisions.md"
UNTERMINATED = "unterminated frontmatter block"
NOT_A_MAPPING = "frontmatter is not a YAML mapping"


def _minimal_layer(tmp_path: Path, name: str = "layer") -> Path:
    dest = tmp_path / name
    copy_tree(FIXTURES / "valid-minimal-core", dest)
    return dest


def _write_file(layer: Path, rel: str, text: str) -> None:
    """Written as UTF-8 bytes, so a CRLF case reaches the reader as authored on every
    platform."""
    at = layer / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_bytes(text.encode("utf-8"))


def _add_entry(layer: Path, index_rel: str, entry: str) -> None:
    """Add ``entry`` as the last entry of the index file at ``index_rel``."""
    at = layer / index_rel
    text = at.read_text(encoding="utf-8")
    assert text.endswith("\n```\n"), f"the index block of {index_rel} ends the file"
    at.write_text(text[: -len("```\n")] + f"- path: {entry}\n```\n", encoding="utf-8")


def _set_manifest(layer: Path, edit: Callable[[dict], None]) -> None:
    p = layer / "leji.json"
    m = json.loads(p.read_text(encoding="utf-8"))
    edit(m)
    p.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")


def _at_path(findings: list[Finding], rel: str) -> list[tuple[str, str, str]]:
    """Each finding at ``rel`` as its rule, severity and message."""
    return [(f.rule, f.severity, f.message) for f in findings if f.path == rel]


def _doc(lines: list[str]) -> str:
    """A block followed by a heading and a line of prose."""
    return "\n".join(["---", *lines, "---", "", "# Case", "", "Text.", ""])


def _copies(count: int, item: str) -> str:
    """A flow sequence of ``count`` copies of ``item``."""
    return "[" + ", ".join([item] * count) + "]"


OPEN = "---\nid: case\nsummary: An open block.\n\n# Case\n\nText.\n"

# Each shape counted as not parsing, and its message; None where the message is the YAML
# library's own, which differs by SDK as it does on a profile.
REFUSED: list[tuple[str, str, str | None]] = [
    ("an opening fence with no closing one", OPEN, UNTERMINATED),
    ("an opening fence with no closing one, CRLF", OPEN.replace("\n", "\r\n"), UNTERMINATED),
    (
        "a horizontal rule, a heading and prose, and no second rule",
        "---\n# Case\n\nProse.\n",
        UNTERMINATED,
    ),
    ("a block holding plain words", _doc(["just some words"]), NOT_A_MAPPING),
    ("a block holding a sequence", _doc(["- one", "- two"]), NOT_A_MAPPING),
    ("a block with nothing between the fences", _doc([]), NOT_A_MAPPING),
    ("a block holding a comment only", _doc(["# a comment"]), NOT_A_MAPPING),
    (
        "a horizontal rule, a line of prose, a second rule",
        "---\nA line of prose.\n---\n\nText.\n",
        NOT_A_MAPPING,
    ),
    ("a horizontal rule, a heading, a second rule", "---\n# Case\n---\n\nText.\n", NOT_A_MAPPING),
    ("an unclosed flow sequence", _doc(["id: case", "summary: [unclosed"]), None),
    ("a list item indented by a tab", _doc(["id: case", "owners:", "\t- Jo"]), None),
    ("a colon in an unquoted title", _doc(["id: case", "title: Notes: part two"]), None),
    ("an unclosed quote", _doc(["id: case", 'summary: "unclosed']), None),
    ("a key given twice", _doc(["id: case", "id: again"]), "invalid YAML: duplicate key: id"),
    (
        "a character YAML does not allow",
        _doc(["id: case", "summary: a\u0001b"]),
        "invalid YAML: the frontmatter holds U+0001, a character YAML does not allow",
    ),
    (
        "a sequence used as a key",
        _doc(["[a, b]: c"]),
        "invalid YAML: a sequence or a mapping is used as a mapping key",
    ),
    (
        "a mapping used as a key",
        _doc(["? {a: b}", ": c"]),
        "invalid YAML: a sequence or a mapping is used as a mapping key",
    ),
    (
        "an alias to a node containing it",
        _doc(["kind: &a [*a]"]),
        "invalid YAML: an alias refers to a node that contains it",
    ),
    (
        "a block nested 101 levels",
        _doc(["kind: " + "[" * 100 + "x" + "]" * 100]),
        "invalid YAML: the frontmatter nests more than 100 levels",
    ),
    (
        "aliases that bring in 1,000,001 values",
        _doc(["a0: &a0 x", f"a: &a {_copies(9999, 'x')}", f"b: [{', '.join(['*a'] * 100)}, *a0]"]),
        "invalid YAML: the aliases bring in more than 1000000 values",
    ),
]


@pytest.mark.parametrize(
    ("text", "expected"),
    [(text, expected) for _, text, expected in REFUSED],
    ids=[label for label, _, _ in REFUSED],
)
def test_governed_document_whose_frontmatter_block_does_not_parse_is_document_frontmatter_error(
    tmp_path: Path, text: str, expected: str | None
) -> None:
    layer = _minimal_layer(tmp_path)
    _write_file(layer, CASE, text)
    message = expected
    if message is None:
        message = parse_frontmatter(text).error or ""
        assert message.startswith("invalid YAML: "), message
    assert _at_path(validate_layer(str(layer)).findings, CASE) == [
        ("document-frontmatter", "error", message)
    ]


# Shapes the reader reads, or sees no block in.
READ: list[tuple[str, str]] = [
    ("a block that parses", _doc(["id: case", "summary: A parsed block."])),
    (
        "a block that parses, CRLF",
        _doc(["id: case", "summary: A parsed block."]).replace("\n", "\r\n"),
    ),
    ("no block", "# Case\n\nText.\n"),
    ("an opening fence followed by a space", "--- \nid: case\n---\n\n# Case\n"),
    (
        "a byte order mark before the fence",
        "\N{ZERO WIDTH NO-BREAK SPACE}---\nid: case\n---\n\n# Case\n",
    ),
    ("a blank first line", "\n---\nid: case\n---\n\n# Case\n"),
]


@pytest.mark.parametrize("text", [text for _, text in READ], ids=[label for label, _ in READ])
def test_governed_document_whose_frontmatter_parses_or_that_has_none_is_reported_as_before(
    tmp_path: Path, text: str
) -> None:
    untouched = validate_layer(str(_minimal_layer(tmp_path, "untouched"))).findings
    layer = _minimal_layer(tmp_path)
    _write_file(layer, CASE, text)
    findings = validate_layer(str(layer)).findings
    assert _at_path(findings, CASE) == []
    assert [f for f in findings if f.rule == "document-frontmatter"] == []
    assert findings == untouched


def _open(id_: str) -> str:
    """A file with an ``id``, a second key and no closing fence."""
    return f"---\nid: {id_}\nname: {id_}\n\n# {id_}\n"


def _record_in_records_directory(layer: Path) -> None:
    _write_file(layer, "docs/decisions/0002-broken.md", _open("0002-broken"))


def _record_the_domain_category_wins(layer: Path) -> None:
    _write_file(layer, "docs/decisions/0002-broken.md", _open("0002-broken"))
    _add_entry(layer, DOMAIN_INDEX, "docs/decisions/0002-broken.md")


def _readme_named_by_a_file_entry(layer: Path) -> None:
    _write_file(layer, "docs/decisions/README.md", _open("decisions-readme"))
    _add_entry(layer, DECISIONS_INDEX, "docs/decisions/README.md")


def _bind_reviewer(spelling: str) -> Callable[[Path], None]:
    def setup(layer: Path) -> None:
        _write_file(layer, "docs/domain/reviewer.md", _open("reviewer"))
        _set_manifest(layer, lambda m: m.__setitem__("agents", {"reviewer": spelling}))

    return setup


def _document_under_two_spellings(layer: Path) -> None:
    _write_file(layer, CASE, _open("case"))
    _add_entry(layer, DOMAIN_INDEX, "docs/./domain/case.md")


# Each setup, and what each path it names gets: the rules of its findings.
ONE_FINDING: list[tuple[str, Callable[[Path], None], dict[str, list[str]]]] = [
    (
        "(i) a decision record the decisions directory entry selects",
        _record_in_records_directory,
        {"docs/decisions/0002-broken.md": ["decision-frontmatter"]},
    ),
    (
        "(ii) a file in the records directory that the domain category wins",
        _record_the_domain_category_wins,
        {"docs/decisions/0002-broken.md": ["decision-frontmatter"]},
    ),
    (
        "(iii) a README the decisions index names by a file entry",
        _readme_named_by_a_file_entry,
        {"docs/decisions/README.md": ["document-frontmatter"]},
    ),
    (
        "(iv) a bound profile in a governed directory",
        _bind_reviewer("docs/domain/reviewer.md"),
        {"docs/domain/reviewer.md": ["profile-frontmatter"]},
    ),
    (
        "(v) a bound profile in a governed directory, bound under another spelling",
        _bind_reviewer("docs/./domain/reviewer.md"),
        {"docs/./domain/reviewer.md": ["profile-frontmatter"], "docs/domain/reviewer.md": []},
    ),
    (
        "(vi) a document an index names under two spellings, reported at the one that sorts first",
        _document_under_two_spellings,
        {"docs/./domain/case.md": ["document-frontmatter"], CASE: []},
    ),
]


@pytest.mark.parametrize(
    ("setup", "expected"),
    [(setup, expected) for _, setup, expected in ONE_FINDING],
    ids=[label for label, _, _ in ONE_FINDING],
)
def test_file_the_profile_set_or_decision_record_scan_reads_keeps_its_own_rules_finding(
    tmp_path: Path, setup: Callable[[Path], None], expected: dict[str, list[str]]
) -> None:
    """And a README gets document-frontmatter."""
    layer = _minimal_layer(tmp_path)
    setup(layer)
    findings = validate_layer(str(layer)).findings
    for rel, rules in expected.items():
        assert [rule for rule, _, _ in _at_path(findings, rel)] == rules, rel
    assert [
        f for f in findings if f.rule == "document-frontmatter" and f.path not in expected
    ] == []


def _scan_layer(tmp_path: Path) -> Path:
    """A refused block, a block that parses and no block, side by side."""
    layer = _minimal_layer(tmp_path)
    _write_file(layer, "docs/domain/open.md", _open("declared-open"))
    _write_file(layer, "docs/domain/parsed.md", _doc(["id: parsed", "summary: A parsed block."]))
    _write_file(layer, "docs/domain/plain.md", "# Plain\n\nText.\n")
    return layer


def test_the_scans_document_carries_the_readers_error_and_the_scan_reports_nothing_more(
    tmp_path: Path,
) -> None:
    layer = _scan_layer(tmp_path)
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    scan = scan_categories(str(layer), manifest)
    carried = {
        d.rel_path: d.frontmatter_error
        for d in scan.docs
        if d.rel_path.startswith("docs/domain/") and d.rel_path != "docs/domain/overview.md"
    }
    assert carried == {
        "docs/domain/open.md": UNTERMINATED,
        "docs/domain/parsed.md": None,
        "docs/domain/plain.md": None,
    }
    assert scan.findings == []


def test_the_index_is_written_and_the_document_keeps_its_file_name_as_its_id(
    tmp_path: Path,
) -> None:
    layer = _scan_layer(tmp_path)
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    result = write_index(str(layer), manifest)
    assert [f for f in result.findings if f.severity == "error"] == []
    entries = (result.index or {}).get("entries", [])
    entry = next((e for e in entries if e.get("path") == "docs/domain/open.md"), None)
    assert entry is not None and entry.get("id") == "open"
    assert (layer / "docs" / "context-index.json").is_file()
