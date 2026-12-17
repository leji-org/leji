"""The resolver's git environment, mirroring packages/sdk/test/mounts-git-env.test.ts.

Every git command the federation resolver runs gets this process's environment with each
variable whose name begins ``GIT_`` removed, unless the name is on the resolver's kept list.
Git reads the repository, its object store, its ref store and its index from such
variables before it looks at ``-C``, so one inherited from a parent would send a command
that names the managed store to another repository. These tests set those variables on
the process around one call each and check that the repository a variable names is left
as it was, that the store is filled and read as with no variable set, and that each kept
name still reaches git.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

import leji.mounts as mounts_module
from leji.conformance import conformance_report
from leji.manifest import Manifest, load_manifest
from leji.mounts import (
    MountDecl,
    TrackedAnswer,
    hydrate_mounts,
    mount_status,
    normalize_source,
    object_source_candidates,
    pin_ref_for,
    retain_pin_in_store,
    run_git,
    select_comparison,
    self_projection,
    sha256_hex,
    tracked_cache_files,
    witness_ref_for,
)
from leji.update_pin import update_pin_run

REPO_ROOT = Path(__file__).resolve().parents[3]
SIBLING_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "product-context"
HOST_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "core-context"

WINDOWS = sys.platform == "win32"
POSIX_ONLY = "POSIX only: the stand-in for ssh is a POSIX program"
WINDOWS_ONLY = "Windows only: elsewhere a name in another letter case is another variable"

NAME = "acme-product-context"
SOURCE = "https://github.com/acme/product-context"
WITNESS = "refs/heads/main"
EXAMPLE_PIN = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"

NOT_INITIALIZED = "the managed store could not be initialized"


def snapshot(git_dir: Path) -> list[str]:
    """Every directory and file under a git directory, each file by its bytes. Lock files
    are left out: git's maintenance makes them come and go."""
    out: list[str] = []

    def walk(directory: Path, rel: str) -> None:
        for name in sorted(os.listdir(directory)):
            if name.endswith(".lock"):
                continue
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


@contextmanager
def set_env(env: dict[str, str]) -> Iterator[None]:
    """Set ``env`` for one call with monkeypatch and put back what was there."""
    with pytest.MonkeyPatch.context() as mp:
        for name, value in env.items():
            mp.setenv(name, value)
        yield


@dataclass
class Host:
    #: The fixture's own directory, beside the host.
    dir: Path
    #: The host repository's top, or the context layer outside any repository.
    top: Path
    #: The context layer's root.
    root: Path
    #: The managed store's directory under the root.
    store: Path


@dataclass
class Others:
    elsewhere: Path
    mirror: Path


