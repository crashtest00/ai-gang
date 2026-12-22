#!/usr/bin/env bash
# setup-beta-vm.sh
#
# Bootstraps the Beta VM's one-time infrastructure so a human never has to
# manually SSH in and follow beta-vm/README.md's setup steps by hand: the
# unprivileged beta-deploy account, rootless Docker, the Jenkins-side SSH
# keypair with its command= forced-command restriction, the deploy/ scripts
# and Traefik config, the `beta` Docker network Traefik's compose file
# expects to already exist, the firewall rule limiting Traefik's port to
# the Dev VM, and the Jenkins deploy credential with the Beta VM's recorded
# host key.
#
# What this script does (run from the Dev VM):
#   1. Generates a dedicated ed25519 keypair for Jenkins -> beta-deploy SSH
#      (skipped if one already exists), readable by the group that owns the
#      Docker socket, because Jenkins reads it in its container as a member
#      of that group (jenkins/docker-entrypoint.sh)
#   2. Determines this VM's LAN/VPC source IP as seen by the Beta VM, for
#      the firewall allowlist
#   3. SSHes into the Beta VM as an existing sudo-capable admin user and:
#      - creates the beta-deploy system account (idempotent)
#      - installs Docker + configures rootless Docker for beta-deploy,
#        enabling lingering so it survives without an active login session
#      - creates the `beta` Docker network (beta-vm/traefik/docker-compose.yml
#        declares it `external: true` — it is never created by `compose up`
#        itself)
#      - creates /home/beta-deploy/{repos,secrets} for deploy.sh's
#        per-project checkouts and env files
#      - installs the generated public key into
#        ~beta-deploy/.ssh/authorized_keys with the command= forced-command
#        restriction from deploy/authorized_keys.example
#      - writes /opt/beta-deploy/env (PREVIEW_DOMAIN, BETA_DOMAIN,
#        BETA_VM_TRAEFIK_PORT and BETA_TUNNEL_INGRESS, mode 600), from which
#        deploy.sh and preview-deploy.sh derive the links they report
#      - adds a ufw rule allowing the Dev VM's IP on BETA_VM_TRAEFIK_PORT,
#        if ufw is present
#   4. Copies beta-vm/deploy/*.sh and beta-vm/traefik/docker-compose.yml to
#      the Beta VM, owned by and executable only by beta-deploy
#   5. Starts Traefik under beta-deploy's rootless Docker context
#   6. Records the Beta VM's SSH host keys, read over the admin connection
#      this script already uses, in the deploy known_hosts file
#      (DEPLOY_KNOWN_HOSTS, default deploy-known-hosts beside the .env file),
#      keeping any other host's lines there
#   7. Registers the deploy key with Jenkins: sets DEPLOY_SSH_KEY_FILE and
#      DEPLOY_KNOWN_HOSTS_FILE in the .env file, which
#      jenkins/docker-compose.yml mounts and jenkins/jenkins.yaml reads as
#      the `deploy-ssh-key` credential ("SSH Username with private key"),
#      then recreates the Jenkins container if it is running, so the
#      credential exists without a manual Jenkins UI step
#
# What this script deliberately does NOT do (still separate steps):
#   - The read-only GitHub deploy key (beta-vm/README.md step 3) is
#     per-project, not per-VM — it belongs with each project's Phase 3
#     setup (init-project.sh), not a one-time Beta VM bootstrap.
#   - Provisioning the Beta VM itself, or a Prod VM equivalent — see
#     beta-vm/README.md's own scope note. A Prod version of this script
#     would need its own pass once Prod's deploy path is fully specified.
#
# Assumes a Debian/Ubuntu Beta VM (apt, ufw, systemd-logind) — the same
# assumption setup-cloudflare-tunnel.sh makes for the Dev VM.
#
# Prerequisites (must be done before running this script):
#   a) You already have SSH access to the Beta VM as a sudo-capable user —
#      this script reuses that access once, the same way
#      setup-cloudflare-tunnel.sh reuses a one-time `cloudflared tunnel
#      login` browser step. It never needs your personal key to persist on
#      the Beta VM afterward.
#   b) Set the following in ~/vertair/.env:
#        BETA_VM_HOST=<Beta VM's LAN/VPC IP or hostname>   # same var
#                                                  # setup-cloudflare-tunnel.sh uses
#        BETA_VM_ADMIN_USER=<your existing sudo-capable SSH user on that box>
#        BETA_VM_TRAEFIK_PORT=8181                # optional, defaults to 8181
#        PREVIEW_DOMAIN=preview.yourdomain.com    # bare domain, written by
#                                                  # setup-cloudflare-tunnel.sh
#        BETA_DOMAIN=beta.yourdomain.com          # bare domain, written by
#                                                  # setup-cloudflare-tunnel.sh
#        BETA_TUNNEL_INGRESS=yes                  # optional, defaults to no:
#                                                  # yes only when a tunnel's
#                                                  # HTTPS edge routes these
#                                                  # domains to Traefik
#      At least one of PREVIEW_DOMAIN/BETA_DOMAIN must be set — deploy/env
#      needs them. Without the tunnel, the links Jenkins posts are Traefik's
#      own http://<host>:<BETA_VM_TRAEFIK_PORT>, and the host names must
#      resolve to the Beta VM for whoever opens them.
#
# Safe to re-run: every remote step checks for existing state first.
#
# Usage:
#   ./scripts/setup-beta-vm.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
HQ_ENV="${HQ_ENV:-$HOME/vertair/.env}"
DEPLOY_SRC="$REPO_ROOT/beta-vm/deploy"
TRAEFIK_SRC="$REPO_ROOT/beta-vm/traefik/docker-compose.yml"
DEPLOY_KEY="${DEPLOY_KEY:-$HOME/.ssh/beta-deploy-jenkins}"
DOCKER_SOCK="${DOCKER_SOCK:-/var/run/docker.sock}"

