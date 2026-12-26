"""`leji export` and `leji viewer build`: one operation, two permanently supported
names. What this file pins is the part of that operation the other suites cannot
see: that the pipeline carries no network dependency, that the two names really are
one code path, that no destination flag exists, that `--strict` is scoped to the lint
class, and that a failed run leaves an existing export byte-untouched.

Mirrors packages/sdk/test/export.test.ts, minus the two legs whose mechanism is
Node's alone (the subprocess spy and the route-equivalence crawl, which the
reference suite owns for all three: the ports do not re-implement the crawler, and
the byte-identical export tree carries its result transitively).
"""

from __future__ import annotations

import ast
import errno
import hashlib
import http.client
import json
import os
import re
import shutil
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from helpers.copytree import copy_tree

from leji import export_cmd, generate_viewer, load_manifest, render_overview, serve_viewer
from leji.cli import main
from leji.export_cmd import STRICT_LINT_RULES, build_viewer
from leji.schemas import load_cli_spec
from leji.viewer_cmd import build_layer_map

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = REPO_ROOT / "examples" / "monorepo"
FIXTURES = REPO_ROOT / "fixtures"
SRC = Path(__file__).resolve().parents[1] / "src" / "leji"


def _copy(src: Path, dest: Path) -> Path:
    copy_tree(src, dest)
    return dest


def _snapshot(directory: Path) -> list[tuple[str, str]]:
    """Every path under `directory` as `rel -> content digest` (directories as `rel/`
    -> ''), so a comparison covers appearance and disappearance as well as content."""
    if not directory.exists():
        return []
    acc: list[tuple[str, str]] = []
    for p in sorted(directory.rglob("*")):
        rel = str(p.relative_to(directory)).replace("\\", "/")
        if p.is_symlink():
            acc.append((rel, "non-regular"))
        elif p.is_dir():
            acc.append((rel + "/", ""))
        elif p.is_file():
            acc.append((rel, hashlib.sha256(p.read_bytes()).hexdigest()))
        else:
            acc.append((rel, "non-regular"))
    return sorted(acc)


# --- module topology ----------------------------------------------------------
# The structural prong of the no-network guarantee: the export module's transitive
# STATIC import set is CLOSED: every module it reaches outside the package is named
# below, and nothing else may appear. Stated as a denylist the proof would only be as
# complete as the list of network modules someone thought to write down (`imaplib`,
# `telnetlib`, `urllib3`, `websockets`, next year's client library, all invisible);
# stated as a subset, a new dependency of any kind reddens this test until someone
# classifies it deliberately. It catches the static introduction of a dependency and
# nothing else; dynamic side doors are covered by the offline CI leg, and the
# subprocess claim (git and nothing else) by the reference suite's spy.
#
# Every entry below has been checked: none of them opens a socket. Adding one is that
# same decision, made again.
EXPORT_IMPORTS = {
    "__future__",
    # The standard library's abstract base classes (Callable, Iterable, Iterator) for
    # annotations; the module behind the name is _collections_abc, which imports abc
    # and sys and nothing else.
    "collections.abc",
    "dataclasses",
    "datetime",
    # The standard library's numeric modules, decimal here and math below, which the
    # frontmatter reader's finite-number rule uses; neither opens a socket.
    "decimal",
    "errno",
    "functools",
    "hashlib",
    "importlib.metadata",
    "importlib.resources",
    # The standard library's in-memory streams, which decode bytes already read; the
    # module opens no socket.
    "io",
    "json",
    "math",
    "os",
    "pathlib",
    "posixpath",
    "re",
    "secrets",
    "shutil",
    "stat",
    "subprocess",
    "sys",
    "tempfile",
    "typing",
    "unicodedata",
    # URL string handling only (splitting a file:// URL, percent-decoding); the module
    # that fetches one is urllib.request, which nothing here imports.
    "urllib.parse",
    # The package's two declared dependencies: schema validation and the frontmatter
    # parser. Neither is a network client.
    "jsonschema.exceptions",
    "jsonschema.validators",
    "yaml",
}


def _imports_of(path: Path) -> list[str]:
    """Every module `path` imports statically, anywhere in the file: module level
    and inside a function alike, since a deferred import pulls a module in exactly as
    a top-level one does. A package-relative import comes back as `.<module>`."""
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    out: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                # `from .fsx import x` and `from . import fsx` alike name a sibling.
                if node.module:
                    out.append(f".{node.module}")
                else:
                    out.extend(f".{alias.name}" for alias in node.names)
            elif node.module:
                out.append(node.module)
    return out


def _module_graph(entry: str) -> tuple[set[str], set[str]]:
    """The transitive closure of `entry` over sibling modules of the `leji` package,
    as module names, plus every external module reached along the way. Third-party
    packages are recorded, never walked, exactly as the reference's graph records a
    bare specifier without walking node_modules."""
    modules: set[str] = set()
    external: set[str] = set()
    stack = [entry]
    while stack:
        name = stack.pop()
        if name in modules:
            continue
        modules.add(name)
        source = SRC / f"{name}.py"
        assert source.is_file(), f"{name} resolves to a source file"
        for spec in _imports_of(source):
            if spec.startswith("."):
                stack.append(spec[1:])
            else:
                external.add(spec)
    return modules, external


def test_module_graph_of_the_export_imports_only_classified_modules() -> None:
    modules, external = _module_graph("export_cmd")
    # The graph is real: the export pulls in the chrome generation and the rendering
    # lint, so an empty or truncated walk cannot pass this test by accident.
    assert "viewer_cmd" in modules, f"the graph reaches the generator: {sorted(modules)}"
    assert "renderlint" in modules, "the graph reaches the rendering lint"
    assert "mounts" in modules, "the graph reaches the mount status the manifest page renders"
    assert len(modules) >= 8, f"the graph is not truncated: {sorted(modules)}"
    assert "serve_cmd" not in modules, "the export never reaches the serve module"

    unclassified = sorted(external - EXPORT_IMPORTS)
    assert not unclassified, (
        f"the export module graph imports {unclassified}, which this test has not "
        "classified: check that it opens no socket, then name it in EXPORT_IMPORTS"
    )

    # Positive control: the serve module DOES import http.server, so the assertions
    # above are testing a real property rather than a walker that sees nothing.
    _, serve_external = _module_graph("serve_cmd")
    assert "http.server" in serve_external, "the serve module graph imports http.server"


# --- name equivalence ---------------------------------------------------------


def test_export_and_viewer_build_write_byte_identical_trees(tmp_path: Path, capsys) -> None:
    a = _copy(EXAMPLE, tmp_path / "a")
    b = _copy(EXAMPLE, tmp_path / "b")
    assert main(["export", "--root", str(a), "--json"]) == 0
    first = capsys.readouterr().out
    assert main(["viewer", "build", "--root", str(b), "--json"]) == 0
    second = capsys.readouterr().out
    # The same JSON document under both names, `command` included: the second name is
    # the same operation, not a second command that resembles it.
    doc = json.loads(first)
    assert doc["command"] == "export"
    assert first == second, "byte-identical under both names"
    assert doc["out"] == ".leji/dist"
    assert _snapshot(b) == _snapshot(a), "identical working trees"


# --- canonical JSON on every path ---------------------------------------------


def test_export_emits_its_canonical_document_on_every_path(tmp_path: Path, capsys) -> None:
    (tmp_path / "leji.json").write_text("{ this is not a manifest\n", encoding="utf-8")

    assert main(["export", "--root", str(tmp_path), "--json"]) == 1
    first = capsys.readouterr().out
    assert main(["viewer", "build", "--root", str(tmp_path), "--json"]) == 1
    second = capsys.readouterr().out
    # One document shape for every outcome of this command: the pre-pipeline failure is
    # NOT reported in the generic {command, ok, findings, summary} envelope.
    doc = json.loads(first)
    assert list(doc) == ["command", "ok", "out", "findings", "warning"]
    assert doc["command"] == "export"
    assert doc["ok"] is False
    assert doc["out"] == ".leji/dist"
    assert any(f["severity"] == "error" for f in doc["findings"]), (
        f"the unreadable manifest is reported: {doc['findings']}"
    )
    assert doc["warning"].startswith("This is your context layer")
    assert first == second, "byte-identical under both names"

    # A caller `--out` is reported as the caller wrote it, on the same shape.
    assert main(["export", "--root", str(tmp_path), "--out", "site", "--json"]) == 1
    assert json.loads(capsys.readouterr().out)["out"] == "site"


