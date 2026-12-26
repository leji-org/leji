package export

// The overview's map and the label at the top of a page name a category as the sidebar of
// the same run does. Mirrors packages/sdk/test/category-names.test.ts, test for test.

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/serve"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
)

// namedPage is one category index file: its text above the list, and the entries it lists.
type namedPage struct {
	category, file, head string
	lists                []string
}

func domainPage(file, head string, lists ...string) namedPage {
	return namedPage{"domain", file, head, lists}
}

func systemPage(file, head string, lists ...string) namedPage {
	return namedPage{"system", file, head, lists}
}

func putPage(t *testing.T, dir string, page namedPage) {
	t.Helper()
	text := page.head + "\n\n```leji-index\n"
	for _, entry := range page.lists {
		text += "- path: docs/" + entry + "\n"
	}
	writeUnder(t, dir, "docs/context/"+page.file, text+"```\n")
}

// namedLayer is a layer holding pages and every document they list, with viewerConfig, when
// not empty, as the `viewer` of its manifest.
func namedLayer(t *testing.T, viewerConfig string, pages ...namedPage) string {
	t.Helper()
	dir := t.TempDir()
	categories := map[string]map[string][]string{}
	writeUnder(t, dir, "docs/boot.md", "# Boot\n")
	for _, page := range pages {
		putPage(t, dir, page)
		if categories[page.category] == nil {
			categories[page.category] = map[string][]string{}
		}
		categories[page.category]["indexes"] = append(categories[page.category]["indexes"], "docs/context/"+page.file)
		for _, entry := range page.lists {
			if strings.HasSuffix(entry, ".md") {
				writeUnder(t, dir, "docs/"+entry, "# "+entry+"\n")
			}
		}
	}
	m := map[string]any{
		"leji": "1.0", "name": "names", "rootPath": "docs/", "bootProfilePath": "docs/boot.md",
		"categories": categories, "owners": map[string]any{"primary": map[string]any{"name": "Ada"}},
	}
	putManifest(t, dir, m, viewerConfig)
	return dir
}

func putManifest(t *testing.T, dir string, m map[string]any, viewerConfig string) {
	t.Helper()
	if viewerConfig != "" {
		m["viewer"] = json.RawMessage(viewerConfig)
	}
	text, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	writeUnder(t, dir, "leji.json", string(text))
}

func readUnder(t *testing.T, dir, rel string) string {
	t.Helper()
	text, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}

var (
	categoryNodeRe = regexp.MustCompile(`(?m)^  cat_(\w+)\["(.*)"\]$`)
	pageConfigRe   = regexp.MustCompile(`(?s)<script id="leji-docsify-config" type="application/json">(.*?)</script>`)
)

// mapNames is the text of each category's node, by category id.
func mapNames(overview string) map[string]string {
	names := map[string]string{}
	for _, m := range categoryNodeRe.FindAllStringSubmatch(overview, -1) {
		names[m[1]] = m[2]
	}
	return names
}

// labelNames are the names the page's script reads for its label, by category id.
func labelNames(t *testing.T, html string) map[string]string {
	t.Helper()
	found := pageConfigRe.FindStringSubmatch(html)
	if found == nil {
		t.Fatal("the page carries no config")
	}
	var config struct{ LejiCategories map[string]string }
	if err := json.Unmarshal([]byte(found[1]), &config); err != nil {
		t.Fatal(err)
	}
	return config.LejiCategories
}

// namedExport is the export of a layer: its sidebar, its overview and its page.
type namedExport struct{ sidebar, overview, html string }

func exportNamed(t *testing.T, dir string) namedExport {
	t.Helper()
	res, err := BuildViewer(dir, manifestOf(t, dir), "site", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Wrote {
		t.Fatalf("nothing exported: %v", res.Findings)
	}
	return namedExport{
		sidebar:  readUnder(t, dir, "site/content/_sidebar.md"),
		overview: readUnder(t, dir, "site/content/overview.md"),
		html:     readUnder(t, dir, "site/index.html"),
	}
}

func wantNames(t *testing.T, what string, got, want map[string]string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s: %q, want %q", what, got, want)
	}
}

