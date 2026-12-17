// Plain scalars, mapping keys and aliases. Mirrors the same block in
// packages/sdk/test/frontmatter.test.ts: the TypeScript and Python suites hold the same
// tables and read every row with their own reader, so the three SDKs type, key and
// refuse one block the same way.
package frontmatter_test

import (
	"fmt"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/frontmatter"
	"github.com/leji-org/leji/packages/sdk-go/internal/schemas"
)

// plainScalars are the YAML 1.2 core schema's plain scalars and their neighbours, by
// family. A reading is "text" for the text itself, nil, a boolean, a number the value
// must equal, or "number" for a number whose value is not compared.
var plainScalars = []struct {
	text    string
	reading any
}{
	// null and boolean words
	{"~", nil},
	{"null", nil},
	{"Null", nil},
	{"NULL", nil},
	{"true", true},
	{"True", true},
	{"TRUE", true},
	{"false", false},
	{"False", false},
	{"FALSE", false},
	// near a null or boolean word
	{"nULL", "text"},
	{"nil", "text"},
	{"None", "text"},
	{"none", "text"},
	{"NaN", "text"},
	{"nan", "text"},
	{"inf", "text"},
	{"Inf", "text"},
	{"Infinity", "text"},
	{"tRUE", "text"},
	{"TRue", "text"},
	{"fALSE", "text"},
	{"~~", "text"},
	{"~x", "text"},
	{"null and void", "text"},
	{"true north", "text"},
	{"True Name", "text"},
	{"x null", "text"},
	{"nulls", "text"},
	{"truer", "text"},
	// YAML 1.1 boolean words
	{"yes", "text"},
	{"Yes", "text"},
	{"YES", "text"},
	{"no", "text"},
	{"No", "text"},
	{"NO", "text"},
	{"on", "text"},
	{"On", "text"},
	{"ON", "text"},
	{"off", "text"},
	{"Off", "text"},
	{"OFF", "text"},
	{"y", "text"},
	{"Y", "text"},
	{"n", "text"},
	{"N", "text"},
	// integers
	{"0", 0.0},
	{"1", 1.0},
	{"123", 123.0},
	{"-1", -1.0},
	{"+1", 1.0},
	{"007", 7.0},
	{"08", 8.0},
	{"09", 9.0},
	{"00", 0.0},
	{"0123", 123.0},
	{"-0", 0.0},
	{"+0", 0.0},
	{strings.Repeat("9", 20), "number"},
	{"-" + strings.Repeat("9", 20), "number"},
	{"0o17", 15.0},
	{"0o0", 0.0},
	{"0x1f", 31.0},
	{"0x1F", 31.0},
	{"0xAbC", 2748.0},
	{"0b11", "text"},
	{"0b0", "text"},
	{"-0b11", "text"},
	{"+0b11", "text"},
	{"-0x1f", "text"},
	{"+0x1f", "text"},
	{"017", 17.0},
	{"-017", -17.0},
	{"1_000", "text"},
	{"1__", "text"},
	{"0_7", "text"},
	{"0_", "text"},
	{"-1_0", "text"},
	{"0x1_f", "text"},
	{"0b1_1", "text"},
	// near an integer
	{"0o8", "text"},
	{"0O17", "text"},
	{"-0o17", "text"},
	{"+0o17", "text"},
	{"0X1F", "text"},
	{"0xg", "text"},
	{"0x", "text"},
	{"0o", "text"},
	{"0b", "text"},
	{"0b12", "text"},
	{"0B11", "text"},
	{"_1", "text"},
	{"1a", "text"},
	{"a1", "text"},
	{"1-2", "text"},
	{"1+2", "text"},
	{"1,000", "text"},
	{"1 000", "text"},
	{"12 Monkeys", "text"},
	{"123 Main", "text"},
	{"3M", "text"},
	{"2nd", "text"},
	{"1st Team", "text"},
	{"v1", "text"},
	{"#1", nil},
	{"No. 1", "text"},
	{"+", "text"},
	{"-1 x", "text"},
	{"1 -", "text"},
	// floats
	{"1.5", 1.5},
	{"1.", 1.0},
	{".5", 0.5},
	{"-.5", -0.5},
	{"+.5", 0.5},
	{"-1.5", -1.5},
	{"+1.5", 1.5},
	{"1e3", 1000.0},
	{"1E3", 1000.0},
	{"1e+3", 1000.0},
	{"1e-3", 0.001},
	{"1.5e3", 1500.0},
	{"1.5E-3", 0.0015},
	{"1.e3", 1000.0},
	{"1.e+3", 1000.0},
	{".5e3", 500.0},
	{".5e+3", 500.0},
	{".5e-3", 0.0005},
	{"1e999", "text"},
	{"0.0", 0.0},
	{"00.5", 0.5},
	{"1_0.5", "text"},
	{"1_.", "text"},
	{"1._", "text"},
	{"1.5_", "text"},
	{".5_", "text"},
	{"1_000.5e+3", "text"},
	{".inf", "text"},
	{".Inf", "text"},
	{".INF", "text"},
	{"-.inf", "text"},
	{"+.inf", "text"},
	{"-.Inf", "text"},
	{"+.INF", "text"},
	{".nan", "text"},
	{".NaN", "text"},
	{".NAN", "text"},
	// near a float
	{"1e", "text"},
	{"e3", "text"},
	{"1e3x", "text"},
	{"1.5.2", "text"},
	{"1..2", "text"},
	{".", "text"},
	{"..x", "text"},
	{"...", "text"},
	{"-.", "text"},
	{"+.", "text"},
	{".iNf", "text"},
	{"-.nan", "text"},
	{"+.nan", "text"},
	{".nAn", "text"},
	{".infinity", "text"},
	{"._5", "text"},
	{"_.5", "text"},
	{"1.5 Team", "text"},
	{"v1.5", "text"},
	{"1.5x", "text"},
	{".e3", "text"},
	{"1e+", "text"},
	{"1.e", "text"},
	{".x", "text"},
	{"..5", "text"},
	// base-60 numbers
	{"1:30", "text"},
	{"12:30:45", "text"},
	{"1:5", "text"},
	{"1:59", "text"},
	{"-1:30", "text"},
	{"+1:30", "text"},
	{"1_0:30", "text"},
	{"1:30.5", "text"},
	{"1:30.", "text"},
	{"0:30.5", "text"},
	{"0:30.", "text"},
	{"1:2:3.4", "text"},
	{"10:10", "text"},
	{"100:00", "text"},
	// near a base-60 number
	{"1:60", "text"},
	{"0:30", "text"},
	{"01:30", "text"},
	{"1:300", "text"},
	{"a:b", "text"},
	{"1:a", "text"},
	{"1:30x", "text"},
	{"1::30", "text"},
	{":30", "text"},
	{"1:30:5x", "text"},
	// dates
	{"2001-01-01", "text"},
	{"2001-1-1", "text"},
	{"2001-01-01T10:00:00Z", "text"},
	{"2001-01-01 10:00:00", "text"},
	{"2001-01-01t10:00:00.5+01:00", "text"},
	{"12-30", "text"},
	{"2001-13-45", "text"},
	// merge and value keys
	{"<<", "text"},
	{"=", "text"},
	{"<", "text"},
	{"<<<", "text"},
	{"==", "text"},
	{"<< x", "text"},
	{"= x", "text"},
	{"<<x", "text"},
	{"=x", "text"},
	{"<=", "text"},
	// agent tokens
	{"porter", "text"},
	{"thought-partner", "text"},
	{"reviewer", "text"},
	{"default", "text"},
	{"x-1", "text"},
	{"e1", "text"},
	{"0e0", 0.0},
	{"0x1g", "text"},
	{"0b2", "text"},
	{"1-0", "text"},
	{"0-0", "text"},
	// beside: leading-zero digit runs
	{"010", 10.0},
	{"0777", 777.0},
	{"+017", 17.0},
	{"0019", 19.0},
	{"-08", -8.0},
	// beside: integer sizes
	{"9007199254740993", "number"},
	{"9223372036854775807", "number"},
	{"9223372036854775808", "number"},
	{"-9223372036854775809", "number"},
	{strings.Repeat("9", 308), "number"},
	{strings.Repeat("9", 310), "text"},
	{strings.Repeat("9", 400), "text"},
	// beside: hexadecimal and octal sizes
	{"0x7fffffffffffffff", "number"},
	{"0x8000000000000000", "number"},
	{"0x1234567890abcdef1234", "number"},
	{"0x" + strings.Repeat("f", 255), "number"},
	{"0x" + strings.Repeat("f", 257), "text"},
	{"0o" + strings.Repeat("7", 30), "number"},
	{"0o" + strings.Repeat("7", 400), "text"},
	// beside: float sizes
	{"1e308", "number"},
	{"1.7976931348623157e308", "number"},
	{"1.8e308", "text"},
	{"2e308", "text"},
	{"-1e999", "text"},
	{"1e-999", 0.0},
	{strings.Repeat("9", 400) + ".5", "text"},
	{"-0.0", "number"},
	{"1.0", 1.0},
	{"1.50", 1.5},
	// a base prefix with no digit after it, read as text
	{"0b_", "text"},
	{"0x_", "text"},
	{"-0x_", "text"},
	{"+0b_", "text"},
	{"0b__", "text"},
	{strings.Repeat("1", 4400), "text"},
	// a long spelling with leading zeros
	{strings.Repeat("0", 4400) + "1", 1.0},
	{"-" + strings.Repeat("0", 4400) + "1", -1.0},
	{"+" + strings.Repeat("0", 4400) + "1", 1.0},
	{strings.Repeat("0", 4401), 0.0},
	{strings.Repeat("0", 4400) + "7", 7.0},
	{strings.Repeat("0", 4400) + "17", 17.0},
	{strings.Repeat("0", 4400) + "19", 19.0},
	{"0o" + strings.Repeat("0", 4400) + "17", 15.0},
	{"0x" + strings.Repeat("0", 4400) + "1f", 31.0},
	{strings.Repeat("0", 4400) + "1.5", 1.5},
	{strings.Repeat("0", 4000) + strings.Repeat("1", 400), "text"},
	{strings.Repeat("0", 4400) + strings.Repeat("9", 309), "text"},
	{strings.Repeat("0", 4400) + strings.Repeat("9", 308), "number"},
}

