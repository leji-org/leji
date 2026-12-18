"""Frontmatter edge cases mirroring packages/sdk/test/frontmatter.test.ts."""

import pytest

from leji.frontmatter import _FENCE, parse_frontmatter
from leji.layer import ScannedProfile, resolve_agent_profile
from leji.schemas import schema_errors


def test_document_without_frontmatter_passes_through() -> None:
    fm = parse_frontmatter("# Title\n\nBody.\n")
    assert fm.data is None
    assert fm.error is None


def test_unterminated_block_is_error() -> None:
    fm = parse_frontmatter("---\nid: x\n# never closed\n")
    assert "unterminated" in (fm.error or "")


def test_non_mapping_frontmatter_is_error() -> None:
    fm = parse_frontmatter("---\n- just\n- a list\n---\n\nBody.\n")
    assert fm.data is None
    assert "not a YAML mapping" in (fm.error or "")


def test_invalid_yaml_is_error_body_recovered() -> None:
    fm = parse_frontmatter("---\nid: [unclosed\n---\n\nBody.\n")
    assert fm.data is None
    assert "invalid YAML" in (fm.error or "")
    assert "Body" in fm.body


# --- CRLF line endings ---
# A Windows contributor or core.autocrlf=true authors every line with \r\n, and the
# block's last line must keep its whole terminator. Python already read these files
# correctly; these tests pin that, so the three SDKs cannot drift apart again.


def crlf(*lines: str) -> str:
    """Join lines with CRLF terminators, the way a Windows editor writes a file."""
    return "".join(f"{line}\r\n" for line in lines)


def scanned(rel_path: str, text: str) -> ScannedProfile:
    """The scan result a profile's bytes produce, as _scan_frontmatter_artifact builds it."""
    fm = parse_frontmatter(text)
    return ScannedProfile(rel_path=rel_path, frontmatter=fm.data, body=fm.body, findings=[])


def test_crlf_last_field_keeps_no_trailing_carriage_return() -> None:
    fm = parse_frontmatter(crlf("---", "id: reviewer", "role: reviewer", "---", "", "Body."))
    assert fm.error is None
    assert fm.data is not None and fm.data["role"] == "reviewer"
    assert fm.body == "\r\nBody.\r\n"


def test_crlf_inherits_last_key_passes_schema_and_resolves() -> None:
    base = scanned(
        "docs/agents/core.md",
        crlf(
            "---",
            "id: core",
            "name: Core",
            "role: core",
            "requiredRead:",
            "  - docs/boot-profile.md",
            "mustAskWhen:",
            "  - always",
            "---",
            "",
            "# Core",
        ),
    )
    derived = scanned(
        "docs/agents/reviewer.md",
        crlf(
            "---",
            "id: reviewer",
            "name: Reviewer",
            "role: reviewer",
            "inherits: core",
            "---",
            "",
            "# Reviewer",
        ),
    )
    assert schema_errors("agent-profile", derived.frontmatter) == []
    resolved = resolve_agent_profile(derived, [base, derived])
    assert resolved.findings == []
    assert resolved.source_ids == ["core", "reviewer"]


def test_crlf_blank_line_before_closing_fence_parses() -> None:
    fm = parse_frontmatter(crlf("---", "id: reviewer", "role: reviewer", "", "---", "", "Body."))
    assert fm.error is None
    assert fm.data is not None and fm.data["role"] == "reviewer"


def test_crlf_decision_record_reports_schema_defect_not_yaml_error() -> None:
    fm = parse_frontmatter(
        crlf(
            "---",
            "id: crlf-record",
            "title: CRLF record",
            "date: 2026-07-28",
            "status: maybe",
            "",
            "---",
            "",
            "Body.",
        )
    )
    assert fm.error is None
    errors = schema_errors("decision-record", fm.data)
    assert len(errors) == 1
    assert errors[0].startswith("/status ")


@pytest.mark.parametrize(
    ("block", "want"),
    [("\r\nrole: reviewer\r\n---\r\n", "\r\n"), ("\nrole: reviewer\n---\n", "\n")],
)
def test_fence_group_spans_the_whole_line_terminator(block: str, want: str) -> None:
    """parse_frontmatter slices the raw YAML block to the end of the fence's group 1,
    so that group must open at the match start and span the whole line terminator
    ending the block's last line. Asserted on the regex rather than through
    parse_frontmatter because PyYAML normalizes a bare trailing ``\\r``: no
    parse-level assertion can fail when this regresses. The Node SDK's parser folds
    the orphan CR into the last scalar's value, which is what the shared slicing
    protects against here and in packages/sdk-go.
    """
    fence = _FENCE.search(block)
    assert fence is not None
    assert fence.start(1) == fence.start()
    assert block[fence.start(1) : fence.end(1)] == want


def test_lf_documents_parse_identically_with_lf_terminators() -> None:
    fm = parse_frontmatter("---\nid: reviewer\nrole: reviewer\n---\n\nBody.\n")
    assert fm.error is None
    assert fm.data is not None and fm.data["role"] == "reviewer"
    assert fm.body == "\nBody.\n"


# --- Plain scalars, mapping keys and aliases ---
# Mirrors the same block in packages/sdk/test/frontmatter.test.ts: the TypeScript and Go
# suites hold the same tables and read every row with their own reader, so the three
# SDKs type, key and refuse one block the same way.

# What a reader makes of a plain scalar: "text" for the text itself, None, a boolean, a
# number equal to the given value, or "number" for a number whose value is not compared.
PlainReading = str | bool | int | float | None

