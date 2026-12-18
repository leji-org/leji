"""The managed store is its own repository, mirroring packages/sdk/test/mounts-store-repo.test.ts.

The managed store under ``.leji/mounts/store/`` is a bare repository at its own path.
Git searches upward for a repository, so a store directory that is not one is answered
for by the repository whose work tree it sits in, and so is a ``.gitmodules`` path that
is empty, that is that repository itself, or that is a worktree of it. These tests build
the usual layout, a context layer inside a git repository, and check that no mounts
command fetches into, writes a ref into, or reads an object from that repository through
either path. The host's ``.git`` is snapshotted byte for byte around each command that
could write there.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji.conformance import conformance_report
from leji.manifest import Manifest, load_manifest
from leji.mounts import (
    MountDecl,
    check_pin_reachability,
    federation_enforcement,
    hydrate_mounts,
    locate_mount,
    mount_status,
    normalize_source,
    object_source_candidates,
    pin_ref_for,
    retain_pin_in_store,
    select_comparison,
    sha256_hex,
    verify_projection,
    witness_ref_for,
)
from leji.update_pin import update_pin_run

REPO_ROOT = Path(__file__).resolve().parents[3]
SIBLING_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "product-context"
HOST_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "core-context"

WINDOWS = sys.platform == "win32"
POSIX_ONLY = "POSIX only: the stand-in and the links here are POSIX programs and links"

NAME = "acme-product-context"
SOURCE = "https://github.com/acme/product-context"
WITNESS = "refs/heads/main"
EXAMPLE_PIN = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"

NOT_INITIALIZED = "the managed store could not be initialized"
NO_SOURCE = "no reachable object store holds the pin (declare a hint, or pass --fetch)"
NOT_VERIFIED = (
    "projection present but not verified: it does not match its pin, "
    "or verification prerequisites are unavailable"
)

# The SDK hands the process environment to every git it runs, and these variables change
# which repository git finds. Each test removes them for its own run; a test that needs
# one sets it for its own call.
LOCATION_VARIABLES = ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES")


def fixture_env() -> dict[str, str]:
    """The environment the fixtures' own git runs in: fixed identities, no system
    configuration, and none of the variables a test sets for the SDK's call."""
    env = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith("GIT_CONFIG_") and name not in LOCATION_VARIABLES
    }
    env.update(
        {
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Leji Fixtures",
            "GIT_AUTHOR_EMAIL": "fixtures@leji.org",
            "GIT_COMMITTER_NAME": "Leji Fixtures",
            "GIT_COMMITTER_EMAIL": "fixtures@leji.org",
        }
    )
    return env


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", *args],
        cwd=cwd,
        env=fixture_env(),
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def resolves(repo: Path, ref: str) -> str | None:
    """The commit ``ref`` names in ``repo``, or None when it names none."""
    r = subprocess.run(
        ["git", "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
        cwd=repo,
        env=fixture_env(),
        capture_output=True,
        text=True,
        check=False,
    )
    return r.stdout.strip() if r.returncode == 0 else None


def refs_of(repo: Path) -> list[str]:
    out = git(repo, "for-each-ref", "--format=%(refname)")
    return [line for line in out.split("\n") if line]


def store_answer(store: Path) -> tuple[str, str]:
    """What git, run in the store, reports: its git directory and whether it is bare."""
    return git(store, "rev-parse", "--git-dir"), git(store, "rev-parse", "--is-bare-repository")


def git_dir_snapshot(git_dir: Path) -> list[str]:
    """Every directory and file under a git directory, each file by its bytes."""
    out: list[str] = []

    def walk(directory: Path, rel: str) -> None:
        for name in sorted(os.listdir(directory)):
            child = directory / name
            child_rel = name if rel == "" else f"{rel}/{name}"
            if child.is_symlink():
                out.append(f"{child_rel} -> {os.readlink(child)}")
            elif child.is_dir():
                out.append(f"{child_rel}/")
                walk(child, child_rel)
            else:
                out.append(f"{child_rel} {hashlib.sha256(child.read_bytes()).hexdigest()}")

    walk(git_dir, "")
    return out


@dataclass
class Layer:
    #: The fixture's own directory, beside the host.
    dir: Path
    #: The host repository's top, or the layer outside any repository.
    top: Path
    #: The context layer's root.
    root: Path
    #: The managed store's directory under the root.
    store: Path


class Ctx:
    """One test's temporary root, its sibling and the source's route."""

    def __init__(self, tmp: Path) -> None:
        self.tmp = tmp
        identity = normalize_source(SOURCE)
        assert identity is not None
        self.identity = identity
        self.sib = Path(tempfile.mkdtemp(prefix="leji-mounts-store-sib-", dir=tmp)) / "sibling"
        copy_tree(SIBLING_EXAMPLE, self.sib)
        git(self.sib, "init", "-q", "-b", "main")
        git(self.sib, "add", "-A")
        git(self.sib, "commit", "-q", "-m", "seed")
        self.pin = git(self.sib, "rev-parse", "HEAD")

    @property
    def pin_ref(self) -> str:
        return pin_ref_for(self.identity, self.pin)

    @property
    def witness_ref(self) -> str:
        return witness_ref_for(self.identity, WITNESS)

    def decl(self) -> MountDecl:
        return MountDecl(name=NAME, source=SOURCE, pin=self.pin, tracking_ref=WITNESS)

    def route(self, extra: tuple[tuple[str, str], ...] = ()) -> dict[str, str]:
        """The declared source is a locator no test may reach, so git routes it to the
        sibling; ``extra`` adds configuration the same way, after the route."""
        pairs = ((f"url.{self.sib}.insteadOf", SOURCE), *extra)
        env = {"GIT_CONFIG_COUNT": str(len(pairs))}
        for i, (key, value) in enumerate(pairs):
            env[f"GIT_CONFIG_KEY_{i}"] = key
            env[f"GIT_CONFIG_VALUE_{i}"] = value
        return env

    def layer(self, kind: str) -> Layer:
        """A context layer holding the multi-repo example's host, its mount pinned to the
        sibling and no hint. ``repo`` is a layer at the top of a git repository of its
        own, ``below`` one a directory below that top, and ``plain`` a layer outside any
        repository."""
        directory = Path(tempfile.mkdtemp(prefix="leji-mounts-store-", dir=self.tmp))
        top = directory / "host"
        root = top / "layer" if kind == "below" else top
        copy_tree(HOST_EXAMPLE, root)
        manifest_path = root / "leji.json"
        manifest_path.write_text(
            manifest_path.read_text(encoding="utf-8").replace(EXAMPLE_PIN, self.pin, 1),
            encoding="utf-8",
        )
        if kind == "plain":
            found = subprocess.run(
                ["git", "rev-parse", "--git-dir"],
                cwd=root,
                env=fixture_env(),
                capture_output=True,
                check=False,
            )
            assert found.returncode != 0, (
                "git finds no repository from the layer: the temporary directory is in none"
            )
        else:
            git(top, "init", "-q", "-b", "main")
            # The host's .git is compared byte for byte, and automatic maintenance would
            # write there on its own.
            git(top, "config", "maintenance.auto", "false")
            git(top, "add", "-A")
            git(top, "commit", "-q", "-m", "host")
        store = root / ".leji" / "mounts" / "store" / sha256_hex(self.identity)
        return Layer(dir=directory, top=top, root=root, store=store)

    def with_bare_store(self, layer: Layer) -> Layer:
        """A managed store built by plain git, as the parity harness builds one: the
        pin retained by its ref and the witness published."""
        layer.store.parent.mkdir(parents=True, exist_ok=True)
        git(layer.dir, "init", "--bare", "-q", str(layer.store))
        git(
            layer.store,
            "fetch",
            "-q",
            str(self.sib),
            "+refs/heads/main:refs/leji-fixture/pin-objects",
        )
        git(layer.store, "update-ref", self.pin_ref, self.pin)
        git(layer.store, "update-ref", "-d", "refs/leji-fixture/pin-objects")
        git(layer.store, "fetch", "-q", str(self.sib), f"+refs/heads/main:{self.witness_ref}")
        (layer.store / "FETCH_HEAD").unlink(missing_ok=True)
        return layer

    def with_host_pins(self, layer: Layer) -> Layer:
        """The host holding the pin in its own repository, as earlier releases wrote
        it, by plain git: the sibling's objects under the witness ref, the pin's ref, and
        an empty store directory."""
        git(layer.top, "fetch", "-q", str(self.sib), f"+refs/heads/main:{self.witness_ref}")
        git(layer.top, "update-ref", self.pin_ref, self.pin)
        (layer.top / ".git" / "FETCH_HEAD").unlink(missing_ok=True)
        layer.store.mkdir(parents=True, exist_ok=True)
        return layer

    def declare_submodules(self, layer: Layer, *paths: str) -> None:
        """``.gitmodules`` at the layer's root with one entry for the source per path."""
        body = "".join(
            f'[submodule "product-{i}"]\n\tpath = {p}\n\turl = {SOURCE}\n'
            for i, p in enumerate(paths)
        )
        (layer.root / ".gitmodules").write_text(body, encoding="utf-8")

    def add_submodule(self, layer: Layer, rel: str) -> Path:
        """An initialized submodule of the sibling at ``rel``, added with plain git. The
        layer's ``.gitmodules`` is written by the test afterwards, so its entries name
        the source."""
        git(
            layer.top,
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            str(self.sib),
            rel,
        )
        return layer.top / rel

    def hint(self, layer: Layer, repo: Path) -> None:
        (layer.root / ".leji").mkdir(parents=True, exist_ok=True)
        (layer.root / ".leji" / "mounts.local.json").write_text(
            f'{{"mounts": {{"{NAME}": {{"repo": "{repo.as_posix()}"}}}}}}\n', encoding="utf-8"
        )

    def candidates(self, root: Path) -> tuple[list[tuple[str | None, str | None]], bool]:
        found, ambiguous = object_source_candidates(str(root), self.decl(), self.identity)
        return [(c.repo, c.kind) for c in found], ambiguous

    def kinds(self, root: Path) -> list[str | None]:
        return [kind for _, kind in self.candidates(root)[0]]

    def pin_report(self, root: Path) -> dict[str, object]:
        report = mount_status(str(root), manifest_of(root))[0]["pinReport"]
        assert isinstance(report, dict)
        return report

    def hydrated(self, root: Path, fetch: bool = False) -> tuple[object, object, object]:
        o = hydrate_mounts(str(root), manifest_of(root), fetch=fetch).outcomes[0]
        return o["status"], o.get("objectSource"), o.get("detail")

    def retain(self, layer: Layer, env: dict[str, str] | None = None) -> tuple[object, object]:
        with set_env({**self.route(), **(env or {})}):
            r = retain_pin_in_store(str(layer.root), self.decl(), self.identity, self.pin)
        return r.repo, r.error

    def reachability(self, layer: Layer, env: dict[str, str] | None = None) -> tuple[str, object]:
        with set_env({**self.route(), **(env or {})}):
            r = check_pin_reachability(str(layer.root), self.decl())
        return r.state, r.detail


def manifest_of(root: Path) -> Manifest:
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None, "the fixture has a manifest"
    return manifest


def host_git(layer: Layer) -> list[str]:
    return git_dir_snapshot(layer.top / ".git")


@contextmanager
def set_env(env: dict[str, str]) -> Iterator[None]:
    """Set ``env`` for one call with monkeypatch and put back what was there."""
    with pytest.MonkeyPatch.context() as mp:
        for name, value in env.items():
            mp.setenv(name, value)
        yield


@pytest.fixture
def ctx(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Ctx:
    """Every fixture, the stand-in git and any verification staging land under a
    temporary root of the test's own, so the leftover check another suite runs at the
    same time never sees them."""
    tmp = Path(os.path.realpath(tmp_path)) / "tmp"
    tmp.mkdir()
    for name in ("TMPDIR", "TEMP", "TMP"):
        monkeypatch.setenv(name, str(tmp))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp))
    for name in LOCATION_VARIABLES:
        monkeypatch.delenv(name, raising=False)
    return Ctx(tmp)