class Ctx:
    """One test's temporary root, its empty global file, its sibling and the source's
    route."""

    def __init__(self, tmp: Path, empty: Path) -> None:
        self.tmp = tmp
        self.empty = empty
        identity = normalize_source(SOURCE)
        assert identity is not None
        self.identity = identity
        self.sib = Path(tempfile.mkdtemp(prefix="sib-", dir=tmp)) / "sibling"
        copy_tree(SIBLING_EXAMPLE, self.sib)
        self.git(self.sib, "init", "-q", "-b", "main")
        self.git(self.sib, "add", "-A")
        self.git(self.sib, "commit", "-q", "-m", "seed")
        self.pin = self.git(self.sib, "rev-parse", "HEAD")

    def fixture_env(self) -> dict[str, str]:
        """The environment the fixtures' own git runs in: fixed identities, no system or
        global configuration, and none of the ``GIT_`` variables a test sets for the
        resolver's call."""
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
        env.update(
            {
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": str(self.empty),
                "GIT_AUTHOR_NAME": "Leji Fixtures",
                "GIT_AUTHOR_EMAIL": "fixtures@leji.org",
                "GIT_COMMITTER_NAME": "Leji Fixtures",
                "GIT_COMMITTER_EMAIL": "fixtures@leji.org",
            }
        )
        return env

    def git(self, cwd: Path, *args: str) -> str:
        return subprocess.run(
            ["git", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", *args],
            cwd=cwd,
            env=self.fixture_env(),
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()

    def resolves(self, repo: Path, ref: str) -> str | None:
        """The commit ``ref`` names in ``repo``, or None when it names none."""
        r = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
            cwd=repo,
            env=self.fixture_env(),
            capture_output=True,
            text=True,
            check=False,
        )
        return r.stdout.strip() if r.returncode == 0 else None

    @property
    def pin_ref(self) -> str:
        return pin_ref_for(self.identity, self.pin)

    @property
    def witness_ref(self) -> str:
        return witness_ref_for(self.identity, WITNESS)

    def decl(self) -> MountDecl:
        return MountDecl(name=NAME, source=SOURCE, pin=self.pin, tracking_ref=WITNESS)

    def route(
        self, extra: tuple[tuple[str, str], ...] = (), to: str | None = None
    ) -> dict[str, str]:
        """The declared source is a locator no test may reach, so git routes it to the
        sibling through ``GIT_CONFIG_COUNT``; ``extra`` adds configuration the same way,
        after the route."""
        pairs = ((f"url.{to or self.sib}.insteadOf", SOURCE), *extra)
        env = {"GIT_CONFIG_COUNT": str(len(pairs))}
        for i, (key, value) in enumerate(pairs):
            env[f"GIT_CONFIG_KEY_{i}"] = key
            env[f"GIT_CONFIG_VALUE_{i}"] = value
        return env

    def host(self, kind: str = "repo") -> Host:
        """The multi-repo example's host, its mount pinned to the sibling, no hint and
        ``.leji/`` ignored. ``repo`` is a context layer at the top of a git repository of
        its own, ``below`` one a directory below that top, ``plain`` one outside any
        repository, and ``committed`` a repository holding ``.leji/mounts/NOTE.md`` in a
        commit."""
        directory = Path(tempfile.mkdtemp(prefix="host-", dir=self.tmp))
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
                env=self.fixture_env(),
                capture_output=True,
                check=False,
            )
            assert found.returncode != 0, "git finds no repository from the context layer"
        else:
            self.git(top, "init", "-q", "-b", "main")
            # The host's .git is compared byte for byte, and automatic maintenance would
            # write there on its own.
            self.git(top, "config", "maintenance.auto", "false")
            (root / ".gitignore").write_text(".leji/\n", encoding="utf-8")
            if kind == "committed":
                (root / ".leji" / "mounts").mkdir(parents=True)
                (root / ".leji" / "mounts" / "NOTE.md").write_text("a note\n", encoding="utf-8")
                self.git(top, "add", "-f", ".leji/mounts/NOTE.md")
            self.git(top, "add", "-A")
            self.git(top, "commit", "-q", "-m", "host")
        store = root / ".leji" / "mounts" / "store" / sha256_hex(self.identity)
        return Host(dir=directory, top=top, root=root, store=store)

    def others(self, h: Host) -> Others:
        """Repositories beside a host for a variable to name: ``elsewhere``, with one commit
        of its own, and ``mirror``, a clone of the sibling that holds the source's
        commits."""
        elsewhere = h.dir / "elsewhere"
        self.git(h.dir, "init", "-q", "-b", "main", str(elsewhere))
        self.git(elsewhere, "config", "maintenance.auto", "false")
        (elsewhere / "elsewhere.md").write_text("# elsewhere\n", encoding="utf-8")
        self.git(elsewhere, "add", "-A")
        self.git(elsewhere, "commit", "-q", "-m", "elsewhere")
        mirror = h.dir / "mirror"
        self.git(h.dir, "clone", "-q", str(self.sib), str(mirror))
        self.git(mirror, "config", "maintenance.auto", "false")
        return Others(elsewhere=elsewhere, mirror=mirror)

    def with_host_pins(self, h: Host) -> Host:
        """The host holding the source's commits under the witness ref and the pin's
        ref, as earlier releases wrote them."""
        self.git(h.top, "fetch", "-q", str(self.sib), f"+refs/heads/main:{self.witness_ref}")
        self.git(h.top, "update-ref", self.pin_ref, self.pin)
        (h.top / ".git" / "FETCH_HEAD").unlink(missing_ok=True)
        return h

    def declare_submodules(self, h: Host, *paths: str) -> None:
        """``.gitmodules`` at the context layer's root with one entry for the source per
        path."""
        body = "".join(
            f'[submodule "product-{i}"]\n\tpath = {p}\n\turl = {SOURCE}\n'
            for i, p in enumerate(paths)
        )
        (h.root / ".gitmodules").write_text(body, encoding="utf-8")

    def add_submodule(self, h: Host, rel: str) -> None:
        """An initialized submodule of the sibling at ``rel``, added with plain git."""
        self.git(
            h.top, "-c", "protocol.file.allow=always", "submodule", "add", "-q", str(self.sib), rel
        )

    def store_answer(self, store: Path) -> tuple[str | None, bool]:
        """What git, run in the store with no variable set, says of it: whether it is a
        repository of its own, and whether its own objects hold the pin's commit."""
        r = subprocess.run(
            ["git", "rev-parse", "--git-dir"],
            cwd=store if store.is_dir() else self.tmp,
            env=self.fixture_env(),
            capture_output=True,
            text=True,
            check=False,
        )
        if not store.is_dir() or r.returncode != 0:
            return None, False
        own = not (store / "objects" / "info" / "alternates").exists()
        return r.stdout.strip(), own and self.resolves(store, self.pin) == self.pin

    def kinds(self, root: Path) -> list[str | None]:
        found, _ = object_source_candidates(str(root), self.decl(), self.identity)
        return [c.kind for c in found]

    def pin_report(self, root: Path) -> tuple[object, ...]:
        """The status read's pin report: its state, comparison repository, witness
        provenance and reason."""
        try:
            report = mount_status(str(root), manifest_of(root))[0]["pinReport"]
        except Exception as e:  # noqa: BLE001
            return ("error", str(e), None, None)
        assert isinstance(report, dict)
        return (
            report.get("state"),
            report.get("comparisonRepository"),
            report.get("witnessProvenance"),
            report.get("reason"),
        )

    def pin_state(self, root: Path) -> tuple[object, object]:
        """The pin's state and the reason it gives, for a pin no object source holds."""
        state, _, _, reason = self.pin_report(root)
        return state, reason

    def filled(self, h: Host) -> Host:
        """The store filled with no variable set, as a user's earlier run leaves it."""
        with set_env(self.route()):
            got = update_pin_fetch(self, h.root)
        assert got[2] == "up-to-date", "the store is filled with no variable set"
        return h


def manifest_of(root: Path) -> Manifest:
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None, "the fixture has a manifest"
    return manifest


@pytest.fixture
def ctx(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Ctx:
    """Every fixture, configuration file, trace and verification staging lands under a
    temporary root of the test's own, so the leftover check another suite runs at the same
    time never sees them. Every ``GIT_`` variable the run inherited, in any letter case, is
    removed for the test, and every git process of the test runs with no system
    configuration and an empty global file, unless a test gives its own global file for one
    call. A test sets the variables it is about around one call."""
    tmp = Path(os.path.realpath(tmp_path)) / "tmp"
    tmp.mkdir()
    for name in ("TMPDIR", "TEMP", "TMP"):
        monkeypatch.setenv(name, str(tmp))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp))
    for name in list(os.environ):
        if name.upper().startswith("GIT_"):
            monkeypatch.delenv(name, raising=False)
    empty = tmp / "empty.gitconfig"
    empty.write_text("", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(empty))
    return Ctx(tmp, empty)


