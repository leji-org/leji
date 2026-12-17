"""Mirrors readme-governed.test.ts: a directory entry whose directory holds only a README
is not empty when the same index lists a README file under it, since that README's own
file selector governs it. Each case edits a temp copy of a fixture layer; links are
planted after the copy, so no copy helper ever meets a symlink."""

import json
import os
from pathlib import Path

from helpers.copytree import copy_tree

from leji import load_manifest, status_report, validate_layer
from leji.findings import Finding
from leji.layer import resolve_category_assignments
from leji.manifest import Manifest
from leji.status import ShadowedSelector

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES = REPO_ROOT / "fixtures"

DOMAIN_INDEX = "docs/context/domain.md"


def _copy_fixture(name: str, dest: Path) -> Path:
    copy_tree(FIXTURES / name, dest)
    return dest


def _write_index(layer: Path, rel: str, title: str, entries: list[str]) -> None:
    """Write an index file holding one ``leji-index`` block that lists ``entries`` in order."""
    block = "".join(f"- path: {e}\n" for e in entries)
    (layer / rel).write_text(f"# {title}\n\n```leji-index\n{block}```\n")


def _write_file(layer: Path, rel: str, text: str) -> None:
    at = layer / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_text(text)


def _findings_of(layer: Path, rule: str) -> list[Finding]:
    return [f for f in validate_layer(str(layer)).findings if f.rule == rule]


def _manifest_of(layer: Path) -> Manifest:
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None, "the temp layer loads"
    return manifest


def test_index_entry_empty_a_readme_governed_by_another_index_does_not_count(
    tmp_path: Path,
) -> None:
    layer = _copy_fixture("valid-minimal-core", tmp_path / "layer")
    manifest_path = layer / "leji.json"
    m = json.loads(manifest_path.read_text())
    m["categories"]["domain"]["indexes"] = [DOMAIN_INDEX, "docs/context/domain-2.md"]
    manifest_path.write_text(json.dumps(m, indent=2) + "\n")
    _write_file(layer, "docs/domain/journeys/README.md", "# Journeys\n")
    _write_index(
        layer, DOMAIN_INDEX, "Domain context", ["docs/domain/overview.md", "docs/domain/journeys/"]
    )
    _write_index(layer, "docs/context/domain-2.md", "Domain 2", ["docs/domain/journeys/README.md"])
    assert [f.path for f in _findings_of(layer, "index-entry-empty")] == [DOMAIN_INDEX]
    # Governed by the other index, so it leaves the skipped report: the two rules differ
    # in scope.
    assert status_report(str(layer), _manifest_of(layer)).skipped_readmes == []


def test_index_entry_empty_a_nested_readme_listed_before_its_directory_counts(
    tmp_path: Path,
) -> None:
    layer = _copy_fixture("valid-minimal-core", tmp_path / "layer")
    _write_file(layer, "docs/domain/lifecycle/a/README.md", "# A\n")
    _write_index(
        layer,
        DOMAIN_INDEX,
        "Domain context",
        ["docs/domain/lifecycle/a/README.md", "docs/domain/lifecycle/"],
    )
    assert _findings_of(layer, "index-entry-empty") == []
    assignments, _findings, _shadowed = resolve_category_assignments(
        str(layer), _manifest_of(layer)
    )
    a = assignments.get("docs/domain/lifecycle/a/README.md")
    assert a is not None
    assert a.category == "domain"
    assert a.order == 0


def test_index_entry_empty_the_readme_governed_fixture_keeps_assignments_shadowing_and_skipped_readmes(
    tmp_path: Path,
) -> None:
    layer = _copy_fixture("valid-directory-entry-readme-governed", tmp_path / "layer")
    assert [(f.rule, f.severity, f.path) for f in _findings_of(layer, "index-entry-empty")] == [
        ("index-entry-empty", "warning", DOMAIN_INDEX)
    ]
    manifest = _manifest_of(layer)
    report = status_report(str(layer), manifest)
    assert report.shadowed == []
    assert report.skipped_readmes == [
        ShadowedSelector(index_file=DOMAIN_INDEX, path="docs/domain/specs/README.md")
    ]
    assignments, _findings, _shadowed = resolve_category_assignments(str(layer), manifest)
    a = assignments.get("docs/domain/journeys/README.md")
    assert a is not None
    assert a.category == "domain"