def assert_unknown_unavailable(report: dict[str, object]) -> None:
    assert (report["state"], report.get("reason")) == ("unknown", "mount-pin-unavailable")


# --- no host writes -----------------------------------------------------------------


def update_pin_fetch(ctx: Ctx, root: Path) -> tuple[object, ...]:
    r = update_pin_run(str(root), manifest_of(root), NAME, fetch=True)
    report = r.pin_report or {}
    return (
        r.action,
        r.reason,
        report.get("state"),
        report.get("comparisonRepository"),
        report.get("witnessProvenance"),
    )


def hydrate_fetch(ctx: Ctx, root: Path) -> tuple[object, ...]:
    o = hydrate_mounts(str(root), manifest_of(root), fetch=True).outcomes[0]
    return o["status"], o.get("objectSource"), o.get("storeFetched"), o.get("detail")


def conformance_reach(ctx: Ctx, root: Path) -> tuple[object, ...]:
    for item in conformance_report(str(root), federation=True).items:
        if item.id == "pin-reachable":
            return item.status, item.detail
    return ()


def no_host_writes(ctx: Ctx, run: Callable[[Ctx, Path], tuple[object, ...]], retains: bool) -> None:
    g = ctx.layer("repo")
    before = host_git(g)
    with set_env(ctx.route()):
        got = run(ctx, g.root)
    assert host_git(g) == before, (
        "the host's .git is unchanged: no object, no ref and no FETCH_HEAD"
    )
    assert store_answer(g.store) == (".", "true"), "the store is a bare repository"
    if retains:
        assert resolves(g.store, ctx.pin_ref) == ctx.pin, "the pin's ref resolves in the store"
        assert resolves(g.store, ctx.witness_ref) == ctx.pin, "the witness resolves in the store"
    p = ctx.layer("plain")
    with set_env(ctx.route()):
        plain = run(ctx, p.root)
    assert got == plain, "the result a layer outside any repository gives"


