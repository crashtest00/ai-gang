#!/usr/bin/env bash
# Validates the platform .env before any service container exists. Every
# variable scripts/startup/env-contract.sh marks REQUIRED must be present
# and filled in, and so must every REQUIRED_IN_METHOD variable whose method
# is the configured `authMethod`; one that is missing, empty, or still
# holding the value .env.template ships stops the run here and is named.
# A variable required only in another method is not read.
#
# Then the three optional settings that place Core behind a reverse proxy
# (Login and Remote Access REQ-05): CORE_PUBLIC_ORIGINS, CORE_TRUSTED_PROXIES
# and CORE_PUBLISH_ADDRESS. A value Core or Docker could not use stops the run
# here, before any container exists, with a message that names the setting;
# services/core/access/proxy_settings.py refuses the same values again when
# Core starts.
#
# Nothing is printed but diagnostics: a secret's value never reaches
# stdout, the log, or the status record.

set -euo pipefail

STARTUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$STARTUP_DIR/lib.sh"

[[ -f "$VERTAIR_ENV_FILE" ]] || die "no environment file at $VERTAIR_ENV_FILE — copy .env.template to .env and fill it in"

# The configured authentication method, read through the same validator that
# gated the run (the entrypoint ran validate-config.sh before this step).
load_decisions

missing=()
placeholder=()

while read -r kind first second; do
  case "$kind" in
    REQUIRED) name="$first" ;;
    REQUIRED_IN_METHOD)
      [[ "$first" == "$AUTH_METHOD" ]] || continue
      name="$second"
      ;;
    *) continue ;;
  esac
  value=""
  if ! value="$(env_file_get "$VERTAIR_ENV_FILE" "$name")"; then
    missing+=("$name")
    continue
  fi
  if [[ -z "$value" ]]; then
    missing+=("$name")
    continue
  fi
  # "Still at its placeholder" is decided against .env.template's own
  # value for the same variable, so the rule needs no second list to
  # maintain: whatever the template ships is what counts as unfilled.
  if template_value="$(env_file_get "$VERTAIR_ENV_TEMPLATE" "$name")"; then
    if [[ -n "$template_value" && "$value" == "$template_value" ]]; then
      placeholder+=("$name")
    fi
  fi
done < <("$STARTUP_DIR/env-contract.sh")

if (( ${#missing[@]} > 0 )) || (( ${#placeholder[@]} > 0 )); then
  for name in "${missing[@]:-}"; do
    [[ -n "$name" ]] && warn "ERROR: required variable $name is missing or empty in $VERTAIR_ENV_FILE"
  done
  for name in "${placeholder[@]:-}"; do
    [[ -n "$name" ]] && warn "ERROR: required variable $name is still at its .env.template placeholder in $VERTAIR_ENV_FILE"
  done
  die "$VERTAIR_ENV_FILE is incomplete — see the variables named above"
fi

# --- Core behind a reverse proxy (REQ-05) --------------------------------
# Each check prints one line per fault, naming the setting. node is already
# required: validate-config.sh, which runs first, is node.
require_command node
proxy_value() {
  env_file_get "$VERTAIR_ENV_FILE" "$1" || true
}
proxy_faults="$(
  CORE_PUBLIC_ORIGINS="$(proxy_value CORE_PUBLIC_ORIGINS)" \
  CORE_TRUSTED_PROXIES="$(proxy_value CORE_TRUSTED_PROXIES)" \
  CORE_PUBLISH_ADDRESS="$(proxy_value CORE_PUBLISH_ADDRESS)" \
  node - <<'CHECK'
const net = require('node:net');
const items = (value) => (value || '').split(',').map((item) => item.trim()).filter(Boolean);
const bare = (text) => !text.includes('%') && net.isIP(text) !== 0;
const faults = [];

// https:// followed by a host (a DNS name, an IPv4 address or a bracketed
// IPv6 address) and an optional port; nothing else.
const label = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const origin = new RegExp(`^https://(${label}(?:\\.${label})*|\\[([0-9A-Fa-f:.]+)\\])(?::([0-9]{1,5}))?$`);
const origins = items(process.env.CORE_PUBLIC_ORIGINS);
for (const item of origins) {
  const match = origin.exec(item);
  const valid = match !== null
    && (match[2] === undefined || net.isIPv6(match[2]))
    && (match[3] === undefined || (Number(match[3]) >= 1 && Number(match[3]) <= 65535));
  if (!valid) faults.push(`CORE_PUBLIC_ORIGINS: '${item}' is not https:// followed by a host and an optional port`);
}

const proxies = items(process.env.CORE_TRUSTED_PROXIES);
// An IPv4-mapped IPv6 entry (::ffff:192.0.2.10) stands for its IPv4 address,
// so its prefix may not reach outside the mapped addresses (below /96); Core
// refuses the same (access/proxy_settings.py).
const mapped = new net.BlockList();
mapped.addSubnet('::ffff:0:0', 96, 'ipv6');
if (origins.length > 0 && proxies.length === 0) {
  faults.push('CORE_PUBLIC_ORIGINS is set but CORE_TRUSTED_PROXIES is empty: every person would share one login limit. List the reverse proxy\'s address, or host');
}
for (const item of proxies) {
  if (item === 'host') continue;
  const [address, prefix, ...rest] = item.split('/');
  const version = bare(address) ? net.isIP(address) : 0;
  const valid = version !== 0 && rest.length === 0
    && (prefix === undefined || (/^[0-9]{1,3}$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128)
      && !(version === 6 && mapped.check(address, 'ipv6') && Number(prefix) < 96)));
  if (!valid) faults.push(`CORE_TRUSTED_PROXIES: '${item}' is neither an address, a range nor host`);
}

const publish = (process.env.CORE_PUBLISH_ADDRESS || '').trim();
if (publish !== '') {
  if (!bare(publish)) {
    faults.push(`CORE_PUBLISH_ADDRESS: '${publish}' is not one IP address of this host`);
  } else {
    // Loopback is already published; Docker cannot bind an all-interfaces
    // address beside it.
    const refused = new net.BlockList();
    refused.addSubnet('127.0.0.0', 8, 'ipv4');
    refused.addAddress('0.0.0.0', 'ipv4');
    refused.addAddress('::1', 'ipv6');
    refused.addAddress('::', 'ipv6');
    if (refused.check(publish, net.isIPv4(publish) ? 'ipv4' : 'ipv6')) {
      faults.push(`CORE_PUBLISH_ADDRESS: '${publish}' is a loopback or all-interfaces address; name one other address of this host (Core is always published on 127.0.0.1)`);
    }
  }
}
process.stdout.write(faults.map((fault) => `${fault}\n`).join(''));
CHECK
)" || die "could not check the reverse-proxy settings in $VERTAIR_ENV_FILE"
if [[ -n "$proxy_faults" ]]; then
  while IFS= read -r fault; do
    warn "ERROR: $fault"
  done <<< "$proxy_faults"
  die "$VERTAIR_ENV_FILE has a reverse-proxy setting Core cannot use — see the settings named above"
fi

log "environment file $VERTAIR_ENV_FILE is complete"
