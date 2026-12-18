"""The managed store under git's bare-repository policy, mirroring
packages/sdk/test/mounts-store-bare-policy.test.ts.

Git's ``safe.bareRepository=explicit`` makes git refuse a bare repository it finds by
searching from a directory. The managed store under ``.leji/mounts/store/`` is a bare
repository, and every mounts command reaches it with ``git -C <store>``, which is such a
search. The tool lifts that policy on its own commands on the store, and on no other
command, once git has said, without opening any repository, that the store's directory is
itself a git directory. These tests give git the setting through its global configuration,
compare each outcome with the one git's default gives, and read git's own event trace to
see which processes carried the lift.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import tempfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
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
    self_projection,
    sha256_hex,
    verify_projection,
    witness_ref_for,
)
from leji.update_pin import update_pin_run

REPO_ROOT = Path(__file__).resolve().parents[3]
SIBLING_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "product-context"
HOST_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "core-context"

NAME = "acme-product-context"
SOURCE = "https://github.com/acme/product-context"
WITNESS = "refs/heads/main"
EXAMPLE_PIN = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"
LIFT = "safe.bareRepository=all"

NOT_INITIALIZED = "the managed store could not be initialized"
SETTING_UNKNOWN = "the installed git does not know safe.bareRepository, which git 2.38 added"
OWNER_IGNORED = "git ignores its test switch for another owner here"

# The SDK hands the process environment to every git it runs, and these variables change
# which repository git finds. Each test removes them for its own run; a test that needs
# one sets it for its own call.
LOCATION_VARIABLES = ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES")


@contextmanager
def set_env(env: dict[str, str]) -> Iterator[None]:
    """Set ``env`` for one call with monkeypatch and put back what was there."""
    with pytest.MonkeyPatch.context() as mp:
        for name, value in env.items():
            mp.setenv(name, value)
        yield


def snapshot(directory: Path, skip: str | None = None) -> list[str]:
    """Every directory and file under ``directory``, each file by its bytes, leaving out
    the entry ``skip`` at the top."""
    out: list[str] = []

    def walk(current: Path, rel: str) -> None:
        for name in sorted(os.listdir(current)):
            if rel == "" and name == skip:
                continue
            child = current / name
            child_rel = name if rel == "" else f"{rel}/{name}"
            if child.is_symlink():
                out.append(f"{child_rel} -> {os.readlink(child)}")
            elif child.is_dir():
                out.append(f"{child_rel}/")
                walk(child, child_rel)
            else:
                out.append(f"{child_rel} {hashlib.sha256(child.read_bytes()).hexdigest()}")

    walk(directory, "")
    return out


@dataclass
class Layer:
    #: The fixture's own directory, beside the host.
    dir: Path
    #: The host repository's top, or the context layer outside any repository.
    top: Path
    #: The context layer's root.
    root: Path
    #: The managed store's directory under the root.
    store: Path
    #: ``embedded_layer``'s bare repository and its marker file.
    embedded: Path | None = None
    marker: Path | None = None


@dataclass
class Answer:
    ok: bool
    stdout: str
    stderr: str


class Ctx:
    """One test's temporary root, its configuration files, its sibling and the source's
    route. Git reads the setting from its global configuration, as a user who chose it has
    it; the other file is empty, so a run under git's default reads nothing of the
    machine's."""

    def __init__(self, tmp: Path) -> None:
        self.tmp = tmp
        identity = normalize_source(SOURCE)
        assert identity is not None
        self.identity = identity
        self.setting = tmp / "bare-repository-explicit.gitconfig"
        self.setting.write_text("[safe]\n\tbareRepository = explicit\n", encoding="utf-8")
        self.empty = tmp / "empty.gitconfig"
        self.empty.write_text("", encoding="utf-8")
        # The canary: plain git on a bare repository it finds by searching, under each
        # global file, and under git's default with its test switch that makes every
        # repository look owned by another user.
        bare = tmp / "canary.git"
        self.git(tmp, "init", "--bare", "-q", str(bare))

        def ask(**env: str) -> Answer:
            r = subprocess.run(
                ["git", "-C", str(bare), "rev-parse", "--git-dir"],
                env={**self.fixture_env(), **env},
                capture_output=True,
                text=True,
                check=False,
            )
            return Answer(r.returncode == 0, r.stdout, r.stderr)

        self.canary = {
            "setting": ask(GIT_CONFIG_GLOBAL=str(self.setting)),
            "default": ask(GIT_CONFIG_GLOBAL=str(self.empty)),
            "otherOwner": ask(
                GIT_CONFIG_GLOBAL=str(self.empty), GIT_TEST_ASSUME_DIFFERENT_OWNER="1"
            ),
        }
        self.sib = Path("")
        self.pin = ""

    def start(self) -> Ctx:
        """Skipped by name where the installed git does not know the setting; then the
        mounted source: the multi-repo example's product context layer, one commit on
        main."""
        if self.canary["setting"].ok:
            pytest.skip(SETTING_UNKNOWN)
        self.sib = Path(tempfile.mkdtemp(prefix="sib-", dir=self.tmp)) / "sibling"
        copy_tree(SIBLING_EXAMPLE, self.sib)
        self.git(self.sib, "init", "-q", "-b", "main")
        self.git(self.sib, "add", "-A")
        self.git(self.sib, "commit", "-q", "-m", "seed")
        self.pin = self.git(self.sib, "rev-parse", "HEAD")
        return self

    def fixture_env(self) -> dict[str, str]:
        """The environment the fixtures' own git runs in: fixed identities, no system
        configuration, the empty global file, and none of the variables a test sets for
        the SDK's call."""
        env = {
            name: value
            for name, value in os.environ.items()
            if not name.startswith("GIT_CONFIG_")
            and not name.startswith("GIT_TRACE2")
            and name not in LOCATION_VARIABLES
        }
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

    def refs_of(self, repo: Path) -> list[str]:
        out = self.git(repo, "for-each-ref", "--format=%(refname)")
        return [line for line in out.split("\n") if line]

    def store_answer(self, store: Path) -> tuple[str, str]:
        """What git, run in the store under its default, reports: its git directory and
        whether it is bare."""
        return (
            self.git(store, "rev-parse", "--git-dir"),
            self.git(store, "rev-parse", "--is-bare-repository"),
        )

    def later_sibling(self) -> tuple[Path, str, str]:
        """A source with the same context layer at two commits on main, so a pin at the
        first has somewhere to move. It serves a commit by its id although no ref names
        it, which a fetch of that pin by its id needs."""
        directory = Path(tempfile.mkdtemp(prefix="sib2-", dir=self.tmp)) / "sibling"
        copy_tree(SIBLING_EXAMPLE, directory)
        self.git(directory, "init", "-q", "-b", "main")
        self.git(directory, "config", "uploadpack.allowAnySHA1InWant", "true")
        self.git(directory, "add", "-A")
        self.git(directory, "commit", "-q", "-m", "seed")
        first = self.git(directory, "rev-parse", "HEAD")
        (directory / "later.md").write_text("# later\n", encoding="utf-8")
        self.git(directory, "add", "-A")
        self.git(directory, "commit", "-q", "-m", "later")
        return directory, first, self.git(directory, "rev-parse", "HEAD")

    @property
    def pin_ref(self) -> str:
        return pin_ref_for(self.identity, self.pin)

    @property
    def witness_ref(self) -> str:
        return witness_ref_for(self.identity, WITNESS)

    def decl(self) -> MountDecl:
        return MountDecl(name=NAME, source=SOURCE, pin=self.pin, tracking_ref=WITNESS)

    @contextmanager
    def under(
        self, setting: bool, env: dict[str, str] | None = None, sib: Path | None = None
    ) -> Iterator[None]:
        """Git's global configuration the setting's file or the empty one, the declared
        source (a locator no test may reach) routed to a sibling, and ``env`` on top."""
        global_file = self.setting if setting else self.empty
        with set_env(
            {
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": str(global_file),
                "GIT_CONFIG_COUNT": "1",
                "GIT_CONFIG_KEY_0": f"url.{sib or self.sib}.insteadOf",
                "GIT_CONFIG_VALUE_0": SOURCE,
                **(env or {}),
            }
        ):
            yield

    def write_layer(self, root: Path, pin: str) -> None:
        copy_tree(HOST_EXAMPLE, root)
        manifest_path = root / "leji.json"
        manifest_path.write_text(
            manifest_path.read_text(encoding="utf-8").replace(EXAMPLE_PIN, pin, 1),
            encoding="utf-8",
        )

    def commit_host(self, top: Path, message: str) -> None:
        self.git(top, "add", "-A")
        self.git(top, "commit", "-q", "-m", message)

    def layer(self, kind: str, pin: str | None = None) -> Layer:
        """A context layer holding the multi-repo example's host, its mount pinned to
        ``pin`` (the sibling's by default) and no hint. ``repo`` is a context layer at
        the top of a git repository of its own, ``plain`` one outside any repository."""
        directory = Path(tempfile.mkdtemp(prefix="layer-", dir=self.tmp))
        top = directory / "host"
        self.write_layer(top, pin or self.pin)
        if kind == "plain":
            found = subprocess.run(
                ["git", "rev-parse", "--git-dir"],
                cwd=top,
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
            self.commit_host(top, "host")
        store = top / ".leji" / "mounts" / "store" / sha256_hex(self.identity)
        return Layer(dir=directory, top=top, root=top, store=store)

    def hook_to(self, repo: Path, marker: Path) -> None:
        """Writes an executable ``reference-transaction`` script into ``repo`` that
        appends a line to ``marker``. A test that writes one asserts afterwards that
        ``marker`` is absent."""
        (repo / "hooks").mkdir(parents=True, exist_ok=True)
        hook = repo / "hooks" / "reference-transaction"
        hook.write_text(f"#!/bin/sh\necho ran >> '{marker}'\n", encoding="utf-8")
        hook.chmod(0o755)

    def embedded_layer(self) -> Layer:
        """A host with a bare repository ``embedded`` inside its work tree, the case git's
        policy exists for, holding a script that appends to a marker file, and the context
        layer at ``embedded/layer``. Under the setting git refuses the context layer root's
        own lookup, because the search from it ends at that bare repository."""
        directory = Path(tempfile.mkdtemp(prefix="embedded-", dir=self.tmp))
        top = directory / "host"
        top.mkdir()
        self.git(top, "init", "-q", "-b", "main")
        self.git(top, "config", "maintenance.auto", "false")
        embedded = top / "embedded"
        self.git(top, "init", "--bare", "-q", str(embedded))
        marker = directory / "embedded-marker"
        self.hook_to(embedded, marker)
        root = embedded / "layer"
        self.write_layer(root, self.pin)
        self.commit_host(top, "host")
        store = root / ".leji" / "mounts" / "store" / sha256_hex(self.identity)
        return Layer(
            dir=directory, top=top, root=root, store=store, embedded=embedded, marker=marker
        )

    def with_bare_store(self, layer: Layer) -> Layer:
        """A managed store built by plain git, as a writer leaves one: the pin retained by
        its ref and the witness published."""
        layer.store.parent.mkdir(parents=True, exist_ok=True)
        self.git(layer.dir, "init", "--bare", "-q", str(layer.store))
        self.git(
            layer.store,
            "fetch",
            "-q",
            str(self.sib),
            "+refs/heads/main:refs/leji-fixture/pin-objects",
        )
        self.git(layer.store, "update-ref", self.pin_ref, self.pin)
        self.git(layer.store, "update-ref", "-d", "refs/leji-fixture/pin-objects")
        self.git(layer.store, "fetch", "-q", str(self.sib), f"+refs/heads/main:{self.witness_ref}")
        (layer.store / "FETCH_HEAD").unlink(missing_ok=True)
        return layer

    def with_store_directory(self, layer: Layer) -> Path:
        """A store directory under the context layer, holding a bare repository's
        configuration and a script that appends to a marker file. Returns the marker
        file's path."""
        marker = layer.dir / "store-marker"
        layer.store.mkdir(parents=True, exist_ok=True)
        (layer.store / "config").write_text("[core]\n\tbare = true\n", encoding="utf-8")
        self.hook_to(layer.store, marker)
        rel = (layer.root / ".leji" / "mounts").relative_to(layer.top)
        self.git(layer.top, "add", "-f", rel.as_posix())
        self.git(layer.top, "commit", "-q", "-m", "a store directory")
        return marker

    def declare_submodules(self, layer: Layer, *paths: str) -> None:
        """``.gitmodules`` at the context layer's root with one entry for the source per
        path."""
        body = "".join(
            f'[submodule "product-{i}"]\n\tpath = {p}\n\turl = {SOURCE}\n'
            for i, p in enumerate(paths)
        )
        (layer.root / ".gitmodules").write_text(body, encoding="utf-8")

    def add_submodule(self, layer: Layer, rel: str) -> Path:
        """An initialized submodule of the sibling at ``rel``, added with plain git."""
        self.git(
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
            json.dumps({"mounts": {NAME: {"repo": repo.as_posix()}}}) + "\n", encoding="utf-8"
        )

    def kinds(self, root: Path) -> list[str | None]:
        found, _ = object_source_candidates(str(root), self.decl(), self.identity)
        return [c.kind for c in found]


def manifest_of(root: Path) -> Manifest:
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None, "the fixture has a manifest"
    return manifest


def host_git(layer: Layer) -> list[str]:
    return snapshot(layer.top / ".git")


def has_host(layer: Layer) -> bool:
    return (layer.top / ".git").exists()


@pytest.fixture
def ctx(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Ctx:
    """Every fixture, the configuration files, every trace and any verification staging
    land under a temporary root of the test's own, so the leftover check another suite
    runs at the same time never sees them."""
    tmp = Path(os.path.realpath(tmp_path)) / "tmp"
    tmp.mkdir()
    for name in ("TMPDIR", "TEMP", "TMP"):
        monkeypatch.setenv(name, str(tmp))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp))
    for name in LOCATION_VARIABLES:
        monkeypatch.delenv(name, raising=False)
    return Ctx(tmp)


