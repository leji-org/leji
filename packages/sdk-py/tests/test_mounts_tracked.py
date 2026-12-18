"""A store or cache under ``.leji/mounts`` that the repository tracks, or whose tracking
git cannot list, is never read, written or run in; and no hook runs on any git command
the mounts role starts, wherever the hook was put.

Every fixture is a throwaway repository under the test's own temporary directory. The
declared source is rewritten to a local sibling through git's environment configuration
and the transport is limited to ``file``, so nothing reaches a network. A planted hook
appends one line to a marker file beside the fixture.

Mirrors packages/sdk/test/mounts-tracked.test.ts.
"""

from __future__ import annotations

import dataclasses
import functools
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import zlib
from collections.abc import Callable, Iterator
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from helpers.copytree import copy_tree

from leji import mounts
from leji.cli import main
from leji.indexgen import write_index
from leji.manifest import load_manifest

REPO_ROOT = Path(__file__).resolve().parents[3]
SIBLING_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "product-context"
HOST_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "core-context"
WINDOWS = sys.platform == "win32"

MOUNT = "acme-product-context"
SOURCE = "https://github.com/acme/product-context"
PLACEHOLDER_PIN = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"
IDENTITY = mounts.normalize_source(SOURCE) or ""
STORE_KEY = hashlib.sha256(IDENTITY.encode("utf-8")).hexdigest()

#: The values every git process of the role is started with, in order.
ROLE_GIT_PREFIX = [
    "--no-replace-objects",
    "-c",
    "core.hooksPath=/dev/null/?",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "hook.reference-transaction.enabled=false",
    "-c",
    "hook.pre-auto-gc.enabled=false",
]
PATHSPEC_VARIABLES = [
    "GIT_LITERAL_PATHSPECS",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
]

Env = dict[str, "str | None"]


def _first_git_on_path() -> str:
    """The git a stand-in hands its calls on to: the first ``git`` on PATH."""
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        for name in ["git.exe", "git"] if WINDOWS else ["git"]:
            candidate = os.path.join(directory, name)
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
    raise AssertionError("no git on PATH")


REAL_GIT = _first_git_on_path()

_factory: list[pytest.TempPathFactory] = []


def tmpdir(prefix: str) -> str:
    """A fresh directory of the test's own, spelled as the file system resolves it."""
    return os.path.realpath(_factory[0].mktemp(prefix))


@pytest.fixture(autouse=True)
def _git_environment(
    monkeypatch: pytest.MonkeyPatch, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[None]:
    """One git environment for every test: no system or user configuration, a fixed
    identity and fixed dates (so every commit id, pin and cache key is the same on every
    run), and the file transport only. On Windows the user file lifts the path limit,
    which leji's refs under a temporary root pass."""
    _factory[:] = [tmp_path_factory]
    home = tmpdir("leji-mounts-tracked-home-")
    Path(home, "gitconfig").write_text(
        "[core]\n\tlongpaths = true\n" if WINDOWS else "", encoding="utf-8"
    )
    for name in list(os.environ):
        if name.startswith("GIT_"):
            monkeypatch.delenv(name)
    for name, value in {
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.path.join(home, "gitconfig"),
        "GIT_ALLOW_PROTOCOL": "file",
        "GIT_AUTHOR_NAME": "T",
        "GIT_AUTHOR_EMAIL": "t@example.com",
        "GIT_COMMITTER_NAME": "T",
        "GIT_COMMITTER_EMAIL": "t@example.com",
        "GIT_AUTHOR_DATE": "2026-07-01T00:00:00 +0000",
        "GIT_COMMITTER_DATE": "2026-07-01T00:00:00 +0000",
    }.items():
        monkeypatch.setenv(name, value)
    yield


def git(cwd: str, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True, check=True
    ).stdout.strip()


@contextmanager
def with_env(env: Env) -> Iterator[None]:
    """Apply ``env`` to this process, and put every value back after."""
    saved = {name: os.environ.get(name) for name in env}
    for name, value in env.items():
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value
    try:
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def config_env(pairs: list[tuple[str, str]]) -> Env:
    """Git configuration given through the environment, as the role's commands read it."""
    env: Env = {"GIT_CONFIG_COUNT": str(len(pairs))}
    for i, (key, value) in enumerate(pairs):
        env[f"GIT_CONFIG_KEY_{i}"] = key
        env[f"GIT_CONFIG_VALUE_{i}"] = value
    return env


def source_env(sibling: str) -> Env:
    """The declared source, served by the local sibling; submodules may use the file
    transport."""
    return config_env([(f"url.{sibling}.insteadOf", SOURCE), ("protocol.file.allow", "always")])


@dataclass(frozen=True)
class Ran:
    code: int
    stdout: str
    stderr: str


def cli(args: list[str], env: Env | None = None) -> Ran:
    """The CLI in this process, both output streams captured. Standard error is a UTF-8 text
    stream over bytes, as a pipe gives it, and is read back as its decoded text."""
    out = io.StringIO()
    err = io.TextIOWrapper(io.BytesIO(), encoding="utf-8", newline="\n")
    with with_env(env or {}), redirect_stdout(out), redirect_stderr(err):
        code = main(args)
    err.flush()
    return Ran(code, out.getvalue(), err.buffer.getvalue().decode("utf-8"))


# --- The answers the module gives, read through its namespace -------------------

Folds = Callable[[str, str], bool]


def exported(name: str) -> Any:
    value = getattr(mounts, name, None)
    assert callable(value), f"the mounts module exports {name}"
    return value


def raw_answer(root: str, folds: Folds | None = None) -> Any:
    """The module's own answer: none, tracked or unknown."""
    fn: Any = mounts.tracked_cache_files
    answer = fn(root) if folds is None else fn(root, folds)
    assert dataclasses.is_dataclass(answer) and hasattr(answer, "state"), (
        "tracked_cache_files answers none, tracked or unknown"
    )
    return answer


def as_fields(answer: Any) -> dict[str, str]:
    """An answer as a mapping of its set fields."""
    return {k: v for k, v in dataclasses.asdict(answer).items() if v is not None}


def answer_for(root: str, folds: Folds | None = None) -> dict[str, str]:
    return as_fields(raw_answer(root, folds))


def tracked_refusal(p: str) -> str:
    return f"leji: git-tracked files under .leji/mounts/ ({p}); the cache is never committed\n"


def unlisted_refusal(cause: str) -> str:
    return (
        f"leji: could not list git-tracked files under .leji/mounts/ ({cause}); "
        "the cache is never committed\n"
    )


def first_listed(repo: str, spec: str) -> str:
    """The first path git lists under a pathspec, read as the refusal names it."""
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", spec], cwd=repo, capture_output=True, check=True
    ).stdout.decode("utf-8")
    first = out.split("\0")[0]
    assert first != "", f"the fixture tracks something under {spec}"
    return first


# --- Fixtures --------------------------------------------------------------------


def make_sibling(directory: str) -> tuple[str, str]:
    """The multi-repo example's sibling, committed, serving any commit by id."""
    sibling = os.path.join(directory, "sibling")
    copy_tree(SIBLING_EXAMPLE, Path(sibling))
    git(sibling, "init", "-q", "-b", "main")
    git(sibling, "config", "uploadpack.allowAnySHA1InWant", "true")
    git(sibling, "add", "-A")
    git(sibling, "commit", "-q", "-m", "seed")
    return sibling, git(sibling, "rev-parse", "HEAD")


def make_layer(root: str, pin: str, review_after: str | None = None) -> None:
    """The multi-repo example's host at ``root``, pinned to ``pin``, with a current index
    and, given one, the review horizon ``review_after``."""
    copy_tree(HOST_EXAMPLE, Path(root))
    mp = Path(root, "leji.json")
    mp.write_text(mp.read_text(encoding="utf-8").replace(PLACEHOLDER_PIN, pin), encoding="utf-8")
    if review_after is not None:
        doc = Path(root, "docs", "system", "invariants.md")
        before = doc.read_text(encoding="utf-8")
        after = re.sub(r"reviewAfter: [0-9-]+", f"reviewAfter: {review_after}", before, count=1)
        assert after != before, "the host declares a review horizon to move"
        doc.write_text(after, encoding="utf-8")
    manifest = load_manifest(root).manifest
    assert manifest is not None
    write_index(root, manifest)


def hydrate_by_hint(root: str, sibling: str) -> None:
    """Hydrate the cache from a hint that is removed again, so only the cache remains."""
    hint = Path(root, ".leji", "mounts.local.json")
    hint.parent.mkdir(parents=True, exist_ok=True)
    hint.write_text(json.dumps({"mounts": {MOUNT: {"repo": sibling}}}) + "\n", encoding="utf-8")
    manifest = load_manifest(root).manifest
    assert manifest is not None
    r = mounts.hydrate_mounts(root, manifest)
    assert r.outcomes and r.outcomes[0]["status"] == "hydrated", "the fixture hydrates its cache"
    hint.unlink()


