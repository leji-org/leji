"""CLI-level tests mirroring packages/sdk/test/cli.test.ts."""

import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest
from helpers.copytree import copy_tree
from test_doctor import _stubs

from leji.cli import main
from leji.frontmatter import parse_frontmatter
from leji.schemas import display_version, load_cli_spec

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = REPO_ROOT / "examples" / "monorepo"
FIXTURES = REPO_ROOT / "fixtures"


def _snapshot(d: Path) -> dict[str, str]:
    """Content hash of every file under d (excluding .git): relpath -> sha256."""
    out: dict[str, str] = {}
    for p in sorted(d.rglob("*")):
        if ".git" in p.parts or not p.is_file():
            continue
        out[str(p.relative_to(d))] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def run_cli(capsys, argv: list[str]) -> tuple[int, str, str]:
    code = main(argv)
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def test_version_prints_sdk_version() -> None:
    result = subprocess.run(
        [sys.executable, "-m", "leji.cli", "--version"], capture_output=True, text=True, check=False
    )
    assert result.returncode == 0
    assert result.stdout.strip() == display_version()


def test_version_flag_aliases(capsys) -> None:
    expected_code, expected_out, _ = run_cli(capsys, ["--version"])
    code, out, _ = run_cli(capsys, ["-v"])
    assert code == expected_code == 0
    assert out == expected_out
    # -V was removed (no --verbose to guard against); it is no longer a version flag.
    code, _, _ = run_cli(capsys, ["-V"])
    assert code == 2


def test_v_flag_short_circuits_command(capsys, tmp_path) -> None:
    # `init -v` prints the version and must not scaffold (no side effects).
    code, out, _ = run_cli(capsys, ["init", "--dir", str(tmp_path), "-v"])
    assert code == 0
    assert out.strip() == display_version()
    assert not (tmp_path / "leji.json").exists()


def test_index_auto_seeds_changelog_when_indexed(capsys, tmp_path) -> None:
    run_cli(capsys, ["init", "--dir", str(tmp_path), "--yes", "--name", "demo-context"])
    cl = tmp_path / "docs" / "context-changelog.json"
    assert not cl.exists()  # core init writes no changelog
    mp = tmp_path / "leji.json"
    mp.write_text(mp.read_text().replace('"claimedLevel": "core"', '"claimedLevel": "indexed"'))
    code, out, _ = run_cli(capsys, ["index", "--root", str(tmp_path), "--json"])
    assert code == 0
    assert json.loads(out)["changelog"] == "docs/context-changelog.json"
    assert cl.exists()
    # A second run must not re-seed (never overwrites an existing changelog).
    _, out2, _ = run_cli(capsys, ["index", "--root", str(tmp_path), "--json"])
    assert "changelog" not in json.loads(out2)


def test_index_does_not_seed_changelog_on_core_layer(capsys, tmp_path) -> None:
    run_cli(capsys, ["init", "--dir", str(tmp_path), "--yes", "--name", "demo-context"])
    _, out, _ = run_cli(capsys, ["index", "--root", str(tmp_path), "--json"])
    assert "changelog" not in json.loads(out)
    assert not (tmp_path / "docs" / "context-changelog.json").exists()


def test_index_refuses_symlinked_ancestor_escape(capsys, tmp_path) -> None:
    # writeIndex must refuse to write through a symlinked ancestor that escapes
    # the layer root (the H1 fix).
    outside = tmp_path / "outside"
    outside.mkdir()
    layer = tmp_path / "layer"
    layer.mkdir()
    run_cli(capsys, ["init", "--dir", str(layer), "--yes", "--level", "indexed", "--name", "demo"])
    (layer / "docs" / "evil").symlink_to(outside, target_is_directory=True)
    mp = layer / "leji.json"
    manifest = json.loads(mp.read_text())
    machine = manifest.get("machine") or {}
    machine["indexPath"] = "docs/evil/context-index.json"
    manifest["machine"] = machine
    mp.write_text(json.dumps(manifest, indent=2) + "\n")
    code, out, err = run_cli(capsys, ["index", "--root", str(layer), "--json"])
    assert code == 1, out + err
    assert "resolves outside the layer root" in (out + err)
    assert not (outside / "context-index.json").exists()


def test_no_command_shows_usage_exits_2(capsys) -> None:
    code, out, _ = run_cli(capsys, [])
    assert code == 2
    assert "usage" in out.lower()


def test_unknown_command_exits_2(capsys) -> None:
    # Mirrors the Node CLI: the cli.json usage is printed to stderr (not argparse's).
    code, _, err = run_cli(capsys, ["frobnicate"])
    assert code == 2
    assert 'unknown command "frobnicate"' in err
    assert "Usage: leji <command> [options]" in err


def test_unknown_flag_exits_2() -> None:
    # A flag not declared for the command is a usage error (exit 2), rejected by
    # the cli.json-driven allowed-flags path (parity with Node/Go).
    assert main(["validate", "--frobnicate"]) == 2


def test_validate_json_emits_stable_shape(capsys) -> None:
    code, out, _ = run_cli(
        capsys, ["validate", "--root", str(FIXTURES / "invalid-bad-decision"), "--json"]
    )
    assert code == 1
    payload = json.loads(out)
    assert payload["command"] == "validate"
    assert payload["ok"] is False
    assert payload["summary"]["errors"] == 2
    for f in payload["findings"]:
        assert f["rule"] and f["severity"] and f["message"]


def test_index_check_json_reports_staleness(capsys) -> None:
    code, out, _ = run_cli(
        capsys, ["index", "--check", "--root", str(FIXTURES / "invalid-stale-index"), "--json"]
    )
    assert code == 1
    assert json.loads(out)["stale"] is True


def test_changelog_without_subcommand_exits_2(capsys) -> None:
    code, _, err = run_cli(capsys, ["changelog"])
    assert code == 2
    assert "usage" in err.lower()


def test_changelog_compact_without_flags_exits_2(capsys) -> None:
    code, _, err = run_cli(capsys, ["changelog", "compact", "--root", str(EXAMPLE)])
    assert code == 2
    assert "changelog compact requires --keep or --before" in err