# --- arg rejection ------------------------------------------------------------


def test_export_takes_no_destination_flag_and_its_help_names_no_network(
    tmp_path: Path, capsys
) -> None:
    layer = _copy(EXAMPLE, tmp_path / "layer")
    for argv in (
        ["export", "--endpoint", "x"],
        ["export", "--url", "https://example.invalid"],
        ["export", "--host", "example.invalid"],
        ["export", "--token", "secret"],
        ["export", "--port", "8080"],
        ["viewer", "build", "--endpoint", "x"],
    ):
        assert main([*argv, "--root", str(layer)]) == 2, f"{' '.join(argv)} is a usage error"
        capsys.readouterr()
    # The accept side of the same guarantee, under BOTH names: the allow-list the
    # rejection above consults is exactly the globals plus --out and --strict. Read from
    # cli.json, which is what the CLI itself rejects against, so a destination flag
    # cannot reach the surface without failing here.
    spec = load_cli_spec()
    for name in ("export", "viewer build"):
        cmd = next((c for c in spec["commands"] if c["name"] == name), None)
        assert cmd is not None, f"{name} is a documented command"
        allowed = sorted(
            part.strip().split()[0]
            for option in [*spec["globalOptions"], *cmd["options"]]
            for part in option["flags"].split(",")
        )
        assert allowed == [
            "--help",
            "--json",
            "--out",
            "--root",
            "--strict",
            "--version",
            "-h",
            "-v",
        ], name
        # And the help bytes a person reads describe no network operation: this command
        # writes files from files. The whole banned class against the real bytes, not a
        # selected few of them.
        assert main(["--help", *name.split(" ")]) == 0
        help_text = capsys.readouterr().out
        # The flag surface itself is the cli.json assertion above, which holds whatever
        # the help layout does; help only has to document it.
        for option in cmd["options"]:
            assert f"   {option['flags']}" in help_text, f"{name} help documents {option['flags']}"
        assert "\nGlobal options: see leji --help.\n" in help_text, name
        for word in (
            "endpoint",
            "token",
            "upload",
            "api key",
            "s3://",
            "host",
            "url",
            "server",
            "network",
            "browser",
            "publish",
            "remote",
        ):
            assert word not in help_text.lower(), f'the {name} help text carries no "{word}"'


# --- strict scope and the byte-untouched target --------------------------------


def test_strict_is_scoped_to_the_lint_class_and_leaves_the_target_untouched(
    tmp_path: Path, capsys
) -> None:
    # A layer that reports a finding without failing generation: a viewer.homepage that
    # resolves to nothing is a warning, exported anyway.
    directory = _copy(FIXTURES / "valid-unified-leji-fresh", tmp_path / "layer")
    manifest_path = directory / "leji.json"
    declared = json.loads(manifest_path.read_text(encoding="utf-8"))
    declared["viewer"] = {"homepage": "no-such-page.md"}
    manifest_path.write_text(json.dumps(declared, indent=2) + "\n", encoding="utf-8")

    assert main(["export", "--root", str(directory), "--json"]) == 0
    plain = capsys.readouterr().out
    plain_doc = json.loads(plain)
    assert plain_doc["ok"] is True
    assert any(f["rule"] == "viewer-path-missing" for f in plain_doc["findings"]), (
        f"the layer reports a finding: {plain_doc['findings']}"
    )

    # `--strict` is scoped to the lint class, not to any finding: an ordinary viewer
    # warning stays a warning, and the export is still written.
    assert main(["export", "--root", str(directory), "--strict", "--json"]) == 0, (
        "an ordinary warning is not promoted by --strict"
    )
    assert capsys.readouterr().out == plain, "the same findings, and still written"
    # The class the gate does promote is the rendering lint's, so those findings
    # fail a strict run. What that promotion DOES is pinned behaviorally by the
    # test below; this only names the class the gate is scoped to.
    assert "render-unsupported" in STRICT_LINT_RULES, "the lint class is what --strict promotes"

    dist_dir = directory / ".leji" / "dist"
    before = _snapshot(dist_dir)
    assert before, "an export exists to be protected"

    # An error finding fails the run through the same pre-clean gate: overview.md,
    # seeded by the runs above, redirected into a private role. Generation reaches it
    # after the chrome is written, so this run proves both halves of the pipeline
    # promise at once: the internal chrome IS regenerated, the target is not touched.
    (directory / ".leji" / "mounts").mkdir(parents=True, exist_ok=True)
    (directory / ".leji" / "mounts" / "stolen.md").write_text("private\n", encoding="utf-8")
    overview = directory / "docs" / "overview.md"
    assert overview.exists(), "the seeded overview page is there to redirect"
    overview.unlink()
    overview.symlink_to(directory / ".leji" / "mounts" / "stolen.md")
    viewer_dir = directory / ".leji" / "viewer"
    shutil.rmtree(viewer_dir)

    assert main(["export", "--root", str(directory), "--json"]) == 1, (
        "an error finding fails the run"
    )
    failed_doc = json.loads(capsys.readouterr().out)
    assert failed_doc["ok"] is False
    assert any(f["severity"] == "error" for f in failed_doc["findings"]), (
        f"the run reports an error finding: {failed_doc['findings']}"
    )
    assert _snapshot(dist_dir) == before, "the existing export is byte-untouched"
    assert (viewer_dir / "index.html").exists(), "the internal chrome was regenerated regardless"
    assert (viewer_dir / "assets").exists(), "the internal chrome carries its assets"

    # The same holds under the other name, and for a target that does not exist yet.
    shutil.rmtree(dist_dir)
    assert main(["viewer", "build", "--root", str(directory), "--strict"]) == 1
    capsys.readouterr()
    assert not dist_dir.exists(), "nothing was written at all"


# --- the strict gate, driven by a real lint finding ----------------------------


def test_strict_gate_is_driven_by_a_real_lint_finding(tmp_path: Path, capsys) -> None:
    directory = _copy(FIXTURES / "valid-unified-leji-fresh", tmp_path / "layer")
    # A real unsupported construct in one of the layer's own documents: the rendering
    # lint reads the source the export carries, so the exit codes below are the gate's
    # answer to a finding the shipped pipeline produced and not to a planted one.
    doc_path = directory / "docs" / "domain" / "overview.md"
    with doc_path.open("a", encoding="utf-8") as fh:
        fh.write("\nA raw <span>element</span> in the prose.\n")

    # Default run: the lint finding is reported and the export is written anyway: the
    # layer's build never breaks on prose.
    assert main(["export", "--root", str(directory), "--json"]) == 0, (
        "an ordinary run exports despite the lint finding"
    )
    plain_doc = json.loads(capsys.readouterr().out)
    assert plain_doc["ok"] is True
    assert any(
        f["rule"] == "render-unsupported"
        and f["severity"] == "warning"
        and f["path"] == "docs/domain/overview.md"
        and f["line"] == 5
        and f["construct"] == "raw-html"
        for f in plain_doc["findings"]
    ), f"the lint finding reached the pipeline: {plain_doc['findings']}"
    dist_dir = directory / ".leji" / "dist"
    before = _snapshot(dist_dir)
    assert before, "an export exists to be protected"

    # Same layer, same finding, `--strict`: the run fails and the export it would have
    # replaced is left exactly as it was. The chrome is removed first, so the assertion
    # that it was regenerated can actually fail: after the default run above it exists
    # already, and a strict gate moved ahead of regeneration would pass unnoticed.
    viewer_dir = directory / ".leji" / "viewer"
    shutil.rmtree(viewer_dir)
    assert main(["export", "--root", str(directory), "--strict", "--json"]) == 1, (
        "the lint class fails a strict run"
    )
    strict_doc = json.loads(capsys.readouterr().out)
    assert strict_doc["ok"] is False
    assert any(f["rule"] == "render-unsupported" for f in strict_doc["findings"])
    assert _snapshot(dist_dir) == before, "the existing export is byte-untouched"
    # The internal chrome is regenerated regardless: the no-write promise is the
    # target's, per the pipeline order.
    assert (viewer_dir / "index.html").exists(), "the chrome was regenerated"
    assert (viewer_dir / "assets").exists(), "the internal chrome carries its assets"

    # One operation, two names: the gate answers the same under `viewer build`.
    assert main(["viewer", "build", "--root", str(directory), "--strict", "--json"]) == 1, (
        "the gate holds under the other name"
    )
    capsys.readouterr()
    assert _snapshot(dist_dir) == before, "and still byte-untouched"


