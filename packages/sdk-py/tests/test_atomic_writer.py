"""The atomic writer, mirroring packages/sdk/test/atomic-writer.test.ts.

The atomic writer replaces only the file it names. Its temporary file is a name of its
own, created exclusively in the destination's directory, so whatever a repository carries
at ``<target>.leji-tmp``, or anywhere else beside the destination, is never opened,
followed, written, renamed or removed. These tests read the destination's directory
listing and the whole tree, never ``<destination>.leji-tmp`` alone, since the writer never
creates that name. A row named a pin fixes an outcome the writer keeps."""

from __future__ import annotations

import errno
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import fsx
from leji.fsx import write_file_atomic_guarded
from leji.init_cmd import InitPathError, ensure_approval_guard
from leji.layout import WORK_REL, TargetVerdict

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES = REPO_ROOT / "fixtures"

NEW = "new\n"
OLD = "OLD\n"
KEEP = "KEEP\n"


def _file_mode() -> str:
    """The mode a new file gets under this process's umask, the mode the writer creates
    with."""
    with tempfile.TemporaryDirectory() as d:
        probe = os.path.join(d, "f")
        with open(probe, "w", encoding="utf-8"):
            pass
        return f"{os.stat(probe).st_mode & 0o777:o}"


FILE_MODE = _file_mode()


def realdir(tmp_path: Path) -> Path:
    """A temp directory, realpath-resolved (macOS hands out /var -> /private/var)."""
    return Path(os.path.realpath(tmp_path))


def tree(directory: Path) -> list[str]:
    """Every entry under ``directory``, recursively and sorted: a link's text, a
    directory, or a file's bytes and mode. Equal snapshots mean nothing under it
    changed."""
    out: list[str] = []

    def walk(rel: str) -> None:
        for name in sorted(os.listdir(os.path.join(directory, rel))):
            r = name if rel == "" else f"{rel}/{name}"
            abs_path = os.path.join(directory, r)
            st = os.lstat(abs_path)
            if stat.S_ISLNK(st.st_mode):
                out.append(f"{r} -> {os.readlink(abs_path)}")
            elif stat.S_ISDIR(st.st_mode):
                out.append(f"{r}/")
                walk(r)
            else:
                with open(abs_path, "rb") as f:
                    text = f.read().decode("latin-1")
                out.append(f"{r} = {json.dumps(text)} {st.st_mode & 0o777:o}")

    walk("")
    return out


def file_line(rel: str, text: str) -> str:
    """One file as :func:`tree` lists it, with the mode a new file gets."""
    return f"{rel} = {json.dumps(text)} {FILE_MODE}"


def rewritten(before: list[str], rel: str, text: str) -> list[str]:
    """``before`` with the file at ``rel`` now holding ``text``, its mode unchanged."""
    return [
        re.sub(r' = ".*" (\d+)$', lambda m: f" = {json.dumps(text)} {m.group(1)}", line)
        if line.startswith(f"{rel} = ")
        else line
        for line in before
    ]


def write(abs_path: Path, text: str) -> None:
    abs_path.parent.mkdir(parents=True, exist_ok=True)
    abs_path.write_text(text, encoding="utf-8")


def link(text: str, at: Path) -> None:
    at.parent.mkdir(parents=True, exist_ok=True)
    os.symlink(text, at)


def rows(entries: list[tuple[str, Callable[[Path], None]]], pins: set[str]) -> list:
    """Each entry as a parameter, named as the reference names it: a pin's row says so."""
    return [
        pytest.param(plant, id=f"pin: {name}" if name in pins else name) for name, plant in entries
    ]


# --- the writer alone --------------------------------------------------------


def beside_away(tmp_path: Path) -> tuple[Path, Path, Path]:
    """A repository beside a directory of its own, ``away/``, outside it. The destination
    ``d/x.txt`` holds ``OLD``; ``KEEP.md`` and ``keepdir/inside.md`` are the files a link
    can name."""
    parent = realdir(tmp_path)
    root = parent / "repo"
    write(root / "d" / "x.txt", OLD)
    write(root / "KEEP.md", KEEP)
    write(root / "keepdir" / "inside.md", KEEP)
    write(parent / "away" / "outside.md", KEEP)
    return parent, root, root / "d" / "x.txt"