def plain_store(root: str, sibling: str, pin: str) -> str:
    """The managed store as ``--fetch`` leaves it, built with plain git."""
    store = os.path.join(root, ".leji", "mounts", "store", STORE_KEY)
    os.makedirs(store, exist_ok=True)
    git(store, "init", "--bare", "-q", store)
    git(store, "fetch", "-q", sibling, "+refs/heads/main:refs/leji-test/pin-objects")
    git(store, "update-ref", mounts.pin_ref_for(IDENTITY, pin), pin)
    git(store, "update-ref", "-d", "refs/leji-test/pin-objects")
    witness = mounts.witness_ref_for(IDENTITY, "refs/heads/main")
    git(store, "fetch", "-q", sibling, f"+refs/heads/main:{witness}")
    Path(store, "FETCH_HEAD").unlink(missing_ok=True)
    shutil.rmtree(os.path.join(store, "hooks"), ignore_errors=True)
    return store


def to_sh(p: str) -> str:
    return p.replace(os.sep, "/")


def marker_program(file: str, marker: str, fail: bool = False) -> str:
    """A program that appends one line to ``marker``. A hook drains what git writes to
    it; a transport program (``fail``) must not, since its input is git's side of the
    conversation, and it exits 1 without answering."""
    os.makedirs(os.path.dirname(file), exist_ok=True)
    body = (
        f"echo ran >> '{to_sh(marker)}'\nexit 1\n"
        if fail
        else f"cat > /dev/null\necho ran >> '{to_sh(marker)}'\n"
    )
    Path(file).write_text(f"#!/bin/sh\n{body}", encoding="utf-8", newline="\n")
    os.chmod(file, 0o755)
    return file


HOOK_CASES = ["hooks directory", "core.hooksPath"]


def plant_hook(store: str, marker: str, hook_case: str) -> None:
    """A ``reference-transaction`` hook in the store's own hooks directory, or in one its
    configuration names."""
    directory = "hooks" if hook_case == "hooks directory" else "custom-hooks"
    marker_program(os.path.join(store, directory, "reference-transaction"), marker)
    if hook_case == "core.hooksPath":
        git(store, "config", "core.hooksPath", directory)


def hook_ran(marker: str) -> bool:
    return os.path.exists(marker)


def commit_all(repo: str, force: list[str]) -> None:
    if not os.path.exists(os.path.join(repo, ".git")):
        git(repo, "init", "-q", "-b", "main")
    git(repo, "add", "-A")
    for f in force:
        git(repo, "add", "-f", f)
    git(repo, "commit", "-q", "-m", "the layer")


@dataclass
class Origin:
    dir: str
    origin: str
    sibling: str
    pin: str
    marker: str
    env: Env


def committed_origin(commit: str, hook_case: str = "hooks directory") -> Origin:
    """A repository that commits its hydrated cache, and its store unless ``commit`` is
    ``cache``, with a hook in the store."""
    directory = tmpdir("leji-mounts-tracked-")
    sibling, pin = make_sibling(directory)
    origin = os.path.join(directory, "origin")
    make_layer(origin, pin)
    hydrate_by_hint(origin, sibling)
    marker = os.path.join(directory, "hook-ran")
    if commit == "store and cache":
        plant_hook(plain_store(origin, sibling, pin), marker, hook_case)
    commit_all(origin, [".leji/mounts"])
    return Origin(directory, origin, sibling, pin, marker, source_env(sibling))


_clones = [0]


def fresh_clone(o: Origin, *flags: str) -> str:
    _clones[0] += 1
    clone = os.path.join(o.dir, f"clone-{_clones[0]}")
    with with_env(o.env):
        git(o.dir, "clone", "-q", *flags, o.origin, clone)
    return clone


@dataclass
class Planted:
    dir: str
    root: str
    sibling: str
    pin: str
    store: str
    marker: str


def planted_layer() -> Planted:
    """A committed layer with nothing under ``.leji/`` tracked, and an untracked store."""
    directory = tmpdir("leji-mounts-tracked-planted-")
    sibling, pin = make_sibling(directory)
    root = os.path.join(directory, "host")
    make_layer(root, pin)
    commit_all(root, [])
    store = plain_store(root, sibling, pin)
    return Planted(directory, root, sibling, pin, store, os.path.join(directory, "hook-ran"))


# --- Recorders -------------------------------------------------------------------


@dataclass
class GitCall:
    cwd: str
    env: list[str]
    args: list[str]


class GitRecorder:
    """A stand-in ``git`` first on PATH that logs each call, its working directory and
    the pathspec variables it was given, then runs the real git. POSIX only."""

    def __init__(self) -> None:
        directory = tmpdir("leji-mounts-tracked-recorder-")
        self.log = os.path.join(directory, "calls.log")
        variables = " ".join(f'"${{{v}-unset}}"' for v in PATHSPEC_VARIABLES)
        script = "\n".join(
            [
                "#!/bin/sh",
                "{",
                "  printf '%s\\037' \"$PWD\"",
                f"  printf '%s,' {variables}",
                "  printf '\\037'",
                '  for a in "$@"; do printf \'%s\\037\' "$a"; done',
                "  printf '\\036'",
                f"}} >> '{self.log}'",
                f"exec '{REAL_GIT}' \"$@\"",
                "",
            ]
        )
        stand_in = os.path.join(directory, "git")
        Path(stand_in).write_text(script, encoding="utf-8")
        os.chmod(stand_in, 0o755)
        self.env: Env = {"PATH": f"{directory}{os.pathsep}{os.environ.get('PATH', '')}"}

    def calls(self) -> list[GitCall]:
        if not os.path.exists(self.log):
            return []
        out: list[GitCall] = []
        for record in Path(self.log).read_text(encoding="utf-8").split("\x1e"):
            if record == "":
                continue
            cwd, env, *args = record.split("\x1f")
            args.pop()
            out.append(GitCall(cwd, env.split(",")[:-1], args))
        return out


def git_target(call: GitCall) -> str:
    """The repository a recorded call ran in: its ``-C`` operand after the role's values."""
    return call.args[call.args.index("-C") + 1] if "-C" in call.args else call.cwd


def is_listing(call: GitCall) -> bool:
    return "ls-files" in call.args


@dataclass
class FsCall:
    fn: str
    path: str
    #: The module and function that made the call.
    by: str


@contextmanager
def record_fs() -> Iterator[list[FsCall]]:
    """Every path this process hands the file system's read and stat calls."""
    calls: list[FsCall] = []
    names = ["lstat", "stat", "listdir", "scandir", "readlink", "access"]
    originals: dict[str, Any] = {name: getattr(os, name) for name in names}
    original_realpath = os.path.realpath

    def note(fn: str, p: object) -> None:
        if isinstance(p, (str, bytes, os.PathLike)):
            frame = sys._getframe(2)
            by = f"{os.path.basename(frame.f_code.co_filename)}:{frame.f_code.co_name}"
            calls.append(FsCall(fn, os.path.abspath(os.fsdecode(p)), by))

    def wrap(fn: str, original: Any) -> Any:
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            note(fn, args[0] if args else kwargs.get("path"))
            return original(*args, **kwargs)

        return wrapper

    for name in names:
        setattr(os, name, wrap(name, originals[name]))
    os.path.realpath = wrap("realpath", original_realpath)
    try:
        yield calls
    finally:
        for name in names:
            setattr(os, name, originals[name])
        os.path.realpath = original_realpath


def is_under(p: str, directory: str) -> bool:
    return p.startswith(directory + os.sep)


def ancestors_of(directory: str) -> list[str]:
    out: list[str] = []
    d = os.path.dirname(directory)
    while True:
        out.append(d)
        if os.path.dirname(d) == d:
            return out
        d = os.path.dirname(d)


def dir_folds(directory: str) -> bool:
    """Whether ``directory`` folds case, asked as the module asks: an entry's swapped
    spelling finds it while the listing does not hold that spelling."""
    probe = os.path.join(directory, "Case-Probe")
    Path(probe).write_text("", encoding="utf-8")
    try:
        return "cASE-pROBE" not in os.listdir(directory) and os.path.exists(
            os.path.join(directory, "cASE-pROBE")
        )
    finally:
        os.remove(probe)


# --- The outcomes ----------------------------------------------------------------


def finding_rules(r: Ran) -> list[str]:
    return [f["rule"] for f in json.loads(r.stdout)["findings"]]


def assert_not_hydrated(root: str, env: Env, label: str, store_detail: bool = True) -> None:
    """``validate``, its availability mode and ``conformance --federation=verify`` treat
    the mount as not hydrated, from outcomes they already have."""
    v = cli(["validate", "--json", "--root", root], env)
    assert v.code == 0, f"{label}: validate exit\n{v.stdout}{v.stderr}"
    assert "mount-unavailable" in finding_rules(v), f"{label}: validate reports mount-unavailable"
    f = cli(["validate", "--federation=available", "--json", "--root", root], env)
    assert f.code == 1, f"{label}: validate --federation=available exit"
    enforcement = next(
        (x for x in json.loads(f.stdout)["findings"] if x["rule"] == "mount-enforcement"), {}
    )
    assert "is not hydrated" in enforcement.get("message", ""), f"{label}: not hydrated"
    c = cli(["conformance", "--federation=verify", "--json", "--root", root], env)
    report = json.loads(c.stdout)
    item = next((i for i in report["items"] if i["id"] == "pin-reachable"), {})
    assert item.get("status") == "unknown", f"{label}: pin-reachable is unknown"
    if store_detail:
        assert "the managed store could not be initialized" in item.get("detail", ""), label
    assert report["verifiedLevel"] != "federated", f"{label}: the federated level is not awarded"