# The YAML 1.2 core schema's plain scalars and their neighbours, by family.
PLAIN_SCALARS: list[tuple[str, PlainReading]] = [
    # null and boolean words
    ("~", None),
    ("null", None),
    ("Null", None),
    ("NULL", None),
    ("true", True),
    ("True", True),
    ("TRUE", True),
    ("false", False),
    ("False", False),
    ("FALSE", False),
    # near a null or boolean word
    ("nULL", "text"),
    ("nil", "text"),
    ("None", "text"),
    ("none", "text"),
    ("NaN", "text"),
    ("nan", "text"),
    ("inf", "text"),
    ("Inf", "text"),
    ("Infinity", "text"),
    ("tRUE", "text"),
    ("TRue", "text"),
    ("fALSE", "text"),
    ("~~", "text"),
    ("~x", "text"),
    ("null and void", "text"),
    ("true north", "text"),
    ("True Name", "text"),
    ("x null", "text"),
    ("nulls", "text"),
    ("truer", "text"),
    # YAML 1.1 boolean words
    ("yes", "text"),
    ("Yes", "text"),
    ("YES", "text"),
    ("no", "text"),
    ("No", "text"),
    ("NO", "text"),
    ("on", "text"),
    ("On", "text"),
    ("ON", "text"),
    ("off", "text"),
    ("Off", "text"),
    ("OFF", "text"),
    ("y", "text"),
    ("Y", "text"),
    ("n", "text"),
    ("N", "text"),
    # integers
    ("0", 0),
    ("1", 1),
    ("123", 123),
    ("-1", -1),
    ("+1", 1),
    ("007", 7),
    ("08", 8),
    ("09", 9),
    ("00", 0),
    ("0123", 123),
    ("-0", 0),
    ("+0", 0),
    ("9" * 20, "number"),
    ("-" + "9" * 20, "number"),
    ("0o17", 15),
    ("0o0", 0),
    ("0x1f", 31),
    ("0x1F", 31),
    ("0xAbC", 2748),
    ("0b11", "text"),
    ("0b0", "text"),
    ("-0b11", "text"),
    ("+0b11", "text"),
    ("-0x1f", "text"),
    ("+0x1f", "text"),
    ("017", 17),
    ("-017", -17),
    ("1_000", "text"),
    ("1__", "text"),
    ("0_7", "text"),
    ("0_", "text"),
    ("-1_0", "text"),
    ("0x1_f", "text"),
    ("0b1_1", "text"),
    # near an integer
    ("0o8", "text"),
    ("0O17", "text"),
    ("-0o17", "text"),
    ("+0o17", "text"),
    ("0X1F", "text"),
    ("0xg", "text"),
    ("0x", "text"),
    ("0o", "text"),
    ("0b", "text"),
    ("0b12", "text"),
    ("0B11", "text"),
    ("_1", "text"),
    ("1a", "text"),
    ("a1", "text"),
    ("1-2", "text"),
    ("1+2", "text"),
    ("1,000", "text"),
    ("1 000", "text"),
    ("12 Monkeys", "text"),
    ("123 Main", "text"),
    ("3M", "text"),
    ("2nd", "text"),
    ("1st Team", "text"),
    ("v1", "text"),
    ("#1", None),
    ("No. 1", "text"),
    ("+", "text"),
    ("-1 x", "text"),
    ("1 -", "text"),
    # floats
    ("1.5", 1.5),
    ("1.", 1),
    (".5", 0.5),
    ("-.5", -0.5),
    ("+.5", 0.5),
    ("-1.5", -1.5),
    ("+1.5", 1.5),
    ("1e3", 1000),
    ("1E3", 1000),
    ("1e+3", 1000),
    ("1e-3", 0.001),
    ("1.5e3", 1500),
    ("1.5E-3", 0.0015),
    ("1.e3", 1000),
    ("1.e+3", 1000),
    (".5e3", 500),
    (".5e+3", 500),
    (".5e-3", 0.0005),
    ("1e999", "text"),
    ("0.0", 0),
    ("00.5", 0.5),
    ("1_0.5", "text"),
    ("1_.", "text"),
    ("1._", "text"),
    ("1.5_", "text"),
    (".5_", "text"),
    ("1_000.5e+3", "text"),
    (".inf", "text"),
    (".Inf", "text"),
    (".INF", "text"),
    ("-.inf", "text"),
    ("+.inf", "text"),
    ("-.Inf", "text"),
    ("+.INF", "text"),
    (".nan", "text"),
    (".NaN", "text"),
    (".NAN", "text"),
    # near a float
    ("1e", "text"),
    ("e3", "text"),
    ("1e3x", "text"),
    ("1.5.2", "text"),
    ("1..2", "text"),
    (".", "text"),
    ("..x", "text"),
    ("...", "text"),
    ("-.", "text"),
    ("+.", "text"),
    (".iNf", "text"),
    ("-.nan", "text"),
    ("+.nan", "text"),
    (".nAn", "text"),
    (".infinity", "text"),
    ("._5", "text"),
    ("_.5", "text"),
    ("1.5 Team", "text"),
    ("v1.5", "text"),
    ("1.5x", "text"),
    (".e3", "text"),
    ("1e+", "text"),
    ("1.e", "text"),
    (".x", "text"),
    ("..5", "text"),
    # base-60 numbers
    ("1:30", "text"),
    ("12:30:45", "text"),
    ("1:5", "text"),
    ("1:59", "text"),
    ("-1:30", "text"),
    ("+1:30", "text"),
    ("1_0:30", "text"),
    ("1:30.5", "text"),
    ("1:30.", "text"),
    ("0:30.5", "text"),
    ("0:30.", "text"),
    ("1:2:3.4", "text"),
    ("10:10", "text"),
    ("100:00", "text"),
    # near a base-60 number
    ("1:60", "text"),
    ("0:30", "text"),
    ("01:30", "text"),
    ("1:300", "text"),
    ("a:b", "text"),
    ("1:a", "text"),
    ("1:30x", "text"),
    ("1::30", "text"),
    (":30", "text"),
    ("1:30:5x", "text"),
    # dates
    ("2001-01-01", "text"),
    ("2001-1-1", "text"),
    ("2001-01-01T10:00:00Z", "text"),
    ("2001-01-01 10:00:00", "text"),
    ("2001-01-01t10:00:00.5+01:00", "text"),
    ("12-30", "text"),
    ("2001-13-45", "text"),
    # merge and value keys
    ("<<", "text"),
    ("=", "text"),
    ("<", "text"),
    ("<<<", "text"),
    ("==", "text"),
    ("<< x", "text"),
    ("= x", "text"),
    ("<<x", "text"),
    ("=x", "text"),
    ("<=", "text"),
    # agent tokens
    ("porter", "text"),
    ("thought-partner", "text"),
    ("reviewer", "text"),
    ("default", "text"),
    ("x-1", "text"),
    ("e1", "text"),
    ("0e0", 0),
    ("0x1g", "text"),
    ("0b2", "text"),
    ("1-0", "text"),
    ("0-0", "text"),
    # beside: leading-zero digit runs
    ("010", 10),
    ("0777", 777),
    ("+017", 17),
    ("0019", 19),
    ("-08", -8),
    # beside: integer sizes
    ("9007199254740993", "number"),
    ("9223372036854775807", "number"),
    ("9223372036854775808", "number"),
    ("-9223372036854775809", "number"),
    ("9" * 308, "number"),
    ("9" * 310, "text"),
    ("9" * 400, "text"),
    # beside: hexadecimal and octal sizes
    ("0x7fffffffffffffff", "number"),
    ("0x8000000000000000", "number"),
    ("0x1234567890abcdef1234", "number"),
    ("0x" + "f" * 255, "number"),
    ("0x" + "f" * 257, "text"),
    ("0o" + "7" * 30, "number"),
    ("0o" + "7" * 400, "text"),
    # beside: float sizes
    ("1e308", "number"),
    ("1.7976931348623157e308", "number"),
    ("1.8e308", "text"),
    ("2e308", "text"),
    ("-1e999", "text"),
    ("1e-999", 0),
    ("9" * 400 + ".5", "text"),
    ("-0.0", "number"),
    ("1.0", 1),
    ("1.50", 1.5),
    # a base prefix with no digit after it, read as text
    ("0b_", "text"),
    ("0x_", "text"),
    ("-0x_", "text"),
    ("+0b_", "text"),
    ("0b__", "text"),
    ("1" * 4400, "text"),
    # a long spelling with leading zeros
    ("0" * 4400 + "1", 1),
    ("-" + "0" * 4400 + "1", -1),
    ("+" + "0" * 4400 + "1", 1),
    ("0" * 4401, 0),
    ("0" * 4400 + "7", 7),
    ("0" * 4400 + "17", 17),
    ("0" * 4400 + "19", 19),
    ("0o" + "0" * 4400 + "17", 15),
    ("0x" + "0" * 4400 + "1f", 31),
    ("0" * 4400 + "1.5", 1.5),
    ("0" * 4000 + "1" * 400, "text"),
    ("0" * 4400 + "9" * 309, "text"),
    ("0" * 4400 + "9" * 308, "number"),
]