// label is a long text as a short label: a run of one character 20 long or more is
// counted.
func label(text string) string {
	quoted := strconv.QuoteToASCII(text)
	var b strings.Builder
	for start := 0; start < len(quoted); {
		end := start
		for end < len(quoted) && quoted[end] == quoted[start] {
			end++
		}
		if end-start >= 20 {
			fmt.Fprintf(&b, "<%c x%d>", quoted[start], end-start)
		} else {
			b.WriteString(quoted[start:end])
		}
		start = end
	}
	return b.String()
}

// shown is the value a block read as, or its error, as a failure message prints it.
func shown(fm frontmatter.Frontmatter, value any) string {
	if fm.Error != "" {
		return "error " + strconv.Quote(fm.Error)
	}
	if s, ok := value.(string); ok {
		return "the text " + label(s)
	}
	return fmt.Sprintf("%T %v", value, value)
}

func readsAs(value any, text string, reading any) bool {
	switch r := reading.(type) {
	case nil:
		return value == nil
	case bool:
		return value == r
	case string:
		if r == "number" {
			_, isInt := value.(int64)
			_, isFloat := value.(float64)
			return isInt || isFloat
		}
		s, ok := value.(string)
		return ok && s == text
	case float64:
		switch v := value.(type) {
		case int64:
			return float64(v) == r
		case float64:
			return v == r
		}
	}
	return false
}

func TestPlainScalarIsTypedByYAML12CoreSchemaInEveryPosition(t *testing.T) {
	for _, row := range plainScalars {
		t.Run(label(row.text), func(t *testing.T) {
			value := frontmatter.Parse("---\nk: " + row.text + "\n---\n")
			entry := frontmatter.Parse("---\nk:\n  - " + row.text + "\n---\n")
			var first any
			if entries, ok := entry.Data["k"].([]any); ok && len(entries) > 0 {
				first = entries[0]
			}
			if !readsAs(value.Data["k"], row.text, row.reading) || !readsAs(first, row.text, row.reading) {
				t.Errorf("as a value %s; as an entry %s", shown(value, value.Data["k"]), shown(entry, first))
			}
		})
	}
}