def test_mounts_store_repo_leji_mounts_update_pin_fetch_in_a_layer_inside_a_git_repository_leaves_the_host_s_git_unchanged(
    ctx: Ctx,
) -> None:
    no_host_writes(ctx, update_pin_fetch, retains=True)


def test_mounts_store_repo_leji_mounts_hydrate_fetch_in_a_layer_inside_a_git_repository_leaves_the_host_s_git_unchanged(
    ctx: Ctx,
) -> None:
    no_host_writes(ctx, hydrate_fetch, retains=True)


def test_mounts_store_repo_leji_conformance_federation_verify_in_a_layer_inside_a_git_repository_leaves_the_host_s_git_unchanged(
    ctx: Ctx,
) -> None:
    no_host_writes(ctx, conformance_reach, retains=False)


# --- no host reads ------------------------------------------------------------------


def test_mounts_store_repo_with_pins_already_in_the_host_and_an_empty_store_directory_no_reader_takes_the_host_for_the_store(
    ctx: Ctx,
) -> None:
    layer = ctx.with_host_pins(ctx.layer("repo"))
    assert ctx.candidates(layer.root) == ([], False), "no object source, the store none"
    selection = select_comparison(str(layer.root), ctx.decl(), WITNESS)
    assert selection.reason == "mount-pin-unavailable"
    assert_unknown_unavailable(ctx.pin_report(layer.root))
    assert ctx.hydrated(layer.root) == ("unavailable", None, NO_SOURCE)