#: The eight entries a repository can carry at ``<destination>.leji-tmp``, ``d/x.txt.leji-tmp``.
STANDING: list[tuple[str, Callable[[Path], None]]] = [
    ("a link to another file inside the repository", lambda at: link("../KEEP.md", at)),
    ("a link to a directory", lambda at: link("../keepdir", at)),
    ("a link to the destination", lambda at: link("x.txt", at)),
    ("a dangling link", lambda at: link("never-made", at)),
    ("a link out of the repository", lambda at: link("../../away", at)),
    ("a link loop", lambda at: link("x.txt.leji-tmp", at)),
    ("a regular file", lambda at: write(at, "STALE\n")),
    ("a directory holding a file", lambda at: write(at / "inside", KEEP)),
]


# The dangling link and the link to the destination already end this way: a pin each.
@pytest.mark.parametrize("plant", rows(STANDING, {"a dangling link", "a link to the destination"}))
def test_the_atomic_writer_leaves_whatever_stands_at_the_destination_leji_tmp_as_it_was(
    tmp_path: Path, plant: Callable[[Path], None]
) -> None:
    parent, root, dest = beside_away(tmp_path)
    plant(Path(f"{dest}.leji-tmp"))
    before = tree(parent)
    verdict = write_file_atomic_guarded(str(root), str(dest), None, NEW)
    assert verdict == TargetVerdict(ok=True)
    assert sorted(os.listdir(dest.parent)) == ["x.txt", "x.txt.leji-tmp"]
    assert dest.read_text(encoding="utf-8") == NEW, "the destination holds the new bytes"
    assert tree(parent) == rewritten(before, "repo/d/x.txt", NEW), "nothing else changed"


# The dangling link and nothing standing already end this way: a pin each.
@pytest.mark.parametrize(
    "plant", rows([*STANDING, ("nothing", lambda at: None)], {"a dangling link", "nothing"})
)
def test_a_failed_atomic_write_removes_only_its_own_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, plant: Callable[[Path], None]
) -> None:
    parent, root, dest = beside_away(tmp_path)
    plant(Path(f"{dest}.leji-tmp"))
    before = tree(parent)
    # The failure hook: the write fails after its temporary file is written and before
    # the rename.
    monkeypatch.setenv("LEJI_TEST_FAIL_RENAME", "1")
    with pytest.raises(OSError) as raised:
        write_file_atomic_guarded(str(root), str(dest), None, NEW)
    assert str(raised.value) == "injected write failure", "the call raises the injected failure"
    assert tree(parent) == before, "the whole tree is identical, bytes and listing"


# --- the role rule and the long names -----------------------------------------


@dataclass(frozen=True)
class Raises:
    """The call raises this error number."""

    errno: int


#: The writer's refusal names its own created file as the role.
REFUSED_AS_CREATED_NAME = "refused as the created name's own role"


@dataclass(frozen=True)
class WriterRow:
    name: str
    target: str
    role: str | None
    #: The verdict, the error the call raises, or a refusal naming the created file.
    expect: TargetVerdict | Raises | str
    plant: Callable[[Path], None] | None = None
    #: The tree after a write, as :func:`tree` lists it; None, the tree is unchanged.
    after: list[str] | None = None


def run_writer_row(tmp_path: Path, row: WriterRow) -> None:
    """One call of the writer, in a fresh repository."""
    root = realdir(tmp_path)
    if row.plant is not None:
        row.plant(root)
    before = tree(root)
    target = str(root / row.target)
    if isinstance(row.expect, Raises):
        with pytest.raises(OSError) as raised:
            write_file_atomic_guarded(str(root), target, row.role, NEW)
        assert raised.value.errno == row.expect.errno, f"raises {errno.errorcode[row.expect.errno]}"
    elif row.expect == REFUSED_AS_CREATED_NAME:
        verdict = write_file_atomic_guarded(str(root), target, row.role, NEW)
        assert verdict.ok is False, "refused"
        assert re.fullmatch(r"\.[0-9a-f]{9}", verdict.role), REFUSED_AS_CREATED_NAME
    else:
        assert write_file_atomic_guarded(str(root), target, row.role, NEW) == row.expect
    if row.after is not None:
        assert tree(root) == row.after, "the tree the write leaves"
    else:
        assert tree(root) == before, "nothing changed"