# --- git's event trace ----------------------------------------------------------------


@dataclass
class GitProcess:
    argv: list[str]
    #: Started by git itself, not by the SDK: git gives a child a session id under its
    #: parent's.
    child: bool


@contextmanager
def traced(ctx: Ctx, procs: list[GitProcess]) -> Iterator[None]:
    """Git writes its event trace to a file of its own while the block runs, and every git
    process the run started is read back into ``procs``, with its whole argument list.
    Every traced call runs under the setting's file, and git reads the trace target from
    that global configuration for these commands, since the trace variable does not reach
    them."""
    trace = Path(tempfile.mkdtemp(prefix="trace-", dir=ctx.tmp)) / "trace.json"
    setting = ctx.setting.read_bytes()
    target = str(trace).replace("\\", "\\\\").replace('"', '\\"')
    written = setting + f'[trace2]\n\teventTarget = "{target}"\n'.encode()
    ctx.setting.write_bytes(written)
    try:
        yield
        assert ctx.setting.read_bytes() == written, (
            "the run leaves the configuration file as it was given"
        )
    finally:
        ctx.setting.write_bytes(setting)
    if not trace.exists():
        return
    for line in trace.read_text(encoding="utf-8").split("\n"):
        if line == "":
            continue
        event = json.loads(line)
        if event.get("event") == "start":
            procs.append(GitProcess(list(event.get("argv", [])), "/" in event.get("sid", "")))


