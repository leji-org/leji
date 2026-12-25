"""Mirrors containment.test.ts: wherever an existence test and a containment test can
disagree about a path, the containment answer wins. A link that leaves the root is
reported as the escape, whatever stands at its target. Each case plants its link in a
temp copy of the minimal layer, so no copy helper ever meets a symlink."""

import contextlib
import hashlib
import importlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from helpers.copytree import copy_tree
from helpers.diskfails import disk_fails, each_read_fails

from leji import (
    check_index,
    conformance_report,
    export_cmd,
    generate_index,
    load_manifest,
    serve_viewer,
    status_report,
    validate_layer,
)
from leji.cli import main
from leji.findings import Finding
from leji.fsx import private_paths, private_place, stored_places, walk_md
from leji.indexgen import index_bytes_list_private, stored_index_lists_private
from leji.layer import scan_agent_profiles, scan_categories
from leji.manifest import linked_manifest_refusal
from leji.viewer_cmd import _assemble_sidebar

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


# Leji publishes nothing it read from a file in its own private folder. Each case plants
# records there whose every field and file name holds one mark (`qq`), reaches them by a
# link or a path the layer itself writes (marked `ww`), and reads all that leji writes and
# serves: the first mark is nowhere, and the second stays.

PRIVATE = ".leji/work/private"
PRIVATE_DATE = "1999-09-09"
PRIVATE_RECORD = f"""---
id: qq-id
title: QQTITLE
status: accepted
date: {PRIVATE_DATE}
summary: QQSUMMARY
tags: [QQTAG]
---

# QQHEADING

QQBODY
"""
LEFT_OUT = "leji's private folder; its documents are left out"
WINDOWS = os.name == "nt"
CLOSED_IGNORED = WINDOWS or os.geteuid() == 0


def _put(layer: Path, rel: str, text: str) -> None:
    at = layer / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_bytes(text.encode("utf-8"))


def _read(layer: Path, rel: str) -> str:
    return (layer / rel).read_bytes().decode("utf-8")


def _listing(layer: Path, category: str, entries: list[str]) -> None:
    """One category index file of the layer, listing ``entries``."""
    lines = "\n".join(f"- path: {e}" for e in entries)
    _put(
        layer,
        f"docs/context/{category}.md",
        f"# The {category} context\n\n```leji-index\n{lines}\n```\n",
    )


def _private_layer(tmp_path: Path, name: str = "layer") -> Path:
    """The minimal layer with two marked records in leji's private folder."""
    layer = _minimal_layer(tmp_path, name)
    _put(layer, f"{PRIVATE}/0002-qqname.md", PRIVATE_RECORD)
    _put(layer, f"{PRIVATE}/qqsub/0003-qqdeep.md", PRIVATE_RECORD)
    return layer


def _manifest(layer: Path) -> dict:
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    return manifest


def _leji(layer: Path | str, *args: str) -> int:
    return main([*args, "--root", str(layer)])


def _files_below(layer: Path, rel: str) -> list[str]:
    """Every file below ``rel`` but the viewer's own assets, as its name and its text."""
    out: list[str] = []
    for entry in sorted((layer / rel).iterdir()):
        below = f"{rel}/{entry.name}"
        if entry.is_dir() and entry.name != "assets":
            out.extend(_files_below(layer, below))
        elif entry.is_file():
            out.append(f"{below}\n{_read(layer, below)}")
    return out


def _published(layer: Path, capsys: pytest.CaptureFixture[str]) -> list[str]:
    """What ``leji index``, ``leji viewer``, ``leji export`` and a running viewer publish, and
    what the three commands print."""
    out: list[str] = []
    for args in (["index"], ["viewer"], ["export", "--out", "site"]):
        capsys.readouterr()
        assert _leji(layer, *args) == 0
        printed = capsys.readouterr()
        out.append(f"printed by {args[0]}\n{printed.out}{printed.err}")
    out.append(f"docs/context-index.json\n{_read(layer, 'docs/context-index.json')}")
    out.extend(_files_below(layer, ".leji/viewer"))
    out.extend(_files_below(layer, "site"))
    server = serve_viewer(str(layer), 0, "docs/")
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for page in (
            "_sidebar.md",
            "_decisions.md",
            "_routes.json",
            "context-index.json",
            "_manifest.md",
        ):
            url = f"http://127.0.0.1:{server.server_address[1]}/content/{page}"
            with urllib.request.urlopen(url) as res:
                out.append(f"served {page}\n{res.read().decode('utf-8')}")
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
    return out


def _marked(texts: list[str]) -> list[str]:
    return [t.split("\n")[0] for t in texts if "qq" in t.lower() or PRIVATE_DATE in t]


def _category_findings(layer: Path) -> list[str]:
    return [
        f"{f.severity} {f.rule} {f.path}: {f.message}"
        for f in generate_index(str(layer), _manifest(layer)).findings
        if f.rule.startswith("index-entry-")
    ]


def _plant_folder(layer: Path) -> None:
    _link(layer, "docs/decisions", "../.leji/work/private")


def _plant_file(layer: Path) -> None:
    _link(layer, "docs/decisions/0002-ww.md", "../../.leji/work/private/0002-qqname.md")
    _listing(layer, "decisions", ["docs/decisions/", "docs/decisions/0002-ww.md"])


def _plant_other_category(layer: Path) -> None:
    _link(layer, "docs/ww-notes", "../.leji/work/private")
    _listing(layer, "domain", ["docs/domain/", "docs/ww-notes/"])


def _plant_folder_itself(layer: Path) -> None:
    _listing(layer, "domain", ["docs/domain/", ".leji/work/private/"])


def _plant_records_path(layer: Path) -> None:
    _set_manifest(layer, lambda m: m.update(machine={"decisionRecordsPath": ".leji/work/private/"}))


def _plant_records_link(layer: Path) -> None:
    _link(layer, "docs/ww-records", "../.leji/work/private")
    _set_manifest(layer, lambda m: m.update(machine={"decisionRecordsPath": "docs/ww-records"}))


def _plant_pin(layer: Path) -> None:
    _link(layer, "docs/ww-pinned.md", "../.leji/work/private/0002-qqname.md")
    _set_manifest(layer, lambda m: m.update(viewer={"pins": ["docs/ww-pinned.md"]}))


def _plant_index_file(layer: Path) -> None:
    _put(layer, f"{PRIVATE}/domain.md", "# QQINDEX\n\n```leji-index\n- path: docs/domain/\n```\n")
    _link(layer, "docs/context/ww-domain.md", "../../.leji/work/private/domain.md")
    _set_manifest(
        layer, lambda m: m["categories"].update(domain={"indexes": ["docs/context/ww-domain.md"]})
    )


_AT_DECISIONS = "warning index-entry-missing docs/context/decisions.md:"
_AT_DOMAIN = "warning index-entry-missing docs/context/domain.md:"
_AT_MANIFEST = "warning index-entry-missing leji.json: decisionRecordsPath"


@pytest.mark.parametrize(
    ("plant", "warned", "stays"),
    [
        (_plant_folder, [f'{_AT_DECISIONS} entry "docs/decisions/" leads into {LEFT_OUT}'], None),
        (
            _plant_file,
            [f'{_AT_DECISIONS} entry "docs/decisions/0002-ww.md" leads into {LEFT_OUT}'],
            None,
        ),
        (
            _plant_other_category,
            [f'{_AT_DOMAIN} entry "docs/ww-notes/" leads into {LEFT_OUT}'],
            None,
        ),
        (
            _plant_folder_itself,
            [f'{_AT_DOMAIN} entry ".leji/work/private/" leads into {LEFT_OUT}'],
            None,
        ),
        (
            _plant_records_path,
            [f'{_AT_MANIFEST} ".leji/work/private/" leads into {LEFT_OUT}'],
            None,
        ),
        (_plant_records_link, [f'{_AT_MANIFEST} "docs/ww-records" leads into {LEFT_OUT}'], None),
        (_plant_pin, [], "[Ww Pinned]("),
        (_plant_index_file, [], "ww domain"),
    ],
    ids=[
        "the_decisions_folder_linked_there",
        "an_entry_that_names_one_linked_file",
        "an_entry_of_another_category_that_names_a_linked_folder",
        "an_entry_that_names_the_private_folder_itself",
        "a_decision_records_path_that_names_a_private_folder",
        "a_decision_records_path_that_is_a_link_there",
        "a_pinned_page",
        "a_category_index_file",
    ],
)
def test_private_folder_nothing_is_published(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    plant: Callable[[Path], None],
    warned: list[str],
    stays: str | None,
) -> None:
    layer = _private_layer(tmp_path)
    plant(layer)
    texts = _published(layer, capsys)
    assert _marked(texts) == []
    assert _category_findings(layer) == warned
    if stays is not None:
        for name in (".leji/viewer/_sidebar.md", "site/content/_sidebar.md", "served _sidebar.md"):
            text = next(t for t in texts if t.startswith(f"{name}\n"))
            assert stays in text, f"{name} labels the page by its file name"