def label(text: str) -> str:
    """A long text as a short label: a run of one character 20 long or more is counted."""
    shown = repr(text)
    parts: list[str] = []
    start = 0
    while start < len(shown):
        end = start
        while end < len(shown) and shown[end] == shown[start]:
            end += 1
        run = end - start
        parts.append(f"<{shown[start]} x{run}>" if run >= 20 else shown[start:end])
        start = end
    return "".join(parts)


def shown(error: str | None, value: object) -> str:
    """The value a block read as, or its error, as a failure message prints it."""
    if error is not None:
        return f"error {error!r}"
    if isinstance(value, str):
        return f"the text {label(value)}"
    return f"{type(value).__name__} {value!r}"


def is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def reads_as(value: object, text: str, reading: PlainReading) -> bool:
    if reading == "text":
        return isinstance(value, str) and value == text
    if reading == "number":
        return is_number(value)
    if reading is None or isinstance(reading, bool):
        return value is reading
    return is_number(value) and value == reading


@pytest.mark.parametrize(
    ("text", "reading"), PLAIN_SCALARS, ids=[label(text) for text, _ in PLAIN_SCALARS]
)
def test_plain_scalar_is_typed_by_yaml_1_2_core_schema_in_every_position(
    text: str, reading: PlainReading
) -> None:
    value = parse_frontmatter(f"---\nk: {text}\n---\n")
    entry = parse_frontmatter(f"---\nk:\n  - {text}\n---\n")
    entries = (entry.data or {}).get("k")
    first = entries[0] if isinstance(entries, list) and entries else None
    got = (value.data or {}).get("k")
    assert reads_as(got, text, reading) and reads_as(first, text, reading), (
        f"as a value {shown(value.error, got)}; as an entry {shown(entry.error, first)}"
    )


# Each text holds one character YAML allows nowhere, and the code point it names.
DISALLOWED: list[tuple[str, str]] = [
    ("Ja\u0001ne", "U+0001"),
    ("\u0001Jane", "U+0001"),
    ("Jane\u0001", "U+0001"),
    ("Ja\u001bne", "U+001B"),
    ("\u001bJane", "U+001B"),
    ("Jane\u001b", "U+001B"),
    ("Ja\u007fne", "U+007F"),
    ("\u007fJane", "U+007F"),
    ("Jane\u007f", "U+007F"),
    ("Ja\u0080ne", "U+0080"),
    ("\u0080Jane", "U+0080"),
    ("Jane\u0080", "U+0080"),
    ("Ja\u009fne", "U+009F"),
    ("\u009fJane", "U+009F"),
    ("Jane\u009f", "U+009F"),
    ("Ja\ufffene", "U+FFFE"),
    ("\ufffeJane", "U+FFFE"),
    ("Jane\ufffe", "U+FFFE"),
    ("Ja\uffffne", "U+FFFF"),
    ("\uffffJane", "U+FFFF"),
    ("Jane\uffff", "U+FFFF"),
    ('"Ja\u0001ne"', "U+0001"),
    ('"Ja\u007fne"', "U+007F"),
    ('"Ja\ufffene"', "U+FFFE"),
]


def disallowed(code: str) -> str:
    """The frontmatter error for a block holding the character ``code`` names."""
    return f"invalid YAML: the frontmatter holds {code}, a character YAML does not allow"


CHARACTER_DOCUMENTS: list[tuple[str, str | None]] = [
    *((f"---\nk: {text}\n---\n\nBody.\n", code) for text, code in DISALLOWED),
    # The block is checked whole, so a comment is no hiding place, and the first such
    # character is the one named.
    ("---\nk: Jane\n# a note \u0001\n---\n\nBody.\n", "U+0001"),
    ("---\nk: Ja\u001bne\nl: Ja\u0001ne\n---\n\nBody.\n", "U+001B"),
    # Tab, line feed, carriage return and U+0085 are allowed, and so are characters
    # just past the set's edges.
    ('---\r\nk: "a\tb\u0085c\u00a0d\ufffde\U00010000f"\r\n---\r\n', None),
]


@pytest.mark.parametrize(
    ("document", "code"),
    CHARACTER_DOCUMENTS,
    ids=[label(document) for document, _ in CHARACTER_DOCUMENTS],
)
def test_character_yaml_does_not_allow_is_frontmatter_error_in_same_words(
    document: str, code: str | None
) -> None:
    fm = parse_frontmatter(document)
    if code is None:
        assert fm.error is None
        assert fm.data is not None and isinstance(fm.data["k"], str)
        return
    assert fm.data is None and fm.body == "\nBody.\n" and fm.error == disallowed(code), shown(
        fm.error, (fm.data or {}).get("k")
    )


