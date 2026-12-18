"""A governed document can hold bytes that are not UTF-8: a stray byte, or text saved as
Latin-1. Each maximal invalid sequence becomes one U+FFFD in the text taken from it, as the
reference SDK reads it, and the content hash is taken over the file's bytes. Mirrors
packages/sdk/test/not-utf8-documents.test.ts case for case, with two cases of this port's
own, its two read helpers. Every byte that is not UTF-8 is a `\\x` escape in bytes."""

from __future__ import annotations

import json
import tempfile
from collections.abc import Callable
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import generate_index, load_manifest, validate_layer
from leji.cli import main
from leji.indexgen import serialize_index
from leji.layer import _read_text_within, scan_agent_profiles, scan_decision_records
from leji.manifest import Manifest
from leji.mounts import read_text_within
from leji.viewer_cmd import _doc_title, _sidebar_label

Cli = Callable[..., tuple[int, str]]
EXAMPLE = Path(__file__).resolve().parents[3] / "examples" / "monorepo"
INDEX = "docs/context-index.json"
PARTNER = "docs/agents/thought-partner.md"
RECORD = "docs/decisions/0001-adopt-leji.md"
REVIEW = "docs/domain/review.md"
R = "\N{REPLACEMENT CHARACTER}"
STRAY = (
    b"---\nsummary: Caf\xe9 terms\ntags: [bil\xffling, ok]\n---\n\n# Stray \xe2\x80 bytes\n\n"
    b"Body \xff\xfe and an emoji cut short \xf0\x9f\x98\n"
)
STRAY_CRLF = STRAY.replace(b"\n", b"\r\n")
STRAYS = {"docs/domain/stray-lf.md": STRAY, "docs/domain/stray-crlf.md": STRAY_CRLF}
STRAY_ENTRY = [f"Stray {R} bytes", f"Caf{R} terms", [f"bil{R}ling", "ok"]]
TITLED = b"---\ntitle: Fran\xe7ais\n---\n\n# Heading\n"
TARGETS = [b"\x9b", b"\xe2\x80"]
UNRESOLVED = f"./mis{R}sing.md"
LINK_MESSAGE = f'link target "{UNRESOLVED}" does not resolve'
LINK_LINE = f"error   link-unresolved docs/domain/bytes.md:3: {LINK_MESSAGE}"
REVIEW_TEXT = (
    b"---\nid: reviewer\nname: Reviewer\nrole: reviewer\npurpose: %s\nrequiredRead:\n"
    b"  - docs/boot-profile.md\nmustAskWhen:\n  - the change would alter a recorded decision\n"
    b"---\n\n# Reviewer\n\nReads a change before it lands.%s\n"
)
BOUND = [REVIEW_TEXT % (b"Reads a \xe9 change.", b""), REVIEW_TEXT % (b"Reads a change.", b" \xff")]
P_F = b"---\nid: reviewer\nname: Reviewer\nrole: reviewer\npurpose: Reads a \xe9 change.\n---\n\n"
MISSING = f"error   profile-frontmatter {REVIEW}: (root) is missing required property"
KIND = f'frontmatter kind must be intent or record; got "rec{R}ord"'
RECOVERED = [
    ("c", b"id: bad\xe9id", "id-pattern", f'derived id "bad{R}id" is not lowercase-hyphen'),
    ("k", b"kind: rec\xe9ord", "kind-invalid", KIND),
]


@pytest.fixture
def stage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """This file's own temporary root, so nothing lands at the top of the shared one."""
    root = tmp_path / "stage"
    root.mkdir()
    for name in ("TMPDIR", "TEMP", "TMP"):
        monkeypatch.setenv(name, str(root))
    monkeypatch.setattr(tempfile, "tempdir", str(root))
    return root


@pytest.fixture
def cli(capsys: pytest.CaptureFixture[str]) -> Cli:
    """The CLI run in process on a root: its exit code and what it printed."""

    def run(root: Path, *argv: str) -> tuple[int, str]:
        capsys.readouterr()
        code = main([*argv, "--root", str(root)])
        return code, capsys.readouterr().out

    return run


def _layer(stage: Path, files: dict[str, bytes], manifest: dict | None = None) -> Path:
    """A copy of the example context layer with `files` written and `manifest` merged in."""
    root = Path(tempfile.mkdtemp(prefix="leji-not-utf8-", dir=stage)).resolve()
    copy_tree(EXAMPLE, root, dirs_exist_ok=True)
    for rel, data in files.items():
        (root / rel).write_bytes(data)
    if manifest is not None:
        merged = {**json.loads((root / "leji.json").read_text(encoding="utf-8")), **manifest}
        (root / "leji.json").write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")
    return root


