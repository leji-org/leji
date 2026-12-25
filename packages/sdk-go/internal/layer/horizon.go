package layer

// A document's or profile's review horizon (spec/governance.md, Freshness): the one
// reading route, freshness and the index writer share, and the test validate uses to
// leave a profile's horizon to the profile schema check.

import (
	"os"
	"path/filepath"
	"regexp"

	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// ReviewAfterPattern is the `freshness.reviewAfter` pattern of the agent-profile and
// context-index schemas, byte for byte.
const ReviewAfterPattern = `^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`

// In Go's engine `\d` is the ten ASCII digits and `$` without the multi-line flag is the
// end of the text, as the schemas read the pattern.
var reviewAfterRe = regexp.MustCompile(ReviewAfterPattern)

// ReviewAfter is what frontmatter says of a review horizon: whether it declares
// `freshness.reviewAfter` (whatever its value, null included), and the horizon, that
// value when it is a string the pattern accepts, otherwise "". A horizon is never empty.
type ReviewAfter struct {
	Declared bool
	Horizon  string
}

// ReadReviewAfter reads frontmatter's review horizon by the schemas' pattern.
func ReadReviewAfter(fm map[string]any) ReviewAfter {
	fresh, ok := fm["freshness"].(map[string]any)
	if !ok {
		return ReviewAfter{}
	}
	v, has := fresh["reviewAfter"]
	if !has {
		return ReviewAfter{}
	}
	if s, ok := v.(string); ok && reviewAfterRe.MatchString(s) {
		return ReviewAfter{Declared: true, Horizon: s}
	}
	return ReviewAfter{Declared: true}
}

// FileSet is a set of files in the context layer. A path names a file of the set when it
// equals a member's path after normalizeEntryPath's fold, or is one file with it by
// os.SameFile, following links. One file can reach two scans under spellings the fold
// does not reach (another letter case or Unicode normalization, a link), and the file
// system that opened both paths is what says they are one file. A path whose identity
// cannot be read has none.
type FileSet struct {
	root    string
	paths   map[string]bool
	members []os.FileInfo
}

// NewFileSet is an empty set of files below root.
func NewFileSet(root string) *FileSet {
	return &FileSet{root: root, paths: map[string]bool{}}
}

// Add puts the file a path names in the set.
func (s *FileSet) Add(relPath string) {
	s.paths[normalizeEntryPath(relPath)] = true
	if info, err := os.Stat(filepath.Join(s.root, relPath)); err == nil {
		s.members = append(s.members, info)
	}
}

// Has reports whether a path names a file of the set.
func (s *FileSet) Has(relPath string) bool {
	if s.paths[normalizeEntryPath(relPath)] {
		return true
	}
	info, err := os.Stat(filepath.Join(s.root, relPath))
	if err != nil {
		return false
	}
	for _, member := range s.members {
		if os.SameFile(info, member) {
			return true
		}
	}
	return false
}

// ProfileFileMatcher reports whether a path in the context layer names a file of the
// profile set, the files the profile checks read.
func ProfileFileMatcher(root string, m *manifest.Manifest) func(relPath string) bool {
	files := NewFileSet(root)
	for _, p := range ScanProfileSet(root, m) {
		files.Add(p.RelPath)
	}
	return files.Has
}