def test_private_folder_the_warnings_keep_their_order_beside_the_other_findings(
    tmp_path: Path,
) -> None:
    layer = _private_layer(tmp_path)
    _link(layer, "docs/decisions", "../.leji/work/private")
    _link(layer, "docs/ww-one.md", "../.leji/work/private/0002-qqname.md")
    _link(layer, "docs/ww-gone.md", "../.leji/work/private/never.md")
    _listing(layer, "domain", ["docs/ww-one.md", "docs/domain/"])
    _listing(layer, "decisions", ["docs/nothing.md", "docs/decisions/", "docs/ww-gone.md"])
    _set_manifest(layer, lambda m: m.update(machine={"decisionRecordsPath": "docs/decisions/"}))
    error = "error index-entry-missing docs/context/decisions.md:"
    assert _category_findings(layer) == [
        f'{_AT_DOMAIN} entry "docs/ww-one.md" leads into {LEFT_OUT}',
        f'{error} entry "docs/nothing.md" does not exist',
        f'{_AT_DECISIONS} entry "docs/decisions/" leads into {LEFT_OUT}',
        f'{error} entry "docs/ww-gone.md" does not exist',
        f'{_AT_MANIFEST} "docs/decisions/" leads into {LEFT_OUT}',
    ]


def test_private_folder_a_context_root_linked_there_gives_no_file_name(tmp_path: Path) -> None:
    layer = _private_layer(tmp_path)
    shutil.copytree(layer / "docs", layer / PRIVATE, dirs_exist_ok=True)
    _link(layer, "docs", PRIVATE)
    manifest = _manifest(layer)
    assert "qq" not in _assemble_sidebar(str(layer), manifest, [], []).text.lower()
    assert status_report(str(layer), manifest).unindexed == []


