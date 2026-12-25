"""Unit tests mirroring packages/sdk/test/units.test.ts."""

import binascii
import datetime as dt
import hashlib
import http.client
import json
import os
import posixpath
import re
import shutil
import subprocess
from collections.abc import Callable
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import (
    RouteInput,
    check_changelog_append_only,
    check_index,
    compact_changelog,
    conformance_report,
    freshness_report,
    generate_index,
    generate_viewer,
    load_manifest,
    render_overview,
    route,
    serve_viewer,
    status_report,
    validate_layer,
    write_index,
)
from leji.frontmatter import parse_frontmatter
from leji.fsx import join_under_root, under_path, walk_md
from leji.indexfile import parse_index_file
from leji.indexgen import _content_hash
from leji.init_cmd import _index_can_name_root, _yaml_scalar
from leji.layer import (
    excluded_from_categories,
    scan_agent_profiles,
    scan_categories,
    scan_decision_records,
)
from leji.manifest import Manifest, bind_agent_in_manifest_text
from leji.route import RoutedRecord
from leji.status import ShadowedSelector
from leji.viewer_cmd import SidebarGroup, build_layer_map

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = REPO_ROOT / "examples" / "monorepo"
FIXTURES = REPO_ROOT / "fixtures"


def _copy(src: Path, tmp_path: Path) -> Path:
    dest = tmp_path / "layer"
    # Copy only git-tracked files so a polluted working tree (a local `leji
    # viewer`/`init` run leaving generated .leji/ output or a seeded root
    # overview.md) cannot leak into fixtures. Mirrors a clean checkout.
    tracked = subprocess.run(
        ["git", "ls-files", "-z"], cwd=src, capture_output=True, text=True, check=True
    ).stdout.split("\0")
    for rel in filter(None, tracked):
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src / rel, target)
    # Conformance evaluates the directory it is given, so a layer outside a git
    # repository fails core's git requirement. Any test asserting a verified level
    # has to run somewhere git can answer.
    for args in (
        ["init", "-q"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "Test"],
    ):
        subprocess.run(["git", *args], cwd=str(dest), check=True)
    return dest


def test_core_layer_index_resolves_default_path(tmp_path: Path) -> None:
    # A core layer declares no machine.indexPath; the effective path defaults to
    # rootPath + context-index.json. check_index reports the missing file (never a
    # "not declared" error), and write_index writes that default and succeeds.
    layer = _copy(FIXTURES / "valid-minimal-core", tmp_path)
    manifest = load_manifest(str(layer)).manifest
    check = check_index(str(layer), manifest)
    assert check.findings[0].rule == "index-required"
    assert (
        check.findings[0].message
        == "index docs/context-index.json does not exist; run `leji index`"
    )
    write = write_index(str(layer), manifest)
    assert [f for f in write.findings if f.severity == "error"] == []
    assert (layer / "docs" / "context-index.json").is_file()


def test_no_machine_block_agents_and_decisions_resolve_to_defaults(tmp_path: Path) -> None:
    # The fixture declares no machine block; agents/decisions resolve to the
    # spec defaults under rootPath (docs/agents/, docs/decisions/). A profile
    # dropped at the undeclared default path is scanned, contributes its
    # freshness horizon, and is excluded from category content.
    layer = _copy(FIXTURES / "valid-minimal-core", tmp_path)
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    assert "machine" not in manifest, "fixture has no machine block"

    agents_dir = layer / "docs" / "agents"
    agents_dir.mkdir(parents=True, exist_ok=True)
    (agents_dir / "core.md").write_text(
        "---\n"
        "id: core\n"
        "name: Core\n"
        "role: core\n"
        "requiredRead:\n"
        "  - docs/boot-profile.md\n"
        "mustAskWhen:\n"
        "  - a proposal weakens an invariant\n"
        "freshness:\n"
        "  reviewAfter: 2020-01-01\n"
        "---\n"
        "\n"
        "# Core\n"
        "\n"
        "A profile under the default agents directory.\n"
    )

    # scan_agent_profiles finds the profile at the undeclared-but-defaulted path.
    profiles = scan_agent_profiles(str(layer), manifest)
    assert any(p.rel_path == "docs/agents/core.md" and not p.findings for p in profiles), (
        "profile under docs/agents/ is scanned and valid"
    )

    # freshness includes the profile's expired horizon.
    freshness = freshness_report(str(layer), manifest)
    assert any(i["path"] == "docs/agents/core.md" for i in freshness.expired), (
        "profile freshness horizon is included"
    )

    # docs/agents/ is excluded from category content even when undeclared.
    excluded = excluded_from_categories(manifest)
    assert excluded("docs/agents/core.md") is True
    docs = scan_categories(str(layer), manifest).docs
    assert not any(d.rel_path == "docs/agents/core.md" for d in docs)


def test_read_text_within_reads_a_contained_file_and_refuses_an_escaping_one(
    tmp_path: Path,
) -> None:
    # Containment is judged first and existence second, the order the link resolver
    # already uses. Both checks must pass either way, so what the order has to leave
    # unchanged is the set of refusals.
    from leji.layer import _read_text_within

    base = Path(os.path.realpath(tmp_path))
    root = base / "layer"
    root.mkdir()
    away = base / "away"
    away.mkdir()
    (root / "inside.md").write_text("inside\n")
    (away / "real.md").write_text("outside\n")
    (root / "escape.md").symlink_to(away / "real.md")
    (root / "dir").mkdir()
    (root / "dir" / "up").symlink_to(away)

    assert _read_text_within(str(root), root / "inside.md") == "inside\n"
    assert _read_text_within(str(root), root / "escape.md") is None
    assert _read_text_within(str(root), root / "dir" / "up" / "real.md") is None
    assert _read_text_within(str(root), root / "absent.md") is None
    assert _read_text_within(str(root), root / "dir") is None


def test_corrupt_stored_index_is_artifact_parse(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "context-index.json").write_text("{ not json")
    manifest = load_manifest(str(layer)).manifest
    result = check_index(str(layer), manifest)
    assert result.stale is True
    assert result.findings[0].rule == "artifact-parse"


def test_corrupt_changelog_is_artifact_parse(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "context-changelog.json").write_text("{ not json")
    result = check_changelog_append_only(str(layer), "docs/context-changelog.json")
    assert result.verified is False
    assert result.findings[0].rule == "artifact-parse"