def update_pin_fetch(ctx: Ctx, root: Path) -> tuple[object, ...]:
    try:
        r = update_pin_run(str(root), manifest_of(root), NAME, fetch=True)
    except Exception as e:  # noqa: BLE001
        return ("error", str(e), None, None, None)
    report = r.pin_report or {}
    return (
        r.action,
        r.reason,
        report.get("state"),
        report.get("comparisonRepository"),
        report.get("witnessProvenance"),
    )


def hydrate_fetch(ctx: Ctx, root: Path) -> tuple[object, ...]:
    try:
        r = hydrate_mounts(str(root), manifest_of(root), fetch=True)
    except Exception as e:  # noqa: BLE001
        return ("error", str(e))
    if r.fatal is not None or not r.outcomes:
        return ("fatal", r.fatal)
    o = r.outcomes[0]
    return o["status"], o.get("objectSource"), o.get("storeFetched"), o.get("detail")


def conformance_reach(ctx: Ctx, root: Path) -> tuple[object, ...]:
    try:
        items = conformance_report(str(root), federation=True).items
    except Exception as e:  # noqa: BLE001
        return ("error", str(e))
    for item in items:
        if item.id == "pin-reachable":
            return item.status, item.detail
    return ()


Writer = Callable[[Ctx, Path], tuple[object, ...]]
#: Each writer by the reference's name, and whether it retains the pin and the witness.
WRITERS: list[tuple[str, Writer, bool]] = [
    ("leji mounts update-pin --fetch", update_pin_fetch, True),
    ("leji mounts hydrate --fetch", hydrate_fetch, True),
    ("leji conformance --federation=verify", conformance_reach, False),
]


def assert_filled(ctx: Ctx, h: Host, retains: bool) -> None:
    """The store as git sees it with no variable set, after a writer's run."""
    assert ctx.store_answer(h.store) == (".", True), (
        "the store is a repository of its own and its own objects hold the pin's commit"
    )
    if retains:
        assert ctx.resolves(h.store, ctx.pin_ref) == ctx.pin, "the pin's ref resolves in the store"
        assert ctx.resolves(h.store, ctx.witness_ref) == ctx.pin, (
            "the witness resolves in the store"
        )


# --- the named repository only --------------------------------------------------------

#: The location variables these tests set, each naming a repository beside the host: the
#: variables, and the repository named.
LOCATIONS: list[tuple[Callable[[Others], dict[str, str]], Callable[[Others], Path]]] = [
    (lambda o: {"GIT_COMMON_DIR": str(o.elsewhere / ".git")}, lambda o: o.elsewhere / ".git"),
    (lambda o: {"GIT_DIR": str(o.elsewhere / ".git")}, lambda o: o.elsewhere / ".git"),
    (
        lambda o: {"GIT_OBJECT_DIRECTORY": str(o.elsewhere / ".git" / "objects")},
        lambda o: o.elsewhere / ".git",
    ),
    (
        lambda o: {"GIT_ALTERNATE_OBJECT_DIRECTORIES": str(o.mirror / ".git" / "objects")},
        lambda o: o.mirror / ".git",
    ),
]


def named_repository_only(ctx: Ctx, location: int, writer: int) -> None:
    variables, named_repo = LOCATIONS[location]
    _, run, retains = WRITERS[writer]
    h = ctx.host()
    o = ctx.others(h)
    named = snapshot(named_repo(o))
    before = snapshot(h.top / ".git")
    with set_env({**ctx.route(), **variables(o)}):
        got = run(ctx, h.root)
    assert snapshot(named_repo(o)) == named, "that repository is unchanged"
    assert snapshot(h.top / ".git") == before, "the host's .git is unchanged"
    assert_filled(ctx, h, retains)
    twin = ctx.host()
    with set_env(ctx.route()):
        plain = run(ctx, twin.root)
    assert got == plain, "the result the same call gives with no variable set"


def test_mounts_git_env_under_an_inherited_git_common_dir_naming_another_repository_s_git_leji_mounts_update_pin_fetch_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 0, 0)


def test_mounts_git_env_under_an_inherited_git_common_dir_naming_another_repository_s_git_leji_mounts_hydrate_fetch_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 0, 1)


def test_mounts_git_env_under_an_inherited_git_common_dir_naming_another_repository_s_git_leji_conformance_federation_verify_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 0, 2)


def test_mounts_git_env_under_an_inherited_git_dir_naming_another_repository_s_git_leji_mounts_update_pin_fetch_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 1, 0)


def test_mounts_git_env_under_an_inherited_git_dir_naming_another_repository_s_git_leji_mounts_hydrate_fetch_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 1, 1)


def test_mounts_git_env_under_an_inherited_git_dir_naming_another_repository_s_git_leji_conformance_federation_verify_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 1, 2)


def test_mounts_git_env_under_an_inherited_git_object_directory_naming_another_repository_s_objects_leji_mounts_update_pin_fetch_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 2, 0)


def test_mounts_git_env_under_an_inherited_git_object_directory_naming_another_repository_s_objects_leji_mounts_hydrate_fetch_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 2, 1)


def test_mounts_git_env_under_an_inherited_git_object_directory_naming_another_repository_s_objects_leji_conformance_federation_verify_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 2, 2)


def test_mounts_git_env_under_an_inherited_git_alternate_object_directories_naming_objects_that_hold_the_source_s_commits_leji_mounts_update_pin_fetch_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 3, 0)


def test_mounts_git_env_under_an_inherited_git_alternate_object_directories_naming_objects_that_hold_the_source_s_commits_leji_mounts_hydrate_fetch_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 3, 1)


def test_mounts_git_env_under_an_inherited_git_alternate_object_directories_naming_objects_that_hold_the_source_s_commits_leji_conformance_federation_verify_fills_the_store_and_leaves_that_repository_as_it_was(
    ctx: Ctx,
) -> None:
    named_repository_only(ctx, 3, 2)