LONG246 = "q" * 242 + ".txt"
LONG247 = "q" * 243 + ".txt"
LONG250 = "r" * 246 + ".txt"


def _with_work_note(r: Path) -> None:
    write(r / ".leji" / "work" / "n.md", OLD)
    link(".leji/work/n.md", r / "notes.md")


def _with_link_out_of_leji(r: Path) -> None:
    write(r / "b.md", OLD)
    link("../../b.md", r / ".leji" / "work" / "a.md")


def _with_hooks_into_dist(r: Path) -> None:
    (r / ".leji" / "dist").mkdir(parents=True)
    link("../dist", r / ".leji" / "work" / "hooks")


def _with_link_to_metadata_file(r: Path) -> None:
    write(r / ".leji" / ".gitignore", "*\n")
    link(".leji/.gitignore", r / "x.txt")


def _with_link_under_leji(r: Path) -> None:
    write(r / ".leji" / "x.txt", OLD)
    link("../../x.txt", r / ".leji" / "work" / "hooks" / "g.mjs")


def _with_link_to_sub(r: Path) -> None:
    write(r / "sub" / "real.txt", OLD)
    link("sub/real.txt", r / "link.txt")


def _with_link_to_long(r: Path) -> None:
    write(r / "sub" / LONG250, OLD)
    link(f"sub/{LONG250}", r / "link.txt")


def _with_role_at_old_temp(r: Path) -> None:
    write(r / "notes.md", OLD)
    link("../notes.md", r / ".leji" / "r")