#: The four mounts commands that refuse, with every flag form but ``update-pin --fetch``,
#: which has a test of its own.
REFUSING: list[list[str]] = [
    ["mounts", "status", "--json"],
    ["mounts", "status", "--check-integrity", "--json"],
    ["mounts", "locate", MOUNT, "--json"],
    ["mounts", "update-pin", MOUNT],
    ["mounts", "hydrate"],
    ["mounts", "hydrate", "--fetch"],
]


def assert_refused(root: str, args: list[str], env: Env, refusal: str, label: str) -> None:
    r = cli([*args, "--root", root], env)
    shown = " ".join(args)
    assert r.code == 1, f"{label}: `{shown}` exit\n{r.stdout}{r.stderr}"
    assert r.stderr == refusal, f"{label}: `{shown}` refuses"
    assert r.stdout == "", f"{label}: `{shown}` prints no document"


# --- A committed store and cache, each command in a fresh clone -------------------


def test_mounts_tracked_every_command_refuses_a_committed_store_and_cache() -> None:
    for hook_case in HOOK_CASES:
        o = committed_origin("store and cache", hook_case)
        label = f"the store's {hook_case}"
        for args in REFUSING:
            clone = fresh_clone(o)
            refusal = tracked_refusal(first_listed(clone, ".leji/mounts"))
            assert_refused(clone, args, o.env, refusal, label)
            assert not hook_ran(o.marker), f"{label}: `{' '.join(args)}` runs no hook"
        for check in [
            "validate",
            "validate --federation=available",
            "conformance --federation=verify",
        ]:
            clone = fresh_clone(o)
            assert_not_hydrated(clone, o.env, f"{label}, {check}")
            assert not hook_ran(o.marker), f"{label}: {check} runs no hook"


def test_mounts_tracked_update_pin_fetch_refuses() -> None:
    """The twin of "update-pin --fetch refuses a store the repository tracks"."""
    for hook_case in HOOK_CASES:
        o = committed_origin("store and cache", hook_case)
        clone = fresh_clone(o)
        label = f"the store's {hook_case}"
        refusal = tracked_refusal(first_listed(clone, ".leji/mounts"))
        assert_refused(clone, ["mounts", "update-pin", MOUNT, "--fetch"], o.env, refusal, label)
        assert not hook_ran(o.marker), f"{label}: no hook runs"


def test_mounts_tracked_committed_cache_alone_is_refused_and_is_not_hydration() -> None:
    o = committed_origin("cache")
    for args in [*REFUSING, ["mounts", "update-pin", MOUNT, "--fetch"]]:
        clone = fresh_clone(o)
        refusal = tracked_refusal(first_listed(clone, ".leji/mounts"))
        assert_refused(clone, args, o.env, refusal, "a committed cache")
    assert_not_hydrated(fresh_clone(o), o.env, "a committed cache")


# --- A repository git will not list ----------------------------------------------


def hydrated_layer(in_repository: bool) -> tuple[str, str, Env]:
    """A hydrated layer at ``dir/host``, committed with nothing under ``.leji/`` tracked."""
    directory = tmpdir("leji-mounts-tracked-unlisted-")
    sibling, pin = make_sibling(directory)
    root = os.path.join(directory, "host")
    make_layer(root, pin)
    hydrate_by_hint(root, sibling)
    if in_repository:
        commit_all(root, [])
    return directory, root, source_env(sibling)


def test_mounts_tracked_unlisted_repository_is_refused_with_a_sentence_of_its_own() -> None:
    def another_owner() -> tuple[str, Env]:
        _, root, env = hydrated_layer(True)
        return root, {**env, "GIT_TEST_ASSUME_DIFFERENT_OWNER": "1"}

    def damaged_index() -> tuple[str, Env]:
        _, root, env = hydrated_layer(True)
        with open(os.path.join(root, ".git", "index"), "r+b") as index:
            index.write(b"XXXX")
        return root, env

    def not_a_repository() -> tuple[str, Env]:
        directory, root, env = hydrated_layer(False)
        os.mkdir(os.path.join(root, ".git"))
        return root, {**env, "GIT_CEILING_DIRECTORIES": directory}

    kinds: list[tuple[str, Callable[[], tuple[str, Env]]]] = [
        ("another owner", another_owner),
        ("a damaged index", damaged_index),
        ("a .git that is not a repository", not_a_repository),
    ]
    for name, make in kinds:
        root, env = make()
        refusal = unlisted_refusal("git ls-files exited 128")
        for args in [*REFUSING, ["mounts", "update-pin", MOUNT, "--fetch"]]:
            assert_refused(root, args, env, refusal, name)
        # Another owner's checkout also refuses the local source's upload-pack, so the
        # reachability check stops at the source there.
        assert_not_hydrated(root, env, name, name != "another owner")


@pytest.mark.skipif(WINDOWS, reason="the stand-in git is a POSIX shell script")
def test_mounts_tracked_listing_past_the_limit_or_unfinished_is_unknown_with_its_cause() -> None:
    _, root, _ = hydrated_layer(True)
    refusal = exported("tracked_mounts_refusal")
    cases = [
        ("printed more than 64 MiB", "head -c 67108865 /dev/zero; exit 0"),
        ("did not finish", "kill -KILL $$"),
    ]
    for name, body in cases:
        cause = f"git ls-files {name}"
        directory = tmpdir("leji-mounts-tracked-standin-")
        stand_in = os.path.join(directory, "git")
        Path(stand_in).write_text(
            f'#!/bin/sh\nfor a in "$@"; do if [ "$a" = ls-files ]; then {body}; fi; done\n'
            f"exec '{REAL_GIT}' \"$@\"\n",
            encoding="utf-8",
        )
        os.chmod(stand_in, 0o755)
        with with_env({"PATH": f"{directory}{os.pathsep}{os.environ['PATH']}"}):
            answer = raw_answer(root)
        assert as_fields(answer) == {"state": "unknown", "cause": cause}, name
        assert f"leji: {refusal(root, answer)}\n" == unlisted_refusal(cause), name


def test_mounts_tracked_no_git_answers_none_and_a_committed_cache_is_present_unverified() -> None:
    o = committed_origin("cache")
    clone = fresh_clone(o)
    empty = tmpdir("leji-mounts-tracked-nogit-")
    with with_env({"PATH": empty}):
        assert answer_for(clone) == {"state": "none"}
    r = cli(["mounts", "locate", MOUNT, "--json", "--root", clone], {"PATH": empty})
    located = json.loads(r.stdout)
    assert located["present"] is True
    assert located["verified"] is False
    assert located.get("detail", "").startswith("projection present but not verified")


@pytest.mark.skipif(WINDOWS, reason="the git recorder is a POSIX shell script")
def test_mounts_tracked_no_listing_outside_a_repository_or_below_a_ceiling_above_it() -> None:
    outside = tmpdir("leji-mounts-tracked-outside-")
    _, pin = make_sibling(outside)
    alone = os.path.join(outside, "host")
    make_layer(alone, pin)
    enclosing = tmpdir("leji-mounts-tracked-enclosing-")
    git(enclosing, "init", "-q", "-b", "main")
    below = os.path.join(enclosing, "a", "host")
    make_layer(below, pin)
    for label, root, ceiling in [
        ("outside any repository", alone, outside),
        (
            "below a ceiling between the layer and an enclosing repository",
            below,
            os.path.join(enclosing, "a"),
        ),
    ]:
        recorder = GitRecorder()
        env: Env = {**recorder.env, "GIT_CEILING_DIRECTORIES": ceiling}
        with with_env(env):
            assert answer_for(root) == {"state": "none"}, label
        cli(["mounts", "hydrate", "--json", "--root", root], env)
        cli(["mounts", "status", "--json", "--root", root], env)
        assert [c for c in recorder.calls() if is_listing(c)] == [], f"{label}: no ls-files"


def test_mounts_tracked_ceiling_at_or_inside_the_root_hides_nothing() -> None:
    """A guard on the rule that the search looks at every directory up to the root: git
    never excludes the directory it starts in, so a ceiling there hides nothing."""
    _, root, _ = hydrated_layer(True)
    os.makedirs(os.path.join(root, ".leji", "mounts", "cache"), exist_ok=True)
    Path(root, ".leji", "mounts", "cache", "x").write_text("x\n", encoding="utf-8")
    git(root, "add", "-f", ".leji/mounts/cache/x")
    for ceiling in [root, os.path.join(root, ".leji")]:
        r = cli(["mounts", "hydrate", "--root", root], {"GIT_CEILING_DIRECTORIES": ceiling})
        assert r.code == 1, f"a ceiling at {os.path.relpath(ceiling, root)}"
        assert r.stderr == tracked_refusal(".leji/mounts/cache/x")