def readers(ctx: Ctx, root: Path) -> dict[str, object]:
    """Every reader a user runs after a fetch, as values that name no path."""
    selection = select_comparison(str(root), ctx.decl(), WITNESS)
    r = hydrate_mounts(str(root), manifest_of(root))
    hydrate: object = (
        r.fatal
        if r.fatal is not None or not r.outcomes
        else (r.outcomes[0]["status"], r.outcomes[0].get("objectSource"))
    )
    return {
        "candidates": ctx.kinds(root),
        "selection": selection.reason
        if selection.reason is not None
        else (selection.comparison_repository, selection.witness_provenance),
        "status": ctx.pin_report(root),
        "hydrate": hydrate,
    }


def readers_read_the_store(ctx: Ctx, location: int) -> None:
    variables, named_repo = LOCATIONS[location]
    h = ctx.filled(ctx.host())
    cache = h.root / ".leji" / "mounts" / "cache"
    if cache.exists():
        for path in sorted(cache.rglob("*"), reverse=True):
            path.rmdir() if path.is_dir() else path.unlink()
        cache.rmdir()
    o = ctx.others(h)
    named = snapshot(named_repo(o))
    with set_env(variables(o)):
        got = readers(ctx, h.root)
    assert got == {
        "candidates": ["store"],
        "selection": ("managed-store", "managed"),
        "status": ("up-to-date", "managed-store", "managed", None),
        "hydrate": ("hydrated", "store"),
    }, "every reader reads the store"
    assert snapshot(named_repo(o)) == named, "that repository is unchanged"


def test_mounts_git_env_under_an_inherited_git_common_dir_naming_another_repository_s_git_the_readers_read_the_store(
    ctx: Ctx,
) -> None:
    readers_read_the_store(ctx, 0)


def test_mounts_git_env_under_an_inherited_git_dir_naming_another_repository_s_git_the_readers_read_the_store(
    ctx: Ctx,
) -> None:
    readers_read_the_store(ctx, 1)


def test_mounts_git_env_under_an_inherited_git_object_directory_naming_another_repository_s_objects_the_readers_read_the_store(
    ctx: Ctx,
) -> None:
    readers_read_the_store(ctx, 2)


def test_mounts_git_env_under_an_inherited_git_alternate_object_directories_naming_objects_that_hold_the_source_s_commits_the_readers_read_the_store(
    ctx: Ctx,
) -> None:
    readers_read_the_store(ctx, 3)


KIND_NAMES = {
    "repo": "a context layer at the top of a git repository",
    "plain": "a context layer outside any repository",
    "committed": "a repository holding .leji/mounts/NOTE.md in a commit",
}
GIT_DIR_VALUES: list[tuple[str, Callable[[Host, Others], str]]] = [
    (".", lambda h, o: "."),
    ('" . "', lambda h, o: " . "),
    ("the store's path", lambda h, o: str(h.store)),
    ("another repository's .git", lambda h, o: str(o.elsewhere / ".git")),
]


def answer_and_retain(ctx: Ctx, h: Host) -> tuple[object, ...]:
    """``tracked_cache_files``' answer, then ``retain_pin_in_store``'s result and the
    store it leaves."""
    answer = tracked_cache_files(str(h.root))
    r = retain_pin_in_store(str(h.root), ctx.decl(), ctx.identity, ctx.pin)
    if not h.store.exists():
        store = "no store"
    elif ctx.resolves(h.store, ctx.pin_ref) == ctx.pin:
        store = "the store holds the pin"
    else:
        store = "a store without the pin"
    retained = ("the store", None) if r.repo == str(h.store) else (r.repo, r.error)
    return answer, retained, store


@pytest.mark.parametrize(
    ("kind", "value"),
    [(kind, value) for kind in ("repo", "plain", "committed") for value in range(4)],
    ids=[
        f"{KIND_NAMES[kind]}, GIT_DIR of {GIT_DIR_VALUES[value][0]}"
        for kind in ("repo", "plain", "committed")
        for value in range(4)
    ],
)
def test_mounts_git_env_under_an_inherited_git_dir_trackedcachefiles_and_retainpininstore_give_in_each_layout_what_they_give_with_none_set(
    ctx: Ctx, kind: str, value: int
) -> None:
    h = ctx.host(kind)
    o = ctx.others(h)
    named = snapshot(o.elsewhere / ".git")
    with set_env({**ctx.route(), "GIT_DIR": GIT_DIR_VALUES[value][1](h, o)}):
        got = answer_and_retain(ctx, h)
    twin = ctx.host(kind)
    with set_env(ctx.route()):
        plain = answer_and_retain(ctx, twin)
    assert got == plain, "the answer and the store with no variable set"
    want = (
        (TrackedAnswer("tracked", ".leji/mounts/NOTE.md"), (None, NOT_INITIALIZED), "no store")
        if kind == "committed"
        else (TrackedAnswer("none"), ("the store", None), "the store holds the pin")
    )
    assert got == want, "the answer and the store"
    assert snapshot(o.elsewhere / ".git") == named, "that repository is unchanged"


#: Further location variables, and the shape git gives a program it starts while it
#: receives a push.
FURTHER: list[Callable[[Others], dict[str, str]]] = [
    lambda o: {"GIT_REFERENCE_BACKEND": f"files://{(o.elsewhere / '.git').as_posix()}"},
    lambda o: {"GIT_NAMESPACE": "leji-test"},
    lambda o: {
        "GIT_DIR": ".",
        "GIT_OBJECT_DIRECTORY": str(o.elsewhere / ".git" / "objects" / "incoming"),
        "GIT_ALTERNATE_OBJECT_DIRECTORIES": str(o.elsewhere / ".git" / "objects"),
    },
]
FURTHER_CELLS = [name for name, _, _ in WRITERS] + ["leji mounts status"]


