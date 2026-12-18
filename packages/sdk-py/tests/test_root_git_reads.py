"""A root spelled ``x/../repo``, where ``x`` is a link to ``other/deep``, names ``repo`` when
its ``..`` is cleaned first and ``other/repo`` when the operating system follows ``x`` first.
The context layer is read at the cleaned spelling, so every git read a command makes for its
root has to judge that directory too: run with the spelling, each command gives what it gives
with ``--root repo``, with each of the two candidates in turn the only repository. The same
holds for a ``..`` after a name the operating system cannot pass through (one that is
missing, a regular file, or a directory that cannot be searched), where git could not enter
the spelling at all. Spellings that name one directory either way keep their own reading.

Every command runs in process from the directory that holds both candidates, on a tree of
its own, so one run never sees another's writes.

Mirrors packages/sdk/test/root-git-reads.test.ts.
"""

from __future__ import annotations

import datetime as dt
import errno
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import gitutil
from leji.cli import main
from leji.mounts import cache_key_for, normalize_source

WIN = sys.platform == "win32"
DATE = "2020-01-02"
SOURCE = "https://github.com/acme/product-context"
PIN = "0123456789abcdef0123456789abcdef01234567"
FIXTURE = Path(__file__).resolve().parents[3] / "fixtures" / "valid-badge-indexed"

#: Fixed identity and dates, and no configuration from the machine.
GIT_ENV = {
    "GIT_AUTHOR_NAME": "Leji Fixtures",
    "GIT_AUTHOR_EMAIL": "fixtures@leji.org",
    "GIT_COMMITTER_NAME": "Leji Fixtures",
    "GIT_COMMITTER_EMAIL": "fixtures@leji.org",
    "GIT_AUTHOR_DATE": f"{DATE}T00:00:00Z",
    "GIT_COMMITTER_DATE": f"{DATE}T00:00:00Z",
    "GIT_CONFIG_NOSYSTEM": "1",
}

#: The variables that could point git at another repository.
UNSET = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE")

#: The candidates that are git repositories.
ARRANGED = {
    "repo": "only repo is a repository",
    "other": "only other/repo is a repository",
    "both": "both are repositories",
}


@dataclass
class Tree:
    T: Path
    repo: Path
    other: Path
    config: Path


@dataclass
class Run:
    code: int
    out: str
    err: str
    #: Every file under ``repo``, ``.git`` aside, by its path from ``repo``.
    files: dict[str, str]
    #: The dates the run could have taken for today.
    todays: list[str]


@dataclass
class Row:
    name: str
    argv: Callable[[str], list[str]]
    #: The literal result for ``--root repo``; ``repository`` says whether ``repo`` is one.
    expect: Callable[[Run, Tree, bool], None]
    #: The candidates hold one file of their own instead of the fixture.
    one_file: bool = False
    #: Run on every candidate before the repositories commit.
    prepare: Callable[[Path, str, bool], None] | None = None
    #: Run on every candidate after the repositories commit.
    after: Callable[[Tree, Path, str, bool], None] | None = None
    #: The standard output as the two runs are compared, where another row pins a part of it.
    compared: Callable[[str], str] | None = None


def isolation(tree: Tree) -> dict[str, str]:
    """The environment of every run and every git call that builds a tree: the identity, an
    empty global configuration, and a ceiling at the tree, so a candidate that is no
    repository reads as none wherever the temporary directory sits."""
    return {
        **GIT_ENV,
        "GIT_CONFIG_GLOBAL": str(tree.config),
        "GIT_CEILING_DIRECTORIES": str(tree.T),
    }


def use(monkeypatch: pytest.MonkeyPatch, tree: Tree) -> None:
    for key, value in isolation(tree).items():
        monkeypatch.setenv(key, value)
    for key in UNSET:
        monkeypatch.delenv(key, raising=False)


