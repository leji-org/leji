import fs from '../lib/diskfs.js';
import * as path from 'node:path';
import { type Finding, finding } from '../lib/findings.js';
import {
   guardRoot,
   guardedWrite,
   isFile,
   openVerifiedSource,
   placedUnderRoot,
   privatePaths,
   readText,
   reservedBeforeNormalizing,
   resolvedUnderRoot,
   resolvedWithinRoot,
   stripSlash,
   underPath,
   verifiedTargetRead,
   walkTree,
   writeFileGuarded,
} from '../lib/fsx.js';
import { parseFrontmatter, withoutYamlWarnings } from '../lib/frontmatter.js';
import { LEJI_DIR, LEJI_IGNORE_REL, VIEWER_REL, servablePath, writableTarget } from '../lib/layout.js';
import { type LejiIgnoreContext, ensureLejiIgnoreFile } from '../lib/leji-ignore.js';
import {
   type ScannedProfile,
   resolveAgentProfile,
   resolveCategoryAssignments,
   scanAgentProfiles,
   scanDecisionRecords,
   scanProfileSetWith,
} from '../lib/layer.js';
import { mountStatus, type StatusResult } from '../lib/mounts.js';
import {
   type CategoryId,
   type Manifest,
   CATEGORY_IDS,
   effectiveAgentProfilesPath,
   effectiveIndexPath,
} from '../lib/manifest.js';
import { templatesDir } from '../lib/schemas.js';
import { byteCompare } from '../lib/text.js';
import { jsonText, shownName } from '../lib/diskname.js';
import { firstHeading, generateIndex } from './indexgen.js';

/**
 * The viewer's chrome: the sidebar, the manifest page, the resolved-profile pages,
 * and the SPA shell in its two flavors, generated into the `.leji/viewer/` role.
 * Everything here is offline and filesystem-only. The two consumers live beside it
 * and never merge back into it: `serve.ts` (the local preview, the one module that
 * speaks HTTP) and `export.ts` (the static export, whose no-network guarantee is
 * checkable precisely because this module and its own imports reach no socket).
 */

/** Preview-port precedence: explicit --port, then manifest viewer.port, then 5354 (LEJI on a phone keypad). */
export function resolveViewerPort(manifest: Manifest, flagPort?: number): number {
   return flagPort ?? manifest.viewer?.port ?? 5354;
}

export interface ViewerResult {
   written: string[];
   findings: Finding[];
   entries: number;
   /** The index entries this run projected, so a caller that renders from the same
    * generation (the export's overview map) reads one snapshot rather than making a
    * second one. Empty when the run refused to project anything. */
   indexEntries: IndexEntryLite[];
   /** The names this run's sidebar gives the categories, for the same callers. Empty when
    * the run refused to project anything. */
   categoryNames: CategoryNames;
}

/** The name of each category the sidebar gives one; a category without an entry keeps its
 * fixed name ({@link fixedCategoryName}). */
export type CategoryNames = Partial<Record<CategoryId, string>>;

const CATEGORY_LABELS: Record<string, string> = {
   domain: 'Domain',
   system: 'System',
   practice: 'Practice',
   governance: 'Governance',
   decisions: 'Decisions',
};

// Boot profile's emoji, matching the emoji'd category groups below it.
const BOOT_EMOJI = '🤖';

// Default per-category sidebar emoji, overridable via viewer.categoryEmojis. Baked
// identically into every SDK so the generated sidebar stays byte-identical.
const CATEGORY_EMOJI: Record<string, string> = {
   domain: '📖',
   system: '⚙️',
   practice: '🛠️',
   governance: '🛡️',
   decisions: '🧭',
};

/** A category's name where the sidebar gives none: its emoji, the configured one where it is
 * set, and its label. */
function fixedCategoryName(manifest: Manifest, category: CategoryId): string {
   return `${manifest.viewer?.categoryEmojis?.[category] ?? CATEGORY_EMOJI[category]} ${CATEGORY_LABELS[category]}`;
}

/** Vendored assets loaded only when mermaid is enabled; skipped otherwise. */
const MERMAID_ASSETS = new Set(['mermaid.min.js', 'docsify-mermaid.js']);

/** The Leji brand green, the viewer's default accent when no viewer.theme.primary is set. */
const DEFAULT_THEME_COLOR = '#009F71';

/**
 * The base every URL the generated chrome emits is written against: `'/'` for the
 * local server (the app root, the served flavor's unchanged contract) and `''` for
 * an export, whose references then resolve against the page itself so the tree
 * hosts correctly under a subpath. It is a generation parameter, never a post-hoc
 * rewrite of emitted HTML: one code path, two invocations. `index.html` is the only
 * artifact that exists in two flavors. Everything else under the chrome is
 * flavor-neutral.
 */
export type ChromeBase = '/' | '';

/** The vendored Leji mark, as the given base addresses it. */
function defaultLogo(base: ChromeBase): string {
   return `${base}assets/leji-logo.svg`;
}

/** The one accent format the viewer accepts: a hex color at a length CSS actually
 * defines (#RGB, #RGBA, #RRGGBB, #RRGGBBAA). The accent reaches a stylesheet as a
 * custom-property value, so anything with punctuation in it is a CSS-injection
 * sink rather than a color; hex-only also keeps one canonical form across the
 * three SDKs and the schema. */
const SAFE_CSS_COLOR = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** The viewer accent: viewer.theme.primary when it is a hex color, else the
 * Leji default with a warning. Never the authored value unchecked.
 *
 * Only a MISSING key is absent. `primary: ""` and `primary: "   "` are strings the
 * schema accepts, so they are present-but-not-a-color and warn like any other
 * unusable value, as `link` does. */
function resolveThemeColor(manifest: Manifest, findings: Finding[]): string {
   const configured = manifest.viewer?.theme?.primary;
   if (configured === undefined) return DEFAULT_THEME_COLOR;
   if (SAFE_CSS_COLOR.test(configured)) return configured;
   findings.push(
      finding(
         'viewer-theme-invalid',
         'warning',
         `viewer.theme.primary "${configured}" is not a hex color (#RGB, #RGBA, #RRGGBB, or #RRGGBBAA); using ${DEFAULT_THEME_COLOR}`,
      ),
   );
   return DEFAULT_THEME_COLOR;
}

/** The inline-code ground of a context layer that sets no primary (`--leji-code-bg` in
 * assets/vue.css), and with the page and the striped row one of the three light
 * grounds an authored link is measured on. It is the narrowest of them: the fixed
 * tone is 5.15:1 on white but 4.56:1 here (packages/sdk/test/viewer-contrast.test.ts).
 * A context layer that sets a primary paints the tint that primary derives instead, and the
 * link is measured on that. */
const LINK_GROUND = '#E8F4EE';

/** The light grounds a link lands on besides the inline-code ground: the page, and
 * the striped table row (`tr:nth-child(2n)` in assets/vue.css). */
const LIGHT_PAGE = '#FFFFFF';
const STRIPED_ROW = '#F8F8F8';

/** WCAG AA for normal-size text. */
const LINK_CONTRAST_FLOOR = 4.5;

type ViewerTheme = NonNullable<Manifest['viewer']>['theme'];

/** The viewer's light body-link tone: viewer.theme.link when it is a hex color that
 * stays readable on every light ground it lands on, else null: the tone below it
 * stands (the one the primary derives, or the stylesheet's fixed accessible tone
 * when there is no primary) and no link of the author's is emitted. Either refusal
 * warns, naming the value the author wrote and the tone that stands. `codeGround` is
 * the derived code ground when a primary is set, else null for the fixed one.
 *
 * Only a MISSING key is absent. The schema accepts `link: ""` and `link: "   "` as
 * strings, so they are present-but-not-a-color: they take the predicate like any
 * other unusable value and warn, rather than passing silently as an unset field. */
function resolveThemeLink(
   theme: ViewerTheme | undefined,
   codeGround: string | null,
   findings: Finding[],
): string | null {
   const configured = theme?.link;
   if (configured === undefined) return null;
   const stands = codeGround === null ? 'the fixed accessible tone' : 'the tone the primary derives';
   if (!SAFE_CSS_COLOR.test(configured)) {
      findings.push(
         finding(
            'viewer-theme-link-contrast',
            'warning',
            `viewer.theme.link "${configured}" is not a hex color; body links keep ${stands}`,
         ),
      );
      return null;
   }
   // SAFE_CSS_COLOR admits exactly the hex lengths parseAccentColor resolves, so
   // the parse cannot fail here; the guard is the type's, not a second policy.
   const rgb = parseAccentColor(configured);
   if (rgb === null) return null;
   const { ratio, index } = narrowest(rgb, [codeGround ?? LINK_GROUND, LIGHT_PAGE, STRIPED_ROW]);
   if (ratio < LINK_CONTRAST_FLOOR) {
      const ground = ['the inline-code ground', 'the page', 'the striped table row'][index];
      findings.push(
         finding(
            'viewer-theme-link-contrast',
            'warning',
            `viewer.theme.link "${configured}" reaches ${ratio.toFixed(2)}:1 against ${ground}; body links keep ${stands}`,
         ),
      );
      return null;
   }
   return configured;
}

/** The scheme the layer names, or null for the reader's own.
 *
 * Exactly `light` and `dark` stamp a scheme on the page. Everything else takes the
 * system route: the field absent, `system`, and any value the schema refuses. None
 * of them is a finding, because the enum is the validation and every CLI path runs
 * it before generation; a direct SDK call carrying an unknown value renders the
 * default rather than meeting a second policy written for it here. */
function resolveAppearance(theme: ViewerTheme | undefined): 'light' | 'dark' | null {
   const configured = theme?.appearance;
   return configured === 'light' || configured === 'dark' ? configured : null;
}

/** The accent as opaque sRGB channels, or null for a value that names no color the
 * generator can resolve: a keyword, `currentColor`, a malformed hex. Accepts
 * 3/4/6/8-digit hex, the only form the accent can take; an accent carrying alpha is
 * composited over white, the viewer's content background, which is the only backdrop
 * knowable at generation time (the accent itself keeps its authored alpha everywhere
 * it is used: this composite decides text color, nothing that renders). */
export function parseAccentColor(value: string): { r: number; g: number; b: number } | null {
   const raw = value.trim().toLowerCase();
   if (!raw.startsWith('#')) return null;
   const hex = raw.slice(1);
   if (!/^[0-9a-f]+$/.test(hex)) return null;
   const full =
      hex.length === 3 || hex.length === 4
         ? [...hex].map((c) => c + c).join('')
         : hex.length === 6 || hex.length === 8
           ? hex
           : null;
   if (full === null) return null;
   const channel = (i: number): number => parseInt(full.slice(i * 2, i * 2 + 2), 16);
   const alpha = full.length === 8 ? channel(3) / 255 : 1;
   const over = (c: number): number => Math.round(c * alpha + 255 * (1 - alpha));
   return { r: over(channel(0)), g: over(channel(1)), b: over(channel(2)) };
}

/** WCAG relative luminance: linearized sRGB channels, weighted. */
function relativeLuminance(rgb: { r: number; g: number; b: number }): number {
   const linear = (c: number): number => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
   };
   return 0.2126 * linear(rgb.r) + 0.7152 * linear(rgb.g) + 0.0722 * linear(rgb.b);
}