def others_with_incoming(ctx: Ctx, h: Host) -> Others:
    """``others``, with the directory a receiving git would give for its incoming
    objects."""
    o = ctx.others(h)
    (o.elsewhere / ".git" / "objects" / "incoming").mkdir(parents=True, exist_ok=True)
    return o


def further_variables(ctx: Ctx, further: int, cell: int) -> None:
    if cell < len(WRITERS):
        _, run, _ = WRITERS[cell]
        h = ctx.host()
        o = others_with_incoming(ctx, h)
        named = snapshot(o.elsewhere / ".git")
        with set_env({**ctx.route(), **FURTHER[further](o)}):
            got = run(ctx, h.root)
        assert snapshot(o.elsewhere / ".git") == named, "that repository is unchanged"
        twin = ctx.host()
        with set_env(ctx.route()):
            plain = run(ctx, twin.root)
        assert got == plain, "the result the same call gives with no variable set"
        return
    h = ctx.filled(ctx.host())
    o = others_with_incoming(ctx, h)
    named = snapshot(o.elsewhere / ".git")
    with set_env(FURTHER[further](o)):
        got = ctx.pin_report(h.root)
    assert got == ("up-to-date", "managed-store", "managed", None), (
        "the pin is up to date against the store"
    )
    assert snapshot(o.elsewhere / ".git") == named, "that repository is unchanged"


@pytest.mark.parametrize("cell", range(4), ids=FURTHER_CELLS)
def test_mounts_git_env_under_an_inherited_git_reference_backend_naming_another_repository_s_ref_store_the_writers_and_the_status_read_give_what_they_give_with_none(
    ctx: Ctx, cell: int
) -> None:
    further_variables(ctx, 0, cell)


@pytest.mark.parametrize("cell", range(4), ids=FURTHER_CELLS)
def test_mounts_git_env_under_an_inherited_git_namespace_the_writers_and_the_status_read_give_what_they_give_with_none(
    ctx: Ctx, cell: int
) -> None:
    further_variables(ctx, 1, cell)


@pytest.mark.parametrize("cell", range(4), ids=FURTHER_CELLS)
def test_mounts_git_env_under_an_inherited_git_dir_with_git_object_directory_and_git_alternate_object_directories_naming_another_repository_s_objects_the_writers_and_the_status_read_give_what_they_give_with_none(
    ctx: Ctx, cell: int
) -> None:
    further_variables(ctx, 2, cell)


def test_mounts_git_env_under_an_inherited_git_index_file_naming_another_repository_s_index_trackedcachefiles_and_selfprojection_read_the_context_layer_s_own_repository(
    ctx: Ctx,
) -> None:
    h = ctx.host()
    elsewhere = h.dir / "elsewhere-index"
    ctx.git(h.dir, "init", "-q", "-b", "main", str(elsewhere))
    (elsewhere / ".leji" / "mounts").mkdir(parents=True)
    (elsewhere / ".leji" / "mounts" / "NOTE.md").write_text("elsewhere\n", encoding="utf-8")
    ctx.git(elsewhere, "add", "-A")
    ctx.git(elsewhere, "commit", "-q", "-m", "elsewhere")
    named = snapshot(elsewhere / ".git")
    env = {"GIT_INDEX_FILE": str(elsewhere / ".git" / "index")}
    with set_env(env):
        answer = tracked_cache_files(str(h.root))
    assert answer == TrackedAnswer("none"), "the answer is none"
    own = self_projection(str(h.root))
    assert own.state == "ok"
    with set_env(env):
        under = self_projection(str(h.root))
    assert under == own, "the context layer's own commit"
    assert snapshot(elsewhere / ".git") == named, "that repository is unchanged"


SUBMODULE_CELLS: list[tuple[str, Callable[[Host], dict[str, str]]]] = [
    ("GIT_DIR naming the host's .git", lambda h: {"GIT_DIR": str(h.top / ".git")}),
    ("GIT_WORK_TREE=.", lambda h: {"GIT_WORK_TREE": "."}),
    ("GIT_COMMON_DIR naming the host's .git", lambda h: {"GIT_COMMON_DIR": str(h.top / ".git")}),
]


@pytest.mark.parametrize("cell", range(3), ids=[name for name, _ in SUBMODULE_CELLS])
def test_mounts_git_env_an_initialized_submodule_counts_under_an_inherited_git_dir_git_work_tree_or_git_common_dir_as_with_none_set(
    ctx: Ctx, cell: int
) -> None:
    h = ctx.host()
    ctx.add_submodule(h, "vendor/sub")
    ctx.declare_submodules(h, "vendor/sub")
    expected = (ctx.kinds(h.root), ctx.pin_report(h.root))
    assert "submodule" in expected[0], "with no variable set, the submodule counts"
    with set_env(SUBMODULE_CELLS[cell][1](h)):
        got = (ctx.kinds(h.root), ctx.pin_report(h.root))
    assert got == expected, "the candidates and the status with no variable set"
    assert expected[1][:2] == ("up-to-date", "submodule")


def ceiling_state(ctx: Ctx) -> Host:
    """A ceiling at the host's top, the context layer below it, and a linked worktree of
    the host at the declared path, the host holding the source's commits."""
    h = ctx.with_host_pins(ctx.host("below"))
    ctx.git(h.top, "worktree", "add", "-q", "--detach", str(h.root / "vendor" / "product"))
    ctx.declare_submodules(h, "vendor/product")
    return h


def test_mounts_git_env_a_relative_git_dir_that_names_the_host_from_the_declared_path_alone_still_gives_no_submodule(
    ctx: Ctx,
) -> None:
    h = ctx.with_host_pins(ctx.host())
    (h.root / "vendor" / "empty").mkdir(parents=True)
    ctx.declare_submodules(h, "vendor/empty")
    with set_env({"GIT_DIR": "../../.git"}):
        assert "submodule" not in ctx.kinds(h.root), "no submodule candidate"
        assert ctx.pin_state(h.root) == ("unknown", "mount-pin-unavailable")