# --- Load env ---
if [[ -f "$HQ_ENV" ]]; then
  # shellcheck source=/dev/null
  source "$HQ_ENV"
fi

: "${BETA_VM_HOST:?BETA_VM_HOST is not set. Check $HQ_ENV}"
: "${BETA_VM_ADMIN_USER:?BETA_VM_ADMIN_USER is not set. Check $HQ_ENV (your existing sudo-capable SSH user on the Beta VM)}"
BETA_VM_TRAEFIK_PORT="${BETA_VM_TRAEFIK_PORT:-8181}"
PREVIEW_DOMAIN="${PREVIEW_DOMAIN:-}"
BETA_DOMAIN="${BETA_DOMAIN:-}"
if [[ -z "$PREVIEW_DOMAIN" && -z "$BETA_DOMAIN" ]]; then
  echo "ERROR: at least one of PREVIEW_DOMAIN or BETA_DOMAIN must be set in $HQ_ENV" >&2
  exit 1
fi
BETA_TUNNEL_INGRESS="${BETA_TUNNEL_INGRESS:-no}"
if [[ "$BETA_TUNNEL_INGRESS" != "yes" && "$BETA_TUNNEL_INGRESS" != "no" ]]; then
  echo "ERROR: BETA_TUNNEL_INGRESS in $HQ_ENV must be yes or no, not '$BETA_TUNNEL_INGRESS'" >&2
  exit 1
fi
# The known_hosts file Jenkins checks the Beta (and Prod) VM's host key
# against. It holds public host keys only.
DEPLOY_KNOWN_HOSTS="${DEPLOY_KNOWN_HOSTS:-$(dirname "$HQ_ENV")/deploy-known-hosts}"

