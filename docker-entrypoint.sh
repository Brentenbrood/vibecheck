#!/bin/sh
set -eu

uid="${VIBECHECK_UID:-${SUPPORT_UID:-1000}}"
gid="${VIBECHECK_GID:-${SUPPORT_GID:-1000}}"
data="${VIBECHECK_DATA_DIR:-${SUPPORT_DATA_DIR:-/app/data}}"

mkdir -p "$data"

if [ "$(id -u)" = "0" ]; then
  chown -R "$uid:$gid" "$data"

  socket="${DOCKER_HOST:-unix:///var/run/docker.sock}"
  socket="${socket#unix://}"
  socket_gid="$(stat -c '%g' "$socket" 2>/dev/null || true)"
  if [ -n "$socket_gid" ] && [ "$socket_gid" != "$gid" ]; then
    if command -v setpriv >/dev/null 2>&1; then
      exec setpriv --reuid="$uid" --regid="$gid" --groups="$gid,$socket_gid" -- "$@"
    fi
    exec gosu "$uid:$socket_gid" "$@"
  fi

  exec gosu "$uid:$gid" "$@"
fi

exec "$@"