def git(tree: Tree, cwd: Path, *args: str) -> str:
    env = {k: v for k, v in os.environ.items() if k not in UNSET}
    return subprocess.run(
        ["git", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", *args],
        cwd=cwd,
        env={**env, **isolation(tree)},
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def write(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")


def link(target: str, at: Path) -> None:
    """A link; one that cannot be made skips the cell on Windows."""
    try:
        os.symlink(target, at, target_is_directory=True)
    except OSError as e:
        if WIN:
            pytest.skip(f"a link cannot be made here: {e}")
        raise


@pytest.fixture
def locked() -> Iterator[list[Path]]:
    """The unsearchable directories of a cell; a directory left unsearchable could not be
    removed, so each one's mode goes back when the cell ends."""
    dirs: list[Path] = []
    yield dirs
    for d in dirs:
        os.chmod(d, 0o755)


def skeleton(parent: Path, name: str) -> Tree:
    """The tree every check runs in: ``repo``, ``other/repo``, ``other/deep``, the link
    ``x -> other/deep``, the regular file ``file`` and the directory ``noperm``, with no
    ``missing``. ``noperm`` is made unsearchable last, by :func:`lock`."""
    T = parent / name
    tree = Tree(T, T / "repo", T / "other" / "repo", parent / "gitconfig")
    for d in (tree.repo, tree.other, T / "other" / "deep", T / "noperm"):
        d.mkdir(parents=True)
    write(T / "file", "a regular file\n")
    if not tree.config.exists():
        write(tree.config, "")
    link(os.path.join("other", "deep"), T / "x")
    return tree


def lock(tree: Tree, locked: list[Path]) -> None:
    if not WIN:
        noperm = tree.T / "noperm"
        os.chmod(noperm, 0)
        locked.append(noperm)


def make_tree(parent: Path, name: str, row: Row, arrangement: str, locked: list[Path]) -> Tree:
    """The tree with the row's candidates in it, and the arrangement's repositories committed."""
    tree = skeleton(parent, name)
    candidates = [("repo", tree.repo), ("other", tree.other)]

    def is_repository(which: str) -> bool:
        return arrangement in ("both", which)

    for which, d in candidates:
        if row.one_file:
            write(d / "notes.md", "# Notes\n")
        else:
            copy_tree(FIXTURE, d, dirs_exist_ok=True)
        if row.prepare:
            row.prepare(d, which, is_repository(which))
    for which, d in candidates:
        if not is_repository(which):
            continue
        git(tree, d, "init", "-q", "-b", "main")
        git(tree, d, "add", "-A")
        git(tree, d, "commit", "-q", "-m", "seed")
        git(tree, d, "remote", "add", "origin", f"https://gitlab.com/acme/{which}.git")
    if row.after:
        for which, d in candidates:
            row.after(tree, d, which, is_repository(which))
    lock(tree, locked)
    return tree


def snapshot(directory: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for current, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if d != ".git"]
        base = Path(current)
        for d in dirs:
            if (base / d).is_symlink():
                out[(base / d).relative_to(directory).as_posix()] = f"-> {os.readlink(base / d)}"
        for f in files:
            p = base / f
            rel = p.relative_to(directory).as_posix()
            out[rel] = f"-> {os.readlink(p)}" if p.is_symlink() else p.read_text(encoding="utf-8")
    return out


def utc_today() -> str:
    return dt.datetime.now(dt.timezone.utc).date().isoformat()


def run_in(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    tree: Tree,
    argv: list[str],
) -> Run:
    """One run of the CLI from the tree's top, with nothing written under ``other/repo``."""
    elsewhere = snapshot(tree.other)
    todays = [utc_today()]
    use(monkeypatch, tree)
    monkeypatch.chdir(tree.T)
    capsys.readouterr()
    code = main(argv)
    captured = capsys.readouterr()
    todays.append(utc_today())
    assert snapshot(tree.other) == elsewhere, "nothing is written under other/repo"
    return Run(code, captured.out, captured.err, snapshot(tree.repo), todays)


GENERATED_AT = re.compile(r'("generatedAt": ")[^"]*"')


def comparable(r: Run, tree: Tree) -> dict[str, str]:
    """A run as two runs are compared: each tree's own top and today's date replaced by one
    placeholder, and the index's ``generatedAt`` left out."""
    top = str(tree.T)

    def norm(s: str) -> str:
        s = s.replace(top, "<T>").replace(json.dumps(top)[1:-1], "<T>")
        for day in r.todays:
            s = s.replace(day, "<today>")
        return s

    out = {"(exit)": str(r.code), "(stdout)": norm(r.out), "(stderr)": norm(r.err)}
    for rel, body in r.files.items():
        out[rel] = GENERATED_AT.sub(r'\1<generatedAt>"', norm(body))
    return out


def last_line(s: str) -> str:
    return s.rstrip().split("\n")[-1]


def findings(r: Run) -> list[dict[str, str]]:
    return list(json.loads(r.out)["findings"])


def rules(r: Run) -> list[str]:
    return sorted(f["rule"] for f in findings(r))


# --- the caller classes ---


def expect_validate_git(r: Run, _tree: Tree, repository: bool) -> None:
    assert r.code == 0, r.out
    assert rules(r) == ([] if repository else ["changelog-unverifiable", "git-required"])


validate_git = Row(
    "validate's git check",
    lambda root: ["validate", "--json", "--root", root],
    expect_validate_git,
)


def expect_append_only(r: Run, _tree: Tree, repository: bool) -> None:
    assert r.code == 0, r.out
    if repository:
        assert last_line(r.out) == "ok (0 errors, 0 warnings)"
    else:
        assert re.search(
            r"^warning +changelog-unverifiable docs/context-changelog\.json: not a git repository",
            r.out,
            re.MULTILINE,
        ), r.out
        assert last_line(r.out) == "ok (0 errors, 1 warning)"


append_only = Row(
    "the append-only check",
    lambda root: ["changelog", "check", "--root", root],
    expect_append_only,
)


def empty_working_changelog(_tree: Tree, d: Path, which: str, _repository: bool) -> None:
    """``repo``'s HEAD holds the fixture's entries and its working copy none; ``other/repo``,
    where it is a repository, has a HEAD equal to its working copy."""
    if which != "repo":
        return
    file = d / "docs" / "context-changelog.json"
    log = json.loads(file.read_text(encoding="utf-8"))
    log["entries"] = []
    file.write_text(json.dumps(log, indent=2) + "\n", encoding="utf-8")


def expect_append_only_head(r: Run, _tree: Tree, _repository: bool) -> None:
    assert r.code == 1, r.out
    assert re.search(r"^error +artifact-schema ", r.out, re.MULTILINE), r.out
    assert re.search(r"^error +changelog-append-only ", r.out, re.MULTILINE), r.out
    assert last_line(r.out) == "failed (2 errors, 0 warnings)"


append_only_head = Row(
    "the append-only check against HEAD",
    lambda root: ["changelog", "check", "--root", root],
    expect_append_only_head,
    after=empty_working_changelog,
)


def expect_conformance_git(r: Run, _tree: Tree, repository: bool) -> None:
    report = json.loads(r.out)
    item = next((i for i in report["items"] if i["id"] == "git"), None)
    assert r.code == (0 if repository else 1), r.out
    assert item is not None and item["status"] == ("pass" if repository else "fail")
    assert ("conformance-claim" in rules(r)) is (not repository)


conformance_git = Row(
    "conformance's git check",
    lambda root: ["conformance", "--json", "--root", root],
    expect_conformance_git,
)


def expect_index_dates(r: Run, tree: Tree, repository: bool) -> None:
    assert r.code == 0, r.out
    index = json.loads((tree.repo / "docs" / "context-index.json").read_text(encoding="utf-8"))
    dates = [e["lastModified"] for e in index["entries"] if "lastModified" in e]
    assert dates, "the index carries dates"
    # Membership only, never today's date, so a run across midnight cannot fail it.
    if repository:
        assert all(d == DATE for d in dates), dates
    else:
        assert DATE not in dates, dates


index_dates = Row("the index dates", lambda root: ["index", "--root", root], expect_index_dates)


def expect_ci_provider(r: Run, tree: Tree, repository: bool) -> None:
    assert r.out.split("\n")[0] == (
        "No --provider given; origin remote (https://gitlab.com/acme/repo.git) → gitlab."
        if repository
        else "No --provider given and no recognizable origin remote; defaulting to github."
    )
    gitlab = (tree.repo / ".gitlab-ci.yml").is_file()
    github = (tree.repo / ".github" / "workflows" / "leji.yml").is_file()
    assert (gitlab, github) == (repository, not repository)


ci_provider = Row("ci's provider", lambda root: ["ci", "--root", root], expect_ci_provider)


def expect_self_projection(r: Run, tree: Tree, repository: bool) -> None:
    projection = json.loads(r.out)["projection"]
    if repository:
        head = git(tree, tree.repo, "rev-parse", "HEAD")
        assert projection == {"state": "ok", "commit": head, "files": 8}
    else:
        assert projection["state"] == "no-commit"


self_projection = Row(
    "the self projection",
    lambda root: ["status", "--json", "--root", root],
    expect_self_projection,
)

TRACKED = Path(".leji") / "mounts" / "tracked.txt"


def track_cache(d: Path, _which: str, repository: bool) -> None:
    if repository:
        write(d / TRACKED, "a cache file a checkout carries\n")


def expect_tracked_cache(r: Run, _tree: Tree, repository: bool) -> None:
    if repository:
        assert r.code == 1, r.err
        assert (
            "leji: git-tracked files under .leji/mounts/ (.leji/mounts/tracked.txt);"
            " the cache is never committed"
        ) in r.err.splitlines(), r.err
    else:
        assert r.code == 0, r.err
        assert last_line(r.out) == "ok (0/0 mounts available)"


tracked_cache = Row(
    "the tracked-cache check",
    lambda root: ["mounts", "hydrate", "--root", root],
    expect_tracked_cache,
    prepare=track_cache,
)


def declare_mount(d: Path, which: str, repository: bool) -> None:
    """One declared mount whose projection is hydrated (by :func:`hydrate_mount`, after the
    commit, so only the cache file named by ``TRACKED`` is tracked)."""
    manifest_path = d / "leji.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["federation"] = {
        "mounts": [
            {
                "name": "product-context",
                "source": SOURCE,
                "pin": PIN,
                "owner": {"name": "Product Owner"},
            }
        ]
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    track_cache(d, which, repository)


def hydrate_mount(_tree: Tree, d: Path, _which: str, _repository: bool) -> None:
    """The projection's marker, at the cache key the SDK's own key function gives."""
    identity = normalize_source(SOURCE)
    assert identity is not None
    key = cache_key_for(identity, PIN)
    write(d / ".leji" / "mounts" / "cache" / key / "projection" / "complete", "")


def expect_tracked_through_validator(r: Run, _tree: Tree, repository: bool) -> None:
    unavailable = any(
        f["rule"] == "mount-unavailable" and f.get("path") == "product-context" for f in findings(r)
    )
    assert unavailable is repository, r.out


def without_validate_git_findings(out: str) -> str:
    """Validate's own git findings, and the warning count they add, are pinned by the
    validate git row; this row compares the rest."""
    report = json.loads(out)
    git_check = ("changelog-unverifiable", "git-required")
    left = [f for f in report["findings"] if f["rule"] in git_check]
    report["findings"] = [f for f in report["findings"] if f["rule"] not in git_check]
    report["summary"]["warnings"] -= sum(1 for f in left if f["severity"] == "warning")
    return json.dumps(report, indent=2)


tracked_through_validator = Row(
    "the tracked-cache check through the validator",
    lambda root: ["validate", "--json", "--root", root],
    expect_tracked_through_validator,
    prepare=declare_mount,
    after=hydrate_mount,
    compared=without_validate_git_findings,
)


def init_argv(root: str) -> list[str]:
    return ["init", "--yes", "--level", "indexed", "--name", "demo", "--dir", root]


def init_wrote(r: Run, tree: Tree, repository: bool, refusal: str) -> None:
    manifests = ((tree.repo / "leji.json").is_file(), (tree.other / "leji.json").is_file())
    if repository:
        assert r.code == 2, r.err
        assert r.err.startswith(refusal), r.err
        assert manifests == (False, False)
    else:
        assert r.code == 0, r.err
        assert manifests == (True, False)


def add_untracked(_tree: Tree, d: Path, _which: str, repository: bool) -> None:
    if repository:
        write(d / "untracked.md", "# Untracked\n")


init_clean_tree = Row(
    "init's clean-tree check",
    init_argv,
    lambda r, tree, repository: init_wrote(
        r, tree, repository, "leji: the working tree has uncommitted changes"
    ),
    one_file=True,
    after=add_untracked,
)


def track_leji(d: Path, _which: str, repository: bool) -> None:
    if repository:
        write(d / ".leji" / "keep.txt", "tracked\n")


init_tracked_leji = Row(
    "init's tracked .leji preflight",
    init_argv,
    lambda r, tree, repository: init_wrote(
        r, tree, repository, "leji: 1 file(s) under .leji/ are tracked by git"
    ),
    one_file=True,
    prepare=track_leji,
)


def set_hooks_path(tree: Tree, d: Path, _which: str, repository: bool) -> None:
    if repository:
        git(tree, d, "config", "core.hooksPath", ".husky/_")


def expect_hooks_path(r: Run, tree: Tree, repository: bool) -> None:
    if repository:
        assert r.code == 0, r.err
        assert "Wrote leji hook block to .husky/pre-commit" in r.out, r.out
        assert (tree.repo / ".husky" / "pre-commit").is_file()
    else:
        assert r.code == 2, r.err
        assert "leji: not a git repository; hooks need one" in r.err, r.err


hooks_path = Row(
    "the hooks path read",
    lambda root: ["ci", "--hooks", "--root", root],
    expect_hooks_path,
    after=set_hooks_path,
)

# --- the platform's own reading of each spelling, asserted before the cell runs ---

ERRNO = {"missing": errno.ENOENT, "file": errno.ENOTDIR, "noperm": errno.EACCES}


def assert_reading(tree: Tree, parts: list[str]) -> None:
    """Asserts how this platform reads the spelling, so a cell cannot pass without testing
    anything, or skips the cell. The branch is on the platform, never on what the resolver
    answers. On POSIX the kernel reads ``x/../repo`` through the link and cannot traverse a
    ``..`` after ``missing``, ``file`` or ``noperm``; Windows is inferred to clean every ``..``
    before the file system sees the path, so each spelling names ``repo`` there."""
    spelled = os.sep.join([str(tree.T), *parts])
    first = parts[0]
    if first == "noperm" and WIN:
        pytest.skip("a mode does not make a directory unsearchable on Windows")
    if WIN:
        assert os.path.realpath(spelled) == os.path.realpath(tree.repo), (
            f"Windows is inferred to read {os.sep.join(parts)} lexically, as repo"
        )
        return
    if first == "x":
        assert os.path.realpath(spelled) == os.path.realpath(tree.other), (
            "the kernel reads x/../repo through the link, as other/repo"
        )
        return
    assert not os.path.lexists(tree.T / "missing"), "missing is absent"
    assert (tree.T / "file").is_file(), "file is a regular file"
    try:
        os.stat(spelled)
    except OSError as e:
        code: int | None = e.errno
    else:
        code = None
    if first == "noperm" and code is None:
        pytest.skip(
            "this process can search noperm despite its mode (a superuser),"
            " so noperm/../repo reads as repo here"
        )
    assert code == ERRNO[first], f"the kernel cannot traverse {'/'.join(parts)}: {code}"


@pytest.fixture
def parent(tmp_path: Path) -> Path:
    """The cell's temporary directory, read without links."""
    return Path(os.path.realpath(tmp_path))


SHAPE = ["x", "..", "repo"]
MOVING = [validate_git, append_only, conformance_git, index_dates, ci_provider, self_projection]
PINNED = [tracked_cache, tracked_through_validator, init_clean_tree, init_tracked_leji, hooks_path]
WITHOUT_A_LINK = [
    validate_git,
    append_only,
    append_only_head,
    conformance_git,
    index_dates,
    ci_provider,
    self_projection,
    tracked_cache,
    tracked_through_validator,
]
MOVES: list[tuple[Row, str, list[str]]] = [
    # The shape, per caller class, with each candidate in turn the only repository.
    *[(row, arrangement, SHAPE) for row in MOVING for arrangement in ("repo", "other")],
    (append_only_head, "both", SHAPE),
    *[(row, arrangement, SHAPE) for row in PINNED for arrangement in ("repo", "other")],
    # The three spellings whose ``..`` follows a name the kernel cannot pass, with ``repo``
    # the only repository.
    *[
        (row, "repo", [first, "..", "repo"])
        for first in ("missing", "file", "noperm")
        for row in WITHOUT_A_LINK
    ],
]


@pytest.mark.parametrize(
    ("row", "arrangement", "parts"),
    MOVES,
    ids=[
        f"{'/'.join(parts)} gives --root repo's outcome: {row.name}, {ARRANGED[arrangement]}"
        for row, arrangement, parts in MOVES
    ],
)
def test_root_git_reads_moves(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    locked: list[Path],
    parent: Path,
    row: Row,
    arrangement: str,
    parts: list[str],
) -> None:
    """The literal result for ``--root repo``, then the same exit, output, error and files
    under ``repo`` for the spelling, each on a tree of its own."""
    spelled = make_tree(parent, "b", row, arrangement, locked)
    assert_reading(spelled, parts)
    plain = make_tree(parent, "a", row, arrangement, locked)
    before = run_in(capsys, monkeypatch, plain, row.argv("repo"))
    row.expect(before, plain, arrangement != "other")
    after = run_in(capsys, monkeypatch, spelled, row.argv(os.sep.join(parts)))
    if row.compared:
        before.out, after.out = row.compared(before.out), row.compared(after.out)
    assert comparable(after, spelled) == comparable(before, plain)


# Spellings that name one directory for the context layer and for git alike keep their own
# reading: the literal of the directory each names.
STILL: list[tuple[str, Callable[[Tree], str], str]] = [
    ("other/repo", lambda tree: os.sep.join(["other", "repo"]), "other"),
    ("the absolute path of repo", lambda tree: str(tree.repo), "repo"),
    ("via, a link to repo", lambda tree: "via", "repo"),
    ("y/repo, y a link to other", lambda tree: os.sep.join(["y", "repo"]), "other"),
]
KEEPS = [
    (still, row, arrangement)
    for still in STILL
    for row in (validate_git, conformance_git)
    for arrangement in ("repo", "other")
]


@pytest.mark.parametrize(
    ("still", "row", "arrangement"),
    KEEPS,
    ids=[
        f"{still[0]} keeps its own reading: {row.name}, {ARRANGED[arrangement]}"
        for still, row, arrangement in KEEPS
    ],
)
def test_root_git_reads_keeps(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    locked: list[Path],
    parent: Path,
    still: tuple[str, Callable[[Tree], str], str],
    row: Row,
    arrangement: str,
) -> None:
    name, spell, names = still
    tree = make_tree(parent, "a", row, arrangement, locked)
    link("repo", tree.T / "via")
    link("other", tree.T / "y")
    spelling = spell(tree)
    named = tree.repo if names == "repo" else tree.other
    assert os.path.realpath(tree.T / spelling) == os.path.realpath(named), f"{name} names {names}"
    row.expect(run_in(capsys, monkeypatch, tree, row.argv(spelling)), tree, names == arrangement)


def test_dir_for_git(monkeypatch: pytest.MonkeyPatch, locked: list[Path], parent: Path) -> None:
    """The directory made absolute against the working directory and cleaned, or as given
    when no working directory can be read."""
    tree = skeleton(parent, "a")
    lock(tree, locked)
    monkeypatch.chdir(tree.T)
    repo = str(tree.repo)
    for first in ("x", "missing", "file", "noperm"):
        spelling = os.sep.join([first, "..", "repo"])
        assert gitutil.dir_for_git(spelling) == repo, spelling
    assert gitutil.dir_for_git(repo) == repo, "an absolute clean path comes back unchanged"
    assert gitutil.dir_for_git("") == str(tree.T), "the empty string names the working directory"

    def unreadable(*_args: object) -> str:
        raise FileNotFoundError(errno.ENOENT, "the working directory was removed")

    monkeypatch.setattr(os, "getcwd", unreadable)
    if WIN:
        # Windows reads the working directory inside its full-path call, then again in the
        # fallback that follows it.
        monkeypatch.setattr(os.path, "_getfullpathname", unreadable)
    spelling = os.sep.join(["x", "..", "repo"])
    assert gitutil.dir_for_git(spelling) == spelling, "the argument as given"
