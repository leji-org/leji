"""Mirrors profile-read.test.ts: a ``requiredRead`` entry that names nothing in the layer
is a warning at the profile that lists it. An entry resolves the way an index entry does,
so several cases here put one spelling in both places and compare the verdicts. Each case
edits a temp copy of the minimal layer; links are planted after the copy, so no copy
helper ever meets a symlink."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

import leji
from leji import add_agent, init_layer, load_manifest, validate_layer
from leji.findings import Finding

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES = REPO_ROOT / "fixtures"

CORE = "docs/agents/core.md"
DOMAIN_INDEX = "docs/context/domain.md"

Read = tuple[str | None, str]


def _minimal_layer(tmp_path: Path, name: str = "layer") -> Path:
    dest = tmp_path / name
    copy_tree(FIXTURES / "valid-minimal-core", dest)
    return dest


def _outside(tmp_path: Path) -> Path:
    """A directory outside every layer, holding a file and a directory a link can name."""
    out = tmp_path / "outside"
    (out / "dir").mkdir(parents=True, exist_ok=True)
    (out / "file.md").write_text("# Outside\n", encoding="utf-8")
    (out / "dir" / "y.md").write_text("# Outside\n", encoding="utf-8")
    return out


def _write_file(layer: Path, rel: str, text: str) -> None:
    at = layer / rel
    at.parent.mkdir(parents=True, exist_ok=True)
    at.write_text(text, encoding="utf-8")


def _link(layer: Path, rel: str, target: str | Path) -> None:
    """Replace whatever stands at ``rel`` with a symlink to ``target``."""
    at = layer / rel
    if at.is_symlink() or at.is_file():
        at.unlink()
    elif at.is_dir():
        shutil.rmtree(at)
    at.parent.mkdir(parents=True, exist_ok=True)
    os.symlink(target, at)


def _set_manifest(layer: Path, edit: Callable[[dict], None]) -> None:
    p = layer / "leji.json"
    m = json.loads(p.read_text(encoding="utf-8"))
    edit(m)
    p.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")


def _write_profile(
    layer: Path,
    rel: str,
    id_: str,
    *,
    role: str | None = None,
    inherits: str | None = None,
    reads: list[str] | None = None,
    ask: bool | None = None,
) -> None:
    """A profile whose entries are written as JSON strings, which YAML reads as
    double-quoted scalars, so an escape (``\\u0000``, ``\\ud800``) reaches the frontmatter
    parser as authored. By default only a profile that inherits omits ``mustAskWhen``."""
    lines = [
        "---",
        f"id: {id_}",
        f"name: {id_}",
        f"role: {role or ('reviewer' if inherits else 'core')}",
    ]
    if inherits:
        lines.append(f"inherits: {inherits}")
    if reads is not None:
        lines.append("requiredRead:")
        lines.extend(f"  - {json.dumps(r)}" for r in reads)
    if ask if ask is not None else not inherits:
        lines.extend(["mustAskWhen:", "  - the change is destructive or hard to reverse"])
    lines.extend(["---", "", f"# {id_}", ""])
    _write_file(layer, rel, "\n".join(lines))


def _write_domain_index(layer: Path, entries: list[str]) -> None:
    """The domain index listing ``entries`` alone. Written as UTF-8 bytes, so a NUL in an
    entry is a 0x00 byte in the file, as an author's editor would leave it."""
    block = "".join(f"- path: {e}\n" for e in entries)
    text = f"# Domain context\n\n```leji-index\n{block}```\n"
    (layer / DOMAIN_INDEX).write_bytes(text.encode("utf-8"))


def _at(rel: str, entry: str, tail: str) -> Read:
    return (rel, f'requiredRead entry "{entry}" {tail}')


def _reads_in(findings: list[Finding]) -> list[Read]:
    return [(f.path, f.message) for f in findings if f.rule == "profile-read-missing"]


def _reads_of(layer: Path) -> list[Read]:
    return _reads_in(validate_layer(str(layer)).findings)


