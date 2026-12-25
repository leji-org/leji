"""The overview's map and the label at the top of a page name a category as the sidebar of
the same run does.

Mirrors packages/sdk/test/category-names.test.ts, test for test.
"""

from __future__ import annotations

import http.client
import json
import os
import re
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, NamedTuple

import pytest
from helpers.copytree import copy_tree

from leji import export_cmd, generate_viewer, load_manifest, render_overview, serve_viewer

REPO_ROOT = Path(__file__).resolve().parents[3]


def _put(layer: Path, rel: str, text: str) -> None:
    at = layer / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_bytes(text.encode("utf-8"))


def _read(layer: Path, rel: str) -> str:
    return (layer / rel).read_bytes().decode("utf-8")


class Page(NamedTuple):
    """One category index file: its text above the list, and the entries it lists."""

    category: str
    file: str
    head: str
    lists: tuple[str, ...]


def _domain(file: str, head: str, *lists: str) -> Page:
    return Page("domain", file, head, lists)


def _system(file: str, head: str, *lists: str) -> Page:
    return Page("system", file, head, lists)


def _put_page(layer: Path, page: Page) -> None:
    lines = "\n".join(f"- path: docs/{entry}" for entry in page.lists)
    _put(layer, f"docs/context/{page.file}", f"{page.head}\n\n```leji-index\n{lines}\n```\n")


def _layer(tmp_path: Path, pages: list[Page], viewer: dict[str, Any] | None = None) -> Path:
    """A layer holding ``pages`` and every document they list, with ``viewer`` in its
    manifest."""
    layer = tmp_path / "layer"
    categories: dict[str, dict[str, list[str]]] = {}
    _put(layer, "docs/boot.md", "# Boot\n")
    for page in pages:
        _put_page(layer, page)
        categories.setdefault(page.category, {"indexes": []})["indexes"].append(
            f"docs/context/{page.file}"
        )
        for entry in page.lists:
            if entry.endswith(".md"):
                _put(layer, f"docs/{entry}", f"# {entry}\n")
    manifest: dict[str, Any] = {
        "leji": "1.0",
        "name": "names",
        "rootPath": "docs/",
        "bootProfilePath": "docs/boot.md",
        "categories": categories,
        "owners": {"primary": {"name": "Ada"}},
    }
    if viewer is not None:
        manifest["viewer"] = viewer
    _put(layer, "leji.json", json.dumps(manifest))
    return layer


def _map_names(overview: str) -> dict[str, str]:
    """The text of each category's node, by category id."""
    return dict(re.findall(r'^  cat_(\w+)\["(.*)"\]$', overview, re.MULTILINE))


def _label_names(html: str) -> dict[str, str]:
    """The names the page's script reads for its label, by category id."""
    config = re.search(
        r'<script id="leji-docsify-config" type="application/json">(.*?)</script>', html, re.DOTALL
    )
    assert config is not None, "the page carries its config"
    names: dict[str, str] = json.loads(config.group(1))["lejiCategories"]
    return names


class Exported(NamedTuple):
    sidebar: str
    overview: str
    html: str


def _exported(layer: Path) -> Exported:
    """The export of ``layer``: its sidebar, its overview and its page."""
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    result = export_cmd.build_viewer(str(layer), manifest, "site")
    assert result.wrote, result.findings
    return Exported(
        sidebar=_read(layer, "site/content/_sidebar.md"),
        overview=_read(layer, "site/content/overview.md"),
        html=_read(layer, "site/index.html"),
    )


TODAY = {
    "domain": "📖 Domain",
    "system": "⚙️ System",
    "practice": "🛠️ Practice",
    "governance": "🛡️ Governance",
    "decisions": "🧭 Decisions",
}


class Case(NamedTuple):
    pages: list[Page]
    #: The map's nodes.
    map: dict[str, str]
    #: The page labels that are not today's names.
    labels: dict[str, str]
    viewer: dict[str, Any] | None = None
    #: Text the sidebar, the map and the page must not hold.
    nowhere: str | None = None


