// Package frontmatter extracts a leading YAML frontmatter block with YAML 1.2
// core scalar semantics, matching the Node `yaml` package and the Python
// _LejiLoader: unquoted dates stay strings, only true/false (any common
// casing) are booleans, and duplicate mapping keys are an error.
package frontmatter

import (
	"errors"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// Frontmatter is the parsed result: Data is the YAML mapping (nil when absent),
// Body the document after the block, Error set when the block exists but is invalid.
// Keys carries the top-level mapping's authored key order, which a Go map does not:
// the effective profile an inheritance resolves to is presented in that order.
type Frontmatter struct {
	Data  map[string]any
	Keys  []string
	Body  string
	Error string
}

// Submatch 1 is the line terminator ending the block's last line; Parse slices by
// its length so a CRLF file's terminator is kept whole.
var fence = regexp.MustCompile(`(\r?\n)---[ \t]*\r?\n`)

// The characters YAML allows nowhere in a document: the C0 controls other than tab,
// line feed and carriage return, DEL, the C1 controls other than U+0085, and the two
// noncharacters. yaml.v3 refuses them itself; the check is made here so that the three
// SDKs refuse the same set in the same words, whatever each library says.
var notYAML = regexp.MustCompile(`[\x{0}-\x{8}\x{B}\x{C}\x{E}-\x{1F}\x{7F}-\x{84}\x{86}-\x{9F}\x{FFFE}\x{FFFF}]`)

// Parse extracts the frontmatter block from a markdown document.
func Parse(text string) Frontmatter {
	if !strings.HasPrefix(text, "---\n") && !strings.HasPrefix(text, "---\r\n") {
		return Frontmatter{Data: nil, Body: text}
	}
	loc := fence.FindStringSubmatchIndex(text[3:])
	if loc == nil {
		return Frontmatter{Data: nil, Body: text, Error: "unterminated frontmatter block"}
	}
	// loc[3] ends submatch 1, which starts at the match start: slicing to it keeps
	// the whole terminator. Taking a fixed single byte leaves a CRLF file's bare
	// `\r` in the raw YAML, which yaml.v3 tolerates but the Node SDK's parser folds
	// into the last scalar's value. All three SDKs hand their YAML library the same
	// bytes rather than relying on a given library's leniency.
	raw := text[3 : 3+loc[3]]
	body := text[3+loc[1]:]
	if at := notYAML.FindStringIndex(raw); at != nil {
		r, _ := utf8.DecodeRuneInString(raw[at[0]:])
		return Frontmatter{Data: nil, Body: body, Error: fmt.Sprintf("invalid YAML: the frontmatter holds U+%04X, a character YAML does not allow", r)}
	}

	var root yaml.Node
	if err := yaml.Unmarshal([]byte(raw), &root); err != nil {
		first := strings.SplitN(err.Error(), "\n", 2)[0]
		if libraryDepth.MatchString(first) {
			// Past the depth bound by the library's own count: the bound's words.
			first = tooDeep
		}
		return Frontmatter{Data: nil, Body: body, Error: "invalid YAML: " + first}
	}
	// An empty document yields a Node with no content.
	if root.Kind == 0 || len(root.Content) == 0 {
		return Frontmatter{Data: nil, Body: body, Error: "frontmatter is not a YAML mapping"}
	}
	if err := structureError(root.Content[0]); err != nil {
		first := strings.SplitN(err.Error(), "\n", 2)[0]
		return Frontmatter{Data: nil, Body: body, Error: "invalid YAML: " + first}
	}
	val, err := convert(root.Content[0])
	if err != nil {
		first := strings.SplitN(err.Error(), "\n", 2)[0]
		return Frontmatter{Data: nil, Body: body, Error: "invalid YAML: " + first}
	}
	m, ok := val.(map[string]any)
	if !ok {
		return Frontmatter{Data: nil, Body: body, Error: "frontmatter is not a YAML mapping"}
	}
	return Frontmatter{Data: m, Keys: topLevelKeys(root.Content[0]), Body: body}
}

// topLevelKeys is the authored key order of the frontmatter mapping. Duplicate
// keys never reach here (convert rejects them), so the order is one key per pair.
func topLevelKeys(node *yaml.Node) []string {
	for node != nil && node.Kind == yaml.DocumentNode && len(node.Content) > 0 {
		node = node.Content[0]
	}
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	keys := make([]string, 0, len(node.Content)/2)
	for i := 0; i+1 < len(node.Content); i += 2 {
		key, err := scalarKey(node.Content[i])
		if err != nil {
			return nil
		}
		keys = append(keys, key)
	}
	return keys
}

var boolRe = regexp.MustCompile(`^(?:true|True|TRUE|false|False|FALSE)$`)
var intRe = regexp.MustCompile(`^[-+]?[0-9]+$`)
var octRe = regexp.MustCompile(`^0o[0-7]+$`)
var hexRe = regexp.MustCompile(`^0x[0-9a-fA-F]+$`)
var floatRe = regexp.MustCompile(`^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$`)

// convert walks a yaml.Node into Go values under YAML 1.2 core scalar resolution
// (no yes/no/on/off booleans, no timestamp coercion).
func convert(node *yaml.Node) (any, error) {
	switch node.Kind {
	case yaml.DocumentNode:
		if len(node.Content) == 0 {
			return nil, nil
		}
		return convert(node.Content[0])
	case yaml.MappingNode:
		out := make(map[string]any, len(node.Content)/2)
		for i := 0; i < len(node.Content); i += 2 {
			keyNode := node.Content[i]
			valNode := node.Content[i+1]
			key, err := scalarKey(keyNode)
			if err != nil {
				return nil, err
			}
			if _, seen := out[key]; seen {
				return nil, errors.New("duplicate key: " + key)
			}
			v, err := convert(valNode)
			if err != nil {
				return nil, err
			}
			out[key] = v
		}
		return out, nil
	case yaml.SequenceNode:
		out := make([]any, 0, len(node.Content))
		for _, c := range node.Content {
			v, err := convert(c)
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
		return out, nil
	case yaml.AliasNode:
		return convert(node.Alias)
	case yaml.ScalarNode:
		return scalar(node), nil
	default:
		return nil, nil
	}
}

// maxAliased is the most values the aliases of one block may bring in, each alias
// counted as every value of the node it names. Far above any hand-written block, and
// far below what would exhaust convert, which copies what an alias names.
const maxAliased = 1000000

// maxDepth is the most levels a block may nest: the sequences and mappings on one
// path down from the block's own mapping, which is the first, each alias counted as
// the levels of the node it names. Far above any hand-written block, and far below
// the depth at which a reader or a command that walks the value recursively runs out
// of stack in the other two SDKs.
const maxDepth = 100

// tooDeep is the depth refusal, in the same words wherever the depth is met.
var tooDeep = fmt.Sprintf("the frontmatter nests more than %d levels", maxDepth)

// libraryDepth matches yaml.v3's refusal of a block nested past its own limit, which
// it gives before the walk can run. The error has no type of its own, so its words
// are the only handle; the pattern is the whole first line, so no other error fits.
var libraryDepth = regexp.MustCompile(`^yaml: (line [0-9]+: )?exceeded max depth of [0-9]+$`)

// structureError is the first reason the composed block cannot be read as a value,
// or nil. The walk is in document order, each mapping's pairs in turn, key then
// value, as the Node and Python readers walk theirs, so the three refuse one block
// in the same words: a sequence or a mapping used as a key, a key its mapping
// already holds, an alias to a node that contains it (convert would never end), a
// block that nests more than maxDepth levels, and aliases that bring in more than
// maxAliased values. A `!!pairs` or `!!omap` entry is composed as a one-pair mapping,
// so it is walked as one. The walk keeps its own stack.
func structureError(root *yaml.Node) error {
	type frame struct {
		node  *yaml.Node
		at    int
		total int
		keys  map[string]bool
		// deepest is the most levels below this node so far.
		deepest int
	}
	sizes := map[*yaml.Node]int{}
	depths := map[*yaml.Node]int{}
	open := map[*yaml.Node]bool{}
	aliased := 0
	var stack []*frame
	next, pending := root, true
	for {
		if pending {
			pending = false
			size := 1
			switch next.Kind {
			case yaml.AliasNode:
				named := next.Alias
				if open[named] {
					return errors.New("an alias refers to a node that contains it")
				}
				levels := depths[named]
				if len(stack)+levels > maxDepth {
					return errors.New(tooDeep)
				}
				if len(stack) > 0 && levels > stack[len(stack)-1].deepest {
					stack[len(stack)-1].deepest = levels
				}
				if n, ok := sizes[named]; ok {
					size = n
				}
				aliased += size
				if aliased > maxAliased {
					return fmt.Errorf("the aliases bring in more than %d values", maxAliased)
				}
			case yaml.MappingNode, yaml.SequenceNode:
				if len(stack)+1 > maxDepth {
					return errors.New(tooDeep)
				}
				open[next] = true
				stack = append(stack, &frame{node: next, total: 1, keys: map[string]bool{}})
				continue
			}
			if len(stack) == 0 {
				return nil
			}
			stack[len(stack)-1].total += size
		}
		top := stack[len(stack)-1]
		if top.at == len(top.node.Content) {
			stack = stack[:len(stack)-1]
			delete(open, top.node)
			sizes[top.node] = top.total
			depths[top.node] = 1 + top.deepest
			if len(stack) == 0 {
				return nil
			}
			parent := stack[len(stack)-1]
			parent.total += top.total
			if 1+top.deepest > parent.deepest {
				parent.deepest = 1 + top.deepest
			}
			continue
		}
		child := top.node.Content[top.at]
		if top.node.Kind == yaml.MappingNode && top.at%2 == 0 {
			key := child
			if key.Kind == yaml.AliasNode {
				key = key.Alias
			}
			if key.Kind == yaml.MappingNode || key.Kind == yaml.SequenceNode {
				return errors.New("a sequence or a mapping is used as a mapping key")
			}
			spelled, _ := scalarKey(key)
			if top.keys[spelled] {
				return errors.New("duplicate key: " + spelled)
			}
			top.keys[spelled] = true
		}
		top.at++
		next, pending = child, true
	}
}

// scalarKey is a scalar key as the result holds it: null is the empty string, a
// boolean or a number is its JavaScript spelling, and a string is itself, as the
// Node reader's keys are. Two keys of one mapping with the same string are one key
// twice. An alias key is the scalar it names.
func scalarKey(node *yaml.Node) (string, error) {
	if node.Kind == yaml.AliasNode {
		node = node.Alias
	}
	switch t := scalar(node).(type) {
	case string:
		return t, nil
	case bool:
		if t {
			return "true", nil
		}
		return "false", nil
	case int64:
		return numberKey(float64(t)), nil
	case float64:
		return numberKey(t), nil
	default:
		return "", nil
	}
}

// numberKey spells a finite number as JavaScript's String does: the shortest digits
// that read back as the number, in positional form from 1e-6 to below 1e21 and in
// exponent form outside it.
func numberKey(f float64) string {
	if f == 0 {
		return "0"
	}
	sign := ""
	if f < 0 {
		sign, f = "-", -f
	}
	mantissa, exponent, _ := strings.Cut(strconv.FormatFloat(f, 'e', -1, 64), "e")
	digits := strings.Replace(mantissa, ".", "", 1)
	e, _ := strconv.Atoi(exponent)
	point := e + 1
	switch {
	case len(digits) <= point && point <= 21:
		return sign + digits + strings.Repeat("0", point-len(digits))
	case 0 < point && point <= 21:
		return sign + digits[:point] + "." + digits[point:]
	case -6 < point && point <= 0:
		return sign + "0." + strings.Repeat("0", -point) + digits
	}
	m := digits[:1]
	if len(digits) > 1 {
		m += "." + digits[1:]
	}
	if e >= 0 {
		return sign + m + "e+" + strconv.Itoa(e)
	}
	return sign + m + "e-" + strconv.Itoa(-e)
}

// scalar resolves a scalar node under YAML 1.2 core rules. Quoted scalars
// (style != 0 with quote styles) are always strings.
func scalar(node *yaml.Node) any {
	// Only a tag the author wrote decides here. On an untagged scalar the tag is
	// yaml.v3's own guess, made under its rules: it calls a hexadecimal or octal
	// integer past 64 bits a string, which the patterns below read as a number,
	// as the Node and Python readers do.
	if node.Style&yaml.TaggedStyle != 0 {
		switch node.Tag {
		case "!!str":
			return node.Value
		case "!!timestamp", "!!binary":
			// The text as written, never a date, bytes or a word the core schema types,
			// as the Node and Python readers read it: `!!binary 1234` is the text 1234
			// and `!!timestamp true` the text true, so one file reads to one value in
			// each SDK. A quoted scalar carries the tagged style too, so it is read here.
			return node.Value
		case "!!null":
			return nil
		}
	}
	// Quoted or block scalars are strings verbatim.
	if node.Style == yaml.SingleQuotedStyle || node.Style == yaml.DoubleQuotedStyle ||
		node.Style == yaml.LiteralStyle || node.Style == yaml.FoldedStyle {
		return node.Value
	}
	val := node.Value
	switch val {
	case "", "~", "null", "Null", "NULL":
		return nil
	}
	if boolRe.MatchString(val) {
		return strings.EqualFold(val, "true")
	}
	if intRe.MatchString(val) {
		if n, err := strconv.ParseInt(val, 10, 64); err == nil {
			return n
		}
	}
	if octRe.MatchString(val) {
		return radixInt(val[2:], 8, val)
	}
	if hexRe.MatchString(val) {
		return radixInt(val[2:], 16, val)
	}
	if floatRe.MatchString(val) {
		if f, err := strconv.ParseFloat(val, 64); err == nil {
			return f
		}
	}
	// What is left is a string, and so is a number with no finite value: `.inf`,
	// `.nan`, and a number too large for a float64 (ParseFloat reports it as an
	// error above). Frontmatter is validated and printed as JSON, which has no
	// such value; the Node and Python readers keep the same words as text.
	return val
}

// radixInt reads the digits of a `0o` or `0x` integer: an int64 where it fits, else
// the nearest float64, which is the number the Node reader holds, else the scalar's
// own text when no float64 is large enough.
func radixInt(digits string, base int, text string) any {
	if n, err := strconv.ParseInt(digits, base, 64); err == nil {
		return n
	}
	n, ok := new(big.Int).SetString(digits, base)
	if !ok {
		return text
	}
	f, _ := new(big.Float).SetInt(n).Float64()
	if math.IsInf(f, 0) {
		return text
	}
	return f
}
