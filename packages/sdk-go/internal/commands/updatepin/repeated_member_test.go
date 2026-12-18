package updatepin

// The declaration this run compared is read from the manifest as LoadManifest reads it:
// where an object names a member twice, the last member counts, so an earlier mount's
// tracking ref is not part of the declaration.

import "testing"

func TestRepeatedMemberDeclarationUnchangedReadsTheLast(t *testing.T) {
	const pin = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"
	withRef := `{"name": "one", "source": "https://example.com/one", "pin": "` + pin + `", "trackingRef": "refs/heads/main"}`
	withoutRef := `{"name": "one", "source": "https://example.com/one", "pin": "` + pin + `"}`
	declaration := declarationSnapshot{name: "one", source: "https://example.com/one", pin: pin}
	for name, text := range map[string]string{
		"mounts twice":     `{"federation": {"mounts": [` + withRef + `], "mounts": [` + withoutRef + `]}}`,
		"federation twice": `{"federation": {"mounts": [` + withRef + `]}, "federation": {"mounts": [` + withoutRef + `]}}`,
	} {
		if !declarationUnchanged(text, declaration) {
			t.Errorf("%s: the declaration reads as changed; the last member declares no tracking ref", name)
		}
	}
}
