"""Every command that hands an in-repository path to a resolver resolves it by the
containment walk, from the root the command judged, and acts on the location the walk
returns. Each site is driven here under a root reached through a link, with a link in
the repository that climbs out of it, enters ``outside/``, steps back and names a target
inside again. Each case runs twice, with ``outside/`` present and with it removed, and
the outcome is the same both times: what stands outside the layer root decides nothing.
Where the site writes, the whole tree is compared before and after.

Mirrors packages/sdk/test/command-walk.test.ts case for case, plus the Python-only
rules: the reading of a relative ``--out``, the route walk's two file-child selections
and the chrome copy's order, each with a wiring test on every platform, and the
Windows tests for the two behaviours that exist only there.
"""

from __future__ import annotations

import ast
import builtins
import contextlib
import hashlib
import http.client
import importlib
import io
import json
import ntpath
import os
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import threading
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path, PureWindowsPath
from typing import TYPE_CHECKING, Any

import pytest
from helpers.copytree import copy_tree
from helpers.pathlib_accessor import route_pathlib_through_os

import leji
from leji import (
    build_viewer,
    conformance_report,
    export_cmd,
    fsx,
    generate_viewer,
    load_manifest,
    serve_viewer,
    validate_layer,
    viewer_cmd,
)
from leji.badge import badge_run
from leji.ecosystem import detect_ecosystem
from leji.fsx import _located_within_root, guard_root, open_verified_source, resolved_under_root
from leji.gitutil import git_show_head
from leji.localcli import resolve_local_cli
from leji.manifest import Manifest
from leji.mounts import MountDecl, normalize_source, object_source_candidates
from leji.viewer_cmd import resolved_profile_page, walk_live_routes, walk_route_files
from leji.writeplan import PlannedWrite, build_write_plan

if TYPE_CHECKING:
    from typing_extensions import Self  # annotations only: the package floor is 3.10

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = REPO_ROOT / "examples" / "monorepo"
HANDOFF = REPO_ROOT / "fixtures" / "handoff" / "python-eligible"
SRC_DIR = Path(leji.__file__).parent

WINDOWS = sys.platform == "win32"
POSIX_ONLY = pytest.mark.skipif(WINDOWS, reason="POSIX only: the links here are POSIX links")
AS_ROOT = pytest.mark.skipif(
    not WINDOWS and os.geteuid() == 0,
    reason="running as root: a closed file or directory is still readable",
)

#: The bytes an export writes first into its index.html: a directory carrying them is a
#: previous export, which the export may clear.
EXPORT_MARKER = "<!--\n  Leji viewer (leji viewer build).\n"

#: A self entry no fixture can be, so the hand-off's recursion guard never decides.
NOT_SELF = os.path.join(tempfile.gettempdir(), "leji-not-the-running-entry")

CHANGELOG_REL = "docs/context-changelog.json"


@dataclass
class Linked:
    """The fixture: ``base/`` holding the layer ``repo/``, a link ``via -> repo`` that every
    command is given as its root, and ``outside/`` with one file in it."""

    base: Path
    #: The resolved root: the repository itself.
    R: Path
    #: The root as the commands receive it.
    via: Path
    outside: Path


def linked_layer(at: Path, source: Path | None = EXAMPLE) -> Linked:
    base = Path(os.path.realpath(at))
    base.mkdir(parents=True, exist_ok=True)
    repo = base / "repo"
    if source is None:
        repo.mkdir()
    else:
        copy_tree(source, repo)
    (base / "via").symlink_to("repo", target_is_directory=True)
    outside = base / "outside"
    outside.mkdir()
    (outside / "sentinel.txt").write_text("outside the repository\n", encoding="utf-8")
    return Linked(base=base, R=repo, via=base / "via", outside=outside)


def out_and_back(R: Path, rel: str, target: str) -> None:
    """A link at ``rel`` in the repository whose text climbs out of it, enters
    ``outside/``, steps back and names ``target`` in the repository again."""
    link = R.joinpath(*rel.split("/"))
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to("../" * len(rel.split("/")) + "outside/../repo/" + target)


