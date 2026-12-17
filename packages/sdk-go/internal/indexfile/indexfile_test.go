// Direct unit coverage for the `leji-index` block parser, mirroring
// packages/sdk/test/indexfile.test.ts. The shared fixtures exercise it end to end;
// what is pinned here is the whitespace alphabet, which is the porting contract and
// the one thing three runtimes cannot be trusted to agree on by themselves.
package indexfile

import (
	"slices"
	"strings"
	"testing"
)

func entryPaths(p Parsed) []string {
	out := make([]string, 0, len(p.Entries))
	for _, e := range p.Entries {
		out = append(out, e.Path)
	}
	return out
}

func TestParseLeadingBOMDoesNotDecideWhetherTheFenceExists(t *testing.T) {
	// Reproduced divergence: the BOM survived into the first line, and each runtime's
	// own trim disagreed about whether it was whitespace, so the same file parsed in
	// Node and failed with `index-file-parse` here and in Python.
	parsed := Parse("\ufeff```leji-index\n- path: docs/a.md\n```\n")
	if len(parsed.Errors) != 0 {
		t.Fatalf("errors = %v", parsed.Errors)
	}
	if got := entryPaths(parsed); len(got) != 1 || got[0] != "docs/a.md" {
		t.Fatalf("entries = %v", got)
	}
}

func TestParseWhitespaceIsASCIISpaceAndTabOnly(t *testing.T) {
	// Reproduced divergence: an NBSP before a trailing `#` opened a comment under
	// JavaScript's and Python's `\s` but not Go's, so one entry named two different
	// paths depending on which SDK read it. Under the ASCII alphabet all three keep
	// the `#` in the path, and the layer reports it missing rather than inventing one.
	nbsp := Parse("```leji-index\n- path: docs/a.md\u00a0# note\n```\n")
	if len(nbsp.Errors) != 0 {
		t.Fatalf("errors = %v", nbsp.Errors)
	}
	if got := entryPaths(nbsp); len(got) != 1 || got[0] != "docs/a.md\u00a0# note" {
		t.Fatalf("entries = %q", got)
	}
	// A space-preceded `#` is still a comment, and padding is still stripped.
	ascii := Parse("```leji-index\n   - path: docs/a.md \t# note\t \n```\n")
	if got := entryPaths(ascii); len(got) != 1 || got[0] != "docs/a.md" {
		t.Fatalf("ascii entries = %q, errors = %v", got, ascii.Errors)
	}
	// Non-ASCII padding around an entry is not padding: the line does not parse.
	padded := Parse("```leji-index\n\u00a0- path: docs/a.md\n```\n")
	if len(padded.Entries) != 0 || len(padded.Errors) != 1 {
		t.Fatalf("padded = %+v", padded)
	}
	// A fence line padded with U+00A0 is not a fence line either, in any SDK.
	noFence := Parse("\u00a0```leji-index\n- path: docs/a.md\n```\n")
	if len(noFence.Errors) != 1 || noFence.Errors[0] != "no leji-index block found in this index file" {
		t.Fatalf("noFence = %+v", noFence)
	}
}

func TestParseFenceCarryingJunkIsAReportableBlock(t *testing.T) {
	// The `leji-mounts` behavior, now shared: the fence opens and the grammar rejects
	// what follows, instead of the whole block vanishing from the scan.
	parsed := Parse("```leji-index record extra\n- path: docs/a.md\n```\n")
	want := `line 1: unknown leji-index block kind "record extra" (expected intent or record)`
	if len(parsed.Errors) != 1 || parsed.Errors[0] != want {
		t.Fatalf("errors = %v", parsed.Errors)
	}
	if got := entryPaths(parsed); len(got) != 1 || parsed.Entries[0].Kind != KindIntent {
		t.Fatalf("entries = %v kind = %q", got, parsed.Entries[0].Kind)
	}
}

