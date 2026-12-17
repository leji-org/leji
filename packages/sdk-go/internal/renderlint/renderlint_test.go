package renderlint

import (
	"slices"
	"strconv"
	"strings"
	"testing"
)

// The scan itself, family by family over the edges the fixtures state in prose:
// what it reports, and (the half a lint lives or dies on) what it stays quiet
// about. Ported from the reference suite's families, case for case; the shared
// render fixtures drive the same detector through the real command.

// hits is the scan as `line:construct` strings, which is what a family assertion reads.
func hits(text string) []string {
	var out []string
	for _, h := range ScanRenderConstructs(text) {
		out = append(out, strconv.Itoa(h.Line)+":"+h.Construct)
	}
	return out
}

func eq(t *testing.T, text string, want ...string) {
	t.Helper()
	got := hits(text)
	if len(got) != len(want) {
		t.Fatalf("hits(%q) = %v, want %v", text, got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("hits(%q) = %v, want %v", text, got, want)
		}
	}
}

func lines(l ...string) string { return strings.Join(l, "\n") }

// --- family: multi-line HTML blocks -------------------------------------------

func TestFamilyHTMLBlocksReportOnceAtTheOpeningLine(t *testing.T) {
	// A block runs to the next blank line, so the tags inside it (the closing one
	// included) are block content and not a second construct.
	eq(t, lines("# Doc", "", `<div class="callout">`, "   inner text", "</div>", "", "after"), "3:raw-html")
	// Two blocks separated by a blank line are two constructs.
	eq(t, lines("<table>", "<tr><td>a</td></tr>", "</table>", "", "<div>", "</div>"), "1:raw-html", "5:raw-html")
	// A raw-text block (type 1) ends at its closing tag rather than at a blank line,
	// so the blank line inside it does not split it into two.
	eq(t, lines("<script>", "", "let x = 1;", "", "</script>", "", "prose"), "1:raw-html")
	// Inline raw HTML mid-paragraph is the other form, reported on its own line, and
	// a line carrying two tags is still one finding: the line is the unit.
	eq(t, "A paragraph with <b>bold</b> and <i>italic</i> in it.\n", "1:raw-html")
	// Negative: a document with no HTML at all reports nothing.
	eq(t, "# Title\n\nProse with a < less-than and an a > b comparison.\n")
}

// --- family: excluded regions -------------------------------------------------

func TestFamilyExcludedRegions(t *testing.T) {
	// Code spans, including the multiple-backtick form.
	eq(t, "The tag `<div>` and `[^ref]` and `$$x$$` are text.\n")
	eq(t, "A span with a backtick in it: ``a `<b>` span``.\n")
	// Fenced blocks, whatever the info string, and a longer fence carrying a shorter
	// one: everything between the delimiters is code.
	eq(t, lines("```html", "<div>", "</div>", "```"))
	eq(t, lines("````markdown", "```html", "<span>x</span>", "```", "````"))
	eq(t, lines("~~~", "[^one]: definition", "$$", "x", "$$", "~~~"))
	// Comments are the excepted HTML form: nothing inside one is reported, on one
	// line or many, at the start of a line or inside prose.
	eq(t, lines("<!--", "   <div> and [^ref] and $$x$$", "-->", "", "prose"))
	eq(t, "Prose with <!-- a <div> inside a comment --> and more prose.\n")
	// Positive controls: the same constructs outside a region are reported, so the
	// assertions above are the exclusion working rather than a scan that sees nothing.
	eq(t, "The tag <div> and [^ref] and $$x$$ are markup.\n", "1:footnote", "1:math-block", "1:raw-html")
	// An unclosed fence excludes the rest of the document, as a renderer reads it.
	eq(t, lines("```", "<div>", "[^one]"))
}

// --- family: malformed and unpaired forms -------------------------------------