// todayWith is the fixed name of each category, with changed over them.
func todayWith(changed map[string]string) map[string]string {
	names := map[string]string{
		"domain": "📖 Domain", "system": "⚙️ System", "practice": "🛠️ Practice",
		"governance": "🛡️ Governance", "decisions": "🧭 Decisions",
	}
	for category, name := range changed {
		names[category] = name
	}
	return names
}

func TestCategoryNames(t *testing.T) {
	type names = map[string]string
	for _, c := range []struct {
		name   string
		pages  []namedPage
		viewer string
		// nodes are the map's nodes; labels the page labels that are not today's names.
		nodes, labels names
		// nowhere is text the sidebar, the map and the page must not hold.
		nowhere string
	}{
		{
			name:   "one index page gives its heading, emoji included",
			pages:  []namedPage{domainPage("domain.md", "# 📦 Product", "a.md", "b.md", "c.md")},
			nodes:  names{"domain": "📦 Product · 3 docs"},
			labels: names{"domain": "📦 Product"},
		},
		{
			name:   "an emoji of several code points stays whole",
			pages:  []namedPage{domainPage("domain.md", "# 👩🏽‍🚀 Crew ⚙️", "a.md")},
			nodes:  names{"domain": "👩🏽‍🚀 Crew ⚙️ · 1 doc"},
			labels: names{"domain": "👩🏽‍🚀 Crew ⚙️"},
		},
		{
			name:    "a frontmatter title wins over the heading",
			pages:   []namedPage{domainPage("domain.md", "---\ntitle: \"  Platform  \"\n---\n\n# Product", "a.md")},
			nodes:   names{"domain": "Platform · 1 doc"},
			labels:  names{"domain": "Platform"},
			nowhere: "Product",
		},
		{
			name:   "an index page with neither gives its file name",
			pages:  []namedPage{domainPage("our-domain.md", "Prose alone.", "a.md")},
			nodes:  names{"domain": "our domain · 1 doc"},
			labels: names{"domain": "our domain"},
		},
		{
			name:  "several labels keep the fixed name",
			pages: []namedPage{domainPage("one.md", "# Product", "a.md"), domainPage("two.md", "# Sales", "b.md")},
			nodes: names{"domain": "📖 Domain · 2 docs"},
		},
		{
			name:   "several index pages with one label share it",
			pages:  []namedPage{domainPage("one.md", "# Product", "a.md"), domainPage("two.md", "# Product", "b.md")},
			nodes:  names{"domain": "Product · 2 docs"},
			labels: names{"domain": "Product"},
		},
		{
			name:   "two categories with one label are two nodes with their own counts",
			pages:  []namedPage{domainPage("one.md", "# Product", "a.md"), systemPage("two.md", "# Product", "b.md", "c.md")},
			nodes:  names{"domain": "Product · 1 doc", "system": "Product · 2 docs"},
			labels: names{"domain": "Product", "system": "Product"},
		},
		{
			name:   "an emoji set for the category keeps the fixed name with it",
			pages:  []namedPage{domainPage("domain.md", "# 📦 Product", "a.md"), systemPage("system.md", "# Platform", "b.md")},
			viewer: `{"categoryEmojis": {"domain": "💼"}}`,
			nodes:  names{"domain": "💼 Domain · 1 doc", "system": "Platform · 1 doc"},
			labels: names{"domain": "💼 Domain", "system": "Platform"},
		},
		{
			name:   "an empty emoji is a set one",
			pages:  []namedPage{domainPage("domain.md", "# 📦 Product", "a.md")},
			viewer: `{"categoryEmojis": {"domain": ""}}`,
			nodes:  names{"domain": " Domain · 1 doc"},
			labels: names{"domain": " Domain"},
		},
		{
			name:    "an index page whose documents another page wins gives nothing",
			pages:   []namedPage{domainPage("one.md", "# Product", "x/a.md"), domainPage("two.md", "# Shadowed", "x/")},
			nodes:   names{"domain": "Product · 1 doc"},
			labels:  names{"domain": "Product"},
			nowhere: "Shadowed",
		},
		{
			name:    "a category whose only document is pinned keeps the fixed name",
			pages:   []namedPage{domainPage("domain.md", "# Withdrawn", "a.md"), systemPage("system.md", "# Platform", "b.md")},
			viewer:  `{"pins": ["docs/a.md"]}`,
			nodes:   names{"domain": "📖 Domain · 1 doc", "system": "Platform · 1 doc"},
			labels:  names{"system": "Platform"},
			nowhere: "Withdrawn",
		},
		{
			name:    "an index page whose documents are all pinned does not count",
			pages:   []namedPage{domainPage("one.md", "# Product", "a.md", "b.md"), domainPage("two.md", "# Withdrawn", "c.md")},
			viewer:  `{"pins": ["docs/b.md", "docs/c.md"]}`,
			nodes:   names{"domain": "Product · 3 docs"},
			labels:  names{"domain": "Product"},
			nowhere: "Withdrawn",
		},
		{
			name: "a group another category keeps in print does not count for this one",
			pages: []namedPage{
				domainPage("one.md", "# Product", "a.md"),
				domainPage("two.md", "# Sales", "b.md"),
				systemPage("three.md", "# Sales", "c.md"),
			},
			viewer: `{"pins": ["docs/b.md"]}`,
			nodes:  names{"domain": "Product · 2 docs", "system": "Sales · 1 doc"},
			labels: names{"domain": "Product", "system": "Sales"},
		},
		{
			name:   "what breaks a diagram is taken out of the map alone",
			pages:  []namedPage{domainPage("domain.md", "# The \"core\" (EU) [beta] {x} a|b `c`", "a.md")},
			nodes:  names{"domain": "The #quot;core#quot; EU beta x a b c · 1 doc"},
			labels: names{"domain": "The \"core\" (EU) [beta] {x} a|b `c`"},
		},
		{
			name:   "what a diagram reads as an icon is text in the map",
			pages:  []namedPage{domainPage("domain.md", "# fa:fa-user Users", "a.md")},
			nodes:  names{"domain": "fa:\u2060fa-user Users · 1 doc"},
			labels: names{"domain": "fa:fa-user Users"},
		},
		{
			name:   "a name with nothing left for the map gives the fixed one there",
			pages:  []namedPage{domainPage("domain.md", "# ()", "a.md"), systemPage("system.md", "# ?", "b.md")},
			nodes:  names{"domain": "📖 Domain · 1 doc", "system": "⚙️ System · 1 doc"},
			labels: names{"domain": "()", "system": "?"},
		},
		{
			name:   "a title of several lines is one line in the map",
			pages:  []namedPage{domainPage("domain.md", "---\ntitle: \"One\\n```\\nTwo\"\n---", "a.md")},
			nodes:  names{"domain": "One Two · 1 doc"},
			labels: names{"domain": "One\n```\nTwo"},
		},
		{
			name:    "a closing script tag stays inside the config",
			pages:   []namedPage{domainPage("domain.md", "# </script><script>alert(1)</script>", "a.md")},
			nodes:   names{"domain": "/script script alert 1 /script · 1 doc"},
			labels:  names{"domain": "</script><script>alert(1)</script>"},
			nowhere: "<script>alert",
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := namedLayer(t, c.viewer, c.pages...)
			out := exportNamed(t, dir)
			wantNames(t, "the map", mapNames(out.overview), c.nodes)
			wantNames(t, "the exported page", labelNames(t, out.html), todayWith(c.labels))
			wantNames(t, "the served page", labelNames(t, readUnder(t, dir, ".leji/viewer/index.html")), todayWith(c.labels))
			if c.nowhere != "" && strings.Contains(out.sidebar+out.overview+out.html, c.nowhere) {
				t.Errorf("the export holds %q", c.nowhere)
			}
			// The Manifest page describes leji.json, whose categories have fixed names.
			page := readUnder(t, dir, ".leji/viewer/_manifest.md")
			if !regexp.MustCompile(`\*\*Declared index files:\*\* Domain \d`).MatchString(page) {
				t.Errorf("the Manifest page changed:\n%s", page)
			}
		})
	}
}