def test_mounts_store_repo_a_cache_entry_hydrated_through_a_hint_that_is_gone_is_not_verified_against_the_host(
    ctx: Ctx,
) -> None:
    layer = ctx.with_host_pins(ctx.layer("repo"))
    ctx.hint(layer, ctx.sib)
    assert ctx.hydrated(layer.root)[1] == "hint", "the entry is hydrated through the hint"
    (layer.root / ".leji" / "mounts.local.json").unlink()
    assert verify_projection(str(layer.root), ctx.decl()) is None, (
        "unverifiable: no object source holds the pin"
    )
    located = locate_mount(str(layer.root), manifest_of(layer.root), NAME)
    assert (located["present"], located["verified"], located.get("detail")) == (
        True,
        False,
        NOT_VERIFIED,
    )
    findings = federation_enforcement(str(layer.root), manifest_of(layer.root), "available", None)
    assert len(findings) == 1
    assert "projection cannot be verified" in findings[0].message
    assert ctx.hydrated(layer.root)[0] == "cached", "the entry stays published"


def test_mounts_store_repo_a_declared_submodule_that_is_not_initialized_is_not_an_object_source(
    ctx: Ctx,
) -> None:
    g = ctx.layer("repo")
    git(g.top, "fetch", "-q", str(ctx.sib), "+refs/heads/main:refs/remotes/sibling/main")
    (g.root / "vendor" / "product").mkdir(parents=True)
    ctx.declare_submodules(g, "vendor/product")
    assert ctx.candidates(g.root) == ([], False), "the empty directory is not the host"
    assert_unknown_unavailable(ctx.pin_report(g.root))