def real(p: str) -> str:
    return os.path.realpath(p)


def at(p: GitProcess) -> int:
    return p.argv.index("-C") if "-C" in p.argv else -1


def operand_of(p: GitProcess, root: Path) -> str | None:
    """The directory a process's ``-C`` names, resolved from the context layer's root, or
    None for a process without one."""
    i = at(p)
    if i < 0 or i + 1 >= len(p.argv):
        return None
    return real(os.path.join(str(root), p.argv[i + 1]))


def lifted(p: GitProcess) -> bool:
    """The pair directly after the operand."""
    i = at(p)
    return i >= 0 and p.argv[i + 2 : i + 4] == ["-c", LIFT]


def shape_question(p: GitProcess) -> bool:
    """The question that opens no repository: ``rev-parse --resolve-git-dir .``."""
    i = at(p)
    return i >= 0 and p.argv[i + 2 : i + 5] == ["rev-parse", "--resolve-git-dir", "."]


def subcommand(p: GitProcess) -> str | None:
    """The first word after git's own options."""
    i = 1
    while i < len(p.argv):
        if p.argv[i] in ("-c", "-C"):
            i += 2
            continue
        if not p.argv[i].startswith("-"):
            return p.argv[i]
        i += 1
    return None


@dataclass
class Seen:
    on_store: int = 0
    lifted: int = 0
    shape: int = 0
    operands: set[str] = field(default_factory=set)


