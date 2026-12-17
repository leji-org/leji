"""Tests for the review horizon rule: route, freshness and the index read a horizon by
the schemas' pattern alone, and validate reports a declared value that is not one at the
document (mirrors packages/sdk/test/horizon.test.ts)."""

from __future__ import annotations

import json
import os
import sys
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from leji import RouteInput, freshness_report, load_manifest, route, validate_layer, write_index
from leji.cli import main
from leji.frontmatter import parse_frontmatter
from leji.horizon import REVIEW_AFTER_PATTERN, profile_file_matcher, read_review_after
from leji.layer import scan_categories

REPO_ROOT = Path(__file__).resolve().parents[3]

MESSAGE = (
    "freshness.reviewAfter is not a date written YYYY-MM-DD (month 01-12, day 01-31), "
    "so the document has no review horizon; write the date that way or remove "
    "freshness.reviewAfter"
)

# Escapes, so no editor or tool can turn these into other characters.
NON_ASCII_YEAR = (
    "\N{ARABIC-INDIC DIGIT TWO}\N{ARABIC-INDIC DIGIT ZERO}"
    "\N{ARABIC-INDIC DIGIT TWO}\N{ARABIC-INDIC DIGIT ZERO}-01-01"
)
NFC = "p-caf\N{LATIN SMALL LETTER E WITH ACUTE}.md"
NFD = "p-cafe\N{COMBINING ACUTE ACCENT}.md"


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _review_after(value: str) -> str:
    """A ``freshness.reviewAfter`` line as authored: an empty value writes the key alone."""
    return f"freshness:\n  reviewAfter:{'' if value == '' else ' ' + value}\n"


def _doc(title: str, frontmatter: str) -> str:
    return f"---\ntitle: {title}\n{frontmatter}---\n\n# {title}\n"


def _record(title: str, value: str) -> str:
    return f"---\ndate: 2026-07-01\n{_review_after(value)}---\n\n# {title}\n"


def _profile(pid: str, value: str) -> str:
    return (
        f"---\nid: {pid}\nname: {pid}\nrole: {pid}\nrequiredRead:\n  - docs/boot-profile.md\n"
        f"mustAskWhen:\n  - never\n{_review_after(value)}---\n\n# {pid}\n"
    )


def _base_layer(
    root: Path,
    blocks: list[str] | None = None,
    agents: dict[str, str] | None = None,
    machine: dict[str, str] | None = None,
) -> Path:
    """A core context layer: a boot profile, one decision record, and a domain index over
    ``docs/domain/`` followed by any further ``leji-index`` blocks."""
    root.mkdir(parents=True)
    manifest: dict[str, Any] = {
        "leji": "1.0",
        "name": "fixture",
        "rootPath": "docs/",
        "bootProfilePath": "docs/boot-profile.md",
        "categories": {
            "domain": {"indexes": ["docs/context/domain.md"]},
            "decisions": {"indexes": ["docs/context/decisions.md"]},
        },
        "owners": {"primary": {"name": "Fixture Owner"}},
    }
    if agents:
        manifest["agents"] = agents
    if machine:
        manifest["machine"] = machine
    _write(root, "leji.json", json.dumps(manifest, indent=2) + "\n")
    _write(
        root,
        "docs/boot-profile.md",
        "# Boot Profile\n\n## Identity\n\nA fixture context layer.\n\n## Loading\n\n"
        "Read `docs/domain/` before any task.\n\n## Posture\n\n"
        "- Stop and ask before destructive changes.\n\n## Maintenance\n\n"
        "Decisions are recorded in `docs/decisions/`.\n",
    )
    _write(
        root,
        "docs/context/decisions.md",
        "# Decisions context\n\n```leji-index\n- path: docs/decisions/\n```\n",
    )
    _write(
        root,
        "docs/decisions/0001-adopt-leji.md",
        "---\nid: adopt-leji\ntitle: Adopt the Leji context layer\nstatus: accepted\n"
        "date: 2026-06-12\n---\n\n# Adopt the Leji context layer\n\n## Context\n\nc\n\n"
        "## Decision\n\nd\n\n## Consequences\n\ne\n",
    )
    all_blocks = ["```leji-index\n- path: docs/domain/\n```", *(blocks or [])]
    _write(root, "docs/context/domain.md", "# Domain context\n\n" + "\n\n".join(all_blocks) + "\n")
    return root