@pytest.mark.parametrize(
    ("kind", "declared"), [("repo", "."), ("below", "..")], ids=["path = .", "path = .."]
)
def test_mounts_store_repo_a_submodule_path_that_is_the_host_at_its_top_or_above_the_layer_is_not_an_object_source(
    ctx: Ctx, kind: str, declared: str
) -> None:
    layer = ctx.with_host_pins(ctx.layer(kind))
    ctx.declare_submodules(layer, declared)
    assert "submodule" not in ctx.kinds(layer.root), "no submodule candidate"
    assert_unknown_unavailable(ctx.pin_report(layer.root))
    assert ctx.hydrated(layer.root)[0] == "unavailable"


def _linked_worktree(ctx: Ctx, layer: Layer) -> None:
    git(layer.top, "worktree", "add", "-q", "--detach", str(layer.root / "vendor" / "product"))


def _git_file(ctx: Ctx, layer: Layer) -> None:
    (layer.root / "vendor" / "product").mkdir(parents=True)
    (layer.root / "vendor" / "product" / ".git").write_text(
        f"gitdir: {layer.top / '.git'}\n", encoding="utf-8"
    )


@pytest.mark.parametrize(
    "place",
    [_linked_worktree, _git_file],
    ids=["a linked worktree", "a .git file naming the host's .git"],
)
def test_mounts_store_repo_a_linked_worktree_of_the_host_or_a_directory_whose_git_file_names_the_host_s_is_not_an_object_source(
    ctx: Ctx, place: Callable[[Ctx, Layer], None]
) -> None:
    layer = ctx.with_host_pins(ctx.layer("repo"))
    place(ctx, layer)
    ctx.declare_submodules(layer, "vendor/product")
    assert "submodule" not in ctx.kinds(layer.root), "no submodule candidate"
    assert_unknown_unavailable(ctx.pin_report(layer.root))
    assert ctx.hydrated(layer.root)[0] == "unavailable"


@pytest.mark.parametrize(
    "spelling",
    ["as created", "link", "case"],
    ids=[
        "the root as created",
        "the root through a symbolic link",
        "the root in another letter case",
    ],
)
def test_mounts_store_repo_the_host_and_its_worktree_are_refused_however_the_root_is_spelled_and_an_initialized_submodule_beside_them_counts(
    ctx: Ctx, spelling: str
) -> None:
    if spelling == "link" and WINDOWS:
        pytest.skip(POSIX_ONLY)
    layer = ctx.with_host_pins(ctx.layer("repo"))
    sub = ctx.add_submodule(layer, "vendor/sub")
    git(layer.top, "worktree", "add", "-q", "--detach", str(layer.root / "vendor" / "wt"))
    ctx.declare_submodules(layer, ".", "vendor/wt", "vendor/sub")
    root = layer.root
    if spelling == "link":
        root = layer.dir / "via-link"
        root.symlink_to(layer.top)
    if spelling == "case":
        root = layer.dir / "HOST"
        if not (root.exists() and os.path.samefile(root, layer.top)):
            pytest.skip("the temporary directory is on a filesystem that does not fold letter case")
    found, ambiguous = ctx.candidates(root)
    assert ambiguous is False, "one submodule path passes"

    def real(p: object) -> str:
        return os.path.realpath(str(p))

    assert [real(repo) for repo, kind in found if kind == "submodule"] == [real(sub)], (
        "the initialized submodule is the one submodule candidate"
    )
    for repo, _ in found:
        assert real(repo) != real(layer.top), "the host is no candidate"
        assert real(repo) != real(layer.root / "vendor" / "wt"), "its worktree is no candidate"


@pytest.mark.parametrize(
    ("variable", "host_pins"),
    [("GIT_DIR", True), ("GIT_WORK_TREE", False), ("GIT_COMMON_DIR", True), ("relative", True)],
    ids=[
        "GIT_DIR naming the host, an initialized submodule declared",
        "GIT_WORK_TREE=., an initialized submodule declared",
        "GIT_COMMON_DIR naming the host, an initialized submodule declared",
        "a relative GIT_DIR that names the host from the declared path alone",
    ],
)
def test_mounts_store_repo_a_submodule_path_counts_under_an_inherited_git_dir_git_work_tree_or_git_common_dir_as_with_none_set(
    ctx: Ctx, variable: str, host_pins: bool
) -> None:
    layer = ctx.layer("repo")
    if host_pins:
        layer = ctx.with_host_pins(layer)
    if variable == "relative":
        (layer.root / "vendor" / "empty").mkdir(parents=True)
        ctx.declare_submodules(layer, "vendor/empty")
        with set_env({"GIT_DIR": "../../.git"}):
            assert "submodule" not in ctx.kinds(layer.root), "no submodule candidate"
            assert_unknown_unavailable(ctx.pin_report(layer.root))
        return
    ctx.add_submodule(layer, "vendor/sub")
    ctx.declare_submodules(layer, "vendor/sub")
    assert "submodule" in ctx.kinds(layer.root), "with no variable set, the submodule counts"
    value = "." if variable == "GIT_WORK_TREE" else str(layer.top / ".git")
    with set_env({variable: value}):
        kinds = ctx.kinds(layer.root)
    assert "submodule" in kinds, "a submodule candidate"