def test_mounts_git_env_an_inherited_git_ceiling_directories_still_bounds_the_submodule_test_for_a_context_layer_git_finds_in_no_repository(
    ctx: Ctx,
) -> None:
    h = ceiling_state(ctx)
    with set_env({"GIT_CEILING_DIRECTORIES": str(h.top)}):
        assert "submodule" not in ctx.kinds(h.root), "no submodule candidate"
        assert ctx.pin_state(h.root) == ("unknown", "mount-pin-unavailable")


def test_mounts_git_env_ceiling_in_another_case(ctx: Ctx) -> None:
    if not WINDOWS:
        pytest.skip(WINDOWS_ONLY)
    # This test's global file lifts the path limit, which leji's refs under a temporary
    # root pass.
    ctx.empty.write_text("[core]\n\tlongpaths = true\n", encoding="utf-8")
    h = ceiling_state(ctx)
    top = ctx.git(h.top, "rev-parse", "--show-toplevel")
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update({"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": str(ctx.empty)})
    env["Git_Ceiling_Directories"] = top
    r = subprocess.run(
        [sys.executable, "-m", "leji.cli", "mounts", "status", "--json"],
        cwd=h.root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    report = json.loads(r.stdout)["mounts"][0]["pinReport"]
    assert (report["state"], report.get("reason")) == ("unknown", "mount-pin-unavailable")


# --- the kept variables still reach git -----------------------------------------------


def kept_values(ctx: Ctx) -> dict[str, str]:
    """Each kept name with a value that is harmless for a command that contacts no
    remote."""
    exec_path = subprocess.run(
        ["git", "--exec-path"], capture_output=True, text=True, check=True
    ).stdout.strip()
    return {
        "GIT_CEILING_DIRECTORIES": str(ctx.tmp),
        "GIT_DISCOVERY_ACROSS_FILESYSTEM": "0",
        "GIT_EXEC_PATH": exec_path,
        "GIT_SSH": "leji-test-ssh",
        "GIT_SSH_COMMAND": "leji-test-ssh-command",
        "GIT_SSH_VARIANT": "simple",
        "GIT_ASKPASS": "leji-test-askpass",
        "GIT_PROXY_COMMAND": "leji-test-proxy-command",
        "GIT_ALLOW_PROTOCOL": "file:https",
        "GIT_PROTOCOL_FROM_USER": "1",
        "GIT_SSL_NO_VERIFY": "",
        "GIT_SSL_CAINFO": "leji-test-cainfo",
        "GIT_SSL_CAPATH": "leji-test-capath",
        "GIT_SSL_CERT": "leji-test-cert",
        "GIT_SSL_KEY": "leji-test-key",
        "GIT_SSL_CERT_PASSWORD_PROTECTED": "0",
        "GIT_SSL_CERT_TYPE": "PEM",
        "GIT_SSL_KEY_TYPE": "PEM",
        "GIT_SSL_VERSION": "tlsv1.2",
        "GIT_SSL_CIPHER_LIST": "leji-test-ciphers",
        "GIT_HTTP_PROXY_AUTHMETHOD": "anyauth",
        "GIT_PROXY_SSL_CAINFO": "leji-test-proxy-cainfo",
        "GIT_PROXY_SSL_CERT": "leji-test-proxy-cert",
        "GIT_PROXY_SSL_KEY": "leji-test-proxy-key",
        "GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED": "0",
        "GIT_HTTP_USER_AGENT": "leji-test-agent",
        "GIT_HTTP_LOW_SPEED_LIMIT": "1",
        "GIT_HTTP_LOW_SPEED_TIME": "60",
        "GIT_HTTP_MAX_REQUESTS": "2",
        "GIT_HTTP_KEEPALIVE_IDLE": "30",
        "GIT_HTTP_KEEPALIVE_INTERVAL": "5",
        "GIT_HTTP_KEEPALIVE_COUNT": "3",
        "GIT_HTTP_RETRY_AFTER": "1",
        "GIT_HTTP_MAX_RETRIES": "1",
        "GIT_HTTP_MAX_RETRY_TIME": "10",
        "GIT_CURL_FTP_NO_EPSV": "0",
        "GIT_CONFIG_GLOBAL": str(ctx.empty),
        "GIT_CONFIG_SYSTEM": str(ctx.empty),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_COUNT": "1",
        "GIT_TEST_ASSUME_DIFFERENT_OWNER": "0",
    }


#: Names that begin ``GIT_`` and are not kept: the location names, the template, the
#: parent's ``-c`` options, the quarantine, a trace and a name git does not have.
DROPPED_NAMES = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_INDEX_FILE",
    "GIT_NAMESPACE",
    "GIT_REFERENCE_BACKEND",
    "GIT_TEMPLATE_DIR",
    "GIT_CONFIG_PARAMETERS",
    "GIT_QUARANTINE_PATH",
    "GIT_TRACE",
    "GIT_NOT_A_GIT_VARIABLE",
)