def lift_on_the_store_alone(procs: list[GitProcess], root: Path, store: Path) -> Seen:
    """The rule the trace must keep: every process the SDK starts on the store carries
    the lift directly after its operand, or is the question that opens no repository; no
    other process carries the setting at all; and none is ``git config``."""
    store_real = real(str(store))
    seen = Seen()
    for p in procs:
        assert subcommand(p) != "config", f"no process is git config: {' '.join(p.argv)}"
    for p in procs:
        if p.child:
            continue
        operand = operand_of(p, root)
        if operand is not None:
            seen.operands.add(operand)
        if operand == store_real:
            seen.on_store += 1
            if shape_question(p):
                seen.shape += 1
            else:
                assert lifted(p), (
                    f"a process on the store carries the lift after its operand: {' '.join(p.argv)}"
                )
                seen.lifted += 1
        else:
            assert not any("safe.bareRepository" in arg for arg in p.argv), (
                f"a process on anything but the store keeps git's policy: {' '.join(p.argv)}"
            )
    return seen


# --- the canary -----------------------------------------------------------------------


def test_mounts_store_bare_policy_the_canary_git_refuses_a_bare_repository_it_finds_by_searching_under_the_setting_and_not_under_its_default(
    ctx: Ctx,
) -> None:
    if ctx.canary["setting"].ok:
        pytest.skip(SETTING_UNKNOWN)
    assert "safe.bareRepository" in ctx.canary["setting"].stderr, "refused under the setting"
    assert (ctx.canary["default"].ok, ctx.canary["default"].stdout) == (True, ".\n"), (
        "used under the default"
    )


# --- it works under the setting -------------------------------------------------------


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


Writer = Callable[[Ctx, Path], tuple[object, ...]]