/** WCAG contrast ratio between two relative luminances. */
function contrastRatio(a: number, b: number): number {
   return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

type Rgb = { r: number; g: number; b: number };

/** The color `n` steps toward black, one step being one percent. Integer arithmetic
 * that rounds half up, so the three SDKs agree on every channel. */
export function shade(rgb: Rgb, n: number): Rgb {
   const step = (c: number): number => Math.floor((c * (100 - n) + 50) / 100);
   return { r: step(rgb.r), g: step(rgb.g), b: step(rgb.b) };
}

/** The color `n` steps toward white, in the same integer arithmetic as `shade`. */
export function tint(rgb: Rgb, n: number): Rgb {
   const step = (c: number): number => c + Math.floor(((255 - c) * n + 50) / 100);
   return { r: step(rgb.r), g: step(rgb.g), b: step(rgb.b) };
}

function toHex(rgb: Rgb): string {
   return '#' + [rgb.r, rgb.g, rgb.b].map((c) => c.toString(16).padStart(2, '0')).join('');
}

/** The dark grounds `--leji-link` lands on, which the dark scheme keeps fixed: the
 * code ground and the sidebar, where the chrome's hover and active states ride the
 * token (assets/vue-dark.css). The page is darker than both. */
const DARK_GROUNDS = ['#161E1D', '#1B2422'];

/** The lowest ratio `rgb` reaches on `grounds`, and the index of the ground it
 * reaches it on (the first, on a tie). */
function narrowest(rgb: Rgb, grounds: string[]): { ratio: number; index: number } {
   const own = relativeLuminance(rgb);
   let best = { ratio: Infinity, index: 0 };
   grounds.forEach((ground, index) => {
      const ratio = contrastRatio(own, relativeLuminance(parseAccentColor(ground)!));
      if (ratio < best.ratio) best = { ratio, index };
   });
   return best;
}

/** The first of `step(rgb, 0..100)` that reaches the floor on every ground. Step 100
 * is black or white, which clears every ground the viewer paints, so the search
 * always ends inside the range. */
function firstClearing(rgb: Rgb, step: (rgb: Rgb, n: number) => Rgb, grounds: string[]): Rgb {
   for (let n = 0; n < 100; n++) {
      const candidate = step(rgb, n);
      if (narrowest(candidate, grounds).ratio >= LINK_CONTRAST_FLOOR) return candidate;
   }
   return step(rgb, 100);
}

/** The text tones a primary derives, as the config block carries them: the light
 * link tone and code ground, and the dark link tone. The heading tone in each
 * scheme is the link tone. */
export interface ThemeTones {
   light: { link: string; codeBg: string };
   dark: { link: string };
}

/**
 * The tones a context layer's primary derives, or null for a value that names no color.
 *
 * The code ground is the primary tinted 90 steps toward white. The light tone is
 * the primary shaded toward black at the smallest step that reaches 4.5:1 on that
 * tint, the page and the striped row; the dark tone is the primary tinted toward
 * white at the smallest step that reaches it on both dark grounds. A primary that
 * already clears is used as it is. Both operations keep the hue, up to per-channel
 * rounding, and the primary is read as `parseAccentColor` reads it, alpha
 * composited over white.
 */
export function deriveTones(primary: string): ThemeTones | null {
   const rgb = parseAccentColor(primary);
   if (rgb === null) return null;
   const codeBg = toHex(tint(rgb, 90));
   return {
      light: { link: toHex(firstClearing(rgb, shade, [codeBg, LIGHT_PAGE, STRIPED_ROW])), codeBg },
      dark: { link: toHex(firstClearing(rgb, tint, DARK_GROUNDS)) },
   };
}

/**
 * The mermaid node-text color for an accent, computed here rather than in the
 * browser: the viewer's boot script sees only what the config block carries, while
 * this side can resolve every color form viewer.theme.primary accepts. Whichever of
 * #1a1a1a and #ffffff contrasts more with the accent, or #000000 when neither
 * clears WCAG AA (4.5:1): a mid-gray accent, where the extra half-stop of black is
 * the best text color available. An accent this cannot resolve keeps the dark
 * default, which is also the boot script's fallback.
 */
export function mermaidTextColor(themeColor: string): string {
   const rgb = parseAccentColor(themeColor);
   if (rgb === null) return '#1a1a1a';
   const accent = relativeLuminance(rgb);
   const onDark = contrastRatio(relativeLuminance({ r: 0x1a, g: 0x1a, b: 0x1a }), accent);
   const onLight = contrastRatio(1, accent);
   if (onDark < 4.5 && onLight < 4.5) return '#000000';
   return onDark >= onLight ? '#1a1a1a' : '#ffffff';
}

/** Resolve a viewer-configured file path to a rootPath-relative rel. The
 * canonical form is rootPath-relative, but a repository-root-relative path
 * under the context root is accepted too (`docs/README.md` for `README.md`):
 * the manifest's pins are repo-relative, so authors mix the forms. Returns
 * null when neither form names an existing file inside the root: each is walked from
 * the root before it is tested, so a link that leaves the root names nothing. */
function resolveViewerRel(root: string, rootPath: string, value: string): string | null {
   const clean = stripSlash(value).replace(/^\.\//, '');
   const base = stripSlash(rootPath);
   const asRootRel = base && base !== '.' ? path.join(root, base, clean) : path.join(root, clean);
   if (resolvedWithinRoot(root, asRootRel) && isFile(asRootRel)) return clean;
   const stripped = relativeToRoot(clean, rootPath);
   const asRepoRel = path.join(root, clean);
   if (stripped !== null && resolvedWithinRoot(root, asRepoRel) && isFile(asRepoRel)) return stripped;
   return null;
}

/** The homepage rel served by the viewer: viewer.homepage in either path form,
 * defaulting to the seeded overview. An unresolvable configured value is kept
 * as authored (Docsify will 404 it) and reported as a warning. */
function effectiveHomepage(root: string, manifest: Manifest, findings: Finding[]): string {
   const configured = manifest.viewer?.homepage;
   if (!configured) return 'overview.md';
   const rel = resolveViewerRel(root, manifest.rootPath, configured);
   if (rel !== null) return rel;
   findings.push(
      finding(
         'viewer-path-missing',
         'warning',
         `viewer.homepage "${configured}" does not resolve to a file under the context root`,
         configured,
      ),
   );
   return stripSlash(configured);
}

/** Resolve the viewer logo URL: a configured path is served from the content mount
 * (or used as-is when absolute); unset falls back to the vendored Leji mark. */
function resolveLogo(root: string, rootPath: string, logo: string | undefined, base: ChromeBase): string {
   if (!logo) return defaultLogo(base);
   if (logo.startsWith('/') || /^https?:\/\//.test(logo)) return logo;
   const rel = resolveViewerRel(root, rootPath, logo);
   return `${base}content/${rel ?? stripSlash(logo)}`;
}

/** Escape text for safe interpolation into HTML element/attribute content. */
function htmlEscape(s: string): string {
   return s
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
}

/**
 * JSON safe to embed in a `<script type="application/json">` block: neutralize a
 * closing tag and the JS line terminators U+2028/U+2029.
 */
function jsonForScript(value: unknown): string {
   return JSON.stringify(value)
      .replaceAll('<', '\\u003c')
      .replaceAll('>', '\\u003e')
      .replaceAll('&', '\\u0026')
      .replaceAll(' ', '\\u2028')
      .replaceAll(' ', '\\u2029');
}

export function relativeToRoot(relPath: string, rootPath: string): string | null {
   const base = stripSlash(rootPath);
   if (base === '' || base === '.') return relPath;
   if (relPath.startsWith(base + '/')) return relPath.slice(base.length + 1);
   return null; // outside the context root: not servable from the viewer
}

/** Escape a string for Markdown link text (`[...]`): backslash, brackets, and the
 * angle brackets that would otherwise land as live HTML (a manifest label or a
 * frontmatter title reaches the generated sidebar verbatim). */
function mdLinkText(s: string): string {
   return s.replace(/[\\[\]<>]/g, '\\$&');
}

/** Escape a string for a Markdown link destination (`(...)`): backslash, parens.
 * Destinations are emitted app-root absolute (leading slash): with the viewer's
 * relativePath routing, a bare rootPath-relative destination would re-resolve
 * against whatever nested route is current and double-prefix; leading-slash links
 * are exempt from relative resolution by Docsify's contract. Idempotent: leading
 * slashes are stripped first, so an already-absolute destination (the sidebar
 * builders are public API) never becomes `//…`, which Docsify routes as an
 * external protocol-relative URL. Empty input stays empty, never a bare `/`.
 *
 * ASCII control characters and the space are percent-encoded, not escaped: a bare
 * CommonMark destination may contain neither, so either one ENDS the destination
 * and everything after it lands in the page as markdown. File names may legally
 * carry both (a newline is a legal POSIX file-name byte), and the destinations
 * here are built from file names, so this is a structural neutralization rather
 * than a cosmetic one. Percent-encoded they still route: the local server decodes
 * a request path once, and a static host decodes it the same way. */
function mdLinkDest(s: string): string {
   const escaped = s
      .replace(/^\/+/, '')
      .replace(/[\u0000-\u0020\u007F]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
      .replace(/[\\()]/g, '\\$&');
   return escaped === '' ? '' : '/' + escaped;
}

/** A reference doc shown in the browse zone: rootPath-relative path + display title. */
export interface TreeNode {
   rel: string;
   title: string;
}

/** Prettify a directory segment for a non-link label: separators to spaces,
 * title-cased so derived labels read like curated ones. A byte of the name that is not
 * UTF-8 reads as U+FFFD. */
function prettifyDirName(name: string): string {
   return shownName(name)
      .replace(/[-_]+/g, ' ')
      .trim()
      .replace(/\b\p{Ll}/gu, (c) => c.toUpperCase());
}

interface DirTree {
   dirs: Map<string, DirTree>;
   files: TreeNode[];
}

/**
 * Render reference docs as a nested list mirroring the directory tree: folders are
 * bold non-link labels, files are links; sorted by name within each directory.
 *
 * Both sorts here are byte order, the order the Python and Go ports give: this
 * section is generated sidebar bytes, which the three SDKs must emit identically.
 */
function buildTreeSection(nodes: TreeNode[]): string[] {
   const root: DirTree = { dirs: new Map(), files: [] };
   for (const node of [...nodes].sort((a, b) => byteCompare(a.rel, b.rel))) {
      const parts = node.rel.split('/');
      let cur = root;
      for (let i = 0; i < parts.length - 1; i++) {
         const seg = parts[i];
         let child = cur.dirs.get(seg);
         if (!child) {
            child = { dirs: new Map(), files: [] };
            cur.dirs.set(seg, child);
         }
         cur = child;
      }
      cur.files.push(node);
   }
   const lines: string[] = [];
   const render = (node: DirTree, depth: number): void => {
      const indent = '  '.repeat(depth);
      const merged: { name: string; dir?: DirTree; file?: TreeNode }[] = [
         ...[...node.dirs.entries()].map(([name, dir]) => ({ name, dir })),
         ...node.files.map((file) => ({ name: file.rel.split('/').pop()!, file })),
      ].sort((a, b) => byteCompare(a.name, b.name));
      for (const e of merged) {
         if (e.dir) {
            // Path-compress single-child chains: a folder holding nothing but one
            // subfolder merges its label ("Wood Badge / Ticket"), so a lone
            // reference file never sits under a stack of single-child bold labels.
            const names = [e.name];
            let dir = e.dir;
            while (dir.files.length === 0 && dir.dirs.size === 1) {
               const [childName, child] = [...dir.dirs.entries()][0];
               names.push(childName);
               dir = child;
            }
            lines.push(`${indent}- **${names.map(prettifyDirName).join(' / ')}**`);
            render(dir, depth + 1);
         } else if (e.file) {
            lines.push(`${indent}- [${mdLinkText(e.file.title)}](${mdLinkDest(e.file.rel)})`);
         }
      }
   };
   render(root, 0);
   return lines;
}

/** A sidebar entry: rootPath-relative link target and display title. A
 * document's kind and record date are page-level metadata (the classification
 * chip), not sidebar decoration. */
export interface SidebarEntry {
   rel: string;
   title: string;
}

/** A spine group: one curated index file's winners, labeled by its H1. */
export interface SidebarGroup {
   label: string;
   entries: SidebarEntry[];
   /** True when a decisions-category index file contributed this group, so the
    * generated decisions page leads it. Same-labeled groups merge, so the flag is
    * the union over the merged ones. */
   decisions?: boolean;
}

/** Render one sidebar link line. */
function entryLine(indent: string, e: SidebarEntry): string {
   return `${indent}- [${mdLinkText(e.title)}](${mdLinkDest(e.rel)})`;
}

/**
 * Project a deterministic Docsify sidebar, two zones: the governed spine on top
 * (boot profile, then any pinned pages, then one group per curated index file,
 * labeled by the index file's own H1 in manifest order), and below a divider the
 * reference-docs directory tree (browse zone). Membership follows selector
 * resolution: a document appears in the group of the index file whose selector
 * won it. Paths relative to rootPath.
 */
export function buildSidebar(
   manifest: Manifest,
   groups: SidebarGroup[],
   tree: TreeNode[] = [],
   pins: SidebarEntry[] = [],
   opts: { bootPinned?: boolean } = {},
): string {
   // Boot profile and pins above a divider, then index-file groups, then the tree.
   const topLines: string[] = [];
   const boot = relativeToRoot(manifest.bootProfilePath, manifest.rootPath);
   // Emoji inside the link text so the label stays on one line (links render as
   // block elements; an emoji outside would wrap above). A pinned boot profile
   // replaces this default line with the team's own label and position.
   if (boot && !opts.bootPinned) topLines.push(`- [${BOOT_EMOJI} Boot profile](${mdLinkDest(boot)})`);
   for (const pin of pins) topLines.push(entryLine('', pin));
   const groupLines: string[] = [];
   for (const group of groups) {
      if (group.entries.length === 0) continue;
      // Bold labels: the sidebar-collapse plugin treats a strong label with a
      // nested list as a collapsible folder, matching hand-built sidebars.
      groupLines.push(`- **${mdLinkText(group.label)}**`);
      // The generated decisions index leads its own group, the way the generated
      // Manifest page leads the pins: the summary first, then the records it lists.
      if (group.decisions) groupLines.push(entryLine('  ', { rel: DECISIONS_REL, title: 'Decisions index' }));
      groupLines.push(...buildGroupTree(group.entries, group.label));
   }
   // The browse zone renders as one collapsed "Reference" folder, not a bare
   // spill of links: a curated layer reads as pins + governed groups, with the
   // ungoverned tier behind a single, deliberately-named drawer.
   const rawTree = buildTreeSection(tree);
   const treeLines = rawTree.length > 0 ? ['- **Reference**', ...rawTree.map((l) => `  ${l}`)] : [];
   const sections = [topLines, groupLines, treeLines].filter((s) => s.length > 0).map((s) => s.join('\n'));
   return sections.join('\n\n---\n\n') + '\n';
}

/** An index file's group label: its first H1 (frontmatter title wins), else a
 * prettified filename. The author's H1 carries any emoji or phrasing. An index file in
 * leji's private folder is labelled as one with neither. */
function groupLabel(root: string, indexRel: string): string {
   return privatePaths(root)(indexRel) ? stemTitle(indexRel) : docTitle(root, indexRel);
}

/**
 * Render a group's members as a nested tree mirroring their real directory
 * structure: the members' longest common directory prefix is stripped (so a
 * group whose content lives under one directory doesn't repeat it), deeper
 * directories become bold sub-labels, and files render as links with their
 * record badges. Real repositories are not flat; the sidebar shouldn't be.
 *
 * The members arrive in their group's final sequence and the tree keeps it: each
 * one streams into insertion-ordered children, so a file sits where it was
 * declared and a directory sits at its first member's place, recursively. The
 * uncurated browse zone has no declared order and sorts by name instead
 * ({@link buildTreeSection}).
 */
function buildGroupTree(entries: SidebarEntry[], label = ''): string[] {
   // Longest common directory prefix across all members.
   const dirOf = (rel: string): string[] => rel.split('/').slice(0, -1);
   let prefix = dirOf(entries[0].rel);
   for (const e of entries.slice(1)) {
      const d = dirOf(e.rel);
      let i = 0;
      while (i < prefix.length && i < d.length && prefix[i] === d[i]) i++;
      prefix = prefix.slice(0, i);
   }
   const strip = prefix.length;
   // A top-level directory whose name matches the group's own label (the
   // emoji-stripped comparison) is hoisted away, so "💼 Business" never wraps a
   // redundant "Business" level while outlier members stay as siblings. Dropping
   // the segment as each member streams in IS the hoist: same tree, and the
   // promoted content keeps the place its first member had.
   const labelKey = label
      .replace(/[^\p{L}\p{N} ]/gu, '')
      .trim()
      .toLowerCase();

   interface GroupDir {
      /** Children in arrival order, directories and files interleaved. */
      children: { name: string; dir?: GroupDir; file?: SidebarEntry }[];
      dirs: Map<string, GroupDir>;
   }
   const rootNode: GroupDir = { children: [], dirs: new Map() };
   for (const e of entries) {
      let parts = e.rel.split('/').slice(strip);
      if (parts.length > 1 && labelKey !== '' && prettifyDirName(parts[0]).toLowerCase() === labelKey) {
         parts = parts.slice(1);
      }
      let cur = rootNode;
      for (let i = 0; i < parts.length - 1; i++) {
         const seg = parts[i];
         let child = cur.dirs.get(seg);
         if (!child) {
            child = { children: [], dirs: new Map() };
            cur.dirs.set(seg, child);
            cur.children.push({ name: seg, dir: child });
         }
         cur = child;
      }
      cur.children.push({ name: parts[parts.length - 1], file: e });
   }

   const lines: string[] = [];
   const render = (node: GroupDir, depth: number): void => {
      const indent = '  '.repeat(depth + 1);
      for (const e of node.children) {
         if (e.dir) {
            lines.push(`${indent}- **${mdLinkText(prettifyDirName(e.name))}**`);
            render(e.dir, depth + 1);
         } else if (e.file) {
            lines.push(entryLine(indent, e.file));
         }
      }
   };
   render(rootNode, 0);
   return lines;
}

/** What one index file put in the sidebar's groups: the category that declares it, its
 * label, and the rootPath-relative paths of the documents its selectors won. */
interface IndexPage {
   category: CategoryId;
   label: string;
   rels: string[];
}

/**
 * The names the printed sidebar gives the categories. An index file counts when at least
 * one of its own documents is still listed in a group, so one whose documents are all
 * pinned gives nothing, also where another file keeps a group of the same label in print.
 * A category takes the one label its counting index files share; with several labels, or
 * with an emoji set for it in `viewer.categoryEmojis`, an empty one included, it takes none.
 */
function sidebarNames(manifest: Manifest, pages: IndexPage[], pinned: Set<string>): CategoryNames {
   const names: CategoryNames = {};
   for (const category of CATEGORY_IDS) {
      if (manifest.viewer?.categoryEmojis?.[category] !== undefined) continue;
      const labels = new Set<string>();
      for (const page of pages) {
         if (page.category === category && page.rels.some((rel) => !pinned.has(rel))) labels.add(page.label);
      }
      if (labels.size === 1) names[category] = [...labels][0];
   }
   return names;
}

/**
 * Compute the spine groups: one per curated index file, in manifest order
 * (categories in canonical order, index files in their declared array order),
 * containing the governed documents whose winning selector that file declared.
 * Index files that share the same H1 label MERGE into one group: a topical
 * group (a product area, a program) spans categories by splitting into
 * per-category index files under one shared label. Documents outside rootPath
 * are not servable and are skipped. A group's members carry the order its index
 * file declared them in: curation an author writes is what a reader sees. An
 * agent profile is labeled by its frontmatter `name` in whichever group lists it.
 */
export function buildSidebarGroups(
   root: string,
   manifest: Manifest,
   entries: { path: string; title: string; kind?: string; date?: string }[],
): SidebarGroup[] {
   return groupsAndPages(root, manifest, entries).groups;
}

/** {@link buildSidebarGroups}, and what each index file put in the groups before those of
 * one label were merged. */
function groupsAndPages(
   root: string,
   manifest: Manifest,
   entries: { path: string; title: string; kind?: string; date?: string }[],
): { groups: SidebarGroup[]; pages: IndexPage[] } {
   const { assignments } = resolveCategoryAssignments(root, manifest);
   const byPath = new Map(entries.map((e) => [e.path, e]));
   const profiles = new Map(servableProfileSet(root, manifest).map((p) => [p.relPath, p.frontmatter]));
   const groups: SidebarGroup[] = [];
   const pages: IndexPage[] = [];
   const seen = new Set<string>();
   for (const category of CATEGORY_IDS) {
      for (const indexRel of manifest.categories[category]?.indexes ?? []) {
         if (seen.has(indexRel)) continue;
         seen.add(indexRel);
         // One index file's contribution, ordered on its own: the declared
         // position first, then the path in byte order, which is the tiebreak
         // among the documents one directory entry expanded to (they share its
         // single position). The position is spent here: what carries onward is
         // the member sequence itself.
         const claimed: { entry: SidebarEntry; order: number }[] = [];
         for (const [relPath, a] of assignments) {
            if (a.indexRel !== indexRel) continue;
            const entry = byPath.get(relPath);
            if (!entry) continue;
            const rel = relativeToRoot(relPath, manifest.rootPath);
            if (rel === null) continue;
            // A profile the `agents` map binds from outside the profiles directory
            // is category content, governed through an index; it takes its `name`
            // here as the Agents group's members do.
            claimed.push({
               entry: { rel, title: profileLabel(profiles.get(relPath), root, relPath, rel, category === 'decisions') },
               order: a.order,
            });
         }
         claimed.sort((x, y) => x.order - y.order || byteCompare(x.entry.rel, y.entry.rel));
         const members = claimed.map((c) => c.entry);
         if (members.length === 0) continue;
         const group: SidebarGroup = { label: groupLabel(root, indexRel), entries: members };
         if (category === 'decisions') group.decisions = true;
         groups.push(group);
         pages.push({ category, label: group.label, rels: members.map((e) => e.rel) });
      }
   }
   // Agent profiles are artifacts outside category content, so the sidebar
   // surfaces them from the profile scan as their own group (label curated via
   // viewer.agentsLabel; first in derived order, reorderable by groupOrder).
   const agentMembers: SidebarEntry[] = [];
   for (const p of scanAgentProfiles(root, manifest)) {
      const rel = relativeToRoot(p.relPath, manifest.rootPath);
      if (rel === null) continue;
      // A declared profiles directory can name a private role; its files are not
      // servable, so neither is the label lifted out of one. The route would 404
      // anyway. This keeps the bytes out of the sidebar that links it.
      if (!servableSource(root, p.relPath)) continue;
      agentMembers.push({ rel, title: profileLabel(p.frontmatter, root, p.relPath, rel) });
   }
   if (agentMembers.length > 0) {
      groups.unshift({ label: manifest.viewer?.agentsLabel ?? '🤖 Agents', entries: agentMembers });
   }
   // Merge same-labeled groups, keeping first-occurrence order. Whole ordered
   // contributions are appended, never re-sorted: two index files' positions are
   // numbered independently, so a merged group's sequence is source order first
   // (categories canonical, index files as the manifest declares them) and the
   // declared order inside each. The array below IS that sequence; nothing
   // downstream reorders it.
   const merged: SidebarGroup[] = [];
   const byLabel = new Map<string, SidebarGroup>();
   for (const g of groups) {
      const existing = byLabel.get(g.label);
      if (existing) {
         existing.entries.push(...g.entries);
         if (g.decisions) existing.decisions = true;
      } else {
         byLabel.set(g.label, g);
         merged.push(g);
      }
   }
   // viewer.groupOrder curates group sequence by exact label: listed groups come
   // first in the given order; unlisted groups follow in derived order.
   const order = manifest.viewer?.groupOrder ?? [];
   if (order.length > 0) {
      const rank = (g: SidebarGroup): number => {
         const i = order.indexOf(g.label);
         return i === -1 ? order.length + merged.indexOf(g) : i;
      };
      merged.sort((a, b) => rank(a) - rank(b));
   }
   return { groups: merged, pages };
}

/** Display title for a reference doc: frontmatter title, else first body heading,
 * else a prettified filename, or the filename itself where prettifying leaves nothing. */
function docTitle(root: string, relPath: string): string {
   const text = readText(path.join(root, relPath));
   const fm = parseFrontmatter(text);
   const title = fm.data?.title;
   if (typeof title === 'string' && title.trim() !== '') return title.trim();
   const heading = firstHeading(fm.body);
   if (heading !== null) return heading;
   return stemTitle(relPath);
}

/** The display title of a document that gives none: its prettified filename. */
function stemTitle(relPath: string): string {
   const base = path.posix.basename(relPath);
   const stem = base.replace(/\.md$/, '') || base;
   return stem.replace(/[-_]+/g, ' ').trim() || stem;
}

/** A filename-derived sidebar label: all-caps stems stay as-is (TODO, ICP),
 * a root README reads "Home", a nested README reads "Overview", everything else
 * prettifies to title case. */
function filenameLabel(rootRel: string): string {
   const stem = path.posix.basename(rootRel).replace(/\.md$/i, '');
   if (stem.toLowerCase() === 'readme') return rootRel.includes('/') ? 'Overview' : 'Home';
   if (/^[A-Z0-9]+([-_][A-Z0-9]+)*$/.test(stem) && /[A-Z]/.test(stem)) return stem.replace(/[-_]+/g, ' ');
   return prettifyDirName(stem);
}

/**
 * Sidebar label for a document: the declared frontmatter `title` wins; otherwise
 * the filename, cleaned up. Deliberately NOT the H1: hand-built sidebars use
 * short curated labels, and filenames are the curated short name a repository
 * already has. The H1 stays the document's title everywhere else (page, index).
 *
 * A decision record's title is prefixed with its number (`0001. Title`), so a
 * reader holding the number finds the record in the sidebar. The filename label
 * already carries the number, so it takes no prefix.
 */
function sidebarLabel(root: string, relPath: string, rootRel: string, decision = false): string {
   const text = readText(path.join(root, relPath));
   const fm = parseFrontmatter(text);
   const title = fm.data?.title;
   if (typeof title === 'string' && title.trim() !== '') {
      const number = decision ? decisionNumber(relPath) : '';
      return number === '' ? title.trim() : `${number}. ${title.trim()}`;
   }
   return filenameLabel(rootRel);
}

/**
 * Sidebar label for a document that may be an agent profile: one function labels a
 * profile wherever the sidebar lists it. A profile's frontmatter `name`, when it is
 * a non-blank string, wins (the profile schema has no `title` to curate); anything
 * else, a non-profile included (no frontmatter given), takes `sidebarLabel`.
 */
function profileLabel(
   frontmatter: Record<string, unknown> | null | undefined,
   root: string,
   relPath: string,
   rootRel: string,
   decision = false,
): string {
   const name = frontmatter?.name;
   if (typeof name === 'string' && name.trim() !== '') return name.trim();
   return sidebarLabel(root, relPath, rootRel, decision);
}

/** The overview homepage, named relative to the context root: the one content path
 * the tool seeds, and the one whose read renders the layer map into it. Shared by
 * generation, the local server's route, and the export's copy. */
export const OVERVIEW_REL = 'overview.md';

/** The generated decisions index, named beside `_manifest.md` under the same
 * reserved-underscore convention: written into the viewer dir, served under the
 * content root, copied into an export. */
export const DECISIONS_REL = '_decisions.md';

/** The generated route list, under the same reserved-underscore convention: every
 * markdown path the content root serves, which the boot script reads before each
 * document fetch. Written into the viewer dir, served under the content root from
 * the sidebar's live generation, copied into an export. */
export const ROUTES_REL = '_routes.json';

/** The generated not-found page, beside the route list: what the viewer renders for
 * a route the list does not name. Served and exported like `_manifest.md`. */
export const NOT_FOUND_REL = '_404.md';

/** The not-found page's bytes, fixed and identical in every SDK. */
const NOT_FOUND_PAGE =
   '# Not found\n\nThis context layer has no page at this address. The sidebar lists the pages this context layer has, and the search box finds one by its text.\n\n[Back to the start page](/)\n';

/** True when the layer declares a decisions category. The page, its sidebar entry,
 * and its copy into an export exist for exactly those layers: the category is
 * optional, and a layer without one has no decisions to list. */
export function hasDecisionsPage(manifest: Manifest): boolean {
   return (manifest.categories.decisions?.indexes?.length ?? 0) > 0;
}

/**
 * The browse zone: every markdown file under rootPath that is NOT governed (in the
 * index) and NOT viewer/layer chrome (boot profile, agent profiles, category index
 * files, overview.md, generated _sidebar.md). Generated artifacts live in the root
 * `.leji/`, which the walk skips as a dot-dir even when rootPath is `.`; a path that
 * leads into leji's private folder is left out. Returns
 * rootPath-relative nodes for the sidebar tree.
 */
function referenceTree(root: string, manifest: Manifest, governedPaths: Set<string>): TreeNode[] {
   const rootDirRel = stripSlash(manifest.rootPath) || '.';
   const profilesDir = effectiveAgentProfilesPath(manifest);
   const indexFiles = new Set<string>();
   for (const cat of CATEGORY_IDS) for (const f of manifest.categories[cat]?.indexes ?? []) indexFiles.add(f);
   const overviewRel = rootDirRel === '.' ? OVERVIEW_REL : `${rootDirRel}/${OVERVIEW_REL}`;
   const sidebarRel = rootDirRel === '.' ? '_sidebar.md' : `${rootDirRel}/_sidebar.md`;
   const manifestPageRel = rootDirRel === '.' ? '_manifest.md' : `${rootDirRel}/_manifest.md`;
   const decisionsPageRel = rootDirRel === '.' ? DECISIONS_REL : `${rootDirRel}/${DECISIONS_REL}`;
   const nodes: TreeNode[] = [];
   for (const rel of walkTree(root, rootDirRel, privatePaths(root))) {
      if (governedPaths.has(rel)) continue;
      if (rel === manifest.bootProfilePath) continue;
      if (underPath(rel, profilesDir)) continue;
      if (indexFiles.has(rel)) continue;
      if (rel === overviewRel || rel === sidebarRel || rel === manifestPageRel || rel === decisionsPageRel) continue;
      const r = relativeToRoot(rel, manifest.rootPath);
      if (r === null) continue;
      nodes.push({ rel: r, title: sidebarLabel(root, rel, r) });
   }
   return nodes;
}

// The overview homepage is seeded once, then user-owned. The markers are the author's
// placement mark for the layer map: the map is substituted between them at render
// time, by the viewer and by `leji export`, and the file itself is never rewritten.
const MAP_START = '<!-- leji:generated-map:start -->';
const MAP_END = '<!-- leji:generated-map:end -->';

/** The line the seed leaves between the markers, so a reader of the source file
 * knows why the span is empty. Whatever an author leaves there is ignored at
 * render, this line included. */
const MAP_PLACEHOLDER = '<!-- the layer map is rendered here by the viewer and by leji export -->';

/** A deterministic mermaid map of the layer: boot profile -> populated categories
 * with document counts. Deliberately category-altitude: per-document nodes turn
 * unreadable past a handful of docs, so the map never lists documents (the
 * sidebar already does that legibly). A category is named as `names` has it, made safe
 * for a node label; one it does not name, or whose name has nothing left there, keeps
 * its fixed name. */
export function buildLayerMap(
   manifest: Manifest,
   entries: { id: string; path: string; title: string; category: string }[],
   names: CategoryNames = {},
): string {
   const lines = ['flowchart LR', `  boot["${BOOT_EMOJI} Boot profile"]`];
   for (const category of CATEGORY_IDS) {
      const count = entries.filter((e) => e.category === category).length;
      if (count === 0) continue;
      const given = mermaidName(names[category] ?? '');
      const name = given === NO_MERMAID_LABEL ? fixedCategoryName(manifest, category) : given;
      const catId = 'cat_' + category;
      const docs = count === 1 ? '1 doc' : `${count} docs`;
      lines.push(`  ${catId}["${name} · ${docs}"]`);
      lines.push(`  boot --> ${catId}`);
   }
   return lines.join('\n');
}

function mapBlock(manifest: Manifest, entries: IndexEntryLite[], names?: CategoryNames): string {
   return `${MAP_START}\n\`\`\`mermaid\n${buildLayerMap(manifest, entries, names)}\n\`\`\`\n${MAP_END}`;
}

/**
 * The overview homepage as it is READ, never as it is stored: the source bytes with
 * the marked span replaced by the map this index projects. The one function behind
 * both consumers (the local server renders it per fetch, the export renders the copy
 * it writes), so the served and the exported page carry the same bytes.
 *
 * Whatever stands between the markers in source is ignored: the map is derived from
 * the index, so the file is never rewritten to hold it. Without the marker pair
 * there is nowhere to put the map, and the source is returned unchanged
 * (`markersFound` false) for the caller to warn about.
 */
export function renderOverview(
   source: string,
   manifest: Manifest,
   entries: IndexEntryLite[],
   names?: CategoryNames,
): { text: string; markersFound: boolean } {
   const start = source.indexOf(MAP_START);
   const end = source.indexOf(MAP_END);
   if (start < 0 || end <= start) return { text: source, markersFound: false };
   return {
      text: source.slice(0, start) + mapBlock(manifest, entries, names) + source.slice(end + MAP_END.length),
      markersFound: true,
   };
}

export type IndexEntryLite = { id: string; path: string; title: string; category: string };

/** Normalize any value to one safe markdown-inline token: strip C0/C1/DEL control
 * characters, collapse ASCII whitespace runs to a single space, then neutralize the
 * characters that could break markdown structure or inject HTML (backslash,
 * backtick, pipe, angle brackets). Explicit character sets (never `\s`), so the
 * three SDKs emit identical bytes. Safe in headings, list text, and table cells. */
function esc(s: string): string {
   return s
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ')
      .replace(/[ \t\n\r\f\v]+/g, ' ')
      .trim()
      .replace(/\\/g, '\\\\')
      .replace(/`/g, '\\`')
      .replace(/\|/g, '\\|')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
}

/** Render a value as a code span when safe (no backtick after control
 * normalization), escaping the pipe so it survives a table cell; otherwise fall
 * back to plain escaped text so a stray backtick can never corrupt the row. */
function codeSpan(s: string): string {
   const norm = s
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ')
      .replace(/[ \t\n\r\f\v]+/g, ' ')
      .trim();
   return norm.includes('`') ? esc(s) : `\`${norm.replace(/\|/g, '\\|')}\``;
}

/** A hex commit pin shown short; any other locator shown verbatim. */
function shortPin(pin: string): string {
   return /^[0-9a-f]{7,}$/i.test(pin) ? pin.slice(0, 12) : pin;
}

/** Human-readable pin drift. Only git-derived counts, never a wall-clock value, so
 * the page stays byte-deterministic across the three SDKs. */
function pinDriftLabel(r: StatusResult['pinReport']): string {
   switch (r.state) {
      case 'up-to-date':
         return 'up-to-date';
      case 'ahead':
         return `ahead ${r.ahead ?? '?'}`;
      case 'behind':
         return `behind ${r.behind ?? '?'}`;
      case 'diverged':
         return `diverged (ahead ${r.ahead ?? '?'}, behind ${r.behind ?? '?'})`;
      case 'unrelated':
         return 'unrelated';
      default:
         return 'unknown';
   }
}

/** What {@link mermaidLabel} answers for a string with nothing left to show. */
const NO_MERMAID_LABEL = '?';

/** Escape a string for a quoted mermaid node label `["..."]`: collapse
 * control/whitespace, map `"` to the mermaid entity, and replace the structural
 * characters that break mermaid parsing. Deterministic and identical across SDKs. */
function mermaidLabel(s: string): string {
   const t = s
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ')
      .replace(/[ \t\n\r\f\v]+/g, ' ')
      .trim()
      .replace(/"/g, '#quot;')
      .replace(/[[\]{}()<>|`]/g, ' ')
      .replace(/ +/g, ' ')
      .trim();
   return t === '' ? NO_MERMAID_LABEL : t;
}

/** What goes between the two parts of a notation: U+2060, which shows nothing and allows
 * no line break. */
const SPLIT = '$1\u2060$2';

/** The HTML entities a browser reads without their semicolon too. */
const BARE_ENTITIES =
   'AElig|AMP|COPY|ETH|GT|LT|QUOT|REG|THORN|[AEIOUYaeiouy]acute|[AEIOUaeiou]circ|[AEIOUaeiou]grave|' +
   '[ANOano]tilde|[AEIOUaeiouy]uml|[Aa]ring|[Cc]cedil|[Oo]slash|acute|aelig|amp|brvbar|cedil|cent|copy|' +
   'curren|deg|divide|eth|frac12|frac14|frac34|gt|iexcl|iquest|laquo|lt|macr|micro|middot|nbsp|not|ordf|' +
   'ordm|para|plusmn|pound|quot|raquo|reg|sect|shy|sup[123]|szlig|thorn|times|uml|yen';

/** The space characters `\s` matches in a name with no control character, as a set. */
const SPACES = ' \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';

/** What mermaid reads in a node label or, for the last three, anywhere in the source of
 * a diagram, each in the two parts it stops being read as when they are split: an icon, a
 * line break, an HTML entity, the two marks mermaid writes for an entity of its own, a
 * comment after a line separator, a direction line, and the name of another kind of
 * diagram. */
const NOTATIONS = [
   /(fa[bklrs]?:)(fa-)/g,
   /(\\)(n)/g,
   new RegExp(`(&)(#[0-9]|#[Xx][0-9A-Fa-f]|[A-Za-z][A-Za-z0-9]*;|${BARE_ENTITIES})`, 'g'),
   /(\ufb02)(\u00b0)/g,
   /(\u00b6)(\u00df)/g,
   new RegExp(`([\\u2028\\u2029][${SPACES}]*%)(%)`, 'g'),
   new RegExp(`(d)(irection[${SPACES}]+(?:TB|BT|RL|LR|TD))`, 'g'),
   /(C4)(Container|Component|Dynamic|Deployment)/g,
];

/** What docsify turns into a backtick and into a colon before mermaid has the diagram, each
 * with where it is split. It writes the second for a name's own colons too, so a name can
 * hold the start of one and a colon. Two of them can share characters, so a name with one is
 * split at every start. */
const PLACEHOLDERS: [RegExp, RegExp][] = [
   [/@DOCSIFY_QM@/, /(@)(DOCSIFY_QM)/g],
   [/__colon(?:__|_?:)/, /(__)(colon)/g],
];

/** What mermaid takes for a style line, and drops the last semicolon of. */
const STYLE_LINE = new RegExp(`(?:style|classDef)[^\\u2028\\u2029]*:[^${SPACES}]*#[^\\u2028\\u2029]*;`, 'g');

/** A category's name as a node label: {@link mermaidLabel}, with every notation docsify or
 * mermaid would read in it split, so the map shows the characters the title holds. A name with no
 * notation is {@link mermaidLabel}'s. Deterministic and identical across SDKs. */
function mermaidName(s: string): string {
   // Mermaid's own entities go first: the label writes one for a quote.
   let t = mermaidLabel(s.replace(/(#)([A-Za-z0-9_]+;)/g, SPLIT));
   for (const [placeholder, start] of PLACEHOLDERS) if (placeholder.test(t)) t = t.replace(start, SPLIT);
   for (const notation of NOTATIONS) t = t.replace(notation, SPLIT);
   // A formula stands between two pairs of dollar signs.
   if (t.split('$$').length > 2) t = t.replace(/\$/g, '$&\u2060');
   return t.replace(STYLE_LINE, (line) => line.replace(/(sty|class)(le|Def)/g, SPLIT));
}

/** The generated "Manifest" page: a human-friendly view of `leji.json` plus the
 * local federation diagnostics (hydration + pin drift) a reader can't get from the
 * raw JSON. Generated chrome like the sidebar: written to the gitignored
 * `.leji/viewer/`, regenerated every run, served via a dedicated route, never
 * committed. Declaration-driven (the manifest is truth; mount status is joined by
 * name). Deterministic by construction: declared values plus git-derived (never
 * wall-clock, never networked) state, under one escaping/ordering contract, so the
 * three SDKs emit identical bytes. */
export function buildManifestPage(manifest: Manifest, statuses: StatusResult[]): string {
   const title = manifest.viewer?.title ?? manifest.name;
   const lines: string[] = [
      `# ${esc(title)}: Manifest`,
      '',
      "A human-readable view of this layer's `leji.json`.",
      '',
      '> **Declared** values come straight from the manifest. **Observed** values (mount availability and drift) are read from local projections and Git objects; no network fetch is performed.',
      '',
      '## Identity',
      '',
      '| Field | Declared |',
      '| --- | --- |',
      `| Name | ${codeSpan(manifest.name)} |`,
   ];
   if (manifest.description) lines.push(`| Description | ${esc(manifest.description)} |`);
   lines.push(`| Spec line | ${codeSpan(manifest.leji)} |`);
   const owner = manifest.owners?.primary;
   if (owner) lines.push(`| Owner | ${esc(owner.name)}${owner.contact ? ` (${codeSpan(owner.contact)})` : ''} |`);
   const claimed = manifest.conformance?.claimedLevel;
   lines.push(
      `| Conformance | ${claimed ? `claims \`${esc(claimed)}\` (run \`leji conformance\` to verify)` : 'no level claimed'} |`,
   );

   lines.push('', '## Entrypoints', '', '| Purpose | Path |', '| --- | --- |');
   lines.push(`| Boot profile | ${codeSpan(manifest.bootProfilePath)} |`);
   lines.push(`| Context root | ${codeSpan(manifest.rootPath)} |`);
   const m = manifest.machine;
   if (m?.indexPath) lines.push(`| Context index | ${codeSpan(m.indexPath)} |`);
   if (m?.changelogPath) lines.push(`| Changelog | ${codeSpan(m.changelogPath)} |`);
   if (m?.agentProfilesPath) lines.push(`| Agent profiles | ${codeSpan(m.agentProfilesPath)} |`);
   if (m?.decisionRecordsPath) lines.push(`| Decision records | ${codeSpan(m.decisionRecordsPath)} |`);

   // Categories: a count summary of the declared index files. The documents
   // themselves are enumerated by the sidebar (grouped by category), so listing their
   // paths here would only duplicate that; the manifest fact worth surfacing is shape.
   const populated = CATEGORY_IDS.filter((c) => (manifest.categories[c]?.indexes?.length ?? 0) > 0);
   if (populated.length > 0) {
      const summary = populated
         .map((c) => `${CATEGORY_LABELS[c]} ${manifest.categories[c]?.indexes?.length ?? 0}`)
         .join(' · ');
      lines.push(
         '',
         '## Categories',
         '',
         `**Declared index files:** ${summary}. The documents themselves are in the sidebar, grouped by category.`,
      );
   }

   const agents = manifest.agents ?? {};
   const roles = Object.keys(agents).sort(byteCompare);
   if (roles.length > 0) {
      lines.push('', '## Agents', '', '| Role | Profile |', '| --- | --- |');
      for (const role of roles) lines.push(`| ${codeSpan(role)} | ${codeSpan(agents[role])} |`);
   }

   // Actors, when declared: this page renders the manifest, so a declared top-level
   // key that it silently omitted would make the page wrong for the layers using it.
   // One row per (actor, role), because the command is keyed by the pair.
   const actors = manifest.actors ?? {};
   const actorIds = Object.keys(actors).sort(byteCompare);
   if (actorIds.length > 0) {
      lines.push('', '## Actors', '', '| Actor | Role | Command |', '| --- | --- | --- |');
      for (const id of actorIds) {
         const actor = actors[id];
         for (const role of [...(actor.roles ?? [])].sort(byteCompare)) {
            const command = actor.commands?.[role];
            lines.push(`| ${codeSpan(id)} | ${codeSpan(role)} | ${command ? codeSpan(command) : '—'} |`);
         }
      }
   }

   // Federation gets the visual weight: it is the operational view unique to this
   // page. Graph first (composition at a glance), then an observed-state summary, then
   // the evidence table. Declaration-driven and byte-sorted by name; a mount with no
   // matching status is `unknown`, an absent optional field is an em dash.
   const mounts = [...(manifest.federation?.mounts ?? [])].sort((a, b) => byteCompare(a.name, b.name));
   lines.push('', '## Federation', '');
   if (mounts.length === 0) {
      lines.push('No federated mounts are declared for this layer.');
   } else {
      const statusByName = new Map(statuses.map((s) => [s.name, s]));
      if (manifest.viewer?.mermaid !== false) {
         const graph = ['```mermaid', 'flowchart LR', `   host["${mermaidLabel(title)}"]`];
         mounts.forEach((d, i) => {
            graph.push(`   m${i}["${mermaidLabel(d.name)}"]`);
            graph.push(`   host --> m${i}`);
         });
         graph.push('```', '');
         lines.push(...graph);
      }
      const hydrated = mounts.filter((d) => statusByName.get(d.name)?.present).length;
      // Drift = any known non-current relationship to the pin (ahead/behind/diverged/
      // unrelated); only `unknown` (uncomputable locally) is left out of the count.
      const drifting = mounts.filter((d) => {
         const st = statusByName.get(d.name)?.pinReport.state;
         return st === 'ahead' || st === 'behind' || st === 'diverged' || st === 'unrelated';
      }).length;
      lines.push(
         `**Observed:** ${hydrated}/${mounts.length} mounts hydrated locally · ${drifting} drifting from pin.`,
         '',
      );
      // The table stays operational (status + provenance); the descriptive Role is a
      // sentence per mount, so it reads as a list below rather than widening a cell.
      lines.push('| Mount | Availability | Drift | Owner | Pin | Source |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const d of mounts) {
         const s = statusByName.get(d.name);
         const availability = s ? (s.present ? 'hydrated' : 'not hydrated') : 'unknown';
         const drift = s ? pinDriftLabel(s.pinReport) : 'unknown';
         const ownerCell = d.owner?.name ? esc(d.owner.name) : '—';
         const sourceCell = d.source ? codeSpan(d.source) : '—';
         const pinCell = d.pin
            ? `${codeSpan(shortPin(d.pin))}${d.trackingRef ? ` @ ${codeSpan(d.trackingRef)}` : ''}`
            : '—';
         lines.push(`| ${esc(d.name)} | ${availability} | ${drift} | ${ownerCell} | ${pinCell} | ${sourceCell} |`);
      }
      lines.push(
         '',
         '> `not hydrated` / `unknown` are normal degraded reads; ordinary validation never fails just because a mount is unavailable (opt-in federation enforcement is separate). Run `leji mounts hydrate`, then regenerate the viewer to refresh.',
      );
      const roled = mounts.filter((d) => d.role);
      if (roled.length > 0) {
         lines.push('', '**Roles**', '');
         for (const d of roled) lines.push(`- **${esc(d.name)}**: ${esc(d.role ?? '')}`);
      }
   }
   lines.push('');
   return lines.join('\n');
}

/**
 * The displayed decision number: the leading digit run of a `NNNN-slug.md` file
 * name, exactly as written, so a layer's conventional `0006` renders `0006` and a
 * deliberate gap in the series stays visible. Presentation only: `decisionNumberKey`
 * in `validate.ts` strips leading zeros so `0017` and `17` collide as one identity,
 * which is the wrong answer for a column people read. A file name that does not
 * carry the convention has no number and renders blank.
 */
const DECISION_NUMBER_DISPLAY = /^([0-9]+)-[^\n]+\.md$/;

function decisionNumber(relPath: string): string {
   const m = DECISION_NUMBER_DISPLAY.exec(path.posix.basename(relPath));
   return m === null ? '' : m[1];
}

/**
 * Authored text that cannot become active markdown: `esc` handles the control
 * characters, the pipe, the backtick and the angle brackets, and the brackets are
 * escaped after it, never before, so a literal backslash is not double-counted.
 *
 * ONE helper for both roles on this page, because both need exactly this. As link
 * text, an unescaped `]` closes the link early and the rest of the title lands as
 * page markdown. As a plain cell, an unescaped `[…](…)` IS a link, which would make
 * a status value, a date, an unresolvable id, or an unservable record's title
 * render as one, breaking the plain-text status contract and the rule that a
 * record outside the context root is named and never linked. `esc` alone leaves
 * brackets intact, so every interpolation of authored text on this page goes
 * through here.
 */
function inertText(s: string): string {
   return esc(s).replace(/[[\]]/g, '\\$&');
}

/** One frontmatter scalar as a table cell: inert text, blank when it is not a
 * string the record actually declares. */
function decisionCell(value: unknown): string {
   return typeof value === 'string' ? inertText(value) : '';
}

/** A supersession pointer: a link when the id names a record this page lists AND
 * that record is servable; inert text otherwise (a pointer at no record, or at one
 * the viewer cannot route to, is shown rather than linked to a 404). A reserved id
 * with no route is the second case, not the first. */
function supersessionCell(value: unknown, routeById: Map<string, string | null>): string {
   if (typeof value !== 'string' || value.trim() === '') return '';
   const rel = routeById.get(value);
   return rel === undefined || rel === null ? inertText(value) : `[${inertText(value)}](${mdLinkDest(rel)})`;
}

/**
 * The generated "Decisions" page: every decision record the layer carries, as one
 * table built from the records' own frontmatter: the set `leji validate` scans, so
 * the page cannot drift from what the layer governs, and no layer hand-maintains a
 * summary table that silently lags its records.
 *
 * Deterministic by construction, like the Manifest page: declared values only, byte
 * order by file name, one escaping contract, so the three SDKs emit identical bytes.
 * Status is the frontmatter value as plain text: the schema's enum is validation's
 * business, and a page that styled it would have to decide what an unknown value
 * means. A record whose frontmatter does not parse shows its file name and blank
 * cells; `leji validate` is where that defect is reported, not here.
 */
export function buildDecisionsPage(manifest: Manifest, records: ScannedProfile[]): string {
   const pageTitle = manifest.viewer?.title ?? manifest.name;
   const lines: string[] = [
      `# ${inertText(pageTitle)}: Decisions`,
      '',
      "Generated from the decision records' frontmatter; edit the records, not this page.",
      '',
      '| Number | Decision | Status | Date | Supersedes | Superseded by |',
      '| --- | --- | --- | --- | --- | --- |',
   ];
   // Byte order by file name, which is the numbering series a reader expects and the
   // order the scan already returns; stated here so the page owns its own contract.
   const ordered = [...records].sort((a, b) => byteCompare(a.relPath, b.relPath));
   // Route by declared id, for the supersession columns. The FIRST listed record
   // carrying an id reserves it, whether or not it is servable: a duplicate id is a
   // validation error this page does not adjudicate, and skipping an unservable
   // first record would silently hand the link to whichever later duplicate happens
   // to be routable. A reservation with no route (`null`) renders as plain text.
   const routeById = new Map<string, string | null>();
   for (const record of ordered) {
      const id = record.frontmatter?.id;
      if (typeof id !== 'string' || id === '' || routeById.has(id)) continue;
      routeById.set(id, relativeToRoot(record.relPath, manifest.rootPath));
   }
   for (const record of ordered) {
      const fm = record.frontmatter;
      const rel = relativeToRoot(record.relPath, manifest.rootPath);
      const declared = fm?.title;
      const label =
         typeof declared === 'string' && declared.trim() !== '' ? declared : path.posix.basename(record.relPath);
      // A record outside rootPath is not servable, so it is named without a link.
      const decision = rel === null ? inertText(label) : `[${inertText(label)}](${mdLinkDest(rel)})`;
      lines.push(
         `| ${decisionNumber(record.relPath)} | ${decision} | ${decisionCell(fm?.status)} | ${decisionCell(fm?.date)} | ${supersessionCell(fm?.supersedes, routeById)} | ${supersessionCell(fm?.supersededBy, routeById)} |`,
      );
   }
   lines.push('');
   return lines.join('\n');
}

/** One frontmatter scalar as a markdown-safe inline value. */
function profileValue(value: unknown): string {
   if (typeof value === 'string') return codeSpan(value);
   if (value === null || value === undefined) return '—';
   return typeof value === 'object' ? codeSpan(JSON.stringify(value)) : codeSpan(String(value));
}

/**
 * The page for an agent profile that declares `inherits`: the effective profile
 * after resolution, never the authored file, which is only its own half. Sources
 * are named, each posture entry is labelled with the profile that supplied it, and
 * the composite body keeps the resolver's source markers. A profile that does not
 * resolve renders its findings instead: there is no effective profile to show, and
 * presenting the derived file as if there were would be the error the finding names.
 */
export function unresolvedProfilePage(relPath: string, findings: Finding[]): string {
   const lines = [
      `# ${esc(relPath)}: unresolved profile`,
      '',
      `> **This profile does not resolve.** ${codeSpan(relPath)} declares \`inherits\`, and the inheritance cannot be resolved, so the layer has no effective profile for this role. The file on disk is only its own half and is not shown here: a consumer that cannot resolve an inherited profile must not apply the derived file alone.`,
      '',
      '| Rule | Where | Problem |',
      '| --- | --- | --- |',
   ];
   for (const f of findings) {
      lines.push(`| ${codeSpan(f.rule)} | ${f.path === undefined ? '—' : codeSpan(f.path)} | ${esc(f.message)} |`);
   }
   if (findings.length === 0) lines.push(`| — | ${codeSpan(relPath)} | the profile could not be resolved |`);
   lines.push('');
   return lines.join('\n');
}

function renderResolvedProfile(profiles: ScannedProfile[], derived: ScannedProfile): string {
   const fm = derived.frontmatter ?? {};
   const derivedId = typeof fm.id === 'string' ? fm.id : derived.relPath;
   const resolved = resolveAgentProfile(derived, profiles);
   if (resolved.frontmatter === null || resolved.body === null) {
      return unresolvedProfilePage(derived.relPath, resolved.findings);
   }

   const [baseId] = resolved.sourceIds;
   const base = profiles.find((p) => p.frontmatter?.id === baseId);
   const baseRel = base?.relPath ?? baseId;
   const baseFm = base?.frontmatter ?? {};
   const effective = resolved.frontmatter;
   const title = typeof effective.name === 'string' ? effective.name : derivedId;
   const lines: string[] = [
      `# ${esc(title)}: resolved profile`,
      '',
      `> **Resolved profile.** ${codeSpan(derived.relPath)} declares \`inherits: ${esc(baseId)}\`, so this page is the effective profile: posture from ${codeSpan(baseRel)} first, then this profile's own, with exact duplicates dropped. Every other field is this profile's own; both bodies are operative, base first. The file on disk carries only its own half.`,
      '',
      `**Sources**, base first: ${codeSpan(baseRel)} (\`${esc(baseId)}\`), then ${codeSpan(derived.relPath)} (\`${esc(derivedId)}\`).`,
      '',
      '## Effective frontmatter',
      '',
   ];
   for (const [key, value] of Object.entries(effective)) {
      if (!Array.isArray(value)) {
         lines.push(`- **${esc(key)}**: ${profileValue(value)}`);
         continue;
      }
      // Composed posture: label every entry with the profile that supplied it.
      const fromBase = new Set(
         (Array.isArray(baseFm[key]) ? (baseFm[key] as unknown[]) : []).map((v) => JSON.stringify(v) ?? ''),
      );
      lines.push(`- **${esc(key)}**`);
      if (value.length === 0) lines.push('   - (empty)');
      for (const entry of value) {
         const source = fromBase.has(JSON.stringify(entry) ?? '') ? baseId : derivedId;
         lines.push(`   - ${profileValue(entry)} (from \`${esc(source)}\`)`);
      }
   }
   lines.push('', '## Effective body', '');
   // The resolver's markers stay in the page (they are what a consumer reads);
   // each gets a visible line beside it so the rendered view names its source too.
   const labelled = resolved.body
      .replace(
         `<!-- inherited from: ${baseId} -->`,
         () => `<!-- inherited from: ${baseId} -->\n\n*Inherited from ${codeSpan(baseRel)}.*`,
      )
      .replace(`<!-- ${derivedId} -->`, () => `<!-- ${derivedId} -->\n\n*From ${codeSpan(derived.relPath)}.*`);
   lines.push(labelled);
   return lines.join('\n');
}

/** True when `bytes` declare `inherits`: decoded as this SDK reads a file's text, they
 * open a frontmatter block whose `inherits` is a string. The one classifier behind
 * `declaresInherits` and the serve path, so the two cannot disagree. Bytes that do not
 * begin with `---` open no frontmatter block, so they are answered without decoding.
 * Total, and silent: the reader's YAML warnings stay off the process, since the file
 * is only being classified. Only the block is decoded, in place: the bytes through its
 * closing fence. The fence is ASCII and no other byte decodes to an ASCII character,
 * so the block found in the bytes is the block the reader finds in the decoded file,
 * and nothing past it decides the answer. */
export function declaresInheritsBytes(bytes: Uint8Array): boolean {
   if (bytes.length < 3 || bytes[0] !== 0x2d || bytes[1] !== 0x2d || bytes[2] !== 0x2d) return false;
   try {
      const end = blockEnd(bytes);
      if (end < 0) return false;
      const text = Buffer.from(bytes.buffer, bytes.byteOffset, end).toString('utf8');
      return typeof withoutYamlWarnings(() => parseFrontmatter(text)).data?.inherits === 'string';
   } catch {
      return false;
   }
}

/** The index just past the closing fence of a frontmatter block opened at the start of
 * `bytes`, or -1 when it does not close: the first line break at or after index 3,
 * then `---`, spaces or tabs, and a line break, the fence `parseFrontmatter` looks for. */
function blockEnd(bytes: Uint8Array): number {
   for (let at = bytes.indexOf(0x0a, 3); at !== -1; at = bytes.indexOf(0x0a, at + 1)) {
      if (bytes[at + 1] !== 0x2d || bytes[at + 2] !== 0x2d || bytes[at + 3] !== 0x2d) continue;
      let end = at + 4;
      while (bytes[end] === 0x20 || bytes[end] === 0x09) end++;
      if (bytes[end] === 0x0a) return end + 1;
      if (bytes[end] === 0x0d && bytes[end + 1] === 0x0a) return end + 2;
   }
   return -1;
}

/** True when the file at `repoRel` declares `inherits`, so it is one half of a
 * profile and must never reach a reader as the effective one. Manifest-free and
 * total. Nothing the servable-roots whitelist refuses is read: a path that resolves
 * into a private `.leji/` role is false, however it is spelled. */
export function declaresInherits(root: string, repoRel: string): boolean {
   try {
      if (!servableSource(root, repoRel)) return false;
      const abs = path.join(root, repoRel);
      if (!resolvedWithinRoot(path.resolve(root), abs) || !isFile(abs)) return false;
      return declaresInheritsBytes(fs.readFileSync(abs));
   } catch {
      return false;
   }
}

/**
 * True when the layer file at `repoRel` may be read into something served or
 * exported: judged by the servable-roots whitelist as requested AND after symlink
 * resolution, the same pair of checks `serveFrom` makes on a response. A path that
 * resolves into a private `.leji/` role fails, however it was spelled.
 */
function servableSource(root: string, repoRel: string): boolean {
   const rootAbs = guardRoot(root);
   const abs = path.join(rootAbs, repoRel);
   if (!servablePath(rootAbs, abs)) return false;
   const real = resolvedUnderRoot(rootAbs, abs);
   return real !== null && servablePath(rootAbs, real);
}

/**
 * A profile source read the way check-before-act requires: the requested path is judged, its
 * RESOLVED path is judged, and the bytes come from the descriptor opened on that
 * resolved path and proved a regular file, so nothing swapped between the check and
 * the read (a file, or any directory above it, becoming a symlink) changes what is
 * composed into a served or exported page. Null for anything refused.
 */
function servableProfileText(rootAbs: string, repoRel: string): string | null {
   const abs = path.join(rootAbs, repoRel);
   if (!servablePath(rootAbs, abs)) return null;
   const { fd } = openVerifiedSource(
      abs,
      (real) => servablePath(rootAbs, real) && (real === rootAbs || real.startsWith(rootAbs + path.sep)),
      (p) => resolvedUnderRoot(rootAbs, p),
   );
   if (fd === null) return null;
   try {
      return fs.readFileSync(fd, 'utf8');
   } finally {
      fs.closeSync(fd);
   }
}

/**
 * The profile set as the viewer may render it: every source read through
 * `servableProfileText`, so no profile living in (or symlinked into) a private
 * `.leji/` role is composed into a served page or an exported one, and the bytes
 * composed are the bytes that passed the check. Dropped silently, exactly as the
 * content walk drops unservable content; the scan itself stays total, so validation
 * still reports on those files.
 */
function servableProfileSet(root: string, manifest: Manifest): ScannedProfile[] {
   const rootAbs = guardRoot(root);
   return scanProfileSetWith(root, manifest, (relPath) => servableProfileText(rootAbs, relPath));
}

/**
 * The page for `repoRel` when it is an agent profile that declares `inherits`,
 * else null (every other document is served from disk as authored). A spelling is
 * judged only when the manifest claims it: an `agents` value, or a path under the
 * profiles directory. Its page is the page of the member of the profile set whose
 * path it is, or else of the first member whose file stands where its file stands.
 *
 * Fails closed. Once the file is known to be an inheriting profile, this function
 * owns the response: any failure below that point returns a findings page, never
 * null, because returning null hands the caller back to the raw derived file, and
 * serving half a profile as if it were the whole one is the exact outcome the
 * spec forbids.
 */
export function resolvedProfilePage(root: string, manifest: Manifest, repoRel: string): string | null {
   let committed = false;
   try {
      // Cheap rejects before the profile scan. Path first (an ordinary document is
      // never a profile), then the file's own frontmatter (a profile that inherits
      // nothing is served as-is), read only where the servable-roots whitelist allows.
      if (!claimedProfile(manifest, repoRel)) return null;
      if (!declaresInherits(root, repoRel)) return null;
      committed = true;
      const rootAbs = guardRoot(root);
      return profilePageAt(root, manifest, resolvedUnderRoot(rootAbs, path.join(rootAbs, repoRel)), repoRel, true);
   } catch {
      if (!committed) return null; // not established as a profile: not this page's file
      return failedProfilePage(repoRel);
   }
}

/** True when the manifest claims `repoRel` as an agent profile: an `agents` value, or
 * a path under the effective profiles directory. */
function claimedProfile(manifest: Manifest, repoRel: string): boolean {
   return (
      Object.values(manifest.agents ?? {}).includes(repoRel) || underPath(repoRel, effectiveAgentProfilesPath(manifest))
   );
}

/** The findings page for a profile whose resolution threw. Its words are fixed: it names
 * the request's spelling and no location. */
function failedProfilePage(repoRel: string): string {
   return unresolvedProfilePage(repoRel, [
      finding('artifact-parse', 'error', 'resolving this profile failed', repoRel),
   ]);
}

/**
 * The page for a file known to declare `inherits`, served as `repoRel` from
 * `location`: the page of the member of the profile set whose path is `repoRel`, or
 * else of the first member, in the set's order, whose path the walk from the root
 * places at `location`. Byte for byte the page that member's own path resolves to.
 * With no member there, a findings page when `claimed`, or when a document of the
 * profile set stands at `location`; otherwise null, since the file is no profile of
 * the layer and is served as authored.
 */
function profilePageAt(
   root: string,
   manifest: Manifest,
   location: string | null,
   repoRel: string,
   claimed: boolean,
): string | null {
   const rootAbs = guardRoot(root);
   const profiles = servableProfileSet(root, manifest);
   const member =
      profiles.find((p) => p.relPath === repoRel) ??
      profiles.find((p) => location !== null && resolvedUnderRoot(rootAbs, path.join(rootAbs, p.relPath)) === location);
   if (member !== undefined) return renderResolvedProfile(profiles, member);
   if (!claimed && location !== null && !standsInProfileSet(rootAbs, manifest, location)) return null;
   return unresolvedProfilePage(repoRel, [
      finding('artifact-parse', 'error', 'the profile scan did not reach this file', repoRel),
   ]);
}

/** The inheriting profiles of a servable profile set, each with its
 * rootPath-relative viewer path: the one selection behind both the resolved pages
 * an export writes and the route list, so the two cannot disagree. */
function inheritingProfiles(
   profiles: ScannedProfile[],
   manifest: Manifest,
): { rel: string; profile: ScannedProfile }[] {
   const out: { rel: string; profile: ScannedProfile }[] = [];
   for (const p of profiles) {
      if (typeof p.frontmatter?.inherits !== 'string') continue;
      const rel = relativeToRoot(p.relPath, manifest.rootPath);
      if (rel === null) continue; // outside the context root: not servable
      out.push({ rel, profile: p });
   }
   return out;
}

/** The rootPath-relative viewer path of every page `resolvedProfilePages` writes. */
export function resolvedProfileRels(root: string, manifest: Manifest): string[] {
   return inheritingProfiles(servableProfileSet(root, manifest), manifest).map((p) => p.rel);
}

/** Every inheriting profile as its rootPath-relative viewer path and resolved
 * page, so a static export carries what the local server renders. */
export function resolvedProfilePages(root: string, manifest: Manifest): { rel: string; page: string }[] {
   const profiles = servableProfileSet(root, manifest);
   return inheritingProfiles(profiles, manifest).map(({ rel, profile }) => ({
      rel,
      page: renderResolvedProfile(profiles, profile),
   }));
}

/**
 * Where the local server serves `candidate` from under a mount whose own location is
 * `mount`, or the status that refuses it: 403 when the containment walk cannot place
 * it inside the root or its location is neither the mount nor under it, then 404 when
 * that location is not servable. The server's content mount and the live route walk
 * both judge a name by this one function, so the list and the server cannot disagree
 * about a link.
 */
export function servedLocation(rootAbs: string, mount: string | null, candidate: string): string | 403 | 404 {
   const loc = resolvedUnderRoot(rootAbs, candidate);
   if (loc === null || mount === null || (loc !== mount && !loc.startsWith(mount + path.sep))) return 403;
   return servablePath(rootAbs, loc) ? loc : 404;
}

/**
 * The page the local server sends in place of a file's bytes, or null to send the
 * bytes as authored: the last step before a file's bytes are written, on every route
 * that sends one. `location` is where `bytes` were read, and `repoRel` is the
 * request's repository spelling. A file that declares `inherits` is never sent as
 * authored unless it is no profile of the layer. In order:
 *
 * 1. Bytes that do not declare `inherits` are sent as authored, and nothing is loaded.
 * 2. From here on the answer is a page, unless step 5 shows the file is no profile.
 * 3. A manifest that cannot be read gives a findings page.
 * 4. A member of the profile set at `repoRel` or at `location` gives its own page.
 * 5. Otherwise a findings page when the manifest claims `repoRel` or a document of the
 *    profile set stands at `location`, and null when neither holds.
 * 6. Anything that fails after step 1 gives a findings page.
 */
export function servedProfilePage(
   root: string,
   load: () => Manifest | null,
   location: string,
   bytes: Uint8Array,
   repoRel: string,
): string | null {
   if (!declaresInheritsBytes(bytes)) return null;
   try {
      const manifest = load();
      if (manifest === null) {
         return unresolvedProfilePage(repoRel, [
            finding('artifact-parse', 'error', 'the layer manifest could not be read', 'leji.json'),
         ]);
      }
      return profilePageAt(root, manifest, location, repoRel, claimedProfile(manifest, repoRel));
   } catch {
      return failedProfilePage(repoRel);
   }
}

/** How many entries the profile set's membership walk examines in all before it stops
 * and counts the location as standing in the set. The same in the three SDKs. */
export const PROFILE_MEMBERSHIP_BUDGET = 1000;

/**
 * True when a document of the profile set stands at `location`, checked in this
 * order: the location an `agents` value walks to, whatever its name; a location under
 * the profiles directory; one a link under that directory reaches, itself or under a
 * directory it names. The walk lists each directory once, by location, from the
 * profiles directory down through real subdirectories and links to directories, and
 * examines every entry whatever its name; a link that leaves the root, that loops or
 * runs past the hop budget, or at whose location nothing stands, is skipped. A
 * directory is read one entry at a time, and the walk stops reading at the budget:
 * once `PROFILE_MEMBERSHIP_BUDGET` entries are examined it reads no further. A bound
 * path that leaves the root, loops or runs past the hop budget matches nothing; a
 * profiles directory that is absent, is not a directory, leaves the root, loops or
 * runs past the hop budget holds nothing. At the budget, or when a bound path, the
 * profiles directory or a link under it meets a step or a listing that fails, or a
 * directory that stands cannot be listed, membership cannot be established and the
 * answer is true. Reads names and link targets only; opens no file. Total.
 */
function standsInProfileSet(rootAbs: string, manifest: Manifest, location: string): boolean {
   try {
      for (const bound of Object.values(manifest.agents ?? {})) {
         const placed = placedUnderRoot(rootAbs, path.join(rootAbs, bound));
         if (placed.outcome === 'unsettled') return true;
         if (placed.outcome === 'inside' && placed.location === location) return true;
      }
      const profilesRel = stripSlash(effectiveAgentProfilesPath(manifest));
      const placed = placedUnderRoot(rootAbs, path.join(rootAbs, profilesRel));
      if (placed.outcome === 'unsettled') return true;
      if (placed.outcome !== 'inside') return false;
      const profilesDir = placed.location;
      if (standingAt(profilesDir)?.isDirectory() !== true) return false;
      if (location.startsWith(profilesDir + path.sep)) return true;
      const listed = new Set<string>();
      const pending = [profilesDir];
      let examined = 0;
      while (pending.length > 0) {
         const dir = pending.shift()!;
         if (listed.has(dir)) continue;
         listed.add(dir);
         const handle = fs.opendirSync(dir, { bufferSize: 1 });
         try {
            for (;;) {
               if (examined === PROFILE_MEMBERSHIP_BUDGET) return true;
               const entry = handle.readSync();
               if (entry === null) break;
               examined++;
               const child = path.join(dir, entry.name);
               if (entry.isDirectory()) {
                  pending.push(child);
                  continue;
               }
               if (!entry.isSymbolicLink()) continue;
               const reached = placedUnderRoot(rootAbs, child);
               if (reached.outcome === 'unsettled') return true;
               if (reached.outcome !== 'inside') continue;
               const loc = reached.location;
               const st = standingAt(loc);
               if (st === undefined) continue;
               if (loc === location) return true;
               if (!st.isDirectory()) continue;
               if (location.startsWith(loc + path.sep)) return true;
               pending.push(loc);
            }
         } finally {
            handle.closeSync();
         }
      }
      return false;
   } catch {
      return true;
   }
}

/** What stands at `loc`, not followed, or undefined when nothing can stand there: the
 * entry is absent, or a name before it is not a directory. Any other failure throws. */
function standingAt(loc: string): fs.Stats | undefined {
   try {
      return fs.lstatSync(loc);
   } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw e;
   }
}

/** How many entries the live route walk examines under links to directories, in all,
 * before it stops and reports itself capped. The same in the three SDKs. */
export const LIVE_ROUTE_ALIAS_CAP = 1000;

/** One name the route walk lists: its rootPath-relative POSIX spelling, the location it
 * is served from, and, for a name that is itself a link, the link's own location. */
export interface RouteEntry {
   rel: string;
   loc: string;
   link: string | null;
}

/**
 * Every markdown file the content root serves, rootPath-relative POSIX, sorted. Dot
 * entries are skipped; `node_modules` and any letter case of the `.md` extension are
 * kept, as the export keeps them. The content root is the location the containment
 * walk gives it from the root, and a content root whose walk leaves the root lists
 * nothing. Each directory is listed at its location, and a directory child is walked
 * before it is listed, since entering it follows it: one the walk refuses, or that
 * resolves outside the content root or into a private `.leji/` role, contributes
 * nothing. A file child is its directory's location plus its listed name, kept by the
 * listing's type with no call, since nothing is followed to reach it. A file child
 * whose name Win32 reads as a device is walked too, and left out when the walk refuses
 * it. What is left is a regular markdown file, kept, or a directory, walked in turn.
 *
 * The two scopes differ at a link entry. The export scope skips it and never follows
 * it, as the export walk skips it. The live scope places it with `servedLocation`, as
 * the local server does, and reads what stands there without following anything: a
 * regular file under a markdown name is listed under its own spelling, and a directory
 * is walked under it unless its location is already one of the directories from the
 * content root down, which ends every cycle. A link that cannot be placed or read is
 * left out on its own. Under a directory reached through a link, every name the walk
 * lists or enters is placed by its whole spelling from the content root, as the server
 * places a request for it, so each refusal the server makes on that spelling (the
 * link budget among them) is made here too. The live scope also lists the content
 * root's `overview.md` only when the homepage route serves it. Every entry examined
 * inside a directory reached through a link counts against `LIVE_ROUTE_ALIAS_CAP`; an
 * entry past the cap is not examined, and from then on the walk enters no further link
 * to a directory, lists nothing further under one, still places and lists a link to a
 * file, so it stays in the server's cache key, finishes the rest, and reports itself
 * capped. So the walk is capped exactly when more entries than the cap stand under link
 * descents, whatever order the directories list in. Names and metadata only; no file
 * is opened.
 */
function routeWalk(
   root: string,
   manifest: Manifest,
   scope: 'export' | 'live',
): { entries: RouteEntry[]; capped: boolean } {
   const rootReal = guardRoot(root);
   const rootDir = stripSlash(manifest.rootPath) || '.';
   const contentReal = resolvedUnderRoot(rootReal, rootDir === '.' ? rootReal : path.join(rootReal, rootDir));
   if (contentReal === null) return { entries: [], capped: false };
   const out: RouteEntry[] = [];
   let examined = 0;
   let capped = false;
   const isMarkdown = (name: string): boolean => path.extname(name).toLowerCase() === '.md';
   const served = (rel: string, loc: string): boolean =>
      scope === 'export' || rel !== OVERVIEW_REL || writableTarget(rootReal, loc, null).ok;
   // Where the server would serve the spelling `rel` from, judged as it judges a request.
   const placed = (rel: string): string | 403 | 404 =>
      servedLocation(rootReal, contentReal, path.join(contentReal, ...rel.split('/')));
   // `aliased` marks a directory reached through a link, and `ancestors` holds the
   // location of each directory from the content root down to the one above `dir`.
   const walk = (rel: string, dir: string, aliased: boolean, ancestors: string[]): void => {
      let entries: fs.Dirent[];
      try {
         entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
         return; // a directory that cannot be listed contributes no names
      }
      const descent = [...ancestors, dir];
      for (const entry of entries) {
         if (entry.name.startsWith('.')) continue;
         if (aliased) {
            if (examined === LIVE_ROUTE_ALIAS_CAP) {
               capped = true;
               return;
            }
            examined++;
         }
         const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
         const childAbs = path.join(dir, entry.name);
         if (entry.isSymbolicLink()) {
            if (scope === 'export') continue;
            let target: string | null = null;
            try {
               const loc = placed(childRel);
               if (typeof loc !== 'string') continue;
               const st = fs.lstatSync(loc);
               if (st.isFile()) {
                  if (isMarkdown(entry.name) && served(childRel, loc)) out.push({ rel: childRel, loc, link: childAbs });
               } else if (st.isDirectory() && !capped && !descent.includes(loc)) {
                  target = loc;
               }
            } catch {
               continue; // a link that cannot be placed or read, such as a dangling one
            }
            if (target !== null) walk(childRel, target, true, descent);
         } else if (aliased) {
            // Under a link descent, a plain entry is placed by its whole spelling too.
            if (!entry.isDirectory() && !(entry.isFile() && isMarkdown(entry.name))) continue;
            const loc = placed(childRel);
            if (typeof loc !== 'string') continue;
            if (entry.isDirectory()) walk(childRel, loc, true, descent);
            else out.push({ rel: childRel, loc, link: null });
         } else if (entry.isDirectory()) {
            const loc = resolvedUnderRoot(rootReal, childAbs);
            if (loc === null || !loc.startsWith(contentReal + path.sep) || !servablePath(rootReal, loc)) continue;
            walk(childRel, loc, false, descent);
         } else if (entry.isFile() && isMarkdown(entry.name)) {
            // A plain entry can carry a name the walk refuses on Windows, one Win32 reads as a
            // device. Only such a name is walked, and the walk decides, so the list holds no
            // such name the server refuses. The name is read on its own, as a child of the
            // root: off Windows a directory above it may carry such a name too.
            if (
               reservedBeforeNormalizing(rootReal, path.join(rootReal, entry.name)) &&
               resolvedUnderRoot(rootReal, childAbs) === null
            ) {
               continue;
            }
            if (servablePath(rootReal, childAbs) && served(childRel, childAbs)) {
               out.push({ rel: childRel, loc: childAbs, link: null });
            }
         }
      }
   };
   walk('', contentReal, false, []);
   return { entries: out.sort((a, b) => byteCompare(a.rel, b.rel)), capped };
}

/** The export's file set: the route walk with every link skipped, as the export walk
 * skips it. The file set of the generated route list. */
export function walkRouteFiles(root: string, manifest: Manifest): string[] {
   return routeWalk(root, manifest, 'export').entries.map((e) => e.rel);
}

/** The local server's file set: the route walk with each link judged as the server
 * judges it, and whether the walk reached `LIVE_ROUTE_ALIAS_CAP`. The file set of the
 * live route list and of the server's cache key. */
export function walkLiveRoutes(root: string, manifest: Manifest): { entries: RouteEntry[]; capped: boolean } {
   return routeWalk(root, manifest, 'live');
}

/** A walked file set with the resolved profile pages the export writes after its walk
 * (a bound profile reached through a symlink that leaves the content root is one) and
 * the generated chrome pages served under the content root. Deduplicated and
 * byte-ordered, so the three SDKs write the same list for the same tree. */
function withProfilesAndChrome(root: string, manifest: Manifest, walked: string[]): string[] {
   const chrome = ['_sidebar.md', '_manifest.md', NOT_FOUND_REL];
   if (hasDecisionsPage(manifest)) chrome.push(DECISIONS_REL);
   return [...new Set([...walked, ...resolvedProfileRels(root, manifest), ...chrome])].sort(byteCompare);
}

/** The route list an export carries and generation writes. */
export function enumerateRoutes(root: string, manifest: Manifest): string[] {
   return withProfilesAndChrome(root, manifest, walkRouteFiles(root, manifest));
}

/** The route list the local server answers, or null when the live walk reached
 * `LIVE_ROUTE_ALIAS_CAP`: a list cut short would refuse pages the server serves. */
export function enumerateLiveRoutes(root: string, manifest: Manifest): string[] | null {
   const { entries, capped } = walkLiveRoutes(root, manifest);
   return capped
      ? null
      : withProfilesAndChrome(
           root,
           manifest,
           entries.map((e) => e.rel),
        );
}

/** The route list's bytes: `{ "routes": [...] }`, two-space indent, trailing newline. */
export function buildRoutesJson(routes: string[]): string {
   return jsonText({ routes }, 2) + '\n';
}

/** The starter overview/home page: a short explainer the owner can edit freely,
 * plus the empty marker pair the layer map is rendered into. Written once, when no
 * overview.md stands at the content root, and never rewritten after that. */
function buildOverviewSeed(manifest: Manifest): string {
   return `# ${manifest.name}

This is the **Leji context layer** for \`${manifest.name}\`: the shared, validated context
people and coding agents read before working in this repository. Start with the boot
profile, then browse the categories in the sidebar.

This page is yours to edit. The map below is rendered between the markers by the viewer
and by \`leji export\`; this file is never rewritten.

${MAP_START}
${MAP_PLACEHOLDER}
${MAP_END}

- Write a \`\`\`mermaid code block in any document and it renders as a diagram here.
- Run \`leji conformance\` to see the level this layer claims and verifies.
`;
}

/**
 * Generate the static viewer into the context root: a Docsify `index.html` and a
 * `_sidebar.md` projected from the index. Presentation is non-normative; this is
 * the reference projection of context-index.json into a browsable surface.
 */
/** Assemble the current sidebar for a layer entirely in memory: pins (with
 * boot-pin replacement), pin-filtered groups, and the homepage-excluded
 * reference tree. Used by generation and by the serve path, which rebuilds it
 * per fetch so a long-running viewer never shows a deleted or moved document. With it,
 * the names it gives the categories, so nothing reads a title a second time. */
export function assembleSidebar(
   root: string,
   manifest: Manifest,
   entries: { id: string; path: string; title: string; category: string; kind?: string; date?: string }[],
   findings: Finding[],
): { text: string; names: CategoryNames } {
   const governedPaths = new Set(entries.map((e) => e.path));

   // Pinned pages: resolved to servable rels. A pin is a path string (label
   // derived) or `{ path, label }` (a curated label, emoji welcome). Missing or
   // out-of-root pins are surfaced, never silently dropped. Pinning the boot
   // profile replaces its default line, so its label is the team's to curate.
   const pins: SidebarEntry[] = [];
   const pinnedRootRel = new Set<string>();
   const isPrivate = privatePaths(root);
   let bootPinned = false;
   for (const pin of manifest.viewer?.pins ?? []) {
      const pinPath = typeof pin === 'string' ? pin : pin.path;
      const pinLabel = typeof pin === 'string' ? undefined : pin.label;
      // Pins are repo-relative canonically; a rootPath-relative pin under the
      // context root is accepted too (same tolerance as homepage/logo/favicon).
      // repoRel tracks where the file actually lives for reads and comparisons. Each
      // form is walked from the root before it is tested, so a pin linked out of the
      // root names no file.
      const fileInside = (repoPath: string): boolean => {
         const abs = path.join(root, repoPath);
         return resolvedWithinRoot(root, abs) && isFile(abs);
      };
      let rel = relativeToRoot(pinPath, manifest.rootPath);
      let repoRel = pinPath;
      if (rel === null || !fileInside(pinPath)) {
         const base = stripSlash(manifest.rootPath);
         const alt = stripSlash(pinPath).replace(/^\.\//, '');
         const altRepo = base && base !== '.' ? `${base}/${alt}` : alt;
         if (fileInside(altRepo)) {
            rel = alt;
            repoRel = altRepo;
         } else {
            rel = null;
         }
      }
      if (rel === null) {
         findings.push(
            finding(
               'viewer-pin-missing',
               'warning',
               `viewer.pins entry "${pinPath}" does not resolve to a markdown file under rootPath`,
               pinPath,
            ),
         );
         continue;
      }
      if (repoRel === manifest.bootProfilePath) bootPinned = true;
      pinnedRootRel.add(rel);
      // A pin into leji's private folder is labelled as a page with no title is.
      const derived = (): string => (isPrivate(repoRel) ? filenameLabel(rel) : sidebarLabel(root, repoRel, rel));
      pins.push({ rel, title: pinLabel ?? derived() });
   }

   // The generated Manifest page is always pinned as system chrome, ahead of the
   // user's own pins. Served via a dedicated route from the viewer dir under a
   // reserved underscore name (see serveViewer / the static build), so its rel is the
   // literal "_manifest.md" and it needs no on-disk existence check under the root.
   if (!pinnedRootRel.has('_manifest.md')) {
      pins.unshift({ rel: '_manifest.md', title: '📄 Manifest' });
      pinnedRootRel.add('_manifest.md');
   }

   // A pin replaces the doc's default sidebar position: pinned docs render in
   // the top zone only, dropped from their group listing like the tree below.
   const { groups: allGroups, pages } = groupsAndPages(root, manifest, entries);
   const groups = allGroups.map((g) => ({
      ...g,
      entries: g.entries.filter((e) => !pinnedRootRel.has(e.rel)),
   }));
   // The homepage already has a fixed entry point (the sidebar title links to it),
   // so like a pin it never re-lists in the reference tree.
   const homepageRel = effectiveHomepage(root, manifest, []);
   const tree = referenceTree(root, manifest, governedPaths).filter(
      (n) => !pinnedRootRel.has(n.rel) && n.rel !== homepageRel,
   );
   return {
      text: buildSidebar(manifest, groups, tree, pins, { bootPinned }),
      names: sidebarNames(manifest, pages, pinnedRootRel),
   };
}

/**
 * The SPA shell for one flavor of the chrome: the template with this layer's config
 * baked in, every URL it emits written against `base`. The served flavor (`'/'`) and
 * the export flavor (`''`) come from this one function, so the export never gets its
 * HTML rewritten after the fact. `findings` collects the two resolution warnings
 * (homepage, accent) in their established order; the export invocation discards
 * them, having already reported the generation run's. `names` are the ones the
 * generation's sidebar gave the categories.
 */
export function buildIndexHtml(
   root: string,
   manifest: Manifest,
   base: ChromeBase,
   findings: Finding[],
   names: CategoryNames = {},
): string {
   // Display title: viewer.title override, else the context layer name.
   const displayTitle = manifest.viewer?.title ?? manifest.name;
   // The sidebar header. A configured brand logo renders as a centered block (the
   // wordmark IS the title, the way hand-built dashboards do it); the default Leji
   // mark renders small and inline beside the title text. Raw <img> HTML inside
   // `name` rather than Docsify's `logo` option (which prepends basePath /content/
   // and 404s). Title is HTML-escaped; the strict CSP (script-src 'self') kills handlers.
   const logoUrl = htmlEscape(resolveLogo(root, manifest.rootPath, manifest.viewer?.logo, base));
   const nameHtml = manifest.viewer?.logo
      ? `<img src="${logoUrl}" alt="${htmlEscape(displayTitle)}" style="max-width:180px;margin:10px auto;display:block;" />`
      : `<img src="${logoUrl}" alt="" style="height:1.7rem;vertical-align:middle;margin-right:0.45rem" />` +
        htmlEscape(displayTitle);
   // Favicon: a configured path is served from the content mount; unset falls back
   // to the vendored Leji mark.
   const faviconUrl = htmlEscape(
      manifest.viewer?.favicon
         ? `${base}content/${resolveViewerRel(root, manifest.rootPath, manifest.viewer.favicon) ?? stripSlash(manifest.viewer.favicon)}`
         : defaultLogo(base),
   );
   // Mermaid on unless explicitly disabled; off omits both scripts and skips copying
   // their assets (~3MB smaller viewer).
   const mermaidEnabled = manifest.viewer?.mermaid !== false;
   const mermaidScripts = mermaidEnabled
      ? '\n      <script src="assets/mermaid.min.js"></script>' +
        '\n      <script src="assets/docsify-mermaid.js"></script>'
      : '';
   // Resolved before the config literal so the mermaid text color can be computed
   // from the accent; the two resolutions keep their original order, so do the
   // findings they raise.
   const homepage = effectiveHomepage(root, manifest, findings);
   const themeColor = resolveThemeColor(manifest, findings);
   // The tones a valid primary derives, or null: the accent is the configured value
   // exactly when the guard above accepted one, and only then is there a primary to
   // derive from. A context layer without one keeps the stylesheets' fixed tones.
   const tones = themeColor === manifest.viewer?.theme?.primary ? deriveTones(themeColor) : null;
   // The authored link, measured on the light grounds this page paints, or null. The
   // guard runs whatever scheme the page carries, so its finding is raised even where
   // the value it judges is then emitted nowhere.
   const themeLink = resolveThemeLink(manifest.viewer?.theme, tones?.light.codeBg ?? null, findings);
   // The scheme the layer names, which decides three of the substitutions below and
   // the shape of the tone declarations.
   const appearance = resolveAppearance(manifest.viewer?.theme);
   // Each scheme's declarations in one fixed order, single-spaced: the light link is
   // the authored one where it passed, else the derived one; the heading tone and the
   // code ground follow the primary either way. The authored link never reaches dark.
   // A context layer with no primary and no passing link declares nothing.
   const declarations = (entries: [string, string | undefined][]): string =>
      entries
         .filter(([, value]) => value !== undefined)
         .map(([name, value]) => `${name}: ${value};`)
         .join(' ');
   const lightTones = declarations([
      ['--leji-link', themeLink ?? tones?.light.link],
      ['--leji-heading', tones?.light.link],
      ['--leji-code-bg', tones?.light.codeBg],
   ]);
   const darkTones = declarations([
      ['--leji-link', tones?.dark.link],
      ['--leji-heading', tones?.dark.link],
   ]);
   const toneBlock = (scheme: 'light' | 'dark' | null, body: string): string =>
      body === ''
         ? ''
         : scheme === null
           ? `:root { ${body} }`
           : `@media (prefers-color-scheme: ${scheme}) { :root { ${body} } }`;
   // One pass over the template with a resolver map, never four sequential
   // replaces: a sequential pass re-scans what the previous one substituted, so a
   // manifest string like "{{DOCSIFY_CONFIG}}" in viewer.title or viewer.favicon
   // would be expanded a second time and break out of the element it landed in.
   const substitutions: Record<string, string> = {
      LEJI_NAME_HTML: htmlEscape(displayTitle),
      FAVICON_URL: faviconUrl,
      // The stamp the boot script and the dark sheet read. An absent or `system` value
      // stamps nothing on the root element, so the page follows the reader's system.
      LEJI_APPEARANCE_ATTR: appearance === null ? '' : ` data-appearance="${appearance}"`,
      // Form controls, scrollbars, and the canvas the browser paints before any
      // stylesheet applies: the one scheme where the layer names one, both where it
      // leaves the choice to the reader's system.
      LEJI_COLOR_SCHEME: appearance ?? 'light dark',
      // The dark half of the palette, linked rather than inlined, so one copy of the
      // rules serves both routes. The media attribute is what decides between them:
      // the dark media query where the reader's system chooses, `all` where the
      // layer has already chosen dark. A layer naming light links no sheet, which is
      // what keeps the dark rules off a page that must never take them.
      LEJI_DARK_SHEET:
         appearance === 'light'
            ? ''
            : `\n      <link rel="stylesheet" href="assets/vue-dark.css" media="${
                 appearance === 'dark' ? 'all' : '(prefers-color-scheme: dark)'
              }" />`,
      // One block per scheme the page carries: both, each behind its media query, on
      // a page that follows the system; the one it names, unscoped, on a page stamped
      // light or dark. The page's own <style> loads after both stylesheets, so these
      // declarations win the cascade against the tokens declared there.
      LEJI_LINK_STYLE:
         appearance === null
            ? [toneBlock('light', lightTones), toneBlock('dark', darkTones)].filter((b) => b !== '').join(' ')
            : toneBlock(null, appearance === 'light' ? lightTones : darkTones),
      DOCSIFY_CONFIG: jsonForScript({
         name: nameHtml,
         // Where the layer's markdown is mounted. Docsify's own key, so the boot
         // script configures the router from it rather than hardcoding a root:
         // '/content/' served, 'content/' exported (resolved against the page, so
         // the tree hosts under any subpath).
         basePath: `${base}content/`,
         // Hash navigation for the logo/title link: #/ re-routes to the
         // homepage inside the SPA instead of a full page reload.
         nameLink: '#/',
         // Per-page classification badge (top-right chip): the boot script
         // resolves the current route against the served index using these.
         lejiIndexRel: relativeToRoot(effectiveIndexPath(manifest), manifest.rootPath),
         lejiBootPath: relativeToRoot(manifest.bootProfilePath, manifest.rootPath),
         lejiAgentsPrefix: relativeToRoot(effectiveAgentProfilesPath(manifest), manifest.rootPath),
         lejiAgentsLabel: manifest.viewer?.agentsLabel ?? '🤖 Agents',
         lejiCategories: Object.fromEntries(CATEGORY_IDS.map((c) => [c, names[c] ?? fixedCategoryName(manifest, c)])),

         // The homepage is rootPath-relative; teams whose layer has a real
         // landing page point at it instead of the seeded overview.
         homepage,
         themeColor,
         // Mermaid node text, readable against the accent. Computed here because
         // this side resolves every accepted color form; the boot script's own
         // hex-only fallback covers viewer trees generated before this field.
         // Leji's own key, not one Docsify reads, hence the prefix.
         lejiMermaidTextColor: mermaidTextColor(themeColor),
         // The derived tones the boot script's mermaid palette reads, present only
         // when a primary is set; the heading tone reaches the page through its CSS
         // declaration alone.
         ...(tones === null ? {} : { lejiTones: tones }),
         // Read by the boot script's powered-by plugin; false removes the mark.
         lejiPoweredBy: manifest.viewer?.poweredBy !== false,
      }),
      MERMAID_SCRIPTS: mermaidScripts,
   };
   return fs
      .readFileSync(path.join(templatesDir(), 'viewer', 'index.html'), 'utf8')
      .replace(/\{\{([A-Z_]+)\}\}/g, (whole, key: string) => substitutions[key] ?? whole);
}

/**
 * Generate the viewer chrome into `.leji/viewer/`.
 *
 * `ignoreContext` is the invocation's notice state for the self-managed
 * `.leji/.gitignore` (this run creates a role, so it ensures that file): a caller
 * that has one passes it through, and a direct SDK call that passes none notices at
 * most once for that call.
 */
export function generateViewer(root: string, manifest: Manifest, ignoreContext?: LejiIgnoreContext): ViewerResult {
   const result = generateIndex(root, manifest);
   // Don't project a viewer from a tree that can't be indexed cleanly: surface the
   // errors and write nothing, the same refusal writeIndex makes.
   if (result.findings.some((f) => f.severity === 'error')) {
      return { written: [], findings: result.findings, entries: 0, indexEntries: [], categoryNames: {} };
   }
   const entries = result.index?.entries ?? [];
   const findingsEarly: Finding[] = [];

   // The sidebar first, since the page takes its category names; the page's warnings are
   // still reported ahead of the sidebar's.
   const sidebarFindings: Finding[] = [];
   const { text: sidebar, names: categoryNames } = assembleSidebar(root, manifest, entries, sidebarFindings);
   // The served flavor: the chrome under `.leji/viewer/` is never export-flavored.
   const html = buildIndexHtml(root, manifest, '/', findingsEarly, categoryNames);
   findingsEarly.push(...sidebarFindings);

   const rootDir = stripSlash(manifest.rootPath) || '.';
   const rootAbs = path.resolve(root);
   const findings: Finding[] = [...result.findings, ...findingsEarly];
   const written: string[] = [];

   // Check-before-act: the generation target (the `.leji/viewer/` role) is
   // realpath-resolved and validated BEFORE a single byte is written. A `.leji/viewer`
   // that resolves into a DIFFERENT private role (`.leji/work/`, `.leji/mounts/`, a
   // future role), out of the repository altogether, or to any other place inside it, is
   // refused here, so a symlinked viewer can never be written through into the trust
   // domain, out of the tree, or over the repository's own files; only its own directory
   // passes, by its own path. Unresolvable (permission/I/O error, not mere absence) fails
   // the check rather than being rebuilt lexically.
   // The target is walked from the resolved root; a walk that leaves the root or
   // cannot settle has no location, and the guarded write, handed the same root and the
   // same path, says which of the two it was, its operation never running.
   const resolvedRoot = guardRoot(rootAbs);
   const viewerCandidate = path.join(resolvedRoot, VIEWER_REL);
   const viewerTarget = resolvedUnderRoot(resolvedRoot, viewerCandidate);
   const verdict =
      viewerTarget === null
         ? guardedWrite(resolvedRoot, viewerCandidate, VIEWER_REL, () => {})
         : writableTarget(resolvedRoot, viewerTarget, VIEWER_REL);
   if (viewerTarget !== viewerCandidate || !verdict.ok) {
      findings.push(
         finding(
            'viewer-target-refused',
            'error',
            verdict.outsideRoot === true
               ? `refusing to generate the viewer: ${VIEWER_REL}/ resolves outside the repository; remove the symlink`
               : viewerTarget === null
                 ? `refusing to generate the viewer: ${VIEWER_REL}/ cannot be resolved (permission or I/O error); remove the symlink`
                 : verdict.ok
                   ? `refusing to generate the viewer: ${VIEWER_REL}/ resolves outside ${VIEWER_REL}/; remove the symlink`
                   : `refusing to generate the viewer: ${VIEWER_REL}/ resolves into ${LEJI_DIR}/${verdict.role} (private); remove the symlink`,
            VIEWER_REL,
         ),
      );
      return { written, findings, entries: 0, indexEntries: [], categoryNames: {} };
   }

   // Every `.leji/viewer/` write goes back through the chokepoint with the viewer's
   // own role and directory, so each file is judged on its RESOLVED path immediately
   // before it is written and lands there: the role was validated as a whole above, and
   // this keeps a symlink planted inside the tree from redirecting a single file
   // elsewhere, to the repository's own files included.
   const writeViewerFile = (rel: string, content: string | Buffer): void => {
      const verdict = writeFileGuarded(resolvedRoot, path.join(resolvedRoot, rel), VIEWER_REL, content, {
         within: viewerCandidate,
      });
      if (!verdict.ok) {
         findings.push(finding('artifact-parse', 'error', `viewer path ${rel} resolves outside ${VIEWER_REL}/`, rel));
         return;
      }
      written.push(rel);
   };

   // The chrome's role in the unified root `.leji/` (gitignored): outside the
   // context root whatever rootPath is, so it never collides with the user's own
   // files and never rides a content walk.
   const viewerDir = VIEWER_REL;
   for (const [name, content] of [
      ['index.html', html],
      ['_sidebar.md', sidebar],
   ] as const) {
      writeViewerFile(`${viewerDir}/${name}`, content);
   }

   // The role now exists, so the tool ignores its own tree from inside: a layer
   // whose root .gitignore never carried the `.leji/` line is clean after this run.
   // A refusal is an error finding like any other refused write here.
   if (ensureLejiIgnoreFile(resolvedRoot, ignoreContext) === 'refused') {
      findings.push(
         finding(
            'viewer-target-refused',
            'error',
            `refusing to write ${LEJI_IGNORE_REL}: it does not resolve to a regular file inside ${LEJI_DIR}/; remove the symlink`,
            LEJI_IGNORE_REL,
         ),
      );
   }

   // Copy vendored viewer assets alongside the page so nothing loads from a remote
   // CDN. The provenance note is documentation, never shipped.
   const assetsSrc = path.join(templatesDir(), 'viewer', 'assets');
   const assetsRel = `${viewerDir}/assets`;
   // Mermaid off omits its two scripts from the page and their assets here (~3MB).
   const mermaidEnabled = manifest.viewer?.mermaid !== false;
   for (const asset of fs.readdirSync(assetsSrc).sort()) {
      if (asset === 'PROVENANCE.txt' || asset.startsWith('.')) continue;
      if (!mermaidEnabled && MERMAID_ASSETS.has(asset)) continue;
      const bytes = fs.readFileSync(path.join(assetsSrc, asset));
      writeViewerFile(`${assetsRel}/${asset}`, bytes);
   }

   // The overview page is user-owned content (not chrome): seeded once, never
   // written again. The layer map is rendered between its markers when the page is
   // read (by the local server and by the export), so a reindex that changes the
   // document counts leaves this file exactly as its author last saved it. If the
   // markers are gone there is nowhere to render the map, which is a warning.
   //
   // Check-before-act: overview.md is content: its target must resolve WITHIN
   // the layer root AND never into a private `.leji/` role. It is judged on the
   // RESOLVED path (ownRole `null`: content has no `.leji/` role) BEFORE anything is
   // read or written, so an overview.md symlinked into `.leji/work/` or
   // `.leji/mounts/` is refused before the seed writes through it or the page is read,
   // and the seed itself then lands via the guarded-write chokepoint on that path.
   const overviewRel = rootDir === '.' ? OVERVIEW_REL : `${rootDir}/${OVERVIEW_REL}`;
   const overviewAbs = path.join(resolvedRoot, overviewRel);
   const overviewResolved = resolvedUnderRoot(resolvedRoot, overviewAbs);
   const overviewVerdict = overviewResolved !== null ? writableTarget(resolvedRoot, overviewResolved, null) : null;
   const overviewRead = verifiedTargetRead(resolvedRoot, overviewAbs, null);
   if (overviewVerdict === null) {
      findings.push(finding('artifact-parse', 'error', `overview.md resolves outside the layer root`, overviewRel));
   } else if (!overviewVerdict.ok) {
      findings.push(
         finding(
            'viewer-target-refused',
            'error',
            `refusing to write overview.md: it resolves into ${LEJI_DIR}/${overviewVerdict.role} (private); remove the symlink`,
            overviewRel,
         ),
      );
   } else if (overviewRead.status === 'refused') {
      // A standing entry that cannot be verified as a regular file inside the layer:
      // the page is neither seeded through it nor read from a path that could redirect.
      findings.push(
         finding(
            'viewer-target-refused',
            'error',
            `refusing to write overview.md: it does not resolve to a regular file inside the repository; remove the symlink`,
            overviewRel,
         ),
      );
   } else if (overviewRead.status === 'absent') {
      const seeded = writeFileGuarded(resolvedRoot, overviewAbs, null, buildOverviewSeed(manifest));
      if (seeded.ok) written.push(overviewRel);
   } else {
      // A standing page is READ and not written: the only thing generation decides
      // here is whether the map has a place to be rendered into. The bytes come from
      // the verified descriptor rather than from a second read by pathname, so the
      // page the guards judged is the page the answer is about.
      if (!renderOverview(overviewRead.bytes.toString('utf8'), manifest, entries).markersFound) {
         findings.push(
            finding(
               'overview-markers-missing',
               'warning',
               'overview.md has no generated-map markers; the map is not rendered',
               overviewRel,
            ),
         );
      }
   }

   // The Manifest page: generated chrome, exactly like _sidebar.md. Written into the
   // gitignored viewer dir under a reserved underscore name (collision-free with the
   // user's own files) and served via a dedicated content route (never a committed
   // file at the context root, so no diff churn). Regenerated every run; pinned.
   writeViewerFile(`${viewerDir}/_manifest.md`, buildManifestPage(manifest, mountStatus(root, manifest)));

   // The Decisions page: the same generated chrome, for a layer that declares a
   // decisions category. Built from the records the validator scans, so it lists
   // exactly what the layer governs and nothing has to be maintained by hand.
   if (hasDecisionsPage(manifest)) {
      writeViewerFile(
         `${viewerDir}/${DECISIONS_REL}`,
         buildDecisionsPage(manifest, scanDecisionRecords(root, manifest)),
      );
   }

   // The route list and the not-found page: the same generated chrome, written last
   // so the walk sees the overview this run may have just seeded.
   writeViewerFile(`${viewerDir}/${ROUTES_REL}`, buildRoutesJson(enumerateRoutes(root, manifest)));
   writeViewerFile(`${viewerDir}/${NOT_FOUND_REL}`, NOT_FOUND_PAGE);

   return { written, findings, entries: entries.length, indexEntries: entries, categoryNames };
}

/**
 * Extensions a browser would run as an active, same-origin document. Under
 * `/content/` they are served as text/plain instead of their active type, and
 * they are left out of the static export entirely: everything under the content
 * mount is layer material, and layer material is read, never executed.
 *
 * `.svg` is deliberately NOT here. It stays a first-class asset (viewer.logo and
 * viewer.favicon may point at one under the context root) because the inertness
 * comes from the policy, not the content type: every /content/ response carries
 * the sandbox CSP the serve module sets, so an SVG navigated to or framed lands
 * in an opaque origin with scripting off, and an SVG loaded as an <img> never
 * runs script whatever its type.
 *
 * Shared by the two consumers of this module: the serve path types these files
 * inert, and the export leaves them out of the tree entirely.
 */
export const ACTIVE_EXTENSIONS = new Set(['.html', '.htm', '.js', '.mjs', '.xhtml']);
