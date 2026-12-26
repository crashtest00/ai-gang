#!/bin/sh
# Attaches a project's disk file to the loop device $1, and makes the file the
# first time (Pull Request Verification REQ-08). The file is the limit on what
# the engine can store. The `engine-disk` service runs this and ends before the
# engine starts, at each `docker compose up`: the attachment is lost when the
# host restarts.
set -eu
device=$1
file=${2:-/disk/engine.img}
size=6442450944
fail() { echo "engine-disk: $1. The engine does not start." >&2; exit 1; }

if [ ! -e "$file" ]; then
  # Reserved in full, so the host cannot run out of it later.
  rm -f "$file.new"
  fallocate -l "$size" "$file.new" || { rm -f "$file.new"; fail "the host has no room for a disk file of $size bytes"; }
  mkfs.ext4 -q -E nodiscard,root_owner=300000:300000 "$file.new" || { rm -f "$file.new"; fail "the disk file could not be formatted"; }
  mv "$file.new" "$file"
fi

# The file system's own identifier, which says whose file a device holds.
identifier() { dd if="$1" bs=1 skip=1128 count=16 2>/dev/null | od -An -tx1; }
if losetup "$device" > /dev/null 2>&1; then
  held=$(identifier "$device")
  [ -n "$held" ] && [ "$held" = "$(identifier "$file")" ] \
    || fail "$device holds another file. Name a free loop device in this project's docker-compose.yml, in the engine-disk service and the engine-data volume"
else
  losetup "$device" "$file" || fail "$device could not be attached"
fi
