// Package viewer projects the context index into a static Docsify viewer: the
// chrome generation and the layer helpers both of its consumers share. The two
// consumers live in their own packages, so what each one drags in is visible in the
// import graph rather than buried in one file: `commands/serve` keeps the local
// preview server and every network import with it, and `commands/export` writes the
// static site. Its transitive import set carries no network package at all, which
// is the structural half of the export's no-network guarantee and is asserted as
// such.
package viewer

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"math"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/assets"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/frontmatter"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/jsonenc"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
	"github.com/leji-org/leji/packages/sdk-go/internal/lejiignore"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/mounts"
)

// ResolveViewerPort: explicit flag, then manifest viewer.port, then 5354.
func ResolveViewerPort(m *manifest.Manifest, flagPort *int) int {
	if flagPort != nil {
		return *flagPort
	}
	if m.Viewer != nil && m.Viewer.Port != nil {
		return *m.Viewer.Port
	}
	return 5354
}

type Result struct {
	Written  []string
	Findings []findings.Finding
	Entries  int
	// IndexEntries is never nil after GenerateViewer returns, empty run included: it is
	// the snapshot a caller hands the local server, and there nil means "no snapshot"
	// (the reference's `undefined`) rather than "no entries".
	//
	// IndexEntries are the index entries this run projected, so a caller that renders
	// from the same generation (the export's overview map) reads one snapshot rather
	// than making a second one. Empty when the run refused to project anything.
	IndexEntries []indexgen.IndexEntry
	// CategoryNames are the names this run's sidebar gives the categories, for the same
	// callers. Nil when the run refused to project anything.
	CategoryNames CategoryNames
}

// CategoryNames is the name of each category the sidebar gives one; a category without an
// entry keeps its fixed name (fixedCategoryName).
type CategoryNames map[string]string

// categoryLabels label the layer-map (mermaid) category nodes; the sidebar
// groups by index-file H1 instead.
var categoryLabels = map[string]string{
	"domain":     "Domain",
	"system":     "System",
	"practice":   "Practice",
	"governance": "Governance",
	"decisions":  "Decisions",
}

// bootEmoji is the boot profile's emoji, matching the emoji'd category groups
// below it.
const bootEmoji = "🤖"

// defaultAgentsLabel labels the derived agents sidebar group unless
// viewer.agentsLabel curates it.
const defaultAgentsLabel = "🤖 Agents"

// categoryEmoji is the default per-category sidebar emoji, overridable via
// manifest viewer.categoryEmojis. Baked identically into every SDK so the
// generated sidebar stays byte-identical.
var categoryEmoji = map[string]string{
	"domain":     "📖",
	"system":     "⚙️",
	"practice":   "🛠️",
	"governance": "🛡️",
	"decisions":  "🧭",
}

// fixedCategoryName is a category's name where the sidebar gives none: its emoji, the
// configured one where it is set, and its label.
func fixedCategoryName(m *manifest.Manifest, category string) string {
	emoji := categoryEmoji[category]
	if m.Viewer != nil {
		if e, ok := m.Viewer.CategoryEmojis[category]; ok {
			emoji = e
		}
	}
	return emoji + " " + categoryLabels[category]
}

// defaultThemeColor is the default accent (Leji brand green) when no
// viewer.theme.primary is set.
const defaultThemeColor = "#009F71"

// The base every URL the generated chrome emits is written against: "/" for the
// local server (the app root, the served flavor's unchanged contract) and "" for
// an export, whose references then resolve against the page itself so the tree
// hosts correctly under a subpath. It is a generation parameter, never a post-hoc
// rewrite of emitted HTML: one code path, two invocations. index.html is the only
// artifact that exists in two flavors. Everything else under the chrome is
// flavor-neutral.
const (
	servedBase = "/"
	ExportBase = ""
)

// defaultLogo is the vendored Leji mark, as the given base addresses it.
func defaultLogo(base string) string { return base + "assets/leji-logo.svg" }

// mermaidAssets are loaded only when mermaid is enabled.
var mermaidAssets = map[string]bool{
	"mermaid.min.js":     true,
	"docsify-mermaid.js": true,
}

// safeCSSColor matches the one accent format the viewer accepts: a hex color at a
// length CSS actually defines (#RGB, #RGBA, #RRGGBB, #RRGGBBAA). The accent reaches
// a stylesheet as a custom-property value, so anything with punctuation in it is a
// CSS-injection sink, not a color; hex-only also keeps one canonical form across the
// three SDKs and the schema. `$` here is end of text (Go's default, no multiline
// flag), so a trailing newline does not slip a hex through.
var safeCSSColor = regexp.MustCompile(`^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$`)

// resolveThemeColor returns the viewer accent: viewer.theme.primary when it is a
// hex color, else the Leji default with a warning. Never the authored value
// unchecked. Mirrors the Node SDK's resolveThemeColor, warning included.
//
// Only a MISSING key is absent. `primary: ""` and `primary: "   "` are strings the
// schema accepts, so they are present-but-not-a-color and warn like any other
// unusable value, as `link` does.
func resolveThemeColor(m *manifest.Manifest, fnds *[]findings.Finding) string {
	if m.Viewer == nil || m.Viewer.Theme == nil || m.Viewer.Theme.Primary == nil {
		return defaultThemeColor
	}
	configured := *m.Viewer.Theme.Primary
	if safeCSSColor.MatchString(configured) {
		return configured
	}
	*fnds = append(*fnds, findings.NewNoPath("viewer-theme-invalid", findings.Warning,
		`viewer.theme.primary "`+configured+`" is not a hex color (#RGB, #RGBA, #RRGGBB, or #RRGGBBAA); using `+defaultThemeColor))
	return defaultThemeColor
}

// linkGround is the inline-code ground of a context layer that sets no primary
// (`--leji-code-bg` in assets/vue.css), and with the page and the striped row one of
// the three light grounds an authored link is measured on. It is the narrowest of
// them: the fixed tone is 5.15:1 on white but 4.56:1 here. A context layer that sets a
// primary paints the tint that primary derives instead, and the link is measured on
// that. Mirrors the Node SDK's LINK_GROUND.
const linkGround = "#E8F4EE"

// lightPage and stripedRow are the light grounds a link lands on besides the
// inline-code ground: the page, and the striped table row (`tr:nth-child(2n)` in
// assets/vue.css).
const (
	lightPage  = "#FFFFFF"
	stripedRow = "#F8F8F8"
)

// linkContrastFloor is WCAG AA for normal-size text.
const linkContrastFloor = 4.5

// resolveThemeLink returns the viewer's light body-link tone: viewer.theme.link when
// it is a hex color that stays readable on every light ground it lands on, else the
// empty string: the tone below it stands (the one the primary derives, or the
// stylesheet's fixed accessible tone when there is no primary) and no link of the
// author's is emitted. Either refusal warns, naming the value the author wrote and
// the tone that stands. codeGround is the derived code ground when a primary is set,
// else the empty string for the fixed one. Mirrors the Node SDK's resolveThemeLink,
// rule name and messages included.
//
// Only a MISSING key is absent, hence the pointer on manifest.Theme.Link. The schema
// accepts `link: ""` and `link: "   "` as strings, so they are present-but-not-a-color:
// they take the predicate like any other unusable value and warn, rather than passing
// silently as an unset field.
func resolveThemeLink(theme *manifest.Theme, codeGround string, fnds *[]findings.Finding) string {
	if theme == nil || theme.Link == nil {
		return ""
	}
	configured := *theme.Link
	stands := "the tone the primary derives"
	if codeGround == "" {
		stands = "the fixed accessible tone"
		codeGround = linkGround
	}
	if !safeCSSColor.MatchString(configured) {
		*fnds = append(*fnds, findings.NewNoPath("viewer-theme-link-contrast", findings.Warning,
			`viewer.theme.link "`+configured+`" is not a hex color; body links keep `+stands))
		return ""
	}
	// safeCSSColor admits exactly the hex lengths parseAccentColor resolves, so
	// the parse cannot fail here; the guard is the type's, not a second policy.
	c, ok := parseAccentColor(configured)
	if !ok {
		return ""
	}
	ratio, index := narrowest(c, []string{codeGround, lightPage, stripedRow})
	if ratio < linkContrastFloor {
		ground := []string{"the inline-code ground", "the page", "the striped table row"}[index]
		*fnds = append(*fnds, findings.NewNoPath("viewer-theme-link-contrast", findings.Warning,
			`viewer.theme.link "`+configured+`" reaches `+strconv.FormatFloat(ratio, 'f', 2, 64)+
				`:1 against `+ground+`; body links keep `+stands))
		return ""
	}
	return configured
}

// resolveAppearance returns the scheme the layer names, or the empty string for the
// reader's own. Mirrors the Node SDK's resolveAppearance.
//
// Exactly `light` and `dark` stamp a scheme on the page. Everything else takes the
// system route: the field absent, `system`, and any value the schema refuses. None
// of them is a finding, because the enum is the validation and every CLI path runs
// it before generation; a direct SDK call carrying an unknown value renders the
// default rather than meeting a second policy written for it here.
func resolveAppearance(theme *manifest.Theme) string {
	if theme == nil || theme.Appearance == nil {
		return ""
	}
	if configured := *theme.Appearance; configured == "light" || configured == "dark" {
		return configured
	}
	return ""
}

// hexDigits matches the bare hex an accent reduces to once the leading `#` is out
// of the way; the length check follows.
var hexDigits = regexp.MustCompile(`^[0-9a-f]+$`)

// srgb is an opaque sRGB triple: the form an accent resolves to once any alpha it
// carried has been composited away.
type srgb struct{ r, g, b int }

// parseAccentColor resolves the accent to opaque sRGB channels, reporting false for
// a value that names no color the generator can resolve: a keyword, `currentColor`,
// a malformed hex. Accepts 3/4/6/8-digit hex, the only form the accent can take; an
// accent carrying alpha is composited over white, the viewer's content background,
// which is the only backdrop knowable at generation time (the accent itself keeps
// its authored alpha everywhere it is used: this composite decides text color,
// nothing that renders).
func parseAccentColor(value string) (srgb, bool) {
	// strings.TrimSpace stays: safeCSSColor admits no whitespace, so no value the two
	// trims disagree on reaches here.
	raw := strings.ToLower(strings.TrimSpace(value))
	hex, ok := strings.CutPrefix(raw, "#")
	if !ok || !hexDigits.MatchString(hex) {
		return srgb{}, false
	}
	var full string
	switch len(hex) {
	case 3, 4:
		var doubled strings.Builder
		for _, c := range hex {
			doubled.WriteRune(c)
			doubled.WriteRune(c)
		}
		full = doubled.String()
	case 6, 8:
		full = hex
	default:
		return srgb{}, false
	}
	channel := func(i int) int {
		v, _ := strconv.ParseUint(full[i*2:i*2+2], 16, 16)
		return int(v)
	}
	alpha := 1.0
	if len(full) == 8 {
		alpha = float64(channel(3)) / 255
	}
	over := func(c int) int {
		return int(math.Round(float64(c)*alpha + 255*(1-alpha)))
	}
	return srgb{over(channel(0)), over(channel(1)), over(channel(2))}, true
}

// relativeLuminance is the WCAG relative luminance: linearized sRGB channels, weighted.
func relativeLuminance(c srgb) float64 {
	linear := func(v int) float64 {
		s := float64(v) / 255
		if s <= 0.03928 {
			return s / 12.92
		}
		return math.Pow((s+0.055)/1.055, 2.4)
	}
	return 0.2126*linear(c.r) + 0.7152*linear(c.g) + 0.0722*linear(c.b)
}

// contrastRatio is the WCAG contrast ratio between two relative luminances.
func contrastRatio(a, b float64) float64 {
	return (math.Max(a, b) + 0.05) / (math.Min(a, b) + 0.05)
}

// shade is the color n steps toward black, one step being one percent. Integer
// arithmetic that rounds half up, so the three SDKs agree on every channel. Mirrors
// the Node SDK's shade.
func shade(c srgb, n int) srgb {
	step := func(v int) int { return (v*(100-n) + 50) / 100 }
	return srgb{step(c.r), step(c.g), step(c.b)}
}

// tint is the color n steps toward white, in the same integer arithmetic as shade.
// Mirrors the Node SDK's tint.
func tint(c srgb, n int) srgb {
	step := func(v int) int { return v + ((255-v)*n+50)/100 }
	return srgb{step(c.r), step(c.g), step(c.b)}
}

// toHex writes the color as lowercase #rrggbb.
func toHex(c srgb) string {
	var b strings.Builder
	b.WriteByte('#')
	for _, v := range []int{c.r, c.g, c.b} {
		if v < 0x10 {
			b.WriteByte('0')
		}
		b.WriteString(strconv.FormatInt(int64(v), 16))
	}
	return b.String()
}

// darkGrounds are the dark grounds `--leji-link` lands on, which the dark scheme
// keeps fixed: the code ground and the sidebar, where the chrome's hover and active
// states ride the token (assets/vue-dark.css). The page is darker than both.
var darkGrounds = []string{"#161E1D", "#1B2422"}

// narrowest returns the lowest ratio c reaches on grounds, and the index of the
// ground it reaches it on (the first, on a tie).
func narrowest(c srgb, grounds []string) (float64, int) {
	own := relativeLuminance(c)
	best, at := math.Inf(1), 0
	for index, ground := range grounds {
		// Every ground is a constant or a derived #rrggbb, so the parse cannot fail.
		g, _ := parseAccentColor(ground)
		if ratio := contrastRatio(own, relativeLuminance(g)); ratio < best {
			best, at = ratio, index
		}
	}
	return best, at
}

// firstClearing returns the first of step(c, 0..100) that reaches the floor on
// every ground. Step 100 is black or white, which clears every ground the viewer
// paints, so the search always ends inside the range.
func firstClearing(c srgb, step func(srgb, int) srgb, grounds []string) srgb {
	for n := 0; n < 100; n++ {
		candidate := step(c, n)
		if ratio, _ := narrowest(candidate, grounds); ratio >= linkContrastFloor {
			return candidate
		}
	}
	return step(c, 100)
}

// themeTones are the text tones a primary derives, as the config block carries
// them: the light link tone and code ground, and the dark link tone. The heading
// tone in each scheme is the link tone. Mirrors the Node SDK's ThemeTones.
type themeTones struct {
	lightLink, lightCodeBg, darkLink string
}

// deriveTones returns the tones a context layer's primary derives, reporting false for a
// value that names no color.
//
// The code ground is the primary tinted 90 steps toward white. The light tone is
// the primary shaded toward black at the smallest step that reaches 4.5:1 on that
// tint, the page and the striped row; the dark tone is the primary tinted toward
// white at the smallest step that reaches it on both dark grounds. A primary that
// already clears is used as it is. Both operations keep the hue, up to per-channel
// rounding, and the primary is read as parseAccentColor reads it, alpha composited
// over white. Mirrors the Node SDK's deriveTones.
func deriveTones(primary string) (themeTones, bool) {
	c, ok := parseAccentColor(primary)
	if !ok {
		return themeTones{}, false
	}
	codeBg := toHex(tint(c, 90))
	return themeTones{
		lightLink:   toHex(firstClearing(c, shade, []string{codeBg, lightPage, stripedRow})),
		lightCodeBg: codeBg,
		darkLink:    toHex(firstClearing(c, tint, darkGrounds)),
	}, true
}

// mermaidTextColor is the mermaid node-text color for an accent, computed here
// rather than in the browser: the viewer's boot script sees only what the config
// block carries, while this side can resolve every color form viewer.theme.primary
// accepts. Whichever of #1a1a1a and #ffffff contrasts more with the accent, or
// #000000 when neither clears WCAG AA (4.5:1): a mid-gray accent, where the extra
// half-stop of black is the best text color available. An accent this cannot
// resolve keeps the dark default, which is also the boot script's fallback.
// Mirrors the Node SDK's mermaidTextColor.
func mermaidTextColor(themeColor string) string {
	c, ok := parseAccentColor(themeColor)
	if !ok {
		return "#1a1a1a"
	}
	accent := relativeLuminance(c)
	onDark := contrastRatio(relativeLuminance(srgb{0x1a, 0x1a, 0x1a}), accent)
	onLight := contrastRatio(1, accent)
	if onDark < 4.5 && onLight < 4.5 {
		return "#000000"
	}
	if onDark >= onLight {
		return "#1a1a1a"
	}
	return "#ffffff"
}

var httpURLRe = regexp.MustCompile(`^https?://`)

// placeholderRe matches the template's `{{NAME}}` substitution sites.
var placeholderRe = regexp.MustCompile(`\{\{([A-Z_]+)\}\}`)

// resolveViewerRel resolves a viewer-configured file path to a rootPath-relative
// rel. The canonical form is rootPath-relative, but a repository-root-relative
// path under the context root is accepted too (`docs/README.md` for `README.md`):
// the manifest's pins are repo-relative, so authors mix the forms. Returns
// ok=false when neither form names an existing file inside the root: each is walked
// from the root before it is tested, so a link that leaves the root names nothing.
func resolveViewerRel(root, rootPath, value string) (string, bool) {
	clean := strings.TrimPrefix(fsx.StripSlash(value), "./")
	base := fsx.StripSlash(rootPath)
	joined := filepath.Join(root, clean)
	if base != "" && base != "." {
		joined = filepath.Join(root, base, clean)
	}
	if fsx.ResolvedWithinRoot(root, joined) && fsx.IsFile(joined) {
		return clean, true
	}
	asRepoRel := filepath.Join(root, clean)
	if stripped, ok := RelativeToRoot(clean, rootPath); ok && fsx.ResolvedWithinRoot(root, asRepoRel) && fsx.IsFile(asRepoRel) {
		return stripped, true
	}
	return "", false
}