def _tail_after(found: list[Finding], prefix: str) -> str | None:
    """The tail of the one finding whose message opens with ``prefix``, or None."""
    assert len(found) <= 1, f"at most one finding: {found}"
    if not found:
        return None
    assert found[0].message.startswith(prefix), found[0].message
    return found[0].message[len(prefix) :]


def _index_tail(findings: list[Finding], entry: str) -> str | None:
    """The verdict the domain index gives ``entry``, in the words a ``requiredRead`` entry
    would get: an empty directory still resolved, and the index's markdown test is its
    own, so a file is a finding only where the authored ``/`` says it should be a
    directory."""
    found = [f for f in findings if f.path == DOMAIN_INDEX and f.rule.startswith("index-entry-")]
    if len(found) == 1 and found[0].rule == "index-entry-empty":
        return None
    if len(found) == 1 and found[0].rule == "index-entry-not-markdown":
        assert found[0].message == f'entry "{entry}" is not a markdown file'
        return "is not a directory" if entry.endswith("/") else None
    return _tail_after(found, f'entry "{entry}" ')


def _read_tail(findings: list[Finding], entry: str) -> str | None:
    found = [f for f in findings if f.path == CORE and f.rule == "profile-read-missing"]
    return _tail_after(found, f'requiredRead entry "{entry}" ')


def test_an_entry_that_leaves_the_root_through_a_link_is_the_escape(tmp_path: Path) -> None:
    layer = _minimal_layer(tmp_path)
    out = _outside(tmp_path)
    _link(layer, "docs/out-file.md", out / "file.md")
    _link(layer, "docs/out-dir", out / "dir")
    _link(layer, "docs/dangle-out.md", out / "missing.md")
    _link(layer, "docs/dangle-in.md", "never-created.md")
    _write_profile(
        layer,
        CORE,
        "core",
        reads=["docs/out-file.md", "docs/out-dir/", "docs/dangle-out.md", "docs/dangle-in.md"],
    )
    assert _reads_of(layer) == [
        _at(CORE, "docs/dangle-in.md", "does not exist"),
        _at(CORE, "docs/dangle-out.md", "escapes the layer root"),
        _at(CORE, "docs/out-dir/", "escapes the layer root"),
        _at(CORE, "docs/out-file.md", "escapes the layer root"),
    ]


def test_a_profile_bound_only_through_the_agents_map_is_judged_at_its_declared_path(
    tmp_path: Path,
) -> None:
    layer = _minimal_layer(tmp_path)

    def bind(m: dict) -> None:
        m["agents"] = {"reviewer": "roles/reviewer.md", "core": CORE}

    _set_manifest(layer, bind)
    _write_profile(
        layer,
        "roles/reviewer.md",
        "reviewer",
        role="reviewer",
        reads=["docs/boot-profile.md", "docs/missing-review.md"],
    )
    _write_profile(layer, CORE, "core", reads=["docs/missing-core.md"])
    assert _reads_of(layer) == [
        _at(CORE, "docs/missing-core.md", "does not exist"),
        _at("roles/reviewer.md", "docs/missing-review.md", "does not exist"),
    ]


def test_a_profile_the_schema_refuses_is_not_judged(tmp_path: Path) -> None:
    layer = _minimal_layer(tmp_path)
    _write_profile(
        layer,
        "docs/agents/no-ask.md",
        "no-ask",
        role="reviewer",
        reads=["docs/missing-a.md"],
        ask=False,
    )
    _write_profile(
        layer,
        "docs/agents/climbs.md",
        "climbs",
        role="reviewer",
        reads=["../outside.md", "docs/missing-b.md"],
    )
    _write_profile(layer, CORE, "core", reads=["docs/missing-c.md"])
    findings = validate_layer(str(layer)).findings
    assert _reads_in(findings) == [_at(CORE, "docs/missing-c.md", "does not exist")]
    # How many errors one violation raises is the schema engine's own business, so only
    # their presence is pinned.
    for rel in ("docs/agents/no-ask.md", "docs/agents/climbs.md"):
        assert any(f.rule == "profile-frontmatter" and f.path == rel for f in findings), rel


