package initcmd

import "testing"

// The manifest schema's path pattern refuses a root holding a carriage return, U+2028
// or U+2029, and the Node CLI's prompt ends an answer at each, so its path guard never
// sees one. The root is shown by %q, so the error stays one line; each character is an
// escape in the source. A line feed never reaches the check: the prompt reads to it.
func TestInitRefusesARootHoldingALineBreak(t *testing.T) {
	for _, row := range []struct{ name, root, want string }{
		{"a carriage return", "a\rb", `context root "a\rb/" is not a safe relative path`},
		{"U+2028", "a\u2028b", `context root "a\u2028b/" is not a safe relative path`},
		{"U+2029", "a\u2029b", `context root "a\u2029b/" is not a safe relative path`},
	} {
		t.Run(row.name, func(t *testing.T) {
			created, err := initInNewDir(t, row.root, false)
			if err == nil || err.Error() != row.want {
				t.Fatalf("error %v, want %q", err, row.want)
			}
			if created {
				t.Fatal("the target directory was created")
			}
		})
	}
}

func TestInitDryRunRefusesARootHoldingACarriageReturn(t *testing.T) {
	created, err := initInNewDir(t, "a\rb", true)
	want := `context root "a\rb/" is not a safe relative path`
	if err == nil || err.Error() != want {
		t.Fatalf("error %v, want %q", err, want)
	}
	if created {
		t.Fatal("the target directory was created")
	}
}

// The path test runs first, so a root it refuses keeps its message and its reason.
func TestInitRootRefusalKeepsThePathTestFirst(t *testing.T) {
	created, err := initInNewDir(t, "../a\rb", false)
	want := `context root "../a\rb/" is not a safe relative path: path "../a\rb" escapes the layer root via ".."`
	if err == nil || err.Error() != want {
		t.Fatalf("error %v, want %q", err, want)
	}
	if created {
		t.Fatal("the target directory was created")
	}
}

// The line-break test runs before the index-name check, so a root both refuse (a
// carriage return, and a "#" after a space) gets the unsafe-root refusal.
func TestInitLineBreakRefusalComesBeforeTheIndexNameCheck(t *testing.T) {
	created, err := initInNewDir(t, "a\rb #1", false)
	want := `context root "a\rb #1/" is not a safe relative path`
	if err == nil || err.Error() != want {
		t.Fatalf("error %v, want %q", err, want)
	}
	if created {
		t.Fatal("the target directory was created")
	}
}
