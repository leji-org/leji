// Package indexgen generates, checks, and serializes the context index.
package indexgen

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/git"
	"github.com/leji-org/leji/packages/sdk-go/internal/jsonenc"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/schemas"
)

// IndexEntry mirrors the Node IndexEntry; optional fields use pointers/nil slices
// so they omit exactly as Node/Python omit undefined fields.
type IndexEntry struct {
	ID       string
	Path     string
	Title    string
	Category string
	// Kind is "intent" or "record". Always emitted; consumers treat an
	// absent value (older indexes) as "intent".
	Kind string
	// Date is a record's date, sourced only from valid frontmatter `date`.
	Date         string
	Summary      string
	Tags         []string
	Owners       []string
	LastModified string
	ContentHash  string
	Freshness    *Freshness
	Links        []string
}

type Freshness struct {
	ReviewAfter string
}

// IndexMount is a federated sibling's routing record from federation.mounts.
type IndexMount struct {
	Name         string
	Source       string
	Pin          string
	TrackingRef  string
	Owner        manifest.Owner
	Role         string
	Categories   []string
	Topics       []string
	RequiredWhen []string
}

type ContextIndex struct {
	Schema        string
	SchemaVersion string
	GeneratedAt   string
	Generator     *Generator
	RootPath      string
	Entries       []IndexEntry
	Mounts        []IndexMount
}

type Generator struct {
	Name    string
	Version string
}

type Result struct {
	Index    *ContextIndex
	Findings []findings.Finding
	// Stale is set by CheckIndex: nil means "not a check"; callers default true.
	Stale *bool
}

var idPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
var recordDateRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
var nonAlnum = regexp.MustCompile(`[^a-z0-9]+`)
var trimDash = regexp.MustCompile(`^-+|-+$`)

func slugify(stem string) string {
	s := strings.ToLower(stem)
	s = nonAlnum.ReplaceAllString(s, "-")
	s = trimDash.ReplaceAllString(s, "")
	return s
}

// JSIsSpace reports whether r is a character JavaScript's String.prototype.trim strips
// and its \s matches (WhiteSpace and LineTerminator), so a title or a label is the same
// string whichever SDK produced it. strings.TrimSpace strips U+0085 and keeps U+FEFF,
// where JavaScript does the reverse.
func JSIsSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0x00A0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

// JSTrim is JavaScript's String.prototype.trim.
func JSTrim(s string) string { return strings.TrimFunc(s, JSIsSpace) }

// firstHeadingRe is a line that is `#`, then whitespace that is not a line terminator,
// then text whose first character is not whitespace, read to the end of that line: the
// Node SDK's /^#[^\S\n\r\u2028\u2029]+(\S.*)$/m with the sets written out, since RE2
// has no lookbehind, its \s is ASCII, and its (?m) breaks lines only at U+000A.
var firstHeadingRe = regexp.MustCompile(`(?:\A|[\n\r\x{2028}\x{2029}])#[\t\v\f \x{00A0}\x{1680}\x{2000}-\x{200A}\x{202F}\x{205F}\x{3000}\x{FEFF}]+([^\t\n\v\f\r \x{00A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}][^\n\r\x{2028}\x{2029}]*)`)

// FirstHeading returns the document's first heading, trimmed, or "" when it has none.
// A `#` line with nothing after it is not a heading, so the next qualifying line
// decides, and a heading is never empty.
func FirstHeading(body string) string {
	m := firstHeadingRe.FindStringSubmatch(body)
	if m == nil {
		return ""
	}
	return JSTrim(m[1])
}

// crlfAsLf is a document's bytes as its content hash takes them: each CRLF read as LF.
// A checkout that converts line endings hands back with CRLF a document committed with
// LF, and it is the same document, so it has to hash the same on every checkout. Only
// the pair is read this way: a carriage return with no line feed directly after it
// stays, and so does every other byte. The bytes are never decoded.
func crlfAsLf(b []byte) []byte {
	return bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
}

func sha16(b []byte) string {
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])[:16]
}

