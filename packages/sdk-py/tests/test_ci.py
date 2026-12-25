"""`leji ci` tests, mirroring packages/sdk/test/run.test.ts
"ci: writes the workflow when absent, is idempotent, and exits 1 with no manifest"."""

from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path

import pytest

from leji.cli import main

REPO_ROOT = Path(__file__).resolve().parents[3]
GOLDENS = REPO_ROOT / "fixtures" / "ci-goldens"


def golden(name: str) -> str:
    """One committed generated-CI golden: the byte oracle both this port and the
    reference are checked against."""
    return (GOLDENS / name).read_text(encoding="utf-8")


# The hook block for the plain `leji` on PATH, from its committed golden.
BLOCK = golden("husky-fallback.sh")


def run(capsys, argv: list[str]) -> tuple[int, str, str]:
    code = main(argv)
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def test_ci_writes_when_absent_idempotent_and_exits_1_with_no_manifest(
    capsys, tmp_path: Path
) -> None:
    layer = tmp_path / "layer"
    layer.mkdir()
    main(["init", "--dir", str(layer), "--yes", "--name", "demo"])
    capsys.readouterr()

    wf = layer / ".github" / "workflows" / "leji.yml"
    assert not wf.exists(), "core init writes no CI workflow"

    code, out, _ = run(capsys, ["ci", "--root", str(layer)])
    assert code == 0
    assert "Wrote" in out and "leji.yml" in out
    assert wf.exists(), "workflow written"
    before = wf.read_text(encoding="utf-8")

    code, out, _ = run(capsys, ["ci", "--root", str(layer), "--json"])
    assert code == 0
    assert json.loads(out)["created"] is False, "idempotent: not re-created"
    assert wf.read_text(encoding="utf-8") == before, "existing workflow left untouched"

    missing = tmp_path / "no-such-layer"
    code, out, err = run(capsys, ["ci", "--root", str(missing)])
    assert code == 1
    assert "manifest-missing" in (out + err) or "no leji.json" in (out + err)


# `stage: .pre` is deliberate: without an explicit stage GitLab assigns `test`, and a
# pipeline whose own `stages:` list omits it rejects the whole configuration.
GITLAB_BLOCK = (
    "# >>> leji ci (managed) >>>\n"
    "leji-validate:\n"
    "  stage: .pre\n"
    "  image: node:24\n"
    "  script:\n"
    "    - npx -y @leji-org/leji@1 validate\n"
    "    - npx -y @leji-org/leji@1 index --check\n"
    "# <<< leji ci (managed) <<<\n"
)


def _seeded_ci_dir(capsys, tmp_path: Path) -> Path:
    layer = tmp_path / "layer"
    layer.mkdir(parents=True)
    main(["init", "--dir", str(layer), "--yes", "--name", "demo"])
    capsys.readouterr()
    return layer


# Mirrors run.test.ts "ci --provider github: explicit github matches the default,
# JSON carries provider/action/created".
def test_ci_provider_github(capsys, tmp_path: Path) -> None:
    layer = _seeded_ci_dir(capsys, tmp_path)
    code, out, _ = run(capsys, ["ci", "--root", str(layer), "--provider", "github", "--json"])
    assert code == 0
    j = json.loads(out)
    assert j["provider"] == "github"
    assert j["action"] == "created"
    assert j["created"] is True
    assert j["workflow"] == ".github/workflows/leji.yml"
    assert (layer / ".github" / "workflows" / "leji.yml").exists()


# Mirrors run.test.ts "ci --provider gitlab: creates the managed block, is idempotent".
def test_ci_provider_gitlab_create(capsys, tmp_path: Path) -> None:
    layer = _seeded_ci_dir(capsys, tmp_path)
    gl = layer / ".gitlab-ci.yml"
    code, out, _ = run(capsys, ["ci", "--root", str(layer), "--provider", "gitlab", "--json"])
    assert code == 0
    j = json.loads(out)
    assert j["provider"] == "gitlab"
    assert j["action"] == "created"
    assert gl.read_text(encoding="utf-8") == GITLAB_BLOCK
    code, out, _ = run(capsys, ["ci", "--root", str(layer), "--provider", "gitlab", "--json"])
    assert json.loads(out)["action"] == "unchanged"
    assert gl.read_text(encoding="utf-8") == GITLAB_BLOCK


# Mirrors run.test.ts "ci --provider gitlab: appends to an existing config,
# byte-exactly, for every trailing-newline case".
def test_ci_provider_gitlab_merge(capsys, tmp_path: Path) -> None:
    cases = [
        ("trailing newline", "stages:\n  - test\n", "stages:\n  - test\n" + "\n" + GITLAB_BLOCK),
        ("no trailing newline", "stages:\n  - test", "stages:\n  - test" + "\n\n" + GITLAB_BLOCK),
        ("empty file", "", GITLAB_BLOCK),
    ]
    for i, (label, base, expected) in enumerate(cases):
        layer = tmp_path / f"layer-{i}"
        layer.mkdir()
        main(["init", "--dir", str(layer), "--yes", "--name", "demo"])
        capsys.readouterr()
        gl = layer / ".gitlab-ci.yml"
        gl.write_text(base, encoding="utf-8")
        code, _, _ = run(capsys, ["ci", "--root", str(layer), "--provider", "gitlab"])
        assert code == 0, label
        assert gl.read_text(encoding="utf-8") == expected, label
        code, out, _ = run(capsys, ["ci", "--root", str(layer), "--provider", "gitlab", "--json"])
        assert json.loads(out)["action"] == "unchanged", label


# Mirrors run.test.ts "ci --provider gitlab: replaces a stale managed block,
# preserving surrounding content".
def test_ci_provider_gitlab_replace_stale(capsys, tmp_path: Path) -> None:
    layer = _seeded_ci_dir(capsys, tmp_path)
    gl = layer / ".gitlab-ci.yml"
    stale = "# >>> leji ci (managed) >>>\nleji-validate:\n  image: node:18\n# <<< leji ci (managed) <<<\n"
    gl.write_text("before:\n  keep: 1\n\n" + stale + "\nafter:\n  keep: 2\n", encoding="utf-8")
    code, _, _ = run(capsys, ["ci", "--root", str(layer), "--provider", "gitlab"])
    assert code == 0
    out = gl.read_text(encoding="utf-8")
    assert out == "before:\n  keep: 1\n\n" + GITLAB_BLOCK + "\nafter:\n  keep: 2\n"
    assert "node:18" not in out


_GL_START = "# >>> leji ci (managed) >>>\n"
_GL_END = "# <<< leji ci (managed) <<<\n"
# A block an older run left: the markers around a job that is no longer current.
_GL_STALE = f"{_GL_START}leji-validate:\n  image: node:18\n{_GL_END}"


# Mirrors ci-generation.test.ts "ci ownership: GitLab keeps the lines after a start
# marker that has no end marker".
def test_ci_provider_gitlab_keeps_lines_after_a_stray_start_marker(capsys, tmp_path: Path) -> None:
    from leji.ecosystem import detect_ecosystem
    from leji.init_cmd import ensure_ci_workflow

    layer = _seeded_ci_dir(capsys, tmp_path)
    report = detect_ecosystem(str(layer))
    gl = layer / ".gitlab-ci.yml"
    team = f"stages:\n  - test\n{_GL_START}lint:\n  script: make lint\n"
    # (a) No block at all: the stray marker and the team's job are kept, the block appended.
    gl.write_text(team, encoding="utf-8")
    assert ensure_ci_workflow(str(layer), "gitlab", report).action == "updated"
    assert gl.read_text(encoding="utf-8") == f"{team}\n{GITLAB_BLOCK}"
    assert ensure_ci_workflow(str(layer), "gitlab", report).action == "unchanged"
    # (b) A stale block after them: the block opens at its own start marker.
    gl.write_text(team + _GL_STALE, encoding="utf-8")
    assert ensure_ci_workflow(str(layer), "gitlab", report).action == "updated"
    assert gl.read_text(encoding="utf-8") == team + GITLAB_BLOCK
    assert ensure_ci_workflow(str(layer), "gitlab", report).action == "unchanged"


def _blocks_of(layout: list[str]) -> list[tuple[int, int]]:
    """This test's own reading of the span rule over a layout of start-marker (S),
    end-marker (E) and team (T) lines: the first start marker, the first end marker
    after it, and back to the last start marker before that end."""
    found: list[tuple[int, int]] = []
    start_from = 0
    while True:
        s = layout.index("S", start_from) if "S" in layout[start_from:] else -1
        if s == -1 or "E" not in layout[s:]:
            return found
        e = layout.index("E", s)
        found.append((max(i for i in range(s, e) if layout[i] == "S"), e))
        start_from = e + 1