// effectiveHomepage is the homepage rel served by the viewer: viewer.homepage in
// either path form, defaulting to the seeded overview. An unresolvable configured
// value is kept as authored (Docsify will 404 it) and reported as a warning.
func effectiveHomepage(root string, m *manifest.Manifest, fnds *[]findings.Finding) string {
	configured := ""
	if m.Viewer != nil {
		configured = m.Viewer.Homepage
	}
	if configured == "" {
		return "overview.md"
	}
	if rel, ok := resolveViewerRel(root, m.RootPath, configured); ok {
		return rel
	}
	*fnds = append(*fnds, findings.New("viewer-path-missing", findings.Warning,
		`viewer.homepage "`+configured+`" does not resolve to a file under the context root`, configured))
	return fsx.StripSlash(configured)
}

// resolveLogo resolves the viewer logo URL: a configured path is served from the
// content mount (or used as-is when absolute); unset falls back to the vendored mark.
func resolveLogo(root, rootPath, logo, base string) string {
	if logo == "" {
		return defaultLogo(base)
	}
	if strings.HasPrefix(logo, "/") || httpURLRe.MatchString(logo) {
		return logo
	}
	if rel, ok := resolveViewerRel(root, rootPath, logo); ok {
		return base + "content/" + rel
	}
	return base + "content/" + fsx.StripSlash(logo)
}

// htmlEscape escapes text for HTML element/attribute content, matching the Node
// SDK byte-for-byte (& < > " '). Can't use html.EscapeString: it emits &#34; for
// the double quote where Node emits &quot;.
func htmlEscape(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	s = strings.ReplaceAll(s, "\"", "&quot;")
	s = strings.ReplaceAll(s, "'", "&#39;")
	return s
}

func RelativeToRoot(relPath, rootPath string) (string, bool) {
	base := fsx.StripSlash(rootPath)
	if base == "" || base == "." {
		return relPath, true
	}
	if strings.HasPrefix(relPath, base+"/") {
		return relPath[len(base)+1:], true
	}
	return "", false
}

// mdLinkText escapes Markdown link text (`[...]`: backslash, brackets, and the
// angle brackets that would otherwise land as live HTML, since a manifest label
// or a frontmatter title reaches the generated sidebar verbatim); mdLinkDest
// escapes a link destination (`(...)`: backslash, parens). Both mirror the Node
// SDK so the sidebar is byte-identical.
var (
	mdLinkTextRe     = regexp.MustCompile(`[\\\[\]<>]`)
	mdLinkDestRe     = regexp.MustCompile(`[\\()]`)
	mdLinkDestBareRe = regexp.MustCompile("[\x00-\x20\x7f]")
)

const hexUpper = "0123456789ABCDEF"

// percentEncodeASCII renders one ASCII byte as `%XX`, uppercase hex, two digits.
func percentEncodeASCII(c byte) string {
	return string([]byte{'%', hexUpper[c>>4], hexUpper[c&0x0F]})
}

func mdLinkText(s string) string {
	return mdLinkTextRe.ReplaceAllString(s, `\$0`)
}

// Destinations are emitted app-root absolute (leading slash): with the viewer's
// relativePath routing, a bare rootPath-relative destination would re-resolve
// against whatever nested route is current and double-prefix; leading-slash links
// are exempt from relative resolution by Docsify's contract. Idempotent: leading
// slashes are trimmed first, so an already-absolute destination never becomes
// `//…`, which Docsify routes as an external protocol-relative URL. Empty input
// stays empty, never a bare `/`.
//
// ASCII control characters and the space are percent-encoded, not escaped: a bare
// CommonMark destination may contain neither, so either one ENDS the destination
// and everything after it lands in the page as markdown. File names may legally
// carry both (a newline is a legal POSIX file-name byte), and the destinations here
// are built from file names, so this is a structural neutralization rather than a
// cosmetic one. Percent-encoded they still route: the local server decodes a
// request path once, and a static host decodes it the same way.
func mdLinkDest(s string) string {
	encoded := mdLinkDestBareRe.ReplaceAllStringFunc(strings.TrimLeft(s, "/"), func(c string) string {
		return percentEncodeASCII(c[0])
	})
	escaped := mdLinkDestRe.ReplaceAllString(encoded, `\$0`)
	if escaped == "" {
		return ""
	}
	return "/" + escaped
}

// TreeNode is a reference doc in the browse zone: rootPath-relative path and title.
type TreeNode struct {
	Rel   string
	Title string
}

var dirSepRe = regexp.MustCompile(`[-_]+`)