def test_index_entry_empty_a_readme_listed_with_a_dot_segment_counts_and_is_not_reported_skipped(
    tmp_path: Path,
) -> None:
    layer = _copy_fixture("valid-minimal-core", tmp_path / "layer")
    _write_file(layer, "docs/domain/journeys/README.md", "# Journeys\n")
    _write_index(
        layer,
        DOMAIN_INDEX,
        "Domain context",
        ["docs/domain/overview.md", "docs/domain/journeys/", "docs/domain/journeys/./README.md"],
    )
    assert _findings_of(layer, "index-entry-empty") == []
    assert _findings_of(layer, "index-file-parse") == [], "the parser keeps the spelling"
    manifest = _manifest_of(layer)
    # The file entry governs the README under its authored spelling.
    assignments, _findings, _shadowed = resolve_category_assignments(str(layer), manifest)
    a = assignments.get("docs/domain/journeys/./README.md")
    assert a is not None
    assert a.category == "domain"
    # The walk reports the canonical spelling as skipped; the folded key meets it.
    assert status_report(str(layer), manifest).skipped_readmes == []


def test_index_entry_empty_a_symlinked_readme_listed_explicitly_counts(tmp_path: Path) -> None:
    layer = _copy_fixture("valid-minimal-core", tmp_path / "layer")
    (layer / "docs" / "domain" / "journeys").mkdir()
    os.symlink(Path("..") / "overview.md", layer / "docs" / "domain" / "journeys" / "README.md")
    _write_index(
        layer,
        DOMAIN_INDEX,
        "Domain context",
        ["docs/domain/overview.md", "docs/domain/journeys/", "docs/domain/journeys/README.md"],
    )
    # The stat follows the contained link to a regular file.
    assert _findings_of(layer, "index-entry-empty") == []
    assert _findings_of(layer, "index-entry-missing") == []
    manifest = _manifest_of(layer)
    # The file entry follows the link too.
    assignments, _findings, _shadowed = resolve_category_assignments(str(layer), manifest)
    a = assignments.get("docs/domain/journeys/README.md")
    assert a is not None
    assert a.category == "domain"
    # The walk never sees the link, which is why the decision cannot read the walk.
    assert status_report(str(layer), manifest).skipped_readmes == []


def test_index_entry_empty_a_directory_named_readme_md_listed_under_the_entry_does_not_count(
    tmp_path: Path,
) -> None:
    layer = _copy_fixture("valid-minimal-core", tmp_path / "layer")
    _write_file(layer, "docs/domain/journeys/README.md/.gitkeep", "")
    _write_index(
        layer,
        DOMAIN_INDEX,
        "Domain context",
        ["docs/domain/overview.md", "docs/domain/journeys/", "docs/domain/journeys/README.md"],
    )
    parent = [
        f
        for f in _findings_of(layer, "index-entry-empty")
        if f.path == DOMAIN_INDEX
        and f.message == 'directory entry "docs/domain/journeys/" contains no markdown'
    ]
    # The listed path is a directory, so nothing is governed under the parent.
    assert len(parent) == 1


def test_index_entry_empty_a_listed_readme_whose_link_escapes_the_root_does_not_count(
    tmp_path: Path,
) -> None:
    layer = _copy_fixture("valid-minimal-core", tmp_path / "layer")
    outside = tmp_path / "outside-readme.md"
    outside.write_text("# Outside\n")
    link = layer / "docs" / "domain" / "journeys" / "README.md"
    link.parent.mkdir()
    os.symlink(os.path.relpath(outside, link.parent), link)
    _write_index(
        layer,
        DOMAIN_INDEX,
        "Domain context",
        ["docs/domain/journeys/", "docs/domain/journeys/README.md"],
    )
    assert [f.path for f in _findings_of(layer, "index-entry-empty")] == [DOMAIN_INDEX]
    escapes = [
        f
        for f in _findings_of(layer, "index-entry-missing")
        if f.path == DOMAIN_INDEX and "escapes the layer root" in f.message
    ]
    assert len(escapes) == 1


def test_index_entry_empty_a_listed_readme_its_own_entry_does_not_accept_does_not_count(
    tmp_path: Path,
) -> None:
    # Each spelling folds to an existing README, but its own file entry tests the authored
    # path for the case-sensitive `.md` suffix and refuses it, so nothing governs the README.
    # The file is created under the listed name, which a case-insensitive volume needs.
    for n, (file, listed) in enumerate(
        [
            ("docs/domain/journeys/README.md", "docs/domain/journeys/README.md/."),
            ("docs/domain/journeys/README.MD", "docs/domain/journeys/README.MD"),
        ]
    ):
        layer = _copy_fixture("valid-minimal-core", tmp_path / f"layer-{n}")
        _write_file(layer, file, "# Journeys\n")
        _write_index(
            layer,
            DOMAIN_INDEX,
            "Domain context",
            ["docs/domain/overview.md", "docs/domain/journeys/", listed],
        )
        assert [(f.path, f.message) for f in _findings_of(layer, "index-entry-empty")] == [
            (DOMAIN_INDEX, 'directory entry "docs/domain/journeys/" contains no markdown')
        ], listed
        assert [(f.path, f.message) for f in _findings_of(layer, "index-entry-not-markdown")] == [
            (DOMAIN_INDEX, f'entry "{listed}" is not a markdown file')
        ], listed
