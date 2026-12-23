#!/usr/bin/env bash
# deploy.sh <project> <sha>
#
# Runs as the unprivileged beta-deploy account, under rootless Docker. Fetches
# and checks out the exact Jenkins-approved SHA using a read-only repo deploy
# key, builds the Beta image once, and restarts the long-lived Beta service.
# Called both for normal dev->beta deploys (per-project Jenkinsfile) and as
# the first step before a preview reuses this same image.
#
# Routed as <project>.<BETA_DOMAIN> by Traefik (same label-based routing
# preview-deploy.sh uses) rather than a published host port — with multiple
# projects sharing this VM, a fixed host port would collide across them.
# Every project's app listens on 8080 inside its container, the same port
# contract preview-deploy.sh and the agent definitions state.
#
# Success is reported only once the app answers through Traefik, within
# DEPLOY_READY_TIMEOUT seconds (default 60); otherwise this exits non-zero.
# The last line of a successful run is `BETA_URL=<url>`, the address a person
# opens. Its scheme and port follow this VM's configuration (/opt/beta-deploy/env,
# written by scripts/setup-beta-vm.sh): the tunnel's HTTPS address when
# BETA_TUNNEL_INGRESS=yes, Traefik's own HTTP address and port otherwise.

set -euo pipefail
PROJECT="$1"
SHA="$2"

: "${BETA_DOMAIN:?BETA_DOMAIN must be set in the beta-deploy environment}"

REPO_DIR="/home/beta-deploy/repos/$PROJECT"
IMAGE="beta-$PROJECT:$SHA"
SECRETS_FILE="/home/beta-deploy/secrets/$PROJECT.env"
CONTAINER="beta-$PROJECT"
HOST="$PROJECT.$BETA_DOMAIN"
APP_PORT=8080
TRAEFIK_PORT="${BETA_VM_TRAEFIK_PORT:-8181}"
READY_TIMEOUT="${DEPLOY_READY_TIMEOUT:-60}"

if [[ "${BETA_TUNNEL_INGRESS:-no}" == "yes" ]]; then
  SCHEME=https; PORT_SUFFIX=""
else
  SCHEME=http; PORT_SUFFIX=":$TRAEFIK_PORT"
fi
PUBLIC_URL="$SCHEME://$HOST$PORT_SUFFIX"

git -C "$REPO_DIR" fetch origin "$SHA"
git -C "$REPO_DIR" checkout --detach "$SHA"

# Build once — preview-deploy.sh reuses this exact tag without rebuilding.
docker build -t "$IMAGE" "$REPO_DIR"

docker rm -f "$CONTAINER" > /dev/null 2>&1 || true
docker run -d --name "$CONTAINER" \
  --network beta \
  --env-file "$SECRETS_FILE" \
  --restart unless-stopped \
  --label "traefik.enable=true" \
  --label "traefik.http.routers.$CONTAINER.rule=Host(\`$HOST\`)" \
  --label "traefik.http.services.$CONTAINER.loadbalancer.server.port=$APP_PORT" \
  "$IMAGE"

# Readiness probe, through Traefik on this VM, with the routed host name.
# Traefik answers 404 until its router for the container exists and 502-504
# while the container does not accept connections on $APP_PORT, so those and
# a failed connection (000) mean "not answering yet". Any other status is
# the app's own answer.
deadline=$((SECONDS + READY_TIMEOUT))
while :; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 \
    -H "Host: $HOST" "http://127.0.0.1:$TRAEFIK_PORT/" || true)"
  case "$code" in
    000|404|502|503|504|"") ;;
    *) break ;;
  esac
  if (( SECONDS >= deadline )); then
    echo "Deploy failed: $CONTAINER did not answer through Traefik as $HOST within ${READY_TIMEOUT}s (last status ${code:-none})." >&2
    echo "Check that the app listens on port $APP_PORT inside its container: docker logs $CONTAINER" >&2
    exit 1
  fi
  sleep 2
done

echo "Deployed $PROJECT @ $SHA as $CONTAINER — $PUBLIC_URL"
echo "BETA_URL=$PUBLIC_URL"
