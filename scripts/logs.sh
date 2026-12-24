#!/usr/bin/env bash
set -euo pipefail

# Follow recent logs from GNOME Shell and GJS processes (including prefs).
# Press Ctrl+C to exit.
exec journalctl --user -f -n 40 -o short-precise _COMM=gnome-shell + _COMM=gjs + _EXE=/usr/bin/gjs-console