# --- the line that closes a refused export ------------------------------------


def test_strict_refusal_says_the_export_is_not_written_under_both_names(
    tmp_path: Path, capsys
) -> None:
    # The fixture's documents carry lint findings, so `--strict` refuses. By then the run
    # has regenerated the chrome and seeded the overview page, so the line names what it
    # did not write: the export.
    directory = _copy(FIXTURES / "valid-render-lint-strict", tmp_path / "layer")
    assert main(["export", "--root", str(directory), "--strict"]) == 1
    refused = capsys.readouterr().out
    assert refused.endswith(
        "\nfailed (0 errors, 20 warnings; strict, the export is not written)\n"
    ), f"the closing line: {refused}"
    assert (directory / ".leji" / "viewer" / "index.html").exists(), "the chrome was regenerated"
    assert (directory / "docs" / "overview.md").exists(), "the overview page was seeded"
    assert not (directory / ".leji" / "dist").exists(), "the export is not written"

    # One operation, two names: the same bytes under `viewer build`.
    twin = _copy(FIXTURES / "valid-render-lint-strict", tmp_path / "twin")
    assert main(["viewer", "build", "--root", str(twin), "--strict"]) == 1
    other = capsys.readouterr().out
    assert other == refused, "byte-identical under both names"

    # The note is `--strict`'s: without the flag a refused export closes on the counts.
    broken = tmp_path / "broken"
    broken.mkdir()
    (broken / "leji.json").write_text("{ this is not a manifest\n", encoding="utf-8")
    assert main(["export", "--root", str(broken)]) == 1
    plain = capsys.readouterr().out
    assert plain.endswith("\nfailed (1 error, 0 warnings)\n"), f"no note: {plain}"
    assert main(["export", "--root", str(broken), "--strict"]) == 1
    strict = capsys.readouterr().out
    assert strict.endswith("\nfailed (1 error, 0 warnings; strict, the export is not written)\n"), (
        f"the closing line: {strict}"
    )


# --- the export flavor's subpath proxy gate ------------------------------------


def test_export_flavor_carries_no_root_absolute_url(tmp_path: Path, capsys) -> None:
    directory = _copy(EXAMPLE, tmp_path / "layer")
    assert main(["export", "--root", str(directory), "--json"]) == 0
    capsys.readouterr()
    served = (directory / ".leji" / "viewer" / "index.html").read_text(encoding="utf-8")
    exported = (directory / ".leji" / "dist" / "index.html").read_text(encoding="utf-8")
    # One code path, two flavors: the servable area holds the app-root base, the export
    # holds the relative one. index.html is the only file that differs.
    assert '"basePath":"/content/"' in served
    assert 'href="/assets/leji-logo.svg"' in served
    assert '"basePath":"content/"' in exported
    assert '"basePath":"/content/"' not in exported
    # The machine-checkable proxy gate for subpath hosting: nothing in the exported
    # shell (attributes or config) addresses the server root.
    body = exported.split("-->", 1)[1]
    assert re.findall(r'(?:href|src)="/[^"]*"', body) == []
    assert re.findall(r'\\"/(?:content|assets)/[^\\"]*\\"', body) == []
    # The servable area never holds export-flavored bytes, and the two trees agree on
    # everything else the chrome ships.
    for rel in ("assets/viewer-boot.js", "assets/docsify.min.js"):
        exported_asset = (directory / ".leji" / "dist").joinpath(*rel.split("/")).read_bytes()
        served_asset = (directory / ".leji" / "viewer").joinpath(*rel.split("/")).read_bytes()
        assert exported_asset == served_asset, f"{rel} must be flavor-neutral"


# --- the exported overview carries the map; the lint reads the source ----------


def test_exported_overview_carries_the_rendered_map_and_the_lint_judges_the_source(
    tmp_path: Path, capsys
) -> None:
    directory = _copy(FIXTURES / "valid-unified-leji-fresh", tmp_path / "layer")
    # An author's page: prose around the markers, and inside them a stale hand-edit
    # carrying an out-of-subset construct. The construct's line number is what proves
    # which bytes the lint read, since the substitution below changes every line after
    # the markers.
    overview = directory / "docs" / "overview.md"
    source = (
        "# The layer\n\nIntro prose.\n\n<!-- leji:generated-map:start -->\n"
        "A raw <span>element</span> left inside the markers.\n"
        "<!-- leji:generated-map:end -->\n\nClosing prose.\n"
    )
    overview.write_text(source, encoding="utf-8")

    assert main(["export", "--root", str(directory), "--json"]) == 0
    doc = json.loads(capsys.readouterr().out)
    assert any(
        f["rule"] == "render-unsupported" and f["path"] == "docs/overview.md" and f["line"] == 6
        for f in doc["findings"]
    ), f"the lint reported the construct at its line in the SOURCE: {doc['findings']}"

    # The source is the author's file: untouched by an export that renders from it.
    assert overview.read_text(encoding="utf-8") == source
    exported = (directory / ".leji" / "dist" / "content" / "overview.md").read_text(
        encoding="utf-8"
    )
    manifest = load_manifest(str(directory)).manifest
    generated = generate_viewer(str(directory), manifest)
    entries, names = generated.index_entries, generated.category_names
    assert exported == render_overview(source, manifest, entries, names).text, (
        "the exported copy is the source with the marked span substituted"
    )
    assert ("```mermaid\n" + build_layer_map(manifest, entries, names) + "\n```") in exported
    assert "# The layer" in exported, "the prose around the markers rides along"
    assert "Closing prose." in exported, "including what follows them"
    assert "<span>" not in exported, "and the stale hand-edit between them is gone"


def test_exported_overview_without_markers_is_the_source_byte_for_byte(
    tmp_path: Path, capsys
) -> None:
    directory = _copy(FIXTURES / "valid-unified-leji-fresh", tmp_path / "layer")
    overview = directory / "docs" / "overview.md"
    source = "# Fully custom\n\nNo markers here at all.\n"
    overview.write_text(source, encoding="utf-8")
    assert main(["export", "--root", str(directory), "--json"]) == 0
    capsys.readouterr()
    assert overview.read_text(encoding="utf-8") == source, "the source is untouched"
    assert (directory / ".leji" / "dist" / "content" / "overview.md").read_text(
        encoding="utf-8"
    ) == source, "with nowhere to render the map, the exported copy is the source"


def test_exported_overview_decodes_invalid_utf8_like_the_reference(tmp_path: Path, capsys) -> None:
    # An authored page carrying invalid UTF-8 OUTSIDE the marker span. The exported copy
    # is rendered, so it is decoded first, and it must be decoded the way Node decodes.
    directory = _copy(FIXTURES / "valid-unified-leji-fresh", tmp_path / "layer")
    overview = directory / "docs" / "overview.md"
    source = (
        b"# T\xfftle\n\nIntro.\n\n<!-- leji:generated-map:start -->\nstale\n"
        b"<!-- leji:generated-map:end -->\n\nTa\xc0\x80il\n"
    )
    overview.write_bytes(source)
    assert main(["export", "--root", str(directory), "--json"]) == 0
    capsys.readouterr()
    assert overview.read_bytes() == source, "the source is untouched, invalid bytes included"
    exported = (directory / ".leji" / "dist" / "content" / "overview.md").read_bytes()
    manifest = load_manifest(str(directory)).manifest
    generated = generate_viewer(str(directory), manifest)
    want = render_overview(
        source.decode("utf-8", errors="replace"),
        manifest,
        generated.index_entries,
        generated.category_names,
    )
    assert want.markers_found
    assert exported == want.text.encode("utf-8"), "the exported copy is the reference rendering"
    text = exported.decode("utf-8")
    assert "# T�tle" in text and "Ta��il" in text
    assert b"\xff" not in exported, "no raw invalid byte reaches the export of a rendered page"


def test_exported_markerless_overview_keeps_its_raw_bytes(tmp_path: Path, capsys) -> None:
    # The other half of the same rule: with no markers there is nothing to render, so the
    # export copies the snapshot it linted, invalid byte and all.
    directory = _copy(FIXTURES / "valid-unified-leji-fresh", tmp_path / "layer")
    overview = directory / "docs" / "overview.md"
    source = b"# Fully custom\n\nNo markers, and a raw \xff byte.\n"
    overview.write_bytes(source)
    assert main(["export", "--root", str(directory), "--json"]) == 0
    capsys.readouterr()
    assert (directory / ".leji" / "dist" / "content" / "overview.md").read_bytes() == source, (
        "a markerless page exports as its raw bytes"
    )