func TestFamilyUnpairedOrMalformedIsProse(t *testing.T) {
	// `$$` needs an open and a close; a lone delimiter is prose.
	eq(t, "A lone delimiter:\n\n$$\n")
	eq(t, "$$\na^2 + b^2 = c^2\n$$\n", "1:math-block")
	eq(t, "An inline pair: $$e = mc^2$$ mid-sentence.\n", "1:math-block")
	// A single `$` is deliberately outside the closed token set.
	eq(t, "An amount of $5 and a variable named $path.\n")
	// A footnote needs its closing bracket.
	eq(t, "An open bracket [^ and nothing closing it.\n")
	eq(t, "An empty label [^] is not a footnote either.\n")
	eq(t, "A reference[^one] and its definition.\n\n[^one]: The text.\n", "1:footnote", "3:footnote")
	// A `<` that opens no valid tag is prose, and a bare tag name is not markup.
	eq(t, "Compare a < b, and 3<4, and <-- an arrow.\n")
}

// --- family: the YAML frontmatter boundary ------------------------------------

func TestFamilyFrontmatterBoundary(t *testing.T) {
	eq(t, lines("---", "title: A value with <div> and [^ref] and $$x$$", "---", "", "# Doc", ""))
	// A `---` later in a document is a thematic break, so the text after it is
	// scanned like any other prose.
	eq(t, lines("# Doc", "", "---", "", "Prose with <div> in it.", ""), "5:raw-html")
	// A block that never closes is not frontmatter, so its content is prose, and
	// reported, which is the honest read of a document nothing will strip.
	eq(t, lines("---", "title: <div>", "", "# Doc", ""), "2:raw-html")
	// Frontmatter opens the FILE or it is not frontmatter: a block one line down is a
	// thematic break followed by prose.
	eq(t, lines("", "---", "title: <div>", "---", ""), "3:raw-html")
}

// --- family: overlaps and same-line ordering ----------------------------------

func TestFamilyOverlapsAndSameLineOrdering(t *testing.T) {
	// Three constructs on one line, reported in the closed set's alphabetical order:
	// the tie-breaker that keeps a same-line group deterministic across the SDKs.
	eq(t, "All three: [^b], <i>italic</i>, and $$x + y$$ in one sentence.\n",
		"1:footnote", "1:math-block", "1:raw-html")
	// A footnote-looking label inside a tag's attribute belongs to the tag: the
	// earliest-starting match consumes it, so the line reports raw HTML only.
	eq(t, "<span title=\"[^ref]\">text</span>\n", "1:raw-html")
	// And the other way round: a tag inside a math pair belongs to the pair.
	eq(t, "$$ a <b> c $$\n", "1:math-block")
	// A math pair spanning lines is attributed to its opening line, and the constructs
	// between the delimiters are inside it.
	eq(t, lines("$$", "a <b> c [^ref]", "$$", "", "<span>x</span>"), "1:math-block", "5:raw-html")
	// Block structure outranks the inline pair, as a renderer reads it: a line OPENING
	// with a block tag is an HTML block running to the blank line, so the second
	// delimiter is inside it and the first never pairs.
	eq(t, lines("$$", "<div> [^ref]", "$$", "", "<span>x</span>"), "2:raw-html", "5:raw-html")
	// Repeats on one line collapse; the same construct on the next line does not.
	eq(t, "[^a] and [^b] together.\n[^c] alone.\n", "1:footnote", "2:footnote")
}

// --- family: backslash escapes ------------------------------------------------

func TestFamilyBackslashEscapes(t *testing.T) {
	eq(t, "Escaped: \\<div> and \\<b>bold\\</b> are prose.\n")
	eq(t, "Escaped: \\[^one] in a sentence.\n\n\\[^one]: not a definition.\n")
	eq(t, "Escaped math: \\$\\$ a^2 \\$\\$ is prose about the notation.\n")
	// An HTML entity spells a character, not an element.
	eq(t, "Entities: &lt;div&gt; and &amp;lt; are text.\n")
	// Positive controls for each escape above.
	eq(t, "Unescaped: <div> here.\n", "1:raw-html")
	eq(t, "Unescaped: [^one] here.\n", "1:footnote")
	eq(t, "Unescaped: $$ a^2 $$ here.\n", "1:math-block")
	// A backslash before a non-punctuation character is a literal backslash, so the
	// construct after it still reports.
	eq(t, "A backslash \\n then <div>.\n", "1:raw-html")
}

// --- family: the HTML block forms that end mid-line ---------------------------

