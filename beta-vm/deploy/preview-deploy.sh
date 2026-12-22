#!/usr/bin/env bash
# preview-deploy.sh <project> <sha> <work-item-id>
#
# Stands up an isolated, disposable preview container for a release
# candidate, reusing the image deploy.sh already built for this SHA — no
# rebuild. Labelled for Traefik routing (rc-<sha>.<PREVIEW_DOMAIN>) and with
# the Release's canonical work-item id so preview-teardown-by-work-item.sh
# can find it later even without knowing the SHA (e.g. a Release abandoned
# before its own comment recorded the SHA anywhere ScrumMaster can see).
#
# Success is reported only once the app answers through Traefik, within
# DEPLOY_READY_TIMEOUT seconds (default 60); otherwise this exits non-zero.
# The last line of a successful run is `PREVIEW_URL=<url>`, which the
# release-candidate job reports as the preview link. Its scheme and port
# follow this VM's configuration, as deploy.sh's BETA_URL does.

set -euo pipefail
PROJECT="$1"
SHA="$2"
WORK_ITEM_ID="$3"

: "${PREVIEW_DOMAIN:?PREVIEW_DOMAIN must be set in the beta-deploy environment}"

IMAGE="beta-$PROJECT:$SHA"
CONTAINER="preview-$PROJECT-$SHA"
HOST="rc-$SHA.$PREVIEW_DOMAIN"
APP_PORT=8080
TRAEFIK_PORT="${BETA_VM_TRAEFIK_PORT:-8181}"
READY_TIMEOUT="${DEPLOY_READY_TIMEOUT:-60}"

if [[ "${BETA_TUNNEL_INGRESS:-no}" == "yes" ]]; then
  SCHEME=https; PORT_SUFFIX=""
else
  SCHEME=http; PORT_SUFFIX=":$TRAEFIK_PORT"
fi
PUBLIC_URL="$SCHEME://$HOST$PORT_SUFFIX"

docker image inspect "$IMAGE" > /dev/null 2>&1 || {
  echo "No image $IMAGE found — deploy.sh must build it first for this SHA." >&2
  exit 1
}

docker rm -f "$CONTAINER" > /dev/null 2>&1 || true
docker run -d --name "$CONTAINER" \
  --network beta \
  --env-file "/home/beta-deploy/secrets/$PROJECT.env" \
  --label preview=true \
  --label "work_item=$WORK_ITEM_ID" \
  --label "traefik.enable=true" \
  --label "traefik.http.routers.$CONTAINER.rule=Host(\`$HOST\`)" \
  --label "traefik.http.services.$CONTAINER.loadbalancer.server.port=$APP_PORT" \
  "$IMAGE"

# Readiness probe, the same as deploy.sh's: 404, 502-504 and a failed
# connection (000) are Traefik's answers, not the app's.
deadline=$((SECONDS + READY_TIMEOUT))
while :; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 \
    -H "Host: $HOST" "http://127.0.0.1:$TRAEFIK_PORT/" || true)"
  case "$code" in
    000|404|502|503|504|"") ;;
    *) break ;;
  esac
  if (( SECONDS >= deadline )); then
    echo "Preview failed: $CONTAINER did not answer through Traefik as $HOST within ${READY_TIMEOUT}s (last status ${code:-none})." >&2
    echo "Check that the app listens on port $APP_PORT inside its container: docker logs $CONTAINER" >&2
    exit 1
  fi
  sleep 2
done

echo "Preview live: $PUBLIC_URL"
echo "PREVIEW_URL=$PUBLIC_URL"