// prettifyDirName turns a directory segment into a non-link label: separators to
// spaces, title-cased so derived labels read like curated ones. Mirrors Node's
// `\b\p{Ll}` upper-casing: the boundary uses JS word chars ([A-Za-z0-9_]) while
// the cased char is any Unicode lowercase letter.
func prettifyDirName(name string) string {
	s := jsTrim(dirSepRe.ReplaceAllString(name, " "))
	isWord := func(r rune) bool {
		return r == '_' || (r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')
	}
	runes := []rune(s)
	var b strings.Builder
	for i, r := range runes {
		boundary := false
		if i == 0 {
			boundary = isWord(r)
		} else {
			boundary = isWord(runes[i-1]) != isWord(r)
		}
		if boundary && unicode.Is(unicode.Ll, r) {
			b.WriteString(strings.ToUpper(string(r)))
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

type dirTree struct {
	dirs  map[string]*dirTree
	order []string // child dir names in first-insertion order
	files []TreeNode
}

func newDirTree() *dirTree { return &dirTree{dirs: map[string]*dirTree{}} }

// buildTreeSection renders reference docs as a nested list mirroring the directory
// tree: folders are bold non-link labels, files are links; sorted by name within
// each directory. Single-child folder chains are path-compressed ("Wood Badge /
// Ticket"), so a lone reference file never sits under a stack of single-child
// bold labels.
func buildTreeSection(nodes []TreeNode) []string {
	sorted := append([]TreeNode{}, nodes...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Rel < sorted[j].Rel })
	root := newDirTree()
	for _, node := range sorted {
		parts := strings.Split(node.Rel, "/")
		cur := root
		for i := 0; i < len(parts)-1; i++ {
			seg := parts[i]
			child, ok := cur.dirs[seg]
			if !ok {
				child = newDirTree()
				cur.dirs[seg] = child
				cur.order = append(cur.order, seg)
			}
			cur = child
		}
		cur.files = append(cur.files, node)
	}
	var lines []string
	type merged struct {
		name string
		dir  *dirTree
		file *TreeNode
	}
	var render func(node *dirTree, depth int)
	render = func(node *dirTree, depth int) {
		indent := strings.Repeat("  ", depth)
		var items []merged
		for _, name := range node.order {
			items = append(items, merged{name: name, dir: node.dirs[name]})
		}
		for i := range node.files {
			f := node.files[i]
			items = append(items, merged{name: lastSeg(f.Rel), file: &f})
		}
		sort.SliceStable(items, func(i, j int) bool { return items[i].name < items[j].name })
		for _, e := range items {
			if e.dir != nil {
				// Path-compress single-child chains: a folder holding nothing but
				// one subfolder merges its label.
				names := []string{e.name}
				dir := e.dir
				for len(dir.files) == 0 && len(dir.order) == 1 {
					childName := dir.order[0]
					names = append(names, childName)
					dir = dir.dirs[childName]
				}
				pretty := make([]string, 0, len(names))
				for _, n := range names {
					pretty = append(pretty, prettifyDirName(n))
				}
				lines = append(lines, indent+"- **"+strings.Join(pretty, " / ")+"**")
				render(dir, depth+1)
			} else if e.file != nil {
				lines = append(lines, indent+"- ["+mdLinkText(e.file.Title)+"]("+mdLinkDest(e.file.Rel)+")")
			}
		}
	}
	render(root, 0)
	return lines
}

func lastSeg(rel string) string {
	parts := strings.Split(rel, "/")
	return parts[len(parts)-1]
}

// SidebarEntry is a sidebar link: rootPath-relative target and display title.
// A document's kind and record date are page-level metadata (the classification
// chip), not sidebar decoration.
type SidebarEntry struct {
	Rel   string
	Title string
}

// SidebarGroup is a spine group: one curated index file's winners, labeled by
// its H1.
type SidebarGroup struct {
	Label   string
	Entries []SidebarEntry
	// Decisions is true when a decisions-category index file contributed this
	// group, so the generated decisions page leads it. Same-labeled groups merge,
	// so the flag is the union over the merged ones.
	Decisions bool
}

// entryLine renders one sidebar link line.
func entryLine(indent string, e SidebarEntry) string {
	return indent + "- [" + mdLinkText(e.Title) + "](" + mdLinkDest(e.Rel) + ")"
}

// BuildSidebar projects a deterministic Docsify sidebar, two zones: the governed
// spine on top (boot profile, then any pinned pages, then one group per curated
// index file, labeled by the index file's own H1 in manifest order), and below a
// divider the reference-docs directory tree (browse zone). Membership follows
// selector resolution: a document appears in the group of the index file whose
// selector won it. Paths relative to rootPath.
func BuildSidebar(m *manifest.Manifest, groups []SidebarGroup, tree []TreeNode, pins []SidebarEntry, bootPinned bool) string {
	// Boot profile and pins above a divider, then index-file groups, then the tree.
	var topLines []string
	// Emoji inside the link text so the label stays on one line (links render as
	// block elements; an emoji outside would wrap above). A pinned boot profile
	// replaces this default line with the team's own label and position.
	if boot, ok := RelativeToRoot(m.BootProfilePath, m.RootPath); ok && !bootPinned {
		topLines = append(topLines, "- ["+bootEmoji+" Boot profile]("+mdLinkDest(boot)+")")
	}
	for _, pin := range pins {
		topLines = append(topLines, entryLine("", pin))
	}
	var groupLines []string
	for _, group := range groups {
		if len(group.Entries) == 0 {
			continue
		}
		// Bold labels: the sidebar-collapse plugin treats a strong label with a
		// nested list as a collapsible folder, matching hand-built sidebars.
		groupLines = append(groupLines, "- **"+mdLinkText(group.Label)+"**")
		// The generated decisions index leads its own group, the way the generated
		// Manifest page leads the pins: the summary first, then the records it lists.
		if group.Decisions {
			groupLines = append(groupLines, entryLine("  ", SidebarEntry{Rel: DecisionsRel, Title: "Decisions index"}))
		}
		groupLines = append(groupLines, buildGroupTree(group.Entries, group.Label)...)
	}
	// The browse zone renders as one collapsed "Reference" folder, not a bare
	// spill of links: a curated layer reads as pins + governed groups, with the
	// ungoverned tier behind a single, deliberately-named drawer.
	rawTree := buildTreeSection(tree)
	var treeLines []string
	if len(rawTree) > 0 {
		treeLines = append(treeLines, "- **Reference**")
		for _, l := range rawTree {
			treeLines = append(treeLines, "  "+l)
		}
	}
	var sections []string
	for _, s := range [][]string{topLines, groupLines, treeLines} {
		if len(s) > 0 {
			sections = append(sections, strings.Join(s, "\n"))
		}
	}
	return strings.Join(sections, "\n\n---\n\n") + "\n"
}

// groupLabel is an index file's group label: its first H1 (frontmatter title
// wins), else a prettified filename. The author's H1 carries any emoji or phrasing. An
// index file in leji's private folder is labelled as one with neither.
func groupLabel(root, indexRel string) string {
	if fsx.PrivatePaths(root)(indexRel) {
		return stemTitle(indexRel)
	}
	return docTitle(root, indexRel)
}

var labelKeyRe = regexp.MustCompile(`[^\p{L}\p{N} ]`)

// groupChild is one entry in a directory node's arrival order: a subdirectory or
// a file, never both.
type groupChild struct {
	name string
	dir  *groupDir
	file *SidebarEntry
}

type groupDir struct {
	// children holds the node's contents in arrival order, directories and files
	// interleaved.
	children []groupChild
	dirs     map[string]*groupDir
}

func newGroupDir() *groupDir { return &groupDir{dirs: map[string]*groupDir{}} }

// buildGroupTree renders a group's members as a nested tree mirroring their real
// directory structure: the members' longest common directory prefix is stripped
// (so a group whose content lives under one directory doesn't repeat it), deeper
// directories become bold sub-labels, and files render as links. Real
// repositories are not flat; the sidebar shouldn't be.
//
// The members arrive in their group's final sequence and the tree keeps it: each
// one streams into insertion-ordered children, so a file sits where it was
// declared and a directory sits at its first member's place, recursively. The
// uncurated browse zone has no declared order and sorts by name instead
// (buildTreeSection).
func buildGroupTree(entries []SidebarEntry, label string) []string {
	// Longest common directory prefix across all members.
	dirOf := func(rel string) []string {
		parts := strings.Split(rel, "/")
		return parts[:len(parts)-1]
	}
	prefix := dirOf(entries[0].Rel)
	for _, e := range entries[1:] {
		d := dirOf(e.Rel)
		i := 0
		for i < len(prefix) && i < len(d) && prefix[i] == d[i] {
			i++
		}
		prefix = prefix[:i]
	}
	strip := len(prefix)

	// A top-level directory whose name matches the group's own label (the
	// emoji-stripped comparison) is hoisted away, so "💼 Business" never wraps a
	// redundant "Business" level while outlier members stay as siblings. Dropping
	// the segment as each member streams in IS the hoist: same tree, and the
	// promoted content keeps the place its first member had.
	labelKey := strings.ToLower(jsTrim(labelKeyRe.ReplaceAllString(label, "")))

	rootNode := newGroupDir()
	for _, e := range entries {
		parts := strings.Split(e.Rel, "/")[strip:]
		if len(parts) > 1 && labelKey != "" && strings.ToLower(prettifyDirName(parts[0])) == labelKey {
			parts = parts[1:]
		}
		cur := rootNode
		for i := 0; i < len(parts)-1; i++ {
			seg := parts[i]
			child, ok := cur.dirs[seg]
			if !ok {
				child = newGroupDir()
				cur.dirs[seg] = child
				cur.children = append(cur.children, groupChild{name: seg, dir: child})
			}
			cur = child
		}
		cur.children = append(cur.children, groupChild{name: parts[len(parts)-1], file: &e})
	}

	var lines []string
	var render func(node *groupDir, depth int)
	render = func(node *groupDir, depth int) {
		indent := strings.Repeat("  ", depth+1)
		for _, e := range node.children {
			if e.dir != nil {
				lines = append(lines, indent+"- **"+mdLinkText(prettifyDirName(e.name))+"**")
				render(e.dir, depth+1)
			} else if e.file != nil {
				lines = append(lines, entryLine(indent, *e.file))
			}
		}
	}
	render(rootNode, 0)
	return lines
}

// indexPage is what one index file put in the sidebar's groups: the category that declares
// it, its label, and the rootPath-relative paths of the documents its selectors won.
type indexPage struct {
	category string
	label    string
	rels     []string
}

// sidebarNames are the names the printed sidebar gives the categories. An index file counts
// when at least one of its own documents is still listed in a group, so one whose documents
// are all pinned gives nothing, also where another file keeps a group of the same label in
// print. A category takes the one label its counting index files share; with several labels,
// or with an emoji set for it in `viewer.categoryEmojis`, an empty one included, it takes
// none.
func sidebarNames(m *manifest.Manifest, pages []indexPage, pinned map[string]bool) CategoryNames {
	names := CategoryNames{}
	for _, category := range manifest.CategoryIDs {
		if m.Viewer != nil {
			if _, configured := m.Viewer.CategoryEmojis[category]; configured {
				continue
			}
		}
		labels := map[string]bool{}
		for _, page := range pages {
			if page.category != category {
				continue
			}
			for _, rel := range page.rels {
				if !pinned[rel] {
					labels[page.label] = true
					break
				}
			}
		}
		if len(labels) == 1 {
			for label := range labels {
				names[category] = label
			}
		}
	}
	return names
}

// BuildSidebarGroups computes the spine groups: one per curated index file, in
// manifest order (categories in canonical order, index files in their declared
// array order), containing the governed documents whose winning selector that
// file declared. Index files that share the same H1 label MERGE into one group:
// a topical group (a product area, a program) spans categories by splitting into
// per-category index files under one shared label. Documents outside rootPath
// are not servable and are skipped. An agent profile is labeled by its
// frontmatter `name` in whichever group lists it.
func BuildSidebarGroups(root string, m *manifest.Manifest, entries []indexgen.IndexEntry) []SidebarGroup {
	groups, _ := groupsAndPages(root, m, entries)
	return groups
}

// groupsAndPages is BuildSidebarGroups, and what each index file put in the groups before
// those of one label were merged.
func groupsAndPages(root string, m *manifest.Manifest, entries []indexgen.IndexEntry) ([]SidebarGroup, []indexPage) {
	res := layer.ResolveCategoryAssignments(root, m, false)
	byPath := map[string]bool{}
	for _, e := range entries {
		byPath[e.Path] = true
	}
	profiles := map[string]map[string]any{}
	for _, p := range servableProfileSet(root, m) {
		profiles[p.RelPath] = p.Frontmatter
	}
	paths := make([]string, 0, len(res.Assignments))
	for p := range res.Assignments {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var groups []SidebarGroup
	var pages []indexPage
	seen := map[string]bool{}
	for _, category := range manifest.CategoryIDs {
		mapping, ok := m.Categories[category]
		if !ok {
			continue
		}
		for _, indexRel := range mapping.Indexes {
			if seen[indexRel] {
				continue
			}
			seen[indexRel] = true
			// One index file's contribution, ordered on its own: the declared
			// position first, then the path in byte order (Go string comparison),
			// which is the tiebreak among the documents one directory entry expanded
			// to (they share its single position). The position is spent here: what
			// carries onward is the member sequence itself.
			type claimedEntry struct {
				entry SidebarEntry
				order int
			}
			var claimed []claimedEntry
			for _, relPath := range paths {
				a := res.Assignments[relPath]
				if a.IndexRel != indexRel {
					continue
				}
				if !byPath[relPath] {
					continue
				}
				rel, ok := RelativeToRoot(relPath, m.RootPath)
				if !ok {
					continue
				}
				// A profile the `agents` map binds from outside the profiles directory
				// is category content, governed through an index; it takes its `name`
				// here as the Agents group's members do.
				claimed = append(claimed, claimedEntry{
					entry: SidebarEntry{Rel: rel, Title: profileLabel(profiles[relPath], root, relPath, rel, category == "decisions")},
					order: a.Order,
				})
			}
			sort.SliceStable(claimed, func(i, j int) bool {
				if claimed[i].order != claimed[j].order {
					return claimed[i].order < claimed[j].order
				}
				return claimed[i].entry.Rel < claimed[j].entry.Rel
			})
			members := make([]SidebarEntry, 0, len(claimed))
			rels := make([]string, 0, len(claimed))
			for _, c := range claimed {
				members = append(members, c.entry)
				rels = append(rels, c.entry.Rel)
			}
			if len(members) == 0 {
				continue
			}
			label := groupLabel(root, indexRel)
			groups = append(groups, SidebarGroup{
				Label:     label,
				Entries:   members,
				Decisions: category == "decisions",
			})
			pages = append(pages, indexPage{category: category, label: label, rels: rels})
		}
	}
	// Agent profiles are artifacts outside category content, so the sidebar
	// surfaces them from the profile scan as their own group (label curated via
	// viewer.agentsLabel; first in derived order, reorderable by groupOrder).
	var agentMembers []SidebarEntry
	for _, p := range layer.ScanAgentProfiles(root, m) {
		rel, ok := RelativeToRoot(p.RelPath, m.RootPath)
		if !ok {
			continue
		}
		// A declared profiles directory can name a private role; its files are not
		// servable, so neither is the label lifted out of one. The route would 404
		// anyway. This keeps the bytes out of the sidebar that links it.
		if !servableSource(root, p.RelPath) {
			continue
		}
		agentMembers = append(agentMembers, SidebarEntry{Rel: rel, Title: profileLabel(p.Frontmatter, root, p.RelPath, rel, false)})
	}
	if len(agentMembers) > 0 {
		label := defaultAgentsLabel
		if m.Viewer != nil && m.Viewer.AgentsLabel != "" {
			label = m.Viewer.AgentsLabel
		}
		groups = append([]SidebarGroup{{Label: label, Entries: agentMembers}}, groups...)
	}
	// Merge same-labeled groups, keeping first-occurrence order. Whole ordered
	// contributions are appended, never re-sorted: two index files' positions are
	// numbered independently, so a merged group's sequence is source order first
	// (categories canonical, index files as the manifest declares them) and the
	// declared order inside each. The slice below IS that sequence; nothing
	// downstream reorders it.
	var mergedGroups []*SidebarGroup
	byLabel := map[string]*SidebarGroup{}
	for i := range groups {
		g := groups[i]
		if existing, ok := byLabel[g.Label]; ok {
			existing.Entries = append(existing.Entries, g.Entries...)
			if g.Decisions {
				existing.Decisions = true
			}
		} else {
			copied := g
			byLabel[g.Label] = &copied
			mergedGroups = append(mergedGroups, &copied)
		}
	}
	// viewer.groupOrder curates group sequence by exact label: listed groups come
	// first in the given order; unlisted groups follow in derived order.
	var order []string
	if m.Viewer != nil {
		order = m.Viewer.GroupOrder
	}
	if len(order) > 0 {
		rank := make([]int, len(mergedGroups))
		for i, g := range mergedGroups {
			idx := -1
			for j, label := range order {
				if label == g.Label {
					idx = j
					break
				}
			}
			if idx == -1 {
				rank[i] = len(order) + i
			} else {
				rank[i] = idx
			}
		}
		type ranked struct {
			g *SidebarGroup
			r int
		}
		rankedGroups := make([]ranked, len(mergedGroups))
		for i, g := range mergedGroups {
			rankedGroups[i] = ranked{g, rank[i]}
		}
		sort.SliceStable(rankedGroups, func(i, j int) bool { return rankedGroups[i].r < rankedGroups[j].r })
		for i, rg := range rankedGroups {
			mergedGroups[i] = rg.g
		}
	}
	out := make([]SidebarGroup, 0, len(mergedGroups))
	for _, g := range mergedGroups {
		out = append(out, *g)
	}
	return out, pages
}

// docTitle is a reference doc's title: frontmatter title, else first body heading,
// else a prettified filename, or the filename itself where prettifying leaves nothing.
// The text is decoded as the reference reads the file, because the YAML reader refuses a
// block holding bytes that are not UTF-8 and the title would fall back to the heading.
func docTitle(root, relPath string) string {
	text, _ := fsx.ReadText(filepath.Join(root, relPath))
	fm := frontmatter.Parse(DecodeUTF8([]byte(text)))
	if fm.Data != nil {
		if t, ok := fm.Data["title"].(string); ok && jsTrim(t) != "" {
			return jsTrim(t)
		}
	}
	if heading := indexgen.FirstHeading(fm.Body); heading != "" {
		return heading
	}
	return stemTitle(relPath)
}

// stemTitle is the display title of a document that gives none: its prettified filename.
func stemTitle(relPath string) string {
	stem := strings.TrimSuffix(path.Base(relPath), ".md")
	if stem == "" {
		stem = path.Base(relPath)
	}
	if pretty := jsTrim(dirSepRe.ReplaceAllString(stem, " ")); pretty != "" {
		return pretty
	}
	return stem
}

var allCapsStemRe = regexp.MustCompile(`^[A-Z0-9]+([-_][A-Z0-9]+)*$`)
var hasUpperRe = regexp.MustCompile(`[A-Z]`)
var mdExtRe = regexp.MustCompile(`(?i)\.md$`)

// filenameLabel is a filename-derived sidebar label: all-caps stems stay as-is
// (TODO, ICP), a root README reads "Home", a nested README reads "Overview",
// everything else prettifies to title case.
func filenameLabel(rootRel string) string {
	stem := mdExtRe.ReplaceAllString(path.Base(rootRel), "")
	if strings.ToLower(stem) == "readme" {
		if strings.Contains(rootRel, "/") {
			return "Overview"
		}
		return "Home"
	}
	if allCapsStemRe.MatchString(stem) && hasUpperRe.MatchString(stem) {
		return dirSepRe.ReplaceAllString(stem, " ")
	}
	return prettifyDirName(stem)
}

// sidebarLabel is the sidebar label for a document: the declared frontmatter
// `title` wins; otherwise the filename, cleaned up. Deliberately NOT the H1:
// hand-built sidebars use short curated labels, and filenames are the curated
// short name a repository already has. The H1 stays the document's title
// everywhere else (page, index).
//
// A decision record's title is prefixed with its number (`0001. Title`), so a
// reader holding the number finds the record in the sidebar. The filename label
// already carries the number, so it takes no prefix. The text is decoded as the reference
// reads the file, because the YAML reader refuses a block holding bytes that are not UTF-8
// and the label would fall back to the file name.
func sidebarLabel(root, relPath, rootRel string, decision bool) string {
	text, _ := fsx.ReadText(filepath.Join(root, relPath))
	fm := frontmatter.Parse(DecodeUTF8([]byte(text)))
	if fm.Data != nil {
		if t, ok := fm.Data["title"].(string); ok && jsTrim(t) != "" {
			if decision {
				if number := decisionNumber(relPath); number != "" {
					return number + ". " + jsTrim(t)
				}
			}
			return jsTrim(t)
		}
	}
	return filenameLabel(rootRel)
}

// profileLabel is the sidebar label for a document that may be an agent profile:
// one function labels a profile wherever the sidebar lists it. A profile's
// frontmatter `name`, when it is a non-blank string, wins (the profile schema has
// no `title` to curate); anything else, a non-profile included (a nil frontmatter),
// takes sidebarLabel. The trim is jsTrim, not strings.TrimSpace: the reference trims
// with JS `.trim()`, whose whitespace set differs (it strips U+FEFF).
func profileLabel(frontmatter map[string]any, root, relPath, rootRel string, decision bool) string {
	if n, ok := frontmatter["name"].(string); ok && jsTrim(n) != "" {
		return jsTrim(n)
	}
	return sidebarLabel(root, relPath, rootRel, decision)
}

// OverviewRel is the overview homepage, named relative to the context root: the one
// content path the tool seeds, and the one whose read renders the layer map into it.
// Shared by generation, the local server's route, and the export's copy.
const OverviewRel = "overview.md"

// DecisionsRel is the generated decisions index, named beside `_manifest.md` under
// the same reserved-underscore convention: written into the viewer dir, served
// under the content root, copied into an export.
const DecisionsRel = "_decisions.md"

// RoutesRel is the generated route list, under the same reserved-underscore
// convention: every markdown path the content root serves, which the boot script
// reads before each document fetch. Written into the viewer dir, served under the
// content root from the sidebar's live generation, copied into an export.
const RoutesRel = "_routes.json"

// NotFoundRel is the generated not-found page, beside the route list: what the
// viewer renders for a route the list does not name. Served and exported like
// `_manifest.md`.
const NotFoundRel = "_404.md"

// notFoundPage is the not-found page's bytes, fixed and identical in every SDK.
const notFoundPage = "# Not found\n\nThis context layer has no page at this address. The sidebar lists the pages this context layer has, and the search box finds one by its text.\n\n[Back to the start page](/)\n"

// HasDecisionsPage reports whether the layer declares a decisions category. The
// page, its sidebar entry, and its copy into an export exist for exactly those
// layers: the category is optional, and a layer without one has no decisions to
// list.
func HasDecisionsPage(m *manifest.Manifest) bool {
	mapping, ok := m.Categories["decisions"]
	return ok && len(mapping.Indexes) > 0
}

// referenceTree is the browse zone: every markdown file under rootPath that is NOT
// governed (in the index) and NOT viewer/layer chrome (boot profile, agent
// profiles, category index files, overview.md, the generated _sidebar.md).
// Generated artifacts live in the root `.leji/`, which the walk skips as a dot-dir
// even when rootPath is ".". Returned as rootPath-relative nodes.
func referenceTree(root string, m *manifest.Manifest, governedPaths map[string]bool) []TreeNode {
	rootDirRel := fsx.StripSlash(m.RootPath)
	if rootDirRel == "" {
		rootDirRel = "."
	}
	profilesDir := manifest.EffectiveAgentProfilesPath(m)
	indexFiles := map[string]bool{}
	for _, cat := range manifest.CategoryIDs {
		if mapping, ok := m.Categories[cat]; ok {
			for _, f := range mapping.Indexes {
				indexFiles[f] = true
			}
		}
	}
	overviewRel := OverviewRel
	sidebarRel := "_sidebar.md"
	manifestPageRel := "_manifest.md"
	decisionsPageRel := DecisionsRel
	if rootDirRel != "." {
		overviewRel = rootDirRel + "/" + OverviewRel
		sidebarRel = rootDirRel + "/_sidebar.md"
		manifestPageRel = rootDirRel + "/_manifest.md"
		decisionsPageRel = rootDirRel + "/" + DecisionsRel
	}
	var nodes []TreeNode
	for _, rel := range fsx.WalkTree(root, rootDirRel, fsx.PrivatePaths(root)) {
		if governedPaths[rel] {
			continue
		}
		if rel == m.BootProfilePath {
			continue
		}
		if fsx.UnderPath(rel, profilesDir) {
			continue
		}
		if indexFiles[rel] {
			continue
		}
		if rel == overviewRel || rel == sidebarRel || rel == manifestPageRel || rel == decisionsPageRel {
			continue
		}
		r, ok := RelativeToRoot(rel, m.RootPath)
		if !ok {
			continue
		}
		nodes = append(nodes, TreeNode{Rel: r, Title: sidebarLabel(root, rel, r, false)})
	}
	return nodes
}

// The overview homepage is seeded once then user-owned. The markers are the author's
// placement mark for the layer map: the map is substituted between them at render
// time, by the viewer and by `leji export`, and the file itself is never rewritten.
const (
	mapStart = "<!-- leji:generated-map:start -->"
	mapEnd   = "<!-- leji:generated-map:end -->"
	// mapPlaceholder is the line the seed leaves between the markers, so a reader of
	// the source file knows why the span is empty. Whatever an author leaves there is
	// ignored at render, this line included.
	mapPlaceholder = "<!-- the layer map is rendered here by the viewer and by leji export -->"
)

// buildLayerMap renders a deterministic mermaid map of the layer: boot profile ->
// populated categories with document counts. Deliberately category-altitude:
// per-document nodes turn unreadable past a handful of docs, so the map never
// lists documents (the sidebar already does that legibly). A category is named as names has
// it, made safe for a node label; one it does not name, or whose name has nothing left
// there, keeps its fixed name. No names is the fixed one for every category.
func buildLayerMap(m *manifest.Manifest, entries []indexgen.IndexEntry, names ...CategoryNames) string {
	var given CategoryNames
	if len(names) > 0 {
		given = names[0]
	}
	lines := []string{"flowchart LR", "  boot[\"" + bootEmoji + " Boot profile\"]"}
	for _, category := range manifest.CategoryIDs {
		count := 0
		for _, e := range entries {
			if e.Category == category {
				count++
			}
		}
		if count == 0 {
			continue
		}
		name := mermaidName(given[category])
		if name == noMermaidLabel {
			name = fixedCategoryName(m, category)
		}
		catID := "cat_" + category
		docs := strconv.Itoa(count) + " docs"
		if count == 1 {
			docs = "1 doc"
		}
		lines = append(lines, "  "+catID+"[\""+name+" · "+docs+"\"]")
		lines = append(lines, "  boot --> "+catID)
	}
	return strings.Join(lines, "\n")
}

// mapBlock wraps the layer map in the regen markers and a mermaid fence.
func mapBlock(m *manifest.Manifest, entries []indexgen.IndexEntry, names ...CategoryNames) string {
	return mapStart + "\n```mermaid\n" + buildLayerMap(m, entries, names...) + "\n```\n" + mapEnd
}

// DecodeUTF8 is Node's `Buffer.toString('utf8')`, which is what the reference SDK hands
// RenderOverview: valid UTF-8 passes through untouched, and every invalid sequence
// becomes U+FFFD, one replacement per MAXIMAL SUBPART: the WHATWG substitution rule V8
// implements (`E2 82` at the end of the input is one replacement, `C0 80` is two).
//
// Go's own conversions answer differently: `string(b)` keeps the invalid bytes verbatim,
// and a utf8.DecodeRune loop emits one replacement per BYTE. Either would make a rendered
// overview carry different bytes from the reference's for the same source, so the decode
// is spelled out here rather than borrowed. Only the RENDERED path decodes: a page whose
// markers are missing is served and exported as its raw bytes in all three SDKs.
func DecodeUTF8(b []byte) string {
	// Already valid: the bytes are their own decoding, and the common case pays one scan.
	if utf8.Valid(b) {
		return string(b)
	}
	var out strings.Builder
	out.Grow(len(b))
	var (
		codepoint   rune
		bytesNeeded int
		bytesSeen   int
		lower       byte = 0x80
		upper       byte = 0xBF
	)
	for i := 0; i < len(b); i++ {
		c := b[i]
		if bytesNeeded == 0 {
			switch {
			case c <= 0x7F:
				out.WriteByte(c)
			case c >= 0xC2 && c <= 0xDF:
				bytesNeeded, codepoint = 1, rune(c&0x1F)
			case c >= 0xE0 && c <= 0xEF:
				if c == 0xE0 {
					lower = 0xA0 // no overlong three-byte form
				}
				if c == 0xED {
					upper = 0x9F // no surrogate
				}
				bytesNeeded, codepoint = 2, rune(c&0x0F)
			case c >= 0xF0 && c <= 0xF4:
				if c == 0xF0 {
					lower = 0x90 // no overlong four-byte form
				}
				if c == 0xF4 {
					upper = 0x8F // nothing past U+10FFFF
				}
				bytesNeeded, codepoint = 3, rune(c&0x07)
			default:
				out.WriteRune(utf8.RuneError)
			}
			continue
		}
		if c < lower || c > upper {
			// The maximal subpart ends before this byte: one replacement for what was
			// consumed, and the byte is reprocessed from a clean state rather than
			// swallowed, which is why `C2 41` decodes to U+FFFD followed by "A".
			codepoint, bytesNeeded, bytesSeen = 0, 0, 0
			lower, upper = 0x80, 0xBF
			out.WriteRune(utf8.RuneError)
			i--
			continue
		}
		lower, upper = 0x80, 0xBF
		codepoint = codepoint<<6 | rune(c&0x3F)
		bytesSeen++
		if bytesSeen == bytesNeeded {
			out.WriteRune(codepoint)
			codepoint, bytesNeeded, bytesSeen = 0, 0, 0
		}
	}
	if bytesNeeded != 0 {
		out.WriteRune(utf8.RuneError) // a sequence the end of the input cut short
	}
	return out.String()
}

// RenderOverview is the overview homepage as it is READ, never as it is stored: the
// source bytes with the marked span replaced by the map this index projects. The one
// function behind both consumers (the local server renders it per fetch, the export
// renders the copy it writes), so the served and the exported page carry the same
// bytes.
//
// Whatever stands between the markers in source is ignored: the map is derived from
// the index, so the file is never rewritten to hold it. Without the marker pair there
// is nowhere to put the map, and the source is returned unchanged (markersFound
// false) for the caller to warn about.
//
// names, at most one, are the names the same generation's sidebar gives the categories;
// without them the map has the fixed ones.
func RenderOverview(source string, m *manifest.Manifest, entries []indexgen.IndexEntry, names ...CategoryNames) (text string, markersFound bool) {
	start := strings.Index(source, mapStart)
	end := strings.Index(source, mapEnd)
	if start < 0 || end <= start {
		return source, false
	}
	return source[:start] + mapBlock(m, entries, names...) + source[end+len(mapEnd):], true
}

// buildOverviewSeed is the starter home page: a short owner-editable explainer plus
// the empty marker pair the layer map is rendered into. Written once, when no
// overview.md stands at the content root, and never rewritten after that.
func buildOverviewSeed(m *manifest.Manifest) string {
	return "# " + m.Name + `

This is the **Leji context layer** for ` + "`" + m.Name + "`" + `: the shared, validated context
people and coding agents read before working in this repository. Start with the boot
profile, then browse the categories in the sidebar.

This page is yours to edit. The map below is rendered between the markers by the viewer
and by ` + "`leji export`" + `; this file is never rewritten.

` + mapStart + `
` + mapPlaceholder + `
` + mapEnd + `

- Write a ` + "```mermaid" + ` code block in any document and it renders as a diagram here.
- Run ` + "`leji conformance`" + ` to see the level this layer claims and verifies.
`
}

// manifestCtrlRe matches runs of C0/C1/DEL control characters; manifestWsRe matches
// runs of ASCII whitespace. Both mirror the Node SDK's esc/codeSpan/mermaidLabel
// normalization so the three SDKs emit identical bytes.
var (
	manifestCtrlRe  = regexp.MustCompile(`[\x{0000}-\x{001F}\x{007F}-\x{009F}]+`)
	manifestWsRe    = regexp.MustCompile("[ \t\n\r\f\x0b]+")
	manifestPipeRe  = regexp.MustCompile(`\|`)
	manifestMermRe  = regexp.MustCompile("[\\[\\]{}()<>|`]")
	manifestSpaceRe = regexp.MustCompile(` +`)
	shortPinRe      = regexp.MustCompile(`^[0-9a-fA-F]{7,}$`)
)

// jsTrim mirrors JS .trim() (indexgen.JSTrim).
func jsTrim(s string) string { return indexgen.JSTrim(s) }

// manifestNormalize collapses control chars and whitespace to single spaces, then
// trims (the shared prefix of esc, codeSpan, and mermaidLabel).
func manifestNormalize(s string) string {
	s = manifestCtrlRe.ReplaceAllString(s, " ")
	s = manifestWsRe.ReplaceAllString(s, " ")
	return jsTrim(s)
}

// esc normalizes a value to one safe markdown-inline token: strip control chars,
// collapse whitespace, trim, then neutralize the characters that could break
// markdown structure or inject HTML (backslash, backtick, pipe, angle brackets),
// in that order. Mirrors the Node SDK's esc.
func esc(s string) string {
	s = manifestNormalize(s)
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, "`", "\\`")
	s = strings.ReplaceAll(s, "|", `\|`)
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	return s
}

// codeSpan renders a value as a code span when safe (no backtick after control
// normalization), escaping the pipe so it survives a table cell; otherwise it falls
// back to plain escaped text so a stray backtick can never corrupt the row.
func codeSpan(s string) string {
	norm := manifestNormalize(s)
	if strings.Contains(norm, "`") {
		return esc(s)
	}
	return "`" + manifestPipeRe.ReplaceAllString(norm, `\|`) + "`"
}

// shortPin shows a hex commit pin short; any other locator verbatim.
func shortPin(pin string) string {
	if shortPinRe.MatchString(pin) {
		return pin[:12]
	}
	return pin
}

// pinDriftLabel is a human-readable pin drift, from git-derived counts only (never a
// wall-clock value) so the page stays byte-deterministic across the three SDKs.
func pinDriftLabel(r mounts.PinReport) string {
	numOr := func(p *int) string {
		if p == nil {
			return "?"
		}
		return strconv.Itoa(*p)
	}
	switch r.State {
	case "up-to-date":
		return "up-to-date"
	case "ahead":
		return "ahead " + numOr(r.Ahead)
	case "behind":
		return "behind " + numOr(r.Behind)
	case "diverged":
		return "diverged (ahead " + numOr(r.Ahead) + ", behind " + numOr(r.Behind) + ")"
	case "unrelated":
		return "unrelated"
	default:
		return "unknown"
	}
}

// noMermaidLabel is what mermaidLabel answers for a string with nothing left to show.
const noMermaidLabel = "?"

// mermaidLabel escapes a string for a quoted mermaid node label `["..."]`: collapse
// control/whitespace, map `"` to the mermaid entity, and replace the structural
// characters that break mermaid parsing. Empty maps to `?`.
func mermaidLabel(s string) string {
	t := manifestNormalize(s)
	t = strings.ReplaceAll(t, `"`, "#quot;")
	t = manifestMermRe.ReplaceAllString(t, " ")
	t = manifestSpaceRe.ReplaceAllString(t, " ")
	t = jsTrim(t)
	if t == "" {
		return noMermaidLabel
	}
	return t
}

// split is what a notation is replaced by: its two parts, and between them U+2060, which
// shows nothing and allows no line break.
const split = "${1}\u2060${2}"

// bareEntities are the HTML entities a browser reads without their semicolon too.
const bareEntities = "AElig|AMP|COPY|ETH|GT|LT|QUOT|REG|THORN|[AEIOUYaeiouy]acute|[AEIOUaeiou]circ" +
	"|[AEIOUaeiou]grave|[ANOano]tilde|[AEIOUaeiouy]uml|[Aa]ring|[Cc]cedil|[Oo]slash|acute" +
	"|aelig|amp|brvbar|cedil|cent|copy|curren|deg|divide|eth|frac12|frac14|frac34|gt|iexcl" +
	"|iquest|laquo|lt|macr|micro|middot|nbsp|not|ordf|ordm|para|plusmn|pound|quot|raquo|reg" +
	"|sect|shy|sup[123]|szlig|thorn|times|uml|yen"

// spaces are the space characters a browser's `\s` matches in a name with no control
// character, as a set.
const spaces = ` \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

// notations are what mermaid reads in a node label or, for the last three, anywhere in the
// source of a diagram, each in the two parts it stops being read as when they are split: an
// icon, a line break, an HTML entity, the two marks mermaid writes for an entity of its own,
// a comment after a line separator, a direction line, and the name of another kind of
// diagram.
var notations = []*regexp.Regexp{
	regexp.MustCompile(`(fa[bklrs]?:)(fa-)`),
	regexp.MustCompile(`(\\)(n)`),
	regexp.MustCompile(`(&)(#[0-9]|#[Xx][0-9A-Fa-f]|[A-Za-z][A-Za-z0-9]*;|` + bareEntities + `)`),
	regexp.MustCompile(`(\x{fb02})(\x{00b0})`),
	regexp.MustCompile(`(\x{00b6})(\x{00df})`),
	regexp.MustCompile(`([\x{2028}\x{2029}][` + spaces + `]*%)(%)`),
	regexp.MustCompile(`(d)(irection[` + spaces + `]+(?:TB|BT|RL|LR|TD))`),
	regexp.MustCompile(`(C4)(Container|Component|Dynamic|Deployment)`),
}

// placeholders are what docsify turns into a backtick and into a colon before mermaid has the
// diagram, each with where it is split. It writes the second for a name's own colons too, so
// a name can hold the start of one and a colon. Two of them can share characters, so a name
// with one is split at every start.
var placeholders = []struct{ whole, start *regexp.Regexp }{
	{regexp.MustCompile(`@DOCSIFY_QM@`), regexp.MustCompile(`(@)(DOCSIFY_QM)`)},
	{regexp.MustCompile(`__colon(?:__|_?:)`), regexp.MustCompile(`(__)(colon)`)},
}

var (
	// mermaidEntityRe is mermaid's own form of a character entity.
	mermaidEntityRe = regexp.MustCompile(`(#)([A-Za-z0-9_]+;)`)
	// styleLineRe is what mermaid takes for a style line, and drops the last semicolon of;
	// styleWordRe is what makes it one.
	styleLineRe = regexp.MustCompile(`(?:style|classDef)[^\x{2028}\x{2029}]*:[^` + spaces + `]*#[^\x{2028}\x{2029}]*;`)
	styleWordRe = regexp.MustCompile(`(sty|class)(le|Def)`)
)

// mermaidName is a category's name as a node label: mermaidLabel, with every notation
// docsify or mermaid would read in it split, so the map shows the characters the title holds.
// A name with no notation is mermaidLabel's. Mirrors the Node SDK's mermaidName.
func mermaidName(s string) string {
	// Mermaid's own entities go first: the label writes one for a quote.
	t := mermaidLabel(mermaidEntityRe.ReplaceAllString(s, split))
	for _, p := range placeholders {
		if p.whole.MatchString(t) {
			t = p.start.ReplaceAllString(t, split)
		}
	}
	for _, notation := range notations {
		t = notation.ReplaceAllString(t, split)
	}
	// A formula stands between two pairs of dollar signs.
	if strings.Count(t, "$$") >= 2 {
		t = strings.ReplaceAll(t, "$", "$\u2060")
	}
	return styleLineRe.ReplaceAllStringFunc(t, func(line string) string {
		return styleWordRe.ReplaceAllString(line, split)
	})
}

// buildManifestPage renders the generated "Manifest" page: a human-friendly view of
// leji.json plus the local federation diagnostics (hydration + pin drift). Written as
// generated chrome to the gitignored .leji/viewer/, regenerated every run, never
// committed. Declaration-driven (the manifest is truth; mount status is joined by
// name). Deterministic by construction: declared values plus git-derived (never
// wall-clock, never networked) state, so the three SDKs emit identical bytes.
func buildManifestPage(m *manifest.Manifest, statuses []mounts.StatusResult) string {
	title := manifest.EffectiveViewerTitle(m)
	lines := []string{
		"# " + esc(title) + ": Manifest",
		"",
		"A human-readable view of this layer's `leji.json`.",
		"",
		"> **Declared** values come straight from the manifest. **Observed** values (mount availability and drift) are read from local projections and Git objects; no network fetch is performed.",
		"",
		"## Identity",
		"",
		"| Field | Declared |",
		"| --- | --- |",
		"| Name | " + codeSpan(m.Name) + " |",
	}
	if m.Description != "" {
		lines = append(lines, "| Description | "+esc(m.Description)+" |")
	}
	lines = append(lines, "| Spec line | "+codeSpan(m.Leji)+" |")
	owner := m.Owners.Primary
	ownerLine := "| Owner | " + esc(owner.Name)
	if owner.Contact != "" {
		ownerLine += " (" + codeSpan(owner.Contact) + ")"
	}
	ownerLine += " |"
	lines = append(lines, ownerLine)
	claimed := ""
	if m.Conformance != nil {
		claimed = m.Conformance.ClaimedLevel
	}
	if claimed != "" {
		lines = append(lines, "| Conformance | claims `"+esc(claimed)+"` (run `leji conformance` to verify) |")
	} else {
		lines = append(lines, "| Conformance | no level claimed |")
	}

	lines = append(lines, "", "## Entrypoints", "", "| Purpose | Path |", "| --- | --- |")
	lines = append(lines, "| Boot profile | "+codeSpan(m.BootProfilePath)+" |")
	lines = append(lines, "| Context root | "+codeSpan(m.RootPath)+" |")
	if m.Machine != nil {
		if m.Machine.IndexPath != "" {
			lines = append(lines, "| Context index | "+codeSpan(m.Machine.IndexPath)+" |")
		}
		if m.Machine.ChangelogPath != "" {
			lines = append(lines, "| Changelog | "+codeSpan(m.Machine.ChangelogPath)+" |")
		}
		if m.Machine.AgentProfilesPath != "" {
			lines = append(lines, "| Agent profiles | "+codeSpan(m.Machine.AgentProfilesPath)+" |")
		}
		if m.Machine.DecisionRecordsPath != "" {
			lines = append(lines, "| Decision records | "+codeSpan(m.Machine.DecisionRecordsPath)+" |")
		}
	}

	// Categories: a count summary of the declared index files. The documents
	// themselves are enumerated by the sidebar (grouped by category), so listing
	// their paths here would only duplicate that; the fact worth surfacing is shape.
	var populated []string
	for _, c := range manifest.CategoryIDs {
		if mapping, ok := m.Categories[c]; ok && len(mapping.Indexes) > 0 {
			populated = append(populated, c)
		}
	}
	if len(populated) > 0 {
		parts := make([]string, 0, len(populated))
		for _, c := range populated {
			parts = append(parts, categoryLabels[c]+" "+strconv.Itoa(len(m.Categories[c].Indexes)))
		}
		summary := strings.Join(parts, " · ")
		lines = append(lines, "", "## Categories", "", "**Declared index files:** "+summary+". The documents themselves are in the sidebar, grouped by category.")
	}

	roles := make([]string, 0, len(m.Agents))
	for role := range m.Agents {
		roles = append(roles, role)
	}
	sort.Slice(roles, func(i, j int) bool { return roles[i] < roles[j] })
	if len(roles) > 0 {
		lines = append(lines, "", "## Agents", "", "| Role | Profile |", "| --- | --- |")
		for _, role := range roles {
			lines = append(lines, "| "+codeSpan(role)+" | "+codeSpan(m.Agents[role])+" |")
		}
	}

	// Actors, when declared: this page renders the manifest, so a declared top-level
	// key that it silently omitted would make the page wrong for the layers using it.
	// One row per (actor, role), because the command is keyed by the pair.
	actorIDs := make([]string, 0, len(m.Actors))
	for id := range m.Actors {
		actorIDs = append(actorIDs, id)
	}
	sort.Slice(actorIDs, func(i, j int) bool { return actorIDs[i] < actorIDs[j] })
	if len(actorIDs) > 0 {
		lines = append(lines, "", "## Actors", "", "| Actor | Role | Command |", "| --- | --- | --- |")
		for _, id := range actorIDs {
			actor := m.Actors[id]
			roleList := append([]string{}, actor.Roles...)
			sort.Slice(roleList, func(i, j int) bool { return roleList[i] < roleList[j] })
			for _, role := range roleList {
				command := "—"
				if c, ok := actor.Commands[role]; ok {
					command = codeSpan(c)
				}
				lines = append(lines, "| "+codeSpan(id)+" | "+codeSpan(role)+" | "+command+" |")
			}
		}
	}

	// Federation gets the visual weight: it is the operational view unique to this
	// page. Graph first (composition at a glance), then an observed-state summary,
	// then the evidence table. Declaration-driven and byte-sorted by name; a mount
	// with no matching status is `unknown`, an absent optional field an em dash.
	var mountList []manifest.Mount
	if m.Federation != nil {
		mountList = append(mountList, m.Federation.Mounts...)
	}
	sort.SliceStable(mountList, func(i, j int) bool { return mountList[i].Name < mountList[j].Name })
	lines = append(lines, "", "## Federation", "")
	if len(mountList) == 0 {
		lines = append(lines, "No federated mounts are declared for this layer.")
	} else {
		statusByName := make(map[string]mounts.StatusResult, len(statuses))
		for _, s := range statuses {
			statusByName[s.Name] = s
		}
		mermaidEnabled := m.Viewer == nil || m.Viewer.Mermaid == nil || *m.Viewer.Mermaid
		if mermaidEnabled {
			graph := []string{"```mermaid", "flowchart LR", `   host["` + mermaidLabel(title) + `"]`}
			for i, d := range mountList {
				graph = append(graph, "   m"+strconv.Itoa(i)+`["`+mermaidLabel(d.Name)+`"]`)
				graph = append(graph, "   host --> m"+strconv.Itoa(i))
			}
			graph = append(graph, "```", "")
			lines = append(lines, graph...)
		}
		hydrated := 0
		drifting := 0
		for _, d := range mountList {
			s, ok := statusByName[d.Name]
			if ok && s.Present {
				hydrated++
			}
			// Drift = any known non-current relationship to the pin (ahead/behind/
			// diverged/unrelated); only `unknown` (uncomputable locally) is left out.
			if ok {
				st := s.PinReport.State
				if st == "ahead" || st == "behind" || st == "diverged" || st == "unrelated" {
					drifting++
				}
			}
		}
		summary := "**Observed:** " + strconv.Itoa(hydrated) + "/" + strconv.Itoa(len(mountList)) + " mounts hydrated locally · " + strconv.Itoa(drifting) + " drifting from pin."
		lines = append(lines, summary, "")
		// The table stays operational (status + provenance); the descriptive Role is a
		// sentence per mount, so it reads as a list below rather than widening a cell.
		lines = append(lines, "| Mount | Availability | Drift | Owner | Pin | Source |")
		lines = append(lines, "| --- | --- | --- | --- | --- | --- |")
		for _, d := range mountList {
			s, ok := statusByName[d.Name]
			availability := "unknown"
			drift := "unknown"
			if ok {
				if s.Present {
					availability = "hydrated"
				} else {
					availability = "not hydrated"
				}
				drift = pinDriftLabel(s.PinReport)
			}
			ownerCell := "—"
			if d.Owner.Name != "" {
				ownerCell = esc(d.Owner.Name)
			}
			sourceCell := "—"
			if d.Source != "" {
				sourceCell = codeSpan(d.Source)
			}
			pinCell := "—"
			if d.Pin != "" {
				pinCell = codeSpan(shortPin(d.Pin))
				if d.TrackingRef != "" {
					pinCell += " @ " + codeSpan(d.TrackingRef)
				}
			}
			lines = append(lines, "| "+esc(d.Name)+" | "+availability+" | "+drift+" | "+ownerCell+" | "+pinCell+" | "+sourceCell+" |")
		}
		lines = append(lines, "", "> `not hydrated` / `unknown` are normal degraded reads; ordinary validation never fails just because a mount is unavailable (opt-in federation enforcement is separate). Run `leji mounts hydrate`, then regenerate the viewer to refresh.")
		var roled []manifest.Mount
		for _, d := range mountList {
			if d.Role != "" {
				roled = append(roled, d)
			}
		}
		if len(roled) > 0 {
			lines = append(lines, "", "**Roles**", "")
			for _, d := range roled {
				lines = append(lines, "- **"+esc(d.Name)+"**: "+esc(d.Role))
			}
		}
	}
	lines = append(lines, "")
	return strings.Join(lines, "\n")
}

// decisionNumberDisplayRe matches the leading digit run of a `NNNN-slug.md` file
// name. The displayed decision number is that run exactly as written, so a layer's
// conventional `0006` renders `0006` and a deliberate gap in the series stays
// visible. Presentation only: validate's DecisionNumberKey strips leading zeros so
// `0017` and `17` collide as one identity, which is the wrong answer for a column
// people read. A file name that does not carry the convention has no number and
// renders blank. Same shape as the TS reference's regex.
var decisionNumberDisplayRe = regexp.MustCompile(`^([0-9]+)-[^\n]+\.md$`)

func decisionNumber(relPath string) string {
	m := decisionNumberDisplayRe.FindStringSubmatch(path.Base(relPath))
	if m == nil {
		return ""
	}
	return m[1]
}

var inertBracketRe = regexp.MustCompile(`[\[\]]`)

// inertText renders authored text that cannot become active markdown: esc handles
// the control characters, the pipe, the backtick and the angle brackets, and the
// brackets are escaped after it, never before, so a literal backslash is not
// double-counted.
//
// ONE helper for both roles on the decisions page, because both need exactly this.
// As link text, an unescaped `]` closes the link early and the rest of the title
// lands as page markdown. As a plain cell, an unescaped `[…](…)` IS a link, which
// would make a status value, a date, an unresolvable id, or an unservable record's
// title render as one, breaking the plain-text status contract and the rule that a
// record outside the context root is named and never linked. esc alone leaves
// brackets intact, so every interpolation of authored text on that page comes
// through here.
func inertText(s string) string {
	return inertBracketRe.ReplaceAllString(esc(s), `\$0`)
}

// decisionCell renders one frontmatter scalar as a table cell: inert text, blank
// when it is not a string the record actually declares.
func decisionCell(value any) string {
	if s, ok := value.(string); ok {
		return inertText(s)
	}
	return ""
}

// supersessionCell renders a supersession pointer: a link when the id names a
// record this page lists AND that record is servable; inert text otherwise (a
// pointer at no record, or at one the viewer cannot route to, is shown rather than
// linked to a 404). A reserved id with no route is the second case, not the first.
func supersessionCell(value any, routeByID map[string]string) string {
	s, ok := value.(string)
	// jsTrim, not strings.TrimSpace: the reference blank-checks with JS `.trim()`,
	// whose whitespace set includes U+FEFF, which Go's unicode.IsSpace leaves alone.
	// A BOM-only pointer is blank to the reference.
	if !ok || jsTrim(s) == "" {
		return ""
	}
	// routeByID holds an entry only for a reserved id that is also routable, so the
	// two plain-text cases (no such record; reserved but unservable) are one miss.
	rel, routable := routeByID[s]
	if !routable {
		return inertText(s)
	}
	return "[" + inertText(s) + "](" + mdLinkDest(rel) + ")"
}

// buildDecisionsPage renders the generated "Decisions" page: every decision record
// the layer carries, as one table built from the records' own frontmatter: the set
// `leji validate` scans, so the page cannot drift from what the layer governs, and
// no layer hand-maintains a summary table that silently lags its records.
//
// Deterministic by construction, like the Manifest page: declared values only, byte
// order by file name, one escaping contract, so the three SDKs emit identical bytes.
// Status is the frontmatter value as plain text: the schema's enum is validation's
// business, and a page that styled it would have to decide what an unknown value
// means. A record whose frontmatter does not parse shows its file name and blank
// cells; `leji validate` is where that defect is reported, not here.
func buildDecisionsPage(m *manifest.Manifest, records []layer.ScannedProfile) string {
	pageTitle := manifest.EffectiveViewerTitle(m)
	lines := []string{
		"# " + inertText(pageTitle) + ": Decisions",
		"",
		"Generated from the decision records' frontmatter; edit the records, not this page.",
		"",
		"| Number | Decision | Status | Date | Supersedes | Superseded by |",
		"| --- | --- | --- | --- | --- | --- |",
	}
	// Byte order by file name, which is the numbering series a reader expects. Go
	// string comparison is byte order already; the TS reference reaches the same
	// order through an explicit byte compare because JS compares UTF-16 units.
	ordered := make([]layer.ScannedProfile, len(records))
	copy(ordered, records)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].RelPath < ordered[j].RelPath })
	// Route by declared id, for the supersession columns. The FIRST listed record
	// carrying an id reserves it, whether or not it is servable: a duplicate id is a
	// validation error this page does not adjudicate, and skipping an unservable
	// first record would silently hand the link to whichever later duplicate happens
	// to be routable. `reserved` records the claim; `routeByID` gets an entry only
	// when the claiming record is also servable, so a reservation with no route
	// renders as plain text.
	routeByID := map[string]string{}
	reserved := map[string]bool{}
	for _, record := range ordered {
		if record.Frontmatter == nil {
			continue
		}
		id, ok := record.Frontmatter["id"].(string)
		if !ok || id == "" || reserved[id] {
			continue
		}
		reserved[id] = true
		if rel, servable := RelativeToRoot(record.RelPath, m.RootPath); servable {
			routeByID[id] = rel
		}
	}
	for _, record := range ordered {
		var status, date, supersedes, supersededBy any
		label := path.Base(record.RelPath)
		if record.Frontmatter != nil {
			status = record.Frontmatter["status"]
			date = record.Frontmatter["date"]
			supersedes = record.Frontmatter["supersedes"]
			supersededBy = record.Frontmatter["supersededBy"]
			// jsTrim again: a title the reference reads as blank (a lone BOM, say)
			// falls back to the file name there, so it must here too.
			if t, ok := record.Frontmatter["title"].(string); ok && jsTrim(t) != "" {
				label = t
			}
		}
		// A record outside rootPath is not servable, so it is named without a link.
		decision := inertText(label)
		if rel, servable := RelativeToRoot(record.RelPath, m.RootPath); servable {
			decision = "[" + inertText(label) + "](" + mdLinkDest(rel) + ")"
		}
		lines = append(lines, "| "+decisionNumber(record.RelPath)+" | "+decision+
			" | "+decisionCell(status)+" | "+decisionCell(date)+
			" | "+supersessionCell(supersedes, routeByID)+
			" | "+supersessionCell(supersededBy, routeByID)+" |")
	}
	lines = append(lines, "")
	return strings.Join(lines, "\n")
}