def defect(self: object, node: object, deep: bool = False) -> object:
    raise AssertionError("a defect in the reader's own code")


# Each block, and what the reader makes of it: its error starting with the given words,
# the value of `k`, or the defect raised to the caller.
UNBUILDABLE: list[tuple[str, str, object]] = [
    # Deeper than PyYAML's composer recurses: the depth refusal, never a RecursionError.
    (
        "k: " + "[" * 3000 + "x" + "]" * 3000,
        "error",
        "invalid YAML: the frontmatter nests more than 100 levels",
    ),
    ("k: !!int 0b_", "value", "0b_"),
    ("k: !!float x", "value", "x"),
    ("k: !!bool x", "value", "x"),
    # Tags whose PyYAML constructor raises or builds a value JSON cannot hold: read as
    # the Go reader reads them, a scalar as its text and a set as its mapping.
    ("k: !!timestamp x", "value", "x"),
    ("k: !!timestamp 2001-13-45", "value", "2001-13-45"),
    ("k: !!timestamp 2001-01-01 00:00:00 +99:00", "value", "2001-01-01 00:00:00 +99:00"),
    ("k: !!timestamp 2001-01-01", "value", "2001-01-01"),
    ("k: !!binary aGk=", "value", "aGk="),
    ("k: !!set {a: null}", "value", {"a": None}),
    # The catch is narrow: a defect in the reader's own code reaches the caller and is
    # never reported as the document's error.
    ("k: v", "raises", AssertionError),
]


@pytest.mark.parametrize(
    ("block", "outcome", "want"), UNBUILDABLE, ids=[label(block) for block, _, _ in UNBUILDABLE]
)
def test_block_library_cannot_build_is_frontmatter_error_or_text_never_exception(
    block: str, outcome: str, want: object, monkeypatch: pytest.MonkeyPatch
) -> None:
    document = f"---\n{block}\n---\n"
    if outcome == "raises":
        monkeypatch.setattr("leji.frontmatter._LejiLoader.construct_mapping", defect)
        with pytest.raises(AssertionError, match="a defect in the reader's own code"):
            parse_frontmatter(document)
        return
    fm = parse_frontmatter(document)
    if outcome == "error":
        assert isinstance(want, str) and (fm.error or "").startswith(want), shown(fm.error, None)
        return
    assert fm.error is None, shown(fm.error, None)
    assert fm.data is not None and fm.data["k"] == want and type(fm.data["k"]) is type(want)


def duplicate(key: str) -> str:
    return f"invalid YAML: duplicate key: {key}"


COLLECTION_KEY = "invalid YAML: a sequence or a mapping is used as a mapping key"

# A key case: the lines added to a profile's own four keys, and either the reader's
# exact error or the keys of every mapping the result holds, in document order. The
# root's list names only the keys the case adds. A key given twice in two spellings,
# then a key alone, then keys in a nested mapping and keys an alias names.
KEY_CASES: list[tuple[str, list[str], str | list[list[str]]]] = [
    ("0 | 0.0", ["0: a", "0.0: b"], duplicate("0")),
    ("0 | 0e0", ["0: a", "0e0: b"], duplicate("0")),
    ("0 | -0", ["0: a", "-0: b"], duplicate("0")),
    ("0 | 00", ["0: a", "00: b"], duplicate("0")),
    ("0 | -0.0", ["0: a", "-0.0: b"], duplicate("0")),
    ("0.0 | 0e0", ["0.0: a", "0e0: b"], duplicate("0")),
    ("false | 0", ["false: a", "0: b"], [["false", "0"]]),
    ("false | 0e0", ["false: a", "0e0: b"], [["false", "0"]]),
    ("false | 0.0", ["false: a", "0.0: b"], [["false", "0"]]),
    ("true | 1", ["true: a", "1: b"], [["true", "1"]]),
    ("true | 1.0", ["true: a", "1.0: b"], [["true", "1"]]),
    ("true | True", ["true: a", "True: b"], duplicate("true")),
    ('true | "true"', ["true: a", '"true": b'], duplicate("true")),
    ("false | 'false'", ["false: a", "'false': b"], duplicate("false")),
    ("null | ~", ["null: a", "~: b"], duplicate("")),
    ("null | Null", ["null: a", "Null: b"], duplicate("")),
    ('null | "null"', ["null: a", '"null": b'], [["", "null"]]),
    ('null | ""', ["null: a", '"": b'], duplicate("")),
    ("~ | ''", ["~: a", "'': b"], duplicate("")),
    ("null | ?", ["null: a", "?", ": b"], duplicate("")),
    ('0 | "0"', ["0: a", '"0": b'], duplicate("0")),
    ("0 | '0'", ["0: a", "'0': b"], duplicate("0")),
    ("\"0\" | '0'", ['"0": a', "'0': b"], duplicate("0")),
    ("1 | 1.0", ["1: a", "1.0: b"], duplicate("1")),
    ("1e3 | 1000", ["1e3: a", "1000: b"], duplicate("1000")),
    ('1e3 | "1000"', ["1e3: a", '"1000": b'], duplicate("1000")),
    ("017 | 17", ["017: a", "17: b"], duplicate("17")),
    ("017 | 15", ["017: a", "15: b"], [["17", "15"]]),
    ("0o17 | 15", ["0o17: a", "15: b"], duplicate("15")),
    ("0x1f | 31", ["0x1f: a", "31: b"], duplicate("31")),
    ("1_000 | 1000", ["1_000: a", "1000: b"], [["1_000", "1000"]]),
    ("0b11 | 3", ["0b11: a", "3: b"], [["0b11", "3"]]),
    ("1:30 | 90", ["1:30: a", "90: b"], [["1:30", "90"]]),
    ('.inf | ".inf"', [".inf: a", '".inf": b'], duplicate(".inf")),
    (".nan | .nan", [".nan: a", ".nan: b"], duplicate(".nan")),
    ('<< | "<<"', ["<<: a", '"<<": b'], duplicate("<<")),
    ("yes | true", ["yes: a", "true: b"], [["yes", "true"]]),
    ('1e21 | "1e+21"', ["1e21: a", '"1e+21": b'], duplicate("1e+21")),
    ("1e6 | 1000000", ["1e6: a", "1000000: b"], duplicate("1000000")),
    ('1e6 | "1000000"', ["1e6: a", '"1000000": b'], duplicate("1000000")),
    ('1e-7 | "1e-7"', ["1e-7: a", '"1e-7": b'], duplicate("1e-7")),
    ('0.000001 | "0.000001"', ["0.000001: a", '"0.000001": b'], duplicate("0.000001")),
    (
        "2^53 | 2^53 + 1",
        ["9007199254740992: a", "9007199254740993: b"],
        duplicate("9007199254740992"),
    ),
    (
        "9" * 20 + ' | "1' + "0" * 20 + '"',
        ["9" * 20 + ": a", '"1' + "0" * 20 + '": b'],
        duplicate("1" + "0" * 20),
    ),
    ("&k a | *k", ["&k a: a", "*k : b"], duplicate("a")),
    ("x | x", ["x: a", "x: b"], duplicate("x")),
    ("true", ["true: a"], [["true"]]),
    ("null", ["null: a"], [[""]]),
    ("~", ["~: a"], [[""]]),
    ("1e3", ["1e3: a"], [["1000"]]),
    ("017", ["017: a"], [["17"]]),
    ("0.5", ["0.5: a"], [["0.5"]]),
    ("-0.0", ["-0.0: a"], [["0"]]),
    ("1e21", ["1e21: a"], [["1e+21"]]),
    ("1e6", ["1e6: a"], [["1000000"]]),
    ("1e-7", ["1e-7: a"], [["1e-7"]]),
    ("1.5e-7", ["1.5e-7: a"], [["1.5e-7"]]),
    ("9" * 20, ["9" * 20 + ": a"], [["1" + "0" * 20]]),
    ("2^53 + 1", ["9007199254740993: a"], [["9007199254740992"]]),
    ("0x1f", ["0x1f: a"], [["31"]]),
    ('"plain"', ['"plain": a'], [["plain"]]),
    (".inf", [".inf: a"], [[".inf"]]),
    ("[a, b]", ["[a, b]: a"], COLLECTION_KEY),
    ("{a: b}", ["{a: b}: a"], COLLECTION_KEY),
    ("? [a]", ["? [a]", ": a"], COLLECTION_KEY),
    (
        "false | 0e0 under owners",
        ["owners:", "  - false: a", "    0e0: b"],
        [["owners"], ["false", "0"]],
    ),
    ("an alias key to a sequence", ["x: &s [a]", "*s : b"], COLLECTION_KEY),
    ("an alias key to its own mapping", ["x: &m", "  *m : b"], COLLECTION_KEY),
]