func TestCategoryNamesALayerWrittenBy153KeepsItsNames(t *testing.T) {
	for _, name := range []string{"init", "init-solo", "adopt"} {
		for _, viewerConfig := range []string{"", `{"categoryEmojis": {"domain": "💼", "system": ""}}`} {
			t.Run(name+" "+viewerConfig, func(t *testing.T) {
				dir := t.TempDir()
				source := filepath.Join("..", "..", "..", "..", "..", "fixtures", "scaffold-1.5.3", name)
				if err := os.CopyFS(dir, os.DirFS(source)); err != nil {
					t.Fatal(err)
				}
				var m map[string]any
				if err := json.Unmarshal([]byte(readUnder(t, dir, "leji.json")), &m); err != nil {
					t.Fatal(err)
				}
				putManifest(t, dir, m, viewerConfig)
				out := exportNamed(t, dir)
				want := todayWith(nil)
				if viewerConfig != "" {
					want = todayWith(map[string]string{"domain": "💼 Domain", "system": " System"})
				}
				wantNames(t, "the exported page", labelNames(t, out.html), want)
				nodes := mapNames(out.overview)
				if len(nodes) == 0 {
					t.Fatal("the map has no nodes")
				}
				for category, text := range nodes {
					if !strings.HasPrefix(text, want[category]+" · ") {
						t.Errorf("%s is %q", category, text)
					}
				}
			})
		}
	}
}