// disallowedRows each hold one character YAML allows nowhere, and the code point it
// names.
var disallowedRows = []struct{ text, code string }{
	{"Ja\u0001ne", "U+0001"},
	{"\u0001Jane", "U+0001"},
	{"Jane\u0001", "U+0001"},
	{"Ja\u001bne", "U+001B"},
	{"\u001bJane", "U+001B"},
	{"Jane\u001b", "U+001B"},
	{"Ja\u007fne", "U+007F"},
	{"\u007fJane", "U+007F"},
	{"Jane\u007f", "U+007F"},
	{"Ja\u0080ne", "U+0080"},
	{"\u0080Jane", "U+0080"},
	{"Jane\u0080", "U+0080"},
	{"Ja\u009fne", "U+009F"},
	{"\u009fJane", "U+009F"},
	{"Jane\u009f", "U+009F"},
	{"Ja\ufffene", "U+FFFE"},
	{"\ufffeJane", "U+FFFE"},
	{"Jane\ufffe", "U+FFFE"},
	{"Ja\uffffne", "U+FFFF"},
	{"\uffffJane", "U+FFFF"},
	{"Jane\uffff", "U+FFFF"},
	{"\"Ja\u0001ne\"", "U+0001"},
	{"\"Ja\u007fne\"", "U+007F"},
	{"\"Ja\ufffene\"", "U+FFFE"},
}

// disallowed is the frontmatter error for a block holding the character code names.
func disallowed(code string) string {
	return "invalid YAML: the frontmatter holds " + code + ", a character YAML does not allow"
}

func TestCharacterYAMLDoesNotAllowIsFrontmatterErrorInSameWords(t *testing.T) {
	type document struct{ text, code string }
	documents := make([]document, 0, len(disallowedRows)+3)
	for _, row := range disallowedRows {
		documents = append(documents, document{"---\nk: " + row.text + "\n---\n\nBody.\n", row.code})
	}
	documents = append(documents,
		// The block is checked whole, so a comment is no hiding place, and the first
		// such character is the one named.
		document{"---\nk: Jane\n# a note \u0001\n---\n\nBody.\n", "U+0001"},
		document{"---\nk: Ja\u001bne\nl: Ja\u0001ne\n---\n\nBody.\n", "U+001B"},
		// Tab, line feed, carriage return and U+0085 are allowed, and so are characters
		// just past the set's edges.
		document{"---\r\nk: \"a\tb\u0085c\u00a0d\ufffde\U00010000f\"\r\n---\r\n", ""},
	)
	for _, d := range documents {
		t.Run(label(d.text), func(t *testing.T) {
			fm := frontmatter.Parse(d.text)
			if d.code == "" {
				if _, ok := fm.Data["k"].(string); fm.Error != "" || !ok {
					t.Errorf("%s", shown(fm, fm.Data["k"]))
				}
				return
			}
			if fm.Data != nil || fm.Body != "\nBody.\n" || fm.Error != disallowed(d.code) {
				t.Errorf("%s", shown(fm, fm.Data["k"]))
			}
		})
	}
}

func TestBlockLibraryCannotBuildIsFrontmatterErrorOrTextNeverPanic(t *testing.T) {
	rows := []struct{ block, text string }{
		{"k: " + strings.Repeat("[", 3000) + "x" + strings.Repeat("]", 3000), ""},
		{"k: !!int 0b_", "0b_"},
		{"k: !!float x", "x"},
		{"k: !!bool x", "x"},
	}
	for _, row := range rows {
		t.Run(label(row.block), func(t *testing.T) {
			fm := frontmatter.Parse("---\n" + row.block + "\n---\n")
			if fm.Error != "" && !strings.HasPrefix(fm.Error, "invalid YAML: ") {
				t.Errorf("%s", shown(fm, nil))
			}
			if row.text != "" && fm.Data["k"] != row.text {
				t.Errorf("%s", shown(fm, fm.Data["k"]))
			}
		})
	}
}

func duplicate(key string) string {
	return "invalid YAML: duplicate key: " + key
}

const collectionKey = "invalid YAML: a sequence or a mapping is used as a mapping key"

// A keyCase is the lines added to a profile's own four keys, and either the reader's
// exact error or the keys of every mapping the result holds, in document order. The
// root's list names only the keys the case adds.
type keyCase struct {
	name  string
	lines []string
	err   string
	keys  [][]string
}