def writer_fills(ctx: Ctx, writer: Writer, retains: bool, layout: str) -> None:
    """One writer on one layout under the setting, compared with the same fixture under
    git's default. ``layout`` is ``repo``, ``plain`` or ``bare``: a context layer inside a
    git repository, one outside any, or one inside a git repository with a bare store."""
    ctx.start()

    def build() -> Layer:
        if layout == "plain":
            return ctx.layer("plain")
        if layout == "bare":
            return ctx.with_bare_store(ctx.layer("repo"))
        return ctx.layer("repo")

    layer = build()
    before = host_git(layer) if has_host(layer) else None
    procs: list[GitProcess] = []
    with traced(ctx, procs), ctx.under(True):
        got = writer(ctx, layer.root)
    twin = build()
    with ctx.under(False):
        by_default = writer(ctx, twin.root)
    assert got == by_default, "the result the same fixture gives under git's default"
    assert ctx.store_answer(layer.store) == (".", "true"), "the store is a bare repository"
    if retains:
        assert ctx.resolves(layer.store, ctx.pin_ref) == ctx.pin, (
            "the pin's ref resolves in the store"
        )
        assert ctx.resolves(layer.store, ctx.witness_ref) == ctx.pin, (
            "the witness resolves in the store"
        )
    if before is not None:
        assert host_git(layer) == before, "the host's .git is unchanged"
    assert lift_on_the_store_alone(procs, layer.root, layer.store).lifted > 0, (
        "the store's commands ran with the lift"
    )


def test_mounts_store_bare_policy_leji_mounts_update_pin_fetch_fills_the_store_in_a_context_layer_inside_a_git_repository_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, update_pin_fetch, True, "repo")


def test_mounts_store_bare_policy_leji_mounts_update_pin_fetch_fills_the_store_in_a_context_layer_outside_any_repository_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, update_pin_fetch, True, "plain")


def test_mounts_store_bare_policy_leji_mounts_update_pin_fetch_fills_the_store_in_a_context_layer_inside_a_git_repository_with_a_bare_store_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, update_pin_fetch, True, "bare")


def test_mounts_store_bare_policy_leji_mounts_hydrate_fetch_fills_the_store_in_a_context_layer_inside_a_git_repository_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, hydrate_fetch, True, "repo")


def test_mounts_store_bare_policy_leji_mounts_hydrate_fetch_fills_the_store_in_a_context_layer_outside_any_repository_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, hydrate_fetch, True, "plain")


def test_mounts_store_bare_policy_leji_mounts_hydrate_fetch_fills_the_store_in_a_context_layer_inside_a_git_repository_with_a_bare_store_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, hydrate_fetch, True, "bare")


def test_mounts_store_bare_policy_leji_conformance_federation_verify_fills_the_store_in_a_context_layer_inside_a_git_repository_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, conformance_reach, False, "repo")


def test_mounts_store_bare_policy_leji_conformance_federation_verify_fills_the_store_in_a_context_layer_outside_any_repository_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, conformance_reach, False, "plain")


def test_mounts_store_bare_policy_leji_conformance_federation_verify_fills_the_store_in_a_context_layer_inside_a_git_repository_with_a_bare_store_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    writer_fills(ctx, conformance_reach, False, "bare")


def readers(ctx: Ctx, root: Path) -> dict[str, object]:
    """Every reader, in the order a user runs them, as values that name no path."""
    manifest = manifest_of(root)
    selection = select_comparison(str(root), ctx.decl(), WITNESS)
    report = mount_status(str(root), manifest)[0]["pinReport"]
    assert isinstance(report, dict)
    hydrated = hydrate_mounts(str(root), manifest).outcomes[0]
    located = locate_mount(str(root), manifest, NAME)
    offline = update_pin_run(str(root), manifest, NAME)
    return {
        "candidates": ctx.kinds(root),
        "selection": selection.reason
        if selection.reason is not None
        else [
            selection.comparison_repository,
            selection.witness_provenance,
            selection.tip_oid,
        ],
        "status": [
            report.get("state"),
            report.get("comparisonRepository"),
            report.get("witnessProvenance"),
        ],
        "hydrate": (hydrated["status"], hydrated.get("objectSource")),
        "verify": verify_projection(str(root), ctx.decl()),
        "locate": (located["present"], located["verified"]),
        "federation": [
            f.message for f in federation_enforcement(str(root), manifest, "available", None)
        ],
        "update_pin": (offline.action, offline.reason),
    }


READER_CELLS = [
    ("objectSourceCandidates: a store candidate", "candidates"),
    ("selectComparison: the managed store and its own witness", "selection"),
    ("mountStatus: up to date", "status"),
    ("hydrateMounts without --fetch: hydrated from the store", "hydrate"),
    ("verifyProjection: verified", "verify"),
    ("locateMount: present and verified", "locate"),
    ("federationEnforcement: no finding", "federation"),
    ("updatePinRun without --fetch: unchanged", "update_pin"),
    ("the trace: the lift on the store alone", "trace"),
]

# The readers run once for all the cells, the first time a cell asks, as the reference's
# cells share one run; each cell keeps its own assertion.
_READERS: dict[str, dict[str, object]] = {}


