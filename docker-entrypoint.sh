#!/bin/sh
# Runs as root: applies optional PUID/PGID to the shipkeeper user/group,
# then drops privileges before exec'ing the actual process.
set -e

APP_USER=shipkeeper
APP_GROUP=shipkeeper
DEFAULT_ID=1001
DATA_DIR=/app/data
MARKER="$DATA_DIR/.puid_pgid"

TARGET_UID="${PUID:-$DEFAULT_ID}"
TARGET_GID="${PGID:-$DEFAULT_ID}"

is_valid_id() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

if ! is_valid_id "$TARGET_UID"; then
  echo "[FATAL] PUID must be a positive integer, got: '$PUID'" >&2
  exit 1
fi

if ! is_valid_id "$TARGET_GID"; then
  echo "[FATAL] PGID must be a positive integer, got: '$PGID'" >&2
  exit 1
fi

if [ "$TARGET_UID" -eq 0 ]; then
  echo "[FATAL] PUID cannot be 0 (root) - ShipKeeper refuses to run as root intentionally." >&2
  exit 1
fi

if [ "$TARGET_GID" -eq 0 ]; then
  echo "[FATAL] PGID cannot be 0 (root) - ShipKeeper refuses to run as root intentionally." >&2
  exit 1
fi

CURRENT_GID="$(id -g "$APP_GROUP")"
CURRENT_UID="$(id -u "$APP_USER")"

if [ "$CURRENT_GID" != "$TARGET_GID" ]; then
  groupmod -o -g "$TARGET_GID" "$APP_GROUP"
fi

if [ "$CURRENT_UID" != "$TARGET_UID" ]; then
  usermod -o -u "$TARGET_UID" "$APP_USER"
fi

WANTED="$TARGET_UID:$TARGET_GID"
LAST="$(cat "$MARKER" 2>/dev/null || true)"

if [ "$LAST" != "$WANTED" ]; then
  chown -R "$APP_USER:$APP_GROUP" "$DATA_DIR"
  echo "$WANTED" > "$MARKER"
fi

exec su-exec "$APP_USER:$APP_GROUP" "$@"