def put(directory: Path, rel: str, body: str) -> None:
    """Write ``body`` at ``rel`` under ``directory``, its parents included."""
    target = directory.joinpath(*rel.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(body, encoding="utf-8")


def both_states(
    tmp_path: Path, make: Callable[[Path], Linked], check: Callable[[Linked], Any]
) -> tuple[Any, Any]:
    """Run ``check`` on a fresh fixture with ``outside/`` present, then on another with it
    removed, and hand back both answers."""
    present = make(tmp_path / "present")
    a = check(present)
    absent = make(tmp_path / "absent")
    shutil.rmtree(absent.outside)
    return a, check(absent)


def same_in_both(
    tmp_path: Path,
    make: Callable[[Path], Linked],
    check: Callable[[Linked], Any],
    expected: Any,
    what: str,
) -> None:
    present, absent = both_states(tmp_path, make, check)
    assert present == expected, f"{what}, with outside/ present"
    assert absent == expected, f"{what}, with outside/ removed"


def tree_of(directory: Path) -> list[str]:
    """Every path under ``directory`` with its kind and bytes, links by their text,
    following nothing, so a write anywhere in the fixture (inside or outside) shows."""
    out: list[str] = []

    def walk(abs_dir: str, rel: str) -> None:
        for name in sorted(os.listdir(abs_dir)):
            child = os.path.join(abs_dir, name)
            child_rel = name if rel == "" else f"{rel}/{name}"
            st = os.lstat(child)
            if stat.S_ISLNK(st.st_mode):
                out.append(f"{child_rel} -> {os.readlink(child)}")
            elif stat.S_ISDIR(st.st_mode):
                out.append(f"{child_rel}/")
                walk(child, child_rel)
            else:
                with open(child, "rb") as fh:
                    out.append(f"{child_rel} {hashlib.sha256(fh.read()).hexdigest()}")

    walk(str(directory), "")
    return out


def manifest_of(root: Path) -> Manifest:
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None, "the fixture has a manifest"
    return manifest


@dataclass
class Exported:
    refusal: str | None
    changed: bool
    viewer: bool


def export_outcome(t: Linked, out: str | None, manifest: Manifest | None = None) -> Exported:
    """One export over the fixture: its refusal, or None when it wrote, and whether the
    fixture's tree moved, inside or outside."""
    before = tree_of(t.base)
    refusal: str | None = None
    try:
        build_viewer(str(t.via), manifest if manifest is not None else manifest_of(t.via), out)
    except RuntimeError as e:
        refusal = str(e)
    return Exported(
        refusal=refusal,
        changed=before != tree_of(t.base),
        viewer=(t.R / ".leji" / "viewer").exists(),
    )


def reason(refusal: str | None) -> str | None:
    """The refusal's reason, without the path it names."""
    if refusal is None:
        return None
    if "resolves outside the repository" in refusal:
        return "outside"
    if "cannot be resolved" in refusal:
        return "unresolvable"
    if "(private)" in refusal:
        return "private"
    if "neither empty nor a previous viewer export" in refusal:
        return "occupied"
    return refusal


def outside_tree(t: Linked) -> list[str]:
    """The fixture's tree outside the repository, which no run may change."""
    return [line for line in tree_of(t.base) if not line.startswith(("repo/", "repo "))]


GIT_ENV = {
    "GIT_AUTHOR_NAME": "Leji Fixtures",
    "GIT_AUTHOR_EMAIL": "fixtures@leji.org",
    "GIT_COMMITTER_NAME": "Leji Fixtures",
    "GIT_COMMITTER_EMAIL": "fixtures@leji.org",
    "GIT_CONFIG_NOSYSTEM": "1",
}


def git(cwd: Path, *args: str) -> str:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    return subprocess.run(
        ["git", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", *args],
        cwd=cwd,
        env={**env, **GIT_ENV},
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def committed(R: Path) -> None:
    """The repository committed whole, so the history check has a HEAD to read."""
    git(R, "init", "-q")
    git(R, "add", "-A")
    git(R, "commit", "-q", "-m", "fixture")


@contextlib.contextmanager
def serving(root: Path, root_rel: str) -> Iterator[int]:
    """Serve ``root`` on a free loopback port and hand back the port."""
    server = serve_viewer(str(root), 0, root_rel)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_address[1]
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def request(port: int, url: str) -> tuple[int, bytes]:
    """Issue one request with the path exactly as written."""
    conn = http.client.HTTPConnection("127.0.0.1", port)
    try:
        conn.request("GET", url)
        resp = conn.getresponse()
        return resp.status, resp.read()
    finally:
        conn.close()


# --- leji export -----------------------------------------------------------------


@POSIX_ONLY
def test_export_a_default_output_linked_out_and_back_is_refused_and_nothing_is_written(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        put(t.R, "published/index.html", f"{EXPORT_MARKER}-->\n")
        put(t.R, "published/stale.txt", "from a previous export\n")
        out_and_back(t.R, ".leji/dist", "published")
        return t

    def check(t: Linked) -> tuple[str | None, bool, bool]:
        o = export_outcome(t, None)
        return reason(o.refusal), o.changed, o.viewer

    same_in_both(tmp_path, make, check, ("outside", False, False), "the default output")


@POSIX_ONLY
def test_export_a_parent_of_the_output_path_linked_out_and_back_is_refused(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        (t.R / "landing").mkdir()
        out_and_back(t.R, "via-out", "landing")
        return t

    def check(t: Linked) -> tuple[str | None, bool, bool]:
        o = export_outcome(t, "via-out/site")
        return reason(o.refusal), o.changed, o.viewer

    same_in_both(tmp_path, make, check, ("outside", False, False), "--out via-out/site")


@POSIX_ONLY
def test_export_an_absolute_out_spelled_through_the_received_root_is_written(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    outside = outside_tree(t)
    o = export_outcome(t, str(t.via / "site"))
    assert o.refusal is None
    assert (t.R / "site" / "index.html").exists(), "the export is at repo/site"
    assert outside_tree(t) == outside, "nothing is written outside the repository"


@POSIX_ONLY
def test_export_a_relative_out_that_climbs_out_and_back_by_the_received_root_is_written(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    outside = outside_tree(t)
    o = export_outcome(t, os.path.join("..", "via", "site"))
    assert o.refusal is None
    assert (t.R / "site" / "index.html").exists(), "the export is at repo/site"
    assert outside_tree(t) == outside, "nothing is written outside the repository"


@POSIX_ONLY
def test_export_a_dotdot_after_a_link_in_a_relative_out_cancels_the_name_by_its_text(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    (t.R / "storage" / "deep").mkdir(parents=True)
    (t.R / "hop").symlink_to(os.path.join("storage", "deep"), target_is_directory=True)
    o = export_outcome(t, "hop/../site")
    assert o.refusal is None
    assert (t.R / "site" / "index.html").exists(), "the export is at repo/site"
    assert tree_of(t.R / "storage") == ["deep/"], "nothing is written under repo/storage"


@POSIX_ONLY
def test_export_a_dotdot_after_a_regular_file_in_a_relative_out_cancels_the_name(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    put(t.R, "plain.txt", "a regular file\n")
    o = export_outcome(t, "plain.txt/../site2")
    assert o.refusal is None
    assert (t.R / "site2" / "index.html").exists(), "the export is at repo/site2"


@POSIX_ONLY
def test_export_an_output_path_through_a_loop_of_links_cannot_be_resolved(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    (t.R / "loop-a").symlink_to("loop-b")
    (t.R / "loop-b").symlink_to("loop-a")
    o = export_outcome(t, str(t.via / "loop-a" / "site"))
    assert (reason(o.refusal), o.changed, o.viewer) == ("unresolvable", False, False)


@POSIX_ONLY
def test_export_the_order_the_output_path_is_refused_before_generation(tmp_path: Path) -> None:
    t = linked_layer(tmp_path)
    (t.R / "docs" / "context" / "system.md").unlink()
    assert any(
        f.severity == "error" for f in generate_viewer(str(t.R), manifest_of(t.R)).findings
    ), "the fixture has an error finding at generation"
    shutil.rmtree(t.R / ".leji", ignore_errors=True)
    o = export_outcome(t, ".leji/work")
    assert (reason(o.refusal), o.viewer) == ("private", False)


@POSIX_ONLY
def test_export_a_trailing_separator_on_out_over_a_regular_file_is_the_occupied_target(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    put(t.R, "notes.md", "a regular file\n")
    o = export_outcome(t, "notes.md/")
    assert (reason(o.refusal), o.changed) == ("occupied", False)


@POSIX_ONLY
def test_export_the_boundary_notice_a_content_link_by_way_of_outside_is_silent(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        put(t.R, ".leji/work/notes.md", "# work\n")
        out_and_back(t.R, "docs/work-notes.md", ".leji/work/notes.md")
        return t

    def check(t: Linked) -> tuple[bool, bool]:
        said = io.StringIO()
        with contextlib.redirect_stderr(said):
            export_outcome(t, "site")
        return (
            "work-notes.md" in said.getvalue(),
            (t.R / "site" / "content" / "work-notes.md").exists(),
        )

    same_in_both(tmp_path, make, check, (False, False), "the boundary notice")


# The overview lies under the context root, so generation reports it outside the layer
# root first and the export stops there, with nothing exported: the content walk is not
# reached from a context root that leaves the repository.
@POSIX_ONLY
def test_export_a_content_root_linked_out_and_back_exports_nothing(tmp_path: Path) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        out_and_back(t.R, "ctx", "docs")
        return t

    def check(t: Linked) -> tuple[bool, list[str], bool]:
        manifest = {**manifest_of(t.via), "rootPath": "ctx/"}
        r = build_viewer(str(t.via), manifest, "site")  # type: ignore[arg-type]
        return (
            r.wrote,
            [f.message for f in r.findings if f.severity == "error"],
            (t.R / "site").exists(),
        )

    same_in_both(
        tmp_path,
        make,
        check,
        (False, ["overview.md resolves outside the layer root"], False),
        "the content root",
    )


@POSIX_ONLY
def test_export_a_carried_source_under_a_directory_linked_out_and_back_is_not_opened(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        out_and_back(t.R, "docs/linked-dir", "docs/domain")
        return t

    def check(t: Linked) -> bool:
        def carried_location(p: str) -> str | None:
            walk = _located_within_root(str(t.R), str(t.R), p)
            return walk.location if walk.outcome == "inside" else None

        source = open_verified_source(
            str(t.R / "docs" / "linked-dir" / "glossary.md"),
            lambda _real: True,
            resolve=carried_location,
        )
        if source.fd is not None:
            os.close(source.fd)
        return source.fd is None

    same_in_both(tmp_path, make, check, True, "the verified open on the walk")


def armed_after_generation(monkeypatch: pytest.MonkeyPatch, viewer: Path) -> Callable[[], bool]:
    """True from the export's walk to the viewer location, the first thing it does after
    generating, until a walk below that location: generation lists and reads the same
    tree first, so a hook that stages a change for the export's own walk waits for this."""
    state = {"armed": False}
    real_lstat = os.lstat
    at = str(viewer)

    def watching_lstat(path: Any, *args: Any, **kwargs: Any) -> Any:
        if isinstance(path, str):
            p = os.path.abspath(path)
            if p == at:
                state["armed"] = True
            elif p.startswith(at + os.sep):
                state["armed"] = False
        return real_lstat(path, *args, **kwargs)

    monkeypatch.setattr(os, "lstat", watching_lstat)
    return lambda: state["armed"]


@POSIX_ONLY
def test_export_a_carried_file_adds_no_resolution_of_the_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Each carried source is walked twice, at the check and at the recheck, under the root
    # the run judged. Resolving the root again on each walk lists every directory above
    # the root, so more carried files must not mean more resolutions of the root.
    t = linked_layer(tmp_path)
    manifest = manifest_of(t.via)
    real_standing_root = fsx._standing_root
    calls = [0]

    def standing_root(root: str | os.PathLike[str]) -> str | None:
        calls[0] += 1
        return real_standing_root(root)

    monkeypatch.setattr(fsx, "_standing_root", standing_root)
    assert build_viewer(str(t.via), manifest).wrote
    first = calls[0]
    for i in range(12):
        put(t.R, f"docs/domain/more-{i}.md", f"# more {i}\n")
        put(t.R, f"docs/domain/asset-{i}.txt", f"asset {i}\n")
    calls[0] = 0
    assert build_viewer(str(t.via), manifest).wrote
    monkeypatch.undo()
    content = t.R / ".leji" / "dist" / "content" / "domain"
    assert (content / "more-11.md").is_file() and (content / "asset-11.txt").is_file()
    assert calls[0] == first, (
        f"24 more carried files resolved the root {calls[0] - first} more times"
    )


@POSIX_ONLY
def test_export_a_carried_file_removed_before_its_open_is_left_out_silently(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A source the walk placed that is gone when its open begins is left out of the
    # export with no notice: a vanished file is an ordinary refusal, not a boundary one.
    t = linked_layer(tmp_path)
    put(t.R, "docs/domain/removed.md", "# removed\n")
    put(t.R, "docs/domain/removed.txt", "removed\n")
    manifest = manifest_of(t.via)
    domain = str(t.R / "docs" / "domain")
    names = {"removed.md", "removed.txt"}
    removed: list[str] = []
    real_open = os.open
    armed = armed_after_generation(monkeypatch, t.R / ".leji" / "viewer")

    def removing_open(path: Any, *args: Any, **kwargs: Any) -> int:
        spelled = os.fspath(path)
        name = os.path.basename(spelled)
        if armed() and os.path.dirname(spelled) == domain and name in names - set(removed):
            removed.append(name)
            os.unlink(spelled)
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(os, "open", removing_open)
    said = io.StringIO()
    with contextlib.redirect_stderr(said):
        r = build_viewer(str(t.via), manifest)
    monkeypatch.undo()
    assert sorted(removed) == sorted(names), "each file was removed as its open began"
    content = t.R / ".leji" / "dist" / "content" / "domain"
    assert r.wrote and (content / "glossary.md").is_file()
    assert not (content / "removed.md").exists() and not (content / "removed.txt").exists()
    assert "skipped" not in said.getvalue()


@POSIX_ONLY
@AS_ROOT
def test_export_a_carried_file_under_a_directory_closed_after_enumeration_is_left_out_silently(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The content walk lists a directory the run can then traverse but not list. The walk
    # of each source under it cannot read the name's spelling there, so the source is
    # left out of the export with no notice.
    t = linked_layer(tmp_path)
    put(t.R, "docs/domain/asset.txt", "asset\n")
    manifest = manifest_of(t.via)
    domain = t.R / "docs" / "domain"
    closed = [False]
    real_scandir = os.scandir
    armed = armed_after_generation(monkeypatch, t.R / ".leji" / "viewer")

    def closing_scandir(path: Any = ".") -> Any:
        with real_scandir(path) as it:
            entries: list[Any] = list(it)
        if armed() and not closed[0] and os.fspath(path) == str(domain):
            closed[0] = True
            domain.chmod(0o311)
        return _Listing(entries)

    monkeypatch.setattr(os, "scandir", closing_scandir)
    said = io.StringIO()
    try:
        with contextlib.redirect_stderr(said):
            r = build_viewer(str(t.via), manifest)
    finally:
        monkeypatch.undo()
        domain.chmod(0o755)
    assert closed[0], "the directory was closed after the content walk listed it"
    content = t.R / ".leji" / "dist" / "content"
    assert r.wrote and (content / "overview.md").is_file()
    assert list((content / "domain").glob("*")) == []
    assert "skipped" not in said.getvalue()


@POSIX_ONLY
def test_export_the_chrome_tree_an_entry_linked_out_and_back_is_not_exported(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        put(t.R, "decoy/extra.js", "// not generated\n")
        return t

    def check(t: Linked) -> tuple[str | None, bool]:
        manifest = manifest_of(t.via)
        generate_viewer(str(t.via), manifest)
        out_and_back(t.R, ".leji/viewer/assets/extra", "decoy")
        o = export_outcome(t, "site", manifest)
        return o.refusal, (t.R / "site" / "assets" / "extra").exists()

    same_in_both(tmp_path, make, check, (None, False), "the chrome tree")


# --- leji serve ------------------------------------------------------------------


@POSIX_ONLY
def test_serve_the_content_root_linked_out_and_back_is_refused_at_start(tmp_path: Path) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        out_and_back(t.R, "ctx", "docs")
        return t

    def check(t: Linked) -> str:
        try:
            with serving(t.via, "ctx"):
                return "served"
        except ValueError as e:
            return str(e)

    same_in_both(tmp_path, make, check, 'viewer root "ctx" escapes the layer root', "serve")


@POSIX_ONLY
def test_serve_a_root_that_does_not_exist_reports_the_escape(tmp_path: Path) -> None:
    t = linked_layer(tmp_path)
    with (
        pytest.raises(ValueError, match='viewer root "docs" escapes the layer root'),
        serving(t.base / "missing", "docs"),
    ):
        pass


def serve_tree(at: Path) -> Linked:
    """The serve table's tree: one entry per row under the content mount."""
    t = linked_layer(at)
    docs = t.R / "docs"
    (docs / "inside-link.md").symlink_to(os.path.join("domain", "glossary.md"))
    out_and_back(t.R, "docs/out-and-back.md", "docs/domain/glossary.md")
    (docs / "outside-file.md").symlink_to("../../outside/sentinel.txt")
    (docs / "dangling-out.md").symlink_to("../../outside/missing.md")
    (docs / "loop-one.md").symlink_to("loop-two.md")
    (docs / "loop-two.md").symlink_to("loop-one.md")
    put(t.R, "docs/page/real.html", "<p>a page</p>\n")
    out_and_back(t.R, "docs/page/index.html", "docs/page/real.html")
    return t


SERVE_ROWS = [
    ("/content/domain/glossary.md", 200),
    ("/content/inside-link.md", 200),
    ("/content/out-and-back.md", 403),
    ("/content/dangling-out.md", 403),
    ("/content/loop-one.md", 403),
    ("/content/page", 403),
    ("/content/nothing-here.md", 404),
    ("/content/overview.md", 200),
]


@POSIX_ONLY
def test_serve_the_table_every_path_the_walk_cannot_place_inside_answers_403(
    tmp_path: Path,
) -> None:
    def check(t: Linked) -> list[tuple[str, int]]:
        with serving(t.via, "docs") as port:
            return [(url, request(port, url)[0]) for url, _ in SERVE_ROWS]

    same_in_both(tmp_path, serve_tree, check, SERVE_ROWS, "the serve table")
    t = serve_tree(tmp_path / "linked-out")
    with serving(t.via, "docs") as port:
        assert request(port, "/content/outside-file.md")[0] == 403, "a link to a file outside"


def _overview_out_and_back(t: Linked) -> None:
    (t.R / "docs" / "overview.md").rename(t.R / "docs" / "overview-real.md")
    out_and_back(t.R, "docs/overview.md", "docs/overview-real.md")


def _overview_dangling_out(t: Linked) -> None:
    (t.R / "docs" / "overview.md").unlink()
    (t.R / "docs" / "overview.md").symlink_to("../../outside/overview.md")


def _overview_loop(t: Linked) -> None:
    (t.R / "docs" / "overview.md").unlink()
    (t.R / "docs" / "overview.md").symlink_to("overview-loop.md")
    (t.R / "docs" / "overview-loop.md").symlink_to("overview.md")


def _overview_missing(t: Linked) -> None:
    (t.R / "docs" / "overview.md").unlink()


@POSIX_ONLY
@pytest.mark.parametrize(
    ("plant", "status"),
    [
        (_overview_out_and_back, 403),
        (_overview_dangling_out, 403),
        (_overview_loop, 403),
        (_overview_missing, 404),
    ],
    ids=["out-and-back", "dangling-out", "a-loop", "nothing-there"],
)
def test_serve_the_overview_a_walk_refused_before_the_open_answers_403(
    tmp_path: Path, plant: Callable[[Linked], None], status: int
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        plant(t)
        return t

    def check(t: Linked) -> int:
        with serving(t.via, "docs") as port:
            return request(port, "/content/overview.md")[0]

    same_in_both(tmp_path, make, check, status, "the overview")


@POSIX_ONLY
@AS_ROOT
def test_serve_the_overview_an_operational_failure_of_the_open_answers_404(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    overview = t.R / "docs" / "overview.md"
    overview.chmod(0o000)
    try:
        with serving(t.via, "docs") as port:
            assert request(port, "/content/overview.md")[0] == 404
    finally:
        overview.chmod(0o644)


@POSIX_ONLY
def test_serve_a_context_root_that_is_a_link_inside_the_repository_serves_its_documents(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    (t.R / "docs").rename(t.R / "content")
    (t.R / "docs").symlink_to("content", target_is_directory=True)
    with serving(t.via, "docs") as port:
        assert request(port, "/content/domain/glossary.md")[0] == 200


@POSIX_ONLY
@AS_ROOT
def test_serve_a_document_under_a_directory_the_run_can_traverse_but_not_list_is_refused(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    put(t.R, "docs/closed/note.md", "# note\n")
    closed = t.R / "docs" / "closed"
    closed.chmod(0o311)
    try:
        with serving(t.via, "docs") as port:
            assert request(port, "/content/closed/note.md")[0] == 403
    finally:
        closed.chmod(0o755)


@POSIX_ONLY
def test_serve_the_fingerprint_an_agents_bound_path_linked_outside_keeps_the_cache_key(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    manifest_path = t.R / "leji.json"
    m = json.loads(manifest_path.read_text(encoding="utf-8"))
    m["agents"] = {**(m.get("agents") or {}), "outside": "docs/agents/outside.md"}
    manifest_path.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")
    put(t.outside, "outside.md", "# outside\n")
    (t.R / "docs" / "agents" / "outside.md").symlink_to("../../../outside/outside.md")
    glossary = t.R / "docs" / "domain" / "glossary.md"
    original = glossary.read_bytes()
    # The sidebar labels a document by its frontmatter title, else by its file name, so
    # the glossary gains a title in the bytes its summary held: the same size, and a
    # label only a refreshed sidebar carries.
    summary = b"summary: What invoice, credit note, and settlement mean at Acme."
    retitled = b"summary: Terms.\ntitle: "
    label = "Z" * (len(summary) - len(retitled))
    changed = original.replace(summary, retitled + label.encode("ascii"), 1)
    assert len(changed) == len(original) and changed != original, (
        "the glossary has a summary to retitle in place"
    )
    with serving(t.via, "docs") as port:
        first = request(port, "/content/_sidebar.md")[1].decode("utf-8")
        assert "Glossary" in first and label not in first, (
            "the sidebar labels the glossary by its file name"
        )
        # The same size and time, other bytes: only a moved cache key would show them.
        st = os.stat(glossary)
        glossary.write_bytes(changed)
        os.utime(glossary, ns=(st.st_atime_ns, st.st_mtime_ns))
        later = st.st_mtime_ns + 60 * 10**9
        os.utime(t.outside / "outside.md", ns=(later, later))
        second = request(port, "/content/_sidebar.md")[1].decode("utf-8")
        assert second == first, "the cached sidebar is served"


# --- the viewer ------------------------------------------------------------------


@POSIX_ONLY
def test_viewer_a_profile_source_linked_out_and_back_is_not_served(tmp_path: Path) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        bound = t.R / "docs" / "agents" / "thought-partner.md"
        put(t.R, "kept/thought-partner.md", bound.read_text(encoding="utf-8"))
        bound.unlink()
        out_and_back(t.R, "docs/agents/thought-partner.md", "kept/thought-partner.md")
        return t

    def check(t: Linked) -> tuple[bool, bool]:
        manifest = manifest_of(t.via)
        generate_viewer(str(t.via), manifest)
        sidebar = (t.R / ".leji" / "viewer" / "_sidebar.md").read_text(encoding="utf-8")
        page = resolved_profile_page(str(t.via), manifest, "docs/agents/thought-partner.md")
        return "agents/thought-partner.md" in sidebar, page is not None

    same_in_both(tmp_path, make, check, (False, False), "the bound profile")


@POSIX_ONLY
def test_viewer_the_route_walk_under_a_context_root_linked_out_and_back_is_empty(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        out_and_back(t.R, "ctx", "docs")
        return t

    def check(t: Linked) -> list[str]:
        manifest = {**manifest_of(t.via), "rootPath": "ctx/"}
        return walk_route_files(str(t.via), manifest)  # type: ignore[arg-type]

    same_in_both(tmp_path, make, check, [], "the route walk")


@POSIX_ONLY
@AS_ROOT
def test_viewer_the_route_walk_lists_a_file_in_a_directory_the_run_can_list_not_search(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    put(t.R, "docs/locked/note.md", "# note\n")
    locked = t.R / "docs" / "locked"
    locked.chmod(0o444)
    try:
        assert "locked/note.md" in walk_route_files(str(t.via), manifest_of(t.via))
    finally:
        locked.chmod(0o755)


@POSIX_ONLY
def test_viewer_the_generation_target_linked_out_and_back_is_refused_as_outside(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        (t.R / "kept-viewer").mkdir()
        out_and_back(t.R, ".leji/viewer", "kept-viewer")
        return t

    def check(t: Linked) -> list[str]:
        findings = generate_viewer(str(t.via), manifest_of(t.via)).findings
        return [f.message for f in findings if f.rule == "viewer-target-refused"]

    same_in_both(
        tmp_path,
        make,
        check,
        [
            (
                "refusing to generate the viewer: .leji/viewer/ resolves outside the "
                "repository; remove the symlink"
            )
        ],
        "the generation target",
    )


@POSIX_ONLY
def test_viewer_an_overview_linked_out_and_back_resolves_outside_the_layer_root(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        _overview_out_and_back(t)
        return t

    def check(t: Linked) -> list[str]:
        findings = generate_viewer(str(t.via), manifest_of(t.via)).findings
        return [
            f.rule for f in findings if f.message == "overview.md resolves outside the layer root"
        ]

    same_in_both(tmp_path, make, check, ["artifact-parse"], "the overview")


@POSIX_ONLY
def test_viewer_a_pin_and_a_homepage_linked_out_and_back_are_unresolved(tmp_path: Path) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        out_and_back(t.R, "docs/pinned.md", "docs/domain/glossary.md")
        return t

    def check(t: Linked) -> list[str]:
        manifest = {
            **manifest_of(t.via),
            "viewer": {"pins": ["docs/pinned.md"], "homepage": "pinned.md"},
        }
        findings = generate_viewer(str(t.via), manifest).findings  # type: ignore[arg-type]
        return sorted(
            f.rule for f in findings if f.rule in ("viewer-pin-missing", "viewer-path-missing")
        )

    same_in_both(
        tmp_path,
        make,
        check,
        ["viewer-path-missing", "viewer-pin-missing"],
        "the pin and the homepage",
    )


# --- the other commands ----------------------------------------------------------


@POSIX_ONLY
def test_badge_a_parent_of_out_linked_out_and_back_must_resolve_inside(tmp_path: Path) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        (t.R / "kept-badge").mkdir()
        out_and_back(t.R, "badges", "kept-badge")
        return t

    same_in_both(
        tmp_path,
        make,
        lambda t: badge_run(str(t.via), "badges/leji.svg").usage_error,
        '--out "badges/leji.svg" must resolve inside the repository',
        "the badge",
    )


@POSIX_ONLY
def test_validate_a_legacy_leji_linked_out_and_back_is_not_reported(tmp_path: Path) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at)
        (t.R / "kept-tree").mkdir()
        out_and_back(t.R, "docs/.leji", "kept-tree")
        return t

    same_in_both(
        tmp_path,
        make,
        lambda t: any(f.rule == "legacy-leji-dir" for f in validate_layer(str(t.via)).findings),
        False,
        "the legacy test",
    )


@POSIX_ONLY
def test_validate_and_conformance_the_index_and_changelog_linked_out_and_back_escape(
    tmp_path: Path,
) -> None:
    artifacts = ("docs/context-index.json", "docs/context-changelog.json")

    def make(at: Path) -> Linked:
        t = linked_layer(at)
        for rel in artifacts:
            kept = rel.replace("docs/", "kept/")
            put(t.R, kept, (t.R / rel).read_text(encoding="utf-8"))
            (t.R / rel).unlink()
            out_and_back(t.R, rel, kept)
        return t

    def check(t: Linked) -> tuple[list[str], str | None]:
        errors = [f.path for f in validate_layer(str(t.via)).findings if f.severity == "error"]
        items = conformance_report(str(t.via)).items
        return (
            sorted(p for p in errors if p in artifacts),
            next((i.status for i in items if i.id == "changelog"), None),
        )

    same_in_both(
        tmp_path,
        make,
        check,
        (sorted(artifacts), "fail"),
        "the artifact tests",
    )


def install(env_dir: Path, version: str = "1.4.0") -> None:
    """An environment the hand-off reads: the console script and one distribution's
    metadata, written as an install would leave them."""
    script = env_dir / ("Scripts" if WINDOWS else "bin") / "leji"
    put(script.parent, script.name, "#!/bin/sh\n")
    script.chmod(0o755)
    site = env_dir / "lib" / "python3.13" / "site-packages"
    put(site, f"leji-{version}.dist-info/METADATA", f"Name: leji\nVersion: {version}\n\n")


def handoff_layer(at: Path) -> Linked:
    """The hand-off's eligible repository, with its environment installed."""
    t = linked_layer(at, HANDOFF)
    install(t.R / ".venv")
    return t


def handoff(t: Linked) -> bool:
    return (
        resolve_local_cli(["validate", "--root", str(t.via)], {}, sys.platform, NOT_SELF)
        is not None
    )


@POSIX_ONLY
def test_the_handoff_an_eligible_repository_under_a_linked_root_hands_off(tmp_path: Path) -> None:
    assert handoff(handoff_layer(tmp_path)) is True


@POSIX_ONLY
def test_the_handoff_the_deciding_bytes_linked_out_and_back_do_not_hand_off(
    tmp_path: Path,
) -> None:
    def spec_line(at: Path) -> Linked:
        t = handoff_layer(at)
        (t.R / "leji.json").rename(t.R / "kept-leji.json")
        out_and_back(t.R, "leji.json", "kept-leji.json")
        return t

    same_in_both(tmp_path / "spec-line", spec_line, handoff, False, "the spec line")

    def metadata(at: Path) -> Linked:
        t = handoff_layer(at)
        site = t.R / ".venv" / "lib" / "python3.13" / "site-packages"
        (site / "leji-1.4.0.dist-info").rename(t.R / "kept-dist-info")
        out_and_back(
            t.R, ".venv/lib/python3.13/site-packages/leji-1.4.0.dist-info", "kept-dist-info"
        )
        return t

    same_in_both(tmp_path / "metadata", metadata, handoff, False, "the installed metadata")

    def script(at: Path) -> Linked:
        t = handoff_layer(at)
        (t.R / ".venv" / "bin" / "leji").rename(t.R / "kept-leji")
        out_and_back(t.R, ".venv/bin/leji", "kept-leji")
        return t

    same_in_both(tmp_path / "script", script, handoff, False, "the console script")


@POSIX_ONLY
def test_the_handoff_the_environments_listings_linked_out_and_back_do_not_hand_off(
    tmp_path: Path,
) -> None:
    def lib(at: Path) -> Linked:
        t = handoff_layer(at)
        (t.R / ".venv" / "lib").rename(t.R / "kept-lib")
        out_and_back(t.R, ".venv/lib", "kept-lib")
        return t

    same_in_both(tmp_path / "lib", lib, handoff, False, "the environment's lib")

    def site(at: Path) -> Linked:
        t = handoff_layer(at)
        (t.R / ".venv" / "lib" / "python3.13" / "site-packages").rename(t.R / "kept-site")
        out_and_back(t.R, ".venv/lib/python3.13/site-packages", "kept-site")
        return t

    same_in_both(tmp_path / "site", site, handoff, False, "the site-packages directory")


def history_layer(at: Path) -> Linked:
    """A layer whose changelog is committed, for the history check's HEAD read."""
    t = linked_layer(at)
    committed(t.R)
    return t


@POSIX_ONLY
def test_git_a_declared_path_linked_out_and_back_has_no_baseline(tmp_path: Path) -> None:
    def make(at: Path) -> Linked:
        t = history_layer(at)
        out_and_back(t.R, "docs/head-link.json", CHANGELOG_REL)
        return t

    same_in_both(
        tmp_path, make, lambda t: git_show_head(str(t.via), "docs/head-link.json"), None, "HEAD"
    )


@POSIX_ONLY
def test_git_the_head_read_hands_git_the_location_relative_to_the_top_level(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A file git opens itself is beyond a Python-level recorder, so the argument list the
    # HEAD read hands git is recorded instead: it names where the declared path leads.
    t = history_layer(tmp_path)
    (t.R / "docs" / "head-alias.json").symlink_to("context-changelog.json")
    handed: list[list[str]] = []
    real_run = subprocess.run

    def run(args: Any, *rest: Any, **kwargs: Any) -> Any:
        if isinstance(args, list) and "show" in args:
            handed.append([str(a) for a in args])
        return real_run(args, *rest, **kwargs)

    monkeypatch.setattr(subprocess, "run", run)
    assert git_show_head(str(t.via), "docs/head-alias.json") is not None
    assert handed and handed[-1][-1] == f"HEAD:{CHANGELOG_REL}"


@POSIX_ONLY
def test_git_a_declared_path_with_a_trailing_separator_reads_its_head_copy(tmp_path: Path) -> None:
    t = history_layer(tmp_path)
    expected = (t.R / CHANGELOG_REL).read_text(encoding="utf-8")
    assert git_show_head(str(t.via), f"{CHANGELOG_REL}/") == expected


@POSIX_ONLY
def test_git_a_declared_path_through_a_chain_of_64_links_reads_its_head_copy(
    tmp_path: Path,
) -> None:
    t = history_layer(tmp_path)
    for i in range(64):
        target = "context-changelog.json" if i == 63 else f"chain-{i + 1}.json"
        (t.R / "docs" / f"chain-{i}.json").symlink_to(target)
    expected = (t.R / CHANGELOG_REL).read_text(encoding="utf-8")
    assert git_show_head(str(t.via), "docs/chain-0.json") == expected


@POSIX_ONLY
def test_git_a_declared_path_missing_from_the_working_tree_reads_its_head_copy(
    tmp_path: Path,
) -> None:
    t = history_layer(tmp_path)
    expected = (t.R / CHANGELOG_REL).read_text(encoding="utf-8")
    (t.R / CHANGELOG_REL).unlink()
    assert git_show_head(str(t.via), CHANGELOG_REL) == expected


@POSIX_ONLY
def test_git_a_declared_path_in_another_letter_case_reads_its_head_copy(tmp_path: Path) -> None:
    t = history_layer(tmp_path)
    if not (t.R / CHANGELOG_REL.upper()).exists():
        pytest.skip("case-sensitive volume")
    expected = (t.R / CHANGELOG_REL).read_text(encoding="utf-8")
    assert git_show_head(str(t.via), "docs/CONTEXT-CHANGELOG.JSON") == expected


@POSIX_ONLY
def test_the_ecosystem_report_a_root_manifest_linked_out_and_back_is_refused(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at, None)
        put(t.R, "kept/package.json", '{"name":"x"}\n')
        out_and_back(t.R, "package.json", "kept/package.json")
        return t

    def check(t: Linked) -> str | None:
        records = detect_ecosystem(str(t.via)).all
        return next((r.status for r in records if r.ecosystem == "node"), None)

    same_in_both(tmp_path, make, check, "refused-evidence", "the node record")


@POSIX_ONLY
def test_the_write_plan_a_planned_path_under_a_parent_linked_out_and_back_is_to_create(
    tmp_path: Path,
) -> None:
    def make(at: Path) -> Linked:
        t = linked_layer(at, None)
        put(t.R, "kept/planned.md", "# already here\n")
        out_and_back(t.R, "planned-dir", "kept")
        return t

    def check(t: Linked) -> list[str]:
        plan = build_write_plan(str(t.via), [PlannedWrite("planned-dir/planned.md", "")])
        return [e.status for e in plan]

    same_in_both(tmp_path, make, check, ["create"], "the plan line")


SUBMODULE_URL = "https://example.org/acme/shared-context.git"


def submodule_layer(at: Path) -> tuple[Linked, str]:
    t = linked_layer(at, None)
    sub = t.R / "kept-sub"
    put(sub, "README.md", "# shared\n")
    committed(sub)
    pin = git(sub, "rev-parse", "HEAD")
    put(t.R, ".gitmodules", f'[submodule "shared"]\n\tpath = shared\n\turl = {SUBMODULE_URL}\n')
    out_and_back(t.R, "shared", "kept-sub")
    return t, pin


@POSIX_ONLY
def test_mounts_a_submodule_path_linked_out_and_back_is_not_an_object_source(
    tmp_path: Path,
) -> None:
    identity = normalize_source(SUBMODULE_URL)
    assert identity is not None
    pins: dict[str, str] = {}

    def make(at: Path) -> Linked:
        t, pin = submodule_layer(at)
        pins[str(t.via)] = pin
        return t

    def check(t: Linked) -> int:
        mount = MountDecl(name="shared", source=SUBMODULE_URL, pin=pins[str(t.via)])
        return len(object_source_candidates(str(t.via), mount, identity)[0])

    same_in_both(tmp_path, make, check, 0, "the submodule candidates")


# --- the location form holds the resolved root as its own resolution -------------


# The three-way form hands the resolved root to two calls, so they run one walk only if
# the location form, handed that root, resolves it to itself.
@POSIX_ONLY
def test_the_location_form_hands_the_resolved_root_back_unchanged_under_a_linked_root(
    tmp_path: Path,
) -> None:
    t = linked_layer(tmp_path)
    assert resolved_under_root(str(t.R), str(t.R)) == str(t.R)
    assert resolved_under_root(str(t.via), str(t.via)) == str(t.R)
    upper = str(t.via).upper()
    if upper != str(t.via) and os.path.exists(upper):
        # A case-insensitive volume, with the root given in another letter case.
        R = guard_root(upper)
        assert R == str(t.R)
        assert resolved_under_root(R, R) == str(t.R)
        assert resolved_under_root(upper, upper) == str(t.R)


# --- Python's reading of a relative --out ----------------------------------------


@pytest.mark.parametrize("out", ["site", "./site", "site/", "a//b", "a/./b/", "deep/er"])
def test_the_lexical_out_join_gives_what_pathlib_gives_for_an_out_with_no_dotdot(
    out: str,
) -> None:
    # The relative `--out` is joined and cleaned as text, so a `..` cancels the name
    # before it; for every `--out` without one the join answers as the pathlib join it
    # replaced did, so only the reading of `..` moves.
    root = os.path.abspath(os.sep + "root")
    assert os.path.normpath(os.path.join(root, out)) == str(Path(root) / out)


@pytest.mark.parametrize("out", ["x", ".\\x", "x\\", "a\\\\b", "C:x", "\\x", "D:x", "c:x"])
def test_the_lexical_out_join_gives_what_pathlib_gives_under_ntpath_rules(out: str) -> None:
    # The same comparison under Windows rules, on any platform: a drive-relative or a
    # rooted operand is taken by both joins the same way.
    root = "C:\\root"
    joined = ntpath.normpath(ntpath.join(root, out))
    expected = str(PureWindowsPath(root) / out)
    if sys.version_info < (3, 11):
        # Python 3.10's ntpath.join takes the operand's drive spelling when the two drives
        # match ignoring case (`c:x` gives `c:\root\x`), where 3.11 and later keep the
        # root's. A Windows drive letter is case-insensitive, so both name the same place.
        drive, rest = ntpath.splitdrive(joined)
        want_drive, want_rest = ntpath.splitdrive(expected)
        assert (drive.upper(), rest) == (want_drive.upper(), want_rest)
    else:
        assert joined == expected


# --- the route walk's file-child selections and the chrome copy's order ----------


class _Attributes:
    """What a Windows listing's ``stat(follow_symlinks=False)`` holds for a reparse point,
    read from the listing itself."""

    st_file_attributes = stat.FILE_ATTRIBUTE_REPARSE_POINT


class _ListedEntry:
    """One listing entry a directory read hands back: a plain file by its type, whose
    attributes say it is a reparse point."""

    def __init__(self, directory: str, name: str) -> None:
        self.name = name
        self.path = os.path.join(directory, name)

    def is_symlink(self) -> bool:
        return False

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        return True

    def is_dir(self, *, follow_symlinks: bool = True) -> bool:
        return False

    def stat(self, *, follow_symlinks: bool = True) -> _Attributes:
        return _Attributes()


class _Listing:
    """A scandir result holding the given entries, used as scandir is."""

    def __init__(self, entries: list[Any]) -> None:
        self._entries = iter(entries)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def close(self) -> None:
        return None

    def __iter__(self) -> Self:
        return self

    def __next__(self) -> Any:
        return next(self._entries)


def plain_layer(at: Path) -> Path:
    R = Path(os.path.realpath(at)) / "repo"
    copy_tree(EXAMPLE, R)
    return R


def test_route_walk_walks_an_entry_marked_as_a_reparse_point(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    R = plain_layer(tmp_path)
    domain = str(R / "docs" / "domain")
    marked = os.path.join(domain, "marked.md")
    real_scandir = os.scandir
    real_location = viewer_cmd.resolved_under_root

    def scandir(path: Any = ".") -> Any:
        with real_scandir(path) as it:
            entries: list[Any] = list(it)
        if os.fspath(path) == domain:
            entries.append(_ListedEntry(domain, "marked.md"))
        return _Listing(entries)

    def location(root: str, abs_path: str) -> str | None:
        return None if abs_path == marked else real_location(root, abs_path)

    # The listing carries each entry's attributes where the platform's listing does; the
    # wiring holds the rule to that reading on every platform.
    monkeypatch.setattr(viewer_cmd, "_LISTING_CARRIES_ATTRIBUTES", True)
    monkeypatch.setattr(os, "scandir", scandir)
    monkeypatch.setattr(viewer_cmd, "resolved_under_root", location)
    walked = walk_route_files(str(R), manifest_of(R))
    monkeypatch.undo()
    assert "domain/glossary.md" in walked, "the plain siblings are listed"
    assert "domain/marked.md" not in walked, "the entry the walk refuses is left out"


@pytest.mark.skipif(WINDOWS, reason="the plain spelling names the device on Windows")
def test_route_walk_walks_a_name_win32_reads_as_a_device(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    R = plain_layer(tmp_path)
    put(R, "docs/NUL.md", "# a device name\n")
    put(R, "docs/aux/inner.md", "# under a device-named directory\n")
    manifest = manifest_of(R)
    device = str(R / "docs" / "NUL.md")
    inner = str(R / "docs" / "aux" / "inner.md")
    walked = walk_route_files(str(R), manifest)
    assert "NUL.md" in walked, "off Windows the walk applies no device rule"
    assert "aux/inner.md" in walked
    handed: list[str] = []
    real_location = viewer_cmd.resolved_under_root

    def location(root: str, abs_path: str) -> str | None:
        handed.append(abs_path)
        return None if abs_path == device else real_location(root, abs_path)

    monkeypatch.setattr(viewer_cmd, "resolved_under_root", location)
    walked = walk_route_files(str(R), manifest)
    monkeypatch.undo()
    assert device in handed, "the device-named file is handed to the walk"
    assert "NUL.md" not in walked, "and left out when the walk refuses it"
    assert inner not in handed, "a plain name under a device-named directory is not selected"
    assert "aux/inner.md" in walked


def test_chrome_copy_walks_a_file_before_any_test_follows_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    R = plain_layer(tmp_path)
    manifest = manifest_of(R)
    chrome = str(R / ".leji" / "viewer" / "_manifest.md")
    real_location = export_cmd.resolved_under_root
    real_is_file = Path.is_file
    tested: list[str] = []

    def location(root: str, abs_path: str) -> str | None:
        return None if abs_path == chrome else real_location(root, abs_path)

    def is_file(self: Path, *args: Any, **kwargs: Any) -> bool:
        tested.append(str(self))
        return real_is_file(self, *args, **kwargs)

    monkeypatch.setattr(export_cmd, "resolved_under_root", location)
    monkeypatch.setattr(Path, "is_file", is_file)
    with pytest.raises(RuntimeError) as refused:
        build_viewer(str(R), manifest, "site")
    monkeypatch.undo()
    assert str(refused.value) == (
        'refusing to export ".leji/viewer/_manifest.md": the export carries only generated '
        "files from .leji/viewer/"
    )
    assert chrome not in tested, "no test that follows a link named the file before its walk"


# --- the two Windows behaviours --------------------------------------------------

_FSCTL_SET_REPARSE_POINT = 0x000900A4
#: A Microsoft tag with the name-surrogate bit that is neither the symbolic-link tag nor
#: the mount-point tag: the one kind of entry the walk refuses as unclassifiable.
_IO_REPARSE_TAG_LX_SYMLINK = 0xA000001D


def _set_reparse_point(path: str, tag: int, data: bytes) -> None:
    """Make the existing file at ``path`` a reparse point with ``tag``."""
    import ctypes
    from ctypes import wintypes

    # The Windows-only names, which the type stubs leave out on every other platform.
    win: Any = ctypes
    kernel32 = win.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    kernel32.CreateFileW.restype = wintypes.HANDLE
    kernel32.DeviceIoControl.argtypes = [
        wintypes.HANDLE,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
        wintypes.LPVOID,
    ]
    kernel32.DeviceIoControl.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    generic_write, open_existing = 0x40000000, 3
    open_reparse_point, backup_semantics = 0x00200000, 0x02000000
    handle = kernel32.CreateFileW(
        path, generic_write, 0, None, open_existing, open_reparse_point | backup_semantics, None
    )
    if handle in (None, wintypes.HANDLE(-1).value):
        raise win.WinError(win.get_last_error())
    try:
        buffer = struct.pack("<IHH", tag, len(data), 0) + data
        returned = wintypes.DWORD(0)
        if not kernel32.DeviceIoControl(
            handle,
            _FSCTL_SET_REPARSE_POINT,
            ctypes.create_string_buffer(buffer, len(buffer)),
            len(buffer),
            None,
            0,
            ctypes.byref(returned),
            None,
        ):
            raise win.WinError(win.get_last_error())
    finally:
        kernel32.CloseHandle(handle)


@pytest.mark.skipif(not WINDOWS, reason="Windows reparse points and device names")
def test_windows_route_walk_leaves_out_entries_the_walk_refuses(tmp_path: Path) -> None:
    R = plain_layer(tmp_path)
    docs = R / "docs"
    surrogate = docs / "surrogate.md"
    surrogate.write_text("# a reparse point\n", encoding="utf-8")
    _set_reparse_point(str(surrogate), _IO_REPARSE_TAG_LX_SYMLINK, b"\x02\x00\x00\x00target")
    # The plain spelling names the device, so the file is made and removed through the
    # extended namespace.
    device = "\\\\?\\" + str(docs / "NUL.md")
    with open(device, "w", encoding="utf-8") as fh:
        fh.write("# a device name\n")
    try:
        walked = walk_route_files(str(R), manifest_of(R))
    finally:
        os.remove(device)
        os.remove(surrogate)
    assert "domain/glossary.md" in walked, "the plain siblings are listed"
    assert "surrogate.md" not in walked, "a name-surrogate reparse point is left out"
    assert "NUL.md" not in walked, "a name Win32 reads as a device is left out"


@pytest.mark.skipif(not WINDOWS, reason="Windows junctions")
def test_windows_chrome_tree_does_not_descend_a_junction_out(tmp_path: Path) -> None:
    # CPython's own junction maker, which the type stubs leave out off Windows.
    winapi: Any = importlib.import_module("_winapi")
    R = plain_layer(tmp_path)
    manifest = manifest_of(R)
    outside = Path(os.path.realpath(tmp_path)) / "outside"
    put(outside, "planted.js", "// outside the repository\n")
    generate_viewer(str(R), manifest)
    winapi.CreateJunction(str(outside), str(R / ".leji" / "viewer" / "assets" / "planted"))
    build_viewer(str(R), manifest, "site")
    assert not (R / "site" / "assets" / "planted").exists(), "the junction out is not descended"


# --- no native resolver is handed a path below the root --------------------------


def _under(p: str, directory: str) -> bool:
    return p == directory or p.startswith(directory.rstrip(os.sep) + os.sep)


@dataclass
class _Call:
    """One call the recorder saw: the operation, the entry point, the path it named,
    whether the root's own resolution was on its stack, and whether the entry follows
    a final link."""

    op: str
    fn: str
    path: str
    root: bool
    follows: bool


#: The ``os`` entry points the containment walk's own proof replaces, and whether each
#: follows a final link.
_FOLLOWS = {
    "lstat": False,
    "readlink": False,
    "stat": True,
    "listdir": True,
    "open": True,
    "scandir": True,
}


@dataclass
class _Recorder:
    """Replaces the ``os`` entry points, ``os.path.realpath``, the builtin and ``io``
    opens and the ``pathlib`` reads, records every call an operation makes with the
    frame names it was made from, and runs operations one at a time. Its kernel
    simulator follows each recorded path's links by hand from the root with the original
    functions, so what it reaches is what a following call would reach."""

    t: Linked
    calls: list[_Call] = field(default_factory=list)
    op: str | None = None
    #: Each open descriptor's path: a lookup relative to one (``dir_fd``) is read as that
    #: directory plus the name, and one relative to a descriptor not seen opened fails.
    opened: dict[int, str] = field(default_factory=dict)

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self._lstat = os.lstat
        self._readlink = os.readlink
        for name, follows in _FOLLOWS.items():
            monkeypatch.setattr(os, name, self._wrap(f"os.{name}", getattr(os, name), follows))
        real_close = os.close

        def close(fd: int) -> None:
            self.opened.pop(fd, None)
            real_close(fd)

        monkeypatch.setattr(os, "close", close)
        monkeypatch.setattr(
            os.path, "realpath", self._wrap("os.path.realpath", os.path.realpath, True)
        )
        monkeypatch.setattr(builtins, "open", self._wrap("open", builtins.open, True))
        monkeypatch.setattr(io, "open", self._wrap("io.open", io.open, True))
        for name in ("open", "read_text", "read_bytes"):
            monkeypatch.setattr(Path, name, self._wrap(f"Path.{name}", getattr(Path, name), True))
        route_pathlib_through_os(monkeypatch)

    def _wrap(self, fn: str, original: Callable[..., Any], follows: bool) -> Callable[..., Any]:
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            path = args[0] if args else kwargs.get("path", kwargs.get("file"))
            fd = kwargs.get("dir_fd")
            if fd is not None and self.op is not None:
                if fd not in self.opened:
                    pytest.fail(f"a lookup relative to a descriptor not seen opened: {path}")
                path = os.path.join(self.opened[fd], path)
            self.record(fn, path, follows and kwargs.get("follow_symlinks", True))
            result = original(*args, **kwargs)
            if fn == "os.open" and isinstance(path, str):
                self.opened[result] = path.removesuffix(os.sep + ".")
            return result

        return wrapper

    def record(self, fn: str, path: Any, follows: bool) -> None:
        if self.op is None or not isinstance(path, (str, os.PathLike)):
            return
        p = os.fspath(path)
        if not isinstance(p, str):
            return
        names: list[str] = []
        frame = sys._getframe(1)
        while frame is not None:
            names.append(frame.f_code.co_name)
            frame = frame.f_back  # type: ignore[assignment]
        self.calls.append(_Call(self.op, fn, p, "_resolve_root" in names, follows))

    def run(self, ops: dict[str, Callable[[], object]]) -> dict[str, object]:
        results: dict[str, object] = {}
        for name, op in ops.items():
            self.op = name
            try:
                results[name] = op()
            except Exception as e:  # noqa: BLE001 - a raise is an answer here
                results[name] = ("threw", repr(e))
            finally:
                self.op = None
        return results

    def simulate(self, p: str, follow_final: bool) -> list[str]:
        """Every location a kernel following the links in ``p`` by hand from the root
        would reach. A path spelled through the root as the commands received it starts at
        the resolved root, since that link is the root's own; any other path is reached
        as is."""
        R, via = str(self.t.R), str(self.t.via)

        def on_root(q: str) -> str | None:
            if _under(q, via):
                return R + q[len(via) :]
            return q if _under(q, R) else None

        start = on_root(p)
        if start is None:
            return [p]
        rest = [n for n in start[len(R) :].split(os.sep) if n]
        loc = R
        out: list[str] = []
        hops = 0
        while rest:
            name = rest.pop(0)
            if name == ".":
                continue
            if name == "..":
                loc = os.path.dirname(loc)
                out.append(loc)
                if not _under(loc, R):
                    return out
                continue
            nxt = os.path.join(loc, name)
            out.append(nxt)
            try:
                st: os.stat_result | None = self._lstat(nxt)
            except (OSError, ValueError):
                st = None
            if (
                st is not None
                and stat.S_ISLNK(st.st_mode)
                and (rest or follow_final)
                and hops < 300
            ):
                hops += 1
                target = self._readlink(nxt)
                if os.path.isabs(target):
                    entered = on_root(target)
                    if entered is None:
                        out.append(target)
                        return out
                    rest[0:0] = [n for n in entered[len(R) :].split(os.sep) if n]
                    loc = R
                else:
                    rest[0:0] = [n for n in target.split(os.sep) if n]
                continue
            loc = nxt
        return out


def _recorder_canary(rec: _Recorder, directory: Path) -> None:
    """Each patched entry, called once on a known path the way the commands call it, must
    be recorded: a ``pathlib`` that reached a file some other way would otherwise pass
    the test unseen."""
    known = directory / "known.txt"
    known.write_text("known\n", encoding="utf-8")
    link = directory / "known-link"
    link.symlink_to("known.txt")
    probes: dict[str, tuple[Callable[[], object], Path]] = {
        "os.lstat": (lambda: os.lstat(known), known),
        "os.readlink": (lambda: os.readlink(link), link),
        "os.stat": (lambda: os.stat(known), known),
        "os.listdir": (lambda: os.listdir(directory), directory),
        "os.open": (lambda: os.close(os.open(known, os.O_RDONLY)), known),
        "os.scandir": (lambda: list(os.scandir(directory)), directory),
        "os.path.realpath": (lambda: os.path.realpath(known), known),
        "open": (lambda: open(known, encoding="utf-8").close(), known),
        # The `io` name pathlib opens through, which rebinding the builtin does not move.
        "io.open": (lambda: io.open(known, encoding="utf-8").close(), known),  # noqa: UP020
        "Path.open": (lambda: known.open(encoding="utf-8").close(), known),
        "Path.read_text": (lambda: known.read_text(encoding="utf-8"), known),
        "Path.read_bytes": (lambda: known.read_bytes(), known),
    }
    # The pathlib and os.path tests a command makes reach a patched entry too.
    reached: dict[str, tuple[Callable[[], object], str]] = {
        "Path.is_file": (known.is_file, "os.stat"),
        "Path.is_dir": (directory.is_dir, "os.stat"),
        "Path.exists": (known.exists, "os.stat"),
        # `os.lstat`, or `os.stat` told not to follow, by the interpreter's version.
        "Path.is_symlink": (link.is_symlink, "os."),
        "Path.iterdir": (lambda: list(directory.iterdir()), "os."),
        "os.path.isdir": (lambda: os.path.isdir(directory), "os.stat"),
        "os.path.isfile": (lambda: os.path.isfile(known), "os.stat"),
        "os.path.exists": (lambda: os.path.exists(known), "os.stat"),
    }
    missed: list[str] = []
    for name, (probe, at) in probes.items():
        rec.calls.clear()
        rec.run({"canary": probe})
        if not any(c.fn == name and c.path == str(at) for c in rec.calls):
            missed.append(name)
    for name, (probe, entry) in reached.items():
        rec.calls.clear()
        rec.run({"canary": probe})
        if not any(c.fn.startswith(entry) for c in rec.calls):
            missed.append(name)
    rec.calls.clear()
    assert missed == [], f"the recorder does not see: {missed}"


def recorder_tree(at: Path) -> tuple[Linked, str]:
    """One fixture holding a link out of the repository and back at every site the
    recorder drives, with ``outside/`` present."""
    t = linked_layer(at)
    put(t.R, "published/index.html", f"{EXPORT_MARKER}-->\n")
    out_and_back(t.R, ".leji/dist", "published")
    (t.R / "landing").mkdir()
    out_and_back(t.R, "via-out", "landing")
    out_and_back(t.R, "docs/out-and-back.md", "docs/domain/glossary.md")
    out_and_back(t.R, "docs/linked-dir", "docs/domain")
    (t.R / "kept-badge").mkdir()
    out_and_back(t.R, "badges", "kept-badge")
    (t.R / "kept-tree").mkdir()
    out_and_back(t.R, "docs/.leji", "kept-tree")
    # The hand-off: an eligible repository whose environment's listing leaves the root.
    for name in ("pyproject.toml", "uv.lock"):
        shutil.copy(HANDOFF / name, t.R / name)
    install(t.R / ".venv")
    (t.R / ".venv" / "lib").rename(t.R / "kept-lib")
    out_and_back(t.R, ".venv/lib", "kept-lib")
    put(t.R, "kept-node/package.json", '{"name":"x"}\n')
    out_and_back(t.R, "package.json", "kept-node/package.json")
    put(t.R, "kept-plan/planned.md", "# already here\n")
    out_and_back(t.R, "planned-dir", "kept-plan")
    sub = t.R / "kept-sub"
    put(sub, "README.md", "# shared\n")
    committed(sub)
    pin = git(sub, "rev-parse", "HEAD")
    put(t.R, ".gitmodules", f'[submodule "shared"]\n\tpath = shared\n\turl = {SUBMODULE_URL}\n')
    out_and_back(t.R, "shared", "kept-sub")
    committed(t.R)
    out_and_back(t.R, "docs/head-link.json", CHANGELOG_REL)
    return t, pin


@POSIX_ONLY
def test_acceptance_no_native_resolver_is_handed_a_path_below_the_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    t, pin = recorder_tree(tmp_path / "fixture")
    canary = Path(os.path.realpath(tmp_path)) / "canary"
    canary.mkdir()
    cwd = Path(os.path.realpath(tmp_path)) / "cwd"
    cwd.mkdir()
    monkeypatch.chdir(cwd)
    identity = normalize_source(SUBMODULE_URL)
    assert identity is not None
    root = str(t.via)
    rec = _Recorder(t)
    rec.install(monkeypatch)
    _recorder_canary(rec, canary)

    def manifest() -> Manifest:
        return manifest_of(t.via)

    def serve() -> list[int]:
        with serving(t.via, "docs") as port:
            return [
                request(port, url)[0]
                for url in (
                    "/content/out-and-back.md",
                    "/content/linked-dir/glossary.md",
                    "/content/overview.md",
                    "/content/_sidebar.md",
                )
            ]

    ops: dict[str, Callable[[], object]] = {
        "export, the default output": lambda: build_viewer(root, manifest()),
        "export, a parent of --out": lambda: build_viewer(root, manifest(), "via-out/site"),
        "export, a written export": lambda: build_viewer(root, manifest(), "site").wrote,
        "serve": serve,
        "viewer, the route walk": lambda: walk_route_files(root, manifest()),
        "viewer, the live route walk": lambda: walk_live_routes(root, manifest()),
        "viewer, generation": lambda: len(generate_viewer(root, manifest()).findings),
        "badge": lambda: badge_run(root, "badges/leji.svg").usage_error,
        "validate": lambda: len(validate_layer(root).findings),
        "conformance": lambda: len(conformance_report(root).items),
        "the hand-off": lambda: resolve_local_cli(
            ["validate", "--root", root], {}, sys.platform, NOT_SELF
        ),
        "git, the HEAD read": lambda: git_show_head(root, "docs/head-link.json"),
        "the ecosystem report": lambda: [r.status for r in detect_ecosystem(root).all],
        "the write plan": lambda: [
            e.status for e in build_write_plan(root, [PlannedWrite("planned-dir/planned.md", "")])
        ],
        "mounts": lambda: len(
            object_source_candidates(
                root, MountDecl(name="shared", source=SUBMODULE_URL, pin=pin), identity
            )[0]
        ),
    }
    results = rec.run(ops)
    calls = list(rec.calls)
    monkeypatch.undo()
    assert results["export, a written export"] is True, f"the written export wrote: {results}"
    live = results["viewer, the live route walk"]
    assert isinstance(live, tuple) and live[1] is False, f"the live walk ran: {live}"
    R, via, base = str(t.R), str(t.via), str(t.base)
    problems: list[str] = []
    for c in calls:
        where = f"{c.op}: {c.fn}({os.path.relpath(c.path, base)})"
        # The fixture is the only tree that holds a link out of the repository; a call
        # that names the tool's own files, or the working directory, reads nothing of it.
        if not os.path.isabs(c.path) or not _under(c.path, base):
            continue
        if _under(c.path, str(t.outside)):
            problems.append(f"{where} names the outside directory")
        if c.fn == "os.path.realpath" and not c.root:
            on_root = R + c.path[len(via) :] if _under(c.path, via) else c.path
            if _under(on_root, R) and on_root != R:
                problems.append(f"{where} is a native resolution below the root")
        if c.root:
            continue
        for reached in rec.simulate(c.path, c.follows):
            if not _under(reached, R):
                problems.append(f"{where} reaches {os.path.relpath(reached, base)}")
                break
    assert sorted(set(problems)) == []
    # The profile page an inheriting profile exports is judged by the walk from the
    # root, never by a native resolution of the export's own directory.
    assert (t.R / "site" / "content" / "agents" / "thought-partner.md").exists(), "the profile page"


# --- the source audit ------------------------------------------------------------


def _sources() -> list[tuple[str, ast.Module]]:
    """Every production module of this SDK outside the walk's own, with its tree."""
    return [
        (module.name, ast.parse(module.read_text(encoding="utf-8")))
        for module in sorted(SRC_DIR.glob("*.py"))
        if module.name != "fsx.py"
    ]


def _calls(tree: ast.Module) -> list[tuple[str, str, ast.Call]]:
    """Every call, with the dotted name of the function it sits in and the name it calls
    by (the attribute's last two names for a method)."""
    found: list[tuple[str, str, ast.Call]] = []
    stack: list[str] = []

    def visit(node: ast.AST) -> None:
        named = isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        if named:
            stack.append(node.name)  # type: ignore[attr-defined]
        if isinstance(node, ast.Call):
            func = node.func
            if isinstance(func, ast.Name):
                found.append((".".join(stack) or "<module>", func.id, node))
            elif isinstance(func, ast.Attribute):
                owner = func.value.attr + "." if isinstance(func.value, ast.Attribute) else ""
                found.append((".".join(stack) or "<module>", owner + func.attr, node))
        for child in ast.iter_child_nodes(node):
            visit(child)
        if named:
            stack.pop()

    visit(tree)
    return found


def test_source_audit_the_only_rootless_or_native_resolution_names_no_repository_path() -> None:
    found: list[str] = []
    for module, tree in _sources():
        for where, name, call in _calls(tree):
            bare = name.split(".")[-1]
            rootless = (
                bare in ("resolved_path", "resolved_path_under", "realpath", "resolve", "samefile")
                or bare == "open_verified_source"
                and not any(k.arg == "resolve" for k in call.keywords)
            )
            if rootless:
                found.append(f"{module}: {where}")
    # The running CLI's own entry file: no repository text names it, and it is one side
    # of the hand-off's identity test only.
    assert sorted(found) == ["cli.py: _self_entry"]


def test_source_audit_every_root_carrying_entry_is_handed_the_judged_root() -> None:
    fsx_tree = ast.parse((SRC_DIR / "fsx.py").read_text(encoding="utf-8"))
    carrying: set[str] = set()
    for node in fsx_tree.body:
        if not isinstance(node, ast.FunctionDef) or node.name.startswith("_"):
            continue
        first = node.args.args[0].arg if node.args.args else ""
        # `rooted` is a join, not an entry: it spells a path under a root, and the walk
        # then judges that path like any other.
        if first in ("root", "root_abs") and node.name not in ("guard_root", "rooted"):
            carrying.add(node.name)
    assert {"resolved_under_root", "guarded_write"} <= carrying, "the entries were found"
    allowed = {"root", "root_abs", "root_real", "resolved_root", "str(root)", "str(root_abs)"}
    handed: list[str] = []
    for module, tree in _sources():
        for where, name, call in _calls(tree):
            if name.split(".")[-1] not in carrying or not call.args:
                continue
            arg = ast.unparse(call.args[0])
            # A `guard_root(...)` call is the judged root however this package converts
            # it (`str(Path(guard_root(root)))`).
            bare = arg
            while bare.startswith(("str(", "Path(")) and bare.endswith(")"):
                bare = bare[bare.index("(") + 1 : -1]
            if arg in allowed or bare.startswith("guard_root("):
                continue
            handed.append(f"{module}: {where} hands {arg}")
    # The one exception: git's own directories, handed as the root to ask whether a hook
    # target is per-clone state. Git does not carry them in a commit.
    exceptions = {
        "init_cmd.py: hook_status hands str(git_dir)",
        "init_cmd.py: hook_status hands str(common_dir)",
    }
    assert sorted(set(handed) - exceptions) == []


def test_source_audit_the_held_root_walk_is_handed_the_judged_root_twice() -> None:
    # The walk under a held root takes the root as handed and as resolved, and walks from
    # the second without resolving it. The audit above sees only the public entries, so a
    # private walk handed another root would pass it.
    allowed = {"root", "root_abs", "str(root)", "str(root_abs)"}
    handed: list[str] = []
    seen: list[str] = []
    for module, tree in _sources():
        for where, name, call in _calls(tree):
            if name.split(".")[-1] != "_located_within_root":
                continue
            seen.append(module)
            args = [ast.unparse(a) for a in call.args]
            if len(args) < 2 or args[0] not in allowed or args[1] != args[0]:
                handed.append(f"{module}: {where} hands {', '.join(args)}")
    assert "export_cmd.py" in seen, "the export's carried walk is among the calls checked"
    assert handed == []


def test_source_audit_no_filesystem_function_is_bound_by_name_before_a_patch() -> None:
    # A recorder that replaces a module's attribute never sees a function a module bound
    # by name at import.
    bound: list[str] = []
    for module, tree in _sources():
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.module in (
                "os",
                "os.path",
                "io",
                "builtins",
            ):
                bound.append(f"{module}: from {node.module} import ...")
    assert bound == []


#: The functions that list a directory on the way to a walked location, by module.
_LISTING_FUNCTIONS = {
    "export_cmd.py": ("build_viewer",),
    "viewer_cmd.py": ("walk_route_files",),
}


def test_source_audit_every_listing_entry_is_typed_without_following_a_link() -> None:
    # The interpreter types a listing entry in C, below any Python-level patch, so the
    # functions that list a directory type every entry without following it.
    following: list[str] = []
    for module, functions in _LISTING_FUNCTIONS.items():
        tree = ast.parse((SRC_DIR / module).read_text(encoding="utf-8"))
        for node in tree.body:
            if not isinstance(node, ast.FunctionDef) or node.name not in functions:
                continue
            for call in ast.walk(node):
                if (
                    isinstance(call, ast.Call)
                    and isinstance(call.func, ast.Attribute)
                    and call.func.attr in ("is_dir", "is_file")
                    and isinstance(call.func.value, ast.Name)
                    and call.func.value.id == "entry"
                    and not any(
                        k.arg == "follow_symlinks"
                        and isinstance(k.value, ast.Constant)
                        and k.value.value is False
                        for k in call.keywords
                    )
                ):
                    following.append(f"{module}: {node.name}: {ast.unparse(call)}")
    assert following == []