def test_each_profile_answers_for_the_entries_it_lists(tmp_path: Path) -> None:
    layer = _minimal_layer(tmp_path)
    _write_profile(layer, CORE, "core", reads=["docs/missing-shared.md"])
    _write_profile(
        layer,
        "docs/agents/adds.md",
        "adds",
        inherits="core",
        reads=["docs/missing-shared.md", "docs/missing-own.md"],
    )
    _write_profile(layer, "docs/agents/omits.md", "omits", inherits="core")
    findings = validate_layer(str(layer)).findings
    assert _reads_in(findings) == [
        _at("docs/agents/adds.md", "docs/missing-own.md", "does not exist"),
        _at("docs/agents/adds.md", "docs/missing-shared.md", "does not exist"),
        _at(CORE, "docs/missing-shared.md", "does not exist"),
    ]
    for f in findings:
        if f.rule == "profile-read-missing":
            assert sorted(f.to_dict()) == ["message", "path", "rule", "severity"]
            assert f.severity == "warning"
    assert [f for f in findings if f.severity == "error"] == []


def test_two_profiles_with_one_id_and_an_entry_listed_twice(tmp_path: Path) -> None:
    layer = _minimal_layer(tmp_path)
    _write_profile(
        layer, "docs/agents/first.md", "twin", role="reviewer", reads=["docs/missing-first.md"]
    )
    _write_profile(
        layer, "docs/agents/second.md", "twin", role="reviewer", reads=["docs/missing-second.md"]
    )
    _write_profile(
        layer,
        "docs/agents/twice.md",
        "twice",
        role="reviewer",
        reads=["docs/missing-twice.md", "docs/missing-twice.md"],
    )
    findings = validate_layer(str(layer)).findings
    assert any(f.rule == "id-duplicate" for f in findings), "the shared id is still reported"
    # The count of warnings is the count of lines to edit.
    assert _reads_in(findings) == [
        _at("docs/agents/first.md", "docs/missing-first.md", "does not exist"),
        _at("docs/agents/second.md", "docs/missing-second.md", "does not exist"),
        _at("docs/agents/twice.md", "docs/missing-twice.md", "does not exist"),
        _at("docs/agents/twice.md", "docs/missing-twice.md", "does not exist"),
    ]


def _plant_shapes(layer: Path, out: Path) -> None:
    """Every shape the spelling table names, planted once per run."""
    _write_file(layer, "docs/domain/sub/inner.md", "# Inner\n")
    _write_file(layer, "docs/domain/notes.txt", "notes\n")
    _link(layer, "docs/domain/out-file.md", out / "file.md")
    _link(layer, "docs/domain/dangle-out.md", out / "missing.md")
    _link(layer, "docs/domain/dangle-in.md", "never-created.md")
    _link(layer, "docs/domain/alias-out", out / "dir")
    _link(layer, "docs/domain/in-link.md", "overview.md")
    _link(layer, "docs/domain/dir-link", "sub")


# No self-referential link and no loop here: their resolution is the one that needs a
# deadline, and the test of the three link shapes below runs it in a child.
_SPELLINGS = [
    "docs/domain/overview.md",
    "docs/domain/sub/",
    "docs/domain/sub",
    "docs/domain/missing.md",
    "docs/domain/missing-dir/",
    "docs/domain/overview.md/",
    "docs//domain///sub//inner.md",
    "docs/./domain/sub/./inner.md",
    "docs/domain/out-file.md",
    "docs/domain/dangle-out.md",
    "docs/domain/dangle-out.md/",
    "docs/domain/dangle-in.md",
    "docs/domain/dangle-in.md/",
    "docs/domain/alias-out/y.md",
    "docs/domain/in-link.md",
    "docs/domain/dir-link/",
    "docs/domain/dir-link",
    "docs/domain/overview.md/x.md",
    "docs/domain/notes.txt",
    "docs/domain/notes.txt/",
    "docs/domain/fifo",
    "docs/domain/fifo/",
]