def mapping_keys(value: object, into: list[list[str]] | None = None) -> list[list[str]]:
    """The keys of every mapping in a value, the outermost first, each list sorted. A key
    that is not a string is shown with its type, so it never equals a string."""
    into = [] if into is None else into
    if isinstance(value, list):
        for item in value:
            mapping_keys(item, into)
    elif isinstance(value, dict):
        into.append(
            sorted(
                key if isinstance(key, str) else f"{type(key).__name__} {key!r}" for key in value
            )
        )
        for item in value.values():
            mapping_keys(item, into)
    return into


@pytest.mark.parametrize(
    ("lines", "expected"),
    [(lines, expected) for _, lines, expected in KEY_CASES],
    ids=[name for name, _, _ in KEY_CASES],
)
def test_mapping_keys_are_strings_and_two_keys_with_one_string_are_duplicate(
    lines: list[str], expected: str | list[list[str]]
) -> None:
    block = ["---", "id: keys", "name: Keys", "role: reviewer", "purpose: Keys.", *lines, "---", ""]
    fm = parse_frontmatter("\n".join(block))
    if isinstance(expected, str):
        want = f"error {expected}"
    else:
        keys = [sorted([*expected[0], "id", "name", "purpose", "role"])]
        want = f"keys {keys + [sorted(more) for more in expected[1:]]!r}"
    got = f"error {fm.error}" if fm.error is not None else f"keys {mapping_keys(fm.data)!r}"
    assert got == want, f"got {got}; want {want}"


CYCLE = "invalid YAML: an alias refers to a node that contains it"
TOO_DEEP = "invalid YAML: the frontmatter nests more than 100 levels"
TOO_MANY = "invalid YAML: the aliases bring in more than 1000000 values"


def copies(count: int, item: str) -> str:
    """A flow sequence of ``count`` copies of ``item``."""
    return "[" + ", ".join([item] * count) + "]"


def chain(entries: int) -> list[str]:
    """An alias chain: ``a0`` a scalar, each entry after it a sequence holding an alias
    to the one before, so entry ``i`` nests ``i`` levels."""
    return ["a0: &a0 x", *(f"a{i}: &a{i} [*a{i - 1}]" for i in range(1, entries + 1))]


def laughs(levels: int) -> list[str]:
    """Anchors ten to a level: ``l0`` holds ten scalars, each level after it ten aliases
    to the level before."""
    return [
        f"l0: &l0 {copies(10, 'x')}",
        *(f"l{i}: &l{i} {copies(10, f'*l{i - 1}')}" for i in range(1, levels + 1)),
    ]


def empty_keys(count: int) -> str:
    """A flow mapping of ``count`` keys with no value."""
    return "{" + ", ".join(f"k{i}" for i in range(count)) + "}"


def nested(levels: int) -> str:
    """A sequence nested ``levels`` deep around one scalar."""
    return "[" * levels + "x" + "]" * levels


def block_mapping(levels: int) -> list[str]:
    """A block mapping ``levels`` deep, the frontmatter's own mapping the first."""
    return [f"{'  ' * i}k{i}:{' x' if i == levels - 1 else ''}" for i in range(levels)]