CASES = {
    "one index page gives its heading, emoji included": Case(
        [_domain("domain.md", "# 📦 Product", "a.md", "b.md", "c.md")],
        {"domain": "📦 Product · 3 docs"},
        {"domain": "📦 Product"},
    ),
    "an emoji of several code points stays whole": Case(
        [_domain("domain.md", "# 👩🏽‍🚀 Crew ⚙️", "a.md")],
        {"domain": "👩🏽‍🚀 Crew ⚙️ · 1 doc"},
        {"domain": "👩🏽‍🚀 Crew ⚙️"},
    ),
    "a frontmatter title wins over the heading": Case(
        [_domain("domain.md", '---\ntitle: "  Platform  "\n---\n\n# Product', "a.md")],
        {"domain": "Platform · 1 doc"},
        {"domain": "Platform"},
        nowhere="Product",
    ),
    "an index page with neither gives its file name": Case(
        [_domain("our-domain.md", "Prose alone.", "a.md")],
        {"domain": "our domain · 1 doc"},
        {"domain": "our domain"},
    ),
    "several labels keep the fixed name": Case(
        [_domain("one.md", "# Product", "a.md"), _domain("two.md", "# Sales", "b.md")],
        {"domain": "📖 Domain · 2 docs"},
        {},
    ),
    "several index pages with one label share it": Case(
        [_domain("one.md", "# Product", "a.md"), _domain("two.md", "# Product", "b.md")],
        {"domain": "Product · 2 docs"},
        {"domain": "Product"},
    ),
    "two categories with one label are two nodes with their own counts": Case(
        [_domain("one.md", "# Product", "a.md"), _system("two.md", "# Product", "b.md", "c.md")],
        {"domain": "Product · 1 doc", "system": "Product · 2 docs"},
        {"domain": "Product", "system": "Product"},
    ),
    "an emoji set for the category keeps the fixed name with it": Case(
        [_domain("domain.md", "# 📦 Product", "a.md"), _system("system.md", "# Platform", "b.md")],
        {"domain": "💼 Domain · 1 doc", "system": "Platform · 1 doc"},
        {"domain": "💼 Domain", "system": "Platform"},
        viewer={"categoryEmojis": {"domain": "💼"}},
    ),
    "an empty emoji is a set one": Case(
        [_domain("domain.md", "# 📦 Product", "a.md")],
        {"domain": " Domain · 1 doc"},
        {"domain": " Domain"},
        viewer={"categoryEmojis": {"domain": ""}},
    ),
    "an index page whose documents another page wins gives nothing": Case(
        [_domain("one.md", "# Product", "x/a.md"), _domain("two.md", "# Shadowed", "x/")],
        {"domain": "Product · 1 doc"},
        {"domain": "Product"},
        nowhere="Shadowed",
    ),
    "a category whose only document is pinned keeps the fixed name": Case(
        [_domain("domain.md", "# Withdrawn", "a.md"), _system("system.md", "# Platform", "b.md")],
        {"domain": "📖 Domain · 1 doc", "system": "Platform · 1 doc"},
        {"system": "Platform"},
        viewer={"pins": ["docs/a.md"]},
        nowhere="Withdrawn",
    ),
    "an index page whose documents are all pinned does not count": Case(
        [
            _domain("one.md", "# Product", "a.md", "b.md"),
            _domain("two.md", "# Withdrawn", "c.md"),
        ],
        {"domain": "Product · 3 docs"},
        {"domain": "Product"},
        viewer={"pins": ["docs/b.md", "docs/c.md"]},
        nowhere="Withdrawn",
    ),
    "a group another category keeps in print does not count for this one": Case(
        [
            _domain("one.md", "# Product", "a.md"),
            _domain("two.md", "# Sales", "b.md"),
            _system("three.md", "# Sales", "c.md"),
        ],
        {"domain": "Product · 2 docs", "system": "Sales · 1 doc"},
        {"domain": "Product", "system": "Sales"},
        viewer={"pins": ["docs/b.md"]},
    ),
    "what breaks a diagram is taken out of the map alone": Case(
        [_domain("domain.md", '# The "core" (EU) [beta] {x} a|b `c`', "a.md")],
        {"domain": "The #quot;core#quot; EU beta x a b c · 1 doc"},
        {"domain": 'The "core" (EU) [beta] {x} a|b `c`'},
    ),
    "what a diagram reads as an icon is text in the map": Case(
        [_domain("domain.md", "# fa:fa-user Users", "a.md")],
        {"domain": "fa:\u2060fa-user Users · 1 doc"},
        {"domain": "fa:fa-user Users"},
    ),
    "a name with nothing left for the map gives the fixed one there": Case(
        [_domain("domain.md", "# ()", "a.md"), _system("system.md", "# ?", "b.md")],
        {"domain": "📖 Domain · 1 doc", "system": "⚙️ System · 1 doc"},
        {"domain": "()", "system": "?"},
    ),
    "a title of several lines is one line in the map": Case(
        [_domain("domain.md", '---\ntitle: "One\\n```\\nTwo"\n---', "a.md")],
        {"domain": "One Two · 1 doc"},
        {"domain": "One\n```\nTwo"},
    ),
    "a closing script tag stays inside the config": Case(
        [_domain("domain.md", "# </script><script>alert(1)</script>", "a.md")],
        {"domain": "/script script alert 1 /script · 1 doc"},
        {"domain": "</script><script>alert(1)</script>"},
        nowhere="<script>alert",
    ),
}