def test_mounts_tracked_inherited_literal_pathspecs_hide_no_tracked_file() -> None:
    """A guard: the role writes each pathspec's magic itself, and a variable that would
    have git read that magic as part of the name is not passed on."""
    _, root, _ = hydrated_layer(True)
    os.makedirs(os.path.join(root, ".leji", "mounts", "cache"), exist_ok=True)
    Path(root, ".leji", "mounts", "cache", "x").write_text("x\n", encoding="utf-8")
    git(root, "add", "-f", ".leji/mounts/cache/x")
    r = cli(["mounts", "hydrate", "--root", root], {"GIT_LITERAL_PATHSPECS": "1"})
    assert r.code == 1
    assert r.stderr == tracked_refusal(".leji/mounts/cache/x")


# --- An untracked store carrying a hook ------------------------------------------


@functools.cache
def config_hook_gate() -> str | None:
    """Whether this git runs hooks configuration defines, and whether the event switch
    stops them, measured in a throwaway repository. A case that needs both runs only
    where both hold; otherwise it is skipped with the one that is missing."""
    directory = tmpdir("leji-mounts-tracked-gate-")
    repo = os.path.join(directory, "repo")
    git(directory, "init", "-q", "-b", "main", repo)
    git(repo, "commit", "-q", "--allow-empty", "-m", "seed")
    marker = os.path.join(directory, "ran")
    git(
        repo,
        "config",
        "hook.gate.command",
        to_sh(marker_program(os.path.join(directory, "p"), marker)),
    )
    git(repo, "config", "hook.gate.event", "reference-transaction")
    git(repo, "update-ref", "refs/heads/a", "HEAD")
    runs_them = hook_ran(marker)
    Path(marker).unlink(missing_ok=True)
    git(
        repo, "-c", "hook.reference-transaction.enabled=false", "update-ref", "refs/heads/b", "HEAD"
    )
    switch_stops = not hook_ran(marker)
    if not runs_them:
        return "this git does not run configuration-defined hooks"
    if not switch_stops:
        return "this git runs configuration-defined hooks and has no command-line switch for them"
    return None


def loose_objects_past_auto_gc(store: str) -> None:
    """Loose objects in the store past ``gc.auto=1``, so a fetch's automatic maintenance
    decides to collect garbage and raises ``pre-auto-gc``. Git counts the loose objects
    in one fan-out directory, so the objects are chosen to land there."""
    written = 0
    n = 0
    while written < 3:
        body = f"loose {n}\n".encode()
        n += 1
        raw = f"blob {len(body)}\0".encode() + body
        oid = hashlib.sha1(raw).hexdigest()
        if not oid.startswith("17"):
            continue
        os.makedirs(os.path.join(store, "objects", "17"), exist_ok=True)
        Path(store, "objects", "17", oid[2:]).write_bytes(zlib.compress(raw))
        written += 1


def auto_gc_config(store: str) -> None:
    for key, value in [
        ("maintenance.auto", "true"),
        ("maintenance.strategy", "gc"),
        ("maintenance.autoDetach", "false"),
        ("gc.auto", "1"),
        ("gc.autoDetach", "false"),
    ]:
        git(store, "config", key, value)
    loose_objects_past_auto_gc(store)


def fetch_copy(store: str, sibling: str, values: list[str]) -> None:
    """A plain fetch into a copy of ``store``, with ``values`` ahead of its configuration:
    what the role's fetch would do without the rest of its values."""
    copy = f"{store}-copy"
    shutil.rmtree(copy, ignore_errors=True)
    shutil.copytree(store, copy, symlinks=True)
    subprocess.run(
        [
            "git",
            *values,
            "-C",
            copy,
            "fetch",
            "-q",
            sibling,
            "+refs/heads/main:refs/leji-test/copy",
        ],
        capture_output=True,
        check=True,
    )
    shutil.rmtree(copy, ignore_errors=True)


def _plant_config_reference_transaction(store: str, marker: str, sibling: str) -> None:
    git(store, "config", "hook.leji-test.command", to_sh(marker_program(f"{store}-prog", marker)))
    git(store, "config", "hook.leji-test.event", "reference-transaction")
    # The setup is live: without the switch, this git runs the hook on a fetch.
    fetch_copy(store, sibling, [])
    assert hook_ran(marker), "without the switch, the configuration-defined hook runs on a fetch"
    os.remove(marker)


def _plant_pre_auto_gc_hook(store: str, marker: str, sibling: str) -> None:
    auto_gc_config(store)
    marker_program(os.path.join(store, "hooks", "pre-auto-gc"), marker)
    # The setup raises the event: the hook runs on a plain fetch into a copy.
    fetch_copy(store, sibling, [])
    assert hook_ran(marker), "a fetch's automatic maintenance raises pre-auto-gc in this setup"
    os.remove(marker)


def _plant_config_pre_auto_gc(store: str, marker: str, sibling: str) -> None:
    auto_gc_config(store)
    git(store, "config", "hook.leji-test.command", to_sh(marker_program(f"{store}-prog", marker)))
    git(store, "config", "hook.leji-test.event", "pre-auto-gc")
    # Without this event's own switch, the role's other values do not stop it.
    fetch_copy(store, sibling, [v for v in ROLE_GIT_PREFIX[:-2] if v != "--no-replace-objects"])
    assert hook_ran(marker), "without its switch, the pre-auto-gc hook runs"
    os.remove(marker)


@dataclass
class Planting:
    name: str
    plant: Callable[[str, str, str], None]
    gated: bool = False


def _hook_case_planting(hook_case: str) -> Planting:
    return Planting(
        f"the store's {hook_case}",
        lambda store, marker, _sibling: plant_hook(store, marker, hook_case),
    )


PLANTINGS: list[Planting] = [
    *(_hook_case_planting(hook_case) for hook_case in HOOK_CASES),
    Planting(
        "a reference-transaction hook the store configuration defines",
        _plant_config_reference_transaction,
        gated=True,
    ),
    Planting("a pre-auto-gc hook in the store's hooks directory", _plant_pre_auto_gc_hook),
    Planting(
        "a pre-auto-gc hook the store configuration defines", _plant_config_pre_auto_gc, gated=True
    ),
]


def _check_update_pin(r: Ran) -> None:
    assert r.code == 0, r.stdout + r.stderr


def _check_hydrate(r: Ran) -> None:
    assert r.code == 0, r.stdout + r.stderr
    assert json.loads(r.stdout)["outcomes"][0]["status"] == "hydrated"


def _check_conformance(r: Ran) -> None:
    items = json.loads(r.stdout)["items"]
    assert next(i for i in items if i["id"] == "pin-reachable")["status"] == "pass", r.stdout


#: The three commands that fetch, each succeeding as it does on an untracked store.
FETCHING: list[tuple[list[str], Callable[[Ran], None]]] = [
    (["mounts", "update-pin", MOUNT, "--fetch"], _check_update_pin),
    (["mounts", "hydrate", "--fetch", "--json"], _check_hydrate),
    (["conformance", "--federation=verify", "--json"], _check_conformance),
]


def test_mounts_tracked_untracked_store_hooks(capsys: pytest.CaptureFixture[str]) -> None:
    """The twin of "no hook runs in an untracked store"."""
    for planting in PLANTINGS:
        skip = config_hook_gate() if planting.gated else None
        if skip:
            with capsys.disabled():
                print(f"\nskipped, {planting.name}: {skip}")
            continue
        for args, check in FETCHING:
            p = planted_layer()
            planting.plant(p.store, p.marker, p.sibling)
            r = cli([*args, "--root", p.root], source_env(p.sibling))
            check(r)
            assert not hook_ran(p.marker), f"{planting.name}: `{' '.join(args)}` runs no hook"
    # The hooks path names a place no file can stand under: below a device on POSIX,
    # and through a name Windows does not allow on Windows.
    p = planted_layer()
    anchor = Path(p.store).anchor
    hooks_path = os.path.join(anchor, "dev", "null", "?") if WINDOWS else "/dev/null/?"
    with pytest.raises(OSError):
        os.makedirs(hooks_path, exist_ok=True)
        Path(hooks_path, "reference-transaction").write_text("", encoding="utf-8")
    if WINDOWS and os.environ.get("CI"):
        # Plain `/dev/null` names this ordinary path on Windows, which any user can make.
        plain = os.path.join(anchor, "dev", "null")
        made = not os.path.exists(plain)
        marker_program(os.path.join(plain, "reference-transaction"), p.marker)
        try:
            r = cli(
                ["mounts", "update-pin", MOUNT, "--fetch", "--root", p.root], source_env(p.sibling)
            )
            assert r.code == 0, r.stdout + r.stderr
            assert not hook_ran(p.marker), "a hook where plain /dev/null points does not run"
        finally:
            Path(plain, "reference-transaction").unlink(missing_ok=True)
            if made:
                shutil.rmtree(os.path.join(anchor, "dev"), ignore_errors=True)


def test_mounts_tracked_ext_transport_is_refused() -> None:
    p = planted_layer()
    program = to_sh(marker_program(f"{p.store}-prog", p.marker, True))
    git(p.store, "config", f"url.ext::{program} .insteadOf", SOURCE)
    git(p.store, "config", "protocol.ext.allow", "always")
    # The store's own configuration is the only route to the source: the web and ssh
    # transports are closed, so nothing can reach a network either way.
    env: Env = {
        "GIT_ALLOW_PROTOCOL": None,
        **config_env([("protocol.https.allow", "never"), ("protocol.ssh.allow", "never")]),
    }
    r = cli(["mounts", "hydrate", "--fetch", "--json", "--root", p.root], env)
    assert r.code == 0, r.stdout + r.stderr
    findings = json.loads(r.stdout)["findings"]
    assert [[f["rule"], f.get("detail")] for f in findings] == [
        [
            "mount-witness-refresh-failed",
            "witness: the tracking ref could not be fetched from the source",
        ]
    ]
    assert not hook_ran(p.marker), "the program the ext address names does not run"


