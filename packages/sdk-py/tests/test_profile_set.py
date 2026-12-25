"""The profile set (spec/boot-profile.md): every profile under ``agentProfilesPath`` and
every file the ``agents`` map names. Conformance's core-profile item, validate's
``profile-required`` and freshness each read the whole set (mirrors
packages/sdk/test/profile-set.test.ts)."""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

import pytest

from leji import conformance_report, freshness_report, load_manifest, validate_layer

REPO_ROOT = Path(__file__).resolve().parents[3]

CORE = "docs/roles/core.md"
IN_DIR = "docs/agents/core.md"
PASS = ("pass", None)
NO_PROFILE = ("fail", "no valid agent profile found")
NO_CORE = ("fail", 'no valid profile declares role "core"')


def _can_link() -> bool:
    with tempfile.TemporaryDirectory(prefix="leji-profile-set-fs-") as d:
        try:
            os.symlink("target.md", os.path.join(d, "link.md"))
        except OSError:
            return False
    return True


needs_links = pytest.mark.skipif(
    not _can_link(), reason="the test cannot make a symbolic link here"
)
needs_modes = pytest.mark.skipif(
    sys.platform == "win32" or os.geteuid() == 0,
    reason="a file with mode 000 is still readable here",
)


def _layer(
    tmp_path: Path,
    fixture: str,
    core: str | None = None,
    name: str = "layer",
    agents: dict[str, str] | None = None,
) -> Path:
    """A copy of a shared fixture, with its core profile bound from ``core``, and any
    further bindings before it."""
    root = tmp_path / name / "layer"
    shutil.copytree(REPO_ROOT / "fixtures" / fixture, root)
    if core is not None:
        file = root / "leji.json"
        manifest = json.loads(file.read_text(encoding="utf-8"))
        manifest["agents"] = {**(agents or {}), **manifest["agents"], "core": core}
        file.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return root


def _link(root: Path, rel: str, target: str) -> None:
    (root / rel).parent.mkdir(parents=True, exist_ok=True)
    (root / rel).symlink_to(target)


def _core(review_after: str) -> str:
    """A core profile with a review horizon, as authored."""
    return (
        "---\nid: core\nname: Core\nrole: core\nrequiredRead:\n  - docs/boot-profile.md\n"
        f"mustAskWhen:\n  - never\nfreshness:\n  reviewAfter: {review_after}\n---\n\n# Core\n"
    )


def _link_core(root: Path, to: str) -> None:
    """Move the fixture's core profile, leaving a link to it at the bound path."""
    target = Path(os.path.normpath(root / to))
    target.parent.mkdir(parents=True, exist_ok=True)
    bound = root / CORE
    bound.rename(target)
    bound.symlink_to(os.path.relpath(target, bound.parent))


def _expire(root: Path, rel: str) -> None:
    """Give a profile a review horizon that has passed."""
    file = root / rel
    text = file.read_text(encoding="utf-8")
    expired = text.replace("\nrole: ", "\nfreshness:\n  reviewAfter: 2020-01-01\nrole: ")
    file.write_text(expired, encoding="utf-8")


def _core_item(root: Path) -> tuple[str, str | None]:
    item = next(i for i in conformance_report(str(root)).items if i.id == "agent-profiles")
    return item.status, item.detail


def _rules(root: Path) -> list[str]:
    return [f.rule for f in validate_layer(str(root)).findings]


def _errors(root: Path) -> list[str]:
    findings = validate_layer(str(root)).findings
    return [f"{f.rule} {f.path}" for f in findings if f.severity == "error"]


def _freshness(root: Path) -> tuple[int, list[str]]:
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None
    report = freshness_report(str(root), manifest)
    return report.declared, [i["path"] for i in report.expired]


@pytest.mark.parametrize(
    ("fixture", "expected"),
    [
        ("valid-profile-core-bound-outside", PASS),
        ("valid-profile-core-bound-only", PASS),
        ("invalid-governed-no-core-profile", NO_CORE),
        ("invalid-governed-no-profile", NO_PROFILE),
    ],
)
def test_conformance_counts_a_core_profile_bound_from_outside_the_profiles_directory(
    tmp_path: Path, fixture: str, expected: tuple[str, str | None]
) -> None:
    assert _core_item(_layer(tmp_path, fixture)) == expected