func TestFamilyBlockFormsEndingMidLine(t *testing.T) {
	// CommonMark type 3: the block ends on the line carrying `?>`, and the WHOLE of
	// that line belongs to it, so what follows the terminator there is block content
	// rather than a second construct, and the block reports once, at its opening line.
	eq(t, lines("<?php", "[^inside]", "?> [^after]"), "1:raw-html")
	// Type 4 (a declaration) ends at the first `>`, type 5 (CDATA) at `]]>`; what
	// follows the block, on a later line, is scanned normally.
	eq(t, lines("<!DOCTYPE html>", "", "[^after]"), "1:raw-html", "3:footnote")
	eq(t, lines("<![CDATA[", "[^x]", "]]> [^after]", "", "prose [^real]"), "1:raw-html", "5:footnote")
	// A block whose terminator never arrives runs to the end of the document, exactly
	// as the comment form does.
	eq(t, lines("<?php", "[^inside]"), "1:raw-html")
	// Negatives. The same forms mid-line are INLINE raw HTML, so the line's remainder
	// is still scanned; an escaped opener is prose; one inside a fence is code.
	eq(t, "Prose <?php echo 1; ?> and [^ref].\n", "1:footnote", "1:raw-html")
	eq(t, "Escaped \\<?php ?> here.\n")
	eq(t, lines("```", "<?php ?>", "```", "[^after]"), "4:footnote")
}

// --- family: inline state never crosses a block boundary ----------------------

func TestFamilyInlineStateNeverBridgesABlockRegion(t *testing.T) {
	// The candidate closer lies beyond a block region, which ended the paragraph the
	// run opened in: the backticks are literal at that boundary, so the footnote after
	// the region is reported rather than swallowed.
	eq(t, lines("Text `open", "<!-- comment -->", "[^after] and a closer `here"), "3:footnote")
	// The same for a `$$` whose apparent mate sits on the far side of the region: an
	// unpaired delimiter is prose, and what follows it still reports.
	eq(t, lines("$$ open", "<!-- comment -->", "$$ and [^after]"), "3:footnote")
	// Positive controls: inside ONE block, both forms still span lines.
	eq(t, lines("A span `over", "two lines` and [^after]"), "2:footnote")
	eq(t, lines("$$", "a^2 + b^2", "$$"), "1:math-block")
}

// --- family: a mate inside an excluded span, and straddling delimiters ---------

func TestFamilyMateInsideAnExcludedSpan(t *testing.T) {
	// The apparent closer is inside an excluded region, so the open never pairs and
	// the line is prose about the notation.
	eq(t, "$$ open `$$` tail\n")
	eq(t, "$$ open <!-- $$ --> tail\n")
	// Positive controls: a readable mate pairs, and a real pair after an excluded one
	// is still found.
	eq(t, "$$ open $$ tail\n", "1:math-block")
	eq(t, "`$$` and then a real pair $$x$$\n", "1:math-block")
	// Straddling a span's edge, both ways: a footnote whose closing bracket is inside
	// a code span still reports (the earliest start wins the overlap), while one that
	// OPENS inside the span is span content.
	eq(t, "[^one `] and text`\n", "1:footnote")
	eq(t, "`[^one` ] tail\n")
}

// --- family: declaration case, split terminators, and indented openers --------

func TestFamilyDeclarationCaseAndTerminators(t *testing.T) {
	// `<!` plus an ASCII letter of EITHER case is a declaration, at block and inline
	// positions alike: the rendering the vendored renderer actually produces, and
	// CommonMark's own character class. A block one runs to the next `>`, so what sits
	// inside the consumed span and what trails the terminator on its line are block
	// content rather than constructs of their own.
	eq(t, lines("<!foo", "[^inside]", "<!DOCTYPE html> [^tail]", "", "[^after]"), "1:raw-html", "5:footnote")
	// Unterminated, the block runs to the end of the document, as the comment form does.
	eq(t, lines("<!foo", "[^after]"), "1:raw-html")
	eq(t, "Prose <!foo bar> and [^ref].\n", "1:footnote", "1:raw-html")
	// The uppercase spellings, block form and inline form: identical treatment, so the
	// assertions above are the grammar and not a case accident.
	eq(t, lines("<!DOCTYPE html>", "", "[^after]"), "1:raw-html", "3:footnote")
	eq(t, "Prose <!ENTITY x \"y\"> and [^ref].\n", "1:footnote", "1:raw-html")
	// A terminator split across two lines is not a terminator: the CDATA block runs on
	// to the contiguous `]]>`, and that whole line is block content.
	eq(t, lines("<![CDATA[", "data ]]", "> still inside [^no]", "]]> [^after]", "", "[^real]"),
		"1:raw-html", "6:footnote")
	// Indentation decides whether a line opens a block at all: a tab is one indent
	// character, so a tab-indented opener still opens one, terminator line included.
	eq(t, lines("\t<?php", "[^inside]", "\t?> [^after]", "", "[^real]"), "1:raw-html", "5:footnote")
	// Four leading spaces are indented code, which opens no block: an unterminated
	// opener there swallows nothing, and the line after it still reports.
	eq(t, lines("    <?php", "[^after]"), "2:footnote")
}