// profileValue renders one frontmatter scalar as a markdown-safe inline value.
// Node's String() and JSON.stringify agree on every non-string scalar YAML core
// resolution can produce, so one encoder covers both branches of the TS reference.
func profileValue(value any) string {
	if s, ok := value.(string); ok {
		return codeSpan(s)
	}
	if value == nil {
		return "—"
	}
	encoded, err := jsonenc.Marshal(value)
	if err != nil {
		return "—"
	}
	return codeSpan(string(encoded))
}

// UnresolvedProfilePage is the page for an agent profile that declares `inherits`
// and does not resolve: there is no effective profile to show, and presenting the
// derived file as if there were would be the error the finding names.
func UnresolvedProfilePage(relPath string, fnds []findings.Finding) string {
	lines := []string{
		"# " + esc(relPath) + ": unresolved profile",
		"",
		"> **This profile does not resolve.** " + codeSpan(relPath) + " declares `inherits`, and the inheritance cannot be resolved, so the layer has no effective profile for this role. The file on disk is only its own half and is not shown here: a consumer that cannot resolve an inherited profile must not apply the derived file alone.",
		"",
		"| Rule | Where | Problem |",
		"| --- | --- | --- |",
	}
	for _, f := range fnds {
		where := "—"
		if f.HasPath {
			where = codeSpan(f.Path)
		}
		lines = append(lines, "| "+codeSpan(f.Rule)+" | "+where+" | "+esc(f.Message)+" |")
	}
	if len(fnds) == 0 {
		lines = append(lines, "| — | "+codeSpan(relPath)+" | the profile could not be resolved |")
	}
	lines = append(lines, "")
	return strings.Join(lines, "\n")
}

