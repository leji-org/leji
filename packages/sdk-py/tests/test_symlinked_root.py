"""Every command that writes or reads a layer file pairs the root it resolved with a
candidate it built. Spelled under the root as the command was given it, the candidate
would be a spelling of the root the containment walk does not hold, and a legitimate
write would be refused as an escape. This runs the commands on a root reached through a
symlinked ancestor and on a twin at its resolved spelling, and requires the same exits,
no refusal, the same trees, and the same output once each run's own root spelling is
replaced by one placeholder.

The raw spelling is one component shallower than its resolution, as macOS reaches
``/private/var`` through ``/var``: a candidate rebased twice then lands one level
deeper, where the walk refuses it, instead of coming back right by accident.

Mirrors packages/sdk/test/symlinked-root.test.ts.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji.cli import main
from leji.init_cmd import ensure_approval_guard, ensure_local_hook, hook_status

pytestmark = pytest.mark.skipif(
    sys.platform == "win32", reason="POSIX only: the Windows job covers an 8.3 temporary root"
)

#: Fixed identity and dates, and no configuration from the machine, so the two trees are
#: made by the same git.
GIT_ENV = {
    "GIT_AUTHOR_NAME": "Leji Fixtures",
    "GIT_AUTHOR_EMAIL": "fixtures@leji.org",
    "GIT_COMMITTER_NAME": "Leji Fixtures",
    "GIT_COMMITTER_EMAIL": "fixtures@leji.org",
    "GIT_AUTHOR_DATE": "2026-01-01T00:00:00 +0000",
    "GIT_COMMITTER_DATE": "2026-01-01T00:00:00 +0000",
    "GIT_CONFIG_NOSYSTEM": "1",
}

MOUNT_SOURCE = "https://github.com/acme/product-context"
FIXTURES = Path(__file__).resolve().parents[3] / "fixtures"


def git(cwd: Path, *args: str) -> str:
    env = {k: v for k, v in os.environ.items() if k != "GIT_DIR"}
    return subprocess.run(
        ["git", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", *args],
        cwd=cwd,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


@dataclass
class Step:
    name: str
    code: int
    out: str
    err: str


def cli(capsys: pytest.CaptureFixture[str], name: str, argv: list[str]) -> Step:
    """One in-process run of the CLI, its standard output and error captured."""
    capsys.readouterr()
    code = main(argv)
    captured = capsys.readouterr()
    return Step(name, code, captured.out, captured.err)


def commit(repo: Path, file: str) -> str:
    """One recipe commit in the mount's source repository."""
    (repo / file).write_text(f"# {file.removesuffix('.md')}\n", encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", file.removesuffix(".md"))
    return git(repo, "rev-parse", "HEAD")


def sequence(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    root: Path,
    adopted: Path,
    wired: Path,
    sibling: Path,
    pin: str,
) -> list[Step]:
    """The command sequence on one root, and on two more roots for ``adopt``, each spelled
    as the caller gives it. ``sibling`` is the mount's source repository, reached through
    git's own URL rewriting so no network is involved."""
    steps: list[Step] = []
    r = str(root)

    def step(name: str, argv: list[str]) -> None:
        steps.append(cli(capsys, name, argv))

    git(root, "init", "-q", "-b", "main", ".")
    step("init", ["init", "--yes", "--level", "indexed", "--name", "demo", "--dir", r])
    step("ci --hooks", ["ci", "--hooks", "--root", r])
    for provider in ("github", "gitlab"):
        step(f"ci {provider}, create", ["ci", "--provider", provider, "--root", r])
        step(f"ci {provider}, re-run", ["ci", "--provider", provider, "--root", r])
    try:
        steps.append(Step("the approval guard", 0, ensure_approval_guard(r, "docs/"), ""))
    except Exception as e:  # noqa: BLE001 - a refusal is a failed step, compared like any
        steps.append(Step("the approval guard", 1, "", str(e)))
    step("agent", ["agent", "--name", "reviewer", "--root", r])
    # The seed runs only where no changelog stands, so the one init wrote goes first.
    manifest_path = root / "leji.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    changelog_rel = (manifest.get("machine") or {}).get(
        "changelogPath", "docs/context-changelog.json"
    )
    changelog = root.joinpath(*changelog_rel.split("/"))
    changelog.unlink()
    step("index, seeding the changelog", ["index", "--root", r])
    log = json.loads(changelog.read_text(encoding="utf-8"))
    log["entries"].append(
        {
            **log["entries"][0],
            "id": "second-entry",
            "summary": "A second entry, for the compaction.",
        }
    )
    changelog.write_text(json.dumps(log, indent=2) + "\n", encoding="utf-8")
    step("changelog compact", ["changelog", "compact", "--keep", "1", "--root", r])
    step("viewer", ["viewer", "--root", r])
    current = json.loads(manifest_path.read_text(encoding="utf-8"))
    current["federation"] = {
        "mounts": [
            {
                "name": "product-context",
                "source": MOUNT_SOURCE,
                "pin": pin,
                "trackingRef": "refs/heads/main",
                "owner": {"name": "Product Owner"},
            }
        ]
    }
    manifest_path.write_text(json.dumps(current, indent=2) + "\n", encoding="utf-8")
    with monkeypatch.context() as m:
        m.setenv("GIT_CONFIG_COUNT", "1")
        m.setenv("GIT_CONFIG_KEY_0", f"url.{sibling}.insteadOf")
        m.setenv("GIT_CONFIG_VALUE_0", MOUNT_SOURCE)
        step("mounts hydrate", ["mounts", "hydrate", "--fetch", "--root", r])
        step(
            "mounts update-pin",
            ["mounts", "update-pin", "product-context", "--fetch", "--root", r],
        )
    step("validate", ["validate", "--root", r])
    # A direct husky hooks directory holding a hook of its own without its execute bit:
    # the managed block is merged into it and the bit is given.
    git(root, "config", "core.hooksPath", ".husky")
    (root / ".husky").mkdir()
    (root / ".husky" / "pre-commit").write_text("#!/bin/sh\necho mine\n", encoding="utf-8")
    (root / ".husky" / "pre-commit").chmod(0o644)
    step("ci --hooks, husky", ["ci", "--hooks", "--root", r])
    # An existing repository with a vendor entrypoint, adopted and then wired, and
    # another adopted and wired in one run. Adoption refuses a dirty tree, so each is
    # committed first.
    for directory in (adopted, wired):
        git(directory, "init", "-q", "-b", "main", ".")
        (directory / "docs").mkdir()
        (directory / "docs" / "notes.md").write_text("# Notes\n", encoding="utf-8")
        (directory / "CLAUDE.md").write_text("Always run tests.\n", encoding="utf-8")
        git(directory, "add", "-A")
        git(directory, "commit", "-q", "-m", "existing")
    step("adopt", ["adopt", "--yes", "--dir", str(adopted)])
    step(
        "adopt --wire-adapters, after adopt",
        ["adopt", "--wire-adapters", "--yes", "--dir", str(adopted)],
    )
    step(
        "adopt --wire-adapters, in one run",
        ["adopt", "--wire-adapters", "--yes", "--dir", str(wired)],
    )
    return steps


