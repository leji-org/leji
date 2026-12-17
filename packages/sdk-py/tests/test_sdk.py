"""Behavioral tests mirroring packages/sdk/test/sdk.test.ts."""

import json
import re
import subprocess
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import (
    check_index,
    conformance_report,
    freshness_report,
    init_layer,
    load_manifest,
    validate_layer,
    write_index,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = REPO_ROOT / "examples" / "monorepo"


@pytest.fixture()
def example_copy(tmp_path: Path) -> Path:
    dest = tmp_path / "layer"
    copy_tree(EXAMPLE, dest)
    _git_init(dest)
    _git_commit_all(dest)
    return dest


def _git_commit_all(path: Path) -> None:
    """A committed baseline. A repository alone is not enough: append-only discipline
    compares against HEAD, so an unborn repo reports unverified."""
    for args in (["add", "-A"], ["commit", "-qm", "baseline"]):
        subprocess.run(["git", *args], cwd=str(path), check=True)


def _git_init(path: Path) -> None:
    """Conformance evaluates the directory it is given, so a layer outside a git
    repository fails core's git requirement. Any test asserting a verified level has
    to run somewhere git can answer."""
    for args in (
        ["init", "-q"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "Test"],
    ):
        subprocess.run(["git", *args], cwd=str(path), check=True)


def test_example_monorepo_validates_clean() -> None:
    result = validate_layer(str(EXAMPLE))
    assert [f for f in result.findings if f.severity == "error"] == []


def test_copy_leaves_out_stale_leji(tmp_path: Path) -> None:
    src = tmp_path / "src"
    copy_tree(EXAMPLE, src)
    (src / ".leji" / "viewer").mkdir(parents=True)
    (src / ".leji" / "viewer" / "x").write_text("stale\n")
    dest = tmp_path / "dest"
    copy_tree(src, dest)
    assert (dest / "leji.json").is_file(), "the example itself is copied"
    assert not (dest / ".leji").exists(), "the viewer build is left behind"


def test_index_round_trip(example_copy: Path) -> None:
    manifest = load_manifest(str(example_copy)).manifest
    assert manifest is not None
    write_index(str(example_copy), manifest)
    assert check_index(str(example_copy), manifest).stale is False


def test_index_goes_stale_on_doc_change(example_copy: Path) -> None:
    manifest = load_manifest(str(example_copy)).manifest
    write_index(str(example_copy), manifest)
    glossary = example_copy / "docs" / "domain" / "glossary.md"
    glossary.write_text(glossary.read_text() + "\n- **Refund**: a reversal.\n")
    result = check_index(str(example_copy), manifest)
    assert result.stale is True
    assert any(f.rule == "index-stale" for f in result.findings)


def test_index_ids_stable_across_move(example_copy: Path) -> None:
    manifest = load_manifest(str(example_copy)).manifest
    write_index(str(example_copy), manifest)
    (example_copy / "docs" / "domain" / "glossary.md").rename(
        example_copy / "docs" / "domain" / "terms.md"
    )
    result = write_index(str(example_copy), manifest)
    moved = next(e for e in result.index["entries"] if e["path"] == "docs/domain/terms.md")
    assert moved["id"] == "glossary"


def test_init_yes_core_validates_clean(tmp_path: Path) -> None:
    result = init_layer(str(tmp_path), yes=True)
    assert "leji.json" in result.written
    # init does not `git init`, so a freshly scaffolded layer in a bare temp dir
    # carries exactly the not-in-git warning; its content is otherwise clean.
    findings = validate_layer(str(tmp_path)).findings
    assert [f.rule for f in findings] == ["git-required"]


def test_init_yes_indexed_verifies_claim(tmp_path: Path) -> None:
    _git_init(tmp_path)
    init_layer(str(tmp_path), yes=True, level="indexed", name="acme-context")
    _git_commit_all(tmp_path)
    validation = validate_layer(str(tmp_path))
    assert [f for f in validation.findings if f.severity == "error"] == []
    conformance = conformance_report(str(tmp_path))
    assert conformance.claimed_level == "indexed"
    assert conformance.verified_level == "indexed"


def test_init_refuses_overwrite(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True)
    with pytest.raises(RuntimeError, match="refuses to overwrite"):
        init_layer(str(tmp_path), yes=True)


def test_init_writes_gitignore(tmp_path: Path) -> None:
    result = init_layer(str(tmp_path), yes=True)
    gitignore = tmp_path / ".gitignore"
    assert gitignore.is_file()
    lines = gitignore.read_text().split("\n")
    # The exact `.leji/` line is present exactly once, idempotently, and the
    # .gitignore is not part of the written list.
    assert lines.count(".leji/") == 1
    assert ".gitignore" not in result.written


# Mirrors units.test.ts "init: a .gitignore that is not UTF-8 keeps its bytes".
@pytest.mark.parametrize(
    ("before", "after"),
    [
        pytest.param(
            b"node_modules/\n# caf\xe9 \xff\n",
            b"node_modules/\n# caf\xe9 \xff\n.leji/\n",
            id="a trailing line feed",
        ),
        pytest.param(
            b"node_modules/\n# caf\xe9",
            b"node_modules/\n# caf\xe9\n.leji/\n",
            id="no trailing line feed",
        ),
        pytest.param(
            b"node_modules/\n# caf\xe9\n.leji/\n",
            b"node_modules/\n# caf\xe9\n.leji/\n",
            id="already ignoring .leji/",
        ),
    ],
)
def test_init_keeps_the_bytes_of_a_gitignore_that_is_not_utf8(
    tmp_path: Path, before: bytes, after: bytes
) -> None:
    (tmp_path / ".gitignore").write_bytes(before)
    init_layer(str(tmp_path), yes=True, name="demo-context")
    assert (tmp_path / ".gitignore").read_bytes() == after


# Mirrors units.test.ts "init: a .gitignore whose .leji/ line ends in CRLF gets no second line".
# A checkout that converts line endings hands the line back as `.leji/` then CRLF, and it
# is still the line. Only a CR directly before a line feed is read that way: a lone CR, or
# CR CR LF, leaves a line that is not `.leji/`, so one is appended.
@pytest.mark.parametrize(
    ("before", "after"),
    [
        pytest.param(
            b"node_modules/\r\n.leji/\r\n", b"node_modules/\r\n.leji/\r\n", id="CRLF on every line"
        ),
        pytest.param(
            b"node_modules/\n.leji/\r\n",
            b"node_modules/\n.leji/\r\n",
            id="CRLF on the .leji/ line only",
        ),
        pytest.param(
            b".leji/\r\n# mine\r\n",
            b".leji/\r\n# mine\r\n",
            id=".leji/ first, then a comment, CRLF",
        ),
        pytest.param(b"node_modules/\n.leji/\n", b"node_modules/\n.leji/\n", id="LF on every line"),
        pytest.param(
            b"node_modules/\r\n.leji/",
            b"node_modules/\r\n.leji/",
            id="CRLF, then .leji/ with no final line break",
        ),
        pytest.param(
            b"node_modules/\n.leji/\r",
            b"node_modules/\n.leji/\r\n.leji/\n",
            id="a lone CR after .leji/ at the end",
        ),
        pytest.param(
            b"node_modules/\n.l\reji/\n",
            b"node_modules/\n.l\reji/\n.leji/\n",
            id="a lone CR inside the line",
        ),
        pytest.param(
            b"node_modules/\r\r\n.leji/\r\r\n",
            b"node_modules/\r\r\n.leji/\r\r\n.leji/\n",
            id="CR CR LF on every line",
        ),
        pytest.param(
            b"node_modules/\r\ndocs/.leji/\r\n",
            b"node_modules/\r\ndocs/.leji/\r\n.leji/\n",
            id="CRLF, and only docs/.leji/",
        ),
    ],
)
def test_init_a_gitignore_whose_leji_line_ends_in_crlf_gets_no_second_line(
    tmp_path: Path, before: bytes, after: bytes
) -> None:
    (tmp_path / ".gitignore").write_bytes(before)
    init_layer(str(tmp_path), yes=True, name="demo-context")
    assert (tmp_path / ".gitignore").read_bytes() == after


def test_init_emits_no_machine_block_core(tmp_path: Path) -> None:
    result = init_layer(str(tmp_path), yes=True)
    assert "machine" not in result.manifest, "in-memory manifest carries no machine key"
    written = json.loads((tmp_path / "leji.json").read_text())
    assert "machine" not in written, "leji.json on disk has no machine key"
    # Decisions and agents still resolve to their defaults under rootPath.
    assert (tmp_path / "docs" / "decisions" / "0001-adopt-leji.md").is_file()
    assert (tmp_path / "docs" / "agents" / "core.md").is_file()


def test_indexed_init_no_machine_key_yet_writes_index_and_changelog(tmp_path: Path) -> None:
    _git_init(tmp_path)
    result = init_layer(str(tmp_path), yes=True, level="indexed", name="acme-context")
    _git_commit_all(tmp_path)
    assert "machine" not in result.manifest, "no machine key even at indexed level"
    written = json.loads((tmp_path / "leji.json").read_text())
    assert "machine" not in written, "leji.json on disk has no machine key"
    # The files are still created at their default locations.
    assert (tmp_path / "docs" / "context-index.json").is_file(), "index at default path"
    assert (tmp_path / "docs" / "context-changelog.json").is_file(), "changelog at default path"
    assert "docs/context-index.json" in result.written
    # The resolvers find them: validate reports no errors, conformance verifies indexed.
    validation = validate_layer(str(tmp_path))
    assert [f for f in validation.findings if f.severity == "error"] == []
    conformance = conformance_report(str(tmp_path))
    assert conformance.verified_level == "indexed"


def test_changelog_append_only_detects_modified_entry(tmp_path: Path) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    subprocess.run(["git", "init", "-q"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=layer, check=True)
    subprocess.run(["git", "add", "-A"], cwd=layer, check=True)
    subprocess.run(["git", "commit", "-qm", "seed"], cwd=layer, check=True)

    changelog_path = layer / "docs" / "context-changelog.json"
    changelog = json.loads(changelog_path.read_text())
    changelog["entries"][0]["summary"] = "Rewritten history."
    changelog_path.write_text(json.dumps(changelog, indent=2) + "\n")

    result = validate_layer(str(layer))
    assert any(f.rule == "changelog-append-only" and f.severity == "error" for f in result.findings)


def test_freshness_reports_expired(example_copy: Path) -> None:
    invariants = example_copy / "docs" / "system" / "invariants.md"
    invariants.write_text(
        re.sub(r"reviewAfter: [0-9-]+", "reviewAfter: 2020-01-01", invariants.read_text())
    )
    manifest = load_manifest(str(example_copy)).manifest
    report = freshness_report(str(example_copy), manifest)
    assert len(report.expired) == 1
    assert report.findings[0].rule == "freshness-expired"
    assert report.findings[0].severity == "warning"
    strict = freshness_report(str(example_copy), manifest, strict=True)
    assert strict.findings[0].severity == "error"


def test_conformance_fails_overclaim(example_copy: Path) -> None:
    manifest_path = example_copy / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["conformance"]["claimedLevel"] = "governed"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    invariants = example_copy / "docs" / "system" / "invariants.md"
    invariants.write_text(
        re.sub(r"freshness:\n  reviewAfter: [0-9-]+\n", "", invariants.read_text())
    )
    write_index(str(example_copy), manifest)
    result = conformance_report(str(example_copy))
    assert result.verified_level == "indexed"
    assert any(f.rule == "conformance-claim" for f in result.findings)


def test_yaml_dates_stay_strings(tmp_path: Path) -> None:
    """PyYAML 1.1 would coerce the unquoted date; the Leji loader must not."""
    from leji.frontmatter import parse_frontmatter

    fm = parse_frontmatter("---\ndate: 2026-06-12\nflag: no\n---\n\nbody\n")
    assert fm.data["date"] == "2026-06-12"
    assert fm.data["flag"] == "no"
    assert parse_frontmatter("---\nok: true\n---\n\nbody\n").data["ok"] is True