// --- family: what a fence opener's info string holds --------------------------

// Lines are split on LF, so a fence's info string is the rest of its line: a carriage
// return with more of the line after it, U+2028 and U+2029 are characters of it, and the
// fence opens. The rows are the reference suite's, in its order, and the Python suite
// holds them too. Each character is written as an escape, so a row is legible in a diff.
func TestFamilyAFenceOpensWhateverItsInfoStringHolds(t *testing.T) {
	// Four lines: the opener, an HTML line, the opener's run alone, then an inline tag.
	// Where the fence holds lines 1 to 3, the one construct reported is on line 4.
	fencedHTML := func(opener, closer string) string {
		return lines(opener, "<div>in</div>", closer, "After <span>x</span>.")
	}
	// Four lines: the opener, a link, a closer, a link. Where the fence holds lines 1
	// to 3, the only prose the link check reads is line 4's.
	fencedLinks := func(opener string) string { return lines(opener, "[in](in.md)", "```", "[out](out.md)") }
	// The prose regions as `line:column:text` strings.
	prose := func(text string) []string {
		var out []string
		for _, r := range ProseRegions(text) {
			out = append(out, strconv.Itoa(r.Line)+":"+strconv.Itoa(r.Column)+":"+r.Text)
		}
		return out
	}
	for _, row := range []struct {
		name     string
		actual   func() []string
		expected []string
	}{
		{"a backtick fence opens with a carriage return in its info string",
			func() []string { return hits(fencedHTML("```lang\rx", "```")) }, []string{"4:raw-html"}},
		{"a tilde fence opens with a carriage return in its info string",
			func() []string { return hits(fencedHTML("~~~lang\rx", "~~~")) }, []string{"4:raw-html"}},
		{"a backtick fence opens with U+2028 in its info string",
			func() []string { return hits(fencedHTML("```lang\u2028x", "```")) }, []string{"4:raw-html"}},
		{"a tilde fence opens with U+2028 in its info string",
			func() []string { return hits(fencedHTML("~~~lang\u2028x", "~~~")) }, []string{"4:raw-html"}},
		{"a backtick fence opens with U+2029 in its info string",
			func() []string { return hits(fencedHTML("```lang\u2029x", "```")) }, []string{"4:raw-html"}},
		{"a tilde fence opens with U+2029 in its info string",
			func() []string { return hits(fencedHTML("~~~lang\u2029x", "~~~")) }, []string{"4:raw-html"}},
		{"a backtick fence opens with U+2028 as its whole info string",
			func() []string { return hits(fencedHTML("```\u2028", "```")) }, []string{"4:raw-html"}},
		{"a tilde fence opens with U+2028 as its whole info string",
			func() []string { return hits(fencedHTML("~~~\u2028", "~~~")) }, []string{"4:raw-html"}},
		{"a backtick fence opens with U+2029 as its whole info string",
			func() []string { return hits(fencedHTML("```\u2029", "```")) }, []string{"4:raw-html"}},
		{"a tilde fence opens with U+2029 as its whole info string",
			func() []string { return hits(fencedHTML("~~~\u2029", "~~~")) }, []string{"4:raw-html"}},
		{"a tilde fence opens with U+2028 and then a backtick in its info string",
			func() []string { return hits(fencedHTML("~~~lang\u2028`x", "~~~")) }, []string{"4:raw-html"}},
		{"pin: a backtick fence with U+2028 and then a backtick in its info string opens nothing",
			func() []string { return hits(fencedHTML("```lang\u2028`x", "```")) }, []string{"2:raw-html"}},
		{"pin: a backtick fence opens with CRLF line endings",
			func() []string { return hits(strings.ReplaceAll(fencedHTML("```lang", "```"), "\n", "\r\n")) },
			[]string{"4:raw-html"}},
		{"pin: a backtick fence opens with an ordinary info string",
			func() []string { return hits(fencedHTML("```lang x", "```")) }, []string{"4:raw-html"}},
		{"pin: a tilde fence opens with an ordinary info string",
			func() []string { return hits(fencedHTML("~~~lang x", "~~~")) }, []string{"4:raw-html"}},
		{"pin: a closing run followed by U+2028 closes nothing, so the fence runs to the end",
			func() []string { return hits(fencedHTML("```lang", "```\u2028")) }, nil},
		{"pin: a closing run followed by U+2029 closes nothing, so the fence runs to the end",
			func() []string { return hits(fencedHTML("```lang", "```\u2029")) }, nil},
		{"the prose after a fence with a carriage return in its info string is what follows it",
			func() []string { return prose(fencedLinks("```lang\rx")) }, []string{"4:0:[out](out.md)"}},
		{"the prose after a fence with U+2028 in its info string is what follows it",
			func() []string { return prose(fencedLinks("```lang\u2028x")) }, []string{"4:0:[out](out.md)"}},
		{"the prose after a fence with U+2029 in its info string is what follows it",
			func() []string { return prose(fencedLinks("```lang\u2029x")) }, []string{"4:0:[out](out.md)"}},
		{"pin: the prose after a fence with an ordinary info string is what follows it",
			func() []string { return prose(fencedLinks("```lang x")) }, []string{"4:0:[out](out.md)"}},
	} {
		t.Run(row.name, func(t *testing.T) {
			if got := row.actual(); !slices.Equal(got, row.expected) {
				t.Fatalf("got %q, want %q", got, row.expected)
			}
		})
	}
}