_VOLATILE = re.compile(r'("(?:generatedAt|hydratedAt|observedAt)": ")[^"]*"')
_TIME = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z")


def tree(directory: Path) -> list[str]:
    """Every file, link and empty directory under ``directory``, with the volatile fields
    normalized and git's own directories left out: what "byte-identical" compares."""
    entries: list[str] = []

    def walk(d: Path) -> None:
        items = sorted(d.iterdir(), key=lambda p: p.name)
        if not items and d != directory:
            entries.append(f"{d.relative_to(directory)}/ (empty)")
        for item in items:
            rel = item.relative_to(directory)
            if item.name == ".git" or rel == Path(".leji", "mounts", "store"):
                continue
            if item.is_symlink():
                entries.append(f"{rel} -> {os.readlink(item)}")
            elif item.is_dir():
                walk(item)
            else:
                mode = "x" if item.stat().st_mode & 0o111 else "-"
                # Decoded as the reference decodes it, so a binary asset compares too.
                text = item.read_bytes().decode("utf-8", errors="replace")
                text = _VOLATILE.sub(r'\1<TIME>"', text)
                entries.append(f"{rel} [{mode}]\n{text}")

    walk(directory)
    return entries


def normalized(s: Step, spellings: list[tuple[str, str]]) -> Step:
    """A step's output with its own run's root spellings replaced by placeholders."""

    def swap(text: str) -> str:
        for spelled, placeholder in spellings:
            text = text.replace(spelled, placeholder)
        return _TIME.sub("<TIME>", text)

    return Step(s.name, s.code, swap(s.out), swap(s.err))


