"""Mirrors containment.test.ts: wherever an existence test and a containment test can
disagree about a path, the containment answer wins. A link that leaves the root is
reported as the escape, whatever stands at its target. Each case plants its link in a
temp copy of the minimal layer, so no copy helper ever meets a symlink."""

import json
import os
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import check_index, conformance_report, load_manifest, validate_layer
from leji.cli import main
from leji.findings import Finding
from leji.layer import scan_categories

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES = REPO_ROOT / "fixtures"


def _minimal_layer(tmp_path: Path, name: str) -> Path:
    dest = tmp_path / name
    copy_tree(FIXTURES / "valid-minimal-core", dest)
    return dest


def _link(layer: Path, rel: str, target: str | Path) -> None:
    """Replace whatever stands at ``rel`` with a symlink to ``target``."""
    at = layer / rel
    if at.is_symlink() or at.is_file():
        at.unlink()
    elif at.is_dir():
        shutil.rmtree(at)
    at.parent.mkdir(parents=True, exist_ok=True)
    os.symlink(target, at)


def _missing_outside(tmp_path: Path, name: str) -> Path:
    """A target outside the layer root that is never created."""
    outside = tmp_path / "outside"
    outside.mkdir(exist_ok=True)
    return outside / name


def _set_manifest(layer: Path, edit: Callable[[dict], None]) -> None:
    p = layer / "leji.json"
    m = json.loads(p.read_text(encoding="utf-8"))
    edit(m)
    p.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")


def _rules_at(findings: list[Finding], rel: str) -> list[str]:
    return [f.rule for f in findings if f.path == rel]


def _case_insensitive_fs(directory: Path) -> bool:
    """Whether this directory sits on a filesystem that cannot tell `.leji` from
    `.LEJI`. Asked of the volume rather than inferred from the platform: a
    case-sensitive volume on macOS and a case-insensitive one on Linux both exist.
    Copied from test_units.py, whose helper is private to that module."""
    probe = directory / "leji-case-probe"
    probe.mkdir(parents=True, exist_ok=True)
    try:
        return (directory / "LEJI-CASE-PROBE").exists()
    finally:
        shutil.rmtree(probe, ignore_errors=True)


def test_containment_first_a_dangling_leji_json_outside_the_root_is_manifest_parse_inside_is_manifest_missing(
    tmp_path: Path,
) -> None:
    out = _minimal_layer(tmp_path, "out")
    _link(out, "leji.json", _missing_outside(tmp_path, "leji.json"))
    assert [f.rule for f in load_manifest(str(out)).findings] == ["manifest-parse"]

    inside = _minimal_layer(tmp_path, "inside")
    _link(inside, "leji.json", "never-created.json")
    assert [f.rule for f in load_manifest(str(inside)).findings] == ["manifest-missing"]


def test_containment_first_a_dangling_stored_index_outside_the_root_is_artifact_parse_and_stale_inside_is_index_required(
    tmp_path: Path,
) -> None:
    out = _minimal_layer(tmp_path, "out")
    _link(out, "docs/context-index.json", _missing_outside(tmp_path, "context-index.json"))
    manifest = load_manifest(str(out)).manifest
    assert manifest is not None
    out_check = check_index(str(out), manifest)
    assert [f.rule for f in out_check.findings] == ["artifact-parse"]
    assert out_check.stale is True

    inside = _minimal_layer(tmp_path, "inside")
    _link(inside, "docs/context-index.json", "never-created.json")
    manifest = load_manifest(str(inside)).manifest
    assert manifest is not None
    inside_check = check_index(str(inside), manifest)
    assert [f.rule for f in inside_check.findings] == ["index-required"]
    assert inside_check.stale is True


def test_containment_first_a_boot_profile_dangling_inside_the_root_stays_missing_declared_file(
    tmp_path: Path,
) -> None:
    layer = _minimal_layer(tmp_path, "layer")
    _link(layer, "docs/boot-profile.md", "never-created.md")
    rules = _rules_at(validate_layer(str(layer)).findings, "docs/boot-profile.md")
    assert "missing-declared-file" in rules, rules
    assert "path-escapes-root" not in rules, rules


def test_containment_first_at_indexed_a_dangling_changelog_outside_the_root_is_artifact_parse_inside_is_changelog_required(
    tmp_path: Path,
) -> None:
    rel = "docs/context-changelog.json"

    def indexed(m: dict) -> None:
        m["conformance"] = {"claimedLevel": "indexed"}

    out = _minimal_layer(tmp_path, "out")
    _set_manifest(out, indexed)
    _link(out, rel, _missing_outside(tmp_path, "context-changelog.json"))
    out_rules = _rules_at(validate_layer(str(out)).findings, rel)
    assert "artifact-parse" in out_rules, out_rules
    assert "changelog-required" not in out_rules, out_rules

    inside = _minimal_layer(tmp_path, "inside")
    _set_manifest(inside, indexed)
    _link(inside, rel, "never-created.json")
    inside_rules = _rules_at(validate_layer(str(inside)).findings, rel)
    assert "changelog-required" in inside_rules, inside_rules
    assert "artifact-parse" not in inside_rules, inside_rules