def _edited(rel: str, old: bytes, new: bytes) -> bytes:
    data = (EXAMPLE / rel).read_bytes()
    assert old in data, f"{rel} holds {old!r}"
    return data.replace(old, new, 1)


def _manifest(root: Path) -> Manifest:
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None
    return manifest


def _generated(root: Path) -> tuple[dict, list[tuple[str, str | None, str]]]:
    result = generate_index(str(root), _manifest(root))
    assert result.index is not None
    return result.index, [(f.rule, f.path, f.message) for f in result.findings]


def _entry(index: dict, rel: str) -> dict:
    return next(e for e in index["entries"] if e["path"] == rel)


def _errors(root: Path) -> list[tuple[str, str | None, str]]:
    found = validate_layer(str(root)).findings
    return [(f.rule, f.path, f.message) for f in found if f.severity == "error"]


def _sidebar(root: Path) -> list[str]:
    return (root / "site/content/_sidebar.md").read_text(encoding="utf-8").split("\n")


def _bound(stage: Path, text: bytes) -> Path:
    agents = json.loads((EXAMPLE / "leji.json").read_text(encoding="utf-8"))["agents"]
    return _layer(stage, {REVIEW: text}, {"agents": {**agents, "reviewer": REVIEW}})


PARTNER_E9 = _edited(PARTNER, b"Independent second opinion", b"Independent second \xe9 opinion")
RECORD_E9 = _edited(RECORD, b"title: Adopt the Leji", b"title: Adopt the L\xe9ji")


def test_two_documents_through_the_index_generator(stage: Path) -> None:
    assert [len(d) for d in STRAYS.values()] == [103, 111]
    index, findings = _generated(_layer(stage, STRAYS))
    assert findings == []
    for name in ("stray-lf", "stray-crlf"):
        e = _entry(index, f"docs/domain/{name}.md")
        assert [e["id"], e["contentHash"]] == [name, "sha256:672120dded095670"]
        assert [e["title"], e.get("summary"), e.get("tags")] == STRAY_ENTRY
    # Text that encodes: the replacement character's three bytes, none of the documents'.
    data = serialize_index(index).encode("utf-8")
    assert b"\xef\xbf\xbd" in data and b"\xff" not in data and b"\xfe" not in data


def test_two_documents_through_the_command(stage: Path, cli: Cli) -> None:
    root = _layer(stage, STRAYS)
    assert cli(root, "index")[0] == 0
    assert cli(root, "index", "--check")[0] == 0
    assert all((root / rel).read_bytes() == data for rel, data in STRAYS.items())


# Each first heading's bytes and the title they give; the last three end inside a sequence.
DECODE = [
    (b"# a\xff\xfeb\n", f"a{R}{R}b"),
    (b"# a\xe9b\n", f"a{R}b"),
    (b"# a\xe9\xe8b\n", f"a{R}{R}b"),
    (b"# a\xe2\x80 b\n", f"a{R} b"),
    (b"# a\xe0\xa0b\n", f"a{R}b"),
    (b"# a\xf0\x9f\x98b\n", f"a{R}b"),
    (b"# a\xed\xa0\x80b\n", f"a{R}{R}{R}b"),
    (b"# a\xc0\xafb\n", f"a{R}{R}b"),
    (b"# a\xf4\x90\x80\x80b\n", f"a{R}{R}{R}{R}b"),
    (b"# a\xe2\x82", f"a{R}"),
    (b"# a\xf0\x9f\x98", f"a{R}"),
    (b"# a\xc3", f"a{R}"),
]


@pytest.mark.parametrize("row", range(1, len(DECODE) + 1))
def test_the_decode_table(stage: Path, row: int) -> None:
    heading, title = DECODE[row - 1]
    index, _ = _generated(_layer(stage, {"docs/domain/row.md": heading}))
    assert _entry(index, "docs/domain/row.md")["title"] == title


def test_the_profile_and_record_scans_read_u_fffd_and_report_nothing(stage: Path) -> None:
    root = _layer(stage, {PARTNER: PARTNER_E9 + b"\xff\xfe\n", RECORD: RECORD_E9 + b"\xff\xfe\n"})
    profiles = scan_agent_profiles(str(root), _manifest(root))
    records = scan_decision_records(str(root), _manifest(root))
    profile = next(p for p in profiles if p.rel_path == PARTNER)
    record = next(p for p in records if p.rel_path == RECORD)
    purpose = f"Independent second {R} opinion on copy, design calls, and judgment questions."
    assert [(profile.frontmatter or {}).get("purpose"), profile.findings] == [purpose, []]
    title = f"Adopt the L{R}ji context layer"
    assert [(record.frontmatter or {}).get("title"), record.findings] == [title, []]