WINDOWS_ROWS: list[tuple[str, dict[str, str], dict[str, str], dict[str, str]]] = [
    (
        "a kept name in another letter case",
        {"Git_Ceiling_Directories": "C:\\host"},
        {"GIT_CEILING_DIRECTORIES": "C:\\host"},
        {"Git_Ceiling_Directories": "C:\\host"},
    ),
    (
        "two spellings of a kept name",
        {"git_ceiling_directories": "C:\\first", "GIT_CEILING_DIRECTORIES": "C:\\second"},
        {"GIT_CEILING_DIRECTORIES": "C:\\second"},
        {"git_ceiling_directories": "C:\\first", "GIT_CEILING_DIRECTORIES": "C:\\second"},
    ),
    (
        "a transport name in lower case",
        {"git_ssh_command": "ssh -i key"},
        {"GIT_SSH_COMMAND": "ssh -i key"},
        {"git_ssh_command": "ssh -i key"},
    ),
    (
        "a configuration pair in lower case",
        {"git_config_key_3": "core.x"},
        {"GIT_CONFIG_KEY_3": "core.x"},
        {"git_config_key_3": "core.x"},
    ),
    (
        "a location name in another letter case",
        {"Git_Dir": "C:\\other"},
        {},
        {"Git_Dir": "C:\\other"},
    ),
    (
        "names that do not begin GIT_, and Windows' own drive entry",
        {"Path": "C:\\bin", "=C:": "C:\\work"},
        {"Path": "C:\\bin", "=C:": "C:\\work"},
        {"Path": "C:\\bin", "=C:": "C:\\work"},
    ),
    (
        "a name that does not begin GIT_: __proto__",
        {"__proto__": "value"},
        {"__proto__": "value"},
        {"__proto__": "value"},
    ),
]
TABLE_CELLS = [
    *[
        f"{p}: the kept names and both families, with their values; nothing else that begins GIT_"
        for p in ("linux", "darwin", "win32")
    ],
    *[
        cell
        for name, _, _, _ in WINDOWS_ROWS
        for cell in (f"win32, on a stand-in for its environment: {name}", f"linux: {name}")
    ],
]


