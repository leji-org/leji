"""Static viewer generation, mirroring the Node SDK: the chrome generation and the
layer helpers both of its consumers share.

Presentation is non-normative; this is the reference projection of
context-index.json into a browsable surface (Docsify). The two consumers live in
their own modules, so what each one drags in is visible in the import graph rather
than buried in one file: ``serve_cmd`` keeps the local preview server and every
network import with it, and ``export_cmd`` writes the static site. Its transitive
import set carries no network module at all, which is the structural half of the
export's no-network guarantee and is asserted as such.
"""

from __future__ import annotations

import json
import os
import posixpath
import re
import stat
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import NamedTuple

from .diskname import name_key, shown_name
from .findings import Finding
from .frontmatter import parse_frontmatter
from .fsx import (
    _IO_REPARSE_TAG_MOUNT_POINT,
    _reserved_before_normalizing,
    guard_root,
    guarded_write,
    open_verified_source,
    placed_under_root,
    private_paths,
    read_all,
    resolved_under_root,
    resolved_within_root,
    rooted,
    strip_slash,
    under_path,
    verified_target_read,
    walk_tree,
    write_file_guarded,
)
from .indexgen import JS_WHITESPACE as _JS_WS
from .indexgen import first_heading, generate_index
from .layer import (
    ScannedProfile,
    read_governed_text,
    resolve_agent_profile,
    resolve_category_assignments,
    scan_agent_profiles,
    scan_decision_records,
    scan_profile_set_with,
)
from .layout import (
    LEJI_DIR,
    LEJI_IGNORE_REL,
    VIEWER_REL,
    role_abs,
    servable_path,
    writable_target,
)
from .leji_ignore import LejiIgnoreContext, ensure_leji_ignore_file
from .manifest import (
    CATEGORY_IDS,
    Manifest,
    effective_agent_profiles_path,
    effective_index_path,
    effective_viewer_title,
)
from .mounts import mount_status
from .schemas import templates_dir

CATEGORY_LABELS = {
    "domain": "Domain",
    "system": "System",
    "practice": "Practice",
    "governance": "Governance",
    "decisions": "Decisions",
}

# Boot profile's emoji, matching the emoji'd category groups below it.
BOOT_EMOJI = "🤖"

# The derived agents group label unless viewer.agentsLabel curates it.
DEFAULT_AGENTS_LABEL = "🤖 Agents"

# Default per-category sidebar emoji; overridable via manifest viewer.categoryEmojis.
# Baked identically into every SDK so the generated sidebar stays byte-identical.
CATEGORY_EMOJI = {
    "domain": "📖",
    "system": "⚙️",
    "practice": "🛠️",
    "governance": "🛡️",
    "decisions": "🧭",
}


def _fixed_category_name(manifest: Manifest, category: str) -> str:
    """A category's name where the sidebar gives none: its emoji, the configured one
    where it is set, and its label."""
    configured = ((manifest.get("viewer") or {}).get("categoryEmojis") or {}).get(category)
    emoji = configured if configured is not None else CATEGORY_EMOJI[category]
    return f"{emoji} {CATEGORY_LABELS[category]}"


# Vendored assets loaded only when mermaid is enabled; skipped otherwise.
MERMAID_ASSETS = frozenset({"mermaid.min.js", "docsify-mermaid.js"})

# The Leji brand green, the viewer's default accent when no viewer.theme.primary
# is set.
DEFAULT_THEME_COLOR = "#009F71"

# The base every URL the generated chrome emits is written against: "/" for the
# local server (the app root, the served flavor's unchanged contract) and "" for an
# export, whose references then resolve against the page itself so the tree hosts
# correctly under a subpath. It is a generation parameter, never a post-hoc rewrite
# of emitted HTML: one code path, two invocations. index.html is the only artifact
# that exists in two flavors. Everything else under the chrome is flavor-neutral.
SERVED_BASE = "/"
EXPORT_BASE = ""

# The one accent format the viewer accepts: a hex color at a length CSS actually
# defines (#RGB, #RGBA, #RRGGBB, #RRGGBBAA). The accent reaches a stylesheet as a
# custom-property value, so anything with punctuation in it is a CSS-injection sink
# rather than a color; hex-only also keeps one canonical form across the three SDKs
# and the schema. Matched with fullmatch, never match: `$` would let a trailing
# newline through where the other SDKs reject it.
SAFE_CSS_COLOR = re.compile(r"#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})")

# The template's `{{NAME}}` substitution sites.
PLACEHOLDER_RE = re.compile(r"\{\{([A-Z_]+)\}\}")

# Extensions a browser would run as an active, same-origin document. Under
# `/content/` they are served as text/plain instead of their active type, and they
# are left out of the static export entirely: everything under the content mount is
# layer material, and layer material is read, never executed.
#
# `.svg` is deliberately NOT here. It stays a first-class asset (viewer.logo and
# viewer.favicon may point at one under the context root) because the inertness
# comes from the policy, not the content type: every /content/ response carries
# serve_cmd's CSP_CONTENT sandbox, so an SVG navigated to or framed lands in an opaque
# origin with scripting off, and an SVG loaded as an <img> never runs script
# whatever its type.
ACTIVE_EXTENSIONS = frozenset({".html", ".htm", ".js", ".mjs", ".xhtml"})


def _resolve_theme_color(manifest: Manifest, findings: list[Finding]) -> str:
    """The viewer accent: viewer.theme.primary when it is a hex color, else the
    Leji default with a warning. Never the authored value unchecked.

    Only a MISSING key is absent. `primary: ""` and `primary: "   "` are strings the
    schema accepts, so they are present-but-not-a-color and warn like any other
    unusable value, as `link` does."""
    configured = ((manifest.get("viewer") or {}).get("theme") or {}).get("primary")
    if configured is None:
        return DEFAULT_THEME_COLOR
    if SAFE_CSS_COLOR.fullmatch(configured):
        return configured
    findings.append(
        Finding(
            "viewer-theme-invalid",
            "warning",
            f'viewer.theme.primary "{configured}" is not a hex color '
            f"(#RGB, #RGBA, #RRGGBB, or #RRGGBBAA); using {DEFAULT_THEME_COLOR}",
        )
    )
    return DEFAULT_THEME_COLOR


# The inline-code ground of a context layer that sets no primary (`--leji-code-bg` in
# assets/vue.css), and with the page and the striped row one of the three light
# grounds an authored link is measured on. It is the narrowest of them: the fixed
# tone is 5.15:1 on white but 4.56:1 here. A context layer that sets a primary paints the
# tint that primary derives instead, and the link is measured on that. Mirrors the
# Node SDK's LINK_GROUND.
LINK_GROUND = "#E8F4EE"

# The light grounds a link lands on besides the inline-code ground: the page, and
# the striped table row (`tr:nth-child(2n)` in assets/vue.css).
LIGHT_PAGE = "#FFFFFF"
STRIPED_ROW = "#F8F8F8"

# WCAG AA for normal-size text.
LINK_CONTRAST_FLOOR = 4.5


def _resolve_theme_link(
    theme: dict | None, code_ground: str | None, findings: list[Finding]
) -> str | None:
    """The viewer's light body-link tone: viewer.theme.link when it is a hex color that
    stays readable on every light ground it lands on, else None: the tone below it
    stands (the one the primary derives, or the stylesheet's fixed accessible tone
    when there is no primary) and no link of the author's is emitted. Either refusal
    warns, naming the value the author wrote and the tone that stands. `code_ground`
    is the derived code ground when a primary is set, else None for the fixed one.
    Mirrors the Node SDK's resolveThemeLink, rule name and messages included.

    Only a MISSING key is absent. The schema accepts `link: ""` and `link: "   "` as
    strings, so they are present-but-not-a-color: they take the predicate like any
    other unusable value and warn, rather than passing silently as an unset field."""
    configured = (theme or {}).get("link")
    if configured is None:
        return None
    stands = "the fixed accessible tone" if code_ground is None else "the tone the primary derives"
    if not SAFE_CSS_COLOR.fullmatch(configured):
        findings.append(
            Finding(
                "viewer-theme-link-contrast",
                "warning",
                f'viewer.theme.link "{configured}" is not a hex color; body links keep {stands}',
            )
        )
        return None
    # SAFE_CSS_COLOR admits exactly the hex lengths _parse_accent_color resolves, so
    # the parse cannot fail here; the guard is the type's, not a second policy.
    rgb = _parse_accent_color(configured)
    if rgb is None:
        return None
    ratio, index = _narrowest(rgb, [code_ground or LINK_GROUND, LIGHT_PAGE, STRIPED_ROW])
    if ratio < LINK_CONTRAST_FLOOR:
        ground = ("the inline-code ground", "the page", "the striped table row")[index]
        findings.append(
            Finding(
                "viewer-theme-link-contrast",
                "warning",
                f'viewer.theme.link "{configured}" reaches {ratio:.2f}:1 against {ground}; '
                f"body links keep {stands}",
            )
        )
        return None
    return configured


# The bare hex an accent reduces to once the leading `#` is out of the way; the
# length check follows.
HEX_DIGITS = re.compile(r"^[0-9a-f]+$")


def _resolve_appearance(theme: dict | None) -> str | None:
    """The scheme the layer names, or None for the reader's own. Mirrors the Node
    SDK's resolveAppearance.

    Exactly `light` and `dark` stamp a scheme on the page. Everything else takes the
    system route: the field absent, `system`, and any value the schema refuses. None
    of them is a finding, because the enum is the validation and every CLI path runs
    it before generation; a direct SDK call carrying an unknown value renders the
    default rather than meeting a second policy written for it here."""
    configured = (theme or {}).get("appearance")
    return configured if configured in ("light", "dark") else None


def _parse_accent_color(value: str) -> tuple[int, int, int] | None:
    """The accent as opaque sRGB channels, or None for a value that names no color
    the generator can resolve: a keyword, `currentColor`, a malformed hex. Accepts
    3/4/6/8 digit hex, the only form the accent can take; an accent carrying alpha is
    composited over white, the viewer's content background, which is the only backdrop
    knowable at generation time (the accent itself keeps its authored alpha everywhere
    it is used: this composite decides text color, nothing that renders)."""
    # The default strip stays: SAFE_CSS_COLOR admits no whitespace, so no value the
    # two trims disagree on reaches here.
    raw = value.strip().lower()
    if not raw.startswith("#"):
        return None
    digits = raw[1:]
    if not HEX_DIGITS.match(digits):
        return None
    if len(digits) in (3, 4):
        full = "".join(c * 2 for c in digits)
    elif len(digits) in (6, 8):
        full = digits
    else:
        return None

    def channel(i: int) -> int:
        return int(full[i * 2 : i * 2 + 2], 16)

    alpha = channel(3) / 255 if len(full) == 8 else 1.0

    def over(c: int) -> int:
        # Python's round() breaks ties to even where the other SDKs break them
        # upward, so the composite truncates an explicit +0.5 instead.
        return int(c * alpha + 255 * (1 - alpha) + 0.5)

    return (over(channel(0)), over(channel(1)), over(channel(2)))


def _relative_luminance(rgb: tuple[int, int, int]) -> float:
    """WCAG relative luminance: linearized sRGB channels, weighted."""

    def linear(c: int) -> float:
        s = c / 255
        return s / 12.92 if s <= 0.03928 else ((s + 0.055) / 1.055) ** 2.4

    return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])


def _contrast_ratio(a: float, b: float) -> float:
    """WCAG contrast ratio between two relative luminances."""
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)