# Mirrors ci-generation.test.ts "ci ownership: GitLab keeps every team line across
# duplicate blocks".
def test_ci_provider_gitlab_keeps_every_team_line_across_duplicate_blocks(
    capsys, tmp_path: Path
) -> None:
    from leji.ecosystem import detect_ecosystem
    from leji.init_cmd import ensure_ci_workflow

    layer = _seeded_ci_dir(capsys, tmp_path)
    report = detect_ecosystem(str(layer))
    gl = layer / ".gitlab-ci.yml"
    # The pinned case: a start marker left between two blocks, and a team job after it.
    gl.write_text(
        f"stages:\n  - test\n{GITLAB_BLOCK}{_GL_START}{_GL_STALE}lint:\n  script: make lint\n{_GL_END}",
        encoding="utf-8",
    )
    assert ensure_ci_workflow(str(layer), "gitlab", report).action == "updated"
    assert gl.read_text(encoding="utf-8") == (
        f"stages:\n  - test\n{GITLAB_BLOCK}lint:\n  script: make lint\n{_GL_END}"
    )
    assert ensure_ci_workflow(str(layer), "gitlab", report).action == "unchanged"

    # Every layout of up to eight start-marker, end-marker and team lines that holds two
    # or more blocks: every team line outside the input's blocks is kept, in order, and
    # the second and third calls change nothing.
    def line(c: str, i: int) -> str:
        return _GL_START if c == "S" else _GL_END if c == "E" else f"team{i}: x\n"

    layouts = 0
    stack: list[list[str]] = [[]]
    while stack:
        layout = stack.pop()
        blocks = _blocks_of(layout)
        if len(blocks) >= 2:
            layouts += 1
            kept = [
                line(c, i)
                for i, c in enumerate(layout)
                if c == "T" and not any(s < i < e for s, e in blocks)
            ]
            gl.write_text("".join(line(c, i) for i, c in enumerate(layout)), encoding="utf-8")
            for call in (1, 2, 3):
                r = ensure_ci_workflow(str(layer), "gitlab", report)
                if call > 1:
                    assert r.action == "unchanged", f"{''.join(layout)}: call {call}"
                now = gl.read_text(encoding="utf-8")
                at = 0
                for t in kept:
                    found = now.find(t, at)
                    assert found != -1, f"{''.join(layout)}: {t.strip()} after call {call}"
                    at = found + len(t)
        if len(layout) < 8:
            stack.extend([*layout, c] for c in "SET")
    assert layouts == 2161


_NOT_UTF8 = b"# caf\xe9 \xff\n"
_GL_BLOCK_BYTES = GITLAB_BLOCK.encode("utf-8")
_GL_VALID = "stages:\n  - test\n# café ✓\n".encode()


# Mirrors ci-generation.test.ts "ci ownership: GitLab keeps the bytes of a file that is
# not UTF-8". The type the atomic writer receives decides how it writes: text for a
# file that was valid UTF-8 as read, and bytes for one that was not, even when the merge
# removed the file's only such byte.
@pytest.mark.parametrize(
    ("before", "after", "written"),
    [
        pytest.param(
            b"stages:\n  - test\n" + _NOT_UTF8,
            b"stages:\n  - test\n" + _NOT_UTF8 + b"\n" + _GL_BLOCK_BYTES,
            bytes,
            id="no block, a trailing line feed",
        ),
        pytest.param(
            b"stages:\n  - test\n# caf\xe9",
            b"stages:\n  - test\n# caf\xe9\n\n" + _GL_BLOCK_BYTES,
            bytes,
            id="no block, no trailing line feed, last byte 0xe9",
        ),
        pytest.param(
            b"# one \xe9\n" + _GL_STALE.encode() + b"# two \xff\n",
            b"# one \xe9\n" + _GL_BLOCK_BYTES + b"# two \xff\n",
            bytes,
            id="a stale block between two such lines",
        ),
        pytest.param(
            _GL_VALID,
            _GL_VALID + b"\n" + _GL_BLOCK_BYTES,
            str,
            id="a valid UTF-8 team line with non-ASCII characters",
        ),
        pytest.param(
            b"before: 1\n"
            + _GL_START.encode()
            + b"leji-validate:\n  image: node:18 # \xe9\n"
            + _GL_END.encode()
            + b"after: 2\n",
            b"before: 1\n" + _GL_BLOCK_BYTES + b"after: 2\n",
            bytes,
            id="a stale block holding the only such byte",
        ),
    ],
)
def test_ci_provider_gitlab_keeps_the_bytes_of_a_file_that_is_not_utf8(
    capsys, tmp_path: Path, monkeypatch, before: bytes, after: bytes, written: type
) -> None:
    from leji import init_cmd

    layer = _seeded_ci_dir(capsys, tmp_path)
    gl = layer / ".gitlab-ci.yml"
    gl.write_bytes(before)
    received: list[type] = []
    real = init_cmd.write_file_atomic_guarded

    def spy(root_abs: str, target_abs: str, role: str | None, content: str | bytes):
        received.append(type(content))
        return real(root_abs, target_abs, role, content)

    monkeypatch.setattr(init_cmd, "write_file_atomic_guarded", spy)
    assert init_cmd.ensure_ci_workflow(str(layer), "gitlab").action == "updated"
    assert gl.read_bytes() == after
    assert received == [written]
    assert init_cmd.ensure_ci_workflow(str(layer), "gitlab").action == "unchanged"
    assert gl.read_bytes() == after, "a second run"
    assert received == [written], "a second run writes nothing"


# The line-ending spellings a file leji wrote can be handed back in. A checkout that
# converts line endings gives every line CRLF; the others pin what is not a CRLF pair.
def _crlf(text: bytes) -> bytes:
    return text.replace(b"\n", b"\r\n")


def _crlf_on_first_line(text: bytes) -> bytes:
    return text.replace(b"\n", b"\r\n", 1)


def _cr_inside_second_line(text: bytes) -> bytes:
    at = text.index(b"\n") + 3
    return text[:at] + b"\r" + text[at:]


def _cr_for_last_lf(text: bytes) -> bytes:
    return text[:-1] + b"\r"


def _cr_cr_lf(text: bytes) -> bytes:
    return text.replace(b"\n", b"\r\r\n")


_GL_TEAM_LINES = b"stages:\n  - test\n"


def _gitlab_rows() -> list[tuple[str, bytes, str, bytes | None]]:
    block = golden("gitlab-node-fallback.yml").encode()
    team = _GL_TEAM_LINES + b"\n" + block
    with_line_in_block = team.replace(_GL_START.encode(), _GL_START.encode() + b"  # mine\n")
    return [
        ("the block, CRLF on every line", _crlf(block), "unchanged", None),
        ("the block, CRLF on the first line only", _crlf_on_first_line(block), "unchanged", None),
        ("a team file, CRLF on every line", _crlf(team), "unchanged", None),
        (
            "the team lines with CRLF, the block with LF",
            _crlf(_GL_TEAM_LINES + b"\n") + block,
            "unchanged",
            None,
        ),
        ("the block, a CR inside the second line", _cr_inside_second_line(block), "updated", block),
        ("the block, a CR in place of the last LF", _cr_for_last_lf(block), "updated", block),
        ("the block, CR CR LF on every line", _cr_cr_lf(block), "updated", block),
        (
            "a team file, CRLF on every line, one line added inside the block",
            _crlf(with_line_in_block),
            "updated",
            _crlf(_GL_TEAM_LINES + b"\n") + block,
        ),
        (
            "the team lines with CRLF and no block",
            _crlf(_GL_TEAM_LINES),
            "updated",
            _crlf(_GL_TEAM_LINES) + b"\n" + block,
        ),
    ]


# Mirrors ci-generation.test.ts "ci ownership: GitLab leaves a current block with CRLF
# line endings as it is". The merge is judged on the file with each CRLF read as LF;
# what it writes, when it writes, is still the merge of the bytes as read.
@pytest.mark.parametrize(
    ("before", "action", "after"),
    [
        pytest.param(before, action, after, id=label)
        for label, before, action, after in _gitlab_rows()
    ],
)
def test_ci_provider_gitlab_leaves_a_current_block_with_crlf_line_endings_as_it_is(
    tmp_path: Path, before: bytes, action: str, after: bytes | None
) -> None:
    from leji.init_cmd import ensure_ci_workflow

    gl = tmp_path / ".gitlab-ci.yml"
    gl.write_bytes(before)
    assert ensure_ci_workflow(str(tmp_path), "gitlab").action == action
    assert gl.read_bytes() == (before if after is None else after)


# Mirrors ci-generation.test.ts "ci ownership: a whole file that is not UTF-8 is left
# alone with its reason".
@pytest.mark.parametrize("reason", ["foreign", "edited"])
@pytest.mark.parametrize("provider", ["github", "circleci", "azure"])
def test_ci_whole_file_that_is_not_utf8_is_left_alone_with_its_reason(
    capsys, tmp_path: Path, provider: str, reason: str
) -> None:
    from leji.init_cmd import ensure_ci_workflow

    layer = _seeded_ci_dir(capsys, tmp_path)
    head = (
        b"name: someone-elses-pipeline\n"
        if reason == "foreign"
        else golden(f"{provider}-node-fallback.yml").encode()
    )
    target = layer / CI_PATH[provider]
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(head + _NOT_UTF8)
    r = ensure_ci_workflow(str(layer), provider)
    assert r.action == "manual"
    assert r.reason == reason
    assert r.snippet, "a snippet to merge by hand"
    assert target.read_bytes() == head + _NOT_UTF8, "untouched"