// keyCases are a key given twice in two spellings, then a key alone, then keys in a
// nested mapping and keys an alias names.
var keyCases = []keyCase{
	{"0 | 0.0", []string{"0: a", "0.0: b"}, duplicate("0"), nil},
	{"0 | 0e0", []string{"0: a", "0e0: b"}, duplicate("0"), nil},
	{"0 | -0", []string{"0: a", "-0: b"}, duplicate("0"), nil},
	{"0 | 00", []string{"0: a", "00: b"}, duplicate("0"), nil},
	{"0 | -0.0", []string{"0: a", "-0.0: b"}, duplicate("0"), nil},
	{"0.0 | 0e0", []string{"0.0: a", "0e0: b"}, duplicate("0"), nil},
	{"false | 0", []string{"false: a", "0: b"}, "", [][]string{{"false", "0"}}},
	{"false | 0e0", []string{"false: a", "0e0: b"}, "", [][]string{{"false", "0"}}},
	{"false | 0.0", []string{"false: a", "0.0: b"}, "", [][]string{{"false", "0"}}},
	{"true | 1", []string{"true: a", "1: b"}, "", [][]string{{"true", "1"}}},
	{"true | 1.0", []string{"true: a", "1.0: b"}, "", [][]string{{"true", "1"}}},
	{"true | True", []string{"true: a", "True: b"}, duplicate("true"), nil},
	{"true | \"true\"", []string{"true: a", "\"true\": b"}, duplicate("true"), nil},
	{"false | 'false'", []string{"false: a", "'false': b"}, duplicate("false"), nil},
	{"null | ~", []string{"null: a", "~: b"}, duplicate(""), nil},
	{"null | Null", []string{"null: a", "Null: b"}, duplicate(""), nil},
	{"null | \"null\"", []string{"null: a", "\"null\": b"}, "", [][]string{{"", "null"}}},
	{"null | \"\"", []string{"null: a", "\"\": b"}, duplicate(""), nil},
	{"~ | ''", []string{"~: a", "'': b"}, duplicate(""), nil},
	{"null | ?", []string{"null: a", "?", ": b"}, duplicate(""), nil},
	{"0 | \"0\"", []string{"0: a", "\"0\": b"}, duplicate("0"), nil},
	{"0 | '0'", []string{"0: a", "'0': b"}, duplicate("0"), nil},
	{"\"0\" | '0'", []string{"\"0\": a", "'0': b"}, duplicate("0"), nil},
	{"1 | 1.0", []string{"1: a", "1.0: b"}, duplicate("1"), nil},
	{"1e3 | 1000", []string{"1e3: a", "1000: b"}, duplicate("1000"), nil},
	{"1e3 | \"1000\"", []string{"1e3: a", "\"1000\": b"}, duplicate("1000"), nil},
	{"017 | 17", []string{"017: a", "17: b"}, duplicate("17"), nil},
	{"017 | 15", []string{"017: a", "15: b"}, "", [][]string{{"17", "15"}}},
	{"0o17 | 15", []string{"0o17: a", "15: b"}, duplicate("15"), nil},
	{"0x1f | 31", []string{"0x1f: a", "31: b"}, duplicate("31"), nil},
	{"1_000 | 1000", []string{"1_000: a", "1000: b"}, "", [][]string{{"1_000", "1000"}}},
	{"0b11 | 3", []string{"0b11: a", "3: b"}, "", [][]string{{"0b11", "3"}}},
	{"1:30 | 90", []string{"1:30: a", "90: b"}, "", [][]string{{"1:30", "90"}}},
	{".inf | \".inf\"", []string{".inf: a", "\".inf\": b"}, duplicate(".inf"), nil},
	{".nan | .nan", []string{".nan: a", ".nan: b"}, duplicate(".nan"), nil},
	{"<< | \"<<\"", []string{"<<: a", "\"<<\": b"}, duplicate("<<"), nil},
	{"yes | true", []string{"yes: a", "true: b"}, "", [][]string{{"yes", "true"}}},
	{"1e21 | \"1e+21\"", []string{"1e21: a", "\"1e+21\": b"}, duplicate("1e+21"), nil},
	{"1e6 | 1000000", []string{"1e6: a", "1000000: b"}, duplicate("1000000"), nil},
	{"1e6 | \"1000000\"", []string{"1e6: a", "\"1000000\": b"}, duplicate("1000000"), nil},
	{"1e-7 | \"1e-7\"", []string{"1e-7: a", "\"1e-7\": b"}, duplicate("1e-7"), nil},
	{"0.000001 | \"0.000001\"", []string{"0.000001: a", "\"0.000001\": b"}, duplicate("0.000001"), nil},
	{"2^53 | 2^53 + 1", []string{"9007199254740992: a", "9007199254740993: b"}, duplicate("9007199254740992"), nil},
	{strings.Repeat("9", 20) + " | \"1" + strings.Repeat("0", 20) + "\"", []string{strings.Repeat("9", 20) + ": a", "\"1" + strings.Repeat("0", 20) + "\": b"}, duplicate("1" + strings.Repeat("0", 20)), nil},
	{"&k a | *k", []string{"&k a: a", "*k : b"}, duplicate("a"), nil},
	{"x | x", []string{"x: a", "x: b"}, duplicate("x"), nil},
	{"true", []string{"true: a"}, "", [][]string{{"true"}}},
	{"null", []string{"null: a"}, "", [][]string{{""}}},
	{"~", []string{"~: a"}, "", [][]string{{""}}},
	{"1e3", []string{"1e3: a"}, "", [][]string{{"1000"}}},
	{"017", []string{"017: a"}, "", [][]string{{"17"}}},
	{"0.5", []string{"0.5: a"}, "", [][]string{{"0.5"}}},
	{"-0.0", []string{"-0.0: a"}, "", [][]string{{"0"}}},
	{"1e21", []string{"1e21: a"}, "", [][]string{{"1e+21"}}},
	{"1e6", []string{"1e6: a"}, "", [][]string{{"1000000"}}},
	{"1e-7", []string{"1e-7: a"}, "", [][]string{{"1e-7"}}},
	{"1.5e-7", []string{"1.5e-7: a"}, "", [][]string{{"1.5e-7"}}},
	{strings.Repeat("9", 20), []string{strings.Repeat("9", 20) + ": a"}, "", [][]string{{"1" + strings.Repeat("0", 20)}}},
	{"2^53 + 1", []string{"9007199254740993: a"}, "", [][]string{{"9007199254740992"}}},
	{"0x1f", []string{"0x1f: a"}, "", [][]string{{"31"}}},
	{"\"plain\"", []string{"\"plain\": a"}, "", [][]string{{"plain"}}},
	{".inf", []string{".inf: a"}, "", [][]string{{".inf"}}},
	{"[a, b]", []string{"[a, b]: a"}, collectionKey, nil},
	{"{a: b}", []string{"{a: b}: a"}, collectionKey, nil},
	{"? [a]", []string{"? [a]", ": a"}, collectionKey, nil},
	{"false | 0e0 under owners", []string{"owners:", "  - false: a", "    0e0: b"}, "", [][]string{{"owners"}, {"false", "0"}}},
	{"an alias key to a sequence", []string{"x: &s [a]", "*s : b"}, collectionKey, nil},
	{"an alias key to its own mapping", []string{"x: &m", "  *m : b"}, collectionKey, nil},
}

func sorted(keys []string) []string {
	out := append([]string(nil), keys...)
	sort.Strings(out)
	return out
}