func generateNamed(t *testing.T, dir string) viewer.Result {
	t.Helper()
	res, err := viewer.GenerateViewer(dir, manifestOf(t, dir))
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func TestCategoryNamesTheOverviewRenderedWithoutNamesHasTheFixedOnes(t *testing.T) {
	dir := namedLayer(t, "", domainPage("domain.md", "# Product", "a.md"))
	res := generateNamed(t, dir)
	wantNames(t, "the result", res.CategoryNames, map[string]string{"domain": "Product"})
	source, m := readUnder(t, dir, "docs/overview.md"), manifestOf(t, dir)
	fixed, _ := viewer.RenderOverview(source, m, res.IndexEntries)
	wantNames(t, "without names", mapNames(fixed), map[string]string{"domain": "📖 Domain · 1 doc"})
	named, _ := viewer.RenderOverview(source, m, res.IndexEntries, res.CategoryNames)
	wantNames(t, "with names", mapNames(named), map[string]string{"domain": "Product · 1 doc"})
}

// bareEntities are the HTML entities that need no semicolon.
const bareEntities = "AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml " +
	"GT Iacute Icirc Igrave Iuml LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG " +
	"THORN Uacute Ucirc Ugrave Uuml Yacute aacute acirc acute aelig agrave amp aring atilde " +
	"auml brvbar ccedil cedil cent copy curren deg divide eacute ecirc egrave eth euml frac12 " +
	"frac14 frac34 gt iacute icirc iexcl igrave iquest iuml laquo lt macr micro middot nbsp not " +
	"ntilde oacute ocirc ograve ordf ordm oslash otilde ouml para plusmn pound quot raquo reg " +
	"sect shy sup1 sup2 sup3 szlig thorn times uacute ucirc ugrave uml uuml yacute yen yuml"

func TestCategoryNamesTheMapHoldsNoNotationOfADiagramOnlyItsCharacters(t *testing.T) {
	dir := namedLayer(t, "", domainPage("domain.md", "# Product", "a.md"))
	res := generateNamed(t, dir)
	source, m := readUnder(t, dir, "docs/overview.md"), manifestOf(t, dir)
	node := func(title string) string {
		text, _ := viewer.RenderOverview(source, m, res.IndexEntries, viewer.CategoryNames{"domain": title})
		return mapNames(text)["domain"]
	}
	// Titles with what docsify or mermaid reads in a label, and the text of their nodes,
	// where `|` stands for the character that keeps it from being read.
	for _, c := range []struct{ what, title, text string }{
		{"an icon", "Our fa:fa-user, fab:fa-git", "Our fa:|fa-user, fab:|fa-git"},
		{"an icon in an icon", "fas:fa-fa:fa-car", "fas:|fa-fa:|fa-car"},
		{"a formula", "Cost $$x$$", "Cost $|$|x$|$|"},
		{"a formula in brackets", "$$(x)$$", "$|$| x $|$|"},
		{"a typed line break", "C:\\new\\names", "C:\\|new\\|names"},
		{"an entity of its own", "#quot; #60;b \"c\"", "#|quot; #|60;b #quot;c#quot;"},
		{"an HTML entity", "&lt;i &#60 &#x3c", "&|lt;i &|#60 &|#x3c"},
		{"an HTML entity with no semicolon", "Wine&parade", "Wine&|parade"},
		{"the marks of an entity", "ﬂ°lt¶ß", "ﬂ|°lt¶|ß"},
		{"a comment after a line separator", "a\u2028 %% b", "a\u2028 %|% b"},
		{"a style line", "style guide:\"x\"", "sty|le guide:#quot;x#quot;"},
		{"a class line", "classDef style a:b#c;", "class|Def sty|le a:b#|c;"},
		{"a direction line", "Our direction (LR)", "Our d|irection LR"},
		{"another kind of diagram", "C4Container notes", "C4|Container notes"},
		{"a placeholder for a backtick", "@DOCSIFY_QM@Lead", "@|DOCSIFY_QM@Lead"},
		{"two placeholders for a backtick in one", "@DOCSIFY_QM@DOCSIFY_QM@", "@|DOCSIFY_QM@|DOCSIFY_QM@"},
		{"a placeholder for a colon", "Team fa__colon__fa-bomb", "Team fa__|colon__fa-bomb"},
		{"three placeholders for a colon in one", "__colon__colon__colon__", "__|colon__|colon__|colon__"},
		{"a placeholder for a colon that a colon completes", "a__colon:b __colon_:", "a__|colon:b __|colon_:"},
		{"a placeholder in a style line", "style x__colon__\"a\"", "style x__|colon__#quot;a#quot;"},
		{"a placeholder at another notation", "fa:fa-x__colon__$$y$$", "fa:|fa-x__|colon__$|$|y$|$|"},
		{"part of a placeholder alone", "__colon_ _colon__ __Colon__ @DOCSIFY_QM", "__colon_ _colon__ __Colon__ @DOCSIFY_QM"},
		{"nothing", "📦 R&D, Q&A, US$$ 5, C#; 50 %% off", "📦 R&D, Q&A, US$$ 5, C#; 50 %% off"},
		{"the words of a notation alone", "Style: directions, fa-user, C4", "Style: directions, fa-user, C4"},
	} {
		if got, want := node(c.title), strings.ReplaceAll(c.text, "|", "\u2060")+" · 1 doc"; got != want {
			t.Errorf("%s: %q, want %q", c.what, got, want)
		}
	}
	for _, entity := range strings.Split(bareEntities, " ") {
		if got, want := node("a&"+entity+"b"), "a&\u2060"+entity+"b · 1 doc"; got != want {
			t.Errorf("%q, want %q", got, want)
		}
	}
}

func TestCategoryNamesATitleEditedWhileAnExportRunsChangesNothingInIt(t *testing.T) {
	page := domainPage("domain.md", "# Product", "a.md")
	dir := namedLayer(t, "", page)
	// The edit lands between the generation and the export's own map and page.
	edits := 0
	testHookAfterEnumerate = func() {
		edits++
		platform := page
		platform.head = "# Platform"
		putPage(t, dir, platform)
	}
	t.Cleanup(func() { testHookAfterEnumerate = nil })
	out := exportNamed(t, dir)
	testHookAfterEnumerate = nil
	if edits != 1 {
		t.Fatalf("the title was edited %d times during the export", edits)
	}
	if !strings.Contains(out.sidebar, "**Product**") {
		t.Errorf("the sidebar changed:\n%s", out.sidebar)
	}
	wantNames(t, "the map", mapNames(out.overview), map[string]string{"domain": "Product · 1 doc"})
	wantNames(t, "the page", labelNames(t, out.html), todayWith(map[string]string{"domain": "Product"}))
	wantNames(t, "the next export", mapNames(exportNamed(t, dir).overview), map[string]string{"domain": "Platform · 1 doc"})
}

// serveNamed serves dir and answers a reader of its content files.
func serveNamed(t *testing.T, dir string, opts ...serve.Options) func(rel string) string {
	t.Helper()
	ln, srv, err := serve.Serve(dir, 0, "docs/", nil, opts...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })
	go func() { _ = srv.Serve(ln) }()
	return func(rel string) string {
		t.Helper()
		res, err := http.Get("http://" + ln.Addr().String() + "/content/" + rel)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: status %d (%v)", rel, res.StatusCode, err)
		}
		return string(body)
	}
}

