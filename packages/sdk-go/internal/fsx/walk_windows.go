//go:build windows

package fsx

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

// findFirstFile reads the reparse tag of the entry at path from its parent
// directory's entry, opening nothing: FindFirstFile on the exact path fills
// Reserved0 with the tag when the entry carries the reparse attribute.
var findFirstFile = func(path string) (uint32, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	var data syscall.Win32finddata
	h, err := syscall.FindFirstFile(p, &data)
	if err != nil {
		return 0, err
	}
	_ = syscall.FindClose(h)
	return data.Reserved0, nil
}

const (
	reparseTagMountPoint = 0xA0000003 // IO_REPARSE_TAG_MOUNT_POINT, a junction
	reparseNameSurrogate = 0x20000000 // a tag that names another entry
)

// classifyWindows reads name at dir on Windows. Every name is first found in its
// directory's listing, exactly, else ignoring letter case, so the name the walk carries
// is the one the filesystem holds; a name the listing does not hold is absent only
// when a non-following lstat says so, and otherwise an alias the walk cannot judge,
// such as an 8.3 short name. Lstat opens the entry without following it. A symbolic
// link is a link; another reparse point is judged by its tag, which FindFirstFile
// reads from the directory entry: a junction is a link, a tag that names another
// entry cannot be classified, and any other tag presents the directory or file it is.
func classifyWindows(dir, name string, listings map[string][]os.DirEntry) classified {
	listing, listed := listings[dir]
	if !listed {
		entries, err := readDir(dir)
		if err != nil {
			return classified{kind: kindStop, stop: "permission"}
		}
		listing = entries
		listings[dir] = listing
	}
	var entry os.DirEntry
	for _, e := range listing {
		if e.Name() == name {
			entry = e
			break
		}
	}
	if entry == nil {
		for _, e := range listing {
			if strings.EqualFold(e.Name(), name) {
				entry = e
				break
			}
		}
	}
	if entry == nil {
		if _, err := lstat(joinedUnder(dir, []string{name})); os.IsNotExist(err) {
			return classified{kind: kindAbsent, name: name}
		}
		return classified{kind: kindStop, stop: "an alias the listing does not hold"}
	}
	at := joinedUnder(dir, []string{entry.Name()})
	info, err := lstat(at)
	if err != nil {
		return classified{kind: kindStop, stop: stopKind(err)}
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return classified{kind: kindLink, name: entry.Name()}
	}
	attrs, ok := info.Sys().(*syscall.Win32FileAttributeData)
	if !ok {
		return classified{kind: kindStop, stop: "unclassifiable"}
	}
	if attrs.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		tag, err := findFirstFile(at)
		switch {
		case err != nil || tag&reparseNameSurrogate != 0 && tag != reparseTagMountPoint:
			return classified{kind: kindStop, stop: "unclassifiable"}
		case tag == reparseTagMountPoint:
			return classified{kind: kindLink, name: entry.Name()}
		case attrs.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0:
			return classified{kind: kindDir, name: entry.Name()}
		}
		return classified{kind: kindFile, name: entry.Name()}
	}
	switch mode := info.Mode(); {
	case mode.IsDir():
		return classified{kind: kindDir, name: entry.Name()}
	case mode.IsRegular():
		return classified{kind: kindFile, name: entry.Name()}
	}
	return classified{kind: kindOther, name: entry.Name()}
}

// errRootUnproven is the root's resolution when the system names the root only in its
// extended-length form: its plain spelling, read the way every Win32 call reads it,
// reaches another object or none. It is not a not-found, so the root stays unresolved.
var errRootUnproven = errors.New("the root's plain spelling does not name the directory the system reaches")

// getFinalPathNameByHandle is kernel32's GetFinalPathNameByHandleW.
var getFinalPathNameByHandle = syscall.NewLazyDLL("kernel32.dll").NewProc("GetFinalPathNameByHandleW")

// finalPath is the root's own resolution on Windows: the path the system reaches when
// it opens abs, every reparse point on the way followed, a junction included, as
// Node's realpathSync.native and Python's os.path.realpath read it. The system names
// it in its extended-length form; the plain spelling is returned only when opening that
// spelling gives exactly the same final name, letter case included, and otherwise the
// root is unresolved (errRootUnproven), so no extended-length spelling is ever
// returned. An open that fails returns its own error, so a missing path reads as not
// found. A handle the system cannot name, such as one on a volume with no drive letter,
// is resolved by filepath.EvalSymlinks.
func finalPath(abs string) (string, error) {
	final, named, err := finalNameAt(abs)
	if err != nil {
		return "", err
	}
	plain, ok := "", false
	if named && strings.HasPrefix(final, `\\?\`) {
		plain, ok = rewritePrefix(final)
	}
	if !ok {
		return filepath.EvalSymlinks(abs)
	}
	again, named, err := finalNameAt(plain)
	if err != nil || !named || again != final {
		return "", errRootUnproven
	}
	return plain, nil
}

// finalNameAt opens p the way os opens it (extendedForm), following every reparse
// point, and asks the system for the normalized name of what it reached, spelled from
// its drive letter. err is the open's own; named is false when no such name is given.
func finalNameAt(p string) (name string, named bool, err error) {
	at, err := syscall.UTF16PtrFromString(extendedForm(p))
	if err != nil {
		return "", false, err
	}
	share := uint32(syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE | syscall.FILE_SHARE_DELETE)
	h, err := syscall.CreateFile(at, 0, share, nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", false, err
	}
	defer func() { _ = syscall.CloseHandle(h) }()
	buf := make([]uint16, syscall.MAX_PATH)
	for range 2 {
		// The flags, FILE_NAME_NORMALIZED and VOLUME_NAME_DOS, are both 0. The answer is
		// the name's length, or, when the buffer is too short, the length it needs.
		n, _, _ := getFinalPathNameByHandle.Call(uintptr(h), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0)
		switch {
		case n == 0:
			return "", false, nil
		case n < uintptr(len(buf)):
			return syscall.UTF16ToString(buf[:n]), true, nil
		}
		buf = make([]uint16, n)
	}
	return "", false, nil
}

// extendedForm is p as os opens it. A path already in an extended form is kept. A path
// of 248 bytes or more, os's threshold for a path a directory call may take, is read
// to its full path and given the extended prefix (\\?\UNC\ for a UNC path, none for a
// device path), so a long root opens where long paths are not enabled and names what
// an os call on the same spelling names. Any other path is kept.
func extendedForm(p string) string {
	if strings.HasPrefix(p, `\??\`) || len(p) >= 4 && os.IsPathSeparator(p[0]) && os.IsPathSeparator(p[1]) && p[2] == '?' && os.IsPathSeparator(p[3]) {
		return p
	}
	if len(p) < 248 {
		return p
	}
	full, err := syscall.FullPath(p)
	switch {
	case err != nil:
		return p
	case strings.HasPrefix(full, `\\.\`):
		return full
	case strings.HasPrefix(full, `\\`):
		return `\\?\UNC\` + full[2:]
	}
	return `\\?\` + full
}
