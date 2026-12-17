//go:build !windows

package fsx

import (
	"errors"
	"os"
	"path/filepath"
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

// classifyWindows is the Windows classification, which only a Windows build runs.
func classifyWindows(string, string, map[string][]os.DirEntry) classified {
	return classified{kind: kindStop, stop: "unclassifiable"}
}