def test_an_index_file_reads_and_names_a_missing_entry_with_u_fffd(stage: Path) -> None:
    domain_index = "docs/context/domain.md"
    listed = b"```leji-index\n- path: docs/domain/\n"
    entry = b"- path: docs/domain/gloss\xffary.md\n"
    edited = _edited(domain_index, listed, b"Prose \xff\xfe.\n\n" + listed + entry)
    index, findings = _generated(_layer(stage, {domain_index: edited}))
    missing = f'entry "docs/domain/gloss{R}ary.md" does not exist'
    assert findings == [("index-entry-missing", domain_index, missing)]
    example, _ = _generated(_layer(stage, {}))
    assert [e["path"] for e in index["entries"]] == [e["path"] for e in example["entries"]]


# A git work tree around a copy moves `conformance`, so a case compares with an unedited copy's.
@pytest.mark.parametrize("target", TARGETS, ids=["9B", "E2-80"])
def test_the_commands_on_these_documents(stage: Path, cli: Cli, target: bytes) -> None:
    files = {"docs/domain/bytes.md": b"# Bytes\n\n[x](./mis%ssing.md)\n" % target}
    root = _layer(stage, {**STRAYS, **files, "docs/domain/titled.md": TITLED})
    assert cli(root, "index")[0] == 0
    code, out = cli(root, "validate")
    assert (code, [x for x in out.split("\n") if x.startswith("error")]) == (1, [LINK_LINE])
    assert cli(root, "validate", "--content")[0] == 1
    assert cli(root, "conformance") == cli(_layer(stage, {}), "conformance")
    assert cli(root, "export", "--out", "site")[0] == 0


@pytest.mark.parametrize("target", TARGETS, ids=["9B", "E2-80"])
@pytest.mark.parametrize("present", [True, False], ids=["present", "absent"])
def test_the_link_gate(stage: Path, cli: Cli, target: bytes, present: bool) -> None:
    files = {"docs/domain/bytes.md": b"# Bytes\n\n[x](./mis%ssing.md)\n" % target}
    if present:
        files[f"docs/domain/mis{R}sing.md"] = b"# Present\n"
    root = _layer(stage, files)
    assert cli(root, "index")[0] == 0
    found = [f for f in validate_layer(str(root)).findings if f.severity == "error"]
    unresolved = ("link-unresolved", "docs/domain/bytes.md", 3, LINK_MESSAGE, UNRESOLVED)
    expected = [] if present else [unresolved]
    assert [(f.rule, f.path, f.line, f.message, f.construct) for f in found] == expected


def test_the_actor_check(stage: Path) -> None:
    actor = {"roles": ["thought-partner"], "commands": {"thought-partner": "codex exec <prompt>"}}
    root = _layer(stage, {PARTNER: PARTNER_E9}, {"actors": {"codex": actor}})
    message = (
        'role "thought-partner" is actor-backed, but its profile also declares invocation; '
        "declare the command in one place"
    )
    assert _errors(root) == [("actor-profile-invocation", PARTNER, message)]
    profiles = scan_agent_profiles(str(root), _manifest(root))
    assert next(p for p in profiles if p.rel_path == PARTNER).findings == []


@pytest.mark.parametrize("text", BOUND, ids=["frontmatter", "body"])
def test_the_agents_map_check_on_a_bound_profile(stage: Path, cli: Cli, text: bytes) -> None:
    root = _bound(stage, text)
    assert cli(root, "index")[0] == 0
    assert _errors(root) == []


def test_the_agents_map_check_on_a_bound_profile_without_two_lists(stage: Path, cli: Cli) -> None:
    root = _bound(stage, P_F + b"# Reviewer\n")
    assert cli(root, "index")[0] == 0
    schema = [f'{MISSING} "mustAskWhen"', f'{MISSING} "requiredRead"']
    for argv in (["validate"], ["validate", "--content"]):
        code, out = cli(root, *argv)
        assert (code, [x for x in out.split("\n") if x.startswith("error")]) == (1, schema), argv
    assert cli(root, "conformance") == cli(_layer(stage, {}), "conformance")
    assert cli(root, "export", "--out", "site")[0] == 0


@pytest.mark.parametrize("case", RECOVERED, ids=["id-pattern", "kind-invalid"])
def test_recovered_frontmatter_in_leji_index(stage: Path, cli: Cli, case: tuple) -> None:
    name, line, rule, message = case
    rel = f"docs/domain/{name}.md"
    root = _layer(stage, {rel: b"---\n%s\n---\n\n# Recovered\n" % line})
    stored = (root / INDEX).read_bytes()
    assert _generated(root)[1] == [(rule, rel, message)]
    assert cli(root, "index")[0] == 1
    assert (root / INDEX).read_bytes() == stored