def test_mounts_store_repo_under_an_inherited_git_ceiling_directories_a_worktree_of_the_host_is_no_object_source_for_a_layer_git_finds_in_no_repository(
    ctx: Ctx,
) -> None:
    layer = ctx.with_host_pins(ctx.layer("below"))
    git(layer.top, "worktree", "add", "-q", "--detach", str(layer.root / "vendor" / "product"))
    ctx.declare_submodules(layer, "vendor/product")
    with set_env({"GIT_CEILING_DIRECTORIES": str(layer.top)}):
        kinds = ctx.kinds(layer.root)
    assert "submodule" not in kinds, "no submodule candidate"


def test_mounts_store_repo_no_submodule_path_counts_on_a_git_that_cannot_print_an_absolute_common_directory(
    ctx: Ctx,
) -> None:
    if WINDOWS:
        pytest.skip(POSIX_ONLY)
    g = ctx.layer("repo")
    ctx.add_submodule(g, "vendor/sub")
    ctx.declare_submodules(g, "vendor/sub")
    # A git before 2.31 does not know --path-format, prints the option back and exits 0.
    # The stand-in gives the real git an option it does not know in its place.
    real_git = shutil.which("git")
    assert real_git is not None, "no git on PATH"
    bin_dir = Path(tempfile.mkdtemp(prefix="leji-mounts-store-git-", dir=ctx.tmp))
    program = bin_dir / "git"
    program.write_text(
        "\n".join(
            [
                "#!/bin/sh",
                "for arg do",
                "  shift",
                (
                    '  if [ "$arg" = "--path-format=absolute" ]; then'
                    ' set -- "$@" "--path-formatx=absolute"; else set -- "$@" "$arg"; fi'
                ),
                "done",
                f"exec '{real_git}' \"$@\"",
                "",
            ]
        ),
        encoding="utf-8",
    )
    program.chmod(0o755)
    assert "submodule" in ctx.kinds(g.root), "on this git, the submodule counts"
    with set_env({"PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"}):
        kinds = ctx.kinds(g.root)
    assert "submodule" not in kinds, "no submodule candidate"


# --- pins already in a host ---------------------------------------------------------


def test_mounts_store_repo_pins_already_in_the_host_are_not_read_until_fetch_builds_the_store_and_the_fetch_leaves_the_host_as_it_was(
    ctx: Ctx,
) -> None:
    layer = ctx.with_host_pins(ctx.layer("repo"))
    before = host_git(layer)
    assert_unknown_unavailable(ctx.pin_report(layer.root))
    assert ctx.hydrated(layer.root) == ("unavailable", None, NO_SOURCE)
    offline = update_pin_run(str(layer.root), manifest_of(layer.root), NAME)
    assert (offline.action, offline.reason) == ("refused", "mount-pin-unavailable")
    with set_env(ctx.route()):
        fetched = ctx.hydrated(layer.root, fetch=True)
    assert fetched == ("hydrated", "store", None), "--fetch builds the store and hydrates from it"
    assert store_answer(layer.store) == (".", "true")
    assert resolves(layer.store, ctx.pin_ref) == ctx.pin, "the pin's ref resolves in the store"
    assert resolves(layer.store, ctx.witness_ref) == ctx.pin, "the witness resolves in the store"
    assert host_git(layer) == before, "the host's .git is unchanged"
    after = ctx.pin_report(layer.root)
    assert (after["state"], after["comparisonRepository"], after["witnessProvenance"]) == (
        "up-to-date",
        "managed-store",
        "managed",
    )


# --- unchanged ----------------------------------------------------------------------