// mappingKeys is the keys of every mapping in a value, the outermost first, each list
// sorted.
func mappingKeys(value any, into [][]string) [][]string {
	switch v := value.(type) {
	case []any:
		for _, item := range v {
			into = mappingKeys(item, into)
		}
	case map[string]any:
		keys := make([]string, 0, len(v))
		for key := range v {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		into = append(into, keys)
		for _, key := range keys {
			into = mappingKeys(v[key], into)
		}
	}
	return into
}

func TestMappingKeysAreStringsAndTwoKeysWithOneStringAreDuplicate(t *testing.T) {
	for _, c := range keyCases {
		t.Run(c.name, func(t *testing.T) {
			block := append([]string{"---", "id: keys", "name: Keys", "role: reviewer", "purpose: Keys."}, c.lines...)
			fm := frontmatter.Parse(strings.Join(append(block, "---", ""), "\n"))
			want := "error " + c.err
			if c.err == "" {
				expected := [][]string{sorted(append([]string{"id", "name", "purpose", "role"}, c.keys[0]...))}
				for _, keys := range c.keys[1:] {
					expected = append(expected, sorted(keys))
				}
				want = fmt.Sprintf("keys %q", expected)
			}
			got := fmt.Sprintf("keys %q", mappingKeys(fm.Data, nil))
			if fm.Error != "" {
				got = "error " + fm.Error
			}
			if got != want {
				t.Errorf("got %s; want %s", got, want)
			}
		})
	}
}

const (
	cycle   = "invalid YAML: an alias refers to a node that contains it"
	tooDeep = "invalid YAML: the frontmatter nests more than 100 levels"
	tooMany = "invalid YAML: the aliases bring in more than 1000000 values"
)

// copies is a flow sequence of count copies of item.
func copies(count int, item string) string {
	items := make([]string, count)
	for i := range items {
		items[i] = item
	}
	return "[" + strings.Join(items, ", ") + "]"
}

// chain is an alias chain: a0 a scalar, each entry after it a sequence holding an
// alias to the one before, so entry i nests i levels.
func chain(entries int) []string {
	lines := []string{"a0: &a0 x"}
	for i := 1; i <= entries; i++ {
		lines = append(lines, fmt.Sprintf("a%d: &a%d [*a%d]", i, i, i-1))
	}
	return lines
}

// laughs is anchors ten to a level: l0 holds ten scalars, each level after it ten
// aliases to the level before.
func laughs(levels int) []string {
	lines := []string{"l0: &l0 " + copies(10, "x")}
	for i := 1; i <= levels; i++ {
		lines = append(lines, fmt.Sprintf("l%d: &l%d %s", i, i, copies(10, fmt.Sprintf("*l%d", i-1))))
	}
	return lines
}

// emptyKeys is a flow mapping of count keys with no value.
func emptyKeys(count int) string {
	keys := make([]string, count)
	for i := range keys {
		keys[i] = fmt.Sprintf("k%d", i)
	}
	return "{" + strings.Join(keys, ", ") + "}"
}

// nested is a sequence nested levels deep around one scalar.
func nested(levels int) string {
	return strings.Repeat("[", levels) + "x" + strings.Repeat("]", levels)
}

// blockMapping is a block mapping levels deep, the frontmatter's own mapping the first.
func blockMapping(levels int) []string {
	lines := make([]string, levels)
	for i := range lines {
		lines[i] = strings.Repeat("  ", i) + fmt.Sprintf("k%d:", i)
	}
	lines[levels-1] += " x"
	return lines
}

// Each block runs as its own subtest, so that one block can be run alone.
func TestAliasReadsAsNamedNodeAndCycleDepthOrCountPastBoundIsError(t *testing.T) {
	scalarAliases := make([]string, 100)
	for i := range scalarAliases {
		scalarAliases[i] = "*a"
	}
	// Each block, and the reader's exact error, or "" where it reads.
	cases := []struct {
		name  string
		lines []string
		want  string
	}{
		{"an alias to a scalar", []string{"owners: [&o Jo, *o]"}, ""},
		{"a sequence holding an alias to itself", []string{"owners: &a [*a]"}, cycle},
		{"a mapping whose sequence holds an alias to it", []string{"m: &m {k: [*m]}"}, cycle},
		{"a pairs entry holding an alias to its sequence", []string{"kind: &a !!pairs [x: *a]"}, cycle},
		{"an anchored pairs entry holding an alias to itself", []string{"kind: !!pairs [ &a {x: *a} ]"}, cycle},
		{"an anchored omap entry holding an alias to itself", []string{"kind: !!omap [ &a {x: *a} ]"}, cycle},
		{"a key given twice before a later cycle", []string{"a: x", "a: y", "b: &b [*b]"}, duplicate("a")},
		{
			"exactly 1,000,000 values: 9,999 entries aliased 100 times",
			[]string{"a: &a " + copies(9999, "x"), "b: " + copies(100, "*a")},
			"",
		},
		{
			"one value more: and one scalar alias",
			[]string{"a0: &a0 x", "a: &a " + copies(9999, "x"), "b: [" + strings.Join(scalarAliases, ", ") + ", *a0]"},
			tooMany,
		},
		{
			"exactly 1,000,000 values: 4,999 keys with no value aliased 100 times, and 100 scalar aliases",
			[]string{"x: &x a", "m: &m " + emptyKeys(4999), "b: " + copies(100, "*m"), "c: " + copies(100, "*x")},
			"",
		},
		{
			"one value more: 101 scalar aliases",
			[]string{"x: &x a", "m: &m " + emptyKeys(4999), "b: " + copies(100, "*m"), "c: " + copies(101, "*x")},
			tooMany,
		},
		{"anchors ten to a level, to level 5", laughs(5), tooMany},
		{"101 aliases to one scalar", []string{"x: &x a", "l: " + copies(101, "*x")}, ""},
		{"100 levels through aliases: 99 chain entries", append(chain(99), "purpose: *a99"), ""},
		{"101 levels through aliases: 100 chain entries", append(chain(100), "purpose: *a100"), tooDeep},
		{"100 levels: 99 nested sequences", []string{"purpose: " + nested(99)}, ""},
		{"101 levels: 100 nested sequences", []string{"purpose: " + nested(100)}, tooDeep},
		{"a pairs entry holding 150 nested sequences", []string{"purpose: !!pairs [x: " + nested(150) + "]"}, tooDeep},
		{"a chain of 1,200 entries", append(chain(1200), "kind: *a1200"), tooDeep},
		{"a block mapping 101 levels deep", blockMapping(101), tooDeep},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			fm := frontmatter.Parse(strings.Join(append(append([]string{"---"}, c.lines...), "---", ""), "\n"))
			got := fm.Error
			if got == "" && fm.Data == nil {
				got = "no data"
			}
			if got != c.want {
				t.Errorf("got %s; want %s", orValue(got), orValue(c.want))
			}
		})
	}
}