# --- The layouts a check from the layer root misses ------------------------------


def move_in_index(repo: str, src: str, dest: str) -> None:
    """Rewrite every index path under ``src`` to begin with ``dest`` instead."""
    listed = subprocess.run(
        ["git", "ls-files", "-s", "-z", "--", src], cwd=repo, capture_output=True, check=True
    ).stdout.decode("utf-8")
    entries = [e for e in listed.split("\0") if e]
    git(repo, "rm", "-r", "-q", "--cached", src)
    info = "".join(e.replace(f"\t{src}/", f"\t{dest}/", 1) + "\0" for e in entries)
    subprocess.run(
        ["git", "update-index", "-z", "--index-info"],
        cwd=repo,
        input=info.encode("utf-8"),
        capture_output=True,
        check=True,
    )


def assert_layout_refused(root: str, o: Origin, named: str, label: str) -> None:
    assert_refused(root, ["mounts", "hydrate"], o.env, tracked_refusal(named), label)
    assert_refused(
        root, ["mounts", "locate", MOUNT, "--json"], o.env, tracked_refusal(named), label
    )
    for args in [["mounts", "update-pin", MOUNT, "--fetch"], ["mounts", "hydrate", "--fetch"]]:
        cli([*args, "--root", root], o.env)
        assert not hook_ran(o.marker), f"{label}: `{' '.join(args)}` runs no hook"


def test_mounts_tracked_case_folded() -> None:
    """The twin of "a tracked path that differs only by case is refused where the
    directory folds case"."""
    o = committed_origin("store and cache")
    if not dir_folds(o.dir):
        pytest.skip("this directory keeps letter case apart")
    move_in_index(o.origin, ".leji/mounts", ".Leji/Mounts")
    git(o.origin, "commit", "-q", "-m", "case")
    # The machine's own `.leji/mounts` exists first, and the checkout writes the tracked
    # case variant into it, so the directory and the index spell it differently.
    clone = fresh_clone(o, "--no-checkout")
    os.makedirs(os.path.join(clone, ".leji", "mounts"), exist_ok=True)
    git(clone, "reset", "-q", "--hard")
    assert ".leji" in os.listdir(clone) and ".Leji" not in os.listdir(clone)
    assert "mounts" in os.listdir(os.path.join(clone, ".leji"))
    named = first_listed(clone, ".Leji/Mounts")
    rest = named[len(".Leji/Mounts/") :].split("/")
    assert os.path.exists(os.path.join(clone, ".leji", "mounts", *rest))
    assert answer_for(clone) == {"state": "tracked", "path": named}
    # The probe is what finds it: answered as a directory that keeps case apart, the
    # same layout reads as nothing tracked.
    assert answer_for(clone, lambda _d, _n: False) == {"state": "none"}
    assert_layout_refused(clone, o, named, "a case-folded path")


def test_mounts_tracked_case_kept_apart() -> None:
    """A guard, the twin of "a case variant beside the machine's own mounts directory
    refuses nothing where case is kept apart": there a tracked `.Leji/Mounts` is another
    directory."""
    o = committed_origin("cache")
    if dir_folds(o.dir):
        pytest.skip("this directory folds letter case")
    move_in_index(o.origin, ".leji/mounts", ".Leji/Mounts")
    git(o.origin, "commit", "-q", "-m", "case")
    assert_plain_pins(fresh_clone(o), o.env, {})


def test_mounts_tracked_inherited_icase_pathspecs_fold_nothing_where_case_is_kept_apart() -> None:
    o = committed_origin("cache")
    if dir_folds(o.dir):
        pytest.skip("this directory folds letter case")
    move_in_index(o.origin, ".leji/mounts", ".Leji/Mounts")
    git(o.origin, "commit", "-q", "-m", "case")
    assert_plain_pins(fresh_clone(o), o.env, {"GIT_ICASE_PATHSPECS": "1"})


@pytest.mark.skipif(WINDOWS, reason="the fixture commits a symbolic link")
def test_mounts_tracked_leji_as_a_tracked_link_is_refused_naming_the_target() -> None:
    directory = tmpdir("leji-mounts-tracked-link-")
    sibling, pin = make_sibling(directory)
    origin = os.path.join(directory, "origin")
    make_layer(origin, pin)
    hydrate_by_hint(origin, sibling)
    marker = os.path.join(directory, "hook-ran")
    plant_hook(plain_store(origin, sibling, pin), marker, "hooks directory")
    os.rename(os.path.join(origin, ".leji"), os.path.join(origin, "inner"))
    os.symlink("inner", os.path.join(origin, ".leji"))
    commit_all(origin, ["inner/mounts", ".leji"])
    o = Origin(directory, origin, sibling, pin, marker, source_env(sibling))
    clone = fresh_clone(o)
    assert_layout_refused(clone, o, first_listed(clone, "inner/mounts"), "a link inside the root")