def test_census_root_through_symlinked_ancestor(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    T = Path(os.path.realpath(tmp_path))
    dirs = ["repo", "adopted", "wired"]
    for d in dirs:
        (T / "nested" / "real" / d).mkdir(parents=True)
        (T / "twin" / d).mkdir(parents=True)
    os.symlink(os.path.join("nested", "real"), T / "alias")
    empty_config = T / "gitconfig"
    empty_config.write_text("", encoding="utf-8")
    for k, v in {**GIT_ENV, "GIT_CONFIG_GLOBAL": str(empty_config)}.items():
        monkeypatch.setenv(k, v)

    sibling = T / "sibling"
    sibling.mkdir()
    git(sibling, "init", "-q", "-b", "main", ".")
    pin = commit(sibling, "a.md")
    commit(sibling, "b.md")
    git(sibling, "config", "uploadpack.allowAnySHA1InWant", "true")

    raw = [T / "alias" / d for d in dirs]
    twin = [T / "twin" / d for d in dirs]
    raw_steps = sequence(capsys, monkeypatch, *raw, sibling, pin)
    twin_steps = sequence(capsys, monkeypatch, *twin, sibling, pin)

    def placeholders(spelled: list[Path]) -> list[tuple[str, str]]:
        return [(str(s), f"<{d}>") for s, d in zip(spelled, dirs)]

    # Every step does its work: a sequence that failed early on both trees alike would
    # compare equal and prove nothing. `validate` reports the template's own findings,
    # so its exit is only compared with the twin's.
    for s in raw_steps:
        if s.name != "validate":
            assert s.code == 0, f"{s.name}: exit 0 ({s.err}{s.out})"
    update = next(s for s in raw_steps if s.name == "mounts update-pin")
    assert re.search(r"updated|moved|->", update.out, re.IGNORECASE), update.out
    refusal = re.compile(r"refus|escapes|outside the|resolves outside", re.IGNORECASE)
    for s, t in zip(raw_steps, twin_steps):
        assert s.code == t.code, f"{s.name}: the exit status the twin gets ({s.err}{s.out})"
        assert not refusal.search(s.out + s.err), f"{s.name}: no refusal ({s.err}{s.out})"
        assert normalized(s, placeholders(raw)) == normalized(t, placeholders(twin)), (
            f"{s.name}: the same output once each run's own root spelling is replaced"
        )
    for d, twin_dir in zip(dirs, twin):
        assert tree(T / "nested" / "real" / d) == tree(twin_dir), f"{d}: byte-identical to its twin"
    assert not (T / "nested" / "nested").exists(), "nothing was rebased twice"

    # A layer whose agents are backed by actors, so validation reads each bound profile
    # through the actors check, which the template layer above never reaches.
    for base in (T / "nested" / "real", T / "twin"):
        copy_tree(FIXTURES / "valid-actors", base / "actors")
    raw_actors = cli(capsys, "validate actors", ["validate", "--root", str(T / "alias" / "actors")])
    twin_actors = cli(capsys, "validate actors", ["validate", "--root", str(T / "twin" / "actors")])
    assert raw_actors.code == 0, f"the actors layer validates ({raw_actors.err}{raw_actors.out})"
    assert normalized(raw_actors, [(str(T / "alias" / "actors"), "<actors>")]) == normalized(
        twin_actors, [(str(T / "twin" / "actors"), "<actors>")]
    ), "the actors check reads the same profiles through the link"

    # The hook step with an absolute core.hooksPath git reports under the resolved root:
    # handed on unchanged, never rebased a second time.
    hooked = T / "nested" / "real" / "hooked"
    hooked.mkdir()
    git(hooked, "init", "-q", "-b", "main", ".")
    git(hooked, "config", "core.hooksPath", str(hooked / "githooks"))
    spelled_raw = str(T / "alias" / "hooked")
    first = ensure_local_hook(spelled_raw, ["leji"])
    assert first.action == "created", f"the hook is written, not handed back ({first})"
    assert ensure_local_hook(spelled_raw, ["leji"]).action == "unchanged", "current on re-run"
    hook = hooked / "githooks" / "pre-commit"
    assert hook.stat().st_mode & 0o100, "the managed hook is executable"
    assert "leji" in hook.read_text(encoding="utf-8")
    assert not (T / "nested" / "nested").exists(), "nothing under a double rebase"

    # The hook step with an absolute core.hooksPath spelled through the unresolved root,
    # on both callers: the report says the location is the repository's own, and the
    # hook is written there.
    through = T / "nested" / "real" / "through"
    through.mkdir()
    git(through, "init", "-q", "-b", "main", ".")
    git(through, "config", "core.hooksPath", str(T / "alias" / "through" / "githooks"))
    spelled_through = str(T / "alias" / "through")
    report = hook_status(spelled_through, ["leji"])
    assert (report.ownership, report.path) == ("shared", "githooks/pre-commit"), report
    made = ensure_local_hook(spelled_through, ["leji"])
    assert (made.action, made.path) == ("created", "githooks/pre-commit"), made
    assert ensure_local_hook(spelled_through, ["leji"]).action == "unchanged", "current on re-run"
    written = T / "nested" / "real" / "through" / "githooks" / "pre-commit"
    assert "leji" in written.read_text(encoding="utf-8"), "written at the resolved location"
    assert not (T / "nested" / "nested").exists(), "nothing under a double rebase"

    # A relative root that climbs, from a sibling directory entered through the link:
    # the same exit and output as the root's absolute spelling.
    (T / "nested" / "real" / "sibling").mkdir()
    absolute = cli(capsys, "validate", ["validate", "--root", str(raw[0])])
    monkeypatch.chdir(T / "alias" / "sibling")
    relative = cli(capsys, "validate", ["validate", "--root", os.path.join("..", "repo")])
    assert relative == absolute, "validate --root ../repo reads the layer as its absolute run does"


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_spelled_with_a_dotdot_after_a_name_reads_as_its_plain_spelling(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A root spelled through a sibling and back, ``sub/../repo``, names the directory
    ``repo`` names, relative or absolute: every path under it reads as under the plain
    spelling, with the same exit and output."""
    from leji.mounts import _submodule_candidates, read_hints
    from leji.preflight import _committed_file, _installed_node_bin, _shared_file_registers

    T = Path(os.path.realpath(tmp_path))
    copy_tree(FIXTURES / "valid-minimal-core", T / "repo")
    (T / "sub").mkdir()
    (T / "repo" / ".leji").mkdir()
    (T / "repo" / ".leji" / "mounts.local.json").write_text(
        '{"mounts": {"m": {"repo": "/x"}}}\n', encoding="utf-8"
    )
    (T / "repo" / "vendor" / "m").mkdir(parents=True)
    git(T / "repo" / "vendor" / "m", "init", "-q", "-b", "main", ".")
    (T / "repo" / ".gitmodules").write_text(
        '[submodule "m"]\n\tpath = vendor/m\n\turl = https://example.invalid/m\n', encoding="utf-8"
    )
    (T / "repo" / ".mcp.json").write_text('{"mcpServers": {"leji": {}}}\n', encoding="utf-8")
    shim = T / "repo" / "node_modules" / ".bin" / "leji"
    shim.parent.mkdir(parents=True)
    shim.write_text("#!/bin/sh\n", encoding="utf-8")
    shim.chmod(0o755)
    monkeypatch.chdir(T)

    def reads(root: str) -> list[object]:
        node_bin = _installed_node_bin(root)
        return [
            read_hints(root),
            _submodule_candidates(root, "https://example.invalid/m"),
            _committed_file(root, ".mcp.json"),
            _shared_file_registers(root, ".mcp.json"),
            None if node_bin is None else os.path.basename(node_bin),
        ]

    for plain, spelled in (
        ("repo", os.path.join("sub", "..", "repo")),
        (str(T / "repo"), os.path.join(str(T), "sub", "..", "repo")),
    ):
        want = cli(capsys, "validate", ["validate", "--root", plain])
        got = cli(capsys, "validate", ["validate", "--root", spelled])
        assert want.code == 0, f"the plain run validates ({want.err}{want.out})"
        assert (got.code, got.out, got.err) == (want.code, want.out, want.err), spelled
        assert reads(spelled) == reads(plain), f"{spelled}: the layer's own files read alike"


def _folds_case(directory: Path) -> bool:
    """True when the volume holding ``directory`` opens a name in another letter case."""
    probe = directory / "case-probe"
    probe.mkdir()
    try:
        return (directory / "CASE-PROBE").exists()
    finally:
        probe.rmdir()


def _typed_in_another_case(tmp_path: Path) -> tuple[Path, str]:
    """A git repository holding a layer, and its root typed in upper case, on a volume
    that folds case; skipped where the scratch volume does not."""
    T = Path(os.path.realpath(tmp_path))
    if not _folds_case(T):
        pytest.skip("the scratch volume is case-sensitive")
    root = T / "casedrepo"
    root.mkdir()
    git(root, "init", "-q", "-b", "main", ".")
    assert main(["init", "--yes", "--level", "indexed", "--name", "demo", "--dir", str(root)]) == 0
    return root, str(T / "CASEDREPO")


@pytest.fixture
def _no_machine_git(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = tmp_path_factory.mktemp("gitconfig") / "gitconfig"
    config.write_text("", encoding="utf-8")
    for k, v in {**GIT_ENV, "GIT_CONFIG_GLOBAL": str(config)}.items():
        monkeypatch.setenv(k, v)


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_typed_in_another_letter_case_gets_its_ci_workflow(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_ci_workflow

    root, typed = _typed_in_another_case(tmp_path)
    assert ensure_ci_workflow(typed, "github").action == "created"
    assert ensure_ci_workflow(typed, "gitlab").action == "created"
    assert (root / ".github" / "workflows").is_dir() and (root / ".gitlab-ci.yml").is_file()


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_typed_in_another_letter_case_gets_its_approval_guard(tmp_path: Path) -> None:
    root, typed = _typed_in_another_case(tmp_path)
    assert ensure_approval_guard(typed, "docs/") == "installed"
    assert (root / ".claude" / "settings.json").is_file()


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_typed_in_another_letter_case_gets_its_local_hook(tmp_path: Path) -> None:
    root, typed = _typed_in_another_case(tmp_path)
    made = ensure_local_hook(typed, ["leji"])
    assert made.action == "created", made
    assert "leji" in (root / ".git" / "hooks" / "pre-commit").read_text(encoding="utf-8")


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_typed_in_another_letter_case_gets_its_agent(tmp_path: Path) -> None:
    from leji.init_cmd import add_agent
    from leji.manifest import load_manifest

    root, typed = _typed_in_another_case(tmp_path)
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None
    made = add_agent(typed, manifest, None, "reviewer")
    assert made.profile_created and made.manifest_changed, made
    assert '"reviewer"' in (root / "leji.json").read_text(encoding="utf-8")


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_typed_in_another_letter_case_is_initialized(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    T = Path(os.path.realpath(tmp_path))
    if not _folds_case(T):
        pytest.skip("the scratch volume is case-sensitive")
    root = T / "casedrepo"
    root.mkdir()
    git(root, "init", "-q", "-b", "main", ".")
    typed = str(T / "CASEDREPO")
    made = cli(
        capsys, "init", ["init", "--yes", "--level", "indexed", "--name", "demo", "--dir", typed]
    )
    assert made.code == 0, f"the layer is initialized ({made.err}{made.out})"
    assert (root / "leji.json").is_file() and (root / "AGENTS.md").is_file()
    assert ".leji/" in (root / ".gitignore").read_text(encoding="utf-8").split("\n")


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_typed_in_another_letter_case_is_adopted(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    T = Path(os.path.realpath(tmp_path))
    if not _folds_case(T):
        pytest.skip("the scratch volume is case-sensitive")
    for name in ("adoptedrepo", "wiredrepo"):
        directory = T / name
        directory.mkdir()
        git(directory, "init", "-q", "-b", "main", ".")
        (directory / "docs").mkdir()
        (directory / "docs" / "notes.md").write_text("# Notes\n", encoding="utf-8")
        (directory / "CLAUDE.md").write_text("Always run tests.\n", encoding="utf-8")
        git(directory, "add", "-A")
        git(directory, "commit", "-q", "-m", "existing")
    adopted, wired = str(T / "ADOPTEDREPO"), str(T / "WIREDREPO")
    steps = [
        cli(capsys, "adopt", ["adopt", "--yes", "--dir", adopted]),
        cli(capsys, "wire after adopt", ["adopt", "--wire-adapters", "--yes", "--dir", adopted]),
        cli(capsys, "wire in one run", ["adopt", "--wire-adapters", "--yes", "--dir", wired]),
    ]
    for s in steps:
        assert s.code == 0, f"{s.name}: the repository is adopted ({s.err}{s.out})"
    for name in ("adoptedrepo", "wiredrepo"):
        assert (T / name / "leji.json").is_file(), name
        archived = list((T / name / "docs" / "governance").glob("imported-*.md"))
        assert archived, f"{name}: the vendor entrypoint is archived"


# A root spelled `x/../repo`, with `x` a link to `other/deep`: the kernel reads it as
# `other/repo`, and its lexical cleaning is `repo`, the spelling the root's own resolution
# starts from. Every read and write of one command is of that one directory, `repo`, as
# in the other two SDKs.


def _through_a_link_and_back(tmp_path: Path, build: Callable[[Path], None]) -> Path:
    T = Path(os.path.realpath(tmp_path))
    (T / "other" / "deep").mkdir(parents=True)
    build(T / "repo")
    build(T / "other" / "repo")
    os.symlink(os.path.join("other", "deep"), T / "x")
    return T


def _layer(directory: Path) -> None:
    copy_tree(FIXTURES / "valid-minimal-core", directory)
    git(directory, "init", "-q", "-b", "main", ".")


def _existing(directory: Path) -> None:
    (directory / "docs").mkdir(parents=True)
    (directory / "docs" / "notes.md").write_text("# Notes\n", encoding="utf-8")
    (directory / "CLAUDE.md").write_text("Always run tests.\n", encoding="utf-8")
    git(directory, "init", "-q", "-b", "main", ".")
    git(directory, "add", "-A")
    git(directory, "commit", "-q", "-m", "existing")


def _empty(directory: Path) -> None:
    directory.mkdir(parents=True)
    git(directory, "init", "-q", "-b", "main", ".")


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_spelled_through_a_link_and_back_is_validated_as_one_directory(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    T = _through_a_link_and_back(tmp_path, lambda d: copy_tree(FIXTURES / "valid-minimal-core", d))
    (T / "repo" / "docs" / "boot-profile.md").unlink()
    monkeypatch.chdir(T)
    both = cli(capsys, "validate", ["validate", "--root", os.path.join("x", "..", "repo")])
    assert both.code == 1, both.out
    assert "missing-declared-file docs/boot-profile.md" in both.out, both.out
    (T / "repo" / "leji.json").unlink()
    alone = cli(capsys, "validate", ["validate", "--root", os.path.join("x", "..", "repo")])
    assert alone.code == 1, alone.out
    assert "manifest-missing leji.json" in alone.out, alone.out
    assert "missing-declared-file" not in alone.out, "no file of other/repo's layer is judged"


@pytest.mark.usefixtures("_no_machine_git")
@pytest.mark.parametrize(
    ("build", "argv", "artifact"),
    [
        (_empty, ["init", "--yes", "--level", "indexed", "--name", "demo", "--dir"], "leji.json"),
        (_existing, ["adopt", "--yes", "--dir"], "leji.json"),
        (_layer, ["ci", "--provider", "github", "--root"], ".github/workflows/leji.yml"),
        (_layer, ["ci", "--hooks", "--root"], ".git/hooks/pre-commit"),
        (_layer, ["agent", "--name", "reviewer", "--root"], "docs/agents/reviewer.md"),
        (_layer, ["viewer", "--root"], ".leji/viewer/index.html"),
        (_layer, ["export", "--root"], ".leji/dist/index.html"),
    ],
    ids=["init", "adopt", "ci", "ci --hooks", "agent", "viewer", "export"],
)
def test_a_root_spelled_through_a_link_and_back_is_written_as_one_directory(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    build: Callable[[Path], None],
    argv: list[str],
    artifact: str,
) -> None:
    T = _through_a_link_and_back(tmp_path, build)
    monkeypatch.chdir(T)
    made = cli(capsys, argv[0], [*argv, os.path.join("x", "..", "repo")])
    assert made.code == 0, f"{argv[0]}: ({made.err}{made.out})"
    assert (T / "repo" / artifact).exists(), f"{artifact} is written under repo"
    assert not (T / "other" / "repo" / artifact).exists(), f"{artifact}: nothing under other/repo"


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_spelled_through_a_link_and_back_is_one_directory_to_the_guard_and_hooks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from leji.serve_cmd import serve_viewer

    T = _through_a_link_and_back(tmp_path, _layer)
    foreign = T / "other" / "repo" / ".git" / "hooks" / "pre-commit"
    foreign.write_text("#!/bin/sh\necho theirs\n", encoding="utf-8")
    monkeypatch.chdir(T)
    spelled = os.path.join("x", "..", "repo")
    assert ensure_approval_guard(spelled, "docs/") == "installed"
    assert (T / "repo" / ".claude" / "settings.json").is_file()
    assert not (T / "other" / "repo" / ".claude").exists(), "nothing under other/repo"
    assert hook_status(spelled, ["leji"]).state == "absent", "repo's own hooks, not other/repo's"
    server = serve_viewer(spelled, 0, "docs/")
    try:
        content = Path(server.RequestHandlerClass.content_abs)  # type: ignore[attr-defined]
    finally:
        server.server_close()
    assert content == T / "repo" / "docs", f"the served content root: {content}"


def _same_as_the_plain_root(capsys: pytest.CaptureFixture[str], argv: list[str]) -> None:
    """``argv`` under ``--root x/../repo`` reports what it reports under ``--root repo``,
    which names only ``repo``: no state of ``other/repo`` reaches it."""
    plain = cli(capsys, argv[0], [*argv, "--root", "repo"])
    spelled = cli(capsys, argv[0], [*argv, "--root", os.path.join("x", "..", "repo")])
    assert (spelled.code, spelled.out, spelled.err) == (plain.code, plain.out, plain.err)


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_spelled_through_a_link_and_back_reads_its_own_mount_projections(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    from leji.mounts import cache_key_for, normalize_source

    source, pin = "https://github.com/acme/product-context", "a" * 40
    T = _through_a_link_and_back(tmp_path, lambda d: copy_tree(FIXTURES / "valid-minimal-core", d))
    for directory in (T / "repo", T / "other" / "repo"):
        manifest = json.loads((directory / "leji.json").read_text(encoding="utf-8"))
        mount = {"name": "product-context", "source": source, "pin": pin}
        manifest["federation"] = {"mounts": [{**mount, "owner": {"name": "Product Owner"}}]}
        (directory / "leji.json").write_text(json.dumps(manifest, indent=2) + "\n", "utf-8")
    identity = normalize_source(source)
    assert identity is not None
    # The completion marker stands under other/repo alone.
    projection = T / "other" / "repo" / ".leji" / "mounts" / "cache"
    marker = projection / cache_key_for(identity, pin) / "projection" / "complete"
    marker.parent.mkdir(parents=True)
    marker.write_text("", encoding="utf-8")
    monkeypatch.chdir(T)
    _same_as_the_plain_root(capsys, ["validate"])


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_spelled_through_a_link_and_back_reads_its_own_git_state(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # `repo` is no repository; `other/repo` is one.
    T = _through_a_link_and_back(tmp_path, lambda d: copy_tree(FIXTURES / "valid-minimal-core", d))
    git(T / "other" / "repo", "init", "-q", "-b", "main", ".")
    monkeypatch.chdir(T)
    _same_as_the_plain_root(capsys, ["validate"])


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_spelled_through_a_link_and_back_checks_its_own_changelog_history(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    changelog = {
        "$schema": "https://leji.org/schemas/v1.0/context-changelog.schema.json",
        "schemaVersion": "1.0",
        "entries": [],
    }

    def build(directory: Path) -> None:
        copy_tree(FIXTURES / "valid-minimal-core", directory)
        target = directory / "docs" / "context-changelog.json"
        target.write_text(json.dumps(changelog, indent=2) + "\n", encoding="utf-8")

    # `repo` is no repository; `other/repo` is one, with its changelog committed.
    T = _through_a_link_and_back(tmp_path, build)
    git(T / "other" / "repo", "init", "-q", "-b", "main", ".")
    git(T / "other" / "repo", "add", "-A")
    git(T / "other" / "repo", "commit", "-q", "-m", "layer")
    monkeypatch.chdir(T)
    _same_as_the_plain_root(capsys, ["changelog", "check"])


@pytest.mark.usefixtures("_no_machine_git")
def test_a_root_spelled_through_a_link_and_back_compares_against_its_own_head(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    rel = Path("docs", "context-changelog.json")

    def changelog(entries: list[dict[str, str]]) -> str:
        log = {
            "$schema": "https://leji.org/schemas/v1.0/context-changelog.schema.json",
            "schemaVersion": "1.0",
            "entries": entries,
        }
        return json.dumps(log, indent=2) + "\n"

    def build(directory: Path) -> None:
        copy_tree(FIXTURES / "valid-minimal-core", directory)
        (directory / rel).write_text(changelog([]), encoding="utf-8")
        git(directory, "init", "-q", "-b", "main", ".")

    # Both are repositories. Only `repo`'s HEAD holds an entry, which its working copy
    # dropped; `other/repo`'s HEAD matches its working copy, so reading that history
    # instead would report nothing.
    T = _through_a_link_and_back(tmp_path, build)
    entry = {"id": "first", "date": "2026-01-01", "summary": "the first entry"}
    (T / "repo" / rel).write_text(changelog([entry]), encoding="utf-8")
    git(T / "repo", "add", "-A")
    git(T / "repo", "commit", "-q", "-m", "layer")
    (T / "repo" / rel).write_text(changelog([]), encoding="utf-8")
    git(T / "other" / "repo", "add", "-A")
    git(T / "other" / "repo", "commit", "-q", "-m", "layer")
    monkeypatch.chdir(T)
    plain = cli(capsys, "changelog", ["changelog", "check", "--root", "repo"])
    assert "changelog-append-only" in plain.out, f"repo's own history ({plain.err}{plain.out})"
    _same_as_the_plain_root(capsys, ["changelog", "check"])
