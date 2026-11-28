#!/bin/sh
script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
script="$1"
shift
for node_bin in /opt/homebrew/bin/node /usr/local/bin/node node; do
  if command -v "$node_bin" >/dev/null 2>&1; then
    exec "$node_bin" "$script_dir/$script" "$@"
  fi
done
echo "Agent Task Delegate requires Node.js 22.13+." >&2
exit 127
