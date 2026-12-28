#!/usr/bin/env bash
# agent-kit installer. Default is "plan", which changes nothing.
#   ./install.sh [plan|status|apply|refresh|verify|uninstall] [--force]
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
# The kit needs Node 26 or newer: the node on PATH if it is new enough, else mise's.
if command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 26 ]; then
	exec node install.mjs "$@"
elif command -v mise >/dev/null; then
	exec mise exec node@26 -- node install.mjs "$@"
fi
echo "agent-kit needs Node 26 or newer: install it (or mise, which fetches it), then run this again." >&2
exit 1