// The grammar splits lines on LF, with one CR directly before it tolerated, so a
// carriage return that no line feed follows, U+2028 and U+2029 are characters of the
// line they stand in. The rows are the reference suite's, in its order, and the Python
// suite holds them too. Each character is written as an escape, so a row is legible in
// a diff.
func TestParseLineIsSplitOnLFAlone(t *testing.T) {
	const fence = "```"
	const unterminated = "unterminated leji-index block (no closing fence)"
	const noBlock = "no leji-index block found in this index file"
	block := func(lines ...string) string {
		return fence + "leji-index\n" + strings.Join(lines, "\n") + "\n" + fence + "\n"
	}
	twoEntries := block("- path: docs/a/", "- path: docs/b/")
	for _, row := range []struct {
		name    string
		texts   []string
		entries []string
		errors  []string
	}{
		{"a carriage return inside a path is part of the path",
			[]string{block("- path: docs/k\rx/")}, []string{"docs/k\rx/"}, nil},
		{"U+2028 inside a path is part of the path",
			[]string{block("- path: docs/k\u2028x/")}, []string{"docs/k\u2028x/"}, nil},
		{"U+2029 inside a path is part of the path",
			[]string{block("- path: docs/k\u2029x/")}, []string{"docs/k\u2029x/"}, nil},
		{"an entry line ending CR, CR, LF keeps the first CR in the path",
			[]string{fence + "leji-index\n- path: docs/t\r\r\n" + fence + "\n"}, []string{"docs/t\r"}, nil},
		{"a last line ending in a CR with no LF keeps the CR, and the block is unterminated",
			[]string{fence + "leji-index\n- path: docs/t\r"}, []string{"docs/t\r"}, []string{unterminated}},
		{"a carriage return inside a trailing comment is part of the comment",
			[]string{block("- path: docs/a/ # x\ry")}, []string{"docs/a/"}, nil},
		{"U+2028 inside a trailing comment is part of the comment",
			[]string{block("- path: docs/a/ # x\u2028y")}, []string{"docs/a/"}, nil},
		{"U+2029 inside a path before a trailing comment is part of the path",
			[]string{block("- path: docs/k\u2029x/ # c")}, []string{"docs/k\u2029x/"}, nil},
		{"U+2028 as the last character of an entry line is part of the path",
			[]string{block("- path: docs/a/\u2028")}, []string{"docs/a/\u2028"}, nil},
		{"pin: a CRLF entry line loses the CR before its LF",
			[]string{fence + "leji-index\n- path: docs/a/\r\n" + fence + "\n"}, []string{"docs/a/"}, nil},
		{`pin: a carriage return between "- path:" and the path is not padding`,
			[]string{block("- path:\rdocs/a/")}, nil,
			[]string{`line 2: unparseable entry "- path:\rdocs/a/" (expected "- path: <path>")`}},
		{"pin: a carriage return after the tag opens no block",
			[]string{fence + "leji-index\r- path: docs/a/\n" + fence + "\n"}, nil, []string{noBlock}},
		{"pin: U+2028 after the tag opens no block",
			[]string{fence + "leji-index\u2028\n- path: docs/a/\n" + fence + "\n"}, nil, []string{noBlock}},
		{"pin: a carriage return before the closing backticks makes no closing fence",
			[]string{fence + "leji-index\n- path: docs/a/\n\r" + fence + "\n"}, []string{"docs/a/"},
			[]string{"line 3: unparseable entry \"\\r```\" (expected \"- path: <path>\")", unterminated}},
		{"pin: a file whose every line ends in a CR alone holds no block",
			[]string{fence + "leji-index\r- path: docs/a/\r- path: docs/b/\r" + fence + "\r"}, nil, []string{noBlock}},
		{"pin: a carriage return in the prose above a block adds nothing to a line number",
			[]string{"# D\rmore\n\n" + block("- path: docs/a/", "not an entry")}, []string{"docs/a/"},
			[]string{`line 5: unparseable entry "not an entry" (expected "- path: <path>")`}},
		{"pin: U+2029 inside a full-line comment is part of the comment",
			[]string{block("# a\u2029b", "- path: docs/a/")}, []string{"docs/a/"}, nil},
		{"pin: a two-entry file reads the same with LF and with CRLF endings",
			[]string{twoEntries, strings.ReplaceAll(twoEntries, "\n", "\r\n")}, []string{"docs/a/", "docs/b/"}, nil},
	} {
		t.Run(row.name, func(t *testing.T) {
			for _, text := range row.texts {
				parsed := Parse(text)
				if got := entryPaths(parsed); !slices.Equal(got, row.entries) {
					t.Fatalf("Parse(%q) entries = %q, want %q", text, got, row.entries)
				}
				if !slices.Equal(parsed.Errors, row.errors) {
					t.Fatalf("Parse(%q) errors = %q, want %q", text, parsed.Errors, row.errors)
				}
			}
		})
	}
}