// --- family: a carriage return that ends the document -------------------------

func TestFamilyACarriageReturnThatEndsTheDocument(t *testing.T) {
	// A line's text is taken without one LF and then without one CR, so a document
	// that ends in a carriage return alone gives its last line the text it would have
	// with a CRLF ending, an LF, or none. A tag name written last then ends its line,
	// which is what opens an HTML block.
	eq(t, "Prose.\n\n<div\r", "3:raw-html")
	eq(t, "Prose.\n\n</div\r", "3:raw-html")
	eq(t, "Prose.\n\n<script\r", "3:raw-html")
	eq(t, "~~~\n<div>\n~~~\r\n\n<div\r", "5:raw-html")
	// The other endings of the same last line read the same.
	eq(t, "Prose.\n\n<div\r\n", "3:raw-html")
	eq(t, "Prose.\n\n<div\n", "3:raw-html")
	eq(t, "Prose.\n\n<div", "3:raw-html")
	// One carriage return goes, not every one: a second stays in the line, so the tag
	// name does not end it.
	eq(t, "Prose.\n\n<div\r\r")
	eq(t, "Prose.\n\n<div\r\r\n")
	// Unchanged around it: a tag name that opens no block is prose, a complete tag
	// alone on its line is a block, and a last line that is only the carriage return
	// is the blank line an HTML block runs to.
	eq(t, "Prose.\n\n<span\r")
	eq(t, "Prose.\n\n<span>\r", "3:raw-html")
	eq(t, "<div>\ninner\n\r", "1:raw-html")
	// A fence on that last line: an opener opens a block that holds the line, and a
	// closer ends its block where the document ends.
	eq(t, "Prose.\n\n~~~ <b>x</b>\r")
	eq(t, "~~~\n<div>\n~~~\r")
}

// --- family: a blank line -----------------------------------------------------

