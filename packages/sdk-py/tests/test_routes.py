"""The route list the viewer reads before each document fetch. What this file pins is
the enumeration itself: that the export's list names exactly what the export carries,
including the resolved profile pages the export writes after its walk, and that a name
is listed only when it exists as a servable file where it was found, or, during a
change to its directory, by its listing alone. The live list the local server answers
adds every spelling the server places through a link that stays inside the content
root, and the server's answers are checked against it.

Mirrors packages/sdk/test/routes.test.ts case for case, plus the real-path call's
own contract.
"""

from __future__ import annotations

import builtins
import http.client
import importlib
import json
import os
import sys
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple

import pytest
from helpers.copytree import copy_tree

import leji.viewer_cmd as viewer
from leji import build_viewer, generate_viewer, load_manifest, serve_viewer
from leji.frontmatter import parse_frontmatter
from leji.viewer_cmd import (
    LIVE_ROUTE_ALIAS_CAP,
    build_routes_json,
    enumerate_live_routes,
    enumerate_routes,
    walk_live_routes,
    walk_route_files,
)

if TYPE_CHECKING:
    from typing import Self  # annotations only: the package floor is Python 3.10

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = REPO_ROOT / "examples" / "monorepo"
CONTRACT = REPO_ROOT / "fixtures" / "valid-trust-canary-nested-root"

REVIEWER = (
    "---\n"
    "id: reviewer\n"
    "name: Reviewer\n"
    "role: reviewer\n"
    "purpose: Reviews a change before it lands.\n"
    "inherits: core\n"
    "requiredRead:\n"
    "  - docs/boot-profile.md\n"
    "mustAskWhen:\n"
    "  - the change deletes customer data\n"
    "---\n"
    "\n"
    "# Reviewer\n"
    "\n"
    "Reads the diff.\n"
)


def _copy(tmp_path: Path) -> Path:
    """A copy of the example layer, at its real path (on macOS the temp dir is a
    symlink, which the export resolves)."""
    dest = Path(os.path.realpath(tmp_path)) / "layer"
    copy_tree(EXAMPLE, dest)
    return dest


