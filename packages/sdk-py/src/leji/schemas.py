"""Vendored schema loading and validation (JSON Schema draft 2020-12)."""

from __future__ import annotations

import json
import re
from functools import cache
from importlib.resources import files
from pathlib import Path
from urllib.parse import unquote, urlsplit

from jsonschema.exceptions import ValidationError
from jsonschema.validators import Draft202012Validator

from .gitutil import git_short_revision

SUPPORTED_LINES = ["1.0"]

try:
    from importlib.metadata import PackageNotFoundError, distribution, version

    SDK_VERSION = version("leji")
except PackageNotFoundError:  # running from a source tree without install
    SDK_VERSION = "0.0.0-dev"

SchemaName = (
    str  # context-manifest | context-index | context-changelog | agent-profile | decision-record
)


def _file_url_path(url: str) -> str | None:
    """The local path a ``file://`` URL names, or None when it names something this
    will not treat as one. Pure string handling, so the module graph the export walks
    stays socket-free: ``urllib.request.url2pathname`` would do this too, but that
    module can open a socket.

    An authority is a host, not a path component: `file://server/share` names a remote
    share, and dropping the host would turn it into the unrelated local `/share`. Only
    the empty authority and `localhost` are this machine, so an editable install
    recorded from a UNC path prints the bare version rather than a marker read from
    whatever `/share` happens to be here.
    """
    parts = urlsplit(url)
    if parts.netloc and parts.netloc != "localhost":
        return None
    path = unquote(parts.path)
    # Windows spells a local URL `file:///C:/src`, whose path component carries a
    # leading slash before the drive letter. POSIX paths are already paths.
    if re.fullmatch(r"/[A-Za-z]:(/.*)?", path):
        return path[1:]
    return path


def _editable_source_dir() -> str | None:
    """The source tree this package was installed from in editable mode, or None for
    every other install form.

    ``direct_url.json`` is what the installer records (PEP 610) and is the one thing a
    wheel cannot carry on its own: only an editable install sets ``dir_info.editable``,
    and its ``url`` is a ``file://`` URL naming the checkout. A wheel installed from a
    local path has the file without that flag, so the flag is the classification and
    the path is only the anchor.

    Nothing here raises: this runs on the way to printing one version line, so every
    unreadable, malformed, or unparseable form of that metadata is simply "not a
    checkout" and the caller prints the bare version.
    """
    try:
        raw = distribution("leji").read_text("direct_url.json")
    except (PackageNotFoundError, OSError, ValueError):  # no metadata to read
        return None
    # `--version` never raises; anything unreadable is not a checkout.
    except Exception:  # noqa: BLE001 - `--version` never raises
        return None
    if not raw:
        return None
    try:
        info = json.loads(raw)
        if not isinstance(info, dict):
            return None
        dir_info = info.get("dir_info")
        if not isinstance(dir_info, dict) or dir_info.get("editable") is not True:
            return None
        url = info.get("url")
        if not isinstance(url, str) or not url.startswith("file://"):
            return None
        # urlsplit rejects a malformed authority (`file://[`) with a ValueError, so
        # the parse shares the guard the JSON has.
        return _file_url_path(url)
    except ValueError:
        return None
    # `--version` never raises; anything unparseable is not a checkout. The clause
    # above names what is expected, this one closes the class: deeply nested JSON
    # raises RecursionError, which is a RuntimeError and not a ValueError.
    except Exception:  # noqa: BLE001 - `--version` never raises
        return None


def display_version() -> str:
    """The version the CLI prints for ``--version``, ``-v`` and ``version``:
    ``X.Y.Z+dev.<sha7>`` when it runs from a source checkout of this repository,
    ``X.Y.Z+dev`` when that checkout's revision cannot be read, and the bare ``X.Y.Z``
    otherwise. Display only: ``SDK_VERSION`` stays bare everywhere else, so nothing
    generated or published moves.

    A checkout here is an editable install, which is how the SDK is worked on and how
    the parity harness installs it; a wheel, in a venv or anywhere else, prints bare.
    Computed per call: the command prints once and exits.
    """
    # `--version` never raises: whatever the detection trips over, the bare version is
    # the answer.
    try:
        source = _editable_source_dir()
        if source is None:
            return SDK_VERSION
        sha = git_short_revision(source, 2)
    except Exception:  # noqa: BLE001 - `--version` never raises
        return SDK_VERSION
    return f"{SDK_VERSION}+dev.{sha}" if sha else f"{SDK_VERSION}+dev"


def _assets_dir() -> Path:
    return Path(str(files("leji").joinpath("_assets")))


def schemas_dir() -> Path:
    return _assets_dir() / "schemas"


def templates_dir() -> Path:
    return _assets_dir() / "templates"