@pytest.mark.parametrize("name", list(CASES))
def test_category_names(name: str, tmp_path: Path) -> None:
    case = CASES[name]
    layer = _layer(tmp_path, case.pages, case.viewer)
    out = _exported(layer)
    assert _map_names(out.overview) == case.map, "the map"
    assert _label_names(out.html) == {**TODAY, **case.labels}, "the exported page"
    assert _label_names(_read(layer, ".leji/viewer/index.html")) == _label_names(out.html), (
        "the served page"
    )
    if case.nowhere is not None:
        for where, text in out._asdict().items():
            assert case.nowhere not in text, f"{where} holds {case.nowhere}"
    # The Manifest page describes leji.json, whose categories have fixed names.
    page = _read(layer, ".leji/viewer/_manifest.md")
    assert re.search(r"\*\*Declared index files:\*\* Domain \d", page)


@pytest.mark.parametrize("name", ["init", "init-solo", "adopt"])
@pytest.mark.parametrize(
    "viewer",
    [None, {"categoryEmojis": {"domain": "💼", "system": ""}}],
    ids=["no emoji set", "emojis set"],
)
def test_category_names_a_layer_written_by_1_5_3_keeps_its_names(
    name: str, viewer: dict[str, Any] | None, tmp_path: Path
) -> None:
    layer = tmp_path / "layer"
    copy_tree(REPO_ROOT / "fixtures" / "scaffold-1.5.3" / name, layer)
    manifest = json.loads(_read(layer, "leji.json"))
    if viewer is not None:
        manifest["viewer"] = viewer
    _put(layer, "leji.json", json.dumps(manifest))
    out = _exported(layer)
    want = TODAY if viewer is None else {**TODAY, "domain": "💼 Domain", "system": " System"}
    assert _label_names(out.html) == want
    nodes = _map_names(out.overview)
    assert nodes, "the map has nodes"
    for category, text in nodes.items():
        assert text.startswith(f"{want[category]} · "), text


def test_category_names_the_overview_rendered_without_names_has_the_fixed_ones(
    tmp_path: Path,
) -> None:
    layer = _layer(tmp_path, [_domain("domain.md", "# Product", "a.md")])
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    result = generate_viewer(str(layer), manifest)
    assert result.category_names == {"domain": "Product"}
    source = _read(layer, "docs/overview.md")
    fixed = render_overview(source, manifest, result.index_entries)
    assert _map_names(fixed.text) == {"domain": "📖 Domain · 1 doc"}
    named = render_overview(source, manifest, result.index_entries, result.category_names)
    assert _map_names(named.text) == {"domain": "Product · 1 doc"}