def test_mounts_tracked_layer_root_shaped_as_a_bare_repository_is_refused() -> None:
    directory = tmpdir("leji-mounts-tracked-shaped-")
    sibling, pin = make_sibling(directory)
    origin = os.path.join(directory, "origin")
    layer = os.path.join(origin, "layer")
    make_layer(layer, pin)
    hydrate_by_hint(layer, sibling)
    marker = os.path.join(directory, "hook-ran")
    plant_hook(plain_store(layer, sibling, pin), marker, "hooks directory")
    os.mkdir(os.path.join(layer, "objects"))
    os.mkdir(os.path.join(layer, "refs"))
    Path(layer, "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    Path(layer, "objects", "keep").write_text("", encoding="utf-8")
    Path(layer, "refs", "keep").write_text("", encoding="utf-8")
    commit_all(origin, ["layer/.leji/mounts"])
    o = Origin(directory, origin, sibling, pin, marker, source_env(sibling))
    clone = fresh_clone(o)
    named = first_listed(clone, "layer/.leji/mounts")[len("layer/") :]
    assert_layout_refused(os.path.join(clone, "layer"), o, named, "a shaped layer root")


def test_mounts_tracked_submodule_at_leji_that_tracks_the_files_is_refused() -> None:
    directory = tmpdir("leji-mounts-tracked-submodule-")
    sibling, pin = make_sibling(directory)
    origin = os.path.join(directory, "origin")
    make_layer(origin, pin)
    hydrate_by_hint(origin, sibling)
    marker = os.path.join(directory, "hook-ran")
    plant_hook(plain_store(origin, sibling, pin), marker, "hooks directory")
    inner = os.path.join(directory, "leji-dir")
    os.rename(os.path.join(origin, ".leji"), inner)
    commit_all(inner, ["mounts"])
    env = source_env(sibling)
    git(origin, "init", "-q", "-b", "main")
    with with_env(env):
        git(origin, "submodule", "add", "-q", inner, ".leji")
    commit_all(origin, [])
    o = Origin(directory, origin, sibling, pin, marker, env)
    clone = fresh_clone(o, "--recurse-submodules")
    named = f".leji/{first_listed(os.path.join(clone, '.leji'), 'mounts')}"
    assert_layout_refused(clone, o, named, "a submodule at .leji")


def test_mounts_tracked_name_outside_ascii_is_named_as_it_is() -> None:
    _, root, _ = hydrated_layer(True)
    name = "x-\u00e9.txt"
    os.makedirs(os.path.join(root, ".leji", "mounts"), exist_ok=True)
    Path(root, ".leji", "mounts", name).write_text("x\n", encoding="utf-8")
    git(root, "add", "-f", f".leji/mounts/{name}")
    r = cli(["mounts", "hydrate", "--root", root])
    assert r.code == 1
    assert r.stderr == tracked_refusal(f".leji/mounts/{name}")


def test_the_error_line_of_a_refused_mounts_command_a_tracked_file_name_holding_control_characters_prints_them_as_escapes() -> (
    None
):
    # U+007F and U+009B, and U+001B with them where the platform accepts it in a name.
    for name, shown in (
        ("x-\x7f\x9b.txt", "x-\\u007f\\u009b.txt"),
        ("x-\x1b\x7f\x9b.txt", "x-\\u001b\\u007f\\u009b.txt"),
    ):
        _, root, _ = hydrated_layer(True)
        os.makedirs(os.path.join(root, ".leji", "mounts"), exist_ok=True)
        try:
            Path(root, ".leji", "mounts", name).write_text("x\n", encoding="utf-8")
        except OSError:
            continue
        git(root, "add", "-f", f".leji/mounts/{name}")
        for args in (
            ["mounts", "status"],
            ["mounts", "locate", "x"],
            ["mounts", "update-pin", "x"],
            ["mounts", "hydrate"],
        ):
            r = cli([*args, "--root", root])
            assert r.code == 1, args
            assert r.stderr == tracked_refusal(f".leji/mounts/{shown}"), args
            assert not re.search(r"[\x00-\x09\x0b-\x1f\x7f-\x9f]", r.stderr), args
            assert r.stdout == "", args


@pytest.mark.skipif(WINDOWS, reason="a name that is not UTF-8 is a POSIX file name")
def test_mounts_tracked_store_under_a_name_that_is_not_utf8_is_tracked() -> None:
    """A listed path is compared as the file system holds the name, because the path it is
    compared with is built from the file system's own names. Only the path shown is
    decoded, with replacement, so that it is always text."""
    host = os.path.join(tmpdir("leji-mounts-tracked-bytes-"), "host")
    os.makedirs(host)
    inner = os.fsencode(host) + b"/x\xff"
    try:
        os.mkdir(inner)
    except OSError as e:
        pytest.skip(f"this file system refuses a name that is not UTF-8: {e.strerror}")
    os.makedirs(inner + b"/mounts/store/k")
    Path(os.fsdecode(inner + b"/mounts/store/k/HEAD")).write_text("x\n", encoding="utf-8")
    os.symlink(b"x\xff", os.fsencode(host) + b"/.leji")
    git(host, "init", "-q", "-b", "main")
    subprocess.run(
        ["git", "add", "-f", "--", b"x\xff/mounts/store/k/HEAD", ".leji"],
        cwd=host,
        capture_output=True,
        check=True,
    )
    shown = "x\N{REPLACEMENT CHARACTER}/mounts/store/k/HEAD"
    assert answer_for(host) == {"state": "tracked", "path": shown}


# --- The search stays inside what the walk accepted -------------------------------


def repo_with(directory: str, files: dict[str, str], links: dict[str, str] | None = None) -> None:
    links = links or {}
    os.makedirs(directory, exist_ok=True)
    git(directory, "init", "-q", "-b", "main")
    for rel, body in files.items():
        os.makedirs(os.path.dirname(os.path.join(directory, rel)), exist_ok=True)
        Path(directory, rel).write_text(body, encoding="utf-8")
    for rel, target in links.items():
        os.makedirs(os.path.dirname(os.path.join(directory, rel)), exist_ok=True)
        os.symlink(target, os.path.join(directory, rel))
    for rel in [*files, *links]:
        git(directory, "add", "-f", rel)
    git(directory, "commit", "-q", "--allow-empty", "-m", "seed")


@dataclass
class Containment:
    name: str
    #: Lays the fixture out under the directory; returns the layer root.
    make: Callable[[str], str]
    answer: dict[str, str]
    #: Directories inside the root whose ``.git`` entry may be looked at.
    git_entries_inside: Callable[[str], list[str]]
    #: Paths no file-system call may name, nor anything beneath them.
    never: Callable[[str, str], list[str]]
    #: Where git may run.
    git_runs_in: Callable[[str, str], list[str]]


def _link_out(d: str) -> str:
    repo_with(os.path.join(d, "outside"), {"mounts/cache/x": "x\n"})
    repo_with(os.path.join(d, "host"), {}, {".leji": "../outside"})
    return os.path.join(d, "host")


def _link_loop(d: str) -> str:
    repo_with(os.path.join(d, "host"), {}, {".leji": ".leji"})
    return os.path.join(d, "host")


def _link_inside(d: str) -> str:
    repo_with(os.path.join(d, "host"), {"inner/mounts/cache/x": "x\n"}, {".leji": "inner"})
    return os.path.join(d, "host")


def _submodule(d: str) -> str:
    repo_with(os.path.join(d, "sub"), {"mounts/cache/x": "x\n"})
    repo_with(os.path.join(d, "host"), {})
    with with_env(config_env([("protocol.file.allow", "always")])):
        git(os.path.join(d, "host"), "submodule", "add", "-q", os.path.join(d, "sub"), ".leji")
    return os.path.join(d, "host")


def _root_links(d: str) -> str:
    repo_with(os.path.join(d, "host"), {}, {".leji": ".", "mounts": "."})
    return os.path.join(d, "host")


def _root_links_below_top(d: str) -> str:
    repo_with(os.path.join(d, "top"), {"other/x": "x\n"}, {"sub/.leji": ".", "sub/mounts": "."})
    return os.path.join(d, "top", "sub")


def _untracked_root_links_below_top(d: str) -> str:
    repo_with(os.path.join(d, "top"), {"other/x": "x\n"})
    os.mkdir(os.path.join(d, "top", "sub"))
    os.symlink(".", os.path.join(d, "top", "sub", ".leji"))
    os.symlink(".", os.path.join(d, "top", "sub", "mounts"))
    return os.path.join(d, "top", "sub")


CONTAINMENT: list[Containment] = [
    Containment(
        ".leji a link out of the root, to a repository tracking mounts/",
        _link_out,
        {"state": "none"},
        lambda root: [root],
        lambda root, d: [os.path.join(root, ".leji"), os.path.join(d, "outside")],
        lambda root, _d: [root],
    ),
    Containment(
        ".leji a link loop",
        _link_loop,
        {"state": "none"},
        lambda root: [root],
        lambda root, _d: [os.path.join(root, ".leji")],
        lambda root, _d: [root],
    ),
    Containment(
        ".leji a link inside the root",
        _link_inside,
        {"state": "tracked", "path": "inner/mounts/cache/x"},
        lambda root: [root, os.path.join(root, "inner")],
        lambda root, _d: [os.path.join(root, ".leji")],
        lambda root, _d: [root],
    ),
    Containment(
        "a submodule at .leji",
        _submodule,
        {"state": "tracked", "path": ".leji/mounts/cache/x"},
        lambda root: [root, os.path.join(root, ".leji")],
        lambda _root, d: [os.path.join(d, "sub")],
        lambda root, _d: [os.path.join(root, ".leji")],
    ),
    Containment(
        ".leji and mounts links that name the root itself",
        _root_links,
        {"state": "tracked", "path": ".leji"},
        lambda root: [root],
        lambda _root, _d: [],
        lambda root, _d: [root],
    ),
    Containment(
        "the same links in a layer below its repository top, tracked there",
        _root_links_below_top,
        {"state": "tracked", "path": ".leji"},
        lambda root: [root],
        lambda _root, _d: [],
        lambda root, _d: [os.path.dirname(root)],
    ),
    Containment(
        "the same links, untracked, below a top that tracks a file outside the layer",
        _untracked_root_links_below_top,
        {"state": "none"},
        lambda root: [root],
        lambda _root, _d: [],
        lambda root, _d: [os.path.dirname(root)],
    ),
]


@pytest.mark.skipif(
    WINDOWS, reason="the fixtures commit symbolic links and the git recorder is a POSIX script"
)
def test_mounts_tracked_search_stays_inside_what_the_containment_walk_accepted() -> None:
    for c in CONTAINMENT:
        directory = tmpdir("leji-mounts-tracked-contain-")
        root = c.make(directory)
        recorder = GitRecorder()
        with with_env(recorder.env), record_fs() as calls:
            result = answer_for(root)
        assert result == c.answer, c.name
        assert calls, f"{c.name}: the recorder saw the module's calls"
        for call in calls:
            for barred in c.never(root, directory):
                assert not is_under(call.path, barred), f"{c.name}: beneath {barred} ({call})"
                if not barred.startswith(root + os.sep):
                    assert call.path != barred, f"{c.name}: {call} is not looked at"
        # The one exception, the host's own repository: a `.git` entry is looked for in
        # the root's own ancestors, which are the machine's directories.
        allowed = {*c.git_entries_inside(root), *ancestors_of(root)}
        for call in calls:
            if os.path.basename(call.path) == ".git":
                assert os.path.dirname(call.path) in allowed, f"{c.name}: {call} is not allowed"
        # A directory above the root is listed by the case probe only on the path down
        # from a repository top above it; the containment module also lists the root's
        # own ancestors when it resolves the root, as the machine holds them.
        top = c.git_runs_in(root, directory)[0]
        above = ancestors_of(root)
        for call in calls:
            if call.fn not in ("listdir", "scandir") or call.path not in above:
                continue
            if call.by.startswith("mounts.py:"):
                assert top != root and (call.path == top or is_under(call.path, top)), (
                    f"{c.name}: {call.path}, above the root, is not listed"
                )
            else:
                assert call.by.startswith("fsx.py:"), f"{c.name}: {call} lists above the root"
        listings = [call for call in recorder.calls() if is_listing(call)]
        assert len(listings) == 1, f"{c.name}: one listing"
        assert git_target(listings[0]) in c.git_runs_in(root, directory), (
            f"{c.name}: git runs in {git_target(listings[0])}"
        )


# --- Folding, then filtering -----------------------------------------------------


def test_mounts_tracked_listed_path_is_kept_only_where_each_differing_component_folds() -> None:
    kept = exported("kept_by_fold")
    q = ["sub", ".leji", "mounts"]
    assert kept("Sub/.leji/mounts/cache/x", q, [False, True, True]) is False, (
        "a variant above the folding role directory"
    )
    assert kept("sub/.Leji/mounts/cache/x", q, [False, True, True]) is True, (
        "a variant at a folding directory"
    )
    assert kept("sub/.leji/mounts/Cache/X", q, [False, False, False]) is True, (
        "a variant below the role directory"
    )
    assert kept("sub/.leji/Mounts/cache/x", q, [False, False, False]) is False, (
        "no folding directory"
    )
    assert kept("sub/.leji/mounts/cache/x", q, [False, False, False]) is True, "the exact path"
    assert kept("SUB/.LEJI/MOUNTS/cache/x", q, [True, True, True]) is True, "every one folding"


def test_mounts_tracked_where_only_some_directories_fold_only_below_one_is_refused() -> None:
    forms: list[tuple[str, list[str], str, dict[str, str]]] = [
        # `Sub` is held by the top, which keeps case apart.
        (
            "Sub/.leji/mounts/cache/x",
            ["sub", "sub/.leji"],
            "at the root and .leji",
            {"state": "none"},
        ),
        # A guard: `.Leji` is held by the root and `Mounts` by `.leji`, and both fold.
        (
            "sub/.Leji/Mounts/cache/x",
            ["sub", "sub/.leji"],
            "at the root and .leji",
            {"state": "tracked", "path": ".Leji/Mounts/cache/x"},
        ),
        # A guard: `Mounts` is held by `.leji`, which folds.
        (
            "sub/.leji/Mounts/cache/x",
            ["sub/.leji"],
            "at .leji",
            {"state": "tracked", "path": ".leji/Mounts/cache/x"},
        ),
        # `.Leji` is held by the root, which keeps case apart.
        ("sub/.Leji/mounts/cache/x", ["sub/.leji"], "at .leji", {"state": "none"}),
    ]
    for listed, folding, label, expected in forms:
        top = tmpdir("leji-mounts-tracked-mixed-")
        git(top, "init", "-q", "-b", "main")
        os.mkdir(os.path.join(top, "sub"))
        blob = subprocess.run(
            ["git", "hash-object", "-w", "--stdin"],
            cwd=top,
            input=b"x\n",
            capture_output=True,
            check=True,
        ).stdout.decode("utf-8")
        git(top, "update-index", "--add", "--cacheinfo", f"100644,{blob.strip()},{listed}")
        folding_dirs = {os.path.join(top, *d.split("/")) for d in folding}
        answer = answer_for(os.path.join(top, "sub"), lambda d, _n, dirs=folding_dirs: d in dirs)
        assert answer == expected, f"{listed}, folding {label}"


# --- The module, called directly -------------------------------------------------


@pytest.mark.skipif(WINDOWS, reason="the git recorder is a POSIX shell script")
def test_mounts_tracked_every_reader_and_writer_gives_its_outcome_for_files_not_there() -> None:
    o = committed_origin("store and cache")
    root = fresh_clone(o)
    manifest = load_manifest(root).manifest
    assert manifest is not None
    declared = manifest["federation"]["mounts"][0]
    mount = mounts.MountDecl(
        name=declared["name"],
        source=declared["source"],
        pin=declared["pin"],
        tracking_ref=declared.get("trackingRef"),
    )
    store = os.path.join(root, ".leji", "mounts", "store", STORE_KEY)
    recorder = GitRecorder()
    with with_env({**recorder.env, **o.env}):
        rows = mounts.mount_status(root, manifest, check_integrity=True)
        assert rows[0]["present"] is False
        assert rows[0]["verified"] is None
        assert rows[0]["pinReport"]["reason"] == "mount-pin-unavailable"  # type: ignore[index]
        located = mounts.locate_mount(root, manifest, MOUNT)
        assert located["present"] is False
        assert located["path"] is None
        assert mounts.verify_projection(root, mount) is False
        selection = mounts.select_comparison(root, mount, "refs/heads/main")
        assert selection == mounts.ComparisonSelection(reason="mount-pin-unavailable")
        assert mounts.object_source_candidates(root, mount, IDENTITY) == ([], False)
        retained = mounts.retain_pin_in_store(root, mount, IDENTITY, o.pin)
        assert retained == mounts.FetchResult(
            repo=None, error="the managed store could not be initialized"
        )
        assert mounts.check_pin_reachability(root, mount) == mounts.ReachabilityResult(
            state="unknown",
            witness_ref="refs/heads/main",
            detail="the managed store could not be initialized",
        )
    for call in recorder.calls():
        target = git_target(call)
        assert target != store and not is_under(target, store), (
            f"no git runs in the tracked store: {' '.join(call.args)}"
        )
    # Asked once per operation: three mounts, one listing.
    three = {
        **manifest,
        "federation": {"mounts": [{**declared, "name": name} for name in ["a", "b", "c"]]},
    }
    counted = GitRecorder()
    with with_env(counted.env):
        mounts.mount_status(root, three)  # type: ignore[arg-type]
    assert len([c for c in counted.calls() if is_listing(c)]) == 1


@pytest.mark.skipif(WINDOWS, reason="the git recorder is a POSIX shell script")
def test_mounts_tracked_every_role_git_starts_with_the_role_values_and_no_pathspec_variables() -> (
    None
):
    recorder = GitRecorder()
    inherited: Env = dict.fromkeys(PATHSPEC_VARIABLES, "1")
    plain_run({**recorder.env, **inherited})
    # The role's runner is the one that starts git with `--no-replace-objects`; the host
    # repository's own queries are another module's.
    calls = [c for c in recorder.calls() if c.args[:1] == ["--no-replace-objects"]]
    assert len(calls) > 10, "the plain run starts the role git"
    for act in ["ls-files", "fetch", "update-ref", "merge-base"]:
        assert any(act in c.args for c in calls), f"the run covers `git {act}`"
    for call in calls:
        assert call.args[: len(ROLE_GIT_PREFIX)] == ROLE_GIT_PREFIX, " ".join(call.args)
        assert call.env == ["unset", "unset", "unset", "unset"], " ".join(call.args)


def test_mounts_tracked_pathspec_variable_in_any_spelling_is_removed_on_windows() -> None:
    without = exported("without_pathspec_variables")
    inherited = {
        "git_literal_pathspecs": "1",
        "Git_Icase_Pathspecs": "1",
        "GIT_GLOB_PATHSPECS": "1",
        "Path": "p",
    }
    assert without(inherited, "win32") == {"Path": "p"}, "Windows reads a name without its case"
    assert without(inherited, "linux") == {
        "git_literal_pathspecs": "1",
        "Git_Icase_Pathspecs": "1",
        "Path": "p",
    }, "elsewhere a name in another case is another variable, which git does not read"


def test_mounts_tracked_inherited_allow_protocol_reaches_git_without_ext(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Git reads this list in place of the protocol configuration, so an `ext` entry in it
    # would reopen the transport the role's values close. What git would be started with
    # is read where the runner starts it, and no git runs.
    reached: list[str | None] = []

    def run(argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        reached.append(kwargs["env"].get("GIT_ALLOW_PROTOCOL"))
        return subprocess.CompletedProcess(argv, 0, b"", b"")

    monkeypatch.setattr(subprocess, "run", run)
    for inherited in ["file:ext:https", "ext"]:
        with with_env({"GIT_ALLOW_PROTOCOL": inherited}):
            mounts.run_git(["version"])
    assert reached == ["file:https", ""], (
        "the other entries stay in order, and a list of ext alone allows nothing"
    )


# --- A layer whose mounts directory the machine made ----------------------------

#: Every command, in order, on a clone whose store and cache the first one makes.
PLAIN_COMMANDS: list[list[str]] = [
    ["mounts", "hydrate", "--fetch", "--json"],
    ["mounts", "status", "--json"],
    ["mounts", "status", "--check-integrity", "--json"],
    ["mounts", "locate", MOUNT, "--json"],
    ["mounts", "update-pin", MOUNT, "--json"],
    ["mounts", "update-pin", MOUNT, "--fetch", "--json"],
    ["mounts", "hydrate", "--json"],
    ["validate", "--json"],
    ["validate", "--federation=available", "--json"],
    ["conformance", "--federation=verify", "--json"],
]

_TIME = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z")
_EXPIRED = re.compile(r"(\d+ horizon\(s\) declared, )\d+( expired)")


def plain_clone(review_after: str | None = None) -> tuple[str, Env]:
    """A plain clone of the committed host, given one with the review horizon
    ``review_after``, and the variables that serve its source."""
    directory = tmpdir("leji-mounts-tracked-plain-")
    sibling, pin = make_sibling(directory)
    origin = os.path.join(directory, "origin")
    make_layer(origin, pin, review_after)
    commit_all(origin, [])
    root = os.path.join(directory, "clone")
    git(directory, "clone", "-q", origin, root)
    return root, source_env(sibling)


def plain_run(extra: Env, root: str | None = None, env: Env | None = None) -> dict[str, Ran]:
    """The plain clone and the outputs of every command on it, with the per-run root, the
    times and the count of passed review horizons written as placeholders."""
    source_vars = env or {}
    if root is None:
        root, source_vars = plain_clone()
    held = root

    def scrub(s: str) -> str:
        return _EXPIRED.sub(r"\1<EXPIRED>\2", _TIME.sub("<TIME>", s.replace(held, "<ROOT>")))

    out: dict[str, Ran] = {}
    for args in PLAIN_COMMANDS:
        r = cli([*args, "--root", root], {**source_vars, **extra})
        out[" ".join(args)] = Ran(r.code, scrub(r.stdout), scrub(r.stderr))
    return out


def assert_plain_pins(root: str | None, env: Env | None, extra: Env) -> None:
    got = plain_run(extra, root, env)
    assert list(got) == list(PLAIN_PINS)
    for command, ran in got.items():
        assert ran == PLAIN_PINS[command], command


def test_mounts_tracked_machine_made_mounts_directory_gives_every_pinned_outcome() -> None:
    """A guard: a layer whose mounts directory the machine made gives every pinned
    outcome."""
    assert_plain_pins(None, None, {})


def test_mounts_tracked_a_review_horizon_that_has_passed_changes_no_pinned_outcome() -> None:
    root, env = plain_clone("2020-01-01")
    assert_plain_pins(root, env, {})


#: Each command's exit and output on the plain clone: the outcomes the guard leaves as
#: they are.
PLAIN_PINS: dict[str, Ran] = {
    "mounts hydrate --fetch --json": Ran(
        code=0,
        stdout='{\n  "command": "mounts hydrate",\n  "ok": true,\n  "outcomes": [\n    {\n      "name": "acme-product-context",\n      "status": "hydrated",\n      "cacheKey": "0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68",\n      "objectSource": "store",\n      "storeFetched": true\n    }\n  ],\n  "findings": []\n}\n',
        stderr="",
    ),
    "mounts status --json": Ran(
        code=0,
        stdout='{\n  "command": "mounts status",\n  "mounts": [\n    {\n      "name": "acme-product-context",\n      "sourceIdentity": "https://github.com/acme/product-context",\n      "pin": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n      "trackingRef": "refs/heads/main",\n      "present": true,\n      "verified": null,\n      "pinReport": {\n        "state": "up-to-date",\n        "behind": 0,\n        "ahead": 0,\n        "comparedRef": "refs/heads/main",\n        "comparisonRepository": "managed-store",\n        "witnessProvenance": "managed",\n        "ancestryComplete": true,\n        "observedAt": "<TIME>"\n      }\n    }\n  ],\n  "findings": []\n}\n',
        stderr="",
    ),
    "mounts status --check-integrity --json": Ran(
        code=0,
        stdout='{\n  "command": "mounts status",\n  "mounts": [\n    {\n      "name": "acme-product-context",\n      "sourceIdentity": "https://github.com/acme/product-context",\n      "pin": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n      "trackingRef": "refs/heads/main",\n      "present": true,\n      "verified": true,\n      "pinReport": {\n        "state": "up-to-date",\n        "behind": 0,\n        "ahead": 0,\n        "comparedRef": "refs/heads/main",\n        "comparisonRepository": "managed-store",\n        "witnessProvenance": "managed",\n        "ancestryComplete": true,\n        "observedAt": "<TIME>"\n      }\n    }\n  ],\n  "findings": []\n}\n',
        stderr="",
    ),
    "mounts locate acme-product-context --json": Ran(
        code=0,
        stdout='{\n  "command": "mounts locate",\n  "name": "acme-product-context",\n  "sourceIdentity": "https://github.com/acme/product-context",\n  "pin": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n  "present": true,\n  "verified": true,\n  "path": "<ROOT>/.leji/mounts/cache/0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68/projection"\n}\n',
        stderr="",
    ),
    "mounts update-pin acme-product-context --json": Ran(
        code=0,
        stdout='{\n  "command": "mounts update-pin",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  },\n  "mount": {\n    "name": "acme-product-context",\n    "sourceIdentity": "https://github.com/acme/product-context",\n    "trackingRef": "refs/heads/main",\n    "from": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n    "to": "320b0d9ba09c517b35975ae431fbd32847dfd023"\n  },\n  "pinReport": {\n    "state": "up-to-date",\n    "behind": 0,\n    "ahead": 0,\n    "comparedRef": "refs/heads/main",\n    "comparisonRepository": "managed-store",\n    "witnessProvenance": "managed",\n    "ancestryComplete": true,\n    "observedAt": "<TIME>"\n  },\n  "action": "unchanged",\n  "override": false\n}\n',
        stderr="",
    ),
    "mounts update-pin acme-product-context --fetch --json": Ran(
        code=0,
        stdout='{\n  "command": "mounts update-pin",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  },\n  "mount": {\n    "name": "acme-product-context",\n    "sourceIdentity": "https://github.com/acme/product-context",\n    "trackingRef": "refs/heads/main",\n    "from": "320b0d9ba09c517b35975ae431fbd32847dfd023",\n    "to": "320b0d9ba09c517b35975ae431fbd32847dfd023"\n  },\n  "pinReport": {\n    "state": "up-to-date",\n    "behind": 0,\n    "ahead": 0,\n    "comparedRef": "refs/heads/main",\n    "comparisonRepository": "managed-store",\n    "witnessProvenance": "managed",\n    "ancestryComplete": true,\n    "observedAt": "<TIME>"\n  },\n  "action": "unchanged",\n  "override": false\n}\n',
        stderr="",
    ),
    "mounts hydrate --json": Ran(
        code=0,
        stdout='{\n  "command": "mounts hydrate",\n  "ok": true,\n  "outcomes": [\n    {\n      "name": "acme-product-context",\n      "status": "cached",\n      "cacheKey": "0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68"\n    }\n  ],\n  "findings": []\n}\n',
        stderr="",
    ),
    "validate --json": Ran(
        code=0,
        stdout='{\n  "command": "validate",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  }\n}\n',
        stderr="",
    ),
    "validate --federation=available --json": Ran(
        code=0,
        stdout='{\n  "command": "validate --federation=available",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  }\n}\n',
        stderr="",
    ),
    "conformance --federation=verify --json": Ran(
        code=0,
        stdout='{\n  "command": "conformance",\n  "ok": true,\n  "findings": [],\n  "summary": {\n    "errors": 0,\n    "warnings": 0\n  },\n  "claimedLevel": "federated",\n  "verifiedLevel": "federated",\n  "processAttested": 4,\n  "items": [\n    {\n      "id": "manifest-valid",\n      "level": "core",\n      "description": "leji.json at the repository root, valid against the manifest schema",\n      "status": "pass"\n    },\n    {\n      "id": "git",\n      "level": "core",\n      "description": "the context layer lives in a git repository, versioned with the work it describes",\n      "status": "pass"\n    },\n    {\n      "id": "boot-profile",\n      "level": "core",\n      "description": "a boot profile at the declared path covering identity, loading, and posture",\n      "status": "pass"\n    },\n    {\n      "id": "categories",\n      "level": "core",\n      "description": "at least domain or system mapped and populated with at least one intent document, plus decisions with a real record",\n      "status": "pass"\n    },\n    {\n      "id": "owner",\n      "level": "core",\n      "description": "a named primary owner",\n      "status": "pass"\n    },\n    {\n      "id": "vendor-redirects",\n      "level": "core",\n      "description": "vendor entrypoint files, if present, redirect to the boot profile",\n      "status": "pass"\n    },\n    {\n      "id": "index-current",\n      "level": "indexed",\n      "description": "a generated context index, current with the tree",\n      "status": "pass"\n    },\n    {\n      "id": "changelog",\n      "level": "indexed",\n      "description": "a machine-readable changelog; layer changes append entries",\n      "status": "pass"\n    },\n    {\n      "id": "review-gate",\n      "level": "governed",\n      "description": "layer changes ride the repository\'s review gate; people approve",\n      "status": "manual"\n    },\n    {\n      "id": "agent-profiles",\n      "level": "governed",\n      "description": "agent profiles (at least a core profile) valid against the profile schema",\n      "status": "pass"\n    },\n    {\n      "id": "ci-validates",\n      "level": "governed",\n      "description": "CI validates the surface: manifest, index currency, changelog discipline, profiles",\n      "status": "manual"\n    },\n    {\n      "id": "freshness-declared",\n      "level": "governed",\n      "description": "freshness horizons are declared and checked (report-only is acceptable)",\n      "status": "pass",\n      "detail": "1 horizon(s) declared, <EXPIRED> expired"\n    },\n    {\n      "id": "consumed-externally",\n      "level": "federated",\n      "description": "the context layer is consumed by at least one other repository as a pinned mount",\n      "status": "manual"\n    },\n    {\n      "id": "stale-pin-reporting",\n      "level": "federated",\n      "description": "stale-pin reporting is in place",\n      "status": "manual"\n    },\n    {\n      "id": "sibling-mounts",\n      "level": "federated",\n      "description": "sibling layers are declared as pinned mounts: a normalized source and a full commit pin, ownership intact",\n      "status": "pass"\n    },\n    {\n      "id": "pin-reachable",\n      "level": "federated",\n      "description": "each mount\'s pin is reachable from an advertised ref of its source",\n      "status": "pass"\n    },\n    {\n      "id": "mount-routing",\n      "level": "federated",\n      "description": "each mount carries routing metadata: categories, plus topics or requiredWhen",\n      "status": "pass"\n    },\n    {\n      "id": "mount-discovery",\n      "level": "federated",\n      "description": "the boot profile carries a mount-surfacing block entry for every declared sibling, and the generated index carries the `mounts` routing array (enforced by index currency); what each sibling carries and when to read it are authored task language, whose fidelity to the declaration is the team\'s to attest",\n      "status": "pass"\n    }\n  ]\n}\n',
        stderr="",
    ),
}