@pytest.mark.parametrize("entry", _SPELLINGS)
def test_an_entry_gets_the_verdict_the_same_spelling_gets_as_an_index_entry(
    tmp_path: Path, entry: str
) -> None:
    layer = _minimal_layer(tmp_path)
    if "fifo" in entry:
        if sys.platform == "win32":
            pytest.skip("no FIFO on Windows")
        # Made and listed, never opened: a write to it would block.
        os.mkfifo(layer / "docs" / "domain" / "fifo")
    else:
        _plant_shapes(layer, _outside(tmp_path))
    _write_domain_index(layer, [entry])
    _write_profile(layer, CORE, "core", reads=[entry])
    findings = validate_layer(str(layer)).findings
    assert _read_tail(findings, entry) == _index_tail(findings, entry)


def test_the_spelling_table_comparison_has_teeth(tmp_path: Path) -> None:
    # A row that never produced a finding would compare None with None; this pins that
    # the rule reports what the table compares.
    layer = _minimal_layer(tmp_path)
    _plant_shapes(layer, _outside(tmp_path))
    _write_profile(layer, CORE, "core", reads=["docs/domain/missing.md", "docs/domain/out-file.md"])
    assert _reads_of(layer) == [
        _at(CORE, "docs/domain/missing.md", "does not exist"),
        _at(CORE, "docs/domain/out-file.md", "escapes the layer root"),
    ]


@pytest.mark.parametrize("level", ["core", "indexed"])
def test_a_fresh_scaffold_names_only_what_it_writes_and_the_rule_reads_it(
    tmp_path: Path, level: str
) -> None:
    init_layer(str(tmp_path), yes=True, level=level)
    m = load_manifest(str(tmp_path)).manifest
    assert m is not None
    add_agent(str(tmp_path), m, host=None, name="porter")
    assert _reads_of(tmp_path) == []
    # Without this half, an empty list could mean the scaffolded profiles were never read.
    (tmp_path / "docs" / "boot-profile.md").rename(tmp_path / "docs" / "boot.md")
    assert _reads_of(tmp_path) == [
        _at(CORE, "docs/boot-profile.md", "does not exist"),
        _at("docs/agents/porter.md", "docs/boot-profile.md", "does not exist"),
    ]


def _cannot_lock() -> bool:
    """Windows has no such mode, and the superuser reads through any mode."""
    return sys.platform == "win32" or os.geteuid() == 0


# Each row: a label, the entry, the entry as the message prints it, the rule's tail, and
# the index entry's tail, or None where no index file can carry the entry.
# validate_layer returning at all is part of what each row pins: it returns on the NUL
# rows, and on Python 3.10 to 3.13 on the last two.
_ROWS = [
    # Decided on the spelling, before anything is read; the index entry gets the escape
    # the other two SDKs report.
    (
        "a NUL inside a name",
        "docs/a\u0000b.md",
        "docs/a\u0000b.md",
        "does not exist",
        "escapes the layer root",
    ),
    (
        "a NUL under a directory linked out of the root",
        "docs/domain/alias-out/\u0000.md",
        "docs/domain/alias-out/\u0000.md",
        "does not exist",
        "escapes the layer root",
    ),
    # The message carries the six characters `\ud800`, since no output can encode the
    # surrogate itself.
    (
        "an unpaired surrogate",
        "docs/domain/\ud800.md",
        "docs/domain/\\ud800.md",
        "does not exist",
        None,
    ),
    # The filesystem answers this one. This SDK's lenient containment form accepts a
    # name the filesystem refuses as too long, since the kernel refuses that same
    # component, and its existence test reads the refusal as absent; the other two SDKs
    # report the escape.
    (
        "a name longer than the filesystem holds",
        "docs/domain/" + "a" * 300,
        "docs/domain/" + "a" * 300,
        "does not exist",
        "does not exist",
    ),
    # A directory the run cannot search proves nothing about where a later call stops,
    # so neither form settles the entry: the escape, as the other two SDKs report it.
    (
        "an entry under a directory the run cannot search",
        "docs/domain/locked/x.md",
        "docs/domain/locked/x.md",
        "escapes the layer root",
        "escapes the layer root",
    ),
]


