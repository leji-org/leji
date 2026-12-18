package cli

// A line that begins "leji: " is written by errorLine, is a fixed line printed alone, or
// is one of the formats listed here at its listed number of sites.
//
// The check parses this package's production files and finds every string literal whose
// value begins "leji: ". Each must be in one of three places: inside the body of
// errorLine; the sole value a fmt print call writes (Println, Print, or Fprintln, Fprint
// after the writer), or the sole argument of Printf or Fprintf after the writer, with no
// formatting verb; or a format listed below, used at exactly its listed number of sites.
// A literal that is one operand of a concatenation, one of several values, an argument of
// any other call, or the value of a variable or constant is in none of the three. A count
// the package does not match, above or below, fails, so a further use of a listed format
// is read in review before its count is raised.

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// listedLines are the "leji: " literals written outside errorLine, each with its number
// of sites and its reason.
var listedLines = []struct {
	format string
	count  int
	reason string
}{
	{"leji: %s\n\n", 2, "a usage error: a flag the command line could not parse, and badge's --out"},
	{"leji: %s is not valid for %q\n\n", 1, "a usage error naming a flag the command does not take"},
	{"leji: unexpected argument %q for %q\n\n", 1, "a usage error naming an argument the command does not take"},
	{"leji: --before must be a calendar date (YYYY-MM-DD), got %q\n", 1, "a usage error echoing the flag's value"},
	{"leji: --as-of must be a calendar date (YYYY-MM-DD), got %q\n", 1, "a usage error echoing the flag's value"},
	{"leji: unknown category %q; expected one of %s\n", 1, "a usage error echoing the flag's value"},
	{"leji: invalid topic %s; a topic is Unicode scalar values (no unpaired surrogates)\n", 1, "a usage error echoing the flag's value"},
	{"leji: unknown provider %q; expected github, gitlab, circleci, or azure\n\n", 1, "a usage error echoing the flag's value"},
	{"leji: unknown command %q\n\n", 1, "a usage error echoing the command typed"},
	{"leji: boot profile ", 1, "the boot profile line, written whole through escapeControls at its own site"},
}

// fixedLine reports whether lit is the only value a fmt print call writes, with no
// formatting verb when the call formats.
func fixedLine(call *ast.CallExpr, lit *ast.BasicLit, value string) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	if pkg, ok := sel.X.(*ast.Ident); !ok || pkg.Name != "fmt" {
		return false
	}
	values := call.Args
	switch sel.Sel.Name {
	case "Println", "Print", "Printf":
	case "Fprintln", "Fprint", "Fprintf":
		if len(values) == 0 {
			return false
		}
		values = values[1:]
	default:
		return false
	}
	if len(values) != 1 || values[0] != ast.Expr(lit) {
		return false
	}
	if strings.HasSuffix(sel.Sel.Name, "f") && strings.Contains(strings.ReplaceAll(value, "%%", ""), "%") {
		return false
	}
	return true
}

func TestAnErrorLineIsWrittenByOneFunction(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	counts := map[string]int{}
	var outside []string
	read := 0
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		src, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		f, err := parser.ParseFile(fset, file, src, 0)
		if err != nil {
			t.Fatal(err)
		}
		read++
		placed := map[*ast.BasicLit]bool{}
		for _, decl := range f.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok && fn.Recv == nil && fn.Name.Name == "errorLine" && fn.Body != nil {
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					if lit, ok := n.(*ast.BasicLit); ok {
						placed[lit] = true
					}
					return true
				})
			}
		}
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			for _, arg := range call.Args {
				if lit, ok := arg.(*ast.BasicLit); ok && lit.Kind == token.STRING {
					if value, err := strconv.Unquote(lit.Value); err == nil && fixedLine(call, lit, value) {
						placed[lit] = true
					}
				}
			}
			return true
		})
		ast.Inspect(f, func(n ast.Node) bool {
			lit, ok := n.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			value, err := strconv.Unquote(lit.Value)
			if err != nil || !strings.HasPrefix(value, "leji: ") || placed[lit] {
				return true
			}
			for _, l := range listedLines {
				if l.format == value {
					counts[value]++
					return true
				}
			}
			outside = append(outside, fset.Position(lit.Pos()).String()+": "+strconv.Quote(value))
			return true
		})
	}
	if read == 0 {
		t.Fatal("no production file of this package was read")
	}
	if len(outside) > 0 {
		t.Errorf("%d \"leji: \" literals outside errorLine, a fixed line and the listed formats:\n%s",
			len(outside), strings.Join(outside, "\n"))
	}
	for _, l := range listedLines {
		if got := counts[l.format]; got != l.count {
			t.Errorf("%q is used at %d sites, listed at %d (%s)", l.format, got, l.count, l.reason)
		}
	}
}