def readers_run(ctx: Ctx) -> dict[str, dict[str, object]]:
    if not _READERS:
        ctx.start()
        s = ctx.with_bare_store(ctx.layer("repo"))
        procs: list[GitProcess] = []
        with traced(ctx, procs), ctx.under(True):
            got = readers(ctx, s.root)
        twin = ctx.with_bare_store(ctx.layer("repo"))
        with ctx.under(False):
            by_default = readers(ctx, twin.root)
        try:
            lifts: object = lift_on_the_store_alone(procs, s.root, s.store).lifted
        except AssertionError as e:
            lifts = str(e)
        _READERS["got"] = {**got, "trace": lifts}
        _READERS["default"] = {**by_default, "trace": lifts}
        _READERS["want"] = {
            "candidates": ["store"],
            "selection": ["managed-store", "managed", ctx.pin],
            "status": ["up-to-date", "managed-store", "managed"],
            "hydrate": ("hydrated", "store"),
            "verify": True,
            "locate": (True, True),
            "federation": [],
            "update_pin": ("unchanged", None),
        }
    elif ctx.canary["setting"].ok:
        pytest.skip(SETTING_UNKNOWN)
    return _READERS


@pytest.mark.parametrize("key", [key for _, key in READER_CELLS], ids=[n for n, _ in READER_CELLS])
def test_mounts_store_bare_policy_every_reader_reads_a_store_that_is_there_as_under_git_s_default(
    ctx: Ctx, key: str
) -> None:
    run = readers_run(ctx)
    got = run["got"][key]
    if key == "trace":
        assert isinstance(got, int) and got > 0, got
        return
    assert got == run["want"][key]
    assert got == run["default"][key], "as under git's default"


# --- the protection holds elsewhere ---------------------------------------------------


def test_mounts_store_bare_policy_the_lift_is_on_the_store_s_commands_alone_beside_a_hint_a_submodule_and_the_host_s_own_repository_and_no_configuration_is_changed(
    ctx: Ctx,
) -> None:
    ctx.start()
    setting_before = ctx.setting.read_bytes()
    s = ctx.with_bare_store(ctx.layer("repo"))
    checkout = s.dir / "hint"
    ctx.git(s.dir, "clone", "-q", str(ctx.sib), str(checkout))
    ctx.hint(s, checkout)
    sub = ctx.add_submodule(s, "vendor/sub")
    ctx.declare_submodules(s, "vendor/sub")
    procs: list[GitProcess] = []
    with traced(ctx, procs), ctx.under(True):
        for writer in (update_pin_fetch, hydrate_fetch, conformance_reach):
            writer(ctx, s.root)
        readers(ctx, s.root)
        self_projection(str(s.root))
    seen = lift_on_the_store_alone(procs, s.root, s.store)
    assert seen.lifted > 0, "the store's commands ran with the lift"
    for what, directory in (
        ("the hint", checkout),
        ("the submodule", sub),
        ("the host's own repository", s.root),
    ):
        assert real(str(directory)) in seen.operands, f"git ran on {what}"
    assert ctx.setting.read_bytes() == setting_before, "the configuration file is unchanged"


def test_mounts_store_bare_policy_a_hint_naming_a_bare_repository_keeps_git_s_policy(
    ctx: Ctx,
) -> None:
    ctx.start()
    g = ctx.layer("repo")
    bare_hint = g.dir / "hint.git"
    ctx.git(g.dir, "clone", "-q", "--bare", str(ctx.sib), str(bare_hint))
    ctx.hint(g, bare_hint)
    with ctx.under(True):
        assert ctx.kinds(g.root) == [], (
            "under the setting git refuses the hint, so it is no candidate"
        )
        report = mount_status(str(g.root), manifest_of(g.root))[0]["pinReport"]
    assert isinstance(report, dict)
    assert (report["state"], report.get("reason")) == ("unknown", "mount-pin-unavailable")
    with ctx.under(False):
        assert ctx.kinds(g.root) == ["hint"], "under git's default the hint is a candidate"


def test_mounts_store_bare_policy_no_lifted_search_starts_outside_a_git_directory_inside_an_embedded_bare_repository(
    ctx: Ctx,
) -> None:
    ctx.start()
    e = ctx.embedded_layer()
    assert e.embedded is not None and e.marker is not None
    e.store.mkdir(parents=True)
    embedded_before = snapshot(e.embedded, "layer")
    read: list[GitProcess] = []
    with traced(ctx, read), ctx.under(True):
        found, ambiguous = object_source_candidates(str(e.root), ctx.decl(), ctx.identity)
    assert (found, ambiguous) == ([], False), "the empty store directory is no store"
    on_store = [p for p in read if not p.child and operand_of(p, e.root) == real(str(e.store))]
    assert len(on_store) == 1, "the reader starts one process on the store"
    assert not lifted(on_store[0]), "and it does not lift the policy"
    write: list[GitProcess] = []
    with traced(ctx, write), ctx.under(True):
        r = retain_pin_in_store(str(e.root), ctx.decl(), ctx.identity, ctx.pin)
    assert (r.repo, r.error) == (str(e.store), None), "the writer fills the store"
    assert ctx.resolves(e.store, ctx.pin_ref) == ctx.pin, "the pin's ref resolves in the store"
    lift_on_the_store_alone(write, e.root, e.store)
    assert snapshot(e.embedded, "layer") == embedded_before, (
        "the embedded repository's files are unchanged"
    )
    assert not e.marker.exists(), "the embedded repository's marker file is absent"