def writers_and_readers(ctx: Ctx, layer: Layer) -> None:
    """Every writer and reader on a layer, from the store it ends with."""
    with set_env(ctx.route()):
        assert update_pin_fetch(ctx, layer.root) == (
            "unchanged",
            None,
            "up-to-date",
            "managed-store",
            "managed",
        )
    assert store_answer(layer.store) == (".", "true"), "the store is a bare repository"
    with set_env(ctx.route()):
        assert ctx.hydrated(layer.root, fetch=True) == ("hydrated", "store", None)
        assert conformance_reach(ctx, layer.root)[0] == "pass"
    report = ctx.pin_report(layer.root)
    assert (report["state"], report["comparisonRepository"], report["witnessProvenance"]) == (
        "up-to-date",
        "managed-store",
        "managed",
    )
    assert ctx.kinds(layer.root) == ["store"]


def test_mounts_store_repo_a_layer_outside_any_git_repository_fetches_into_a_bare_store_at_its_own_path(
    ctx: Ctx,
) -> None:
    writers_and_readers(ctx, ctx.layer("plain"))


def test_mounts_store_repo_a_layer_inside_a_git_repository_with_a_bare_store_uses_that_store_and_leaves_the_host_as_it_was(
    ctx: Ctx,
) -> None:
    s = ctx.with_bare_store(ctx.layer("repo"))
    before = host_git(s)
    writers_and_readers(ctx, s)
    assert host_git(s) == before, "the host's .git is unchanged"


@pytest.mark.parametrize(
    "case",
    ["submodule", "clone", "hint"],
    ids=[
        "an initialized submodule",
        "a clone below a layer outside any repository",
        "a hint naming a directory inside the sibling's checkout",
    ],
)
def test_mounts_store_repo_an_initialized_submodule_a_clone_below_a_layer_outside_any_repository_and_a_hint_inside_a_checkout_still_count(
    ctx: Ctx, case: str
) -> None:
    if case == "submodule":
        g = ctx.layer("repo")
        ctx.add_submodule(g, "vendor/sub")
        ctx.declare_submodules(g, "vendor/sub")
        assert ctx.kinds(g.root) == ["submodule"]
    elif case == "clone":
        p = ctx.layer("plain")
        git(p.dir, "clone", "-q", str(ctx.sib), str(p.root / "vendor" / "product"))
        ctx.declare_submodules(p, "vendor/product")
        assert ctx.kinds(p.root) == ["submodule"]
    else:
        g = ctx.layer("repo")
        ctx.hint(g, ctx.sib / "context")
        assert ctx.kinds(g.root) == ["hint"]


def test_mounts_store_repo_under_a_git_dir_of_fetch_uses_the_bare_store_and_the_host_is_not_written(
    ctx: Ctx,
) -> None:
    s = ctx.with_bare_store(ctx.layer("repo"))
    refs = refs_of(s.store)
    before = host_git(s)
    assert ctx.retain(s, {"GIT_DIR": "."}) == (str(s.store), None)
    assert refs_of(s.store) == refs, "the store's refs are as they were"
    assert host_git(s) == before, "the host's .git is unchanged"


# --- the moved behaviours beyond the rows -------------------------------------------


def test_mounts_store_repo_fetch_stops_at_a_store_directory_holding_a_head_file_that_is_not_git_s_and_the_host_is_not_written(
    ctx: Ctx,
) -> None:
    g = ctx.layer("repo")
    g.store.mkdir(parents=True)
    (g.store / "HEAD").write_text("not a ref\n", encoding="utf-8")
    before = host_git(g)
    assert ctx.retain(g) == (None, NOT_INITIALIZED)
    assert host_git(g) == before, "the host's .git is unchanged"


def test_mounts_store_repo_fetch_uses_the_store_under_a_git_dir_naming_the_store_itself(
    ctx: Ctx,
) -> None:
    s = ctx.with_bare_store(ctx.layer("repo"))
    refs = refs_of(s.store)
    env = {"GIT_DIR": str(s.store)}
    assert ctx.retain(s, env) == (str(s.store), None)
    assert ctx.reachability(s, env)[0] == "reachable"
    assert refs_of(s.store) == refs, "the store's refs are as they were"


def test_mounts_store_repo_fetch_uses_the_store_under_a_git_dir_of_naming_a_repository_inside_the_store(
    ctx: Ctx,
) -> None:
    s = ctx.with_bare_store(ctx.layer("repo"))
    child = s.store / " . "
    git(s.dir, "init", "--bare", "-q", str(child))
    refs = refs_of(s.store)
    before = host_git(s)
    assert ctx.retain(s, {"GIT_DIR": " . "}) == (str(s.store), None)
    assert refs_of(s.store) == refs, "the store's refs are as they were"
    assert refs_of(child) == [], "the repository inside the store holds no ref"
    assert host_git(s) == before, "the host's .git is unchanged"