# Sets NAME=VALUE in the .env file, replacing an existing line for NAME.
set_env_var() {
  local name="$1" value="$2"
  touch "$HQ_ENV"
  if grep -q "^${name}=" "$HQ_ENV"; then
    sed -i "s|^${name}=.*|${name}=${value}|" "$HQ_ENV"
  else
    printf '\n%s=%s\n' "$name" "$value" >> "$HQ_ENV"
  fi
}

SSH_ADMIN="$BETA_VM_ADMIN_USER@$BETA_VM_HOST"

# --- Step 1: Generate the Jenkins -> beta-deploy keypair ---
echo ""
echo "Checking for Jenkins deploy keypair..."
if [[ -f "$DEPLOY_KEY" ]]; then
  echo "  Already exists: $DEPLOY_KEY"
else
  ssh-keygen -t ed25519 -N "" -C "jenkins-beta-deploy" -f "$DEPLOY_KEY" -q
  echo "  Generated: $DEPLOY_KEY"
fi
PUBKEY="$(cat "${DEPLOY_KEY}.pub")"
# Jenkins reads the key through a bind mount as its container's `jenkins`
# user, whose uid need not be yours. That user is a member of the group that
# owns the Docker socket (jenkins/docker-entrypoint.sh), so the key is made
# readable by that group and by no one else. Membership of that group
# already amounts to control of the host's Docker daemon.
SOCK_GID="$(stat -c '%g' "$DOCKER_SOCK" 2>/dev/null)" || {
  echo "ERROR: cannot read the group of $DOCKER_SOCK, which Jenkins reads the deploy key through." >&2
  exit 1
}
chgrp "$SOCK_GID" "$DEPLOY_KEY" && chmod 640 "$DEPLOY_KEY" || {
  echo "ERROR: could not give group $SOCK_GID (the Docker socket's group) read access to $DEPLOY_KEY." >&2
  exit 1
}
echo "  Readable by Jenkins through the Docker socket's group ($SOCK_GID)"

# --- Step 2: Determine the Dev VM's source IP as seen by the Beta VM ---
echo ""
echo "Determining this VM's LAN/VPC IP as seen reaching $BETA_VM_HOST..."
DEV_VM_SRC_IP="$(ip -o route get "$BETA_VM_HOST" 2>/dev/null | grep -oP '(?<=src )\S+' | head -1)"
if [[ -z "$DEV_VM_SRC_IP" ]]; then
  echo "ERROR: could not determine local source IP for $BETA_VM_HOST." >&2
  echo "Are the Dev and Beta VMs on the same LAN/VPC? (see beta-vm/README.md step 6)" >&2
  exit 1
fi
echo "  $DEV_VM_SRC_IP"

# --- Step 3: Remote bootstrap (account, rootless Docker, network, keys, env, firewall) ---
echo ""
echo "Bootstrapping beta-deploy on $BETA_VM_HOST..."
REMOTE_ENV=$(printf 'PUBKEY=%q DEV_VM_SRC_IP=%q BETA_VM_TRAEFIK_PORT=%q PREVIEW_DOMAIN=%q BETA_DOMAIN=%q BETA_TUNNEL_INGRESS=%q' \
  "$PUBKEY" "$DEV_VM_SRC_IP" "$BETA_VM_TRAEFIK_PORT" "$PREVIEW_DOMAIN" "$BETA_DOMAIN" "$BETA_TUNNEL_INGRESS")

# shellcheck disable=SC2087
ssh "$SSH_ADMIN" "sudo env $REMOTE_ENV bash -s" <<'REMOTE_SETUP'
set -euo pipefail

if ! id beta-deploy &>/dev/null; then
  useradd -m -s /bin/bash beta-deploy
  echo "Created beta-deploy account."
else
  echo "beta-deploy account already exists."
fi
loginctl enable-linger beta-deploy

if ! command -v docker &>/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
apt-get install -y -qq uidmap dbus-user-session docker-ce-rootless-extras >/dev/null 2>&1 || true