# Each block, and the reader's exact error, or None where it reads.
STRUCTURE_CASES: list[tuple[str, list[str], str | None]] = [
    ("an alias to a scalar", ["owners: [&o Jo, *o]"], None),
    ("a sequence holding an alias to itself", ["owners: &a [*a]"], CYCLE),
    ("a mapping whose sequence holds an alias to it", ["m: &m {k: [*m]}"], CYCLE),
    ("a pairs entry holding an alias to its sequence", ["kind: &a !!pairs [x: *a]"], CYCLE),
    ("an anchored pairs entry holding an alias to itself", ["kind: !!pairs [ &a {x: *a} ]"], CYCLE),
    ("an anchored omap entry holding an alias to itself", ["kind: !!omap [ &a {x: *a} ]"], CYCLE),
    ("a key given twice before a later cycle", ["a: x", "a: y", "b: &b [*b]"], duplicate("a")),
    (
        "exactly 1,000,000 values: 9,999 entries aliased 100 times",
        [f"a: &a {copies(9999, 'x')}", f"b: {copies(100, '*a')}"],
        None,
    ),
    (
        "one value more: and one scalar alias",
        ["a0: &a0 x", f"a: &a {copies(9999, 'x')}", f"b: [{', '.join(['*a'] * 100)}, *a0]"],
        TOO_MANY,
    ),
    (
        "exactly 1,000,000 values: 4,999 keys with no value aliased 100 times, and 100 scalar aliases",
        [
            "x: &x a",
            f"m: &m {empty_keys(4999)}",
            f"b: {copies(100, '*m')}",
            f"c: {copies(100, '*x')}",
        ],
        None,
    ),
    (
        "one value more: 101 scalar aliases",
        [
            "x: &x a",
            f"m: &m {empty_keys(4999)}",
            f"b: {copies(100, '*m')}",
            f"c: {copies(101, '*x')}",
        ],
        TOO_MANY,
    ),
    ("anchors ten to a level, to level 5", laughs(5), TOO_MANY),
    ("101 aliases to one scalar", ["x: &x a", f"l: {copies(101, '*x')}"], None),
    ("100 levels through aliases: 99 chain entries", [*chain(99), "purpose: *a99"], None),
    ("101 levels through aliases: 100 chain entries", [*chain(100), "purpose: *a100"], TOO_DEEP),
    ("100 levels: 99 nested sequences", [f"purpose: {nested(99)}"], None),
    ("101 levels: 100 nested sequences", [f"purpose: {nested(100)}"], TOO_DEEP),
    (
        "a pairs entry holding 150 nested sequences",
        [f"purpose: !!pairs [x: {nested(150)}]"],
        TOO_DEEP,
    ),
    ("a chain of 1,200 entries", [*chain(1200), "kind: *a1200"], TOO_DEEP),
    ("a block mapping 101 levels deep", block_mapping(101), TOO_DEEP),
]


@pytest.mark.parametrize(
    ("lines", "expected"),
    [(lines, expected) for _, lines, expected in STRUCTURE_CASES],
    ids=[name for name, _, _ in STRUCTURE_CASES],
)
def test_alias_reads_as_named_node_and_cycle_depth_or_count_past_bound_is_error(
    lines: list[str], expected: str | None
) -> None:
    fm = parse_frontmatter("\n".join(["---", *lines, "---", ""]))
    got = fm.error if fm.error is not None else ("no data" if fm.data is None else None)
    assert got == expected, f"got {got or 'a value'}; want {expected or 'a value'}"


# The typed words of the three readers' split forms, in the table's order, then three
# leading-zero runs and a long one. Parity's first scenario holds the same profile.
PLAIN_WORDS: list[str] = [
    "08",
    "09",
    "0o17",
    "0o0",
    "0b11",
    "0b0",
    "-0b11",
    "+0b11",
    "-0x1f",
    "+0x1f",
    "1_000",
    "1__",
    "0_7",
    "0_",
    "-1_0",
    "0x1_f",
    "0b1_1",
    "-.5",
    "+.5",
    "1e3",
    "1E3",
    "1e+3",
    "1e-3",
    "1.5e3",
    "1.e3",
    ".5e3",
    "1e999",
    "1_0.5",
    "1_.",
    "1._",
    "1.5_",
    ".5_",
    "1_000.5e+3",
    ".inf",
    ".Inf",
    ".INF",
    "-.inf",
    "+.inf",
    "-.Inf",
    "+.INF",
    ".nan",
    ".NaN",
    ".NAN",
    "1:30",
    "12:30:45",
    "1:5",
    "1:59",
    "-1:30",
    "+1:30",
    "1_0:30",
    "1:30.5",
    "1:30.",
    "0:30.5",
    "0:30.",
    "1:2:3.4",
    "10:10",
    "100:00",
    "<<",
    "=",
    "0e0",
    "0123",
    "017",
    "-017",
    "0" * 4400 + "17",
]


def test_profile_holding_hand_written_plain_words_reports_one_set_of_findings() -> None:
    lines = ["---", "id: plain-words", "name: Plain words", "role: reviewer", "inherits: core"]
    owners = ["owners:", *(f"  - {word}" for word in PLAIN_WORDS), "---", ""]
    fm = parse_frontmatter("\n".join([*lines, *owners]))
    assert fm.error is None
    # The entries every reader types: the numbers among the words, and the four runs.
    typed = [0, 1, 2, 3, 17, 18, 19, 20, 21, 22, 23, 24, 25, 59, 60, 61, 62, 63]
    assert sorted(schema_errors("agent-profile", fm.data)) == sorted(
        f"/owners/{n} must be of type string" for n in typed
    )


# --- A nesting deeper than the YAML library composes ---
# Mirrors the same block in packages/sdk/test/frontmatter.test.ts: the TypeScript and Go
# suites hold the same rows. Each YAML library gives up at a depth of its own, which
# moves with the runtime and with how deep the caller already is, so a block past 100
# levels is refused in the depth bound's words wherever that happens.


def deep_value(levels: int, scalar: str = "x") -> str:
    """A value nested ``levels`` flow sequences deep around ``scalar``, under the key ``k``."""
    return "k: " + "[" * levels + scalar + "]" * levels


# Each block nested past the bound, and how many times in a row it is read.
DEEP_BLOCKS: list[tuple[str, str, int]] = [
    *((f"{n} sequences", deep_value(n), 1) for n in (100, 101, 487, 488, 744, 3000, 10001)),
    ("3000 flow mappings", "k: " + "{a: " * 3000 + "x" + "}" * 3000, 1),
    *((f"{n} block sequences", "k:\n" + "- " * n + "x", 1) for n in (3000, 10001)),
    ("a block mapping 1000 levels deep", "\n".join(block_mapping(1000)), 1),
    *(
        (f"{n} sequences around {scalar}", deep_value(n, scalar), 3)
        for n in (744, 760)
        for scalar in ("true", "0x1f")
    ),
]


@pytest.mark.parametrize(
    ("block", "reads"),
    [(block, reads) for _, block, reads in DEEP_BLOCKS],
    ids=[name for name, _, _ in DEEP_BLOCKS],
)
def test_block_nested_deeper_than_yaml_library_composes_is_depth_refusal(
    block: str, reads: int
) -> None:
    read = parse_frontmatter(f"---\n{deep_value(99)}\n---\n\nBody.\n")
    assert read.error is None
    assert read.data is not None and "k" in read.data
    for i in range(1, reads + 1):
        fm = parse_frontmatter(f"---\n{block}\n---\n\nBody.\n")
        ok = fm.data is None and fm.body == "\nBody.\n" and fm.error == TOO_DEEP
        assert ok, f"read {i}: {shown(fm.error, None)}"


