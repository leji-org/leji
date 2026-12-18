package fsx_test

// The predicate the route walk asks before it hands a listed name to the containment
// walk, called from outside the package as the route walk calls it. Mirrors the table
// in packages/sdk/test/route-device-names.test.ts: the same rows in the three SDKs.

import (
	"fmt"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
)

// tableRoot is the root the separator-built rows are spelled under, in this platform's
// own form.
var tableRoot = func() string {
	if runtime.GOOS == "windows" {
		return `C:\repo`
	}
	return "/srv/repo"
}()

// tableNames are the candidate file names: every one but the last is a name Win32
// reads as a device.
var tableNames = []string{
	"NUL.md",
	"nul.MD",
	"aux.md",
	"COM1.md",
	"COM\u00b9.md",
	"CONIN$.md",
	"NUL .md",
	"NUL.tar.md",
	"NULL.md",
}

// tableEdgeNames are names at the edges of the rule, each with the predicate's answer.
var tableEdgeNames = []struct {
	name   string
	answer bool
}{
	{"NUL", true},
	{"nul.", true},
	{"NUL:x", true},
	{"Con", true},
	{"Prn.md", true},
	{"CONOUT$", true},
	{"conout$.md", true},
	{"CON\u0131N$.md", true},
	{"LPT\u00b3.txt", true},
	{"LPT1 .md", true},
	{"COM0.md", false},
	{"COM10.md", false},
	{".NUL", false},
	{"nul_.md", false},
	{"CONSOLE.md", false},
	{"LPT.md", false},
	{" NUL.md", false},
	{"NUL\t.md", false},
}

type tableRow struct {
	root, candidate string
	answer          bool
}

// reservedNameTable is the predicate's rows. A row is spelled with `/` as written, or
// built with this platform's separator under tableRoot, so every answer is the same on
// every platform.
func reservedNameTable() []tableRow {
	section := append(slices.Clone(tableNames), "x/NUL.md")
	var rows []tableRow
	for _, name := range section {
		parts := append([]string{tableRoot, "docs"}, strings.Split(name, "/")...)
		rows = append(rows, tableRow{tableRoot, filepath.Join(parts...), name != "NULL.md"})
	}
	// The shape the route walk hands: the listed name alone, as a child of the root.
	for _, name := range tableNames {
		rows = append(rows, tableRow{tableRoot, filepath.Join(tableRoot, name), name != "NULL.md"})
	}
	for _, name := range section {
		rows = append(rows, tableRow{"C:/repo", "C:/repo/docs/" + name, name != "NULL.md"})
	}
	// The root argument's own names are never read; a candidate outside it is read whole.
	rows = append(rows,
		tableRow{"/srv/repo/docs/aux", "/srv/repo/docs/aux/plain.md", false},
		tableRow{"/srv/repo", "/srv/repo/docs/aux/plain.md", true},
		tableRow{"/srv/NUL/repo", "/srv/NUL/repo/docs/plain.md", false},
		tableRow{"/srv/repo", "/srv/other/NUL.md", true},
	)
	// A plain name under a device-named directory: its path holds such a name, and the
	// name alone does not.
	rows = append(rows,
		tableRow{tableRoot, filepath.Join(tableRoot, "docs", "aux", "inner.md"), true},
		tableRow{tableRoot, filepath.Join(tableRoot, "inner.md"), false},
	)
	for _, edge := range tableEdgeNames {
		rows = append(rows, tableRow{"/srv/repo", "/srv/repo/docs/" + edge.name, edge.answer})
	}
	return rows
}

func TestReservedNameTable(t *testing.T) {
	rows := reservedNameTable()
	if len(rows) != 53 {
		t.Fatalf("the same rows in the three SDKs: %d rows, want 53", len(rows))
	}
	var wrong []string
	for _, row := range rows {
		if fsx.ReservedBeforeNormalizing(row.root, row.candidate) != row.answer {
			wrong = append(wrong, fmt.Sprintf("%q %q: expected %v", row.root, row.candidate, row.answer))
		}
	}
	if len(wrong) > 0 {
		t.Fatalf("the predicate disagrees with the shared table:\n  %s", strings.Join(wrong, "\n  "))
	}
}