def _shade(rgb: tuple[int, int, int], n: int) -> tuple[int, int, int]:
    """The color `n` steps toward black, one step being one percent. Integer
    arithmetic that rounds half up, so the three SDKs agree on every channel.
    Mirrors the Node SDK's shade."""
    r, g, b = ((c * (100 - n) + 50) // 100 for c in rgb)
    return (r, g, b)


def _tint(rgb: tuple[int, int, int], n: int) -> tuple[int, int, int]:
    """The color `n` steps toward white, in the same integer arithmetic as `_shade`.
    Mirrors the Node SDK's tint."""
    r, g, b = (c + ((255 - c) * n + 50) // 100 for c in rgb)
    return (r, g, b)


def _to_hex(rgb: tuple[int, int, int]) -> str:
    return "#" + "".join(f"{c:02x}" for c in rgb)


# The dark grounds `--leji-link` lands on, which the dark scheme keeps fixed: the
# code ground and the sidebar, where the chrome's hover and active states ride the
# token (assets/vue-dark.css). The page is darker than both.
DARK_GROUNDS = ["#161E1D", "#1B2422"]


def _narrowest(rgb: tuple[int, int, int], grounds: list[str]) -> tuple[float, int]:
    """The lowest ratio `rgb` reaches on `grounds`, and the index of the ground it
    reaches it on (the first, on a tie)."""
    own = _relative_luminance(rgb)
    best = (float("inf"), 0)
    for index, ground in enumerate(grounds):
        parsed = _parse_accent_color(ground)
        assert parsed is not None  # every ground is a constant or a derived #rrggbb
        ratio = _contrast_ratio(own, _relative_luminance(parsed))
        if ratio < best[0]:
            best = (ratio, index)
    return best


def _first_clearing(
    rgb: tuple[int, int, int],
    step: Callable[[tuple[int, int, int], int], tuple[int, int, int]],
    grounds: list[str],
) -> tuple[int, int, int]:
    """The first of `step(rgb, 0..100)` that reaches the floor on every ground. Step
    100 is black or white, which clears every ground the viewer paints, so the search
    always ends inside the range."""
    for n in range(100):
        candidate = step(rgb, n)
        if _narrowest(candidate, grounds)[0] >= LINK_CONTRAST_FLOOR:
            return candidate
    return step(rgb, 100)


def _derive_tones(primary: str) -> dict[str, dict[str, str]] | None:
    """The tones a layer's primary derives, as the config block carries them (the
    light link tone and code ground, and the dark link tone), or None for a value
    that names no color. The heading tone in each scheme is the link tone.

    The code ground is the primary tinted 90 steps toward white. The light tone is
    the primary shaded toward black at the smallest step that reaches 4.5:1 on that
    tint, the page and the striped row; the dark tone is the primary tinted toward
    white at the smallest step that reaches it on both dark grounds. A primary that
    already clears is used as it is. Both operations keep the hue, up to per-channel
    rounding, and the primary is read as `_parse_accent_color` reads it, alpha
    composited over white. Mirrors the Node SDK's deriveTones, key order included."""
    rgb = _parse_accent_color(primary)
    if rgb is None:
        return None
    code_bg = _to_hex(_tint(rgb, 90))
    return {
        "light": {
            "link": _to_hex(_first_clearing(rgb, _shade, [code_bg, LIGHT_PAGE, STRIPED_ROW])),
            "codeBg": code_bg,
        },
        "dark": {"link": _to_hex(_first_clearing(rgb, _tint, DARK_GROUNDS))},
    }


def _mermaid_text_color(theme_color: str) -> str:
    """The mermaid node-text color for an accent, computed here rather than in the
    browser: the viewer's boot script sees only what the config block carries, while
    this side can resolve every color form viewer.theme.primary accepts. Whichever of
    #1a1a1a and #ffffff contrasts more with the accent, or #000000 when neither clears
    WCAG AA (4.5:1): a mid-gray accent, where the extra half-stop of black is the best
    text color available. An accent this cannot resolve keeps the dark default, which
    is also the boot script's fallback. Mirrors the Node SDK's mermaidTextColor."""
    rgb = _parse_accent_color(theme_color)
    if rgb is None:
        return "#1a1a1a"
    accent = _relative_luminance(rgb)
    on_dark = _contrast_ratio(_relative_luminance((0x1A, 0x1A, 0x1A)), accent)
    on_light = _contrast_ratio(1.0, accent)
    if on_dark < 4.5 and on_light < 4.5:
        return "#000000"
    return "#1a1a1a" if on_dark >= on_light else "#ffffff"


def _resolve_viewer_rel(root: str, root_path: str, value: str) -> str | None:
    """Resolve a viewer-configured file path to a rootPath-relative rel. The
    canonical form is rootPath-relative, but a repository-root-relative path
    under the context root is accepted too (`docs/README.md` for `README.md`):
    the manifest's pins are repo-relative, so authors mix the forms. Returns
    None when neither form names an existing file inside the root: each is walked from
    the root before it is tested, so a link that leaves the root names nothing."""
    clean = re.sub(r"^\./", "", strip_slash(value))
    base = strip_slash(root_path)
    joined = rooted(root, f"{base}/{clean}") if base and base != "." else rooted(root, clean)
    if resolved_within_root(root, joined) and joined.is_file():
        return clean
    stripped = _relative_to_root(clean, root_path)
    as_repo_rel = rooted(root, clean)
    if stripped is not None and resolved_within_root(root, as_repo_rel) and as_repo_rel.is_file():
        return stripped
    return None


def _effective_homepage(root: str, manifest: Manifest, findings: list[Finding]) -> str:
    """The homepage rel served by the viewer: viewer.homepage in either path form,
    defaulting to the seeded overview. An unresolvable configured value is kept
    as authored (Docsify will 404 it) and reported as a warning."""
    configured = (manifest.get("viewer") or {}).get("homepage")
    if not configured:
        return "overview.md"
    rel = _resolve_viewer_rel(root, manifest["rootPath"], configured)
    if rel is not None:
        return rel
    findings.append(
        Finding(
            "viewer-path-missing",
            "warning",
            f'viewer.homepage "{configured}" does not resolve to a file under the context root',
            configured,
        )
    )
    return strip_slash(configured)


def _default_logo(base: str) -> str:
    """The vendored Leji mark, as the given base addresses it."""
    return f"{base}assets/leji-logo.svg"


def _resolve_logo(root: str, root_path: str, logo: str | None, base: str) -> str:
    """Resolve the viewer logo URL: a configured path is served from the content
    mount (or used as-is when absolute); unset falls back to the vendored mark."""
    if not logo:
        return _default_logo(base)
    if logo.startswith("/") or re.match(r"^https?://", logo):
        return logo
    rel = _resolve_viewer_rel(root, root_path, logo)
    return f"{base}content/{rel if rel is not None else strip_slash(logo)}"


def resolve_viewer_port(manifest: Manifest, flag_port: int | None = None) -> int:
    """Preview-port precedence: explicit --port, then manifest viewer.port, then 5354 (LEJI on a phone keypad)."""
    if flag_port is not None:
        return flag_port
    viewer_cfg = manifest.get("viewer") or {}
    port = viewer_cfg.get("port")
    return port if isinstance(port, int) else 5354


@dataclass
class ViewerResult:
    written: list[str] = field(default_factory=list)
    findings: list[Finding] = field(default_factory=list)
    entries: int = 0
    #: The index entries this run projected, so a caller that renders from the same
    #: generation (the export's overview map) reads one snapshot rather than making a
    #: second one. Empty when the run refused to project anything.
    index_entries: list[dict] = field(default_factory=list)
    #: The names this run's sidebar gives the categories, by category id, for the same
    #: callers; a category without one keeps its fixed name. Empty when the run refused
    #: to project anything.
    category_names: dict[str, str] = field(default_factory=dict)


def _relative_to_root(rel_path: str, root_path: str) -> str | None:
    base = strip_slash(root_path)
    if base in ("", "."):
        return rel_path
    if rel_path.startswith(base + "/"):
        return rel_path[len(base) + 1 :]
    return None  # outside the context root: not servable from the viewer


def _html_escape(s: str) -> str:
    """Escape text for HTML element/attribute content, matching the Node SDK's
    htmlEscape byte-for-byte (& < > " '). Python's html.escape emits &#x27; for
    the apostrophe where Node emits &#39;, so we cannot use it here."""
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&#39;")
    )


def _json_for_script(value: object) -> str:
    """JSON safe to embed in a `<script type="application/json">` block: neutralize
    a closing tag and the JS line terminators U+2028/U+2029. Matches the Node
    SDK's jsonForScript (JSON.stringify then the five replacements)."""
    return (
        json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
        .replace(" ", "\\u2028")
        .replace(" ", "\\u2029")
    )


def _md_link_text(s: str) -> str:
    """Escape a string for Markdown link text (`[...]`): backslash, brackets, and
    the angle brackets that would otherwise land as live HTML (a manifest label or
    a frontmatter title reaches the generated sidebar verbatim)."""
    return re.sub(r"[\\\[\]<>]", lambda m: "\\" + m.group(0), s)


# The characters a bare CommonMark link destination may not contain: the ASCII
# control range, the space, and DEL. Percent-encoded by _md_link_dest below.
_MD_LINK_DEST_BARE_RE = re.compile(r"[\u0000-\u0020\u007f]")


def _md_link_dest(s: str) -> str:
    """Escape a string for a Markdown link destination (`(...)`): backslash, parens.
    Destinations are emitted app-root absolute (leading slash): with the viewer's
    relativePath routing, a bare rootPath-relative destination would re-resolve
    against whatever nested route is current and double-prefix; leading-slash links
    are exempt from relative resolution by Docsify's contract. Idempotent: leading
    slashes are stripped first, so an already-absolute destination (the sidebar
    builders are public API) never becomes `//...`, which Docsify routes as an
    external protocol-relative URL. Empty input stays empty, never a bare `/`.

    ASCII control characters and the space are percent-encoded, not escaped: a bare
    CommonMark destination may contain neither, so either one ENDS the destination
    and everything after it lands in the page as markdown. File names may legally
    carry both (a newline is a legal POSIX file-name byte), and the destinations here
    are built from file names, so this is a structural neutralization rather than a
    cosmetic one. Percent-encoded they still route: the local server decodes a
    request path once, and a static host decodes it the same way."""
    encoded = _MD_LINK_DEST_BARE_RE.sub(lambda m: f"%{ord(m.group(0)):02X}", s.lstrip("/"))
    escaped = re.sub(r"[\\()]", lambda m: "\\" + m.group(0), encoded)
    if not escaped:
        return ""
    return "/" + escaped


@dataclass
class TreeNode:
    rel: str
    title: str


def _is_js_word_char(ch: str) -> bool:
    """A JS regex word char ([A-Za-z0-9_]), the boundary set Node's \\b uses."""
    return ch == "_" or ("0" <= ch <= "9") or ("a" <= ch <= "z") or ("A" <= ch <= "Z")


def _prettify_dir_name(name: str) -> str:
    """Prettify a directory segment for a non-link label: separators to spaces,
    title-cased so derived labels read like curated ones. Mirrors Node's
    `\\b\\p{Ll}` upper-casing: the boundary uses JS word chars ([A-Za-z0-9_])
    while the cased char is any Unicode lowercase letter."""
    s = re.sub(r"[-_]+", " ", shown_name(name)).strip(_JS_WS)
    out: list[str] = []
    for i, ch in enumerate(s):
        cur_word = _is_js_word_char(ch)
        boundary = cur_word if i == 0 else _is_js_word_char(s[i - 1]) != cur_word
        if boundary and unicodedata.category(ch) == "Ll":
            out.append(ch.upper())
        else:
            out.append(ch)
    return "".join(out)


def _build_tree_section(nodes: list[TreeNode]) -> list[str]:
    """Render reference docs as a nested list mirroring the directory tree: folders
    are bold non-link labels, files are links; sorted by name within each
    directory. Single-child folder chains are path-compressed ("Wood Badge /
    Ticket"), so a lone reference file never sits under a stack of single-child
    bold labels."""
    root: dict = {"dirs": {}, "files": []}
    for node in sorted(nodes, key=lambda n: name_key(n.rel)):
        parts = node.rel.split("/")
        cur = root
        for seg in parts[:-1]:
            child = cur["dirs"].get(seg)
            if child is None:
                child = {"dirs": {}, "files": []}
                cur["dirs"][seg] = child
            cur = child
        cur["files"].append(node)

    lines: list[str] = []

    def render(node: dict, depth: int) -> None:
        indent = "  " * depth
        merged = [{"name": name, "dir": d} for name, d in node["dirs"].items()] + [
            {"name": f.rel.split("/")[-1], "file": f} for f in node["files"]
        ]
        merged.sort(key=lambda e: name_key(e["name"]))
        for e in merged:
            if "dir" in e:
                # Path-compress single-child chains: a folder holding nothing but
                # one subfolder merges its label.
                names = [e["name"]]
                d = e["dir"]
                while not d["files"] and len(d["dirs"]) == 1:
                    child_name, child = next(iter(d["dirs"].items()))
                    names.append(child_name)
                    d = child
                label = " / ".join(_prettify_dir_name(n) for n in names)
                lines.append(f"{indent}- **{label}**")
                render(d, depth + 1)
            else:
                f = e["file"]
                lines.append(f"{indent}- [{_md_link_text(f.title)}]({_md_link_dest(f.rel)})")

    render(root, 0)
    return lines


@dataclass
class SidebarEntry:
    """A sidebar entry: rootPath-relative link target and display title. A
    document's kind and record date are page-level metadata (the classification
    chip), not sidebar decoration."""

    rel: str
    title: str


@dataclass
class SidebarGroup:
    """A spine group: one curated index file's winners, labeled by its H1."""

    label: str
    entries: list[SidebarEntry]
    #: True when a decisions-category index file contributed this group, so the
    #: generated decisions page leads it. Same-labeled groups merge, so the flag is
    #: the union over the merged ones.
    decisions: bool = False


def _entry_line(indent: str, e: SidebarEntry) -> str:
    """Render one sidebar link line."""
    return f"{indent}- [{_md_link_text(e.title)}]({_md_link_dest(e.rel)})"


def build_sidebar(
    manifest: Manifest,
    groups: list[SidebarGroup],
    tree: list[TreeNode] | None = None,
    pins: list[SidebarEntry] | None = None,
    boot_pinned: bool = False,
) -> str:
    """Project a deterministic Docsify sidebar, two zones: the governed spine on
    top (boot profile, then any pinned pages, then one group per curated index
    file, labeled by the index file's own H1 in manifest order), and below a
    divider the reference-docs directory tree (browse zone). Membership follows
    selector resolution: a document appears in the group of the index file whose
    selector won it. Paths relative to rootPath."""
    if tree is None:
        tree = []
    if pins is None:
        pins = []
    # Boot profile and pins above a divider, then index-file groups, then the tree.
    top_lines: list[str] = []
    boot = _relative_to_root(manifest["bootProfilePath"], manifest["rootPath"])
    # Emoji inside the link text so the label stays on one line (links render as
    # block elements; an emoji outside would wrap above). A pinned boot profile
    # replaces this default line with the team's own label and position.
    if boot and not boot_pinned:
        top_lines.append(f"- [{BOOT_EMOJI} Boot profile]({_md_link_dest(boot)})")
    for pin in pins:
        top_lines.append(_entry_line("", pin))
    group_lines: list[str] = []
    for group in groups:
        if not group.entries:
            continue
        # Bold labels: the sidebar-collapse plugin treats a strong label with a
        # nested list as a collapsible folder, matching hand-built sidebars.
        group_lines.append(f"- **{_md_link_text(group.label)}**")
        # The generated decisions index leads its own group, the way the generated
        # Manifest page leads the pins: the summary first, then the records it lists.
        if group.decisions:
            group_lines.append(
                _entry_line("  ", SidebarEntry(rel=DECISIONS_REL, title="Decisions index"))
            )
        group_lines.extend(_build_group_tree(group.entries, group.label))
    # The browse zone renders as one collapsed "Reference" folder, not a bare
    # spill of links: a curated layer reads as pins + governed groups, with the
    # ungoverned tier behind a single, deliberately-named drawer.
    raw_tree = _build_tree_section(tree)
    tree_lines = ["- **Reference**", *(f"  {line}" for line in raw_tree)] if raw_tree else []
    sections = ["\n".join(s) for s in (top_lines, group_lines, tree_lines) if s]
    return "\n\n---\n\n".join(sections) + "\n"


def _group_label(root: str, index_rel: str) -> str:
    """An index file's group label: its first H1 (frontmatter title wins), else a
    prettified filename. The author's H1 carries any emoji or phrasing. An index file in
    leji's private folder is labelled as one with neither."""
    return _stem_title(index_rel) if private_paths(root)(index_rel) else _doc_title(root, index_rel)


def _build_group_tree(entries: list[SidebarEntry], label: str = "") -> list[str]:
    """Render a group's members as a nested tree mirroring their real directory
    structure: the members' longest common directory prefix is stripped (so a
    group whose content lives under one directory doesn't repeat it), deeper
    directories become bold sub-labels, and files render as links. Real
    repositories are not flat; the sidebar shouldn't be.

    The members arrive in their group's final sequence and the tree keeps it: each
    one streams into insertion-ordered children, so a file sits where it was
    declared and a directory sits at its first member's place, recursively. The
    uncurated browse zone has no declared order and sorts by name instead
    (``_build_tree_section``)."""

    # Longest common directory prefix across all members.
    def dir_of(rel: str) -> list[str]:
        return rel.split("/")[:-1]

    prefix = dir_of(entries[0].rel)
    for e in entries[1:]:
        d = dir_of(e.rel)
        i = 0
        while i < len(prefix) and i < len(d) and prefix[i] == d[i]:
            i += 1
        prefix = prefix[:i]
    strip = len(prefix)

    # A top-level directory whose name matches the group's own label (the
    # emoji-stripped comparison) is hoisted away, so "💼 Business" never wraps a
    # redundant "Business" level while outlier members stay as siblings. Dropping
    # the segment as each member streams in IS the hoist: same tree, and the
    # promoted content keeps the place its first member had. Mirrors Node's
    # /[^\p{L}\p{N} ]/gu strip via unicodedata categories.
    label_key = (
        "".join(ch for ch in label if unicodedata.category(ch)[0] in ("L", "N") or ch == " ")
        .strip(_JS_WS)
        .lower()
    )

    # Each node holds its children in arrival order, directories and files
    # interleaved, beside a name index of its subdirectories.
    root_node: dict = {"children": [], "dirs": {}}
    for e in entries:
        parts = e.rel.split("/")[strip:]
        if len(parts) > 1 and label_key != "" and _prettify_dir_name(parts[0]).lower() == label_key:
            parts = parts[1:]
        cur = root_node
        for seg in parts[:-1]:
            child = cur["dirs"].get(seg)
            if child is None:
                child = {"children": [], "dirs": {}}
                cur["dirs"][seg] = child
                cur["children"].append({"name": seg, "dir": child})
            cur = child
        cur["children"].append({"name": parts[-1], "file": e})

    lines: list[str] = []

    def render(node: dict, depth: int) -> None:
        indent = "  " * (depth + 1)
        for e in node["children"]:
            if "dir" in e:
                lines.append(f"{indent}- **{_md_link_text(_prettify_dir_name(e['name']))}**")
                render(e["dir"], depth + 1)
            else:
                lines.append(_entry_line(indent, e["file"]))

    render(root_node, 0)
    return lines


@dataclass
class _IndexPage:
    """What one index file put in the sidebar's groups: the category that declares it, its
    label, and the rootPath-relative paths of the documents its selectors won."""

    category: str
    label: str
    rels: list[str]


def _sidebar_names(manifest: Manifest, pages: list[_IndexPage], pinned: set[str]) -> dict[str, str]:
    """The names the printed sidebar gives the categories. An index file counts when at
    least one of its own documents is still listed in a group, so one whose documents are
    all pinned gives nothing, also where another file keeps a group of the same label in
    print. A category takes the one label its counting index files share; with several
    labels, or with an emoji set for it in `viewer.categoryEmojis`, an empty one included,
    it takes none."""
    configured = (manifest.get("viewer") or {}).get("categoryEmojis") or {}
    names: dict[str, str] = {}
    for category in CATEGORY_IDS:
        if category in configured:
            continue
        labels = {
            page.label
            for page in pages
            if page.category == category and any(rel not in pinned for rel in page.rels)
        }
        if len(labels) == 1:
            names[category] = labels.pop()
    return names


def build_sidebar_groups(root: str, manifest: Manifest, entries: list[dict]) -> list[SidebarGroup]:
    """Compute the spine groups: one per curated index file, in manifest order
    (categories in canonical order, index files in their declared array order),
    containing the governed documents whose winning selector that file declared.
    Index files that share the same H1 label MERGE into one group: a topical
    group (a product area, a program) spans categories by splitting into
    per-category index files under one shared label. Documents outside rootPath
    are not servable and are skipped. An agent profile is labeled by its
    frontmatter `name` in whichever group lists it."""
    return _groups_and_pages(root, manifest, entries)[0]


def _groups_and_pages(
    root: str, manifest: Manifest, entries: list[dict]
) -> tuple[list[SidebarGroup], list[_IndexPage]]:
    """`build_sidebar_groups`, and what each index file put in the groups before those of
    one label were merged."""
    assignments, _findings, _shadowed = resolve_category_assignments(root, manifest)
    by_path = {e["path"]: e for e in entries}
    profiles = {p.rel_path: p.frontmatter for p in _servable_profile_set(root, manifest)}
    groups: list[SidebarGroup] = []
    pages: list[_IndexPage] = []
    seen: set[str] = set()
    for category in CATEGORY_IDS:
        for index_rel in (manifest["categories"].get(category) or {}).get("indexes", []):
            if index_rel in seen:
                continue
            seen.add(index_rel)
            # One index file's contribution, ordered on its own: the declared
            # position first, then the path in UTF-8 byte order, which is the
            # tiebreak among the documents one directory entry expanded to (they
            # share its single position). The position is spent here; what carries
            # onward is the member sequence itself.
            claimed: list[tuple[int, bytes, SidebarEntry]] = []
            for rel_path in sorted(assignments, key=name_key):
                a = assignments[rel_path]
                if a.index_rel != index_rel:
                    continue
                entry = by_path.get(rel_path)
                if not entry:
                    continue
                rel = _relative_to_root(rel_path, manifest["rootPath"])
                if rel is None:
                    continue
                # A profile the `agents` map binds from outside the profiles directory
                # is category content, governed through an index; it takes its `name`
                # here as the Agents group's members do.
                claimed.append(
                    (
                        a.order,
                        name_key(rel, strict=True),
                        SidebarEntry(
                            rel=rel,
                            title=_profile_label(
                                profiles.get(rel_path),
                                root,
                                rel_path,
                                rel,
                                category == "decisions",
                            ),
                        ),
                    )
                )
            claimed.sort(key=lambda c: (c[0], c[1]))
            members: list[SidebarEntry] = [c[2] for c in claimed]
            if not members:
                continue
            label = _group_label(root, index_rel)
            groups.append(
                SidebarGroup(label=label, entries=members, decisions=category == "decisions")
            )
            pages.append(_IndexPage(category, label, [e.rel for e in members]))
    # Agent profiles are artifacts outside category content, so the sidebar
    # surfaces them from the profile scan as their own group (label curated via
    # viewer.agentsLabel; first in derived order, reorderable by groupOrder).
    agent_members: list[SidebarEntry] = []
    for p in scan_agent_profiles(root, manifest):
        rel = _relative_to_root(p.rel_path, manifest["rootPath"])
        if rel is None:
            continue
        # A declared profiles directory can name a private role; its files are not
        # servable, so neither is the label lifted out of one. The route would 404
        # anyway. This keeps the bytes out of the sidebar that links it.
        if not _servable_source(root, p.rel_path):
            continue
        agent_members.append(
            SidebarEntry(rel=rel, title=_profile_label(p.frontmatter, root, p.rel_path, rel))
        )
    if agent_members:
        agents_label = (manifest.get("viewer") or {}).get("agentsLabel")
        groups.insert(
            0,
            SidebarGroup(
                label=agents_label if agents_label is not None else DEFAULT_AGENTS_LABEL,
                entries=agent_members,
            ),
        )
    # Merge same-labeled groups, keeping first-occurrence order. Whole ordered
    # contributions are appended, never re-sorted: two index files' positions are
    # numbered independently, so a merged group's sequence is source order first
    # (categories canonical, index files as the manifest declares them) and the
    # declared order inside each. The list below IS that sequence; nothing
    # downstream reorders it.
    merged: list[SidebarGroup] = []
    by_label: dict[str, SidebarGroup] = {}
    for g in groups:
        existing = by_label.get(g.label)
        if existing is not None:
            existing.entries.extend(g.entries)
            if g.decisions:
                existing.decisions = True
        else:
            by_label[g.label] = g
            merged.append(g)
    # viewer.groupOrder curates group sequence by exact label: listed groups come
    # first in the given order; unlisted groups follow in derived order.
    order = (manifest.get("viewer") or {}).get("groupOrder") or []
    if order:
        ranks = {
            id(g): (order.index(g.label) if g.label in order else len(order) + i)
            for i, g in enumerate(merged)
        }
        merged.sort(key=lambda g: ranks[id(g)])
    return merged, pages


def _doc_title(root: str, rel_path: str) -> str:
    """Display title for a reference doc: frontmatter title, else first body heading,
    else a prettified filename, or the filename itself where prettifying leaves nothing."""
    text = read_governed_text(rooted(root, rel_path))
    fm = parse_frontmatter(text)
    title = (fm.data or {}).get("title")
    if isinstance(title, str) and title.strip(_JS_WS) != "":
        return title.strip(_JS_WS)
    heading = first_heading(fm.body)
    if heading is not None:
        return heading
    return _stem_title(rel_path)


def _stem_title(rel_path: str) -> str:
    """The display title of a document that gives none: its prettified filename."""
    base = posixpath.basename(rel_path)
    stem = base.removesuffix(".md") or base
    return re.sub(r"[-_]+", " ", stem).strip(_JS_WS) or stem


def _filename_label(root_rel: str) -> str:
    """A filename-derived sidebar label: all-caps stems stay as-is (TODO, ICP),
    a root README reads "Home", a nested README reads "Overview", everything else
    prettifies to title case."""
    stem = re.sub(r"\.md$", "", posixpath.basename(root_rel), flags=re.IGNORECASE)
    if stem.lower() == "readme":
        return "Overview" if "/" in root_rel else "Home"
    if re.match(r"^[A-Z0-9]+([-_][A-Z0-9]+)*$", stem) and re.search(r"[A-Z]", stem):
        return re.sub(r"[-_]+", " ", stem)
    return _prettify_dir_name(stem)


def _sidebar_label(root: str, rel_path: str, root_rel: str, decision: bool = False) -> str:
    """Sidebar label for a document: the declared frontmatter `title` wins;
    otherwise the filename, cleaned up. Deliberately NOT the H1: hand-built
    sidebars use short curated labels, and filenames are the curated short name a
    repository already has. The H1 stays the document's title everywhere else
    (page, index).

    A decision record's title is prefixed with its number (`0001. Title`), so a
    reader holding the number finds the record in the sidebar. The filename label
    already carries the number, so it takes no prefix."""
    text = read_governed_text(rooted(root, rel_path))
    fm = parse_frontmatter(text)
    title = (fm.data or {}).get("title")
    if isinstance(title, str) and title.strip(_JS_WS) != "":
        number = _decision_number(rel_path) if decision else ""
        return title.strip(_JS_WS) if number == "" else f"{number}. {title.strip(_JS_WS)}"
    return _filename_label(root_rel)


def _profile_label(
    frontmatter: dict | None,
    root: str,
    rel_path: str,
    root_rel: str,
    decision: bool = False,
) -> str:
    """Sidebar label for a document that may be an agent profile: one function labels
    a profile wherever the sidebar lists it. A profile's frontmatter `name`, when it
    is a non-blank string, wins (the profile schema has no `title` to curate);
    anything else, a non-profile included (no frontmatter given), takes
    :func:`_sidebar_label`. The trim is strip(_JS_WS), not the default strip(): the
    reference trims with JS `.trim()`, whose whitespace set differs (it strips U+FEFF)."""
    name = (frontmatter or {}).get("name")
    if isinstance(name, str) and name.strip(_JS_WS) != "":
        return name.strip(_JS_WS)
    return _sidebar_label(root, rel_path, root_rel, decision)


# The overview homepage, named relative to the context root: the one content path the
# tool seeds, and the one whose read renders the layer map into it. Shared by
# generation, the local server's route, and the export's copy.
OVERVIEW_REL = "overview.md"

#: The generated decisions index, named beside `_manifest.md` under the same
#: reserved-underscore convention: written into the viewer dir, served under the
#: content root, copied into an export.
DECISIONS_REL = "_decisions.md"

#: The generated route list, under the same reserved-underscore convention: every
#: markdown path the content root serves, which the boot script reads before each
#: document fetch. Written into the viewer dir, served under the content root from the
#: sidebar's live generation, copied into an export.
ROUTES_REL = "_routes.json"

#: The generated not-found page, beside the route list: what the viewer renders for a
#: route the list does not name. Served and exported like `_manifest.md`.
NOT_FOUND_REL = "_404.md"

#: The not-found page's bytes, fixed and identical in every SDK.
NOT_FOUND_PAGE = (
    "# Not found\n\nThis context layer has no page at this address. The sidebar lists the"
    " pages this context layer has, and the search box finds one by its text.\n\n"
    "[Back to the start page](/)\n"
)


def has_decisions_page(manifest: Manifest) -> bool:
    """True when the layer declares a decisions category. The page, its sidebar
    entry, and its copy into an export exist for exactly those layers: the category
    is optional, and a layer without one has no decisions to list."""
    return bool((manifest["categories"].get("decisions") or {}).get("indexes"))


def _reference_tree(root: str, manifest: Manifest, governed_paths: set[str]) -> list[TreeNode]:
    """The browse zone: every markdown file under rootPath that is NOT governed
    (in the index), NOT viewer/layer chrome (boot profile, agent profiles, the
    category index files, overview.md, the generated _sidebar.md), and stays under
    rootPath. Generated artifacts live in the root `.leji/`, which the walk skips as
    a dot-dir even when rootPath is `.`; a path that leads into leji's private folder is
    left out."""
    root_dir_rel = strip_slash(manifest["rootPath"]) or "."
    profiles_dir = effective_agent_profiles_path(manifest)
    index_files: set[str] = set()
    for cat in CATEGORY_IDS:
        for f in (manifest["categories"].get(cat) or {}).get("indexes", []):
            index_files.add(f)
    overview_rel = OVERVIEW_REL if root_dir_rel == "." else f"{root_dir_rel}/{OVERVIEW_REL}"
    sidebar_rel = "_sidebar.md" if root_dir_rel == "." else f"{root_dir_rel}/_sidebar.md"
    manifest_page_rel = "_manifest.md" if root_dir_rel == "." else f"{root_dir_rel}/_manifest.md"
    decisions_page_rel = DECISIONS_REL if root_dir_rel == "." else f"{root_dir_rel}/{DECISIONS_REL}"
    nodes: list[TreeNode] = []
    for rel in walk_tree(root, root_dir_rel, private_paths(root)):
        if rel in governed_paths:
            continue
        if rel == manifest["bootProfilePath"]:
            continue
        if under_path(rel, profiles_dir):
            continue
        if rel in index_files:
            continue
        if rel in (overview_rel, sidebar_rel, manifest_page_rel, decisions_page_rel):
            continue
        r = _relative_to_root(rel, manifest["rootPath"])
        if r is None:
            continue
        nodes.append(TreeNode(rel=r, title=_sidebar_label(root, rel, r)))
    return nodes


# The overview homepage is seeded once and then user-owned. The markers are the
# author's placement mark for the layer map: the map is substituted between them at
# render time, by the viewer and by `leji export`, and the file itself is never
# rewritten.
MAP_START = "<!-- leji:generated-map:start -->"
MAP_END = "<!-- leji:generated-map:end -->"

# The line the seed leaves between the markers, so a reader of the source file knows
# why the span is empty. Whatever an author leaves there is ignored at render, this
# line included.
_MAP_PLACEHOLDER = "<!-- the layer map is rendered here by the viewer and by leji export -->"


def build_layer_map(
    manifest: Manifest, entries: list[dict], names: dict[str, str] | None = None
) -> str:
    """A deterministic mermaid map of the layer: boot profile -> populated
    categories with document counts. Deliberately category-altitude: per-document
    nodes turn unreadable past a handful of docs, so the map never lists
    documents (the sidebar already does that legibly). A category is named as `names`
    has it, made safe for a node label; one it does not name, or whose name has nothing
    left there, keeps its fixed name."""
    lines = ["flowchart LR", f'  boot["{BOOT_EMOJI} Boot profile"]']
    for category in CATEGORY_IDS:
        count = sum(1 for e in entries if e.get("category") == category)
        if count == 0:
            continue
        given = _mermaid_name((names or {}).get(category, ""))
        name = _fixed_category_name(manifest, category) if given == _NO_MERMAID_LABEL else given
        cat_id = "cat_" + category
        docs = "1 doc" if count == 1 else f"{count} docs"
        lines.append(f'  {cat_id}["{name} · {docs}"]')
        lines.append(f"  boot --> {cat_id}")
    return "\n".join(lines)


def _map_block(manifest: Manifest, entries: list[dict], names: dict[str, str] | None) -> str:
    layer_map = build_layer_map(manifest, entries, names)
    return MAP_START + "\n```mermaid\n" + layer_map + "\n```\n" + MAP_END


class RenderedOverview(NamedTuple):
    """The overview homepage as it is read: the rendered text, and whether the marker
    pair was there to render into."""

    text: str
    markers_found: bool


def render_overview(
    source: str, manifest: Manifest, entries: list[dict], names: dict[str, str] | None = None
) -> RenderedOverview:
    """The overview homepage as it is READ, never as it is stored: the source bytes
    with the marked span replaced by the map this index projects. The one function
    behind both consumers (the local server renders it per fetch, the export renders
    the copy it writes), so the served and the exported page carry the same bytes.

    Whatever stands between the markers in source is ignored: the map is derived from
    the index, so the file is never rewritten to hold it. Without the marker pair there
    is nowhere to put the map, and the source is returned unchanged (markers_found
    False) for the caller to warn about."""
    start = source.find(MAP_START)
    end = source.find(MAP_END)
    if start < 0 or end <= start:
        return RenderedOverview(source, False)
    return RenderedOverview(
        source[:start] + _map_block(manifest, entries, names) + source[end + len(MAP_END) :], True
    )


def _build_overview_seed(manifest: Manifest) -> str:
    """The starter overview/home page: a short explainer the owner can edit freely,
    plus the empty marker pair the layer map is rendered into. Written once, when no
    overview.md stands at the content root, and never rewritten after that."""
    name = manifest["name"]
    return (
        f"# {name}\n"
        "\n"
        f"This is the **Leji context layer** for `{name}`: the shared, validated context\n"
        "people and coding agents read before working in this repository. Start with the boot\n"
        "profile, then browse the categories in the sidebar.\n"
        "\n"
        "This page is yours to edit. The map below is rendered between the markers by the viewer\n"
        "and by `leji export`; this file is never rewritten.\n"
        "\n"
        f"{MAP_START}\n"
        f"{_MAP_PLACEHOLDER}\n"
        f"{MAP_END}\n"
        "\n"
        "- Write a ```mermaid code block in any document and it renders as a diagram here.\n"
        "- Run `leji conformance` to see the level this layer claims and verifies.\n"
    )


_MANIFEST_CTRL_RE = re.compile("[\u0000-\u001f\u007f-\u009f]+")
_MANIFEST_WS_RE = re.compile("[ \t\n\r\f\x0b]+")
_MERMAID_STRUCT_RE = re.compile(r"[\[\]{}()<>|`]")
_SHORT_PIN_RE = re.compile(r"^[0-9a-fA-F]{7,}$")


def _manifest_normalize(s: str) -> str:
    """Collapse control chars and whitespace runs to single spaces, then trim (the
    shared prefix of _esc, _code_span, and _mermaid_label)."""
    s = _MANIFEST_CTRL_RE.sub(" ", s)
    s = _MANIFEST_WS_RE.sub(" ", s)
    return s.strip(_JS_WS)


def _esc(s: str) -> str:
    """Normalize a value to one safe markdown-inline token: strip control chars,
    collapse whitespace, trim, then neutralize the characters that could break
    markdown structure or inject HTML (backslash, backtick, pipe, angle brackets),
    in that order. Mirrors the Node SDK's esc."""
    s = _manifest_normalize(s)
    return (
        s.replace("\\", "\\\\")
        .replace("`", "\\`")
        .replace("|", "\\|")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def _code_span(s: str) -> str:
    """Render a value as a code span when safe (no backtick after control
    normalization), escaping the pipe so it survives a table cell; otherwise fall
    back to plain escaped text so a stray backtick can never corrupt the row."""
    norm = _manifest_normalize(s)
    if "`" in norm:
        return _esc(s)
    return "`" + norm.replace("|", "\\|") + "`"


def _short_pin(pin: str) -> str:
    """A hex commit pin shown short; any other locator shown verbatim."""
    return pin[:12] if _SHORT_PIN_RE.match(pin) else pin


def _pin_drift_label(r: dict) -> str:
    """Human-readable pin drift, from git-derived counts only (never a wall-clock
    value) so the page stays byte-deterministic across the three SDKs."""
    state = r.get("state")
    ahead = r.get("ahead")
    behind = r.get("behind")
    a = ahead if ahead is not None else "?"
    b = behind if behind is not None else "?"
    if state == "up-to-date":
        return "up-to-date"
    if state == "ahead":
        return f"ahead {a}"
    if state == "behind":
        return f"behind {b}"
    if state == "diverged":
        return f"diverged (ahead {a}, behind {b})"
    if state == "unrelated":
        return "unrelated"
    return "unknown"


# What _mermaid_label answers for a string with nothing left to show.
_NO_MERMAID_LABEL = "?"


def _mermaid_label(s: str) -> str:
    """Escape a string for a quoted mermaid node label `["..."]`: collapse
    control/whitespace, map `"` to the mermaid entity, and replace the structural
    characters that break mermaid parsing. Empty maps to `?`."""
    t = _manifest_normalize(s)
    t = t.replace('"', "#quot;")
    t = _MERMAID_STRUCT_RE.sub(" ", t)
    t = re.sub(r" +", " ", t)
    t = t.strip(_JS_WS)
    return t if t != "" else _NO_MERMAID_LABEL


# What goes between the two parts of a notation: U+2060, which shows nothing and allows no
# line break.
_SPLIT = "\\1\u2060\\2"

# Mermaid's own form of a character entity.
_MERMAID_ENTITY_RE = re.compile(r"(#)([A-Za-z0-9_]+;)")

# The HTML entities a browser reads without their semicolon too.
_BARE_ENTITIES = (
    "AElig|AMP|COPY|ETH|GT|LT|QUOT|REG|THORN|[AEIOUYaeiouy]acute|[AEIOUaeiou]circ"
    "|[AEIOUaeiou]grave|[ANOano]tilde|[AEIOUaeiouy]uml|[Aa]ring|[Cc]cedil|[Oo]slash|acute"
    "|aelig|amp|brvbar|cedil|cent|copy|curren|deg|divide|eth|frac12|frac14|frac34|gt|iexcl"
    "|iquest|laquo|lt|macr|micro|middot|nbsp|not|ordf|ordm|para|plusmn|pound|quot|raquo|reg"
    "|sect|shy|sup[123]|szlig|thorn|times|uml|yen"
)

# The space characters a browser's \s matches in a name with no control character, as a
# set.
_SPACES = " \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

# What mermaid reads in a node label or, for the last three, anywhere in the source of a
# diagram, each in the two parts it stops being read as when they are split: an icon, a line
# break, an HTML entity, the two marks mermaid writes for an entity of its own, a comment
# after a line separator, a direction line, and the name of another kind of diagram.
_NOTATIONS = [
    re.compile(r"(fa[bklrs]?:)(fa-)"),
    re.compile(r"(\\)(n)"),
    re.compile(rf"(&)(#[0-9]|#[Xx][0-9A-Fa-f]|[A-Za-z][A-Za-z0-9]*;|{_BARE_ENTITIES})"),
    re.compile("(\ufb02)(\u00b0)"),
    re.compile("(\u00b6)(\u00df)"),
    re.compile(f"([\u2028\u2029][{_SPACES}]*%)(%)"),
    re.compile(f"(d)(irection[{_SPACES}]+(?:TB|BT|RL|LR|TD))"),
    re.compile("(C4)(Container|Component|Dynamic|Deployment)"),
]

# What docsify turns into a backtick and into a colon before mermaid has the diagram, each
# with where it is split. It writes the second for a name's own colons too, so a name can
# hold the start of one and a colon. Two of them can share characters, so a name with one is
# split at every start.
_PLACEHOLDERS = [
    (re.compile("@DOCSIFY_QM@"), re.compile("(@)(DOCSIFY_QM)")),
    (re.compile("__colon(?:__|_?:)"), re.compile("(__)(colon)")),
]

# What mermaid takes for a style line, and drops the last semicolon of, and the words in it
# that make it one.
_STYLE_LINE_RE = re.compile(f"(?:style|classDef)[^\u2028\u2029]*:[^{_SPACES}]*#[^\u2028\u2029]*;")
_STYLE_WORD_RE = re.compile("(sty|class)(le|Def)")


def _mermaid_name(s: str) -> str:
    """A category's name as a node label: _mermaid_label, with every notation docsify or
    mermaid would read in it split, so the map shows the characters the title holds. A name
    with no notation is _mermaid_label's. Mirrors the Node SDK's mermaidName."""
    # Mermaid's own entities go first: the label writes one for a quote.
    t = _mermaid_label(_MERMAID_ENTITY_RE.sub(_SPLIT, s))
    for placeholder, start in _PLACEHOLDERS:
        if placeholder.search(t):
            t = start.sub(_SPLIT, t)
    for notation in _NOTATIONS:
        t = notation.sub(_SPLIT, t)
    # A formula stands between two pairs of dollar signs.
    if t.count("$$") >= 2:
        t = t.replace("$", "$\u2060")
    return _STYLE_LINE_RE.sub(lambda line: _STYLE_WORD_RE.sub(_SPLIT, line[0]), t)


def build_manifest_page(manifest: Manifest, statuses: list[dict]) -> str:
    """The generated "Manifest" page: a human-friendly view of `leji.json` plus the
    local federation diagnostics (hydration + pin drift). Written as generated chrome
    to the gitignored `.leji/viewer/`, regenerated every run, never committed.
    Declaration-driven (the manifest is truth; mount status is joined by name).
    Deterministic by construction: declared values plus git-derived (never
    wall-clock, never networked) state, so the three SDKs emit identical bytes."""
    viewer_cfg = manifest.get("viewer") or {}
    title = effective_viewer_title(manifest)
    lines: list[str] = [
        f"# {_esc(title)}: Manifest",
        "",
        "A human-readable view of this layer's `leji.json`.",
        "",
        "> **Declared** values come straight from the manifest. **Observed** values "
        + "(mount availability and drift) are read from local projections and Git objects"
        + "; no network fetch is performed.",
        "",
        "## Identity",
        "",
        "| Field | Declared |",
        "| --- | --- |",
        f"| Name | {_code_span(manifest['name'])} |",
    ]
    if manifest.get("description"):
        lines.append(f"| Description | {_esc(manifest['description'])} |")
    lines.append(f"| Spec line | {_code_span(manifest['leji'])} |")
    owner = (manifest.get("owners") or {}).get("primary")
    if owner:
        owner_line = f"| Owner | {_esc(owner['name'])}"
        if owner.get("contact"):
            owner_line += f" ({_code_span(owner['contact'])})"
        owner_line += " |"
        lines.append(owner_line)
    claimed = (manifest.get("conformance") or {}).get("claimedLevel")
    if claimed:
        lines.append(
            f"| Conformance | claims `{_esc(claimed)}` (run `leji conformance` to verify) |"
        )
    else:
        lines.append("| Conformance | no level claimed |")

    lines.extend(["", "## Entrypoints", "", "| Purpose | Path |", "| --- | --- |"])
    lines.append(f"| Boot profile | {_code_span(manifest['bootProfilePath'])} |")
    lines.append(f"| Context root | {_code_span(manifest['rootPath'])} |")
    machine = manifest.get("machine") or {}
    if machine.get("indexPath"):
        lines.append(f"| Context index | {_code_span(machine['indexPath'])} |")
    if machine.get("changelogPath"):
        lines.append(f"| Changelog | {_code_span(machine['changelogPath'])} |")
    if machine.get("agentProfilesPath"):
        lines.append(f"| Agent profiles | {_code_span(machine['agentProfilesPath'])} |")
    if machine.get("decisionRecordsPath"):
        lines.append(f"| Decision records | {_code_span(machine['decisionRecordsPath'])} |")

    # Categories: a count summary of the declared index files. The documents
    # themselves are enumerated by the sidebar (grouped by category), so listing
    # their paths here would only duplicate that; the fact worth surfacing is shape.
    def _index_count(c: str) -> int:
        return len((manifest["categories"].get(c) or {}).get("indexes") or [])

    populated = [c for c in CATEGORY_IDS if _index_count(c) > 0]
    if populated:
        summary = " · ".join(f"{CATEGORY_LABELS[c]} {_index_count(c)}" for c in populated)
        lines.extend(
            [
                "",
                "## Categories",
                "",
                f"**Declared index files:** {summary}. The documents themselves are in "
                + "the sidebar, grouped by category.",
            ]
        )

    agents = manifest.get("agents") or {}
    roles = sorted(agents.keys(), key=lambda s: s.encode("utf-8"))
    if roles:
        lines.extend(["", "## Agents", "", "| Role | Profile |", "| --- | --- |"])
        for role in roles:
            lines.append(f"| {_code_span(role)} | {_code_span(agents[role])} |")

    # Actors, when declared: this page renders the manifest, so a declared top-level
    # key that it silently omitted would make the page wrong for the layers using it.
    # One row per (actor, role), because the command is keyed by the pair.
    actors = manifest.get("actors") or {}
    actor_ids = sorted(actors.keys(), key=lambda s: s.encode("utf-8"))
    if actor_ids:
        lines.extend(["", "## Actors", "", "| Actor | Role | Command |", "| --- | --- | --- |"])
        for actor_id in actor_ids:
            actor = actors[actor_id]
            for role in sorted(actor.get("roles") or [], key=lambda s: s.encode("utf-8")):
                command = (actor.get("commands") or {}).get(role)
                rendered = _code_span(command) if command else "—"
                lines.append(f"| {_code_span(actor_id)} | {_code_span(role)} | {rendered} |")

    # Federation gets the visual weight: it is the operational view unique to this
    # page. Graph first (composition at a glance), then an observed-state summary,
    # then the evidence table. Declaration-driven and byte-sorted by name; a mount
    # with no matching status is `unknown`, an absent optional field an em dash.
    mounts_list = sorted(
        (manifest.get("federation") or {}).get("mounts") or [],
        key=lambda d: d["name"].encode("utf-8"),
    )
    lines.extend(["", "## Federation", ""])
    if not mounts_list:
        lines.append("No federated mounts are declared for this layer.")
    else:
        status_by_name = {s["name"]: s for s in statuses}
        if viewer_cfg.get("mermaid") is not False:
            graph = ["```mermaid", "flowchart LR", f'   host["{_mermaid_label(title)}"]']
            for i, d in enumerate(mounts_list):
                graph.append(f'   m{i}["{_mermaid_label(d["name"])}"]')
                graph.append(f"   host --> m{i}")
            graph.extend(["```", ""])
            lines.extend(graph)
        hydrated = sum(
            1 for d in mounts_list if (status_by_name.get(d["name"]) or {}).get("present")
        )
        # Drift = any known non-current relationship to the pin (ahead/behind/diverged/
        # unrelated); only `unknown` (uncomputable locally) is left out of the count.
        drifting = sum(
            1
            for d in mounts_list
            if ((status_by_name.get(d["name"]) or {}).get("pinReport") or {}).get("state")
            in ("ahead", "behind", "diverged", "unrelated")
        )
        summary = (
            f"**Observed:** {hydrated}/{len(mounts_list)} mounts hydrated locally "
            f"· {drifting} drifting from pin."
        )
        lines.extend([summary, ""])
        # The table stays operational (status + provenance); the descriptive Role is a
        # sentence per mount, so it reads as a list below rather than widening a cell.
        lines.append("| Mount | Availability | Drift | Owner | Pin | Source |")
        lines.append("| --- | --- | --- | --- | --- | --- |")
        for d in mounts_list:
            s = status_by_name.get(d["name"])
            if s is not None:
                availability = "hydrated" if s.get("present") else "not hydrated"
                drift = _pin_drift_label(s["pinReport"])
            else:
                availability = "unknown"
                drift = "unknown"
            owner_cell = _esc(d["owner"]["name"]) if (d.get("owner") or {}).get("name") else "—"
            source_cell = _code_span(d["source"]) if d.get("source") else "—"
            if d.get("pin"):
                pin_cell = _code_span(_short_pin(d["pin"]))
                if d.get("trackingRef"):
                    pin_cell += f" @ {_code_span(d['trackingRef'])}"
            else:
                pin_cell = "—"
            lines.append(
                f"| {_esc(d['name'])} | {availability} | {drift} | {owner_cell} | "
                f"{pin_cell} | {source_cell} |"
            )
        lines.append("")
        lines.append(
            "> `not hydrated` / `unknown` are normal degraded reads; ordinary "
            "validation never fails just because a mount is unavailable (opt-in "
            "federation enforcement is separate). Run `leji mounts hydrate`, then "
            "regenerate the viewer to refresh."
        )
        roled = [d for d in mounts_list if d.get("role")]
        if roled:
            lines.extend(["", "**Roles**", ""])
            for d in roled:
                lines.append(f"- **{_esc(d['name'])}**: {_esc(d['role'])}")
    lines.append("")
    return "\n".join(lines)


# The displayed decision number: the leading digit run of a `NNNN-slug.md` file
# name, exactly as written, so a layer's conventional `0006` renders `0006` and a
# deliberate gap in the series stays visible. Presentation only: validate's
# decision_number_key strips leading zeros so `0017` and `17` collide as one
# identity, which is the wrong answer for a column people read. A file name that
# does not carry the convention has no number and renders blank.
_DECISION_NUMBER_DISPLAY_RE = re.compile(r"^([0-9]+)-[^\n]+\.md\Z")


def _decision_number(rel_path: str) -> str:
    m = _DECISION_NUMBER_DISPLAY_RE.match(posixpath.basename(rel_path))
    return m.group(1) if m else ""


def _inert_text(s: str) -> str:
    """Authored text that cannot become active markdown: _esc handles the control
    characters, the pipe, the backtick and the angle brackets, and the brackets are
    escaped after it, never before, so a literal backslash is not double-counted.

    ONE helper for both roles on the decisions page, because both need exactly this.
    As link text, an unescaped `]` closes the link early and the rest of the title
    lands as page markdown. As a plain cell, an unescaped `[...](...)` IS a link,
    which would make a status value, a date, an unresolvable id, or an unservable
    record's title render as one, breaking the plain-text status contract and the
    rule that a record outside the context root is named and never linked. _esc
    alone leaves brackets intact, so every interpolation of authored text on that
    page comes through here."""
    return re.sub(r"[\[\]]", lambda m: "\\" + m.group(0), _esc(s))


def _decision_cell(value: object) -> str:
    """One frontmatter scalar as a table cell: inert text, blank when it is not a
    string the record actually declares."""
    return _inert_text(value) if isinstance(value, str) else ""


def _supersession_cell(value: object, route_by_id: dict[str, str | None]) -> str:
    """A supersession pointer: a link when the id names a record this page lists AND
    that record is servable; inert text otherwise (a pointer at no record, or at one
    the viewer cannot route to, is shown rather than linked to a 404). A reserved id
    with no route is the second case, not the first."""
    # strip(_JS_WS), not the default strip(): the reference blank-checks with JS
    # `.trim()`, whose whitespace set includes U+FEFF, which Python's default strip
    # leaves alone. A BOM-only pointer is blank there.
    if not isinstance(value, str) or value.strip(_JS_WS) == "":
        return ""
    rel = route_by_id.get(value)
    if rel is None:
        return _inert_text(value)
    return f"[{_inert_text(value)}]({_md_link_dest(rel)})"


def build_decisions_page(manifest: Manifest, records: list[ScannedProfile]) -> str:
    """The generated "Decisions" page: every decision record the layer carries, as
    one table built from the records' own frontmatter, the set `leji validate` scans,
    so the page cannot drift from what the layer governs and no layer hand-maintains
    a summary table that silently lags its records.

    Deterministic by construction, like the Manifest page: declared values only, byte
    order by file name, one escaping contract, so the three SDKs emit identical
    bytes. Status is the frontmatter value as plain text: the schema's enum is
    validation's business, and a page that styled it would have to decide what an
    unknown value means. A record whose frontmatter does not parse shows its file
    name and blank cells; `leji validate` is where that defect is reported."""
    page_title = effective_viewer_title(manifest)
    lines: list[str] = [
        f"# {_inert_text(page_title)}: Decisions",
        "",
        "Generated from the decision records' frontmatter; edit the records, not this page.",
        "",
        "| Number | Decision | Status | Date | Supersedes | Superseded by |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    # Byte order by file name, which is the numbering series a reader expects. The
    # encode() key is the SDK's standing idiom for it; the TS reference reaches the
    # same order through an explicit byte compare because JS compares UTF-16 units.
    ordered = sorted(records, key=lambda r: name_key(r.rel_path, strict=True))
    # Route by declared id, for the supersession columns. The FIRST listed record
    # carrying an id reserves it, whether or not it is servable: a duplicate id is a
    # validation error this page does not adjudicate, and skipping an unservable
    # first record would silently hand the link to whichever later duplicate happens
    # to be routable. A reservation with no route (None) renders as plain text.
    route_by_id: dict[str, str | None] = {}
    for record in ordered:
        rec_id = (record.frontmatter or {}).get("id")
        if not isinstance(rec_id, str) or rec_id == "" or rec_id in route_by_id:
            continue
        route_by_id[rec_id] = _relative_to_root(record.rel_path, manifest["rootPath"])
    for record in ordered:
        fm = record.frontmatter or {}
        rel = _relative_to_root(record.rel_path, manifest["rootPath"])
        declared = fm.get("title")
        # _JS_WS again: a title the reference reads as blank (a lone BOM, say)
        # falls back to the file name there, so it must here too.
        label = (
            declared
            if isinstance(declared, str) and declared.strip(_JS_WS) != ""
            else posixpath.basename(record.rel_path)
        )
        # A record outside rootPath is not servable, so it is named without a link.
        decision = (
            _inert_text(label) if rel is None else f"[{_inert_text(label)}]({_md_link_dest(rel)})"
        )
        lines.append(
            f"| {_decision_number(record.rel_path)} | {decision}"
            f" | {_decision_cell(fm.get('status'))} | {_decision_cell(fm.get('date'))}"
            f" | {_supersession_cell(fm.get('supersedes'), route_by_id)}"
            f" | {_supersession_cell(fm.get('supersededBy'), route_by_id)} |"
        )
    lines.append("")
    return "\n".join(lines)


def _json_value(value: object) -> str:
    """JSON-encode a frontmatter value the way JS ``JSON.stringify`` does (an
    integral float collapses: YAML ``1.0`` reads back as the number 1)."""

    def normalize(v: object) -> object:
        if isinstance(v, float) and v.is_integer():
            return int(v)
        if isinstance(v, dict):
            return {k: normalize(x) for k, x in v.items()}
        if isinstance(v, list):
            return [normalize(x) for x in v]
        return v

    return json.dumps(normalize(value), separators=(",", ":"), ensure_ascii=False)


def _profile_value(value: object) -> str:
    """One frontmatter scalar as a markdown-safe inline value."""
    if isinstance(value, str):
        return _code_span(value)
    if value is None:
        return "—"
    return _code_span(_json_value(value))


def _unresolved_profile_page(rel_path: str, findings: list[Finding]) -> str:
    """The page for an agent profile that does not resolve: its findings, never the
    authored file. There is no effective profile to show, and presenting the derived
    file as if there were would be the error the finding names."""
    lines = [
        f"# {_esc(rel_path)}: unresolved profile",
        "",
        f"> **This profile does not resolve.** {_code_span(rel_path)} declares "
        + "`inherits`, and the inheritance cannot be resolved, so the layer has no "
        + "effective profile for this role. The file on disk is only its own half and "
        + "is not shown here: a consumer that cannot resolve an inherited profile must "
        + "not apply the derived file alone.",
        "",
        "| Rule | Where | Problem |",
        "| --- | --- | --- |",
    ]
    for f in findings:
        where = "—" if f.path is None else _code_span(f.path)
        lines.append(f"| {_code_span(f.rule)} | {where} | {_esc(f.message)} |")
    if not findings:
        lines.append(f"| — | {_code_span(rel_path)} | the profile could not be resolved |")
    lines.append("")
    return "\n".join(lines)


def _render_resolved_profile(profiles: list[ScannedProfile], derived: ScannedProfile) -> str:
    """The page for an agent profile that declares ``inherits``: the effective
    profile after resolution, never the authored file, which is only its own half.
    Sources are named, each posture entry is labelled with the profile that supplied
    it, and the composite body keeps the resolver's source markers."""
    fm = derived.frontmatter or {}
    raw_id = fm.get("id")
    derived_id = raw_id if isinstance(raw_id, str) else derived.rel_path
    resolved = resolve_agent_profile(derived, profiles)
    if resolved.frontmatter is None or resolved.body is None:
        return _unresolved_profile_page(derived.rel_path, resolved.findings)

    base_id = resolved.source_ids[0]
    base = next((p for p in profiles if (p.frontmatter or {}).get("id") == base_id), None)
    base_rel = base.rel_path if base is not None else base_id
    base_fm = (base.frontmatter if base is not None else None) or {}
    effective = resolved.frontmatter
    raw_title = effective.get("name")
    title = raw_title if isinstance(raw_title, str) else derived_id
    lines: list[str] = [
        f"# {_esc(title)}: resolved profile",
        "",
        f"> **Resolved profile.** {_code_span(derived.rel_path)} declares "
        + f"`inherits: {_esc(base_id)}`, so this page is the effective profile: posture "
        + f"from {_code_span(base_rel)} first, then this profile's own, with exact "
        + "duplicates dropped. Every other field is this profile's own; both bodies are "
        + "operative, base first. The file on disk carries only its own half.",
        "",
        f"**Sources**, base first: {_code_span(base_rel)} (`{_esc(base_id)}`), then "
        + f"{_code_span(derived.rel_path)} (`{_esc(derived_id)}`).",
        "",
        "## Effective frontmatter",
        "",
    ]
    for key, value in effective.items():
        if not isinstance(value, list):
            lines.append(f"- **{_esc(key)}**: {_profile_value(value)}")
            continue
        # Composed posture: label every entry with the profile that supplied it.
        base_value = base_fm.get(key)
        from_base = {_json_value(v) for v in (base_value if isinstance(base_value, list) else [])}
        lines.append(f"- **{_esc(key)}**")
        if len(value) == 0:
            lines.append("   - (empty)")
        for entry in value:
            source = base_id if _json_value(entry) in from_base else derived_id
            lines.append(f"   - {_profile_value(entry)} (from `{_esc(source)}`)")
    lines.extend(["", "## Effective body", ""])
    # The resolver's markers stay in the page (they are what a consumer reads); each
    # gets a visible line beside it so the rendered view names its source too.
    labelled = resolved.body.replace(
        f"<!-- inherited from: {base_id} -->",
        f"<!-- inherited from: {base_id} -->\n\n*Inherited from {_code_span(base_rel)}.*",
        1,
    ).replace(
        f"<!-- {derived_id} -->",
        f"<!-- {derived_id} -->\n\n*From {_code_span(derived.rel_path)}.*",
        1,
    )
    lines.append(labelled)
    return "\n".join(lines)


#: The closing fence of a frontmatter block, as the frontmatter reader looks for it, in
#: bytes: the fence is ASCII, and in strict UTF-8 no other byte decodes to an ASCII
#: character, so the fence found in the bytes is the one the reader finds in the text.
_BLOCK_CLOSE = re.compile(rb"\r?\n---[ \t]*\r?\n")

#: How many bytes the UTF-8 check decodes at a time.
_UTF8_PIECE = 1 << 16


def _strict_utf8(body: bytes) -> bool:
    """True when ``body`` decodes as strict UTF-8. Decoded a piece at a time, each piece
    ending before a byte that begins a character, so no decoded copy of the whole is
    held and every piece decodes as it does inside the whole."""
    view = memoryview(body)
    at = 0
    while at < len(view):
        cut = min(at + _UTF8_PIECE, len(view))
        # A continuation byte never begins a character; at most three follow a lead byte.
        for _ in range(3):
            if cut < len(view) and 0x80 <= view[cut] <= 0xBF:
                cut -= 1
        try:
            str(view[at:cut], "utf-8")
        except UnicodeDecodeError:
            return False
        at = cut
    return True


def _declares_inherits_bytes(body: bytes) -> bool:
    """True when ``body`` declares ``inherits``: decoded as this SDK reads a file's text
    (strict UTF-8), it opens a frontmatter block whose ``inherits`` is a string. The one
    classifier behind ``_declares_inherits`` and the serve path, so the two cannot
    disagree. Bytes that do not begin with ``---`` open no frontmatter block, so they are
    answered without decoding. Only the block, the bytes through its closing fence, is
    decoded; the rest of the file is only checked to be UTF-8. Total, and silent."""
    if not body.startswith(b"---"):
        return False
    try:
        close = _BLOCK_CLOSE.search(body, 3)
        if close is None or not _strict_utf8(body):
            return False
        data = parse_frontmatter(str(memoryview(body)[: close.end()], "utf-8")).data
        return isinstance((data or {}).get("inherits"), str)
    except Exception:  # noqa: BLE001 - a total classifier: unreadable is "not one"
        return False


def _declares_inherits(root: str, repo_rel: str) -> bool:
    """True when the file at ``repo_rel`` declares ``inherits``, so it is one half of
    a profile and must never reach a reader as the effective one. Manifest-free and
    total. Nothing the servable-roots whitelist refuses is read: a path that resolves
    into a private ``.leji/`` role is False, however it is spelled."""
    try:
        if not _servable_source(root, repo_rel):
            return False
        candidate = rooted(root, repo_rel)
        if not resolved_within_root(root, candidate) or not candidate.is_file():
            return False
        return _declares_inherits_bytes(candidate.read_bytes())
    except Exception:  # noqa: BLE001 - a total classifier: unreadable is "not one"
        return False


def _servable_source(root: str, repo_rel: str) -> bool:
    """True when the layer file at ``repo_rel`` may be read into something served or
    exported: judged by the servable-roots whitelist as requested AND after symlink
    resolution, the same pair of checks ``_serve_from`` makes on a response. A path
    that resolves into a private ``.leji/`` role fails, however it was spelled, and so
    does one whose walk from the root leaves it."""
    root_abs = guard_root(root)
    abs_path = role_abs(root_abs, repo_rel)
    if not servable_path(root_abs, abs_path):
        return False
    real = resolved_under_root(root_abs, abs_path)
    return real is not None and servable_path(root_abs, real)


def _servable_profile_text(root_abs: str, repo_rel: str) -> str | None:
    """A profile source read the way check-before-act requires: the requested path is judged, its
    RESOLVED path is judged, and the bytes come from the descriptor opened on that
    resolved path and proved a regular file, so nothing swapped between the check and
    the read (a file, or any directory above it, becoming a symlink) changes what is
    composed into a served or exported page. None for anything refused."""
    abs_path = role_abs(root_abs, repo_rel)
    if not servable_path(root_abs, abs_path):
        return None
    src = open_verified_source(
        abs_path,
        lambda real: (
            servable_path(root_abs, real)
            and (real == root_abs or real.startswith(root_abs + os.sep))
        ),
        resolve=lambda p: resolved_under_root(root_abs, p),
    )
    if src.fd is None:
        return None
    try:
        return read_all(src.fd).decode("utf-8")
    except UnicodeDecodeError:
        return None
    finally:
        os.close(src.fd)


def _servable_profile_set(root: str, manifest: Manifest) -> list[ScannedProfile]:
    """The profile set as the viewer may render it: every source read through
    :func:`_servable_profile_text`, so no profile living in (or symlinked into) a
    private ``.leji/`` role is composed into a served page or an exported one, and the
    bytes composed are the bytes that passed the check. Dropped silently, exactly as
    the content walk drops unservable content; the scan itself stays total, so
    validation still reports on those files."""
    root_abs = guard_root(root)
    return scan_profile_set_with(
        root, manifest, lambda rel_path: _servable_profile_text(root_abs, rel_path)
    )


def resolved_profile_page(root: str, manifest: Manifest, repo_rel: str) -> str | None:
    """The page for ``repo_rel`` when it is an agent profile that declares
    ``inherits``, else None (every other document is served from disk as authored). A
    spelling is judged only when the manifest claims it: an ``agents`` value, or a path
    under the profiles directory. Its page is the page of the member of the profile set
    whose path it is, or else of the first member whose file stands where its file
    stands.

    Fails closed. Once the file is known to be an inheriting profile, this function
    owns the response: any failure below that point returns a findings page, never
    None, because returning None hands the caller back to the raw derived file, and
    serving half a profile as if it were the whole one is the exact outcome the spec
    forbids."""
    committed = False
    try:
        # Cheap rejects before the profile scan. Path first (an ordinary document is
        # never a profile), then the file's own frontmatter (a profile that inherits
        # nothing is served as-is), read only where the servable-roots whitelist allows.
        if not _claimed_profile(manifest, repo_rel):
            return None
        if not _declares_inherits(root, repo_rel):
            return None
        committed = True
        root_abs = guard_root(root)
        location = resolved_under_root(root_abs, str(rooted(root_abs, repo_rel)))
        return _profile_page_at(root, manifest, location, repo_rel, True)
    except Exception:  # noqa: BLE001 - fail closed, never back to the raw file
        if not committed:
            return None  # not established as a profile: not this page's file
        return _failed_profile_page(repo_rel)


def _claimed_profile(manifest: Manifest, repo_rel: str) -> bool:
    """True when the manifest claims ``repo_rel`` as an agent profile: an ``agents``
    value, or a path under the effective profiles directory."""
    return repo_rel in (manifest.get("agents") or {}).values() or under_path(
        repo_rel, effective_agent_profiles_path(manifest)
    )


def _failed_profile_page(repo_rel: str) -> str:
    """The findings page for a profile whose resolution raised. Its words are fixed: it
    names the request's spelling and no location."""
    return _unresolved_profile_page(
        repo_rel,
        [Finding("artifact-parse", "error", "resolving this profile failed", repo_rel)],
    )


def _profile_page_at(
    root: str, manifest: Manifest, location: str | None, repo_rel: str, claimed: bool
) -> str | None:
    """The page for a file known to declare ``inherits``, served as ``repo_rel`` from
    ``location``: the page of the member of the profile set whose path is ``repo_rel``,
    or else of the first member, in the set's order, whose path the walk from the root
    places at ``location``. Byte for byte the page that member's own path resolves to.
    With no member there, a findings page when ``claimed``, or when a document of the
    profile set stands at ``location``; otherwise None, since the file is no profile of
    the layer and is served as authored."""
    root_abs = guard_root(root)
    profiles = _servable_profile_set(root, manifest)
    member = next((p for p in profiles if p.rel_path == repo_rel), None)
    if member is None and location is not None:
        member = next(
            (
                p
                for p in profiles
                if resolved_under_root(root_abs, str(rooted(root_abs, p.rel_path))) == location
            ),
            None,
        )
    if member is not None:
        return _render_resolved_profile(profiles, member)
    if (
        not claimed
        and location is not None
        and not _stands_in_profile_set(root_abs, manifest, location)
    ):
        return None
    return _unresolved_profile_page(
        repo_rel,
        [Finding("artifact-parse", "error", "the profile scan did not reach this file", repo_rel)],
    )


def _inheriting_profiles(
    profiles: list[ScannedProfile], manifest: Manifest
) -> list[tuple[str, ScannedProfile]]:
    """The inheriting profiles of a servable profile set, each with its
    rootPath-relative viewer path: the one selection behind both the resolved pages an
    export writes and the route list, so the two cannot disagree."""
    out: list[tuple[str, ScannedProfile]] = []
    for p in profiles:
        if not isinstance((p.frontmatter or {}).get("inherits"), str):
            continue
        rel = _relative_to_root(p.rel_path, manifest["rootPath"])
        if rel is None:
            continue  # outside the context root: not servable
        out.append((rel, p))
    return out


def resolved_profile_rels(root: str, manifest: Manifest) -> list[str]:
    """The rootPath-relative viewer path of every page `_resolved_profile_pages` writes."""
    return [rel for rel, _ in _inheriting_profiles(_servable_profile_set(root, manifest), manifest)]


def _resolved_profile_pages(root: str, manifest: Manifest) -> list[tuple[str, str]]:
    """Every inheriting profile as its rootPath-relative viewer path and resolved
    page, so a static export carries what the local server renders."""
    profiles = _servable_profile_set(root, manifest)
    return [
        (rel, _render_resolved_profile(profiles, p))
        for rel, p in _inheriting_profiles(profiles, manifest)
    ]


#: Whether a directory listing carries each entry's file attributes, read from the
#: listing with no call of its own: on Windows. Elsewhere ``DirEntry.stat`` would stat
#: the entry, and no attribute there marks a reparse point.
_LISTING_CARRIES_ATTRIBUTES = os.name == "nt"


def served_location(root_abs: str, mount: str | None, candidate: str) -> str | int:
    """Where the local server serves ``candidate`` from under a mount whose own
    location is ``mount``, or the status that refuses it: 403 when the containment walk
    cannot place it inside the root or its location is neither the mount nor under it,
    then 404 when that location is not servable. The server's content mount and the
    live route walk both judge a name by this one function, so the list and the server
    cannot disagree about a link."""
    loc = resolved_under_root(root_abs, candidate)
    if loc is None or mount is None or (loc != mount and not loc.startswith(mount + os.sep)):
        return 403
    return loc if servable_path(root_abs, loc) else 404


def _served_profile_page(
    root: str,
    load: Callable[[], Manifest | None],
    location: str,
    body: bytes,
    repo_rel: str,
) -> str | None:
    """The page the local server sends in place of a file's bytes, or None to send the
    bytes as authored: the last step before a file's bytes are written, on every route
    that sends one. ``location`` is where ``body`` was read, and ``repo_rel`` is the
    request's repository spelling. A file that declares ``inherits`` is never sent as
    authored unless it is no profile of the layer. In order:

    1. Bytes that do not declare ``inherits`` are sent as authored, and nothing is
       loaded.
    2. From here on the answer is a page, unless step 5 shows the file is no profile.
    3. A manifest that cannot be read gives a findings page.
    4. A member of the profile set at ``repo_rel`` or at ``location`` gives its own page.
    5. Otherwise a findings page when the manifest claims ``repo_rel`` or a document of
       the profile set stands at ``location``, and None when neither holds.
    6. Anything that fails after step 1 gives a findings page."""
    if not _declares_inherits_bytes(body):
        return None
    try:
        manifest = load()
        if manifest is None:
            return _unresolved_profile_page(
                repo_rel,
                [
                    Finding(
                        "artifact-parse",
                        "error",
                        "the layer manifest could not be read",
                        "leji.json",
                    )
                ],
            )
        claimed = _claimed_profile(manifest, repo_rel)
        return _profile_page_at(root, manifest, location, repo_rel, claimed)
    except Exception:  # noqa: BLE001 - fail closed, never back to the raw file
        return _failed_profile_page(repo_rel)


#: How many entries the profile set's membership walk examines in all before it stops
#: and counts the location as standing in the set. The same in the three SDKs.
PROFILE_MEMBERSHIP_BUDGET = 1000


def _stands_in_profile_set(root_abs: str, manifest: Manifest, location: str) -> bool:
    """True when a document of the profile set stands at ``location``, checked in this
    order: the location an ``agents`` value walks to, whatever its name; a location
    under the profiles directory; one a link under that directory reaches, itself or
    under a directory it names. The walk lists each directory once, by location, from
    the profiles directory down through real subdirectories and links to directories,
    and examines every entry whatever its name; a link or a junction that leaves the
    root, that loops or runs past the hop budget, or at whose location nothing stands, is
    skipped. A directory is read one entry at a time, and the walk stops reading at the
    budget: once ``PROFILE_MEMBERSHIP_BUDGET`` entries are examined it reads no further.
    A bound path that leaves the root, loops or runs past the hop budget matches nothing;
    a profiles directory that is absent, is not a directory, leaves the root, loops or
    runs past the hop budget holds nothing. At the budget, or when a bound path, the
    profiles directory or a link under it meets a step or a listing that fails, or a
    directory that stands cannot be listed, membership cannot be established and the
    answer is True. Reads names and link targets only; opens no file. Total."""
    try:
        for bound in (manifest.get("agents") or {}).values():
            placed = placed_under_root(root_abs, str(rooted(root_abs, bound)))
            if placed.outcome == "unsettled" or placed.location == location:
                return True
        profiles_rel = strip_slash(effective_agent_profiles_path(manifest))
        placed = placed_under_root(root_abs, str(rooted(root_abs, profiles_rel)))
        if placed.outcome == "unsettled":
            return True
        if placed.location is None:
            return False
        profiles_dir = placed.location
        try:
            if not stat.S_ISDIR(os.lstat(profiles_dir).st_mode):
                return False
        except (FileNotFoundError, NotADirectoryError):
            return False
        if location.startswith(profiles_dir + os.sep):
            return True
        listed: set[str] = set()
        pending = [profiles_dir]
        examined = 0
        while pending:
            directory = pending.pop(0)
            if directory in listed:
                continue
            listed.add(directory)
            with os.scandir(directory) as entries:
                while True:
                    if examined == PROFILE_MEMBERSHIP_BUDGET:
                        return True
                    entry = next(entries, None)
                    if entry is None:
                        break
                    examined += 1
                    child = os.path.join(directory, entry.name)
                    # A junction is a link, by the reparse tag its listing carries, as the
                    # containment walk reads one.
                    junction = _LISTING_CARRIES_ATTRIBUTES and (
                        getattr(entry.stat(follow_symlinks=False), "st_reparse_tag", 0)
                        == _IO_REPARSE_TAG_MOUNT_POINT
                    )
                    if not entry.is_symlink() and not junction:
                        if entry.is_dir(follow_symlinks=False):
                            pending.append(child)
                        continue
                    reached = placed_under_root(root_abs, child)
                    if reached.outcome == "unsettled":
                        return True
                    loc = reached.location
                    if loc is None:
                        continue
                    try:
                        mode = os.lstat(loc).st_mode
                    except (FileNotFoundError, NotADirectoryError):
                        continue
                    if loc == location:
                        return True
                    if not stat.S_ISDIR(mode):
                        continue
                    if location.startswith(loc + os.sep):
                        return True
                    pending.append(loc)
        return False
    except Exception:  # noqa: BLE001 - membership not established counts as standing
        return True


#: How many entries the live route walk examines under links to directories, in all,
#: before it stops and reports itself capped. The same in the three SDKs.
LIVE_ROUTE_ALIAS_CAP = 1000


class RouteEntry(NamedTuple):
    """One name the route walk lists: its rootPath-relative POSIX spelling, the
    location it is served from, and, for a name that is itself a link, the link's own
    location."""

    rel: str
    loc: str
    link: str | None


def _route_walk(root: str, manifest: Manifest, scope: str) -> tuple[list[RouteEntry], bool]:
    """Every markdown file the content root serves, rootPath-relative POSIX, sorted.
    Dot entries are skipped; ``node_modules`` and any letter case of the ``.md``
    extension are kept, as the export keeps them. The content root is the location the
    containment walk gives it from the root, and a content root whose walk leaves the
    root lists nothing. Each directory is listed at its location, and a directory child
    is walked before it is listed, since entering it follows it: one the walk refuses,
    or that resolves outside the content root or into a private ``.leji/`` role,
    contributes nothing. A file child is its directory's location plus its listed name,
    kept by the listing's type with no call, since nothing is followed to reach it,
    unless the walk still has something to answer for it: an entry the listing marks as
    a reparse point, or a name Win32 reads as a device, is walked too, and left out when
    the walk refuses it. What is left is a regular markdown file, kept, or a directory,
    walked in turn.

    The two scopes differ at a link entry. The export scope (``"export"``) skips it and
    never follows it, as the export walk skips it. The live scope (``"live"``) places it
    with ``served_location``, as the local server does, and reads what stands there
    without following anything: a regular file under a markdown name is listed under
    its own spelling, and a directory is walked under it unless its location is already
    one of the directories from the content root down, which ends every cycle. A link
    that cannot be placed or read is left out on its own. Under a directory reached
    through a link, every name the walk lists or enters is placed by its whole spelling
    from the content root, as the server places a request for it, so each refusal the
    server makes on that spelling (the link budget among them) is made here too. The
    live scope also lists the content root's ``overview.md`` only when the homepage route
    serves it. Every entry examined inside a directory reached through a link counts
    against ``LIVE_ROUTE_ALIAS_CAP``; an entry past the cap is not examined, and from
    then on the walk enters no further link to a directory, lists nothing further under
    one, still places and lists a link to a file, so it stays in the server's cache key,
    finishes the rest, and reports itself capped. So the walk is capped exactly when
    more entries than the cap stand under link descents, whatever order the directories
    list in. Names and metadata only; no file is opened."""
    root_real = guard_root(root)
    root_dir = strip_slash(manifest["rootPath"]) or "."
    content_real = resolved_under_root(
        root_real, root_real if root_dir == "." else str(rooted(root_real, root_dir))
    )
    if content_real is None:
        return [], False
    out: list[RouteEntry] = []
    examined = 0
    capped = False

    def is_markdown(name: str) -> bool:
        return os.path.splitext(name)[1].lower() == ".md"

    def served(rel: str, loc: str) -> bool:
        return scope == "export" or rel != OVERVIEW_REL or writable_target(root_real, loc, None).ok

    def placed(rel: str) -> str | int:
        """Where the server would serve the spelling ``rel`` from, judged as it judges a
        request."""
        return served_location(root_real, content_real, str(rooted(content_real, rel)))

    # `aliased` marks a directory reached through a link, and `ancestors` holds the
    # location of each directory from the content root down to the one above `directory`.
    def walk(rel: str, directory: str, aliased: bool, ancestors: list[str]) -> None:
        nonlocal examined, capped
        try:
            with os.scandir(directory) as it:
                entries = list(it)
        except OSError:
            return  # a directory that cannot be listed contributes no names
        descent = [*ancestors, directory]
        for entry in entries:
            if entry.name.startswith("."):
                continue
            if aliased:
                if examined == LIVE_ROUTE_ALIAS_CAP:
                    capped = True
                    return
                examined += 1
            child_rel = entry.name if rel == "" else f"{rel}/{entry.name}"
            child_abs = os.path.join(directory, entry.name)
            if entry.is_symlink():
                if scope == "export":
                    continue
                target: str | None = None
                try:
                    loc = placed(child_rel)
                    if not isinstance(loc, str):
                        continue
                    mode = os.lstat(loc).st_mode
                    if stat.S_ISREG(mode):
                        if is_markdown(entry.name) and served(child_rel, loc):
                            out.append(RouteEntry(child_rel, loc, child_abs))
                    elif stat.S_ISDIR(mode) and not capped and loc not in descent:
                        target = loc
                except Exception:  # noqa: BLE001, S112 - a link that cannot be placed or read
                    continue
                if target is not None:
                    walk(child_rel, target, True, descent)
            elif aliased:
                # Under a link descent, a plain entry is placed by its whole spelling too.
                is_dir = entry.is_dir(follow_symlinks=False)
                if not is_dir and not (
                    entry.is_file(follow_symlinks=False) and is_markdown(entry.name)
                ):
                    continue
                loc = placed(child_rel)
                if not isinstance(loc, str):
                    continue
                if is_dir:
                    walk(child_rel, loc, True, descent)
                else:
                    out.append(RouteEntry(child_rel, loc, None))
            elif entry.is_dir(follow_symlinks=False):
                loc = resolved_under_root(root_real, child_abs)
                if (
                    loc is None
                    or not loc.startswith(content_real + os.sep)
                    or not servable_path(root_real, loc)
                ):
                    continue
                walk(child_rel, loc, False, descent)
            elif entry.is_file(follow_symlinks=False) and is_markdown(entry.name):
                # The containment walk's own rules decide the two entries a plain listing
                # type cannot: a name-surrogate reparse point other than a link (the
                # listing reads it as a plain file), and a name Win32 reads as a device,
                # tested on the name alone, since every directory above it is a location.
                marked = _LISTING_CARRIES_ATTRIBUTES and bool(
                    getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
                    & stat.FILE_ATTRIBUTE_REPARSE_POINT
                )
                device = _reserved_before_normalizing(
                    root_real, os.path.join(root_real, entry.name)
                )
                if (marked or device) and resolved_under_root(root_real, child_abs) is None:
                    continue
                if servable_path(root_real, child_abs) and served(child_rel, child_abs):
                    out.append(RouteEntry(child_rel, child_abs, None))

    walk("", content_real, False, [])
    return sorted(out, key=lambda e: name_key(e.rel)), capped


def walk_route_files(root: str, manifest: Manifest) -> list[str]:
    """The export's file set: the route walk with every link skipped, as the export
    walk skips it. The file set of the generated route list."""
    return [e.rel for e in _route_walk(root, manifest, "export")[0]]


def walk_live_routes(root: str, manifest: Manifest) -> tuple[list[RouteEntry], bool]:
    """The local server's file set: the route walk with each link judged as the server
    judges it, and whether the walk reached ``LIVE_ROUTE_ALIAS_CAP``. The file set of
    the live route list and of the server's cache key."""
    return _route_walk(root, manifest, "live")


def _with_profiles_and_chrome(root: str, manifest: Manifest, walked: list[str]) -> list[str]:
    """A walked file set with the resolved profile pages the export writes after its
    walk (a bound profile reached through a symlink that leaves the content root is one)
    and the generated chrome pages served under the content root. Deduplicated and in
    code-point order, which is UTF-8 byte order, so the three SDKs write the same list
    for the same tree."""
    chrome = ["_sidebar.md", "_manifest.md", NOT_FOUND_REL]
    if has_decisions_page(manifest):
        chrome.append(DECISIONS_REL)
    return sorted({*walked, *resolved_profile_rels(root, manifest), *chrome}, key=name_key)


def enumerate_routes(root: str, manifest: Manifest) -> list[str]:
    """The route list an export carries and generation writes."""
    return _with_profiles_and_chrome(root, manifest, walk_route_files(root, manifest))


def enumerate_live_routes(root: str, manifest: Manifest) -> list[str] | None:
    """The route list the local server answers, or None when the live walk reached
    ``LIVE_ROUTE_ALIAS_CAP``: a list cut short would refuse pages the server serves."""
    entries, capped = walk_live_routes(root, manifest)
    if capped:
        return None
    return _with_profiles_and_chrome(root, manifest, [e.rel for e in entries])


def build_routes_json(routes: list[str]) -> str:
    """The route list's bytes: ``{"routes": [...]}``, two-space indent, trailing newline."""
    return shown_name(json.dumps({"routes": routes}, indent=2, ensure_ascii=False)) + "\n"


def _docsify_config(
    root: str,
    manifest: Manifest,
    name_html: str,
    base: str,
    findings: list[Finding],
    tones: dict[str, dict[str, str]] | None,
    names: dict[str, str],
) -> str:
    """The Docsify config blob in the Node SDK's exact key order, script-escaped.
    Appends the homepage viewer-path-missing warning when the configured homepage
    does not resolve. ``tones`` are the ones the context layer's primary derives, or None;
    ``names`` are the ones the sidebar gives the categories."""
    viewer_cfg = manifest.get("viewer") or {}
    agents_label = viewer_cfg.get("agentsLabel")

    # Resolved before the dict literal so the mermaid text color can be computed from
    # the accent; the two resolutions keep their original order, so do the warnings
    # they raise.
    homepage = _effective_homepage(root, manifest, findings)
    theme_color = _resolve_theme_color(manifest, findings)
    return _json_for_script(
        {
            "name": name_html,
            # Where the layer's markdown is mounted. Docsify's own key, so the boot
            # script configures the router from it rather than hardcoding a root:
            # '/content/' served, 'content/' exported (resolved against the page, so
            # the tree hosts under any subpath).
            "basePath": f"{base}content/",
            # Hash navigation for the logo/title link: #/ re-routes to the
            # homepage inside the SPA instead of a full page reload.
            "nameLink": "#/",
            # Per-page classification badge (top-right chip): the boot script
            # resolves the current route against the served index using these.
            "lejiIndexRel": _relative_to_root(effective_index_path(manifest), manifest["rootPath"]),
            "lejiBootPath": _relative_to_root(manifest["bootProfilePath"], manifest["rootPath"]),
            "lejiAgentsPrefix": _relative_to_root(
                effective_agent_profiles_path(manifest), manifest["rootPath"]
            ),
            "lejiAgentsLabel": agents_label if agents_label is not None else DEFAULT_AGENTS_LABEL,
            "lejiCategories": {
                c: names[c] if c in names else _fixed_category_name(manifest, c)
                for c in CATEGORY_IDS
            },
            # The homepage is rootPath-relative; teams whose layer has a real
            # landing page point at it instead of the seeded overview.
            "homepage": homepage,
            "themeColor": theme_color,
            # Mermaid node text, readable against the accent. Computed here because
            # this side resolves every accepted color form; the boot script's own
            # hex-only fallback covers viewer trees generated before this field.
            # Leji's own key, not one Docsify reads, hence the prefix.
            "lejiMermaidTextColor": _mermaid_text_color(theme_color),
            # The derived tones the boot script's mermaid palette reads, present only
            # when a primary is set; the heading tone reaches the page through its CSS
            # declaration alone.
            **({} if tones is None else {"lejiTones": tones}),
            # Read by the boot script's powered-by plugin; false removes the mark.
            "lejiPoweredBy": viewer_cfg.get("poweredBy") is not False,
        }
    )


class _AssembledSidebar(NamedTuple):
    """The sidebar's text, and the names it gives the categories."""

    text: str
    names: dict[str, str]


def _assemble_sidebar(
    root: str, manifest: Manifest, entries: list[dict], findings: list[Finding]
) -> _AssembledSidebar:
    """Assemble the current sidebar for a layer entirely in memory: pins (with
    boot-pin replacement), pin-filtered groups, and the homepage-excluded
    reference tree. Used by generation and by the serve path, which rebuilds it
    per fetch so a long-running viewer never shows a deleted or moved document. With it,
    the names it gives the categories, so nothing reads a title a second time."""
    governed_paths = {e["path"] for e in entries}

    # Pinned pages: resolved to servable rels. A pin is a path string (label
    # derived) or `{ path, label }` (a curated label, emoji welcome). Missing or
    # out-of-root pins are surfaced, never silently dropped. Pinning the boot
    # profile replaces its default line, so its label is the team's to curate.
    viewer_cfg = manifest.get("viewer") or {}
    pins: list[SidebarEntry] = []
    pinned_root_rel: set[str] = set()
    is_private = private_paths(root)
    boot_pinned = False
    for pin in viewer_cfg.get("pins") or []:
        pin_path = pin if isinstance(pin, str) else pin["path"]
        pin_label = None if isinstance(pin, str) else pin.get("label")
        # Pins are repo-relative canonically; a rootPath-relative pin under the
        # context root is accepted too (same tolerance as homepage/logo/favicon).
        # repo_rel tracks where the file actually lives for reads and comparisons. Each
        # form is walked from the root before it is tested, so a pin linked out of the
        # root names no file.
        rel = _relative_to_root(pin_path, manifest["rootPath"])
        repo_rel = pin_path
        pin_abs = rooted(root, pin_path)
        if rel is None or not (resolved_within_root(root, pin_abs) and pin_abs.is_file()):
            base = strip_slash(manifest["rootPath"])
            alt = re.sub(r"^\./", "", strip_slash(pin_path))
            alt_repo = f"{base}/{alt}" if base and base != "." else alt
            alt_abs = rooted(root, alt_repo)
            if resolved_within_root(root, alt_abs) and alt_abs.is_file():
                rel = alt
                repo_rel = alt_repo
            else:
                rel = None
        if rel is None:
            findings.append(
                Finding(
                    "viewer-pin-missing",
                    "warning",
                    f'viewer.pins entry "{pin_path}" does not resolve to a markdown file under rootPath',
                    pin_path,
                )
            )
            continue
        if repo_rel == manifest["bootProfilePath"]:
            boot_pinned = True
        pinned_root_rel.add(rel)
        # A pin into leji's private folder is labelled as a page with no title is.
        if pin_label is not None:
            title = pin_label
        elif is_private(repo_rel):
            title = _filename_label(rel)
        else:
            title = _sidebar_label(root, repo_rel, rel)
        pins.append(SidebarEntry(rel=rel, title=title))

    # The generated Manifest page is always pinned as system chrome, ahead of the
    # user's own pins. Served via a dedicated route from the viewer dir under a
    # reserved underscore name (see the serve handler / build_viewer), so its rel is
    # the literal "_manifest.md" and it needs no on-disk existence check under root.
    if "_manifest.md" not in pinned_root_rel:
        pins.insert(0, SidebarEntry(rel="_manifest.md", title="📄 Manifest"))
        pinned_root_rel.add("_manifest.md")

    # A pin replaces the doc's default sidebar position: pinned docs render in
    # the top zone only, dropped from their group listing like the tree below.
    # `decisions` travels with the rebuilt group: it is a property of which index
    # file contributed it, not of which of its entries survived the pin filter.
    all_groups, pages = _groups_and_pages(root, manifest, entries)
    groups = [
        SidebarGroup(
            label=g.label,
            entries=[e for e in g.entries if e.rel not in pinned_root_rel],
            decisions=g.decisions,
        )
        for g in all_groups
    ]
    # The homepage already has a fixed entry point (the sidebar title links to it),
    # so like a pin it never re-lists in the reference tree.
    homepage_rel = _effective_homepage(root, manifest, [])
    tree = [
        n
        for n in _reference_tree(root, manifest, governed_paths)
        if n.rel not in pinned_root_rel and n.rel != homepage_rel
    ]
    return _AssembledSidebar(
        build_sidebar(manifest, groups, tree, pins, boot_pinned=boot_pinned),
        _sidebar_names(manifest, pages, pinned_root_rel),
    )


def _mermaid_enabled(manifest: Manifest) -> bool:
    """True when the layer keeps mermaid on (the default)."""
    return (manifest.get("viewer") or {}).get("mermaid") is not False


def _build_index_html(
    root: str,
    manifest: Manifest,
    base: str,
    findings: list[Finding],
    names: dict[str, str],
) -> str:
    """The SPA shell for one flavor of the chrome: the template with this layer's
    config baked in, every URL it emits written against ``base``. The served flavor
    (``"/"``) and the export flavor (``""``) come from this one function, so the
    export never gets its HTML rewritten after the fact. ``findings`` collects the
    two resolution warnings (homepage, accent) in their established order; the export
    invocation discards them, having already reported the generation run's. ``names`` are
    the ones the generation's sidebar gave the categories."""
    viewer_cfg = manifest.get("viewer") or {}
    # Display title: viewer.title override, else the context layer name.
    display_title = effective_viewer_title(manifest)
    # The sidebar header. A configured brand logo renders as a centered block (the
    # wordmark IS the title, the way hand-built dashboards do it); the default Leji
    # mark renders small and inline beside the title text. Raw <img> HTML inside
    # `name` rather than Docsify's `logo` option (which prepends basePath /content/
    # and 404s). Title is HTML-escaped; the strict CSP (script-src 'self') kills handlers.
    logo = viewer_cfg.get("logo")
    logo_url = _html_escape(_resolve_logo(root, manifest["rootPath"], logo, base))
    if logo:
        name_html = (
            f'<img src="{logo_url}" alt="{_html_escape(display_title)}" '
            'style="max-width:180px;margin:10px auto;display:block;" />'
        )
    else:
        name_html = (
            f'<img src="{logo_url}" alt="" '
            'style="height:1.7rem;vertical-align:middle;margin-right:0.45rem" />'
            + _html_escape(display_title)
        )
    # Favicon: a configured path is served from the content mount; unset falls back
    # to the vendored Leji mark.
    favicon = viewer_cfg.get("favicon")
    if favicon:
        favicon_rel = _resolve_viewer_rel(root, manifest["rootPath"], favicon)
        favicon_url = _html_escape(
            f"{base}content/" + (favicon_rel if favicon_rel is not None else strip_slash(favicon))
        )
    else:
        favicon_url = _html_escape(_default_logo(base))
    # The tones a valid primary derives, or None. The test is the accent resolver's
    # own (the Node SDK derives exactly when the resolved accent is the configured
    # value), so a primary it refuses derives nothing and the context layer keeps the
    # stylesheets' fixed tones. Computed here, ahead of the config that carries them,
    # because it raises no finding: the warnings below keep their shared order.
    primary = (viewer_cfg.get("theme") or {}).get("primary")
    tones = (
        _derive_tones(primary)
        if primary is not None and SAFE_CSS_COLOR.fullmatch(primary)
        else None
    )
    config = _docsify_config(root, manifest, name_html, base, findings, tones, names)
    # The authored link, measured on the light grounds this page paints, or None. The
    # guard runs whatever scheme the page carries, so its finding is raised even where
    # the value it judges is then emitted nowhere. Resolved after the config so the
    # homepage, accent, and link warnings keep their shared order.
    theme_link = _resolve_theme_link(
        viewer_cfg.get("theme"), None if tones is None else tones["light"]["codeBg"], findings
    )
    # The scheme the layer names, which decides three of the substitutions below and
    # the shape of the tone declarations.
    appearance = _resolve_appearance(viewer_cfg.get("theme"))

    # Each scheme's declarations in one fixed order, single-spaced: the light link is
    # the authored one where it passed, else the derived one; the heading tone and the
    # code ground follow the primary either way. The authored link never reaches dark.
    # A context layer with no primary and no passing link declares nothing.
    def declarations(entries: list[tuple[str, str | None]]) -> str:
        return " ".join(f"{name}: {value};" for name, value in entries if value is not None)

    light = {} if tones is None else tones["light"]
    dark = {} if tones is None else tones["dark"]
    light_tones = declarations(
        [
            ("--leji-link", theme_link if theme_link is not None else light.get("link")),
            ("--leji-heading", light.get("link")),
            ("--leji-code-bg", light.get("codeBg")),
        ]
    )
    dark_tones = declarations(
        [("--leji-link", dark.get("link")), ("--leji-heading", dark.get("link"))]
    )

    def tone_block(scheme: str | None, body: str) -> str:
        if body == "":
            return ""
        if scheme is None:
            return f":root {{ {body} }}"
        return f"@media (prefers-color-scheme: {scheme}) {{ :root {{ {body} }} }}"

    # Mermaid is on unless explicitly disabled. When off, the two mermaid scripts
    # are omitted from the page and their assets are not copied (a leaner viewer).
    mermaid_scripts = (
        '\n      <script src="assets/mermaid.min.js"></script>'
        '\n      <script src="assets/docsify-mermaid.js"></script>'
        if _mermaid_enabled(manifest)
        else ""
    )
    # One pass over the template with a resolver map, never four sequential
    # replaces: a sequential pass re-scans what the previous one substituted, so a
    # manifest string like "{{DOCSIFY_CONFIG}}" in viewer.title or viewer.favicon
    # would be expanded a second time and break out of the element it landed in.
    substitutions = {
        "LEJI_NAME_HTML": _html_escape(display_title),
        "FAVICON_URL": favicon_url,
        # The stamp the boot script and the dark sheet read. An absent or `system` value
        # stamps nothing on the root element, so the page follows the reader's system.
        "LEJI_APPEARANCE_ATTR": ("" if appearance is None else f' data-appearance="{appearance}"'),
        # Form controls, scrollbars, and the canvas the browser paints before any
        # stylesheet applies: the one scheme where the layer names one, both where
        # it leaves the choice to the reader's system.
        "LEJI_COLOR_SCHEME": appearance or "light dark",
        # The dark half of the palette, linked rather than inlined, so one copy of
        # the rules serves both routes. The media attribute is what decides between
        # them: the dark media query where the reader's system chooses, `all` where
        # the layer has already chosen dark. A layer naming light links no sheet,
        # which is what keeps the dark rules off a page that must never take them.
        "LEJI_DARK_SHEET": (
            ""
            if appearance == "light"
            else '\n      <link rel="stylesheet" href="assets/vue-dark.css" media="'
            + ("all" if appearance == "dark" else "(prefers-color-scheme: dark)")
            + '" />'
        ),
        # One block per scheme the page carries: both, each behind its media query, on
        # a page that follows the system; the one it names, unscoped, on a page
        # stamped light or dark. The page's own <style> loads after both stylesheets,
        # so these declarations win the cascade against the tokens declared there.
        "LEJI_LINK_STYLE": (
            " ".join(
                b for b in (tone_block("light", light_tones), tone_block("dark", dark_tones)) if b
            )
            if appearance is None
            else tone_block(None, light_tones if appearance == "light" else dark_tones)
        ),
        "DOCSIFY_CONFIG": config,
        "MERMAID_SCRIPTS": mermaid_scripts,
    }
    return PLACEHOLDER_RE.sub(
        lambda m: substitutions.get(m.group(1), m.group(0)),
        (templates_dir() / "viewer" / "index.html").read_text(encoding="utf-8"),
    )


def generate_viewer(
    root: str, manifest: Manifest, ignore_context: LejiIgnoreContext | None = None
) -> ViewerResult:
    """Write the Docsify index.html (frontmatter-stripping hook included) and the
    projected _sidebar.md into the root `.leji/viewer/` role.

    ``ignore_context`` is the invocation's notice state for the self-managed
    ``.leji/.gitignore`` (this run creates a role, so it ensures that file): a caller
    that has one passes it through, and a direct SDK call that passes none notices at
    most once for that call."""
    result = generate_index(root, manifest)
    # Don't project a viewer from a tree that can't be indexed cleanly (a
    # category-conflict, a malformed or dangling index entry): surface the errors
    # and write nothing, the same refusal write_index makes.
    if any(f.severity == "error" for f in result.findings):
        return ViewerResult(written=[], findings=result.findings, entries=0)
    entries = (result.index or {}).get("entries", [])
    findings_early: list[Finding] = []

    # The sidebar first, since the page takes its category names; the page's warnings are
    # still reported ahead of the sidebar's.
    sidebar_findings: list[Finding] = []
    sidebar, category_names = _assemble_sidebar(root, manifest, entries, sidebar_findings)
    # The served flavor: the chrome under `.leji/viewer/` is never export-flavored.
    doc_html = _build_index_html(root, manifest, SERVED_BASE, findings_early, category_names)
    findings_early.extend(sidebar_findings)

    root_dir = strip_slash(manifest["rootPath"]) or "."
    root_abs = str(Path(guard_root(root)))
    findings: list[Finding] = [*result.findings, *findings_early]
    written: list[str] = []

    # Check-before-act: the generation target (the `.leji/viewer/` role) is
    # realpath-resolved and validated BEFORE a single byte is written. A `.leji/viewer`
    # that resolves into a DIFFERENT private role (`.leji/work/`, `.leji/mounts/`, a
    # future role), out of the repository altogether, or to any other place inside it, is
    # refused here, so a symlinked viewer can never be written through into the trust
    # domain, out of the tree, or over the repository's own files; only its own directory
    # passes, by its own path. Unresolvable (permission/I/O error, not mere absence) fails
    # the check rather than being rebuilt lexically. The target is walked from the resolved
    # root; a walk that leaves the root or cannot settle has no location, and the guarded
    # write, handed the same root and the same path, says which of the two it was, its
    # operation never running.
    resolved_root = guard_root(root_abs)
    viewer_candidate = role_abs(resolved_root, VIEWER_REL)
    viewer_target = resolved_under_root(resolved_root, viewer_candidate)
    verdict = (
        guarded_write(resolved_root, viewer_candidate, VIEWER_REL, lambda _p: None)
        if viewer_target is None
        else writable_target(resolved_root, viewer_target, VIEWER_REL)
    )
    if viewer_target != viewer_candidate or not verdict.ok:
        if verdict.outside_root:
            message = (
                f"refusing to generate the viewer: {VIEWER_REL}/ resolves outside the "
                "repository; remove the symlink"
            )
        elif viewer_target is None:
            message = (
                f"refusing to generate the viewer: {VIEWER_REL}/ cannot be resolved "
                "(permission or I/O error); remove the symlink"
            )
        elif verdict.ok:
            message = (
                f"refusing to generate the viewer: {VIEWER_REL}/ resolves outside "
                f"{VIEWER_REL}/; remove the symlink"
            )
        else:
            message = (
                f"refusing to generate the viewer: {VIEWER_REL}/ resolves into "
                f"{LEJI_DIR}/{verdict.role} (private); remove the symlink"
            )
        findings.append(Finding("viewer-target-refused", "error", message, VIEWER_REL))
        return ViewerResult(written=written, findings=findings, entries=0)

    # Every `.leji/viewer/` write goes back through the chokepoint with the viewer's
    # own role and directory, so each file is judged on its RESOLVED path immediately
    # before it is written and lands there: the role was validated as a whole above, and
    # this keeps a symlink planted inside the tree from redirecting a single file
    # elsewhere, to the repository's own files included.
    def write_viewer_file(rel: str, content: bytes | str) -> None:
        if not write_file_guarded(
            resolved_root,
            str(Path(resolved_root) / rel),
            VIEWER_REL,
            content,
            within=viewer_candidate,
        ).ok:
            findings.append(
                Finding(
                    "artifact-parse",
                    "error",
                    f"viewer path {rel} resolves outside {VIEWER_REL}/",
                    rel,
                )
            )
            return
        written.append(rel)

    # The chrome's role in the unified root `.leji/` (gitignored): outside the context
    # root whatever rootPath is, so it never collides with the user's own files and
    # never rides a content walk.
    viewer_dir = VIEWER_REL
    for name, content in (("index.html", doc_html), ("_sidebar.md", sidebar)):
        write_viewer_file(f"{viewer_dir}/{name}", content)

    # The role now exists, so the tool ignores its own tree from inside: a layer whose
    # root .gitignore never carried the `.leji/` line is clean after this run. A refusal
    # is an error finding like any other refused write here.
    if ensure_leji_ignore_file(resolved_root, ignore_context) == "refused":
        findings.append(
            Finding(
                "viewer-target-refused",
                "error",
                f"refusing to write {LEJI_IGNORE_REL}: it does not resolve to a regular "
                f"file inside {LEJI_DIR}/; remove the symlink",
                LEJI_IGNORE_REL,
            )
        )

    # Copy every vendored viewer asset (Docsify core, theme, the plugins, and the
    # webfonts) alongside index.html (no remote CDN). The provenance note is
    # documentation, never shipped.
    assets_src = templates_dir() / "viewer" / "assets"
    assets_rel_dir = f"{viewer_dir}/assets"
    for asset_path in sorted(p for p in assets_src.iterdir() if p.is_file()):
        if asset_path.name == "PROVENANCE.txt" or asset_path.name.startswith("."):
            continue
        # Mermaid off omits its two scripts from the page and their assets here (~3MB).
        if not _mermaid_enabled(manifest) and asset_path.name in MERMAID_ASSETS:
            continue
        write_viewer_file(f"{assets_rel_dir}/{asset_path.name}", asset_path.read_bytes())

    # The overview/home page is committed, user-owned content (not viewer chrome):
    # seeded once and never written again. The layer map is rendered between its
    # markers when the page is read (by the local server and by the export), so a
    # reindex that changes the document counts leaves this file exactly as its author
    # last saved it. If the markers are gone there is nowhere to render the map, which
    # is a warning.
    #
    # Check-before-act: overview.md is content: its target must resolve WITHIN
    # the layer root AND never into a private `.leji/` role. It is judged on the
    # RESOLVED path (own role None: content has no `.leji/` role) BEFORE anything is
    # read or written, so an overview.md symlinked into `.leji/work/` or
    # `.leji/mounts/` is refused before the seed writes through it or the page is read,
    # and the seed itself then lands via the guarded-write chokepoint on that path.
    overview_rel = OVERVIEW_REL if root_dir == "." else f"{root_dir}/{OVERVIEW_REL}"
    overview_abs = rooted(resolved_root, overview_rel)
    overview_resolved = resolved_under_root(resolved_root, str(overview_abs))
    overview_verdict = (
        writable_target(resolved_root, overview_resolved, None)
        if overview_resolved is not None
        else None
    )
    overview_read = verified_target_read(resolved_root, str(overview_abs), None)
    if overview_verdict is None:
        findings.append(
            Finding(
                "artifact-parse",
                "error",
                "overview.md resolves outside the layer root",
                overview_rel,
            )
        )
    elif not overview_verdict.ok:
        findings.append(
            Finding(
                "viewer-target-refused",
                "error",
                f"refusing to write overview.md: it resolves into "
                f"{LEJI_DIR}/{overview_verdict.role} (private); remove the symlink",
                overview_rel,
            )
        )
    elif overview_read.status == "refused":
        # A standing entry that cannot be verified as a regular file inside the layer:
        # the page is neither seeded through it nor read from a path that could redirect.
        findings.append(
            Finding(
                "viewer-target-refused",
                "error",
                "refusing to write overview.md: it does not resolve to a regular file "
                "inside the repository; remove the symlink",
                overview_rel,
            )
        )
    elif overview_read.status == "absent":
        seed = _build_overview_seed(manifest)
        if write_file_guarded(resolved_root, str(overview_abs), None, seed).ok:
            written.append(overview_rel)
    elif not render_overview(
        # Decoded the way Node's Buffer.toString('utf8') decodes, which is what the
        # reference hands render_overview here. `VerifiedTargetRead.text()` is strict and
        # would raise on a page that is not valid UTF-8, where the reference reports the
        # markers question and moves on; the page is not written either way.
        overview_read.data.decode("utf-8", errors="replace"),
        manifest,
        entries,
    ).markers_found:
        # A standing page is READ and not written: the only thing generation decides
        # here is whether the map has a place to be rendered into. The bytes come from
        # the verified descriptor rather than from a second read by pathname, so the
        # page the guards judged is the page the answer is about.
        findings.append(
            Finding(
                "overview-markers-missing",
                "warning",
                "overview.md has no generated-map markers; the map is not rendered",
                overview_rel,
            )
        )

    # The Manifest page: generated chrome, exactly like _sidebar.md. Written into the
    # gitignored viewer dir under a reserved underscore name (collision-free with the
    # user's own files) and served via a dedicated content route (never a committed
    # file at the context root, so no diff churn). Regenerated every run; pinned.
    write_viewer_file(
        f"{viewer_dir}/_manifest.md", build_manifest_page(manifest, mount_status(root, manifest))
    )

    # The Decisions page: the same generated chrome, for a layer that declares a
    # decisions category. Built from the records the validator scans, so it lists
    # exactly what the layer governs and nothing has to be maintained by hand.
    if has_decisions_page(manifest):
        write_viewer_file(
            f"{viewer_dir}/{DECISIONS_REL}",
            build_decisions_page(manifest, scan_decision_records(root, manifest)),
        )

    # The route list and the not-found page: the same generated chrome, written last so
    # the walk sees the overview this run may have just seeded.
    write_viewer_file(
        f"{viewer_dir}/{ROUTES_REL}", build_routes_json(enumerate_routes(root, manifest))
    )
    write_viewer_file(f"{viewer_dir}/{NOT_FOUND_REL}", NOT_FOUND_PAGE)

    return ViewerResult(
        written=written,
        findings=findings,
        entries=len(entries),
        index_entries=entries,
        category_names=category_names,
    )
