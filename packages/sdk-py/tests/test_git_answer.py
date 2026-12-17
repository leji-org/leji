"""What a command can say about git for its root: git named a working tree
(``repository``), there is nothing for git to find or git said there is none
(``no-repository``), or a ``.git`` entry stands at or above the root and git did not
confirm a repository (``no-answer``). The case table runs the answer function; the
output tests run the CLI in process, each tree under a ceiling at its own top.

Mirrors packages/sdk/test/git-answer.test.ts.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import gitutil
from leji.cli import main

WIN = sys.platform == "win32"
FIXTURE = Path(__file__).resolve().parents[3] / "fixtures" / "valid-badge-indexed"
#: The search path this process started with, where the real git is found.
REAL_PATH = os.environ.get("PATH", "")

NO_ANSWER = "git gave no answer here (git is missing, failed or timed out)"
#: Each output's words for a directory with no repository, then where git gave no answer.
UNVERIFIABLE = (
    "not a git repository; append-only discipline cannot be verified",
    f"{NO_ANSWER}; append-only discipline cannot be verified",
)
REQUIRED = (
    (
        "context layer is not in a git repository; core conformance requires git "
        "(a degraded, no-git copy cannot claim conformance)"
    ),
    f"{NO_ANSWER}; core conformance requires git, and this run could not confirm the repository",
)
ITEM = (
    "not a git repository here; a degraded copy cannot verify conformance",
    f"{NO_ANSWER}; this run could not confirm the repository",
)
HOOK_ROW = ("not a git repository", NO_ANSWER)
HOOKS_ERROR = (
    "not a git repository; hooks need one",
    f"{NO_ANSWER}; hooks need a repository git can read",
)

#: The shell stubs that stand in for git, by name.
STUB: dict[str, Callable[[Path], str]] = {
    "exit-1": lambda root: "exit 1\n",
    "ownership": lambda root: (
        f"printf '%s\\n' \"fatal: detected dubious ownership in repository at '{root}'\" >&2\n"
        "exit 128\n"
    ),
    "quoted-path": lambda root: (
        "printf '%s\\n' \"fatal: detected dubious ownership in repository at "
        "'/x/not a git repository/y'\" >&2\nexit 128\n"
    ),
    "warning-first": lambda root: (
        'printf \'%s\\n\' "warning: x" "fatal: not a git repository" >&2\nexit 128\n'
    ),
}


def real_git(T: Path, cwd: Path, *args: str) -> None:
    """The real git, building a tree: a fixed identity and no configuration from the machine."""
    config = T / "gitconfig"
    if not config.exists():
        config.write_text("", encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        PATH=REAL_PATH,
        GIT_AUTHOR_NAME="Leji Fixtures",
        GIT_AUTHOR_EMAIL="fixtures@leji.org",
        GIT_COMMITTER_NAME="Leji Fixtures",
        GIT_COMMITTER_EMAIL="fixtures@leji.org",
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=str(config),
        GIT_CEILING_DIRECTORIES=str(T),
    )
    subprocess.run(
        ["git", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", *args],
        cwd=cwd,
        env=env,
        check=True,
        capture_output=True,
    )


def use(mp: pytest.MonkeyPatch, T: Path, git: str, root: Path, **inherit: str) -> None:
    """No inherited GIT_* variable but the ceiling and ``inherit``, and ``git`` on the path."""
    if git not in ("real", "none") and WIN:
        pytest.skip("a shell stub cannot stand in for git.exe on Windows")
    for key in [k for k in os.environ if k.startswith("GIT_")]:
        mp.delenv(key)
    path = REAL_PATH
    if git != "real":
        bin_dir = T / f"bin-{git}"
        bin_dir.mkdir(exist_ok=True)
        if git != "none":
            stub = bin_dir / "git"
            stub.write_text(f"#!/bin/sh\n{STUB[git](root)}", encoding="utf-8")
            stub.chmod(0o755)
        path = str(bin_dir)
    mp.setenv("PATH", path)
    mp.setenv("GIT_CEILING_DIRECTORIES", inherit.pop("ceiling", str(T)))
    for key, value in inherit.items():
        mp.setenv(key, value)


def plain(T: Path) -> Path:
    root = T / "root"
    root.mkdir()
    return root


def repository(T: Path) -> Path:
    root = plain(T)
    real_git(T, root, "init", "-q", "-b", "main")
    return root


def gitfile(T: Path, body: str) -> Path:
    root = plain(T)
    (root / ".git").write_text(body, encoding="utf-8")
    return root


def link(target: Path, at: Path) -> None:
    try:
        os.symlink(target, at)
    except OSError as e:
        pytest.skip(f"a link cannot be made here: {e}")


def up_one(T: Path) -> tuple[Path, dict[str, str]]:
    up = T / "up"
    (up / "root").mkdir(parents=True)
    real_git(T, up, "init", "-q", "-b", "main")
    return up / "root", {"ceiling": str(up)}


def locked(T: Path) -> tuple[Path, dict[str, str]]:
    if WIN:
        pytest.skip("a mode does not make a directory unsearchable on Windows")
    (T / "locked" / "root").mkdir(parents=True)
    os.chmod(T / "locked", 0)
    try:
        os.lstat(T / "locked" / "root" / ".git")
    except FileNotFoundError:
        pytest.skip("this process can search a directory whose mode is 000 (a superuser)")
    except OSError:
        pass
    return T / "locked" / "root", {}


def other_repository(T: Path) -> tuple[Path, dict[str, str]]:
    other = T / "other"
    other.mkdir()
    real_git(T, other, "init", "-q", "-b", "main")
    return plain(T), {"GIT_DIR": str(other / ".git"), "GIT_WORK_TREE": str(other)}


def link_to_gitfile(T: Path) -> tuple[Path, dict[str, str]]:
    root = plain(T)
    (T / "target-gitfile").write_text(f"gitdir: {T / 'missing'}\n", encoding="utf-8")
    link(T / "target-gitfile", root / ".git")
    return root, {}


def gitfile_to_link(T: Path) -> tuple[Path, dict[str, str]]:
    link(T / "nowhere", T / "dangling")
    return gitfile(T, f"gitdir: {T / 'dangling'}\n"), {}


def no_dot_dot_through_links() -> None:
    if WIN:
        pytest.skip("Windows takes a .. from the spelling before it reaches any link")


def gitfile_through_link(T: Path) -> tuple[Path, dict[str, str]]:
    no_dot_dot_through_links()
    (T / "deep" / "a").mkdir(parents=True)
    (T / "deep" / "meta").mkdir()
    link(T / "deep" / "a", T / "l")
    return gitfile(T, "gitdir: ../l/../meta\n"), {}


def two_up(T: Path) -> Path:
    (T / "up" / "mid" / "root").mkdir(parents=True)
    real_git(T, T / "up", "init", "-q", "-b", "main")
    return T / "up" / "mid" / "root"


def ceiling_after_empty(T: Path) -> tuple[Path, dict[str, str]]:
    root = two_up(T)
    link(T / "up" / "mid", T / "alias")
    return root, {"ceiling": os.pathsep.join([str(T), "", str(T / "alias")])}


def ceiling_through_link(T: Path) -> tuple[Path, dict[str, str]]:
    no_dot_dot_through_links()
    root = two_up(T)
    (T / "deep" / "a").mkdir(parents=True)
    link(T / "deep" / "a", T / "l")
    return root, {"ceiling": os.pathsep.join([str(T), f"{T / 'l'}/../../up/mid"])}


def ceiling_named_with_backslash(T: Path) -> tuple[Path, dict[str, str]]:
    if WIN:
        pytest.skip("a backslash separates names on Windows")
    root = two_up(T)
    (T / "up\\mid").mkdir()
    return root, {"ceiling": os.pathsep.join([str(T), str(T / "up\\mid")])}


Make = Callable[[Path], tuple[Path, dict[str, str]]]


def only(make: Callable[[Path], Path], **inherit: str) -> Make:
    return lambda T: (make(T), dict(inherit))


def beside_file(*names: str) -> Make:
    """``two_up`` with a regular file ``f`` at the level between, and the ceilings ``T`` and
    that level followed by ``names``."""

    def make(T: Path) -> tuple[Path, dict[str, str]]:
        root = two_up(T)
        (T / "up" / "mid" / "f").write_text("", encoding="utf-8")
        entry = os.sep.join([str(T / "up" / "mid"), *names])
        return root, {"ceiling": os.pathsep.join([str(T), entry])}

    return make


#: The case table: id, the gits it runs with, the class, and the arrangement under ``T``.
CASES: list[tuple[str, tuple[str, ...], str, Make]] = [
    ("a", ("real",), "repository", only(repository)),
    ("b", ("real",), "no-repository", only(plain)),
    ("c", ("none",), "no-repository", only(plain)),
    ("d", ("exit-1",), "no-repository", only(plain)),
    ("e", ("none",), "no-answer", only(repository)),
    ("f", ("exit-1",), "no-answer", only(repository)),
    ("g", ("ownership",), "no-answer", only(repository)),
    ("h", ("real", "none"), "no-repository", lambda T: (gitfile(T, f"gitdir: {T}/missing\n"), {})),
    ("i", ("real", "none"), "no-repository", up_one),
    ("k", ("none",), "no-answer", locked),
    ("l", ("quoted-path",), "no-answer", only(repository)),
    ("m", ("real",), "no-answer", lambda T: (repository(T), {"GIT_DIR": str(T / "missing")})),
    ("n", ("warning-first",), "no-answer", only(repository)),
    ("o", ("none",), "no-answer", other_repository),
    ("p", ("none",), "no-answer", lambda T: (gitfile(T, f"gitdir: {T / 'meta'}\nsub\n"), {})),
    ("q", ("none",), "no-answer", link_to_gitfile),
    ("r", ("none",), "no-answer", gitfile_to_link),
    ("s", ("real",), "no-repository", only(plain, GIT_EDITOR="true")),
    ("t", ("real",), "no-answer", lambda T: (plain(T), {"GIT_COMMON_DIR": str(T / "missing")})),
    ("u", ("none",), "no-answer", gitfile_through_link),
    ("v", ("none",), "no-answer", ceiling_after_empty),
    ("w", ("real", "none"), "no-repository", ceiling_through_link),
    ("x", ("none",), "no-answer", ceiling_named_with_backslash),
    ("y", ("real", "none"), "no-repository", beside_file("f", "..")),
    ("y2", ("none",), "no-answer", beside_file("f", "x", "..", "..")),
    ("y3", ("none",), "no-answer", beside_file("missing", "..")),
]


@pytest.mark.parametrize(
    ("expect", "make", "git"),
    [pytest.param(e, m, g, id=f"{c}-{g}") for c, gits, e, m in CASES for g in gits],
)
def test_git_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, expect: str, make: Make, git: str
) -> None:
    T = tmp_path.resolve()
    try:
        root, inherit = make(T)
        use(monkeypatch, T, git, root, **inherit)
        assert gitutil.git_answer(str(root)) == expect
    finally:
        if (T / "locked").exists():
            os.chmod(T / "locked", 0o755)


# --- the outputs, through the CLI in process ---


def layer(T: Path, kind: str) -> Path:
    """The example layer at ``T/layer``: committed, a ``.git`` file naming a missing
    directory, or no ``.git`` at all."""
    root = T / "layer"
    copy_tree(FIXTURE, root)
    if kind == "committed":
        for args in (("init", "-q", "-b", "main"), ("add", "-A"), ("commit", "-q", "-m", "seed")):
            real_git(T, root, *args)
    elif kind == "gitfile":
        (root / ".git").write_text(f"gitdir: {T / 'missing'}\n", encoding="utf-8")
    return root


def cli(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    capsys.readouterr()
    code = main(list(argv))
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def outputs(capsys: pytest.CaptureFixture[str], root: Path, which: int) -> dict:
    """Every output that says whether the root is in a repository, checked against the
    words in column ``which`` of each pair above: 0 for no repository, 1 for no answer."""
    r = str(root)
    code, out, _ = cli(capsys, "validate", "--json", "--root", r)
    found = json.loads(out)["findings"]
    git_rules = ("changelog-unverifiable", "git-required")
    validate = [f["message"] for f in found if f["rule"] in git_rules]
    assert code == 0, out
    assert validate == [UNVERIFIABLE[which], REQUIRED[which]]
    _, out, _ = cli(capsys, "changelog", "check", "--root", r)
    line = f"changelog-unverifiable docs/context-changelog.json: {UNVERIFIABLE[which]}"
    assert any(x.startswith("warning") and x.endswith(line) for x in out.splitlines()), out
    code, out, _ = cli(capsys, "conformance", "--json", "--root", r)
    report = json.loads(out)
    _, out_doctor, _ = cli(capsys, "doctor", "--json", "--root", r)
    hook = next(c for c in json.loads(out_doctor)["checks"] if c["id"] == "hook")
    assert hook == {"id": "hook", "status": "missing", "detail": HOOK_ROW[which], "fix": None}
    hooks_code, _, hooks_err = cli(capsys, "ci", "--hooks", "--root", r)
    assert (hooks_code, hooks_err) == (2, f"leji: {HOOKS_ERROR[which]}\n")
    return {"code": code, "report": report}


def git_item(report: dict) -> dict:
    return next(i for i in report["items"] if i["id"] == "git")


def rules(report: dict) -> list[str]:
    return [f["rule"] for f in report["findings"]]


@pytest.mark.parametrize("git", ["none", "exit-1"])
def test_no_answer_outputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], git: str
) -> None:
    T = tmp_path.resolve()
    root = layer(T, "committed")
    use(monkeypatch, T, git, root)
    run = outputs(capsys, root, 1)
    assert git_item(run["report"])["status"] == "unknown"
    assert git_item(run["report"])["detail"] == ITEM[1]
    assert "conformance-claim" not in rules(run["report"])
    assert run["report"]["verifiedLevel"] == "none"
    assert run["code"] == 0
    before = sorted(p.relative_to(root) for p in root.rglob("*") if ".git" not in p.parts)
    code, out, _ = cli(capsys, "badge", "--json", "--root", str(root))
    assert code == 1, out
    assert "badge-unverified" in rules(json.loads(out))
    assert "conformance-claim" not in rules(json.loads(out))
    assert sorted(p.relative_to(root) for p in root.rglob("*") if ".git" not in p.parts) == before


@pytest.mark.parametrize("git", ["real", "none"])
def test_gitfile_naming_a_missing_directory_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], git: str
) -> None:
    T = tmp_path.resolve()
    root = layer(T, "gitfile")
    use(monkeypatch, T, git, root)
    code, out, _ = cli(capsys, "conformance", "--json", "--root", str(root))
    report = json.loads(out)
    assert git_item(report)["status"] == "fail"
    assert git_item(report)["detail"] == ITEM[0]
    assert "conformance-claim" in rules(report)
    assert code == 1, out


def test_no_repository_outputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    T = tmp_path.resolve()
    root = layer(T, "plain")
    use(monkeypatch, T, "none", root)
    run = outputs(capsys, root, 0)
    assert git_item(run["report"])["status"] == "fail"
    assert git_item(run["report"])["detail"] == ITEM[0]
    assert "conformance-claim" in rules(run["report"])
    assert run["code"] == 1