# The stored index gives each document the id its file name gives it, as an index written
# without reading the declaration does; then one declares the other's id. The finding falls
# on whichever comes second in path order, and removing the declaration works in either.
@pytest.mark.parametrize("case", [("a", "b", "b", "b"), ("z", "a", "a", "z")], ids=["a-b", "z-a"])
def test_the_stored_id_collision(stage: Path, cli: Cli, case: tuple) -> None:
    declarer, holder, taken, on = case
    declared, held = f"docs/domain/{declarer}.md", f"docs/domain/{holder}.md"
    plain = b"---\nsummary: Caf\xe9 terms\n---\n\n# %s\n" % declarer.encode()
    root = _layer(stage, {held: b"# %s\n" % holder.encode(), declared: plain})
    assert cli(root, "index")[0] == 0
    (root / declared).write_bytes(plain.replace(b"---\n", b"---\nid: %s\n" % taken.encode(), 1))
    stored = (root / INDEX).read_bytes()
    duplicate = f'index id "{taken}" already used by docs/domain/a.md'
    assert _generated(root)[1] == [("id-duplicate", f"docs/domain/{on}.md", duplicate)]
    assert cli(root, "index")[0] == 1
    assert (root / INDEX).read_bytes() == stored
    (root / declared).write_bytes(plain)
    assert cli(root, "index")[0] == 0
    ids = {e["path"]: e["id"] for e in json.loads((root / INDEX).read_bytes())["entries"]}
    assert [ids[declared], ids[held]] == [declarer, holder]


def test_the_viewers_title_and_label(stage: Path, cli: Cli) -> None:
    root = _layer(stage, {"docs/domain/titled.md": TITLED, RECORD: RECORD_E9})
    assert _doc_title(str(root), "docs/domain/titled.md") == f"Fran{R}ais"
    assert _sidebar_label(str(root), "docs/domain/titled.md", "domain/titled.md") == f"Fran{R}ais"
    label = f"0001. Adopt the L{R}ji context layer"
    assert _sidebar_label(str(root), RECORD, "decisions/0001-adopt-leji.md", decision=True) == label
    assert cli(root, "index")[0] == 0
    assert cli(root, "export", "--out", "site")[0] == 0
    sidebar = _sidebar(root)
    assert f"  - [Fran{R}ais](/domain/titled.md)" in sidebar
    assert f"  - [{label}](/decisions/0001-adopt-leji.md)" in sidebar


def test_mounts_read_helper_is_strict_unless_asked(stage: Path) -> None:
    root = stage / "helper"
    root.mkdir()
    (root / "bad.md").write_bytes(b"a\xffb")
    (stage / "away.md").write_bytes(b"a\xffb")
    # The default stays strict, for the callers whose files are not governed documents.
    with pytest.raises(UnicodeDecodeError):
        read_text_within(str(root), root / "bad.md")
    assert read_text_within(str(root), stage / "away.md") is None
    from leji.layer import GOVERNED_TEXT_ERRORS

    assert read_text_within(str(root), root / "bad.md", errors=GOVERNED_TEXT_ERRORS) == f"a{R}b"
    assert read_text_within(str(root), stage / "away.md", errors=GOVERNED_TEXT_ERRORS) is None


def test_layer_read_helper_reads_u_fffd_with_or_without_kept_endings(stage: Path) -> None:
    (stage / "bad.md").write_bytes(b"a\xff\r\nb")
    assert _read_text_within(str(stage), stage / "bad.md") == f"a{R}\nb"
    assert _read_text_within(str(stage), stage / "bad.md", keep_line_endings=True) == f"a{R}\r\nb"


def test_a_document_that_is_valid_utf8_reads_exactly_as_written(stage: Path, cli: Cli) -> None:
    words = "Caf\xe9 \N{EM DASH} \N{GRINNING FACE}"
    tag = "caf\xe9\N{EM DASH}\N{GRINNING FACE}"
    valid = f"---\ntitle: {words}\nsummary: {words}\ntags: [{tag}, ok]\n---\n\n# {words}\n".encode()
    crlf = valid.replace(b"\n", b"\r\n")
    files = {"docs/domain/valid-lf.md": valid, "docs/domain/valid-crlf.md": crlf}
    root = _layer(stage, files)
    index, _ = _generated(root)
    for rel in files:
        e = _entry(index, rel)
        assert [e["title"], e.get("summary"), e.get("tags")] == [words, words, [tag, "ok"]]
    assert R not in serialize_index(index)
    assert cli(root, "index")[0] == 0
    assert cli(root, "export", "--out", "site")[0] == 0
    assert all(f"  - [{words}]({rel.removeprefix('docs')})" in _sidebar(root) for rel in files)