// renderResolvedProfile is the page for an agent profile that declares
// `inherits`: the effective profile after resolution, never the authored file,
// which is only its own half. Sources are named, each posture entry is labelled
// with the profile that supplied it, and the composite body keeps the resolver's
// source markers.
func renderResolvedProfile(profiles []layer.ScannedProfile, derived layer.ScannedProfile) string {
	fm := derived.Frontmatter
	derivedID := derived.RelPath
	if id, ok := fm["id"].(string); ok {
		derivedID = id
	}
	resolved := layer.ResolveAgentProfile(derived, profiles)
	if resolved.Frontmatter == nil || resolved.Body == nil {
		return UnresolvedProfilePage(derived.RelPath, resolved.Findings)
	}

	baseID := ""
	if len(resolved.SourceIDs) > 0 {
		baseID = resolved.SourceIDs[0]
	}
	baseRel := baseID
	baseFm := map[string]any{}
	for _, p := range profiles {
		if id, ok := p.Frontmatter["id"].(string); ok && id == baseID {
			baseRel = p.RelPath
			baseFm = p.Frontmatter
			break
		}
	}
	effective := resolved.Frontmatter
	title := derivedID
	if name, ok := effective["name"].(string); ok {
		title = name
	}
	lines := []string{
		"# " + esc(title) + ": resolved profile",
		"",
		"> **Resolved profile.** " + codeSpan(derived.RelPath) + " declares `inherits: " + esc(baseID) + "`, so this page is the effective profile: posture from " + codeSpan(baseRel) + " first, then this profile's own, with exact duplicates dropped. Every other field is this profile's own; both bodies are operative, base first. The file on disk carries only its own half.",
		"",
		"**Sources**, base first: " + codeSpan(baseRel) + " (`" + esc(baseID) + "`), then " + codeSpan(derived.RelPath) + " (`" + esc(derivedID) + "`).",
		"",
		"## Effective frontmatter",
		"",
	}
	for _, key := range resolved.Keys {
		value := effective[key]
		entries, isArray := value.([]any)
		if !isArray {
			lines = append(lines, "- **"+esc(key)+"**: "+profileValue(value))
			continue
		}
		// Composed posture: label every entry with the profile that supplied it.
		fromBase := map[string]bool{}
		if baseEntries, ok := baseFm[key].([]any); ok {
			for _, v := range baseEntries {
				fromBase[stringifyEntry(v)] = true
			}
		}
		lines = append(lines, "- **"+esc(key)+"**")
		if len(entries) == 0 {
			lines = append(lines, "   - (empty)")
		}
		for _, entry := range entries {
			source := derivedID
			if fromBase[stringifyEntry(entry)] {
				source = baseID
			}
			lines = append(lines, "   - "+profileValue(entry)+" (from `"+esc(source)+"`)")
		}
	}
	lines = append(lines, "", "## Effective body", "")
	// The resolver's markers stay in the page (they are what a consumer reads);
	// each gets a visible line beside it so the rendered view names its source too.
	baseMarker := "<!-- inherited from: " + baseID + " -->"
	derivedMarker := "<!-- " + derivedID + " -->"
	labelled := strings.Replace(*resolved.Body, baseMarker,
		baseMarker+"\n\n*Inherited from "+codeSpan(baseRel)+".*", 1)
	labelled = strings.Replace(labelled, derivedMarker,
		derivedMarker+"\n\n*From "+codeSpan(derived.RelPath)+".*", 1)
	lines = append(lines, labelled)
	return strings.Join(lines, "\n")
}

// stringifyEntry keys a posture entry by its JSON encoding, matching the TS
// reference's JSON.stringify identity for the from-base labelling.
func stringifyEntry(v any) string {
	encoded, err := jsonenc.Marshal(v)
	if err != nil {
		return ""
	}
	return string(encoded)
}

// DeclaresInheritsBytes reports whether b declares `inherits`: read as this SDK reads
// a file's text, it opens a frontmatter block whose `inherits` is a string. The one
// classifier behind DeclaresInherits and the serve path, so the two cannot disagree.
// Bytes that do not begin with `---` open no frontmatter block, so they are answered
// without parsing. Total, and silent.
func DeclaresInheritsBytes(b []byte) bool {
	if !bytes.HasPrefix(b, []byte("---")) {
		return false
	}
	_, ok := frontmatter.Parse(string(b)).Data["inherits"].(string)
	return ok
}

// DeclaresInherits reports whether the file at repoRel declares `inherits`, so it
// is one half of a profile and must never reach a reader as the effective one.
// Manifest-free and total. Nothing the servable-roots whitelist refuses is read: a
// path that resolves into a private `.leji/` role is false, however it is spelled.
func DeclaresInherits(root, repoRel string) bool {
	if !servableSource(root, repoRel) {
		return false
	}
	rootAbs, err := fsx.Absolute(root)
	if err != nil {
		return false
	}
	abs := filepath.Join(root, repoRel)
	if !fsx.ResolvedWithinRoot(rootAbs, abs) || !fsx.IsFile(abs) {
		return false
	}
	body, err := os.ReadFile(abs)
	if err != nil {
		return false
	}
	return DeclaresInheritsBytes(body)
}

// servableSource reports whether the layer file at repoRel may be read into
// something served or exported: judged by the servable-roots whitelist as requested
// AND after symlink resolution, the same pair of checks serveFrom makes on a
// response. A path that resolves into a private `.leji/` role fails, however it was
// spelled.
func servableSource(root, repoRel string) bool {
	rootAbs := fsx.GuardRoot(root)
	target := filepath.Join(rootAbs, filepath.FromSlash(repoRel))
	if !layout.ServablePath(rootAbs, target) {
		return false
	}
	real, ok := fsx.ResolvedUnderRoot(rootAbs, target)
	return ok && layout.ServablePath(rootAbs, real)
}

// servableProfileText is a profile source read the way check-before-act requires: the requested
// path is judged, its RESOLVED path is judged, and the bytes come from the descriptor
// opened on that resolved path and proved a regular file, so nothing swapped between
// the check and the read (a file, or any directory above it, becoming a symlink)
// changes what is composed into a served or exported page. ok is false for anything
// refused.
func servableProfileText(rootAbs, repoRel string) (string, bool) {
	abs := filepath.Join(rootAbs, filepath.FromSlash(repoRel))
	if !layout.ServablePath(rootAbs, abs) {
		return "", false
	}
	src, err := fsx.OpenVerifiedSourceUnderRoot(rootAbs, abs, func(real string) bool {
		return layout.ServablePath(rootAbs, real) &&
			(real == rootAbs || strings.HasPrefix(real, rootAbs+string(filepath.Separator)))
	})
	if err != nil || src.File == nil {
		return "", false
	}
	defer func() { _ = src.File.Close() }()
	body, rerr := io.ReadAll(src.File)
	if rerr != nil {
		return "", false
	}
	return string(body), true
}