func orValue(outcome string) string {
	if outcome == "" {
		return "a value"
	}
	return outcome
}

// plainWords are the typed words of the three readers' split forms, in the table's
// order, then three leading-zero runs and a long one. Parity's first scenario holds the
// same profile.
var plainWords = []string{
	"08", "09", "0o17", "0o0", "0b11", "0b0", "-0b11", "+0b11", "-0x1f", "+0x1f",
	"1_000", "1__", "0_7", "0_", "-1_0", "0x1_f", "0b1_1",
	"-.5", "+.5", "1e3", "1E3", "1e+3", "1e-3", "1.5e3", "1.e3", ".5e3", "1e999",
	"1_0.5", "1_.", "1._", "1.5_", ".5_", "1_000.5e+3",
	".inf", ".Inf", ".INF", "-.inf", "+.inf", "-.Inf", "+.INF", ".nan", ".NaN", ".NAN",
	"1:30", "12:30:45", "1:5", "1:59", "-1:30", "+1:30", "1_0:30", "1:30.5", "1:30.", "0:30.5", "0:30.",
	"1:2:3.4", "10:10", "100:00", "<<", "=", "0e0",
	"0123", "017", "-017", strings.Repeat("0", 4400) + "17",
}

func TestProfileHoldingHandWrittenPlainWordsReportsOneSetOfFindings(t *testing.T) {
	lines := []string{"---", "id: plain-words", "name: Plain words", "role: reviewer", "inherits: core", "owners:"}
	for _, word := range plainWords {
		lines = append(lines, "  - "+word)
	}
	fm := frontmatter.Parse(strings.Join(append(lines, "---", ""), "\n"))
	if fm.Error != "" {
		t.Fatalf("unexpected error: %q", fm.Error)
	}
	// The entries every reader types: the numbers among the words, and the four runs.
	typed := []int{0, 1, 2, 3, 17, 18, 19, 20, 21, 22, 23, 24, 25, 59, 60, 61, 62, 63}
	want := make([]string, 0, len(typed))
	for _, n := range typed {
		want = append(want, fmt.Sprintf("/owners/%d must be of type string", n))
	}
	if got := sorted(schemas.SchemaErrors("agent-profile", fm.Data)); !reflect.DeepEqual(got, sorted(want)) {
		t.Errorf("got %q; want %q", got, sorted(want))
	}
}

// A nesting deeper than the YAML library composes. Mirrors the same block in
// packages/sdk/test/frontmatter.test.ts: the TypeScript and Python suites hold the same
// rows. Each YAML library gives up at a depth of its own, yaml.v3 past 10,000 levels, so
// a block past 100 levels is refused in the depth bound's words wherever that happens.

// deepValue is a value nested levels flow sequences deep around scalar, under the key k.
func deepValue(levels int, scalar string) string {
	return "k: " + strings.Repeat("[", levels) + scalar + strings.Repeat("]", levels)
}

// deepBlock is a block nested past the bound, and how many times in a row it is read.
type deepBlock struct {
	name  string
	block string
	reads int
}

func deepBlocks() []deepBlock {
	var blocks []deepBlock
	for _, n := range []int{100, 101, 487, 488, 744, 3000, 10001} {
		blocks = append(blocks, deepBlock{fmt.Sprintf("%d sequences", n), deepValue(n, "x"), 1})
	}
	flowMappings := "k: " + strings.Repeat("{a: ", 3000) + "x" + strings.Repeat("}", 3000)
	blocks = append(blocks, deepBlock{"3000 flow mappings", flowMappings, 1})
	for _, n := range []int{3000, 10001} {
		blocks = append(blocks, deepBlock{fmt.Sprintf("%d block sequences", n), "k:\n" + strings.Repeat("- ", n) + "x", 1})
	}
	blocks = append(blocks, deepBlock{"a block mapping 1000 levels deep", strings.Join(blockMapping(1000), "\n"), 1})
	for _, n := range []int{744, 760} {
		for _, scalar := range []string{"true", "0x1f"} {
			blocks = append(blocks, deepBlock{fmt.Sprintf("%d sequences around %s", n, scalar), deepValue(n, scalar), 3})
		}
	}
	return blocks
}

// Each block runs as its own subtest, so that one block can be run alone.
func TestBlockNestedDeeperThanYAMLLibraryComposesIsDepthRefusal(t *testing.T) {
	read := frontmatter.Parse("---\n" + deepValue(99, "x") + "\n---\n\nBody.\n")
	if read.Error != "" || read.Data == nil {
		t.Fatalf("99 sequences: %s", shown(read, nil))
	}
	if _, ok := read.Data["k"]; !ok {
		t.Fatalf("99 sequences: the result holds no key k")
	}
	for _, b := range deepBlocks() {
		t.Run(b.name, func(t *testing.T) {
			for i := 1; i <= b.reads; i++ {
				fm := frontmatter.Parse("---\n" + b.block + "\n---\n\nBody.\n")
				if fm.Data != nil || fm.Body != "\nBody.\n" || fm.Error != tooDeep {
					t.Errorf("read %d: %s", i, shown(fm, nil))
				}
			}
		})
	}
}

// secondFaultAnswer is whether got is what want names for a block with a second fault.
func secondFaultAnswer(want, got string) bool {
	switch want {
	case "the depth refusal":
		return got == tooDeep
	case "another frontmatter error":
		return strings.HasPrefix(got, "invalid YAML: ") && got != tooDeep
	case "no depth refusal":
		return got != tooDeep
	}
	panic("no answer is named " + want)
}