def is_second_fault_answer(want: str, error: str | None) -> bool:
    """Whether ``error`` is what ``want`` names for a block with a second fault."""
    if want == "the depth refusal":
        return error == TOO_DEEP
    if want == "another frontmatter error":
        return error is not None and error.startswith("invalid YAML: ") and error != TOO_DEEP
    assert want == "no depth refusal"
    return error != TOO_DEEP


# A block whose second fault the three readers meet in different orders is in no row:
# they still name different errors for it.
SECOND_FAULT: list[tuple[str, list[str], str]] = [
    (
        "3000 sequences, then a key given twice",
        [deep_value(3000), "a: 1", "a: 2"],
        "the depth refusal",
    ),
    (
        "an unclosed quote, then 3000 sequences",
        ['a: "p', deep_value(3000)],
        "another frontmatter error",
    ),
    ("!!timestamp x inside 150 sequences", [deep_value(150, "!!timestamp x")], "the depth refusal"),
    (
        "a key given twice, then !!timestamp x",
        ["a: 1", "a: 2", "k: !!timestamp x"],
        "another frontmatter error",
    ),
    ("!!timestamp x alone", ["k: !!timestamp x"], "no depth refusal"),
    ("!!timestamp x inside 99 sequences", [deep_value(99, "!!timestamp x")], "no depth refusal"),
]


@pytest.mark.parametrize(
    ("lines", "want"),
    [(lines, want) for _, lines, want in SECOND_FAULT],
    ids=[name for name, _, _ in SECOND_FAULT],
)
def test_second_fault_beside_deep_nesting_is_reported_in_order_reader_meets_them(
    lines: list[str], want: str
) -> None:
    fm = parse_frontmatter("\n".join(["---", *lines, "---", "", "Body.", ""]))
    assert is_second_fault_answer(want, fm.error), f"got {shown(fm.error, None)}; want {want}"


# --- Explicit !!timestamp, !!binary and !!set tags ---
# Mirrors TAGGED in packages/sdk/test/frontmatter.test.ts: the TypeScript and Go suites hold
# the same rows, by name and in this order, each with its own word list and generator, so the
# three SDKs read one tagged scalar to one value and one key, and one tagged mapping to one
# mapping.


def sets(levels: int) -> str:
    """A value levels sets deep around one word, under the key k."""
    return "k: " + "!!set {a: " * levels + "x" + "}" * levels


def nested_sets(levels: int) -> object:
    """What sets reads as: levels mappings, each holding the next under a."""
    return "x" if levels == 0 else {"a": nested_sets(levels - 1)}


# Words the YAML 1.2 core schema types when no tag is written, each as written and as its
# text: one of each class the core schema types (a decimal, hexadecimal, octal and exponent
# number, a fraction, the booleans in two casings, null in its spellings and nothing), quoted
# where a quote is what keeps the text, and .inf, a number with no finite value, which every
# reader already keeps as text.
TYPED_WORDS: list[tuple[str, str]] = [
    ("2001", "2001"),
    ("1234", "1234"),
    ("0x1f", "0x1f"),
    ("0o17", "0o17"),
    ("1e3", "1e3"),
    ("-.5", "-.5"),
    ("true", "true"),
    ("TRUE", "TRUE"),
    ("false", "false"),
    ("null", "null"),
    ("NULL", "NULL"),
    ("~", "~"),
    ("", ""),
    ('""', ""),
    ('"1234"', "1234"),
    ('"true"', "true"),
    (".inf", ".inf"),
]


def typed_word_rows() -> list[tuple[str, list[str], str, object]]:
    """Each typed word under each scalar tag, as a value and then as a key: the tag keeps the
    text, so neither is the number, boolean or null the word spells untagged."""
    rows: list[tuple[str, list[str], str, object]] = []
    for tag in ("!!timestamp", "!!binary"):
        for written, text in TYPED_WORDS:
            tagged = f"{tag} {written}" if written else tag
            name = tagged if written else f"{tag} over nothing"
            rows.append((name, [f"k: {tagged}"], "value", {"k": text}))
            rows.append((f"{name} as a key", [f"? {tagged}", ": v"], "value", {text: "v"}))
    return rows


# A %YAML 1.1 directive document, whose schema holds tags of these three names. A bare ---
# line inside the block would end the frontmatter, so the document opens with --- !!map.
YAML_1_1 = ["%YAML 1.1", "--- !!map"]