// servableProfileSet is the profile set as the viewer may render it: every source
// read through servableProfileText, so no profile living in (or symlinked into) a
// private `.leji/` role is composed into a served page or an exported one, and the
// bytes composed are the bytes that passed the check. Dropped silently, exactly as
// the content walk drops unservable content; the scan itself stays total, so
// validation still reports on those files.
func servableProfileSet(root string, m *manifest.Manifest) []layer.ScannedProfile {
	rootAbs := fsx.GuardRoot(root)
	return layer.ScanProfileSetWith(root, m, func(relPath string) (string, bool) {
		return servableProfileText(rootAbs, relPath)
	})
}

// ResolvedProfilePage is the page for repoRel when it is an agent profile that
// declares `inherits`, else ok=false (every other document is served from disk as
// authored). A spelling is judged only when the manifest claims it: an `agents` value,
// or a path under the profiles directory. Its page is the page of the member of the
// profile set whose path it is, or else of the first member whose file stands where
// its file stands.
//
// Fails closed. Once the file is known to be an inheriting profile, this function
// owns the response: any failure below that point returns a findings page, never
// ok=false, because falling through hands the caller back to the raw derived file,
// and serving half a profile as if it were the whole one is the exact outcome the
// spec forbids.
func ResolvedProfilePage(root string, m *manifest.Manifest, repoRel string) (string, bool) {
	// Cheap rejects before the profile scan. Path first (an ordinary document is never
	// a profile), then the file's own frontmatter (a profile that inherits nothing is
	// served as-is), read only where the servable-roots whitelist allows.
	if !claimedProfile(m, repoRel) || !DeclaresInherits(root, repoRel) {
		return "", false
	}
	rootAbs := fsx.GuardRoot(root)
	location, placed := fsx.ResolvedUnderRoot(rootAbs, filepath.Join(rootAbs, filepath.FromSlash(repoRel)))
	page, _ := profilePageAt(root, m, location, placed, repoRel, true)
	return page, true
}

// claimedProfile reports whether the manifest claims repoRel as an agent profile: an
// `agents` value, or a path under the effective profiles directory.
func claimedProfile(m *manifest.Manifest, repoRel string) bool {
	for _, rel := range m.Agents {
		if rel == repoRel {
			return true
		}
	}
	return fsx.UnderPath(repoRel, manifest.EffectiveAgentProfilesPath(m))
}

// profilePageAt is the page for a file known to declare `inherits`, served as repoRel
// from location (placed false when it has none): the page of the member of the
// profile set whose path is repoRel, or else of the first member, in the set's order,
// whose path the walk from the root places at location. Byte for byte the page that
// member's own path resolves to. With no member there, a findings page when claimed,
// or when a document of the profile set stands at location; otherwise ok=false, since
// the file is no profile of the layer and is served as authored.
func profilePageAt(root string, m *manifest.Manifest, location string, placed bool, repoRel string, claimed bool) (string, bool) {
	rootAbs := fsx.GuardRoot(root)
	profiles := servableProfileSet(root, m)
	for _, p := range profiles {
		if p.RelPath == repoRel {
			return renderResolvedProfile(profiles, p), true
		}
	}
	if placed {
		for _, p := range profiles {
			if loc, ok := fsx.ResolvedUnderRoot(rootAbs, filepath.Join(rootAbs, filepath.FromSlash(p.RelPath))); ok && loc == location {
				return renderResolvedProfile(profiles, p), true
			}
		}
	}
	if !claimed && placed && !standsInProfileSet(rootAbs, m, location) {
		return "", false
	}
	return UnresolvedProfilePage(repoRel, []findings.Finding{
		findings.New("artifact-parse", findings.Error, "the profile scan did not reach this file", repoRel),
	}), true
}

// ResolvedPage is one inheriting profile's rootPath-relative viewer path and
// resolved page.
type ResolvedPage struct {
	Rel  string
	Page string
}

// ResolvedProfilePages is every inheriting profile as its rootPath-relative viewer
// path and resolved page, so a static export carries what the local server renders.
func ResolvedProfilePages(root string, m *manifest.Manifest) []ResolvedPage {
	profiles := servableProfileSet(root, m)
	var out []ResolvedPage
	for _, ip := range inheritingProfiles(profiles, m) {
		out = append(out, ResolvedPage{Rel: ip.rel, Page: renderResolvedProfile(profiles, ip.profile)})
	}
	return out
}

// inheritingProfile is one inheriting profile with its rootPath-relative viewer path.
type inheritingProfile struct {
	rel     string
	profile layer.ScannedProfile
}

// inheritingProfiles is the inheriting profiles of a servable profile set, each
// with its rootPath-relative viewer path: the one selection behind both the
// resolved pages an export writes and the route list, so the two cannot disagree.
func inheritingProfiles(profiles []layer.ScannedProfile, m *manifest.Manifest) []inheritingProfile {
	var out []inheritingProfile
	for _, p := range profiles {
		if _, ok := p.Frontmatter["inherits"].(string); !ok {
			continue
		}
		rel, ok := RelativeToRoot(p.RelPath, m.RootPath)
		if !ok {
			continue // outside the context root: not servable
		}
		out = append(out, inheritingProfile{rel: rel, profile: p})
	}
	return out
}

// ResolvedProfileRels is the rootPath-relative viewer path of every page
// ResolvedProfilePages writes.
func ResolvedProfileRels(root string, m *manifest.Manifest) []string {
	var out []string
	for _, ip := range inheritingProfiles(servableProfileSet(root, m), m) {
		out = append(out, ip.rel)
	}
	return out
}

// ServedLocation is where the local server serves candidate from under a mount whose
// own location is mount (mountFound false when the mount has none), with status 0, or
// the status that refuses it: 403 when the containment walk cannot place it inside the
// root or its location is neither the mount nor under it, then 404 when that location
// is not servable. The server's content mount and the live route walk both judge a
// name by this one function, so the list and the server cannot disagree about a link.
// The statuses are plain numbers: this package carries no network import.
func ServedLocation(rootAbs, mount string, mountFound bool, candidate string) (string, int) {
	loc, ok := fsx.ResolvedUnderRoot(rootAbs, candidate)
	if !ok || !mountFound || (loc != mount && !strings.HasPrefix(loc, mount+string(filepath.Separator))) {
		return "", 403
	}
	if !layout.ServablePath(rootAbs, loc) {
		return "", 404
	}
	return loc, 0
}

// ServedProfilePage is the page the local server sends in place of a file's bytes,
// or ok=false to send the bytes as authored: the last step before a file's bytes are
// written, on every route that sends one. location is where body was read, and repoRel
// is the request's repository spelling. A file that declares `inherits` is never sent
// as authored unless it is no profile of the layer. In order:
//
//  1. Bytes that do not declare `inherits` are sent as authored, and nothing is loaded.
//  2. From here on the answer is a page, unless step 5 shows the file is no profile.
//  3. A manifest that cannot be read gives a findings page.
//  4. A member of the profile set at repoRel or at location gives its own page.
//  5. Otherwise a findings page when the manifest claims repoRel or a document of the
//     profile set stands at location, and ok=false when neither holds.
//
// No step after the first fails: the manifest is typed and the membership test is
// total.
func ServedProfilePage(root string, load func() *manifest.Manifest, location string, body []byte, repoRel string) (string, bool) {
	if !DeclaresInheritsBytes(body) {
		return "", false
	}
	m := load()
	if m == nil {
		return UnresolvedProfilePage(repoRel, []findings.Finding{
			findings.New("artifact-parse", findings.Error, "the layer manifest could not be read", "leji.json"),
		}), true
	}
	return profilePageAt(root, m, location, true, repoRel, claimedProfile(m, repoRel))
}

// ProfileMembershipBudget is how many entries the profile set's membership walk
// examines in all before it stops and counts the location as standing in the set. The
// same in the three SDKs.
const ProfileMembershipBudget = 1000

// standsInProfileSet reports whether a document of the profile set stands at location,
// checked in this order: the location an `agents` value walks to, whatever its name; a
// location under the profiles directory; one a link under that directory reaches,
// itself or under a directory it names. The walk lists each directory once, by
// location, from the profiles directory down through real subdirectories and links to
// directories, and examines every entry whatever its name; a link or a junction that
// leaves the root, that loops or runs past the hop budget, or at whose location nothing
// stands, is skipped. A directory is read one entry at a time, and the walk stops
// reading at the budget: once ProfileMembershipBudget entries are examined it reads no
// further. A bound path that leaves the root, loops or runs past the hop budget matches
// nothing; a profiles directory that is absent, is not a directory, leaves the root,
// loops or runs past the hop budget holds nothing. At the budget, or when a bound path,
// the profiles directory or a link under it meets a step or a listing that fails, or a
// directory that stands cannot be listed, membership cannot be established and the
// answer is true. Reads names and link targets only; opens no file. Total.
func standsInProfileSet(rootAbs string, m *manifest.Manifest, location string) bool {
	sep := string(filepath.Separator)
	for _, bound := range m.Agents {
		placed := fsx.PlacedUnderRoot(rootAbs, filepath.Join(rootAbs, filepath.FromSlash(bound)))
		if placed.Outcome == fsx.PlacedUnsettled || placed.Outcome == fsx.PlacedInside && placed.Location == location {
			return true
		}
	}
	profilesRel := fsx.StripSlash(manifest.EffectiveAgentProfilesPath(m))
	placed := fsx.PlacedUnderRoot(rootAbs, filepath.Join(rootAbs, filepath.FromSlash(profilesRel)))
	switch placed.Outcome {
	case fsx.PlacedUnsettled:
		return true
	case fsx.PlacedEscapes, fsx.PlacedUnplaceable:
		return false
	}
	profilesDir := placed.Location
	absent := func(err error) bool { return errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) }
	info, err := os.Lstat(profilesDir)
	if err != nil {
		return !absent(err)
	}
	if !info.IsDir() {
		return false
	}
	if strings.HasPrefix(location, profilesDir+sep) {
		return true
	}
	listed := map[string]bool{}
	pending := []string{profilesDir}
	examined := 0
	// stands lists dir one entry at a time, queueing what it names, and reports whether
	// the location stands in the set or membership cannot be established.
	stands := func(dir string) bool {
		f, err := os.Open(dir)
		if err != nil {
			return true
		}
		defer f.Close()
		for {
			if examined == ProfileMembershipBudget {
				return true
			}
			batch, err := f.ReadDir(1)
			if len(batch) == 0 {
				return !errors.Is(err, io.EOF)
			}
			entry := batch[0]
			examined++
			child := filepath.Join(dir, entry.Name())
			if entry.IsDir() {
				pending = append(pending, child)
				continue
			}
			// A junction lists as an irregular entry, and the containment walk follows it
			// as a link.
			if entry.Type()&(fs.ModeSymlink|fs.ModeIrregular) == 0 {
				continue
			}
			reached := fsx.PlacedUnderRoot(rootAbs, child)
			switch reached.Outcome {
			case fsx.PlacedUnsettled:
				return true
			case fsx.PlacedEscapes, fsx.PlacedUnplaceable:
				continue
			}
			loc := reached.Location
			st, err := os.Lstat(loc)
			if err != nil {
				if absent(err) {
					continue
				}
				return true
			}
			if loc == location {
				return true
			}
			if !st.IsDir() {
				continue
			}
			if strings.HasPrefix(location, loc+sep) {
				return true
			}
			pending = append(pending, loc)
		}
	}
	for len(pending) > 0 {
		dir := pending[0]
		pending = pending[1:]
		if listed[dir] {
			continue
		}
		listed[dir] = true
		if stands(dir) {
			return true
		}
	}
	return false
}

// LiveRouteAliasCap is how many entries the live route walk examines under links to
// directories, in all, before it stops and reports itself capped. The same in the
// three SDKs.
const LiveRouteAliasCap = 1000

// RouteEntry is one name the route walk lists: its rootPath-relative POSIX spelling,
// the location it is served from, and, for a name that is itself a link, the link's
// own location (empty for a plain file).
type RouteEntry struct {
	Rel, Loc, Link string
}

// routeWalk is every markdown file the content root serves, rootPath-relative POSIX,
// sorted. Dot entries are skipped; `node_modules` and any letter case of the `.md`
// extension are kept, as the export keeps them. The content root is the location the
// containment walk gives it from the root, and a content root whose walk leaves the
// root lists nothing. Each directory is listed at its location, and a directory child
// is walked before it is listed, since entering it follows it: one the walk refuses,
// or that resolves outside the content root or into a private `.leji/` role,
// contributes nothing. A file child is its directory's location plus its listed name,
// kept by the listing's type with no call, since nothing is followed to reach it; any
// other kind of entry is skipped. A file child whose name Win32 reads as a device is
// walked too, and left out when the walk refuses it. What is left is a regular
// markdown file, kept, or a directory, walked in turn.
//
// The two scopes differ at a link entry. The export scope (live false) skips it and
// never follows it, as the export walk skips it. The live scope places it with
// ServedLocation, as the local server does, and reads what stands there without
// following anything: a regular file under a markdown name is listed under its own
// spelling, and a directory is walked under it unless its location is already one of
// the directories from the content root down, which ends every cycle. A link that
// cannot be placed or read is left out on its own. Under a directory reached through a
// link, every name the walk lists or enters is placed by its whole spelling from the
// content root, as the server places a request for it, so each refusal the server
// makes on that spelling (the link budget among them) is made here too. The live scope
// also lists the content root's `overview.md` only when the homepage route serves it.
// Every entry examined inside a directory reached through a link counts against
// LiveRouteAliasCap; an entry past the cap is not examined, and from then on the walk
// enters no further link to a directory, lists nothing further under one, still places
// and lists a link to a file, so it stays in the server's cache key, finishes the
// rest, and reports itself capped. So the walk is capped exactly when more entries
// than the cap stand under link descents, whatever order the directories list in.
// Names and metadata only; no file is opened.
func routeWalk(root string, m *manifest.Manifest, live bool) ([]RouteEntry, bool) {
	rootReal := fsx.GuardRoot(root)
	rootDir := fsx.StripSlash(m.RootPath)
	contentAbs := rootReal
	if rootDir != "" && rootDir != "." {
		contentAbs = filepath.Join(rootReal, filepath.FromSlash(rootDir))
	}
	contentReal, ok := fsx.ResolvedUnderRoot(rootReal, contentAbs)
	if !ok {
		return nil, false
	}
	var out []RouteEntry
	examined := 0
	capped := false
	isMarkdown := func(name string) bool { return strings.ToLower(filepath.Ext(name)) == ".md" }
	served := func(rel, loc string) bool {
		return !live || rel != OverviewRel || layout.WritableTarget(rootReal, loc, "").OK
	}
	// placed is where the server would serve the spelling rel from, judged as it judges
	// a request.
	placed := func(rel string) (string, int) {
		return ServedLocation(rootReal, contentReal, true, filepath.Join(contentReal, filepath.FromSlash(rel)))
	}
	// aliased marks a directory reached through a link, and ancestors holds the
	// location of each directory from the content root down to the one above dir.
	var walk func(rel, dir string, aliased bool, ancestors []string)
	walk = func(rel, dir string, aliased bool, ancestors []string) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return // a directory that cannot be listed contributes no names
		}
		descent := slices.Concat(ancestors, []string{dir})
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			if aliased {
				if examined == LiveRouteAliasCap {
					capped = true
					return
				}
				examined++
			}
			childRel := entry.Name()
			if rel != "" {
				childRel = rel + "/" + entry.Name()
			}
			childAbs := filepath.Join(dir, entry.Name())
			// A junction lists as an irregular entry; it is followed as a link, as the walk above follows it.
			// A directory is checked first, as there: it is walked as a directory whatever else it lists as.
			if !entry.IsDir() && entry.Type()&(fs.ModeSymlink|fs.ModeIrregular) != 0 {
				if !live {
					continue
				}
				// A link that cannot be placed or read, such as a dangling one, is left out.
				loc, refused := placed(childRel)
				if refused != 0 {
					continue
				}
				info, err := os.Lstat(loc)
				if err != nil {
					continue
				}
				if info.Mode().IsRegular() {
					if isMarkdown(entry.Name()) && served(childRel, loc) {
						out = append(out, RouteEntry{Rel: childRel, Loc: loc, Link: childAbs})
					}
				} else if info.IsDir() && !capped && !slices.Contains(descent, loc) {
					walk(childRel, loc, true, descent)
				}
			} else if aliased {
				// Under a link descent, a plain entry is placed by its whole spelling too.
				if !entry.IsDir() && !(entry.Type().IsRegular() && isMarkdown(entry.Name())) {
					continue
				}
				loc, refused := placed(childRel)
				if refused != 0 {
					continue
				}
				if entry.IsDir() {
					walk(childRel, loc, true, descent)
				} else {
					out = append(out, RouteEntry{Rel: childRel, Loc: loc})
				}
			} else if entry.IsDir() {
				loc, ok := fsx.ResolvedUnderRoot(rootReal, childAbs)
				if !ok || !strings.HasPrefix(loc, contentReal+string(filepath.Separator)) || !layout.ServablePath(rootReal, loc) {
					continue
				}
				walk(childRel, loc, false, descent)
			} else if entry.Type().IsRegular() && isMarkdown(entry.Name()) {
				// A plain entry can carry a name the walk refuses on Windows, one Win32 reads as a
				// device. Only such a name is walked, and the walk decides, so the list holds no
				// such name the server refuses. The name is read on its own, as a child of the
				// root: off Windows a directory above it may carry such a name too.
				if fsx.ReservedBeforeNormalizing(rootReal, filepath.Join(rootReal, entry.Name())) {
					if _, ok := fsx.ResolvedUnderRoot(rootReal, childAbs); !ok {
						continue
					}
				}
				if layout.ServablePath(rootReal, childAbs) && served(childRel, childAbs) {
					out = append(out, RouteEntry{Rel: childRel, Loc: childAbs})
				}
			}
		}
	}
	walk("", contentReal, false, nil)
	sort.Slice(out, func(i, j int) bool { return out[i].Rel < out[j].Rel })
	return out, capped
}