ROLE_ROWS: list[WriterRow] = [
    WriterRow(
        name="pin: a target under two missing directories",
        target="a/b/c.txt",
        role=None,
        expect=TargetVerdict(ok=True),
        after=["a/", "a/b/", file_line("a/b/c.txt", NEW)],
    ),
    WriterRow(
        name="pin: a target inside its own role",
        target=".leji/work/hooks/g.mjs",
        role=WORK_REL,
        expect=TargetVerdict(ok=True),
        after=[
            ".leji/",
            ".leji/work/",
            ".leji/work/hooks/",
            file_line(".leji/work/hooks/g.mjs", NEW),
        ],
    ),
    WriterRow(
        name="pin: another role's tree",
        target=".leji/dist/x.txt",
        role=None,
        expect=TargetVerdict(role="dist"),
    ),
    WriterRow(
        name="pin: the metadata file, .leji/ standing",
        plant=lambda r: (r / ".leji").mkdir(),
        target=".leji/.gitignore",
        role=None,
        expect=TargetVerdict(role=".gitignore.leji-tmp"),
    ),
    WriterRow(
        name="pin: a role's root, as requested",
        target=".leji/work",
        role=WORK_REL,
        expect=TargetVerdict(role="work.leji-tmp"),
    ),
    WriterRow(
        name="pin: a target directly under .leji/, .leji/ standing",
        plant=lambda r: (r / ".leji").mkdir(),
        target=".leji/x.txt",
        role=None,
        expect=TargetVerdict(role="x.txt.leji-tmp"),
    ),
    WriterRow(
        name="pin: the guard's script, a link resolving to its own role's root by name",
        plant=lambda r: link("../../work", r / ".leji" / "work" / "hooks" / "approval-guard.mjs"),
        target=".leji/work/hooks/approval-guard.mjs",
        role=WORK_REL,
        # The rename onto a directory that holds the temporary file. Linux reports a rename
        # onto a directory above its source as ENOTEMPTY; macOS reports EISDIR.
        expect=Raises(errno.ENOTEMPTY if sys.platform == "linux" else errno.EISDIR),
    ),
    WriterRow(
        name="pin: a destination outside .leji/ that links into its own role",
        plant=_with_work_note,
        target="notes.md",
        role=WORK_REL,
        expect=TargetVerdict(ok=True),
        after=[
            ".leji/",
            ".leji/work/",
            file_line(".leji/work/n.md", NEW),
            "notes.md -> .leji/work/n.md",
        ],
    ),
    WriterRow(
        name="pin: a destination inside its own role that links out of .leji/",
        plant=_with_link_out_of_leji,
        target=".leji/work/a.md",
        role=WORK_REL,
        expect=TargetVerdict(ok=True),
        after=[".leji/", ".leji/work/", ".leji/work/a.md -> ../../b.md", file_line("b.md", NEW)],
    ),
    WriterRow(
        name="pin: the destination's directory is a link into another role",
        plant=_with_hooks_into_dist,
        target=".leji/work/hooks/g.mjs",
        role=WORK_REL,
        expect=TargetVerdict(role="dist"),
    ),
    WriterRow(
        name="pin: a destination outside .leji/ that links to .leji/.gitignore",
        plant=_with_link_to_metadata_file,
        target="x.txt",
        role=None,
        expect=TargetVerdict(role=".gitignore"),
    ),
    WriterRow(
        name="pin: a destination inside its own role that links to a file directly under .leji/",
        plant=_with_link_under_leji,
        target=".leji/work/hooks/g.mjs",
        role=WORK_REL,
        expect=TargetVerdict(role="x.txt"),
    ),
    WriterRow(
        name="pin: a destination that is a link to a file in another directory",
        plant=_with_link_to_sub,
        target="link.txt",
        role=None,
        expect=TargetVerdict(ok=True),
        after=["link.txt -> sub/real.txt", "sub/", file_line("sub/real.txt", NEW)],
    ),
    WriterRow(
        name="pin: a destination that is a directory",
        plant=lambda r: (r / "d").mkdir(),
        target="d",
        role=None,
        expect=Raises(errno.EISDIR),
    ),
    # The writer's own file would land in .leji/ outside the caller's role, so the call
    # is refused before anything is created.
    WriterRow(
        name="a role whose own root is <destination>.leji-tmp, the destination a link out of .leji/",
        plant=_with_role_at_old_temp,
        target=".leji/r",
        role=".leji/r.leji-tmp",
        expect=REFUSED_AS_CREATED_NAME,
    ),
    # The writer's own name is short, so a name the filesystem holds is written under a
    # parent the write creates.
    WriterRow(
        name="a requested name of 247 bytes under a parent that does not exist yet",
        target=f"m/{LONG247}",
        role=None,
        expect=TargetVerdict(ok=True),
        after=["m/", file_line(f"m/{LONG247}", NEW)],
    ),
]


@pytest.mark.parametrize("row", [pytest.param(row, id=row.name) for row in ROLE_ROWS])
def test_the_atomic_writer_judges_each_write_by_the_role_rule(
    tmp_path: Path, row: WriterRow
) -> None:
    run_writer_row(tmp_path, row)


def test_the_atomic_writer_judges_each_write_by_the_role_rule_through_the_guard(
    tmp_path: Path,
) -> None:
    """The reference's row "pin: the guard's script, a link resolving to its own role's
    root, through ensureApprovalGuard"."""
    root = realdir(tmp_path)
    link("../../work", root / ".leji" / "work" / "hooks" / "approval-guard.mjs")
    before = tree(root)
    with pytest.raises(InitPathError) as raised:
        ensure_approval_guard(str(root), "docs/")
    assert str(raised.value) == 'cannot write ".leji/work/hooks/approval-guard.mjs"'
    assert tree(root) == before, "nothing changed"