// The scan asks whether a line is blank in three places: the line before a tag alone on
// its line, the line that ends an HTML block, and the rest of a line after such a tag. A
// line is blank when it holds nothing but the characters the reference's `trim` strips,
// the list below, whatever this runtime's own whitespace set holds. The rows are the
// reference suite's, in its order, and the Python suite holds them too. Each character
// is built from its code point, so a row is legible in a diff.
var blankList = []rune{
	0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680,
	0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A,
	0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF,
}

func codePointName(r rune) string {
	h := strings.ToUpper(strconv.FormatInt(int64(r), 16))
	for len(h) < 4 {
		h = "0" + h
	}
	return "U+" + h
}

func TestFamilyABlankLineIsOneTheReferenceTrimsToNothing(t *testing.T) {
	type row struct {
		name  string
		text  string
		blank bool
	}
	rows := []row{{"the empty line", "", true}}
	for _, r := range blankList {
		// A line feed is in the list and never reaches a test, since lines are split on it.
		if r != 0x0A {
			rows = append(rows, row{codePointName(r), string(r), true})
		}
	}
	// The rows that are not blank are `x`, the characters a port's own set took as
	// blank, and two that older Unicode tables called white space.
	rows = append(rows, row{"x", "x", false})
	for _, r := range []rune{0x85, 0x1C, 0x1D, 0x1E, 0x1F, 0x180E, 0x200B} {
		rows = append(rows, row{codePointName(r), string(r), false})
	}
	for _, shape := range []struct {
		name     string
		doc      func(c string) string
		blank    []string
		notBlank []string
	}{
		{"the line before a tag alone on its line",
			func(c string) string { return lines("Prose.", c, "<span>", "after <b>x</b>.") },
			[]string{"3:raw-html"}, []string{"3:raw-html", "4:raw-html"}},
		{"the line that ends an HTML block",
			func(c string) string { return lines("<div>", "inside", c, "after <span>x</span>.") },
			[]string{"1:raw-html", "4:raw-html"}, []string{"1:raw-html"}},
		{"the rest of a line after a tag",
			func(c string) string { return lines("", "<span>"+c, "after <b>x</b>.") },
			[]string{"2:raw-html"}, []string{"2:raw-html", "3:raw-html"}},
		// No finding on one answer and one on the other, which is where `--strict` can
		// move: a blank line lets the tag open a block, which the code span stops at; a
		// line that is not blank does not, so the code span runs on and holds the tag.
		{"a tag that a code span hides unless a block opens",
			func(c string) string { return lines("Text `code", c, "<span>", "tail` end.") },
			[]string{"3:raw-html"}, nil},
	} {
		for _, row := range rows {
			want, verdict := shape.notBlank, "not blank"
			if row.blank {
				want, verdict = shape.blank, "blank"
			}
			t.Run(shape.name+": "+row.name+" is "+verdict, func(t *testing.T) {
				if got := hits(shape.doc(row.text)); !slices.Equal(got, want) {
					t.Fatalf("got %q, want %q", got, want)
				}
			})
		}
	}
}

// The port's blank test over every scalar value: blank exactly for the list above, so a
// later edit that puts the runtime's own set back, or mistypes the list, fails with the
// character named.
func TestTheBlankSetIsTheFixedList(t *testing.T) {
	fixed := map[rune]bool{}
	for _, r := range blankList {
		fixed[r] = true
	}
	var differ []string
	for r := rune(0); r <= 0x10FFFF; r++ {
		if r >= 0xD800 && r <= 0xDFFF {
			continue
		}
		if isBlank(string(r)) != fixed[r] {
			differ = append(differ, codePointName(r))
		}
	}
	if len(differ) != 0 {
		t.Fatalf("blank against the fixed list differs at %v", differ)
	}
	// A byte that is not UTF-8 reads as U+FFFD, which is not blank: the lone bytes 0x85
	// and 0xA0 are not read as U+0085 and U+00A0.
	for _, s := range []string{"\x85", "\xa0"} {
		if isBlank(s) {
			t.Errorf("isBlank(%q) = true, want false", s)
		}
	}
}

// --- family: raw-text tag names -----------------------------------------------