def test_a_bound_core_profile_that_is_not_valid_does_not_count(tmp_path: Path) -> None:
    root = _layer(tmp_path, "valid-profile-core-bound-outside")
    (root / CORE).write_text("---\nrole: core\n---\n\n# Core\n", encoding="utf-8")
    assert _core_item(root) == NO_CORE


@needs_links
def test_a_core_profile_bound_through_a_link_inside_the_root_counts(tmp_path: Path) -> None:
    root = _layer(tmp_path, "valid-profile-core-bound-only")
    _link_core(root, "docs/shared/core.md")
    assert _core_item(root) == PASS
    assert _errors(root) == []


@needs_links
def test_a_core_profile_bound_as_a_link_in_the_profiles_directory_counts_for_every_reader(
    tmp_path: Path,
) -> None:
    root = _layer(tmp_path, "valid-profile-core-bound-only", core=IN_DIR)
    _link(root, IN_DIR, "../roles/core.md")
    _expire(root, CORE)
    assert _core_item(root) == PASS
    assert _errors(root) == []
    assert _freshness(root) == (2, [IN_DIR])


@needs_links
def test_a_link_in_the_profiles_directory_to_a_profile_the_set_holds_adds_nothing(
    tmp_path: Path,
) -> None:
    fixture = "valid-profile-core-bound-outside"
    # To another profile in the directory: the reviewer's base stays one profile.
    inside = _layer(tmp_path, fixture, core=IN_DIR, name="inside")
    (inside / CORE).rename(inside / "docs/agents/base.md")
    _link(inside, IN_DIR, "base.md")
    _expire(inside, "docs/agents/base.md")
    assert _errors(inside) == []
    assert _freshness(inside) == (2, ["docs/agents/base.md"])

    # To a profile bound outside it.
    outside = _layer(tmp_path, fixture, core=CORE, name="outside", agents={"base": IN_DIR})
    _link(outside, IN_DIR, "../roles/core.md")
    _expire(outside, CORE)
    assert _errors(outside) == []
    assert _freshness(outside) == (2, [CORE])

    # Two links to one file: the first path names it, whatever the order of the map.
    base = {"base": "docs/agents/b.md"}
    twice = _layer(tmp_path, fixture, core="docs/agents/a.md", name="twice", agents=base)
    _link(twice, "docs/agents/a.md", "../roles/core.md")
    _link(twice, "docs/agents/b.md", "../roles/core.md")
    _expire(twice, CORE)
    assert _errors(twice) == []
    assert _freshness(twice) == (2, ["docs/agents/a.md"])


@needs_links
def test_validate_reports_a_bound_link_in_the_profiles_directory_whose_profile_is_not_valid(
    tmp_path: Path,
) -> None:
    """The reviewer inherits it, so a silent refusal would leave the reviewer unresolved."""
    root = _layer(tmp_path, "valid-profile-core-bound-outside", core=IN_DIR)
    (root / CORE).write_text(_core('"2020-13-45"'), encoding="utf-8")
    _link(root, IN_DIR, "../roles/core.md")
    assert _errors(root) == [f"profile-frontmatter {IN_DIR}"]
    assert _core_item(root) == NO_CORE


NOT_COUNTED = pytest.mark.parametrize(
    ("fixture", "expected"),
    [
        ("valid-profile-core-bound-outside", NO_CORE),
        ("valid-profile-core-bound-only", NO_PROFILE),
    ],
)


def _assert_not_counted(root: Path, expected: tuple[str, str | None], rule: str) -> None:
    assert _core_item(root) == expected
    assert rule in _rules(root)
    assert ("profile-required" in _rules(root)) is (expected == NO_PROFILE)


@needs_links
@NOT_COUNTED
def test_a_bound_core_profile_whose_link_leaves_the_root_does_not_count(
    tmp_path: Path, fixture: str, expected: tuple[str, str | None]
) -> None:
    root = _layer(tmp_path, fixture, name="outside")
    _link_core(root, "../core.md")
    _assert_not_counted(root, expected, "path-escapes-root")

    in_dir = _layer(tmp_path, fixture, core=IN_DIR, name="in-dir")
    (in_dir / CORE).rename(in_dir.parent / "core.md")
    _link(in_dir, IN_DIR, "../../../core.md")
    _assert_not_counted(in_dir, expected, "path-escapes-root")