NAME_ROWS: list[WriterRow] = [
    WriterRow(
        name="pin: a destination that is a link to a file in another directory",
        plant=_with_link_to_sub,
        target="link.txt",
        role=None,
        expect=TargetVerdict(ok=True),
        after=["link.txt -> sub/real.txt", "sub/", file_line("sub/real.txt", NEW)],
    ),
    WriterRow(
        name="pin: a destination that is a link to a file with a 250-byte base name",
        plant=_with_link_to_long,
        target="link.txt",
        role=None,
        expect=TargetVerdict(ok=True),
        after=[f"link.txt -> sub/{LONG250}", "sub/", file_line(f"sub/{LONG250}", NEW)],
    ),
    WriterRow(
        name="pin: a requested name of 246 bytes",
        target=LONG246,
        role=None,
        expect=TargetVerdict(ok=True),
        after=[file_line(LONG246, NEW)],
    ),
    WriterRow(
        name="pin: a requested name of 247 bytes",
        target=LONG247,
        role=None,
        expect=TargetVerdict(unresolvable=True),
    ),
]


@pytest.mark.parametrize("row", [pytest.param(row, id=row.name) for row in NAME_ROWS])
def test_an_atomic_write_through_a_link_lands_where_the_link_leads_and_no_name_the_writer_accepted_fails_on_length(
    tmp_path: Path, row: WriterRow
) -> None:
    run_writer_row(tmp_path, row)


# --- Python only --------------------------------------------------------------


# The writer's text branch encodes as it writes, so a text that cannot be encoded fails
# after the temporary file exists: that file is removed, whatever the failure is.
def test_a_text_that_cannot_be_encoded_leaves_no_temporary_file(tmp_path: Path) -> None:
    root = realdir(tmp_path)
    with pytest.raises(UnicodeEncodeError):
        write_file_atomic_guarded(str(root), str(root / "x.txt"), None, "ok\n\ud800")
    assert os.listdir(root) == [], "the directory is empty"


# --- the writer's own name ----------------------------------------------------

FORCED_NAME = ".abcdef012"


def _plant_regular_file(r: Path) -> None:
    write(r / FORCED_NAME, "STALE\n")


def _plant_link_to_committed_file(r: Path) -> None:
    link("KEEP.md", r / FORCED_NAME)


def _plant_dangling_link(r: Path) -> None:
    link("never-made", r / FORCED_NAME)


def _plant_directory(r: Path) -> None:
    write(r / FORCED_NAME / "inside", KEEP)


def _plant_destination_link_to_name(r: Path) -> None:
    # The name is never the destination: drawn twice, and both times the missing entry
    # the destination's link names, the call fails before creating anything.
    (r / "x.txt").unlink()
    link(FORCED_NAME, r / "x.txt")


NAME_COLLISIONS: list[tuple[str, Callable[[Path], None]]] = [
    ("a regular file", _plant_regular_file),
    ("a link to a committed file", _plant_link_to_committed_file),
    ("a dangling link", _plant_dangling_link),
    ("a directory holding a file", _plant_directory),
    (
        "nothing there, the destination a link to the missing name in the same directory",
        _plant_destination_link_to_name,
    ),
]


@pytest.mark.parametrize("plant", rows(NAME_COLLISIONS, set()))
def test_an_entry_standing_at_the_writers_own_name_is_never_touched(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, plant: Callable[[Path], None]
) -> None:
    root = realdir(tmp_path)
    write(root / "x.txt", OLD)
    write(root / "KEEP.md", KEEP)
    plant(root)
    before = tree(root)
    # The system's random source forced to the bytes ab cd ef 01 23, through the module's
    # own import, so the writer's name is .abcdef012.
    monkeypatch.setattr(fsx.secrets, "token_hex", lambda n: "abcdef0123"[: 2 * n])
    with pytest.raises(FileExistsError) as raised:
        write_file_atomic_guarded(str(root), str(root / "x.txt"), None, NEW)
    assert raised.value.errno == errno.EEXIST, "the exclusive create's error"
    assert tree(root) == before, (
        "the whole tree is identical, the entry and the destination included"
    )


# --- through the commands -----------------------------------------------------