def test_containment_first_a_directory_index_entry_linked_outside_the_root_is_index_entry_missing_not_index_entry_empty(
    tmp_path: Path,
) -> None:
    layer = _minimal_layer(tmp_path, "layer")
    outside_dir = tmp_path / "outside-domain"
    outside_dir.mkdir()
    (outside_dir / "overview.md").write_text("# Overview\n", encoding="utf-8")
    _link(layer, "docs/domain", outside_dir)
    at_index = [
        f for f in validate_layer(str(layer)).findings if f.path == "docs/context/domain.md"
    ]
    missing = [f for f in at_index if f.rule == "index-entry-missing"]
    assert len(missing) == 1, [f.rule for f in at_index]
    assert missing[0].severity == "error"
    assert "escapes the layer root" in missing[0].message
    assert not any(f.rule == "index-entry-empty" for f in at_index)


def test_containment_first_load_manifest_on_a_nonexistent_root_is_manifest_missing(
    tmp_path: Path,
) -> None:
    root = tmp_path / "no-such-root"
    assert [f.rule for f in load_manifest(str(root)).findings] == ["manifest-missing"]


def test_containment_first_an_agents_default_profile_under_docs_agents_linked_to_an_existing_outside_file_is_path_escapes_root(
    tmp_path: Path,
) -> None:
    layer = _minimal_layer(tmp_path, "layer")
    outside_dir = tmp_path / "outside-agents"
    outside_dir.mkdir()
    outside_file = outside_dir / "core.md"
    outside_file.write_text(
        "---\nid: core\nname: Core\nrole: core\npurpose: Outside the root.\n---\n\n# Core\n",
        encoding="utf-8",
    )

    def bind(m: dict) -> None:
        m["agents"] = {"default": "docs/agents/core.md"}

    _set_manifest(layer, bind)
    _link(layer, "docs/agents/core.md", outside_file)
    rules = _rules_at(validate_layer(str(layer)).findings, "docs/agents/core.md")
    assert "path-escapes-root" in rules, rules
    assert "missing-declared-file" not in rules, rules


def test_containment_first_at_core_a_dangling_stored_index_outside_the_root_is_artifact_parse_inside_is_silent(
    tmp_path: Path,
) -> None:
    rel = "docs/context-index.json"

    out = _minimal_layer(tmp_path, "out")
    _link(out, rel, _missing_outside(tmp_path, "context-index.json"))
    assert _rules_at(validate_layer(str(out)).findings, rel) == ["artifact-parse"]

    inside = _minimal_layer(tmp_path, "inside")
    _link(inside, rel, "never-created.json")
    assert _rules_at(validate_layer(str(inside)).findings, rel) == []


def test_containment_first_a_category_index_linked_outside_the_root_is_path_escapes_root_not_category_index_missing(
    tmp_path: Path,
) -> None:
    rel = "docs/context/domain.md"

    out = _minimal_layer(tmp_path, "out")
    _link(out, rel, _missing_outside(tmp_path, "domain.md"))
    out_rules = _rules_at(validate_layer(str(out)).findings, rel)
    assert "path-escapes-root" in out_rules, out_rules
    assert "category-index-missing" not in out_rules, out_rules

    inside = _minimal_layer(tmp_path, "inside")
    _link(inside, rel, "never-created.md")
    inside_rules = _rules_at(validate_layer(str(inside)).findings, rel)
    assert "category-index-missing" in inside_rules, inside_rules
    assert "path-escapes-root" not in inside_rules, inside_rules


def test_containment_first_category_index_under_non_enumerable_dir_is_neither_escape_nor_missing(
    tmp_path: Path,
) -> None:
    # The category check judges with the lenient read-side form, the one its index
    # reader applies to the same path: a traversable directory that refuses listing
    # leaves a readable index readable, never an escape or a missing file.
    # Root bypasses the mode bits, so the directory would still list; skip there.
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return
    layer = _minimal_layer(tmp_path, "layer")
    context = layer / "docs" / "context"
    context.chmod(0o311)
    try:
        # A platform or filesystem that ignores the bits would make this vacuous.
        try:
            os.listdir(context)
            return
        except PermissionError:
            pass
        if not (context / "domain.md").is_file():
            return
        rules = [f.rule for f in validate_layer(str(layer)).findings]
        assert "path-escapes-root" not in rules, rules
        assert "category-index-missing" not in rules, rules
    finally:
        context.chmod(0o755)  # restore so the temp tree can be cleaned up


def test_containment_first_a_directory_entry_under_a_root_that_cannot_be_listed_has_no_finding(
    tmp_path: Path,
) -> None:
    # A declared directory is judged by the walk, which lists nothing above it, so under
    # a root the run can traverse but not list, the directory's own documents still
    # cover it: no finding, as in the other SDKs, and never the escape error that stops
    # generation and export. The manifest is loaded before the mode is set, as a command
    # that already holds it would, because loading it is itself refused under an
    # unlistable root.
    # Root bypasses the mode bits, so the directory would still list; skip there.
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return
    layer = _minimal_layer(tmp_path, "layer")
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    layer.chmod(0o311)
    try:
        # A platform or filesystem that ignores the bits would make this vacuous.
        try:
            os.listdir(layer)
            return
        except PermissionError:
            pass
        scanned = scan_categories(str(layer), manifest).findings
        assert scanned == [], [(f.rule, f.path, f.message) for f in scanned]
    finally:
        layer.chmod(0o755)  # restore so the temp tree can be cleaned up