def test_private_folder_export_stops_at_a_stored_index_that_lists_its_documents(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    layer = _private_layer(tmp_path)
    assert _leji(layer, "index") == 0
    assert _leji(layer, "export", "--out", "site") == 0
    _link(layer, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
    index = json.loads(_read(layer, "docs/context-index.json"))
    index["entries"].append(
        {**index["entries"][0], "id": "qq-id", "path": "docs/ww.md", "title": "QQTITLE"}
    )
    _put(layer, "docs/context-index.json", json.dumps(index))
    before = _files_below(layer, "site")
    capsys.readouterr()

    assert _leji(layer, "export", "--out", "site") == 2
    assert (
        "docs/context-index.json lists documents in leji's private folder; "
        "run leji index, then export again" in capsys.readouterr().err
    )
    assert _files_below(layer, "site") == before, "nothing is cleared"

    assert _leji(layer, "index") == 0
    assert _leji(layer, "export", "--out", "site") == 0
    assert _marked(_files_below(layer, "site")) == []

    # Another spelling of the same index is the same index.
    _put(layer, "docs/context-index.json", json.dumps(index))
    spelled = [f"docs/{at}" for at in ("./context-index.json", "/context-index.json")]
    spelled.append("docs/context-index.json/")
    if (layer / "docs/CONTEXT-INDEX.json").exists():
        spelled.append("docs/CONTEXT-INDEX.json")
    for index_path in spelled:
        _set_manifest(layer, lambda m, at=index_path: m.update(machine={"indexPath": at}))
        assert _leji(layer, "export", "--out", "site") == 2, index_path

    # An index that the export does not carry is not asked.
    _set_manifest(layer, lambda m: m.update(machine={"indexPath": "context-index.json"}))
    (layer / "docs/context-index.json").unlink()
    _put(layer, "context-index.json", json.dumps(index))
    assert _leji(layer, "export", "--out", "site") == 0
    assert _marked(_files_below(layer, "site")) == []


_STORED_AT = "docs/ww-notes/qq-page.md"
_MOVED_TO = "docs/domain/page-moved.md"
_HANDED = ("qq-stored", "QQ stored summary.")
_NOTHING_HANDED = ("page-moved", None)


def _moved_page(
    tmp_path: Path,
    name: str,
    plant: Callable[[Path], object],
    stored_at: str = _STORED_AT,
    moved: bool = True,
) -> tuple[str, str | None]:
    """The id and summary ``leji index`` gives a page at a new path, when the stored index
    holds an entry at ``stored_at`` for the same content. ``docs/ww-notes`` leads into the
    private folder, and ``plant`` makes what stands there now. Unless the entry is handed
    on, nothing the three commands print may hold its mark, and the export stops until the
    index is written again and never carries the mark. Each run is a process of its own with
    a time, since one that opened a FIFO would never end."""
    same = "# Same\n\nThe same content.\n"
    layer = _minimal_layer(tmp_path, name)
    (layer / PRIVATE).mkdir(parents=True)
    _link(layer, "docs/ww-notes", "../.leji/work/private")
    _put(layer, _MOVED_TO, same)
    assert _leji(layer, "index") == 0
    index = json.loads(_read(layer, "docs/context-index.json"))
    entry = next(e for e in index["entries"] if e["path"] == _MOVED_TO)
    assert entry["contentHash"] == "sha256:" + hashlib.sha256(same.encode()).hexdigest()[:16]
    index["entries"].remove(entry)
    stored = {"id": _HANDED[0], "path": stored_at, "title": "QQTITLE", "summary": _HANDED[1]}
    other = {} if moved else {"contentHash": "sha256:0000000000000000"}
    index["entries"].append({**entry, **stored, **other})
    _put(layer, "docs/context-index.json", json.dumps(index))
    plant(layer)

    def run(*args: str) -> tuple[int, str]:
        done = subprocess.run(
            [sys.executable, "-m", "leji.cli", *args, "--root", str(layer)],
            check=False,
            env={**os.environ, "LEJI_NO_LOCAL": "1"},
            capture_output=True,
            text=True,
            timeout=30,
        )
        return done.returncode, f"{args[0]} printed\n{done.stdout}{done.stderr}"

    # The index is written last, so each of the others meets the stored entry too.
    viewer = run("viewer")
    export = run("export", "--out", "site")
    as_json = run("index", "--json")
    plain = run("index")
    assert viewer[0] == 0, viewer[1]
    assert as_json[0] == 0, as_json[1]
    entries = json.loads(_read(layer, "docs/context-index.json"))["entries"]
    page = next(e for e in entries if e["path"] == _MOVED_TO)
    if page["id"] != _HANDED[0]:
        site = layer / "site"
        assert _marked(_files_below(layer, "site") if site.exists() else []) == []
        assert export[0] == 2, export[1]
        again = run("export", "--out", "site")
        assert again[0] == 0, again[1]
        assert _files_below(layer, "site") != []
        assert _marked(_files_below(layer, "site")) == []
        printed = [text for _, text in (viewer, export, as_json, plain, again)]
        assert _marked(printed) == []
    else:
        assert export[0] == 0, export[1]
        assert _read(layer, "site/content/domain/page-moved.md") == _read(layer, _MOVED_TO)
    return page["id"], page.get("summary")


def test_private_folder_a_stored_entry_whose_path_leads_there_hands_nothing_to_any_page(
    tmp_path: Path,
) -> None:
    def standing(text: str) -> Callable[[Path], object]:
        return lambda layer: _put(layer, f"{PRIVATE}/qq-page.md", text)

    def nothing(layer: Path) -> None:
        pass

    same = standing("# Same\n\nThe same content.\n")
    assert _moved_page(tmp_path, "same", same) == _NOTHING_HANDED
    assert _moved_page(tmp_path, "another", standing("# Another\n")) == _NOTHING_HANDED
    assert _moved_page(tmp_path, "nothing", nothing) == _NOTHING_HANDED
    # No page holds its content.
    assert _moved_page(tmp_path, "vanished", nothing, moved=False) == _NOTHING_HANDED


@pytest.mark.skipif(WINDOWS, reason="a FIFO is a POSIX entry")
def test_private_folder_what_stands_at_the_path_of_a_stored_entry_there_is_never_opened(
    tmp_path: Path,
) -> None:
    def outside(layer: Path) -> str:
        at = tmp_path / f"{layer.name}-outside.md"
        os.mkfifo(at)
        return str(at)

    def leaves(layer: Path) -> None:
        _link(layer, f"{PRIVATE}/qq-page.md", outside(layer))

    def reached(layer: Path) -> None:
        leaves(layer)
        _link(layer, "docs/ww-one.md", "../.leji/work/private/qq-page.md")

    none = _NOTHING_HANDED
    fifo = _moved_page(tmp_path, "fifo", lambda layer: os.mkfifo(layer / PRIVATE / "qq-page.md"))
    assert fifo == none
    assert _moved_page(tmp_path, "leaves", leaves) == none
    assert _moved_page(tmp_path, "direct", leaves, f"{PRIVATE}/qq-page.md") == none
    assert _moved_page(tmp_path, "reached", reached, "docs/ww-one.md") == none
    # A stored path that leaves the repository by no private place hands on as before.
    left = _moved_page(
        tmp_path,
        "left",
        lambda layer: _link(layer, "docs/ww-out.md", outside(layer)),
        "docs/ww-out.md",
    )
    assert left == _HANDED


def test_private_folder_a_stored_entry_counts_as_private_wherever_the_walk_goes_on_from_there(
    tmp_path: Path,
) -> None:
    onwards: dict[str, Callable[[Path], object]] = {
        "leaves": lambda layer: _link(layer, "docs/ww-next.md", str(tmp_path / "x.md")),
        "loop": lambda layer: _link(layer, "docs/ww-next.md", "ww-next.md"),
        "nothing": lambda layer: None,
        "document": lambda layer: _put(layer, "docs/ww-next.md", "# Next\n"),
    }
    for name, plant in onwards.items():

        def planted(layer: Path, plant: Callable[[Path], object] = plant) -> None:
            # The private document has become a link to an ordinary path of the repository.
            _link(layer, f"{PRIVATE}/qq-page.md", "../../../docs/ww-next.md")
            plant(layer)
            _link(layer, "docs/ww-one.md", "../.leji/work/private/qq-page.md")

        assert _moved_page(tmp_path, f"{name}-folder", planted) == _NOTHING_HANDED, name
        page = _moved_page(tmp_path, f"{name}-one", planted, "docs/ww-one.md")
        assert page == _NOTHING_HANDED, name

    # The generated viewer is not private, and a path through it hands on as before.
    def viewer(layer: Path) -> None:
        _link(layer, "docs/ww-viewer.md", "../.leji/viewer/gone.md")

    assert _moved_page(tmp_path, "viewer", viewer, "docs/ww-viewer.md") == _HANDED


@pytest.mark.skipif(CLOSED_IGNORED, reason="a folder closed by its POSIX mode")
def test_private_folder_a_stored_entry_there_hands_nothing_on_when_its_path_cannot_be_read(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "layer" / PRIVATE
    shared = tmp_path / "beyond" / "shared"
    hiding = tmp_path / "before" / "shared"

    def before(layer: Path) -> None:
        _put(layer, "shared/page.md", "# Shared\n")
        _link(layer, "shared/ww.md", "../.leji/work/private/qq-page.md")
        hiding.chmod(0o000)

    def beyond(layer: Path) -> None:
        _link(layer, f"{PRIVATE}/qq-page.md", "../../../shared/page.md")
        _put(layer, "shared/page.md", "# Shared\n")
        shared.chmod(0o000)

    try:
        page = _moved_page(tmp_path, "layer", lambda layer: folder.chmod(0o000))
        assert page == _NOTHING_HANDED
        assert _moved_page(tmp_path, "beyond", beyond) == _NOTHING_HANDED
        page = _moved_page(tmp_path, "before", before, "shared/ww.md")
        assert page == _NOTHING_HANDED, "a folder that hides where it leads"
    finally:
        for at in (folder, shared, hiding):
            if at.exists():
                at.chmod(0o755)


# Shapes of a stored index that hold no entry with a path.
DAMAGED = [
    '""',
    '"qq"',
    "{}",
    "null",
    "7",
    "[]",
    "[null]",
    '["docs/ww.md"]',
    '[["docs/ww.md"]]',
    '[{"path":7}]',
]


def test_private_folder_a_damaged_stored_index_lists_nothing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    layer = _private_layer(tmp_path)
    manifest = _manifest(layer)
    _link(layer, "docs/ww.md", "../.leji/work/private/0002-qqname.md")

    def lists(entries: str) -> bool:
        _put(layer, "docs/context-index.json", f'{{"entries":{entries}}}')
        return stored_index_lists_private(str(layer), manifest) is not None

    assert [entries for entries in DAMAGED if lists(entries)] == []
    assert lists('[null,"x",{"path":"docs/ww.md"}]'), "a good entry beside a bad one counts"
    # A private place whose document has since become a link to another path.
    for name, target in (
        ("out", str(tmp_path / "out.md")),
        ("loop", "../../../docs/ww-loop.md"),
        ("own", "../../../docs/domain/overview.md"),
    ):
        _link(layer, f"{PRIVATE}/{name}.md", target)
        _link(layer, f"docs/ww-{name}.md", f"../.leji/work/private/{name}.md")
    assert lists('[{"path":"docs/ww-out.md"}]')
    assert lists('[{"path":"docs/ww-loop.md"}]')
    assert lists('[{"path":"docs/ww-own.md"}]'), "the layer does not index that path"
    domain_listing = _read(layer, "docs/context/domain.md")
    _listing(layer, "domain", ["docs/domain/", "docs/ww-own.md"])
    assert not lists('[{"path":"docs/ww-own.md"}]'), "the layer indexes that path"
    assert lists('[{"path":"docs/ww-own.md"},{"path":"docs/ww-out.md"}]'), "and not the other"
    assert _leji(layer, "index") == 0
    assert "docs/ww-own.md" in _read(layer, "docs/context-index.json")
    assert _leji(layer, "export", "--out", "site") == 0, "the written index does not stop it"
    _put(layer, "docs/context/domain.md", domain_listing)
    # A spelling no file can have, below the private folder.
    _link(layer, "docs/ww-notes", "../.leji/work/private")
    assert lists('[{"path":"docs/ww-notes/\\u0000.md"}]')
    assert lists('[{"path":"docs/ww-notes/\\ud800.md"}]')

    # What stands beside a good entry: a number of any size is JSON, a constant is not, and
    # depth hides nothing.
    def beside(value: str) -> bool:
        return lists(f'[{value},{{"path":"docs/ww.md"}}]')

    readable = ["1e999", "-1e999", "9" * 5000, "[" * 20_000 + "]" * 20_000]
    assert [beside(value) for value in readable] == [True] * 4
    assert [v for v in ("NaN", "Infinity", "-Infinity", "01") if beside(v)] == []
    assert not lists('[{"path":"docs/ww.md","path":"docs/x.md"}]'), "the last of two counts"

    # A byte that is no UTF-8 hides nothing.
    not_utf8 = b'{"entries":[{"title":"\xff","path":"docs/ww.md"}]}'
    (layer / "docs/context-index.json").write_bytes(not_utf8)
    assert stored_index_lists_private(str(layer), manifest) == "private"
    assert index_bytes_list_private(str(layer), not_utf8, lambda: manifest) == "private"

    _put(layer, "docs/context-index.json", '{"entries":""}')
    assert _leji(layer, "export", "--out", "site") == 0, capsys.readouterr().err


def test_private_folder_the_server_gives_no_stored_index_that_lists_its_documents(
    tmp_path: Path,
) -> None:
    layer = _private_layer(tmp_path)
    _link(layer, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
    assert _leji(layer, "index") == 0
    clean = _read(layer, "docs/context-index.json")
    index = json.loads(clean)
    index["entries"].append(
        {**index["entries"][0], "id": "qq-id", "path": "docs/ww.md", "title": "QQTITLE"}
    )
    listed = json.dumps(index)
    manifest_text = _read(layer, "leji.json")
    servers = []

    def start() -> None:
        server = serve_viewer(str(layer), 0, "docs/")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        servers.append((server, thread))

    def get(page: str = "context-index.json") -> tuple[int, str]:
        """What the server started last answers."""
        url = f"http://127.0.0.1:{servers[-1][0].server_address[1]}/content/{page}"
        try:
            with urllib.request.urlopen(url) as res:
                return res.status, res.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode("utf-8")

    start()
    try:
        missing = get("never.json")
        assert missing[0] == 404
        _put(layer, "docs/context-index.json", listed)
        status, live = get()
        assert status == 200
        assert _marked([live]) == []

        # No live index: a listed document is gone, then the manifest cannot be read.
        _listing(layer, "domain", ["docs/domain/", "docs/nothing.md"])
        assert get() == missing
        for entries in [*DAMAGED, '[{"path":"docs/domain/overview.md"}]']:
            _put(layer, "docs/context-index.json", f'{{"entries":{entries}}}')
            assert get() == (200, f'{{"entries":{entries}}}'), "any other one is sent as it stands"
        _put(layer, "docs/context-index.json", clean)
        assert get() == (200, clean)

        _put(layer, "docs/context-index.json", listed)
        _put(layer, "leji.json", "{")
        assert get() == missing, "the route is the one last known"
        _put(layer, "docs/context-index.json", clean)
        assert get() == (200, clean)
        _put(layer, "leji.json", manifest_text)

        # The file decides it, whatever spelling the request and the manifest use.
        def declare(index_path: str) -> None:
            _set_manifest(layer, lambda m: m.update(machine={"indexPath": index_path}))

        _put(layer, "docs/context-index.json", listed)
        _put(layer, "docs/ww-copy.json", listed)
        _link(layer, "docs/ww-link.json", "context-index.json")
        start_page = layer / "docs/overview.md"
        overview = _read(layer, "docs/overview.md") if start_page.exists() else None
        start_page.unlink(missing_ok=True)
        _link(layer, "docs/overview.md", "context-index.json")
        asked = ["context-index.json", "/context-index.json", "ww-link.json", "overview.md"]
        declared = [f"docs/{at}context-index.json" for at in ("", "./", "/")]
        declared.append("docs/context-index.json/")
        if (layer / "docs/CONTEXT-INDEX.json").exists():
            asked.append("CONTEXT-INDEX.json")
            declared.append("docs/CONTEXT-INDEX.json")
        for index_path in declared:
            declare(index_path)
            for page in asked:
                assert get(page) == missing, f"{page} for {index_path}"
        assert get("ww-copy.json") == (200, listed), "a copy is a file of its own"
        declare("docs/context-index.json")
        os.link(layer / "docs/context-index.json", layer / "docs/ww-hard.json")
        assert get("ww-hard.json") == missing, "a second name of the file"
        (layer / "docs/ww-hard.json").unlink()
        # Another file is withheld only when the declared index cannot be looked up.
        _link(layer, "docs/ww-loop.json", "ww-loop.json")
        for rel in ("ww-loop.json", "ww-none.json", "ww-none/x.json", "ww-copy.json/x.json"):
            declare(f"docs/{rel}")
            assert get("ww-copy.json") == (200, listed), f"{rel} is not that file"
        if not CLOSED_IGNORED:
            _put(layer, "docs/ww-shut/index.json", listed)
            declare("docs/ww-shut/index.json")
            (layer / "docs/ww-shut").chmod(0o000)
            try:
                assert get("ww-copy.json") == missing, "an index that cannot be looked up"
            finally:
                (layer / "docs/ww-shut").chmod(0o755)
        (layer / "docs/ww-loop.json").unlink()
        start_page.unlink()
        if overview is not None:
            _put(layer, "docs/overview.md", overview)
        # The live index is given at the cleaned route.
        domain_listing = _read(layer, "docs/context/domain.md")
        _listing(layer, "domain", ["docs/domain/"])
        for index_path in ("docs/./context-index.json", "docs/context-index.json/"):
            declare(index_path)
            status, live = get()
            assert status == 200, index_path
            assert _marked([live]) == []
        _put(layer, "docs/context/domain.md", domain_listing)

        # An index the manifest names elsewhere has its own route, and a link to it is followed.
        _put(layer, "docs/other/kept.json", listed)
        _link(layer, "docs/ww-index.json", "other/kept.json")
        _set_manifest(layer, lambda m: m.update(machine={"indexPath": "docs/ww-index.json"}))
        assert get("ww-index.json") == missing
        start()
        _put(layer, "leji.json", "{")
        assert get("ww-index.json") == missing, "the route is known from the start"
    finally:
        for server, thread in servers:
            server.shutdown()
            server.server_close()
            thread.join()


@pytest.mark.skipif(CLOSED_IGNORED, reason="a file closed by its POSIX mode")
def test_private_folder_the_server_withholds_a_listed_index_when_the_layer_cannot_be_read(
    tmp_path: Path,
) -> None:
    layer = _private_layer(tmp_path)
    # A path the layer indexes, which passes through the private folder to an ordinary document.
    _put(layer, "shared/page.md", "# Shared\n")
    _link(layer, f"{PRIVATE}/own.md", "../../../shared/page.md")
    _link(layer, "docs/ww-own.md", "../.leji/work/private/own.md")
    _listing(layer, "domain", ["docs/domain/", "docs/ww-own.md"])
    assert _leji(layer, "index") == 0
    index = json.loads(_read(layer, "docs/context-index.json"))
    own = next(e for e in index["entries"] if e["path"] == "docs/ww-own.md")
    own["summary"] = _HANDED[1]
    _put(layer, "docs/context-index.json", json.dumps(index))
    (layer / "docs/overview.md").unlink(missing_ok=True)
    _link(layer, "docs/overview.md", "context-index.json")
    _link(layer, "docs/ww-link.json", "context-index.json")
    _put(layer, "docs/ww-plain.txt", "plain")
    inputs = ["leji.json", "docs/context/domain.md", "docs/context-index.json"]
    inputs += ["docs/domain/overview.md", "shared/page.md", "shared", PRIVATE]
    with _served(layer) as get:
        for rel in inputs:
            # The server keeps a live index, and closing the file is all that happens to it.
            status, text = get("context-index.json")
            assert status == 200, f"before {rel} closes"
            assert _HANDED[1] in text, "what is stored for a path the layer indexes is carried"
            mode = (layer / rel).stat().st_mode
            (layer / rel).chmod(0o000)
            try:
                for page in ("context-index.json", "ww-link.json", "overview.md"):
                    assert get(page) == (404, "not found"), f"{rel} closed, {page}"
                assert get("ww-plain.txt") == (200, "plain"), f"{rel} closed"
            finally:
                (layer / rel).chmod(mode)


@contextlib.contextmanager
def _served(layer: Path) -> Iterator[Callable[[str], tuple[int, str]]]:
    """A running viewer, as the question what it answers for a page under the content root."""
    server = serve_viewer(str(layer), 0, "docs/")
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def get(page: str) -> tuple[int, str]:
        url = f"http://127.0.0.1:{server.server_address[1]}/content/{page}"
        try:
            with urllib.request.urlopen(url) as res:
                return res.status, res.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode("utf-8")

    try:
        yield get
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_private_folder_the_server_makes_its_index_again_when_anything_it_is_made_from_changes(
    tmp_path: Path,
) -> None:
    layer = _private_layer(tmp_path)
    _put(layer, "shared/page.md", "# Shared\n")
    more = "# More\n\n```leji-index%s\n- path: shared/page.md\n```\n"
    _put(layer, "shared/more.md", more % "")
    _set_manifest(layer, lambda m: m["categories"]["domain"]["indexes"].append("shared/more.md"))
    assert _leji(layer, "index") == 0
    index = json.loads(_read(layer, "docs/context-index.json"))
    next(e for e in index["entries"] if e["path"] == "shared/page.md")["summary"] = _HANDED[1]
    _put(layer, "docs/context-index.json", json.dumps(index))
    with _served(layer) as get:

        def page(rel: str) -> dict:
            entries = json.loads(get("context-index.json")[1])["entries"]
            return next((e for e in entries if e["path"] == rel), {})

        assert page("shared/page.md")["summary"] == _HANDED[1]
        (layer / "docs/context-index.json").unlink()
        assert "summary" not in page("shared/page.md"), "the stored index is gone"
        _put(layer, "shared/page.md", "# Shared again\n")
        assert page("shared/page.md")["title"] == "Shared again", "outside the content root"
        _put(layer, "shared/more.md", more % " record")
        assert page("shared/page.md")["kind"] == "record", "an index file outside it"


def test_private_folder_a_stored_entry_whose_place_cannot_be_looked_up_counts_as_private(
    tmp_path: Path,
) -> None:
    layer = _private_layer(tmp_path)
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    _put(layer, "docs/sub/page.md", "# Page\n")
    _link(layer, "docs/sub/ww.md", "../../.leji/work/private/0002-qqname.md")
    _link(layer, "docs/sub/out.md", str(tmp_path / "outside" / "out.md"))
    _link(layer, "docs/sub/loop.md", "loop.md")
    assert _leji(layer, "index") == 0
    index = json.loads(_read(layer, "docs/context-index.json"))

    def lists(at: str) -> bool:
        entry = {**index["entries"][0], "id": "qq-id", "path": at, "title": "QQTITLE"}
        stored = {**index, "entries": [*index["entries"], entry]}
        _put(layer, "docs/context-index.json", json.dumps(stored))
        return stored_index_lists_private(str(layer), manifest) is not None

    sub = [f"docs/sub/{name}.md" for name in ("page", "none", "out", "loop")]
    answered = [*sub, "docs/none/x.md", "docs/sub/page.md/x.md"]
    assert [at for at in answered if lists(at)] == [], "an answered lookup changes nothing"
    assert lists("docs/\0.md"), "a lookup the runtime refuses"
    if CLOSED_IGNORED:
        return
    assert lists(f"docs/{'x' * 300}.md"), "a lookup the system refuses"
    with _served(layer) as get:
        (layer / "docs/sub").chmod(0o000)
        try:
            assert [at for at in [*sub, "docs/none/x.md"] if lists(at)] == sub
            assert lists("docs/sub/ww.md")
            # No live index: a listed document is gone.
            _listing(layer, "domain", ["docs/domain/", "docs/nothing.md"])
            assert get("context-index.json") == (404, "not found")
            assert _leji(layer, "export", "--out", "site") != 0
            assert not (layer / "site").exists()
        finally:
            (layer / "docs/sub").chmod(0o755)


@pytest.mark.skipif(CLOSED_IGNORED, reason="a folder closed by its POSIX mode")
def test_private_folder_an_export_stops_when_its_stored_index_cannot_be_looked_up(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    layer = _private_layer(tmp_path)
    _link(layer, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
    assert _leji(layer, "index") == 0
    index = json.loads(_read(layer, "docs/context-index.json"))
    index["entries"].append(
        {**index["entries"][0], "id": "qq-id", "path": "docs/ww.md", "title": "QQTITLE"}
    )
    _put(layer, "docs/context-index.json", json.dumps(index))
    (layer / "ww-at").mkdir()
    _link(layer, "ww-at/index.json", "../docs/context-index.json")
    _set_manifest(layer, lambda m: m.update(machine={"indexPath": "ww-at/index.json"}))

    def stopped(why: str) -> None:
        capsys.readouterr()
        assert _leji(layer, "export", "--out", "site") == 2
        assert f"ww-at/index.json {why}, then export again" in capsys.readouterr().err
        assert not (layer / "site").exists()

    stopped("lists documents in leji's private folder; run leji index")
    (layer / "ww-at").chmod(0o000)
    try:
        stopped("cannot be looked up; check the permissions on its path")
    finally:
        (layer / "ww-at").chmod(0o755)
    # The same behind a link out of the repository.
    shut = layer.parent / "shut"
    shut.mkdir()
    (layer / "ww-at/index.json").unlink()
    _link(layer, "ww-at/index.json", shut / "index.json")
    shut.chmod(0o000)
    try:
        stopped("cannot be looked up; check the permissions on its path")
    finally:
        shut.chmod(0o755)
    assert _leji(layer, "export", "--out", "site") == 0, "nothing stands there"


def _store_entry(layer: Path, at: str, rel: str = "docs/context-index.json") -> None:
    """Add an entry for ``at``, with a private title, to the index stored at ``rel``."""
    index = json.loads(_read(layer, rel))
    entry = {**index["entries"][0], "id": "qq-id", "path": at, "title": "QQTITLE"}
    _put(layer, rel, json.dumps({**index, "entries": [*index["entries"], entry]}))


def test_private_folder_a_stored_entry_behind_a_link_out_counts_by_where_the_disk_takes_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    layer = Path(os.path.realpath(_private_layer(tmp_path)))
    beside = layer.parent / "beside"
    _put(beside, "page.md", "# Outside\n")
    via = beside / "via"
    os.symlink(layer, via, target_is_directory=True)
    os.symlink(layer / ".leji/work", beside / "hop", target_is_directory=True)
    os.symlink("ring", beside / "ring")
    _link(layer, f"{PRIVATE}/own.md", "../../../docs/domain/overview.md")
    past_the_top = "../" * 64 + str(layer.relative_to(layer.anchor) / PRIVATE)
    cases: list[tuple[str, str | Path, str, str | None]] = [
        ("the root under another name", via / PRIVATE, "0002-qqname.md", "private"),
        ("its own parent", f"../../{layer.name}/{PRIVATE}", "0002-qqname.md", "private"),
        ("past the top", past_the_top, "0002-qqname.md", "private"),
        ("a link that comes back", beside / "hop", "private/0002-qqname.md", "private"),
        ("on to an ordinary page", via / PRIVATE, "own.md", "private"),
        ("a private document that is gone", via / PRIVATE, "never.md", "private"),
        ("an ordinary folder", via / "docs/domain", "overview.md", None),
        ("the generated viewer", via / ".leji/viewer", "gone.md", None),
        ("a place outside", beside, "page.md", None),
        ("nothing", beside / "never", "x.md", None),
        ("a loop", beside / "ring", "x.md", None),
        ("below a file", beside / "page.md", "x.md", None),
    ]
    shut = beside / "shut"
    shut.mkdir()
    if not CLOSED_IGNORED:
        cases.append(("a closed folder", shut / "in", "x.md", "unknown"))
        shut.chmod(0o000)
    try:
        for i, (_, target, _, _) in enumerate(cases):
            _link(layer, f"docs/ww-{i}", target)
        stored = [f"docs/ww-{i}/{below}" for i, (_, _, below, _) in enumerate(cases)]
        for root in (layer, via):
            placed = stored_places(str(root))
            answers = [(case[0], placed(at)) for case, at in zip(cases, stored, strict=True)]
            assert answers == [(name, want) for name, _, _, want in cases], root
        assert not any(map(private_paths(str(layer)), stored)), "the layer's own question"

        domain_listing = _read(layer, "docs/context/domain.md")
        says = {
            "private": "lists documents in leji's private folder; run leji index",
            "unknown": "lists documents that cannot be looked up; check the permissions on "
            "their paths, run leji index",
        }
        for i in [i for i in (0, 8, 12) if i < len(cases)]:
            name, _, _, want = cases[i]
            assert _leji(layer, "index") == 0
            _store_entry(layer, stored[i])
            for root in (layer, via):
                capsys.readouterr()
                assert _leji(root, "export", "--out", "site") == (0 if want is None else 2), name
                err = capsys.readouterr().err
                if want is not None:
                    line = f"docs/context-index.json {says[want]}, then export again"
                    assert line in err, name
                assert (layer / "site").exists() == (want is None), name
                shutil.rmtree(layer / "site", ignore_errors=True)
                with _served(root) as get:
                    # No live index: a listed document is gone.
                    _listing(layer, "domain", ["docs/nothing.md"])
                    assert get("context-index.json")[0] == (200 if want is None else 404), name
                _put(layer, "docs/context/domain.md", domain_listing)
            assert _leji(layer, "index") == 0, f"{name}: what the export says to run"
            assert _leji(layer, "export", "--out", "site") == 0, f"{name}: and then the export"
            shutil.rmtree(layer / "site")
    finally:
        shut.chmod(0o755)


_COMPOSED, _DECOMPOSED = "caf\u00e9", "cafe\u0301"


@pytest.mark.parametrize(
    ("name", "stands", "declared", "plant"),
    [
        ("form", f"docs/{_COMPOSED}/ix.json", f"docs/{_DECOMPOSED}/ix.json", None),
        ("other_form", f"docs/{_DECOMPOSED}/ix.json", f"docs/{_COMPOSED}/ix.json", None),
        ("long_s", "docs/ix.json", "doc\u017f/ix.json", None),
        ("second_name", "docs/ix.json", "ix.json", os.link),
        (
            "link_out_and_back",
            "docs/ix.json",
            "ix.json",
            lambda _, at: os.symlink(f"../{at.parent.name}/docs/ix.json", at),
        ),
        ("another_file", "docs/ix.json", "ix.json", shutil.copyfile),
        ("no_file", "docs/ix.json", "docs/none.json", None),
    ],
    ids=lambda v: v if isinstance(v, str) and v.isidentifier() else "",
)
def test_private_folder_an_export_knows_its_index_by_the_file(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    name: str,
    stands: str,
    declared: str,
    plant: Callable[[Path, Path], object] | None,
) -> None:
    layer = _private_layer(tmp_path)
    _link(layer, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
    assert _leji(layer, "index") == 0
    _put(layer, stands, _read(layer, "docs/context-index.json"))
    if plant is not None:
        plant(layer / stands, layer / declared)
    _set_manifest(layer, lambda m: m.update(machine={"indexPath": declared}))
    assert _leji(layer, "export", "--out", "site") == 0, "an index that lists nothing private"
    shutil.rmtree(layer / "site")
    _store_entry(layer, "docs/ww.md", stands)
    # The disk says which it is: where it tells two spellings apart, no index stands at the
    # declared one.
    same = name != "another_file" and (layer / declared).exists()
    capsys.readouterr()
    assert _leji(layer, "export", "--out", "site") == (2 if same else 0)
    err = capsys.readouterr().err
    assert (f"{declared} lists documents in leji's private folder" in err) == same, err
    assert (layer / "site").exists() != same


def test_private_folder_export_names_the_folder_it_skips_and_no_name_in_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A folder whose place is the private folder, as a junction is on Windows: the listing
    types it as a directory, and only its walk from the root tells where it leads."""
    layer = _private_layer(tmp_path)
    (layer / "docs/domain/ww-inside").mkdir()
    walked = export_cmd.resolved_under_root

    def walk(root: str, at: str) -> str | None:
        if at.endswith(os.path.join("domain", "ww-inside")):
            at = str(layer / PRIVATE)
        return walked(root, at)

    monkeypatch.setattr(export_cmd, "resolved_under_root", walk)
    assert _leji(layer, "export", "--out", "site") == 0
    printed = capsys.readouterr()
    assert "skipped domain/ww-inside: resolves into .leji/work (private)" in printed.err
    assert _marked([printed.out, printed.err, *_files_below(layer, "site")]) == []
    assert not (layer / "site/content/domain/ww-inside").exists()


def test_private_folder_a_readme_left_out_governs_no_directory_entry(tmp_path: Path) -> None:
    layer = _private_layer(tmp_path)
    _put(layer, f"{PRIVATE}/README.md", "# QQREADME\n")
    _link(layer, "docs/plain/README.md", "../../.leji/work/private/README.md")
    _listing(layer, "domain", ["docs/domain/", "docs/plain/", "docs/plain/README.md"])
    at_domain = "warning index-entry-empty docs/context/domain.md:"
    assert _category_findings(layer) == [
        f'{at_domain} directory entry "docs/plain/" contains no markdown',
        f'{_AT_DOMAIN} entry "docs/plain/README.md" leads into {LEFT_OUT}',
    ]


@pytest.mark.skipif(CLOSED_IGNORED, reason="a folder closed by its POSIX mode")
def test_private_folder_a_folder_that_can_be_entered_but_not_listed_changes_no_answer(
    tmp_path: Path,
) -> None:
    layer = _private_layer(tmp_path)
    _link(layer, "docs/ww.md", "../.leji/work/private/0002-qqname.md")
    _put(layer, "shared/page.md", "---\ntitle: A closed page\n---\n")
    _link(layer, "docs/closed.md", "../shared/page.md")
    _listing(layer, "domain", ["docs/domain/", "docs/ww.md", "docs/closed.md"])
    _set_manifest(layer, lambda m: m.update(viewer={"pins": ["docs/closed.md", "docs/ww.md"]}))
    closed = [layer / PRIVATE, layer / "shared"]
    for at in closed:
        at.chmod(0o311)
    try:
        manifest = _manifest(layer)
        index = generate_index(str(layer), manifest).index
        assert _marked([json.dumps(index)]) == []
        titles = {e["path"]: e["title"] for e in index["entries"]}
        assert titles["docs/closed.md"] == "A closed page", "a public page keeps its title"
        sidebar = _assemble_sidebar(str(layer), manifest, index["entries"], []).text
        assert _marked([sidebar]) == []
        assert "[A closed page](" in sidebar
    finally:
        for at in closed:
            at.chmod(0o755)


def test_private_folder_the_question_answers_by_where_a_path_leads(tmp_path: Path) -> None:
    layer = Path(os.path.realpath(_private_layer(tmp_path)))
    _put(layer, ".leji/viewer/page.md", "# Generated\n")
    _put(layer, "docs/other/page.md", "# Other\n")
    via = layer.parent / "via"
    os.symlink(layer, via)
    outside = tmp_path / "outside"
    outside.mkdir()
    _link(layer, "docs/to-other", "other")
    _link(layer, "docs/to-viewer.md", "../.leji/viewer/page.md")
    _link(layer, "docs/to-missing.md", "../.leji/work/private/never.md")
    _link(layer, "docs/to-private", "../.leji/work/private")
    _link(layer, "docs/twice", "to-private")
    _link(layer, f"{PRIVATE}/to-public.md", "../../../docs/domain/overview.md")
    _link(layer, "docs/by-root", via / PRIVATE)
    _link(layer, "docs/out", outside)

    def answers(root: Path, paths: list[str]) -> list[str]:
        return [p for p in paths if private_paths(str(root))(p)]

    no = [
        "docs/",
        "docs/domain/overview.md",
        "docs/nothing.md",
        "docs/to-other/page.md",
        "docs/to-viewer.md",
    ]
    yes = [
        ".leji/",
        ".leji/work/private/0002-qqname.md",
        ".leji/work/private/to-public.md",
        "docs/to-missing.md",
        "docs/to-private/",
        "docs/to-private/0002-qqname.md",
        "docs/twice/0002-qqname.md",
    ]
    assert answers(layer, [*no, ".leji/viewer/page.md", "docs/out/x.md", *yes]) == yes
    # A link that names the root by the spelling a command was given leads inside it.
    by_root = "docs/by-root/0002-qqname.md"
    assert answers(via, [*no, by_root]) == [by_root]
    assert answers(layer / "never", ["docs/x.md"]) == [], "a root that does not stand"


def test_private_folder_another_letter_case_of_the_folder_is_the_same_folder(
    tmp_path: Path,
) -> None:
    layer = _private_layer(tmp_path)
    if not _case_insensitive_fs(tmp_path):
        pytest.skip("this volume tells letter case apart")
    _put(layer, ".leji/viewer/page.md", "# Generated\n")
    _link(layer, "docs/ww-notes", "../.LEJI/work/private")
    _link(layer, "docs/ww-viewer.md", "../.leji/VIEWER/page.md")
    _listing(layer, "domain", ["docs/domain/", "docs/ww-notes/", ".LEJI/work/private/"])
    assert _category_findings(layer) == [
        f'{_AT_DOMAIN} entry "docs/ww-notes/" leads into {LEFT_OUT}',
        f'{_AT_DOMAIN} entry ".LEJI/work/private/" leads into {LEFT_OUT}',
    ]
    assert not private_paths(str(layer))("docs/ww-viewer.md"), "the viewer is not private"

    # A stored entry's path is judged by the disk's own spelling, wherever it leads on to.
    def private(*paths: str) -> list[str]:
        is_private = private_paths(str(layer), stored=True)
        return [p for p in paths if is_private(p)]

    _link(layer, ".leji/viewer/on.md", "../../docs/ww-next.md")
    _link(layer, ".leji/work/on.md", "../../docs/ww-next.md")
    for name, at in (("on", "VIEWER/on.md"), ("gone", "VIEWER/gone.md"), ("folder", "VIEWER")):
        _link(layer, f"docs/ww-{name}.md", f"../.leji/{at}")
    _link(layer, "docs/ww-other.md", "../.LEJI/WORK/on.md")
    viewer = [f"docs/ww-{name}.md" for name in ("on", "gone", "folder")]
    viewer += [".leji/VIEWER/on.md", ".LEJI/VIEWER/gone.md"]
    others = ["docs/ww-other.md", ".leji/WORK/on.md", ".LEJI/work/gone.md"]
    for stands in (False, True):
        if stands:
            _put(layer, "docs/ww-next.md", "# Next\n")
        assert private(*viewer) == [], stands
        assert private(*others) == others, stands
    shutil.rmtree(layer / ".leji/viewer")
    _link(layer, ".leji/viewer", "../docs/domain")
    assert private(".leji/VIEWER/gone.md") == [], "the viewer is itself a link"

    def viewed(moved: Path) -> None:
        _link(moved, "docs/ww-viewer.md", "../.leji/VIEWER/gone.md")

    assert _moved_page(tmp_path, "viewed", viewed, "docs/ww-viewer.md") == _HANDED


def test_private_folder_the_walk_asks_the_declared_path_then_each_folder(tmp_path: Path) -> None:
    layer = _minimal_layer(tmp_path, "layer")
    _put(layer, "docs/tree/a/one.md", "# One\n")
    _put(layer, "docs/tree/b/two.md", "# Two\n")
    _put(layer, "docs/tree/top.md", "# Top\n")
    asked: list[str] = []

    def walk(rel: str, no: str) -> list[str]:
        def leave_out(p: str) -> bool:
            asked.append(p)
            return p == no

        return walk_md(str(layer), rel, leave_out)

    assert walk("docs/tree/", "docs/tree/a") == ["docs/tree/b/two.md", "docs/tree/top.md"]
    assert asked[0] == "docs/tree/"
    assert sorted(asked[1:]) == ["docs/tree/a", "docs/tree/b"]
    assert walk("docs/tree/", "docs/tree/") == []
    assert walk("docs/tree/top.md", "docs/tree/top.md") == []


def test_private_folder_profiles_and_links_between_ordinary_folders_read_as_before(
    tmp_path: Path,
) -> None:
    layer = _minimal_layer(tmp_path, "layer")
    profile = "---\nid: core\nname: Core\nrole: core\npurpose: The core profile.\n---\n\n# Core\n"
    _put(layer, f"{PRIVATE}/core.md", profile)
    _link(layer, "docs/agents", "../.leji/work/private")
    profiles = scan_agent_profiles(str(layer), _manifest(layer))
    assert [(p.rel_path, (p.frontmatter or {}).get("name")) for p in profiles] == [
        ("docs/agents/core.md", "Core")
    ]

    _put(layer, "docs/records/0002-linked.md", PRIVATE_RECORD.replace("id: qq-id", "id: linked"))
    _link(layer, "docs/decisions", "records")
    assert _category_findings(layer) == []
    entries = generate_index(str(layer), _manifest(layer)).index["entries"]
    entry = next(e for e in entries if e["path"] == "docs/decisions/0002-linked.md")
    assert (entry["id"], entry["title"], entry["summary"]) == ("linked", "QQTITLE", "QQSUMMARY")


@pytest.mark.skipif(not WINDOWS, reason="Windows only: a junction is a Windows reparse point")
def test_private_folder_a_junction_there_gives_nothing_on_windows(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # CPython's own junction maker, which the type stubs leave out off Windows.
    winapi: Any = importlib.import_module("_winapi")
    layer = _private_layer(tmp_path)
    target = str(layer / ".leji" / "work" / "private")
    winapi.CreateJunction(target, str(layer / "docs" / "domain" / "ww-inside"))
    winapi.CreateJunction(target, str(layer / "docs" / "ww-notes"))
    _listing(layer, "domain", ["docs/domain/", "docs/ww-notes/"])
    assert _marked(_published(layer, capsys)) == []
    # Python alone types a junction as a directory and enters it, so here documents are left
    # out of the first entry too; Node and Go type it as a link, which no walk enters.
    assert _category_findings(layer) == [
        f'{_AT_DOMAIN} entry "docs/domain/" holds a path into {LEFT_OUT}',
        f'{_AT_DOMAIN} entry "docs/ww-notes/" leads into {LEFT_OUT}',
    ]


# --- a leji.json that links there ---------------------------------------------
#
# Every field of the manifest can reach a page, so a leji.json that leads into the private
# folder is refused, as one that leads out of the repository is. Each layer here keeps a
# valid manifest, marked `qq`, in that folder.

LEADS_THERE = "leji.json leads into leji's private folder"
UNPLACED = "the place of leji.json could not be checked"
LEADS_OUT = "leji.json resolves outside the layer root"
THERE = f"manifest-parse: {LEADS_THERE}"
#: What `adopt --wire-adapters` says of a manifest that does not load, whatever the reason.
UNREADABLE = "leji.json is not a readable layer manifest; run `leji validate` for detail"
NO_MANIFEST = "manifest-missing: no leji.json at the repository root"


def _moved_manifest(tmp_path: Path, name: str = "layer", at: str = f"{PRIVATE}/leji.json") -> Path:
    """The private layer with its manifest, marked, moved to ``at``. No leji.json stands."""
    layer = _private_layer(tmp_path, name)
    _set_manifest(
        layer,
        lambda m: m.update(
            name="qq-name",
            description="QQDESCRIPTION",
            owners={"primary": {"name": "QQOWNER"}},
            viewer={
                "title": "QQVIEWER",
                "pins": [{"path": "docs/domain/overview.md", "label": "QQPIN"}],
            },
        ),
    )
    (layer / at).parent.mkdir(parents=True, exist_ok=True)
    (layer / "leji.json").rename(layer / at)
    return layer


def _loaded(root: Path | str) -> str:
    """What the loader says of the layer's manifest: its one finding, or its name."""
    load = load_manifest(str(root))
    if load.manifest is not None:
        return f"loaded {load.manifest['name']}"
    assert [(f.severity, f.path) for f in load.findings] == [("error", "leji.json")]
    return f"{load.findings[0].rule}: {load.findings[0].message}"


def _entries(layer: Path) -> dict[str, str | bytes]:
    """Every entry below ``layer``: a link by its target, a file by its bytes."""
    out: dict[str, str | bytes] = {}
    for folder, folders, files in os.walk(layer):
        for name in [*folders, *files]:
            at = Path(folder) / name
            what = os.readlink(at) if at.is_symlink() else "" if at.is_dir() else at.read_bytes()
            out[at.relative_to(layer).as_posix()] = what
    return out


#: Every command that loads the manifest, with arguments that bring it to the loader.
LOADING = [
    "validate",
    "validate --json",
    "index",
    "index --check",
    "viewer",
    "viewer serve --port 0",
    "view --port 0",
    "export --out site",
    "viewer build --out site",
    "status",
    "conformance",
    "freshness",
    "badge",
    "route --paths docs/domain/overview.md",
    "changelog check",
    "changelog compact --before 2020-01-01",
    "mounts status",
    "mounts hydrate",
    "mounts locate other",
    f"mounts update-pin other --to {'a' * 40}",
    "agent --name helper",
    "adopt --yes --wire-adapters",
    "adopt --yes --wire-adapters --dry-run",
    "ci --provider github",
    "ci --hooks",
    "doctor",
    "start --json",
]


def _directly(layer: Path, to: str) -> None:
    _link(layer, "leji.json", to)


def _through_a_linked_folder(layer: Path, to: str) -> None:
    _link(layer, "shared", os.path.dirname(to))
    _link(layer, "leji.json", "shared/leji.json")


def _through_a_chain(layer: Path, to: str) -> None:
    _link(layer, "docs/two.json", to if os.path.isabs(to) else f"../{to}")
    _link(layer, "one.json", "docs/two.json")
    _link(layer, "leji.json", "one.json")


#: The ways a leji.json leads to the manifest at a path, or, for the last, to a file beside it
#: that does not stand.
LEADING = {
    "direct": _directly,
    "linked folder": _through_a_linked_folder,
    "chain": _through_a_chain,
    "missing target": lambda layer, to: _directly(
        layer, os.path.join(os.path.dirname(to), "never.json")
    ),
}


def _words_of(command: str, missing: bool) -> str:
    """What a command must print to show that it asked for the manifest, which a usage error,
    alike in both layers, would not. ``adopt --wire-adapters`` never asks for one whose
    target is missing: it takes the repository for one with no layer, and stops when it comes
    to write a leji.json there."""
    if "--wire-adapters" not in command:
        return LEADS_THERE
    if not missing:
        return UNREADABLE
    dry = "--dry-run" in command
    return "No files written (--dry-run)." if dry else "leji.json already exists here;"


#: Spellings of the root of a layer whose ``..`` the system cannot pass, or passes to another
#: folder. The path is cleaned by its text before anything is read, so each names the layer.
TYPED = {
    "a missing name": "nosuch/..",
    "a file": "afile/..",
    "a link to a missing folder": "lnk/..",
    "a link that stands": "to/../docs/..",
}


def _typed(layer: Path) -> None:
    """Plant what the spellings go through."""
    _put(layer, "afile", "a file\n")
    _link(layer, "lnk", "nowhere")
    _link(layer, "to", PRIVATE)


@pytest.mark.parametrize(
    ("plant", "tail"),
    [
        *(pytest.param(plant, None, id=name) for name, plant in LEADING.items()),
        *(pytest.param(_directly, tail, id=f"root through {n}") for n, tail in TYPED.items()),
    ],
)
def test_linked_manifest_every_command_ends_as_over_a_link_out_of_the_repository(
    plant: Callable[[Path, str], None],
    tail: str | None,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    there, out = _moved_manifest(tmp_path, "there"), _moved_manifest(tmp_path, "out")
    outside = _missing_outside(tmp_path, "leji.json")
    shutil.copyfile(out / PRIVATE / "leji.json", outside)
    plant(there, f"{PRIVATE}/leji.json")
    plant(out, str(outside))
    for layer in (there, out):
        _typed(layer)
        _put(layer, "CLAUDE.md", "Ask before a deploy.\n")
        # As leji leaves a repository: `adopt` adds this line where it is missing, before it stops.
        _put(layer, ".gitignore", ".leji/\n")
    stood = [_entries(there), _entries(out)]
    for command in LOADING:
        runs = []
        for layer in (there, out):
            capsys.readouterr()
            root = layer if tail is None else f"{layer}/{tail}"
            status = _leji(root, *command.split(" "))
            printed = capsys.readouterr()
            runs.append((status, printed.out, printed.err))
        words = _words_of(command, plant is LEADING["missing target"])
        assert words in runs[0][1] + runs[0][2], command
        assert (runs[0][0] == 0) == ("(--dry-run)" in words), command
        assert runs[0] == (runs[1][0], runs[1][1].replace(LEADS_OUT, LEADS_THERE), runs[1][2])
        assert _marked(list(runs[0][1:])) == [], command
        assert [_entries(there), _entries(out)] == stood, command


def _in_role(role: str) -> Callable[[Path], None]:
    def plant(layer: Path) -> None:
        _put(layer, f".leji/{role}/leji.json", _read(layer, f"{PRIVATE}/leji.json"))
        _link(layer, "leji.json", f".leji/{role}/leji.json")

    return plant


def _through_the_folder_and_out_of_it(layer: Path) -> None:
    _put(layer, "config/leji.json", _read(layer, f"{PRIVATE}/leji.json"))
    _link(layer, f"{PRIVATE}/on.json", "../../../config/leji.json")
    _link(layer, "leji.json", f"{PRIVATE}/on.json")


@pytest.mark.parametrize(
    ("plant", "answer"),
    [
        pytest.param(plant, answer, id=name)
        for name, plant, answer in [
            ("direct", lambda d: _directly(d, f"{PRIVATE}/leji.json"), THERE),
            ("absolute", lambda d: _link(d, "leji.json", d / PRIVATE / "leji.json"), THERE),
            (
                "linked folder",
                lambda d: _through_a_linked_folder(d, f"{PRIVATE}/leji.json"),
                THERE,
            ),
            ("chain", lambda d: _through_a_chain(d, f"{PRIVATE}/leji.json"), THERE),
            (
                "loop",
                lambda d: (_link(d, "one.json", "leji.json"), _link(d, "leji.json", "one.json")),
                f"manifest-parse: {LEADS_OUT}",
            ),
            ("missing folder", lambda d: _link(d, "leji.json", ".leji/never/leji.json"), THERE),
            ("the folder itself", lambda d: _link(d, "leji.json", PRIVATE), THERE),
            ("mounts", _in_role("mounts"), THERE),
            ("dist", _in_role("dist"), THERE),
            ("a later role", _in_role("later-role"), THERE),
            ("the public role", _in_role("viewer"), "loaded qq-name"),
            ("out of it again", _through_the_folder_and_out_of_it, "loaded qq-name"),
            (
                "missing ordinary target",
                lambda d: _link(d, "leji.json", "config/never.json"),
                NO_MANIFEST,
            ),
        ]
    ],
)
def test_linked_manifest_what_counts_is_where_the_link_leads(
    plant: Callable[[Path], None], answer: str, tmp_path: Path
) -> None:
    layer = Path(os.path.realpath(_moved_manifest(tmp_path)))
    plant(layer)
    assert _loaded(layer) == answer


@pytest.mark.parametrize(
    ("stored", "spelled"), [(".leji", ".LEJI"), (".LEJI", ".leji"), (".LEJI", ".LEJI")]
)
def test_linked_manifest_the_private_folder_is_known_under_another_letter_case(
    stored: str, spelled: str, tmp_path: Path
) -> None:
    layer = _moved_manifest(tmp_path, at="held.json")
    shutil.rmtree(layer / ".leji")
    _put(layer, f"{stored}/work/leji.json", _read(layer, "held.json"))
    _link(layer, "leji.json", f"{spelled}/work/leji.json")
    # Where the disk holds the two apart, `.LEJI` is a folder of the team's.
    apart = "loaded qq-name" if stored == spelled else NO_MANIFEST
    there = _case_insensitive_fs(tmp_path) or spelled == ".leji"
    assert _loaded(layer) == (THERE if there else apart)


def _failing_lookups(
    patch: pytest.MonkeyPatch, fails: Callable[[int], bool] = lambda nth: True
) -> list[Any]:
    """Make the reads of ``.leji`` itself that ``fails`` picks, by their number from 1, fail
    with an I/O error: every one where it is not given. The list holds each as it is made."""
    made: list[Any] = []

    def picked(at: str) -> bool:
        if os.path.basename(at) != ".leji":
            return False
        made.append(at)
        return fails(len(made))

    disk_fails(patch, picked)
    return made


def test_linked_manifest_a_link_whose_place_cannot_be_checked_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    linked = _moved_manifest(tmp_path, "linked", "config/leji.json")
    _link(linked, "leji.json", "config/leji.json")
    plain = _moved_manifest(tmp_path, "plain", "leji.json")
    variant = _moved_manifest(tmp_path, "variant", "LEJI.JSON")
    assert _loaded(linked) == "loaded qq-name"
    _failing_lookups(monkeypatch)
    assert _loaded(linked) == f"manifest-parse: {UNPLACED}"
    # A file that is no link is not asked, under another letter case either.
    assert _loaded(plain) == "loaded qq-name"
    one = (variant / "leji.json").exists()
    assert _loaded(variant) == ("loaded qq-name" if one else NO_MANIFEST)


def test_linked_manifest_a_leji_json_that_cannot_be_looked_up_is_refused_in_words_true_of_a_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    layer = _moved_manifest(tmp_path, at="leji.json")
    assert linked_manifest_refusal(str(layer)) is None
    disk_fails(monkeypatch, lambda at: os.path.basename(at) == "leji.json")
    assert linked_manifest_refusal(str(layer)) == UNPLACED


def test_linked_manifest_the_place_is_unchecked_where_only_the_first_or_the_last_lookup_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ordinary = _moved_manifest(tmp_path, "ordinary", "config/leji.json")
    _link(ordinary, "leji.json", "config/leji.json")
    there = _moved_manifest(tmp_path, "there")
    _link(there, "leji.json", f"{PRIVATE}/leji.json")
    for layer, answer in ((ordinary, None), (there, LEADS_THERE)):
        with monkeypatch.context() as patch:
            made = _failing_lookups(patch, lambda nth: False)
            assert linked_manifest_refusal(str(layer)) == answer
        for failing in (1, len(made)):
            with monkeypatch.context() as patch:
                _failing_lookups(patch, lambda nth, failing=failing: nth == failing)
                assert linked_manifest_refusal(str(layer)) == UNPLACED
    with monkeypatch.context() as patch:
        _failing_lookups(patch, lambda nth: nth == 1)
        assert _loaded(ordinary) == f"manifest-parse: {UNPLACED}"


@pytest.mark.parametrize("shape", [*LEADING, "absolute", "another letter case"])
def test_linked_manifest_no_one_failed_read_lets_a_link_into_the_private_folder_through(
    shape: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    layer = Path(os.path.realpath(_moved_manifest(tmp_path)))
    if shape == "another letter case":
        if not _case_insensitive_fs(tmp_path):
            pytest.skip("the disk holds the two names apart")
        _link(layer, "leji.json", f"{PRIVATE}/leji.json".replace(".leji", ".LEJI"))
    elif shape == "absolute":
        _link(layer, "leji.json", layer / PRIVATE / "leji.json")
    else:
        LEADING[shape](layer, f"{PRIVATE}/leji.json")
    refused = [f"manifest-parse: {message}" for message in (LEADS_THERE, LEADS_OUT, UNPLACED)]
    answers = each_read_fails(monkeypatch, lambda: _loaded(layer))
    # The containment walk, the question's own walk and the one that spells the place.
    assert len(answers) > 20
    # Only the read of the root itself may fail aloud, as it does in some releases of Python.
    assert [a for a in answers if a not in refused and not isinstance(a, OSError)] == []
    assert sum(isinstance(a, OSError) for a in answers) <= 1


def test_linked_manifest_a_root_once_read_as_no_folder_still_has_its_link_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # What a failed read of the root gives where it raises nothing.
    layer = _moved_manifest(tmp_path)
    _link(layer, "leji.json", f"{PRIVATE}/leji.json")
    real, asked = Path.is_dir, []

    def is_dir(self: Path, **kwargs: Any) -> bool:
        asked.append(self)
        return len(asked) > 1 and real(self, **kwargs)

    monkeypatch.setattr(Path, "is_dir", is_dir)
    assert _loaded(layer) == THERE


def test_linked_manifest_a_root_is_judged_by_the_path_it_is_read_by_however_it_is_typed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    outside = _missing_outside(tmp_path, "leji.json")
    for n, (target, answer) in enumerate(
        (
            (f"{PRIVATE}/leji.json", THERE),
            (str(outside), f"manifest-parse: {LEADS_OUT}"),
            ("config/leji.json", "loaded qq-name"),
            ("leji.json", "loaded qq-name"),
        )
    ):
        at = f"{PRIVATE}/leji.json" if os.path.isabs(target) else target
        layer = _moved_manifest(tmp_path, f"layer-{n}", at)
        shutil.copyfile(layer / at, outside)
        if target != "leji.json":
            _link(layer, "leji.json", target)
        _typed(layer)

        def ran(root: Path | str, command: str) -> tuple[int, str, str]:
            capsys.readouterr()
            status = _leji(root, *command.split(" "))
            printed = capsys.readouterr()
            return status, printed.out, printed.err

        for name, tail in TYPED.items():
            assert _loaded(f"{layer}/{tail}") == answer, (target, name)
            assert _loaded(f"{layer}/{tail}/never") == NO_MANIFEST, name
            if answer.startswith("manifest-parse"):
                continue
            for command in ("validate", "status", "export --out site"):
                own = ran(layer, command)
                assert own[0] == 0, command
                assert ran(f"{layer}/{tail}", command) == own, (command, name)


def test_linked_manifest_a_link_with_no_place_to_judge_is_told_apart_from_an_ordinary_one(
    tmp_path: Path,
) -> None:
    layer = _moved_manifest(tmp_path, at="config/leji.json")
    for target, place, refusal in (
        ("config/leji.json", False, None),
        (f"{PRIVATE}/0002-qqname.md", True, LEADS_THERE),
        ("leji.json", None, UNPLACED),
        (_missing_outside(tmp_path, "leji.json"), None, UNPLACED),
    ):
        _link(layer, "leji.json", target)
        assert private_place(str(layer))("leji.json") is place, target
        # For every other reader such a link is no private one.
        assert private_paths(str(layer))("leji.json") is (place is True), target
        assert linked_manifest_refusal(str(layer)) == refusal, target


def test_linked_manifest_a_root_that_is_a_file_has_no_manifest_and_none_whose_place_is_in_doubt(
    tmp_path: Path,
) -> None:
    root = tmp_path / "root"
    root.write_text("a file\n", encoding="utf-8")
    assert _loaded(root) == NO_MANIFEST


@pytest.mark.skipif(CLOSED_IGNORED, reason="a folder closed by its POSIX mode")
def test_linked_manifest_a_folder_that_can_be_entered_but_not_listed_changes_no_answer(
    tmp_path: Path,
) -> None:
    layer = _moved_manifest(tmp_path)
    _put(layer, "config/leji.json", _read(layer, f"{PRIVATE}/leji.json"))
    closed = [layer / PRIVATE, layer / "config"]
    for at in closed:
        at.chmod(0o311)
    try:
        _link(layer, "leji.json", "config/leji.json")
        assert _loaded(layer) == "loaded qq-name"
        _link(layer, "leji.json", f"{PRIVATE}/leji.json")
        assert _loaded(layer) == THERE
    finally:
        for at in closed:
            at.chmod(0o755)


def test_linked_manifest_a_root_reached_through_a_link_reads_an_absolute_target_by_its_spelling(
    tmp_path: Path,
) -> None:
    layer = Path(os.path.realpath(_moved_manifest(tmp_path)))
    _put(layer, "config/leji.json", _read(layer, f"{PRIVATE}/leji.json"))
    via = layer.parent / "via"
    os.symlink(layer, via)

    def answers(target: str) -> list[str]:
        out = []
        for spelled in (layer, via):
            _link(layer, "leji.json", spelled / target)
            out.extend(_loaded(root) for root in (layer, via))
        return out

    # This loader resolves the root it is given first, so a target that spells the root by
    # the link is outside, whichever way the root was given.
    outside = [f"manifest-parse: {LEADS_OUT}"] * 2
    assert answers(f"{PRIVATE}/leji.json") == [THERE, THERE, *outside]
    assert answers("config/leji.json") == ["loaded qq-name", "loaded qq-name", *outside]


@pytest.mark.parametrize("running", [False, True], ids=["before it starts", "while it runs"])
def test_linked_manifest_a_server_answers_as_over_a_link_out_of_the_repository(
    running: bool, tmp_path: Path
) -> None:
    there, out = _moved_manifest(tmp_path, "there"), _moved_manifest(tmp_path, "out")
    outside = _missing_outside(tmp_path, "leji.json")
    shutil.copyfile(out / PRIVATE / "leji.json", outside)
    plain = _read(_minimal_layer(tmp_path, "plain"), "leji.json")
    pages = [
        "",
        *(f"content/{p}.md" for p in ("_sidebar", "_decisions", "_manifest", "overview")),
        *(f"content/{p}.json" for p in ("_routes", "context-index", "leji")),
    ]

    def answers(port: int) -> list[tuple[str, int, str]]:
        got = []
        for page in pages:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/{page}") as res:
                    got.append((page, res.status, res.read().decode("utf-8")))
            except urllib.error.HTTPError as e:
                got.append((page, e.code, e.read().decode("utf-8")))
        return got

    seen = []
    for layer, target in ((there, f"{PRIVATE}/leji.json"), (out, outside)):
        _put(layer, "leji.json", plain)
        assert _leji(layer, "viewer") == 0
        if not running:
            _link(layer, "leji.json", target)
        server = serve_viewer(str(layer), 0, "docs/")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            if running:
                answers(port)
                _link(layer, "leji.json", target)
            seen.append(answers(port))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()
    assert seen[0] == seen[1]
    assert _marked([a[2] for a in seen[0]]) == []


def test_linked_manifest_a_link_to_an_ordinary_file_gives_what_the_file_itself_gives(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    given = []
    for name, at in (("plain", "leji.json"), ("linked", "config/leji.json")):
        layer = _moved_manifest(tmp_path, name, at)
        if name == "linked":
            _link(layer, "leji.json", at)
        texts = []
        for command in ("validate", "status", "conformance", "freshness"):
            capsys.readouterr()
            status = _leji(layer, command)
            printed = capsys.readouterr()
            texts.append(f"{command} {status}\n{printed.out}{printed.err}")
        texts.extend(_published(layer, capsys))
        given.append(
            [re.sub(r'"generatedAt": ?"[^"]*"', "", t.replace(str(layer), "<root>")) for t in texts]
        )
    assert given[1] == given[0]
    assert any("QQDESCRIPTION" in t for t in given[1])


def test_linked_manifest_a_projection_is_judged_from_its_own_root(tmp_path: Path) -> None:
    host = _minimal_layer(tmp_path, "host")
    root = host / ".leji/mounts/cache/other"
    text = _read(host, "leji.json")
    _put(root, "leji.json", text)
    assert _loaded(root) == _loaded(host)
    _put(root, "config/leji.json", text)
    _link(root, "leji.json", "config/leji.json")
    assert _loaded(root) == _loaded(host)
    resolved = Path(os.path.realpath(root))
    _link(resolved, "leji.json", resolved / "config/leji.json")
    assert _loaded(resolved) == _loaded(host)


@pytest.mark.skipif(not WINDOWS, reason="Windows only: a junction is a Windows reparse point")
def test_linked_manifest_a_junction_on_the_way_there_is_refused_on_windows(tmp_path: Path) -> None:
    # CPython's own junction maker, which the type stubs leave out off Windows.
    winapi: Any = importlib.import_module("_winapi")
    layer = _moved_manifest(tmp_path)
    target = str(layer / ".leji" / "work" / "private")
    winapi.CreateJunction(target, str(layer / "shared"))
    _link(layer, "leji.json", Path("shared", "leji.json"))
    assert _loaded(layer) == THERE
    # A leji.json that is a junction is a link as well.
    (layer / "leji.json").unlink()
    winapi.CreateJunction(target, str(layer / "leji.json"))
    assert _loaded(layer) == THERE
    # A junction to a folder of the team's changes nothing.
    own = _moved_manifest(tmp_path, "own", "config/leji.json")
    winapi.CreateJunction(str(own / "config"), str(own / "shared"))
    _link(own, "leji.json", Path("shared", "leji.json"))
    assert _loaded(own) == "loaded qq-name"