# The two commits of the `acme-sibling` recipe's main branch (`fixtures/README.md`):
# every field a commit hashes is fixed, so their ids are constants.
OID_A = "6b06fe51a323212156bb267842bf10187ed4c20e"
OID_B = "3ff2a04361ca9d601180037bdfbc8b6c0a0a8723"
ACME_SOURCE = "https://github.com/acme/product-context"
MOUNT = "product-context"


def git(cwd: Path, *args: str) -> str:
    env = {k: v for k, v in os.environ.items() if k != "GIT_DIR"}
    env.update(
        GIT_AUTHOR_NAME="Leji Fixtures",
        GIT_AUTHOR_EMAIL="fixtures@leji.org",
        GIT_COMMITTER_NAME="Leji Fixtures",
        GIT_COMMITTER_EMAIL="fixtures@leji.org",
        GIT_AUTHOR_DATE="2026-01-01T00:00:00 +0000",
        GIT_COMMITTER_DATE="2026-01-01T00:00:00 +0000",
    )
    return subprocess.run(
        ["git", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", *args],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


@dataclass(frozen=True)
class Command:
    name: str
    #: The destination, relative to the root.
    dest: str
    args: Callable[[Path], list[str]]
    #: The line stdout carries on success.
    line: str


CI_DEST = {
    "github": ".github/workflows/leji.yml",
    "gitlab": ".gitlab-ci.yml",
    "circleci": ".circleci/config.yml",
    "azure": ".azure-pipelines/leji.yml",
}


def ci(provider: str) -> Command:
    return Command(
        name=f"ci --provider {provider}",
        dest=CI_DEST[provider],
        args=lambda root: ["ci", "--root", str(root), "--provider", provider],
        line=f"Wrote {CI_DEST[provider]}",
    )


UPDATE_PIN = Command(
    name=f"mounts update-pin {MOUNT} --fetch",
    dest="leji.json",
    args=lambda root: ["mounts", "update-pin", MOUNT, "--fetch", "--root", str(root)],
    line=f"Updated leji.json: {MOUNT} pin {OID_A[:12]} → {OID_B[:12]}",
)


@dataclass
class Hosts:
    """What the command tests share: the source the mount resolves to, built once, and
    the bytes each command writes on a plain host."""

    factory: pytest.TempPathFactory
    sibling: Path
    written: dict[str, bytes]

    def host_layer(self) -> tuple[Path, Path]:
        """A committed host layer that mounts the sibling at ``a``, resolvable through a
        hint, beside a directory of its own outside it."""
        parent = Path(os.path.realpath(self.factory.mktemp("host")))
        root = parent / "host"
        copy_tree(FIXTURES / "warn-update-pin", root)
        write(root / "KEEP.md", KEEP)
        write(root / "keepdir" / "inside.md", KEEP)
        write(parent / "away" / "outside.md", KEEP)
        git(root, "init", "-q", "-b", "main", ".")
        # Git's automatic maintenance runs detached and writes under .git, so a fixture
        # that is snapshotted turns it off.
        git(root, "config", "maintenance.auto", "false")
        git(root, "add", "-A")
        git(root, "commit", "-q", "-m", "seed")
        mounts = {"mounts": {MOUNT: {"repo": str(self.sibling)}}}
        write(
            root / ".leji" / "mounts.local.json", json.dumps(mounts, separators=(",", ":")) + "\n"
        )
        return parent, root

    def leji(self, parent: Path, args: list[str], hook: bool = False) -> tuple[int, str, str]:
        """The CLI as a process. The declared source is a locator no test may reach, so
        it is routed at git's own level to the sibling."""
        env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "LEJI_TEST_FAIL_RENAME")}
        if hook:
            env["LEJI_TEST_FAIL_RENAME"] = "1"
        env.update(
            GIT_CONFIG_COUNT="1",
            GIT_CONFIG_KEY_0=f"url.{self.sibling}.insteadOf",
            GIT_CONFIG_VALUE_0=ACME_SOURCE,
        )
        r = subprocess.run(
            [sys.executable, "-m", "leji.cli", *args],
            cwd=parent,
            env=env,
            capture_output=True,
            encoding="utf-8",
            check=False,
        )
        return r.returncode, r.stdout, r.stderr

    def plain_bytes(self, cmd: Command) -> bytes:
        """The bytes a command writes to its destination on a host with nothing at its
        temp sibling, from one run of its own."""
        if cmd.name not in self.written:
            parent, root = self.host_layer()
            code, out, err = self.leji(parent, cmd.args(root))
            assert code == 0, f"{cmd.name}, plain: {out}{err}"
            self.written[cmd.name] = (root / cmd.dest).read_bytes()
        return self.written[cmd.name]