// A block whose second fault the three readers meet in different orders is in no row:
// they still name different errors for it.
func TestSecondFaultBesideDeepNestingIsReportedInOrderReaderMeetsThem(t *testing.T) {
	cases := []struct {
		name  string
		lines []string
		want  string
	}{
		{"3000 sequences, then a key given twice", []string{deepValue(3000, "x"), "a: 1", "a: 2"}, "the depth refusal"},
		{"an unclosed quote, then 3000 sequences", []string{`a: "p`, deepValue(3000, "x")}, "another frontmatter error"},
		{"!!timestamp x inside 150 sequences", []string{deepValue(150, "!!timestamp x")}, "the depth refusal"},
		{"a key given twice, then !!timestamp x", []string{"a: 1", "a: 2", "k: !!timestamp x"}, "another frontmatter error"},
		{"!!timestamp x alone", []string{"k: !!timestamp x"}, "no depth refusal"},
		{"!!timestamp x inside 99 sequences", []string{deepValue(99, "!!timestamp x")}, "no depth refusal"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			fm := frontmatter.Parse(strings.Join(append(append([]string{"---"}, c.lines...), "---", "", "Body.", ""), "\n"))
			if !secondFaultAnswer(c.want, fm.Error) {
				t.Errorf("got %s; want %s", shown(fm, nil), c.want)
			}
		})
	}
}

// --- Explicit !!timestamp, !!binary and !!set tags ---
// Mirrors TAGGED in packages/sdk/test/frontmatter.test.ts: the TypeScript and Python suites
// hold the same rows, by name and in this order, each with its own word list and generator,
// so the three SDKs read one tagged scalar to one value and one key, and one tagged mapping
// to one mapping.

// A taggedRow is a block's lines and either the reader's exact error or the whole value it
// returns, whose numbers are int64 as the reader builds them.
type taggedRow struct {
	name  string
	lines []string
	err   string
	data  map[string]any
}

// sets is a value levels sets deep around one word, under the key k.
func sets(levels int) string {
	return "k: " + strings.Repeat("!!set {a: ", levels) + "x" + strings.Repeat("}", levels)
}

// nestedSets is what sets reads as: levels mappings, each holding the next under a.
func nestedSets(levels int) any {
	if levels == 0 {
		return "x"
	}
	return map[string]any{"a": nestedSets(levels - 1)}
}

// typedWords are words the YAML 1.2 core schema types when no tag is written, each as
// written and as its text: one of each class the core schema types (a decimal,
// hexadecimal, octal and exponent number, a fraction, the booleans in two casings, null in
// its spellings and nothing), quoted where a quote is what keeps the text, and .inf, a
// number with no finite value, which every reader already keeps as text.
var typedWords = []struct{ written, text string }{
	{"2001", "2001"},
	{"1234", "1234"},
	{"0x1f", "0x1f"},
	{"0o17", "0o17"},
	{"1e3", "1e3"},
	{"-.5", "-.5"},
	{"true", "true"},
	{"TRUE", "TRUE"},
	{"false", "false"},
	{"null", "null"},
	{"NULL", "NULL"},
	{"~", "~"},
	{"", ""},
	{"\"\"", ""},
	{"\"1234\"", "1234"},
	{"\"true\"", "true"},
	{".inf", ".inf"},
}

// typedWordRows are each typed word under each scalar tag, as a value and then as a key:
// the tag keeps the text, so neither is the number, boolean or null the word spells
// untagged.
func typedWordRows() []taggedRow {
	var rows []taggedRow
	for _, tag := range []string{"!!timestamp", "!!binary"} {
		for _, w := range typedWords {
			tagged, name := tag+" "+w.written, tag+" "+w.written
			if w.written == "" {
				tagged, name = tag, tag+" over nothing"
			}
			rows = append(rows,
				taggedRow{name, []string{"k: " + tagged}, "", map[string]any{"k": w.text}},
				taggedRow{name + " as a key", []string{"? " + tagged, ": v"}, "", map[string]any{w.text: "v"}},
			)
		}
	}
	return rows
}

// underYAML11 is lines in a %YAML 1.1 directive document, whose schema holds tags of these
// three names. A bare --- line inside the block would end the frontmatter, so the document
// opens with --- !!map.
func underYAML11(lines ...string) []string {
	return append([]string{"%YAML 1.1", "--- !!map"}, lines...)
}