#: Titles with what docsify or mermaid reads in a label, and the text of their nodes, where
#: ``|`` stands for the character that keeps it from being read.
NOTATIONS = {
    "an icon": ("Our fa:fa-user, fab:fa-git", "Our fa:|fa-user, fab:|fa-git"),
    "an icon in an icon": ("fas:fa-fa:fa-car", "fas:|fa-fa:|fa-car"),
    "a formula": ("Cost $$x$$", "Cost $|$|x$|$|"),
    "a formula in brackets": ("$$(x)$$", "$|$| x $|$|"),
    "a typed line break": ("C:\\new\\names", "C:\\|new\\|names"),
    "an entity of its own": ('#quot; #60;b "c"', "#|quot; #|60;b #quot;c#quot;"),
    "an HTML entity": ("&lt;i &#60 &#x3c", "&|lt;i &|#60 &|#x3c"),
    "an HTML entity with no semicolon": ("Wine&parade", "Wine&|parade"),
    "the marks of an entity": ("ﬂ°lt¶ß", "ﬂ|°lt¶|ß"),
    "a comment after a line separator": ("a\u2028 %% b", "a\u2028 %|% b"),
    "a style line": ('style guide:"x"', "sty|le guide:#quot;x#quot;"),
    "a class line": ("classDef style a:b#c;", "class|Def sty|le a:b#|c;"),
    "a direction line": ("Our direction (LR)", "Our d|irection LR"),
    "another kind of diagram": ("C4Container notes", "C4|Container notes"),
    "a placeholder for a backtick": ("@DOCSIFY_QM@Lead", "@|DOCSIFY_QM@Lead"),
    "two placeholders for a backtick in one": (
        "@DOCSIFY_QM@DOCSIFY_QM@",
        "@|DOCSIFY_QM@|DOCSIFY_QM@",
    ),
    "a placeholder for a colon": ("Team fa__colon__fa-bomb", "Team fa__|colon__fa-bomb"),
    "three placeholders for a colon in one": (
        "__colon__colon__colon__",
        "__|colon__|colon__|colon__",
    ),
    "a placeholder for a colon that a colon completes": (
        "a__colon:b __colon_:",
        "a__|colon:b __|colon_:",
    ),
    "a placeholder in a style line": ('style x__colon__"a"', "style x__|colon__#quot;a#quot;"),
    "a placeholder at another notation": ("fa:fa-x__colon__$$y$$", "fa:|fa-x__|colon__$|$|y$|$|"),
    "part of a placeholder alone": (
        "__colon_ _colon__ __Colon__ @DOCSIFY_QM",
        "__colon_ _colon__ __Colon__ @DOCSIFY_QM",
    ),
    "nothing": ("📦 R&D, Q&A, US$$ 5, C#; 50 %% off", "📦 R&D, Q&A, US$$ 5, C#; 50 %% off"),
    "the words of a notation alone": (
        "Style: directions, fa-user, C4",
        "Style: directions, fa-user, C4",
    ),
}

#: The HTML entities that need no semicolon.
BARE_ENTITIES = (
    "AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml "
    "GT Iacute Icirc Igrave Iuml LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG "
    "THORN Uacute Ucirc Ugrave Uuml Yacute aacute acirc acute aelig agrave amp aring atilde "
    "auml brvbar ccedil cedil cent copy curren deg divide eacute ecirc egrave eth euml frac12 "
    "frac14 frac34 gt iacute icirc iexcl igrave iquest iuml laquo lt macr micro middot nbsp "
    "not ntilde oacute ocirc ograve ordf ordm oslash otilde ouml para plusmn pound quot raquo "
    "reg sect shy sup1 sup2 sup3 szlig thorn times uacute ucirc ugrave uml uuml yacute yen "
    "yuml"
)


def test_category_names_the_map_holds_no_notation_of_a_diagram_only_its_characters(
    tmp_path: Path,
) -> None:
    layer = _layer(tmp_path, [_domain("domain.md", "# Product", "a.md")])
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    entries = generate_viewer(str(layer), manifest).index_entries
    source = _read(layer, "docs/overview.md")

    def node(title: str) -> str:
        text = render_overview(source, manifest, entries, {"domain": title}).text
        return _map_names(text)["domain"]

    for what, (title, text) in NOTATIONS.items():
        assert node(title) == text.replace("|", "\u2060") + " · 1 doc", what
    for entity in BARE_ENTITIES.split(" "):
        assert node(f"a&{entity}b") == f"a&\u2060{entity}b · 1 doc"