@pytest.mark.parametrize("cell", range(len(TABLE_CELLS)), ids=TABLE_CELLS)
def test_mounts_git_env_the_inherited_environment_keeps_each_listed_name_and_drops_every_other_git_name(
    ctx: Ctx, cell: int
) -> None:
    keep = getattr(mounts_module, "_inherited_env_for_git", None)
    assert keep is not None, "the module has the function"
    listed = getattr(mounts_module, "_MOUNTS_KEPT_GIT_ENV", frozenset())
    assert sorted(listed) == sorted(kept_values(ctx)), "the kept list is the 41 names"
    kept = {**kept_values(ctx), "GIT_CONFIG_KEY_12": "alias.x", "GIT_CONFIG_VALUE_12": "!true"}
    passing = {
        "HOME": "/home/leji",
        "PATH": "/usr/bin",
        "SSH_AUTH_SOCK": "/tmp/agent.sock",
        "https_proxy": "http://proxy.invalid:3128",
    }
    if cell < 3:
        given = {
            **kept,
            "GIT_CONFIG_KEY_X": "a",
            "GIT_CONFIG_VALUE_": "b",
            "GIT_CONFIG_KEY_1X": "c",
            **{name: "dropped" for name in DROPPED_NAMES},
            **passing,
        }
        copy = dict(given)
        assert keep(given, cell == 2) == {**kept, **passing}
        assert given == copy, "the input is not changed"
        return
    _, entries, on_windows, elsewhere = WINDOWS_ROWS[(cell - 3) // 2]
    windows = (cell - 3) % 2 == 0
    assert keep(dict(entries), windows) == (on_windows if windows else elsewhere)


@pytest.mark.parametrize(
    "cell",
    range(2),
    ids=[
        "the kept names, with their values, and the resolver's own entries",
        "no dropped name, and no option the parent gave git",
    ],
)
def test_mounts_git_env_every_kept_name_reaches_git_and_no_other_git_name_or_inherited_c_option_does(
    ctx: Ctx, cell: int
) -> None:
    nowhere = Path(tempfile.mkdtemp(prefix="nowhere-", dir=ctx.tmp))
    h = ctx.host()
    o = ctx.others(h)
    kept = {**kept_values(ctx), "GIT_CONFIG_KEY_0": "alias.lejienv", "GIT_CONFIG_VALUE_0": "!env"}
    sentinel = "'leji-test.inherited'='sentinel'"
    dropped = {
        "GIT_DIR": str(o.elsewhere / ".git"),
        "GIT_WORK_TREE": str(o.elsewhere),
        "GIT_COMMON_DIR": str(o.elsewhere / ".git"),
        "GIT_OBJECT_DIRECTORY": str(o.elsewhere / ".git" / "objects"),
        "GIT_ALTERNATE_OBJECT_DIRECTORIES": str(o.mirror / ".git" / "objects"),
        "GIT_INDEX_FILE": str(o.elsewhere / ".git" / "index"),
        "GIT_NAMESPACE": "leji-test",
        "GIT_REFERENCE_BACKEND": "files",
        "GIT_QUARANTINE_PATH": str(ctx.tmp / "quarantine"),
        "GIT_CONFIG_PARAMETERS": sentinel,
    }
    with set_env({**kept, **dropped}):
        r = run_git(["lejienv"], cwd=str(nowhere))
    assert r.ok, f"the alias ran: {r.error}"
    seen: dict[str, str] = {}
    for line in r.stdout.decode("utf-8").split("\n"):
        name, sep, value = line.partition("=")
        if sep and name:
            seen[name] = value.removesuffix("\r")
    if cell == 0:
        for name, value in kept.items():
            assert seen.get(name) == value, name
        for name, value in (
            ("LC_ALL", "C"),
            ("GIT_PAGER", "cat"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_NO_LAZY_FETCH", "1"),
        ):
            assert seen.get(name) == value, name
        return
    print(f"GIT_CONFIG_PARAMETERS in git's child: {seen.get('GIT_CONFIG_PARAMETERS')!r}")
    assert sentinel not in seen.get("GIT_CONFIG_PARAMETERS", ""), "no inherited -c option"
    for name in dropped:
        if name != "GIT_CONFIG_PARAMETERS":
            assert name not in seen, name


def test_mounts_git_env_a_fetch_over_ssh_through_git_ssh_command_still_fills_the_store(
    ctx: Ctx,
) -> None:
    if WINDOWS:
        pytest.skip(POSIX_ONLY)
    h = ctx.host()
    bin_dir = Path(tempfile.mkdtemp(prefix="ssh-", dir=ctx.tmp))
    marker = bin_dir / "ran"
    program = bin_dir / "ssh"
    exec_path = subprocess.run(
        ["git", "--exec-path"], capture_output=True, text=True, check=True
    ).stdout.strip()
    # A stand-in for ssh: it records that it ran and runs the remote command it is handed,
    # which is its last argument, here, with git's own programs on its path.
    program.write_text(
        "\n".join(
            [
                "#!/bin/sh",
                f"echo ran >> '{marker}'",
                'while [ "$#" -gt 1 ]; do shift; done',
                f"PATH='{exec_path}':\"$PATH\"; export PATH",
                'exec sh -c "$1"',
                "",
            ]
        ),
        encoding="utf-8",
    )
    program.chmod(0o755)
    env = {
        **ctx.route(to=f"ssh://leji-test.invalid{ctx.sib}"),
        "GIT_ALLOW_PROTOCOL": "file:ssh",
        "GIT_SSH_VARIANT": "simple",
        "GIT_SSH_COMMAND": str(program),
    }
    with set_env(env):
        r = retain_pin_in_store(str(h.root), ctx.decl(), ctx.identity, ctx.pin)
    assert r.repo == str(h.store), "the store holds the pin"
    assert ctx.resolves(h.store, ctx.pin_ref) == ctx.pin, "the pin's ref resolves in the store"
    assert marker.exists(), "the stand-in ran"


# --- what does not reach git ----------------------------------------------------------


def test_mounts_git_env_a_restrictive_c_option_of_the_git_that_started_the_run_in_git_config_parameters_does_not_apply_to_the_fetch(
    ctx: Ctx,
) -> None:
    # The routing set allows the file transport alone, and GIT_ALLOW_PROTOCOL is not set.
    restriction = (("protocol.allow", "never"), ("protocol.file.allow", "always"))

    def run(root: Path) -> tuple[object, ...]:
        return update_pin_fetch(ctx, root)[:3]

    h = ctx.host()
    with set_env(
        {**ctx.route(restriction), "GIT_CONFIG_PARAMETERS": "'protocol.file.allow'='never'"}
    ):
        got = run(h.root)
    twin = ctx.host()
    with set_env(ctx.route(restriction)):
        plain = run(twin.root)
    assert got == plain, "the result with no variable set"
    assert ctx.resolves(h.store, ctx.pin_ref) == ctx.pin, "the pin's ref resolves in the store"
    assert ctx.resolves(h.store, ctx.witness_ref) == ctx.pin, "the witness resolves in the store"


def test_mounts_git_env_the_store_is_created_from_git_defaults_not_from_an_inherited_git_template_dir(
    ctx: Ctx,
) -> None:
    template = Path(tempfile.mkdtemp(prefix="template-", dir=ctx.tmp))
    (template / "info").mkdir()
    (template / "info" / "template-marker").write_text("from the template\n", encoding="utf-8")
    h = ctx.host()
    with set_env({**ctx.route(), "GIT_TEMPLATE_DIR": str(template)}):
        r = retain_pin_in_store(str(h.root), ctx.decl(), ctx.identity, ctx.pin)
    assert r.repo == str(h.store), "the store holds the pin"
    assert not (h.store / "info" / "template-marker").exists(), (
        "the store holds no file the template held"
    )


def trace_case(ctx: Ctx, writer: int) -> None:
    _, run, _ = WRITERS[writer]
    h = ctx.host()
    trace = h.dir / "trace.json"
    global_file = h.dir / "global.gitconfig"
    quoted = str(trace).replace("\\", "\\\\").replace('"', '\\"')
    global_file.write_text(f'[trace2]\n\teventTarget = "{quoted}"\n', encoding="utf-8")
    with set_env({**ctx.route(), "GIT_CONFIG_GLOBAL": str(global_file), "GIT_TRACE2_EVENT": "0"}):
        run(ctx, h.root)
    assert trace.exists() and trace.stat().st_size > 0, "the trace file is written"


def test_mounts_git_env_leji_mounts_update_pin_fetch_writes_the_trace_the_global_configuration_names_under_an_inherited_git_trace2_event_of_0(
    ctx: Ctx,
) -> None:
    trace_case(ctx, 0)


def test_mounts_git_env_leji_mounts_hydrate_fetch_writes_the_trace_the_global_configuration_names_under_an_inherited_git_trace2_event_of_0(
    ctx: Ctx,
) -> None:
    trace_case(ctx, 1)


def test_mounts_git_env_leji_conformance_federation_verify_writes_the_trace_the_global_configuration_names_under_an_inherited_git_trace2_event_of_0(
    ctx: Ctx,
) -> None:
    trace_case(ctx, 2)


# --- unchanged ------------------------------------------------------------------------


def unchanged(ctx: Ctx, writer: int) -> None:
    _, run, retains = WRITERS[writer]
    h = ctx.host()
    before = snapshot(h.top / ".git")
    with set_env(ctx.route()):
        run(ctx, h.root)
    assert snapshot(h.top / ".git") == before, "the host's .git is unchanged"
    assert_filled(ctx, h, retains)


def test_mounts_git_env_with_no_git_variable_but_the_routing_set_no_system_configuration_and_an_empty_global_file_leji_mounts_update_pin_fetch_fills_the_store_and_leaves_the_host_as_it_was(
    ctx: Ctx,
) -> None:
    unchanged(ctx, 0)


def test_mounts_git_env_with_no_git_variable_but_the_routing_set_no_system_configuration_and_an_empty_global_file_leji_mounts_hydrate_fetch_fills_the_store_and_leaves_the_host_as_it_was(
    ctx: Ctx,
) -> None:
    unchanged(ctx, 1)


def test_mounts_git_env_with_no_git_variable_but_the_routing_set_no_system_configuration_and_an_empty_global_file_leji_conformance_federation_verify_fills_the_store_and_leaves_the_host_as_it_was(
    ctx: Ctx,
) -> None:
    unchanged(ctx, 2)