func taggedRows() []taggedRow {
	rows := []taggedRow{
		{"a date", []string{"k: !!timestamp 2001-01-01"}, "", map[string]any{"k": "2001-01-01"}},
		{"a date-time with a zone", []string{"k: !!timestamp 2001-12-14t21:59:43.10-05:00"}, "", map[string]any{"k": "2001-12-14t21:59:43.10-05:00"}},
		{"a date-time with spaces and a short zone", []string{"k: !!timestamp 2001-12-14 21:59:43.10 -5"}, "", map[string]any{"k": "2001-12-14 21:59:43.10 -5"}},
		{"a date-time in UTC", []string{"k: !!timestamp 2001-12-15T02:59:43.1Z"}, "", map[string]any{"k": "2001-12-15T02:59:43.1Z"}},
		{"a date-time with no zone", []string{"k: !!timestamp 2001-12-14T21:59:43"}, "", map[string]any{"k": "2001-12-14T21:59:43"}},
		{"a date no calendar holds", []string{"k: !!timestamp 2001-13-45"}, "", map[string]any{"k": "2001-13-45"}},
		{"a word that is not a date", []string{"k: !!timestamp x"}, "", map[string]any{"k": "x"}},
		{"a quoted date", []string{"k: !!timestamp \"2001-01-01\""}, "", map[string]any{"k": "2001-01-01"}},
		{"base64 text", []string{"k: !!binary aGk="}, "", map[string]any{"k": "aGk="}},
		{"base64 text in a block scalar", []string{"k: !!binary |", "  aGVsbG8g", "  d29ybGQ="}, "", map[string]any{"k": "aGVsbG8g\nd29ybGQ=\n"}},
		{"a tagged scalar and an alias to it", []string{"a: &t !!timestamp 2001-01-01", "b: *t"}, "", map[string]any{"a": "2001-01-01", "b": "2001-01-01"}},
		{"a date as a key", []string{"? !!timestamp 2001-01-01", ": v"}, "", map[string]any{"2001-01-01": "v"}},
		{"a date-time with a zone as a key", []string{"? !!timestamp 2001-12-14t21:59:43.10-05:00", ": v"}, "", map[string]any{"2001-12-14t21:59:43.10-05:00": "v"}},
		{"a date-time with no zone as a key", []string{"? !!timestamp 2001-12-14T21:59:43", ": v"}, "", map[string]any{"2001-12-14T21:59:43": "v"}},
		{"a word that is not a date as a key", []string{"? !!timestamp x", ": v"}, "", map[string]any{"x": "v"}},
		{"base64 text as a key", []string{"? !!binary aGk=", ": v"}, "", map[string]any{"aGk=": "v"}},
		{"an alias to a tagged scalar as a key", []string{"a: &t !!timestamp 2001-01-01", "? *t", ": v"}, "", map[string]any{"a": "2001-01-01", "2001-01-01": "v"}},
		{"a tagged date and the same text as keys", []string{"? !!timestamp 2001-01-01", ": a", "2001-01-01: b"}, duplicate("2001-01-01"), nil},
		{"one instant in two spellings as keys", []string{"? !!timestamp 2001-01-01", ": a", "? !!timestamp 2001-01-01T00:00:00Z", ": b"}, "", map[string]any{"2001-01-01": "a", "2001-01-01T00:00:00Z": "b"}},
		{"base64 text and what it decodes to as keys", []string{"? !!binary aGk=", ": a", "hi: b"}, "", map[string]any{"aGk=": "a", "hi": "b"}},
		{"base64 text and the same text as keys", []string{"? !!binary aGk=", ": a", "aGk=: b"}, duplicate("aGk="), nil},
		{"a set", []string{"k: !!set {a: null}"}, "", map[string]any{"k": map[string]any{"a": nil}}},
		{"a set of two words", []string{"k: !!set {a, b}"}, "", map[string]any{"k": map[string]any{"a": nil, "b": nil}}},
		{"a set in block form", []string{"k: !!set", "  ? a", "  ? b"}, "", map[string]any{"k": map[string]any{"a": nil, "b": nil}}},
		{"an empty set", []string{"k: !!set {}"}, "", map[string]any{"k": map[string]any{}}},
		{"a set with a value that is not null", []string{"k: !!set {a: 1}"}, "", map[string]any{"k": map[string]any{"a": int64(1)}}},
		{"sets in a sequence", []string{"k: [!!set {a}, !!set {b: 1}]"}, "", map[string]any{"k": []any{map[string]any{"a": nil}, map[string]any{"b": int64(1)}}}},
		{"a set and an alias to it", []string{"a: &s !!set {x, y}", "b: *s"}, "", map[string]any{"a": map[string]any{"x": nil, "y": nil}, "b": map[string]any{"x": nil, "y": nil}}},
		{"a set as a key", []string{"? !!set {a: null}", ": v"}, collectionKey, nil},
		{"a set with a value that is not null as a key", []string{"? !!set {a: 1}", ": v"}, collectionKey, nil},
		{"a key given twice in a set", []string{"k: !!set {a: null, a: null}"}, duplicate("a"), nil},
		{"a set holding an alias to itself", []string{"k: &a !!set {b: *a}"}, cycle, nil},
		{"100 levels: 99 nested sets", []string{sets(99)}, "", map[string]any{"k": nestedSets(99)}},
		{"101 levels: 100 nested sets", []string{sets(100)}, tooDeep, nil},
		{"a key given twice, then a set with a value that is not null", []string{"a: 1", "a: 2", "k: !!set {a: 1}"}, duplicate("a"), nil},
	}
	rows = append(rows, typedWordRows()...)
	return append(rows, []taggedRow{
		{"a tagged hexadecimal word and the number it spells as keys", []string{"? !!binary 0x1f", ": a", "31: b"}, "", map[string]any{"31": "b", "0x1f": "a"}},
		{"a tagged null word and a null key", []string{"? !!timestamp null", ": a", "~: b"}, "", map[string]any{"null": "a", "": "b"}},
		{"digits in a block scalar with its line break stripped", []string{"k: !!binary |-", "  1234"}, "", map[string]any{"k": "1234"}},
		// The same tags where the directive's schema has its own: the reader's reading does
		// not depend on the directive, so the tagged value reads as it reads with no directive.
		{"under a %YAML 1.1 directive, base64 text", underYAML11("k: !!binary aGk="), "", map[string]any{"k": "aGk="}},
		{"under a %YAML 1.1 directive, base64 text as a key", underYAML11("? !!binary aGk=", ": v"), "", map[string]any{"aGk=": "v"}},
		{"under a %YAML 1.1 directive, a date", underYAML11("k: !!timestamp 2001-01-01"), "", map[string]any{"k": "2001-01-01"}},
		{"under a %YAML 1.1 directive, a date as a key", underYAML11("? !!timestamp 2001-01-01", ": v"), "", map[string]any{"2001-01-01": "v"}},
		{"under a %YAML 1.1 directive, a set with a value that is not null", underYAML11("k: !!set {a: 1}"), "", map[string]any{"k": map[string]any{"a": int64(1)}}},
		{"under a %YAML 1.1 directive, a set as a key", underYAML11("? !!set {a: null}", ": v"), collectionKey, nil},
	}...)
}

func TestExplicitTimestampOrBinaryTagReadsAsTextAndSetAsMapping(t *testing.T) {
	for _, r := range taggedRows() {
		t.Run(r.name, func(t *testing.T) {
			fm := frontmatter.Parse(strings.Join(append(append([]string{"---"}, r.lines...), "---", ""), "\n"))
			if r.err != "" {
				if fm.Error != r.err || fm.Data != nil {
					t.Errorf("got error %q, data %#v; want error %q", fm.Error, fm.Data, r.err)
				}
				return
			}
			if fm.Error != "" || !reflect.DeepEqual(fm.Data, r.data) {
				t.Errorf("got error %q, data %#v; want %#v", fm.Error, fm.Data, r.data)
			}
		})
	}
}