// routeRels is the spellings of a walk's entries, in the walk's order.
func routeRels(entries []RouteEntry) []string {
	var out []string
	for _, e := range entries {
		out = append(out, e.Rel)
	}
	return out
}

// WalkRouteFiles is the export's file set: the route walk with every link skipped,
// as the export walk skips it. The file set of the generated route list.
func WalkRouteFiles(root string, m *manifest.Manifest) []string {
	entries, _ := routeWalk(root, m, false)
	return routeRels(entries)
}

// WalkLiveRoutes is the local server's file set: the route walk with each link judged
// as the server judges it, and whether the walk reached LiveRouteAliasCap. The file
// set of the live route list and of the server's cache key.
func WalkLiveRoutes(root string, m *manifest.Manifest) ([]RouteEntry, bool) {
	return routeWalk(root, m, true)
}

// EnumerateRoutes is the route list an export carries and generation writes.
func EnumerateRoutes(root string, m *manifest.Manifest) []string {
	return withProfilesAndChrome(root, m, WalkRouteFiles(root, m))
}

// EnumerateLiveRoutes is the route list the local server answers, and false when the
// live walk reached LiveRouteAliasCap: a list cut short would refuse pages the server
// serves.
func EnumerateLiveRoutes(root string, m *manifest.Manifest) ([]string, bool) {
	entries, capped := WalkLiveRoutes(root, m)
	if capped {
		return nil, false
	}
	return withProfilesAndChrome(root, m, routeRels(entries)), true
}

// withProfilesAndChrome is a walked file set with the resolved profile pages the
// export writes after its walk (a bound profile reached through a symlink that leaves
// the content root is one) and the generated chrome pages served under the content
// root. Deduplicated and byte-ordered, so the three SDKs write the same list for the
// same tree.
func withProfilesAndChrome(root string, m *manifest.Manifest, walked []string) []string {
	chrome := []string{"_sidebar.md", "_manifest.md", NotFoundRel}
	if HasDecisionsPage(m) {
		chrome = append(chrome, DecisionsRel)
	}
	seen := map[string]bool{}
	var out []string
	for _, group := range [][]string{walked, ResolvedProfileRels(root, m), chrome} {
		for _, rel := range group {
			if !seen[rel] {
				seen[rel] = true
				out = append(out, rel)
			}
		}
	}
	sort.Strings(out)
	return out
}

// BuildRoutesJSON is the route list's bytes: `{"routes": [...]}`, two-space indent,
// trailing newline, each string through jsonenc so the escaping is Node's (never
// encoding/json, which escapes <, > and &). The layout is the one the index's
// ordered writer gives a string array.
func BuildRoutesJSON(routes []string) string {
	var b strings.Builder
	b.WriteString("{\n  \"routes\": ")
	if len(routes) == 0 {
		b.WriteString("[]")
	} else {
		b.WriteString("[\n")
		for i, rel := range routes {
			enc, _ := jsonenc.Marshal(rel)
			b.WriteString("    ")
			b.Write(enc)
			if i < len(routes)-1 {
				b.WriteByte(',')
			}
			b.WriteByte('\n')
		}
		b.WriteString("  ]")
	}
	b.WriteString("\n}\n")
	return b.String()
}

// scriptSafeJSON makes a JSON blob safe inside an HTML <script> by neutralizing a
// closing tag and the JS line terminators U+2028/U+2029. Input is jsonenc.Marshal
// output (no HTML escaping), matching the Node SDK's jsonForScript.
func scriptSafeJSON(b []byte) string {
	s := string(b)
	s = strings.ReplaceAll(s, "<", "\\u003c")
	s = strings.ReplaceAll(s, ">", "\\u003e")
	s = strings.ReplaceAll(s, "&", "\\u0026")
	s = strings.ReplaceAll(s, " ", "\\u2028")
	s = strings.ReplaceAll(s, " ", "\\u2029")
	return s
}

// docsifyConfigJSON serializes the Docsify config blob in the Node SDK's exact
// key order (JSON.stringify of the object literal), then script-escapes it.
// Appends the homepage viewer-path-missing warning to fnds when the configured
// homepage does not resolve. tones are the ones the context layer's primary derives, or nil;
// names are the ones the sidebar gives the categories.
func docsifyConfigJSON(root string, m *manifest.Manifest, nameHTML, base string, tones *themeTones, names CategoryNames, fnds *[]findings.Finding) (string, error) {
	var b bytes.Buffer
	writeStr := func(s string) error {
		enc, err := jsonenc.Marshal(s)
		if err != nil {
			return err
		}
		b.Write(enc)
		return nil
	}
	writeNullable := func(v string, ok bool) error {
		if ok {
			return writeStr(v)
		}
		b.WriteString("null")
		return nil
	}
	b.WriteString(`{"name":`)
	if err := writeStr(nameHTML); err != nil {
		return "", err
	}
	// Where the layer's markdown is mounted. Docsify's own key, so the boot script
	// configures the router from it rather than hardcoding a root: '/content/'
	// served, 'content/' exported (resolved against the page, so the tree hosts
	// under any subpath).
	b.WriteString(`,"basePath":`)
	if err := writeStr(base + "content/"); err != nil {
		return "", err
	}
	// Hash navigation for the logo/title link: #/ re-routes to the homepage
	// inside the SPA instead of a full page reload.
	b.WriteString(`,"nameLink":"#/"`)
	// Per-page classification badge (top-right chip): the boot script resolves
	// the current route against the served index using these.
	idxRel, idxOK := RelativeToRoot(manifest.EffectiveIndexPath(m), m.RootPath)
	b.WriteString(`,"lejiIndexRel":`)
	if err := writeNullable(idxRel, idxOK); err != nil {
		return "", err
	}
	bootRel, bootOK := RelativeToRoot(m.BootProfilePath, m.RootPath)
	b.WriteString(`,"lejiBootPath":`)
	if err := writeNullable(bootRel, bootOK); err != nil {
		return "", err
	}
	agentsRel, agentsOK := RelativeToRoot(manifest.EffectiveAgentProfilesPath(m), m.RootPath)
	b.WriteString(`,"lejiAgentsPrefix":`)
	if err := writeNullable(agentsRel, agentsOK); err != nil {
		return "", err
	}
	agentsLabel := defaultAgentsLabel
	if m.Viewer != nil && m.Viewer.AgentsLabel != "" {
		agentsLabel = m.Viewer.AgentsLabel
	}
	b.WriteString(`,"lejiAgentsLabel":`)
	if err := writeStr(agentsLabel); err != nil {
		return "", err
	}
	b.WriteString(`,"lejiCategories":{`)
	for i, c := range manifest.CategoryIDs {
		if i > 0 {
			b.WriteString(",")
		}
		if err := writeStr(c); err != nil {
			return "", err
		}
		b.WriteString(":")
		name, named := names[c]
		if !named {
			name = fixedCategoryName(m, c)
		}
		if err := writeStr(name); err != nil {
			return "", err
		}
	}
	b.WriteString("}")
	// The homepage is rootPath-relative; teams whose layer has a real landing
	// page point at it instead of the seeded overview.
	b.WriteString(`,"homepage":`)
	if err := writeStr(effectiveHomepage(root, m, fnds)); err != nil {
		return "", err
	}
	// After the homepage above, so the two warnings land in the Node SDK's order.
	theme := resolveThemeColor(m, fnds)
	b.WriteString(`,"themeColor":`)
	if err := writeStr(theme); err != nil {
		return "", err
	}
	// Mermaid node text, readable against the accent. Computed here because this
	// side resolves every accepted color form; the boot script's own hex-only
	// fallback covers viewer trees generated before this field. Leji's own key,
	// not one Docsify reads, hence the prefix.
	b.WriteString(`,"lejiMermaidTextColor":`)
	if err := writeStr(mermaidTextColor(theme)); err != nil {
		return "", err
	}
	// The derived tones the boot script's mermaid palette reads, present only when a
	// primary is set; the heading tone reaches the page through its CSS declaration
	// alone. Keys in the Node SDK's order.
	if tones != nil {
		for _, part := range []struct{ key, value string }{
			{`,"lejiTones":{"light":{"link":`, tones.lightLink},
			{`,"codeBg":`, tones.lightCodeBg},
			{`},"dark":{"link":`, tones.darkLink},
		} {
			b.WriteString(part.key)
			if err := writeStr(part.value); err != nil {
				return "", err
			}
		}
		b.WriteString("}}")
	}
	// Read by the boot script's powered-by plugin; false removes the mark.
	powered := !(m.Viewer != nil && m.Viewer.PoweredBy != nil && !*m.Viewer.PoweredBy)
	b.WriteString(`,"lejiPoweredBy":`)
	b.WriteString(strconv.FormatBool(powered))
	b.WriteString("}")
	return scriptSafeJSON(b.Bytes()), nil
}

// AssembleSidebar assembles the current sidebar for a layer entirely in memory:
// pins (with boot-pin replacement), pin-filtered groups, and the
// homepage-excluded reference tree. Used by generation and by the serve path,
// which rebuilds it per fetch so a long-running viewer never shows a deleted or
// moved document. With it, the names it gives the categories, so nothing reads a title a
// second time.
func AssembleSidebar(root string, m *manifest.Manifest, entries []indexgen.IndexEntry, fnds *[]findings.Finding) (string, CategoryNames) {
	governedPaths := map[string]bool{}
	for _, e := range entries {
		governedPaths[e.Path] = true
	}

	// Pinned pages: resolved to servable rels. A pin is a path string (label
	// derived) or `{ path, label }` (a curated label, emoji welcome). Missing or
	// out-of-root pins are surfaced, never silently dropped. Pinning the boot
	// profile replaces its default line, so its label is the team's to curate.
	var pins []SidebarEntry
	pinnedRootRel := map[string]bool{}
	isPrivate := fsx.PrivatePaths(root)
	bootPinned := false
	if m.Viewer != nil {
		for _, pin := range m.Viewer.Pins {
			pinPath := pin.Path
			// Pins are repo-relative canonically; a rootPath-relative pin under the
			// context root is accepted too (same tolerance as homepage/logo/favicon).
			// repoRel tracks where the file actually lives for reads and comparisons. Each
			// form is walked from the root before it is tested, so a pin linked out of the
			// root names no file.
			fileInside := func(repoPath string) bool {
				abs := filepath.Join(root, repoPath)
				return fsx.ResolvedWithinRoot(root, abs) && fsx.IsFile(abs)
			}
			rel, ok := RelativeToRoot(pinPath, m.RootPath)
			repoRel := pinPath
			if !ok || !fileInside(pinPath) {
				base := fsx.StripSlash(m.RootPath)
				alt := strings.TrimPrefix(fsx.StripSlash(pinPath), "./")
				altRepo := alt
				if base != "" && base != "." {
					altRepo = base + "/" + alt
				}
				if fileInside(altRepo) {
					rel = alt
					ok = true
					repoRel = altRepo
				} else {
					ok = false
				}
			}
			if !ok {
				*fnds = append(*fnds, findings.New("viewer-pin-missing", findings.Warning,
					`viewer.pins entry "`+pinPath+`" does not resolve to a markdown file under rootPath`, pinPath))
				continue
			}
			if repoRel == m.BootProfilePath {
				bootPinned = true
			}
			pinnedRootRel[rel] = true
			// A pin into leji's private folder is labelled as a page with no title is.
			title := pin.Label
			if title == "" && isPrivate(repoRel) {
				title = filenameLabel(rel)
			} else if title == "" {
				title = sidebarLabel(root, repoRel, rel, false)
			}
			pins = append(pins, SidebarEntry{Rel: rel, Title: title})
		}
	}

	// The generated Manifest page is always pinned as system chrome, ahead of the
	// user's own pins. Served via a dedicated route from the viewer dir under a
	// reserved underscore name (see newHandler / BuildViewer), so its rel is the
	// literal "_manifest.md" and it needs no on-disk existence check under the root.
	if !pinnedRootRel["_manifest.md"] {
		pins = append([]SidebarEntry{{Rel: "_manifest.md", Title: "📄 Manifest"}}, pins...)
		pinnedRootRel["_manifest.md"] = true
	}

	// A pin replaces the doc's default sidebar position: pinned docs render in
	// the top zone only, dropped from their group listing like the tree below.
	groups, pages := groupsAndPages(root, m, entries)
	for i := range groups {
		var kept []SidebarEntry
		for _, e := range groups[i].Entries {
			if !pinnedRootRel[e.Rel] {
				kept = append(kept, e)
			}
		}
		groups[i].Entries = kept
	}
	// The homepage already has a fixed entry point (the sidebar title links to it),
	// so like a pin it never re-lists in the reference tree.
	var discard []findings.Finding
	homepageRel := effectiveHomepage(root, m, &discard)
	var tree []TreeNode
	for _, n := range referenceTree(root, m, governedPaths) {
		if !pinnedRootRel[n.Rel] && n.Rel != homepageRel {
			tree = append(tree, n)
		}
	}
	return BuildSidebar(m, groups, tree, pins, bootPinned), sidebarNames(m, pages, pinnedRootRel)
}