@cache
def get_validator(name: SchemaName) -> Draft202012Validator:
    schema = json.loads((schemas_dir() / f"{name}.schema.json").read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


@cache
def load_cli_spec() -> dict[str, object]:
    """The canonical CLI description, single-sourced from the vendored cli.json
    (byte-identical to packages/sdk/cli.json). The terminal help renders from
    this so it cannot drift from the Node/Go SDKs or the docs site."""
    return json.loads((_assets_dir() / "cli.json").read_text(encoding="utf-8"))


def _q(value: object) -> str:
    """JSON string quoting, the same relation ``jsonenc`` reproduces in Go and
    ``JSON.stringify`` in Node: ``"``, ``\\`` and C0 controls escape, and every other
    rune is carried through as itself."""
    return json.dumps(value, ensure_ascii=False)


def _plural(limit: object, one: str, many: str = "") -> str:
    """Agree the count noun with the limit, so a bound of 1 does not read as
    "1 items". The limit is a schema constant, so the branch resolves identically in
    all three SDKs."""
    if limit == 1:
        return one
    return many or f"{one}s"


def _normalized_message(kind: str, prop: str | None, want: object) -> str | None:
    """The Leji sentence for a violation kind, or None to fall back to the
    validator's own text.

    Three validators phrase and order the same violation differently (ajv, Go's
    santhosh-tekuri, and this one), and the parity harness compares stdout byte for
    byte, so any schema failure that reaches output has to be phrased here rather
    than passed through. The kinds covered are the ones the five shipped schemas can
    actually produce; anything else keeps the fallback, so a schema keyword added
    later degrades to un-normalized text instead of to a wrong sentence.

    The offending value never appears. A schema violation is about shape, and the
    path already tells a reader where to look; echoing authored bytes would push
    context-layer content into CI logs, pull-request comments, and the MCP tool
    response, which is exactly what the derived-surface rule
    (machine-readable-surface.md, Requirement 8) exists to prevent. Property names
    are the exception: an unexpected or missing key is the thing the reader has to
    act on, and the message is useless without it. Constraint operands come from the
    schema, not from the document, so they are always safe to name."""
    if kind == "required":
        return f"is missing required property {_q(prop)}"
    if kind == "additionalProperties":
        return f"has unexpected property {_q(prop)}; this object declares a closed set"
    # Anchored at the document root by the caller, not at the offending object: Go's
    # validator records no instance location for a property-name failure, and a
    # cross-SDK guarantee that holds in two of three is not a guarantee. The property
    # name is the actionable part; the path precision is the deliberate trade.
    if kind == "propertyNames":
        return f"has an invalid property name {_q(prop)}"
    if kind == "type":
        wants = want if isinstance(want, list) else [want]
        return "must be of type " + " or ".join(str(w) for w in wants)
    if kind == "pattern":
        return f"must match pattern {_q(want)}"
    if kind == "enum":
        return "must be one of: " + ", ".join(
            _q(w) for w in (want if isinstance(want, list) else [])
        )
    if kind == "minLength":
        return f"must be at least {want} {_plural(want, 'character')}"
    if kind == "minItems":
        return f"must have at least {want} {_plural(want, 'item')}"
    if kind == "minProperties":
        return f"must have at least {want} {_plural(want, 'property', 'properties')}"
    if kind == "minimum":
        return f"must be at least {want}"
    if kind == "maximum":
        return f"must be at most {want}"
    if kind == "uniqueItems":
        return "must not contain duplicate items"
    return None


def _extra_properties(error: ValidationError) -> list[str]:
    """The property names an ``additionalProperties: false`` object carries beyond
    what it declares. This validator reports them only inside its message text, so
    they are recomputed from the instance and the schema that judged it, which is the
    same set the other two SDKs enumerate one error at a time."""
    schema = error.schema if isinstance(error.schema, dict) else {}
    instance = error.instance if isinstance(error.instance, dict) else {}
    declared = set(schema.get("properties") or {})
    patterns = [re.compile(p) for p in (schema.get("patternProperties") or {})]
    return [k for k in instance if k not in declared and not any(p.search(k) for p in patterns)]


def _missing_properties(error: ValidationError) -> list[str]:
    """The required property names absent from the instance. This validator yields
    one error per missing property but names it only in the message, so the set is
    recomputed; the duplicate messages that produces collapse in the final dedupe."""
    required = error.schema.get("required") or [] if isinstance(error.schema, dict) else []
    instance = error.instance if isinstance(error.instance, dict) else {}
    return [p for p in required if p not in instance]


def _leaf_errors(errors: object) -> list[ValidationError]:
    """Branch failures beneath a combinator, not the combinator itself. ``anyOf`` and
    ``oneOf`` are wrappers in the same sense as ``if``: what is actually wrong is the
    per-branch failure, and this validator reports only the wrapper while the other
    two report the branches. Descending here makes all three say the branches."""
    out: list[ValidationError] = []
    for error in errors:  # type: ignore[attr-defined]
        if error.context and str(error.validator) in ("anyOf", "oneOf"):
            out.extend(_leaf_errors(error.context))
        else:
            out.append(error)
    return out


def schema_errors(name: SchemaName, data: object) -> list[str]:
    """Human-readable schema violations, phrased identically in all three SDKs; []
    when valid."""
    validator = get_validator(name)
    rendered: list[str] = []
    for error in _leaf_errors(validator.iter_errors(data)):
        path = "/" + "/".join(str(p) for p in error.absolute_path) if error.absolute_path else ""
        kind = str(error.validator) if error.validator is not None else ""
        want: object = error.validator_value
        props: list[str | None] = [None]
        # A property-name failure arrives as the keyword that judged the name, with
        # the name itself as the instance; `propertyNames` in the schema path is what
        # identifies it. Reported at the root, per _normalized_message.
        if "propertyNames" in list(error.schema_path):
            kind, props, path = "propertyNames", [str(error.instance)], ""
        elif kind == "required":
            props = list(_missing_properties(error))
        elif kind == "additionalProperties":
            props = list(_extra_properties(error))
        for prop in props:
            message = _normalized_message(kind, prop, want)
            rendered.append(f"{path or '(root)'} {message or error.message}")
    # Deduplicate and order identically in all three SDKs: bytewise over the rendered
    # line. The three validators emit the same failures in different orders, and a
    # stable total order is what makes the byte comparison meaningful.
    return sorted(set(rendered))