@pytest.mark.parametrize(
    ("label", "entry", "shown", "read", "index"), _ROWS, ids=[r[0] for r in _ROWS]
)
def test_an_entry_no_filesystem_call_can_take_does_not_exist_and_no_entry_ends_the_command(
    tmp_path: Path, label: str, entry: str, shown: str, read: str, index: str | None
) -> None:
    layer = _minimal_layer(tmp_path)
    _write_profile(layer, CORE, "core", reads=[entry])
    if index is not None:
        _write_domain_index(layer, [entry])
    locked: Path | None = None
    if "alias-out" in entry:
        _link(layer, "docs/domain/alias-out", _outside(tmp_path) / "dir")
    if "\ud800" in entry:
        # A lookup would ask about U+FFFD, which the reference's runtime writes in its
        # place, and find this file.
        _write_file(layer, "docs/domain/\N{REPLACEMENT CHARACTER}.md", "# Replacement\n")
    if "locked" in entry:
        if _cannot_lock():
            pytest.skip("this run reads through any directory mode")
        _write_file(layer, "docs/domain/locked/x.md", "# Locked\n")
        locked = layer / "docs" / "domain" / "locked"
        locked.chmod(0o000)
    try:
        findings = validate_layer(str(layer)).findings
        assert _read_tail(findings, shown) == read
        if index is not None:
            assert _index_tail(findings, entry) == index
    finally:
        if locked is not None:
            # Restored so the temp tree can be removed.
            locked.chmod(0o755)


_CHILD_DEADLINE_S = 30

# The child validates the layer and prints the rule's findings, one JSON line each.
_CHILD = """
import json
import sys

from leji import validate_layer

for f in validate_layer(sys.argv[1]).findings:
    if f.rule == "profile-read-missing":
        print(json.dumps([f.path, f.message]), flush=True)
"""


def _reads_in_child(root: Path) -> list[Read]:
    """The rule's findings for ``root``, from a child process killed at a deadline. A
    resolution that ends on the resolver's own hop budget never yields to the test
    runner, so a resolution that never returns would hang the run instead of failing
    it; the deadline turns that into a red test. The child imports the same ``leji``
    package this test did."""
    package_dir = str(Path(leji.__file__).parent.parent)
    inherited = os.environ.get("PYTHONPATH", "")
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(p for p in (package_dir, inherited) if p)}
    try:
        r = subprocess.run(
            [sys.executable, "-c", _CHILD, str(root)],
            capture_output=True,
            check=False,
            text=True,
            timeout=_CHILD_DEADLINE_S,
            env=env,
        )
    except subprocess.TimeoutExpired:
        pytest.fail(
            f"the child was killed at the {_CHILD_DEADLINE_S}-second deadline: "
            "a resolution never returned"
        )
    assert r.returncode == 0, f"the child failed: {r.stderr}"
    return [tuple(json.loads(line)) for line in r.stdout.splitlines() if line]


def test_a_self_referential_link_a_loop_and_a_path_under_a_file_do_not_exist_here(
    tmp_path: Path,
) -> None:
    # This SDK's lenient containment form accepts what its strict form cannot settle, and
    # its existence test reads that as absent; the TypeScript and Go SDKs report the
    # escape. The same message its index entry gives these shapes.
    layer = _minimal_layer(tmp_path)
    _link(layer, "docs/domain/self.md", "missing/../self.md")
    _link(layer, "docs/domain/loop-a", "loop-b")
    _link(layer, "docs/domain/loop-b", "loop-a")
    _write_profile(
        layer,
        CORE,
        "core",
        reads=["docs/domain/self.md", "docs/domain/loop-a", "docs/domain/overview.md/x.md"],
    )
    assert _reads_in_child(layer) == [
        _at(CORE, "docs/domain/loop-a", "does not exist"),
        _at(CORE, "docs/domain/overview.md/x.md", "does not exist"),
        _at(CORE, "docs/domain/self.md", "does not exist"),
    ]
