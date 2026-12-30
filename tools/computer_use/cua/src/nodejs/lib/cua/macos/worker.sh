#!/bin/sh
set -eu

# LaunchServices opens paths, while the SDK speaks its private protocol over
# inherited stdio. Relay bytes unchanged until the app closes its response pipe.
input="$0.in"
output="$0.out"
mkfifo "$input" "$output"
# A background command would otherwise inherit /dev/null as stdin.
exec 3<&0
cat <&3 >"$input" &
writer=$!
cat <"$output" &
reader=$!
trap 'kill "$writer" "$reader" 2>/dev/null || true' EXIT

/usr/bin/open -n -g --stdin "$input" --stdout "$output" \
  --env "CUA_TELEMETRY_ENABLED=$CUA_TELEMETRY_ENABLED" \
  --env "CUA_DRIVER_WINDOW_CHANGE_TIMEOUT_MS=$CUA_DRIVER_WINDOW_CHANGE_TIMEOUT_MS" \
  "$0.app" --args "$@"
wait "$reader"
