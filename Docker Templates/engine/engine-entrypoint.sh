#!/bin/sh
# Starts a project's container engine (Pull Request Verification REQ-08):
# checks that its data is on the project's own disk file, closes the private
# address ranges to everything this container starts, then gives up root and
# the right to change the rules. Whatever fails here, the engine does not start.
set -eu
fail() { echo "engine: $1. The engine does not start." >&2; exit 1; }

data=/home/rootless/.local/share/docker
awk -v dir="$data" '$2 == dir && $1 ~ "^/dev/loop[0-9]+$" && $3 == "ext4" { found = 1 } END { exit !found }' /proc/mounts \
  || fail "its data directory is not on the project's disk file, so its disk has no limit"

iptables -F OUTPUT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 240.0.0.0/4 ${ENGINE_BLOCK_ALSO:-}; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
# IPv6: nothing leaves this container except loopback.
ip6tables -F OUTPUT
ip6tables -A OUTPUT -o lo -j ACCEPT
ip6tables -P OUTPUT DROP

export HOME=/home/rootless USER=rootless
# Forward a port without keeping the caller's own address: that mode stalls
# some connections for minutes, and nothing here reads the address.
export DOCKERD_ROOTLESS_ROOTLESSKIT_FLAGS=--source-ip-transparent=false
# The disk file belongs to this user. Another file system that took the same
# loop device does not.
# shellcheck disable=SC2016
exec setpriv --reuid=300000 --regid=300000 --init-groups --inh-caps=-all --bounding-set=-net_admin,-setpcap \
  sh -c '[ -O "$0" ] || { echo "engine: $0 is not the disk of this engine. The engine does not start." >&2; exit 1; }
    exec /usr/local/bin/dockerd-entrypoint.sh "$@"' "$data" "$@"