@NOT_COUNTED
@pytest.mark.parametrize("core", ["docs/roles/absent.md", "docs/agents/absent.md"])
def test_a_bound_core_profile_whose_file_is_missing_does_not_count(
    tmp_path: Path, fixture: str, expected: tuple[str, str | None], core: str
) -> None:
    root = _layer(tmp_path, fixture, core=core)
    _assert_not_counted(root, expected, "missing-declared-file")


# The fixture's one document declares a horizon of its own, so each count is one more.
def test_freshness_reports_a_horizon_on_a_profile_bound_outside_every_category(
    tmp_path: Path,
) -> None:
    root = _layer(tmp_path, "valid-profile-core-bound-outside")
    _expire(root, CORE)
    assert _freshness(root) == (2, [CORE])


def test_freshness_reports_a_bound_profile_that_is_also_a_category_document_once(
    tmp_path: Path,
) -> None:
    root = _layer(tmp_path, "valid-profile-core-bound-outside", core="docs/domain/core.md")
    (root / CORE).rename(root / "docs/domain/core.md")
    _expire(root, "docs/domain/core.md")
    assert _freshness(root) == (2, ["docs/domain/core.md"])


@needs_links
@pytest.mark.parametrize("target", ["docs/domain/core.md", "docs/agents/core.md"])
def test_freshness_reports_a_file_that_two_paths_reach_once(tmp_path: Path, target: str) -> None:
    """The binding is a link to a category document, which the category pass names, or to
    a profile in the directory, where the first path in order names the file."""
    root = _layer(tmp_path, "valid-profile-core-bound-outside")
    _link_core(root, target)
    _expire(root, target)
    assert _freshness(root) == (2, [target])


@needs_links
def test_freshness_reports_a_file_that_two_category_paths_reach_once(tmp_path: Path) -> None:
    root = _layer(tmp_path, "valid-profile-core-bound-outside", core="docs/links/b.md")
    _link(root, "docs/links/a.md", "../roles/core.md")
    _link(root, "docs/links/b.md", "../roles/core.md")
    index = root / "docs/context/domain.md"
    entries = "- path: docs/domain/\n- path: docs/links/a.md\n- path: docs/links/b.md\n"
    text = index.read_text(encoding="utf-8").replace("- path: docs/domain/\n", entries)
    index.write_text(text, encoding="utf-8")
    _expire(root, CORE)
    assert _freshness(root) == (2, ["docs/links/a.md"])


@needs_modes
def test_freshness_leaves_out_a_bound_profile_that_cannot_be_read(tmp_path: Path) -> None:
    root = _layer(tmp_path, "valid-profile-core-bound-outside")
    _expire(root, CORE)
    (root / CORE).chmod(0o000)
    try:
        assert _freshness(root) == (1, [])
    finally:
        (root / CORE).chmod(0o644)


@pytest.mark.parametrize("bad", ["docs/agents/bad\0.md", "docs/roles/bad\0.md"])
def test_freshness_leaves_out_a_bound_path_with_a_null_character(tmp_path: Path, bad: str) -> None:
    root = _layer(tmp_path, "valid-profile-core-bound-outside", core=CORE, agents={"bad": bad})
    _expire(root, CORE)
    assert _freshness(root) == (2, [CORE])


@pytest.mark.parametrize("directory", ["docs/agents", "docs/roles"])
def test_freshness_leaves_out_a_bound_path_that_does_not_encode(
    tmp_path: Path, directory: str
) -> None:
    """The manifest reader refuses such a path, so only a caller's own manifest holds one."""
    root = _layer(tmp_path, "valid-profile-core-bound-outside")
    _expire(root, CORE)
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None
    manifest["agents"]["bad"] = f"{directory}/bad\ud800.md"
    report = freshness_report(str(root), manifest)
    assert (report.declared, [i["path"] for i in report.expired]) == (2, [CORE])


@pytest.mark.parametrize("directory", ["docs/agents", "docs/roles"])
def test_freshness_leaves_out_a_bound_path_that_is_too_long(tmp_path: Path, directory: str) -> None:
    bad = {"bad": f"{directory}/{'x' * 300}.md"}
    root = _layer(tmp_path, "valid-profile-core-bound-outside", core=CORE, agents=bad)
    _expire(root, CORE)
    assert _freshness(root) == (2, [CORE])