# One ``reviewAfter`` value as authored on an intent document in the domain category, and
# the horizon the rule gives it: the twelve values first, then the rest.
CASES: list[tuple[str, str, str | None]] = [
    ("year.md", '"2020"', None),
    ("year-month.md", "2026-06", None),
    ("year-month-ahead.md", "2027-06", None),
    ("unpadded.md", '"2020-1-5"', None),
    ("month-13.md", '"2020-13-45"', None),
    ("february-30.md", '"2026-02-30"', "2026-02-30"),
    ("date-time.md", '"2020-01-01T00:00:00Z"', None),
    ("empty.md", '""', None),
    ("text.md", '"x"', None),
    ("number.md", "2020", None),
    ("past.md", "2020-01-01", "2020-01-01"),
    ("future.md", "2999-01-01", "2999-01-01"),
    ("no-value.md", "", None),
    ("boolean.md", "true", None),
    ("list.md", "[2020-01-01]", None),
    ("mapping.md", "{ date: 2020-01-01 }", None),
    ("final-newline.md", '"2020-01-01\\n"', None),
    ("non-ascii-year.md", f'"{NON_ASCII_YEAR}"', None),
]

# Documents that declare no ``reviewAfter``: no horizon, and nothing to report.
UNDECLARED: list[tuple[str, str]] = [
    ("no-freshness.md", "# No freshness\n"),
    ("empty-freshness.md", _doc("Empty freshness", "freshness: {}\n")),
    ("freshness-string.md", _doc("Freshness string", 'freshness: "2020-01-01"\n')),
]


def _domain(file: str) -> str:
    return f"docs/domain/{file}"


INVALID = sorted(_domain(f) for f, _, h in CASES if h is None)


def _horizon_layer(tmp_path: Path) -> str:
    """The twelve values and the rest on intent documents, two records, two profiles under
    the profiles directory, and one domain document bound in the ``agents`` map."""
    root = _base_layer(
        tmp_path / "horizon",
        blocks=["```leji-index record\n- path: docs/records/\n```"],
        agents={"bound-profile": "docs/domain/bound-profile.md"},
    )
    for file, value, _ in CASES:
        _write(root, _domain(file), _doc(file, _review_after(value)))
    for file, text in UNDECLARED:
        _write(root, _domain(file), text)
    _write(root, "docs/records/year-record.md", _record("Year record", '"2020"'))
    _write(root, "docs/records/dated-record.md", _record("Dated record", "2020-01-01"))
    _write(root, "docs/agents/month-13-profile.md", _profile("month-13-profile", '"2020-13-45"'))
    _write(root, "docs/agents/year-profile.md", _profile("year-profile", '"2020"'))
    _write(root, "docs/domain/bound-profile.md", _profile("bound-profile", '"2020"'))
    return str(root)


def _manifest(root: str) -> Any:
    manifest = load_manifest(root).manifest
    assert manifest is not None
    return manifest


def _at(findings: list[Any], rule: str) -> list[str]:
    return sorted(f.path or "" for f in findings if f.rule == rule)


def test_the_horizon_pattern_is_the_published_schemas_pattern_byte_for_byte() -> None:
    def read(name: str) -> Any:
        return json.loads((REPO_ROOT / "schemas" / name).read_text(encoding="utf-8"))

    profile_schema = read("agent-profile.schema.json")
    index_schema = read("context-index.schema.json")
    freshness = profile_schema["properties"]["freshness"]
    assert REVIEW_AFTER_PATTERN == freshness["properties"]["reviewAfter"]["pattern"]
    entry = index_schema["properties"]["entries"]["items"]["properties"]
    assert REVIEW_AFTER_PATTERN == entry["freshness"]["properties"]["reviewAfter"]["pattern"]