BETA_UID="$(id -u beta-deploy)"
if [[ ! -S "/run/user/${BETA_UID}/docker.sock" ]]; then
  su - beta-deploy -c "XDG_RUNTIME_DIR=/run/user/${BETA_UID} dockerd-rootless-setuptool.sh install"
fi

if ! grep -q DOCKER_HOST /home/beta-deploy/.bashrc 2>/dev/null; then
  cat >> /home/beta-deploy/.bashrc <<PROFILE
export XDG_RUNTIME_DIR=/run/user/${BETA_UID}
export PATH=/usr/bin:\$PATH
export DOCKER_HOST=unix:///run/user/${BETA_UID}/docker.sock
PROFILE
fi

su - beta-deploy -c 'source ~/.bashrc; docker network inspect beta >/dev/null 2>&1 || docker network create beta'

mkdir -p /home/beta-deploy/repos /home/beta-deploy/secrets
chown -R beta-deploy:beta-deploy /home/beta-deploy/repos /home/beta-deploy/secrets
chmod 700 /home/beta-deploy/repos /home/beta-deploy/secrets

mkdir -p /home/beta-deploy/.ssh
chmod 700 /home/beta-deploy/.ssh
touch /home/beta-deploy/.ssh/authorized_keys
if ! grep -qF "$PUBKEY" /home/beta-deploy/.ssh/authorized_keys; then
  echo "command=\"/opt/beta-deploy/forced-command.sh\",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty $PUBKEY" \
    >> /home/beta-deploy/.ssh/authorized_keys
  echo "Installed forced-command key in authorized_keys."
else
  echo "Key already present in authorized_keys."
fi
chown beta-deploy:beta-deploy /home/beta-deploy/.ssh/authorized_keys
chmod 600 /home/beta-deploy/.ssh/authorized_keys

cat > /opt/beta-deploy-env.tmp <<ENVFILE
PREVIEW_DOMAIN=${PREVIEW_DOMAIN}
BETA_DOMAIN=${BETA_DOMAIN}
BETA_VM_TRAEFIK_PORT=${BETA_VM_TRAEFIK_PORT}
BETA_TUNNEL_INGRESS=${BETA_TUNNEL_INGRESS}
ENVFILE

if command -v ufw &>/dev/null; then
  ufw allow from "${DEV_VM_SRC_IP}" to any port "${BETA_VM_TRAEFIK_PORT}" proto tcp
  echo "ufw rule added: ${DEV_VM_SRC_IP} -> port ${BETA_VM_TRAEFIK_PORT}"
else
  echo "WARNING: ufw not found — firewall Traefik's port (${BETA_VM_TRAEFIK_PORT}) to ${DEV_VM_SRC_IP} manually."
fi

echo "Remote account/network/key bootstrap done."
REMOTE_SETUP

# --- Step 4: Copy deploy scripts + Traefik config, install env file ---
echo ""
echo "Copying deploy scripts and Traefik config to $BETA_VM_HOST..."
ssh "$SSH_ADMIN" 'mkdir -p /tmp/beta-deploy-staging/scripts /tmp/beta-deploy-staging/traefik'
scp -q "$DEPLOY_SRC"/deploy.sh "$DEPLOY_SRC"/preview-deploy.sh "$DEPLOY_SRC"/preview-teardown.sh \
  "$DEPLOY_SRC"/preview-teardown-by-work-item.sh "$DEPLOY_SRC"/forced-command.sh \
  "$SSH_ADMIN:/tmp/beta-deploy-staging/scripts/"
scp -q "$TRAEFIK_SRC" "$SSH_ADMIN:/tmp/beta-deploy-staging/traefik/"