def test_mounts_store_bare_policy_git_s_ownership_check_stays_under_the_setting_as_under_its_default(
    ctx: Ctx,
) -> None:
    ctx.start()
    if ctx.canary["otherOwner"].ok:
        pytest.skip(OWNER_IGNORED)
    p = ctx.layer("plain")
    p.store.parent.mkdir(parents=True, exist_ok=True)
    ctx.git(p.dir, "init", "--bare", "-q", str(p.store))
    ctx.git(p.store, "fetch", "-q", str(ctx.sib), "+refs/heads/main:refs/leji-fixture/objects")
    (p.store / "FETCH_HEAD").unlink(missing_ok=True)
    other_owner = {"GIT_TEST_ASSUME_DIFFERENT_OWNER": "1"}

    def run(setting: bool) -> tuple[object, ...]:
        with ctx.under(setting, other_owner):
            kinds = ctx.kinds(p.root)
            r = retain_pin_in_store(str(p.root), ctx.decl(), ctx.identity, ctx.pin)
        return kinds, r.repo, r.error

    got = run(True)
    assert got[0] == [], "no store candidate"
    assert got[1:] == (None, NOT_INITIALIZED), "refused"
    assert got == run(False), "as under git's default"
    assert ctx.resolves(p.store, ctx.pin_ref) is None, "the store holds no pin's ref"
    with ctx.under(False):
        assert ctx.kinds(p.root) == ["store"], (
            "under git's default, the same store owned by this user is used"
        )


STORE_DIRECTORY_CELLS = [
    ("a context layer inside a git repository", "repo"),
    ("a context layer inside a bare repository embedded in the host", "embedded"),
]


@pytest.mark.parametrize(
    "layout",
    [layout for _, layout in STORE_DIRECTORY_CELLS],
    ids=[n for n, _ in STORE_DIRECTORY_CELLS],
)
def test_mounts_store_bare_policy_a_store_directory_holding_a_bare_repository_s_configuration_and_a_script_the_writers_give_the_initialization_detail_the_directory_is_not_initialized_and_no_marker_file_is_written(
    ctx: Ctx, layout: str
) -> None:
    ctx.start()
    if layout == "repo":
        layer = ctx.layer("repo")
        markers = [ctx.with_store_directory(layer)]
    else:
        layer = ctx.embedded_layer()
        assert layer.marker is not None
        markers = [ctx.with_store_directory(layer), layer.marker]
    with ctx.under(True):
        r = retain_pin_in_store(str(layer.root), ctx.decl(), ctx.identity, ctx.pin)
        reach = check_pin_reachability(str(layer.root), ctx.decl())
    assert (r.repo, r.error) == (None, NOT_INITIALIZED)
    assert (reach.state, reach.detail) == ("unknown", NOT_INITIALIZED)
    assert not (layer.store / "HEAD").exists(), "the store directory was not initialized"
    for marker in markers:
        assert not marker.exists(), "the marker file is absent"


def moves_the_pin(ctx: Ctx, to: bool) -> tuple[Layer, list[GitProcess]]:
    """update-pin --fetch, on a context layer whose pin has somewhere to move, under the
    setting and under git's default, with ``--to`` naming the second commit when ``to`` is
    set."""
    ctx.start()
    sib, first, second = ctx.later_sibling()

    def run(root: Path) -> tuple[object, ...]:
        r = update_pin_run(
            str(root), manifest_of(root), NAME, fetch=True, to=second if to else None
        )
        report = r.pin_report or {}
        return r.action, r.reason, r.mount.get("from"), r.mount.get("to"), report.get("state")

    g = ctx.layer("repo", first)
    procs: list[GitProcess] = []
    with traced(ctx, procs), ctx.under(True, sib=sib):
        got = run(g.root)
    twin = ctx.layer("repo", first)
    with ctx.under(False, sib=sib):
        by_default = run(twin.root)
    assert got == by_default, "as under git's default"
    assert (got[0], got[3]) == ("updated", second), "the pin moved"
    lift_on_the_store_alone(procs, g.root, g.store)
    return g, procs


def ran_on_store(procs: list[GitProcess], g: Layer, word: str) -> bool:
    return any(
        not p.child
        and operand_of(p, g.root) == real(str(g.store))
        and subcommand(p) == word
        and lifted(p)
        for p in procs
    )


def test_mounts_store_bare_policy_update_pin_fetch_moves_the_pin_forward_through_the_store_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    g, procs = moves_the_pin(ctx, False)
    assert ran_on_store(procs, g, "merge-base"), "the gate asked the store, with the lift"


def test_mounts_store_bare_policy_update_pin_fetch_to_a_commit_the_store_holds_moves_the_pin_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    g, procs = moves_the_pin(ctx, True)
    for word in ("cat-file", "merge-base"):
        assert ran_on_store(procs, g, word), f"a {word} ran on the store, with the lift"