def test_mounts_store_repo_under_safe_barerepository_explicit_in_the_environment_fetch_uses_the_bare_store_and_leaves_the_host_as_it_was(
    ctx: Ctx,
) -> None:
    s = ctx.with_bare_store(ctx.layer("repo"))
    before = host_git(s)
    with set_env(ctx.route((("safe.bareRepository", "explicit"),))):
        r = retain_pin_in_store(str(s.root), ctx.decl(), ctx.identity, ctx.pin)
    assert (r.repo, r.error) == (str(s.store), None)
    assert resolves(s.store, ctx.pin_ref) == ctx.pin, "the pin's ref resolves in the store"
    assert host_git(s) == before, "the host's .git is unchanged"


def test_mounts_store_repo_a_store_directory_the_host_tracks_is_refused_before_any_init_and_its_hook_never_runs(
    ctx: Ctx,
) -> None:
    g = ctx.layer("repo")
    marker = g.dir / "hook-ran"
    (g.store / "hooks").mkdir(parents=True)
    (g.store / "config").write_text("[core]\n\tbare = true\n", encoding="utf-8")
    hook = g.store / "hooks" / "reference-transaction"
    hook.write_text(f"#!/bin/sh\necho ran >> '{marker}'\n", encoding="utf-8")
    hook.chmod(0o755)
    git(g.top, "add", "-f", ".leji/mounts")
    git(g.top, "commit", "-q", "-m", "a store directory, committed")
    before = host_git(g)
    assert ctx.retain(g) == (None, NOT_INITIALIZED)
    assert ctx.reachability(g) == ("unknown", NOT_INITIALIZED)
    assert not (g.store / "HEAD").exists(), "the store directory was not initialized"
    assert not marker.exists(), "the hook did not run"
    assert host_git(g) == before, "the host's .git is unchanged"


def test_mounts_store_repo_a_store_directory_holding_an_unrelated_file_untracked_is_initialized_beside_it(
    ctx: Ctx,
) -> None:
    g = ctx.layer("repo")
    g.store.mkdir(parents=True)
    (g.store / "notes.txt").write_text("kept\n", encoding="utf-8")
    before = host_git(g)
    assert ctx.retain(g) == (str(g.store), None)
    assert store_answer(g.store) == (".", "true")
    assert resolves(g.store, ctx.pin_ref) == ctx.pin, "the pin's ref resolves in the store"
    assert (g.store / "notes.txt").read_text(encoding="utf-8") == "kept\n", "the file is kept"
    assert host_git(g) == before, "the host's .git is unchanged"


def test_mounts_store_repo_a_store_whose_head_is_gone_is_no_store_until_fetch_repairs_it_keeping_its_refs(
    ctx: Ctx,
) -> None:
    s = ctx.with_bare_store(ctx.layer("repo"))
    refs = refs_of(s.store)
    (s.store / "HEAD").unlink()
    before = host_git(s)
    assert "store" not in ctx.kinds(s.root), "no store candidate"
    assert ctx.retain(s) == (str(s.store), None)
    assert store_answer(s.store)[0] == ".", "the store is repaired"
    assert refs_of(s.store) == refs, "and holds its earlier refs"
    assert "store" in ctx.kinds(s.root), "a store candidate"
    assert host_git(s) == before, "the host's .git is unchanged"


def test_mounts_store_repo_a_non_bare_repository_at_the_store_path_is_not_the_store(
    ctx: Ctx,
) -> None:
    p = ctx.layer("plain")
    p.store.parent.mkdir(parents=True)
    git(p.dir, "clone", "-q", str(ctx.sib), str(p.store))
    assert "store" not in ctx.kinds(p.root), "no store candidate"
    assert ctx.retain(p) == (None, NOT_INITIALIZED)


def test_mounts_store_repo_of_two_submodule_paths_for_the_source_the_one_that_is_its_own_repository_is_used(
    ctx: Ctx,
) -> None:
    g = ctx.layer("repo")
    ctx.add_submodule(g, "vendor/sub")
    (g.root / "vendor" / "empty").mkdir(parents=True)
    ctx.declare_submodules(g, "vendor/sub", "vendor/empty")
    found, ambiguous = ctx.candidates(g.root)
    assert ambiguous is False, "not ambiguous"
    assert [kind for _, kind in found] == ["submodule"]