# Mirrors run.test.ts "ci --provider circleci: creates when absent, prints a
# snippet (no edit) when present".
def test_ci_provider_circleci(capsys, tmp_path: Path) -> None:
    layer = _seeded_ci_dir(capsys, tmp_path)
    cc = layer / ".circleci" / "config.yml"
    code, out, _ = run(capsys, ["ci", "--root", str(layer), "--provider", "circleci", "--json"])
    assert code == 0
    assert json.loads(out)["action"] == "created"
    before = cc.read_text(encoding="utf-8")
    assert before == golden("circleci-node-fallback.yml"), "created config is byte-exact"
    # A file leji generated is leji's to keep current: the re-run recognizes its own
    # bytes and reports unchanged rather than handing back a snippet for a file the
    # user never wrote.
    code, out, _ = run(capsys, ["ci", "--root", str(layer), "--provider", "circleci", "--json"])
    assert code == 0
    j = json.loads(out)
    assert j["action"] == "unchanged"
    assert j["created"] is False
    assert cc.read_text(encoding="utf-8") == before, "idempotent byte-for-byte"

    # Someone else's config: never modified, and the snippet comes back to add by hand.
    foreign = _seeded_ci_dir(capsys, tmp_path / "foreign")
    fcc = foreign / ".circleci" / "config.yml"
    fcc.parent.mkdir(parents=True, exist_ok=True)
    fcc.write_text("version: 2.1\njobs:\n  mine: {}\n", encoding="utf-8")
    code, out, _ = run(capsys, ["ci", "--root", str(foreign), "--provider", "circleci", "--json"])
    assert code == 0
    j = json.loads(out)
    assert j["action"] == "manual"
    # The hand-add snippet is the generated config without its two leading lines (the
    # ownership marker and `version: 2.1`): it claims nothing in a file leji does not own.
    assert j["snippet"] == "\n".join(golden("circleci-node-fallback.yml").split("\n")[2:])
    assert fcc.read_text(encoding="utf-8") == "version: 2.1\njobs:\n  mine: {}\n"


CI_PATH = {
    "github": ".github/workflows/leji.yml",
    "circleci": ".circleci/config.yml",
    "azure": ".azure-pipelines/leji.yml",
}
MANUAL_KEYS = [
    "command",
    "ok",
    "provider",
    "workflow",
    "action",
    "created",
    "reason",
    "snippet",
    "ecosystem",
]


def _ci_over(capsys, layer: Path, provider: str, text: str, *flags: str) -> tuple[int, str, str]:
    """Stand `text` at the provider's path, as bytes, and run `leji ci` over it."""
    target = layer / CI_PATH[provider]
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(text.encode("utf-8"))
    return run(capsys, ["ci", "--root", str(layer), "--provider", provider, *flags])


# Mirrors ci-generation.test.ts "ci: the command prints the sentence for each reason,
# and --json carries the reason before the snippet".
def test_ci_manual_says_edited_or_foreign(capsys, tmp_path: Path) -> None:
    layer = _seeded_ci_dir(capsys, tmp_path)
    wf = layer / CI_PATH["github"]
    # A layer with no package manifest takes the job that needs none.
    current = golden("github-node-fallback.yml")
    leads = {
        "edited": f"{CI_PATH['github']} was generated by leji and edited since; "
        "not modifying it. Merge this yourself:",
        "foreign": f"{CI_PATH['github']} already exists and was not generated by leji; "
        "not modifying it. Add this yourself:",
    }
    for reason, text in (
        ("edited", current + "      - run: echo mine\n"),
        ("foreign", "name: someone-elses-pipeline\n"),
    ):
        code, out, err = _ci_over(capsys, layer, "github", text)
        assert (code, err) == (0, ""), reason
        assert out.startswith(f"{leads[reason]}\n\n{current}"), reason
        assert wf.read_bytes() == text.encode("utf-8"), f"{reason}: untouched"

        code, out, err = _ci_over(capsys, layer, "github", text, "--json")
        assert (code, err) == (0, ""), reason
        j = json.loads(out)
        assert list(j) == MANUAL_KEYS, reason
        assert j["action"] == "manual"
        assert j["reason"] == reason
        assert j["snippet"] == current
        assert wf.read_bytes() == text.encode("utf-8"), f"{reason} --json: untouched"

    legacy = golden("legacy-1.3-github-local.yml")
    code, out, _ = _ci_over(capsys, layer, "github", legacy)
    assert code == 0
    assert out.startswith(f"Updated {CI_PATH['github']}\n")
    assert wf.read_bytes() == current.encode("utf-8"), "the 1.3.x file is replaced"
    code, out, _ = _ci_over(capsys, layer, "github", legacy, "--json")
    j = json.loads(out)
    assert j["action"] == "updated"
    assert "reason" not in j and "snippet" not in j, "neither key off the manual action"


_MINE = b"      - run: echo mine\n"
_WHOLE_FILE = ["github", "circleci", "azure"]


def _workflow_rows(provider: str) -> list[tuple[str, bytes, str, str | None]]:
    current = golden(f"{provider}-node-fallback.yml").encode()
    earlier13 = golden(f"legacy-1.3-{provider}-local.yml").encode()
    earlier14 = golden(f"legacy-1.4-{provider}-node-fallback.yml").encode()
    other = _WHOLE_FILE[(_WHOLE_FILE.index(provider) + 1) % len(_WHOLE_FILE)]
    return [
        ("current, CRLF on every line", _crlf(current), "unchanged", None),
        ("current, CRLF on the first line only", _crlf_on_first_line(current), "unchanged", None),
        ("the 1.3 file, CRLF on every line", _crlf(earlier13), "updated", None),
        ("the 1.4 file, CRLF on every line", _crlf(earlier14), "updated", None),
        (
            "current, a CR inside the second line",
            _cr_inside_second_line(current),
            "manual",
            "edited",
        ),
        ("current, a CR in place of the last LF", _cr_for_last_lf(current), "manual", "edited"),
        ("current, CR CR LF on every line", _cr_cr_lf(current), "manual", "edited"),
        ("current, CRLF on every line, one line added", _crlf(current + _MINE), "manual", "edited"),
        (
            "the 1.3 file, CRLF on every line, one line added",
            _crlf(earlier13 + _MINE),
            "manual",
            "foreign",
        ),
        (
            f"the {other} 1.3 file, CRLF on every line",
            _crlf(golden(f"legacy-1.3-{other}-local.yml").encode()),
            "manual",
            "foreign",
        ),
        (
            "current, CRLF on every line, then a line that is not UTF-8",
            _crlf(current) + b"# \xff\r\n",
            "manual",
            "edited",
        ),
    ]


# Mirrors ci-generation.test.ts "ci ownership: a whole file that is generated text but
# for CRLF line endings is recognized". Recognition reads each CRLF in the file as LF,
# and only that: a lone CR, CR CR LF, an added line or a byte that is not UTF-8 is an
# edit, and is left alone.
@pytest.mark.parametrize(
    ("provider", "before", "action", "reason"),
    [
        pytest.param(provider, before, action, reason, id=f"{provider}: {label}")
        for provider in _WHOLE_FILE
        for label, before, action, reason in _workflow_rows(provider)
    ],
)
def test_ci_whole_file_that_is_generated_text_but_for_crlf_line_endings_is_recognized(
    tmp_path: Path, provider: str, before: bytes, action: str, reason: str | None
) -> None:
    from leji.init_cmd import ensure_ci_workflow

    target = tmp_path / CI_PATH[provider]
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(before)
    r = ensure_ci_workflow(str(tmp_path), provider)
    assert r.action == action
    assert r.reason == reason
    current = golden(f"{provider}-node-fallback.yml").encode()
    assert target.read_bytes() == (current if action == "updated" else before)


# Mirrors ci-generation.test.ts "ci goldens: no text leji generates for a comparison
# holds a carriage return". A file is recognized with each CRLF read as LF, which keeps
# every file recognized today recognized only while no text it is compared with holds a
# CR of its own.
def test_ci_goldens_no_text_leji_generates_for_a_comparison_holds_a_carriage_return(
    tmp_path: Path,
) -> None:
    from leji import LEJI_IGNORE_CONTENT, adopt_layer, render_badge
    from leji.cigen import ci_variants
    from leji.manifest import CONFORMANCE_LEVELS

    texts: list[tuple[str, str]] = [(f"{p}/{k}", body) for p, k, body in ci_variants()]
    # Files are decoded from their bytes: read_text would turn a CRLF or a lone CR into LF.
    texts += [(g.name, g.read_bytes().decode("utf-8")) for g in sorted(GOLDENS.iterdir())]
    texts += [(f"the {level} badge", render_badge(level)) for level in CONFORMANCE_LEVELS]
    texts.append((".leji/.gitignore", LEJI_IGNORE_CONTENT))
    # The archive's own lines, around a vendor file that holds no CR.
    (tmp_path / "CLAUDE.md").write_bytes(b"first rule\nsecond rule\n")
    adopt_layer(str(tmp_path), yes=True)
    archive = tmp_path / "docs" / "governance" / "imported-claude.md"
    texts.append(("the migration doc", archive.read_bytes().decode("utf-8")))
    for what, text in texts:
        assert "\r" not in text, f"{what} holds a carriage return"


