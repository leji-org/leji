//go:build !windows

package fsx

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

// finalPath is the root's own resolution: every symbolic link in abs resolved.
func finalPath(abs string) (string, error) {
	return filepath.EvalSymlinks(abs)
}

// findFirstFile reads a reparse point's tag on Windows. Nothing outside Windows has
// one, and the walk asks for it only there.
var findFirstFile = func(string) (uint32, error) {
	return 0, errors.New("reparse tags exist only on Windows")
}

// NameCount is how many names the file at abs has on disk, a link at abs being the file asked.
func NameCount(abs string) (uint64, error) {
	info, err := os.Lstat(abs)
	if err != nil {
		return 0, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, errors.New("the system gave no name count")
	}
	return uint64(st.Nlink), nil
}

// typeWindows types a listed entry on Windows, by attributes only a Windows build reads.
var typeWindows = func(string, string) classified {
	return classified{kind: kindStop, stop: "unclassifiable"}
}