// contentHash returns the content hash the index stores, and the hash of the bytes
// exactly as read. The second is only matched, by the carry across a move: it is the
// hash earlier releases stored for a document that had CRLF. The two are one value when
// the document has no CRLF.
func contentHash(root, relPath string) (string, string, error) {
	b, err := os.ReadFile(filepath.Join(root, relPath))
	if err != nil {
		return "", "", err
	}
	lf := crlfAsLf(b)
	hash := sha16(lf)
	if len(lf) == len(b) {
		return hash, hash, nil
	}
	return hash, sha16(b), nil
}

func str(v any) string {
	if s, ok := v.(string); ok && s != "" {
		return s
	}
	return ""
}

func strArray(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	var out []string
	for _, x := range arr {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// LoadStoredIndex is the stored index, or nil when there is none this run can act
// on. It is read through the verified read, not by pathname: generation carries ids
// out of these bytes into the index it writes back to this same path, so the file
// that was judged must be the file that is read. Absent, unparsable, or a standing
// entry that cannot be verified all mean "no stored index": nothing is carried, and
// the write chokepoint judges the destination again on its own.
func LoadStoredIndex(root string, m *manifest.Manifest) (map[string]any, error) {
	b, err := storedIndexBytes(root, manifest.EffectiveIndexPath(m))
	if b == nil || err != nil {
		return nil, err
	}
	var data any
	if err := json.Unmarshal(b, &data); err != nil {
		return nil, nil
	}
	obj, _ := data.(map[string]any)
	return obj, nil
}

// storedIndexBytes is the stored index at rel as LoadStoredIndex reads it, or nil when there
// is none this run can act on.
func storedIndexBytes(root, rel string) ([]byte, error) {
	abs := filepath.Join(fsx.GuardRoot(root), rel)
	// An operational read failure on an allowed path is the filesystem failing rather
	// than the boundary refusing, so it travels out as an error, exactly as the
	// reference lets it throw: the run reports it and stops instead of generating an
	// index that silently carries no ids.
	read, err := fsx.VerifiedTargetRead(fsx.GuardRoot(root), abs, "")
	if err != nil {
		return nil, err
	}
	if read.Status != fsx.ReadRegular {
		return nil, nil
	}
	return read.Bytes, nil
}

func storedEntries(stored map[string]any) []map[string]any {
	if stored == nil {
		return nil
	}
	raw, ok := stored["entries"].([]any)
	if !ok {
		return nil
	}
	var out []map[string]any
	for _, e := range raw {
		if m, ok := e.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

// maxDepthError ends what encoding/json says of a text nested deeper than it reads: Go before
// 1.27 names the character it stopped at first.
const maxDepthError = "exceeded max depth"

// IndexBytesListPrivate is whether a stored index, given as its bytes, has an entry whose path
// leads into leji's private folder and is not one the layer indexes today, which no layer does
// when load gives no manifest: fsx.StoredElsewhere when it has none. It is fsx.StoredUnknown
// when it has one whose path could not be looked up, so what stands there has to be opened
// first, whatever its other entries are. entries that is not a list holds no entry, and an
// element that is not an object is passed over: the index is asked for its paths here, and is
// not judged otherwise. So it is read as the Node SDK reads it: a number of any size is
// one. An index nested deeper than this runtime reads cannot be asked, and counts as one that
// has such an entry; so does one that lists such a path while a document the layer indexes
// cannot be read.
func IndexBytesListPrivate(root string, b []byte, load func() *manifest.Manifest) fsx.StoredPlace {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var data any
	if err := dec.Decode(&data); err != nil {
		if strings.HasSuffix(err.Error(), maxDepthError) {
			return fsx.StoredPrivate
		}
		return fsx.StoredElsewhere
	}
	// A text after the value makes the whole no JSON.
	if _, err := dec.Token(); err != io.EOF {
		return fsx.StoredElsewhere
	}
	stored, _ := data.(map[string]any)
	placed := fsx.StoredPlaces(root)
	listed := map[string]fsx.StoredPlace{}
	for _, entry := range storedEntries(stored) {
		if p, ok := entry["path"].(string); ok {
			if place := placed(p); place != fsx.StoredElsewhere {
				listed[p] = place
			}
		}
	}
	if len(listed) == 0 {
		return fsx.StoredElsewhere
	}
	indexed := map[string]bool{}
	if m := load(); m != nil {
		for _, d := range layer.ScanCategories(root, m).Docs {
			if d.Unread {
				return fsx.StoredPrivate
			}
			// As the index writes it: each byte that is no UTF-8 is one U+FFFD.
			indexed[string([]rune(d.RelPath))] = true
		}
	}
	left := fsx.StoredElsewhere
	for p, place := range listed {
		if !indexed[p] && left != fsx.StoredUnknown {
			left = place
		}
	}
	return left
}

// StoredIndexListsPrivate is the question of IndexBytesListPrivate, of the index
// `leji export` would carry: the file at rel, which is the declared one or which the caller
// found to be that one.
func StoredIndexListsPrivate(root, rel string, m *manifest.Manifest) (fsx.StoredPlace, error) {
	b, err := storedIndexBytes(root, rel)
	if b == nil || err != nil {
		return fsx.StoredElsewhere, err
	}
	return IndexBytesListPrivate(root, b, func() *manifest.Manifest { return m }), nil
}

func GenerateIndex(root string, m *manifest.Manifest) (Result, error) {
	var fs []findings.Finding
	scan := layer.ScanCategories(root, m)
	fs = append(fs, scan.Findings...)
	docs := scan.Docs
	stored, err := LoadStoredIndex(root, m)
	if err != nil {
		return Result{}, err
	}
	currentPaths := map[string]bool{}
	for _, d := range docs {
		currentPaths[d.RelPath] = true
	}
	storedByPath := map[string]map[string]any{}
	// A document at a new path may take the id of a stored entry whose path is gone,
	// when it holds that entry's content: a pure move. An entry whose path is still in
	// the context layer keeps its id there, so it is never a candidate, and a copy gets
	// an id of its own. An entry whose path is private is passed over, since an earlier release
	// may have read it there: no document in the scan is at its path, it is no candidate for
	// one that holds its content, and no finding names it. The map holds positions in se,
	// since an entry map cannot be a map key.
	se := storedEntries(stored)
	var vanished []map[string]any
	vanishedByHash := map[string][]int{}
	isPrivate := fsx.PrivateStoredPaths(root)
	for k, entry := range se {
		p, isPath := entry["path"].(string)
		if isPath {
			storedByPath[p] = entry
		}
		if currentPaths[p] || (isPath && isPrivate(p)) {
			continue
		}
		vanished = append(vanished, entry)
		if h, ok := entry["contentHash"].(string); ok && h != "" {
			vanishedByHash[h] = append(vanishedByHash[h], k)
		}
	}
	// A document matches a gone entry by its hash, or by the hash of its bytes as read,
	// the hash earlier releases stored for a document that had CRLF. Neither match wins:
	// a document whose content matches two gone entries is ambiguous, and so is one gone
	// entry that two documents would each take, so neither is carried. Every document is
	// matched before any id is given, so the answer does not depend on the order the
	// documents come in. A document whose read failed is no one's claimant; its finding
	// is added at its turn in the loop.
	type docHash struct {
		hash, raw string
		err       error
	}
	hashes := make([]docHash, len(docs))
	movedFrom := make([]int, len(docs))
	claims := map[int]int{}
	for i, doc := range docs {
		h, raw, err := contentHash(root, doc.RelPath)
		hashes[i] = docHash{hash: h, raw: raw, err: err}
		movedFrom[i] = -1
		if err != nil || storedByPath[doc.RelPath] != nil {
			continue
		}
		found := map[int]bool{}
		for _, k := range vanishedByHash[h] {
			found[k] = true
		}
		for _, k := range vanishedByHash[raw] {
			found[k] = true
		}
		if len(found) == 1 {
			for k := range found {
				movedFrom[i] = k
			}
			claims[movedFrom[i]]++
		}
	}
	// Every id that is not taken from a file name is known before any id is given: a
	// frontmatter `id`, the stored id at a document's own path, and the id the carry
	// gives. They are reserved, so a document that takes its file name's id never takes
	// one another document holds, whichever of the two comes first. A document whose
	// read failed holds none, since the loop skips it.
	reserved := map[string]bool{}
	for i, doc := range docs {
		if hashes[i].err != nil {
			continue
		}
		held := str(doc.Frontmatter["id"])
		if held == "" {
			carried := storedByPath[doc.RelPath]
			if k := movedFrom[i]; carried == nil && k >= 0 && claims[k] == 1 {
				carried = se[k]
			}
			if cid, ok := carried["id"].(string); ok {
				held = cid
			}
		}
		if held != "" {
			reserved[held] = true
		}
	}

	_, inGit := git.Toplevel(root)
	today := time.Now().UTC().Format("2006-01-02")
	used := map[string]string{}
	var entries []IndexEntry

	for i, doc := range docs {
		fm := doc.Frontmatter
		if fm == nil {
			fm = map[string]any{}
		}
		hash, err := hashes[i].hash, hashes[i].err
		if err != nil {
			fs = append(fs, findings.New("artifact-parse", findings.Error,
				"could not read document for hashing: "+err.Error(), doc.RelPath))
			continue
		}
		carried := storedByPath[doc.RelPath]
		if carried == nil && movedFrom[i] >= 0 && claims[movedFrom[i]] == 1 {
			carried = se[movedFrom[i]]
		}

		id := str(fm["id"])
		if id == "" && carried != nil {
			if cid, ok := carried["id"].(string); ok {
				id = cid
			}
		}
		if id == "" {
			stem := strings.TrimSuffix(path.Base(doc.RelPath), ".md")
			id = slugify(stem)
			// A file-name id gives way to an id already given and to one reserved above.
			if _, taken := used[id]; taken || reserved[id] {
				parent := slugify(path.Base(path.Dir(doc.RelPath)))
				if parent != "" {
					id = parent + "-" + id
				}
			}
			candidate := id
			n := 2
			for {
				if _, taken := used[candidate]; !taken && !reserved[candidate] {
					break
				}
				candidate = fmt.Sprintf("%s-%d", id, n)
				n++
			}
			id = candidate
		}
		if !idPattern.MatchString(id) {
			fs = append(fs, findings.New("id-pattern", findings.Error,
				fmt.Sprintf("derived id %q is not lowercase-hyphen", id), doc.RelPath))
		}
		if prev, taken := used[id]; taken {
			fs = append(fs, findings.New("id-duplicate", findings.Error,
				fmt.Sprintf("index id %q already used by %s", id, prev), doc.RelPath))
		}
		used[id] = doc.RelPath

		title := str(fm["title"])
		if title == "" {
			title = FirstHeading(doc.Body)
		}
		if title == "" {
			title = strings.TrimSuffix(path.Base(doc.RelPath), ".md")
		}
		if title == "" {
			title = path.Base(doc.RelPath)
		}
		entry := IndexEntry{ID: id, Path: doc.RelPath, Title: title, Category: doc.Category, Kind: doc.Kind}
		if doc.Kind == "record" {
			// A record's date comes only from explicit, valid frontmatter; nothing
			// is scraped from prose or filename conventions.
			if d := str(fm["date"]); d != "" && recordDateRe.MatchString(d) {
				entry.Date = d
			}
		}

		summary := str(fm["summary"])
		if summary == "" && carried != nil {
			if cs, ok := carried["summary"].(string); ok {
				summary = cs
			}
		}
		entry.Summary = summary
		entry.Tags = strArray(fm["tags"])
		entry.Owners = strArray(fm["owners"])
		if inGit {
			if d, ok := git.LastModified(root, doc.RelPath); ok {
				entry.LastModified = d
			}
		}
		if entry.LastModified == "" {
			entry.LastModified = today
		}
		entry.ContentHash = hash
		if ra := layer.ReadReviewAfter(fm).Horizon; ra != "" {
			entry.Freshness = &Freshness{ReviewAfter: ra}
		}
		entry.Links = strArray(fm["links"])
		entries = append(entries, entry)
	}

	// Id churn: a stored id whose path is gone and that did not reappear has vanished: its
	// document was removed, or moved with no frontmatter id and not carried, because its
	// content, as it is and with each CRLF read as LF, matched no gone entry, or more than
	// one, or another moved document matched that entry alone. Inbound references to the
	// old id now dangle; warn so it is caught, not silent. A frontmatter id makes ids
	// move-proof.
	newIDs := map[string]bool{}
	for _, e := range entries {
		newIDs[e.ID] = true
	}
	for _, entry := range vanished {
		p, _ := entry["path"].(string)
		id, _ := entry["id"].(string)
		if !newIDs[id] {
			fs = append(fs, findings.New("id-vanished", findings.Warning,
				fmt.Sprintf("stored id %q (was %s) did not reappear; references to it now dangle. Declare a frontmatter id to keep ids stable across moves.", id, p), p))
		}
	}

	var mounts []IndexMount
	if m.Federation != nil {
		for _, mt := range m.Federation.Mounts {
			rec := IndexMount{Name: mt.Name, Source: mt.Source, Pin: mt.Pin, TrackingRef: mt.TrackingRef, Owner: mt.Owner, Role: mt.Role}
			if len(mt.Categories) > 0 {
				rec.Categories = mt.Categories
			}
			if len(mt.Topics) > 0 {
				rec.Topics = mt.Topics
			}
			if len(mt.RequiredWhen) > 0 {
				rec.RequiredWhen = mt.RequiredWhen
			}
			mounts = append(mounts, rec)
		}
	}

	index := &ContextIndex{
		Schema:        "https://leji.org/schemas/v1.0/context-index.schema.json",
		SchemaVersion: "1.0",
		GeneratedAt:   time.Now().UTC().Format("2006-01-02T15:04:05.000Z07:00"),
		Generator:     &Generator{Name: "leji", Version: schemas.SDKVersion},
		RootPath:      m.RootPath,
		Entries:       entries,
	}
	if len(mounts) > 0 {
		index.Mounts = mounts
	}
	return Result{Index: index, Findings: fs}, nil
}

// entryComparable is the currency-comparison view of an entry (only lastModified
// excluded; kind and date compare like any other field).
func entryComparable(e IndexEntry) map[string]any {
	out := map[string]any{
		"id":          e.ID,
		"path":        e.Path,
		"title":       e.Title,
		"category":    e.Category,
		"kind":        e.Kind,
		"contentHash": e.ContentHash,
	}
	if e.Date != "" {
		out["date"] = e.Date
	}
	if e.Summary != "" {
		out["summary"] = e.Summary
	}
	if e.Tags != nil {
		out["tags"] = toAnySlice(e.Tags)
	}
	if e.Owners != nil {
		out["owners"] = toAnySlice(e.Owners)
	}
	if e.Freshness != nil {
		out["freshness"] = map[string]any{"reviewAfter": e.Freshness.ReviewAfter}
	}
	if e.Links != nil {
		out["links"] = toAnySlice(e.Links)
	}
	return out
}

func toAnySlice(in []string) []any {
	out := make([]any, len(in))
	for i, v := range in {
		out[i] = v
	}
	return out
}

func mountComparables(mounts []IndexMount) []any {
	out := make([]any, 0, len(mounts))
	for _, mt := range mounts {
		mm := map[string]any{"name": mt.Name, "source": mt.Source, "pin": mt.Pin}
		if mt.TrackingRef != "" {
			mm["trackingRef"] = mt.TrackingRef
		}
		ow := map[string]any{"name": mt.Owner.Name}
		if mt.Owner.Contact != "" {
			ow["contact"] = mt.Owner.Contact
		}
		mm["owner"] = ow
		if mt.Role != "" {
			mm["role"] = mt.Role
		}
		if mt.Categories != nil {
			mm["categories"] = toAnySlice(mt.Categories)
		}
		if mt.Topics != nil {
			mm["topics"] = toAnySlice(mt.Topics)
		}
		if mt.RequiredWhen != nil {
			mm["requiredWhen"] = toAnySlice(mt.RequiredWhen)
		}
		out = append(out, mm)
	}
	return out
}

// storedComparable strips lastModified from a stored entry map.
func storedComparable(e map[string]any) map[string]any {
	out := make(map[string]any, len(e))
	for k, v := range e {
		if k == "lastModified" {
			continue
		}
		out[k] = v
	}
	return out
}

// StableStringify is a key-order- and numeric-spelling-insensitive serialization
// mirrored across the SDKs (1.0 collapses to 1, like JS JSON).
func StableStringify(value any) string {
	var sb strings.Builder
	stableWrite(&sb, value)
	return sb.String()
}

func stableWrite(sb *strings.Builder, value any) {
	switch v := value.(type) {
	case []any:
		sb.WriteByte('[')
		for i, x := range v {
			if i > 0 {
				sb.WriteByte(',')
			}
			stableWrite(sb, x)
		}
		sb.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		sb.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				sb.WriteByte(',')
			}
			kb, _ := jsonenc.Marshal(k)
			sb.Write(kb)
			sb.WriteByte(':')
			stableWrite(sb, v[k])
		}
		sb.WriteByte('}')
	default:
		b, _ := jsonenc.Marshal(v)
		sb.Write(b)
	}
}

// CheckIndex compares the stored index against a regeneration.
func CheckIndex(root string, m *manifest.Manifest) (Result, error) {
	rel := manifest.EffectiveIndexPath(m)
	var fs []findings.Finding
	staleTrue := true
	// Containment first: an index linked out of the tree is the escape even when its
	// target is missing, never an index to regenerate in place.
	if !fsx.ResolvedWithinRoot(root, filepath.Join(root, rel)) {
		fs = append(fs, findings.New("artifact-parse", findings.Error,
			fmt.Sprintf("artifact %s resolves outside the layer root", rel), rel))
		return Result{Index: nil, Findings: fs, Stale: &staleTrue}, nil
	}
	if !fsx.IsFile(filepath.Join(root, rel)) {
		fs = append(fs, findings.New("index-required", findings.Error,
			"index "+rel+" does not exist; run `leji index`", rel))
		return Result{Index: nil, Findings: fs, Stale: &staleTrue}, nil
	}

	stored, err := LoadStoredIndex(root, m)
	if err != nil {
		return Result{}, err
	}
	if stored == nil {
		fs = append(fs, findings.New("artifact-parse", findings.Error, "stored index is not valid JSON", rel))
		return Result{Index: nil, Findings: fs, Stale: &staleTrue}, nil
	}
	for _, e := range schemas.SchemaErrors("context-index", stored) {
		fs = append(fs, findings.New("artifact-schema", findings.Error, e, rel))
	}
	if sv, ok := stored["schemaVersion"].(string); ok && !contains(schemas.SupportedLines, sv) {
		fs = append(fs, findings.New("schema-version", findings.Error,
			fmt.Sprintf("schemaVersion %q is not supported by this SDK", sv), rel))
	}
	if len(fs) > 0 {
		return Result{Index: nil, Findings: fs, Stale: &staleTrue}, nil
	}

	regen, err := GenerateIndex(root, m)
	if err != nil {
		return Result{}, err
	}
	// A regeneration that itself errors (missing/malformed index file, a
	// category-conflict, a dangling entry) means the tree cannot be indexed
	// cleanly, so the stored index cannot be current: fail rather than compare a
	// partial regen against it and falsely pass.
	var regenErrors []findings.Finding
	for _, f := range regen.Findings {
		if f.Severity == findings.Error {
			regenErrors = append(regenErrors, f)
		}
	}
	if len(regenErrors) > 0 {
		fs = append(fs, regenErrors...)
		return Result{Index: nil, Findings: fs, Stale: &staleTrue}, nil
	}
	// Both sides in the order of the path as the index shows it, each byte that is not
	// UTF-8 as U+FFFD, stably, so two names shown alike keep the order they were written in.
	regenEntries := make([]IndexEntry, len(regen.Index.Entries))
	copy(regenEntries, regen.Index.Entries)
	sort.SliceStable(regenEntries, func(i, j int) bool {
		return string([]rune(regenEntries[i].Path)) < string([]rune(regenEntries[j].Path))
	})
	wantEntries := make([]any, 0, len(regenEntries))
	for _, e := range regenEntries {
		wantEntries = append(wantEntries, entryComparable(e))
	}
	want := StableStringify(map[string]any{
		"rootPath": regen.Index.RootPath,
		"entries":  wantEntries,
		"mounts":   mountComparables(regen.Index.Mounts),
	})

	stEntries := storedEntries(stored)
	sortedStored := make([]map[string]any, len(stEntries))
	copy(sortedStored, stEntries)
	sort.SliceStable(sortedStored, func(i, j int) bool {
		pi, _ := sortedStored[i]["path"].(string)
		pj, _ := sortedStored[j]["path"].(string)
		return pi < pj
	})
	gotEntries := make([]any, 0, len(sortedStored))
	for _, e := range sortedStored {
		gotEntries = append(gotEntries, storedComparable(e))
	}
	var gotRoot any
	if rp, ok := stored["rootPath"]; ok {
		gotRoot = rp
	}
	gotMounts := []any{}
	if sm, ok := stored["mounts"].([]any); ok {
		gotMounts = sm
	}
	got := StableStringify(map[string]any{
		"rootPath": gotRoot,
		"entries":  gotEntries,
		"mounts":   gotMounts,
	})

	if want != got {
		wantPaths := map[string]bool{}
		for _, e := range regen.Index.Entries {
			wantPaths[e.Path] = true
		}
		gotPaths := map[string]bool{}
		for _, e := range stEntries {
			if p, ok := e["path"].(string); ok {
				gotPaths[p] = true
			}
		}
		missing, extra := 0, 0
		for p := range wantPaths {
			if !gotPaths[p] {
				missing++
			}
		}
		for p := range gotPaths {
			if !wantPaths[p] {
				extra++
			}
		}
		detail := " (entry content drifted)"
		if missing > 0 || extra > 0 {
			detail = fmt.Sprintf(" (missing: %d, removed: %d)", missing, extra)
		}
		fs = append(fs, findings.New("index-stale", findings.Error,
			"index no longer matches the tree"+detail+"; run `leji index`", rel))
		return Result{Index: nil, Findings: fs, Stale: &staleTrue}, nil
	}

	var items []layer.IDItem
	for _, e := range stEntries {
		p, _ := e["path"].(string)
		items = append(items, layer.IDItem{ID: e["id"], RelPath: p})
	}
	staleFalse := false
	out := append([]findings.Finding{}, regen.Findings...)
	out = append(out, layer.DuplicateIDFindings(items, "index")...)
	return Result{Index: nil, Findings: out, Stale: &staleFalse}, nil
}

var entryKeyOrder = []string{
	"id", "path", "title", "category", "kind", "date", "summary", "tags", "owners",
	"lastModified", "contentHash", "freshness", "links",
}

// SerializeIndex emits the index matching JSON.stringify(_, null, 2)+"\n".
func SerializeIndex(index *ContextIndex) string {
	entries := make([]json.RawMessage, 0, len(index.Entries))
	for _, e := range index.Entries {
		entries = append(entries, orderedEntryJSON(e))
	}
	out := newOrdered()
	out.set("$schema", index.Schema)
	out.set("schemaVersion", index.SchemaVersion)
	out.set("generatedAt", index.GeneratedAt)
	if index.Generator != nil {
		gen := newOrdered()
		gen.set("name", index.Generator.Name)
		gen.set("version", index.Generator.Version)
		out.set("generator", gen)
	} else {
		out.set("generator", nil)
	}
	out.set("rootPath", index.RootPath)
	out.set("entries", entries)
	if len(index.Mounts) > 0 {
		mounts := make([]json.RawMessage, 0, len(index.Mounts))
		for _, mt := range index.Mounts {
			mounts = append(mounts, orderedMountJSON(mt))
		}
		out.set("mounts", mounts)
	}
	var buf bytes.Buffer
	out.encodeIndent(&buf, "", "  ")
	buf.WriteByte('\n')
	return buf.String()
}

func orderedEntryJSON(e IndexEntry) json.RawMessage {
	o := newOrdered()
	for _, key := range entryKeyOrder {
		switch key {
		case "id":
			o.set("id", e.ID)
		case "path":
			o.set("path", e.Path)
		case "title":
			o.set("title", e.Title)
		case "category":
			o.set("category", e.Category)
		case "kind":
			o.set("kind", e.Kind)
		case "date":
			if e.Date != "" {
				o.set("date", e.Date)
			}
		case "summary":
			if e.Summary != "" {
				o.set("summary", e.Summary)
			}
		case "tags":
			if e.Tags != nil {
				o.set("tags", e.Tags)
			}
		case "owners":
			if e.Owners != nil {
				o.set("owners", e.Owners)
			}
		case "lastModified":
			if e.LastModified != "" {
				o.set("lastModified", e.LastModified)
			}
		case "contentHash":
			if e.ContentHash != "" {
				o.set("contentHash", e.ContentHash)
			}
		case "freshness":
			if e.Freshness != nil {
				fr := newOrdered()
				fr.set("reviewAfter", e.Freshness.ReviewAfter)
				o.set("freshness", fr)
			}
		case "links":
			if e.Links != nil {
				o.set("links", e.Links)
			}
		}
	}
	var buf bytes.Buffer
	o.encodeIndent(&buf, "", "  ")
	return json.RawMessage(buf.Bytes())
}

var mountKeyOrder = []string{"name", "source", "pin", "trackingRef", "owner", "role", "categories", "topics", "requiredWhen"}

func orderedMountJSON(mt IndexMount) json.RawMessage {
	o := newOrdered()
	for _, key := range mountKeyOrder {
		switch key {
		case "name":
			o.set("name", mt.Name)
		case "source":
			o.set("source", mt.Source)
		case "pin":
			o.set("pin", mt.Pin)
		case "trackingRef":
			if mt.TrackingRef != "" {
				o.set("trackingRef", mt.TrackingRef)
			}
		case "owner":
			ow := newOrdered()
			ow.set("name", mt.Owner.Name)
			if mt.Owner.Contact != "" {
				ow.set("contact", mt.Owner.Contact)
			}
			o.set("owner", ow)
		case "role":
			if mt.Role != "" {
				o.set("role", mt.Role)
			}
		case "categories":
			if mt.Categories != nil {
				o.set("categories", mt.Categories)
			}
		case "topics":
			if mt.Topics != nil {
				o.set("topics", mt.Topics)
			}
		case "requiredWhen":
			if mt.RequiredWhen != nil {
				o.set("requiredWhen", mt.RequiredWhen)
			}
		}
	}
	var buf bytes.Buffer
	o.encodeIndent(&buf, "", "  ")
	return json.RawMessage(buf.Bytes())
}

// WriteIndex generates and writes the index to the effective path.
func WriteIndex(root string, m *manifest.Manifest) (Result, error) {
	rel := manifest.EffectiveIndexPath(m)
	result, err := GenerateIndex(root, m)
	if err != nil {
		return Result{}, err
	}
	// Refuse to write a partial or incorrect index when generation hit a hard
	// error (e.g. category-conflict, index-file-parse, a dangling entry): writing
	// would persist a half-correct artifact that later reads trust.
	for _, f := range result.Findings {
		if f.Severity == findings.Error {
			return result, nil
		}
	}
	if result.Index != nil {
		abs := filepath.Join(fsx.GuardRoot(root), rel)
		// The write chokepoint judges the RESOLVED destination immediately before the
		// write, catching a symlinked ancestor before anything is created under it.
		verdict, err := fsx.WriteFileGuarded(fsx.GuardRoot(root), abs, "",
			[]byte(SerializeIndex(result.Index)), fsx.WriteOptions{})
		if err != nil {
			return result, err
		}
		if !verdict.OK {
			result.Findings = append(result.Findings, findings.New("artifact-parse", findings.Error,
				fmt.Sprintf("index path %s resolves outside the layer root", rel), rel))
			return result, nil
		}
	}
	return result, nil
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}