# Mirrors ci-generation.test.ts "ci ownership: a manual result names its reason,
# edited or foreign". The marker line is any line that opens with the prefix, at any
# version; the prefix anywhere else on a line, or after leading space, is not one.
def test_ci_marker_line_rule(capsys, tmp_path: Path) -> None:
    layer = _seeded_ci_dir(capsys, tmp_path)
    mine = "      - run: echo mine\n"
    rows: list[tuple[str, str, str]] = []
    for provider in CI_PATH:
        rows.append((provider, golden(f"{provider}-node-fallback.yml") + mine, "edited"))
        rows.append((provider, "name: someone-elses-pipeline\n", "foreign"))
    current = golden("github-node-fallback.yml")
    marker = current.split("\n")[0]
    for text in (
        golden("legacy-1.4-github-node-fallback.yml") + mine,
        "# my note\n" + current,
        ("# my note\n" + current).replace("\n", "\r\n"),
        current.replace(marker, marker.removesuffix(" v2") + " v9"),
        current.replace(marker, "# generated by leji ci (managed)"),
    ):
        rows.append(("github", text, "edited"))
    for text in (
        "name: x # generated by leji ci (managed) v2\n",
        "  # generated by leji ci (managed) v2\nname: x\n",
        golden("legacy-1.3-github-local.yml") + mine,
    ):
        rows.append(("github", text, "foreign"))

    for provider, text, reason in rows:
        code, out, _ = _ci_over(capsys, layer, provider, text, "--json")
        assert code == 0
        j = json.loads(out)
        assert (j["action"], j["reason"]) == ("manual", reason), (provider, text)
        assert (layer / CI_PATH[provider]).read_bytes() == text.encode("utf-8"), "untouched"

    # A 1.3.x file carries no marker, and its registered digest still makes it leji's.
    code, out, _ = _ci_over(
        capsys, layer, "github", golden("legacy-1.3-github-local.yml"), "--json"
    )
    j = json.loads(out)
    assert j["action"] == "updated"
    assert "reason" not in j


# Mirrors run.test.ts "ci --provider azure: dedicated pipeline file + activation
# note (JSON and human), idempotent, byte-exact".
def test_ci_provider_azure(capsys, tmp_path: Path) -> None:
    d1 = _seeded_ci_dir(capsys, tmp_path)
    az = d1 / ".azure-pipelines" / "leji.yml"
    code, out, _ = run(capsys, ["ci", "--root", str(d1), "--provider", "azure", "--json"])
    assert code == 0
    j = json.loads(out)
    assert j["provider"] == "azure"
    assert j["action"] == "created"
    assert j["created"] is True
    assert j["workflow"] == ".azure-pipelines/leji.yml"
    assert "Azure Pipelines does not auto-run" in j["note"]
    assert az.read_text(encoding="utf-8") == golden("azure-node-fallback.yml"), "byte-exact"
    code, out, _ = run(capsys, ["ci", "--root", str(d1), "--provider", "azure", "--json"])
    assert code == 0
    assert json.loads(out)["action"] == "unchanged", "idempotent"
    # a fresh create prints the activation note in human output
    sub = tmp_path / "azure2"
    sub.mkdir()
    main(["init", "--dir", str(sub), "--yes", "--name", "demo"])
    capsys.readouterr()
    code, out, _ = run(capsys, ["ci", "--root", str(sub), "--provider", "azure"])
    assert code == 0
    assert "Wrote" in out and ".azure-pipelines/leji.yml" in out
    assert "Azure Pipelines does not auto-run this file" in out


# Mirrors run.test.ts "ci --provider: invalid value and missing value both fail
# with usage exit 2".
def test_ci_provider_invalid_and_missing(capsys, tmp_path: Path) -> None:
    layer = _seeded_ci_dir(capsys, tmp_path)
    code, _, err = run(capsys, ["ci", "--root", str(layer), "--provider", "bogus"])
    assert code == 2
    assert 'unknown provider "bogus"; expected github, gitlab, circleci, or azure' in err
    code, _, err = run(capsys, ["ci", "--root", str(layer), "--provider"])
    assert code == 2
    assert "--provider requires a value" in err


# Mirrors run.test.ts "ci: refuses to write through a symlink that escapes the root".
def test_ci_symlink_refused(capsys, tmp_path: Path) -> None:
    # GitLab guards before it reads/rewrites: a symlinked target escaping the root
    # is refused outright (no read, no write).
    layer = _seeded_ci_dir(capsys, tmp_path)
    (layer / ".gitlab-ci.yml").symlink_to("/etc/hosts")
    code, _, err = run(capsys, ["ci", "--root", str(layer), "--provider", "gitlab"])
    assert code == 2
    assert "refusing to write through a symlink that escapes the target" in err
    # Every provider guards before touching the target, so a final-file symlink that
    # escapes the root is refused outright (no read, no write), even when it exists.
    for i, (provider, target_rel) in enumerate(
        [
            ("github", ".github/workflows/leji.yml"),
            ("circleci", ".circleci/config.yml"),
            ("azure", ".azure-pipelines/leji.yml"),
        ]
    ):
        sub = tmp_path / f"target-{i}"
        sub.mkdir()
        main(["init", "--dir", str(sub), "--yes", "--name", "demo"])
        capsys.readouterr()
        target = sub / target_rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to("/etc/hosts")
        code, _, err = run(capsys, ["ci", "--root", str(sub), "--provider", provider])
        assert code == 2, provider
        assert "refusing to write through a symlink that escapes the target" in err
    # A symlinked PARENT directory that escapes the root is likewise caught.
    for i, (provider, parent_rel) in enumerate(
        [
            ("github", ".github/workflows"),
            ("circleci", ".circleci"),
            ("azure", ".azure-pipelines"),
        ]
    ):
        sub = tmp_path / f"parent-{i}"
        sub.mkdir()
        main(["init", "--dir", str(sub), "--yes", "--name", "demo"])
        capsys.readouterr()
        parent = sub / parent_rel
        parent.parent.mkdir(parents=True, exist_ok=True)
        parent.symlink_to("/etc")
        code, _, err = run(capsys, ["ci", "--root", str(sub), "--provider", provider])
        assert code == 2, provider
        assert "refusing to write through a symlink that escapes the target" in err


# Mirrors run.test.ts "ci: an unwritable target dir yields a normalized error".
def test_ci_unwritable_target(capsys, tmp_path: Path) -> None:
    # Root bypasses permission bits, so the write would succeed; skip there.
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return
    layer = _seeded_ci_dir(capsys, tmp_path)
    wf = layer / ".github" / "workflows"
    wf.mkdir(parents=True, exist_ok=True)
    wf.chmod(0o555)
    try:
        code, _, err = run(capsys, ["ci", "--root", str(layer), "--provider", "github"])
        assert code == 2
        assert 'cannot write ".github/workflows/leji.yml": permission denied' in err
    finally:
        wf.chmod(0o755)  # restore so the temp tree can be cleaned up


# Mirrors run.test.ts "ci: a write failure after the temp file cleans up".
def test_ci_write_failure_cleans_up(capsys, tmp_path: Path, monkeypatch) -> None:
    layer = _seeded_ci_dir(capsys, tmp_path)
    monkeypatch.setenv("LEJI_TEST_FAIL_RENAME", "1")
    code, _, err = run(capsys, ["ci", "--root", str(layer), "--provider", "github"])
    assert code == 2
    assert 'cannot write ".github/workflows/leji.yml"' in err
    assert "permission denied" not in err
    wf = layer / ".github" / "workflows"
    assert not (wf / "leji.yml").exists()
    assert not (wf / "leji.yml.leji-tmp").exists()


# Mirrors units.test.ts "ci: provider inference from the origin remote".
def test_ci_provider_inference_from_origin_remote() -> None:
    from leji.init_cmd import ci_provider_from_remote

    assert ci_provider_from_remote("git@github.com:acme/app.git") == "github"
    assert ci_provider_from_remote("git@gitlab.com:acme/app.git") == "gitlab"
    assert ci_provider_from_remote("https://gitlab.example.co/acme/app.git") == "gitlab"
    assert ci_provider_from_remote("https://dev.azure.com/acme/app/_git/app") == "azure"
    assert ci_provider_from_remote("https://bitbucket.org/acme/app.git") is None
    assert ci_provider_from_remote(None) is None