def test_changelog_compact_keep_folds_oldest_and_reports_counts(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    source = json.loads((EXAMPLE / "docs" / "context-changelog.json").read_text())
    n = len(source["entries"])
    assert n >= 2, f"the example changelog needs at least 2 entries, has {n}"
    code, out, _ = run_cli(
        capsys, ["changelog", "compact", "--keep", "1", "--root", str(layer), "--json"]
    )
    assert code == 0, out
    payload = json.loads(out)
    assert payload["folded"] == n - 1  # keep newest 1
    assert payload["kept"] == 2  # 1 survivor + the compaction entry
    log = json.loads((layer / "docs" / "context-changelog.json").read_text())
    assert log["entries"][-1]["type"] == "compaction"


def test_changelog_check_strict_makes_unverifiable_error(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    code, out, _ = run_cli(capsys, ["changelog", "check", "--root", str(layer)])
    assert code == 0
    assert "changelog-unverifiable" in out
    code, _, _ = run_cli(capsys, ["changelog", "check", "--root", str(layer), "--strict"])
    assert code == 1


def test_freshness_json_carries_lists(capsys, monkeypatch) -> None:
    import datetime as dt
    from types import SimpleNamespace

    # The example declares a fixed review date, so the clock is pinned to a day well before it.
    pinned = dt.datetime(2026, 6, 1, tzinfo=dt.timezone.utc)

    class PinnedDatetime(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            return pinned

    monkeypatch.setattr(
        "leji.freshness.dt",
        SimpleNamespace(datetime=PinnedDatetime, timezone=dt.timezone, timedelta=dt.timedelta),
    )
    code, out, _ = run_cli(capsys, ["freshness", "--root", str(EXAMPLE), "--json"])
    assert code == 0
    payload = json.loads(out)
    assert payload["declared"] == 1
    assert payload["expired"] == []
    assert payload["upcoming"] == []


def test_rejects_undeclared_flags() -> None:
    # Per-command flag surface from cli.json: a flag not declared for the command is
    # a usage error (exit 2), rejected by the cli.json-driven allowed-flags path.
    for argv in (
        ["validate", "--strict"],
        ["validate", "--check"],
        ["validate", "--open"],
        ["conformance", "--strict"],
        ["index", "--open"],
    ):
        assert main([*argv, "--root", str(EXAMPLE)]) == 2


def test_separator_only_valid_on_start(capsys, tmp_path) -> None:
    # `--` is declared on `start` only. It used to be accepted everywhere and
    # silently swallowed what followed, so `leji validate -- --bogus` exited 0: a
    # typo'd flag passed as a clean validate.
    for argv in (
        ["validate", "--", "--bogus"],
        ["index", "--", "--bogus"],
        ["conformance", "--", "--bogus"],
        ["view", "--", "--bogus"],
    ):
        code, _, err = run_cli(capsys, [*argv, "--root", str(EXAMPLE)])
        assert code == 2, argv
        assert "-- is not valid for" in err, argv
    # start declares it (`-- <host flags…>`), so the pass-through still parses.
    assert run_cli(capsys, ["start", "--root", str(tmp_path), "--", "--chrome"])[0] != 2


def test_globals_are_accepted_before_the_command(capsys) -> None:
    # Node and Go scan a flat argv and take a global anywhere; argparse binds an
    # option to the parser that declares it, so these were `unrecognized arguments`
    # exit 2 here while the other two exited 0.
    for argv in (
        ["--json", "validate"],
        ["--content", "validate"],
        ["--json", "index", "--check"],
        ["--strict", "status"],
        ["--json", "changelog", "check"],
        ["--json", "mounts", "status"],
    ):
        code, _, err = run_cli(capsys, [*argv, "--root", str(EXAMPLE)])
        assert code in (0, 1), (argv, err)


def test_numeric_flags_take_decimal_integers_in_range(capsys) -> None:
    # A numeric flag takes a plain decimal integer in range. int() also accepts
    # " 8 ", "1_0", and non-ASCII digits, and Node's Number() accepts 0x10 and 1e3;
    # every spelling below is a usage error in all three, with leji's own message.
    for raw in ("abc", "1.5", "0x10", "1e3", " 8 ", "1_0", "65536", "70000", "9" * 21):
        code, _, err = run_cli(capsys, ["view", "--port", raw])
        assert code == 2, raw
        assert "--port must be 0-65535" in err, raw
    for raw in ("abc", "0", "1.5", "0x10", "1e3", " 8 ", "1_0", "2147483648", "9" * 21):
        code, _, err = run_cli(capsys, ["changelog", "compact", "--keep", raw])
        assert code == 2, raw
        assert "--keep must be a positive integer" in err, raw
    # Checked in the argv scan, ahead of the per-command flag check, so a command
    # that does not even declare --port reports the range error the other two do.
    code, _, err = run_cli(capsys, ["viewer", "build", "--port", "abc"])
    assert code == 2
    assert "--port must be 0-65535" in err
    # The spellings all three accept: bare digits, a leading +, a leading zero.
    assert run_cli(capsys, ["--port", "0", "--keep", "08", "version"])[0] == 0
    assert run_cli(capsys, ["--port", "+7", "--keep", "2147483647", "version"])[0] == 0


def test_enum_flags_are_checked_in_the_argv_scan(capsys) -> None:
    # Same ordering as the numeric flags: --mode and --level are checked where Node
    # and Go check them, ahead of the per-command flag check, so a command that does
    # not even declare the flag still reports the enum error the other two report.
    for argv, message in (
        (["viewer", "build", "--mode", "bogus"], "--mode must be solo or team"),
        (["validate", "--mode", "bogus"], "--mode must be solo or team"),
        (["viewer", "build", "--level", "bogus"], "--level must be core or indexed"),
        (["index", "--level", "bogus"], "--level must be core or indexed"),
        (["init", "--mode", "bogus"], "--mode must be solo or team"),
        (["init", "--level", "bogus"], "--level must be core or indexed"),
    ):
        code, _, err = run_cli(capsys, argv)
        assert code == 2, argv
        assert message in err, argv


def test_init_and_adopt_accept_global_json_flag(tmp_path, capsys) -> None:
    # --json is a global flag every command accepts; for init/adopt it is a
    # no-op but must not be a usage error (cross-SDK parity with Node/Go).
    init_dir = tmp_path / "init"
    init_dir.mkdir()
    assert run_cli(capsys, ["init", "--dir", str(init_dir), "--yes", "--json"])[0] == 0
    adopt_dir = tmp_path / "adopt"
    adopt_dir.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=adopt_dir, check=True)
    assert run_cli(capsys, ["adopt", "--dir", str(adopt_dir), "--yes", "--json"])[0] == 0


def test_adopt_rejects_name_flag_exits_2() -> None:
    # adopt does not declare --name (parity with Node/Go); it is a usage error.
    assert main(["adopt", "--name", "x", "--yes"]) == 2


def test_conformance_json_carries_items(capsys) -> None:
    code, out, _ = run_cli(capsys, ["conformance", "--root", str(EXAMPLE), "--json"])
    assert code == 0
    payload = json.loads(out)
    assert payload["claimedLevel"] == "indexed"
    assert payload["verifiedLevel"] == "indexed"
    ids = [i["id"] for i in payload["items"]]
    for item_id in [
        "manifest-valid",
        "git",
        "boot-profile",
        "categories",
        "owner",
        "vendor-redirects",
        "index-current",
        "changelog",
        "review-gate",
        "agent-profiles",
        "ci-validates",
        "freshness-declared",
        "consumed-externally",
        "stale-pin-reporting",
        "sibling-mounts",
    ]:
        assert item_id in ids, f"checklist item {item_id} present"


def test_init_interactive_prompts(tmp_path, monkeypatch, capsys) -> None:
    answers = iter(
        [
            "acme-context",
            "Acme layer.",
            "context/",
            "Jo",
            "jo@acme.example",
            "y",
            "n",
            "n",
            "n",
            "y",
        ]
    )
    monkeypatch.setattr("builtins.input", lambda _prompt: next(answers))
    code, _, _ = run_cli(capsys, ["init", "--dir", str(tmp_path)])
    assert code == 0
    manifest = json.loads((tmp_path / "leji.json").read_text())
    assert manifest["name"] == "acme-context"
    assert manifest["rootPath"] == "context/"
    assert manifest["conformance"]["claimedLevel"] == "indexed"
    assert manifest["categories"] == {
        "domain": {"indexes": ["context/context/product.md"]},
        "decisions": {"indexes": ["context/context/decisions.md"]},
    }
    assert (tmp_path / "context" / "context-index.json").is_file()
    code, _, _ = run_cli(capsys, ["validate", "--root", str(tmp_path)])
    assert code == 0


def test_init_asks_its_questions_on_standard_output_when_standard_input_is_piped(
    tmp_path: Path,
) -> None:
    """With the answers on a pipe, each question is written to standard output and
    nothing to standard error, in the words the Node and Go CLIs write."""
    layer = tmp_path / "layer"
    layer.mkdir()
    home = tmp_path / "home"
    home.mkdir()
    # No git is reachable, so the owner's name falls back to its placeholder.
    empty = tmp_path / "empty-path"
    empty.mkdir()
    env = {
        "PATH": str(empty),
        "HOME": str(home),
        "USERPROFILE": str(home),
        "LEJI_NO_LOCAL": "1",
        "NO_COLOR": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    for name in ("SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "PYTHONPATH"):
        if name in os.environ:
            env[name] = os.environ[name]
    result = subprocess.run(
        [sys.executable, "-m", "leji.cli", "init", "--name", "pin"],
        cwd=layer,
        env=env,
        input=b"\n" * 10,
        capture_output=True,
        timeout=60,
        check=False,
    )
    questions = (
        "Layer name (pin): "
        "One-line description (Shared context layer for this repository.): "
        "Context root (docs/): "
        "Primary owner (name) (<named owner>): "
        "Primary owner (contact): "
        "Map domain (business language, product semantics)? [Y/n]: "
        "Map system (architecture, invariants)? [Y/n]: "
        "Map practice (conventions, proven patterns)? [Y/n]: "
        "Map governance (agent guardrails, operating rules)? [Y/n]: "
        "Claim the indexed level (adds the machine changelog)? [y/N]: "
    )
    assert (result.returncode, result.stderr) == (0, b""), result.stderr
    assert result.stdout.decode("utf-8").startswith(questions), result.stdout
    assert json.loads((layer / "leji.json").read_text(encoding="utf-8"))["name"] == "pin"


# --- --level as the default answer to the level question ---


def _init_level(tmp_path: Path, flags: list[str], last: str) -> tuple[Path, str, str]:
    """A piped ``leji init --name pin`` with ``flags``, no git reachable: nine empty
    answers, then ``last`` for the level question. Returns the new directory, the claimed
    level and the run's standard output."""
    layer, home, empty = tmp_path / "layer", tmp_path / "home", tmp_path / "empty-path"
    for d in (layer, home, empty):
        d.mkdir()
    env = {"PATH": str(empty), "HOME": str(home), "USERPROFILE": str(home)}
    env.update({"LEJI_NO_LOCAL": "1", "NO_COLOR": "1", "PYTHONDONTWRITEBYTECODE": "1"})
    for name in ("SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "PYTHONPATH"):
        if name in os.environ:
            env[name] = os.environ[name]
    result = subprocess.run(
        [sys.executable, "-m", "leji.cli", "init", "--name", "pin", *flags],
        cwd=layer,
        env=env,
        input=("\n" * 9 + last + "\n").encode(),
        capture_output=True,
        timeout=60,
        check=False,
    )
    assert (result.returncode, result.stderr) == (0, b""), result.stderr
    manifest = json.loads((layer / "leji.json").read_text(encoding="utf-8"))
    return layer, manifest["conformance"]["claimedLevel"], result.stdout.decode("utf-8")


def _ten_questions(marker: str) -> str:
    """The ten questions a piped run shows, in order, the level question ending in marker."""
    return (
        "Layer name (pin): "
        "One-line description (Shared context layer for this repository.): "
        "Context root (docs/): "
        "Primary owner (name) (<named owner>): "
        "Primary owner (contact): "
        "Map domain (business language, product semantics)? [Y/n]: "
        "Map system (architecture, invariants)? [Y/n]: "
        "Map practice (conventions, proven patterns)? [Y/n]: "
        "Map governance (agent guardrails, operating rules)? [Y/n]: "
        f"Claim the indexed level (adds the machine changelog)? [{marker}]: "
    )


def test_init_level_indexed_makes_indexed_the_default_answer_to_the_level_question(
    tmp_path: Path,
) -> None:
    layer, level, out = _init_level(tmp_path, ["--level", "indexed"], "")
    assert level == "indexed"
    assert (layer / "docs" / "context-changelog.json").is_file(), "the machine changelog"
    assert out.startswith(_ten_questions("Y/n")), out


def test_init_level_indexed_an_answer_of_n_at_the_level_question_claims_core(
    tmp_path: Path,
) -> None:
    assert _init_level(tmp_path, ["--level", "indexed"], "n")[1] == "core"


def test_init_level_core_keeps_no_as_the_default_answer_to_the_level_question(
    tmp_path: Path,
) -> None:
    _, level, out = _init_level(tmp_path, ["--level", "core"], "")
    assert level == "core"
    assert out.startswith(_ten_questions("y/N")), out


# --- the context root given at the prompt, as the core profile lists it ---


def _init_with_root(dir_: Path, monkeypatch, capsys, root: str, governance: bool) -> Path:
    """``leji init`` in a new directory, the context root answered at the prompt: domain
    and system mapped, practice not, governance as asked, the core level."""
    dir_.mkdir(parents=True)
    answers = iter(
        ["demo-context", "A demo layer.", root, "Jo", "jo@acme.example", "y", "y", "n"]
        + ["y" if governance else "n", "n"]
    )
    monkeypatch.setattr("builtins.input", lambda _prompt: next(answers))
    code, _, err = run_cli(capsys, ["init", "--dir", str(dir_)])
    assert code == 0, err
    return dir_


def _core_reads(dir_: Path, root: str) -> str:
    """The core profile's ``requiredRead`` block, as written."""
    block = re.search(
        r"^requiredRead:\n((?: {2}- .*\n)*)",
        (dir_ / root / "agents" / "core.md").read_text(encoding="utf-8"),
        re.MULTILINE,
    )
    assert block, "the core profile has a requiredRead block"
    return block.group(1)


# The page and the folder of each category in team mode.
_TOPICS = {
    "domain": ("product", "product"),
    "system": ("engineering", "engineering"),
    "practice": ("work", "work"),
    "governance": ("guardrails", "governance"),
    "decisions": ("decisions", "decisions"),
}


def _assert_plain_index_lines(dir_: Path, root: str) -> None:
    """Each topic page names its directory plain: the index grammar has no quoted form."""
    manifest = json.loads((dir_ / "leji.json").read_text(encoding="utf-8"))
    for category, entry in manifest["categories"].items():
        page, folder = _TOPICS[category]
        assert entry["indexes"] == [f"{root}/context/{page}.md"]
        text = (dir_ / entry["indexes"][0]).read_text(encoding="utf-8")
        assert f"- path: {root}/{folder}/" in text.split("\n"), text


# Mirrors cli.test.ts "init: a context root YAML cannot carry plain is written
# double-quoted in the core profile, and the layer validates".
def test_init_root_yaml_cannot_carry_plain_is_double_quoted_and_the_layer_validates(
    tmp_path, monkeypatch, capsys
) -> None:
    # Written plain, `&ctx/...` opens an anchor, and the profile's frontmatter fails.
    for governance, second in ((True, "governance/"), (False, "decisions/")):
        dir_ = _init_with_root(tmp_path / second, monkeypatch, capsys, "&ctx", governance)
        assert _core_reads(dir_, "&ctx") == f'  - "&ctx/boot-profile.md"\n  - "&ctx/{second}"\n'
        _assert_plain_index_lines(dir_, "&ctx")
        _, out, _ = run_cli(capsys, ["validate", "--root", str(dir_), "--json"])
        assert json.loads(out)["summary"]["errors"] == 0, out


# Mirrors cli.test.ts "init: the core profile's entries are the root as given, whatever
# replacement patterns it holds".
def test_init_core_profile_entries_are_the_root_as_given_whatever_patterns_it_holds(
    tmp_path, monkeypatch, capsys
) -> None:
    for i, root in enumerate(["my$docs", "a$$b"]):
        dir_ = _init_with_root(tmp_path / str(i), monkeypatch, capsys, root, False)
        assert _core_reads(dir_, root) == f"  - {root}/boot-profile.md\n  - {root}/decisions/\n"


# Mirrors cli.test.ts "init: a root that reads back plain and holds no $ is written plain".
def test_init_root_that_reads_back_plain_and_holds_no_dollar_is_written_plain(
    tmp_path, monkeypatch, capsys
) -> None:
    for i, root in enumerate(["my docs", "it's ctx"]):
        dir_ = _init_with_root(tmp_path / str(i), monkeypatch, capsys, root, True)
        assert _core_reads(dir_, root) == f"  - {root}/boot-profile.md\n  - {root}/governance/\n"
        _assert_plain_index_lines(dir_, root)


# --- a context root no index entry can name ---


def _init_in_new_dir(
    parent: Path, monkeypatch, capsys, root: str, flags: tuple[str, ...] = ()
) -> tuple[int, str, bool]:
    """``leji init`` into a directory that does not exist yet, the context root answered
    at the prompt: the exit code, stderr, and whether the directory was created."""
    dir_ = parent / "repo"
    answers = iter(
        ["demo-context", "A demo layer.", root, "Jo", "jo@acme.example", "y", "y", "y", "y", "y"]
    )
    monkeypatch.setattr("builtins.input", lambda _prompt: next(answers))
    code, _, err = run_cli(capsys, ["init", "--dir", str(dir_), *flags])
    return code, err, dir_.exists()


# Mirrors cli.test.ts "init: a context root no index entry can name is refused before
# anything is written".
def test_init_a_context_root_no_index_entry_can_name_is_refused_before_anything_is_written(
    tmp_path, monkeypatch, capsys
) -> None:
    # The root is written as a JSON string, so a tab shows as \t.
    rows: list[tuple[str, tuple[str, ...], str]] = [
        (
            "ctx #1",
            (),
            (
                'leji: context root "ctx #1/" is not a path a leji-index entry can name: '
                'an entry\'s path ends at a "#" that follows a space or a tab\n'
            ),
        ),
        (
            "ctx\t#1",
            (),
            (
                'leji: context root "ctx\\t#1/" is not a path a leji-index entry can name: '
                'an entry\'s path ends at a "#" that follows a space or a tab\n'
            ),
        ),
        (
            "a/b #c",
            (),
            (
                'leji: context root "a/b #c/" is not a path a leji-index entry can name: '
                'an entry\'s path ends at a "#" that follows a space or a tab\n'
            ),
        ),
        (
            "ctx #1",
            ("--dry-run",),
            (
                'leji: context root "ctx #1/" is not a path a leji-index entry can name: '
                'an entry\'s path ends at a "#" that follows a space or a tab\n'
            ),
        ),
        (
            "ctx #1",
            ("--json",),
            (
                'leji: context root "ctx #1/" is not a path a leji-index entry can name: '
                'an entry\'s path ends at a "#" that follows a space or a tab\n'
            ),
        ),
    ]
    for i, (root, flags, stderr) in enumerate(rows):
        label = repr((root, *flags))
        code, err, created = _init_in_new_dir(tmp_path / str(i), monkeypatch, capsys, root, flags)
        assert code == 2, label
        assert err == stderr, label
        assert not created, label


# Mirrors cli.test.ts "init: a root that is unsafe and cannot be named keeps the path
# refusal".
def test_init_a_root_that_is_unsafe_and_cannot_be_named_keeps_the_path_refusal(
    tmp_path, monkeypatch, capsys
) -> None:
    code, err, created = _init_in_new_dir(tmp_path, monkeypatch, capsys, "../x #1")
    assert code == 2
    assert err == (
        "leji: context root '../x #1/' is not a safe relative path "
        "(no absolute paths, '..', './', or backslashes)\n"
    )
    assert not created


# Mirrors cli.test.ts 'init: a "#" that begins no comment is part of the root'.
def test_init_a_hash_that_begins_no_comment_is_part_of_the_root(
    tmp_path, monkeypatch, capsys
) -> None:
    for i, root in enumerate(["ctx#1", "my docs"]):
        dir_ = _init_with_root(tmp_path / str(i), monkeypatch, capsys, root, True)
        _assert_plain_index_lines(dir_, root)
        _, out, _ = run_cli(capsys, ["validate", "--root", str(dir_), "--json"])
        assert json.loads(out)["summary"]["errors"] == 0, out


# --- the owner's name given at the prompt, as the first decision record lists it ---


def _init_with_owner(dir_: Path, monkeypatch, capsys, owner: str) -> Path:
    """``leji init`` in a new directory, the owner's name answered at the prompt: domain
    and system mapped, practice and governance not, the core level."""
    dir_.mkdir(parents=True)
    answers = iter(
        ["demo-context", "A demo layer.", "docs", owner, "jane@example.invalid"]
        + ["y", "y", "n", "n", "n"]
    )
    monkeypatch.setattr("builtins.input", lambda _prompt: next(answers))
    code, _, err = run_cli(capsys, ["init", "--dir", str(dir_)])
    assert code == 0, err
    return dir_


def _first_decision(dir_: Path) -> str:
    return (dir_ / "docs" / "decisions" / "0001-adopt-leji.md").read_text(encoding="utf-8")


def _assert_validates(dir_: Path, capsys) -> None:
    _, out, _ = run_cli(capsys, ["validate", "--root", str(dir_), "--json"])
    assert json.loads(out)["summary"]["errors"] == 0, out


# Mirrors cli.test.ts "init: an owner name YAML cannot carry plain is written
# double-quoted in the first decision record, and the layer validates".
def test_init_owner_name_yaml_cannot_carry_plain_is_double_quoted_and_the_layer_validates(
    tmp_path, monkeypatch, capsys
) -> None:
    # Written plain, `@jane` cannot start a scalar, so the record does not parse, and
    # `Jane Doe #1` reads back as `Jane Doe`, since a space before `#` opens a comment.
    for i, owner in enumerate(["@jane", "Jane Doe #1"]):
        dir_ = _init_with_owner(tmp_path / str(i), monkeypatch, capsys, owner)
        record = _first_decision(dir_)
        assert f'\ndeciders:\n  - "{owner}"\n---\n' in record, record
        assert (parse_frontmatter(record).data or {}).get("deciders") == [owner]
        assert f"and {owner} owns the layer" in record, record
        manifest = json.loads((dir_ / "leji.json").read_text(encoding="utf-8"))
        assert manifest["owners"]["primary"]["name"] == owner
        _assert_validates(dir_, capsys)


# Mirrors cli.test.ts "a name that reads back plain is written plain".
def test_a_name_that_reads_back_plain_is_written_plain(tmp_path, monkeypatch, capsys) -> None:
    layers: list[Path] = []
    for i, owner in enumerate(["Jane Doe", "yes", "O'Brien"]):
        dir_ = _init_with_owner(tmp_path / str(i), monkeypatch, capsys, owner)
        assert f"\ndeciders:\n  - {owner}\n---\n" in _first_decision(dir_), _first_decision(dir_)
        _assert_validates(dir_, capsys)
        layers.append(dir_)
    dir_ = layers[0]
    for args, file, head in (
        (["--name", "yes"], "yes.md", "id: yes\nname: yes\nrole: reviewer\n"),
        (
            ["--name", "porter", "--role", "advisor"],
            "porter.md",
            "id: porter\nname: porter\nrole: advisor\n",
        ),
    ):
        code, _, err = run_cli(capsys, ["agent", *args, "--root", str(dir_)])
        assert code == 0, err
        profile = (dir_ / "docs" / "agents" / file).read_text(encoding="utf-8")
        assert profile.startswith(f"---\n{head}inherits: core\n"), profile
    _assert_validates(dir_, capsys)


def test_init_refusal_exits_2(tmp_path, capsys) -> None:
    assert run_cli(capsys, ["init", "--dir", str(tmp_path), "--yes"])[0] == 0
    code, _, err = run_cli(capsys, ["init", "--dir", str(tmp_path), "--yes"])
    assert code == 2
    assert "refuses to overwrite" in err


def test_index_generate_writes_and_reports(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    code, out, _ = run_cli(capsys, ["index", "--root", str(layer), "--json"])
    assert code == 0
    payload = json.loads(out)
    assert payload["written"] == "docs/context-index.json"
    assert payload["entries"] == 3


def _unindexed_line(n: int) -> str:
    """The generate run's closing nudge. Spec-pinned byte for byte and identical in
    all three SDKs, so it is asserted as an exact string, never a pattern; the zero
    case is asserted as absence."""
    return f"{n} file(s) unindexed: add to a category index or leave as reference deliberately"


def test_index_generate_reports_the_unindexed_count(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    # Two markdown files under the governed root that no category index lists.
    (layer / "docs" / "notes").mkdir()
    (layer / "docs" / "notes" / "loose.md").write_text("# Loose\n")
    (layer / "docs" / "stray.md").write_text("# Stray\n")
    code, out, _ = run_cli(capsys, ["index", "--root", str(layer)])
    # A nudge, never a gate: the count does not move the exit code.
    assert code == 0
    assert out.rstrip("\n").split("\n")[-1] == _unindexed_line(2)


def test_index_generate_is_quiet_when_nothing_is_unindexed(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    code, out, _ = run_cli(capsys, ["index", "--root", str(layer)])
    assert code == 0
    assert "unindexed" not in out
    assert out.rstrip("\n").split("\n")[-1].startswith("ok (")


def test_index_check_is_unaffected_by_the_unindexed_count(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    (layer / "docs" / "stray.md").write_text("# Stray\n")
    assert run_cli(capsys, ["index", "--root", str(layer)])[0] == 0
    code, out, _ = run_cli(capsys, ["index", "--check", "--root", str(layer)])
    assert code == 0
    assert "unindexed" not in out


def _has_key_deep(value: object, key: str) -> bool:
    """Whether key appears anywhere in the document, at any depth. Checking the whole
    tree rather than the top level alone is what makes the JSON assertion hold against
    a field added later inside summary or a future extra."""
    if isinstance(value, dict):
        return key in value or any(_has_key_deep(v, key) for v in value.values())
    if isinstance(value, list):
        return any(_has_key_deep(v, key) for v in value)
    return False


def test_index_json_carries_no_trailing_nudge(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    (layer / "docs" / "stray.md").write_text("# Stray\n")
    code, out, _ = run_cli(capsys, ["index", "--root", str(layer), "--json"])
    assert code == 0
    # One document and nothing after it: the payload must still parse whole.
    payload = json.loads(out)
    assert payload["written"] == "docs/context-index.json"
    # The nudge is text-mode only. The count is not part of the index run's contract,
    # so no consumer may start reading it off this document: not at the top level,
    # not tucked into summary or a later extra.
    assert not _has_key_deep(payload, "unindexed"), out


def test_index_generate_prints_no_nudge_when_the_index_write_fails(tmp_path, capsys) -> None:
    # Root bypasses permission bits, so the write would succeed; skip there.
    if os.geteuid() == 0:
        pytest.skip("root bypasses permission bits")
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    (layer / "docs" / "stray.md").write_text("# Stray\n")
    # The nudge would have something to say here: the count is nonzero, so the silence
    # below is the operational failure's doing and not an empty set.
    _, before, _ = run_cli(capsys, ["status", "--root", str(layer), "--json"])
    assert json.loads(before)["unindexed"]
    target = layer / "docs" / "context-index.json"
    target.chmod(0o444)
    try:
        code, out, err = run_cli(capsys, ["index", "--root", str(layer)])
        # An operational failure surfaces its error and nothing else: generation never
        # completed, so the layer has no count worth reporting.
        assert code == 2
        assert err.startswith("leji: ")
        assert "context-index.json" in err
        assert "permission denied" in err.lower()
        assert "unindexed" not in out
    finally:
        target.chmod(0o644)  # restore so the temp tree can be cleaned up


def test_conformance_marks_failing_core_items(capsys) -> None:
    code, out, _ = run_cli(
        capsys, ["conformance", "--root", str(FIXTURES / "invalid-missing-boot-profile"), "--json"]
    )
    assert code == 1
    payload = json.loads(out)
    boot = next(i for i in payload["items"] if i["id"] == "boot-profile")
    assert boot["status"] == "fail"
    assert payload["verifiedLevel"] == "none"

    _, out, _ = run_cli(
        capsys, ["conformance", "--root", str(FIXTURES / "invalid-vendor-no-redirect"), "--json"]
    )
    item = next(i for i in json.loads(out)["items"] if i["id"] == "vendor-redirects")
    assert item["status"] == "fail"


def test_init_forces_domain_when_both_declined(tmp_path, monkeypatch, capsys) -> None:
    answers = iter(["", "", "", "Jo", "", "n", "n", "n", "n", "n"])
    monkeypatch.setattr("builtins.input", lambda _prompt: next(answers))
    code, _, _ = run_cli(capsys, ["init", "--dir", str(tmp_path)])
    assert code == 0
    manifest = json.loads((tmp_path / "leji.json").read_text())
    assert "domain" in manifest["categories"]


def test_clijson_documents_exactly_the_accepted_commands(capsys, tmp_path) -> None:
    cli = json.loads((REPO_ROOT / "packages" / "sdk" / "cli.json").read_text())
    documented = sorted(c["name"] for c in cli["commands"])
    # Each runs against a fresh empty dir so init bootstraps cleanly while the
    # read commands report a missing manifest, never a usage error.
    for name in documented:
        d = tmp_path / name.replace(" ", "-")
        d.mkdir()
        argv = name.split(" ") + ["--root", str(d)]
        if name in ("init", "adopt"):
            argv.append("--yes")  # these prompt otherwise
        elif name == "changelog compact":
            argv += ["--keep", "1"]  # compact requires --keep or --before
        elif name == "agent":
            argv += ["--host", "codex", "--name", "reviewer"]  # agent requires both
        elif name in ("mounts locate", "mounts update-pin"):
            argv.insert(2, "acme-product-context")  # both take a positional mount name
        code = main(argv)
        capsys.readouterr()
        assert code != 2, f'"{name}" should not be a usage error'
    # The documented set matches the canonical command list.
    assert documented == [
        "adopt",
        "agent",
        "badge",
        "changelog check",
        "changelog compact",
        "ci",
        "conformance",
        "detect",
        "doctor",
        "export",
        "freshness",
        "index",
        "init",
        "mounts hydrate",
        "mounts locate",
        "mounts status",
        "mounts update-pin",
        "route",
        "start",
        "status",
        "validate",
        "view",
        "viewer",
        "viewer build",
        "viewer serve",
    ]


# --- Filesystem-mutation invariant ------------------------------------------
# Only write-intent commands (init, adopt, index, viewer) may touch the filesystem.
# Read/analysis commands, and any command invoked with a --help/--version meta-
# flag, must leave the working tree unchanged. Regression guard for the bug where
# `leji adopt --help` ran adopt and scaffolded files instead of printing help.

_READ_COMMANDS = [
    ["validate"],
    ["conformance"],
    ["freshness"],
    ["route"],
    ["detect"],
    ["index", "--check"],
    ["changelog", "check"],
]

_DOCUMENTED = [c["name"] for c in load_cli_spec()["commands"]]


@pytest.mark.parametrize("argv", _READ_COMMANDS, ids=lambda a: " ".join(a))
def test_read_commands_do_not_write(tmp_path, monkeypatch, capsys, argv):
    copy_tree(EXAMPLE, tmp_path, dirs_exist_ok=True)
    before = _snapshot(tmp_path)
    monkeypatch.chdir(tmp_path)
    main(list(argv))
    capsys.readouterr()
    assert _snapshot(tmp_path) == before, f"{' '.join(argv)} modified the filesystem"


@pytest.mark.parametrize("meta", ["--help", "--version"])
@pytest.mark.parametrize("name", _DOCUMENTED)
def test_meta_flags_never_write(tmp_path, monkeypatch, capsys, name, meta):
    (tmp_path / "README.md").write_text("# sandbox\n")
    before = _snapshot(tmp_path)
    monkeypatch.chdir(tmp_path)
    code = main([*name.split(" "), meta])
    out = capsys.readouterr().out
    assert code == 0, f"{name} {meta} exit {code}"
    if meta == "--help":
        assert "Usage: leji" in out
    else:
        assert out.strip() == display_version()
    assert _snapshot(tmp_path) == before, f"{name} {meta} wrote files"


@pytest.mark.parametrize("cmd", ["init", "adopt"])
def test_dry_run_never_writes(tmp_path, monkeypatch, capsys, cmd):
    (tmp_path / "README.md").write_text("# sandbox\n")
    before = _snapshot(tmp_path)
    monkeypatch.chdir(tmp_path)
    main([cmd, "--dry-run", "--yes"])
    capsys.readouterr()
    assert _snapshot(tmp_path) == before, f"{cmd} --dry-run wrote files"


def test_init_writes_proving_detector(tmp_path, monkeypatch, capsys):
    # Positive control: a real write-intent run DOES change the tree, proving the
    # snapshot detector can actually see writes.
    (tmp_path / "README.md").write_text("# sandbox\n")
    before = _snapshot(tmp_path)
    monkeypatch.chdir(tmp_path)
    code = main(["init", "--yes"])
    capsys.readouterr()
    assert code == 0
    assert _snapshot(tmp_path) != before, "init --yes should have written files"


def test_viewer_prints_serve_hint(tmp_path, capsys) -> None:
    # The serve hint must match the Node/Python/Go SDKs byte-for-byte (parity).
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    code, out, _ = run_cli(capsys, ["viewer", "--root", str(layer)])
    assert code == 0, out
    assert "serve: leji view" in out
    assert "viewer ready (3 entries) → .leji/viewer/" in out


def test_viewer_rejects_open(tmp_path, capsys) -> None:
    # --open belongs to `viewer serve`/`view`, not bare `viewer` (which only
    # generates): it must be a usage error, not silently accepted.
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    assert main(["viewer", "--open", "--root", str(layer)]) == 2


def test_viewer_bad_subcommand_is_usage_error(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    code, out, err = run_cli(capsys, ["viewer", "frobnicate", "--root", str(layer)])
    assert code == 2
    assert "usage: leji viewer [serve|build]" in (out + err)


def test_viewer_build_exports_static_folder(tmp_path, capsys) -> None:
    # `leji viewer build` exports a self-contained static folder carrying the
    # protect warning (mirrors the Node units.test.ts viewer build test).
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    code, out, err = run_cli(capsys, ["viewer", "build", "--out", "out", "--root", str(layer)])
    assert code == 0, err
    assert "Exported the static viewer to out/" in out
    out_dir = layer / "out"
    assert (out_dir / "index.html").exists()
    assert (out_dir / "assets" / "docsify.min.js").exists()
    assert (out_dir / "content" / "boot-profile.md").exists()
    assert (out_dir / "content" / "overview.md").exists()
    assert (out_dir / "content" / "_sidebar.md").exists()
    assert (out_dir / "content" / "domain" / "glossary.md").exists()
    assert not (out_dir / "content" / ".leji").exists()
    html = (out_dir / "index.html").read_text(encoding="utf-8")
    assert html.startswith("<!--")
    assert "Host the exported folder behind internal authentication" in html


def test_view_command_recognized_no_manifest_exits_1(capsys, tmp_path) -> None:
    # `view` (alias for `viewer serve`) must dispatch, not be an unknown command. On
    # a dir with no manifest it returns 1 before binding a server, so it can't hang.
    missing = tmp_path / "no-manifest-here"
    missing.mkdir()
    code, _, _ = run_cli(capsys, ["view", "--root", str(missing)])
    assert code == 1


def test_view_bad_subcommand_is_usage_error(tmp_path, capsys) -> None:
    layer = tmp_path / "layer"
    copy_tree(EXAMPLE, layer)
    code, out, err = run_cli(capsys, ["view", "serve", "--root", str(layer)])
    assert code == 2
    assert "usage: leji view" in (out + err)


def test_init_adopt_mode_invalid_and_missing_values_fail_solo_plans_starters(
    tmp_path, capsys
) -> None:
    # Mirrors 'init/adopt --mode: invalid and missing values fail with usage exit 2;
    # solo plans the starters' in packages/sdk/test/proc/run.test.ts.
    code, _, err = run_cli(capsys, ["init", "--dir", str(tmp_path), "--yes", "--mode", "squad"])
    assert code == 2
    assert "--mode must be solo or team" in err
    code, _, err = run_cli(capsys, ["init", "--dir", str(tmp_path), "--yes", "--mode"])
    assert code == 2
    assert "--mode requires a value" in err
    assert list(tmp_path.iterdir()) == [], "usage errors write nothing"

    code, out, _ = run_cli(
        capsys, ["init", "--dir", str(tmp_path), "--yes", "--mode", "solo", "--dry-run"]
    )
    assert code == 0
    assert re.search(r"create\s+docs/business/identity\.md", out)
    assert re.search(r"create\s+docs/work/writing-style\.md", out)
    assert list(tmp_path.iterdir()) == [], "dry-run writes nothing"


def test_init_level_invalid_value_fails_with_usage_exit_2(tmp_path, capsys) -> None:
    # The pre-dispatch range check (not argparse `choices=`) keeps the error text
    # byte-identical with Node and Go: leji's own message + USAGE, exit 2.
    code, _, err = run_cli(capsys, ["init", "--dir", str(tmp_path), "--yes", "--level", "gold"])
    assert code == 2
    assert "--level must be core or indexed" in err
    assert list(tmp_path.iterdir()) == [], "usage errors write nothing"


def test_start_no_manifest_exits_1(capsys, tmp_path) -> None:
    code, out, err = run_cli(capsys, ["start", "--root", str(tmp_path / "no-such-layer")])
    assert code == 1
    assert "manifest-missing" in (out + err) or "no leji.json" in (out + err)


def test_start_on_core_layer_non_tty_falls_back(capsys, tmp_path, monkeypatch) -> None:
    # Build a real core layer, then `start` it. Under pytest stdin is not a TTY, so
    # interactive=False: never launch, never hang; print the boot commands, exit 0.
    # The one host is a stub that answers at once, never one this machine has.
    monkeypatch.setenv("PATH", _stubs(tmp_path, {"claude": "exit 1"}))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    layer = tmp_path / "layer"
    layer.mkdir()
    run_cli(capsys, ["init", "--dir", str(layer), "--yes", "--name", "demo"])
    code, out, err = run_cli(capsys, ["start", "--root", str(layer)])
    assert code == 0, out + err
    assert "To enter this context layer" in out


# Mirrors run.test.ts "agent: writing the default binding prints the
# selects-vs-loads guidance (human and JSON); other keys and re-runs do not".
def test_agent_default_binding_prints_selects_vs_loads_guidance(capsys, tmp_path) -> None:
    guidance = (
        "agents.default selects a role profile; it does not load it. If its instructions "
        "must apply before every task, fold them into the boot profile; otherwise keep the "
        "profile role-scoped and engage it through the relevant protocol."
    )

    def seed(name: str) -> Path:
        d = tmp_path / name
        d.mkdir()
        run_cli(capsys, ["init", "--dir", str(d), "--yes", "--name", "demo"])
        return d

    # human output: the guidance follows the success lines, byte-exact
    layer = seed("agent")
    code, out, err = run_cli(capsys, ["agent", "--name", "default", "--root", str(layer)])
    assert code == 0, out + err
    assert 'Bound agent "default"' in out
    assert out.rstrip("\n").split("\n")[-1] == guidance
    # written-only: a re-run binds nothing and stays terse, in both modes
    code, out, err = run_cli(capsys, ["agent", "--name", "default", "--root", str(layer)])
    assert code == 0, out + err
    assert "selects a role profile" not in out, "no guidance when nothing was bound"
    _, out, _ = run_cli(capsys, ["agent", "--name", "default", "--json", "--root", str(layer)])
    assert "note" not in json.loads(out)
    # JSON mode carries the same sentence in `note` (the CI activation-note pattern)
    code, out, err = run_cli(
        capsys, ["agent", "--name", "default", "--json", "--root", str(seed("agent-j"))]
    )
    assert code == 0, out + err
    assert json.loads(out)["note"] == guidance
    # any other binding stays quiet, in both modes
    code, out, err = run_cli(capsys, ["agent", "--name", "reviewer", "--root", str(layer)])
    assert code == 0, out + err
    assert "selects a role profile" not in out, "no guidance for a non-default key"
    code, out, err = run_cli(
        capsys, ["agent", "--name", "thought-partner", "--json", "--root", str(layer)]
    )
    assert code == 0, out + err
    assert "note" not in json.loads(out)


_UNSAFE_ROOT = "is not a safe relative path (no absolute paths, '..', './', or backslashes)\n"


# The manifest schema's path pattern refuses a root holding a line feed, a carriage
# return, U+2028 or U+2029, and the Node CLI's prompt ends an answer at each, so its
# path guard never sees one. The root is shown by repr, so the stderr line stays one
# line; each character is an escape in the source.
@pytest.mark.parametrize(
    ("root", "shown"),
    [
        pytest.param("a\rb", "'a\\rb/'", id="a carriage return"),
        pytest.param("a\u2028b", "'a\\u2028b/'", id="U+2028"),
        pytest.param("a\u2029b", "'a\\u2029b/'", id="U+2029"),
        pytest.param("a\nb", "'a\\nb/'", id="pin: a line feed, which the path pattern refuses"),
    ],
)
def test_init_refuses_a_context_root_holding_a_line_break(
    tmp_path, monkeypatch, capsys, root: str, shown: str
) -> None:
    code, err, created = _init_in_new_dir(tmp_path, monkeypatch, capsys, root)
    assert code == 2
    assert err == f"leji: context root {shown} {_UNSAFE_ROOT}"
    assert not created and list(tmp_path.iterdir()) == [], "a refused root writes nothing"


def test_init_dry_run_refuses_a_context_root_holding_a_carriage_return(
    tmp_path, monkeypatch, capsys
) -> None:
    code, err, created = _init_in_new_dir(tmp_path, monkeypatch, capsys, "a\rb", ("--dry-run",))
    assert code == 2
    assert err == f"leji: context root 'a\\rb/' {_UNSAFE_ROOT}"
    assert not created and list(tmp_path.iterdir()) == [], "a refused root writes nothing"


def test_a_root_both_checks_refuse_gets_the_path_pattern_refusal(
    tmp_path, monkeypatch, capsys
) -> None:
    # The path pattern and the line-break test both refuse this root, in one sentence
    # word for word, so this pins that sentence and the exit; which of the two runs
    # first cannot show here.
    code, err, created = _init_in_new_dir(tmp_path, monkeypatch, capsys, "../a\rb")
    assert code == 2
    assert err == f"leji: context root '../a\\rb/' {_UNSAFE_ROOT}"
    assert not created and list(tmp_path.iterdir()) == [], "a refused root writes nothing"


def test_a_root_holding_a_line_break_and_no_nameable_path_gets_the_line_break_refusal(
    tmp_path, monkeypatch, capsys
) -> None:
    # The line-break test runs before the index-name check, so a root both refuse (a
    # carriage return, and a "#" after a space) gets the unsafe-root refusal.
    code, err, created = _init_in_new_dir(tmp_path, monkeypatch, capsys, "a\rb #1")
    assert code == 2
    assert err == f"leji: context root 'a\\rb #1/' {_UNSAFE_ROOT}"
    assert not created and list(tmp_path.iterdir()) == [], "a refused root writes nothing"
