"""The names the route walk hands to the containment walk. A plain file is kept by its
listing type, except a name Win32 reads as a device: the walk is asked about that name,
and the file is left out when the walk refuses it. So on Windows such a file is not a
route, as the server refuses it by its name, and the three SDKs list the same routes.

Mirrors packages/sdk/test/route-device-names.test.ts: the predicate's shared table, a
device-named directory that cannot be searched, and the Windows test. The table holds
the same rows in the three SDKs.
"""

from __future__ import annotations

import http.client
import os
import sys
import threading
import urllib.parse
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji import load_manifest, serve_viewer
from leji.fsx import _reserved_before_normalizing
from leji.manifest import Manifest
from leji.viewer_cmd import enumerate_routes, walk_route_files

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = REPO_ROOT / "examples" / "monorepo"

WINDOWS = sys.platform == "win32"

#: The root the separator-built rows are spelled under, in this platform's own form.
ROOT = "C:\\repo" if WINDOWS else "/srv/repo"

#: The candidate file names: every one but the last is a name Win32 reads as a device.
NAMES = [
    "NUL.md",
    "nul.MD",
    "aux.md",
    "COM1.md",
    "COM\u00b9.md",
    "CONIN$.md",
    "NUL .md",
    "NUL.tar.md",
    "NULL.md",
]

#: Names at the edges of the rule, each with the predicate's answer.
EDGE_NAMES = [
    ("NUL", True),
    ("nul.", True),
    ("NUL:x", True),
    ("Con", True),
    ("Prn.md", True),
    ("CONOUT$", True),
    ("conout$.md", True),
    ("CON\u0131N$.md", True),
    ("LPT\u00b3.txt", True),
    ("LPT1 .md", True),
    ("COM0.md", False),
    ("COM10.md", False),
    (".NUL", False),
    ("nul_.md", False),
    ("CONSOLE.md", False),
    ("LPT.md", False),
    (" NUL.md", False),
    ("NUL\t.md", False),
]

#: The device-named files of the Windows fixture, under the content root.
DEVICE_FILES = [
    "NUL.md",
    "aux.md",
    "COM1.md",
    "COM\u00b9.md",
    "CONIN$.md",
    "NUL .md",
    "NUL.tar.md",
    "x/NUL.md",
    "y/nul.MD",
]


def _table() -> list[tuple[str, str, bool]]:
    """The predicate's rows: root argument, candidate, answer. A row is spelled with `/`
    as written, or built with this platform's separator under ROOT, so every answer is
    the same on every platform."""
    section = [*NAMES, "x/NUL.md"]
    rows = [
        (ROOT, os.path.join(ROOT, "docs", *name.split("/")), name != "NULL.md") for name in section
    ]
    # The shape the route walk hands: the listed name alone, as a child of the root.
    rows += [(ROOT, os.path.join(ROOT, name), name != "NULL.md") for name in NAMES]
    rows += [("C:/repo", f"C:/repo/docs/{name}", name != "NULL.md") for name in section]
    # The root argument's own names are never read; a candidate outside it is read whole.
    rows += [
        ("/srv/repo/docs/aux", "/srv/repo/docs/aux/plain.md", False),
        ("/srv/repo", "/srv/repo/docs/aux/plain.md", True),
        ("/srv/NUL/repo", "/srv/NUL/repo/docs/plain.md", False),
        ("/srv/repo", "/srv/other/NUL.md", True),
    ]
    # A plain name under a device-named directory: its path holds such a name, and the
    # name alone does not.
    rows += [
        (ROOT, os.path.join(ROOT, "docs", "aux", "inner.md"), True),
        (ROOT, os.path.join(ROOT, "inner.md"), False),
    ]
    rows += [("/srv/repo", f"/srv/repo/docs/{name}", answer) for name, answer in EDGE_NAMES]
    return rows


def _copy(tmp_path: Path) -> Path:
    """A copy of the example layer, at its real path (on macOS the temp dir is a
    symlink, which the walk resolves)."""
    dest = Path(os.path.realpath(tmp_path)) / "layer"
    copy_tree(EXAMPLE, dest)
    return dest


def _manifest(layer: Path) -> Manifest:
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None, "the fixture has a manifest"
    return manifest


def _extended_path(path: str) -> str:
    """The extended-namespace spelling of an absolute Windows path, through which a name
    Win32 reads as a device can be made and removed. A path on a drive takes the prefix as
    it is. A path on a share has a prefix of its own, which replaces the path's two leading
    backslashes: the drive form put in front of a share spells nothing Windows can open."""
    if path.startswith("\\\\"):
        return "\\\\?\\UNC\\" + path[2:]
    return "\\\\?\\" + path


