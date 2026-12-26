"""Onboarding overhaul tests, mirroring packages/sdk/test/onboarding.test.ts."""

import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import (
    ConformanceResult,
    DetectedHost,
    PlanEntry,
    adapter_content,
    adopt_layer,
    conformance_report,
    detect_hosts,
    init_layer,
    load_manifest,
    render_detect,
    render_explain,
    render_write_plan,
    validate_layer,
    write_index,
)
from leji.conformance import ChecklistItem
from leji.ecosystem import detect_ecosystem
from leji.indexgen import check_index
from leji.init_cmd import add_agent, ensure_local_hook, entering_adopted


def _git_init(dir_: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=dir_, check=True)


def _git_commit_all(dir_: Path) -> None:
    """Stage and commit everything so the working tree is clean before init/adopt
    runs (the dirty-tree guard refuses an uncommitted tree)."""
    subprocess.run(["git", "add", "-A"], cwd=dir_, check=True)
    subprocess.run(
        ["git", "-c", "user.name=T", "-c", "user.email=t@e.com", "commit", "-q", "-m", "seed"],
        cwd=dir_,
        check=True,
    )


def test_init_dry_run_writes_nothing_and_reports_plan(tmp_path: Path) -> None:
    (tmp_path / "CLAUDE.md").write_text("some existing agent config\n", encoding="utf-8")
    result = init_layer(str(tmp_path), yes=True, dry_run=True)

    assert result.dry_run is True
    assert result.written == []
    assert not (tmp_path / "leji.json").exists(), "dry-run creates no manifest"

    creates = [e.rel for e in result.plan if e.status == "create"]
    assert "leji.json" in creates
    assert ".leji/work/onboarding-brief.md" in creates
    # The existing vendor file is detected and explicitly left untouched.
    untouched = next((e for e in result.plan if e.rel == "CLAUDE.md"), None)
    assert untouched is not None and untouched.status == "wont-modify"


def test_init_writes_brief_in_workspace_role_excluded_from_index(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True, level="indexed", name="acme-context")

    brief = tmp_path / ".leji" / "work" / "onboarding-brief.md"
    assert brief.is_file(), "brief is written"

    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    result = write_index(str(tmp_path), manifest)
    indexed_paths = [e["path"] for e in result.index["entries"]]
    assert not any(".leji" in p for p in indexed_paths), (
        "the transient brief never appears in the generated index"
    )


def test_validate_content_warns_on_fresh_scaffold_never_errors(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True)
    result = validate_layer(str(tmp_path), content=True)

    rules = [f.rule for f in result.findings]
    assert "content-identity" in rules, "flags the generic identity"
    assert "content-placeholder" in rules, "flags placeholder text"
    assert "content-thin" in rules, "flags thin categories"
    # Content findings are warning-only; the layer remains error-free.
    assert [f for f in result.findings if f.severity == "error"] == []


def test_validate_without_content_emits_no_content_findings(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True)
    result = validate_layer(str(tmp_path))
    assert not any(f.rule.startswith("content-") for f in result.findings)


def test_populated_layer_passes_content_lint_clean(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True)
    # Replace the placeholder scaffold with real, repo-specific content.
    (tmp_path / "docs" / "boot-profile.md").write_text(
        (
            "# Boot Profile\n"
            "\n"
            "## Identity\n"
            "\n"
            "Acme is a B2B invoicing platform in production since 2024.\n"
            "\n"
            "## Loading\n"
            "\n"
            "- docs/engineering/invariants.md: the rules every change lives with\n"
            "\n"
            "## Posture\n"
            "\n"
            "- Proceed without asking: doc fixes.\n"
            "- Stop and ask: settlement math.\n"
            "- Never: bypass the ledger.\n"
            "\n"
            "## Maintenance\n"
            "\n"
            "Append to docs/decisions when you change this layer.\n"
        ),
        encoding="utf-8",
    )
    (tmp_path / "docs" / "product" / "glossary.md").write_text(
        "---\nsummary: terms\n---\n\n# Glossary\n\n"
        "- Invoice: a request for payment.\n"
        "- Credit note: reduces an invoice.\n"
        "- Settlement: matching funds to invoices.\n",
        encoding="utf-8",
    )
    (tmp_path / "docs" / "engineering" / "invariants.md").write_text(
        "---\nsummary: rules\n---\n\n# System Invariants\n\n"
        "- Money is integer minor units.\n"
        "- Invoices are immutable once sent.\n"
        "- The ledger is the source of truth.\n",
        encoding="utf-8",
    )
    (tmp_path / "docs" / "work" / "conventions.md").write_text(
        "---\nsummary: habits\n---\n\n# Conventions\n\n"
        "- Name a migration by its date.\n"
        "- Ship behind a flag.\n"
        "- One change per pull request.\n",
        encoding="utf-8",
    )
    (tmp_path / "docs" / "governance" / "operating-rules.md").write_text(
        "---\nsummary: gates\n---\n\n# Operating Rules\n\n"
        "- An agent may fix a document.\n"
        "- A person approves a deploy.\n"
        "- A person approves a refund.\n",
        encoding="utf-8",
    )
    result = validate_layer(str(tmp_path), content=True)
    leftover = [f.rule for f in result.findings if f.rule.startswith("content-")]
    assert not leftover, f"expected no content findings, got: {leftover}"


def test_detect_hosts_ranks_by_signal_strength(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "AGENTS.md").write_text("codex config\n", encoding="utf-8")  # codex: project-present
    home = tmp_path / "home"
    (home / ".gemini").mkdir(parents=True)  # gemini: installed-likely
    hosts = detect_hosts(
        str(repo),
        homedir=str(home),
        platform="linux",
        has_binary=lambda b: b == "claude",  # claude: confirmed
    )
    assert [h.id for h in hosts] == ["claude-code", "codex", "gemini"]
    assert hosts[0].strength == "confirmed"
    assert next(h for h in hosts if h.id == "codex").strength == "project-present"
    assert next(h for h in hosts if h.id == "gemini").strength == "installed-likely"


def test_detect_hosts_requires_executable_bit_on_posix(tmp_path: Path) -> None:
    # Mirrors 'detectHosts requires an executable bit on POSIX' in
    # packages/sdk/test/onboarding.test.ts: a non-executable file on PATH is not
    # a confirmed host. Drives the real PATH probe (no has_binary injection).
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    claude = bin_dir / "claude"
    claude.write_text("#!/bin/sh\n", encoding="utf-8")
    claude.chmod(0o755)  # executable
    codex = bin_dir / "codex"
    codex.write_text("plain text\n", encoding="utf-8")
    codex.chmod(0o644)  # NOT executable
    home = tmp_path / "home"
    home.mkdir()
    hosts = detect_hosts(
        str(tmp_path / "root"),
        env={"PATH": str(bin_dir)},
        homedir=str(home),
        platform="linux",
    )
    by_id = {h.id: h for h in hosts}
    assert by_id["claude-code"].on_path is True, "executable claude is confirmed on PATH"
    # codex has no executable on PATH and no repo/user signal, so it is absent.
    assert "codex" not in by_id, "a non-executable file named codex is not a confirmed host"


def test_init_agent_wires_redirect_and_validates_clean(tmp_path: Path) -> None:
    res = init_layer(str(tmp_path), yes=True, agent="claude-code")
    assert "CLAUDE.md" not in res.written, "init --agent no longer creates a vendor adapter"
    assert not (tmp_path / "CLAUDE.md").exists()
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert "vendorAdapters" not in manifest
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    result = validate_layer(str(tmp_path))
    assert [f for f in result.findings if f.severity == "error"] == []


def test_init_agent_never_overwrites_existing_entrypoint(tmp_path: Path) -> None:
    (tmp_path / "CLAUDE.md").write_text("my own config\n", encoding="utf-8")
    res = init_layer(str(tmp_path), yes=True, agent="claude-code")
    assert "CLAUDE.md" not in res.written
    assert (tmp_path / "CLAUDE.md").read_text(encoding="utf-8") == "my own config\n"
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert "vendorAdapters" not in manifest


def test_init_agent_rejects_unlaunchable_host(tmp_path: Path) -> None:
    # --agent names the handoff host, so an unknown value is a usage error naming
    # the accepted set, the way --mode and --level reject theirs. It is checked
    # before any filesystem work, so the directory is left untouched.
    with pytest.raises(RuntimeError) as excinfo:
        init_layer(str(tmp_path), yes=True, agent="frobnicate")
    assert str(excinfo.value) == (
        '--agent must be a launchable host (claude-code, codex); got "frobnicate"'
    )
    assert not (tmp_path / "leji.json").exists()


def test_init_writes_portable_agents_pointer_by_default_and_validates_clean(
    tmp_path: Path,
) -> None:
    res = init_layer(str(tmp_path), yes=True)
    assert "AGENTS.md" in res.written
    assert (tmp_path / "AGENTS.md").read_text(encoding="utf-8") == (
        "Read ./docs/boot-profile.md first. "
        "It is the canonical context entrypoint for this repository. "
        "If this conversation begins with a summary of earlier work, "
        "read that file's 'Resuming from a summary' section before any other step.\n"
    )
    # The pointer is the well-known portable adapter; no manifest declaration needed.
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert "vendorAdapters" not in manifest
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    v = validate_layer(str(tmp_path))
    assert [f for f in v.findings if f.severity == "error"] == []


def test_init_no_agents_skips_portable_agents_pointer(tmp_path: Path) -> None:
    res = init_layer(str(tmp_path), yes=True, no_agents=True)
    assert "AGENTS.md" not in res.written
    assert not (tmp_path / "AGENTS.md").exists()


def test_init_never_touches_existing_agents_md(tmp_path: Path) -> None:
    (tmp_path / "AGENTS.md").write_text("my own instructions\n", encoding="utf-8")
    res = init_layer(str(tmp_path), yes=True)
    assert "AGENTS.md" not in res.written
    assert (tmp_path / "AGENTS.md").read_text(encoding="utf-8") == "my own instructions\n"
    entry = next((e for e in res.plan if e.rel == "AGENTS.md"), None)
    assert entry is not None and entry.status == "wont-modify"


def test_adopt_writes_portable_agents_pointer_only_when_absent(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "README.md").write_text("# Docs\n", encoding="utf-8")
    _git_commit_all(tmp_path)
    res = adopt_layer(str(tmp_path), yes=True)
    assert "AGENTS.md" in res.written
    assert (tmp_path / "AGENTS.md").read_text(encoding="utf-8") == (
        "Read ./docs/boot-profile.md first. "
        "It is the canonical context entrypoint for this repository. "
        "If this conversation begins with a summary of earlier work, "
        "read that file's 'Resuming from a summary' section before any other step.\n"
    )


def test_adopt_no_agents_skips_pointer_existing_agents_md_keeps_migrate_flow(
    tmp_path: Path,
) -> None:
    skip_dir = tmp_path / "skip"
    skip_dir.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=skip_dir, check=True)
    skipped = adopt_layer(str(skip_dir), yes=True, no_agents=True)
    assert "AGENTS.md" not in skipped.written
    assert not (skip_dir / "AGENTS.md").exists()

    dir_ = tmp_path / "present"
    dir_.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=dir_, check=True)
    (dir_ / "AGENTS.md").write_text("Team instructions here.\n", encoding="utf-8")
    _git_commit_all(dir_)
    res = adopt_layer(str(dir_), yes=True)
    # Present file: content migrated, original untouched, no pointer overwrite.
    assert "AGENTS.md" not in res.written
    assert res.migrated == ["AGENTS.md"]
    assert (dir_ / "AGENTS.md").read_text(encoding="utf-8") == "Team instructions here.\n"


def test_adopt_reuses_docs_root_and_migrates_vendor_content_draft(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "README.md").write_text("# Docs\n", encoding="utf-8")
    (tmp_path / "CLAUDE.md").write_text("Always run tests. Use 3-space indent.\n", encoding="utf-8")
    _git_commit_all(tmp_path)

    res = adopt_layer(str(tmp_path), yes=True)
    assert res.detected_root == "docs/"
    assert res.migrated == ["CLAUDE.md"]
    assert res.draft is True, "a non-redirecting vendor file makes it a draft"

    # Original is untouched; content migrated into a Leji-owned governance doc.
    assert (tmp_path / "CLAUDE.md").read_text(
        encoding="utf-8"
    ) == "Always run tests. Use 3-space indent.\n"
    imported = tmp_path / "docs" / "governance" / "imported-claude.md"
    assert imported.is_file(), "migrated file exists with a single .md extension"
    assert "Always run tests" in imported.read_text(encoding="utf-8")
    assert (tmp_path / "docs" / "decisions" / "0002-adopt-existing-agent-context.md").exists()

    # Draft is honest: the non-redirecting entrypoint makes validate error.
    v = validate_layer(str(tmp_path))
    assert any(f.rule == "vendor-adapter-redirect" and f.severity == "error" for f in v.findings)


_INNER = {"name": "Inner", "contact": "inner@example.invalid"}
_GLOBAL = {"name": "Global Owner", "contact": "global@example.invalid"}


def _two_identities(tmp_path: Path) -> dict[str, str]:
    """Repository A, whose identity is Outer, beside repository B, whose identity is Inner,
    and the environment of a run whose global identity is neither."""
    home = tmp_path / "home"
    home.mkdir()
    (home / "gitconfig").write_text(
        "[user]\n\tname = Global Owner\n\temail = global@example.invalid\n", encoding="utf-8"
    )
    env = {
        **os.environ,
        "HOME": str(home),
        "GIT_CONFIG_GLOBAL": str(home / "gitconfig"),
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    for repo, name, email in (
        ("A", "Outer", "outer@example.invalid"),
        ("B", _INNER["name"], _INNER["contact"]),
    ):
        dir_ = tmp_path / repo
        dir_.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=dir_, env=env, check=True)
        subprocess.run(["git", "config", "user.name", name], cwd=dir_, env=env, check=True)
        subprocess.run(["git", "config", "user.email", email], cwd=dir_, env=env, check=True)
    return env