ssh "$SSH_ADMIN" 'sudo bash -s' <<'REMOTE_INSTALL'
set -euo pipefail
mkdir -p /opt/beta-deploy/traefik
mv /tmp/beta-deploy-staging/scripts/*.sh /opt/beta-deploy/
mv /tmp/beta-deploy-staging/traefik/docker-compose.yml /opt/beta-deploy/traefik/
mv /opt/beta-deploy-env.tmp /opt/beta-deploy/env
rm -rf /tmp/beta-deploy-staging
chown -R beta-deploy:beta-deploy /opt/beta-deploy
chmod 750 /opt/beta-deploy/*.sh
chmod 600 /opt/beta-deploy/env
echo "Deploy scripts, Traefik config, and env file installed."
REMOTE_INSTALL

# --- Step 5: Start Traefik under beta-deploy's rootless Docker ---
echo ""
echo "Starting Traefik..."
ssh "$SSH_ADMIN" 'sudo -u beta-deploy env XDG_RUNTIME_DIR=/run/user/$(id -u beta-deploy) DOCKER_HOST=unix:///run/user/$(id -u beta-deploy)/docker.sock bash -c "cd /opt/beta-deploy/traefik && docker compose up -d"'
echo "  Traefik started."

# --- Step 6: Record the Beta VM's host keys for Jenkins ---
# Read over the admin connection above, whose host key you have already
# accepted, so Jenkins checks the Beta VM against a recorded value instead
# of trusting whatever answers on first use.
echo ""
echo "Recording $BETA_VM_HOST's SSH host keys in $DEPLOY_KNOWN_HOSTS..."
HOST_KEYS="$(ssh "$SSH_ADMIN" 'cat /etc/ssh/ssh_host_*_key.pub')"
KNOWN_TMP="$(mktemp)"
if [[ -f "$DEPLOY_KNOWN_HOSTS" ]]; then
  awk -v h="$BETA_VM_HOST" '$1 != h' "$DEPLOY_KNOWN_HOSTS" > "$KNOWN_TMP"
fi
RECORDED=0
while read -r key_type key_body _comment; do
  [[ -n "$key_type" && -n "$key_body" ]] || continue
  printf '%s %s %s\n' "$BETA_VM_HOST" "$key_type" "$key_body" >> "$KNOWN_TMP"
  RECORDED=$((RECORDED + 1))
done <<< "$HOST_KEYS"
if (( RECORDED == 0 )); then
  rm -f "$KNOWN_TMP"
  echo "ERROR: $BETA_VM_HOST returned no SSH host key from /etc/ssh/ssh_host_*_key.pub." >&2
  exit 1
fi
mv "$KNOWN_TMP" "$DEPLOY_KNOWN_HOSTS"
chmod 644 "$DEPLOY_KNOWN_HOSTS"
echo "  Recorded $RECORDED host key(s)."

# --- Step 7: Register the deploy key with Jenkins ---
echo ""
echo "Registering the deploy key with Jenkins..."
set_env_var DEPLOY_SSH_KEY_FILE "$DEPLOY_KEY"
set_env_var DEPLOY_KNOWN_HOSTS_FILE "$DEPLOY_KNOWN_HOSTS"
echo "  DEPLOY_SSH_KEY_FILE and DEPLOY_KNOWN_HOSTS_FILE set in $HQ_ENV"
if [[ "$(docker inspect -f '{{.State.Running}}' vertair-jenkins 2>/dev/null || true)" == "true" ]]; then
  (set -o allexport; source "$HQ_ENV"; set +o allexport
   docker compose -f "$REPO_ROOT/jenkins/docker-compose.yml" up -d --force-recreate)
  echo "  Jenkins recreated; it now holds the deploy-ssh-key credential."
else
  echo "  Jenkins is not running; scripts/init-jenkins.sh creates the deploy-ssh-key credential when it starts it."
fi

# --- Done ---
echo ""
echo "Done. Beta VM bootstrapped."
echo ""
echo "Still separate (not handled by this script):"
echo "  - Per-project read-only GitHub deploy key for beta-deploy (per repo, done in Phase 3)"
echo ""
echo "Verify:"
echo "  curl http://$BETA_VM_HOST:$BETA_VM_TRAEFIK_PORT  # should reach Traefik (404 is expected — no routes yet)"