# Modes and symlinks are POSIX facts; Windows has neither execute bits nor plain links.
_POSIX_ONLY = pytest.mark.skipif(sys.platform == "win32", reason="POSIX modes and links")


# Mirrors units.test.ts "ci --hooks: managed pre-commit hook is created,
# idempotent, and never clobbers".
def test_ci_hooks_created_idempotent_never_clobbers(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    first = ensure_local_hook(str(tmp_path))
    assert first.action == "created"
    second = ensure_local_hook(str(tmp_path))
    assert second.action == "unchanged"
    hook_path = tmp_path / ".git" / "hooks" / "pre-commit"
    if sys.platform != "win32":
        assert hook_path.stat().st_mode & 0o111, "hook is executable"
    assert hook_path.read_text(encoding="utf-8") == golden("hook-fallback.sh")
    # A hook somebody else wrote keeps every line of its own: the gates go in as one
    # marked block after its #! line, and nothing else is rewritten.
    hook_path.write_bytes(b"#!/bin/sh\necho custom hook\n")
    third = ensure_local_hook(str(tmp_path))
    assert third.action == "updated"
    assert third.managed == "block"
    assert hook_path.read_text(encoding="utf-8") == f"#!/bin/sh\n{BLOCK}\necho custom hook\n"
    assert ensure_local_hook(str(tmp_path)).action == "unchanged", "a merged hook is a fixed point"


def test_ci_hooks_requires_git_repo(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    try:
        ensure_local_hook(str(tmp_path))
    except RuntimeError as e:
        assert str(e) == "not a git repository; hooks need one"
    else:
        raise AssertionError("expected the no-git error")


def _git_init(tmp_path: Path) -> None:
    import subprocess

    subprocess.run(["git", "-C", str(tmp_path), "init", "-q"], check=True)


def _set_hooks_path(tmp_path: Path, value: str) -> None:
    import subprocess

    subprocess.run(["git", "-C", str(tmp_path), "config", "core.hooksPath", value], check=True)


# Mirrors units.test.ts "ci --hooks: husky (.husky/_) merges a managed block ...".
def test_ci_hooks_husky_merges_managed_block(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    _set_hooks_path(tmp_path, ".husky/_")
    husky_pre = tmp_path / ".husky" / "pre-commit"
    husky_pre.parent.mkdir(parents=True)
    husky_pre.write_bytes(b"#!/bin/sh\nnpm test\n")
    r = ensure_local_hook(str(tmp_path))
    assert r.path == ".husky/pre-commit"
    assert r.action == "updated"
    assert r.managed == "block"
    merged = husky_pre.read_text(encoding="utf-8")
    assert "npm test" in merged, "existing husky content untouched"
    assert "# >>> leji hooks (managed) >>>" in merged
    assert "'leji' validate || exit 1" in merged
    assert not (tmp_path / ".git" / "hooks" / "pre-commit").exists()
    assert ensure_local_hook(str(tmp_path)).action == "unchanged", "rerun is idempotent"


_HK_START = "# >>> leji hooks (managed) >>>\n"
_HK_END = "# <<< leji hooks (managed) <<<\n"


def _committed_hook(tmp_path: Path, body: str | bytes, mode: int = 0o755) -> Path:
    """A repository whose committed hooks directory (``core.hooksPath githooks``) already
    holds a pre-commit of its own, with these bytes and this mode."""
    _git_init(tmp_path)
    _set_hooks_path(tmp_path, "githooks")
    hook = tmp_path / "githooks" / "pre-commit"
    hook.parent.mkdir(parents=True, exist_ok=True)
    hook.write_bytes(body if isinstance(body, bytes) else body.encode("latin-1"))
    hook.chmod(mode)
    return hook


# Mirrors ci-generation.test.ts "hook: a start marker with no end marker keeps the lines
# after it".
def test_ci_hooks_stray_start_marker_keeps_the_lines_after_it(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    hook = _committed_hook(tmp_path, f"#!/bin/sh\n{_HK_START}echo mine\n")
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.managed) == ("updated", "block")
    assert hook.read_text(encoding="utf-8") == (
        f"#!/bin/sh\n{golden('husky-fallback.sh')}\n{_HK_START}echo mine\n"
    )
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged"


# Mirrors ci-generation.test.ts "hook: duplicate blocks around a team line keep it".
def test_ci_hooks_duplicate_blocks_keep_the_team_line(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    block = golden("husky-fallback.sh")
    hook = _committed_hook(
        tmp_path, f"#!/bin/sh\n{block}{_HK_START}{golden('husky-pnpm.sh')}echo mine\n{_HK_END}"
    )
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated"
    assert hook.read_text(encoding="utf-8") == f"#!/bin/sh\n{block}echo mine\n{_HK_END}"
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged"


# Mirrors units.test.ts "ci --hooks: husky repo without .husky/pre-commit ...".
def test_ci_hooks_husky_creates_file_when_absent(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    _set_hooks_path(tmp_path, ".husky/_")
    r = ensure_local_hook(str(tmp_path))
    assert r.action == "created"
    assert r.managed == "block"
    husky_pre = tmp_path / ".husky" / "pre-commit"
    body = husky_pre.read_text(encoding="utf-8")
    assert body.startswith("#!/bin/sh\n")
    if sys.platform != "win32":
        assert husky_pre.stat().st_mode & 0o111, "husky hook is executable"
    assert not (tmp_path / ".git" / "hooks" / "pre-commit").exists()


# Mirrors units.test.ts "ci --hooks: a custom core.hooksPath dir ...".
def test_ci_hooks_custom_dir_writes_managed_file(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    _set_hooks_path(tmp_path, "githooks")
    r = ensure_local_hook(str(tmp_path))
    assert r.path == "githooks/pre-commit"
    assert r.action == "created"
    assert r.managed == "file"
    custom = tmp_path / "githooks" / "pre-commit"
    assert "# leji pre-commit (managed)" in custom.read_text(encoding="utf-8")
    assert "'leji' validate || exit 1" in custom.read_text(encoding="utf-8")
    if sys.platform != "win32":
        assert custom.stat().st_mode & 0o111, "custom hook is executable"
    assert not (tmp_path / ".git" / "hooks" / "pre-commit").exists()


# Mirrors units.test.ts "ci --hooks: direct .husky (v8) hook is executable and
# mode-corrected on rerun".
@_POSIX_ONLY
def test_ci_hooks_direct_husky_v8_mode_correction(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    _set_hooks_path(tmp_path, ".husky")
    first = ensure_local_hook(str(tmp_path))
    assert first.action == "created"
    assert first.path == ".husky/pre-commit"
    assert first.managed == "block"
    husky_pre = tmp_path / ".husky" / "pre-commit"
    assert husky_pre.stat().st_mode & 0o111, "created hook is executable"
    assert ensure_local_hook(str(tmp_path)).action == "unchanged"
    husky_pre.chmod(0o644)
    third = ensure_local_hook(str(tmp_path))
    assert third.action == "updated", "mode-only correction is updated"
    assert husky_pre.stat().st_mode & 0o111, "hook re-made executable"


# Mirrors units.test.ts "ci --hooks: a core.hooksPath outside the repo ...".
def test_ci_hooks_path_outside_repo_is_manual(
    tmp_path: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    outside = tmp_path_factory.mktemp("outside")
    _set_hooks_path(tmp_path, str(outside))
    r = ensure_local_hook(str(tmp_path))
    assert r.action == "manual", "an escaping hooks path is never written"
    assert r.managed == "block"
    assert r.reason == "outside-root"
    assert r.path == f"{outside}/pre-commit", "reports the computed target"
    # What is printed is the block, to add where the hooks run, never a whole file.
    assert (r.snippet or "").startswith("# >>> leji hooks (managed) >>>\n")
    assert "#!/bin/sh" not in (r.snippet or ""), "no #! line in the block"
    assert "'leji' validate || exit 1" in (r.snippet or "")
    assert not (outside / "pre-commit").exists(), "nothing written outside the repo"
    assert not (tmp_path / ".git" / "hooks" / "pre-commit").exists()


# Mirrors units.test.ts "ci --hooks: a byte-current .git/hooks/pre-commit that lost
# its exec bit is mode-corrected".
@_POSIX_ONLY
def test_ci_hooks_standalone_mode_correction(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    assert ensure_local_hook(str(tmp_path)).action == "created"
    hook_path = tmp_path / ".git" / "hooks" / "pre-commit"
    assert hook_path.stat().st_mode & 0o111, "created hook is executable"
    assert ensure_local_hook(str(tmp_path)).action == "unchanged"
    hook_path.chmod(0o644)
    third = ensure_local_hook(str(tmp_path))
    assert third.action == "updated", "mode-only correction is updated"
    assert hook_path.stat().st_mode & 0o111, "hook re-made executable"


# Mirrors units.test.ts "ci --hooks: a relative out-of-root core.hooksPath reports a
# normalized target".
def test_ci_hooks_relative_out_of_root_normalized(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    _set_hooks_path(tmp_path, "../sibling-ext/.husky/_")
    r = ensure_local_hook(str(tmp_path))
    assert r.action == "manual"
    assert r.reason == "outside-root"
    assert r.managed == "block"
    want = f"{tmp_path.parent}/sibling-ext/.husky/pre-commit"
    assert r.path == want, "the reported target is lexically normalized (no ..)"
    assert ".." not in r.path


# --- ci --hooks: a pre-commit that already exists -------------------------------
# Mirrors the same group in units.test.ts.


def _perm_bits(path: Path) -> int:
    """The permission bits: the part of a hook's mode the merge promises to keep."""
    return path.stat().st_mode & 0o777


def test_ci_hooks_committed_dir_own_pre_commit_gets_the_block_after_its_shebang(
    tmp_path: Path,
) -> None:
    from leji.init_cmd import ensure_local_hook, hook_status

    hook = _committed_hook(tmp_path, "#!/bin/sh\necho mine\n")
    assert hook_status(str(tmp_path), ["leji"]).state == "foreign"
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.managed, r.path, r.reason) == (
        "updated",
        "block",
        "githooks/pre-commit",
        None,
    )
    assert hook.read_text(encoding="utf-8") == f"#!/bin/sh\n{BLOCK}\necho mine\n"
    status = hook_status(str(tmp_path), ["leji"])
    assert (status.state, status.managed) == ("current", "block")
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged"


def _own_checks(root: Path) -> tuple[str, str, str, str | None]:
    """What `leji ci --hooks` answers for the committed hook at ``root``."""
    from leji.init_cmd import ensure_local_hook

    r = ensure_local_hook(str(root), ["leji"])
    return r.path, r.action, r.managed, r.reason


# The answer for a hook that runs both checks from its own lines.
_OWN_CHECKS = ("githooks/pre-commit", "unchanged", "none", "runs-checks")


def test_ci_hooks_hook_detect_corpus_reads_as_its_table_says(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook, hook_status

    corpus = REPO_ROOT / "fixtures" / "hook-detect"
    cases = json.loads((corpus / "cases.json").read_text(encoding="utf-8"))
    assert sorted(cases) == sorted(p.name for p in corpus.glob("*.sh")), "the table names each hook"
    hook = _committed_hook(tmp_path, "")
    for name, runs_checks in cases.items():
        own = (corpus / name).read_bytes()
        hook.write_bytes(own)
        status = hook_status(str(tmp_path), ["leji"])
        if runs_checks:
            assert (status.state, status.managed) == ("current", "none"), name
            for _ in range(2):
                assert _own_checks(tmp_path) == _OWN_CHECKS, name
                assert hook.read_bytes() == own, name
        else:
            assert (status.state, status.managed) == ("foreign", "block"), name
            assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated", name
            first = own.index(b"\n") + 1
            assert hook.read_bytes() == own[:first] + f"{BLOCK}\n".encode() + own[first:], name


def test_ci_hooks_check_lines_of_every_generated_hook_are_read_as_running_the_checks(
    tmp_path: Path,
) -> None:
    hook = _committed_hook(tmp_path, "")
    goldens = sorted(GOLDENS.glob("hook-*.sh"))
    assert goldens
    for path in goldens:
        # Without its marker line the hook is no longer leji's own file, so its lines are
        # asked.
        hook.write_bytes(path.read_bytes().replace(b"# leji pre-commit (managed)\n", b""))
        assert _own_checks(tmp_path) == _OWN_CHECKS, path.name


def test_ci_hooks_loose_copies_beside_the_block_leave_the_block_managed(tmp_path: Path) -> None:
    from leji.init_cmd import hook_status

    own = "leji validate || exit 1\nleji index --check || exit 1\n"
    hook = _committed_hook(tmp_path, f"#!/bin/sh\n{golden('husky-pnpm.sh')}\n{own}")
    status = hook_status(str(tmp_path), ["leji"])
    assert (status.state, status.managed) == ("current", "block")
    assert _own_checks(tmp_path) == ("githooks/pre-commit", "updated", "block", None), "refreshed"
    assert hook.read_text(encoding="utf-8") == f"#!/bin/sh\n{BLOCK}\n{own}"
    assert _own_checks(tmp_path) == ("githooks/pre-commit", "unchanged", "block", None)


@_POSIX_ONLY
def test_ci_hooks_hook_linked_into_the_leji_tree_is_manual(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook, hook_status

    hook = _committed_hook(tmp_path, "")
    target = tmp_path / ".leji" / "work" / "pre-commit"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"#!/bin/sh\nleji validate\nleji index --check\n")
    target.chmod(0o755)
    hook.unlink()
    hook.symlink_to("../.leji/work/pre-commit")
    assert hook_status(str(tmp_path), ["leji"]).state == "foreign"
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "manual"


def test_ci_hooks_stale_block_replaced_where_it_stands(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    hook = _committed_hook(
        tmp_path, f"#!/bin/sh\necho before\n{golden('husky-pnpm.sh')}echo after\n"
    )
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated"
    assert hook.read_text(encoding="utf-8") == f"#!/bin/sh\necho before\n{BLOCK}echo after\n"
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged"


def test_ci_hooks_block_at_the_end_replaced_in_place_never_moved(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    hook = _committed_hook(tmp_path, f"#!/bin/sh\necho mine\n\n{golden('husky-pnpm.sh')}")
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated"
    assert hook.read_text(encoding="utf-8") == f"#!/bin/sh\necho mine\n\n{BLOCK}"
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged"


def test_ci_hooks_block_placement_follows_the_first_line(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    hook = _committed_hook(tmp_path, "")
    cases = [
        ("no final newline", "#!/bin/sh\necho mine", f"#!/bin/sh\n{BLOCK}\necho mine"),
        ("CRLF lines", "#!/bin/sh\r\necho mine\r\n", f"#!/bin/sh\r\n{BLOCK}\necho mine\r\n"),
        ("no #! line", "echo mine\n", f"{BLOCK}\necho mine\n"),
        ("an empty hook", "", BLOCK),
        ("a #! line and nothing after it", "#!/bin/sh\n", f"#!/bin/sh\n{BLOCK}"),
        ("a #! line with no line feed", "#!/bin/sh", f"#!/bin/sh\n{BLOCK}"),
        (
            "a blank line after the #! line",
            "#!/bin/sh\n\necho mine\n",
            f"#!/bin/sh\n{BLOCK}\n\necho mine\n",
        ),
    ]
    for label, before, expected in cases:
        hook.write_bytes(before.encode())
        assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated", label
        assert hook.read_bytes() == expected.encode(), label
        assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged", label


@_POSIX_ONLY
def test_ci_hooks_merged_hook_keeps_permission_bits(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    hook = _committed_hook(tmp_path, "")
    for before, expected in [
        (0o700, 0o700),
        (0o750, 0o750),
        (0o744, 0o744),
        (0o755, 0o755),
        (0o644, 0o755),
        (0o600, 0o700),
        (0o640, 0o750),
    ]:
        hook.write_bytes(b"#!/bin/sh\necho mine\n")
        hook.chmod(before)
        assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated", oct(before)
        assert _perm_bits(hook) == expected, oct(before)
    # A merged hook that lost its execute bit is a mode-only correction, reported updated.
    hook.write_bytes(f"#!/bin/sh\n{BLOCK}\necho mine\n".encode())
    hook.chmod(0o644)
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated"
    assert _perm_bits(hook) == 0o755
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged"


@_POSIX_ONLY
def test_ci_hooks_set_user_id_hook_keeps_permission_bits(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    # Only the permission bits are compared: whether the system clears set-user-id or
    # set-group-id on a write is its own rule, and differs between kernels.
    hook = _committed_hook(tmp_path, "")
    target = tmp_path / "scripts" / "pre-commit.sh"
    target.parent.mkdir(parents=True)
    for before, expected in [(0o4644, 0o755), (0o4700, 0o700)]:
        label = oct(before)
        hook.unlink(missing_ok=True)
        hook.write_bytes(b"#!/bin/sh\necho mine\n")
        hook.chmod(before)
        assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated", label
        assert _perm_bits(hook) == expected, f"{label} directly"
        hook.unlink()
        target.write_bytes(b"#!/bin/sh\necho mine\n")
        target.chmod(before)
        hook.symlink_to("../scripts/pre-commit.sh")
        assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated", label
        assert hook.is_symlink(), "the link stays a link"
        assert target.read_text(encoding="utf-8") == f"#!/bin/sh\n{BLOCK}\necho mine\n"
        assert _perm_bits(target) == expected, f"{label} through a symlink"


@_POSIX_ONLY
def test_ci_hooks_direct_husky_hook_already_executable_keeps_its_mode(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    _set_hooks_path(tmp_path, ".husky")
    husky_pre = tmp_path / ".husky" / "pre-commit"
    husky_pre.parent.mkdir(parents=True)
    husky_pre.write_bytes(b"#!/bin/sh\nnpm test\n")
    husky_pre.chmod(0o700)
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated"
    assert husky_pre.read_text(encoding="utf-8") == f"#!/bin/sh\nnpm test\n\n{BLOCK}"
    assert _perm_bits(husky_pre) == 0o700


def test_ci_hooks_byte_that_is_not_utf8_is_kept(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    own = b"#!/bin/sh\necho caf\xe9\n"
    hook = _committed_hook(tmp_path, own)
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated"
    assert hook.read_bytes() == f"#!/bin/sh\n{BLOCK}\n".encode() + own[len(b"#!/bin/sh\n") :]
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged"


def test_ci_hooks_standalone_marker_off_the_second_line_is_not_ownership(
    tmp_path: Path,
) -> None:
    from leji.init_cmd import ensure_local_hook, hook_status

    own = "echo mine\n# leji pre-commit (managed)\necho more\n"
    hook = _committed_hook(tmp_path, f"#!/bin/sh\n{own}")
    assert hook_status(str(tmp_path), ["leji"]).state == "foreign"
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.managed) == ("updated", "block")
    assert hook.read_text(encoding="utf-8") == f"#!/bin/sh\n{BLOCK}\n{own}", "nothing rewritten"


def test_ci_hooks_crlf_standalone_is_still_refreshed_whole(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook, hook_status

    _git_init(tmp_path)
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "created"
    hook = tmp_path / ".git" / "hooks" / "pre-commit"
    hook.write_bytes(golden("hook-fallback.sh").replace("\n", "\r\n").encode())
    assert hook_status(str(tmp_path), ["leji"]).state == "current"
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.managed) == ("updated", "file")
    assert hook.read_text(encoding="utf-8") == golden("hook-fallback.sh")


@_POSIX_ONLY
def test_ci_hooks_stale_standalone_at_0644_rewritten_and_executable_in_one_run(
    tmp_path: Path,
) -> None:
    from leji.init_cmd import ensure_local_hook

    _git_init(tmp_path)
    hook = tmp_path / ".git" / "hooks" / "pre-commit"
    hook.parent.mkdir(parents=True, exist_ok=True)
    hook.write_bytes(b"#!/bin/sh\n# leji pre-commit (managed)\necho old gates\n")
    hook.chmod(0o644)
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.managed) == ("updated", "file")
    assert hook.read_text(encoding="utf-8") == golden("hook-fallback.sh")
    assert _perm_bits(hook) == 0o755
    assert ensure_local_hook(str(tmp_path), ["leji"]).action == "unchanged"


@_POSIX_ONLY
def test_ci_hooks_symlinked_hook_inside_merged_into_target_outside_manual(
    tmp_path: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    from leji.init_cmd import ensure_local_hook

    hook = _committed_hook(tmp_path, "")
    hook.unlink()
    target = tmp_path / "scripts" / "pre-commit.sh"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"#!/bin/sh\necho mine\n")
    target.chmod(0o644)
    hook.symlink_to("../scripts/pre-commit.sh")
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.managed) == ("updated", "block")
    assert hook.is_symlink(), "the link stays a link"
    assert target.read_text(encoding="utf-8") == f"#!/bin/sh\n{BLOCK}\necho mine\n"
    assert _perm_bits(target) == 0o755, "the target gets the execute bits"

    outside = tmp_path_factory.mktemp("hook-link-out") / "pre-commit"
    outside.write_bytes(b"#!/bin/sh\necho theirs\n")
    hook.unlink()
    hook.symlink_to(outside)
    out = ensure_local_hook(str(tmp_path), ["leji"])
    assert (out.action, out.reason, out.managed, out.snippet) == (
        "manual",
        "outside-root",
        "block",
        BLOCK,
    )
    assert outside.read_bytes() == b"#!/bin/sh\necho theirs\n", "nothing written outside"


@_POSIX_ONLY
def test_ci_hooks_python_hook_left_byte_for_byte_manual(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    own = '#!/usr/bin/env python3\nprint("mine")\n'
    hook = _committed_hook(tmp_path, own)
    mode_before = hook.stat().st_mode
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.reason, r.interpreter, r.managed, r.path, r.snippet) == (
        "manual",
        "non-shell-hook",
        "python3",
        "block",
        "githooks/pre-commit",
        BLOCK,
    )
    assert hook.read_text(encoding="utf-8") == own
    assert hook.stat().st_mode == mode_before, "its mode is not touched"
    # Through a symlink inside the repository, the target's first line decides.
    script = tmp_path / "scripts" / "hook.py"
    script.parent.mkdir(parents=True)
    script.write_bytes(own.encode())
    hook.unlink()
    hook.symlink_to("../scripts/hook.py")
    linked = ensure_local_hook(str(tmp_path), ["leji"])
    assert (linked.action, linked.reason, linked.interpreter) == (
        "manual",
        "non-shell-hook",
        "python3",
    )
    assert script.read_text(encoding="utf-8") == own


def test_ci_hooks_python_hook_carrying_both_markers_is_never_written(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    own = f'#!/usr/bin/env python3\n{BLOCK}print("mine")\n'
    hook = _committed_hook(tmp_path, own)
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.reason, r.interpreter, r.snippet) == (
        "manual",
        "non-shell-hook",
        "python3",
        BLOCK,
    )
    assert hook.read_text(encoding="utf-8") == own


def test_ci_hooks_binary_hook_is_manual_with_an_empty_interpreter(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    own = bytes([0x7F, 0x45, 0x4C, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00])
    hook = _committed_hook(tmp_path, own)
    r = ensure_local_hook(str(tmp_path), ["leji"])
    assert (r.action, r.reason, r.interpreter, r.snippet) == (
        "manual",
        "non-shell-hook",
        "",
        BLOCK,
    )
    assert hook.read_bytes() == own


def test_ci_hooks_which_first_lines_get_the_block(tmp_path: Path) -> None:
    from leji.init_cmd import ensure_local_hook

    # Each hook's bytes, one character per byte, and the interpreter reported, or None
    # where the hook is a shell script and gets the block.
    cases: list[tuple[str, str | None]] = [
        ("#!/bin/sh\n", None),
        ("#!/bin/bash\n", None),
        ("#!/usr/bin/env bash\n", None),
        ("#!/usr/bin/env -S bash -e\n", "env -S bash -e"),
        ("#! /bin/sh\n", None),
        ("#!/bin/sh -e\n", None),
        ("#!/usr/local/bin/zsh\n", None),
        ("#!/bin/dash\n", None),
        ("#!/bin/ksh\n", None),
        ("#!/usr/bin/env python3\n", "python3"),
        ("#!/usr/bin/env node\n", "node"),
        ("#!/usr/bin/python3\n", "python3"),
        ("#!/usr/bin/env -i bash\n", None),
        ("#!/usr/bin/env FOO=1 sh\n", None),
        ("#!/usr/bin/env -u FOO bash\n", "env -u FOO bash"),
        ("#!/usr/bin/env\n", "env"),
        ("#!/usr/bin/env -S\n", "env -S"),
        ("#!\n", None),
        ("#!/bin/sh\r\nnpm test\r\n", None),
        ("#!/usr/bin/env python3\r\n", "python3"),
        ("echo hi\n", None),
        ("", None),
        ("\x7fELF\x02\x01\x01\x00rest", ""),
        ("#!/bin/bash5\n", "bash5"),
        ("#!/bin/SH\n", "SH"),
        ("#!\t/bin/sh\n", None),
        ("#!/usr/bin/env\tbash\n", None),
        ("#!/bin/ash\n", "ash"),
        ("#!/bin/mksh\n", "mksh"),
        ("#!/usr/bin/env pwsh\n", "pwsh"),
        ("#!/usr/bin/perl -w\n", "perl"),
        ("\xef\xbb\xbf#!/bin/sh\n", None),
        ("#!/opt/b\xe9/py\xe9\n", "py?"),
        ("#!/bin/", "/bin/"),
        ("#!/bin/sh", None),
        ("#!/usr/bin/env - sh\n", None),
        ("#!/usr/bin/env -i - bash\n", None),
        ("#!/usr/bin/env -i -i zsh\n", None),
        ("#!/usr/bin/env FOO=1 BAR=2 dash\n", None),
        ("#!/usr/bin/env -i FOO=1 ksh\n", None),
        ("#!/usr/bin/env - FOO=1 sh\n", None),
        ("#!/usr/bin/env /bin/sh\n", None),
        ("#!/usr/bin/env -i python3\n", "python3"),
        ("#!/usr/bin/env FOO=1 -i sh\n", "env FOO=1 -i sh"),
        ("#!/usr/bin/env - -i sh\n", "env - -i sh"),
        ("#!/usr/bin/env =x sh\n", "=x"),
        ("#!/usr/bin/env -i\n", "env -i"),
        ("#!/usr/bin/env FOO=1\n", "env FOO=1"),
        ("#!/usr/bin/env -S b\xe9sh\n", "env -S b?sh"),
        ("#!/usr/bin/env -Sbash -e\n", "env -Sbash -e"),
    ]
    # A shell named as the argument of an `env` option is never read as the interpreter:
    # every such line is refused, reported as `env` and every word after it.
    shells = ["sh", "bash", "dash", "ksh", "zsh"]
    options = ["-u", "-C", "-P", "-S", "-a", "--unset", "--chdir", "--split-string", "--argv0"]
    option_lines = [f"#!/usr/bin/env {opt} {sh} python3" for opt in options for sh in shells]
    for sh in shells:
        option_lines += [
            f"#!/usr/bin/env -S -u {sh} python3",
            f"#!/usr/bin/env -i -u {sh} python3",
            f"#!/usr/bin/env -iu {sh} python3",
            f"#!/usr/bin/env -u{sh} python3",
            f"#!/usr/bin/env --unset={sh} python3",
            f"#!/usr/bin/env - -u {sh} python3",
            f"#!/usr/bin/env FOO=1 -u {sh} python3",
            f"#!/usr/bin/env -v -u {sh} python3",
            f"#!/usr/bin/env -- {sh}",
            f"#!/usr/bin/env -0 {sh}",
        ]
    cases += [(f"{line}\n", "env " + line[len("#!/usr/bin/env ") :]) for line in option_lines]
    assert len(cases) == 145
    hook = _committed_hook(tmp_path, "")
    for text, interpreter in cases:
        label = repr(text.split("\n")[0])
        data = text.encode("latin-1")
        hook.write_bytes(data)
        r = ensure_local_hook(str(tmp_path), ["leji"])
        if interpreter is None:
            assert (r.action, r.managed) == ("updated", "block"), label
        else:
            assert (r.action, r.reason, r.interpreter) == (
                "manual",
                "non-shell-hook",
                interpreter,
            ), label
            assert hook.read_bytes() == data, f"{label} is left byte for byte"


@pytest.mark.skipif(shutil.which("sh") is None, reason="needs sh")
def test_ci_hooks_gates_run_first_and_a_failing_check_still_fails(
    tmp_path: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    import subprocess

    from leji.init_cmd import ensure_local_hook

    # The block runs the plain `leji` on PATH, so that PATH is this test's: a stub ahead
    # of everything else, logging its arguments and exiting as told. A hook's exit
    # status is the commit's verdict.
    bin_dir = tmp_path_factory.mktemp("hook-stub")
    log = bin_dir / "calls.log"
    stub = bin_dir / "leji"
    stub.write_bytes(b'#!/bin/sh\necho "$*" >> "$STUB_LOG"\nexit "$STUB_EXIT"\n')
    stub.chmod(0o755)
    hook = _committed_hook(tmp_path, "")

    def merged_hook(own: str) -> None:
        hook.write_bytes(own.encode())
        assert ensure_local_hook(str(tmp_path), ["leji"]).action == "updated", own

    def run_hook(stub_exit: int) -> tuple[int, list[str]]:
        log.write_text("", encoding="utf-8")
        env = {
            **os.environ,
            "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
            "STUB_LOG": str(log),
            "STUB_EXIT": str(stub_exit),
        }
        done = subprocess.run(
            ["sh", str(hook)], cwd=str(tmp_path), env=env, capture_output=True, check=False
        )
        calls = [line for line in log.read_text(encoding="utf-8").split("\n") if line != ""]
        return done.returncode, calls

    # Both gates pass, and the hook's own failing check still fails it.
    merged_hook("#!/bin/sh\nfalse\n")
    status, calls = run_hook(0)
    assert status != 0, "a failing check still fails the hook"
    assert calls == ["validate", "index --check"]
    # A hook that ends in `exit 0` does not hide the gates behind it.
    merged_hook("#!/bin/sh\necho mine\nexit 0\n")
    status, calls = run_hook(1)
    assert status != 0, "a failing gate fails the hook"
    assert calls == ["validate"], "the first failing gate stops it"
    status, calls = run_hook(0)
    assert status == 0
    assert calls == ["validate", "index --check"]
    # `exec` hands the process over, so the gates have to have run before it.
    merged_hook("#!/bin/sh\nexec sh -c 'exit 0'\n")
    status, calls = run_hook(1)
    assert status != 0
    assert calls == ["validate"]


# Mirrors units.test.ts "ci: local-first CI variant ..." / "ci: npx @1 fallback ...".
def test_ci_job_follows_the_repository_manager(capsys, tmp_path: Path) -> None:
    """The generated job installs with the manager the repository actually uses, and
    declaring without a lockfile is not enough."""
    pnpm = _seeded_ci_dir(capsys, tmp_path / "pnpm")
    (pnpm / "package.json").write_text(
        '{"devDependencies":{"@leji-org/leji":"^1.3.0"}}', encoding="utf-8"
    )
    (pnpm / "pnpm-lock.yaml").write_text("lockfileVersion: 9\n", encoding="utf-8")
    run(capsys, ["ci", "--root", str(pnpm), "--provider", "github"])
    wf = (pnpm / ".github" / "workflows" / "leji.yml").read_text(encoding="utf-8")
    assert "npm ci" not in wf, "no npm ci in a pnpm repository"
    assert "- run: corepack enable && pnpm install --frozen-lockfile" in wf
    assert "- run: pnpm exec leji validate" in wf
    assert "npx -y @leji-org/leji@1" not in wf, "declared + locked is never the fallback"

    unlocked = _seeded_ci_dir(capsys, tmp_path / "unlocked")
    (unlocked / "package.json").write_text(
        '{"devDependencies":{"@leji-org/leji":"^1.3.0"}}', encoding="utf-8"
    )
    run(capsys, ["ci", "--root", str(unlocked), "--provider", "github"])
    fallback = (unlocked / ".github" / "workflows" / "leji.yml").read_text(encoding="utf-8")
    assert "npx -y @leji-org/leji@1 validate" in fallback


def test_node_declaration_through_the_detector(tmp_path: Path) -> None:
    """The declaration rules, reached only through the detector: the direct
    package.json read this port used to carry is gone."""
    from leji.ecosystem import detect_ecosystem

    def declared(pkg: str, name: str) -> bool:
        root = tmp_path / name
        root.mkdir()
        (root / "package.json").write_text(pkg, encoding="utf-8")
        (root / "package-lock.json").write_text("", encoding="utf-8")
        report = detect_ecosystem(str(root))
        assert report.selected is not None
        return report.selected.direct_declared

    assert not declared("{}", "empty")
    assert declared('{"devDependencies":{"@leji-org/leji":"^1.3.0"}}', "dev")
    assert declared('\ufeff{"dependencies":{"@leji-org/leji":"1.3.0"}}', "bom")
    assert not declared('{"dependencies":["@leji-org/leji"]}', "array")
    for i, bad in enumerate(["{ not json", '{"dependencies":{"@leji-org/leji":NaN}}']):
        root = tmp_path / f"bad{i}"
        root.mkdir()
        (root / "package.json").write_text(bad, encoding="utf-8")
        (root / "package-lock.json").write_text("", encoding="utf-8")
        assert detect_ecosystem(str(root)).reason == "unreadable-manifest"


def test_ci_dangling_target_is_refused_never_written_through(capsys, tmp_path: Path) -> None:
    # Every arm decided presence with an existence check, which follows symlinks: a
    # dangling workflow link read as absent and the create landed at the link's
    # destination, a name inside the repository the tool never planned. The verified
    # read refuses the standing entry instead, in the same words an escaping target gets.
    for i, (provider, target_rel) in enumerate(
        [
            ("github", ".github/workflows/leji.yml"),
            ("gitlab", ".gitlab-ci.yml"),
            ("circleci", ".circleci/config.yml"),
            ("azure", ".azure-pipelines/leji.yml"),
        ]
    ):
        layer = _seeded_ci_dir(capsys, tmp_path / f"dangling-{i}")
        target = layer / target_rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to("never-created.yml")
        code, _, err = run(capsys, ["ci", "--root", str(layer), "--provider", provider])
        assert code == 2, f"{provider}: dangling target refused"
        assert "refusing to write through a symlink that escapes the target" in err
        assert not (target.parent / "never-created.yml").exists(), (
            f"{provider}: the dangling link's destination is never created"
        )
        assert target.is_symlink(), f"{provider}: the planted link is left exactly as it was"


def test_ci_gitlab_refuses_a_standing_entry_that_is_not_a_regular_file(
    capsys, tmp_path: Path
) -> None:
    # The merge reads the bytes it is about to rewrite through the verified read, so a
    # target that is not a regular file is the same hard refusal a write to it would be,
    # reported in the SDK's own words rather than as an OS read error.
    layer = _seeded_ci_dir(capsys, tmp_path)
    (layer / "inside-dir").mkdir()
    (layer / ".gitlab-ci.yml").symlink_to(layer / "inside-dir")
    code, _, err = run(capsys, ["ci", "--root", str(layer), "--provider", "gitlab"])
    assert code == 2
    assert "refusing to write through a symlink that escapes the target" in err