def test_the_frontmatter_parser_gives_a_mapping_an_empty_value_and_an_unquoted_year() -> None:
    def value(v: str) -> Any:
        data = parse_frontmatter(_doc("t", _review_after(v))).data
        assert data is not None
        assert type(data["freshness"]) is dict
        return data["freshness"]["reviewAfter"]

    assert value("2020-01-01") == "2020-01-01"
    assert value("2026-06") == "2026-06"
    assert value("2020") == 2020
    assert value("") is None
    assert value('"2020-01-01\\n"') == "2020-01-01\n"


def test_a_review_horizon_is_a_string_the_pattern_accepts_whole_in_ascii_digits() -> None:
    for file, value, horizon in CASES:
        fm = parse_frontmatter(_doc(file, _review_after(value))).data
        assert read_review_after(fm) == (True, horizon), file
    for file, text in UNDECLARED:
        assert read_review_after(parse_frontmatter(text).data) == (False, None), file
    assert read_review_after(None) == (False, None)
    assert read_review_after({"freshness": ["2020-01-01"]}) == (False, None)
    # The two ways a reading of the pattern goes wrong: `$` before a final newline, and
    # `\d` taking a digit outside ASCII.
    assert read_review_after({"freshness": {"reviewAfter": "2020-01-01\n"}}) == (True, None)
    assert read_review_after({"freshness": {"reviewAfter": NON_ASCII_YEAR}}) == (True, None)


def test_route_reads_a_horizon_by_the_rule_and_any_other_value_is_none(tmp_path: Path) -> None:
    root = _horizon_layer(tmp_path)
    manifest = _manifest(root)
    result = route(root, manifest, RouteInput(categories=["domain"], as_of="2026-06-27"))
    documents = {d.path: d for d in result.documents}
    for file, _, horizon in CASES:
        d = documents[_domain(file)]
        assert d.review_after == horizon, file
        assert d.expired == (horizon is not None and horizon < "2026-06-27"), file
    for rel in [*(_domain(f) for f, _ in UNDECLARED), "docs/domain/bound-profile.md"]:
        assert (documents[rel].review_after, documents[rel].expired) == (None, False), rel

    # A horizon on the as-of date has not passed; one a day before it has.
    def expired_as_of(as_of: str) -> bool:
        r = route(root, manifest, RouteInput(categories=["domain"], as_of=as_of))
        return next(d.expired for d in r.documents if d.path == "docs/domain/past.md")

    assert expired_as_of("2020-01-01") is False
    assert expired_as_of("2020-01-02") is True