@pytest.fixture(scope="module")
def hosts(tmp_path_factory: pytest.TempPathFactory) -> Hosts:
    """The source the mount resolves to, built once: ``a`` then ``b`` on main. A
    ``--fetch`` run only reads it."""
    sibling = Path(os.path.realpath(tmp_path_factory.mktemp("sibling"))) / "sibling"
    sibling.mkdir()
    git(sibling, "init", "-q", "-b", "main", ".")
    # Git's automatic maintenance runs detached and writes under .git, so a fixture the
    # tests commit in turns it off.
    git(sibling, "config", "maintenance.auto", "false")
    for name, oid in (("a", OID_A), ("b", OID_B)):
        (sibling / f"{name}.md").write_text(f"# {name}\n", encoding="utf-8")
        git(sibling, "add", "-A")
        git(sibling, "commit", "-q", "-m", name)
        assert git(sibling, "rev-parse", "HEAD") == oid, f"recipe commit {name}"
    git(sibling, "config", "uploadpack.allowAnySHA1InWant", "true")
    return Hosts(factory=tmp_path_factory, sibling=sibling, written={})


#: Each link kind: the target, relative to the root, that a link at the temp sibling names.
LINK_TARGETS = [
    ("a committed file", "KEEP.md"),
    ("a committed directory", "keepdir"),
    (".git/HEAD", ".git/HEAD"),
    (".git", ".git"),
    ("leji.json", "leji.json"),
]


def plant_temp_link(root: Path, dest: str, target: str, outside: bool = False) -> Path:
    """Plant a link at ``<dest>.leji-tmp`` naming ``target`` (relative to the root, or
    beside it)."""
    at = root / f"{dest}.leji-tmp"
    named = root / ".." / target if outside else root / target
    link(os.path.relpath(named, at.parent), at)
    return at


def snapshot_of(abs_path: Path) -> list[str]:
    """A link's named entry, as :func:`tree` lists it: one file, or a directory's whole
    tree."""
    st = os.lstat(abs_path)
    if stat.S_ISDIR(st.st_mode):
        return tree(abs_path)
    return [abs_path.read_bytes().decode("latin-1"), f"{st.st_mode & 0o777:o}"]


def link_row(hosts: Hosts, cmd: Command, target: str, outside: bool = False) -> None:
    parent, root = hosts.host_layer()
    at = plant_temp_link(root, cmd.dest, target, outside)
    text = os.readlink(at)
    named = parent / target if outside else root / target
    is_dest = not outside and target == cmd.dest
    dest_dir = (root / cmd.dest).parent
    listed = os.listdir(dest_dir)
    before = snapshot_of(named)
    expected = hosts.plain_bytes(cmd)

    code, out, err = hosts.leji(parent, cmd.args(root))
    assert code == 0, f"exit 0 ({out}{err})"
    assert cmd.line in out.split("\n"), f'stdout carries "{cmd.line}" ({out})'
    assert (root / cmd.dest).read_bytes() == expected, "the destination is written"
    assert sorted(os.listdir(dest_dir)) == sorted({*listed, Path(cmd.dest).name}), (
        "nothing new in the destination's directory but the destination"
    )
    assert os.readlink(at) == text, "the link is unchanged"
    # The link to the destination names the file the command rewrites, and still does.
    if is_dest:
        return
    now = snapshot_of(named)
    if cmd == UPDATE_PIN and target == ".git":
        # `--fetch` adds the objects and refs it retains to the repository its store
        # resolves to, here the host's own: every entry `.git` held is still there, unchanged.
        assert stat.S_ISDIR(os.lstat(named).st_mode), ".git is still a directory"
        assert [line for line in before if line not in now] == [], (
            "nothing in .git is removed or changed"
        )
    else:
        assert now == before, "the link's target is unchanged"