def test_containment_first_validate_under_a_root_that_cannot_be_listed_is_ok(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The command over the same root: the root's own resolution is the one native read
    # above it, and nothing below it is listed to judge a path, so a root the run can
    # traverse but not list validates as it does when it can be listed.
    # Root bypasses the mode bits, so the directory would still list; skip there.
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return
    layer = _minimal_layer(tmp_path, "layer")
    # In a git repository, as a layer is, so the run reports nothing but the root's own
    # reading; no configuration from the machine is read.
    env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    subprocess.run(["git", "init", "-q", "-b", "main", str(layer)], env=env, check=True)
    layer.chmod(0o311)
    try:
        # A platform or filesystem that ignores the bits would make this vacuous.
        try:
            os.listdir(layer)
            return
        except PermissionError:
            pass
        capsys.readouterr()
        code = main(["validate", "--root", str(layer)])
        out = capsys.readouterr().out
    finally:
        layer.chmod(0o755)  # restore so the temp tree can be cleaned up
    assert (code, out.strip().splitlines()[-1]) == (0, "ok (0 errors, 0 warnings)"), out


def test_containment_first_an_entry_linked_to_a_case_variant_spelling_of_a_contained_file_is_accepted(
    tmp_path: Path,
) -> None:
    # A link whose target spells a contained file with its components below the root in
    # a different case is inside the root on a case-insensitive volume: the walk enters
    # the root by its own spelling and finds each component below it in its directory.
    layer = _minimal_layer(tmp_path, "layer").resolve()
    if not _case_insensitive_fs(layer):
        return  # a case-sensitive volume has no case-variant spelling of the file
    target = layer / "docs" / "domain" / "overview.md"
    variant = layer / "DOCS" / "DOMAIN" / target.name
    assert variant != target and variant.is_file()
    _link(layer, "docs/domain/alias.md", variant)
    index = layer / "docs" / "context" / "domain.md"
    index.write_text(
        index.read_text(encoding="utf-8").replace(
            "- path: docs/domain/\n", "- path: docs/domain/\n- path: docs/domain/alias.md\n"
        ),
        encoding="utf-8",
    )
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    scan = scan_categories(str(layer), manifest)
    missing = [
        f
        for f in scan.findings
        if f.rule == "index-entry-missing" and f.path == "docs/context/domain.md"
    ]
    assert missing == [], [(f.rule, f.message) for f in missing]
    governed = {(d.rel_path, d.category) for d in scan.docs}
    assert ("docs/domain/alias.md", "domain") in governed, sorted(governed)


def test_containment_first_an_entry_linked_to_a_case_variant_spelling_of_the_root_is_the_escape(
    tmp_path: Path,
) -> None:
    # A link target that spells the root's own components in another case is a spelling
    # of the root this check does not hold: it enters the root by no spelling it was
    # handed or resolved, so it is the escape, as in the other two SDKs, even where the
    # volume would open the same file.
    layer = _minimal_layer(tmp_path, "layer").resolve()
    if not _case_insensitive_fs(layer):
        return  # a case-sensitive volume has no case-variant spelling of the root
    target = layer / "docs" / "domain" / "overview.md"
    variant = Path(str(target.parent).swapcase()) / target.name
    assert variant != target and variant.is_file()
    _link(layer, "docs/domain/alias.md", variant)
    index = layer / "docs" / "context" / "domain.md"
    index.write_text(
        index.read_text(encoding="utf-8").replace(
            "- path: docs/domain/\n", "- path: docs/domain/\n- path: docs/domain/alias.md\n"
        ),
        encoding="utf-8",
    )
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    scan = scan_categories(str(layer), manifest)
    escaped = [
        (f.rule, f.severity, f.message)
        for f in scan.findings
        if f.path == "docs/context/domain.md" and "alias.md" in f.message
    ]
    assert escaped == [
        ("index-entry-missing", "error", 'entry "docs/domain/alias.md" escapes the layer root')
    ], escaped


def test_containment_first_conformances_changelog_item_fails_as_an_escape_on_a_dangling_changelog_outside_the_root(
    tmp_path: Path,
) -> None:
    layer = _minimal_layer(tmp_path, "layer")

    def indexed(m: dict) -> None:
        m["conformance"] = {"claimedLevel": "indexed"}

    _set_manifest(layer, indexed)
    _link(
        layer,
        "docs/context-changelog.json",
        _missing_outside(tmp_path, "context-changelog.json"),
    )
    item = next((i for i in conformance_report(str(layer)).items if i.id == "changelog"), None)
    assert item is not None, "changelog item present"
    assert item.status == "fail"
    assert "resolves outside the layer root" in (item.detail or "")