def test_route_through_the_cli_prints_null_and_no_suffix_for_a_value_that_is_not_a_horizon(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = _horizon_layer(tmp_path)
    args = ["route", "--categories", "domain", "--as-of", "2026-06-27", "--root", root]
    assert main([*args, "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    year = next(d for d in payload["documents"] if d["path"] == "docs/domain/year.md")
    assert year == {
        "path": "docs/domain/year.md",
        "category": "domain",
        "reviewAfter": None,
        "expired": False,
    }
    assert main(args) == 0
    lines = capsys.readouterr().out.split("\n")
    assert "   docs/domain/empty.md [domain]" in lines
    assert "   docs/domain/final-newline.md [domain]" in lines
    assert "   docs/domain/past.md [domain] (review after 2020-01-01, EXPIRED)" in lines
    assert "   docs/domain/future.md [domain] (review after 2999-01-01)" in lines


def test_freshness_counts_horizons_only_on_documents_and_on_profiles(tmp_path: Path) -> None:
    root = _horizon_layer(tmp_path)
    report = freshness_report(root, _manifest(root))
    assert report.declared == 3
    assert report.expired == [
        {"path": "docs/domain/past.md", "reviewAfter": "2020-01-01"},
        {"path": "docs/domain/february-30.md", "reviewAfter": "2026-02-30"},
    ]
    assert report.upcoming == []


def test_the_index_carries_a_horizon_only_and_has_no_finding_about_one(tmp_path: Path) -> None:
    root = _horizon_layer(tmp_path)
    written = write_index(root, _manifest(root))
    assert [f for f in written.findings if f.severity == "error"] == []
    index = json.loads(Path(root, "docs", "context-index.json").read_text(encoding="utf-8"))
    freshness = {e["path"]: e.get("freshness") for e in index["entries"]}
    for file, _, horizon in CASES:
        expected = None if horizon is None else {"reviewAfter": horizon}
        assert freshness[_domain(file)] == expected, file
    assert freshness["docs/records/year-record.md"] is None
    assert freshness["docs/records/dated-record.md"] == {"reviewAfter": "2020-01-01"}
    findings = validate_layer(root).findings
    assert _at(findings, "artifact-schema") == []
    assert [f for f in findings if f.path == "docs/context-index.json"] == []
    # The document keeps its finding after the index is written.
    assert _at(findings, "freshness-invalid") == INVALID


def test_validate_reports_at_the_document_each_declared_value_that_is_not_a_horizon(
    tmp_path: Path,
) -> None:
    root = _horizon_layer(tmp_path)
    findings = [f for f in validate_layer(root).findings if f.rule == "freshness-invalid"]
    assert sorted(f.path for f in findings) == INVALID
    for f in findings:
        assert f.severity == "error"
        assert f.message == MESSAGE


def test_a_record_keeps_its_own_finding_alone_and_a_profile_the_profile_check(
    tmp_path: Path,
) -> None:
    root = _horizon_layer(tmp_path)
    findings = validate_layer(root).findings
    invalid = _at(findings, "freshness-invalid")
    for rel in ["docs/records/year-record.md", "docs/records/dated-record.md"]:
        assert rel in _at(findings, "freshness-on-record"), rel
        assert rel not in invalid, rel
    for rel in [
        "docs/agents/year-profile.md",
        "docs/agents/month-13-profile.md",
        "docs/domain/bound-profile.md",
    ]:
        assert rel in _at(findings, "profile-frontmatter"), rel
        assert rel not in invalid, rel


def test_the_profile_set_test_reads_the_identity_of_the_members_and_of_the_query(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _horizon_layer(tmp_path)
    manifest = _manifest(root)
    original = os.stat
    member_calls: list[str] = []
    query_calls: list[str] = []

    # Only the calls the horizon module makes: the profile scan it reads through stats
    # the same files for reasons of its own.
    def watching_stat(path: Any, *args: Any, **kwargs: Any) -> os.stat_result:
        if sys._getframe(1).f_code.co_filename.endswith(os.path.join("leji", "horizon.py")):
            name = os.path.basename(os.fspath(path))
            (query_calls if name == "year.md" else member_calls).append(name)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(os, "stat", watching_stat)
    matcher = profile_file_matcher(root, manifest)
    answer = matcher("docs/domain/year.md")
    monkeypatch.undo()
    assert answer is False
    # The identity is the whole (st_dev, st_ino) pair, read for the members and the query.
    assert member_calls, "the members were read"
    assert query_calls == ["year.md"], "the query was read"
    assert matcher("docs/domain/bound-profile.md") is True
    assert matcher("docs/domain/./bound-profile.md") is True


# ---- One profile file reaching the category scan under another spelling.


@dataclass
class Capabilities:
    case_folds: bool
    case_keeps: bool
    nfd_opens_nfc: bool
    symlinks: bool
    hard_links: bool


SKIP = {
    "case_folds": "this file system does not open a letter-case variant of a name as the same file",
    "case_keeps": "this file system opens a letter-case variant of a name as the same file",
    "nfd_opens_nfc": (
        "this file system does not open a decomposed spelling of a composed name as the same file"
    ),
    "symlinks": "the test cannot make a symbolic link here",
    "hard_links": "the test cannot make a hard link here",
}


@pytest.fixture(scope="module")
def capabilities(tmp_path_factory: pytest.TempPathFactory) -> Capabilities:
    """What this machine's file system does with a spelling, measured on files the test
    writes."""
    # Two spellings of one name: they differ as strings, and composing one gives the other.
    assert NFC != NFD
    assert unicodedata.normalize("NFC", NFD) == NFC
    d = tmp_path_factory.mktemp("horizon-fs")

    def same_file(a: str, b: str) -> bool:
        try:
            return os.path.samestat(os.stat(d / a), os.stat(d / b))
        except OSError:
            return False

    (d / "case.md").write_text("a", encoding="utf-8")
    case_folds = same_file("case.md", "CASE.md")
    case_keeps = False
    if not case_folds:
        try:
            with open(d / "CASE.md", "x", encoding="utf-8") as f:
                f.write("b")
            case_keeps = not same_file("case.md", "CASE.md")
        except OSError:
            case_keeps = False
    (d / NFC).write_text("a", encoding="utf-8")
    nfd_opens_nfc = same_file(NFC, NFD)
    try:
        os.symlink("case.md", d / "link.md")
        symlinks = True
    except OSError:
        symlinks = False
    try:
        os.link(d / "case.md", d / "hard.md")
        hard_links = True
    except OSError:
        hard_links = False
    return Capabilities(case_folds, case_keeps, nfd_opens_nfc, symlinks, hard_links)


@dataclass
class Layer:
    root: str
    findings: list[Any]
    scanned: set[str]
    matcher: Any


def _measured(root: str) -> Layer:
    manifest = _manifest(root)
    return Layer(
        root,
        validate_layer(root).findings,
        {d.rel_path for d in scan_categories(root, manifest).docs if d.kind == "intent"},
        profile_file_matcher(root, manifest),
    )


@pytest.fixture(scope="module")
def spelling_layer(tmp_path_factory: pytest.TempPathFactory, capabilities: Capabilities) -> Layer:
    """One profile with ``reviewAfter: "2020"`` per spelling the file system here allows,
    each also a category document under another spelling; and intent documents that are
    not profiles, named by a second entry or through a link."""
    can = capabilities
    agents = {
        "r-dot": "docs/domain/./p-dot.md",
        "r-slash": "docs/domain//p-slash.md",
        "r-fe": "docs/extra/p-fe.md",
        "r-lead": "docs/extra/p-lead.md",
    }
    entries = [
        "docs/extra/./p-fe.md",
        "./docs/extra/p-lead.md",
        "docs/./agents/p-in.md",
        "docs/domain/./dup.md",
    ]
    if can.case_folds:
        agents["r-case"] = "docs/domain/P-Case.md"
        entries.append("docs/Agents/p-in-case.md")
    if can.case_keeps:
        agents["r-case-two"] = "docs/domain/P-Case2.md"
    if can.nfd_opens_nfc:
        agents["r-nfd"] = f"docs/domain/{NFD}"
    if can.symlinks:
        agents["r-link"] = "docs/shelf/p-link.md"
        agents["r-rtarget"] = "docs/shelf/p-rtarget.md"
        entries += ["docs/links/p-rlink.md", "docs/links/n-link.md"]
    if can.hard_links:
        agents["r-hard"] = "docs/shelf/p-hard-src.md"
    block = "```leji-index\n" + "\n".join(f"- path: {e}" for e in entries) + "\n```"
    root = _base_layer(tmp_path_factory.mktemp("horizon-spell") / "l", [block], agents)
    year = '"2020"'
    _write(root, "docs/domain/p-dot.md", _profile("p-dot", year))
    _write(root, "docs/domain/p-slash.md", _profile("p-slash", year))
    _write(root, "docs/extra/p-fe.md", _profile("p-fe", year))
    _write(root, "docs/extra/p-lead.md", _profile("p-lead", year))
    _write(root, "docs/agents/p-in.md", _profile("p-in", year))
    _write(root, "docs/domain/dup.md", _doc("dup", _review_after(year)))
    if can.case_folds:
        _write(root, "docs/domain/p-case.md", _profile("p-case", year))
        _write(root, "docs/agents/p-in-case.md", _profile("p-in-case", year))
    if can.case_keeps:
        _write(root, "docs/domain/p-case2.md", _doc("p-case2", _review_after(year)))
        _write(root, "docs/domain/P-Case2.md", _profile("p-case-two", year))
    if can.nfd_opens_nfc:
        _write(root, f"docs/domain/{NFC}", _profile("p-cafe", year))
    if can.symlinks:
        _write(root, "docs/domain/p-linked.md", _profile("p-linked", year))
        (root / "docs/shelf").mkdir(parents=True, exist_ok=True)
        os.symlink("../domain/p-linked.md", root / "docs/shelf/p-link.md")
        _write(root, "docs/shelf/p-rtarget.md", _profile("p-rtarget", year))
        (root / "docs/links").mkdir(parents=True, exist_ok=True)
        os.symlink("../shelf/p-rtarget.md", root / "docs/links/p-rlink.md")
        _write(root, "docs/outside/n-target.md", _doc("n-target", _review_after(year)))
        os.symlink("../outside/n-target.md", root / "docs/links/n-link.md")
    if can.hard_links:
        _write(root, "docs/shelf/p-hard-src.md", _profile("p-hard", year))
        os.link(root / "docs/shelf/p-hard-src.md", root / "docs/domain/p-hard.md")
    return _measured(str(root))


@pytest.fixture(scope="module")
def profiles_dir_layer(tmp_path_factory: pytest.TempPathFactory) -> Layer:
    """The profiles directory declared with an inner ``./``, and a category entry over it."""
    root = _base_layer(
        tmp_path_factory.mktemp("horizon-profdir") / "l",
        ["```leji-index\n- path: docs/agents/\n```"],
        machine={"agentProfilesPath": "docs/./agents/"},
    )
    _write(root, "docs/domain/overview.md", "# Overview\n")
    _write(root, "docs/agents/p-x.md", _profile("p-x", '"2020"'))
    return _measured(str(root))


# (name, profile check's path, category scan's path, which context layer, the capability needed)
SPELLINGS: list[tuple[str, str, str, str, str | None]] = [
    (
        "a binding spelled with an inner ./",
        "docs/domain/./p-dot.md",
        "docs/domain/p-dot.md",
        "spell",
        None,
    ),
    (
        "a binding spelled with a doubled /",
        "docs/domain//p-slash.md",
        "docs/domain/p-slash.md",
        "spell",
        None,
    ),
    (
        "a category file entry with an inner ./ naming a bound profile",
        "docs/extra/p-fe.md",
        "docs/extra/./p-fe.md",
        "spell",
        None,
    ),
    (
        "a category file entry with a leading ./ naming a bound profile",
        "docs/extra/p-lead.md",
        "./docs/extra/p-lead.md",
        "spell",
        None,
    ),
    (
        "a category file entry reaching the profiles directory through an inner ./",
        "docs/agents/p-in.md",
        "docs/./agents/p-in.md",
        "spell",
        None,
    ),
    (
        "the profiles directory declared with an inner ./ under a category entry",
        "docs/agents/p-x.md",
        "docs/agents/p-x.md",
        "profdir",
        None,
    ),
    (
        "a binding in another letter case",
        "docs/domain/P-Case.md",
        "docs/domain/p-case.md",
        "spell",
        "case_folds",
    ),
    (
        "a category file entry reaching the profiles directory in another letter case",
        "docs/agents/p-in-case.md",
        "docs/Agents/p-in-case.md",
        "spell",
        "case_folds",
    ),
    (
        "a binding in another Unicode normalization",
        f"docs/domain/{NFD}",
        f"docs/domain/{NFC}",
        "spell",
        "nfd_opens_nfc",
    ),
    (
        "a binding that is a symbolic link to a category document",
        "docs/shelf/p-link.md",
        "docs/domain/p-linked.md",
        "spell",
        "symlinks",
    ),
    (
        "a category file entry that is a symbolic link to a bound profile",
        "docs/shelf/p-rtarget.md",
        "docs/links/p-rlink.md",
        "spell",
        "symlinks",
    ),
    (
        "a binding hard-linked to a category document",
        "docs/shelf/p-hard-src.md",
        "docs/domain/p-hard.md",
        "spell",
        "hard_links",
    ),
]


@pytest.mark.parametrize(
    ("name", "profile_path", "category_path", "layer", "needs"),
    SPELLINGS,
    ids=[s[0] for s in SPELLINGS],
)
def test_a_profiles_horizon_stays_with_the_profile_check_under_a_spelling(
    name: str,
    profile_path: str,
    category_path: str,
    layer: str,
    needs: str | None,
    request: pytest.FixtureRequest,
) -> None:
    can: Capabilities = request.getfixturevalue("capabilities")
    if needs is not None and not getattr(can, needs):
        pytest.skip(SKIP[needs])
    measured: Layer = request.getfixturevalue(
        "spelling_layer" if layer == "spell" else "profiles_dir_layer"
    )
    # The spelling reaches both sets: the profile check reads one path, the category scan
    # lists the other.
    assert profile_path in _at(measured.findings, "profile-frontmatter"), profile_path
    assert category_path in measured.scanned, category_path
    invalid = _at(measured.findings, "freshness-invalid")
    assert category_path not in invalid and profile_path not in invalid, invalid
    assert measured.matcher(category_path) is True


def test_on_the_spelling_context_layers_only_intent_documents_that_are_not_profiles_get_the_finding(
    capabilities: Capabilities, spelling_layer: Layer, profiles_dir_layer: Layer
) -> None:
    expected = ["docs/domain/./dup.md", "docs/domain/dup.md"]
    if capabilities.symlinks:
        expected.append("docs/links/n-link.md")
    if capabilities.case_keeps:
        expected.append("docs/domain/p-case2.md")
    assert _at(spelling_layer.findings, "freshness-invalid") == sorted(expected)
    assert _at(profiles_dir_layer.findings, "freshness-invalid") == []


def test_a_link_to_an_intent_document_that_is_not_a_profile_is_reported_at_the_entry(
    capabilities: Capabilities, request: pytest.FixtureRequest
) -> None:
    if not capabilities.symlinks:
        pytest.skip(SKIP["symlinks"])
    layer: Layer = request.getfixturevalue("spelling_layer")
    assert "docs/links/n-link.md" in layer.scanned
    assert layer.matcher("docs/links/n-link.md") is False
    assert "docs/links/n-link.md" in _at(layer.findings, "freshness-invalid")


def test_beside_a_bound_profile_in_another_letter_case_a_different_file_is_reported(
    capabilities: Capabilities, request: pytest.FixtureRequest
) -> None:
    if not capabilities.case_keeps:
        pytest.skip(SKIP["case_keeps"])
    layer: Layer = request.getfixturevalue("spelling_layer")
    assert layer.matcher("docs/domain/p-case2.md") is False
    assert "docs/domain/p-case2.md" in _at(layer.findings, "freshness-invalid")
    assert "docs/domain/P-Case2.md" in _at(layer.findings, "profile-frontmatter")