// A line that opens with `<script`, `<pre`, `<style` or `<textarea` starts a raw-text block
// (CommonMark HTML block type 1), which runs to the line holding a closing tag of one of the
// four. A name matches in ASCII letters of either case and in nothing else, as in the
// reference. Unicode case rules relate U+017F to `s`, and U+0130 and U+0131 to `i`, so the
// four names spelled with them below are no raw-text tag and their lines are read as text.
// The rows are the reference suite's, in its order, and the Python suite holds them too.
// Each letter outside ASCII is written as an escape, so a row is legible in a diff.
func TestFamilyARawTextTagNameMatchesInASCIILettersOnly(t *testing.T) {
	notRawText := []struct{ label, name, imitates string }{
		{"U+017F for the s of script", "\u017fcript", "script"},
		{"U+017F for the s of style", "\u017ftyle", "style"},
		{"U+0130 for the i of script", "scr\u0130pt", "script"},
		{"U+0131 for the i of script", "scr\u0131pt", "script"},
	}
	rawText := []string{"script", "pre", "style", "textarea", "SCRIPT", "PRE", "STYLE", "TEXTAREA"}
	// The open and close shapes have a finding on either answer, so a scan that sees
	// nothing fails them. The alone shape has one on one answer only, which is where
	// `--strict` can move. In the close shape a name that is no raw-text tag follows the
	// opener it imitates.
	shapes := []struct {
		name       string
		doc        func(name, opener string) string
		raw, other []string
	}{
		{"open",
			func(n, _ string) string { return lines("<"+n+">", "inside [^a]", "", "after [^b]") },
			[]string{"1:raw-html"}, []string{"2:footnote", "4:footnote"}},
		{"close",
			func(n, opener string) string { return lines("<"+opener+">", "inside [^a]", "</"+n+">", "after [^b]") },
			[]string{"1:raw-html", "4:footnote"}, []string{"1:raw-html"}},
		{"alone",
			func(n, _ string) string { return lines("<"+n+">", "inside") },
			[]string{"1:raw-html"}, nil},
	}
	type row struct {
		name string
		text string
		want []string
	}
	var rows []row
	for _, n := range notRawText {
		for _, s := range shapes {
			rows = append(rows, row{s.name + ": " + n.label, s.doc(n.name, n.imitates), s.other})
		}
	}
	for _, n := range rawText {
		for _, s := range shapes {
			rows = append(rows, row{s.name + ": " + n, s.doc(n, n), s.raw})
		}
	}
	// The rest of the two patterns: what may follow the name, and where the closer is found.
	withTail := func(first string) string { return lines(first, "inside [^a]", "", "after [^b]") }
	rows = append(rows,
		row{"the line ends after the name", withTail("<script"), []string{"1:raw-html"}},
		row{"a space after the name", withTail(`<script src="a.js">`), []string{"1:raw-html"}},
		row{"a tab after the name", withTail("<script\tdefer>"), []string{"1:raw-html"}},
		// A longer name is no raw-text tag, so the block ends at the empty line.
		row{"a longer name", withTail("<scripts>"), []string{"1:raw-html", "4:footnote"}},
		// The closer is found anywhere on its line, and the whole line is the block's.
		row{"a closer inside its line", lines("<script>", "inside [^a]", "x </SCRIPT> [^c]", "after [^b]"),
			[]string{"1:raw-html", "4:footnote"}},
	)
	if len(rows) != 41 {
		t.Fatalf("rows = %d, want 41", len(rows))
	}
	for _, r := range rows {
		if got := hits(r.text); !slices.Equal(got, r.want) {
			t.Errorf("%s: got %q, want %q", r.name, got, r.want)
		}
	}
}

// --- the finding shape --------------------------------------------------------

func TestFindingsCarryTheClosedTokenAndTheOpeningLine(t *testing.T) {
	fs := Findings("docs/render/raw-html.md", "# Doc\n\nProse with <div> in it.\n")
	if len(fs) != 1 {
		t.Fatalf("findings = %v", fs)
	}
	f := fs[0]
	if f.Rule != RenderUnsupportedRule || f.Severity != "warning" || f.Path != "docs/render/raw-html.md" ||
		f.Line != 3 || f.Construct != RawHTML {
		t.Fatalf("finding = %+v", f)
	}
	if f.Message != "`raw-html` is outside the supported rendering subset; see adoption/rendering.md" {
		t.Fatalf("message = %q", f.Message)
	}
}