# --- each store state gives what it gives under git's default -------------------------


@dataclass
class State:
    make: Callable[[Ctx], Layer]
    env: Callable[[Layer], dict[str, str]] = lambda _: {}
    repaired: bool = False
    #: The fetch fills the store it finds there.
    fills: bool = False
    #: A repository the state places inside the store, whose refs are read after the run.
    inner: str | None = None


def state_run(ctx: Ctx, state: State) -> None:
    ctx.start()

    def run(setting: bool) -> dict[str, object]:
        layer = state.make(ctx)
        with ctx.under(setting, state.env(layer)):
            before = ctx.kinds(layer.root)
            r = retain_pin_in_store(str(layer.root), ctx.decl(), ctx.identity, ctx.pin)
            after = ctx.kinds(layer.root)
        return {
            "before": before,
            "retained": ("the store" if r.repo == str(layer.store) else r.repo, r.error),
            "after": after,
            "inner": None if state.inner is None else ctx.refs_of(layer.store / state.inner),
        }

    got = run(True)
    assert got == run(False), "the results git's default gives"
    want = ("the store", None) if state.repaired or state.fills else (None, NOT_INITIALIZED)
    assert got["retained"] == want
    if state.inner is not None:
        assert got["inner"] == [], "the repository inside the store holds no ref"


def bare_store(ctx: Ctx) -> Layer:
    return ctx.with_bare_store(ctx.layer("repo"))


def child_in_store(ctx: Ctx) -> Layer:
    s = bare_store(ctx)
    ctx.git(s.dir, "init", "--bare", "-q", str(s.store / " . "))
    return s


def head_file(ctx: Ctx) -> Layer:
    g = ctx.layer("repo")
    g.store.mkdir(parents=True)
    (g.store / "HEAD").write_text("not a ref\n", encoding="utf-8")
    return g


def non_bare(ctx: Ctx) -> Layer:
    p = ctx.layer("plain")
    p.store.parent.mkdir(parents=True, exist_ok=True)
    ctx.git(p.dir, "clone", "-q", str(ctx.sib), str(p.store))
    return p


def head_removed(ctx: Ctx) -> Layer:
    s = bare_store(ctx)
    (s.store / "HEAD").unlink()
    return s


def git_inside(ctx: Ctx) -> Layer:
    s = bare_store(ctx)
    ctx.git(s.dir, "init", "--bare", "-q", str(s.store / ".git"))
    return s


def test_mounts_store_bare_policy_an_inherited_git_dir_naming_the_store_fetch_fills_the_store_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    state_run(ctx, State(bare_store, lambda layer: {"GIT_DIR": str(layer.store)}, fills=True))


def test_mounts_store_bare_policy_an_inherited_git_dir_of_fetch_fills_the_store_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    state_run(ctx, State(bare_store, lambda _: {"GIT_DIR": "."}, fills=True))


def test_mounts_store_bare_policy_an_inherited_git_dir_of_naming_a_repository_inside_the_store_fetch_fills_the_store_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    state_run(ctx, State(child_in_store, lambda _: {"GIT_DIR": " . "}, fills=True, inner=" . "))


def test_mounts_store_bare_policy_a_head_file_that_is_not_git_s_in_the_store_s_directory_fetch_is_refused_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    state_run(ctx, State(head_file))


def test_mounts_store_bare_policy_a_non_bare_repository_at_the_store_path_outside_any_repository_fetch_is_refused_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    state_run(ctx, State(non_bare))


def test_mounts_store_bare_policy_a_store_whose_head_was_removed_fetch_repairs_the_store_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    state_run(ctx, State(head_removed, repaired=True))


def test_mounts_store_bare_policy_a_git_repository_inside_the_store_fetch_is_refused_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    state_run(ctx, State(git_inside))


def test_mounts_store_bare_policy_an_inherited_git_dir_of_naming_a_repository_inside_the_store_that_holds_the_pin_the_store_is_the_candidate_as_under_git_s_default(
    ctx: Ctx,
) -> None:
    ctx.start()
    s = bare_store(ctx)
    child = s.store / " . "
    ctx.git(s.dir, "init", "--bare", "-q", str(child))
    ctx.git(child, "fetch", "-q", str(ctx.sib), "+refs/heads/main:refs/leji-fixture/pin-objects")
    assert ctx.resolves(child, ctx.pin) == ctx.pin, "the repository inside the store holds the pin"
    for setting in (True, False):
        with ctx.under(setting, {"GIT_DIR": " . "}):
            found, ambiguous = object_source_candidates(
                str(s.root), ctx.decl(), ctx.identity, False
            )
        where = "under the setting" if setting else "under git's default"
        assert ([c.kind for c in found], ambiguous) == (["store"], False), (
            f"the store candidate {where}"
        )