// BuildIndexHTML is the SPA shell for one flavor of the chrome: the template with
// this layer's config baked in, every URL it emits written against base. The served
// flavor ("/") and the export flavor ("") come from this one function, so the export
// never gets its HTML rewritten after the fact. fnds collects the two resolution
// warnings (homepage, accent) in their established order; the export invocation
// discards them, having already reported the generation run's. names are the ones the
// generation's sidebar gave the categories.
func BuildIndexHTML(root string, m *manifest.Manifest, base string, names CategoryNames, fnds *[]findings.Finding) (string, error) {
	htmlBytes, err := assets.FS.ReadFile("templates/viewer/index.html")
	if err != nil {
		return "", err
	}
	// Display title: viewer.title override, else the context layer name.
	displayTitle := manifest.EffectiveViewerTitle(m)
	// The sidebar header. A configured brand logo renders as a centered block (the
	// wordmark IS the title, the way hand-built dashboards do it); the default Leji
	// mark renders small and inline beside the title text. Raw <img> HTML inside
	// `name` rather than Docsify's `logo` option (which prepends basePath /content/
	// and 404s). Title is HTML-escaped; the strict CSP (script-src 'self') kills handlers.
	var logo, favicon string
	if m.Viewer != nil {
		logo = m.Viewer.Logo
		favicon = m.Viewer.Favicon
	}
	logoURL := htmlEscape(resolveLogo(root, m.RootPath, logo, base))
	var nameHTML string
	if logo != "" {
		nameHTML = `<img src="` + logoURL + `" alt="` + htmlEscape(displayTitle) + `" style="max-width:180px;margin:10px auto;display:block;" />`
	} else {
		nameHTML = `<img src="` + logoURL + `" alt="" style="height:1.7rem;vertical-align:middle;margin-right:0.45rem" />` + htmlEscape(displayTitle)
	}
	// Favicon: a configured path is served from the content mount; unset falls back
	// to the vendored Leji mark.
	faviconURL := htmlEscape(defaultLogo(base))
	if favicon != "" {
		rel, ok := resolveViewerRel(root, m.RootPath, favicon)
		if !ok {
			rel = fsx.StripSlash(favicon)
		}
		faviconURL = htmlEscape(base + "content/" + rel)
	}
	var theme *manifest.Theme
	if m.Viewer != nil {
		theme = m.Viewer.Theme
	}
	// The tones a valid primary derives, or nil. The test is the accent resolver's
	// own (the Node SDK derives exactly when the resolved accent is the configured
	// value), so a primary it refuses derives nothing and the context layer keeps the
	// stylesheets' fixed tones. Computed here, ahead of the config that carries them,
	// because it raises no finding: the warnings below keep their shared order.
	var tones *themeTones
	if theme != nil && theme.Primary != nil && safeCSSColor.MatchString(*theme.Primary) {
		if t, ok := deriveTones(*theme.Primary); ok {
			tones = &t
		}
	}
	config, err := docsifyConfigJSON(root, m, nameHTML, base, tones, names, fnds)
	if err != nil {
		return "", err
	}
	// The authored link, measured on the light grounds this page paints, or the empty
	// string. The guard runs whatever scheme the page carries, so its finding is
	// raised even where the value it judges is then emitted nowhere. Resolved after
	// the config so the homepage, accent, and link warnings keep their shared order.
	var derived themeTones
	if tones != nil {
		derived = *tones
	}
	link := resolveThemeLink(theme, derived.lightCodeBg, fnds)
	// The scheme the layer names, which decides three of the substitutions below and
	// the shape of the tone declarations.
	appearance := resolveAppearance(theme)
	// Each scheme's declarations in one fixed order, single-spaced: the light link is
	// the authored one where it passed, else the derived one; the heading tone and the
	// code ground follow the primary either way. The authored link never reaches dark.
	// A context layer with no primary and no passing link declares nothing.
	declarations := func(entries ...[2]string) string {
		var parts []string
		for _, e := range entries {
			if e[1] != "" {
				parts = append(parts, e[0]+": "+e[1]+";")
			}
		}
		return strings.Join(parts, " ")
	}
	lightLink := link
	if lightLink == "" {
		lightLink = derived.lightLink
	}
	lightTones := declarations(
		[2]string{"--leji-link", lightLink},
		[2]string{"--leji-heading", derived.lightLink},
		[2]string{"--leji-code-bg", derived.lightCodeBg},
	)
	darkTones := declarations(
		[2]string{"--leji-link", derived.darkLink},
		[2]string{"--leji-heading", derived.darkLink},
	)
	toneBlock := func(scheme, body string) string {
		switch {
		case body == "":
			return ""
		case scheme == "":
			return ":root { " + body + " }"
		default:
			return "@media (prefers-color-scheme: " + scheme + ") { :root { " + body + " } }"
		}
	}
	// One block per scheme the page carries: both, each behind its media query, on a
	// page that follows the system; the one it names, unscoped, on a page stamped
	// light or dark. The page's own <style> loads after both stylesheets, so these
	// declarations win the cascade against the tokens declared there.
	var linkStyle string
	switch appearance {
	case "":
		var blocks []string
		for _, block := range []string{toneBlock("light", lightTones), toneBlock("dark", darkTones)} {
			if block != "" {
				blocks = append(blocks, block)
			}
		}
		linkStyle = strings.Join(blocks, " ")
	case "light":
		linkStyle = toneBlock("", lightTones)
	default:
		linkStyle = toneBlock("", darkTones)
	}
	// The stamp the boot script and the dark sheet read. An absent or `system` value
	// stamps nothing on the root element, so the page follows the reader's system.
	appearanceAttr := ""
	if appearance != "" {
		appearanceAttr = ` data-appearance="` + appearance + `"`
	}
	// Form controls, scrollbars, and the canvas the browser paints before any
	// stylesheet applies: the one scheme where the layer names one, both where it
	// leaves the choice to the reader's system.
	colorScheme := appearance
	if colorScheme == "" {
		colorScheme = "light dark"
	}
	// The dark half of the palette, linked rather than inlined, so one copy of the
	// rules serves both routes. The media attribute is what decides between them: the
	// dark media query where the reader's system chooses, `all` where the layer has
	// already chosen dark. A layer naming light links no sheet, which is what keeps
	// the dark rules off a page that must never take them.
	darkSheet := ""
	if appearance != "light" {
		media := "(prefers-color-scheme: dark)"
		if appearance == "dark" {
			media = "all"
		}
		darkSheet = "\n      <link rel=\"stylesheet\" href=\"assets/vue-dark.css\" media=\"" + media + "\" />"
	}
	// Mermaid is on unless explicitly disabled. When off, the scripts are omitted
	// and their assets not copied (~3MB smaller viewer).
	mermaidScripts := ""
	if mermaidEnabled(m) {
		mermaidScripts = "\n      <script src=\"assets/mermaid.min.js\"></script>" +
			"\n      <script src=\"assets/docsify-mermaid.js\"></script>"
	}
	// One pass over the template with a resolver map, never four sequential
	// replaces: a sequential pass re-scans what the previous one substituted, so a
	// manifest string like "{{DOCSIFY_CONFIG}}" in viewer.title or viewer.favicon
	// would be expanded a second time and break out of the element it landed in.
	substitutions := map[string]string{
		"LEJI_NAME_HTML":       htmlEscape(displayTitle),
		"FAVICON_URL":          faviconURL,
		"LEJI_APPEARANCE_ATTR": appearanceAttr,
		"LEJI_COLOR_SCHEME":    colorScheme,
		"LEJI_DARK_SHEET":      darkSheet,
		"LEJI_LINK_STYLE":      linkStyle,
		"DOCSIFY_CONFIG":       config,
		"MERMAID_SCRIPTS":      mermaidScripts,
	}
	return placeholderRe.ReplaceAllStringFunc(string(htmlBytes), func(whole string) string {
		if v, ok := substitutions[whole[2:len(whole)-2]]; ok {
			return v
		}
		return whole
	}), nil
}

// mermaidEnabled reports whether the layer keeps mermaid on (the default).
func mermaidEnabled(m *manifest.Manifest) bool {
	return m.Viewer == nil || m.Viewer.Mermaid == nil || *m.Viewer.Mermaid
}

// GenerateViewer writes index.html, _sidebar.md, and the vendored assets into the
// root `.leji/viewer/` role: a Docsify `index.html` and a `_sidebar.md` projected
// from the index. Presentation is non-normative; this is the reference projection
// of context-index.json into a browsable surface.
//
// ignoreContext is the invocation's notice state for the self-managed
// `.leji/.gitignore` (this run creates a role, so it ensures that file): a caller
// that has one passes it through, and a direct SDK call that passes none notices at
// most once for that call.
func GenerateViewer(root string, m *manifest.Manifest, ignoreContext ...*lejiignore.Context) (Result, error) {
	result, err := indexgen.GenerateIndex(root, m)
	if err != nil {
		return Result{}, err
	}
	// Don't project a viewer from a tree that can't be indexed cleanly: surface the
	// errors and write nothing, the same refusal WriteIndex makes.
	for _, f := range result.Findings {
		if f.Severity == findings.Error {
			return Result{Written: nil, Findings: result.Findings, Entries: 0,
				IndexEntries: []indexgen.IndexEntry{}}, nil
		}
	}
	// Non-nil even when the layer governs nothing: this slice is also the snapshot a
	// caller hands the local server, where nil is the "I have no snapshot" signal (the
	// reference's `undefined`). A successful generation over an empty layer projected an
	// answer, and that answer is zero entries, not the absence of one.
	entries := []indexgen.IndexEntry{}
	if result.Index != nil && result.Index.Entries != nil {
		entries = result.Index.Entries
	}
	var findingsEarly []findings.Finding

	// The sidebar first, since the page takes its category names; the page's warnings are
	// still reported ahead of the sidebar's.
	var sidebarFindings []findings.Finding
	sidebar, categoryNames := AssembleSidebar(root, m, entries, &sidebarFindings)
	// The served flavor: the chrome under `.leji/viewer/` is never export-flavored.
	page, err := BuildIndexHTML(root, m, servedBase, categoryNames, &findingsEarly)
	if err != nil {
		return Result{}, err
	}
	findingsEarly = append(findingsEarly, sidebarFindings...)

	rootDir := fsx.StripSlash(m.RootPath)
	if rootDir == "" {
		rootDir = "."
	}
	rootAbs, err := fsx.Absolute(root)
	if err != nil {
		return Result{}, err
	}

	var written []string
	files := []struct {
		name    string
		content []byte
	}{
		{"index.html", []byte(page)},
		{"_sidebar.md", []byte(sidebar)},
	}

	// Copy every vendored asset so nothing loads from a remote CDN. The provenance
	// note is documentation, never shipped.
	assetEntries, err := assets.FS.ReadDir("templates/viewer/assets")
	if err != nil {
		return Result{}, err
	}
	for _, e := range assetEntries {
		if e.IsDir() || e.Name() == "PROVENANCE.txt" || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		// Mermaid off omits its two scripts from the page and their assets here (~3MB).
		if !mermaidEnabled(m) && mermaidAssets[e.Name()] {
			continue
		}
		content, err := assets.FS.ReadFile("templates/viewer/assets/" + e.Name())
		if err != nil {
			return Result{}, err
		}
		files = append(files, struct {
			name    string
			content []byte
		}{"assets/" + e.Name(), content})
	}
	findingList := append([]findings.Finding{}, result.Findings...)
	findingList = append(findingList, findingsEarly...)

	// Check-before-act: the generation target (the `.leji/viewer/` role) is
	// realpath-resolved and validated BEFORE a single byte is written. A `.leji/viewer`
	// that resolves into a DIFFERENT private role (`.leji/work/`, `.leji/mounts/`, a
	// future role), out of the repository altogether, or to any other place inside it, is
	// refused here, so a symlinked viewer can never be written through into the trust
	// domain, out of the tree, or over the repository's own files; only its own directory
	// passes, by its own path. Unresolvable (permission/I/O error, not mere absence) fails
	// the check rather than being rebuilt lexically. The target is walked from the resolved
	// root; a walk that leaves the root or cannot settle has no location, and the guarded
	// write, handed the same root and the same path, says which of the two it was, its
	// operation never running.
	resolvedRoot := fsx.GuardRoot(rootAbs)
	viewerCandidate := layout.Abs(resolvedRoot, layout.ViewerRel)
	viewerTarget, located := fsx.ResolvedUnderRoot(resolvedRoot, viewerCandidate)
	var verdict layout.TargetVerdict
	if located {
		verdict = layout.WritableTarget(resolvedRoot, viewerTarget, layout.ViewerRel)
	} else {
		verdict, _ = fsx.GuardedWrite(resolvedRoot, viewerCandidate, layout.ViewerRel, func(string) error { return nil })
	}
	if !located || !verdict.OK || viewerTarget != viewerCandidate {
		message := "refusing to generate the viewer: " + layout.ViewerRel + "/ resolves into " +
			layout.LejiDir + "/" + verdict.Role + " (private); remove the symlink"
		switch {
		case verdict.OutsideRoot:
			message = "refusing to generate the viewer: " + layout.ViewerRel +
				"/ resolves outside the repository; remove the symlink"
		case !located:
			message = "refusing to generate the viewer: " + layout.ViewerRel +
				"/ cannot be resolved (permission or I/O error); remove the symlink"
		case verdict.OK:
			message = "refusing to generate the viewer: " + layout.ViewerRel +
				"/ resolves outside " + layout.ViewerRel + "/; remove the symlink"
		}
		findingList = append(findingList, findings.New("viewer-target-refused", findings.Error, message, layout.ViewerRel))
		return Result{Written: written, Findings: findingList, Entries: 0,
			IndexEntries: []indexgen.IndexEntry{}}, nil
	}

	// The chrome's role in the unified root `.leji/` (gitignored): outside the context
	// root whatever rootPath is, so it never collides with the user's own files and
	// never rides a content walk. Every write goes back through the chokepoint with the
	// viewer's own role and directory, so each file is judged on its RESOLVED path
	// immediately before it is written and lands there: the role was validated as a whole
	// above, and this keeps a symlink planted inside the tree from redirecting a single
	// file elsewhere, to the repository's own files included.
	viewerDir := layout.ViewerRel
	writeViewerFile := func(rel string, content []byte) error {
		abs := filepath.Join(resolvedRoot, filepath.FromSlash(rel))
		verdict, err := fsx.WriteFileGuarded(resolvedRoot, abs, layout.ViewerRel, content,
			fsx.WriteOptions{Within: viewerCandidate})
		if err != nil {
			return err
		}
		if !verdict.OK {
			findingList = append(findingList, findings.New("artifact-parse", findings.Error,
				"viewer path "+rel+" resolves outside "+layout.ViewerRel+"/", rel))
			return nil
		}
		written = append(written, rel)
		return nil
	}
	for _, f := range files {
		if err := writeViewerFile(viewerDir+"/"+f.name, f.content); err != nil {
			return Result{}, err
		}
	}

	// The role now exists, so the tool ignores its own tree from inside: a layer
	// whose root .gitignore never carried the `.leji/` line is clean after this run.
	// A refusal is an error finding like any other refused write here.
	ignored, err := lejiignore.EnsureFile(resolvedRoot, lejiignore.From(ignoreContext...))
	if err != nil {
		return Result{}, err
	}
	if ignored == lejiignore.Refused {
		findingList = append(findingList, findings.New("viewer-target-refused", findings.Error,
			"refusing to write "+layout.LejiIgnoreRel+": it does not resolve to a regular file inside "+
				layout.LejiDir+"/; remove the symlink", layout.LejiIgnoreRel))
	}

	// The overview/home page is user-owned content (not chrome): seeded once, never
	// written again. The layer map is rendered between its markers when the page is
	// read (by the local server and by the export), so a reindex that changes the
	// document counts leaves this file exactly as its author last saved it. If the
	// markers are gone there is nowhere to render the map, which is a warning.
	//
	// Check-before-act: overview.md is content: its target must resolve WITHIN
	// the layer root AND never into a private `.leji/` role. It is judged on the
	// RESOLVED path (no `.leji/` role of its own) BEFORE anything is read or written,
	// so an overview.md symlinked into `.leji/work/` or `.leji/mounts/` is refused
	// before the seed writes through it or the page is read, and the seed itself then
	// lands via the guarded-write chokepoint on that path.
	overviewRel := OverviewRel
	if rootDir != "." {
		overviewRel = rootDir + "/" + OverviewRel
	}
	overviewAbs := filepath.Join(resolvedRoot, overviewRel)
	overviewResolved, contained := fsx.ResolvedUnderRoot(resolvedRoot, overviewAbs)
	overviewVerdict := layout.TargetVerdict{}
	if contained {
		overviewVerdict = layout.WritableTarget(resolvedRoot, overviewResolved, "")
	}
	overviewRead, err := fsx.VerifiedTargetRead(resolvedRoot, overviewAbs, "")
	if err != nil {
		return Result{}, err
	}
	switch {
	case !contained:
		findingList = append(findingList, findings.New("artifact-parse", findings.Error,
			"overview.md resolves outside the layer root", overviewRel))
	case !overviewVerdict.OK:
		findingList = append(findingList, findings.New("viewer-target-refused", findings.Error,
			"refusing to write overview.md: it resolves into "+layout.LejiDir+"/"+overviewVerdict.Role+
				" (private); remove the symlink", overviewRel))
	case overviewRead.Status == fsx.ReadRefused:
		// A standing entry that cannot be verified as a regular file inside the layer:
		// the page is neither seeded through it nor read from a path that could redirect.
		findingList = append(findingList, findings.New("viewer-target-refused", findings.Error,
			"refusing to write overview.md: it does not resolve to a regular file inside the repository; "+
				"remove the symlink", overviewRel))
	case overviewRead.Status == fsx.ReadAbsent:
		seeded, err := fsx.WriteFileGuarded(resolvedRoot, overviewAbs, "",
			[]byte(buildOverviewSeed(m)), fsx.WriteOptions{})
		if err != nil {
			return Result{}, err
		}
		if seeded.OK {
			written = append(written, overviewRel)
		}
	default:
		// A standing page is READ and not written: the only thing generation decides
		// here is whether the map has a place to be rendered into. The bytes come from
		// the verified descriptor rather than from a second read by pathname, so the
		// page the guards judged is the page the answer is about.
		if _, markersFound := RenderOverview(DecodeUTF8(overviewRead.Bytes), m, entries); !markersFound {
			findingList = append(findingList, findings.New("overview-markers-missing", findings.Warning,
				"overview.md has no generated-map markers; the map is not rendered", overviewRel))
		}
	}

	// The Manifest page: generated chrome, exactly like _sidebar.md. Written into the
	// gitignored viewer dir under a reserved underscore name (collision-free with the
	// user's own files) and served via a dedicated content route (never a committed
	// file at the context root, so no diff churn). Regenerated every run; pinned.
	manifestStatuses, _ := mounts.MountStatus(root, m, mounts.StatusOptions{})
	if err := writeViewerFile(viewerDir+"/_manifest.md", []byte(buildManifestPage(m, manifestStatuses))); err != nil {
		return Result{}, err
	}

	// The Decisions page: the same generated chrome, for a layer that declares a
	// decisions category. Built from the records the validator scans, so it lists
	// exactly what the layer governs and nothing has to be maintained by hand.
	if HasDecisionsPage(m) {
		page := buildDecisionsPage(m, layer.ScanDecisionRecords(root, m))
		if err := writeViewerFile(viewerDir+"/"+DecisionsRel, []byte(page)); err != nil {
			return Result{}, err
		}
	}

	// The route list and the not-found page: the same generated chrome, written last
	// so the walk sees the overview this run may have just seeded.
	if err := writeViewerFile(viewerDir+"/"+RoutesRel, []byte(BuildRoutesJSON(EnumerateRoutes(root, m)))); err != nil {
		return Result{}, err
	}
	if err := writeViewerFile(viewerDir+"/"+NotFoundRel, []byte(notFoundPage)); err != nil {
		return Result{}, err
	}

	return Result{Written: written, Findings: findingList, Entries: len(entries),
		IndexEntries: entries, CategoryNames: categoryNames}, nil
}

// ActiveExtensions are the extensions a browser would run as an active,
// same-origin document. Under `/content/` they are served as text/plain instead
// of their active type, and they are left out of the static export entirely:
// everything under the content mount is layer material, and layer material is
// read, never executed.
//
// `.svg` is deliberately NOT here. It stays a first-class asset (viewer.logo and
// viewer.favicon may point at one under the context root) because the inertness
// comes from the policy, not the content type: every /content/ response carries
// the cspContent sandbox below, so an SVG navigated to or framed lands in an
// opaque origin with scripting off, and an SVG loaded as an <img> never runs
// script whatever its type.
var ActiveExtensions = map[string]bool{
	".html":  true,
	".htm":   true,
	".js":    true,
	".mjs":   true,
	".xhtml": true,
}