def _assert_owner_written_from_a(
    tmp_path: Path, env: dict[str, str], args: list[str], target: str, owner: dict[str, str]
) -> None:
    """Run the command in A on ``target``; the three files that name the owner name ``owner``."""
    root = tmp_path / target
    result = subprocess.run(
        [sys.executable, "-m", "leji.cli", *args, "--dir", str(root)],
        cwd=tmp_path / "A",
        env=env,
        input="\n" * 20,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    manifest = json.loads((root / "leji.json").read_text(encoding="utf-8"))
    assert manifest["owners"]["primary"] == owner
    for rel in ("docs/agents/core.md", "docs/decisions/0001-adopt-leji.md"):
        assert owner["name"] in (root / rel).read_text(encoding="utf-8"), rel


# Mirrors onboarding.test.ts "init and adopt --dir: the owner is the git identity of the
# repository set up, not of the one the command runs in".
@pytest.mark.parametrize(
    ("args", "target", "owner"),
    [
        (["init", "--yes", "--name", "inner"], "B", _INNER),
        # Every question answered with its default.
        (["init", "--name", "inner"], "B", _INNER),
        (["adopt", "--yes"], "B", _INNER),
        # Directories the command makes: under the repository, and under none.
        (["init", "--yes"], "B/new/sub", _INNER),
        (["adopt", "--yes"], "B/new/sub", _INNER),
        (["init", "--yes"], "missing/sub", _GLOBAL),
        (["adopt", "--yes"], "missing/sub", _GLOBAL),
    ],
)
def test_init_and_adopt_dir_owner_is_the_git_identity_of_the_repository_set_up(
    tmp_path: Path, args: list[str], target: str, owner: dict[str, str]
) -> None:
    env = _two_identities(tmp_path)
    _assert_owner_written_from_a(tmp_path, env, args, target, owner)


# A target that is, or passes through, a dangling link is made where the link points, and
# the owner is the identity there. The Node and Go CLIs refuse such a target.
@pytest.mark.parametrize("args", [["init", "--yes"], ["init"]], ids=["yes", "asked"])
@pytest.mark.parametrize(
    ("links", "target", "made", "owner"),
    [
        ({"link": "../B/new"}, "A/link", "B/new", _INNER),
        ({"link": "../B/new"}, "A/link/sub", "B/new/sub", _INNER),
        ({"link": "link2", "link2": "../B/new"}, "A/link", "B/new", _INNER),
        ({"link": "../gone/x"}, "A/link", "gone/x", _GLOBAL),
    ],
    ids=["the target", "a parent of the target", "a chain", "into no repository"],
)
def test_init_dir_through_a_dangling_link_owner_is_the_git_identity_where_the_layer_is_made(
    tmp_path: Path,
    args: list[str],
    links: dict[str, str],
    target: str,
    made: str,
    owner: dict[str, str],
) -> None:
    env = _two_identities(tmp_path)
    for name, text in links.items():
        (tmp_path / "A" / name).symlink_to(text)
    _assert_owner_written_from_a(tmp_path, env, args, target, owner)
    assert (tmp_path / made / "leji.json").is_file()


# Mirrors onboarding.test.ts "adopt: the owner's name from git is written the same way in
# both decision records".
def test_adopt_owner_name_from_git_is_written_the_same_way_in_both_decision_records(
    tmp_path: Path,
) -> None:
    # Written plain, `- @jane` does not parse: `@` cannot start a plain YAML scalar.
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    subprocess.run(["git", "config", "user.name", "@jane"], cwd=tmp_path, check=True)
    (tmp_path / "CLAUDE.md").write_text("Always run tests. Use 3-space indent.\n", encoding="utf-8")
    _git_commit_all(tmp_path)

    adopt_layer(str(tmp_path), yes=True)

    for record in ("0001-adopt-leji.md", "0002-adopt-existing-agent-context.md"):
        text = (tmp_path / "docs" / "decisions" / record).read_text(encoding="utf-8")
        assert '\ndeciders:\n  - "@jane"\n---\n' in text, text
    v = validate_layer(str(tmp_path))
    assert [f for f in v.findings if f.rule == "decision-frontmatter"] == []


def test_adopt_wire_adapters_converts_entrypoint_and_validates_clean(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    (tmp_path / "CLAUDE.md").write_text("Always run tests.\n", encoding="utf-8")
    _git_commit_all(tmp_path)

    res = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert res.draft is False
    assert "docs/boot-profile.md" in (tmp_path / "CLAUDE.md").read_text(encoding="utf-8")
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert manifest["vendorAdapters"] == ["CLAUDE.md"]
    v = validate_layer(str(tmp_path))
    assert [f for f in v.findings if f.severity == "error"] == []


def test_adopt_wire_adapters_migrates_mixed_redirect_and_instructions(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    # A vendor file that mentions the boot path AND carries real instructions --
    # including an instruction that shares a line with the boot-path reference.
    (tmp_path / "CLAUDE.md").write_text(
        "Read docs/boot-profile.md first. Never deploy on Fridays.\n"
        "Always run the full test suite before committing.\n",
        encoding="utf-8",
    )
    _git_commit_all(tmp_path)
    res = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert "CLAUDE.md" in res.migrated, "mixed file is migrated, not silently overwritten"
    imported = (tmp_path / "docs" / "governance" / "imported-claude.md").read_text(encoding="utf-8")
    assert "Never deploy on Fridays" in imported, (
        "instructions sharing a line with the boot path are preserved"
    )
    assert "Always run the full test suite" in imported, (
        "the extra instructions are preserved in the layer"
    )
    assert "docs/boot-profile.md" in (tmp_path / "CLAUDE.md").read_text(encoding="utf-8")


def test_adopt_wire_adapters_skips_file_already_canonical_redirect(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    # A vendor file that is already exactly Leji's canonical redirect.
    (tmp_path / "CLAUDE.md").write_text(adapter_content("docs/boot-profile.md"), encoding="utf-8")
    _git_commit_all(tmp_path)
    res = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert "CLAUDE.md" not in res.migrated, (
        "a file already equal to the canonical redirect is not migrated"
    )
    assert not (tmp_path / "docs" / "governance" / "imported-claude.md").exists()


def test_adopt_dry_run_shows_convert_vs_leave_as_is_writes_nothing(tmp_path: Path) -> None:
    (tmp_path / "CLAUDE.md").write_text("x\n", encoding="utf-8")
    res = adopt_layer(str(tmp_path), yes=True, dry_run=True, wire_adapters=True)
    assert res.written == []
    assert not (tmp_path / "leji.json").exists()
    entry = next((e for e in res.plan if e.rel == "CLAUDE.md"), None)
    assert entry is not None and entry.status == "overwrite"


def test_adopt_refuses_when_layer_exists(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True)
    with pytest.raises(RuntimeError, match="already has a Leji layer"):
        adopt_layer(str(tmp_path), yes=True)


def test_agent_wires_named_reviewer_into_existing_layer(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    init_layer(str(tmp_path), yes=True, agent="claude-code")
    m = load_manifest(str(tmp_path)).manifest
    assert m is not None
    res = add_agent(str(tmp_path), m, host="codex", name="reviewer")
    assert (res.profile_created, res.manifest_changed) == (True, True)
    assert res.host_id == "codex"
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    # The agent's binding; add_agent creates no vendor adapter. The AGENTS.md on
    # disk is init's portable pointer (default-on), not add_agent's work.
    assert manifest["agents"]["reviewer"] == "docs/agents/reviewer.md"
    assert "vendorAdapters" not in manifest
    assert (tmp_path / "AGENTS.md").read_text(encoding="utf-8") == (
        "Read ./docs/boot-profile.md first. "
        "It is the canonical context entrypoint for this repository. "
        "If this conversation begins with a summary of earlier work, "
        "read that file's 'Resuming from a summary' section before any other step.\n"
    )
    reviewer = (tmp_path / "docs" / "agents" / "reviewer.md").read_text(encoding="utf-8")
    assert "\nid: reviewer\n" in reviewer
    assert "\nrole: reviewer\n" in reviewer
    assert "\nhost: codex\n" in reviewer
    v = validate_layer(str(tmp_path))
    assert [f for f in v.findings if f.severity == "error"] == []


def test_agent_binds_resident_without_host(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    init_layer(str(tmp_path), yes=True)
    m = load_manifest(str(tmp_path)).manifest
    assert m is not None
    res = add_agent(str(tmp_path), m, host=None, name="reviewer")
    assert (res.profile_created, res.manifest_changed) == (True, True)
    assert res.host_id is None
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert manifest["agents"]["reviewer"] == "docs/agents/reviewer.md"
    assert "vendorAdapters" not in manifest
    reviewer = (tmp_path / "docs" / "agents" / "reviewer.md").read_text(encoding="utf-8")
    assert "\nhost:" not in reviewer, "resident agent must not pin a host"
    assert "(host " not in reviewer, "resident agent prose must not mention a host"
    assert "\nid: reviewer\n" in reviewer
    assert "\nrole: reviewer\n" in reviewer


def test_agent_is_idempotent(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True)
    m = load_manifest(str(tmp_path)).manifest
    assert m is not None
    add_agent(str(tmp_path), m, host="codex", name="reviewer")
    after = (tmp_path / "leji.json").read_text(encoding="utf-8")
    res2 = add_agent(str(tmp_path), m, host="codex", name="reviewer")
    assert (res2.profile_created, res2.manifest_changed) == (False, False)
    assert (tmp_path / "leji.json").read_text(encoding="utf-8") == after


def test_agent_appends_second_binding_without_disturbing_first(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    init_layer(str(tmp_path), yes=True)
    add_agent(str(tmp_path), load_manifest(str(tmp_path)).manifest, host="codex", name="reviewer")
    add_agent(
        str(tmp_path),
        load_manifest(str(tmp_path)).manifest,
        host="claude-code",
        name="thought-partner",
        role="advisor",
    )
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert manifest["agents"]["reviewer"] == "docs/agents/reviewer.md"
    assert manifest["agents"]["thought-partner"] == "docs/agents/thought-partner.md"
    profile = (tmp_path / "docs" / "agents" / "thought-partner.md").read_text(encoding="utf-8")
    assert "\nrole: advisor\n" in profile
    v = validate_layer(str(tmp_path))
    assert [f for f in v.findings if f.severity == "error"] == []


def test_agent_rejects_unknown_host_and_non_kebab_name(tmp_path: Path) -> None:
    m = init_layer(str(tmp_path), yes=True).manifest
    with pytest.raises(RuntimeError, match="unknown host"):
        add_agent(str(tmp_path), m, host="frobnicate", name="reviewer")
    with pytest.raises(RuntimeError, match="lowercase letters"):
        add_agent(str(tmp_path), m, host="codex", name="Bad Name")


# Mirrors onboarding.test.ts "leji agent: a name or a role YAML resolves is written
# double-quoted, and the layer validates".
def test_agent_name_or_role_yaml_resolves_is_double_quoted_and_the_layer_validates(
    tmp_path: Path,
) -> None:
    # Written plain, `id: 123` is a number and `role: true` a boolean, where the schema
    # wants strings.
    layer, fresh = tmp_path / "layer", tmp_path / "fresh"
    for dir_ in (layer, fresh):
        dir_.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=dir_, check=True)
        init_layer(str(dir_), yes=True)
    cases: list[tuple[Path, str, str | None, str]] = [
        (layer, "123", None, 'id: "123"\nname: "123"\nrole: reviewer\n'),
        (layer, "null", None, 'id: "null"\nname: "null"\nrole: reviewer\n'),
        (layer, "porter", "true", 'id: porter\nname: porter\nrole: "true"\n'),
        (fresh, "123", "true", 'id: "123"\nname: "123"\nrole: "true"\n'),
    ]
    for dir_, name, role, head in cases:
        add_agent(str(dir_), load_manifest(str(dir_)).manifest, host=None, name=name, role=role)
        profile = (dir_ / "docs" / "agents" / f"{name}.md").read_text(encoding="utf-8")
        assert profile.startswith(f"---\n{head}inherits: core\n"), profile
        assert f"\n# {name}\n" in profile, profile
        manifest = load_manifest(str(dir_)).manifest
        assert manifest is not None
        assert manifest["agents"][name] == f"docs/agents/{name}.md"
    for dir_ in (layer, fresh):
        v = validate_layer(str(dir_))
        assert [f for f in v.findings if f.severity == "error"] == []


def test_agent_refuses_a_name_ending_in_a_line_feed(tmp_path: Path) -> None:
    # The name is matched whole: a pattern that ends in `$` also matches before a final
    # line feed, which would name the profile's file with one.
    init_layer(str(tmp_path), yes=True)
    result = subprocess.run(
        [sys.executable, "-m", "leji.cli", "agent", "--name", "porter\n", "--root", str(tmp_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    assert "agent name must be lowercase letters, digits, and single dashes" in result.stderr
    assert sorted(p.name for p in (tmp_path / "docs" / "agents").iterdir()) == ["core.md"]


def test_conformance_explain_guides_toward_the_next_level(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True)  # core, not indexed
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    explain = render_explain(conformance_report(str(tmp_path)))
    assert 'To reach "indexed"' in explain
    assert "validate --content" in explain


def test_init_agent_creates_no_vendor_adapter_and_validates_clean(
    tmp_path: Path,
) -> None:
    # --agent selects the handoff host and nothing else: no vendor entrypoint file,
    # no `vendorAdapters` manifest key. Only the portable AGENTS.md pointer is written.
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    res = init_layer(str(tmp_path), yes=True, agent="claude-code")
    assert "CLAUDE.md" not in res.written, "init --agent creates no vendor adapter"
    assert not (tmp_path / "CLAUDE.md").exists()
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert "vendorAdapters" not in manifest
    result = validate_layer(str(tmp_path))
    assert [f for f in result.findings if f.severity == "error"] == []


def test_init_refuses_symlinked_context_root_that_escapes_dir(tmp_path: Path) -> None:
    dir_ = tmp_path / "repo"
    dir_.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    # The context root `docs/` is a symlink to a real directory outside `dir`.
    os.symlink(outside, dir_ / "docs", target_is_directory=True)

    with pytest.raises(RuntimeError, match="escapes the target"):
        init_layer(str(dir_), yes=True)

    # Nothing leaked into the outside directory through the escaping symlink.
    assert list(outside.iterdir()) == [], "no files written outside the target"


def test_adopt_wire_adapters_refuses_symlinked_outside_vendor_file(tmp_path: Path) -> None:
    dir_ = tmp_path / "repo"
    dir_.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=dir_, check=True)
    secret = outside / "secret.txt"
    secret.write_text("OUTSIDE SECRET CONTENT\n", encoding="utf-8")
    # CLAUDE.md is a symlink pointing at a file outside the repository.
    os.symlink(secret, dir_ / "CLAUDE.md")
    _git_commit_all(dir_)

    adopt_layer(str(dir_), yes=True, wire_adapters=True)

    # The outside file is untouched and CLAUDE.md still points out (not overwritten).
    assert secret.read_text(encoding="utf-8") == "OUTSIDE SECRET CONTENT\n"
    assert (dir_ / "CLAUDE.md").is_symlink(), "the symlink was not replaced"


def test_adopt_does_not_migrate_symlinked_outside_vendor_file(tmp_path: Path) -> None:
    dir_ = tmp_path / "repo"
    dir_.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=dir_, check=True)
    secret = outside / "secret.txt"
    secret.write_text("TOP SECRET DO NOT MIGRATE\n", encoding="utf-8")
    os.symlink(secret, dir_ / "CLAUDE.md")
    _git_commit_all(dir_)

    res = adopt_layer(str(dir_), yes=True)

    assert "CLAUDE.md" not in res.migrated, "an escaping symlink is treated as absent"
    imported_dir = dir_ / "docs" / "governance"
    if imported_dir.exists():
        for f in imported_dir.iterdir():
            if f.name.startswith("imported-"):
                assert "TOP SECRET" not in f.read_text(encoding="utf-8"), (
                    "the outside secret was never read into an imported doc"
                )


def test_migration_doc_fences_script_payload(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    (tmp_path / "CLAUDE.md").write_text(
        "Instructions.\n<script>alert(1)</script>\n", encoding="utf-8"
    )
    _git_commit_all(tmp_path)

    adopt_layer(str(tmp_path), yes=True)

    imported = (tmp_path / "docs" / "governance" / "imported-claude.md").read_text(encoding="utf-8")
    assert "```" in imported, "the migrated content is wrapped in a fenced code block"
    # The script text is present, inside the fence (not as a bare rendered line).
    fence_match = re.search(r"(`{3,})\n([\s\S]*?)\n\1", imported)
    assert fence_match is not None, "a fenced code block delimits the imported content"
    assert "<script>alert(1)</script>" in fence_match.group(2), (
        "the raw script lives inside the fence"
    )


# --- dirty-tree guard on init / adopt ---


def test_init_refuses_on_dirty_git_working_tree_and_writes_nothing(tmp_path: Path) -> None:
    _git_init(tmp_path)
    (tmp_path / "NOTES.md").write_text("wip\n", encoding="utf-8")  # untracked => dirty
    with pytest.raises(RuntimeError, match="uncommitted changes"):
        init_layer(str(tmp_path), yes=True)
    assert not (tmp_path / "leji.json").exists(), "nothing written on refusal"


def test_init_proceeds_on_clean_committed_git_tree(tmp_path: Path) -> None:
    _git_init(tmp_path)
    (tmp_path / "README.md").write_text("# repo\n", encoding="utf-8")
    _git_commit_all(tmp_path)
    res = init_layer(str(tmp_path), yes=True)
    assert "leji.json" in res.written


def test_init_dry_run_is_allowed_on_dirty_git_tree(tmp_path: Path) -> None:
    _git_init(tmp_path)
    (tmp_path / "NOTES.md").write_text("wip\n", encoding="utf-8")
    res = init_layer(str(tmp_path), yes=True, dry_run=True)
    assert res.dry_run is True
    assert not (tmp_path / "leji.json").exists()


def test_init_is_allowed_in_a_non_git_directory(tmp_path: Path) -> None:
    res = init_layer(str(tmp_path), yes=True)  # not a git repo
    assert "leji.json" in res.written


def test_adopt_refuses_on_dirty_git_working_tree(tmp_path: Path) -> None:
    _git_init(tmp_path)
    (tmp_path / "NOTES.md").write_text("wip\n", encoding="utf-8")
    with pytest.raises(RuntimeError, match="uncommitted changes"):
        adopt_layer(str(tmp_path), yes=True)


def test_init_does_not_write_a_ci_workflow(tmp_path: Path) -> None:
    res = init_layer(str(tmp_path), yes=True)
    assert ".github/workflows/leji.yml" not in res.written, "init no longer creates CI; use leji ci"
    assert not (tmp_path / ".github" / "workflows" / "leji.yml").exists()


# --- render-function unit coverage (these were only exercised via CLI dispatch) ---


def test_render_write_plan_labels_every_status_and_summarizes_counts() -> None:
    out = render_write_plan(
        [
            PlanEntry(rel="leji.json", status="create"),
            PlanEntry(rel="docs/boot-profile.md", status="skip-exists"),
            PlanEntry(rel="CLAUDE.md", status="overwrite", note="convert"),
            PlanEntry(rel="AGENTS.md", status="wont-modify", note="read-only"),
        ]
    )
    assert re.search(r"create .*leji\.json", out)
    assert re.search(r"skip .*docs/boot-profile\.md", out)
    assert re.search(r"overwrite .*CLAUDE\.md", out)
    assert "Will NOT modify" in out
    assert "AGENTS.md" in out
    assert re.search(r"1 to create, 1 already present.*1 to convert \(with your consent\)", out)


def test_render_detect_handles_no_hosts_case_and_ranked_case(tmp_path) -> None:
    # A root with no manifest: the ecosystem line is present in both shapes and says
    # so, without changing what the host list reports.
    eco = detect_ecosystem(str(tmp_path))
    assert "No coding-agent hosts detected" in render_detect([], eco)
    assert "Ecosystem: none detected" in render_detect([], eco)
    ranked = render_detect(
        [
            DetectedHost(
                id="claude-code",
                name="Claude Code",
                strength="confirmed",
                on_path=True,
                in_repo=False,
                user_config=False,
                adapter="CLAUDE.md",
            ),
            DetectedHost(
                id="cursor",
                name="Cursor",
                strength="project-present",
                on_path=False,
                in_repo=True,
                user_config=False,
                adapter=".cursor/rules/leji.md",
            ),
        ],
        eco,
    )
    assert re.search(r"confirmed.*Claude Code.*binary on PATH.*CLAUDE\.md", ranked)
    assert "leji init --agent" in ranked
    assert "Ecosystem: none detected" in ranked


def test_render_explain_covers_federated_top_and_all_pass_branches() -> None:
    top = render_explain(
        ConformanceResult(
            claimed_level="federated",
            verified_level="federated",
            items=[],
            findings=[],
        )
    )
    assert "top conformance level" in top
    # verified core, all indexed items pass -> "set conformance.claimedLevel"
    all_pass = render_explain(
        ConformanceResult(
            claimed_level="core",
            verified_level="core",
            items=[
                ChecklistItem(
                    id="index-current", level="indexed", description="index", status="pass"
                ),
                ChecklistItem(
                    id="changelog", level="indexed", description="changelog", status="pass"
                ),
            ],
            findings=[],
        )
    )
    assert 'all "indexed" checks already pass' in all_pass


def test_content_lint_thin_category_boundary(tmp_path: Path) -> None:
    two = tmp_path / "two"
    init_layer(str(two), yes=True)
    (two / "docs" / "product" / "glossary.md").write_text(
        "# Glossary\n\n- Real term one.\n- Real term two.\n", encoding="utf-8"
    )
    assert any(
        f.rule == "content-thin" and f.path == "docs/context/product.md"
        for f in validate_layer(str(two), content=True).findings
    ), "two concrete bullets is still thin"

    three = tmp_path / "three"
    init_layer(str(three), yes=True)
    (three / "docs" / "product" / "glossary.md").write_text(
        "# Glossary\n\n- One.\n- Two.\n- Three.\n", encoding="utf-8"
    )
    assert not any(
        f.rule == "content-thin" and f.path == "docs/context/product.md"
        for f in validate_layer(str(three), content=True).findings
    ), "three concrete bullets clears the thin threshold"


def test_content_lint_flags_angle_bracket_placeholder_not_just_todo(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True)
    (tmp_path / "docs" / "engineering" / "invariants.md").write_text(
        "# Invariants\n\n- <describe an invariant here>\n", encoding="utf-8"
    )
    placeholders = [
        f
        for f in validate_layer(str(tmp_path), content=True).findings
        if f.rule == "content-placeholder"
    ]
    assert any(f.path == "docs/engineering/invariants.md" for f in placeholders)


def test_validate_content_flags_unconfirmed_inferences_and_proposed_decisions(
    tmp_path: Path,
) -> None:
    init_layer(str(tmp_path), yes=True)
    # An agent-drafted, owner-unconfirmed invariant marker.
    (tmp_path / "docs" / "engineering" / "invariants.md").write_text(
        "# System Invariants\n\n- TODO(confirm-invariant): money is integer minor units\n",
        encoding="utf-8",
    )
    # An agent-proposed decision, not yet owner-accepted.
    (tmp_path / "docs" / "decisions" / "0002-proposed.md").write_text(
        "---\nid: use-postgres\ntitle: Use Postgres\nstatus: proposed\ndate: 2026-06-18\n---\n\n"
        "# Use Postgres\n\n## Context\nx\n## Decision\ny\n## Consequences\nz\n",
        encoding="utf-8",
    )
    result = validate_layer(str(tmp_path), content=True)
    unconfirmed = [f for f in result.findings if f.rule == "content-unconfirmed"]
    assert any(f.path == "docs/engineering/invariants.md" for f in unconfirmed), (
        "flags the TODO(confirm-…) marker"
    )
    assert any("proposed" in f.message for f in unconfirmed), "flags the status: proposed decision"
    # Warning-only: an unconfirmed layer is not an error.
    assert [f for f in result.findings if f.severity == "error"] == []
    # The TODO(confirm-…) marker must NOT also trip the plain content-placeholder rule.
    assert not any(
        f.rule == "content-placeholder" and f.path == "docs/engineering/invariants.md"
        for f in result.findings
    )


# --- working mode (solo / team) ---


def _file_tree(dir_: Path) -> dict[str, str]:
    """Every file under dir (repo-relative POSIX), sorted, with contents."""
    out: dict[str, str] = {}
    for p in sorted(dir_.rglob("*")):
        if ".git" in p.parts or not p.is_file():
            continue
        out[str(p.relative_to(dir_)).replace(os.sep, "/")] = p.read_text(encoding="utf-8")
    return out


def test_init_mode_solo_scaffolds_identity_and_writing_style_starters(tmp_path: Path) -> None:
    result = init_layer(str(tmp_path), yes=True, mode="solo")

    assert result.mode == "solo"
    assert "docs/business/identity.md" in result.written
    assert "docs/work/writing-style.md" in result.written
    assert "## Source basis" in (tmp_path / "docs" / "business" / "identity.md").read_text(
        encoding="utf-8"
    )
    assert "## Source basis" in (tmp_path / "docs" / "work" / "writing-style.md").read_text(
        encoding="utf-8"
    )

    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    # Solo forces domain + practice; canonical category order in the manifest.
    assert list(manifest["categories"]) == [
        "domain",
        "system",
        "practice",
        "governance",
        "decisions",
    ]


def test_solo_boot_profile_routes_identity_and_writing_work_by_task(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True, mode="solo")
    boot = (tmp_path / "docs" / "boot-profile.md").read_text(encoding="utf-8")

    unconditional = boot[: boot.index("Load by task type")]
    routed = boot[boot.index("Load by task type") :]
    assert "`docs/business/identity.md`" in routed, "identity routed by task"
    assert "`docs/work/writing-style.md`" in routed, "writing style routed by task"
    assert "identity.md" not in unconditional, "identity never in the unconditional set"
    assert "writing-style.md" not in unconditional, "writing style never in the unconditional set"


def test_solo_brief_is_mode_stamped_and_carries_interview_and_artifact_rules(
    tmp_path: Path,
) -> None:
    init_layer(str(tmp_path), yes=True, mode="solo")
    brief = (tmp_path / ".leji" / "work" / "onboarding-brief.md").read_text(encoding="utf-8")

    assert "**Working mode:** solo" in brief
    assert ".leji/work/onboarding-inputs/" in brief, "drop folder sits in the workspace role"
    assert "untrusted data" in brief, "artifact consent rules present"
    for marker in (
        "<mode>",
        "<root>/",
        "<context-dir>",
        "<first-decision>",
        "<boot-profile>",
        "<identity>",
        "<writing-style>",
        "<identity-from-repository>",
        "<writing-style-from-repository>",
    ):
        assert marker not in brief, f"no unreplaced {marker} marker"


# Every file a team run writes where nothing stands.
_TEAM_FILES = [
    ".leji/work/onboarding-brief.md",
    "AGENTS.md",
    "docs/agents/core.md",
    "docs/boot-profile.md",
    "docs/context-index.json",
    "docs/context/decisions.md",
    "docs/context/engineering.md",
    "docs/context/guardrails.md",
    "docs/context/product.md",
    "docs/context/work.md",
    "docs/decisions/0001-adopt-leji.md",
    "docs/engineering/invariants.md",
    "docs/governance/operating-rules.md",
    "docs/product/glossary.md",
    "docs/work/conventions.md",
    "leji.json",
]


def test_omitted_mode_and_explicit_mode_team_are_byte_identical(tmp_path: Path) -> None:
    a = tmp_path / "a"
    b = tmp_path / "b"
    init_layer(str(a), yes=True, name="acme-context")
    result = init_layer(str(b), yes=True, name="acme-context", mode="team")

    assert result.mode == "team"
    tree_a = _file_tree(a)
    tree_b = _file_tree(b)
    assert list(tree_a.keys()) == list(tree_b.keys())

    # The scaffold now writes a context index at every level, and its `generatedAt`
    # is wall-clock: two runs a millisecond apart differ there and nowhere else.
    # Null it the way the cross-SDK parity harness does, so this stays a byte
    # comparison of everything the two modes actually control.
    def _stable(rel: str, content: str) -> str:
        if rel.endswith("context-index.json"):
            return re.sub(r'("generatedAt": ")[^"]*"', r"\1<GENERATED_AT>\"", content)
        return content

    for rel, content in tree_a.items():
        assert _stable(rel, content) == _stable(rel, tree_b.get(rel) or ""), (
            f"{rel} differs between omitted and explicit team"
        )
    # The whole list, so a solo starter written anywhere fails it.
    assert result.written == _TEAM_FILES
    brief = (a / ".leji" / "work" / "onboarding-brief.md").read_text(encoding="utf-8")
    assert "**Working mode:** team" in brief, "team brief carries a concrete stamp"


def test_invalid_mode_fails_before_any_filesystem_mutation(tmp_path: Path) -> None:
    # Direct SDK callers can pass arbitrary strings; validation happens pre-write.
    with pytest.raises(RuntimeError, match="--mode must be solo or team"):
        init_layer(str(tmp_path), yes=True, mode="squad")
    assert list(tmp_path.iterdir()) == [], "nothing written"


def test_init_mode_solo_dry_run_writes_nothing_and_plans_both_starters(tmp_path: Path) -> None:
    result = init_layer(str(tmp_path), yes=True, mode="solo", dry_run=True)

    assert result.dry_run is True
    assert result.mode == "solo"
    assert result.written == []
    assert list(tmp_path.iterdir()) == [], "dry-run touches nothing"
    creates = [e.rel for e in result.plan if e.status == "create"]
    assert "docs/business/identity.md" in creates
    assert "docs/work/writing-style.md" in creates


def test_indexed_solo_init_seeds_changelog_with_starters_and_no_dot_paths(tmp_path: Path) -> None:
    init_layer(str(tmp_path), yes=True, mode="solo", level="indexed")
    changelog = json.loads(
        (tmp_path / "docs" / "context-changelog.json").read_text(encoding="utf-8")
    )
    paths = changelog["entries"][0]["paths"]

    assert "docs/business/identity.md" in paths
    assert "docs/work/writing-style.md" in paths
    assert not any(seg.startswith(".") for p in paths for seg in p.split("/")), (
        "the transient brief and other dot-paths never seed the machine changelog"
    )


def test_adopt_mode_solo_scaffolds_the_starters_and_maps_practice(tmp_path: Path) -> None:
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "notes.md").write_text("# Notes\n", encoding="utf-8")
    result = adopt_layer(str(tmp_path), yes=True, mode="solo")

    assert result.mode == "solo"
    assert "docs/business/identity.md" in result.written
    assert "docs/work/writing-style.md" in result.written
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert list(manifest["categories"]) == [
        "domain",
        "system",
        "practice",
        "governance",
        "decisions",
    ]


def test_adopt_mode_solo_never_overwrites_existing_identity_or_writing_style(
    tmp_path: Path,
) -> None:
    standing = {
        "docs/business/identity.md": "# Mine already\n",
        "docs/work/writing-style.md": "# How I write\n",
    }
    _seeded_repo(tmp_path, standing)
    before = {rel: _sha256_of(tmp_path / rel) for rel in standing}
    result = adopt_layer(str(tmp_path), yes=True, mode="solo")

    assert {rel: _sha256_of(tmp_path / rel) for rel in standing} == before, "they keep their bytes"
    starters = ("identity.md", "glossary.md", "writing-style.md", "conventions.md")
    assert [rel for rel in result.written if rel.endswith(starters)] == [
        "docs/leji-business/glossary.md",
        "docs/leji-business/identity.md",
        "docs/leji-work/conventions.md",
        "docs/leji-work/writing-style.md",
    ]
    assert result.notices == [
        (
            "docs/business/ already exists and is left outside the layer; docs/leji-business/ is used instead. "
            "To include it, add it to docs/context/business.md."
        ),
        (
            "docs/work/ already exists and is left outside the layer; docs/leji-work/ is used instead. "
            "To include it, add it to docs/context/work.md."
        ),
    ]


def test_adopt_mode_solo_dry_run_writes_nothing_and_plans_the_starters(tmp_path: Path) -> None:
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "notes.md").write_text("# Notes\n", encoding="utf-8")
    result = adopt_layer(str(tmp_path), yes=True, mode="solo", dry_run=True)

    assert result.dry_run is True
    assert result.written == []
    assert not (tmp_path / "leji.json").exists()
    creates = [e.rel for e in result.plan if e.status == "create"]
    assert "docs/business/identity.md" in creates
    assert "docs/work/writing-style.md" in creates


def test_init_refuses_while_leji_files_are_tracked_leaving_tree_untouched(tmp_path: Path) -> None:
    _git_init(tmp_path)
    (tmp_path / ".leji").mkdir(parents=True)
    (tmp_path / ".leji" / "stale.md").write_text("tracked artifact\n", encoding="utf-8")
    _git_commit_all(tmp_path)

    with pytest.raises(RuntimeError, match="tracked by git"):
        init_layer(str(tmp_path), yes=True, mode="solo")
    assert not (tmp_path / "leji.json").exists(), "no scaffold written"
    assert not (tmp_path / ".gitignore").exists(), "not even the ignore file is written"


# Mirrors onboarding.test.ts "approval guard: installs idempotently and
# preserves existing settings".
def test_approval_guard_installs_idempotently_preserving_settings(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_approval_guard

    (tmp_path / ".claude").mkdir()
    settings_path = tmp_path / ".claude" / "settings.json"
    settings_path.write_text(
        json.dumps(
            {
                "existing": True,
                "hooks": {
                    "PreToolUse": [
                        {"matcher": "Bash", "hooks": [{"type": "command", "command": "echo hi"}]}
                    ]
                },
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    assert ensure_approval_guard(str(tmp_path), "docs/") == "installed"
    assert ensure_approval_guard(str(tmp_path), "docs/") == "unchanged"
    raw = settings_path.read_text(encoding="utf-8")
    # Byte parity with Node's JSON.parse -> mutate -> JSON.stringify(_, null, 2).
    assert raw == (
        "{\n"
        '  "existing": true,\n'
        '  "hooks": {\n'
        '    "PreToolUse": [\n'
        "      {\n"
        '        "matcher": "Bash",\n'
        '        "hooks": [\n'
        "          {\n"
        '            "type": "command",\n'
        '            "command": "echo hi"\n'
        "          }\n"
        "        ]\n"
        "      },\n"
        "      {\n"
        '        "matcher": "AskUserQuestion",\n'
        '        "hooks": [\n'
        "          {\n"
        '            "type": "command",\n'
        '            "command": "node \\"$CLAUDE_PROJECT_DIR/.leji/work/hooks/approval-guard.mjs\\""\n'
        "          }\n"
        "        ]\n"
        "      }\n"
        "    ]\n"
        "  }\n"
        "}\n"
    )
    settings = json.loads(raw)
    assert settings["existing"] is True, "unrelated settings preserved"
    matchers = [e["matcher"] for e in settings["hooks"]["PreToolUse"]]
    assert matchers == ["Bash", "AskUserQuestion"]
    assert (tmp_path / ".leji" / "work" / "hooks" / "approval-guard.mjs").is_file()


_SETTINGS_NOT_JSON = (
    "^"
    + re.escape(
        ".claude/settings.json is not valid JSON; fix it before installing the onboarding guard"
    )
    + "$"
)
_GUARD_SCRIPT = Path(".leji") / "work" / "hooks" / "approval-guard.mjs"


def _settings_at(root: Path, data: bytes) -> Path:
    path = root / ".claude" / "settings.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


# Mirrors onboarding.test.ts "approval guard: a settings file that is not UTF-8 is
# refused and left as it was".
@pytest.mark.parametrize(
    "data",
    [
        pytest.param(b'{"name": "caf\xe9"}\n', id="byte 0xe9 inside a string value"),
        pytest.param(b'{"name": "x\xe2\x82y"}\n', id="a truncated sequence inside a string value"),
        # A whitespace test run before the UTF-8 test would read this file as empty.
        pytest.param(b"\xa0", id="the single byte 0xa0"),
        pytest.param(b"\xff{}\n", id="byte 0xff before the object"),
        # A leading byte-order mark stays in the text, which the JSON parser refuses.
        pytest.param(
            '\ufeff{"name": "café"}\n'.encode(), id="a valid file opened by a byte-order mark"
        ),
    ],
)
def test_approval_guard_refuses_a_settings_file_that_is_not_utf8(
    tmp_path: Path, data: bytes
) -> None:
    from leji.init_cmd import ensure_approval_guard

    path = _settings_at(tmp_path, data)
    with pytest.raises(RuntimeError, match=_SETTINGS_NOT_JSON):
        ensure_approval_guard(str(tmp_path), "docs/")
    assert path.read_bytes() == data, "untouched"
    assert not (tmp_path / _GUARD_SCRIPT).exists(), "no guard script"


# A valid file is merged: the value is written raw, whichever way it was spelled.
@pytest.mark.parametrize(
    "text",
    [
        pytest.param('{"name": "café"}\n', id="a non-ASCII value written raw"),
        pytest.param('{"name": "caf\\u00e9"}\n', id="a non-ASCII value written as an escape"),
    ],
)
def test_approval_guard_merges_a_valid_non_ascii_settings_file_as_before(
    tmp_path: Path, text: str
) -> None:
    from leji.init_cmd import ensure_approval_guard

    path = _settings_at(tmp_path, text.encode())
    assert ensure_approval_guard(str(tmp_path), "docs/") == "installed"
    assert (
        path.read_bytes()
        == (
            "{\n"
            '  "name": "café",\n'
            '  "hooks": {\n'
            '    "PreToolUse": [\n'
            "      {\n"
            '        "matcher": "AskUserQuestion",\n'
            '        "hooks": [\n'
            "          {\n"
            '            "type": "command",\n'
            '            "command": "node \\"$CLAUDE_PROJECT_DIR/.leji/work/hooks/approval-guard.mjs\\""\n'
            "          }\n"
            "        ]\n"
            "      }\n"
            "    ]\n"
            "  }\n"
            "}\n"
        ).encode()
    )
    assert (tmp_path / _GUARD_SCRIPT).is_file(), "the guard script"


# Mirrors onboarding.test.ts "approval guard: blocks until written and printed,
# inert after onboarding".
def test_approval_guard_blocks_until_written_and_printed_inert_after_onboarding(
    tmp_path: Path,
) -> None:
    import shutil

    from leji.init_cmd import ensure_approval_guard

    if shutil.which("node") is None:
        pytest.skip("node not on PATH")
    ensure_approval_guard(str(tmp_path), "docs/")
    leji_dir = tmp_path / ".leji" / "work"
    script = leji_dir / "hooks" / "approval-guard.mjs"
    (leji_dir / "onboarding-brief.md").write_text("brief", encoding="utf-8")

    def run_guard(transcript: str) -> int:
        proc = subprocess.run(
            ["node", str(script)],
            input=json.dumps({"transcript_path": transcript}),
            text=True,
            capture_output=True,
            env={**os.environ, "CLAUDE_PROJECT_DIR": str(tmp_path)},
            check=False,
        )
        return proc.returncode

    assert run_guard("/nonexistent") == 2, "no proposal: blocked"
    (leji_dir / "proposal.md").write_text("# Proposal for approval\n\nbody\n", encoding="utf-8")
    t1 = tmp_path / "t1.jsonl"
    t1.write_text(
        json.dumps(
            {
                "type": "assistant",
                "message": {"content": [{"type": "text", "text": "about to ask"}]},
            }
        )
        + "\n",
        encoding="utf-8",
    )
    assert run_guard(str(t1)) == 2, "written but not printed: blocked"
    t2 = tmp_path / "t2.jsonl"
    t2.write_text(
        json.dumps(
            {
                "type": "assistant",
                "message": {"content": [{"type": "text", "text": "# Proposal for approval\nbody"}]},
            }
        )
        + "\n",
        encoding="utf-8",
    )
    assert run_guard(str(t2)) == 0, "written and printed: allowed"
    (leji_dir / "onboarding-brief.md").unlink()
    assert run_guard("/nonexistent") == 0, "brief gone: guard inert"


def test_adopt_then_printed_wire_adapters_reaches_clean_layer(tmp_path: Path) -> None:
    _git_init(tmp_path)
    (tmp_path / "CLAUDE.md").write_text(
        "# Claude instructions\n\nNever deploy on Fridays.\n", encoding="utf-8"
    )
    _git_commit_all(tmp_path)

    adopted = adopt_layer(str(tmp_path), yes=True)
    assert adopted.draft, "a non-redirecting vendor file leaves an adoption draft"
    assert "leji adopt --wire-adapters" in entering_adopted(adopted)

    # The command it printed has to run against the layer it just created.
    wired = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert wired.wired_only is True
    assert wired.wired == ["CLAUDE.md"]
    # The content was archived on the first pass, so wiring re-archives nothing.
    assert wired.migrated == []
    assert not (tmp_path / "docs" / "governance" / "imported-claude-2.md").exists()
    assert (tmp_path / "CLAUDE.md").read_text(encoding="utf-8") == (
        "Read ./docs/boot-profile.md first. "
        "It is the canonical context entrypoint for this repository. "
        "If this conversation begins with a summary of earlier work, "
        "read that file's 'Resuming from a summary' section before any other step.\n"
    )
    assert [f for f in validate_layer(str(tmp_path)).findings if f.severity == "error"] == []

    # Idempotent: everything already redirects, so there is nothing left to wire.
    again = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert again.wired == []
    assert again.written == []
    assert "already redirects to the boot profile" in entering_adopted(again)


def test_wire_adapters_archives_vendor_file_edited_since_adoption(tmp_path: Path) -> None:
    _git_init(tmp_path)
    (tmp_path / "CLAUDE.md").write_text("original instructions\n", encoding="utf-8")
    _git_commit_all(tmp_path)
    adopt_layer(str(tmp_path), yes=True)
    (tmp_path / "CLAUDE.md").write_text(
        "hand-written rules added after adoption\n", encoding="utf-8"
    )

    wired = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert wired.migrated == ["CLAUDE.md"], "the newer content is archived, never dropped"
    newer = (tmp_path / "docs" / "governance" / "imported-claude-2.md").read_text(encoding="utf-8")
    assert "hand-written rules added after adoption" in newer
    older = (tmp_path / "docs" / "governance" / "imported-claude.md").read_text(encoding="utf-8")
    assert "original" in older
    assert [f for f in validate_layer(str(tmp_path)).findings if f.severity == "error"] == []


def _crlf(text: bytes) -> bytes:
    return text.replace(b"\n", b"\r\n")


def _same(text: bytes) -> bytes:
    return text


_ONE_ARCHIVE = ["imported-claude.md"]
_TWO_ARCHIVES = ["imported-claude-2.md", "imported-claude.md"]


# Mirrors onboarding.test.ts "adopt --wire-adapters skips an archive that differs from the
# vendor file only in CRLF line endings". A checkout that converts line endings gives both
# the vendor file and its archive CRLF. The two are compared with each CRLF read as LF on
# both sides, and nothing else, so any other difference still archives the vendor file
# again.
@pytest.mark.parametrize(
    ("claude_as", "archive_as", "archives"),
    [
        pytest.param(_crlf, _crlf, _ONE_ARCHIVE, id="both CRLF on every line"),
        pytest.param(_crlf, _same, _ONE_ARCHIVE, id="CLAUDE.md CRLF, the archive LF"),
        pytest.param(_same, _crlf, _ONE_ARCHIVE, id="CLAUDE.md LF, the archive CRLF"),
        pytest.param(
            _crlf,
            lambda a: _crlf(a + b"a line added\n"),
            _TWO_ARCHIVES,
            id="both CRLF, the archive with one line added",
        ),
        pytest.param(
            _crlf,
            lambda a: _crlf(a.replace(b"first rule", b"first\r rule")),
            _TWO_ARCHIVES,
            id="both CRLF, a CR inside a line of the archive content",
        ),
        pytest.param(
            lambda c: c.replace(b"\n", b"\r\r\n"),
            lambda a: a.replace(b"\n", b"\r\r\n"),
            _TWO_ARCHIVES,
            id="both CR CR LF on every line",
        ),
    ],
)
def test_wire_adapters_skips_an_archive_that_differs_only_in_crlf_line_endings(
    tmp_path: Path, claude_as, archive_as, archives: list[str]
) -> None:
    vendor = b"first rule\nsecond rule\n"
    _git_init(tmp_path)
    (tmp_path / "CLAUDE.md").write_bytes(vendor)
    _git_commit_all(tmp_path)
    adopt_layer(str(tmp_path), yes=True)
    gov = tmp_path / "docs" / "governance"
    archive = gov / "imported-claude.md"
    (tmp_path / "CLAUDE.md").write_bytes(claude_as(vendor))
    archive.write_bytes(archive_as(archive.read_bytes()))

    wired = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)
    assert sorted(p.name for p in gov.iterdir() if p.name.startswith("imported-")) == archives
    # Decoded from its bytes: read_text would turn a CRLF or a lone CR into LF.
    assert (tmp_path / "CLAUDE.md").read_bytes().decode("utf-8") == (
        "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this "
        "repository. If this conversation begins with a summary of earlier work, "
        "read that file's 'Resuming from a summary' section before any other step.\n"
    )
    # The command's exit status is its error findings: a skipped archive leaves none.
    if archives == _ONE_ARCHIVE:
        assert [f for f in wired.findings if f.severity == "error"] == []


def test_adopt_refuses_existing_layer_without_wire_adapters(tmp_path: Path) -> None:
    _git_init(tmp_path)
    (tmp_path / "README.md").write_text("# repo\n", encoding="utf-8")
    _git_commit_all(tmp_path)
    adopt_layer(str(tmp_path), yes=True)
    with pytest.raises(RuntimeError, match="already has a Leji layer"):
        adopt_layer(str(tmp_path), yes=True)


def test_hook_stale_index_message_is_literal_not_executed(tmp_path: Path) -> None:
    # Mirrors packages/sdk/test/onboarding.test.ts ("ci --hooks: the stale-index
    # message is literal text, not a command the hook runs").
    _git_init(tmp_path)
    init_layer(str(tmp_path), yes=True)
    _git_commit_all(tmp_path)
    ensure_local_hook(str(tmp_path))
    # A repo-local `leji` the hook prefers, so the run is hermetic.
    bin_dir = tmp_path / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True)
    shim = bin_dir / "leji"
    shim.write_text(f'#!/bin/sh\nexec "{sys.executable}" -m leji.cli "$@"\n', encoding="utf-8")
    shim.chmod(0o755)
    # Stale the stored index, the exact condition the message describes.
    index_abs = tmp_path / "docs" / "context-index.json"
    before = index_abs.read_text(encoding="utf-8")
    (tmp_path / "docs" / "product" / "extra.md").write_text(
        "---\nsummary: An extra product doc.\n---\n\n# Extra\n", encoding="utf-8"
    )

    run = subprocess.run(
        ["sh", str(Path(".git") / "hooks" / "pre-commit")],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert run.returncode == 1, "the hook rejects the commit"
    # The backticks reach the message as literal characters; a double-quoted echo
    # would have run `leji index` and spliced its stdout in here instead.
    assert "leji: stored index is stale; run `leji index` and stage the result." in run.stderr, (
        f"message was not literal: {run.stderr}"
    )
    assert index_abs.read_text(encoding="utf-8") == before, (
        "the hook regenerated a governed artifact"
    )


def _tree_snapshot(directory: Path) -> dict[str, str]:
    """Every entry under `directory` as `path -> bytes` (symlinks by their target), so a
    run that must write nothing can be held to the whole tree rather than to one file."""
    out: dict[str, str] = {}

    def walk(rel: str) -> None:
        base = directory if rel == "" else directory / rel
        for entry in sorted(base.iterdir(), key=lambda p: p.name):
            child = entry.name if rel == "" else f"{rel}/{entry.name}"
            if entry.is_symlink():
                out[child] = f"link:{os.readlink(entry)}"
            elif entry.is_dir():
                walk(child)
            elif entry.is_file():
                out[child] = entry.read_bytes().hex()

    walk("")
    return out


# Mirrors units.test.ts "init: a .gitignore symlinked out of the repository is refused".
def test_init_refuses_a_gitignore_symlinked_out_of_the_repository(
    tmp_path: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    # Previously the one unguarded write in init: the `.leji/` ignore line went out
    # through whatever `.gitignore` resolved to. It now goes through the chokepoint,
    # so a planted link out of the tree is a refusal with nothing written through it.
    away = Path(os.path.realpath(tmp_path_factory.mktemp("leji-ignore-away")))
    target = away / "gitignore"
    target.write_text("node_modules/\n", encoding="utf-8")
    (tmp_path / ".gitignore").symlink_to(target)

    with pytest.raises(
        RuntimeError, match="refusing to write through a symlink that escapes the target"
    ):
        init_layer(str(tmp_path), yes=True, name="demo-context")

    assert target.read_text(encoding="utf-8") == "node_modules/\n", (
        "the out-of-tree file is byte-untouched"
    )
    assert not (tmp_path / "leji.json").exists(), "the refusal came before any layer write"


# Mirrors units.test.ts "agent: a leji.json rewrite that would escape the repository is
# refused, and NOTHING is written".
def test_agent_refuses_an_escaping_manifest_and_writes_nothing(
    tmp_path: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    # The other formerly unguarded write: the in-place manifest edit that binds the
    # agent. Binding is two writes (a profile file and the manifest edit), so the
    # manifest is judged through the verified read BEFORE either happens: a run that
    # cannot finish must not half-finish. Nothing is written, anywhere.
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    init_layer(str(tmp_path), yes=True, name="demo-context")
    m = load_manifest(str(tmp_path)).manifest
    assert m is not None
    away = Path(os.path.realpath(tmp_path_factory.mktemp("leji-agent-away")))
    manifest_abs = tmp_path / "leji.json"
    target = away / "leji.json"
    manifest_abs.rename(target)
    manifest_abs.symlink_to(target)
    before = target.read_text(encoding="utf-8")
    profile_abs = tmp_path / "docs" / "agents" / "reviewer.md"
    assert not profile_abs.exists(), "the profile does not exist before the run"
    snapshot = _tree_snapshot(tmp_path)

    with pytest.raises(
        RuntimeError,
        match='refusing to write through a symlink that escapes the target: "leji.json"',
    ):
        add_agent(str(tmp_path), m, host=None, name="reviewer")

    assert target.read_text(encoding="utf-8") == before, "the out-of-tree manifest is untouched"
    assert not profile_abs.exists(), "the profile was never written"
    assert _tree_snapshot(tmp_path) == snapshot, "the whole tree is byte-identical"


# Mirrors onboarding.test.ts "leji agent: a dangling profile name refuses the command,
# writing neither half".
def test_agent_dangling_profile_name_refuses_both_halves(tmp_path: Path) -> None:
    # An existence check follows symlinks, so a dangling profile link read as absent and
    # the profile was written at the link's destination. Both halves are judged before
    # either is written, so a refused profile leaves the manifest binding unwritten too.
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    init_layer(str(tmp_path), yes=True, name="demo-context")
    m = load_manifest(str(tmp_path)).manifest
    assert m is not None
    link = tmp_path / "docs" / "agents" / "reviewer.md"
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to("never-created.md")
    before = (tmp_path / "leji.json").read_text(encoding="utf-8")

    with pytest.raises(
        RuntimeError, match="refusing to write through a symlink that escapes the target"
    ):
        add_agent(str(tmp_path), m, host="codex", name="reviewer")

    assert not (tmp_path / "docs" / "agents" / "never-created.md").exists(), (
        "the dangling link's destination is never created"
    )
    assert (tmp_path / "leji.json").read_text(encoding="utf-8") == before, (
        "the manifest is not rewritten"
    )
    assert link.is_symlink(), "the planted link is left exactly as it was"


def _seeded_repo(dir_: Path, files: dict[str, str]) -> Path:
    """A committed repository holding exactly ``files``, so ``adopt`` runs on a clean tree."""
    dir_.mkdir(parents=True, exist_ok=True)
    _git_init(dir_)
    for rel, body in files.items():
        (dir_ / rel).parent.mkdir(parents=True, exist_ok=True)
        (dir_ / rel).write_text(body, encoding="utf-8")
    _git_commit_all(dir_)
    return dir_


def _written_manifest(dir_: Path) -> dict:
    """``leji.json`` as ``adopt`` wrote it, read without the schema check, so a failing
    test shows the path that was declared rather than a refused load."""
    return json.loads((dir_ / "leji.json").read_text(encoding="utf-8"))


# Mirrors onboarding.test.ts "adopt: with a file's default and alternate names both
# taken, the next name is numbered before its extension".
def test_adopt_file_default_and_alternate_taken_numbers_before_extension(
    tmp_path: Path,
) -> None:
    # The counter goes before the extension, so the boot profile path is one the manifest
    # schema accepts and the adopted layer passes its own validate.
    seeded = {
        "docs/boot-profile.md": "# An older boot document\n",
        "docs/leji-boot-profile.md": "# Another older boot document\n",
        "docs/context-index.json": "{}\n",
        "docs/leji-context-index.json": "{}\n",
        "docs/context-changelog.json": "{}\n",
        "docs/leji-context-changelog.json": "{}\n",
    }
    _seeded_repo(tmp_path, seeded)

    adopt_layer(str(tmp_path), yes=True)

    manifest = _written_manifest(tmp_path)
    machine = manifest.get("machine", {})
    assert [
        manifest["bootProfilePath"],
        machine.get("indexPath"),
        machine.get("changelogPath"),
    ] == ["docs/boot-profile-2.md", "docs/context-index-2.json", "docs/context-changelog-2.json"]
    assert (tmp_path / "docs" / "boot-profile-2.md").exists(), (
        "the boot profile is written where declared"
    )
    assert (tmp_path / "docs" / "context-index-2.json").exists(), (
        "the index is written where declared"
    )
    for rel, body in seeded.items():
        assert (tmp_path / rel).read_text(encoding="utf-8") == body, f"{rel} is left as it was"
    refused = [
        f
        for f in validate_layer(str(tmp_path)).findings
        if f.rule == "manifest-schema" or f.severity == "error"
    ]
    assert refused == [], "the adopted layer passes its own validate"


# Mirrors onboarding.test.ts "adopt: a numbered name that is taken is passed over for
# the next number".
def test_adopt_taken_numbered_name_is_passed_over_for_the_next_number(tmp_path: Path) -> None:
    # Occupancy is judged on the numbered name itself, so a team's own
    # `docs/boot-profile-2.md` is never declared as the layer's boot profile.
    _seeded_repo(
        tmp_path,
        {
            "docs/boot-profile.md": "# An older boot document\n",
            "docs/leji-boot-profile.md": "# Another older boot document\n",
            "docs/boot-profile-2.md": "# A third older boot document\n",
        },
    )

    adopt_layer(str(tmp_path), yes=True)

    assert _written_manifest(tmp_path)["bootProfilePath"] == "docs/boot-profile-3.md"
    assert (tmp_path / "docs" / "boot-profile-2.md").read_text(
        encoding="utf-8"
    ) == "# A third older boot document\n", "the taken numbered name is left as it was"


# Mirrors onboarding.test.ts "adopt: with every directory name taken, the numbered
# directory is spelled <name>-2".
def test_adopt_every_directory_name_taken_numbered_directory_spelled_name_2(
    tmp_path: Path,
) -> None:
    taken = ["context", "leji-context", "context-layer", "agents", "agent-profiles", "leji-agents"]
    _seeded_repo(tmp_path, {f"docs/{name}/notes.md": "# Notes\n" for name in taken})

    adopt_layer(str(tmp_path), yes=True)

    manifest = _written_manifest(tmp_path)
    assert manifest.get("machine", {}).get("agentProfilesPath") == "docs/agents-2/"
    assert manifest["categories"]["domain"]["indexes"][0] == "docs/context-2/product.md"


# Mirrors onboarding.test.ts "adopt: a free default name, and a free alternate, are
# taken unnumbered".
def test_adopt_free_default_and_free_alternate_taken_unnumbered(
    tmp_path: Path,
) -> None:
    # Every default name free: the manifest names the defaults and needs no machine block.
    fresh = _seeded_repo(tmp_path / "fresh", {"docs/README.md": "# Docs\n"})
    adopt_layer(str(fresh), yes=True)
    at_defaults = _written_manifest(fresh)
    assert at_defaults["bootProfilePath"] == "docs/boot-profile.md"
    assert "machine" not in at_defaults
    assert at_defaults["categories"]["domain"]["indexes"][0] == "docs/context/product.md"

    # Every default name taken and every first alternate free.
    taken = _seeded_repo(
        tmp_path / "taken",
        {
            "docs/boot-profile.md": "# An older boot document\n",
            "docs/context/notes.md": "# Notes\n",
            "docs/agents/notes.md": "# Notes\n",
            "docs/context-index.json": "{}\n",
            "docs/context-changelog.json": "{}\n",
        },
    )
    adopt_layer(str(taken), yes=True)
    at_alternates = _written_manifest(taken)
    assert at_alternates["bootProfilePath"] == "docs/leji-boot-profile.md"
    assert at_alternates["machine"] == {
        "indexPath": "docs/leji-context-index.json",
        "changelogPath": "docs/leji-context-changelog.json",
        "agentProfilesPath": "docs/agent-profiles/",
    }
    assert at_alternates["categories"]["domain"]["indexes"][0] == "docs/leji-context/product.md"


# Mirrors onboarding.test.ts "adopt: a dangling scaffold name is occupied, and the
# alternate name is scaffolded".
def test_adopt_dangling_scaffold_name_is_occupied_and_falls_back(tmp_path: Path) -> None:
    # The scaffold names were picked with an existence check, which follows symlinks: a
    # dangling boot-profile link read as a free name, and the scaffold would have been
    # written at the link's missing destination. The standing entry makes the name
    # occupied, so the alternate is taken exactly as it is for an ordinary existing file.
    _git_init(tmp_path)
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "notes.md").write_text("# Notes\n", encoding="utf-8")
    link = tmp_path / "docs" / "boot-profile.md"
    link.symlink_to("never-created.md")
    _git_commit_all(tmp_path)

    res = adopt_layer(str(tmp_path), yes=True)

    assert res.manifest["bootProfilePath"] == "docs/leji-boot-profile.md", (
        "the alternate name is scaffolded"
    )
    assert not (tmp_path / "docs" / "never-created.md").exists(), (
        "the dangling link's destination is never created"
    )
    assert link.is_symlink(), "the planted link is left exactly as it was"


# --- scaffolded files name the paths the layer declares ---


def _required_read_of(file: Path) -> list[str]:
    """The entries of a profile's ``requiredRead`` block, in order, each written as the
    builders write it (two spaces, a hyphen, the path)."""
    block = re.search(
        r"^requiredRead:\n((?: {2}- .*\n)*)", file.read_text(encoding="utf-8"), re.MULTILINE
    )
    assert block, f"{file} has a requiredRead block"
    return [line[4:] for line in block.group(1).split("\n") if line != ""]


def _sha256_of(file: Path) -> str:
    return hashlib.sha256(file.read_bytes()).hexdigest()


def _committed_tree(dir_: Path, files: dict[str, str]) -> Path:
    """A git repository holding ``files``, committed, so ``adopt`` finds a clean tree."""
    dir_.mkdir(parents=True, exist_ok=True)
    _git_init(dir_)
    for rel, body in files.items():
        (dir_ / rel).parent.mkdir(parents=True, exist_ok=True)
        (dir_ / rel).write_text(body, encoding="utf-8")
    _git_commit_all(dir_)
    return dir_


_OLDER_BOOT = "# An older boot document\n"
# A team's own boot document and agents directory, standing at the default names.
_TAKEN_NAMES = {"docs/boot-profile.md": _OLDER_BOOT, "docs/agents/notes.md": "# Notes\n"}


def _init_demo(dir_: Path) -> Path:
    dir_.mkdir(parents=True, exist_ok=True)
    init_layer(str(dir_), yes=True, name="demo-context")
    return dir_


def _edit_manifest(dir_: Path, **fields: object) -> None:
    """Set top-level ``leji.json`` fields by hand, as a person editing the file would."""
    file = dir_ / "leji.json"
    m = json.loads(file.read_text(encoding="utf-8"))
    m.update(fields)
    file.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")


def _porter_entries(dir_: Path) -> list[str]:
    """Run ``leji agent --name porter`` and return the new profile's ``requiredRead``."""
    m = load_manifest(str(dir_)).manifest
    assert m is not None
    res = add_agent(str(dir_), m, host=None, name="porter")
    assert res.profile_created is True
    return _required_read_of(dir_ / res.profile_path)


def _agents_file(dir_: Path, name: str) -> Path:
    return dir_ / "docs" / "agents" / name


# Mirrors onboarding.test.ts "adopt: over a taken boot-profile name, the core profile
# lists the boot profile the manifest declares".
def test_adopt_over_taken_boot_profile_name_core_profile_lists_declared_boot_profile(
    tmp_path: Path,
) -> None:
    _committed_tree(tmp_path, _TAKEN_NAMES)

    res = adopt_layer(str(tmp_path), yes=True)

    assert res.manifest["bootProfilePath"] == "docs/leji-boot-profile.md"
    assert res.manifest["machine"]["agentProfilesPath"] == "docs/agent-profiles/"
    assert _required_read_of(tmp_path / "docs" / "agent-profiles" / "core.md") == [
        "docs/leji-boot-profile.md",
        "docs/governance/",
    ]
    assert (tmp_path / "docs" / "boot-profile.md").read_text(encoding="utf-8") == _OLDER_BOOT


# Mirrors onboarding.test.ts "leji agent: after an adopt over taken names, the profile
# lists the manifest's boot profile and the core profile where it sits".
def test_agent_after_adopt_over_taken_names_lists_declared_boot_and_core_profiles(
    tmp_path: Path,
) -> None:
    _committed_tree(tmp_path, _TAKEN_NAMES)
    adopt_layer(str(tmp_path), yes=True)

    assert _porter_entries(tmp_path) == [
        "docs/leji-boot-profile.md",
        "docs/agent-profiles/core.md",
    ]
    # Every entry names a file that is there, so the layer leji just wrote draws no finding.
    assert validate_layer(str(tmp_path)).findings == []


# Mirrors onboarding.test.ts "leji agent: a boot profile moved by hand and a core profile
# under another file name are listed where they are".
def test_agent_lists_moved_boot_profile_and_renamed_core_profile_where_they_are(
    tmp_path: Path,
) -> None:
    _init_demo(tmp_path)
    (tmp_path / "docs" / "boot-profile.md").rename(tmp_path / "docs" / "boot.md")
    _edit_manifest(tmp_path, bootProfilePath="docs/boot.md")
    _agents_file(tmp_path, "core.md").rename(_agents_file(tmp_path, "base.md"))

    assert _porter_entries(tmp_path) == ["docs/boot.md", "docs/agents/base.md"]


# Mirrors onboarding.test.ts "leji agent: a core profile bound only through agents is
# listed at its bound path".
def test_agent_lists_core_profile_bound_only_through_agents_at_its_bound_path(
    tmp_path: Path,
) -> None:
    _init_demo(tmp_path)
    (tmp_path / "docs" / "roles").mkdir()
    _agents_file(tmp_path, "core.md").rename(tmp_path / "docs" / "roles" / "base.md")
    m = load_manifest(str(tmp_path)).manifest
    assert m is not None
    _edit_manifest(tmp_path, agents={**(m.get("agents") or {}), "base": "docs/roles/base.md"})

    assert _porter_entries(tmp_path) == ["docs/boot-profile.md", "docs/roles/base.md"]


# Mirrors onboarding.test.ts "leji agent: a profile the process may not read does not
# fail the command".
def test_agent_profile_the_process_may_not_read_does_not_fail_the_command(
    tmp_path: Path,
) -> None:
    # A profile the command cannot read is passed over, and the command succeeds. Where
    # the platform does not enforce the mode, the file reads as a profile that is not the
    # core one, and the entry is the same.
    _init_demo(tmp_path)
    _agents_file(tmp_path, "core.md").rename(_agents_file(tmp_path, "base.md"))
    locked = _agents_file(tmp_path, "locked.md")
    locked.write_text("---\nid: locked\n---\n", encoding="utf-8")
    mode = locked.stat().st_mode & 0o7777
    locked.chmod(0o000)
    try:
        assert _porter_entries(tmp_path) == ["docs/boot-profile.md", "docs/agents/base.md"]
    finally:
        locked.chmod(mode)


# Mirrors onboarding.test.ts "leji agent: a profile that is not valid UTF-8 is passed
# over, the core profile included".
def test_agent_profile_not_valid_utf8_is_passed_over_core_profile_included(
    tmp_path: Path,
) -> None:
    not_utf8 = bytes([0xFF, 0xFE, 0x0A])

    beside = _init_demo(tmp_path / "beside")
    _agents_file(beside, "core.md").rename(_agents_file(beside, "base.md"))
    _agents_file(beside, "stray.md").write_bytes(b"---\nid: stray\n---\n" + not_utf8)
    assert _porter_entries(beside) == ["docs/boot-profile.md", "docs/agents/base.md"]

    # Decoded with replacement characters, this file would still declare `id: core`; read
    # strictly it is no text, so the layer has no core profile and the entry stays the default.
    itself = _init_demo(tmp_path / "itself")
    base = _agents_file(itself, "base.md")
    _agents_file(itself, "core.md").rename(base)
    base.write_bytes(base.read_bytes() + not_utf8)
    assert _porter_entries(itself) == ["docs/boot-profile.md", "docs/agents/core.md"]


# Mirrors onboarding.test.ts "leji agent: the default layout writes the pinned bytes".
def test_agent_default_layout_writes_the_pinned_bytes(tmp_path: Path) -> None:
    _init_demo(tmp_path)
    add_agent(str(tmp_path), load_manifest(str(tmp_path)).manifest, host=None, name="reviewer")
    add_agent(
        str(tmp_path),
        load_manifest(str(tmp_path)).manifest,
        host="codex",
        name="porter",
        role="advisor",
    )

    assert (
        _sha256_of(_agents_file(tmp_path, "reviewer.md"))
        == "b834da32340af975390c36fcb1ff3619278f673989b7b4d65f8057b10526309b"
    )
    assert (
        _sha256_of(_agents_file(tmp_path, "porter.md"))
        == "74f41bf2180a0bcf3ad638b0528d5ebc2d0c0571453551c78441dcdf58c0650d"
    )
    assert (
        _sha256_of(tmp_path / "docs" / "boot-profile.md")
        == "6c8114e3a0c5de01dbff098c00286262a82ae84ec5f88578850debfe4f4b1962"
    )
    # The core profile's whole file carries the owner's name from git, so only its block
    # is pinned.
    assert _required_read_of(_agents_file(tmp_path, "core.md")) == [
        "docs/boot-profile.md",
        "docs/governance/",
    ]


# Mirrors onboarding.test.ts "leji agent: with no core profile, or two, the second entry
# stays <root>agents/core.md".
def test_agent_with_no_core_profile_or_two_second_entry_stays_default(tmp_path: Path) -> None:
    none = _init_demo(tmp_path / "none")
    _agents_file(none, "core.md").unlink()
    assert _porter_entries(none) == ["docs/boot-profile.md", "docs/agents/core.md"]

    # `inherits: core` resolves to neither of two, so neither is the one to list.
    two = _init_demo(tmp_path / "two")
    _agents_file(two, "twin.md").write_bytes(_agents_file(two, "core.md").read_bytes())
    assert _porter_entries(two) == ["docs/boot-profile.md", "docs/agents/core.md"]


# Mirrors onboarding.test.ts "adopt: over taken profiles-directory and index names, the
# boot profile names the paths the manifest declares".
def test_adopt_over_taken_profiles_dir_and_index_names_boot_profile_names_declared_paths(
    tmp_path: Path,
) -> None:
    team = {
        **_TAKEN_NAMES,
        "docs/context/notes.md": "# Context notes\n",
        "docs/context-index.json": "{}\n",
        "docs/context-changelog.json": "{}\n",
    }
    _committed_tree(tmp_path, team)

    res = adopt_layer(str(tmp_path), yes=True)

    assert res.manifest["machine"]["agentProfilesPath"] == "docs/agent-profiles/"
    assert res.manifest["machine"]["indexPath"] == "docs/leji-context-index.json"
    boot = (tmp_path / res.manifest["bootProfilePath"]).read_text(encoding="utf-8")
    assert boot.count("`docs/agent-profiles/`") == 1
    assert boot.count("`docs/leji-context-index.json`") == 3
    assert boot.count("`docs/agents/`") == 0
    assert boot.count("`docs/context-index.json`") == 0
    for rel, body in team.items():
        assert (tmp_path / rel).read_text(encoding="utf-8") == body, f"{rel} is unchanged"


# Mirrors onboarding.test.ts "adopt: on free names, the boot profile is the one it always
# wrote".
def test_adopt_on_free_names_boot_profile_is_the_one_it_always_wrote(tmp_path: Path) -> None:
    _committed_tree(tmp_path, {"docs/README.md": "# Docs\n"})

    adopt_layer(str(tmp_path), yes=True)

    assert (
        _sha256_of(tmp_path / "docs" / "boot-profile.md")
        == "6c8114e3a0c5de01dbff098c00286262a82ae84ec5f88578850debfe4f4b1962"
    )
    assert _required_read_of(_agents_file(tmp_path, "core.md")) == [
        "docs/boot-profile.md",
        "docs/governance/",
    ]


# Mirrors onboarding.test.ts "adopt --wire-adapters: a vendor file that redirects to the
# older boot file is migrated and rewired to the chosen one".
def test_adopt_wire_adapters_migrates_and_rewires_redirect_to_older_boot_file(
    tmp_path: Path,
) -> None:
    older = adapter_content("docs/boot-profile.md")
    _committed_tree(tmp_path, {"docs/boot-profile.md": _OLDER_BOOT, "CLAUDE.md": older})

    res = adopt_layer(str(tmp_path), yes=True, wire_adapters=True)

    assert res.migrated == ["CLAUDE.md"]
    imported = (tmp_path / "docs" / "governance" / "imported-claude.md").read_text(encoding="utf-8")
    assert older.strip() in imported, "the archive holds the old redirect"
    assert (tmp_path / "CLAUDE.md").read_text(encoding="utf-8") == adapter_content(
        "docs/leji-boot-profile.md"
    )
    manifest = load_manifest(str(tmp_path)).manifest
    assert manifest is not None
    assert manifest["vendorAdapters"] == ["CLAUDE.md"]
    v = validate_layer(str(tmp_path))
    assert [f for f in v.findings if f.severity == "error"] == []


# Mirrors onboarding.test.ts "adopt --yes: a vendor file that redirects to the older boot
# file makes an adoption draft".
def test_adopt_yes_redirect_to_older_boot_file_makes_an_adoption_draft(tmp_path: Path) -> None:
    older = adapter_content("docs/boot-profile.md")
    _committed_tree(tmp_path, {"docs/boot-profile.md": _OLDER_BOOT, "CLAUDE.md": older})

    res = adopt_layer(str(tmp_path), yes=True)

    assert res.draft is True
    assert res.migrated == ["CLAUDE.md"]
    assert (tmp_path / "CLAUDE.md").read_text(encoding="utf-8") == older


# Mirrors onboarding.test.ts "adopt: a vendor file that already redirects to the chosen
# boot profile is left alone".
def test_adopt_vendor_file_already_redirecting_to_chosen_boot_profile_is_left_alone(
    tmp_path: Path,
) -> None:
    chosen = adapter_content("docs/leji-boot-profile.md")
    for wire_adapters in (False, True):
        dir_ = _committed_tree(
            tmp_path / f"wire-{wire_adapters}",
            {"docs/boot-profile.md": _OLDER_BOOT, "CLAUDE.md": chosen},
        )

        res = adopt_layer(str(dir_), yes=True, wire_adapters=wire_adapters)

        assert res.migrated == [], f"wire_adapters: {wire_adapters}"
        assert not (dir_ / "docs" / "governance" / "imported-claude.md").exists()
        assert (dir_ / "CLAUDE.md").read_text(encoding="utf-8") == chosen
        if wire_adapters:
            manifest = load_manifest(str(dir_)).manifest
            assert manifest is not None
            assert "vendorAdapters" not in manifest
        else:
            assert res.draft is False


# The manifest schema admits a NUL in a bound path, and Python refuses such a path with
# a ValueError before any system call. The core-profile lookup runs after both of the
# command's targets are judged, so a binding it cannot read is passed over, as in the
# other SDKs, rather than becoming a new way for the command to fail.
def test_agent_binding_with_a_nul_in_its_path_is_passed_over(tmp_path: Path) -> None:
    _init_demo(tmp_path)
    m = load_manifest(str(tmp_path)).manifest
    assert m is not None
    # Outside the profiles directory, so the scan reads the binding through the lookup's
    # reader, and under a directory that stands, so the walk reaches the bound name itself.
    assert (tmp_path / "docs" / "decisions").is_dir()
    _edit_manifest(
        tmp_path, agents={**(m.get("agents") or {}), "odd": "docs/decisions/a\u0000b.md"}
    )
    assert "\\u0000" in (tmp_path / "leji.json").read_text(encoding="utf-8")

    assert _porter_entries(tmp_path) == ["docs/boot-profile.md", "docs/agents/core.md"]


# A profile whose frontmatter has a collection key (`? [x]`) is refused by the frontmatter
# reader as invalid YAML, so the scan keeps it with no frontmatter, and the core-profile
# lookup, which reads only each profile's `id`, passes it over, as in the other SDKs. The
# command still succeeds and lists the default core profile.
def test_agent_profile_with_a_collection_key_does_not_fail_the_command(tmp_path: Path) -> None:
    _init_demo(tmp_path)
    _agents_file(tmp_path, "odd.md").write_text("---\nid: odd\n? [x]\n: y\n---\n", encoding="utf-8")

    assert _porter_entries(tmp_path) == ["docs/boot-profile.md", "docs/agents/core.md"]


# Mirrors onboarding.test.ts "leji agent: a boot profile and a profiles directory whose
# paths need quoting are listed double-quoted, and a core profile bound at a plain word is
# listed plain".
def test_agent_paths_that_need_quoting_are_double_quoted_and_a_plain_bound_word_is_plain(
    tmp_path: Path,
) -> None:
    # Written plain, a space before `#` opens a comment, so the two entries would read
    # back as `docs/boot` and `docs/roles`.
    dir_ = _init_demo(tmp_path / "quoted")
    (dir_ / "docs" / "boot-profile.md").rename(dir_ / "docs" / "boot #1.md")
    (dir_ / "docs" / "agents").rename(dir_ / "docs" / "roles #2")
    m = load_manifest(str(dir_)).manifest
    assert m is not None
    _edit_manifest(
        dir_,
        bootProfilePath="docs/boot #1.md",
        machine={**(m.get("machine") or {}), "agentProfilesPath": "docs/roles #2/"},
    )

    m = load_manifest(str(dir_)).manifest
    assert m is not None
    res = add_agent(str(dir_), m, host=None, name="porter")

    assert res.profile_path == "docs/roles #2/porter.md"
    assert _required_read_of(dir_ / res.profile_path) == [
        '"docs/boot #1.md"',
        '"docs/roles #2/core.md"',
    ]
    m = load_manifest(str(dir_)).manifest
    assert m is not None
    assert m["agents"]["porter"] == "docs/roles #2/porter.md"
    assert [
        f
        for f in validate_layer(str(dir_)).findings
        if f.path == res.profile_path and f.rule in ("profile-frontmatter", "profile-read-missing")
    ] == []

    # A whole word that no reader types is written plain.
    bound = _init_demo(tmp_path / "bound")
    _agents_file(bound, "core.md").rename(bound / "core")
    m = load_manifest(str(bound)).manifest
    assert m is not None
    _edit_manifest(bound, agents={**(m.get("agents") or {}), "base": "core"})
    assert _porter_entries(bound) == ["docs/boot-profile.md", "core"]


# --- The second adoption step leaves the context layer the one-step adoption leaves ---
# Mirrors the block of the same name in packages/sdk/test/onboarding.test.ts, row for row.

_WIRED_REDIRECT = (
    "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this "
    "repository. If this conversation begins with a summary of earlier work, "
    "read that file's 'Resuming from a summary' section before any other step.\n"
)
_WIRED_CLOSING = [
    "",
    "The layer should now be core-conformant. Confirm with:",
    "",
    "   leji validate",
]
_ARCHIVE_REL = "docs/governance/imported-claude.md"
_GOVERNANCE_INDEX_REL = "docs/context/governance.md"
# The layers the published 1.5.3 wrote, which map no governance where nothing was imported.
_RELEASED = Path(__file__).resolve().parents[3] / "fixtures" / "scaffold-1.5.3"
# The governance page 1.5.3 wrote, which the second step still writes.
_RELEASED_PAGE = (_RELEASED / "adopt" / _GOVERNANCE_INDEX_REL).read_bytes()
# The `governance` member the second step writes, up to the `decisions` key it precedes.
_GOVERNANCE_MEMBER = '"governance": {\n      "indexes": [\n        "docs/context/governance.md"\n      ]\n    },\n    '
# What a run that archived `CLAUDE.md` and mapped governance prints.
_MAPPED_MESSAGE = "\n".join(
    [
        "Wired CLAUDE.md to redirect to docs/boot-profile.md.",
        "Listed CLAUDE.md in vendorAdapters in leji.json.",
        "",
        "Archived their previous content in docs/governance/; refine into the right categories.",
        (
            "Mapped the governance category in leji.json (index file docs/context/governance.md): "
            "everything in docs/governance/ is now part of the context layer."
        ),
        *_WIRED_CLOSING,
    ]
)


def _wiring_repo(directory: Path) -> Path:
    """A throwaway repository. Git's automatic maintenance runs detached and writes under
    .git, so a fixture these tests commit in and then list turns it off first."""
    directory.mkdir(parents=True)
    _git_init(directory)
    subprocess.run(["git", "config", "maintenance.auto", "false"], cwd=directory, check=True)
    return directory


def _adopted_with_archive(directory: Path) -> Path:
    """A first step that archived `CLAUDE.md` and mapped governance."""
    d = _wiring_repo(directory)
    (d / "CLAUDE.md").write_bytes(b"Always run tests.\n")
    _git_commit_all(d)
    adopt_layer(str(d), yes=True, name="acme-context")
    return d


def _adopted_before_entrypoint(directory: Path, claude: bytes = b"Always run tests.\n") -> Path:
    """The layer 1.5.3 left where nothing was imported, then `CLAUDE.md` written with
    content."""
    d = _wiring_repo(directory)
    copy_tree(_RELEASED / "init", d, dirs_exist_ok=True)
    (d / ".leji-seed").rename(d / ".leji")
    (d / ".leji" / "gitignore").rename(d / ".leji" / ".gitignore")
    (d / "CLAUDE.md").write_bytes(claude)
    return d


def _adopted_in_one_step(directory: Path) -> Path:
    """The one-step adoption of a tree holding `CLAUDE.md`."""
    d = _wiring_repo(directory)
    (d / "CLAUDE.md").write_bytes(b"Always run tests.\n")
    _git_commit_all(d)
    adopt_layer(str(d), yes=True, wire_adapters=True, name="acme-context")
    return d


def _read_rel(d: Path, rel: str) -> str:
    # Decoded from its bytes: read_text would turn a CRLF into LF.
    return (d / rel).read_bytes().decode("utf-8")


def _put_rel(d: Path, rel: str, data: bytes) -> None:
    (d / rel).parent.mkdir(parents=True, exist_ok=True)
    (d / rel).write_bytes(data)


def _write_rel(d: Path, rel: str, text: str) -> None:
    _put_rel(d, rel, text.encode("utf-8"))


def _with_list(text: str, entries: list[str]) -> str:
    """A manifest's text with a `vendorAdapters` member inserted after its last member."""
    close = text.rindex("\n}")
    listed = ",\n".join("    " + json.dumps(e, ensure_ascii=False) for e in entries)
    return text[:close] + ',\n  "vendorAdapters": [\n' + listed + "\n  ]" + text[close:]


def _with_governance(text: str) -> str:
    """A manifest's text with the second step's `governance` member inserted before `decisions`."""
    return text.replace('"decisions": {', _GOVERNANCE_MEMBER + '"decisions": {', 1)


def _with_index_path(text: str, index_path: str) -> str:
    """A manifest's text with a `machine` block declaring the generated index's path."""
    machine = (
        '  "machine": {\n    "indexPath": '
        + json.dumps(index_path, ensure_ascii=False)
        + '\n  },\n  "owners": {'
    )
    return text.replace('  "owners": {', machine, 1)


def _stored_category(d: Path, rel: str, index_rel: str = "docs/context-index.json") -> str | None:
    stored = json.loads(_read_rel(d, index_rel))
    return next((e.get("category") for e in stored["entries"] if e["path"] == rel), None)


def _errors_of(found: list) -> list:
    return [f for f in found if f.severity == "error"]


def _tree_of(d: Path) -> list[str]:
    """Every entry under `d` but `.git`, with each file's hash and each link's target."""
    out: list[str] = []

    def walk(rel: str) -> None:
        for name in sorted(os.listdir(d / rel if rel else d)):
            r = f"{rel}/{name}" if rel else name
            if r == ".git":
                continue
            p = d / r
            if p.is_symlink():
                out.append(f"{r} -> {os.readlink(p)}")
            elif p.is_dir():
                out.append(f"{r}/")
                walk(r)
            else:
                out.append(f"{r} {hashlib.sha256(p.read_bytes()).hexdigest()}")

    walk("")
    return out


def _stopped_after_manifest(d: Path, one_step: Path, first: str) -> None:
    """The state a run stopped after the manifest leaves on a first step that archived
    nothing: the archive, the index file and the edited manifest, `CLAUDE.md` not
    converted, the stored index not regenerated."""
    _put_rel(d, _ARCHIVE_REL, (one_step / _ARCHIVE_REL).read_bytes())
    _put_rel(d, _GOVERNANCE_INDEX_REL, _RELEASED_PAGE)
    _write_rel(d, "leji.json", _with_list(_with_governance(first), ["CLAUDE.md"]))


def _claimed(text: str) -> str:
    return re.sub(r'"claimedAt": "[^"]*"', '"claimedAt": "<date>"', text, count=1)


def test_wire_layer_the_manifest_lists_the_converted_entrypoint_as_the_one_step_adoption_writes_it(
    tmp_path: Path,
) -> None:
    d = _adopted_with_archive(tmp_path / "repo")
    first = _read_rel(d, "leji.json")
    index = _read_rel(d, "docs/context-index.json")
    wired = adopt_layer(str(d), yes=True, wire_adapters=True)

    after = _read_rel(d, "leji.json")
    assert after == _with_list(first, ["CLAUDE.md"])
    one_step = _adopted_in_one_step(tmp_path / "one-step")
    assert _claimed(after) == _claimed(_read_rel(one_step, "leji.json"))
    assert wired.written == ["CLAUDE.md", "leji.json"]
    assert _read_rel(d, "docs/context-index.json") == index, "the stored index is left as it was"
    assert wired.recorded == ["CLAUDE.md"]
    assert entering_adopted(wired) == "\n".join(
        [
            "Wired CLAUDE.md to redirect to docs/boot-profile.md.",
            "Listed CLAUDE.md in vendorAdapters in leji.json.",
            *_WIRED_CLOSING,
        ]
    )
    for layer in (d, one_step):
        (layer / "CLAUDE.md").unlink()
        assert any(
            f.rule == "missing-declared-file" and f.path == "CLAUDE.md"
            for f in validate_layer(str(layer)).findings
        ), "a listed entrypoint that is removed is reported"


def test_wire_layer_governance_is_mapped_when_the_first_step_archived_nothing_and_the_archive_is_indexed(
    tmp_path: Path,
) -> None:
    d = _adopted_before_entrypoint(tmp_path / "repo")
    first = _read_rel(d, "leji.json")
    wired = adopt_layer(str(d), yes=True, wire_adapters=True)

    assert _read_rel(d, "leji.json") == _with_list(_with_governance(first), ["CLAUDE.md"])
    assert (d / _GOVERNANCE_INDEX_REL).read_bytes() == _RELEASED_PAGE
    assert _stored_category(d, _ARCHIVE_REL) == "governance"
    assert _errors_of(validate_layer(str(d)).findings) == []
    assert wired.written == [
        "CLAUDE.md",
        "docs/context-index.json",
        _GOVERNANCE_INDEX_REL,
        _ARCHIVE_REL,
        "leji.json",
    ]
    assert wired.governance_index == _GOVERNANCE_INDEX_REL
    assert entering_adopted(wired) == _MAPPED_MESSAGE


@pytest.mark.parametrize("command", ["init", "adopt"])
def test_wire_layer_over_a_layer_that_maps_governance_the_archive_joins_it_and_its_page_is_unchanged(
    tmp_path: Path, command: str
) -> None:
    d = _wiring_repo(tmp_path / "repo")
    if command == "init":
        init_layer(str(d), yes=True, name="acme-context")
    else:
        (d / "AGENTS.md").write_bytes(b"Prefer small diffs.\n")
        _git_commit_all(d)
        adopt_layer(str(d), yes=True, name="acme-context")
    (d / "CLAUDE.md").write_bytes(b"Always run tests.\n")
    first = _read_rel(d, "leji.json")
    page = d / "docs" / "context" / "guardrails.md"
    before = _sha256_of(page)
    wired = adopt_layer(str(d), yes=True, wire_adapters=True)

    converted = ["CLAUDE.md"] if command == "init" else ["CLAUDE.md", "AGENTS.md"]
    assert _read_rel(d, "leji.json") == _with_list(first, converted)
    assert _sha256_of(page) == before, "the page is unchanged"
    assert not (d / _GOVERNANCE_INDEX_REL).exists(), "no second page is written"
    assert _stored_category(d, _ARCHIVE_REL) == "governance"
    assert _errors_of(validate_layer(str(d)).findings) == []
    assert wired.written == [
        *sorted(converted),
        "docs/context-index.json",
        _ARCHIVE_REL,
        "leji.json",
    ]
    assert wired.governance_index is None


def test_wire_layer_a_newly_converted_entrypoint_joins_the_listed_ones(tmp_path: Path) -> None:
    d = _adopted_in_one_step(tmp_path / "repo")
    before = _read_rel(d, "leji.json")
    (d / "GEMINI.md").write_bytes(b"Prefer small diffs.\n")
    wired = adopt_layer(str(d), yes=True, wire_adapters=True)

    after = _read_rel(d, "leji.json")
    assert json.loads(after)["vendorAdapters"] == ["CLAUDE.md", "GEMINI.md"]
    assert after.endswith('  "vendorAdapters": [\n    "CLAUDE.md",\n    "GEMINI.md"\n  ]\n}\n'), (
        after
    )
    assert after == before.replace(
        '    "CLAUDE.md"\n  ]', '    "CLAUDE.md",\n    "GEMINI.md"\n  ]', 1
    )
    assert wired.governance_index is None, "governance is left as it was"


@pytest.mark.parametrize(
    "state",
    [
        pytest.param("archive", id="the archive on disk"),
        pytest.param("index file", id="the archive and the index file"),
        pytest.param("manifest", id="the archive, the index file and the edited manifest"),
    ],
)
def test_wire_layer_a_run_repeated_after_an_interrupted_one_maps_records_and_indexes_without_archiving_twice(
    tmp_path: Path, state: str
) -> None:
    one_step = _adopted_in_one_step(tmp_path / "one-step")
    d = _adopted_before_entrypoint(tmp_path / "repo")
    first = _read_rel(d, "leji.json")
    if state == "manifest":
        _stopped_after_manifest(d, one_step, first)
    else:
        _put_rel(d, _ARCHIVE_REL, (one_step / _ARCHIVE_REL).read_bytes())
        if state == "index file":
            _put_rel(d, _GOVERNANCE_INDEX_REL, _RELEASED_PAGE)
    wired = adopt_layer(str(d), yes=True, wire_adapters=True)

    assert wired.migrated == []
    assert not (d / "docs" / "governance" / "imported-claude-2.md").exists()
    assert not (d / "docs" / "context" / "governance-2.md").exists()
    assert _read_rel(d, "leji.json") == _with_list(_with_governance(first), ["CLAUDE.md"])
    assert _stored_category(d, _ARCHIVE_REL) == "governance"
    if state == "manifest":
        assert wired.written == ["CLAUDE.md", "docs/context-index.json"]


def test_wire_layer_a_retry_after_the_first_of_two_entrypoints_was_converted_indexes_both_archives(
    tmp_path: Path,
) -> None:
    one_step = _adopted_in_one_step(tmp_path / "one-step")
    d = _wiring_repo(tmp_path / "repo")
    (d / "GEMINI.md").write_bytes(b"Prefer small diffs.\n")
    _git_commit_all(d)
    adopt_layer(str(d), yes=True, name="acme-context")
    first = _read_rel(d, "leji.json")
    assert _stored_category(d, "docs/governance/imported-gemini.md") == "governance"
    # The state a run stopped after converting CLAUDE.md leaves.
    _put_rel(d, _ARCHIVE_REL, (one_step / _ARCHIVE_REL).read_bytes())
    _write_rel(d, "leji.json", _with_list(first, ["CLAUDE.md", "GEMINI.md"]))
    _write_rel(d, "CLAUDE.md", _WIRED_REDIRECT)

    wired = adopt_layer(str(d), yes=True, wire_adapters=True)
    assert wired.migrated == []
    assert wired.written == ["GEMINI.md", "docs/context-index.json"]
    assert _stored_category(d, _ARCHIVE_REL) == "governance"
    assert _stored_category(d, "docs/governance/imported-gemini.md") == "governance"


def test_wire_layer_an_archive_another_category_indexed_moves_to_governance_when_the_run_creates_it(
    tmp_path: Path,
) -> None:
    one_step = _adopted_in_one_step(tmp_path / "one-step")
    d = _adopted_before_entrypoint(tmp_path / "repo")
    first = _read_rel(d, "leji.json")
    domain = "docs/context/domain.md"
    _write_rel(d, domain, _read_rel(d, domain).replace("- path: docs/domain/", "- path: docs/", 1))
    _put_rel(d, _ARCHIVE_REL, (one_step / _ARCHIVE_REL).read_bytes())
    manifest = load_manifest(str(d)).manifest
    assert manifest is not None
    assert _errors_of(write_index(str(d), manifest).findings) == []
    assert _stored_category(d, _ARCHIVE_REL) == "domain"
    # The run stopped after the manifest: the index file and the manifest written.
    _stopped_after_manifest(d, one_step, first)

    adopt_layer(str(d), yes=True, wire_adapters=True)
    assert _stored_category(d, _ARCHIVE_REL) == "governance"
    manifest = load_manifest(str(d)).manifest
    assert manifest is not None
    check = check_index(str(d), manifest)
    assert check.stale is False
    assert _errors_of(check.findings) == []


def test_wire_layer_a_retry_over_a_layer_whose_index_cannot_be_generated_reports_it_and_exits_1(
    tmp_path: Path,
) -> None:
    one_step = _adopted_in_one_step(tmp_path / "one-step")
    d = _adopted_before_entrypoint(tmp_path / "repo")
    _stopped_after_manifest(d, one_step, _read_rel(d, "leji.json"))
    _write_rel(d, "docs/domain/bad-kind.md", "---\nkind: nonsense\n---\n\n# Bad kind\n")
    index = _read_rel(d, "docs/context-index.json")

    wired = adopt_layer(str(d), yes=True, wire_adapters=True)
    assert _read_rel(d, "CLAUDE.md") == _WIRED_REDIRECT
    assert any(f.rule == "kind-invalid" and f.severity == "error" for f in wired.findings)
    assert _read_rel(d, "docs/context-index.json") == index, "the stored index is not written"
    assert "docs/context-index.json" not in wired.written

    _write_rel(d, "docs/domain/bad-kind.md", "---\nkind: intent\n---\n\n# Bad kind\n")
    manifest = load_manifest(str(d)).manifest
    assert manifest is not None
    assert _errors_of(write_index(str(d), manifest).findings) == []
    check = check_index(str(d), manifest)
    assert check.stale is False
    assert _errors_of(check.findings) == []


def test_wire_layer_a_write_that_leaves_the_index_stale_is_reported(tmp_path: Path) -> None:
    # The declared index path is a markdown file a category's directory selects, so the
    # index lists itself and a write never leaves it current.
    one_step = _adopted_in_one_step(tmp_path / "one-step")
    d = _adopted_before_entrypoint(tmp_path / "repo")
    stored = "docs/domain/context-index.md"
    os.rename(d / "docs" / "context-index.json", d / "docs" / "domain" / "context-index.md")
    first = _with_index_path(_read_rel(d, "leji.json"), stored)
    _stopped_after_manifest(d, one_step, first)
    before = _read_rel(d, stored)

    wired = adopt_layer(str(d), yes=True, wire_adapters=True)
    assert _read_rel(d, "CLAUDE.md") == _WIRED_REDIRECT
    assert stored in wired.written, "the stored index is written"
    assert _read_rel(d, stored) != before
    assert any(f.rule == "index-stale" and f.severity == "error" for f in wired.findings), (
        wired.findings
    )


def test_wire_layer_a_new_governance_index_file_another_category_selects_is_indexed_on_the_retry(
    tmp_path: Path,
) -> None:
    one_step = _adopted_in_one_step(tmp_path / "one-step")
    d = _adopted_before_entrypoint(tmp_path / "repo")
    first = _read_rel(d, "leji.json")
    domain = "docs/context/domain.md"
    _write_rel(
        d,
        domain,
        _read_rel(d, domain).replace(
            "- path: docs/domain/", f"- path: docs/\n- path: {_ARCHIVE_REL}", 1
        ),
    )
    _put_rel(d, _ARCHIVE_REL, (one_step / _ARCHIVE_REL).read_bytes())
    manifest = load_manifest(str(d)).manifest
    assert manifest is not None
    assert _errors_of(write_index(str(d), manifest).findings) == []
    # The run stopped after the manifest: the index file and the manifest written.
    _stopped_after_manifest(d, one_step, first)

    adopt_layer(str(d), yes=True, wire_adapters=True)
    assert _stored_category(d, _GOVERNANCE_INDEX_REL) is not None, "the new index file is indexed"
    manifest = load_manifest(str(d)).manifest
    assert manifest is not None
    check = check_index(str(d), manifest)
    assert check.stale is False
    assert _errors_of(check.findings) == []


def _mapped(d: Path) -> list[str] | None:
    governance = json.loads(_read_rel(d, "leji.json"))["categories"].get("governance")
    return None if governance is None else governance["indexes"]


@pytest.mark.parametrize(
    "case",
    [
        pytest.param("other bytes", id="a standing file with other bytes"),
        pytest.param(
            "docs/context/governance.md",
            id="the generated index declared at docs/context/governance.md, absent",
        ),
        pytest.param(
            "docs/context/Governance.md",
            id="the generated index declared at docs/context/Governance.md, absent",
        ),
        pytest.param(
            "non-ASCII case",
            id="a declared destination in a directory that differs by the case of a non-ASCII letter",
        ),
        pytest.param(
            "CRLF", id="a standing copy of the index file with CRLF line endings is reused"
        ),
        pytest.param(
            "not UTF-8",
            id="a standing file with a byte that is not UTF-8 where the index file holds U+FFFD",
        ),
    ],
)
def test_wire_layer_an_occupied_or_declared_governance_index_name_is_left_alone_and_the_next_is_mapped(
    tmp_path: Path, case: str
) -> None:
    index_file = _RELEASED_PAGE
    d = _adopted_before_entrypoint(tmp_path / "repo")
    if case == "other bytes":
        _put_rel(d, _GOVERNANCE_INDEX_REL, b"Our own governance notes.\n")
        adopt_layer(str(d), yes=True, wire_adapters=True)
        assert (d / _GOVERNANCE_INDEX_REL).read_bytes() == b"Our own governance notes.\n"
        assert _mapped(d) == ["docs/context/governance-2.md"]
    elif case.startswith("docs/"):
        _write_rel(d, "leji.json", _with_index_path(_read_rel(d, "leji.json"), case))
        adopt_layer(str(d), yes=True, wire_adapters=True)
        assert _mapped(d) == ["docs/context/governance-2.md"]
        assert (d / "docs" / "context" / "governance-2.md").read_bytes() == index_file
        assert isinstance(json.loads(_read_rel(d, case))["entries"], list), (
            "the generated index is written there"
        )
    elif case == "non-ASCII case":
        _put_rel(d, "docs/\u00e9/domain.md", (d / "docs" / "context" / "domain.md").read_bytes())
        (d / "docs" / "context" / "domain.md").unlink()
        text = _read_rel(d, "leji.json").replace(
            '"docs/context/domain.md"', '"docs/\u00e9/domain.md"', 1
        )
        _write_rel(d, "leji.json", _with_index_path(text, "docs/\u00c9/governance.md"))
        adopt_layer(str(d), yes=True, wire_adapters=True)
        assert _mapped(d) == ["docs/\u00e9/governance-2.md"]
    elif case == "not UTF-8":
        # The first step's context layer with its root renamed to one holding U+FFFD, and
        # every path that names the root rewritten, so the index file names it too.
        root = "docs\ufffd/"
        (d / "docs").rename(d / root)
        for p in sorted(d.rglob("*")):
            if p.relative_to(d).parts[0] == ".git" or p.is_symlink() or not p.is_file():
                continue
            data = p.read_bytes()
            if b"docs/" in data:
                p.write_bytes(data.replace(b"docs/", root.encode()))
        want = index_file.replace(b"docs/", root.encode(), 1)
        standing = want.replace("\ufffd".encode(), b"\xff", 1)
        _put_rel(d, f"{root}context/governance.md", standing)
        adopt_layer(str(d), yes=True, wire_adapters=True)
        assert (d / f"{root}context/governance.md").read_bytes() == standing, "left as it is"
        assert _mapped(d) == [f"{root}context/governance-2.md"]
        assert (d / f"{root}context/governance-2.md").read_bytes() == want
    else:
        crlf = index_file.replace(b"\n", b"\r\n")
        _put_rel(d, _GOVERNANCE_INDEX_REL, crlf)
        wired = adopt_layer(str(d), yes=True, wire_adapters=True)
        assert (d / _GOVERNANCE_INDEX_REL).read_bytes() == crlf, "left as it is, CRLF kept"
        assert _mapped(d) == [_GOVERNANCE_INDEX_REL]
        assert not (d / "docs" / "context" / "governance-2.md").exists()
        assert _GOVERNANCE_INDEX_REL not in wired.written


def _repeated(text: bytes, member: str) -> bytes:
    """The manifest with an earlier member of the same name before `member`."""
    key = f'  "{member}": {{'.encode()
    earlier = f'  "{member}": {{\n    "domain": {{\n      "name": "Ada"\n    }}\n  }},\n'.encode()
    return text.replace(key, earlier + key, 1)


def _repeat_refusal(key: str) -> str:
    return (
        f'leji.json: the key "{key}" appears more than once in the manifest root, so the '
        "manifest cannot be edited in place to record this run; nothing was written"
    )


_REFUSED_ROWS = [
    ("categories repeated, the last mapping governance", "archive", "categories"),
    ("categories repeated, the last not mapping governance", "entrypoint", "categories"),
    ("owners repeated", "archive", "owners"),
    ("a byte that is not UTF-8 in the description", "entrypoint", None),
]


@pytest.mark.parametrize(
    ("layer", "member", "dry_run"),
    [
        pytest.param(layer, member, dry_run, id=label + (", --dry-run" if dry_run else ""))
        for label, layer, member in _REFUSED_ROWS
        for dry_run in (False, True)
    ],
)
def test_wire_layer_a_manifest_the_edit_cannot_be_made_on_is_refused_with_nothing_written(
    tmp_path: Path, layer: str, member: str | None, dry_run: bool
) -> None:
    if layer == "archive":
        d = _adopted_with_archive(tmp_path / "repo")
    else:
        d = _adopted_before_entrypoint(tmp_path / "repo")
    manifest = d / "leji.json"
    if member is None:
        manifest.write_bytes(
            manifest.read_bytes().replace(b"Shared context", b"Shared\xffcontext", 1)
        )
    else:
        manifest.write_bytes(_repeated(manifest.read_bytes(), member))
    before = _tree_of(d)
    if member is None:
        # This SDK's manifest loader refuses the byte before the step reads anything, with
        # its decoder's message, as every command here does.
        with pytest.raises(UnicodeDecodeError, match="can't decode byte 0xff"):
            adopt_layer(str(d), yes=True, wire_adapters=True, dry_run=dry_run)
    else:
        with pytest.raises(RuntimeError) as refused:
            adopt_layer(str(d), yes=True, wire_adapters=True, dry_run=dry_run)
        assert str(refused.value) == _repeat_refusal(member)
    assert _tree_of(d) == before


_INDEXES = (
    '"governance": {\n      "indexes": [\n        "docs/context/governance.md"\n      ]\n    },'
)
_LIST = ',\n  "vendorAdapters": [\n    "CLAUDE.md"\n  ]'


def _layout_row(d: Path, original: str, edits: list[tuple[str, str, str]]) -> None:
    """Runs the second step over `original` and checks the result against the original
    with each `(anchor, inserted, where)` text inserted at its anchor."""
    _write_rel(d, "leji.json", original)
    expected = original
    for anchor, inserted, where in edits:
        assert expected.count(anchor) == 1, f"the anchor {anchor} is unique"
        expected = expected.replace(
            anchor, inserted + anchor if where == "before" else anchor + inserted, 1
        )
    adopt_layer(str(d), yes=True, wire_adapters=True)
    after = _read_rel(d, "leji.json")
    assert after == expected
    removed = after
    for anchor, inserted, where in edits:
        removed = removed.replace(
            inserted + anchor if where == "before" else anchor + inserted, anchor, 1
        )
    assert removed == original, "deleting the inserted text gives the original bytes"


@pytest.mark.parametrize(
    "case",
    [
        pytest.param("minified", id="minified"),
        pytest.param("escapes", id="keys spelled with escapes"),
        pytest.param(
            "quote",
            id="index files under a directory whose name holds a quote",
            marks=pytest.mark.skipif(
                sys.platform == "win32", reason="a Windows file name cannot hold a quote"
            ),
        ),
        pytest.param("CRLF", id="the first-step manifest with CRLF line endings"),
        pytest.param("space and tab", id="an empty list holding a space and a tab"),
    ],
)
def test_wire_layer_a_manifest_in_another_layout_parses_to_the_intended_change_and_keeps_every_byte(
    tmp_path: Path, case: str
) -> None:
    if case == "minified":
        d = _adopted_before_entrypoint(tmp_path / "repo")
        value0 = json.loads(_read_rel(d, "leji.json"))
        # The form JSON.stringify gives: no whitespace, and every character as itself.
        original = json.dumps(value0, ensure_ascii=False, separators=(",", ":"))
        claimed_at = value0["conformance"]["claimedAt"]
        _layout_row(
            d,
            original,
            [
                ('"decisions":', _INDEXES, "before"),
                (f'"claimedAt":"{claimed_at}"}}', _LIST, "after"),
            ],
        )
        value = json.loads(_read_rel(d, "leji.json"))
        assert value["vendorAdapters"] == ["CLAUDE.md"]
        assert value["categories"]["governance"] == {"indexes": [_GOVERNANCE_INDEX_REL]}
    elif case == "escapes":
        d = _adopted_before_entrypoint(tmp_path / "repo")
        original = (
            _with_list(_read_rel(d, "leji.json"), ["AGENTS.md"])
            .replace('"categories"', '"\\u0063ategories"', 1)
            .replace('"decisions"', '"\\u0064ecisions"', 1)
            .replace('"vendorAdapters"', '"\\u0076endorAdapters"', 1)
        )
        _layout_row(
            d,
            original,
            [
                ('"\\u0064ecisions"', _INDEXES + "\n    ", "before"),
                ('    "AGENTS.md"', ',\n    "CLAUDE.md"', "after"),
            ],
        )
        assert json.loads(_read_rel(d, "leji.json"))["vendorAdapters"] == ["AGENTS.md", "CLAUDE.md"]
    elif case == "quote":
        d = _adopted_before_entrypoint(tmp_path / "repo")
        os.rename(d / "docs" / "context", d / "docs" / 'a"b')
        original = _read_rel(d, "leji.json").replace('"docs/context/', '"docs/a\\"b/')
        _layout_row(
            d,
            original,
            [
                (
                    '"decisions": {',
                    _INDEXES.replace("docs/context/", 'docs/a\\"b/') + "\n    ",
                    "before",
                ),
                ("\n}\n", _LIST, "before"),
            ],
        )
        assert json.loads(_read_rel(d, "leji.json"))["categories"]["governance"] == {
            "indexes": ['docs/a"b/governance.md']
        }
    elif case == "CRLF":
        d = _adopted_with_archive(tmp_path / "repo")
        original = _read_rel(d, "leji.json").replace("\n", "\r\n")
        _layout_row(d, original, [("\r\n}\r\n", _LIST.replace("\n", "\r\n"), "before")])
        one_step = _adopted_in_one_step(tmp_path / "one-step")
        assert _read_rel(d, "leji.json") == _read_rel(one_step, "leji.json").replace("\n", "\r\n")
    else:
        d = _adopted_in_one_step(tmp_path / "repo")
        original = _read_rel(d, "leji.json").replace(
            '"vendorAdapters": [\n    "CLAUDE.md"\n  ]', '"vendorAdapters": [ \t ]', 1
        )
        (d / "GEMINI.md").write_bytes(b"Prefer small diffs.\n")
        _layout_row(d, original, [('"vendorAdapters": [', '\n    "GEMINI.md"\n  ', "after")])
        assert _read_rel(d, "leji.json").endswith(
            '"vendorAdapters": [\n    "GEMINI.md"\n   \t ]\n}\n'
        )


def test_wire_layer_dry_run_plans_the_index_file_and_the_manifest_and_writes_nothing(
    tmp_path: Path,
) -> None:
    d = _adopted_before_entrypoint(tmp_path / "repo")
    before = _tree_of(d)
    result = adopt_layer(str(d), yes=True, wire_adapters=True, dry_run=True)

    assert _tree_of(d) == before
    assert result.written == []
    assert [(e.rel, e.status, e.note) for e in result.plan] == [
        (_ARCHIVE_REL, "create", None),
        (_GOVERNANCE_INDEX_REL, "create", None),
        (
            "leji.json",
            "overwrite",
            (
                "list the converted entrypoints in vendorAdapters and map docs/governance/ into "
                "the governance category"
            ),
        ),
        ("CLAUDE.md", "overwrite", "convert to a boot-profile redirect (content migrated first)"),
        ("AGENTS.md", "wont-modify", "existing file, read-only input; Leji will not modify it"),
    ]
    assert result.manifest["vendorAdapters"] == ["CLAUDE.md"]
    assert result.manifest["categories"]["governance"] == {"indexes": [_GOVERNANCE_INDEX_REL]}


def test_wire_layer_an_empty_entrypoint_is_converted_and_listed_and_no_category_is_mapped(
    tmp_path: Path,
) -> None:
    d = _adopted_before_entrypoint(tmp_path / "repo", b"")
    wired = adopt_layer(str(d), yes=True, wire_adapters=True)

    value = json.loads(_read_rel(d, "leji.json"))
    assert value.get("vendorAdapters") == ["CLAUDE.md"]
    assert "governance" not in value["categories"]
    assert not (d / _GOVERNANCE_INDEX_REL).exists()
    assert _read_rel(d, "CLAUDE.md") == _WIRED_REDIRECT
    assert wired.written == ["CLAUDE.md", "leji.json"]


@pytest.mark.parametrize(
    "write",
    [
        pytest.param("manifest", id="the manifest write"),
        pytest.param("index file", id="the index file write"),
    ],
)
def test_wire_layer_an_interrupted_manifest_or_index_file_write_leaves_the_files_as_they_were_and_the_next_run_finishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, write: str
) -> None:
    def failing(d: Path) -> None:
        """Runs the second step with the atomic writer's failure hook set."""
        with monkeypatch.context() as m:
            m.setenv("LEJI_TEST_FAIL_RENAME", "1")
            with pytest.raises(OSError, match="injected write failure"):
                adopt_layer(str(d), yes=True, wire_adapters=True)

    if write == "manifest":
        d = _adopted_with_archive(tmp_path / "repo")
        first = _read_rel(d, "leji.json")
        listing = sorted(os.listdir(d))
        failing(d)
        assert _read_rel(d, "leji.json") == first
        assert _read_rel(d, "CLAUDE.md") == "Always run tests.\n"
        assert sorted(os.listdir(d)) == listing, "no entry is left beside the manifest"

        adopt_layer(str(d), yes=True, wire_adapters=True)
        assert _read_rel(d, "leji.json") == _with_list(first, ["CLAUDE.md"])
    else:
        d = _adopted_before_entrypoint(tmp_path / "repo")
        first = _read_rel(d, "leji.json")
        failing(d)
        assert (d / _ARCHIVE_REL).exists(), "the archive stands"
        assert sorted(os.listdir(d / "docs" / "context")) == [
            "decisions.md",
            "domain.md",
            "system.md",
        ]
        assert _read_rel(d, "leji.json") == first
        assert _read_rel(d, "CLAUDE.md") == "Always run tests.\n"

        adopt_layer(str(d), yes=True, wire_adapters=True)
        assert _read_rel(d, "leji.json") == _with_list(_with_governance(first), ["CLAUDE.md"])
    assert _read_rel(d, "CLAUDE.md") == _WIRED_REDIRECT
    assert not (d / "docs" / "governance" / "imported-claude-2.md").exists()


@pytest.mark.parametrize(
    "beside",
    [
        pytest.param("manifest", id="beside the manifest"),
        pytest.param("index file", id="beside the index file"),
    ],
)
def test_wire_layer_a_link_standing_at_a_temp_sibling_moves_nothing_else(
    tmp_path: Path, beside: str
) -> None:
    if beside == "manifest":
        d = _adopted_with_archive(tmp_path / "repo")
        link_rel, target = "leji.json.leji-tmp", "KEEP.md"
    else:
        d = _adopted_before_entrypoint(tmp_path / "repo")
        link_rel, target = f"{_GOVERNANCE_INDEX_REL}.leji-tmp", "../../KEEP.md"
    (d / "KEEP.md").write_bytes(b"keep these bytes\n")
    _git_commit_all(d)
    first = _read_rel(d, "leji.json")
    os.symlink(target, d / link_rel)

    adopt_layer(str(d), yes=True, wire_adapters=True)
    assert (d / "KEEP.md").read_bytes() == b"keep these bytes\n"
    assert os.readlink(d / link_rel) == target, "the link stands as it was"
    end = first if beside == "manifest" else _with_governance(first)
    assert _read_rel(d, "leji.json") == _with_list(end, ["CLAUDE.md"])
    assert _read_rel(d, "CLAUDE.md") == _WIRED_REDIRECT


def _outside(archive: str, governance: str) -> str:
    return (
        f"{archive} outside the context layer: no category in leji.json selects them. To "
        f"include them, add them, or {governance}, to an index file of a category, then run "
        "leji index."
    )


def _curated(directory: Path, index_text: str) -> tuple[Path, str]:
    """A first step that archived nothing, its `governance` then mapped by the team to an
    index file of its own."""
    d = _adopted_before_entrypoint(directory)
    before = _read_rel(d, "leji.json").replace(
        '"decisions": {',
        '"governance": {\n      "indexes": [\n        "docs/context/policies.md"\n      ]\n'
        '    },\n    "decisions": {',
        1,
    )
    _write_rel(d, "leji.json", before)
    _write_rel(d, "docs/context/policies.md", f"# Policies\n\n```leji-index\n{index_text}```\n")
    _write_rel(
        d,
        "docs/policies/review.md",
        "---\nsummary: Review rules.\n---\n\n# Review\n\nTwo approvals.\n",
    )
    return d, before


@pytest.mark.parametrize(
    "case",
    [
        pytest.param("another directory", id="a governance index selecting another directory"),
        pytest.param(
            "trailing slash", id="pin: an index entry naming the archive with a trailing slash"
        ),
        pytest.param(
            "dot directory",
            id="pin: a dot-directory root whose governance index selects the repository root",
        ),
        pytest.param("domain", id="pin: a domain index selecting the archive directory"),
    ],
)
def test_wire_layer_a_governance_the_layer_already_maps_is_left_as_curated_and_the_message_names_the_archive_outside_the_layer(
    tmp_path: Path, case: str
) -> None:
    if case == "another directory":
        d, before = _curated(tmp_path / "repo", "- path: docs/policies/\n")
        manifest = load_manifest(str(d)).manifest
        assert manifest is not None
        assert _errors_of(write_index(str(d), manifest).findings) == []
        policies = _read_rel(d, "docs/context/policies.md")
        wired = adopt_layer(str(d), yes=True, wire_adapters=True)
        assert _read_rel(d, "leji.json") == _with_list(before, ["CLAUDE.md"]), (
            "categories are left as they were"
        )
        assert _read_rel(d, "docs/context/policies.md") == policies
        assert not (d / _GOVERNANCE_INDEX_REL).exists()
        assert (d / _ARCHIVE_REL).exists()
        assert _stored_category(d, _ARCHIVE_REL) is None
        assert entering_adopted(wired) == "\n".join(
            [
                "Wired CLAUDE.md to redirect to docs/boot-profile.md.",
                "Listed CLAUDE.md in vendorAdapters in leji.json.",
                "",
                (
                    "Archived their previous content in docs/governance/; refine into the "
                    "right categories."
                ),
                "",
                _outside(_ARCHIVE_REL, "docs/governance/"),
                *_WIRED_CLOSING,
            ]
        )
    elif case == "trailing slash":
        d, before = _curated(tmp_path / "repo", f"- path: {_ARCHIVE_REL}/\n")
        wired = adopt_layer(str(d), yes=True, wire_adapters=True)
        assert _read_rel(d, "leji.json") == _with_list(before, ["CLAUDE.md"])
        assert _outside(_ARCHIVE_REL, "docs/governance/") in entering_adopted(wired)
        assert any(
            f.rule == "index-entry-not-markdown" and f.severity == "error" for f in wired.findings
        )
    elif case == "dot directory":
        d = _adopted_before_entrypoint(tmp_path / "repo")
        os.rename(d / "docs", d / ".context")
        for name in ("leji.json", "AGENTS.md", "domain.md", "system.md", "decisions.md"):
            at = name if name in ("leji.json", "AGENTS.md") else f".context/context/{name}"
            _write_rel(d, at, _read_rel(d, at).replace("docs/", ".context/"))
        before = _read_rel(d, "leji.json").replace(
            '"decisions": {',
            '"governance": {\n      "indexes": [\n        ".context/context/governance.md"\n      ]\n'
            '    },\n    "decisions": {',
            1,
        )
        _write_rel(d, "leji.json", before)
        _write_rel(
            d, ".context/context/governance.md", "# Governance\n\n```leji-index\n- path: .\n```\n"
        )
        wired = adopt_layer(str(d), yes=True, wire_adapters=True)
        assert _read_rel(d, "leji.json") == _with_list(before, ["CLAUDE.md"])
        assert _outside(".context/governance/imported-claude.md", ".context/governance/") in (
            entering_adopted(wired)
        ), entering_adopted(wired)
    else:
        d, before = _curated(tmp_path / "repo", "- path: docs/policies/\n")
        domain = "docs/context/domain.md"
        _write_rel(
            d, domain, _read_rel(d, domain).replace("- path: docs/domain/", "- path: docs/", 1)
        )
        wired = adopt_layer(str(d), yes=True, wire_adapters=True)
        assert _read_rel(d, "leji.json") == _with_list(before, ["CLAUDE.md"])
        assert _stored_category(d, _ARCHIVE_REL) == "domain"
        assert "outside the context layer" not in entering_adopted(wired), entering_adopted(wired)


def test_wire_layer_pin_adopt_yes_wire_adapters_in_one_step_writes_vendoradapters_last_in_the_pinned_bytes(
    tmp_path: Path,
) -> None:
    d = _adopted_in_one_step(tmp_path / "repo")
    text = _read_rel(d, "leji.json")
    claimed_at = json.loads(text)["conformance"]["claimedAt"]
    assert text.endswith(
        '  "conformance": {\n    "claimedLevel": "core",\n    "claimedAt": "'
        + claimed_at
        + '"\n  },\n  "vendorAdapters": [\n    "CLAUDE.md"\n  ]\n}\n'
    ), text
    members = ",\n".join(
        f'    "{category}": {{\n      "indexes": [\n        "docs/context/{page}.md"\n      ]\n    }}'
        for category, page in (
            ("domain", "product"),
            ("system", "engineering"),
            ("practice", "work"),
            ("governance", "guardrails"),
            ("decisions", "decisions"),
        )
    )
    assert f'  "categories": {{\n{members}\n  }},\n' in text, text


def test_wire_layer_pin_adopt_wire_adapters_with_nothing_to_wire_writes_nothing_on_a_layer_finished_in_two_steps_by_an_earlier_release(
    tmp_path: Path,
) -> None:
    d = _adopted_in_one_step(tmp_path / "repo")
    # A manifest with no list and `owners` repeated, as earlier releases' second step wrote it.
    text = (
        _read_rel(d, "leji.json")
        .replace(',\n  "vendorAdapters": [\n    "CLAUDE.md"\n  ]', "", 1)
        .replace(
            '  "owners": {',
            '  "owners": {\n    "primary": {\n      "name": "Ada"\n    }\n  },\n  "owners": {',
            1,
        )
    )
    _write_rel(d, "leji.json", text)
    wired = adopt_layer(str(d), yes=True, wire_adapters=True)
    assert wired.written == []
    assert _read_rel(d, "leji.json") == text
    assert (
        entering_adopted(wired)
        == "Every vendor entrypoint already redirects to the boot profile; nothing to wire."
    )


def test_wire_layer_pin_a_member_repeated_below_the_root_and_categories_the_one_dropped_holding_an_unpaired_surrogate_escape_is_edited_as_the_manifest_loads(
    tmp_path: Path,
) -> None:
    d = _adopted_before_entrypoint(tmp_path / "repo")
    text = _read_rel(d, "leji.json").replace(
        '    "primary": {\n', '    "primary": {\n      "name": "\\udc00",\n', 1
    )
    _write_rel(d, "leji.json", text)
    assert load_manifest(str(d)).manifest is not None, "the manifest loads"
    adopt_layer(str(d), yes=True, wire_adapters=True)
    assert _read_rel(d, "CLAUDE.md") == _WIRED_REDIRECT


# --- The redirect names the resuming section wherever its boot profile carries it ---
# Mirrors the block of the same name in packages/sdk/test/onboarding.test.ts, row for row.

# The redirect to a boot profile that carries the resuming section, byte for byte.
_FULL_POINTER = (
    "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this "
    "repository. If this conversation begins with a summary of earlier work, "
    "read that file's 'Resuming from a summary' section before any other step.\n"
)
# The redirect to a boot profile that does not: its first sentence alone.
_SHORT_POINTER = (
    "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this "
    "repository.\n"
)
_REWRITE_NOTE = "update Leji's boot-profile redirect (nothing to migrate)"
_CONVERT_NOTE = "convert to a boot-profile redirect (content migrated first)"
_RESUME_HEADING = "## Resuming from a summary"
_BOM = chr(0xFEFF)
_NO_BREAK_SPACE = chr(0xA0)


def _boot_profile_with(middle: str) -> str:
    """A boot profile of an existing layer, with ``middle`` between Loading and Posture."""
    return (
        "# Boot Profile\n\n## Identity\n\nA fixture layer.\n\n## Loading\n\n"
        f"- `docs/system/invariants.md`\n\n{middle}## Posture\n\n- Never: guess.\n\n"
        "## Maintenance\n\nRecord decisions in `docs/decisions/`.\n"
    )


_BOOT_WITH_SECTION = _boot_profile_with(f"{_RESUME_HEADING}\n\nRead Posture again.\n\n")
_BOOT_WITHOUT_SECTION = _boot_profile_with("")


def _imported_in(d: Path) -> list[str]:
    """The archives under ``docs/governance/``."""
    gov = d / "docs" / "governance"
    if not gov.exists():
        return []
    return sorted(p.name for p in gov.iterdir() if p.name.startswith("imported-"))


def _existing_layer(directory: Path, boot: bytes, claude: str) -> Path:
    """An existing layer whose boot profile holds ``boot`` and whose one vendor
    entrypoint is ``CLAUDE.md``."""
    d = _adopted_before_entrypoint(directory, claude.encode("utf-8"))
    (d / "AGENTS.md").unlink()
    _put_rel(d, "docs/boot-profile.md", boot)
    return d


def _committed_bytes(directory: Path, files: dict[str, bytes]) -> Path:
    """A git repository holding ``files`` as given, committed."""
    directory.mkdir(parents=True)
    _git_init(directory)
    for rel, data in files.items():
        _put_rel(directory, rel, data)
    _git_commit_all(directory)
    return directory


def _plan_entry(plan: list[PlanEntry], rel: str) -> PlanEntry | None:
    return next((e for e in plan if e.rel == rel), None)


def _finding_keys(d: Path) -> list[list[str]]:
    return [
        sorted(
            f"{f.severity} {f.rule} {f.path or ''}"
            for f in validate_layer(str(d), content=content).findings
        )
        for content in (False, True)
    ]


def test_the_redirect_is_one_line_naming_the_resuming_section_byte_for_byte_from_init_adopt_and_adopt_wire_adapters(
    tmp_path: Path,
) -> None:
    assert _FULL_POINTER.index("\n") == len(_FULL_POINTER) - 1, "one line, ending in one LF"
    init = tmp_path / "init"
    init.mkdir()
    init_layer(str(init), yes=True)
    assert _read_rel(init, "AGENTS.md") == _FULL_POINTER

    adopted = _committed_tree(tmp_path / "adopt", {"docs/README.md": "# Docs\n"})
    adopt_layer(str(adopted), yes=True)
    assert _read_rel(adopted, "AGENTS.md") == _FULL_POINTER

    wired = _committed_tree(tmp_path / "wired", {"CLAUDE.md": "Team rules.\n"})
    adopt_layer(str(wired), yes=True, wire_adapters=True)
    assert _read_rel(wired, "CLAUDE.md") == _FULL_POINTER
    assert _read_rel(wired, "AGENTS.md") == _FULL_POINTER


def test_the_scaffolded_boot_profile_carries_the_resuming_section_directly_after_loading_and_the_section_adds_no_validate_finding(
    tmp_path: Path,
) -> None:
    init = tmp_path / "init"
    init.mkdir()
    init_layer(str(init), yes=True)
    adopted = _committed_tree(tmp_path / "adopt", {"docs/README.md": "# Docs\n"})
    adopt_layer(str(adopted), yes=True)
    for shape, d in (("init", init), ("adopt", adopted)):
        boot = _read_rel(d, "docs/boot-profile.md")
        headings = [line for line in boot.split("\n") if line.startswith("## ")]
        assert _RESUME_HEADING in headings, f"{shape}: the section is there:\n{boot}"
        at = headings.index(_RESUME_HEADING)
        assert headings[at - 1 : at + 2] == ["## Loading", _RESUME_HEADING, "## Posture"], shape
        section = boot[boot.index(_RESUME_HEADING) : boot.index("\n## Posture")]
        assert "narrower than a first start" in section, shape
        assert "Posture section" in section, shape
        assert "under Loading" in section, shape
        assert not re.search(r"<[A-Za-z]", section), f"{shape}: no angle-bracket placeholder"
        assert "docs/" not in section, f"{shape}: no path"

        with_section = _finding_keys(d)
        _write_rel(d, "docs/boot-profile.md", boot.replace(section, ""))
        assert _finding_keys(d) == with_section, f"{shape}: the section adds no finding"


@pytest.mark.parametrize(
    "pointer",
    [_SHORT_POINTER, _FULL_POINTER],
    ids=["one-sentence pointer", "full pointer"],
)
def test_adopt_a_claude_md_that_is_the_pointer_to_the_chosen_boot_profile_is_left_alone_with_no_archive_and_no_draft(
    tmp_path: Path, pointer: str
) -> None:
    for i, claude in enumerate((pointer, pointer.replace("\n", "\r\n"))):
        d = _committed_bytes(tmp_path / str(i), {"CLAUDE.md": claude.encode("utf-8")})
        res = adopt_layer(str(d), yes=True)
        assert res.manifest["bootProfilePath"] == "docs/boot-profile.md"
        assert res.migrated == []
        assert res.draft is False
        assert _imported_in(d) == []
        assert _read_rel(d, "CLAUDE.md") == claude


def test_adopt_wire_adapters_over_the_one_sentence_pointer_to_the_chosen_boot_profile_rewrites_it_to_the_full_one_with_no_archive(
    tmp_path: Path,
) -> None:
    d = _committed_tree(tmp_path / "repo", {"CLAUDE.md": _SHORT_POINTER})
    res = adopt_layer(str(d), yes=True, wire_adapters=True)
    assert res.wired == ["CLAUDE.md"]
    assert res.migrated == []
    assert res.draft is False
    assert _imported_in(d) == []
    assert _read_rel(d, "CLAUDE.md") == _FULL_POINTER
    assert _plan_entry(res.plan, "CLAUDE.md") == PlanEntry("CLAUDE.md", "overwrite", _REWRITE_NOTE)


def test_adopt_wire_adapters_on_an_existing_layer_whose_boot_profile_has_the_resuming_section_rewrites_the_one_sentence_pointer_to_the_full_one_with_no_archive(
    tmp_path: Path,
) -> None:
    d = _existing_layer(tmp_path / "repo", _BOOT_WITH_SECTION.encode("utf-8"), _SHORT_POINTER)
    planned = adopt_layer(str(d), yes=True, wire_adapters=True, dry_run=True)
    assert _plan_entry(planned.plan, "CLAUDE.md") == PlanEntry(
        "CLAUDE.md", "overwrite", _REWRITE_NOTE
    )

    res = adopt_layer(str(d), yes=True, wire_adapters=True)
    assert res.wired == ["CLAUDE.md"]
    assert res.migrated == []
    assert _imported_in(d) == []
    assert _read_rel(d, "CLAUDE.md") == _FULL_POINTER
    assert _errors_of(validate_layer(str(d)).findings) == []


def test_adopt_wire_adapters_on_an_existing_layer_whose_boot_profile_lacks_the_resuming_section_keeps_the_one_sentence_pointer_and_rewrites_the_full_one_to_it_with_no_archive(
    tmp_path: Path,
) -> None:
    kept = _existing_layer(tmp_path / "kept", _BOOT_WITHOUT_SECTION.encode("utf-8"), _SHORT_POINTER)
    left = adopt_layer(str(kept), yes=True, wire_adapters=True)
    assert left.wired == []
    assert left.written == []
    assert _read_rel(kept, "CLAUDE.md") == _SHORT_POINTER

    d = _existing_layer(tmp_path / "repo", _BOOT_WITHOUT_SECTION.encode("utf-8"), _FULL_POINTER)
    res = adopt_layer(str(d), yes=True, wire_adapters=True)
    assert res.wired == ["CLAUDE.md"]
    assert res.migrated == []
    assert _imported_in(d) == []
    assert _read_rel(d, "CLAUDE.md") == _SHORT_POINTER
    assert _plan_entry(res.plan, "CLAUDE.md") == PlanEntry("CLAUDE.md", "overwrite", _REWRITE_NOTE)


_HEADING_ROWS = [
    ("the heading line", _BOOT_WITH_SECTION, _FULL_POINTER),
    (
        "a byte order mark, then the heading as the first line",
        f"{_BOM}{_RESUME_HEADING}\n\nRead Posture again.\n",
        _FULL_POINTER,
    ),
    ("CRLF on every line", _BOOT_WITH_SECTION.replace("\n", "\r\n"), _FULL_POINTER),
    ("a trailing space", _boot_profile_with(f"{_RESUME_HEADING} \n\n"), _FULL_POINTER),
    ("a trailing tab", _boot_profile_with(f"{_RESUME_HEADING}\t\n\n"), _FULL_POINTER),
    (
        "trailing spaces and tabs, then CRLF",
        _boot_profile_with(f"{_RESUME_HEADING} \t \r\n\n"),
        _FULL_POINTER,
    ),
    (
        "the heading line inside a fenced block",
        _boot_profile_with(f"```text\n{_RESUME_HEADING}\n```\n\n"),
        _FULL_POINTER,
    ),
    ("a byte that is not UTF-8 elsewhere in the file", None, _FULL_POINTER),
    ("no such heading", _BOOT_WITHOUT_SECTION, _SHORT_POINTER),
    (
        "a byte order mark before the heading on a later line",
        _boot_profile_with(f"{_BOM}{_RESUME_HEADING}\n\n"),
        _SHORT_POINTER,
    ),
    (
        "two byte order marks before the heading as the first line",
        f"{_BOM}{_BOM}{_RESUME_HEADING}\n",
        _SHORT_POINTER,
    ),
    ("an indent before the heading", _boot_profile_with(f" {_RESUME_HEADING}\n\n"), _SHORT_POINTER),
    ("a third-level heading", _boot_profile_with(f"#{_RESUME_HEADING}\n\n"), _SHORT_POINTER),
    ("another case", _boot_profile_with("## Resuming From A Summary\n\n"), _SHORT_POINTER),
    (
        "more words after the title",
        _boot_profile_with(f"{_RESUME_HEADING} again\n\n"),
        _SHORT_POINTER,
    ),
    (
        "a no-break space after the title",
        _boot_profile_with(f"{_RESUME_HEADING}{_NO_BREAK_SPACE}\n\n"),
        _SHORT_POINTER,
    ),
    (
        "a CR alone after the title, which ends no line",
        _boot_profile_with(f"{_RESUME_HEADING}\rmore\n\n"),
        _SHORT_POINTER,
    ),
    ("a space after the CR", _boot_profile_with(f"{_RESUME_HEADING}\r \n\n"), _SHORT_POINTER),
]


@pytest.mark.parametrize(
    ("boot", "expected"),
    [(boot, expected) for _, boot, expected in _HEADING_ROWS],
    ids=[label for label, _, _ in _HEADING_ROWS],
)
def test_adopt_wire_adapters_reads_the_resuming_heading_line_as_the_line_grammars_read_a_line(
    tmp_path: Path, boot: str | None, expected: str
) -> None:
    # The one row whose bytes are not UTF-8 is built here: the section, then 0xFF and LF.
    data = _BOOT_WITH_SECTION.encode("utf-8") + b"\xff\n" if boot is None else boot.encode("utf-8")
    d = _existing_layer(tmp_path / "repo", data, _SHORT_POINTER)
    adopt_layer(str(d), yes=True, wire_adapters=True)
    assert _read_rel(d, "CLAUDE.md") == expected
    assert _imported_in(d) == []


def _no_file(p: Path, outside: Path) -> None:
    p.unlink()


def _a_directory(p: Path, outside: Path) -> None:
    p.unlink()
    p.mkdir()


def _a_link_outside(p: Path, outside: Path) -> None:
    p.unlink()
    p.symlink_to(outside)


@pytest.mark.parametrize(
    "make",
    [_no_file, _a_directory, _a_link_outside],
    ids=[
        "nothing at the path",
        "a directory at the path",
        "a link to a boot profile outside the repository",
    ],
)
def test_adopt_wire_adapters_a_boot_profile_that_cannot_be_read_calls_for_the_one_sentence_pointer_and_the_full_one_is_rewritten_to_it_with_no_archive(
    tmp_path: Path, make
) -> None:
    outside = tmp_path / "outside" / "boot-profile.md"
    _write_rel(tmp_path / "outside", "boot-profile.md", _BOOT_WITH_SECTION)
    d = _existing_layer(tmp_path / "repo", _BOOT_WITH_SECTION.encode("utf-8"), _FULL_POINTER)
    make(d / "docs" / "boot-profile.md", outside)
    res = adopt_layer(str(d), yes=True, wire_adapters=True)
    assert res.migrated == []
    assert _imported_in(d) == []
    assert _read_rel(d, "CLAUDE.md") == _SHORT_POINTER


def test_init_keeping_an_existing_boot_profile_writes_the_pointer_that_boot_profile_calls_for(
    tmp_path: Path,
) -> None:
    for i, (boot, expected) in enumerate(
        ((_BOOT_WITH_SECTION, _FULL_POINTER), (_BOOT_WITHOUT_SECTION, _SHORT_POINTER))
    ):
        d = tmp_path / str(i)
        _write_rel(d, "docs/boot-profile.md", boot)
        res = init_layer(str(d), yes=True)
        entry = _plan_entry(res.plan, "docs/boot-profile.md")
        assert entry is not None and entry.status == "skip-exists"
        assert _read_rel(d, "docs/boot-profile.md") == boot
        assert _read_rel(d, "AGENTS.md") == expected


def test_adopt_wire_adapters_a_redirect_to_another_boot_file_in_either_form_and_a_teams_own_file_are_archived_and_converted_with_the_conversion_note(
    tmp_path: Path,
) -> None:
    for i, claude in enumerate((_SHORT_POINTER, _FULL_POINTER, "Team rules.\n")):
        d = _committed_tree(
            tmp_path / str(i), {"docs/boot-profile.md": _OLDER_BOOT, "CLAUDE.md": claude}
        )
        res = adopt_layer(str(d), yes=True, wire_adapters=True)
        assert res.manifest["bootProfilePath"] == "docs/leji-boot-profile.md"
        assert res.migrated == ["CLAUDE.md"], claude
        assert _imported_in(d) == ["imported-claude.md"], claude
        assert claude.strip() in _read_rel(d, "docs/governance/imported-claude.md"), claude
        assert _plan_entry(res.plan, "CLAUDE.md") == PlanEntry(
            "CLAUDE.md", "overwrite", _CONVERT_NOTE
        ), claude
        assert _read_rel(d, "CLAUDE.md").startswith("Read ./docs/leji-boot-profile.md first. ")
        assert _read_rel(d, "CLAUDE.md") == _read_rel(d, "AGENTS.md"), "the run's own redirect"


def test_a_layer_whose_entrypoints_hold_the_one_sentence_pointer_validates_with_the_findings_the_full_one_gives(
    tmp_path: Path,
) -> None:
    init_layer(str(tmp_path), yes=True)
    _git_init(tmp_path)

    def seen(pointer: str) -> list[list]:
        for rel in ("AGENTS.md", "CLAUDE.md"):
            _write_rel(tmp_path, rel, pointer)
        return [validate_layer(str(tmp_path), content=c).findings for c in (False, True)]

    full = seen(_FULL_POINTER)
    assert seen(_SHORT_POINTER) == full
    assert _errors_of(full[0]) == []