def _write_under(layer: Path, rel: str, text: str) -> None:
    target = layer.joinpath(*rel.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


def _bind_agent(layer: Path, name: str, rel: str) -> None:
    data = json.loads((layer / "leji.json").read_text(encoding="utf-8"))
    data["agents"] = {**(data.get("agents") or {}), name: rel}
    (layer / "leji.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def _link(layer: Path, rel: str, target: str) -> None:
    """Plant a symlink at ``rel`` (POSIX, under ``layer``) whose target is ``target``."""
    os.symlink(target, layer.joinpath(*rel.split("/")))


def _contract_layer(tmp_path: Path) -> Path:
    """The layer the two route lists are pinned on: the nested-root canary's manifest
    and content, a plain page, a file in a private role, and a link of every kind the
    live list judges: a linked overview, a file link, a directory alias, a cycle, and
    links out of the content root, into a private role and out of the repository."""
    base = Path(os.path.realpath(tmp_path))
    layer = base / "contract"
    layer.mkdir()
    (layer / "leji.json").write_bytes((CONTRACT / "leji.json").read_bytes())
    copy_tree(CONTRACT / "docs", layer / "docs")
    _write_under(layer, ".leji/work/proposal.md", "A proposal.\n")
    _write_under(layer, "docs/start.md", "# Start\n")
    _link(layer, "docs/overview.md", "start.md")
    _link(layer, "docs/domain/alias.md", "overview.md")
    _link(layer, "docs/team", "domain")
    _link(layer, "docs/domain/loop", "..")
    _link(layer, "docs/escape.md", os.path.join("..", "leji.json"))
    _link(layer, "docs/private.md", os.path.join("..", ".leji", "work", "proposal.md"))
    away = base / "away"
    away.mkdir()
    (away / "away.md").write_text("# Away\n", encoding="utf-8")
    _link(layer, "docs/away.md", str(away / "away.md"))
    return layer


def _manifest(layer: Path) -> Any:
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    return manifest


#: The live list's bytes on the contract layer.
LIVE_LIST = (
    "{\n"
    '  "routes": [\n'
    '    "_404.md",\n'
    '    "_decisions.md",\n'
    '    "_manifest.md",\n'
    '    "_sidebar.md",\n'
    '    "boot-profile.md",\n'
    '    "context/decisions.md",\n'
    '    "context/domain.md",\n'
    '    "decisions/0001-adopt-leji.md",\n'
    '    "domain/alias.md",\n'
    '    "domain/overview.md",\n'
    '    "overview.md",\n'
    '    "start.md",\n'
    '    "team/alias.md",\n'
    '    "team/overview.md"\n'
    "  ]\n"
    "}\n"
)

#: The export's list's bytes on the contract layer.
EXPORT_LIST = (
    "{\n"
    '  "routes": [\n'
    '    "_404.md",\n'
    '    "_decisions.md",\n'
    '    "_manifest.md",\n'
    '    "_sidebar.md",\n'
    '    "boot-profile.md",\n'
    '    "context/decisions.md",\n'
    '    "context/domain.md",\n'
    '    "decisions/0001-adopt-leji.md",\n'
    '    "domain/overview.md",\n'
    '    "start.md"\n'
    "  ]\n"
    "}\n"
)


def _plant_fan(layer: Path, n: int) -> None:
    """The fan of depth ``n`` under ``docs/fan``: real directories ``l0`` to ``l<n>``,
    each holding ``page.md``, and in each ``l<i>`` below the last two links, ``a`` and
    ``b``, to ``l<i+1>``. ``l<j>`` then has 2^(j+1) - 2 spellings through a link, so
    the live walk examines ``_fan_examined(n)`` entries under link descents and lists
    ``_fan_pages(n)`` spellings of ``page.md``."""
    for i in range(n + 1):
        _write_under(layer, f"docs/fan/l{i}/page.md", f"# Level {i}\n")
    for i in range(n):
        for name in ("a", "b"):
            _link(layer, f"docs/fan/l{i}/{name}", os.path.join("..", f"l{i + 1}"))


def _fan_examined(n: int) -> int:
    return 2 ** (n + 3) - 6 * n - 8


def _fan_pages(n: int) -> int:
    return 2 ** (n + 2) - n - 3


def _fan_under_cap() -> int:
    """The deepest fan whose walk stays within the alias budget."""
    n = 0
    while _fan_examined(n + 1) <= LIVE_ROUTE_ALIAS_CAP:
        n += 1
    return n


Answer = tuple[int, "str | None", str]


@contextmanager
def _serving(layer: Path) -> Iterator[Callable[[str], Answer]]:
    """The local server on ``layer``, handing back a GET of ``/content/<rel>`` that
    answers its status, content type and body."""
    server = serve_viewer(str(layer), 0, _manifest(layer)["rootPath"])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]

    def get(rel: str) -> Answer:
        conn = http.client.HTTPConnection("127.0.0.1", port)
        try:
            conn.request("GET", f"/content/{rel}")
            resp = conn.getresponse()
            return resp.status, resp.getheader("content-type"), resp.read().decode("utf-8")
        finally:
            conn.close()

    try:
        yield get
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def _assert_no_list(answer: Answer) -> None:
    """The answer the live route gives when it has no list to serve."""
    assert answer == (503, "text/plain; charset=utf-8", "unavailable")


def _routes_of(body: str) -> list[str]:
    routes: list[str] = json.loads(body)["routes"]
    return routes


def test_a_bound_inheriting_profile_through_an_in_repository_symlink_is_listed_and_exported(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    # The source lives outside the content root and outside agentProfilesPath; the
    # bound path under the content root is a symlink to it, which the content walk
    # skips and the profile reader accepts.
    _write_under(layer, "shared/reviewer.md", REVIEWER)
    (layer / "docs" / "roles").mkdir()
    os.symlink(os.path.join("..", "..", "shared", "reviewer.md"), layer / "docs/roles/reviewer.md")
    _bind_agent(layer, "reviewer", "docs/roles/reviewer.md")
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None

    assert "roles/reviewer.md" not in walk_route_files(str(layer), manifest), "the walk skips it"
    routes = enumerate_routes(str(layer), manifest)
    assert "roles/reviewer.md" in routes, f"the route list names the resolved page: {routes}"
    # The link leaves the content root, so the live walk does not list it either; the
    # bound spelling is listed through the profile pages, as in the export's list.
    entries, _ = walk_live_routes(str(layer), manifest)
    assert not any(e.rel == "roles/reviewer.md" for e in entries)
    live = enumerate_live_routes(str(layer), manifest)
    assert live is not None and "roles/reviewer.md" in live, "the live list names it too"

    built = build_viewer(str(layer), manifest)
    assert built.wrote, built.findings
    out_content = layer / built.out / "content"
    page = (out_content / "roles" / "reviewer.md").read_text(encoding="utf-8")
    assert "<!-- inherited from: core -->" in page, "the export writes the resolved page"
    generated = json.loads((layer / ".leji" / "viewer" / "_routes.json").read_text("utf-8"))
    assert generated["routes"] == routes, "the generated list is the enumeration"
    assert json.loads((out_content / "_routes.json").read_text("utf-8")) == generated


def test_a_file_symlink_and_a_directory_symlink_into_a_private_role_contribute_no_names(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    _write_under(layer, ".leji/work/secret.md", "# Secret\n")
    _write_under(layer, ".leji/work/notes/inside.md", "# Inside\n")
    os.symlink(os.path.join("..", ".leji", "work", "secret.md"), layer / "docs" / "secret.md")
    os.symlink(os.path.join("..", ".leji", "work", "notes"), layer / "docs" / "notes")
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    for scope, routes in (
        ("export", enumerate_routes(str(layer), manifest)),
        ("live", enumerate_live_routes(str(layer), manifest) or []),
    ):
        for name in ("secret.md", "notes/inside.md"):
            assert name not in routes, f"{scope}: {name} is not listed: {routes}"
        assert not any("secret" in r or r.startswith("notes/") for r in routes), scope
        assert "domain/glossary.md" in routes, f"{scope}: the walk still lists the layer"


def test_a_linked_page_inside_the_content_root_is_in_the_live_list_and_the_export_leaves_it(
    tmp_path: Path,
) -> None:
    layer = _contract_layer(tmp_path)
    manifest = _manifest(layer)
    live = enumerate_live_routes(str(layer), manifest)
    assert live is not None, "the contract layer stays within the alias budget"
    assert build_routes_json(live) == LIVE_LIST
    assert build_routes_json(enumerate_routes(str(layer), manifest)) == EXPORT_LIST

    built = build_viewer(str(layer), manifest)
    assert built.wrote, built.findings
    assert [f for f in built.findings if f.severity == "error"] == [], "no error finding"
    assert os.readlink(layer / "docs" / "overview.md") == "start.md", "the overview stays a link"
    assert (layer / "docs" / "start.md").read_text(encoding="utf-8") == "# Start\n", (
        "nothing wrote through it"
    )
    generated = layer / ".leji" / "viewer" / "_routes.json"
    assert generated.read_text(encoding="utf-8") == EXPORT_LIST
    out_content = layer / built.out / "content"
    assert (out_content / "_routes.json").read_text(encoding="utf-8") == EXPORT_LIST
    for rel in ("overview.md", "domain/alias.md", "team"):
        assert not out_content.joinpath(*rel.split("/")).exists(), f"the export omits {rel}"


def test_a_link_that_leaves_the_content_root_is_in_neither_list(tmp_path: Path) -> None:
    layer = _contract_layer(tmp_path)
    manifest = _manifest(layer)
    for scope, routes in (
        ("export", enumerate_routes(str(layer), manifest)),
        ("live", enumerate_live_routes(str(layer), manifest) or []),
    ):
        for name in ("escape.md", "private.md", "away.md"):
            assert name not in routes, f"{scope}: {name} is not listed"


def test_the_live_walk_does_not_descend_a_directory_cycle(tmp_path: Path) -> None:
    layer = _contract_layer(tmp_path)
    entries, capped = walk_live_routes(str(layer), _manifest(layer))
    assert capped is False
    assert [e for e in entries if "/loop/" in e.rel] == [], (
        "no spelling runs through the link back into its own parent"
    )


def test_a_dangling_link_inside_the_content_root_is_left_out_on_its_own(tmp_path: Path) -> None:
    layer = _contract_layer(tmp_path)
    _link(layer, "docs/broken.md", "missing.md")
    _link(layer, "docs/gone", "missing-dir")
    manifest = _manifest(layer)
    entries, _ = walk_live_routes(str(layer), manifest)
    assert not any(e.rel == "broken.md" or e.rel.startswith("gone/") for e in entries)
    live = enumerate_live_routes(str(layer), manifest)
    assert live is not None
    assert build_routes_json(live) == LIVE_LIST, "the valid linked pages beside it are listed"
    with _serving(layer) as get:
        assert get("_routes.json")[::2] == (200, LIVE_LIST), "the server answers the list"
        assert get("broken.md")[0] == 404, "and answers the dangling name as missing"


def test_the_live_walk_is_bounded_by_the_alias_budget(tmp_path: Path) -> None:
    n = _fan_under_cap()
    under = _copy(tmp_path / "under")
    _plant_fan(under, n)
    over = _copy(tmp_path / "over")
    _plant_fan(over, n + 1)
    manifest = _manifest(under)

    entries, capped = walk_live_routes(str(under), manifest)
    assert capped is False, f"the fan of depth {n} ({_fan_examined(n)} entries) is walked whole"
    fan_pages = [e for e in entries if e.rel.startswith("fan/") and e.rel.endswith("page.md")]
    assert len(fan_pages) == _fan_pages(n)

    entries, capped = walk_live_routes(str(over), manifest)
    assert capped is True, f"the fan of depth {n + 1} ({_fan_examined(n + 1)}) reaches the cap"
    rels = {e.rel for e in entries}
    missing = [rel for rel in walk_route_files(str(over), manifest) if rel not in rels]
    assert missing == [], "a capped walk still holds every name of the export's list"
    assert enumerate_live_routes(str(over), manifest) is None, "a capped walk yields no list"
    with _serving(over) as get:
        _assert_no_list(get("_routes.json"))
        assert get("_sidebar.md")[0] == 200, "the sidebar is still served"


def test_every_probe_the_local_server_answers_200_for_is_in_its_list_and_nothing_else(
    tmp_path: Path,
) -> None:
    layer = _contract_layer(tmp_path)
    with _serving(layer) as get:
        status, _, body = get("_routes.json")
        assert (status, body) == (200, LIVE_LIST)
        listed = set(_routes_of(body))
        for probe in (
            "overview.md",
            "start.md",
            "domain/alias.md",
            "domain/overview.md",
            "team/alias.md",
            "team/overview.md",
        ):
            assert get(probe)[0] == 200, f"{probe} is served"
            assert probe in listed, f"{probe} is listed"
        for probe in ("escape.md", "private.md", "away.md", "absent.md"):
            assert get(probe)[0] != 200, f"{probe} is not served"
            assert probe not in listed, f"{probe} is not listed"
        # The one spelling the server answers that no finite list names: a path through
        # a link back into a directory already on its own path.
        assert get("domain/loop/start.md")[0] == 200, "the cycle spelling is served"
        assert "domain/loop/start.md" not in listed, "and is not listed"


def test_a_link_added_after_startup_is_listed_on_the_next_request(tmp_path: Path) -> None:
    layer = _contract_layer(tmp_path)
    with _serving(layer) as get:
        assert get("_routes.json")[2] == LIVE_LIST
        _link(layer, "docs/domain/late.md", "overview.md")
        routes = _routes_of(get("_routes.json")[2])
        for rel in ("domain/late.md", "team/late.md"):
            assert rel in routes, f"{rel} is listed"


def test_while_the_tree_will_not_index_the_served_list_is_still_the_live_one(
    tmp_path: Path,
) -> None:
    layer = _contract_layer(tmp_path)
    generate_viewer(str(layer), _manifest(layer))
    index = layer / "docs" / "context" / "domain.md"
    index.write_text(
        index.read_text(encoding="utf-8").replace(
            "- path: docs/domain/\n", "- path: docs/domain/\n- path: docs/missing.md\n"
        ),
        encoding="utf-8",
    )
    with _serving(layer) as get:
        assert get("_routes.json")[::2] == (200, LIVE_LIST)
    generated = layer / ".leji" / "viewer" / "_routes.json"
    assert generated.read_text(encoding="utf-8") == EXPORT_LIST


def test_while_leji_json_cannot_be_read_the_route_has_no_list_and_linked_pages_are_served(
    tmp_path: Path,
) -> None:
    layer = _contract_layer(tmp_path)
    manifest_file = layer / "leji.json"
    original = manifest_file.read_bytes()
    with _serving(layer) as get:
        assert get("_routes.json")[2] == LIVE_LIST
        manifest_file.write_text("{", encoding="utf-8")
        _assert_no_list(get("_routes.json"))
        for page in ("overview.md", "domain/alias.md", "team/overview.md"):
            assert get(page)[0] == 200, f"{page} is still served"
        manifest_file.write_bytes(original)
        assert get("_routes.json")[::2] == (200, LIVE_LIST), "the list is back"


def test_retargeting_a_link_between_files_of_equal_size_and_mtime_reaches_the_sidebar(
    tmp_path: Path,
) -> None:
    layer = _contract_layer(tmp_path)
    fixed = 1_767_225_600  # 2026-01-01T00:00:00Z
    for name, title in (("alpha.md", "Alpha"), ("bravo.md", "Bravo")):
        page = layer / "docs" / "domain" / name
        page.write_text(f"---\ntitle: {title}\n---\n\n# Page\n", encoding="utf-8")
        os.utime(page, (fixed, fixed))
    pick = layer / "docs" / "domain" / "pick.md"
    os.symlink("alpha.md", pick)
    index = layer / "docs" / "context" / "domain.md"
    index.write_text(
        index.read_text(encoding="utf-8").replace(
            "- path: docs/domain/\n", "- path: docs/domain/\n- path: docs/domain/pick.md\n"
        ),
        encoding="utf-8",
    )

    def pick_line(sidebar: str) -> str:
        return next((line for line in sidebar.split("\n") if "domain/pick.md" in line), "")

    with _serving(layer) as get:
        assert "Alpha" in pick_line(get("_sidebar.md")[2])
        pick.unlink()
        os.symlink("bravo.md", pick)
        assert "Bravo" in pick_line(get("_sidebar.md")[2]), "the next sidebar follows the target"


def _alias_through_chain(layer: Path, rel: str, chain: str, hidden: str, links: int) -> None:
    """A directory alias at ``rel`` that reaches the hidden directory ``hidden`` through
    a chain of ``links`` in-root links in all: ``rel`` itself, then the rest under
    ``chain``. Both are dot names under the content root, which the walk never lists on
    its own."""
    (layer / "docs" / chain).mkdir(parents=True, exist_ok=True)
    (layer / "docs" / hidden).mkdir(parents=True, exist_ok=True)
    rest = links - 1
    for i in range(rest):
        _link(
            layer,
            f"docs/{chain}/l{i}",
            os.path.join("..", hidden) if i == rest - 1 else f"l{i + 1}",
        )
    up = "../" * (len(rel.split("/")) - 1)
    _link(layer, f"docs/{rel}", f"{up}{hidden}" if rest == 0 else f"{up}{chain}/l0")


def test_a_name_under_a_link_descent_is_listed_only_when_the_server_places_its_spelling(
    tmp_path: Path,
) -> None:
    layer = _contract_layer(tmp_path)
    # Two directory aliases in succession, each resolving through 128 links: either one
    # alone places, but their spelling together runs past the walk's 255-link budget.
    _alias_through_chain(layer, "entry", ".chain-a", ".hidden-a", 128)
    _write_under(layer, "docs/.hidden-a/page.md", "# Shallow\n")
    _alias_through_chain(layer, ".hidden-a/next", ".chain-b", ".hidden-b", 128)
    _write_under(layer, "docs/.hidden-b/page.md", "# Deep\n")
    live = enumerate_live_routes(str(layer), _manifest(layer))
    assert live is not None
    assert "entry/page.md" in live, "the shallow spelling is listed"
    assert not any(r.startswith("entry/next/") for r in live), f"the deep one is not: {live}"
    with _serving(layer) as get:
        assert get("entry/page.md")[0] == 200, "the shallow spelling is served"
        assert get("entry/next/page.md")[0] == 403, "the deep spelling is refused"


def test_a_file_link_the_walk_meets_past_the_cap_still_keys_the_sidebar(tmp_path: Path) -> None:
    layer = _contract_layer(tmp_path)
    _plant_fan(layer, _fan_under_cap() + 1)
    target = layer / "docs" / ".target.md"
    target.write_text("---\ntitle: Before\n---\n\n# Target\n", encoding="utf-8")
    # Named to list after the fan, so a walk in name order meets it once it is capped;
    # a walk that meets it first places it anyway, and the case holds either way.
    _link(layer, "docs/y.md", ".target.md")
    index = layer / "docs" / "context" / "domain.md"
    index.write_text(
        index.read_text(encoding="utf-8").replace(
            "- path: docs/domain/\n", "- path: docs/domain/\n- path: docs/y.md\n"
        ),
        encoding="utf-8",
    )
    entries, capped = walk_live_routes(str(layer), _manifest(layer))
    assert capped is True, "the fan reaches the cap"
    assert any(e.rel == "y.md" for e in entries), "a file link is still listed past the cap"

    def y_line(sidebar: str) -> str:
        return next((line for line in sidebar.split("\n") if "/y.md" in line), "")

    with _serving(layer) as get:
        assert "Before" in y_line(get("_sidebar.md")[2])
        target.write_text("---\ntitle: Later!\n---\n\n# Target\n", encoding="utf-8")
        later = target.stat().st_mtime + 60
        os.utime(target, (later, later))
        assert "Later!" in y_line(get("_sidebar.md")[2]), "the next sidebar follows the target"


def test_a_bound_profile_link_retargeted_between_profiles_alike_reaches_the_live_list(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    # Two profiles of one size and one mtime outside the content root, one inheriting
    # and one not; the bound path under the content root is a link to the first.
    fixed = 1_767_225_600  # 2026-01-01T00:00:00Z
    plain = REVIEWER.replace("inherits: core\n", "# no inherits.\n")
    assert len(plain) == len(REVIEWER)
    for name, text in (("plain.md", plain), ("inheriting.md", REVIEWER)):
        _write_under(layer, f"shared/{name}", text)
        os.utime(layer / "shared" / name, (fixed, fixed))
    (layer / "docs" / "roles").mkdir()
    bound = layer / "docs" / "roles" / "reviewer.md"
    os.symlink(os.path.join("..", "..", "shared", "plain.md"), bound)
    _bind_agent(layer, "reviewer", "docs/roles/reviewer.md")
    with _serving(layer) as get:
        assert "roles/reviewer.md" not in _routes_of(get("_routes.json")[2]), "not inheriting"
        bound.unlink()
        os.symlink(os.path.join("..", "..", "shared", "inheriting.md"), bound)
        assert "roles/reviewer.md" in _routes_of(get("_routes.json")[2]), "the next list names it"


def test_leji_json_as_a_link_retargeted_between_manifests_alike_reaches_the_sidebar(
    tmp_path: Path,
) -> None:
    layer = _contract_layer(tmp_path)
    # Two manifests of one size and one mtime: the layer's own, and the same without its
    # decisions category, padded to the same size; leji.json is a link to the first.
    fixed = 1_767_225_600  # 2026-01-01T00:00:00Z
    original = (layer / "leji.json").read_text(encoding="utf-8")
    parsed = json.loads(original)
    del parsed["categories"]["decisions"]
    trimmed = json.dumps(parsed, indent=2)
    lean = trimmed + " " * (len(original) - len(trimmed) - 1) + "\n"
    assert len(lean) == len(original)
    for name, text in (("full.json", original), ("lean.json", lean)):
        _write_under(layer, f"manifests/{name}", text)
        os.utime(layer / "manifests" / name, (fixed, fixed))
    manifest_link = layer / "leji.json"
    manifest_link.unlink()
    os.symlink(os.path.join("manifests", "full.json"), manifest_link)
    with _serving(layer) as get:
        before = get("_sidebar.md")[2]
        manifest_link.unlink()
        os.symlink(os.path.join("manifests", "lean.json"), manifest_link)
        after = get("_sidebar.md")[2]
    assert "Decisions context" in before, "the first manifest declares decisions"
    assert "Domain context" in after, "the next sidebar is a live one"
    assert "Decisions context" not in after, "the next sidebar follows the new manifest"


class _ListedOnly:
    """A directory entry for a name the directory does not hold: what a walk sees when
    the directory is swapped between the read and the judgment. It answers every
    entry test the way a regular file's entry does."""

    def __init__(self, name: str) -> None:
        self.name = name

    def is_symlink(self) -> bool:
        return False

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        return True

    def is_dir(self, *, follow_symlinks: bool = True) -> bool:
        return False


class _Listing:
    """A scandir result with one extra entry: an iterator, and the context manager
    scandir is, so every caller in the process (``os.walk`` included) reads it alike."""

    def __init__(self, entries: list) -> None:
        self._entries = iter(entries)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def close(self) -> None:
        return None

    def __iter__(self) -> Self:
        return self

    def __next__(self) -> object:
        return next(self._entries)


def test_a_name_a_directory_no_longer_holds_can_be_a_route_whose_fetch_is_404(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A directory read that names a file the directory does not hold: what a walk sees
    # when the directory changes between the read and the judgment. A file child is kept
    # by its listing type with no call of its own (it is its directory's location plus its
    # name, so nothing is followed to reach it), so while the injected entry is listed the
    # name is a route; what holds is that its fetch is an ordinary miss and that no path
    # outside the root is handed to the filesystem on the way.
    layer = _copy(tmp_path)
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    target = os.path.realpath(layer / "docs" / "domain")
    assert not os.path.exists(os.path.join(target, "ghost.md"))
    original = os.scandir
    injected = 0
    seen: list[str] = []

    def scandir(path=".") -> _Listing:
        nonlocal injected
        seen.append(os.path.abspath(path))
        with original(path) as it:
            entries = list(it)
        if os.path.realpath(path) == target:
            injected += 1
            entries.append(_ListedOnly("ghost.md"))
        return _Listing(entries)

    def recording(entry: Callable[..., Any]) -> Callable[..., Any]:
        def call(path: Any, *args: Any, **kwargs: Any) -> Any:
            if isinstance(path, (str, os.PathLike)):
                seen.append(os.path.abspath(os.fspath(path)))
            return entry(path, *args, **kwargs)

        return call

    # Every path a filesystem entry point is handed while the injected entry is listed, the
    # walk, the enumeration and the fetch alike, the listings above included.
    for name in ("lstat", "stat", "readlink", "open", "listdir"):
        monkeypatch.setattr(os, name, recording(getattr(os, name)))
    monkeypatch.setattr(os.path, "realpath", recording(os.path.realpath))
    monkeypatch.setattr(builtins, "open", recording(builtins.open))
    monkeypatch.setattr(os, "scandir", scandir)
    walked = walk_route_files(str(layer), manifest)
    routes = enumerate_routes(str(layer), manifest)
    server = serve_viewer(str(layer), 0, manifest["rootPath"])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1])
        conn.request("GET", "/content/domain/ghost.md")
        status = conn.getresponse().status
        conn.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
        monkeypatch.undo()
    assert injected >= 2, "the walk read the directory the entry was injected into"
    assert "domain/ghost.md" in walked, "the walk keeps the listed name by its listing type"
    assert "domain/ghost.md" in routes, "so the route list can name it while it is listed"
    assert "domain/glossary.md" in walked, "the real entries beside it are still walked"
    assert status == 404, "its fetch is an ordinary miss"
    # The layer is the only tree that holds the injected entry; the tool's own files and the
    # interpreter's are read from elsewhere and say nothing about it.
    base = os.path.realpath(tmp_path)
    outside = [
        p
        for p in seen
        if p.startswith(base + os.sep) and p != str(layer) and not p.startswith(f"{layer}{os.sep}")
    ]
    assert outside == [], "no path outside the root was handed to the filesystem"
    assert os.path.join(target, "ghost.md") in seen, "the fetch looked for the name where listed"


def test_the_real_path_call_fails_on_a_missing_path(tmp_path: Path) -> None:
    # What this pins is the platform call's own behaviour: a strict resolve of a name that
    # does not exist raises, as Node's native realpath does, rather than rebuilding the path.
    missing = os.path.join(os.path.realpath(tmp_path), "absent", "ghost.md")
    with pytest.raises(FileNotFoundError):
        os.path.realpath(missing, strict=True)


# --- an inheriting profile under every path that reaches its file ----------------

WINDOWS = os.name == "nt"

#: The marker a resolved profile page keeps where its base's body begins.
INHERITED = "<!-- inherited from: core -->"


def _profile_text(profile_id: str) -> str:
    """The reviewer profile under another id."""
    return REVIEWER.replace("id: reviewer\n", f"id: {profile_id}\n")


class Got(NamedTuple):
    status: int
    type: str | None
    body: bytes

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", errors="replace")


@contextmanager
def _serving_paths(layer: Path, root_rel: str) -> Iterator[Callable[[str], Got]]:
    """The local server on ``layer``, whose content root is ``root_rel``, handing back a
    GET of any URL path."""
    server = serve_viewer(str(layer), 0, root_rel)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]

    def get(url_path: str) -> Got:
        conn = http.client.HTTPConnection("127.0.0.1", port)
        try:
            conn.request("GET", url_path)
            resp = conn.getresponse()
            return Got(resp.status, resp.getheader("content-type"), resp.read())
        finally:
            conn.close()

    try:
        yield get
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def _served_list(get: Callable[[str], Got]) -> set[str] | None:
    """The names the served live route list holds, or None when it has no list."""
    answer = get("/content/_routes.json")
    return set(_routes_of(answer.text)) if answer.status == 200 else None


def _profile_layer(tmp_path: Path) -> Path:
    """The profile layer: the example layer with inheriting profiles reached under every
    kind of spelling. Bound profiles inside and outside the content root, under names
    that are not markdown and under the viewer's own directory; links to them by file,
    by directory, in a chain, through an ancestor, from a directory's ``index.html`` and
    from a reserved viewer name; files a binding or a link under the profiles directory
    reaches that the profile scan does not read; a profile whose fence ends in a lone
    CR; and links that leave the content root, enter a private role, leave the
    repository or dangle. Names holding a colon are made only off Windows. The viewer
    is generated before its two entries are written."""
    layer = _copy(tmp_path)
    files = [
        (
            "docs/agents/broken.md",
            _profile_text("broken").replace("inherits: core\n", "inherits: ghost\n"),
        ),
        ("docs/library/reviewer.md", REVIEWER),
        ("shared/outer.md", _profile_text("outer")),
        ("shared/far.md", _profile_text("far")),
        ("shared/farx.md", _profile_text("farx")),
        ("shared/outmd.md", _profile_text("outmd")),
        ("docs/library/stray.md", _profile_text("stray")),
        ("docs/drafts/draft.md", _profile_text("draft")),
        ("docs/extra/deep.md", _profile_text("deep")),
        ("docs/notes/loose.md", _profile_text("loose")),
        ("docs/roles/notes.txt", _profile_text("notes")),
        ("docs/agents/cr.md", _profile_text("cr").replace("\n", "\r")),
        (".leji/work/role.md", _profile_text("role")),
    ]
    if not WINDOWS:
        files.append(("docs/C:bound.md", _profile_text("cbound")))
    for rel, text in files:
        target = layer.joinpath(*rel.split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text.encode("utf-8"))
    agents = [
        ("reviewer", "docs/roles/reviewer.md"),
        ("outer", "shared/outer.md"),
        ("far", "docs/roles/far.md"),
        ("lib", "docs/agents/lib.md"),
        ("notes", "docs/roles/notes.txt"),
        ("farx", "docs/roles/far.txt"),
        ("outmd", "docs/roles/OUT.MD"),
        ("chrome", "docs/roles/chrome.md"),
    ]
    if not WINDOWS:
        agents.append(("cbound", "docs/C:bound.md"))
    for name, rel in agents:
        _bind_agent(layer, name, rel)
    links = [
        ("docs/roles/reviewer.md", "../library/reviewer.md"),
        ("docs/roles/far.md", "../../shared/far.md"),
        ("docs/roles/far.txt", "../../shared/farx.md"),
        ("docs/roles/OUT.MD", "../../shared/outmd.md"),
        ("docs/roles/chrome.md", "../../.leji/viewer/chrome.md"),
        ("docs/partner.md", "agents/thought-partner.md"),
        ("docs/team", "agents"),
        ("docs/agents/alias.md", "thought-partner.md"),
        ("docs/hop.md", "partner.md"),
        ("docs/chain.md", "hop.md"),
        ("docs/P.MD", "agents/thought-partner.md"),
        ("docs/lost.md", "agents/broken.md"),
        ("docs/base.md", "agents/core.md"),
        ("docs/outer.md", "../shared/outer.md"),
        ("docs/private.md", "../.leji/work/role.md"),
        ("docs/gone.md", "agents/missing.md"),
        ("docs/notes.txt", "agents/thought-partner.md"),
        ("docs/domain/loop", ".."),
        ("docs/agents/lib.md", "../library/stray.md"),
        ("docs/stray.md", "library/stray.md"),
        ("docs/agents/ext.md", "../drafts/draft.md"),
        ("docs/agents/more", "../extra"),
        ("docs/notes-alias.md", "roles/notes.txt"),
        ("docs/cr.md", "agents/cr.md"),
    ]
    if not WINDOWS:
        links.append(("docs/C:alias.md", "agents/thought-partner.md"))
    for rel, target_text in links:
        _link(layer, rel, os.path.join(*target_text.split("/")))
    (layer / "docs" / "page.md").mkdir()
    _link(layer, "docs/page.md/index.html", os.path.join("..", "agents", "thought-partner.md"))
    away = layer.parent / "profile-away"
    away.mkdir()
    (away / "away.md").write_text(_profile_text("away"), encoding="utf-8")
    _link(layer, "docs/away.md", str(away / "away.md"))
    generate_viewer(str(layer), _manifest(layer))
    _write_under(layer, ".leji/viewer/chrome.md", _profile_text("chrome"))
    (layer / ".leji" / "viewer" / "_manifest.md").unlink()
    _link(layer, ".leji/viewer/_manifest.md", "chrome.md")
    return layer


#: What a body must be: ``("page", n)`` byte-equal to the body of the row numbered n;
#: ``("file", rel)`` byte-equal to a file of the layer; ``("has", text, bare)`` a page
#: holding the text (and, when bare, not opening with ``---``); ``("unreached",)`` a
#: findings page that says the profile scan did not reach the file and names the
#: request's repository path; ``("unresolved",)`` a page holding ``unresolved profile``
#: that neither opens with ``---`` nor is the file. None checks no body (a refusal).
Expected = tuple[Any, ...] | None

#: Every path of the profile layer and its answer: number, URL path, status, body, and
#: whether the served route list holds it (None: outside ``/content/``, or not pinned).
PROFILE_ROWS: list[tuple[int, str, int, Expected, bool | None]] = [
    (1, "/content/agents/thought-partner.md", 200, ("has", INHERITED, True), True),
    (2, "/content/partner.md", 200, ("page", 1), True),
    (3, "/content/team/thought-partner.md", 200, ("page", 1), True),
    (4, "/content/agents/alias.md", 200, ("page", 1), True),
    (5, "/content/chain.md", 200, ("page", 1), True),
    (6, "/content/P.MD", 200, ("page", 1), True),
    (7, "/content/roles/reviewer.md", 200, ("has", INHERITED, False), True),
    (8, "/content/library/reviewer.md", 200, ("page", 7), True),
    (9, "/content/agents/broken.md", 200, ("has", "unresolved profile", False), True),
    (10, "/content/lost.md", 200, ("page", 9), True),
    (11, "/content/agents/core.md", 200, ("file", "docs/agents/core.md"), True),
    (12, "/content/base.md", 200, ("file", "docs/agents/core.md"), True),
    (13, "/content/team/core.md", 200, ("file", "docs/agents/core.md"), True),
    (14, "/content/domain/glossary.md", 200, ("file", "docs/domain/glossary.md"), True),
    (15, "/content/outer.md", 403, None, False),
    (16, "/content/private.md", 403, None, False),
    (17, "/content/away.md", 403, None, False),
    (18, "/content/gone.md", 404, None, False),
    (19, "/content/notes.txt", 200, ("page", 1), False),
    (20, "/content/domain/loop/agents/thought-partner.md", 200, ("page", 1), False),
    (21, "/content/roles/far.md", 200, ("has", INHERITED, False), True),
    (22, "/content/agents/lib.md", 200, ("unreached",), True),
    (23, "/content/library/stray.md", 200, ("unreached",), True),
    (24, "/content/stray.md", 200, ("unreached",), True),
    (25, "/content/agents/ext.md", 200, ("unreached",), True),
    (26, "/content/drafts/draft.md", 200, ("unreached",), True),
    (27, "/content/extra/deep.md", 200, ("unreached",), True),
    (28, "/content/agents/more/deep.md", 200, ("unreached",), True),
    (29, "/content/notes/loose.md", 200, ("file", "docs/notes/loose.md"), True),
    (30, "/content/page.md", 200, ("page", 1), False),
    (31, "/content/roles/notes.txt", 200, ("has", INHERITED, True), True),
    (32, "/content/notes-alias.md", 200, ("page", 31), True),
    (33, "/content/roles/far.txt", 200, ("has", INHERITED, True), True),
    (34, "/content/roles/OUT.MD", 200, ("has", INHERITED, True), True),
    (35, "/content/agents/cr.md", 200, ("file", "docs/agents/cr.md"), True),
    (36, "/content/cr.md", 200, ("file", "docs/agents/cr.md"), True),
    (37, "/chrome.md", 200, ("page", 38), None),
    (38, "/content/roles/chrome.md", 200, ("has", INHERITED, False), True),
    (39, "/content/_manifest.md", 200, ("page", 38), True),
    (40, "/content/C:alias.md", 403, None, None),
    (41, "/content/C:bound.md", 403, None, True),
]

#: The rows holding a colon in their name, which are made only off Windows.
COLON_ROWS = {40, 41}


def _body_problem(
    layer: Path, answer: Got, expected: Expected, rel: str, rows: dict[int, Got]
) -> str | None:
    """Why ``answer`` is not the body ``expected`` names, or None when it is."""
    if expected is None:
        return None
    kind = expected[0]
    if kind == "page":
        return None if answer.body == rows[expected[1]].body else f"is not row {expected[1]}'s"
    if kind == "file":
        file = layer.joinpath(*expected[1].split("/")).read_bytes()
        return None if answer.body == file else f"is not the file {expected[1]}"
    if kind in ("unreached", "unresolved"):
        held = ["unresolved profile"]
        if kind == "unreached":
            held += ["the profile scan did not reach this file", f"docs/{rel}"]
        for text in held:
            if text not in answer.text:
                return f"does not hold {text}"
        if answer.text.startswith("---"):
            return "opens with ---"
        reached = layer.joinpath("docs", *rel.split("/")).read_bytes()
        return "is the file" if answer.body == reached else None
    if expected[1] not in answer.text:
        return f"does not hold {expected[1]}"
    return "opens with ---" if expected[2] and answer.text.startswith("---") else None


def test_every_path_of_the_profile_layer_gets_the_frozen_answer(tmp_path: Path) -> None:
    layer = _profile_layer(tmp_path)
    rows = [row for row in PROFILE_ROWS if not WINDOWS or row[0] not in COLON_ROWS]
    with _serving_paths(layer, "docs/") as get:
        listed = _served_list(get)
        assert listed is not None, "the profile layer has a route list"
        got = {n: get(url_path) for n, url_path, *_ in rows}
    problems: list[str] = []
    for n, url_path, status, expected, in_list in rows:
        answer = got[n]
        why = f"row {n} ({url_path})"
        if answer.status != status:
            problems.append(f"{why}: status {answer.status}, not {status}")
        rel = url_path.removeprefix("/content/")
        if in_list is not None and (rel in listed) != in_list:
            problems.append(f"{why}: listed is {not in_list}")
        problem = _body_problem(layer, answer, expected, rel, got)
        if problem is not None:
            problems.append(f"{why}: the body {problem}")
    assert problems == [], "\n".join(problems)


def _home_copy(tmp_path: Path, name: str, plant: Callable[[Path], None]) -> Path:
    """An example copy whose ``docs/overview.md`` is replaced by what ``plant`` puts
    there."""
    dest = Path(os.path.realpath(tmp_path)) / name
    copy_tree(EXAMPLE, dest)
    (dest / "docs" / "overview.md").unlink()
    plant(dest)
    return dest


def test_the_start_page_is_judged_as_the_file_it_serves(tmp_path: Path) -> None:
    problems: list[str] = []

    def link_home(layer: Path) -> None:
        _link(layer, "docs/overview.md", os.path.join("agents", "thought-partner.md"))

    linked = _home_copy(tmp_path, "home-link", link_home)
    with _serving_paths(linked, "docs/") as get:
        home = get("/content/overview.md")
        own = get("/content/agents/thought-partner.md")
        if home.status != 200 or home.body != own.body:
            problems.append(f"link: {home.status}, not the page")
        if "overview.md" not in (_served_list(get) or set()):
            problems.append("link: not listed")

    def plant_directory(layer: Path) -> None:
        (layer / "docs" / "overview.md").mkdir()
        _link(
            layer,
            "docs/overview.md/index.html",
            os.path.join("..", "agents", "thought-partner.md"),
        )

    directory = _home_copy(tmp_path, "home-dir", plant_directory)
    with _serving_paths(directory, "docs/") as get:
        home = get("/content/overview.md")
        if home.status != 404:
            problems.append(f"directory: {home.status}, not 404")
        listed = _served_list(get)
        if listed is None or "overview.md" in listed:
            problems.append("directory: listed")

    def plant_bound(layer: Path) -> None:
        _write_under(layer, "docs/overview.md", _profile_text("home"))
        _bind_agent(layer, "home", "docs/overview.md")

    bound = _home_copy(tmp_path, "home-bound", plant_bound)
    with _serving_paths(bound, "docs/") as get:
        home = get("/content/overview.md")
        if home.status != 200 or INHERITED not in home.text or home.text.startswith("---"):
            problems.append(f"bound: {home.status}, not the page")
        if "overview.md" not in (_served_list(get) or set()):
            problems.append("bound: not listed")

    def plant_outside(layer: Path) -> None:
        _write_under(layer, "shared/home.md", _profile_text("home"))
        _link(layer, "docs/overview.md", os.path.join("..", "shared", "home.md"))
        _bind_agent(layer, "home", "docs/overview.md")

    outside = _home_copy(tmp_path, "home-out", plant_outside)
    with _serving_paths(outside, "docs/") as get:
        home = get("/content/overview.md")
        if home.status != 403:
            problems.append(f"bound outside: {home.status}, not 403")
        if "overview.md" not in (_served_list(get) or set()):
            problems.append("bound outside: not listed")

    unread = _home_copy(tmp_path, "home-unread", link_home)
    with _serving_paths(unread, "docs/") as get:
        (unread / "leji.json").write_text("{", encoding="utf-8")
        home = get("/content/overview.md")
        if (
            home.status != 200
            or "unresolved profile" not in home.text
            or "the layer manifest could not be read" not in home.text
            or home.text.startswith("---")
        ):
            problems.append(f"unreadable manifest: {home.status}, not the findings page")
        if get("/content/_routes.json").status != 503:
            problems.append("unreadable manifest: a list")

    assert problems == [], "\n".join(problems)


def test_a_link_retargeted_to_an_inheriting_profile_is_answered_with_its_page_next(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    swap = layer / "docs" / "swap.md"
    _link(layer, "docs/swap.md", os.path.join("agents", "core.md"))
    with _serving_paths(layer, "docs/") as get:
        before = get("/content/swap.md")
        assert before.body == (layer / "docs" / "agents" / "core.md").read_bytes(), "the file"
        swap.unlink()
        _link(layer, "docs/swap.md", os.path.join("agents", "thought-partner.md"))
        after = get("/content/swap.md")
        own = get("/content/agents/thought-partner.md")
        assert after.body == own.body, "the next fetch is the profile's page"


def test_the_page_follows_the_bytes_about_to_be_sent(tmp_path: Path) -> None:
    layer = _profile_layer(tmp_path)
    root = str(layer)
    manifest = _manifest(layer)

    def load() -> Any:
        return load_manifest(root).manifest

    def at(rel: str) -> str:
        return str(layer.joinpath(*rel.split("/")))

    def body(rel: str) -> bytes:
        return layer.joinpath(*rel.split("/")).read_bytes()

    tp = "docs/agents/thought-partner.md"
    own = viewer.resolved_profile_page(root, manifest, tp)
    assert own is not None and INHERITED in own, own
    assert viewer._served_profile_page(root, load, at(tp), body(tp), "docs/partner.md") == own
    for rel in ("docs/agents/core.md", "docs/notes/loose.md"):
        assert viewer._served_profile_page(root, load, at(rel), body(rel), rel) is None, rel
    stray_rel = "docs/library/stray.md"
    stray = viewer._served_profile_page(root, load, at(stray_rel), body(stray_rel), stray_rel)
    assert stray is not None and "the profile scan did not reach this file" in stray, stray
    core = body("docs/agents/core.md")
    assert viewer._served_profile_page(root, load, at(tp), core, "docs/partner.md") is None, (
        "the bytes decide, not the location"
    )
    assert viewer.resolved_profile_page(root, manifest, "docs/agents/alias.md") == own
    assert viewer.resolved_profile_page(root, manifest, "docs/partner.md") is None


def test_a_file_with_two_declared_paths_is_answered_under_a_third_with_the_first_ones_page(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    (layer / "docs" / "roles").mkdir()
    _link(layer, "docs/roles/tp.md", os.path.join("..", "agents", "thought-partner.md"))
    _bind_agent(layer, "tp", "docs/roles/tp.md")
    _link(layer, "docs/third.md", os.path.join("agents", "thought-partner.md"))
    with _serving_paths(layer, "docs/") as get:
        third = get("/content/third.md")
        first = get("/content/agents/thought-partner.md")
        second = get("/content/roles/tp.md")
    assert third.body == first.body, "the page of the first declared path"
    assert third.body != second.body, "not the page of the second"


def test_a_failure_after_the_bytes_are_seen_to_inherit_gives_a_findings_page(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    loc = str(layer / "docs" / "agents" / "thought-partner.md")
    data = Path(loc).read_bytes()
    # Binds a file and makes the profile scan raise.
    hostile: Any = {"rootPath": 5, "agents": {"x": "docs/agents/broken.md"}}

    def raising() -> Any:
        raise ValueError("unreadable")

    for why, load in (
        ("a manifest the scan raises on", lambda: hostile),
        ("a raising load", raising),
    ):
        page = viewer._served_profile_page(str(layer), load, loc, data, "docs/partner.md")
        assert page is not None, why
        assert "unresolved profile" in page and "resolving this profile failed" in page, page
        assert page.encode("utf-8") != data, why


def _case_insensitive_temp() -> bool:
    """True when the temp volume reads a name in any letter case."""
    import tempfile

    with tempfile.TemporaryDirectory() as d:
        Path(d, "probe").write_text("", encoding="utf-8")
        return os.path.exists(os.path.join(d, "PROBE"))


@pytest.mark.skipif(not _case_insensitive_temp(), reason="the temp volume is case-sensitive")
def test_a_letter_case_variant_the_volume_resolves_gets_the_profiles_page(tmp_path: Path) -> None:
    layer = _copy(tmp_path)
    with _serving_paths(layer, "docs/") as get:
        variant = get("/content/Agents/thought-partner.md")
        own = get("/content/agents/thought-partner.md")
    assert variant.status == 200
    assert variant.body == own.body, variant.text


def test_while_the_manifest_cannot_be_read_a_file_that_inherits_gets_findings_and_nothing_outside(
    tmp_path: Path,
) -> None:
    problems: list[str] = []

    def findings(answer: Got) -> bool:
        return (
            answer.status == 200
            and "unresolved profile" in answer.text
            and "the layer manifest could not be read" in answer.text
            and not answer.text.startswith("---")
        )

    layer = _profile_layer(tmp_path)
    with _serving_paths(layer, "docs/") as get:
        (layer / "leji.json").write_text("{", encoding="utf-8")
        for url_path in (
            "/content/partner.md",
            "/content/notes/loose.md",
            "/content/page.md",
            "/content/roles/notes.txt",
            "/chrome.md",
        ):
            answer = get(url_path)
            if not findings(answer):
                problems.append(f"{url_path}: {answer.status}, not the findings page")
        if get("/content/base.md").body != (layer / "docs" / "agents" / "core.md").read_bytes():
            problems.append("/content/base.md: not the file")
        for url_path in ("/content/private.md", "/content/outer.md", "/content/roles/far.md"):
            answer = get(url_path)
            if answer.status != 403:
                problems.append(f"{url_path}: {answer.status}, not 403")

    top = Path(os.path.realpath(tmp_path)) / "top"
    copy_tree(EXAMPLE, top)
    _write_under(top, ".leji/work/role.md", _profile_text("role"))
    _link(top, "private.md", os.path.join(".leji", "work", "role.md"))
    with _serving_paths(top, "") as get:
        (top / "leji.json").write_text("{", encoding="utf-8")
        answer = get("/content/private.md")
        if answer.status != 404:
            problems.append(f"the repository root's private.md: {answer.status}, not 404")

    assert problems == [], "\n".join(problems)


def test_a_link_whose_text_leaves_the_repository_and_returns_is_refused_whatever_stands_outside(
    tmp_path: Path,
) -> None:
    base = Path(os.path.realpath(tmp_path))
    layer = base / "repo"
    copy_tree(EXAMPLE, layer)
    (base / "outside").mkdir()
    # Spelled by hand: a joined path would fold the step out and back away.
    out_and_back = os.sep.join(
        ["..", "..", "outside", "..", "repo", "docs", "agents", "thought-partner.md"]
    )
    _link(layer, "docs/back.md", out_and_back)
    with _serving_paths(layer, "docs/") as get:
        assert get("/content/back.md").status == 403, "with the outside directory present"
        (base / "outside").rmdir()
        assert get("/content/back.md").status == 403, "with it removed"


def test_the_inherits_check_reads_nothing_in_a_private_role(tmp_path: Path) -> None:
    layer = _profile_layer(tmp_path)
    assert viewer._declares_inherits(str(layer), "docs/private.md") is False, "not read"
    assert viewer._declares_inherits(str(layer), "docs/partner.md") is True


def test_a_file_that_inherits_gets_findings_when_the_profiles_directory_cannot_be_walked_in_full(
    tmp_path: Path,
) -> None:
    layer = _profile_layer(tmp_path)
    filler = layer / "docs" / "agents" / "filler"
    filler.mkdir()
    for i in range(1001):
        (filler / f"f{i:04d}.txt").write_bytes(b"")
    with _serving_paths(layer, "docs/") as get:
        over = get("/content/notes/loose.md")
        assert over.status == 200
        assert "unresolved profile" in over.text and not over.text.startswith("---"), over.text
        for child in filler.iterdir():
            child.unlink()
        filler.rmdir()
        under = get("/content/notes/loose.md")
    assert under.body == (layer / "docs" / "notes" / "loose.md").read_bytes(), "then the file"


def test_a_file_that_inherits_gets_findings_when_the_profiles_walk_ends_at_its_budget(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    _write_under(layer, "docs/notes/loose.md", _profile_text("loose"))
    agents = layer / "docs" / "agents"
    listed = len(os.listdir(agents))
    filler = agents / "filler"
    filler.mkdir()
    # One entry short of the budget in all, the filler directory's own entry included.
    for i in range(listed + 1, 999):
        (filler / f"f{i:04d}.txt").write_bytes(b"")
    with _serving_paths(layer, "docs/") as get:
        under = get("/content/notes/loose.md")
        assert under.body == (layer / "docs" / "notes" / "loose.md").read_bytes(), under.text
        (filler / "f0999.txt").write_bytes(b"")
        at = get("/content/notes/loose.md")
    assert at.status == 200
    assert "unresolved profile" in at.text and not at.text.startswith("---"), at.text


def _cannot_lock() -> bool:
    """Windows has no such mode, and the superuser reads through any mode."""
    return WINDOWS or os.geteuid() == 0


@pytest.mark.skipif(_cannot_lock(), reason="no mode closes a directory here")
def test_a_page_given_while_a_profiles_subdirectory_cannot_be_listed_names_no_location(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    sealed = layer / "docs" / "agents" / "sealed"
    own = layer / "docs" / "agents" / "thought-partner.md"
    sealed.mkdir()
    problems: list[str] = []

    def check(why: str, page: str | None) -> None:
        if page is None:
            problems.append(f"{why}: no page")
        elif str(layer) in page:
            problems.append(f"{why}: names the root's location: {page}")
        elif str(sealed) in page:
            problems.append(f"{why}: names the subdirectory's location: {page}")
        elif page.encode("utf-8") == own.read_bytes():
            problems.append(f"{why}: the file")

    with _serving_paths(layer, "docs/") as get:
        sealed.chmod(0o000)
        try:
            answer = get("/content/agents/thought-partner.md")
            if answer.status != 200:
                problems.append(f"the own path: {answer.status}, not 200")
            check("the own path", answer.text)
            check(
                "the claimed spelling",
                viewer.resolved_profile_page(
                    str(layer), _manifest(layer), "docs/agents/thought-partner.md"
                ),
            )
        finally:
            # Restored so the temp tree can be removed.
            sealed.chmod(0o755)

    # A failure whose own words carry a location.
    def load() -> Any:
        raise PermissionError(13, "Permission denied", str(sealed))

    check(
        "a load that fails",
        viewer._served_profile_page(
            str(layer), load, str(own), own.read_bytes(), "docs/partner.md"
        ),
    )
    assert problems == [], "\n".join(problems)


@pytest.mark.skipif(_cannot_lock(), reason="no mode closes a directory here")
def test_a_file_that_inherits_gets_findings_when_the_profiles_directory_cannot_be_placed(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    data = json.loads((layer / "leji.json").read_text(encoding="utf-8"))
    data["machine"]["agentProfilesPath"] = "docs/sealed/agents/"
    (layer / "leji.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    _write_under(layer, "docs/library/stray.md", _profile_text("stray"))
    (layer / "docs" / "sealed" / "agents").mkdir(parents=True)
    _link(layer, "docs/sealed/agents/away.md", os.path.join("..", "..", "library", "stray.md"))
    sealed = layer / "docs" / "sealed"
    with _serving_paths(layer, "docs/") as get:
        # Searchable, not listable.
        sealed.chmod(0o111)
        try:
            answer = get("/content/library/stray.md")
        finally:
            sealed.chmod(0o755)
    assert answer.status == 200
    assert "unresolved profile" in answer.text and not answer.text.startswith("---"), answer.text
    assert answer.body != (layer / "docs" / "library" / "stray.md").read_bytes(), "not the file"


@pytest.mark.skipif(_cannot_lock(), reason="no mode closes a directory here")
def test_a_file_that_inherits_gets_findings_when_a_profiles_link_cannot_be_followed_to_its_end(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    _write_under(layer, "docs/library/stray.md", _profile_text("stray"))
    (layer / "docs" / "shut").mkdir()
    _link(layer, "docs/shut/hop.md", os.path.join("..", "library", "stray.md"))
    _link(layer, "docs/agents/away.md", os.path.join("..", "shut", "hop.md"))
    shut = layer / "docs" / "shut"
    with _serving_paths(layer, "docs/") as get:
        # Neither searchable nor listable.
        shut.chmod(0o000)
        try:
            answer = get("/content/library/stray.md")
        finally:
            shut.chmod(0o755)
    assert answer.status == 200
    assert "unresolved profile" in answer.text and not answer.text.startswith("---"), answer.text
    assert answer.body != (layer / "docs" / "library" / "stray.md").read_bytes(), "not the file"


def test_a_file_that_inherits_is_served_as_authored_when_the_profiles_path_leaves_the_repository(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    away = Path(os.path.realpath(tmp_path)) / "elsewhere"
    away.mkdir()
    (away / "far.md").write_text(_profile_text("far"), encoding="utf-8")
    _link(layer, "docs/elsewhere", str(away))
    data = json.loads((layer / "leji.json").read_text(encoding="utf-8"))
    data["machine"]["agentProfilesPath"] = "docs/elsewhere/"
    (layer / "leji.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    _write_under(layer, "docs/notes/loose.md", _profile_text("loose"))
    with _serving_paths(layer, "docs/") as get:
        answer = get("/content/notes/loose.md")
    assert answer.status == 200
    assert answer.body == (layer / "docs" / "notes" / "loose.md").read_bytes(), answer.text


def test_a_file_that_inherits_is_served_as_authored_when_a_profiles_link_loops(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    _link(layer, "docs/agents/one.md", "two.md")
    _link(layer, "docs/agents/two.md", "one.md")
    _write_under(layer, "docs/notes/loose.md", _profile_text("loose"))
    with _serving_paths(layer, "docs/") as get:
        answer = get("/content/notes/loose.md")
    assert answer.status == 200
    assert answer.body == (layer / "docs" / "notes" / "loose.md").read_bytes(), answer.text


def test_a_file_that_inherits_is_served_as_authored_when_a_bound_agents_value_loops(
    tmp_path: Path,
) -> None:
    layer = _copy(tmp_path)
    (layer / "docs" / "circle").mkdir()
    _link(layer, "docs/circle/one.md", "two.md")
    _link(layer, "docs/circle/two.md", "one.md")
    _bind_agent(layer, "circle", "docs/circle/one.md")
    _write_under(layer, "docs/notes/loose.md", _profile_text("loose"))
    with _serving_paths(layer, "docs/") as get:
        answer = get("/content/notes/loose.md")
    assert answer.status == 200
    assert answer.body == (layer / "docs" / "notes" / "loose.md").read_bytes(), answer.text


@pytest.mark.skipif(not WINDOWS, reason="Windows only: a junction is a Windows reparse point")
def test_a_junction_under_the_profiles_directory_is_followed_as_a_link(tmp_path: Path) -> None:
    # CPython's own junction maker, which the type stubs leave out off Windows.
    winapi: Any = importlib.import_module("_winapi")
    layer = _copy(tmp_path)
    _write_under(layer, "docs/joined/deep.txt", _profile_text("joined"))
    winapi.CreateJunction(str(layer / "docs" / "joined"), str(layer / "docs" / "agents" / "jn"))
    with _serving_paths(layer, "docs/") as get:
        answer = get("/content/joined/deep.txt")
    assert answer.status == 200
    assert _body_problem(layer, answer, ("unreached",), "joined/deep.txt", {}) is None, answer.text


def test_the_membership_walk_reads_no_further_than_its_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    layer = _copy(tmp_path)
    # Two linked directories, neither past the budget alone, both together well past it.
    size = viewer.PROFILE_MEMBERSHIP_BUDGET // 2 + 250
    for n in (1, 2):
        big = layer / "docs" / f"big{n}"
        big.mkdir()
        for i in range(size):
            (big / f"f{i:04d}.txt").write_bytes(b"")
        _link(layer, f"docs/agents/big{n}", os.path.join("..", f"big{n}"))
    _write_under(layer, "docs/notes/loose.md", _profile_text("loose"))
    loose = layer / "docs" / "notes" / "loose.md"
    root = str(layer)
    # Every entry the membership walk obtains, in every directory it lists.
    reads = 0
    scandir = os.scandir
    walk = viewer._stands_in_profile_set.__code__

    class Counted:
        def __init__(self, entries: Any) -> None:
            self.entries = entries

        def __enter__(self) -> Self:
            self.entries.__enter__()
            return self

        def __exit__(self, *exc: object) -> None:
            self.entries.__exit__(*exc)

        def __iter__(self) -> Self:
            return self

        def __next__(self) -> Any:
            nonlocal reads
            entry = next(self.entries)
            reads += 1
            return entry

    def counting(path: Any = ".") -> Any:
        entries = scandir(path)
        return Counted(entries) if sys._getframe(1).f_code is walk else entries

    monkeypatch.setattr(os, "scandir", counting)
    page = viewer._served_profile_page(
        root,
        lambda: load_manifest(root).manifest,
        str(loose),
        loose.read_bytes(),
        "docs/notes/loose.md",
    )
    monkeypatch.undo()
    assert page is not None and "the profile scan did not reach this file" in page, page
    assert reads <= viewer.PROFILE_MEMBERSHIP_BUDGET, (
        f"{reads} entries of more than {2 * size} read"
    )


#: Each opening of a profile's frontmatter, and whether this SDK's reader reads it as
#: declaring ``inherits``.
OPENINGS: list[tuple[str, Callable[[str], str], bool]] = [
    ("o1", lambda text: text, True),
    ("o2", lambda text: text.replace("\n", "\r\n"), True),
    ("o3", lambda text: text.replace("\n", "\r"), False),
    ("o4", lambda text: "\ufeff" + text, False),
    ("o5", lambda text: " " + text, False),
    ("o6", lambda text: "\n" + text, False),
    ("o7", lambda text: "-" + text, False),
]


@pytest.mark.parametrize(("opening", "open_text", "declares"), OPENINGS)
def test_the_reader_and_the_served_answer_agree_on_every_opening(
    tmp_path: Path, opening: str, open_text: Callable[[str], str], declares: bool
) -> None:
    layer = _copy(tmp_path)
    file = layer / "docs" / "agents" / f"{opening}.md"
    file.write_bytes(open_text(_profile_text(opening)).encode("utf-8"))
    _link(layer, f"docs/{opening}-link.md", os.path.join("agents", f"{opening}.md"))
    data = file.read_bytes()
    assert viewer._declares_inherits(str(layer), f"docs/agents/{opening}.md") is declares
    with _serving_paths(layer, "docs/") as get:
        linked = get(f"/content/{opening}-link.md")
        own = get(f"/content/agents/{opening}.md")
    if declares:
        assert linked.body == own.body, "the link answers with its own path's page"
        assert not linked.text.startswith("---"), linked.text
    else:
        assert linked.body == data, "the link answers with the file"
    assert viewer._declares_inherits_bytes(data) is declares, "the bytes classifier"


def test_the_bytes_classifier_answers_from_the_block_as_from_the_whole_file() -> None:
    block = b"---\ninherits: core\n---\n"
    # The UTF-8 check decodes a piece at a time: a two-byte character runs across the
    # first piece's end, and a byte that is not UTF-8 sits far past the block.
    wide = block + "é".encode() * 40000
    cases = [
        ("a block that does not close", b"---\ninherits: core\nbody\n", False),
        ("a fence followed by spaces and a tab", b"---\ninherits: core\n--- \t\nbody\n", True),
        ("a fence with no line break after it", b"---\ninherits: core\n---", False),
        ("a second block after the first", b"---\nid: x\n---\n---\ninherits: core\n---\n", False),
        ("bytes that are not UTF-8 after the block", block + b"\xff\n", False),
        ("a character beyond ASCII in the block", "---\ninherits: cøre\n---\n".encode(), True),
        ("CRLF line endings", b"---\r\ninherits: core\r\n---\r\n", True),
        ("lone CR line endings", b"---\rinherits: core\r---\r", False),
        ("characters across a piece's end", wide, True),
        ("a byte that is not UTF-8 far past the block", wide + b"\xff", False),
    ]
    for name, data, declares in cases:
        try:
            parsed = parse_frontmatter(data.decode("utf-8")).data
            whole = isinstance((parsed or {}).get("inherits"), str)
        except UnicodeDecodeError:
            whole = False
        assert whole is declares, f"{name}: the whole file"
        assert viewer._declares_inherits_bytes(data) is declares, f"{name}: the classifier"