func TestCategoryNamesTheRunningViewerFollowsAnEditedTitleAndTheLastGoodMap(t *testing.T) {
	page := domainPage("domain.md", "# Product", "a.md")
	dir := namedLayer(t, "", page)
	generateNamed(t, dir)
	get := serveNamed(t, dir)
	wantMap := func(what, want string) {
		t.Helper()
		wantNames(t, what, mapNames(get("overview.md")), map[string]string{"domain": want})
	}
	wantMap("at the start", "Product · 1 doc")
	putPage(t, dir, domainPage("domain.md", "# The platform", "a.md"))
	if sidebar := get("_sidebar.md"); !strings.Contains(sidebar, "**The platform**") {
		t.Errorf("the sidebar:\n%s", sidebar)
	}
	wantMap("the title edited", "The platform · 1 doc")
	putPage(t, dir, domainPage("domain.md", "# Never shown", "missing.md"))
	wantMap("no index now", "The platform · 1 doc")
	putPage(t, dir, domainPage("domain.md", "# Repaired", "a.md"))
	wantMap("repaired", "Repaired · 1 doc")
}

func TestCategoryNamesTheFirstMapHasTheNamesHandedOverWithTheEntries(t *testing.T) {
	for want, handed := range map[string]bool{"Product · 1 doc": true, "📖 Domain · 1 doc": false} {
		dir := namedLayer(t, "", domainPage("domain.md", "# Product", "a.md"))
		res := generateNamed(t, dir)
		opts := serve.Options{Entries: res.IndexEntries}
		if handed {
			opts.Names = res.CategoryNames
		}
		get := serveNamed(t, dir, opts)
		writeUnder(t, dir, "leji.json", "{ not json")
		wantNames(t, "the first map", mapNames(get("overview.md")), map[string]string{"domain": want})
	}
}