def test_export_carries_no_decisions_page_without_the_category(tmp_path: Path) -> None:
    """A layer with no decisions category generates no decisions page, so the
    export's copy is conditional on the same predicate. An unconditional copy would
    refuse the missing chrome file and fail the whole build. Mirrors the Node test."""
    from leji.export_cmd import build_viewer

    layer = _copy(EXAMPLE, tmp_path / "layer")
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    del manifest["categories"]["decisions"]
    result = build_viewer(str(layer), manifest)
    assert result.wrote
    assert not (layer / ".leji" / "viewer" / "_decisions.md").exists()
    assert not (layer / result.out / "content" / "_decisions.md").exists()


def test_route_list_and_not_found_page_read_identically_served_and_exported(
    tmp_path: Path,
) -> None:
    """The two generated files route-equivalence covers in the reference suite, read
    from the local server and from the export: the crawl of every other route stays
    with the reference, whose result the byte-identical tree carries."""
    import http.client
    import threading

    from leji import serve_viewer
    from leji.export_cmd import build_viewer

    layer = _copy(EXAMPLE, tmp_path / "layer")
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    result = build_viewer(str(layer), manifest)
    assert result.wrote
    server = serve_viewer(str(layer), 0, manifest["rootPath"])
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        for rel in ("_routes.json", "_404.md"):
            conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1])
            try:
                conn.request("GET", f"/content/{rel}")
                resp = conn.getresponse()
                served = resp.read()
            finally:
                conn.close()
            assert resp.status == 200, rel
            assert served == (layer / result.out / "content" / rel).read_bytes(), rel
    finally:
        server.shutdown()


# --- a carried file of a profile that inherits is exported as the server answers it --

WINDOWS = os.name == "nt"

#: The marker a resolved profile page keeps where its base's body begins.
INHERITED = "<!-- inherited from: core -->"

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


def _profile_text(profile_id: str) -> str:
    """The reviewer profile under another id."""
    return REVIEWER.replace("id: reviewer\n", f"id: {profile_id}\n")