def test_category_names_a_title_edited_while_an_export_runs_changes_nothing_in_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    page = _domain("domain.md", "# Product", "a.md")
    layer = _layer(tmp_path, [page])
    # The edit lands between the generation and the export's own map and page.
    real = export_cmd.generate_viewer
    edits: list[str] = []

    def generated(*args: Any, **kwargs: Any) -> Any:
        result = real(*args, **kwargs)
        _put_page(layer, page._replace(head="# Platform"))
        edits.append(page.file)
        return result

    with monkeypatch.context() as planted:
        planted.setattr(export_cmd, "generate_viewer", generated)
        out = _exported(layer)
    assert len(edits) == 1, "the title was edited during the export"
    assert "**Product**" in out.sidebar
    assert _map_names(out.overview) == {"domain": "Product · 1 doc"}
    assert _label_names(out.html)["domain"] == "Product"
    after = _exported(layer)
    assert _map_names(after.overview) == {"domain": "Platform · 1 doc"}, "the next export has it"


@contextmanager
def _serving(layer: Path, **handed: Any) -> Iterator[Callable[[str], str]]:
    """Serve ``layer`` and give a reader of its content files."""
    server = serve_viewer(str(layer), 0, "docs/", **handed)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def get(rel: str) -> str:
        conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1])
        try:
            conn.request("GET", f"/content/{rel}")
            res = conn.getresponse()
            assert res.status == 200, rel
            return res.read().decode("utf-8")
        finally:
            conn.close()

    try:
        yield get
    finally:
        server.shutdown()
        server.server_close()


def _generated(layer: Path) -> Any:
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    return generate_viewer(str(layer), manifest)


def test_category_names_the_running_viewer_follows_an_edited_title_and_the_last_good_map(
    tmp_path: Path,
) -> None:
    page = _domain("domain.md", "# Product", "a.md")
    layer = _layer(tmp_path, [page])
    _generated(layer)
    with _serving(layer) as get:
        assert _map_names(get("overview.md")) == {"domain": "Product · 1 doc"}
        _put_page(layer, page._replace(head="# The platform"))
        assert "**The platform**" in get("_sidebar.md")
        assert _map_names(get("overview.md")) == {"domain": "The platform · 1 doc"}
        _put_page(layer, page._replace(head="# Never shown", lists=("missing.md",)))
        assert _map_names(get("overview.md")) == {"domain": "The platform · 1 doc"}, "no index now"
        _put_page(layer, page._replace(head="# Repaired"))
        assert _map_names(get("overview.md")) == {"domain": "Repaired · 1 doc"}


@pytest.mark.parametrize("handed", [True, False])
def test_category_names_the_first_map_has_the_names_handed_over_with_the_entries(
    handed: bool, tmp_path: Path
) -> None:
    layer = _layer(tmp_path, [_domain("domain.md", "# Product", "a.md")])
    result = _generated(layer)
    names = {"names": result.category_names} if handed else {}
    with _serving(layer, entries=result.index_entries, **names) as get:
        _put(layer, "leji.json", "{ not json")
        want = "Product · 1 doc" if handed else "📖 Domain · 1 doc"
        assert _map_names(get("overview.md")) == {"domain": want}


def test_category_names_an_index_page_in_the_private_folder_gives_its_file_name(
    tmp_path: Path,
) -> None:
    layer = _layer(tmp_path, [_domain("domain.md", "# Domain", "a.md")])
    index = layer / "docs" / "context" / "domain.md"
    withheld = _read(layer, "docs/context/domain.md").replace("# Domain", "# Withheld")
    _put(layer, ".leji/work/private/page.md", withheld)
    index.unlink()
    os.symlink("../../.leji/work/private/page.md", index)
    out = _exported(layer)
    assert "**domain**" in out.sidebar
    assert _map_names(out.overview) == {"domain": "domain · 1 doc"}
    assert _label_names(out.html)["domain"] == "domain"
    with _serving(layer) as get:
        assert _map_names(get("overview.md")) == {"domain": "domain · 1 doc"}
    for text in (*out, _read(layer, ".leji/viewer/index.html")):
        assert "Withheld" not in text