def test_changelog_entry_removal_violates_append_only(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    subprocess.run(["git", "init", "-q"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.email", "t@e.com"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.name", "T"], cwd=layer, check=True)
    subprocess.run(["git", "add", "-A"], cwd=layer, check=True)
    subprocess.run(["git", "commit", "-qm", "seed"], cwd=layer, check=True)
    rel = "docs/context-changelog.json"
    changelog = json.loads((layer / rel).read_text())
    changelog["entries"].pop()
    (layer / rel).write_text(json.dumps(changelog, indent=2) + "\n")
    result = check_changelog_append_only(str(layer), rel)
    assert any(
        f.rule == "changelog-append-only" and "removed" in f.message for f in result.findings
    )


def test_duplicate_profile_ids_and_unknown_inherits(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "agents" / "extra.md").write_text(
        "---\nid: core\nname: Extra\nrole: extra\ninherits: ghost\n"
        "requiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - always\n---\n\n# Extra\n"
    )
    result = validate_layer(str(layer))
    assert any(f.rule == "id-duplicate" for f in result.findings)
    assert any(f.rule == "inherits-unknown" and f.severity == "error" for f in result.findings)


def test_invalid_frontmatter_id_is_id_pattern(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "domain" / "extra.md").write_text("---\nid: Bad_ID\n---\n\n# Extra Doc\n")
    manifest = load_manifest(str(layer)).manifest
    result = write_index(str(layer), manifest)
    assert any(f.rule == "id-pattern" for f in result.findings)


def test_slug_collisions_de_collide_with_parent(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "domain" / "payments").mkdir(parents=True)
    (layer / "docs" / "domain" / "payments" / "glossary.md").write_text("# Payments Glossary\n")
    manifest = load_manifest(str(layer)).manifest
    result = write_index(str(layer), manifest)
    ids = [e["id"] for e in result.index["entries"]]
    assert len(set(ids)) == len(ids)
    assert "payments-glossary" in ids


def test_category_index_entry_may_be_single_file(tmp_path: Path) -> None:
    layer = _copy(FIXTURES / "valid-minimal-core", tmp_path)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["categories"]["system"] = {"indexes": ["docs/context/system.md"]}
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    (layer / "docs" / "context").mkdir(parents=True, exist_ok=True)
    (layer / "docs" / "context" / "system.md").write_text(
        "# System\n\n```leji-index\n- path: docs/system-notes.md\n```\n"
    )
    (layer / "docs" / "system-notes.md").write_text("# System Notes\n")
    result = validate_layer(str(layer))
    assert [f for f in result.findings if f.severity == "error"] == []


def test_declared_vendor_adapter_that_redirects_passes(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["vendorAdapters"] = ["CLAUDE.md"]
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    (layer / "CLAUDE.md").write_text("Read docs/boot-profile.md and follow it.\n")
    result = validate_layer(str(layer))
    assert [f for f in result.findings if f.severity == "error"] == []


def test_legacy_leji_dir_is_one_warning_never_the_root_tree(tmp_path: Path, monkeypatch) -> None:
    from leji.findings import Finding

    legacy = Finding(
        "legacy-leji-dir",
        "warning",
        "`docs/.leji` is the tool tree's location before Leji 1.4.0; the current tooling "
        "keeps its state under the root `.leji/` and writes nothing here. Delete it (run "
        "`git rm -r --cached docs/.leji` first if it is tracked).",
        "docs/.leji",
    )

    def legacy_of(layer: Path) -> list[Finding]:
        return [f for f in validate_layer(str(layer)).findings if f.rule == "legacy-leji-dir"]

    layer = _copy(EXAMPLE, tmp_path)  # rootPath docs/, validates with no findings
    (layer / "docs" / ".leji").mkdir()
    (layer / "docs" / ".leji" / "x").write_text("")
    # The migration case: the old tree present, the root tree not yet created.
    assert validate_layer(str(layer)).findings == [legacy]
    # A resolver that throws is a different tree, never a failure: a dangling root .leji
    # symlink that disappears between lstat and readlink. The walk reads the link at the
    # root's resolved spelling, so that is the spelling the patch matches.
    root_leji = layer / ".leji"
    root_leji.symlink_to("gone")
    resolved_root_leji = os.path.join(os.path.realpath(layer), ".leji")
    real_readlink = os.readlink
    state = {"thrown": False}

    def throwing(path, *args, **kwargs):
        if os.path.abspath(os.fspath(path)) == resolved_root_leji:
            state["thrown"] = True
            raise FileNotFoundError(path)
        return real_readlink(path, *args, **kwargs)

    monkeypatch.setattr(os, "readlink", throwing)
    assert validate_layer(str(layer)).findings == [legacy], "a throwing resolution still warns"
    monkeypatch.undo()
    assert state["thrown"], "the root side threw inside the resolution"
    root_leji.unlink()
    # A stat failure on the candidate is no directory: no finding, and no exception.
    candidate = layer / "docs" / ".leji"
    real_is_dir = Path.is_dir

    def denied(self: Path, *args: object, **kwargs: object) -> bool:
        if self == candidate:
            raise PermissionError(str(self))
        return real_is_dir(self, *args, **kwargs)

    monkeypatch.setattr(Path, "is_dir", denied)
    assert legacy_of(layer) == [], "a stat failure yields no finding"
    monkeypatch.undo()
    (layer / ".leji").mkdir()
    assert validate_layer(str(layer)).findings == [legacy], "the root .leji/ present"
    shutil.rmtree(layer / "docs" / ".leji")
    assert legacy_of(layer) == [], "none once removed"
    # A symlink to the root tree is the live tree, not a leftover.
    os.symlink(os.path.join("..", ".leji"), layer / "docs" / ".leji")
    assert legacy_of(layer) == [], "none for a symlink to the root .leji/"
    # A repository-root context: the root .leji/ is the live tree.
    os.remove(layer / "docs" / ".leji")
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["rootPath"] = "."
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    assert legacy_of(layer) == [], "none when rootPath is '.'"


def test_fsx_helpers() -> None:
    assert walk_md(str(EXAMPLE), "docs/domain/glossary.md") == ["docs/domain/glossary.md"]
    assert walk_md(str(EXAMPLE), "leji.json") == []
    assert walk_md(str(EXAMPLE), "docs/nonexistent/") == []
    assert under_path("docs/domain/x.md", "docs/") is True
    assert under_path("docs", "docs/") is True
    assert under_path("docsx/y.md", "docs/") is False


def test_audit_path_traversal_rejected_by_schema(tmp_path: Path) -> None:
    layer = _copy(FIXTURES / "valid-minimal-core", tmp_path)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["machine"] = {"indexPath": "../escape-index.json"}
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    result = validate_layer(str(layer))
    assert any(f.rule == "manifest-schema" for f in result.findings)


def test_audit_malformed_changelog_entries_no_crash(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "context-changelog.json").write_text(
        '{ "schemaVersion": "1.0", "entries": {} }\n'
    )
    result = validate_layer(str(layer))
    assert any(f.rule == "artifact-schema" for f in result.findings)


def test_audit_decisions_in_second_mapped_path_found(tmp_path: Path) -> None:
    layer = _copy(FIXTURES / "valid-minimal-core", tmp_path)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    # List a second decisions location in the decisions index file.
    (layer / "docs" / "context" / "decisions.md").write_text(
        "# Decisions\n\n```leji-index\n- path: docs/adr/\n- path: docs/decisions/\n```\n"
    )
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    (layer / "docs" / "adr").mkdir()
    (layer / "docs" / "adr" / "note.md").write_text("# Note\n\nNot a decision record.\n")
    result = validate_layer(str(layer))
    assert any(f.rule == "decision-frontmatter" for f in result.findings)
    assert not any(f.rule == "decisions-empty" for f in result.findings)


def test_audit_agents_map_target_outside_profiles_dir(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["agents"]["reviewer"] = "docs/reviewer.md"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    (layer / "docs" / "reviewer.md").write_text("# Reviewer\n\nNo frontmatter.\n")
    result = validate_layer(str(layer))
    assert any(
        f.rule == "profile-frontmatter" and f.path == "docs/reviewer.md" for f in result.findings
    )


def test_audit_index_check_rejects_unsupported_schema_version(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    write_index(str(layer), manifest)
    rel = layer / "docs" / "context-index.json"
    index = json.loads(rel.read_text())
    index["schemaVersion"] = "2.0"
    rel.write_text(json.dumps(index, indent=2) + "\n")
    result = check_index(str(layer), manifest)
    assert result.stale is True
    assert any(f.rule == "schema-version" for f in result.findings)


def test_audit_reordered_changelog_keys_not_violation(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    subprocess.run(["git", "init", "-q"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.email", "t@e.com"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.name", "T"], cwd=layer, check=True)
    subprocess.run(["git", "add", "-A"], cwd=layer, check=True)
    subprocess.run(["git", "commit", "-qm", "seed"], cwd=layer, check=True)
    rel = layer / "docs" / "context-changelog.json"
    changelog = json.loads(rel.read_text())
    changelog["entries"][0] = dict(reversed(list(changelog["entries"][0].items())))
    rel.write_text(json.dumps(changelog, indent=2) + "\n")
    result = check_changelog_append_only(str(layer), "docs/context-changelog.json")
    assert not any(f.rule == "changelog-append-only" for f in result.findings)


def test_audit_empty_root_path_no_bogus_warnings(tmp_path: Path) -> None:
    layer = _copy(FIXTURES / "valid-minimal-core", tmp_path)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["rootPath"] = ""
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    result = validate_layer(str(layer))
    assert not any(f.rule == "paths-outside-root" for f in result.findings)


def test_quality_generated_index_content_exact(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    result = write_index(str(layer), manifest)
    entries = [
        {k: v for k, v in e.items() if k not in ("lastModified", "contentHash")}
        for e in result.index["entries"]
    ]
    assert entries == [
        {
            "id": "adopt-leji",
            "path": "docs/decisions/0001-adopt-leji.md",
            "title": "Adopt the Leji context layer",
            "category": "decisions",
            "kind": "record",
            "date": "2026-06-10",
        },
        {
            "id": "glossary",
            "path": "docs/domain/glossary.md",
            "title": "Glossary",
            "category": "domain",
            "kind": "intent",
            "summary": "What invoice, credit note, and settlement mean at Acme.",
        },
        {
            "id": "system-invariants",
            "path": "docs/system/invariants.md",
            "title": "System Invariants",
            "category": "system",
            "kind": "intent",
            "summary": "Money handling, ledger append-only rule, service boundaries.",
            "freshness": {"reviewAfter": "2999-01-01"},
        },
    ]
    assert result.index["schemaVersion"] == "1.0"
    assert result.index["rootPath"] == "docs/"
    import re as _re

    for entry in result.index["entries"]:
        assert _re.fullmatch(r"sha256:[0-9a-f]{16}", entry["contentHash"])


# Line endings and the stored index. Every document below is written and read as bytes,
# never through a text mode, so a carriage return, or a byte that is not UTF-8, is
# written and compared as itself.
GLOSSARY = "docs/domain/glossary.md"
#: The hash the example's committed index holds for its glossary, written from LF.
GLOSSARY_HASH = "sha256:22d9bcc4fe0ce860"
GLOSSARY_SUMMARY = "What invoice, credit note, and settlement mean at Acme."


def _sha16(data: bytes) -> str:
    """A stored content hash's form: ``sha256:`` and the first sixteen hex digits."""
    return "sha256:" + hashlib.sha256(data).hexdigest()[:16]


def _read_doc(layer: Path, rel: str) -> bytes:
    return (layer / rel).read_bytes()


def _write_doc(layer: Path, rel: str, data: bytes) -> None:
    (layer / rel).parent.mkdir(parents=True, exist_ok=True)
    (layer / rel).write_bytes(data)


def _with_crlf(data: bytes) -> bytes:
    return data.replace(b"\n", b"\r\n")


def _read_stored_index(layer: Path) -> dict:
    return json.loads((layer / "docs" / "context-index.json").read_bytes())


def _write_stored_index(layer: Path, index: dict) -> None:
    (layer / "docs" / "context-index.json").write_bytes(
        (json.dumps(index, indent=2) + "\n").encode("utf-8")
    )


def _governed_with_crlf(layer: Path) -> None:
    """Every governed document rewritten with CRLF, as a checkout that converts line
    endings hands it back, while the stored index stays as it was written."""
    for entry in _read_stored_index(layer)["entries"]:
        _write_doc(layer, entry["path"], _with_crlf(_read_doc(layer, entry["path"])))


def _as_earlier_release_wrote(layer: Path) -> None:
    """A stored index with each entry's hash taken over its document's bytes exactly as
    they now stand, every other field as stored, as earlier releases wrote it."""
    index = _read_stored_index(layer)
    for entry in index["entries"]:
        entry["contentHash"] = _sha16(_read_doc(layer, entry["path"]))
    _write_stored_index(layer, index)


def _error_findings(findings: list) -> list:
    return [f for f in findings if f.severity == "error"]


def _content_hash_rows() -> list:
    g = (EXAMPLE / GLOSSARY).read_bytes()
    first_lf = g.index(b"\n")
    last_lf = g.rindex(b"\n")
    lone_cr = g.replace(b"Immutable once sent", b"Immutable\r once sent")
    trailing_cr = g[:last_lf] + b"\r" + g[last_lf + 1 :]
    return [
        pytest.param(g, GLOSSARY_HASH, False, id="an LF document"),
        pytest.param(_with_crlf(g), GLOSSARY_HASH, False, id="every LF as CRLF"),
        pytest.param(
            g[:first_lf] + b"\r" + g[first_lf:],
            GLOSSARY_HASH,
            False,
            id="only the first LF as CRLF",
        ),
        pytest.param(
            g[: first_lf + 1] + _with_crlf(g[first_lf + 1 :]),
            GLOSSARY_HASH,
            False,
            id="every LF but the first as CRLF",
        ),
        pytest.param(
            lone_cr, _sha16(lone_cr), True, id="a carriage return inside a line is hashed as it is"
        ),
        pytest.param(
            trailing_cr,
            _sha16(trailing_cr),
            True,
            id="a carriage return in place of the last LF is hashed as it is",
        ),
        pytest.param(
            g.replace(b"\n", b"\r\r\n"),
            _sha16(_with_crlf(g)),
            True,
            id="CR CR LF loses only the carriage return before the LF",
        ),
        pytest.param(
            _with_crlf(g) + b"\xff\xfe\r\n",
            _sha16(g + b"\xff\xfe\n"),
            False,
            id="bytes that are not UTF-8 are read by the same rule",
        ),
    ]


@pytest.mark.parametrize(("data", "want", "not_the_lf_hash"), _content_hash_rows())
def test_index_a_documents_content_hash_reads_each_crlf_as_lf_and_no_other_byte(
    tmp_path: Path, data: bytes, want: str, not_the_lf_hash: bool
) -> None:
    # The phrase is in one body line, once, so the carriage return put into it lands
    # inside a line and nowhere else.
    assert (EXAMPLE / GLOSSARY).read_bytes().count(b"Immutable once sent") == 1
    layer = _copy(EXAMPLE, tmp_path)
    _write_doc(layer, GLOSSARY, data)
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        # For bytes that are not valid UTF-8, this row asks the hash function itself, by
        # its first value, rather than reading the hash from a generated index.
        stored = _content_hash(str(layer), GLOSSARY)[0]
    else:
        result = generate_index(str(layer), load_manifest(str(layer)).manifest)
        stored = next(e for e in result.index["entries"] if e["path"] == GLOSSARY)["contentHash"]
    assert stored == want
    if not_the_lf_hash:
        assert stored != GLOSSARY_HASH


def _fields(index: dict) -> list:
    return sorted(
        ({k: e.get(k) for k in ("id", "path", "contentHash", "summary")} for e in index["entries"]),
        key=lambda e: e["path"],
    )


def _crlf_committed_index(layer: Path) -> None:
    _governed_with_crlf(layer)
    check = check_index(str(layer), load_manifest(str(layer)).manifest)
    assert check.stale is False
    assert _error_findings(check.findings) == []
    validated = validate_layer(str(layer)).findings
    assert [f for f in validated if f.rule == "index-stale"] == []
    assert _error_findings(validated) == []


def _crlf_earlier_index(layer: Path) -> None:
    _governed_with_crlf(layer)
    _as_earlier_release_wrote(layer)
    check = check_index(str(layer), load_manifest(str(layer)).manifest)
    assert check.stale is True
    stale = [f for f in check.findings if f.rule == "index-stale"]
    assert len(stale) == 1
    assert stale[0].message.endswith("(entry content drifted); run `leji index`"), stale[0].message


def _crlf_earlier_index_written_again(layer: Path) -> None:
    _governed_with_crlf(layer)
    _as_earlier_release_wrote(layer)
    manifest = load_manifest(str(layer)).manifest
    assert _error_findings(write_index(str(layer), manifest).findings) == []
    assert check_index(str(layer), manifest).stale is False
    assert _fields(_read_stored_index(layer)) == _fields(_read_stored_index(EXAMPLE))


def _crcrlf_against_earlier_crlf(layer: Path) -> None:
    _write_doc(layer, GLOSSARY, _with_crlf(_read_doc(layer, GLOSSARY)))
    _as_earlier_release_wrote(layer)
    before = _fields(_read_stored_index(layer))
    _write_doc(layer, GLOSSARY, _read_doc(layer, GLOSSARY).replace(b"\r\n", b"\r\r\n"))
    manifest = load_manifest(str(layer)).manifest
    assert check_index(str(layer), manifest).stale is False
    write_index(str(layer), manifest)
    assert _fields(_read_stored_index(layer)) == before


@pytest.mark.parametrize(
    "row",
    [
        pytest.param(
            _crlf_committed_index, id="every governed document with CRLF, the committed index"
        ),
        pytest.param(
            _crlf_earlier_index,
            id="the same documents, the stored index as an earlier release wrote it",
        ),
        pytest.param(_crlf_earlier_index_written_again, id="then the index written again"),
        pytest.param(
            _crcrlf_against_earlier_crlf,
            id="one document with CRLF in an earlier release's index,"
            " then CR CR LF in place of each CR LF",
        ),
    ],
)
def test_index_check_and_validate_governed_documents_with_crlf_are_current_against_an_index_written_from_lf(
    tmp_path: Path, row: Callable[[Path], None]
) -> None:
    row(_copy(EXAMPLE, tmp_path))


_Step = Callable[[Path], None]


def _steps(*all_steps: _Step) -> _Step:
    def run(layer: Path) -> None:
        for step in all_steps:
            step(layer)

    return run


def _add(rel: str, data: bytes) -> _Step:
    return lambda layer: _write_doc(layer, rel, data)


def _rewrite(rel: str, edit: Callable[[bytes], bytes]) -> _Step:
    return lambda layer: _write_doc(layer, rel, edit(_read_doc(layer, rel)))


def _mv(src: str, dst: str) -> _Step:
    def run(layer: Path) -> None:
        (layer / dst).parent.mkdir(parents=True, exist_ok=True)
        (layer / src).rename(layer / dst)

    return run


def _cp(src: str, dst: str) -> _Step:
    return lambda layer: shutil.copyfile(layer / src, layer / dst)


def _rm(rel: str) -> _Step:
    return lambda layer: (layer / rel).unlink()


def _indexed(layer: Path) -> None:
    result = write_index(str(layer), load_manifest(str(layer)).manifest)
    assert _error_findings(result.findings) == []


def _stored_summary(rel: str, summary: str) -> _Step:
    def run(layer: Path) -> None:
        index = _read_stored_index(layer)
        next(e for e in index["entries"] if e["path"] == rel)["summary"] = summary
        _write_stored_index(layer, index)

    return run


def _governed_with_lf(layer: Path) -> None:
    for entry in _read_stored_index(layer)["entries"]:
        _write_doc(layer, entry["path"], _read_doc(layer, entry["path"]).replace(b"\r\n", b"\n"))


def _glossary_without_summary(frontmatter_id: bool) -> _Step:
    # The glossary's frontmatter holds only its summary, so the stored entry is left the
    # one place that summary is kept.
    def edit(data: bytes) -> bytes:
        out = re.sub(
            rb"^---\nsummary: [^\n]*\n---\n\n",
            b"---\nid: glossary\n---\n\n" if frontmatter_id else b"",
            data,
            count=1,
        )
        assert out != data
        return out

    return _rewrite(GLOSSARY, edit)


def _domain(name: str) -> str:
    return f"docs/domain/{name}"


def _system(name: str) -> str:
    return f"docs/system/{name}"


def _carry_rows() -> list:
    text = b"# Same text\n\nOne line.\n"
    text_crlf = _with_crlf(text)
    text_cr_cr_lf = text.replace(b"\n", b"\r\r\n")
    text_mixed = text.replace(b"\n", b"\r\n", 1)
    other = b"# Other text\n"
    kept = b"# Kept text\n\nA document kept at its own path.\n"
    held = "Held in the index only."
    terms = _domain("terms.md")
    alpha, beta, gamma, delta = (
        _domain(n) for n in ("alpha.md", "beta.md", "gamma.md", "delta.md")
    )
    twins = _steps(_add(alpha, text), _add(beta, text), _indexed)
    crlf_twin_earlier = _steps(
        _add(alpha, text), _add(beta, text_crlf), _indexed, _as_earlier_release_wrote
    )
    crlf_twin_indexed = _steps(_add(alpha, text), _add(beta, text_crlf), _indexed)
    rows: list[dict] = [
        {
            "label": "an LF document renamed, the committed index",
            "change": _mv(GLOSSARY, terms),
            "ids": {terms: "glossary"},
            "vanished": [],
        },
        {
            "label": "a CRLF document renamed, the committed index written from LF",
            "before": _governed_with_crlf,
            "change": _mv(GLOSSARY, terms),
            "ids": {terms: "glossary"},
            "vanished": [],
        },
        {
            "label": "a CRLF document renamed, an earlier release's index of it",
            "before": _steps(_governed_with_crlf, _as_earlier_release_wrote),
            "change": _mv(GLOSSARY, terms),
            "ids": {terms: "glossary"},
            "summaries": {terms: GLOSSARY_SUMMARY},
            "vanished": [],
        },
        {
            "label": "an earlier release's index of CRLF documents met on an LF checkout",
            "before": _steps(_governed_with_crlf, _as_earlier_release_wrote, _governed_with_lf),
            "change": _mv(GLOSSARY, terms),
            "ids": {terms: "terms"},
            "vanished": ["glossary"],
        },
        {
            "label": "a summary held only in the stored index is carried",
            "before": _steps(
                _glossary_without_summary(False), _governed_with_crlf, _as_earlier_release_wrote
            ),
            "change": _mv(GLOSSARY, terms),
            "ids": {terms: "glossary"},
            "summaries": {terms: GLOSSARY_SUMMARY},
        },
        {
            "label": "a summary held only in the stored index is carried beside a frontmatter id",
            "before": _steps(
                _glossary_without_summary(True), _governed_with_crlf, _as_earlier_release_wrote
            ),
            "change": _mv(GLOSSARY, terms),
            "ids": {terms: "glossary"},
            "summaries": {terms: GLOSSARY_SUMMARY},
        },
        {
            "label": "a CRLF document renamed while its LF twin stays, an earlier release's index",
            "before": crlf_twin_earlier,
            "change": _mv(beta, gamma),
            "ids": {gamma: "beta", alpha: "alpha"},
            "vanished": [],
            "errors": [],
        },
        {
            "label": "a CRLF document renamed and its LF twin removed, an earlier release's index",
            "before": crlf_twin_earlier,
            "change": _steps(_rm(alpha), _mv(beta, gamma)),
            "ids": {gamma: "gamma"},
            "vanished": ["alpha", "beta"],
        },
        {
            "label": "an LF document and its CRLF twin both renamed, an earlier release's index",
            "before": crlf_twin_earlier,
            "change": _steps(_mv(alpha, gamma), _mv(beta, delta)),
            "ids": {gamma: "alpha", delta: "delta"},
            "vanished": ["beta"],
        },
        {
            "label": "a mixed document a checkout rewrote all in CRLF, renamed, its LF twin removed",
            "before": _steps(
                _add(alpha, text),
                _add(beta, text_mixed),
                _indexed,
                _as_earlier_release_wrote,
                _stored_summary(alpha, held),
            ),
            "change": _steps(
                _rewrite(beta, lambda data: re.sub(rb"\r?\n", b"\r\n", data)),
                _rm(alpha),
                _mv(beta, gamma),
            ),
            "ids": {gamma: "alpha"},
            "summaries": {gamma: held},
            "vanished": ["beta"],
        },
        {
            "label": "an LF document renamed while its CRLF twin stays, indexed by this release",
            "before": crlf_twin_indexed,
            "change": _mv(alpha, gamma),
            "ids": {gamma: "alpha"},
            "vanished": [],
        },
        {
            "label": "an LF document removed and its CRLF twin renamed, indexed by this release",
            "before": crlf_twin_indexed,
            "change": _steps(_rm(alpha), _mv(beta, gamma)),
            "ids": {gamma: "gamma"},
            "vanished": ["alpha", "beta"],
        },
        {
            "label": "a CR CR LF document removed and its CRLF twin renamed, indexed by this release",
            "before": _steps(_add(alpha, text_crlf), _add(beta, text_cr_cr_lf), _indexed),
            "change": _steps(_rm(beta), _mv(alpha, gamma)),
            "ids": {gamma: "gamma"},
            "vanished": ["alpha", "beta"],
        },
        {
            "label": (
                "a CRLF document renamed, its CRLF and LF twins removed, an earlier release's index"
            ),
            "before": _steps(
                _add(alpha, text),
                _add(beta, text_crlf),
                _add(_domain("beta-two.md"), text_crlf),
                _indexed,
                _as_earlier_release_wrote,
            ),
            "change": _steps(_rm(alpha), _rm(_domain("beta-two.md")), _mv(beta, gamma)),
            "ids": {gamma: "gamma"},
            "vanished": ["alpha", "beta", "beta-two"],
        },
        {
            "label": "CR CR LF in place of the CR LF an earlier release hashed, and a rename",
            "before": _steps(
                _glossary_without_summary(False),
                _rewrite(GLOSSARY, _with_crlf),
                _as_earlier_release_wrote,
            ),
            "change": _steps(
                _rewrite(GLOSSARY, lambda data: data.replace(b"\r\n", b"\r\r\n")),
                _mv(GLOSSARY, terms),
            ),
            "ids": {terms: "glossary"},
            "summaries": {terms: GLOSSARY_SUMMARY},
            "vanished": [],
        },
        {
            "label": "CR LF in place of the CR CR LF this release hashed, and a rename",
            "before": _steps(_add(delta, text_cr_cr_lf), _indexed, _stored_summary(delta, held)),
            "change": _steps(
                _rewrite(delta, lambda data: data.replace(b"\r\r\n", b"\r\n")),
                _mv(delta, gamma),
            ),
            "ids": {gamma: "delta"},
            "summaries": {gamma: held},
            "vanished": [],
        },
        {
            "label": "a renamed document not carried falls back to a file name with no letter or digit",
            "before": _steps(_add(alpha, text), _indexed),
            "change": _steps(_mv(alpha, _domain("中文.md")), _add(_domain("copy.md"), text_crlf)),
            "ids": {_domain("copy.md"): "copy"},
            "vanished": ["alpha"],
            "errors": [f'id-pattern {_domain("中文.md")}: derived id "" is not lowercase-hyphen'],
        },
        {
            "label": "a copy beside its original gets its own id",
            "change": _cp(GLOSSARY, terms),
            "ids": {GLOSSARY: "glossary", terms: "terms"},
            "vanished": [],
            "errors": [],
        },
        {
            "label": "a document moved and copied gives both new paths fresh ids",
            "change": _steps(_mv(GLOSSARY, terms), _cp(terms, _domain("terms-copy.md"))),
            "ids": {terms: "terms", _domain("terms-copy.md"): "terms-copy"},
            "vanished": ["glossary"],
            "errors": [],
        },
        {
            "label": (
                "a new document of the moved one's old file name, visited first,"
                " steps around the carried id"
            ),
            "change": _steps(
                _mv(GLOSSARY, _system("zeta.md")), _add(_system("glossary.md"), other)
            ),
            "ids": {_system("zeta.md"): "glossary", _system("glossary.md"): "system-glossary"},
            "summaries": {_system("zeta.md"): GLOSSARY_SUMMARY},
            "errors": [],
        },
        {
            "label": (
                "a new document of the moved one's old file name, visited after it,"
                " gets the same id"
            ),
            "change": _steps(_mv(GLOSSARY, _domain("a.md")), _add(_system("glossary.md"), other)),
            "ids": {_domain("a.md"): "glossary", _system("glossary.md"): "system-glossary"},
            "errors": [],
        },
        {
            "label": "byte-identical twins, one renamed while the other stays",
            "before": twins,
            "change": _mv(beta, gamma),
            "ids": {gamma: "beta", alpha: "alpha"},
            "vanished": [],
        },
        {
            "label": "byte-identical twins, both renamed",
            "before": twins,
            "change": _steps(_mv(alpha, gamma), _mv(beta, delta)),
            "ids": {gamma: "gamma", delta: "delta"},
            "vanished": ["alpha", "beta"],
        },
        {
            "label": "byte-identical twins, one removed and the other renamed",
            "before": twins,
            "change": _steps(_rm(alpha), _mv(beta, gamma)),
            "ids": {gamma: "gamma"},
            "vanished": ["alpha", "beta"],
        },
        {
            "label": "a twin renamed and copied, the copy visited first",
            "before": twins,
            "change": _steps(_mv(beta, gamma), _cp(gamma, delta)),
            "ids": {alpha: "alpha", gamma: "gamma", delta: "delta"},
            "vanished": ["beta"],
            "errors": [],
        },
        {
            "label": "a twin renamed and copied, the copy visited after",
            "before": twins,
            "change": _steps(_mv(beta, gamma), _cp(gamma, _domain("zeta.md"))),
            "ids": {alpha: "alpha", gamma: "gamma", _domain("zeta.md"): "zeta"},
            "vanished": ["beta"],
            "errors": [],
        },
        {
            "label": "a twin renamed beside a new document of its old file name, visited first",
            "before": twins,
            "change": _steps(_mv(beta, _system("zeta.md")), _add(_system("beta.md"), other)),
            "ids": {_system("zeta.md"): "beta", _system("beta.md"): "system-beta"},
            "vanished": [],
            "errors": [],
        },
        {
            "label": "a twin renamed beside a new document of its old file name, visited after it",
            "before": twins,
            "change": _steps(_mv(beta, _domain("a.md")), _add(_system("beta.md"), other)),
            "ids": {_domain("a.md"): "beta", _system("beta.md"): "system-beta"},
            "vanished": [],
            "errors": [],
        },
        {
            "label": (
                "a carried id that another document declares in its frontmatter still stops the run"
            ),
            "before": twins,
            "change": _steps(
                _mv(beta, gamma), _add(_system("new.md"), b"---\nid: beta\n---\n\n# New\n")
            ),
            "errors": [
                f'id-duplicate {_system("new.md")}: index id "beta" already used by {gamma}'
            ],
        },
        {
            "label": (
                "a twin renamed beside a new document of its old file name,"
                " the prefixed id kept by a document visited later"
            ),
            "before": _steps(
                _add(alpha, text),
                _add(beta, text),
                _add(_system("beta.md"), kept),
                _indexed,
                _mv(_system("beta.md"), _system("zeta.md")),
                _indexed,
            ),
            "change": _steps(_mv(beta, gamma), _add(_system("beta.md"), other)),
            "ids": {
                gamma: "beta",
                _system("beta.md"): "system-beta-2",
                _system("zeta.md"): "system-beta",
            },
            "vanished": [],
            "errors": [],
        },
        {
            "label": (
                "a twin moved beside a new document of its old file name, visited first,"
                " the prefixed id kept by a document visited later"
            ),
            "before": _steps(
                _add(alpha, text), _add(beta, text), _add(_system("system-beta.md"), kept), _indexed
            ),
            "change": _steps(_mv(beta, _system("zeta.md")), _add(_system("beta.md"), other)),
            "ids": {
                _system("zeta.md"): "beta",
                _system("beta.md"): "system-beta-2",
                _system("system-beta.md"): "system-beta",
            },
            "errors": [],
        },
        {
            "label": (
                "a twin moved beside a new document of its old file name, visited first,"
                " the prefixed id declared by a document visited later"
            ),
            "before": twins,
            "change": _steps(
                _mv(beta, _system("zeta.md")),
                _add(_system("system-beta.md"), b"---\nid: system-beta\n---\n\n" + kept),
                _add(_system("beta.md"), other),
            ),
            "ids": {
                _system("zeta.md"): "beta",
                _system("beta.md"): "system-beta-2",
                _system("system-beta.md"): "system-beta",
            },
            "errors": [],
        },
        {
            "label": (
                "a new document whose file-name id another document keeps at its stored path,"
                " visited first"
            ),
            "before": _steps(_mv(GLOSSARY, _system("zeta.md")), _indexed),
            "change": _add(_system("glossary.md"), other),
            "ids": {_system("glossary.md"): "system-glossary", _system("zeta.md"): "glossary"},
            "summaries": {_system("zeta.md"): GLOSSARY_SUMMARY},
            "errors": [],
        },
        {
            "label": (
                "a new document whose file-name id another document keeps at its stored path,"
                " visited after it"
            ),
            "before": _steps(_mv(GLOSSARY, _domain("a.md")), _indexed),
            "change": _add(_system("glossary.md"), other),
            "ids": {_domain("a.md"): "glossary", _system("glossary.md"): "system-glossary"},
        },
        {
            "label": (
                "a new document whose file-name id another document declares in its frontmatter,"
                " visited first"
            ),
            "change": _steps(
                _add(_system("alpha.md"), other),
                _add(_system("zeta.md"), b"---\nid: alpha\n---\n\n" + kept),
            ),
            "ids": {_system("alpha.md"): "system-alpha", _system("zeta.md"): "alpha"},
            "errors": [],
        },
        {
            "label": (
                "a new document whose file-name id another document declares in its frontmatter,"
                " visited after it"
            ),
            "change": _steps(
                _add(_domain("zeta.md"), b"---\nid: alpha\n---\n\n" + kept),
                _add(_system("alpha.md"), other),
            ),
            "ids": {_domain("zeta.md"): "alpha", _system("alpha.md"): "system-alpha"},
        },
    ]
    return [pytest.param(row, id=row["label"]) for row in rows]


@pytest.mark.parametrize("row", _carry_rows())
def test_index_a_moved_document_keeps_its_id_when_its_content_is_unchanged_line_endings_aside_and_the_move_is_unambiguous(
    tmp_path: Path, row: dict
) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    if "before" in row:
        row["before"](layer)
    row["change"](layer)
    result = generate_index(str(layer), load_manifest(str(layer)).manifest)
    by_path = {e["path"]: e for e in result.index["entries"]}
    if "ids" in row:
        assert {rel: by_path.get(rel, {}).get("id") for rel in row["ids"]} == row["ids"]
    if "summaries" in row:
        got = {rel: by_path.get(rel, {}).get("summary") for rel in row["summaries"]}
        assert got == row["summaries"]
    if "vanished" in row:
        named = sorted(
            m.group(1)
            for f in result.findings
            if f.rule == "id-vanished" and (m := re.match(r'stored id "([^"]*)"', f.message))
        )
        assert named == row["vanished"]
    if "errors" in row:
        got_errors = [f"{f.rule} {f.path}: {f.message}" for f in _error_findings(result.findings)]
        assert got_errors == row["errors"]


def test_quality_duplicate_decision_ids_reported(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "decisions" / "0002-duplicate.md").write_text(
        "---\nid: adopt-leji\ntitle: Duplicate\nstatus: accepted\ndate: 2026-06-12\n---\n\n# Duplicate\n",
        encoding="utf-8",
    )
    result = validate_layer(str(layer))
    assert any(
        f.rule == "id-duplicate" and f.path == "docs/decisions/0002-duplicate.md"
        for f in result.findings
    )


def test_quality_duplicate_frontmatter_ids_across_index_docs(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "domain" / "extra.md").write_text(
        "---\nid: glossary\n---\n\n# Extra\n", encoding="utf-8"
    )
    manifest = load_manifest(str(layer)).manifest
    result = write_index(str(layer), manifest)
    assert any(f.rule == "id-duplicate" for f in result.findings)


def test_quality_governed_layer_verifies_governed(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    # A committed baseline: append-only discipline compares against HEAD, so an
    # uncommitted tree correctly reports unverified rather than passing.
    for args in (["add", "-A"], ["commit", "-qm", "baseline"]):
        subprocess.run(["git", *args], cwd=str(layer), check=True)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["conformance"]["claimedLevel"] = "governed"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    write_index(str(layer), manifest)
    result = conformance_report(str(layer))
    assert result.verified_level == "governed"
    assert result.findings == []
    manual = [i.id for i in result.items if i.status == "manual"]
    assert "review-gate" in manual and "ci-validates" in manual


def test_quality_pinned_unhydrated_mount_passes_sibling_mounts(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["conformance"]["claimedLevel"] = "federated"
    manifest["federation"] = {
        "mounts": [
            {
                "name": "product",
                "source": "https://github.com/acme/product-context",
                "pin": "a" * 40,
                "owner": {"name": "Jo"},
                "categories": ["domain"],
                "topics": ["billing"],
            }
        ]
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    write_index(str(layer), manifest)
    result = conformance_report(str(layer))
    # Declaration completeness passes; the mount being unhydrated here is honest
    # degraded availability (a validate warning), never a failed federated claim.
    assert next(i for i in result.items if i.id == "sibling-mounts").status == "pass"
    assert next(i for i in result.items if i.id == "mount-routing").status == "pass"
    validation = validate_layer(str(layer))
    assert any(
        f.rule == "mount-unavailable" and f.severity == "warning" for f in validation.findings
    )


def test_quality_duplicate_yaml_keys_invalid(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "agents" / "dup.md").write_text(
        "---\nid: dup\nid: dup2\nname: D\nrole: d\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - always\n---\n\n# D\n",
        encoding="utf-8",
    )
    result = validate_layer(str(layer))
    assert any(
        f.rule == "profile-frontmatter" and f.path == "docs/agents/dup.md" for f in result.findings
    )


def _git_seed_example(tmp_path: Path) -> Path:
    layer = _copy(EXAMPLE, tmp_path)
    subprocess.run(["git", "init", "-q"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.email", "t@e.com"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.name", "T"], cwd=layer, check=True)
    subprocess.run(["git", "add", "-A"], cwd=layer, check=True)
    subprocess.run(["git", "commit", "-qm", "seed"], cwd=layer, check=True)
    return layer


def test_compaction_with_marker_passes(tmp_path: Path) -> None:
    layer = _git_seed_example(tmp_path)
    rel = layer / "docs" / "context-changelog.json"
    changelog = json.loads(rel.read_text())
    dropped = changelog["entries"].pop(0)
    changelog["entries"].append(
        {
            "id": "compact-2026-06",
            "date": "2026-06-12",
            "type": "compaction",
            "summary": "Compacted the oldest entry; full record in git history.",
            "paths": ["docs/context-changelog.json"],
            "compacted": {"entries": 1, "firstId": dropped["id"], "lastId": dropped["id"]},
        }
    )
    rel.write_text(json.dumps(changelog, indent=2) + "\n", encoding="utf-8")
    result = check_changelog_append_only(str(layer), "docs/context-changelog.json")
    assert [f for f in result.findings if f.severity == "error"] == []
    assert result.verified is True


def test_compaction_without_marker_fails(tmp_path: Path) -> None:
    layer = _git_seed_example(tmp_path)
    rel = layer / "docs" / "context-changelog.json"
    changelog = json.loads(rel.read_text())
    changelog["entries"].pop(0)
    rel.write_text(json.dumps(changelog, indent=2) + "\n", encoding="utf-8")
    result = check_changelog_append_only(str(layer), "docs/context-changelog.json")
    assert any(
        f.rule == "changelog-append-only" and "without a compaction entry" in f.message
        for f in result.findings
    )


def test_compaction_to_empty_fails(tmp_path: Path) -> None:
    layer = _git_seed_example(tmp_path)
    rel = layer / "docs" / "context-changelog.json"
    changelog = json.loads(rel.read_text())
    changelog["entries"] = []
    rel.write_text(json.dumps(changelog, indent=2) + "\n", encoding="utf-8")
    result = check_changelog_append_only(str(layer), "docs/context-changelog.json")
    assert any(
        f.rule == "changelog-append-only" and "compacted to empty" in f.message
        for f in result.findings
    )


def test_changelog_array_reordering_not_violation(tmp_path: Path) -> None:
    # Discipline is id-keyed by canonical (date, id) order, not array position:
    # reversing the entries array is not an append-only violation.
    layer = _git_seed_example(tmp_path)
    rel = layer / "docs" / "context-changelog.json"
    changelog = json.loads(rel.read_text())
    changelog["entries"] = list(reversed(changelog["entries"]))
    rel.write_text(json.dumps(changelog, indent=2) + "\n", encoding="utf-8")
    result = check_changelog_append_only(str(layer), "docs/context-changelog.json")
    assert not any(f.rule == "changelog-append-only" for f in result.findings)
    assert result.verified is True


def test_changelog_remove_newest_entry_fails(tmp_path: Path) -> None:
    # Removing a non-oldest (newest) entry is forbidden even if a compaction
    # marker is present: only the oldest end may be compacted.
    layer = _git_seed_example(tmp_path)
    rel = layer / "docs" / "context-changelog.json"
    changelog = json.loads(rel.read_text())
    # Drop the newest entry (thought-partner-profile, 2026-06-12), keep oldest.
    changelog["entries"] = [e for e in changelog["entries"] if e["id"] == "seed-layer"]
    rel.write_text(json.dumps(changelog, indent=2) + "\n", encoding="utf-8")
    result = check_changelog_append_only(str(layer), "docs/context-changelog.json")
    assert any(
        f.rule == "changelog-append-only" and "other than the oldest end" in f.message
        for f in result.findings
    )


def test_changelog_modifying_surviving_entry_fails(tmp_path: Path) -> None:
    layer = _git_seed_example(tmp_path)
    rel = layer / "docs" / "context-changelog.json"
    changelog = json.loads(rel.read_text())
    changelog["entries"][0]["summary"] = "Mutated summary after HEAD."
    rel.write_text(json.dumps(changelog, indent=2) + "\n", encoding="utf-8")
    result = check_changelog_append_only(str(layer), "docs/context-changelog.json")
    assert any(
        f.rule == "changelog-append-only" and "surviving entries are immutable" in f.message
        for f in result.findings
    )


def test_viewer_generates_viewer_and_sidebar(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    # drop the example's own overview so the seed runs
    (layer / "docs" / "overview.md").unlink(missing_ok=True)
    manifest = load_manifest(str(layer)).manifest
    result = generate_viewer(str(layer), manifest)
    assert result.written == [
        ".leji/viewer/index.html",
        ".leji/viewer/_sidebar.md",
        ".leji/viewer/assets/docsify-copy-code.min.js",
        ".leji/viewer/assets/docsify-mermaid.js",
        ".leji/viewer/assets/docsify-sidebar-collapse.min.css",
        ".leji/viewer/assets/docsify-sidebar-collapse.min.js",
        ".leji/viewer/assets/docsify.min.js",
        ".leji/viewer/assets/leji-logo.svg",
        ".leji/viewer/assets/mermaid.min.js",
        ".leji/viewer/assets/prism-bash.min.js",
        ".leji/viewer/assets/prism-json.min.js",
        ".leji/viewer/assets/prism-markdown.min.js",
        ".leji/viewer/assets/prism-typescript.min.js",
        ".leji/viewer/assets/roboto-mono-400-latin-ext.woff2",
        ".leji/viewer/assets/roboto-mono-400-latin.woff2",
        ".leji/viewer/assets/roboto-mono-400-vietnamese.woff2",
        ".leji/viewer/assets/search.min.js",
        ".leji/viewer/assets/source-sans-pro-300-latin-ext.woff2",
        ".leji/viewer/assets/source-sans-pro-300-latin.woff2",
        ".leji/viewer/assets/source-sans-pro-300-vietnamese.woff2",
        ".leji/viewer/assets/source-sans-pro-400-latin-ext.woff2",
        ".leji/viewer/assets/source-sans-pro-400-latin.woff2",
        ".leji/viewer/assets/source-sans-pro-400-vietnamese.woff2",
        ".leji/viewer/assets/source-sans-pro-600-latin-ext.woff2",
        ".leji/viewer/assets/source-sans-pro-600-latin.woff2",
        ".leji/viewer/assets/source-sans-pro-600-vietnamese.woff2",
        ".leji/viewer/assets/third-party-licenses.txt",
        ".leji/viewer/assets/viewer-boot.js",
        ".leji/viewer/assets/vue-dark.css",
        ".leji/viewer/assets/vue.css",
        ".leji/viewer/assets/zoom-image.min.js",
        "docs/overview.md",
        ".leji/viewer/_manifest.md",
        ".leji/viewer/_decisions.md",
        ".leji/viewer/_routes.json",
        ".leji/viewer/_404.md",
    ]
    viewer = layer / ".leji" / "viewer"
    html = (viewer / "index.html").read_text()
    # The layer name is baked into the JSON config and the document title.
    assert "acme-billing-context" in html
    assert "<title>acme-billing-context</title>" in html
    assert '"homepage":"overview.md"' in html
    # Default theming: the Leji mark (in the name HTML, served relative to the page
    # so basePath does not break it) and the brand green, with the mermaid node-text
    # color the SDK computed for it (dark, at 5.14:1 against the accent).
    assert "/assets/leji-logo.svg" in html
    assert '"themeColor":"#009F71"' in html
    assert '"lejiMermaidTextColor":"#1a1a1a"' in html
    assert (viewer / "assets" / "leji-logo.svg").is_file()
    # A configured accent is computed over too, not just the default: a dark accent
    # flips the mermaid node text to white, end to end through the generator.
    dark_layer = _copy(EXAMPLE, tmp_path / "dark")
    dark_manifest = load_manifest(str(dark_layer)).manifest
    dark_manifest["viewer"] = {"theme": {"primary": "#164E42"}}
    generate_viewer(str(dark_layer), dark_manifest)
    dark_html = (dark_layer / ".leji" / "viewer" / "index.html").read_text()
    assert '"themeColor":"#164E42"' in dark_html
    assert '"lejiMermaidTextColor":"#ffffff"' in dark_html
    # Mermaid is on by default: the two scripts + their assets are present.
    assert "assets/mermaid.min.js" in html
    assert "assets/docsify-mermaid.js" in html
    assert (viewer / "assets" / "mermaid.min.js").is_file()
    # The frontmatter hook moved to a vendored boot script; index.html references
    # it, and the copied boot.js carries the stripFrontmatter hook + content mount.
    assert "viewer-boot.js" in html
    boot_js = (viewer / "assets" / "viewer-boot.js").read_text()
    assert "stripFrontmatter" in boot_js
    # The content mount is the SDK's value, carried in the config block; the boot
    # script routes from it instead of hardcoding a root, which is what lets the
    # export flavor be relative.
    assert "basePath: lejiContentBase" in boot_js
    assert '"basePath":"/content/"' in html, "the served flavor mounts content at the app root"
    # Vendored assets (core + theme + search/collapse plugins) are copied locally;
    # no remote CDN, PROVENANCE not shipped.
    assert (viewer / "assets" / "docsify.min.js").is_file()
    assert (viewer / "assets" / "vue.css").is_file()
    assert (viewer / "assets" / "search.min.js").is_file()
    assert (viewer / "assets" / "docsify-sidebar-collapse.min.js").is_file()
    assert not (viewer / "assets" / "PROVENANCE.txt").exists()
    sidebar = (viewer / "_sidebar.md").read_text()
    assert sidebar == (
        "- [🤖 Boot profile](/boot-profile.md)\n"
        "- [📄 Manifest](/_manifest.md)\n"
        "\n"
        "---\n"
        "\n"
        "- **🤖 Agents**\n"
        "  - [Agent Core](/agents/core.md)\n"
        "  - [Thought Partner (Codex)](/agents/thought-partner.md)\n"
        "- **📖 Domain**\n"
        "  - [Glossary](/domain/glossary.md)\n"
        "- **⚙️ System**\n"
        "  - [Invariants](/system/invariants.md)\n"
        "- **🧭 Decisions**\n"
        "  - [Decisions index](/_decisions.md)\n"
        "  - [0001. Adopt the Leji context layer](/decisions/0001-adopt-leji.md)\n"
    )
    generate_viewer(str(layer), manifest)
    assert (viewer / "_sidebar.md").read_text() == sidebar


def test_viewer_brand_config(tmp_path: Path) -> None:
    # Brand config (logo, primary color, title, favicon, pins) flows into the viewer.
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {
        "logo": "assets/brand.svg",
        "theme": {"primary": "#FF6600"},
        "title": "Acme Billing",
        "favicon": "assets/icon.svg",
        "pins": ["docs/domain/glossary.md", "docs/nope.md"],
    }
    result = generate_viewer(str(layer), manifest)
    viewer = layer / ".leji" / "viewer"
    html = (viewer / "index.html").read_text()
    # A relative logo path is served from the content mount; absolute/url is used as-is.
    assert "/content/assets/brand.svg" in html
    assert '"themeColor":"#FF6600"' in html
    # viewer.title drives the page title; the favicon resolves under /content/.
    assert "<title>Acme Billing</title>" in html
    assert 'href="/content/assets/icon.svg"' in html
    sidebar = (viewer / "_sidebar.md").read_text()
    top = sidebar.split("---")[0]
    # The pinned page renders in the top zone.
    assert "- [Glossary](/domain/glossary.md)" in top
    # A missing pin is surfaced, not silently dropped.
    assert any(f.rule == "viewer-pin-missing" and f.path == "docs/nope.md" for f in result.findings)


def test_viewer_path_forms_and_missing_homepage_warns(tmp_path: Path) -> None:
    # Homepage, favicon, and pins accept repo-relative and root-relative forms.
    layer = _copy(EXAMPLE, tmp_path)
    (layer / "docs" / "HOME.md").write_text("# Home\n")
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {
        "mermaid": False,
        "homepage": "docs/HOME.md",  # repo-relative: normalized to HOME.md
        "favicon": "docs/HOME.md",  # repo-relative: content URL must not double the root
        "pins": ["domain/glossary.md"],  # rootPath-relative pin (canonical form is repo-relative)
    }
    result = generate_viewer(str(layer), manifest)
    assert not any(f.rule == "viewer-path-missing" for f in result.findings)
    html = (layer / ".leji" / "viewer" / "index.html").read_text()
    assert '"homepage":"HOME.md"' in html
    assert "/content/HOME.md" in html
    sidebar = (layer / ".leji" / "viewer" / "_sidebar.md").read_text()
    assert "](/domain/glossary.md)" in sidebar.split("---")[0]
    # An unresolvable homepage is kept as authored and warned about, never silent.
    manifest["viewer"] = {"mermaid": False, "homepage": "docs/NOPE.md"}
    bad = generate_viewer(str(layer), manifest)
    assert any(f.rule == "viewer-path-missing" for f in bad.findings)


def test_viewer_boot_pin_replaces_default_line(tmp_path: Path) -> None:
    # Pinning the boot profile replaces its default sidebar line with the pin's
    # own label and position (the team's to curate).
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {
        "mermaid": False,
        "pins": [{"path": "docs/boot-profile.md", "label": "🚀 Start here"}],
    }
    generate_viewer(str(layer), manifest)
    sidebar = (layer / ".leji" / "viewer" / "_sidebar.md").read_text()
    assert "🤖 Boot profile" not in sidebar
    assert "- [🚀 Start here](/boot-profile.md)" in sidebar


def test_viewer_build_sidebar_skips_out_of_root_boot_and_renders_plain_entries(
    tmp_path: Path,
) -> None:
    from leji.viewer_cmd import SidebarEntry, SidebarGroup, build_sidebar

    base = json.loads((EXAMPLE / "leji.json").read_text())
    # Boot profile outside rootPath: _relative_to_root returns None, so no boot line.
    manifest = {**base, "bootProfilePath": "README.md", "rootPath": "docs/"}
    sidebar = build_sidebar(
        manifest,
        [
            SidebarGroup(
                label="💰 Finance",
                entries=[
                    SidebarEntry(rel="domain/glossary.md", title="Glossary"),
                    SidebarEntry(rel="records/status.md", title="Status"),
                ],
            ),
            SidebarGroup(label="Empty group", entries=[]),
        ],
    )
    assert "Boot profile" not in sidebar
    # The group label is the index-file H1, verbatim, bold; entries render as
    # plain links.
    assert "- **💰 Finance**" in sidebar
    assert "  - [Glossary](/domain/glossary.md)" in sidebar
    # No record badges in the sidebar: kind and date are page-chip metadata now.
    assert "lj-rec" not in sidebar
    assert "Empty group" not in sidebar


def test_viewer_seeds_overview_with_empty_markers(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    # drop the example's own overview so the seed runs
    (layer / "docs" / "overview.md").unlink(missing_ok=True)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    overview = layer / "docs" / "overview.md"
    assert overview.is_file()
    text = overview.read_text()
    assert "# acme-billing-context" in text
    assert "<!-- leji:generated-map:start -->" in text
    # The map is derived from the index, so the seed carries the placement mark and one
    # line saying where the map comes from, never a copy of the map itself.
    between = text.split("<!-- leji:generated-map:start -->\n")[1].split(
        "\n<!-- leji:generated-map:end -->"
    )[0]
    assert between == "<!-- the layer map is rendered here by the viewer and by leji export -->"
    assert "```mermaid\nflowchart LR" not in text
    assert "this file is never rewritten" in text


def test_viewer_map_is_rendered_from_the_index_never_written_into_the_source(
    tmp_path: Path,
) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    # drop the example's own overview so the seed runs
    (layer / "docs" / "overview.md").unlink(missing_ok=True)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    overview = layer / "docs" / "overview.md"
    seeded = overview.read_bytes()
    # A second run over the same tree writes nothing: the seed happens once.
    generate_viewer(str(layer), manifest)
    assert overview.read_bytes() == seeded, "a second run leaves the seeded page byte-identical"
    # The owner rewrites the prose, keeps the markers, and leaves a stale map inside
    # them. Adding a document changes the counts the map would show.
    edited = (
        "# My own title\n\nHand-written intro.\n\n"
        "<!-- leji:generated-map:start -->\nstale\n<!-- leji:generated-map:end -->\n\n"
        "More prose.\n"
    )
    overview.write_text(edited)
    (layer / "docs" / "domain" / "pricing.md").write_text("# Pricing\n\nHow we price.\n")
    before = hashlib.sha256(overview.read_bytes()).hexdigest()
    result = generate_viewer(str(layer), manifest)
    assert hashlib.sha256(overview.read_bytes()).hexdigest() == before, (
        "a reindex that changes the map leaves overview.md byte-identical"
    )
    assert not any(f.rule == "overview-markers-missing" for f in result.findings)
    # The map exists at render time, from the same entries the run projected.
    rendered = render_overview(edited, manifest, result.index_entries)
    assert rendered.markers_found
    assert "# My own title" in rendered.text
    assert "More prose." in rendered.text
    assert "\nstale\n" not in rendered.text
    assert 'cat_domain["📖 Domain · 2 docs"]' in rendered.text
    assert (
        "```mermaid\n" + build_layer_map(manifest, result.index_entries) + "\n```"
    ) in rendered.text


def test_viewer_overview_without_markers_warns(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    overview = layer / "docs" / "overview.md"
    custom = "# Fully custom\n\nNo markers here at all.\n"
    overview.write_text(custom)
    result = generate_viewer(str(layer), manifest)
    assert overview.read_text() == custom
    assert any(
        f.rule == "overview-markers-missing"
        and f.severity == "warning"
        and f.message == "overview.md has no generated-map markers; the map is not rendered"
        for f in result.findings
    )
    # With nowhere to put it, the page renders as its own source bytes.
    assert render_overview(custom, manifest, result.index_entries) == (custom, False)


def test_viewer_mermaid_disabled(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {"mermaid": False}
    result = generate_viewer(str(layer), manifest)
    viewer = layer / ".leji" / "viewer"
    html = (viewer / "index.html").read_text()
    assert "mermaid.min.js" not in html
    assert "docsify-mermaid.js" not in html
    assert not (viewer / "assets" / "mermaid.min.js").exists()
    assert not any("mermaid" in w for w in result.written)
    # The non-mermaid polish plugins still ship.
    assert "docsify-copy-code.min.js" in html


def test_viewer_after_init(tmp_path: Path) -> None:
    from leji import init_layer

    init_layer(str(tmp_path), yes=True, name="demo-context")
    manifest = load_manifest(str(tmp_path)).manifest
    result = generate_viewer(str(tmp_path), manifest)
    assert result.entries == 5
    assert (tmp_path / ".leji" / "viewer" / "index.html").is_file()


def test_viewer_serve_localhost(tmp_path: Path) -> None:
    import threading
    import urllib.error
    import urllib.request

    from leji import serve_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    server = serve_viewer(str(layer), 0, manifest["rootPath"])
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def status(path: str) -> int:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}") as resp:
                return resp.status
        except urllib.error.HTTPError as err:
            return err.code

    try:
        # The viewer chrome is served at the web root, no redirect needed.
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/") as page:
            assert page.status == 200
            assert b"viewer-boot.js" in page.read()
        # Viewer assets are served from the root.
        assert status("/assets/docsify.min.js") == 200
        # The layer's markdown is mounted under /content/.
        assert status("/content/domain/glossary.md") == 200
        # The generated sidebar is served as if at the content root.
        assert status("/content/_sidebar.md") == 200
        # The internal .leji path is not reachable by a direct URL.
        assert status("/content/.leji/viewer/index.html") == 404
        # Path traversal is refused.
        assert status("/..%2f..%2fetc%2fpasswd") != 200
    finally:
        server.shutdown()


# --- link classes stay inside the router ---
# A relative link on a nested page used to be resolved by the browser against the
# server root, leaving the SPA for a URL the server has no route for. The fix has
# two halves: Docsify's relativePath routing (so a link resolves against the
# document carrying it, exactly as the same file reads on disk) and generated
# sidebar destinations emitted app-root absolute (exempt from that resolution).
# These pin both halves, plus the click paths and the not-found contract.


def _write_under(layer: Path, rel: str, text: str) -> None:
    """Write `rel` (forward-slashed, repo-relative) under `layer`, creating parents."""
    target = layer.joinpath(*rel.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


def _serve_on_free_port(layer: Path, root_rel: str) -> tuple[ThreadingHTTPServer, int]:
    """Serve `layer`'s viewer on a free loopback port, returning the running server
    and its port. The caller shuts the server down."""
    import threading

    from leji import serve_viewer

    server = serve_viewer(str(layer), 0, root_rel)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.server_address[1]


def _get(port: int, path: str) -> tuple[int, bytes]:
    """Fetch `path` from the loopback viewer, returning the status and body bytes."""
    conn = http.client.HTTPConnection("127.0.0.1", port)
    try:
        conn.request("GET", path)
        resp = conn.getresponse()
        return resp.status, resp.read()
    finally:
        conn.close()


def test_viewer_every_sidebar_destination_is_app_root_absolute(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    # One layer carrying every sidebar entry class at once: a pinned boot profile,
    # the always-pinned Manifest chrome, a user pin, grouped index entries, and
    # documents nested two directories deep in both the governed and browse zones.
    _write_under(layer, "docs/domain/billing/settlement/netting.md", "# Netting\n")
    _write_under(layer, "docs/notes/team/onboarding/day-one.md", "# Day one\n")
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {"pins": ["docs/boot-profile.md", "docs/domain/glossary.md"]}
    result = generate_viewer(str(layer), manifest)
    assert [f for f in result.findings if f.severity == "error"] == []
    sidebar = (layer / ".leji" / "viewer" / "_sidebar.md").read_text()
    # Each class is present, so the sweep below is not vacuous.
    for dest in (
        "/boot-profile.md",  # the pinned boot profile
        "/_manifest.md",  # generated Manifest chrome
        "/domain/glossary.md",  # a user pin in the top zone
        "/system/invariants.md",  # a grouped index entry
        "/domain/billing/settlement/netting.md",  # grouped, nested two deep
        "/notes/team/onboarding/day-one.md",  # browse zone, nested two deep
    ):
        assert f"]({dest})" in sidebar, dest
    # Every emitted destination, parsed rather than sampled: one bare rel anywhere
    # in the sidebar re-resolves against whatever nested route is current.
    dests = re.findall(r"\]\(([^)]*)\)", sidebar)
    assert len(dests) >= 6, "the matrix produced links to sweep"
    for dest in dests:
        assert dest.startswith("/"), dest


def test_viewer_md_link_dest_is_escaped_absolute_and_idempotent() -> None:
    from leji.viewer_cmd import _md_link_dest

    # These vectors are shared verbatim with the Node and Go SDKs
    # (test/units.test.ts, viewer_more_test.go): the three must agree byte for byte.
    vectors = [
        ("a.md", "/a.md"),
        ("dir/b.md", "/dir/b.md"),
        # Already absolute: `//...` would be a protocol-relative external URL to
        # Docsify.
        ("/a.md", "/a.md"),
        ("//a.md", "/a.md"),
        # Degenerate input passes through rather than becoming a bare `/`.
        ("", ""),
        ("a(b).md", r"/a\(b\).md"),
        ("(x).md", r"/\(x\).md"),
        (r"a\b.md", r"/a\\b.md"),
        # A bare CommonMark destination may hold neither an ASCII control
        # character nor a space: either ENDS it, so an unencoded one in a file
        # name (both are legal POSIX bytes) puts everything after it into the
        # page as markdown. Percent-encoded, uppercase hex, two digits, and they
        # still route.
        ("with space.md", "/with%20space.md"),
        ("a\nb.md", "/a%0Ab.md"),
        ("a\rb.md", "/a%0Db.md"),
        ("a\tb.md", "/a%09b.md"),
        ("a\u0000b.md", "/a%00b.md"),
        ("a\u007fb.md", "/a%7Fb.md"),
        # The two neutralizations compose: the space encoded, the paren escaped.
        ("a (b).md", r"/a%20\(b\).md"),
        # Injection vector in full: the newline cannot close the destination, so
        # the forged row never becomes a row.
        (
            "x.md)\n| forged | row |\n[y](z.md",
            r"/x.md\)%0A|%20forged%20|%20row%20|%0A[y]\(z.md",
        ),
    ]
    for src, want in vectors:
        assert _md_link_dest(src) == want, src


def test_viewer_serves_a_document_byte_identical_whatever_links_it_carries(
    tmp_path: Path,
) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    # One instance of every link class a real document mixes. Routing is config plus
    # the generated sidebar, never a transform over the author's markdown, so the
    # served bytes are the file's. How an image path resolves under relativePath is
    # out of scope here and is deliberately not asserted.
    body = (
        "# Links\n"
        "\n"
        "- [parent](../target.md)\n"
        "- [sibling](sibling.md)\n"
        "- [root](/root-target.md)\n"
        "- [fragment](#fragment)\n"
        "- [doc fragment](target.md#fragment)\n"
        "- [query](target.md?q=1)\n"
        "- [external](https://leji.org/spec)\n"
        "\n"
        "![x](assets/x.svg)\n"
        "\n"
        '<img src="assets/x.svg">\n'
    )
    _write_under(layer, "docs/notes/deep/links.md", body)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        status, served = _get(port, "/content/notes/deep/links.md")
        assert status == 200
        # The viewer never rewrites document markdown.
        assert served == (layer / "docs" / "notes" / "deep" / "links.md").read_bytes()
    finally:
        server.shutdown()


def test_viewer_routing_config_ships_in_the_served_and_built_boot_script(
    tmp_path: Path,
) -> None:
    from leji import build_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)

    # Both settings live in the boot script's static overlay, not the injected JSON
    # config block, so the assertion is on the asset text.
    def assert_routing(boot: str, where: str) -> None:
        assert re.search(r"relativePath:\s*true", boot), f"relativePath is on ({where})"
        assert re.search(r"notFoundPage:\s*'_404\.md'", boot), (
            f"notFoundPage names the generated page ({where})"
        )

    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        status, asset = _get(port, "/assets/viewer-boot.js")
        assert status == 200
        assert_routing(asset.decode(), "served")
    finally:
        server.shutdown()
    build_viewer(str(layer), manifest, "out")
    assert_routing((layer / "out" / "assets" / "viewer-boot.js").read_text(), "built")


def _resolve_route(from_rel: str, dest: str) -> str:
    """Resolve a markdown destination the way Docsify's relativePath routing does:
    against the linking document's own directory, except a leading-slash
    destination, which is app-root (content-root) absolute."""
    if dest.startswith("/"):
        return dest[1:]
    return posixpath.normpath(posixpath.join(posixpath.dirname(from_rel), dest))


def test_viewer_nested_page_links_resolve_to_documents_the_server_has(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    _write_under(layer, "docs/practice/feature-workflow.md", "# Feature workflow\n")
    _write_under(layer, "docs/work/spec.md", "# Spec\n")
    _write_under(
        layer,
        "docs/work/README.md",
        (
            "# Work\n"
            "\n"
            "- [workflow](../practice/feature-workflow.md)\n"
            "- [spec](spec.md)\n"
            "- [glossary](/domain/glossary.md)\n"
        ),
    )
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        for dest in ("../practice/feature-workflow.md", "spec.md", "/domain/glossary.md"):
            target = _resolve_route("work/README.md", dest)
            assert _get(port, f"/content/{target}")[0] == 200, dest
        # The pre-fix escape: the same `../` destination resolved against the server
        # root instead of the router. The server has no such route, which is exactly
        # why the link must stay in-app.
        assert _get(port, "/practice/feature-workflow.md")[0] == 404
    finally:
        server.shutdown()


#: The generated not-found page, byte for byte: identical in every SDK.
NOT_FOUND_BYTES = (
    b"# Not found\n\nThis context layer has no page at this address. The sidebar lists the"
    b" pages this context layer has, and the search box finds one by its text.\n\n"
    b"[Back to the start page](/)\n"
)


def test_viewer_generated_404_page_has_the_fixed_bytes_and_is_served(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    result = generate_viewer(str(layer), manifest)
    viewer = layer / ".leji" / "viewer"
    # The page the boot script renders for a route the route list does not name, and
    # the page Docsify's own not-found fallback fetches when the list cannot be read
    # (pinned by the routing config test above). That the browser never requests the
    # missing document is verified at the browser level, not here.
    assert (viewer / "_404.md").read_bytes() == NOT_FOUND_BYTES
    assert ".leji/viewer/_404.md" in result.written
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        assert _get(port, "/content/_404.md") == (200, NOT_FOUND_BYTES)
        # The server still answers a missing document with a 404.
        assert _get(port, "/content/does-not-exist.md")[0] == 404
    finally:
        server.shutdown()


def _served_routes(port: int) -> list[str]:
    """The live route list, parsed, after checking its status and content type."""
    conn = http.client.HTTPConnection("127.0.0.1", port)
    try:
        conn.request("GET", "/content/_routes.json")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.getheader("content-type") == "application/json; charset=utf-8"
        return json.loads(resp.read())["routes"]
    finally:
        conn.close()


def test_viewer_on_a_layer_without_links_served_routes_json_is_generated_and_names_a_late_document(
    tmp_path: Path,
) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    generated = (layer / ".leji" / "viewer" / "_routes.json").read_bytes()
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        assert _get(port, "/content/_routes.json") == (200, generated)
        listed = json.loads(generated)["routes"]
        for chrome in ("_sidebar.md", "_manifest.md", "_decisions.md", "_404.md", "overview.md"):
            assert chrome in listed, chrome
        assert "notes/late.md" not in _served_routes(port)
        _write_under(layer, "docs/notes/late.md", "# Late\n")
        assert "notes/late.md" in _served_routes(port), "the next request lists it"
    finally:
        server.shutdown()


def test_viewer_served_routes_json_names_a_late_node_modules_document(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        assert "node_modules/pkg/README.md" not in _served_routes(port)
        # The export carries node_modules, and the sidebar walk does not: the cache key
        # has to cover the wider set or this request would answer from the old list.
        _write_under(layer, "docs/node_modules/pkg/README.md", "# Package\n")
        assert "node_modules/pkg/README.md" in _served_routes(port)
    finally:
        server.shutdown()


def _reviewer_profile(inherits: bool) -> str:
    lines = [
        "---",
        "id: reviewer",
        "name: Reviewer",
        "role: reviewer",
        "purpose: Reviews a change before it lands.",
        *(["inherits: core"] if inherits else []),
        "requiredRead:",
        "  - docs/boot-profile.md",
        "mustAskWhen:",
        "  - the change deletes customer data",
        "---",
        "",
        "# Reviewer",
        "",
    ]
    return "\n".join(lines)


def test_viewer_bound_symlinked_profile_gaining_inherits_is_listed_next_request(
    tmp_path: Path,
) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    # The bound path is under the content root; its target is outside it. Neither the
    # walk (which skips the symlink) nor leji.json moves when the target is edited.
    _write_under(layer, "shared/reviewer.md", _reviewer_profile(False))
    (layer / "docs" / "roles").mkdir()
    os.symlink(os.path.join("..", "..", "shared", "reviewer.md"), layer / "docs/roles/reviewer.md")
    data = json.loads((layer / "leji.json").read_text())
    data["agents"]["reviewer"] = "docs/roles/reviewer.md"
    (layer / "leji.json").write_text(json.dumps(data, indent=2) + "\n")
    manifest = load_manifest(str(layer)).manifest
    generated = generate_viewer(str(layer), manifest)
    assert not any(f.severity == "error" for f in generated.findings), generated.findings
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        assert "roles/reviewer.md" not in _served_routes(port), "a profile that inherits nothing"
        (layer / "shared" / "reviewer.md").write_text(_reviewer_profile(True))
        assert "roles/reviewer.md" in _served_routes(port), "the resolved page is listed"
    finally:
        server.shutdown()


def test_viewer_build_default_output_is_the_dist_role(tmp_path: Path) -> None:
    from leji import build_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    result = build_viewer(str(layer), manifest)
    assert result.out == ".leji/dist", "the default output is root .leji/dist"
    assert (layer / ".leji" / "dist" / "index.html").is_file()
    assert (layer / ".leji" / "dist" / "content" / "boot-profile.md").is_file()
    # The pre-1.4 locations are never created, and nothing reads or writes a tree
    # under the context root: a run leaves rootPath/.leji/ absent.
    assert not (layer / "docs" / ".leji").exists(), "no tree under the context root"
    assert not (layer / ".leji" / "viewer-dist").exists(), "the old output name is not used"


def test_viewer_build_out_never_resolves_inside_a_leji_role_but_dist(tmp_path: Path) -> None:
    import pytest

    from leji import build_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    # The roles are the tool's own: an export target inside any of them is refused,
    # including a role this version has never heard of, because the rule denies by
    # name rather than listing what to protect.
    for target in (".leji", ".leji/mounts", ".leji/mounts/cache", ".leji/viewer", ".leji/work"):
        with pytest.raises(RuntimeError, match="reserved for the tool's own roles"):
            build_viewer(str(layer), manifest, target)
    with pytest.raises(RuntimeError, match="reserved for the tool's own roles"):
        build_viewer(str(layer), manifest, ".leji/future")
    # The canary bytes a refusal must never have touched: the private roles are still
    # exactly as planted.
    (layer / ".leji" / "mounts" / "store").mkdir(parents=True, exist_ok=True)
    (layer / ".leji" / "mounts" / "store" / "keep").write_text("private\n")
    with pytest.raises(RuntimeError, match="reserved for the tool's own roles"):
        build_viewer(str(layer), manifest, ".leji/mounts")
    assert (layer / ".leji" / "mounts" / "store" / "keep").read_text() == "private\n"
    # The reserved role itself is the one accepted spelling.
    build_viewer(str(layer), manifest, ".leji/dist")
    assert (layer / ".leji" / "dist" / "index.html").is_file()


def _case_insensitive_fs(directory: Path) -> bool:
    """Whether this directory sits on a filesystem that cannot tell `.leji` from
    `.LEJI`. Asked of the volume rather than inferred from the platform: a
    case-sensitive volume on macOS and a case-insensitive one on Linux both exist."""
    probe = directory / "leji-case-probe"
    probe.mkdir(parents=True, exist_ok=True)
    try:
        return (directory / "LEJI-CASE-PROBE").exists()
    finally:
        shutil.rmtree(probe, ignore_errors=True)


def test_viewer_build_out_is_judged_in_resolved_form(tmp_path: Path) -> None:
    import pytest

    from leji import build_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    (layer / ".leji" / "mounts" / "store").mkdir(parents=True)
    (layer / ".leji" / "mounts" / "store" / "keep").write_text("private\n")
    # A symlink is a spelling, not an exemption: what the write would land in is what
    # the reservation judges, so an ordinary-looking --out that redirects into a
    # private role is refused exactly as the literal path is.
    (layer / "redirect").symlink_to(Path(".leji") / "mounts")
    with pytest.raises(RuntimeError, match="reserved for the tool's own roles"):
        build_viewer(str(layer), manifest, "redirect/export")
    assert not (layer / ".leji" / "mounts" / "export").exists(), "nothing written through it"
    assert (layer / ".leji" / "mounts" / "store" / "keep").read_text() == "private\n"
    # Where the filesystem cannot tell the two spellings apart, `.LEJI/` names the
    # reserved role and is refused as one. Where it can, `.LEJI/` is an ordinary
    # directory name and there is nothing to assert, so the volume decides.
    if _case_insensitive_fs(layer):
        with pytest.raises(RuntimeError, match="reserved for the tool's own roles"):
            build_viewer(str(layer), manifest, ".LEJI/mounts/export")
        assert not (layer / ".leji" / "mounts" / "export").exists()
    # The redirection rule is about the destination, not about symlinks: one that
    # lands somewhere ordinary still exports.
    (layer / "real-out").mkdir()
    (layer / "link-out").symlink_to("real-out")
    build_viewer(str(layer), manifest, "link-out")
    assert (layer / "real-out" / "index.html").is_file(), "the export landed in the resolved target"


def test_viewer_build_export_flavor_carries_no_root_absolute_url(tmp_path: Path) -> None:
    from leji import build_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    build_viewer(str(layer), manifest)
    served = (layer / ".leji" / "viewer" / "index.html").read_text()
    exported = (layer / ".leji" / "dist" / "index.html").read_text()
    # One code path, two flavors: the servable area holds the app-root base, the
    # export holds the relative one. index.html is the only file that differs.
    assert '"basePath":"/content/"' in served, "the served flavor mounts content at the app root"
    assert 'href="/assets/leji-logo.svg"' in served, "the served favicon is app-root absolute"
    assert '"basePath":"content/"' in exported, "the exported flavor is relative to the page"
    assert '"basePath":"/content/"' not in exported, "no export flavor keeps the app-root base"
    # The machine-checkable proxy gate for subpath hosting: nothing in the exported
    # shell (attributes or config) addresses the server root. (Sidebar link
    # destinations are route strings resolved against basePath, not fetch paths, and
    # live in _sidebar.md, not here.)
    body = exported[exported.index("-->") + 3 :]
    assert re.findall(r'(?:href|src)="/[^"]*"', body) == []
    assert re.findall(r'\\"/(?:content|assets)/[^\\"]*\\"', body) == []
    # The servable area never holds export-flavored bytes, and the two trees agree on
    # everything else the chrome ships.
    for rel in ("assets/viewer-boot.js", "assets/docsify.min.js"):
        assert (layer / ".leji" / "dist" / rel).read_bytes() == (
            layer / ".leji" / "viewer" / rel
        ).read_bytes(), f"{rel} is flavor-neutral"


def test_viewer_build_refuses_out_inside_the_context_root(tmp_path: Path) -> None:
    """The reported reproduction: exporting into a governed directory used to rm -rf
    it and then recurse into its own output until the paths grew too long."""
    import pytest

    from leji import build_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    glossary = layer / "docs" / "domain" / "glossary.md"
    before = glossary.read_text()
    for bad in ("docs/domain", "docs", "."):
        with pytest.raises(RuntimeError, match="refusing to build the viewer"):
            build_viewer(str(layer), manifest, bad)
    assert glossary.read_text() == before, "governed content survives the refusal"


def test_viewer_build_clears_only_its_own_export(tmp_path: Path) -> None:
    """A previous export is recognized by its own marker comment and rebuilt clean;
    any other occupied directory is somebody's content and is refused."""
    import pytest

    from leji import build_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    build_viewer(str(layer), manifest, "out")
    stale = layer / "out" / "stale.txt"
    stale.write_text("from the previous export")
    build_viewer(str(layer), manifest, "out")
    assert not stale.exists(), "a previous export is rebuilt clean"

    occupied = layer / "notes"
    occupied.mkdir()
    keep = occupied / "keep.md"
    keep.write_text("# keep")
    with pytest.raises(RuntimeError, match="neither empty nor a previous viewer export"):
        build_viewer(str(layer), manifest, "notes")
    assert keep.exists(), "the occupied target is untouched"

    (layer / "empty").mkdir()
    build_viewer(str(layer), manifest, "empty")  # an empty directory is a fine target


def test_viewer_build_excludes_active_content_types(tmp_path: Path) -> None:
    """A static host would serve exported HTML/SVG as same-origin documents, so the
    export leaves them out. The viewer's own vendored chrome is unaffected."""
    from leji import build_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    (layer / "docs" / "evil.html").write_text("<script>alert(1)</script>")
    (layer / "docs" / "evil.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    build_viewer(str(layer), manifest, "out")
    out = layer / "out"
    assert not (out / "content" / "evil.html").exists()
    # SVG stays a first-class asset: viewer.logo/viewer.favicon may point at one
    # under the context root, and an SVG in an <img> never executes script.
    assert (out / "content" / "evil.svg").is_file()
    assert (out / "assets" / "docsify.min.js").is_file()
    # Only the prepended warning comment, not the page below it (whose favicon link
    # legitimately names the vendored leji-logo.svg).
    warning = (out / "index.html").read_text().split("-->")[0]
    assert "Active file types" in warning
    assert ".svg" not in warning, "the warning must not claim SVG is excluded"


def test_viewer_hostile_manifest_cannot_break_out_of_its_substitution_site(
    tmp_path: Path,
) -> None:
    """Both values name other placeholders: with sequential substitution passes they
    were expanded a second time, injecting a literal </script> into the JSON island
    and breaking out of the favicon's href attribute."""
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {"title": "{{MERMAID_SCRIPTS}}", "favicon": "{{DOCSIFY_CONFIG}}"}
    generate_viewer(str(layer), manifest)
    html = (layer / ".leji" / "viewer" / "index.html").read_text()
    assert "<title>{{MERMAID_SCRIPTS}}</title>" in html
    assert 'href="/content/{{DOCSIFY_CONFIG}}"' in html
    assert html.count("<script") == 14, "nothing injected into the page"


def _theme_warning(value: str) -> str:
    """The one message a rejected accent produces, spelled out here so a change to
    the contract's wording fails the suite rather than shipping."""
    return (
        f'viewer.theme.primary "{value}" is not a hex color '
        f"(#RGB, #RGBA, #RRGGBB, or #RRGGBBAA); using #009F71"
    )


def test_viewer_rejects_an_unusable_theme_color(tmp_path: Path) -> None:
    """The accent reaches a stylesheet as a custom-property value, so a value with
    punctuation in it is refused with a warning rather than interpolated."""
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    injection = "red; } body { display: none } /*"
    manifest["viewer"] = {"theme": {"primary": injection}}
    result = generate_viewer(str(layer), manifest)
    html = (layer / ".leji" / "viewer" / "index.html").read_text()
    assert '"themeColor":"#009F71"' in html
    warnings = [
        f for f in result.findings if f.rule == "viewer-theme-invalid" and f.severity == "warning"
    ]
    assert len(warnings) == 1
    assert warnings[0].message == _theme_warning(injection)
    manifest["viewer"] = {"theme": {"primary": "#ff0000"}}
    generate_viewer(str(layer), manifest)
    assert '"themeColor":"#ff0000"' in (layer / ".leji" / "viewer" / "index.html").read_text()


# --- viewer.theme.appearance ------------------------------------------------
#
# The scheme a layer names reaches the reader through three places in one page: the
# stamp on the root element (which the boot script reads and the reader's system
# cannot move), the color-scheme meta (the browser's own canvas, form controls, and
# scrollbars), and the link that loads the dark half of the palette. All three are
# asserted together, for every value the field takes and for one it does not,
# because a page carrying two of the three is a page whose chrome and content
# disagree.


def _appearance_surfaces(html: str) -> tuple[str, str, str]:
    """The three surfaces read back off a generated page, so a case states what it
    expects rather than matching substrings one at a time. The dark sheet's `media`
    comes back empty for a page that links no dark sheet at all."""
    stamp = re.search(r'<html[^>]*\sdata-appearance="([^"]*)"', html)
    color_scheme = re.search(r'<meta name="color-scheme" content="([^"]*)" />', html)
    assert color_scheme is not None, "the page declares a color-scheme meta"
    assert '<link rel="stylesheet" href="assets/vue.css" />' in html
    # Matched as the pair it is: the dark sheet's link immediately follows the light
    # sheet's, which is the cascade position keeping their compensations at the weight
    # the shell expects.
    pair = re.search(
        r'<link rel="stylesheet" href="assets/vue\.css" />\n'
        r'      <link rel="stylesheet" href="assets/vue-dark\.css" media="([^"]*)" />\n',
        html,
    )
    return (
        stamp.group(1) if stamp else "",
        color_scheme.group(1),
        pair.group(1) if pair else "",
    )


def test_viewer_appearance_stamps_the_page_it_names(tmp_path: Path) -> None:
    """A layer that names a color scheme stamps the page it names, in both flavors;
    one that names none, or names a value the schema refuses, renders a page that
    follows the reader's system. The last case is the enum's to refuse and every CLI
    path validates before it generates, so reaching the generator anyway is the system
    route and no finding."""
    from leji import build_viewer

    cases = [
        # Absent and `system` are the same page: identical markup, which follows the
        # reader's system rather than naming a scheme of its own.
        (None, "absent", "", "light dark", "(prefers-color-scheme: dark)"),
        ("system", "system", "", "light dark", "(prefers-color-scheme: dark)"),
        # A named scheme is rendered on every system: light links no dark sheet, and
        # dark links it unconditionally.
        ("light", "light", "light", "light", ""),
        ("dark", "dark", "dark", "dark", "all"),
        ("midnight", "midnight", "", "light dark", "(prefers-color-scheme: dark)"),
    ]
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    for declared, label, stamp, color_scheme, dark_sheet in cases:
        manifest["viewer"] = {"theme": {} if declared is None else {"appearance": declared}}
        # Both flavors come from one page builder, so both are read: an export that
        # lost the stamp would be a viewer nobody could see through the served one.
        result = generate_viewer(str(layer), manifest)
        assert [f for f in result.findings if f.rule.startswith("viewer-theme")] == [], label
        build_viewer(str(layer), manifest)
        for flavor, page in (
            ("served", layer / ".leji" / "viewer" / "index.html"),
            ("exported", layer / ".leji" / "dist" / "index.html"),
        ):
            got = _appearance_surfaces(page.read_text())
            assert got == (stamp, color_scheme, dark_sheet), f"{label}, {flavor}"


def test_link_declaration_takes_the_shape_the_page_can_carry(tmp_path: Path) -> None:
    """The guard measures the authored color against the light grounds and nothing
    else, so what the page may do with an accepted color follows from the scheme it
    renders in: a page that follows the reader's system keeps the tone behind the
    light media query, a page that names light needs no query to hold it there, and a
    page that names dark declares nothing, its link tone being fixed. The guard runs
    on every page, so a refused value is reported whatever the scheme."""
    brand_link = "#5A50F9"
    cases = [
        (
            None,
            "absent",
            f"@media (prefers-color-scheme: light) {{ :root {{ --leji-link: {brand_link}; }} }}",
        ),
        (
            "system",
            "system",
            f"@media (prefers-color-scheme: light) {{ :root {{ --leji-link: {brand_link}; }} }}",
        ),
        ("light", "light", f":root {{ --leji-link: {brand_link}; }}"),
        ("dark", "dark", ""),
    ]
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    for declared, label, declaration in cases:
        theme: dict = {"link": brand_link}
        if declared is not None:
            theme["appearance"] = declared
        manifest["viewer"] = {"theme": theme}
        result = generate_viewer(str(layer), manifest)
        warnings = [f for f in result.findings if f.rule == "viewer-theme-link-contrast"]
        assert warnings == [], label
        html = (layer / ".leji" / "viewer" / "index.html").read_text()
        if declaration == "":
            assert "--leji-link:" not in html, label
        else:
            assert declaration in html, label

        # The finding is about the value the author wrote, not about whether this
        # particular page would have had a use for it.
        theme = {"link": "#767676"}
        if declared is not None:
            theme["appearance"] = declared
        manifest["viewer"] = {"theme": theme}
        result = generate_viewer(str(layer), manifest)
        warnings = [f for f in result.findings if f.rule == "viewer-theme-link-contrast"]
        assert len(warnings) == 1, label
        assert warnings[0].severity == "warning", label
        html = (layer / ".leji" / "viewer" / "index.html").read_text()
        assert "--leji-link:" not in html, label


def test_viewer_accent_is_hex_and_nothing_else(tmp_path: Path) -> None:
    """5 and 7 digits are no CSS color at all: they used to reach the page as an
    unusable accent with no warning, while the mermaid text color silently defaulted,
    leaving accent and text computed from different colors. Keywords are not the
    contract either, however real the name."""
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    vectors = [
        # The four lengths CSS defines, alpha forms included, case-insensitive.
        ("#0f7", True),
        ("#1234", True),
        ("#009F71", True),
        ("#AABBCCDD", True),
        ("#12345", False),
        ("#1234567", False),
        # Keyword acceptance used to fall out of the injection guard, never design.
        ("navy", False),
        ("notacolor", False),
        ("transparent", False),
        # A trailing newline does not sneak a hex past the predicate, in any SDK:
        # `fullmatch`, never `match`, is what makes that true here.
        ("#009F71\n", False),
        # Only a missing key is absent: an empty or blank string is present and not a
        # color, so it warns like any other, as viewer.theme.link does.
        ("", False),
        ("   ", False),
    ]
    for accent, accepted in vectors:
        manifest["viewer"] = {"theme": {"primary": accent}}
        result = generate_viewer(str(layer), manifest)
        html = (layer / ".leji" / "viewer" / "index.html").read_text()
        warnings = [
            f
            for f in result.findings
            if f.rule == "viewer-theme-invalid" and f.severity == "warning"
        ]
        if accepted:
            assert warnings == [], accent
            assert f'"themeColor":"{accent}"' in html, accent
        else:
            assert len(warnings) == 1, repr(accent)
            assert warnings[0].message == _theme_warning(accent), repr(accent)
            assert '"themeColor":"#009F71"' in html, repr(accent)


def _wcag_contrast(a: str, b: str) -> float:
    """Contrast between two #rrggbb colors, computed here rather than through the
    code under test, so the numeric assertions below are derived independently of the
    implementation they judge."""

    def luminance(hex_color: str) -> float:
        def channel(i: int) -> float:
            c = int(hex_color[1 + i * 2 : 3 + i * 2], 16) / 255
            return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

        return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2)

    x, y = luminance(a), luminance(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)


def test_viewer_mermaid_text_color_over_every_accepted_form() -> None:
    """The generator resolves what the boot script cannot: the alpha forms,
    composited over the viewer's white content ground."""
    from leji.viewer_cmd import _mermaid_text_color

    vectors = [
        # The two brand accents, and the mid-gray class where neither #1a1a1a nor
        # #ffffff clears 4.5:1 and black buys the last half-stop.
        ("#009F71", "#1a1a1a"),
        ("#223F93", "#ffffff"),
        ("#777777", "#000000"),
        # #RGB expands like the boot script's fallback does.
        ("#0f7", "#1a1a1a"),
        # Alpha composites over white, which lightens: the same accent at half alpha
        # takes dark text, and a black at 47% is light enough for it too.
        ("#009F7180", "#1a1a1a"),
        ("#0007", "#1a1a1a"),
        # Named resolution is gone: navy would take white text if any keyword path
        # survived, so the dark default here is the proof it does not.
        ("navy", "#1a1a1a"),
        # Unresolvable by nature or by typo: the dark default, never a guess.
        ("currentColor", "#1a1a1a"),
        ("notacolor", "#1a1a1a"),
        ("#12345", "#1a1a1a"),
        # A dark accent takes white; the case of the authored hex does not matter.
        ("#1A1A1A", "#ffffff"),
        ("#000080", "#ffffff"),
    ]
    for accent, want in vectors:
        assert _mermaid_text_color(accent) == want, f"{accent} takes {want}"
    # The default accent's choice is not merely dark, it is accessible: the numeric
    # ratio is what the rule is about, so it is asserted as a number.
    assert _wcag_contrast("#009F71", "#1a1a1a") >= 4.5
    assert _wcag_contrast("#223F93", "#ffffff") >= 4.5
    # The #777777 class: black is chosen because both candidates miss, not because it
    # wins outright over a passing option.
    assert _wcag_contrast("#777777", "#1a1a1a") < 4.5
    assert _wcag_contrast("#777777", "#ffffff") < 4.5


def test_viewer_link_guard_measures_the_narrower_ground() -> None:
    """The guard checks the inline-code ground only, because that ground is the
    narrower one. #767676 is the counterexample both halves of that claim need: AA on
    white, below AA on inline code, so a white-only check would ship it."""
    white, code_bg = "#FFFFFF", "#E8F4EE"
    assert abs(_wcag_contrast("#767676", white) - 4.54) < 0.01
    assert _wcag_contrast("#767676", white) >= 4.5
    assert abs(_wcag_contrast("#767676", code_bg) - 4.02) < 0.01
    assert _wcag_contrast("#767676", code_bg) < 4.5
    # The hex fixtures/valid-viewer-link-pass configures clears the narrower ground,
    # so it clears both.
    assert _wcag_contrast("#5A50F9", code_bg) >= 4.5
    assert _wcag_contrast("#5A50F9", white) >= 4.5


def test_viewer_link_that_names_no_color_is_refused_by_name(tmp_path: Path) -> None:
    """A malformed value has no measurable ratio, so the guard's other message says
    what is wrong with it and names what the viewer does instead."""
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {"theme": {"link": "rebeccapurple"}}
    result = generate_viewer(str(layer), manifest)
    warnings = [f for f in result.findings if f.rule == "viewer-theme-link-contrast"]
    assert len(warnings) == 1
    assert warnings[0].severity == "warning"
    assert warnings[0].message == (
        'viewer.theme.link "rebeccapurple" is not a hex color; '
        "body links keep the fixed accessible tone"
    )
    html = (layer / ".leji" / "viewer" / "index.html").read_text()
    assert "--leji-link:" not in html


def test_viewer_link_empty_or_blank_is_a_bad_value_not_an_absent_one(tmp_path: Path) -> None:
    """The schema accepts `link: ""`, so it is a present value the guard must judge:
    reading it as "unset" would let the one input most likely to arrive from a
    half-filled manifest pass without the warning the design promises."""
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    for blank in ("", "   ", "\t", "\n"):
        manifest["viewer"] = {"theme": {"link": blank}}
        result = generate_viewer(str(layer), manifest)
        warnings = [f for f in result.findings if f.rule == "viewer-theme-link-contrast"]
        assert len(warnings) == 1, repr(blank)
        assert warnings[0].severity == "warning", repr(blank)
        assert warnings[0].message == (
            f'viewer.theme.link "{blank}" is not a hex color; '
            "body links keep the fixed accessible tone"
        ), repr(blank)
        html = (layer / ".leji" / "viewer" / "index.html").read_text()
        assert "--leji-link:" not in html, repr(blank)

    # The absent case is the only silent one: no key, no finding, no declaration.
    manifest["viewer"] = {"theme": {}}
    result = generate_viewer(str(layer), manifest)
    assert [f for f in result.findings if f.rule == "viewer-theme-link-contrast"] == []
    assert "--leji-link:" not in (layer / ".leji" / "viewer" / "index.html").read_text()


def test_viewer_link_that_clears_the_floor_reaches_the_page(tmp_path: Path) -> None:
    """A passing value is accepted silently and lands in the generated style block;
    a failing one warns with its measured ratio and declares nothing."""
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {"theme": {"link": "#5A50F9"}}
    result = generate_viewer(str(layer), manifest)
    assert [f for f in result.findings if f.rule == "viewer-theme-link-contrast"] == []
    # Scoped to the light scheme, and asserted whole: the wrapper is the contract,
    # because the guard measures the authored color against the light grounds only.
    assert (
        "@media (prefers-color-scheme: light) { :root { --leji-link: #5A50F9; } }"
        in (layer / ".leji" / "viewer" / "index.html").read_text()
    )

    manifest["viewer"] = {"theme": {"link": "#9ad0c0"}}
    result = generate_viewer(str(layer), manifest)
    warnings = [f for f in result.findings if f.rule == "viewer-theme-link-contrast"]
    assert len(warnings) == 1
    assert warnings[0].message == (
        'viewer.theme.link "#9ad0c0" reaches 1.53:1 against the inline-code ground; '
        "body links keep the fixed accessible tone"
    )
    assert "--leji-link:" not in (layer / ".leji" / "viewer" / "index.html").read_text()


# The tones a context layer's primary derives. A context layer that sets viewer.theme.primary gets its
# link, inline-code and heading tones from that color's hue: shaded toward black in
# the light scheme and tinted toward white in the dark one, at the smallest step that
# reaches 4.5:1 on every ground the tone lands on. These cases hold the derivation to
# that sentence; the contrast arithmetic is _wcag_contrast, this file's own. Mirrors
# packages/sdk/test/viewer-tones.test.ts.

TONE_LIGHT_GROUNDS = ["#ffffff", "#f8f8f8"]
TONE_DARK_GROUNDS = ["#161e1d", "#1b2422"]


def _clears(tone: str, grounds: list[str]) -> bool:
    return all(_wcag_contrast(tone, g) >= 4.5 for g in grounds)


def _assert_smallest_step(label: str, base: tuple, step, tone: str, grounds: list[str]) -> None:
    """The step that produced `tone` from `base`, and the proof that it is the
    smallest: the tone clears every ground, and the step below it does not."""
    from leji.viewer_cmd import _to_hex

    assert re.fullmatch(r"#[0-9a-f]{6}", tone), f"{label}: a lowercase #rrggbb value"
    n = next((n for n in range(101) if _to_hex(step(base, n)) == tone), None)
    assert n is not None, f"{label}: {tone} is a step of the primary's own hue"
    for ground in grounds:
        assert _wcag_contrast(tone, ground) >= 4.5, f"{label}: {tone} on {ground}"
    if _clears(_to_hex(base), grounds):
        assert tone == _to_hex(base), f"{label}: a primary that clears is used unshaded"
    else:
        assert not _clears(_to_hex(step(base, n - 1)), grounds), f"{label}: step {n - 1}"


def test_viewer_tones_clear_the_floor_at_the_smallest_step() -> None:
    """Orange, a dark blue, the Leji green, yellow, and a 4-digit hex with alpha, which
    the derivation reads composited over white."""
    from leji.viewer_cmd import _derive_tones, _parse_accent_color, _shade, _tint, _to_hex

    for primary in ("#F97316", "#2244AA", "#009F71", "#FFFF00", "#F978"):
        base = _parse_accent_color(primary)
        assert base is not None, primary
        tones = _derive_tones(primary)
        assert tones is not None, primary
        # The light code ground is the primary tinted 90 steps toward white.
        assert tones["light"]["codeBg"] == _to_hex(_tint(base, 90)), primary
        _assert_smallest_step(
            f"{primary} light",
            base,
            _shade,
            tones["light"]["link"],
            [tones["light"]["codeBg"], *TONE_LIGHT_GROUNDS],
        )
        _assert_smallest_step(
            f"{primary} dark", base, _tint, tones["dark"]["link"], TONE_DARK_GROUNDS
        )


def test_viewer_tones_exercise_both_branches_in_each_scheme() -> None:
    """Each scheme has a primary that clears unshaded. The dark blue has to be
    lightened for the dark scheme, and the sidebar ground is the lighter of the two it
    lands on, so it is the one the step is set by."""
    from leji.viewer_cmd import _derive_tones

    blue, yellow = _derive_tones("#2244AA"), _derive_tones("#FFFF00")
    assert blue is not None and yellow is not None
    assert blue["light"]["link"] == "#2244aa"
    assert yellow["dark"]["link"] == "#ffff00"
    dark = blue["dark"]["link"]
    assert dark == "#7287c9"
    assert _wcag_contrast(dark, "#1b2422") >= 4.5, "clears the sidebar ground"
    assert _wcag_contrast(dark, "#161e1d") >= 4.5, "clears the code ground"
    # The derived values the three SDKs share, key order included.
    assert list(blue) == ["light", "dark"] and list(blue["light"]) == ["link", "codeBg"]
    assert _derive_tones("#F97316") == {
        "light": {"link": "#b35310", "codeBg": "#fef1e8"},
        "dark": {"link": "#f97316"},
    }


def test_viewer_tones_from_a_value_that_names_no_color_are_none() -> None:
    from leji.viewer_cmd import _derive_tones

    for value in ("rebeccapurple", "#12345", "", "currentColor"):
        assert _derive_tones(value) is None, repr(value)


def test_viewer_tone_step_rounds_half_up_in_integers() -> None:
    """150 shaded one step is 148.5. Truncating it gives 148 and rounding it gives
    149; the three SDKs have to agree, so the step is integer arithmetic that rounds
    half up, and this is the case that tells the two readings apart."""
    from leji.viewer_cmd import _shade, _tint

    grey = (150, 150, 150)
    assert _shade(grey, 1) == (149, 149, 149), "the shade rounds 148.5 up to 149, never 148"
    assert _tint(grey, 1) == (151, 151, 151), "the tint of 150 by one step is 151.05, so 151"
    assert _shade(grey, 0) == grey
    assert _shade(grey, 100) == (0, 0, 0)
    assert _tint(grey, 100) == (255, 255, 255)


def test_viewer_link_guard_measures_on_the_tint_a_primary_derives(tmp_path: Path) -> None:
    """#6E6E6E reaches 4.52:1 on the fixed mint ground, which a context layer without a
    primary paints, and 4.32:1 on the tint #2244AA derives, which this context layer paints. A
    guard that kept measuring on the mint would admit a link its own inline code
    cannot carry; this one refuses it, and the derived tone stands."""
    from leji.viewer_cmd import _derive_tones

    primary, gray = "#2244AA", "#6E6E6E"
    tones = _derive_tones(primary)
    assert tones is not None
    assert abs(_wcag_contrast(gray, "#E8F4EE") - 4.52) < 0.01
    assert abs(_wcag_contrast(gray, tones["light"]["codeBg"]) - 4.32) < 0.01

    layer = _copy(FIXTURES / "valid-viewer-link-pass", tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {"theme": {"primary": primary, "link": gray}}
    result = generate_viewer(str(layer), manifest)
    warnings = [f for f in result.findings if f.rule == "viewer-theme-link-contrast"]
    assert len(warnings) == 1
    assert warnings[0].severity == "warning"
    assert warnings[0].message == (
        'viewer.theme.link "#6E6E6E" reaches 4.32:1 against the inline-code ground; '
        "body links keep the tone the primary derives"
    )
    html = (layer / ".leji" / "viewer" / "index.html").read_text()
    assert f"--leji-link: {tones['light']['link']};" in html, "the derived tone stands"
    assert gray not in html, "the refused link is emitted nowhere"


def test_viewer_with_no_theme_emits_no_tones(tmp_path: Path) -> None:
    """A layer that sets no viewer.theme keeps the stylesheets' fixed tones: the page
    declares none of its own and the config block carries no lejiTones."""
    layer = _copy(FIXTURES / "valid-viewer-link-pass", tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest.pop("viewer", None)
    result = generate_viewer(str(layer), manifest)
    assert [f for f in result.findings if f.rule.startswith("viewer-theme")] == []
    html = (layer / ".leji" / "viewer" / "index.html").read_text()
    for token in ("--leji-link:", "--leji-heading:", "--leji-code-bg:", "lejiTones"):
        assert token not in html, token


def test_viewer_escapes_html_in_sidebar_labels(tmp_path: Path) -> None:
    """A manifest label reaches the generated sidebar verbatim, so its angle
    brackets are escaped rather than landing as live HTML."""
    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    manifest["viewer"] = {"agentsLabel": "<img src=x onerror=alert(1)>"}
    generate_viewer(str(layer), manifest)
    sidebar = (layer / ".leji" / "viewer" / "_sidebar.md").read_text()
    assert "\\<img src=x onerror=alert(1)\\>" in sidebar


def test_viewer_serve_policy_headers_and_inert_content_types(tmp_path: Path) -> None:
    """Same-origin execution of governed content was the reported blocker: every
    response carries the policy headers, and the layer's own files never come back
    with an active content type."""
    import http.client
    import threading

    from leji import serve_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    (layer / "docs" / "evil.html").write_text("<script>alert(1)</script>")
    (layer / "docs" / "evil.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    generate_viewer(str(layer), manifest)
    server = serve_viewer(str(layer), 0, manifest["rootPath"])
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def get(path: str, method: str = "GET"):
        conn = http.client.HTTPConnection("127.0.0.1", port)
        conn.request(method, path)
        resp = conn.getresponse()
        body = resp.read()
        conn.close()
        return resp, body

    try:
        resp, _ = get("/content/evil.html")
        assert resp.getheader("content-type") == "text/plain; charset=utf-8"
        # SVG keeps its real type so a configured logo/favicon still renders. Its
        # inertness is the policy's job, not the content type's: the sandbox puts a
        # navigated or framed SVG in an opaque origin with scripting off.
        svg, _ = get("/content/evil.svg")
        assert svg.status == 200
        assert svg.getheader("content-type") == "image/svg+xml"
        assert "sandbox" in svg.getheader("content-security-policy")
        assert svg.getheader("x-content-type-options") == "nosniff"
        for path in (
            "/",
            "/assets/docsify.min.js",
            "/content/domain/glossary.md",
            "/content/nope.md",
        ):
            resp, _ = get(path)
            assert resp.getheader("x-content-type-options") == "nosniff", path
            assert resp.getheader("content-security-policy"), path
        shell, _ = get("/")
        assert "script-src 'self'" in shell.getheader("content-security-policy")
        assert "frame-src 'none'" in shell.getheader("content-security-policy")
        doc, _ = get("/content/domain/glossary.md")
        assert "sandbox" in doc.getheader("content-security-policy")
        # A NUL in the path is a clean refusal, not a 500: the walk cannot settle a
        # spelling the runtime refuses, and a path it cannot place inside the root is 403.
        assert get("/content/%00")[0].status == 403
        # HEAD answers like GET with the body suppressed, rather than 501.
        head, head_body = get("/", method="HEAD")
        assert head.status == 200
        assert head_body == b""
    finally:
        server.shutdown()


def test_viewer_serve_rejects_a_foreign_host(tmp_path: Path) -> None:
    """Loopback binding alone does not stop DNS rebinding: only the names the viewer
    is actually addressed by are answered."""
    import socket
    import threading

    from leji import serve_viewer

    layer = _copy(EXAMPLE, tmp_path)
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    server = serve_viewer(str(layer), 0, manifest["rootPath"])
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def status(host: str) -> int:
        with socket.create_connection(("127.0.0.1", port)) as sock:
            sock.sendall(f"GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n".encode())
            head = b""
            while b"\r\n" not in head:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                head += chunk
        return int(head.split(b" ")[1])

    try:
        for host in ("localhost", "localhost:5354", "127.0.0.1", "[::1]:5354"):
            assert status(host) == 200, host
        for host in ("evil.example", "rebound.example:5354"):
            assert status(host) == 403, host
    finally:
        server.shutdown()


# --- the overview map is served, never stored ---
# The layer map used to be written into the committed overview.md on every run that
# changed a document count. It is now substituted between the author's markers when
# the page is read: these pin the served half (the export's is in test_export.py).


def _overview_layer(tmp_path: Path) -> tuple[Path, dict]:
    """The example layer with its viewer generated, at its resolved path (symlink
    targets and mount comparisons below are about real locations)."""
    layer = Path(os.path.realpath(_copy(EXAMPLE, tmp_path)))
    manifest = load_manifest(str(layer)).manifest
    generate_viewer(str(layer), manifest)
    return layer, manifest


def test_serve_renders_the_layer_map_into_the_overview_page(tmp_path: Path) -> None:
    layer, manifest = _overview_layer(tmp_path)
    overview = layer / "docs" / "overview.md"
    # A document added after the seed: the served map counts the tree of right now.
    (layer / "docs" / "domain" / "pricing.md").write_text("# Pricing\n\nHow we price.\n")
    before = overview.read_bytes()
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        status, body = _get(port, "/content/overview.md")
        assert status == 200
        text = body.decode("utf-8")
        entries = generate_viewer(str(layer), manifest).index_entries
        assert ("```mermaid\n" + build_layer_map(manifest, entries) + "\n```") in text, (
            "the served map is exactly what build_layer_map produces for the live index"
        )
        assert 'cat_domain["📖 Domain · 2 docs"]' in text
        assert text == render_overview(before.decode("utf-8"), manifest, entries).text
        assert overview.read_bytes() == before, "serving the page never writes it"
    finally:
        server.shutdown()


def test_serve_renders_the_overview_from_a_relative_root(tmp_path: Path, monkeypatch) -> None:
    # What the CLI actually passes: `--root .`. serve_viewer absolutizes it, so the
    # route's guards judge a resolved source against a resolved root. Judging one
    # against a relative root reads as "outside the repository" and refuses every page,
    # which no absolute-path test can catch (the Go port failed exactly this way).
    layer, manifest = _overview_layer(tmp_path)
    monkeypatch.chdir(layer)
    server, port = _serve_on_free_port(Path("."), manifest["rootPath"])
    try:
        status, body = _get(port, "/content/overview.md")
        assert status == 200, "a relative root still serves the overview"
        assert "```mermaid\nflowchart LR" in body.decode("utf-8")
    finally:
        server.shutdown()


def test_serve_keeps_the_last_good_map_when_the_layer_stops_indexing(tmp_path: Path) -> None:
    layer, manifest = _overview_layer(tmp_path)
    overview = layer / "docs" / "overview.md"
    source = overview.read_text()
    server, port = _serve_on_free_port(layer, manifest["rootPath"])

    def overview_text() -> str:
        status, body = _get(port, "/content/overview.md")
        assert status == 200
        return body.decode("utf-8")

    try:
        good = overview_text()
        assert "```mermaid\nflowchart LR" in good, "a healthy tree renders the fresh map"
        # A genuine generation failure: the manifest no longer parses, so this fetch has
        # no index at all. The page keeps the map it last had rather than losing it.
        manifest_abs = layer / "leji.json"
        manifest_text = manifest_abs.read_text()
        manifest_abs.write_text("{ not json")
        assert overview_text() == good, "the last good map is served while the tree cannot index"
        # Repaired, with the tree moved on: the map is the one the tree has now.
        manifest_abs.write_text(manifest_text)
        (layer / "docs" / "domain" / "pricing.md").write_text("# Pricing\n\nHow we price.\n")
        assert 'cat_domain["📖 Domain · 2 docs"]' in overview_text()
        assert overview.read_text() == source, "none of it wrote the source file"
    finally:
        server.shutdown()


def test_serve_refuses_an_overview_that_resolves_out_of_the_content_root(tmp_path: Path) -> None:
    layer, manifest = _overview_layer(tmp_path)
    overview = layer / "docs" / "overview.md"
    # An ordinary file elsewhere in the repository: the route is a content route first,
    # and a content route serves nothing from outside its own mount.
    (layer / "elsewhere.md").write_text("# Elsewhere\n")
    overview.unlink()
    overview.symlink_to(layer / "elsewhere.md")
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        status, body = _get(port, "/content/overview.md")
        assert status == 403, "a target outside the content mount is refused"
        assert b"Elsewhere" not in body, "and nothing of it is served"
    finally:
        server.shutdown()


def test_serve_refuses_an_overview_symlinked_into_a_private_role(tmp_path: Path) -> None:
    # The content root here IS the repository root, so the private role is inside the
    # mount and the servable whitelist is the check that answers: refused as today.
    layer, _ = _overview_layer(tmp_path)
    private = layer / ".leji" / "work" / "private.md"
    private.parent.mkdir(parents=True, exist_ok=True)
    private.write_text("# Private notes\n")
    (layer / "overview.md").symlink_to(private)
    server, port = _serve_on_free_port(layer, ".")
    try:
        status, body = _get(port, "/content/overview.md")
        assert status == 404, "a private role is not servable, however it is reached"
        assert b"Private notes" not in body, "and nothing of it is served"
    finally:
        server.shutdown()


def test_check_before_act_overview_swapped_between_authorization_and_read_is_refused(
    tmp_path: Path, monkeypatch
) -> None:
    # The window the overview route's binding exists for: the link is retargeted AFTER
    # the resolution that authorizes the source and BEFORE the bytes are taken, at a
    # target inside the repository but outside the content mount, where the private-role
    # and containment guards alone say yes. Deterministic, not a race: the patched
    # os.readlink performs the swap inline, so the window is exercised on every run (the
    # idiom the export canaries use).
    #
    # The test proves the verified open's recheck refuses the source: the route never
    # answers 200 for a link that by then leads outside the content mount.
    layer, manifest = _overview_layer(tmp_path)
    overview = layer / "docs" / "overview.md"
    # The legitimate target is a real page inside the content root; overview.md is the
    # link, so the swap changes only where it points.
    inside = layer / "docs" / "home.md"
    overview.rename(inside)
    outside = layer / "outside.md"
    marker = "MARKER-OUTSIDE-THE-CONTENT-ROOT"
    outside.write_text(f"# Outside\n\n{marker}\n")
    overview.symlink_to(inside)
    server, port = _serve_on_free_port(layer, manifest["rootPath"])

    # The route walks overview.md from the root twice before it reads: once before
    # anything is opened, and once inside the verified open, whose answer authorizes the
    # source. Each walk reads the link's text with os.readlink, so the swap lands just
    # after the second read: the authorizing walk has judged the old target, and the
    # open and its recheck are still to come.
    state = {"swapped": False, "reads": 0}
    real_readlink = os.readlink

    def swapping_readlink(path, *args, **kwargs):
        answer = real_readlink(path, *args, **kwargs)
        if not state["swapped"] and os.path.abspath(os.fspath(path)) == str(overview):
            state["reads"] += 1
            if state["reads"] == 2:
                state["swapped"] = True
                overview.unlink()
                overview.symlink_to(outside)
        return answer

    monkeypatch.setattr(os, "readlink", swapping_readlink)
    try:
        status, body = _get(port, "/content/overview.md")
    finally:
        monkeypatch.undo()
        server.shutdown()

    assert state["swapped"], "the link was retargeted inside the route, after the resolution"
    assert os.readlink(overview) == str(outside), "and it still points outside the mount"
    assert marker not in body.decode("utf-8"), "no byte from outside the content mount was served"
    # The mapping the ordinary content route uses: the source resolves outside the
    # mount, so the mount answers, and it answers before anything is read.
    assert status == 403, "the swapped-in target is refused"


# --- the rendered page decodes the way the reference decodes ---
# The overview is rendered from a STRING, so the three SDKs must turn the same bytes into
# the same string or the rendered page diverges on any source that is not valid UTF-8.
# The expectations below were captured from the TypeScript SDK itself and are pinned.

# Node's `Buffer.from(bytes).toString('utf8')`, one row per invalid shape: U+FFFD per
# maximal subpart, so `E2 82` at the end is one replacement and `C0 80` is two.
_NODE_DECODE_VECTORS = [
    ("valid ascii", "68656c6c6f", "68656c6c6f"),
    ("valid emoji", "f09f9880", "f09f9880"),
    ("lone FF between ascii", "61ff62", "61efbfbd62"),
    ("lone continuation", "80", "efbfbd"),
    ("truncated 3-byte at eof", "e282", "efbfbd"),
    ("truncated 3-byte then ascii", "e28241", "efbfbd41"),
    ("overlong 2-byte", "c080", "efbfbdefbfbd"),
    ("surrogate", "eda080", "efbfbdefbfbdefbfbd"),
    ("past U+10FFFF", "f4908080", "efbfbdefbfbdefbfbdefbfbd"),
    ("overlong 4-byte", "f08282ac", "efbfbdefbfbdefbfbdefbfbd"),
    ("E0 80 80", "e08080", "efbfbdefbfbdefbfbd"),
    ("truncated 4-byte, two bytes", "f09f", "efbfbd"),
    ("truncated 4-byte, three bytes", "f09f98", "efbfbd"),
    ("FE FF", "feff", "efbfbdefbfbd"),
    ("lead then ascii", "c241", "efbfbd41"),
]

# One rendered document, whole, as the reference produced it: the invalid sequences sit
# OUTSIDE the marker span (a lone 0xFF before it, an overlong C0 80 after it), so what is
# pinned is the decode and not the substitution. The truncated E2 82 inside the span is
# dropped with the span, as it is in every SDK.
_REFERENCE_SOURCE_HEX = (
    "232054ff746c650a0a3c212d2d206c656a693a67656e6572617465642d6d61703a7374617274202d2d3e"
    "0a7374616c6520e282206d61700a3c212d2d206c656a693a67656e6572617465642d6d61703a656e6420"
    "2d2d3e0a0a5461c080696c0a"
)
_REFERENCE_RENDERED_HEX = (
    "232054efbfbd746c650a0a3c212d2d206c656a693a67656e6572617465642d6d61703a"
    "7374617274202d2d3e0a6060606d65726d6169640a666c6f776368617274204c520a2020626f6f"
    "745b22f09fa49620426f6f742070726f66696c65225d0a20206361745f646f6d61696e5b22f09f"
    "939620446f6d61696e20c2b7203120646f63225d0a2020626f6f74202d2d3e206361745f646f6d"
    "61696e0a6060600a3c212d2d206c656a693a67656e6572617465642d6d61703a656e64202d2d3e"
    "0a0a5461efbfbdefbfbd696c0a"
)


def test_utf8_decode_matches_node_buffer_to_string() -> None:
    for name, src_hex, want_hex in _NODE_DECODE_VECTORS:
        decoded = binascii.unhexlify(src_hex).decode("utf-8", errors="replace")
        assert decoded.encode("utf-8").hex() == want_hex, name


def test_render_overview_on_invalid_utf8_is_byte_identical_to_the_reference() -> None:
    source = binascii.unhexlify(_REFERENCE_SOURCE_HEX)
    entries = [{"id": "a", "path": "docs/domain/a.md", "title": "A", "category": "domain"}]
    rendered = render_overview(
        source.decode("utf-8", errors="replace"), {"name": "fixture"}, entries
    )
    assert rendered.markers_found
    assert rendered.text.encode("utf-8").hex() == _REFERENCE_RENDERED_HEX
    assert "# T�tle" in rendered.text and "Ta��il" in rendered.text


def test_serve_decodes_invalid_utf8_like_the_reference(tmp_path: Path) -> None:
    # The served half of the decode rule: a rendered page is decoded the way Node decodes,
    # and a markerless one is served as its raw bytes.
    layer, manifest = _overview_layer(tmp_path)
    overview = layer / "docs" / "overview.md"
    rendered_source = (
        b"# T\xfftle\n\n<!-- leji:generated-map:start -->\nstale\n"
        b"<!-- leji:generated-map:end -->\n\nTa\xc0\x80il\n"
    )
    overview.write_bytes(rendered_source)
    server, port = _serve_on_free_port(layer, manifest["rootPath"])
    try:
        status, body = _get(port, "/content/overview.md")
        assert status == 200
        entries = generate_viewer(str(layer), manifest).index_entries
        want = render_overview(rendered_source.decode("utf-8", errors="replace"), manifest, entries)
        assert want.markers_found
        assert body == want.text.encode("utf-8"), "the served page is the reference rendering"
        assert "# T�tle" in body.decode("utf-8")
        assert "Ta��il" in body.decode("utf-8")
        assert b"\xff" not in body, "no raw invalid byte is served from a rendered page"
        # Markerless: nothing to render, so the source bytes go out exactly as they stand.
        markerless = b"# Custom\n\nA raw \xff byte.\n"
        overview.write_bytes(markerless)
        status, body = _get(port, "/content/overview.md")
        assert status == 200
        assert body == markerless, "a markerless page is served as its raw bytes"
    finally:
        server.shutdown()


def test_zero_entry_snapshot_suppresses_the_startup_generation(tmp_path: Path, monkeypatch) -> None:
    # A successful generation over a layer that governs nothing projects ZERO entries, not
    # "no snapshot". `None` is the only "no snapshot" spelling here, and an empty list is a
    # snapshot that suppresses the startup generation exactly as a full one does: the same
    # class the Go port failed on with a nil slice.
    from leji import serve_cmd

    layer, manifest = _overview_layer(tmp_path)
    result = generate_viewer(str(layer), manifest)
    assert result.index_entries is not None, "a successful generation always carries a snapshot"

    generations = 0
    real_generate_index = serve_cmd.generate_index

    def counting_generate_index(*args, **kwargs):
        nonlocal generations
        generations += 1
        return real_generate_index(*args, **kwargs)

    monkeypatch.setattr(serve_cmd, "generate_index", counting_generate_index)

    # An empty snapshot is still a snapshot: nothing is generated at startup.
    server = serve_viewer(str(layer), 0, manifest["rootPath"], entries=[])
    try:
        assert generations == 0, "the supplied snapshot must suppress the startup generation"
    finally:
        server.server_close()
    # Not vacuous: with no snapshot at all the startup generation does run.
    server = serve_viewer(str(layer), 0, manifest["rootPath"])
    try:
        assert generations >= 1, "without a snapshot the server generates at startup"
    finally:
        server.server_close()


def test_viewer_port_precedence(tmp_path: Path) -> None:
    from leji import resolve_viewer_port

    base = json.loads((EXAMPLE / "leji.json").read_text())
    assert resolve_viewer_port(base) == 5354
    assert resolve_viewer_port({**base, "viewer": {"port": 21300}}) == 21300
    assert resolve_viewer_port({**base, "viewer": {"port": 21300}}, 4000) == 4000
    assert resolve_viewer_port({**base, "viewer": {"port": 21300}}, 0) == 0


def test_viewer_block_in_manifest_validates(tmp_path: Path) -> None:
    layer = _copy(EXAMPLE, tmp_path)
    manifest_path = layer / "leji.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["viewer"] = {"port": 21300}
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    result = validate_layer(str(layer))
    assert [f for f in result.findings if f.severity == "error"] == []


# --- changelog compact ---

_CHANGELOG_REL = "docs/context-changelog.json"


def _seed_with_entries(tmp_path: Path, count: int) -> Path:
    """Git-committed example whose changelog carries ``count`` dated entries."""
    layer = _copy(EXAMPLE, tmp_path)
    subprocess.run(["git", "init", "-q"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.email", "t@e.com"], cwd=layer, check=True)
    subprocess.run(["git", "config", "user.name", "T"], cwd=layer, check=True)
    abs_path = layer / _CHANGELOG_REL
    log = json.loads(abs_path.read_text())
    log["entries"] = [
        {
            "id": f"e-{i + 1:02d}",
            "date": f"2026-0{1 + i // 28}-{(i % 28) + 1:02d}",
            "type": "added",
            "summary": f"Change {i + 1}.",
            "paths": [f"docs/file-{i + 1}.md"],
        }
        for i in range(count)
    ]
    abs_path.write_text(json.dumps(log, indent=2) + "\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=layer, check=True)
    subprocess.run(["git", "commit", "-qm", "seed"], cwd=layer, check=True)
    return layer


def test_compact_keep_folds_oldest_appends_compaction_validates(tmp_path: Path) -> None:
    layer = _seed_with_entries(tmp_path, 10)
    manifest = load_manifest(str(layer)).manifest
    result = compact_changelog(str(layer), manifest, keep=4)
    assert [f for f in result.findings if f.severity == "error"] == []
    assert result.folded == 6
    assert result.kept == 5  # 4 survivors + 1 compaction entry

    log = json.loads((layer / _CHANGELOG_REL).read_text())
    ids = [e["id"] for e in log["entries"]]
    # Oldest six (e-01..e-06) folded; newest four (e-07..e-10) survive.
    assert ids[:4] == ["e-07", "e-08", "e-09", "e-10"]
    compaction = log["entries"][-1]
    assert compaction["type"] == "compaction"
    assert compaction["compacted"]["entries"] == 6
    assert compaction["compacted"]["firstId"] == "e-01"
    assert compaction["compacted"]["lastId"] == "e-06"
    assert compaction["paths"] == [
        "docs/file-1.md",
        "docs/file-2.md",
        "docs/file-3.md",
        "docs/file-4.md",
        "docs/file-5.md",
        "docs/file-6.md",
    ]

    # The compacted changelog passes append-only discipline against the git baseline.
    check = check_changelog_append_only(str(layer), _CHANGELOG_REL)
    assert [f for f in check.findings if f.severity == "error"] == []
    # And the whole layer still validates clean (schema + currency + discipline).
    assert not any(f.severity == "error" for f in validate_layer(str(layer)).findings)


def test_compact_before_folds_entries_before_cutoff(tmp_path: Path) -> None:
    layer = _seed_with_entries(tmp_path, 10)
    manifest = load_manifest(str(layer)).manifest
    # With 10 entries all are 2026-01; cut before 2026-01-06 folds e-01..e-05.
    result = compact_changelog(str(layer), manifest, before="2026-01-06")
    assert [f for f in result.findings if f.severity == "error"] == []
    assert result.folded == 5
    log = json.loads((layer / _CHANGELOG_REL).read_text())
    compaction = log["entries"][-1]
    assert compaction["compacted"]["firstId"] == "e-01"
    assert compaction["compacted"]["lastId"] == "e-05"
    assert not any(
        f.severity == "error"
        for f in check_changelog_append_only(str(layer), _CHANGELOG_REL).findings
    )


def test_compact_with_both_flags_folds_intersection(tmp_path: Path) -> None:
    layer = _seed_with_entries(tmp_path, 10)
    manifest = load_manifest(str(layer)).manifest
    # --keep 3 marks e-01..e-07 foldable; --before 2026-01-04 marks e-01..e-03.
    # The intersection (an entry must satisfy BOTH) is e-01..e-03.
    result = compact_changelog(str(layer), manifest, keep=3, before="2026-01-04")
    assert result.folded == 3
    log = json.loads((layer / _CHANGELOG_REL).read_text())
    compaction = log["entries"][-1]
    assert compaction["compacted"]["firstId"] == "e-01"
    assert compaction["compacted"]["lastId"] == "e-03"


def test_compact_is_a_noop_when_nothing_folds(tmp_path: Path) -> None:
    layer = _seed_with_entries(tmp_path, 5)
    manifest = load_manifest(str(layer)).manifest
    before = (layer / _CHANGELOG_REL).read_text()
    result = compact_changelog(str(layer), manifest, keep=10)  # keep more than exist
    assert result.folded == 0
    assert result.findings == []
    assert (layer / _CHANGELOG_REL).read_text() == before  # file unchanged on no-op


def test_compact_dedupes_compaction_id_when_one_exists_for_today(tmp_path: Path) -> None:
    layer = _seed_with_entries(tmp_path, 6)
    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    abs_path = layer / _CHANGELOG_REL
    log = json.loads(abs_path.read_text())
    log["entries"][0]["id"] = f"compaction-{today}"  # collide with the picked id
    abs_path.write_text(json.dumps(log, indent=2) + "\n", encoding="utf-8")
    manifest = load_manifest(str(layer)).manifest
    result = compact_changelog(str(layer), manifest, keep=2)
    assert result.folded > 0
    after = json.loads(abs_path.read_text())
    compaction = after["entries"][-1]
    assert compaction["id"] == f"compaction-{today}-2"


def test_compact_missing_changelog_errors(tmp_path: Path) -> None:
    layer = _copy(FIXTURES / "valid-minimal-core", tmp_path)
    manifest = load_manifest(str(layer)).manifest
    result = compact_changelog(str(layer), manifest, keep=1)
    assert any(
        f.rule == "changelog-required" and "context-changelog.json does not exist" in f.message
        for f in result.findings
    )


# --- in-place manifest text edits (byte-exact, the cross-SDK parity contract) ---

_MANIFEST_NO_AGENTS = """{
  "leji": "1.0",
  "categories": {},
  "owners": {
    "primary": { "name": "x" }
  }
}
"""


def test_bind_agent_creates_map_in_schema_position() -> None:
    text, changed = bind_agent_in_manifest_text(
        _MANIFEST_NO_AGENTS, "reviewer", "docs/agents/reviewer.md"
    )
    assert changed is True
    assert (
        text
        == """{
  "leji": "1.0",
  "categories": {},
  "agents": {
    "reviewer": "docs/agents/reviewer.md"
  },
  "owners": {
    "primary": { "name": "x" }
  }
}
"""
    )


def test_bind_agent_prepends_second_and_is_idempotent() -> None:
    one, _ = bind_agent_in_manifest_text(_MANIFEST_NO_AGENTS, "reviewer", "docs/agents/reviewer.md")
    two, changed = bind_agent_in_manifest_text(
        one, "thought-partner", "docs/agents/thought-partner.md"
    )
    assert changed is True
    assert (
        '"agents": {\n'
        '    "thought-partner": "docs/agents/thought-partner.md",\n'
        '    "reviewer": "docs/agents/reviewer.md"\n'
        "  },"
    ) in two
    again, changed_again = bind_agent_in_manifest_text(two, "reviewer", "docs/agents/reviewer.md")
    assert changed_again is False
    assert again == two


# Mirrors units.test.ts "bindAgentInManifestText writes the name and the path as JSON
# strings".
def test_bind_agent_writes_the_name_and_the_path_as_json_strings() -> None:
    # A path holding `"` is written as a JSON string, so it cannot end the spliced string
    # early and leave a manifest that does not parse. Both branches: the map created, and
    # an entry prepended.
    quoted = 'docs/my "roles"/porter.md'
    one, _ = bind_agent_in_manifest_text(_MANIFEST_NO_AGENTS, "reviewer", "docs/agents/reviewer.md")
    for text, line in (
        (_MANIFEST_NO_AGENTS, '    "porter": "docs/my \\"roles\\"/porter.md"'),
        (one, '    "porter": "docs/my \\"roles\\"/porter.md",'),
    ):
        res, _ = bind_agent_in_manifest_text(text, "porter", quoted)
        assert json.loads(res)["agents"]["porter"] == quoted
        assert line in res.split("\n"), res
    # A tab takes JSON's short escape; a line separator and a letter beyond ASCII are
    # written as themselves, as the JSON encoder writes them.
    unusual = "docs/a\tb\u2028c\u00e9/porter.md"
    res, _ = bind_agent_in_manifest_text(_MANIFEST_NO_AGENTS, "porter", unusual)
    assert json.loads(res)["agents"]["porter"] == unusual
    assert '    "porter": "docs/a\\tb\u2028c\u00e9/porter.md"' in res.split("\n"), res


# --- a scaffolded path as one YAML scalar (the Node and Go suites hold the same rows) ---


def _as_given(s: str) -> tuple[str, str]:
    return (s, s)


def _double_quoted(s: str) -> tuple[str, str]:
    return (s, f'"{s}"')


# Each string, and the scalar a profile's `requiredRead` entry writes it as.
_YAML_SCALAR_CASES: list[tuple[str, str]] = [
    *map(
        _as_given,
        [
            "docs/boot-profile.md",
            "boot-profile.md",
            "my docs/governance/",
            "it's ctx/boot-profile.md",
        ],
    ),
    *map(_as_given, ["c#/x.md", "a:b/x.md", 'a "b" c/x.md', "a&b/[c]/{d}/x.md", "a\\b/x.md"]),
    *map(_as_given, ["-docs/x.md", "~/x.md", "123/", "true/x.md", "2001-01-01/"]),
    *map(_as_given, ["\u6587\u6863/x.md", "a\u00a0#b/x.md", "a\ufeffb/x.md"]),
    *map(
        _as_given,
        ["core", "README", "yes", "on", "2001-01-01", "nan", "0X1F", "1:60", "-x", "---"],
    ),
    *map(_double_quoted, ["ctx #1/boot-profile.md", "ctx: 1/governance/"]),
    *(
        _double_quoted(f"{c}ctx/x.md")
        for c in [",", "[", "]", "{", "}", "#", "&", "*", "!", "|", ">", "'", "%", "@", "`"]
    ),
    ('"ctx"/x.md', '"\\"ctx\\"/x.md"'),
    *map(_double_quoted, [" ctx/x.md", "ctx/x.md ", "ctx/x:"]),
    *map(_double_quoted, ["- ctx/x.md", "? ctx/x.md", ": ctx/x.md", "-", "?", ":"]),
    (" a\\b/x.md", '" a\\\\b/x.md"'),
    ("a\tb/x.md", '"a\\u0009b/x.md"'),
    ("a\nb/x.md", '"a\\u000ab/x.md"'),
    ("a\u0085b/x.md", '"a\\u0085b/x.md"'),
    ("a\u007fb/x.md", '"a\\u007fb/x.md"'),
    ("a\u2028b/x.md", '"a\\u2028b/x.md"'),
    ("a\rb", '"a\\u000db"'),
    ("a\u2029b", '"a\\u2029b"'),
    *map(_double_quoted, ["true", "False", "null", "NULL", "~", ""]),
    *map(_double_quoted, ["123", "-1", "08", "0o17", "0x1F", "-0x1F", "0b101", "1_000"]),
    *map(
        _double_quoted,
        ["1.5", ".5", "1e3", "1.0e+3", ".inf", "-.inf", ".NaN", "1:30", "190:20:30.15"],
    ),
    *map(_double_quoted, ["<<", "="]),
]


# Mirrors units.test.ts "a scaffolded path is written plain when it reads back plain, and
# double-quoted when it does not".
def test_a_scaffolded_path_is_written_plain_when_it_reads_back_plain_else_double_quoted() -> None:
    assert len(_YAML_SCALAR_CASES) == 87
    for s, scalar in _YAML_SCALAR_CASES:
        assert _yaml_scalar(s) == scalar, repr(s)
        fm = parse_frontmatter(f"---\nrequiredRead:\n  - {scalar}\n---\n")
        assert fm.error is None, repr(s)
        assert fm.data == {"requiredRead": [s]}, repr(s)


# --- a context root a leji-index entry can name (the Node and Go suites hold the same rows) ---


def _admitted(s: str) -> tuple[str, bool]:
    return (s, True)


def _refused(s: str) -> tuple[str, bool]:
    return (s, False)


# Context roots as init holds them, after the prompt's trim and closing slash, each with
# whether init takes it.
_INDEX_ROOT_CASES: list[tuple[str, bool]] = [
    # A "#" no space or tab precedes, inner and closing spaces and tabs, characters other
    # than space and tab that a runtime calls whitespace, and characters YAML or markdown
    # give a meaning: an entry names each of these.
    *map(
        _admitted,
        ["k00/", "k01 docs/", "k02\tdocs/", "k03#1/", "k04# 1/", "#k05/", "# k06/", "k07/#x/"],
    ),
    *map(_admitted, ["k08 /", "k09\t/"]),
    *map(_admitted, ["k10\u00a0#1/", "k11\u3000#1/", "k12\u0085#1/", "\u00a0k13/", "\ufeffk14/"]),
    *map(_admitted, ["&k15/", "k16: 1/", '"k17"/', "it's k18/", "```k19/", "\u6587\u6863k20/"]),
    # A space or a tab immediately before a "#", wherever it falls: the entry's path ends there.
    *map(_refused, ["k21 #1/", "k22\t#1/", "k23 #/", "k24/b #c/"]),
    *map(_refused, ["k25  #1/", "k26 #1 #2/", "k27 \t#1/", " #k30/"]),
    # Line characters other than a line feed, which the grammar reads as path content.
    *map(_admitted, ["k33\rx/", "k34\u2028x/", "k35\u2029x/", "k36\u000bx/", "k37\u000cx/"]),
    *map(_admitted, ["k38\u0085x/", "k39\u001cx/"]),
]

# A carriage return alone, U+2028 and U+2029: the grammar splits lines on a line feed
# only, so these are path content and the rule admits them, but the three SDKs' index
# readers do not read an entry holding one alike. These rows hold the rule's verdict
# and stay out of the reader check.
_READERS_PART = {"k33\rx/", "k34\u2028x/", "k35\u2029x/"}


# Mirrors units.test.ts "a context root is refused when no leji-index entry can name a
# path under it".
def test_a_context_root_is_refused_when_no_leji_index_entry_can_name_a_path_under_it() -> None:
    assert len(_INDEX_ROOT_CASES) == 36
    for root, admits in _INDEX_ROOT_CASES:
        assert _index_can_name_root(root) == admits, repr(root)
        if root in _READERS_PART:
            continue
        # The entry init writes under the root, read back by this SDK's own index reader.
        entry = join_under_root(root, "domain/")
        parsed = parse_index_file("```leji-index\n- path: " + entry + "\n```\n")
        read_back = not parsed.errors and [e.path for e in parsed.entries] == [entry]
        assert read_back == admits, repr(root)


# --- a scaffolded name as one YAML scalar (the Node and Go suites hold the same rows) ---

# Each string, and the scalar a decision record's decider or a profile's `name` writes it as.
_YAML_NAME_CASES: list[tuple[str, str]] = [
    *map(
        _as_given,
        [
            "Jane Doe",
            "jane",
            "O'Brien",
            "Jane Doe, PhD",
            "J. Doe",
            'Jane "JD" Doe',
            "Jane & John",
            "Jane <jane@example.invalid>",
            "<named owner>",
        ],
    ),
    *map(
        _as_given,
        ["x:y", "x#y", "-Jane", "?Jane", ":Jane", "---", "~Jane", "A$$AP", "a\\b", "\u6587\u6863"],
    ),
    _as_given("Jane\u00a0Doe"),
    *map(
        _as_given,
        ["porter", "thought-partner", "core", "README", "1-2", "v1", "2nd", "3M", "123 Main"],
    ),
    *map(_as_given, ["2001-01-01", "12-30"]),
    *map(_as_given, ["yes", "Yes", "no", "on", "off", "y", "n", "nil", "None", "NaN", "inf"]),
    *map(_as_given, ["nULL", "tRUE", "~~"]),
    *map(_as_given, ["1.5.2", "1e", "0x", "0xg", "0o8", "0b12", "-0o17", "0X1F", "1:60", "0:30"]),
    *map(_as_given, ["01:30", ".", "...", "+", "-.nan", ".iNf", "<", "<<<", "=="]),
    *map(_double_quoted, ["@jane", "#1 Dev", "Jane Doe #1", "Dr. Jane: PhD", "Jane:"]),
    *map(_double_quoted, ["- Jane", "? Jane", ": Jane", "-", "?", ":"]),
    *(
        _double_quoted(f"{c}Jane")
        for c in [",", "[", "]", "{", "}", "#", "&", "*", "!", "|", ">", "'", "%", "@", "`"]
    ),
    ('"Jane"', '"\\"Jane\\""'),
    *map(_double_quoted, [" Jane", "Jane "]),
    ("Ja\tne", '"Ja\\u0009ne"'),
    ("Ja\u0085ne", '"Ja\\u0085ne"'),
    ("Ja\u2028ne", '"Ja\\u2028ne"'),
    *map(_double_quoted, ["~", "null", "Null", "NULL", "true", "True", "TRUE", "false"]),
    *map(_double_quoted, ["False", "FALSE"]),
    *map(_double_quoted, ["0", "123", "-1", "+1", "007", "08", "99999999999999999999", "0o17"]),
    *map(_double_quoted, ["0x1f", "0x1F"]),
    *map(_double_quoted, ["1.5", "1.", ".5", "-.5", "1e3", "1E3", "1e-3", "1.5e3", "1e999"]),
    *map(_double_quoted, [".inf", "-.inf", "+.INF", ".nan", ".NaN"]),
    *map(_double_quoted, ["0b11", "-0b11", "017", "1_000", "0_", "-0x1f", "0x1_f", "1:30"]),
    *map(_double_quoted, ["12:30:45", "-1:30", "1_0.5", "1._", ".5_", "1:30.5", "0:30."]),
    *map(_double_quoted, ["0b_", "0x_", "<<", "="]),
    _double_quoted(""),
]


# Mirrors units.test.ts "a scaffolded name is written plain when it reads back plain, and
# double-quoted when it does not".
def test_a_scaffolded_name_is_written_plain_when_it_reads_back_plain_else_double_quoted() -> None:
    assert len(_YAML_NAME_CASES) == 150
    for s, scalar in _YAML_NAME_CASES:
        assert _yaml_scalar(s) == scalar, repr(s)
        # As a decision record's decider, and as a profile's `name`.
        fm = parse_frontmatter(f"---\ndeciders:\n  - {scalar}\nname: {scalar}\n---\n")
        assert fm.error is None, repr(s)
        assert fm.data == {"deciders": [s], "name": s}, repr(s)


# --- intent/records ---


def test_records_valid_records_fixture_resolves_kinds() -> None:
    # Kinds resolve by block and file-selector override (read-only scan, so the
    # shared fixture is used in place).
    layer = FIXTURES / "valid-records"
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    scan = scan_categories(str(layer), manifest)
    kinds = {d.rel_path: d.kind for d in scan.docs}
    assert kinds["docs/domain/overview.md"] == "intent"
    assert kinds["docs/records/2026-07-03-status.md"] == "record"
    assert kinds["docs/records/ledger.md"] == "record"
    # The file selector beats the record directory selector.
    assert kinds["docs/records/escalation-policy.md"] == "intent"
    # Decision-category documents are inherently records.
    assert kinds["docs/decisions/0001-adopt-leji.md"] == "record"


def test_records_frontmatter_kind_overrides_block_kind_invalid_is_error(tmp_path: Path) -> None:
    layer = tmp_path / "layer"
    copy_tree(FIXTURES / "valid-records", layer)
    (layer / "docs" / "records" / "pinned.md").write_text(
        "---\nkind: intent\n---\n\n# Pinned\n\nA record-directory file declaring itself intent.\n",
        encoding="utf-8",
    )
    (layer / "docs" / "domain" / "bad.md").write_text(
        "---\nkind: sometimes\n---\n\n# Bad\n\nInvalid kind value.\n", encoding="utf-8"
    )
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    scan = scan_categories(str(layer), manifest)
    kinds = {d.rel_path: d.kind for d in scan.docs}
    assert kinds["docs/records/pinned.md"] == "intent"
    assert any(f.rule == "kind-invalid" and f.path == "docs/domain/bad.md" for f in scan.findings)


def test_records_route_separates_intent_documents_from_record_candidates() -> None:
    layer = FIXTURES / "valid-records"
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    result = route(
        str(layer), manifest, RouteInput(paths=["docs/records/ledger.md"], categories=["domain"])
    )
    doc_paths = [d.path for d in result.documents]
    assert "docs/domain/overview.md" in doc_paths
    # The intent-overridden file routes as required context.
    assert "docs/records/escalation-policy.md" in doc_paths
    # Records never route as documents.
    assert not any(p.startswith("docs/records/2") for p in doc_paths)
    by_path = {r.path: r for r in result.records}
    assert by_path["docs/records/2026-07-03-status.md"] == RoutedRecord(
        path="docs/records/2026-07-03-status.md",
        category="domain",
        date="2026-07-03",
        required=False,
    )
    assert by_path["docs/records/ledger.md"] == RoutedRecord(
        path="docs/records/ledger.md", category="domain", date=None, required=True
    )
    # Decision records route via `decisions`, never as generic records.
    assert "docs/decisions/0001-adopt-leji.md" not in by_path


def test_records_freshness_skips_records_index_carries_kind_and_dates(tmp_path: Path) -> None:
    # Copy before write_index so the shared fixture stays pristine.
    layer = tmp_path / "layer"
    copy_tree(FIXTURES / "valid-records", layer)
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    report = freshness_report(str(layer), manifest)
    assert report.declared == 0, "no intent doc in the fixture declares a horizon"
    result = write_index(str(layer), manifest)
    assert result.index is not None
    entries = {e["path"]: e for e in result.index["entries"]}
    assert entries["docs/records/2026-07-03-status.md"]["kind"] == "record"
    assert entries["docs/records/2026-07-03-status.md"]["date"] == "2026-07-03"
    assert entries["docs/records/ledger.md"]["kind"] == "record"
    assert "date" not in entries["docs/records/ledger.md"]
    assert entries["docs/records/escalation-policy.md"]["kind"] == "intent"


def test_records_fully_displaced_broad_selector_is_shadowed_in_status(tmp_path: Path) -> None:
    layer = tmp_path / "layer"
    copy_tree(FIXTURES / "valid-records", layer)
    # Shrink the record directory to only the file the intent selector steals.
    (layer / "docs" / "records" / "2026-07-03-status.md").unlink()
    (layer / "docs" / "records" / "ledger.md").unlink()
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    report = status_report(str(layer), manifest)
    assert report.shadowed == [
        ShadowedSelector(index_file="docs/context/domain.md", path="docs/records/")
    ]


# The decisions page is built from records handed in as DATA, so the tests below
# mirror the TS reference's pure unit tests one for one (test/units.test.ts):
# same vectors, same expected bytes. The shared fixture family pins the
# end-to-end bytes.
_NL = chr(10)
_BS = chr(92)
# An ACTIVE link to /evil.md: an unescaped `[` that reaches `](/evil.md)`.
_ACTIVE_EVIL_LINK = r"(^|[^\\])\[(?:[^\]]*)\]\(/evil\.md\)"


def _decisions_manifest(name: str) -> dict:
    return {
        "leji": "1.0",
        "name": name,
        "rootPath": "docs/",
        "bootProfilePath": "docs/boot-profile.md",
        "categories": {"decisions": {"indexes": ["docs/context/decisions.md"]}},
    }


def _decision_record(rel_path: str, frontmatter: object) -> object:
    from leji.layer import ScannedProfile

    return ScannedProfile(rel_path=rel_path, frontmatter=frontmatter, body="", findings=[])


def test_build_decisions_page_order_numbers_supersession_and_escaping() -> None:
    from leji.viewer_cmd import build_decisions_page

    # Deliberately out of order, so the page's own sort is what the assertions read.
    records = [
        _decision_record(
            "docs/decisions/0017-later.md",
            {"id": "later", "title": "Later", "status": "accepted", "date": "2026-07-01"},
        ),
        _decision_record(
            "outside/0003-elsewhere.md",
            {
                "id": "elsewhere",
                "title": "Elsewhere",
                "status": "accepted",
                "date": "2026-03-01",
            },
        ),
        _decision_record(
            "docs/decisions/0006-gap.md",
            {
                "id": "gap",
                "title": "Gap `tick` | pipe [b] <i>",
                "status": "superseded",
                "date": "2026-06-01",
                "supersededBy": "later",
            },
        ),
        _decision_record(
            "docs/decisions/no-number.md",
            {
                "id": "no-number",
                "title": "No number",
                "status": "proposed",
                "date": "2026-04-01",
            },
        ),
        _decision_record(
            "docs/decisions/0002-dangling.md",
            {
                "id": "dangling",
                "title": "Dangling",
                "status": "superseded",
                "date": "2026-05-01",
                "supersededBy": "nobody",
            },
        ),
        _decision_record("docs/decisions/0009-mangled.md", None),
    ]
    page = build_decisions_page(_decisions_manifest("demo | layer"), records)

    assert page.startswith("# demo " + _BS + "| layer: Decisions" + _NL)
    assert "Generated from the decision records' frontmatter" in page
    assert "| Number | Decision | Status | Date | Supersedes | Superseded by |" in page

    def at(needle: str) -> int:
        i = page.find(needle)
        assert i != -1, needle
        return i

    # Byte order by file name: "outside/" sorts after every "docs/" record whatever
    # number its own file name carries.
    assert at("| 0002 |") < at("| 0006 |") < at("| 0009 |") < at("| 0017 |")
    assert at("| 0017 |") < at("| 0003 |")
    # Presentation, not identity: the validation key would render these 2, 6, 9, 17.
    for stripped in ("| 2 |", "| 6 |", "| 9 |", "| 17 |"):
        assert stripped not in page, stripped
    assert "|  | [No number](/decisions/no-number.md) | proposed | 2026-04-01 |  |  |" in page
    assert "[later](/decisions/0017-later.md)" in page
    assert "| nobody |" in page
    assert "[nobody](" not in page
    assert "| 0009 | [0009-mangled.md](/decisions/0009-mangled.md) |  |  |  |  |" in page
    gap = (
        "[Gap "
        + _BS
        + "`tick"
        + _BS
        + "` "
        + _BS
        + "| pipe "
        + _BS
        + "[b"
        + _BS
        + "] &lt;i&gt;](/decisions/0006-gap.md)"
    )
    assert gap in page
    assert "| 0003 | Elsewhere | accepted |" in page
    assert "](/0003-elsewhere.md)" not in page
    assert page.endswith("|" + _NL)


def test_build_decisions_page_hostile_file_name_cannot_break_out() -> None:
    from leji.viewer_cmd import build_decisions_page

    # A newline is a legal POSIX file-name byte, and a bare CommonMark destination
    # ends at one, so an unencoded name closes the link and injects everything after
    # it into the page as markdown.
    hostile = (
        "docs/decisions/0001-a.md)"
        + _NL
        + "| 9999 | [pwned](/evil.md) | forged | row |  |  |"
        + _NL
        + "[x](y.md"
    )
    page = build_decisions_page(
        _decisions_manifest("fixture"),
        [
            _decision_record(
                hostile,
                {"id": "a", "title": "A", "status": "accepted", "date": "2026-01-01"},
            )
        ],
    )
    rows = [
        line
        for line in page.split(_NL)
        if line.startswith("| ")
        and not line.startswith("| Number")
        and not line.startswith("| ---")
    ]
    assert len(rows) == 1
    assert "| 9999 |" not in page
    assert "[pwned](" not in page
    # Percent-encoded rather than escaped: a backslash does not help, because it is
    # the character itself that ends the destination.
    assert "%0A" in page
    assert "%20" in page


def test_build_decisions_page_plain_cells_stay_plain() -> None:
    import re as _re

    from leji.viewer_cmd import build_decisions_page

    records = [
        _decision_record(
            "docs/decisions/0001-a.md",
            {
                "id": "a",
                "title": "A",
                # Status is plain text by design, so it must not be able to render
                # as anything else; the date cell takes the same escape.
                "status": "[accepted](/evil.md)",
                "date": "[2026-01-01](/evil.md)",
                "supersededBy": "[gone](/evil.md)",
            },
        ),
        # Outside rootPath: named, never linked. Its own title must not smuggle a
        # link back in through the very cell that exists to keep it unlinked.
        _decision_record(
            "elsewhere/0002-b.md",
            {
                "id": "b",
                "title": "[B](/evil.md)",
                "status": "accepted",
                "date": "2026-01-02",
            },
        ),
    ]
    page = build_decisions_page(_decisions_manifest("[layer](/evil.md)"), records)

    # The escaped forms still CONTAIN "](/evil.md)"; what makes them inert is the
    # backslash on the opening bracket. So the blanket check is about an ACTIVE link.
    assert not _re.search(_ACTIVE_EVIL_LINK, page)
    for want in ("accepted", "2026-01-01", "gone", "B"):
        assert _BS + "[" + want + _BS + "](/evil.md)" in page
    assert page.startswith("# " + _BS + "[layer" + _BS + "](/evil.md): Decisions")


def test_build_decisions_page_first_listed_record_reserves_its_id() -> None:
    from leji.viewer_cmd import build_decisions_page

    # Two records share an id (a validation error this page does not adjudicate)
    # and the FIRST in byte order is outside rootPath, so it has no route.
    # Reserving on route rather than on listing would skip it and hand the link to
    # the second.
    records = [
        _decision_record(
            "docs/decisions/0002-in-root.md",
            {"id": "dup", "title": "In root", "status": "accepted", "date": "2026-01-02"},
        ),
        _decision_record(
            "docs/decisions/0003-pointer.md",
            {
                "id": "ptr",
                "title": "Pointer",
                "status": "superseded",
                "date": "2026-01-03",
                "supersededBy": "dup",
            },
        ),
        _decision_record(
            "archive/0001-out-of-root.md",
            {
                "id": "dup",
                "title": "Out of root",
                "status": "accepted",
                "date": "2026-01-01",
            },
        ),
    ]
    page = build_decisions_page(_decisions_manifest("fixture"), records)

    assert page.index("Out of root") < page.index("In root")
    assert "[dup](/decisions/0002-in-root.md)" not in page
    assert "| dup |" in page


def test_has_decisions_page() -> None:
    from leji.viewer_cmd import has_decisions_page

    assert has_decisions_page(_decisions_manifest("fixture"))
    no_decisions = _decisions_manifest("fixture")
    no_decisions["categories"] = {"domain": {"indexes": ["docs/context/domain.md"]}}
    assert not has_decisions_page(no_decisions)
    no_decisions["categories"]["decisions"] = {"indexes": []}
    assert not has_decisions_page(no_decisions)


# Both vectors below are the frozen TS reference's own output, read off a scratch run
# of packages/sdk/dist buildDecisionsPage rather than reasoned about.
_BOM = chr(0xFEFF)


def _one_record() -> list:
    return [
        _decision_record(
            "docs/decisions/0001-a.md",
            {"id": "a", "title": "A", "status": "accepted", "date": "2026-01-01"},
        )
    ]


def test_build_decisions_page_empty_viewer_title() -> None:
    """A DECLARED but empty viewer.title is a declared title: the reference resolves
    it with `?? name`, which falls back only on null/undefined, so the header renders
    with an empty title rather than the layer name. Truthiness would silently
    substitute the name and the three SDKs would disagree on the bytes."""
    from leji.viewer_cmd import build_decisions_page, build_manifest_page

    records = _one_record()

    declared_empty = _decisions_manifest("fixture")
    declared_empty["viewer"] = {"title": ""}
    assert build_decisions_page(declared_empty, records).split(_NL)[0] == "# : Decisions"

    # Absent title, and no viewer block at all, both fall back to the layer name.
    absent = _decisions_manifest("fixture")
    absent["viewer"] = {}
    assert build_decisions_page(absent, records).split(_NL)[0] == "# fixture: Decisions"
    assert (
        build_decisions_page(_decisions_manifest("fixture"), records).split(_NL)[0]
        == "# fixture: Decisions"
    )

    # The same read feeds the other generated surfaces, so they resolve it the same way.
    assert build_manifest_page(declared_empty, []).split(_NL)[0] == "# : Manifest"


def test_build_decisions_page_blank_checks_use_js_trim() -> None:
    """JS `.trim()` counts U+FEFF as whitespace; Python's default str.strip() does
    not. The reference blank-checks the decision title and the
    supersession pointer with `.trim()`, so a BOM-only value is blank to it: the title
    falls back to the file name and the pointer cell renders empty."""
    from leji.viewer_cmd import build_decisions_page

    title_only = [
        _decision_record(
            "docs/decisions/0001-a.md",
            {"id": "a", "title": _BOM, "status": "accepted", "date": "2026-01-01"},
        )
    ]
    page = build_decisions_page(_decisions_manifest("fixture"), title_only)
    assert "| 0001 | [0001-a.md](/decisions/0001-a.md) | accepted | 2026-01-01 |  |  |" in page

    pointer = [
        _decision_record(
            "docs/decisions/0001-a.md",
            {
                "id": "a",
                "title": "A",
                "status": "superseded",
                "date": "2026-01-01",
                "supersededBy": _BOM,
            },
        )
    ]
    page = build_decisions_page(_decisions_manifest("fixture"), pointer)
    assert "| 0001 | [A](/decisions/0001-a.md) | superseded | 2026-01-01 |  |  |" in page

    # Not blank either way: the BOM is stripped by _esc's own JS trim, leaving "x".
    mixed = [
        _decision_record(
            "docs/decisions/0001-a.md",
            {"id": "a", "title": _BOM + " x", "status": "accepted", "date": "2026-01-01"},
        )
    ]
    page = build_decisions_page(_decisions_manifest("fixture"), mixed)
    assert "| 0001 | [x](/decisions/0001-a.md) |" in page


def _fixture_sidebar_groups(name: str) -> tuple[Manifest, list[SidebarGroup]]:
    """A fixture layer's spine groups, built the way a generation pass builds
    them: every governed document handed over as an index entry. Read-only, so
    the fixture stays pristine."""
    from leji.viewer_cmd import build_sidebar_groups

    directory = str(FIXTURES / name)
    manifest = load_manifest(directory).manifest
    assert manifest is not None
    entries = [
        {"path": d.rel_path, "title": d.rel_path} for d in scan_categories(directory, manifest).docs
    ]
    return manifest, build_sidebar_groups(directory, manifest, entries)


def _group_rels(groups: list[SidebarGroup], label: str) -> list[str]:
    for g in groups:
        if g.label == label:
            return [e.rel for e in g.entries]
    raise AssertionError(f"no group labeled {label!r}")


def test_sidebar_order_follows_the_index_file() -> None:
    _manifest, groups = _fixture_sidebar_groups("valid-sidebar-order")
    # docs/context/domain.md declares zebra.md, then docs/domain/nested/, then
    # apple.md. The directory entry holds one position and the two documents it
    # expands to fill that position in path byte order.
    assert _group_rels(groups, "Domain context") == [
        "domain/zebra.md",
        "domain/nested/alpha.md",
        "domain/nested/beta.md",
        "domain/apple.md",
    ]


def test_sidebar_order_merges_whole_contributions() -> None:
    _manifest, groups = _fixture_sidebar_groups("valid-sidebar-order")
    # The system index (canonically the earlier category) declares rules, limits
    # and naming at positions 0, 1 and 2; the governance index declares approvals
    # at position 0. Positions are numbered per index file, so approvals still
    # renders last: contributions concatenate and nothing sorts across them.
    assert _group_rels(groups, "Shared context") == [
        "shared/rules.md",
        "shared/limits.md",
        "shared/naming.md",
        "shared/approvals.md",
    ]


def test_sidebar_order_subgroup_at_first_member_and_browse_zone_alphabetical() -> None:
    from leji.viewer_cmd import TreeNode, build_sidebar

    manifest, groups = _fixture_sidebar_groups("valid-sidebar-order")
    sidebar = build_sidebar(
        manifest,
        groups,
        [TreeNode(rel="zeta.md", title="Zeta"), TreeNode(rel="alpha.md", title="Alpha")],
    )
    assert (
        "- **Domain context**\n"
        "  - [Zebra](/domain/zebra.md)\n"
        "  - **Nested**\n"
        "    - [Alpha](/domain/nested/alpha.md)\n"
        "    - [Beta](/domain/nested/beta.md)\n"
        "  - [Apple](/domain/apple.md)"
    ) in sidebar
    # The reference tree is nobody's curated order, so it keeps sorting by name:
    # fed zeta before alpha, it still renders alpha first.
    assert "- **Reference**\n  - [Alpha](/alpha.md)\n  - [Zeta](/zeta.md)" in sidebar


def test_sidebar_order_hoisted_directory_keeps_its_declared_place() -> None:
    from leji.viewer_cmd import build_sidebar

    manifest, groups = _fixture_sidebar_groups("valid-sidebar-order")
    sidebar = build_sidebar(manifest, groups)
    # docs/context/practice.md is labeled "Business" and declares
    # docs/business/pricing.md, then the root-level docs/middle.md, then
    # docs/business/accounts.md. The label hoists the business/ level away, so its
    # two documents become siblings of middle.md and hold the places the index gave
    # them around it. Merging that level in after the fact and sorting by name
    # would render Accounts, Middle, Pricing: the exact reversal.
    assert (
        "- **Business**\n"
        "  - [Pricing](/business/pricing.md)\n"
        "  - [Middle](/middle.md)\n"
        "  - [Accounts](/business/accounts.md)"
    ) in sidebar


def test_sidebar_order_takes_the_winning_selector_position() -> None:
    _manifest, groups = _fixture_sidebar_groups("valid-records")
    # valid-records declares docs/domain/ (position 0), docs/records/ (position 1)
    # and then docs/records/escalation-policy.md (position 2) to override that
    # file's kind. The file selector wins the document, so its position is the
    # file selector's and the override renders after the directory it carved out of.
    assert _group_rels(groups, "Domain context") == [
        "domain/overview.md",
        "records/2026-07-03-status.md",
        "records/ledger.md",
        "records/escalation-policy.md",
    ]


def _group_entries(groups: list[SidebarGroup], label: str) -> list[tuple[str, str]]:
    for g in groups:
        if g.label == label:
            return [(e.rel, e.title) for e in g.entries]
    raise AssertionError(f"no group labeled {label!r}")


def test_sidebar_labels_a_governed_profile_outside_the_directory_takes_its_name() -> None:
    _manifest, groups = _fixture_sidebar_groups("valid-sidebar-profile-label")
    # docs/roles/planner.md is bound in `agents` and claimed by the governance
    # index; its frontmatter name labels it, as the Agents group labels a profile.
    # The plain document beside it keeps the filename label.
    assert _group_entries(groups, "Roles") == [
        ("roles/planner.md", "Plan Writer"),
        ("roles/charter.md", "Charter"),
    ]


def test_sidebar_labels_the_agents_group_keeps_its_members() -> None:
    _manifest, groups = _fixture_sidebar_groups("valid-sidebar-profile-label")
    # The bound profile outside the profiles directory is not among them.
    assert _group_entries(groups, "🤖 Agents") == [("agents/reviewer.md", "Release Reviewer")]


def test_sidebar_labels_a_governed_profile_whose_name_is_blank_falls_back_to_the_filename(
    tmp_path: Path,
) -> None:
    from leji.viewer_cmd import build_sidebar_groups

    layer = tmp_path / "layer"
    copy_tree(FIXTURES / "valid-sidebar-profile-label", layer)
    profile = layer / "docs" / "roles" / "planner.md"
    profile.write_text(
        profile.read_text(encoding="utf-8").replace("name: Plan Writer", 'name: " "'),
        encoding="utf-8",
    )
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    entries = [
        {"path": d.rel_path, "title": d.rel_path}
        for d in scan_categories(str(layer), manifest).docs
    ]
    groups = build_sidebar_groups(str(layer), manifest, entries)
    assert _group_entries(groups, "Roles")[0] == ("roles/planner.md", "Planner")


def test_sidebar_labels_a_governed_profile_whose_name_is_a_lone_bom_falls_back_to_the_filename(
    tmp_path: Path,
) -> None:
    """The reference blank-checks `name` with JS `.trim()`, which strips U+FEFF; a
    BOM-only name is blank to it and the label falls back to the filename."""
    from leji.viewer_cmd import build_sidebar_groups

    layer = tmp_path / "layer"
    copy_tree(FIXTURES / "valid-sidebar-profile-label", layer)
    profile = layer / "docs" / "roles" / "planner.md"
    profile.write_text(
        profile.read_text(encoding="utf-8").replace("name: Plan Writer", "name: " + _BOM),
        encoding="utf-8",
    )
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    entries = [
        {"path": d.rel_path, "title": d.rel_path}
        for d in scan_categories(str(layer), manifest).docs
    ]
    groups = build_sidebar_groups(str(layer), manifest, entries)
    assert _group_entries(groups, "Roles")[0] == ("roles/planner.md", "Planner")


def _rewritten_label_groups(tmp_path: Path, rel: str, rewrite) -> list[SidebarGroup]:
    """The spine groups of a valid-sidebar-profile-label copy with one file rewritten."""
    from leji.viewer_cmd import build_sidebar_groups

    layer = tmp_path / "layer"
    copy_tree(FIXTURES / "valid-sidebar-profile-label", layer)
    target = layer / rel
    target.write_text(rewrite(target.read_text(encoding="utf-8")), encoding="utf-8")
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    entries = [
        {"path": d.rel_path, "title": d.rel_path}
        for d in scan_categories(str(layer), manifest).docs
    ]
    return build_sidebar_groups(str(layer), manifest, entries)


_LABEL_TRIM_MANIFEST: Manifest = {"rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md"}


def test_sidebar_labels_a_governed_document_whose_title_is_a_lone_bom_falls_back_to_the_filename(
    tmp_path: Path,
) -> None:
    """The reference blank-checks `title` with JS `.trim()`, which strips U+FEFF; a
    BOM-only title is blank to it and the label falls back to the filename."""
    groups = _rewritten_label_groups(
        tmp_path, "docs/roles/charter.md", lambda text: f"---\ntitle: {_BOM}\n---\n{text}"
    )
    assert _group_entries(groups, "Roles")[1] == ("roles/charter.md", "Charter")


def test_sidebar_labels_an_index_h1_ending_in_a_bom_labels_its_group_without_it(
    tmp_path: Path,
) -> None:
    groups = _rewritten_label_groups(
        tmp_path,
        "docs/context/governance.md",
        lambda text: text.replace("# Roles\n", "# Roles" + _BOM + "\n"),
    )
    assert _group_rels(groups, "Roles") == ["roles/planner.md", "roles/charter.md"]


def test_sidebar_labels_an_index_h1_is_matched_as_the_reference_regex_matches_it(
    tmp_path: Path,
) -> None:
    """JS `\\s` matches U+00A0 and not U+0085: `#` then U+00A0 is an H1, and the
    U+0085 after `# ` stays in the label, which Python's own `\\s` would consume."""
    nbsp = _rewritten_label_groups(
        tmp_path / "nbsp",
        "docs/context/governance.md",
        lambda text: text.replace("# Roles\n", "#\u00a0Roles\n"),
    )
    assert _group_rels(nbsp, "Roles") == ["roles/planner.md", "roles/charter.md"]
    nel = _rewritten_label_groups(
        tmp_path / "nel",
        "docs/context/governance.md",
        lambda text: text.replace("# Roles\n", "# \u0085Roles\n"),
    )
    assert _group_rels(nel, "\u0085Roles") == ["roles/planner.md", "roles/charter.md"]


def test_index_titles_a_documents_first_heading_is_hash_whitespace_then_text_on_one_line(
    tmp_path: Path,
) -> None:
    def heading(line: str):
        def edit(layer: Path) -> None:
            charter = layer / "docs" / "roles" / "charter.md"
            text = charter.read_text(encoding="utf-8")
            charter.write_text(text.replace("# Charter\n", line), encoding="utf-8")

        return edit

    def whole_body(layer: Path) -> None:
        (layer / "docs" / "roles" / "charter.md").write_text("#   ", encoding="utf-8")

    def dot_md(layer: Path) -> None:
        (layer / "docs" / "roles" / ".md").write_text("#   ", encoding="utf-8")
        index = layer / "docs" / "context" / "governance.md"
        index.write_text(
            index.read_text(encoding="utf-8").replace(
                "- path: docs/roles/charter.md\n",
                "- path: docs/roles/charter.md\n- path: docs/roles/.md\n",
            ),
            encoding="utf-8",
        )

    charter = "docs/roles/charter.md"
    rows = [
        ("#\u00a0Charter", charter, heading("#\u00a0Charter\n"), "Charter"),
        ("# \ufeffCharter", charter, heading("# \ufeffCharter\n"), "Charter"),
        ("# \u0085Charter", charter, heading("# \u0085Charter\n"), "\u0085Charter"),
        ("x\\r# Charter", charter, heading("x\r# Charter\n"), "Charter"),
        ("#   , then prose", charter, heading("#   \n"), "charter"),
        ("#   \\n# Charter", charter, heading("#   \n# Charter\n"), "Charter"),
        ("#\\nCharter", charter, heading("#\nCharter\n"), "charter"),
        ("the whole body is #   ", charter, whole_body, "charter"),
        ("docs/roles/.md whose whole body is #   ", "docs/roles/.md", dot_md, ".md"),
    ]
    for n, (label, rel, edit, want) in enumerate(rows):
        layer = tmp_path / str(n)
        copy_tree(FIXTURES / "valid-sidebar-profile-label", layer)
        edit(layer)
        manifest = load_manifest(str(layer)).manifest
        assert manifest is not None
        index = generate_index(str(layer), manifest).index
        assert index is not None
        titles = [e["title"] for e in index["entries"] if e["path"] == rel]
        assert titles == [want], f"{label!r}: the index title of {rel}"


def test_sidebar_labels_an_index_files_hash_line_with_nothing_after_it_is_no_heading(
    tmp_path: Path,
) -> None:
    from leji.viewer_cmd import build_sidebar_groups

    def label(groups: list[SidebarGroup]) -> str | None:
        members = ["roles/planner.md", "roles/charter.md"]
        return next((g.label for g in groups if [e.rel for e in g.entries] == members), None)

    governance = "docs/context/governance.md"
    rows = [
        ("#   , then prose", lambda text: text.replace("# Roles\n", "#   \n"), "governance"),
        ("#   \\n# Roles", lambda text: text.replace("# Roles\n", "#   \n# Roles\n"), "Roles"),
        ("#\\nRoles", lambda text: text.replace("# Roles\n", "#\nRoles\n"), "governance"),
        (
            "the body ends in #   ",
            lambda text: text.replace("# Roles\n", "") + "#   ",
            "governance",
        ),
    ]
    for n, (case, rewrite, want) in enumerate(rows):
        groups = _rewritten_label_groups(tmp_path / str(n), governance, rewrite)
        assert label(groups) == want, case
    # An index file moved to a name that prettifies to nothing labels its group with the name.
    for name, want in [("--.md", "--"), (".md", ".md")]:
        layer = tmp_path / ("moved" + name)
        copy_tree(FIXTURES / "valid-sidebar-profile-label", layer)
        moved = f"docs/context/{name}"
        text = (layer / governance).read_text(encoding="utf-8")
        (layer / moved).write_text(text.replace("# Roles\n", "#   \n"), encoding="utf-8")
        (layer / governance).unlink()
        manifest_path = layer / "leji.json"
        manifest_path.write_text(
            manifest_path.read_text(encoding="utf-8").replace(f'"{governance}"', f'"{moved}"'),
            encoding="utf-8",
        )
        manifest = load_manifest(str(layer)).manifest
        assert manifest is not None, f"the manifest naming {moved} must load"
        entries = [
            {"path": d.rel_path, "title": d.rel_path}
            for d in scan_categories(str(layer), manifest).docs
        ]
        groups = build_sidebar_groups(str(layer), manifest, entries)
        assert label(groups) == want, f"{moved}: #   , then prose"


def test_sidebar_labels_a_group_directory_ending_in_a_bom_prettifies_without_it() -> None:
    from leji.viewer_cmd import SidebarEntry, build_sidebar

    group = SidebarGroup(
        label="Roles",
        entries=[
            SidebarEntry(rel="roles/a.md", title="A"),
            SidebarEntry(rel="roles/sub" + _BOM + "/b.md", title="B"),
        ],
    )
    lines = build_sidebar(_LABEL_TRIM_MANIFEST, [group]).split("\n")
    assert "  - **Sub**" in lines
    assert not any("Sub" + _BOM in line for line in lines)


def test_sidebar_labels_a_group_label_ending_in_a_bom_still_hoists_its_matching_directory() -> None:
    """A pin: the label key drops every character but letters, digits and spaces
    before it trims, so the BOM is gone either way."""
    from leji.viewer_cmd import SidebarEntry, build_sidebar

    group = SidebarGroup(
        label="Roles" + _BOM,
        entries=[
            SidebarEntry(rel="roles/roles/a.md", title="A"),
            SidebarEntry(rel="roles/b.md", title="B"),
        ],
    )
    lines = build_sidebar(_LABEL_TRIM_MANIFEST, [group]).split("\n")
    assert "  - **Roles**" not in lines
    assert "  - [A](/roles/roles/a.md)" in lines


def test_assignment_order_spends_failed_expansions_and_compacts_bad_lines(
    tmp_path: Path,
) -> None:
    """The convention _sidebar.md parity cannot observe, pinned directly: positions
    enumerate PARSED entries, so a malformed, invalid or duplicate line spends no
    place, while an entry that parsed and then failed to expand does spend its own.
    The index below parses to four entries, and good3 lands at 3 rather than at its
    sixth line: the three rejected lines cost nothing, the missing file costs one."""
    from leji.layer import resolve_category_assignments

    layer = tmp_path / "layer"
    (layer / "docs" / "context").mkdir(parents=True)
    (layer / "docs" / "domain").mkdir(parents=True)
    (layer / "leji.json").write_text(
        json.dumps(
            {
                "leji": "1.0",
                "name": "fixture",
                "rootPath": "docs/",
                "bootProfilePath": "docs/boot-profile.md",
                "categories": {"domain": {"indexes": ["docs/context/domain.md"]}},
                "owners": {"primary": {"name": "Fixture Owner"}},
            }
        )
    )
    (layer / "docs" / "boot-profile.md").write_text("# Boot Profile\n\n## Identity\n\nA fixture.\n")
    for n in ("good1", "good2", "good3"):
        (layer / "docs" / "domain" / f"{n}.md").write_text(f"# {n}\n\nbody\n")
    (layer / "docs" / "context" / "domain.md").write_text(
        "# Domain context\n"
        "\n"
        "```leji-index\n"
        "- path: docs/domain/good1.md\n"  # parsed, expands         -> pos 0
        "- path: docs/domain/missing.md\n"  # parsed, expansion fails -> spends pos 1
        "- path: docs/domain/good2.md\n"  # parsed, expands         -> pos 2
        "- path: docs/domain/good1.md\n"  # duplicate: no entry, spends nothing
        "- path: \n"  # no path: no entry, spends nothing
        "not an entry line\n"  # malformed: no entry, spends nothing
        "- path: docs/domain/good3.md\n"  # parsed, expands         -> pos 3
        "```\n"
    )
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    assignments, _findings, _shadowed = resolve_category_assignments(str(layer), manifest)
    assert assignments["docs/domain/good1.md"].order == 0
    assert assignments["docs/domain/good2.md"].order == 2
    assert assignments["docs/domain/good3.md"].order == 3


def test_layer_scans_return_paths_in_byte_order(tmp_path: Path) -> None:
    # Two file names differing only in one character: U+E000 is EE 80 80 in UTF-8 and
    # U+10000 is F0 90 80 80, so bytes put U+E000 first. Python's own string order is by
    # code point, which agrees; the Node SDK compares UTF-16 code units, whose lead
    # surrogate D800 sorts below E000, so it has to sort these bytewise to match. Both
    # scans are shared primitives whose order reaches generated output (the index and
    # the sidebar, the Agents group straight off the profile scan's walk), so all three
    # SDKs return the same sequence.
    layer = tmp_path / "layer"
    (layer / "docs" / "decisions").mkdir(parents=True)
    (layer / "docs" / "agents").mkdir(parents=True)
    (layer / "docs" / "context").mkdir(parents=True)
    pua = "docs/decisions/2-\ue000.md"
    astral = "docs/decisions/2-\U00010000.md"
    pua_profile = "docs/agents/role-\ue000.md"
    astral_profile = "docs/agents/role-\U00010000.md"
    (layer / "leji.json").write_text(
        json.dumps(
            {
                "leji": "1.0",
                "name": "byte-order",
                "rootPath": "docs/",
                "bootProfilePath": "docs/boot-profile.md",
                "categories": {"decisions": {"indexes": ["docs/context/decisions.md"]}},
                "owners": {"primary": {"name": "Fixture Owner"}},
            }
        )
    )
    (layer / "docs" / "boot-profile.md").write_text("# Boot Profile\n")
    (layer / "docs" / "context" / "decisions.md").write_text(
        "# Decisions\n\n```leji-index\n- path: docs/decisions/\n```\n"
    )
    for rel in (pua, astral):
        (layer / rel).write_text(
            "---\nid: d\ntitle: D\nstatus: accepted\ndate: 2026-09-14\n---\n\n# D\n"
        )
    for rel in (pua_profile, astral_profile):
        (layer / rel).write_text("---\nid: r\nname: R\nrole: r\n---\n\n# R\n")

    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    assert [r.rel_path for r in scan_decision_records(str(layer), manifest)] == [pua, astral]
    # scan_agent_profiles hands walk_md's order straight to the viewer's Agents group.
    assert [p.rel_path for p in scan_agent_profiles(str(layer), manifest)] == [
        pua_profile,
        astral_profile,
    ]