# Each row: its name, the block's lines, and either the reader's exact error or the whole
# value it returns.
TAGGED: list[tuple[str, list[str], str, object]] = [
    ("a date", ["k: !!timestamp 2001-01-01"], "value", {"k": "2001-01-01"}),
    (
        "a date-time with a zone",
        ["k: !!timestamp 2001-12-14t21:59:43.10-05:00"],
        "value",
        {"k": "2001-12-14t21:59:43.10-05:00"},
    ),
    (
        "a date-time with spaces and a short zone",
        ["k: !!timestamp 2001-12-14 21:59:43.10 -5"],
        "value",
        {"k": "2001-12-14 21:59:43.10 -5"},
    ),
    (
        "a date-time in UTC",
        ["k: !!timestamp 2001-12-15T02:59:43.1Z"],
        "value",
        {"k": "2001-12-15T02:59:43.1Z"},
    ),
    (
        "a date-time with no zone",
        ["k: !!timestamp 2001-12-14T21:59:43"],
        "value",
        {"k": "2001-12-14T21:59:43"},
    ),
    ("a date no calendar holds", ["k: !!timestamp 2001-13-45"], "value", {"k": "2001-13-45"}),
    ("a word that is not a date", ["k: !!timestamp x"], "value", {"k": "x"}),
    ("a quoted date", ['k: !!timestamp "2001-01-01"'], "value", {"k": "2001-01-01"}),
    ("base64 text", ["k: !!binary aGk="], "value", {"k": "aGk="}),
    (
        "base64 text in a block scalar",
        ["k: !!binary |", "  aGVsbG8g", "  d29ybGQ="],
        "value",
        {"k": "aGVsbG8g\nd29ybGQ=\n"},
    ),
    (
        "a tagged scalar and an alias to it",
        ["a: &t !!timestamp 2001-01-01", "b: *t"],
        "value",
        {"a": "2001-01-01", "b": "2001-01-01"},
    ),
    ("a date as a key", ["? !!timestamp 2001-01-01", ": v"], "value", {"2001-01-01": "v"}),
    (
        "a date-time with a zone as a key",
        ["? !!timestamp 2001-12-14t21:59:43.10-05:00", ": v"],
        "value",
        {"2001-12-14t21:59:43.10-05:00": "v"},
    ),
    (
        "a date-time with no zone as a key",
        ["? !!timestamp 2001-12-14T21:59:43", ": v"],
        "value",
        {"2001-12-14T21:59:43": "v"},
    ),
    ("a word that is not a date as a key", ["? !!timestamp x", ": v"], "value", {"x": "v"}),
    ("base64 text as a key", ["? !!binary aGk=", ": v"], "value", {"aGk=": "v"}),
    (
        "an alias to a tagged scalar as a key",
        ["a: &t !!timestamp 2001-01-01", "? *t", ": v"],
        "value",
        {"a": "2001-01-01", "2001-01-01": "v"},
    ),
    (
        "a tagged date and the same text as keys",
        ["? !!timestamp 2001-01-01", ": a", "2001-01-01: b"],
        "error",
        duplicate("2001-01-01"),
    ),
    (
        "one instant in two spellings as keys",
        ["? !!timestamp 2001-01-01", ": a", "? !!timestamp 2001-01-01T00:00:00Z", ": b"],
        "value",
        {"2001-01-01": "a", "2001-01-01T00:00:00Z": "b"},
    ),
    (
        "base64 text and what it decodes to as keys",
        ["? !!binary aGk=", ": a", "hi: b"],
        "value",
        {"aGk=": "a", "hi": "b"},
    ),
    (
        "base64 text and the same text as keys",
        ["? !!binary aGk=", ": a", "aGk=: b"],
        "error",
        duplicate("aGk="),
    ),
    ("a set", ["k: !!set {a: null}"], "value", {"k": {"a": None}}),
    ("a set of two words", ["k: !!set {a, b}"], "value", {"k": {"a": None, "b": None}}),
    ("a set in block form", ["k: !!set", "  ? a", "  ? b"], "value", {"k": {"a": None, "b": None}}),
    ("an empty set", ["k: !!set {}"], "value", {"k": {}}),
    ("a set with a value that is not null", ["k: !!set {a: 1}"], "value", {"k": {"a": 1}}),
    (
        "sets in a sequence",
        ["k: [!!set {a}, !!set {b: 1}]"],
        "value",
        {"k": [{"a": None}, {"b": 1}]},
    ),
    (
        "a set and an alias to it",
        ["a: &s !!set {x, y}", "b: *s"],
        "value",
        {"a": {"x": None, "y": None}, "b": {"x": None, "y": None}},
    ),
    ("a set as a key", ["? !!set {a: null}", ": v"], "error", COLLECTION_KEY),
    (
        "a set with a value that is not null as a key",
        ["? !!set {a: 1}", ": v"],
        "error",
        COLLECTION_KEY,
    ),
    ("a key given twice in a set", ["k: !!set {a: null, a: null}"], "error", duplicate("a")),
    ("a set holding an alias to itself", ["k: &a !!set {b: *a}"], "error", CYCLE),
    ("100 levels: 99 nested sets", [sets(99)], "value", {"k": nested_sets(99)}),
    ("101 levels: 100 nested sets", [sets(100)], "error", TOO_DEEP),
    (
        "a key given twice, then a set with a value that is not null",
        ["a: 1", "a: 2", "k: !!set {a: 1}"],
        "error",
        duplicate("a"),
    ),
    *typed_word_rows(),
    (
        "a tagged hexadecimal word and the number it spells as keys",
        ["? !!binary 0x1f", ": a", "31: b"],
        "value",
        {"31": "b", "0x1f": "a"},
    ),
    (
        "a tagged null word and a null key",
        ["? !!timestamp null", ": a", "~: b"],
        "value",
        {"null": "a", "": "b"},
    ),
    (
        "digits in a block scalar with its line break stripped",
        ["k: !!binary |-", "  1234"],
        "value",
        {"k": "1234"},
    ),
    # The same tags where the directive's schema has its own: the reader's reading does not
    # depend on the directive, so the tagged value reads as it reads with no directive.
    (
        "under a %YAML 1.1 directive, base64 text",
        [*YAML_1_1, "k: !!binary aGk="],
        "value",
        {"k": "aGk="},
    ),
    (
        "under a %YAML 1.1 directive, base64 text as a key",
        [*YAML_1_1, "? !!binary aGk=", ": v"],
        "value",
        {"aGk=": "v"},
    ),
    (
        "under a %YAML 1.1 directive, a date",
        [*YAML_1_1, "k: !!timestamp 2001-01-01"],
        "value",
        {"k": "2001-01-01"},
    ),
    (
        "under a %YAML 1.1 directive, a date as a key",
        [*YAML_1_1, "? !!timestamp 2001-01-01", ": v"],
        "value",
        {"2001-01-01": "v"},
    ),
    (
        "under a %YAML 1.1 directive, a set with a value that is not null",
        [*YAML_1_1, "k: !!set {a: 1}"],
        "value",
        {"k": {"a": 1}},
    ),
    (
        "under a %YAML 1.1 directive, a set as a key",
        [*YAML_1_1, "? !!set {a: null}", ": v"],
        "error",
        COLLECTION_KEY,
    ),
]


def same(got: object, want: object) -> bool:
    """Equal, and of the same type all the way down, so True never equals 1."""
    if type(got) is not type(want):
        return False
    if isinstance(got, dict) and isinstance(want, dict):
        return got.keys() == want.keys() and all(same(got[k], want[k]) for k in want)
    if isinstance(got, list) and isinstance(want, list):
        return len(got) == len(want) and all(same(g, w) for g, w in zip(got, want))
    return got == want


@pytest.mark.parametrize(
    ("lines", "outcome", "want"),
    [(lines, outcome, want) for _, lines, outcome, want in TAGGED],
    ids=[name for name, _, _, _ in TAGGED],
)
def test_explicit_timestamp_or_binary_tag_reads_as_text_and_set_as_mapping(
    lines: list[str], outcome: str, want: object
) -> None:
    fm = parse_frontmatter("\n".join(["---", *lines, "---", ""]))
    if outcome == "error":
        assert (fm.error, fm.data) == (want, None)
    else:
        assert fm.error is None and same(fm.data, want), f"got {fm.error!r} {fm.data!r}"