def _statuses(layer: Path, manifest: Manifest, rels: list[str]) -> dict[str, int]:
    """The status the layer's own server answers for each content path."""
    server = serve_viewer(str(layer), 0, manifest["rootPath"])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    out: dict[str, int] = {}
    try:
        for rel in rels:
            url = "/content/" + "/".join(urllib.parse.quote(s, safe="") for s in rel.split("/"))
            conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1])
            conn.request("GET", url)
            response = conn.getresponse()
            response.read()
            out[rel] = response.status
            conn.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
    return out


def test_reserved_name_table() -> None:
    rows = _table()
    assert len(rows) == 53, "the same rows in the three SDKs"
    wrong = [
        f"{root!r} {candidate!r}: expected {answer}"
        for root, candidate, answer in rows
        if _reserved_before_normalizing(root, candidate) is not answer
    ]
    assert wrong == []


@pytest.mark.skipif(WINDOWS, reason="a closed directory by its POSIX mode")
@pytest.mark.skipif(
    not WINDOWS and os.geteuid() == 0,
    reason="running as root: a closed directory is still searchable",
)
def test_route_device_names_closed_device_named_directory(tmp_path: Path) -> None:
    layer = _copy(tmp_path)
    manifest = _manifest(layer)
    before = walk_route_files(str(layer), manifest)
    closed = layer / "docs" / "aux"
    closed.mkdir()
    (closed / "inner.md").write_text("# a plain name\n", encoding="utf-8")
    (closed / "NUL.md").write_text("# a device name\n", encoding="utf-8")
    # Listed, not searched: the walk's own look at a child is refused.
    closed.chmod(0o444)
    try:
        try:
            with os.scandir(closed) as it:
                typed = {e.name: e.is_file(follow_symlinks=False) for e in it}
        except OSError:
            typed = {}
        if typed != {"inner.md": True, "NUL.md": True}:
            pytest.skip("this platform does not type an entry of a directory it cannot search")
        walked = walk_route_files(str(layer), manifest)
    finally:
        closed.chmod(0o755)
    # The device name is handed to the walk, which cannot settle it, so it is left out;
    # the plain name is read on its own, not with its directory's, and kept.
    assert walked == sorted([*before, "aux/inner.md"])


@pytest.mark.skipif(not WINDOWS, reason="Windows device names")
def test_windows_route_device_names_left_out_and_refused(tmp_path: Path) -> None:
    layer = _copy(tmp_path)
    manifest = _manifest(layer)
    before = walk_route_files(str(layer), manifest)
    docs = layer / "docs"
    (docs / "x").mkdir()
    (docs / "y").mkdir()
    made: list[str] = []
    try:
        # The plain spelling names the device, so each file is made and removed through
        # the extended namespace.
        for rel in DEVICE_FILES:
            target = _extended_path(str(docs.joinpath(*rel.split("/"))))
            with open(target, "w", encoding="utf-8") as fh:
                fh.write("# a device name\n")
            made.append(target)
        (docs / "NULL.md").write_text("# a plain name\n", encoding="utf-8")
        typed: dict[str, bool] = {}
        for rel in DEVICE_FILES:
            parent = docs.joinpath(*rel.split("/")[:-1])
            with os.scandir(parent) as it:
                for e in it:
                    if e.name == rel.split("/")[-1]:
                        typed[rel] = e.is_file(follow_symlinks=False)
        walked = walk_route_files(str(layer), manifest)
        routes = enumerate_routes(str(layer), manifest)
        statuses = _statuses(layer, manifest, [*walked, "NUL.md"])
        try:
            native: str = os.path.realpath(str(docs / "NUL.md"), strict=True)
        except OSError as err:
            native = f"{type(err).__name__}: {err}"
    finally:
        for target in made:
            os.remove(target)
    print(f"windows route list: {routes}")
    print(f"windows serve /content/NUL.md: {statuses['NUL.md']}")
    print(f"windows native resolver, NUL.md: {native}")
    assert typed == dict.fromkeys(DEVICE_FILES, True), "each is listed as a plain file"
    assert walked == sorted([*before, "NULL.md"]), "only the plain sibling is added"
    assert [rel for rel in DEVICE_FILES if rel in routes] == [], "no such name is a route"
    assert "NULL.md" in routes
    served = {rel: status for rel, status in statuses.items() if rel != "NUL.md"}
    assert served == dict.fromkeys(walked, 200), "every listed file is served"
    assert statuses["NUL.md"] == 403, "the server refuses such a name"
