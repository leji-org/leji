"""Shared-fixture conformance: the Python SDK must report exactly what the
fixture contract (and therefore the Node SDK) expects."""

import json
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from helpers.seeds import init_repository, materialize

from leji import check_index, conformance_report, load_manifest, validate_layer

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES = REPO_ROOT / "fixtures"

FIXTURE_NAMES = sorted(p.name for p in FIXTURES.iterdir() if (p / "expected.json").is_file())


def _expected(name: str) -> dict:
    return json.loads((FIXTURES / name / "expected.json").read_text())


@contextmanager
def _fixture_tree(name: str) -> Iterator[Path]:
    """The tree a fixture's blocks are matched against: the fixture in place when it
    declares no seeds, otherwise a working copy with every seed applied, removed when
    the block exits. `validate` and `conformance` both ask whether the layer is in a git
    repository, and a copy under the temp directory is in none, so the copy is made a
    repository of its own. Nothing in it is committed: no fixture outcome may rest on a
    commit. The path is resolved, the form the canary and leji-ignore suites read their
    seeded copies in."""
    seeds = _expected(name).get("seeds") or []
    if not seeds:
        yield FIXTURES / name
        return
    with tempfile.TemporaryDirectory(prefix="leji-fixture-") as raw:
        directory = Path(raw).resolve()
        materialize(FIXTURES / name, seeds, directory)
        init_repository(directory)
        yield directory


def _triple(finding) -> str:
    if isinstance(finding, dict):
        return f"{finding.get('path', '')}|{finding['rule']}|{finding['severity']}"
    return f"{finding.path or ''}|{finding.rule}|{finding.severity}"


@pytest.mark.parametrize("name", FIXTURE_NAMES)
def test_fixture_validate(name: str) -> None:
    expected = _expected(name)["validate"]
    with _fixture_tree(name) as tree:
        result = validate_layer(str(tree))
    got = sorted(_triple(f) for f in result.findings)
    want = sorted(_triple(f) for f in expected["findings"])
    assert got == want, f"findings mismatch for {name}"
    exit_code = 1 if any(f.severity == "error" for f in result.findings) else 0
    assert exit_code == expected["exit"], f"exit code mismatch for {name}"
    # When an expected finding pins a `message`, one of the actual findings sharing its
    # (path, rule, severity) triple must carry exactly that message: several findings
    # can share a triple, each with its own message.
    actual_by_triple: dict[str, list[str]] = {}
    for f in result.findings:
        actual_by_triple.setdefault(_triple(f), []).append(f.message)
    for ef in expected["findings"]:
        if isinstance(ef, dict) and "message" in ef:
            triple = _triple(ef)
            assert ef["message"] in actual_by_triple.get(triple, []), (
                f"message mismatch for {name} ({triple})"
            )


@pytest.mark.parametrize("name", [n for n in FIXTURE_NAMES if "conformance" in _expected(n)])
def test_fixture_conformance(name: str) -> None:
    expected = _expected(name)["conformance"]
    with _fixture_tree(name) as tree:
        result = conformance_report(str(tree))
    assert (result.claimed_level or "none") == expected["claimedLevel"]
    assert (result.verified_level or "none") == expected["verifiedLevel"]
    exit_code = 1 if any(f.severity == "error" for f in result.findings) else 0
    assert exit_code == expected["exit"]


@pytest.mark.parametrize("name", [n for n in FIXTURE_NAMES if "indexCheck" in _expected(n)])
def test_fixture_index_check(name: str) -> None:
    expected = _expected(name)["indexCheck"]
    with _fixture_tree(name) as tree:
        manifest = load_manifest(str(tree)).manifest
        assert manifest is not None, "manifest must load for indexCheck fixtures"
        result = check_index(str(tree), manifest)
    assert (result.stale if result.stale is not None else True) == expected["stale"]
    exit_code = 1 if any(f.severity == "error" for f in result.findings) else 0
    assert exit_code == expected["exit"]


# The two refusal tests each build a fixture beside a file and a directory outside it,
# so a link can point out of the fixture as well as within it.
def test_fixture_seeded_copy_refuses_symlinks() -> None:
    with tempfile.TemporaryDirectory(prefix="leji-fixture-refusal-") as raw:
        root = Path(raw)
        fixture = root / "fixture"
        for rel in ["outside-dir", "fixture/d/.leji", "fixture/.leji-seed", "dest"]:
            root.joinpath(*rel.split("/")).mkdir(parents=True, exist_ok=True)
        for rel in [
            "outside.md",
            "outside-dir/x.md",
            "fixture/a.md",
            "fixture/d/b.md",
            "fixture/.leji-seed/s.md",
        ]:
            path = root.joinpath(*rel.split("/"))
            path.write_text(f"{path.name}\n", encoding="utf-8")
        links = [
            (".git", "../outside-dir"),
            ("rel-file", "a.md"),
            ("rel-dir", "d"),
            ("d/up", ".."),
            ("rel-out-file", "../outside.md"),
            ("rel-out-dir", "../outside-dir"),
            ("abs-file", str(fixture / "a.md")),
            ("abs-out-dir", str(root / "outside-dir")),
            ("dangling", "missing.md"),
            ("d/.leji/inner", "../b.md"),
        ]
        for at, target in links:
            fixture.joinpath(*at.split("/")).symlink_to(target)
        dest = root / "dest"
        with pytest.raises(AssertionError) as raised:
            materialize(fixture, [{"from": ".leji-seed", "to": ".leji"}], dest)
        assert str(raised.value) == (
            "a fixture that declares seeds carries regular files and directories only, "
            "and no .git at its root; refused: .git, abs-file, abs-out-dir, d/.leji/inner, "
            "d/up, dangling, rel-dir, rel-file, rel-out-dir, rel-out-file"
        )
        assert list(dest.iterdir()) == [], "the refusal comes before any copy"


def test_fixture_seeded_copy_refuses_its_own_git() -> None:
    with tempfile.TemporaryDirectory(prefix="leji-fixture-refusal-") as raw:
        root = Path(raw)
        fixture = root / "fixture"
        for rel in [
            "outside-dir",
            "fixture/d",
            "fixture/.leji-seed",
            "fixture/.git",
            "fixture/sub/.git",
            "dest",
        ]:
            root.joinpath(*rel.split("/")).mkdir(parents=True, exist_ok=True)
        for rel in [
            "outside.md",
            "outside-dir/x.md",
            "fixture/a.md",
            "fixture/d/b.md",
            "fixture/.leji-seed/s.md",
        ]:
            path = root.joinpath(*rel.split("/"))
            path.write_text(f"{path.name}\n", encoding="utf-8")
        (fixture / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
        (fixture / ".git" / "hooks").symlink_to("../../outside-dir")
        (fixture / "sub" / ".git" / "link").symlink_to("../../a.md")
        dest = root / "dest"
        with pytest.raises(AssertionError) as raised:
            materialize(fixture, [{"from": ".leji-seed", "to": ".leji"}], dest)
        assert str(raised.value) == (
            "a fixture that declares seeds carries regular files and directories only, "
            "and no .git at its root; refused: .git, sub/.git/link"
        )
        assert list(dest.iterdir()) == [], "the refusal comes before any copy"
