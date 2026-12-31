#!/usr/bin/env python3
"""Inject a Node SEA blob and enable the fuse in a copied Windows node.exe."""
from __future__ import annotations
import ctypes
import sys
import time
from ctypes import wintypes
from pathlib import Path

RT_RCDATA = 10
LANG_NEUTRAL = 0


def fail(message: str) -> None:
    print(f"inject-sea: {message}", file=sys.stderr)
    raise SystemExit(1)


def main() -> int:
    if len(sys.argv) != 4:
        fail("usage: inject-sea.py <target.exe> <blob> <fuse-prefix>")
    target = str(Path(sys.argv[1]).resolve())
    blob = Path(sys.argv[2]).read_bytes()
    fuse = sys.argv[3].encode("ascii")
    if not blob:
        fail("blob is empty")
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.BeginUpdateResourceW.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]
    kernel32.BeginUpdateResourceW.restype = wintypes.HANDLE
    kernel32.UpdateResourceW.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.LPCWSTR, wintypes.WORD, wintypes.LPVOID, wintypes.DWORD]
    kernel32.UpdateResourceW.restype = wintypes.BOOL
    kernel32.EndUpdateResourceW.argtypes = [wintypes.HANDLE, wintypes.BOOL]
    kernel32.EndUpdateResourceW.restype = wintypes.BOOL
    update = kernel32.BeginUpdateResourceW(target, False)
    if not update:
        fail(f"BeginUpdateResourceW failed: {ctypes.WinError(ctypes.get_last_error())}")
    payload = ctypes.create_string_buffer(blob, len(blob))
    if not kernel32.UpdateResourceW(update, RT_RCDATA, "NODE_SEA_BLOB", LANG_NEUTRAL, payload, len(blob)):
        error = ctypes.get_last_error()
        kernel32.EndUpdateResourceW(update, True)
        fail(f"UpdateResourceW failed: {ctypes.WinError(error)}")
    if not kernel32.EndUpdateResourceW(update, False):
        fail(f"EndUpdateResourceW failed: {ctypes.WinError(ctypes.get_last_error())}")
    image = bytearray(Path(target).read_bytes())
    needle = fuse + b":0\x00"
    positions = []
    start = 0
    while True:
        found = image.find(needle, start)
        if found < 0:
            break
        positions.append(found)
        start = found + 1
    if len(positions) != 1:
        fail(f"expected one disabled SEA fuse, found {len(positions)}")
    image[positions[0] + len(fuse) + 1] = ord("1")
    for attempt in range(20):
        try:
            Path(target).write_bytes(image)
            break
        except PermissionError:
            if attempt == 19:
                fail("target remained locked while writing the SEA fuse")
            time.sleep(0.25)
    print(f"inject-sea: added NODE_SEA_BLOB ({len(blob)} bytes) and enabled fuse")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