def _write_under(layer: Path, rel: str, text: str) -> None:
    target = layer.joinpath(*rel.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(text.encode("utf-8"))


def _link(layer: Path, rel: str, target: str) -> None:
    """Plant a symlink at ``rel`` under ``layer`` whose target is ``target``, a relative
    path written with ``/``, or an absolute one."""
    at = layer.joinpath(*rel.split("/"))
    at.parent.mkdir(parents=True, exist_ok=True)
    os.symlink(target if os.path.isabs(target) else os.path.join(*target.split("/")), at)


def _bind_agent(layer: Path, name: str, rel: str) -> None:
    data = json.loads((layer / "leji.json").read_text(encoding="utf-8"))
    data["agents"] = {**(data.get("agents") or {}), name: rel}
    (layer / "leji.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def _example(tmp_path: Path, name: str) -> Path:
    """A copy of the example layer at its real path (on macOS the temp dir is a symlink,
    which the export resolves)."""
    return _copy(EXAMPLE, Path(os.path.realpath(tmp_path)) / name)


#: Each opening of a profile's frontmatter, by the id of the file that carries it.
OPENINGS: list[tuple[str, Callable[[str], str]]] = [
    ("o1", lambda text: text),
    ("o2", lambda text: text.replace("\n", "\r\n")),
    ("o3", lambda text: text.replace("\n", "\r")),
    ("o4", lambda text: "﻿" + text),
    ("o5", lambda text: " " + text),
    ("o6", lambda text: "\n" + text),
    ("o7", lambda text: "-" + text),
]


def _profile_layer(tmp_path: Path, name: str) -> Path:
    """The profile layer: the example layer with inheriting profiles reached under every
    spelling the export carries or leaves out. Bound profiles inside and outside the
    content root and under names that are not markdown; links to them by file, by
    directory, in a chain, through an ancestor and from a directory's ``index.html``;
    files a binding or a link under the profiles directory reaches that the profile scan
    does not read; a profile whose fence ends in a lone CR; the openings of a frontmatter
    block under a name that is not markdown; a file that is not markdown and opens a
    block that declares nothing, executable where the platform has the bits; and links
    that leave the content root, enter a private role, leave the repository or dangle."""
    layer = _example(tmp_path, name)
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
        ("docs/library/plain.txt", _profile_text("plain")),
        ("docs/library/inward.md", _profile_text("inward")),
        ("docs/notes/run.txt", "---\nkind: note\n---\nbody\n"),
    ]
    files.extend((f"docs/agents/{oid}.txt", opened(_profile_text(oid))) for oid, opened in OPENINGS)
    for rel, text in files:
        _write_under(layer, rel, text)
    (layer / "docs" / "notes" / "run.txt").chmod(0o755)
    for agent, rel in [
        ("reviewer", "docs/roles/reviewer.md"),
        ("outer", "shared/outer.md"),
        ("far", "docs/roles/far.md"),
        ("lib", "docs/agents/lib.md"),
        ("notes", "docs/roles/notes.txt"),
        ("farx", "docs/roles/far.txt"),
        ("outmd", "docs/roles/OUT.MD"),
        ("plain", "docs/roles/plain.md"),
        ("inward", "shared/inward.md"),
    ]:
        _bind_agent(layer, agent, rel)
    for rel, target in [
        ("docs/roles/reviewer.md", "../library/reviewer.md"),
        ("docs/roles/far.md", "../../shared/far.md"),
        ("docs/roles/far.txt", "../../shared/farx.md"),
        ("docs/roles/OUT.MD", "../../shared/outmd.md"),
        ("docs/roles/plain.md", "../library/plain.txt"),
        ("shared/inward.md", "../docs/library/inward.md"),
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
        ("docs/page.md/index.html", "../agents/thought-partner.md"),
    ]:
        _link(layer, rel, target)
    away = layer.parent / f"{name}-away"
    away.mkdir()
    (away / "away.md").write_bytes(_profile_text("away").encode("utf-8"))
    _link(layer, "docs/away.md", str(away / "away.md"))
    return layer


Get = Callable[[str], tuple[int, bytes]]


@contextmanager
def _exported_and_served(layer: Path, capsys) -> Iterator[tuple[Path, Get]]:
    """Export ``layer`` with the command, then hand back the exported content directory
    and a GET of the same layer's local server."""
    assert main(["export", "--root", str(layer), "--json"]) == 0
    capsys.readouterr()
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    server = serve_viewer(str(layer), 0, manifest["rootPath"])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]

    def get(rel: str) -> tuple[int, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", port)
        try:
            conn.request("GET", f"/content/{rel}")
            resp = conn.getresponse()
            return resp.status, resp.read()
        finally:
            conn.close()

    try:
        yield layer / ".leji" / "dist" / "content", get
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def _exported_problem(
    layer: Path, out_content: Path, get: Get, rel: str, expected: str, same_as: str | None
) -> str | None:
    """Why the exported ``rel`` is not what ``expected`` and the server's answer say, with
    ``same_as`` another exported path whose bytes it must equal; None when it is.
    ``expected`` is a profile's page (``page``), the findings page for a file the profile
    scan did not reach, naming its repository path (``unreached``), a profile's findings
    page (``unresolved``), the source file's bytes (``file``), or the server's answer
    alone (``served``); ``absent``: the export carries nothing at the path."""
    at = out_content.joinpath(*rel.split("/"))
    if expected == "absent":
        return None if not os.path.lexists(at) else "is exported"
    if not at.exists():
        return "is not exported"
    data = at.read_bytes()
    text = data.decode("utf-8", errors="replace")
    status, served = get(rel)
    if status != 200:
        return f"the server answers {status}"
    if data != served:
        return "is not the server's answer"
    if same_as is not None and data != out_content.joinpath(*same_as.split("/")).read_bytes():
        return f"is not the exported {same_as}"
    repo_rel = f"docs/{rel}"
    if expected == "page":
        if INHERITED not in text:
            return f"does not hold {INHERITED}"
        return "opens with ---" if text.startswith("---") else None
    if expected == "unreached":
        for words in ("unresolved profile", "the profile scan did not reach this file", repo_rel):
            if words not in text:
                return f"does not hold {words}"
        if text.startswith("---"):
            return "opens with ---"
        return "is the file" if data == layer.joinpath(*repo_rel.split("/")).read_bytes() else None
    if expected == "unresolved":
        if "unresolved profile" not in text:
            return "does not hold unresolved profile"
        return "opens with ---" if text.startswith("---") else None
    if expected == "file":
        return (
            None if data == layer.joinpath(*repo_rel.split("/")).read_bytes() else "is not the file"
        )
    return None


#: Every path the profile layer's export is pinned at, under ``content/``: what the
#: exported bytes are, and another exported path they equal.
EXPORTED_ROWS: list[tuple[list[str], str, str | None]] = [
    (["library/reviewer.md"], "page", "roles/reviewer.md"),
    (["library/stray.md"], "unreached", None),
    (["drafts/draft.md"], "unreached", None),
    (["extra/deep.md"], "unreached", None),
    (["agents/thought-partner.md"], "page", None),
    (["roles/reviewer.md"], "page", None),
    (["agents/broken.md"], "unresolved", None),
    (["agents/core.md"], "file", None),
    (["domain/glossary.md"], "file", None),
    (["notes/loose.md"], "file", None),
    (["roles/notes.txt"], "page", None),
    (["roles/far.md", "roles/far.txt", "roles/OUT.MD"], "page", None),
    (["agents/cr.md"], "served", None),
    (["library/plain.txt"], "page", "roles/plain.md"),
    (["library/inward.md"], "page", None),
    (["notes/run.txt"], "file", None),
    (
        [
            "partner.md",
            "team",
            "agents/alias.md",
            "hop.md",
            "chain.md",
            "P.MD",
            "lost.md",
            "base.md",
            "outer.md",
            "private.md",
            "gone.md",
            "away.md",
            "notes.txt",
            "domain/loop",
            "agents/lib.md",
            "stray.md",
            "agents/ext.md",
            "agents/more",
            "notes-alias.md",
            "cr.md",
            "page.md/index.html",
        ],
        "absent",
        None,
    ),
]

#: The openings of a frontmatter block under a name that is not markdown.
OPENING_ROWS: list[tuple[list[str], str, str | None]] = [
    (["agents/o1.txt", "agents/o2.txt"], "unreached", None),
    (["agents/o3.txt"], "served", None),
    (["agents/o4.txt", "agents/o5.txt", "agents/o6.txt", "agents/o7.txt"], "file", None),
]


def _exported_problems(
    layer: Path, rows: list[tuple[list[str], str, str | None]], capsys
) -> list[str]:
    """The problems of every path of ``rows`` in the export of ``layer``."""
    problems: list[str] = []
    with _exported_and_served(layer, capsys) as (out_content, get):
        for rels, expected, same_as in rows:
            for rel in rels:
                problem = _exported_problem(layer, out_content, get, rel, expected, same_as)
                if problem is not None:
                    problems.append(f"{rel}: {problem}")
    return problems


def test_an_export_writes_every_carried_file_as_the_local_server_answers_it(
    tmp_path: Path, capsys
) -> None:
    layer = _profile_layer(tmp_path, "profiles")
    assert _exported_problems(layer, EXPORTED_ROWS, capsys) == []


def test_a_file_under_a_name_that_is_not_markdown_is_judged_by_its_bytes(
    tmp_path: Path, capsys
) -> None:
    layer = _profile_layer(tmp_path, "openings")
    assert _exported_problems(layer, OPENING_ROWS, capsys) == []
    if not WINDOWS:
        exported = layer / ".leji" / "dist" / "content" / "notes" / "run.txt"
        assert exported.stat().st_mode & 0o777 == 0o755, "the executable bits are kept"


def _bound_behind_a_link(layer: Path) -> None:
    _write_under(layer, "docs/overview.md", _profile_text("home"))
    _bind_agent(layer, "home", "docs/roles/home.md")
    _link(layer, "docs/roles/home.md", "../overview.md")


def _bound_through_an_unread_link(layer: Path) -> None:
    _write_under(layer, "docs/overview.md", _profile_text("home"))
    _bind_agent(layer, "home", "docs/agents/home.md")
    _link(layer, "docs/agents/home.md", "../overview.md")


def _bound_at_its_own_path(layer: Path) -> None:
    _write_under(layer, "docs/overview.md", _profile_text("home"))
    _bind_agent(layer, "home", "docs/overview.md")


def _no_profile(layer: Path) -> None:
    _write_under(
        layer,
        "docs/overview.md",
        "---\ninherits: core\n---\n# Home\n\n"
        "<!-- leji:generated-map:start -->\n<!-- leji:generated-map:end -->\n",
    )


#: Each start page: how ``docs/overview.md`` is planted on a copy of the example layer,
#: and what its export must be. ``map``: it opens with ``---`` and carries the rendered
#: map between its markers.
START_PAGES: list[tuple[str, Callable[[Path], None], str, str | None]] = [
    ("the file behind a bound link", _bound_behind_a_link, "page", "roles/home.md"),
    (
        "a file a bound link the profile scan does not read names",
        _bound_through_an_unread_link,
        "unreached",
        None,
    ),
    ("a bound profile at its own path", _bound_at_its_own_path, "page", None),
    ("a page that declares inherits and is no profile", _no_profile, "map", None),
]


def test_a_start_page_that_inherits_is_written_as_the_page_the_local_server_answers(
    tmp_path: Path, capsys
) -> None:
    problems: list[str] = []
    for index, (name, plant, expected, same_as) in enumerate(START_PAGES):
        layer = _example(tmp_path, f"start-{index}")
        (layer / "docs" / "overview.md").unlink()
        plant(layer)
        with _exported_and_served(layer, capsys) as (out_content, get):
            if expected != "map":
                problem = _exported_problem(
                    layer, out_content, get, "overview.md", expected, same_as
                )
                if problem is not None:
                    problems.append(f"{name}: {problem}")
                continue
            exported = (out_content / "overview.md").read_bytes()
            status, served = get("overview.md")
            if status != 200 or exported != served:
                problems.append(f"{name}: not the server's answer")
            manifest = load_manifest(str(layer)).manifest
            entries = generate_viewer(str(layer), manifest).index_entries
            block = "```mermaid\n" + build_layer_map(manifest, entries) + "\n```"
            text = exported.decode("utf-8")
            if not text.startswith("---\ninherits: core\n---\n"):
                problems.append(f"{name}: does not open with its block")
            markers = f"<!-- leji:generated-map:start -->\n{block}\n<!-- leji:generated-map:end -->"
            if markers not in text:
                problems.append(f"{name}: does not carry the map between its markers")
    assert problems == []


def test_an_export_that_writes_a_findings_page_reports_nothing_more(tmp_path: Path, capsys) -> None:
    layer = _profile_layer(tmp_path, "quiet")
    assert main(["export", "--root", str(layer), "--json"]) == 0
    out = capsys.readouterr().out
    doc = json.loads(out)
    assert doc["ok"] is True
    for words in ("unresolved profile", "the profile scan did not reach this file"):
        assert words not in out, f"the output holds {words}"
        assert words not in json.dumps(doc["findings"]), f"the findings hold {words}"
    exported = (layer / ".leji" / "dist" / "content" / "_routes.json").read_bytes()
    assert exported == (layer / ".leji" / "viewer" / "_routes.json").read_bytes()
    routes = json.loads(exported)["routes"]
    for rel in ("library/reviewer.md", "library/stray.md"):
        assert rel in routes, f"{rel} is listed"


#: A frontmatter block that declares no ``inherits``, read without error, for which the
#: TypeScript reader reports a YAML warning: an unknown tag, read as text.
WARNED = "---\ntitle: !custom Tagged\n---\nbody\n"

#: What an export of each warning layer writes to standard error.
LAYER_STDERR = {"plain": "", "scanned": ""}


def _warned_layer(tmp_path: Path, name: str, scanned: bool) -> Path:
    """The example layer plus a markdown file and a file that is not markdown, each
    opening with the block that draws a warning; with ``scanned``, also a profile whose
    block draws the same warning and a profile behind a bound link, so the file behind
    the link is judged with the profile set read."""
    layer = _example(tmp_path, name)
    _write_under(layer, "docs/notes/warn.md", WARNED)
    _write_under(layer, "docs/notes/warn.txt", WARNED)
    (layer / "docs" / "notes" / "warn.txt").chmod(0o600)
    if scanned:
        _write_under(
            layer,
            "docs/agents/noisy.md",
            _profile_text("noisy").replace("inherits: core\n", "title: !custom Tagged\n"),
        )
        _write_under(layer, "docs/library/reviewer.md", REVIEWER)
        _bind_agent(layer, "reviewer", "docs/roles/reviewer.md")
        _link(layer, "docs/roles/reviewer.md", "../library/reviewer.md")
    return layer


def test_an_export_prints_nothing_more_for_a_file_whose_frontmatter_draws_a_warning(
    tmp_path: Path, capsys
) -> None:
    plain = _warned_layer(tmp_path, "warned", False)
    assert main(["export", "--root", str(plain), "--json"]) == 0
    assert capsys.readouterr().err == LAYER_STDERR["plain"], "the standard error is the same"
    content = plain / ".leji" / "dist" / "content" / "notes"
    for name in ("warn.md", "warn.txt"):
        assert (content / name).read_bytes() == WARNED.encode("utf-8"), f"{name} is the file"
    if not WINDOWS:
        assert (content / "warn.txt").stat().st_mode & 0o777 == 0o600, "with its mode"

    scanned = _warned_layer(tmp_path, "warned-scan", True)
    assert main(["export", "--root", str(scanned), "--json"]) == 0
    assert capsys.readouterr().err == LAYER_STDERR["scanned"], "the standard error is the same"
    exported = scanned / ".leji" / "dist" / "content"
    page = (exported / "library" / "reviewer.md").read_bytes()
    assert INHERITED.encode("utf-8") in page, "the file behind the bound link is a page"
    assert page == (exported / "roles" / "reviewer.md").read_bytes(), "and its member's page"


# --- the output path and the context root -------------------------------------------------
#
# The export clears its output folder, so the folder may never be the context root, hold it,
# or stand inside it. The two are compared as spelled and as entries, for `--out` and for
# the default, before anything is generated and again directly before the clear.

_OUT_RULE = (
    "must be a path inside the repository, and must not be the repository root, the context "
    "root, inside the context root, or a directory containing the context root"
)
_NO_OTHER_OUT = (
    f'refusing to build the viewer into ".leji/dist": it {_OUT_RULE}; remove the symlink'
)
_DEFAULT_REFUSAL = f"{_NO_OTHER_OUT} or pass --out"
_UNRESOLVED = "the output path cannot be resolved (permission or I/O error)"
_NOT_CLEARABLE = "the target exists and is neither empty nor a previous viewer export"

#: What an export writes first into its index.html, so a folder carrying it is a previous
#: export the next one may clear.
_PREVIOUS_EXPORT = "<!--\n  Leji viewer (leji viewer build).\n"


def _out_refusal(out: str) -> str:
    return f'refusing to build the viewer into "{out}": --out {_OUT_RULE}'


def _small_layer(directory: Path, root_path: str, exported: tuple[str, ...] = ()) -> Path:
    """A layer whose context root is ``root_path``, with one page, and a previous export's
    index.html in each of ``exported``."""
    directory.mkdir()
    directory = Path(os.path.realpath(directory))
    under = "" if root_path == "." else f"{root_path}/"
    manifest = {
        "leji": "1.0",
        "name": "demo",
        "rootPath": root_path if root_path == "." else f"{root_path}/",
        "bootProfilePath": f"{under}boot-profile.md",
        "categories": {"domain": {"indexes": [f"{under}map.md"]}},
        "owners": {"primary": {"name": "Team"}},
    }
    files = {
        f"{under}boot-profile.md": "# Boot\n",
        f"{under}map.md": f"# Map\n\n```leji-index\n- path: {under}boot-profile.md\n```\n",
        "leji.json": json.dumps(manifest),
        **{f"{folder}/index.html": _PREVIOUS_EXPORT for folder in exported},
    }
    for rel, body in files.items():
        (directory / rel).parent.mkdir(parents=True, exist_ok=True)
        (directory / rel).write_text(body, encoding="utf-8")
    return directory


def _link_default(layer: Path, target: str) -> None:
    """The default output of ``layer`` as a link to ``target``, named from the root."""
    at = layer / ".leji" / "dist"
    if at.is_symlink():
        at.unlink()
    at.parent.mkdir(exist_ok=True)
    os.symlink(os.path.join("..", target), at, target_is_directory=True)


def _exported(layer: Path, out: str | None = None) -> str:
    """The export's refusal, or the output it wrote, once its page is found there. A run
    that neither refuses nor says it wrote fails the test."""
    manifest = load_manifest(str(layer)).manifest
    assert manifest is not None
    try:
        result = build_viewer(str(layer), manifest, out)
    except RuntimeError as e:
        return str(e)
    assert result.wrote is True, f"the export says it wrote: {result.findings}"
    page = layer / result.out / "content" / "boot-profile.md"
    assert page.read_text(encoding="utf-8") == "# Boot\n", "the exported page"
    index = (layer / result.out / "index.html").read_text(encoding="utf-8")
    assert index.startswith(_PREVIOUS_EXPORT) and index != _PREVIOUS_EXPORT
    return f"wrote {result.out}"


def _refused_untouched(layer: Path, out: str | None, message: str, what: str) -> None:
    before = _snapshot(layer)
    assert _exported(layer, out) == message, what
    assert _snapshot(layer) == before, f"{what}: nothing is written or cleared"


def test_output_a_spelling_the_disk_takes_for_the_context_root_is_refused(tmp_path: Path) -> None:
    composed, decomposed = "d\u00f3cs", "do\u0301cs"
    plain = _small_layer(tmp_path / "plain", "docs", ("docs",))
    _refused_untouched(plain, "docs", _out_refusal("docs"), "the plain spelling")
    probe = _small_layer(tmp_path / "probe", composed, (composed,))
    one_form = (probe / decomposed).exists()
    one_fold = (plain / "doc\u017f").exists()
    if one_fold:
        _refused_untouched(plain, "doc\u017f", _out_refusal("doc\u017f"), "another letter case")
    if one_form:
        refusal = _out_refusal(decomposed)
        _refused_untouched(probe, decomposed, refusal, "another Unicode form of the root")
        above = _small_layer(tmp_path / "above", f"{composed}/in", (composed,))
        _refused_untouched(above, decomposed, refusal, "the folder above")
        below = _small_layer(tmp_path / "below", composed, (f"{composed}/site",))
        inside = f"{decomposed}/site"
        _refused_untouched(below, inside, _out_refusal(inside), "a folder inside")
    if not one_fold and not one_form:
        pytest.skip("this disk takes no two of these spellings for one entry")


def test_output_the_entries_decide_above_and_below(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    layers = iter(range(100))

    def layer() -> Path:
        return _small_layer(tmp_path / f"l{next(layers)}", "docs/in", ("site/a",))

    def judged(
        at: Path, out: str | None, same: list[str], numbers: tuple[tuple[int, int], ...] = ()
    ) -> str:
        """The refusal or the output, with ``same`` one entry, or numbered as given, and
        every other path one of its own."""
        given = dict(zip((str(at / rel) for rel in same), numbers or ((1, 7),) * 2, strict=True))
        others = iter(range(100, 10_000))

        def entry(path: str) -> SimpleNamespace:
            dev, ino = given.get(path) or (1, next(others))
            return SimpleNamespace(st_dev=dev, st_ino=ino)

        with monkeypatch.context() as planted:
            planted.setattr(export_cmd, "_entry_at", entry)
            return _exported(at, out)

    wrote = f"wrote {os.path.join('site', 'a')}"
    refusal = _out_refusal("site/a")
    assert judged(layer(), "site/a", ["site/a", "docs/in"]) == refusal, "the context root"
    assert judged(layer(), "site/a", ["site/a", "docs"]) == refusal, "a folder above it"
    assert judged(layer(), "site/a", ["site", "docs/in"]) == refusal, "a folder inside it"
    assert judged(layer(), "site/a", ["site", "docs"]) == wrote, "two parents alone"
    for other in [(2, 7), (1, 8)]:
        got = judged(layer(), "site/a", ["site/a", "docs/in"], ((1, 7), other))
        assert got == wrote, f"device and number {other}"
    # An entry Windows cannot open has no file number, so nothing rules it out.
    for unread in [((1, 0), (1, 7)), ((1, 7), (1, 0))]:
        assert judged(layer(), "site/a", ["site/a", "docs/in"], unread) == refusal, str(unread)
        # At its own place the default is compared one way alone, so each side counts.
        own_place = judged(layer(), None, [".leji/dist", "docs/in"], unread)
        assert own_place == _DEFAULT_REFUSAL, f"the default, {unread}"
    # The default output is held to the same comparison, but where it stands at its own
    # place inside the context root.
    linked = layer()
    _link_default(linked, "site/a")
    assert judged(linked, None, ["site", "docs/in"]) == _DEFAULT_REFUSAL, "the default, linked"
    own = f"wrote {os.path.join('.leji', 'dist')}"
    assert judged(layer(), None, [".leji", "docs/in"]) == own, "its own place"
    assert judged(layer(), None, [".leji/dist", "docs"]) == _DEFAULT_REFUSAL, "holding it"


def test_output_an_absent_folder_is_passed_over_and_a_failed_lookup_refuses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = os.lstat

    def exported(layer: Path, answers: dict[str, OSError], out: str) -> str:
        """The export with the comparison's lookups of the named folders failing."""

        def lstat(path: str) -> os.stat_result:
            error = answers.get(os.path.basename(path))
            if error is not None:
                raise error
            return real(path)

        real_entry = export_cmd._entry_at

        def entry(path: str) -> os.stat_result | None:
            with monkeypatch.context() as planted:
                planted.setattr(os, "lstat", lstat)
                return real_entry(path)

        with monkeypatch.context() as outer:
            outer.setattr(export_cmd, "_entry_at", entry)
            return _exported(layer, out)

    for name in ["site", "in", "b"]:
        layer = _small_layer(tmp_path / f"fails-{name}", "docs/in", ("a/b/site",))
        before = _snapshot(layer)
        failing: dict[str, OSError] = {name: OSError(5, "planted")}
        assert exported(layer, failing, "a/b/site") == _out_refusal("a/b/site"), name
        assert _snapshot(layer) == before, name
    layer = _small_layer(tmp_path / "absent", "docs/in", ("a/b/site",))
    assert _exported(layer, "new/site") == f"wrote {os.path.join('new', 'site')}", "a new folder"
    gone: dict[str, OSError] = {n: FileNotFoundError(2, "planted") for n in ("a", "b", "docs")}
    wrote = f"wrote {os.path.join('a', 'b', 'site')}"
    assert exported(layer, gone, "a/b/site") == wrote, "folders gone since the walk"


def test_output_a_context_root_that_cannot_be_settled_is_refused(tmp_path: Path) -> None:
    loop = _small_layer(tmp_path / "loop", "docs")
    (loop / "docs").rename(loop / "kept")
    os.symlink("docs", loop / "docs")
    assert _exported(loop, "site") == _out_refusal("site")
    assert _exported(loop) == _NO_OTHER_OUT, "no --out could be placed clear of it either"
    assert not (loop / ".leji" / "viewer").exists(), "nothing is generated"
    # One outside the repository is compared as spelled.
    away = _small_layer(tmp_path / "away", "box/docs")
    elsewhere = _small_layer(tmp_path / "elsewhere", "docs")
    shutil.rmtree(away / "box" / "docs")
    os.symlink(elsewhere / "docs", away / "box" / "docs", target_is_directory=True)
    assert _exported(away, "box") == _out_refusal("box"), "the folder that holds its spelling"
    # A folder beside it passes the output checks. The export then ends at the finding for
    # the content it cannot reach, and writes nothing there.
    manifest = load_manifest(str(away)).manifest
    assert manifest is not None
    beside = build_viewer(str(away), manifest, "site")
    assert (beside.wrote, [f.rule for f in beside.findings]) == (False, ["index-file-missing"])
    assert not (away / "site").exists()


def test_output_a_default_linked_to_the_context_root_above_it_or_inside_it_is_refused(
    tmp_path: Path,
) -> None:
    layer = _small_layer(
        tmp_path / "layer", "docs/in", ("docs", "docs/in", "docs/in/site", "public")
    )
    for target in ["docs/in", "docs", "docs/in/site"]:
        _link_default(layer, target)
        _refused_untouched(layer, None, _DEFAULT_REFUSAL, target)
    _link_default(layer, "public")
    assert _exported(layer) == "wrote public", "a folder clear of the context root"

    whole = _small_layer(tmp_path / "whole", ".", ("notes",))
    _link_default(whole, "notes")
    _refused_untouched(whole, None, _NO_OTHER_OUT, "a folder of a layer that is the repository")
    (whole / ".leji" / "dist").unlink()
    assert _exported(whole) == f"wrote {os.path.join('.leji', 'dist')}", "with the link removed"
    own = _small_layer(tmp_path / "own", ".")
    wrote = f"wrote {os.path.join('.leji', 'dist')}"
    assert _exported(own) == wrote, "its own place in such a layer"
    assert _exported(own) == wrote, "and again over that export"


def test_output_is_judged_again_before_the_clear(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def during_generation(layer: Path, out: str | None, act: Callable[[], None]) -> str:
        """The export with ``act`` run once the viewer has been generated."""

        def generated(*args: Any) -> Any:
            result = generate_viewer(*args)
            act()
            return result

        with monkeypatch.context() as planted:
            planted.setattr(export_cmd, "generate_viewer", generated)
            return _exported(layer, out)

    def index(layer: Path, folder: str) -> str:
        return (layer / folder / "index.html").read_text(encoding="utf-8")

    # The default output, moved onto the documents while the viewer is generated.
    moved = _small_layer(tmp_path / "moved", "docs", ("docs", "public", "other"))
    _link_default(moved, "public")
    before = _snapshot(moved / "docs")
    assert during_generation(moved, None, lambda: _link_default(moved, "docs")) == _DEFAULT_REFUSAL
    assert set(before) <= set(_snapshot(moved / "docs")), "the documents stand"
    assert index(moved, "public") == _PREVIOUS_EXPORT, "the first folder is not cleared"
    assert (moved / ".leji" / "viewer" / "index.html").exists(), "the generated viewer stays"
    # Moved to another folder it may take: that one is written, and the first is left.
    _link_default(moved, "public")
    act = partial(_link_default, moved, "other")
    assert during_generation(moved, None, act) == "wrote other"
    assert index(moved, "public") == _PREVIOUS_EXPORT, "the first folder is left as it stood"
    assert index(moved, "other") != _PREVIOUS_EXPORT
    assert (moved / "other" / "content" / "boot-profile.md").exists(), "every file in one folder"
    # Occupied by the time it would be cleared: the whole judgment runs again.
    filled = _small_layer(tmp_path / "filled", "docs")

    def fill() -> None:
        (filled / "site").mkdir()
        (filled / "site" / "mine.txt").write_text("mine\n", encoding="utf-8")

    assert _NOT_CLEARABLE in during_generation(filled, "site", fill)
    assert (filled / "site" / "mine.txt").read_text(encoding="utf-8") == "mine\n"


@contextmanager
def _answering(name: str, at: Path, answer: Callable[[Callable[[], Any]], Any]) -> Iterator[None]:
    """The call ``os.<name>`` answered by ``answer`` for the path ``at``: it is handed the
    disk's own answer, to give or to replace."""
    real = getattr(os, name)

    def call(asked: Any, *args: Any, **kwargs: Any) -> Any:
        if isinstance(asked, (str, os.PathLike)) and os.fspath(asked) == str(at):
            return answer(lambda: real(asked, *args, **kwargs))
        return real(asked, *args, **kwargs)

    with pytest.MonkeyPatch.context() as planted:
        planted.setattr(os, name, call)
        yield


@pytest.mark.parametrize("out", ["site", None])
def test_output_a_folder_whose_index_html_is_a_link_to_a_previous_export_is_not_one(
    tmp_path: Path, out: str | None
) -> None:
    layer = _small_layer(tmp_path / "layer", "docs", ("old",))
    folder = layer / (out or ".leji/dist")
    folder.mkdir(parents=True)
    (folder / "mine.txt").write_text("mine\n", encoding="utf-8")
    os.symlink(layer / "old" / "index.html", folder / "index.html")
    before = _snapshot(layer)
    assert _NOT_CLEARABLE in _exported(layer, out)
    assert _snapshot(layer) == before, "nothing is written or cleared"


@pytest.mark.parametrize("moved", [False, True])
def test_output_that_is_a_link_to_the_documents_or_is_them_after_it_was_judged_is_not_cleared(
    tmp_path: Path, moved: bool
) -> None:
    layer = _small_layer(tmp_path / "layer", "docs", ("docs",))
    docs, site = layer / "docs", layer / "site"
    site.mkdir()
    documents = _snapshot(docs)
    link, target = (docs, "site") if moved else (site, "docs")
    # An empty output's listing is the last thing the judgment asks, so what is done after
    # the second one is done between the judgment and the clear.
    listed = 0

    def swapped(own: Callable[[], Any]) -> Any:
        nonlocal listed
        listing = own()
        listed += 1
        if listed == 2:
            site.rmdir()
            if moved:
                docs.rename(site)
            os.symlink(target, link, target_is_directory=True)
        return listing

    with _answering("listdir", site, swapped):
        got = _exported(layer, "site")
    assert got == (
        'refusing to write "site": it cannot be resolved (permission or I/O error); '
        "the export is incomplete"
    )
    assert os.readlink(link) == target, "the folder was swapped after its second judgment"
    assert set(documents) <= set(_snapshot(site.resolve())), "the documents stand"


def test_output_the_documents_moved_to_it_while_it_is_judged_again_are_not_cleared(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    layer = _small_layer(tmp_path / "layer", "docs", ("docs",))
    docs, site = layer / "docs", layer / "site"
    site.mkdir()
    documents = _snapshot(docs)
    # The second judgment is the first one made with the viewer generated. Its lookup of the
    # output finds the documents, which carry the page of an earlier export.
    real = export_cmd.standing_entry

    def swapped(path: str) -> Any:
        generated = (layer / ".leji" / "viewer" / "index.html").exists()
        if path == str(site) and generated and not docs.is_symlink():
            site.rmdir()
            docs.rename(site)
            os.symlink("site", docs, target_is_directory=True)
        return real(path)

    monkeypatch.setattr(export_cmd, "standing_entry", swapped)
    assert _exported(layer, "site") == _out_refusal("site")
    assert docs.is_symlink(), "moved at its second judgment"
    assert set(documents) <= set(_snapshot(site)), "the documents stand"


def test_output_only_a_lookup_that_finds_no_such_file_is_absence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    @contextmanager
    def looking_up(at: Path, answer: Callable[[Callable[[], Any]], Any]) -> Iterator[None]:
        """The judgment's own lookup of ``at`` answered by ``answer``; the walk's are the
        disk's."""
        real = export_cmd.standing_entry

        def lookup(path: str) -> Any:
            if path != str(at):
                return real(path)
            with _answering("lstat", at, answer):
                return real(path)

        with monkeypatch.context() as planted:
            planted.setattr(export_cmd, "standing_entry", lookup)
            yield

    def failing(error: OSError) -> Callable[[Callable[[], Any]], Any]:
        def fail(_own: Callable[[], Any]) -> Any:
            raise error

        return fail

    errors = [
        OSError(errno.EIO, "planted"),
        PermissionError(errno.EACCES, "planted"),
        NotADirectoryError(errno.ENOTDIR, "planted"),
    ]
    for call in ["lstat", "listdir"]:
        # The listing's own "no such file" is a failure like the others: the lookup found the
        # folder.
        gone_too = [FileNotFoundError(errno.ENOENT, "planted")] if call == "listdir" else []
        for i, error in enumerate([*errors, *gone_too]):
            layer = _small_layer(tmp_path / f"{call}-{i}", "docs", ("site",))
            (layer / "site" / "mine.txt").write_text("mine\n", encoding="utf-8")
            before = _snapshot(layer)
            at, answer = layer / "site", failing(error)
            with looking_up(at, answer) if call == "lstat" else _answering(call, at, answer):
                got = _exported(layer, "site")
            assert (_UNRESOLVED if call == "lstat" else _NOT_CLEARABLE) in got, f"{call} {error}"
            assert _snapshot(layer) == before, f"{call} {error}: nothing is written or cleared"
    # A folder gone by the lookup is absent, and the export creates it.
    layer = _small_layer(tmp_path / "gone", "docs")
    site = layer / "site"
    site.mkdir()
    folders = [site]

    def gone(own: Callable[[], Any]) -> Any:
        if folders:
            folders.pop().rmdir()
        return own()

    with looking_up(site, gone):
        assert _exported(layer, "site") == "wrote site", "a folder gone since the walk"
    # A link whose own lookup, or whose target's, fails is not taken for one that leads
    # somewhere.
    for i, rel in enumerate([".leji/dist", "missing"]):
        linked = _small_layer(tmp_path / f"linked-{i}", "docs")
        _link_default(linked, "missing")
        with looking_up(linked / rel, failing(errors[0])):
            assert _UNRESOLVED in _exported(linked), rel
        assert not (linked / "missing").exists(), f"{rel}: nothing is written through the link"


@pytest.mark.parametrize(
    ("root_path", "remove", "other", "explicit"),
    [
        ("docs", "remove the symlink or pass --out", "remove it or pick another --out", None),
        (".", "remove the symlink", "remove it", "leave out --out"),
    ],
)
def test_output_a_refusal_advises_out_only_where_a_folder_could_be_passed(
    tmp_path: Path, root_path: str, remove: str, other: str, explicit: str | None
) -> None:
    private = "it resolves into .leji/work (private), reserved for the tool's own roles"
    dangling = "it is a dangling symlink"

    def refused(out: str, why: str) -> str:
        return f'refusing to build the viewer into "{out}": {why}'

    layer = _small_layer(tmp_path / "layer", root_path)
    _link_default(layer, "missing")
    os.symlink("missing", layer / "link", target_is_directory=True)
    (layer / ".leji" / "work").mkdir()
    default = ".leji/dist"
    _refused_untouched(layer, None, refused(default, f"{dangling}; {remove}"), "dangling")
    with_out = explicit or remove
    both = remove if explicit is None else f"{remove} and {explicit}"
    message = refused(default, f"{dangling}; {both}")
    _refused_untouched(layer, default, message, "--out the default, dangling")
    _refused_untouched(layer, "link", refused("link", f"{dangling}; {with_out}"), "--out dangling")
    message = refused(".leji/work", f"{private}; {with_out}")
    _refused_untouched(layer, ".leji/work", message, "--out private")
    if explicit is not None:
        _refused_untouched(layer, "site", f"{_out_refusal('site')}; {explicit}", "--out inside")
    _link_default(layer, ".leji/work")
    _refused_untouched(layer, None, refused(default, f"{private}; {remove}"), "private")
    dist = layer / ".leji" / "dist"
    dist.unlink()
    dist.mkdir()
    (dist / "mine.txt").write_text("mine\n", encoding="utf-8")
    at = os.path.join(".leji", "dist")
    _refused_untouched(layer, None, refused(at, f"{_NOT_CLEARABLE}; {other}"), "occupied")


@pytest.mark.skipif(not WINDOWS, reason="Windows only")
def test_output_windows_leaves_out_a_page_whose_path_has_a_name_ending_in_a_dot(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    layer = _small_layer(tmp_path / "layer", "docs")
    docs = layer / "docs"

    def verbatim(*rel: str) -> str:
        """A path opened as written; no other spelling opens these two."""
        return "\\\\?\\" + "\\".join([str(docs), *rel])

    (docs / "annex").mkdir()
    (docs / "annex" / "page.md").write_bytes(b"# Plain\n")
    os.mkdir(verbatim("annex."))
    try:
        for name in [("annex.", "page.md"), ("annex.md.",)]:
            with open(verbatim(*name), "wb") as f:
                f.write(b"# Dotted\n")
        # The tree is what the test needs: each name is an entry of its own.
        entries = ["annex", "annex.", "annex.md.", "boot-profile.md", "map.md"]
        assert sorted(os.listdir(docs)) == entries
        assert (docs / "annex" / "page.md").read_bytes() == b"# Plain\n"

        assert main(["export", "--root", str(layer), "--json"]) == 0, capsys.readouterr().out
        content = layer / ".leji" / "dist" / "content"
        assert (content / "boot-profile.md").read_text(encoding="utf-8") == "# Boot\n"
        assert (content / "annex" / "page.md").read_bytes() == b"# Plain\n"
        for folder, dirs, files in os.walk(content):
            assert not [n for n in (*dirs, *files) if n.endswith(".")], "no such name is exported"
            for name in files:
                text = Path(folder, name).read_bytes()
                assert not re.search(rb"Dotted|annex\.(/|md)", text), f"{name}: holds or names it"
    finally:
        shutil.rmtree(verbatim("annex."))
        if os.path.exists(verbatim("annex.md.")):
            os.unlink(verbatim("annex.md."))