func TestCategoryNamesAnIndexPageInThePrivateFolderGivesItsFileName(t *testing.T) {
	dir := namedLayer(t, "", domainPage("domain.md", "# Domain", "a.md"))
	index := "docs/context/domain.md"
	writeUnder(t, dir, ".leji/work/private/page.md",
		strings.Replace(readUnder(t, dir, index), "# Domain", "# Withheld", 1))
	if err := os.Remove(filepath.Join(dir, filepath.FromSlash(index))); err != nil {
		t.Fatal(err)
	}
	plantLink(t, dir, index, "../../.leji/work/private/page.md")
	out := exportNamed(t, dir)
	if !strings.Contains(out.sidebar, "**domain**") {
		t.Errorf("the sidebar:\n%s", out.sidebar)
	}
	want := map[string]string{"domain": "domain · 1 doc"}
	wantNames(t, "the exported map", mapNames(out.overview), want)
	wantNames(t, "the page", labelNames(t, out.html), todayWith(map[string]string{"domain": "domain"}))
	wantNames(t, "the served map", mapNames(serveNamed(t, dir)("overview.md")), want)
	if strings.Contains(out.sidebar+out.overview+out.html+readUnder(t, dir, ".leji/viewer/index.html"), "Withheld") {
		t.Error("the private title is published")
	}
}