def _link_rows() -> list:
    out = []
    for cmd in (ci("github"), UPDATE_PIN):
        for kind, target in LINK_TARGETS:
            # A link to update-pin's own destination: the link stands, and the manifest it
            # names is rewritten.
            pin = cmd == UPDATE_PIN and target == "leji.json"
            name = f"{'pin: ' if pin else ''}{cmd.name}, a link to {kind}"
            out.append(pytest.param(cmd, target, False, id=name))
    # A link out of the repository, for each provider: left as it is, and the file written.
    for provider in ("github", "gitlab", "circleci", "azure"):
        name = f"ci --provider {provider}, a link out of the repository"
        out.append(pytest.param(ci(provider), "away/outside.md", True, id=name))
    return out


@pytest.mark.parametrize(("cmd", "target", "outside"), _link_rows())
def test_leji_ci_and_leji_mounts_update_pin_leave_a_links_target_as_it_was(
    hosts: Hosts, cmd: Command, target: str, outside: bool
) -> None:
    link_row(hosts, cmd, target, outside)


@pytest.mark.parametrize(
    ("cmd", "target", "stderr"),
    [
        pytest.param(
            cmd,
            target,
            stderr,
            id=f"{cmd.name}, a link to {target}, the write failing",
        )
        for cmd, target, stderr in (
            (UPDATE_PIN, "leji.json", "leji: injected write failure"),
            (ci("github"), "KEEP.md", f'leji: cannot write "{CI_DEST["github"]}"'),
        )
    ],
)
def test_a_failed_write_through_ci_or_update_pin_leaves_the_linked_file_in_place(
    hosts: Hosts, cmd: Command, target: str, stderr: str
) -> None:
    parent, root = hosts.host_layer()
    at = plant_temp_link(root, cmd.dest, target)
    text = os.readlink(at)
    dest_dir = (root / cmd.dest).parent
    listed = sorted(os.listdir(dest_dir))
    before = (root / target).read_bytes()
    code, out, err = hosts.leji(parent, cmd.args(root), hook=True)
    assert code == 2, f"exit 2 ({out}{err})"
    assert stderr in err.split("\n"), f'stderr carries "{stderr}" ({err})'
    assert (root / target).read_bytes() == before, "the linked file is byte-identical"
    assert os.readlink(at) == text, "the link stands"
    assert sorted(os.listdir(dest_dir)) == listed, "nothing else is left"


@pytest.mark.parametrize(
    "linked",
    [
        pytest.param(True, id="a link at each <destination>.leji-tmp"),
        pytest.param(False, id="pin: nothing at either"),
    ],
)
def test_the_onboarding_guards_two_writes_leave_a_links_target_as_it_was(
    tmp_path: Path, linked: bool
) -> None:
    script = ".leji/work/hooks/approval-guard.mjs"
    settings = ".claude/settings.json"
    root = realdir(tmp_path)
    write(root / "KEEP.md", KEEP)
    write(root / "keepdir" / "inside.md", KEEP)
    if linked:
        plant_temp_link(root, script, "KEEP.md")
        plant_temp_link(root, settings, "keepdir/inside.md")
    assert ensure_approval_guard(str(root), "docs/") == "installed"
    for rel in (script, settings):
        assert stat.S_ISREG(os.lstat(root / rel).st_mode), f"{rel} is written"
        extra = [f"{Path(rel).name}.leji-tmp"] if linked else []
        assert sorted(os.listdir((root / rel).parent)) == sorted([Path(rel).name, *extra]), (
            f"no other entry beside {rel}"
        )
    assert (root / "KEEP.md").read_text(encoding="utf-8") == KEEP, "KEEP.md is unchanged"
    assert (root / "keepdir" / "inside.md").read_text(encoding="utf-8") == KEEP, (
        "keepdir/inside.md too"
    )
