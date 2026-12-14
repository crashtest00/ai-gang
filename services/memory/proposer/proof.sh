#!/usr/bin/env bash
# Gate G0 (v7.1 build brief §4; Assertions §5): prove each shortlisted
# proposal model on this Docker host against REQ-05's ceilings, its license
# condition and REQ-04's fixture.
#
#   bash services/memory/proposer/proof.sh <out-dir>
#
# PROOF_CANDIDATES (space-separated names from candidates.conf) narrows the
# run; empty or unset runs the whole shortlist. For each candidate it builds
# memory-proposer's image with that model, runs it under a 4-CPU, 8 GB limit
# with no network, waits for the model to load, reads its resident memory,
# runs one proposal over REQ-04's two fixture documents
# (services/memory/tests/fixtures/proposal/), reads its resident memory
# again, and writes <out-dir>/<candidate>.json. Then it writes
# <out-dir>/summary.json with the pick (prove.py states the rules).
#
# It removes every container, image and volume it created, on any exit, and
# the base image if it pulled it. It removes build cache only if the daemon
# had none when it started (an emptied host, as gate G0's driver prepares);
# otherwise it leaves the cache and says so.
#
# Exit status: 0 when every candidate was judged, whether or not any passed;
# 1 for a harness failure (no Docker, no base image, an unwritable
# <out-dir>, a judge that did not run); 2 for a usage error.
#
# Tunables: PROOF_LOAD_TIMEOUT (seconds for the model to load, default 900),
# PROOF_RUN_TIMEOUT (seconds for the proposal run, default 1800).
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fixtures="$(cd "$here/../tests/fixtures/proposal" && pwd)" || { echo "proof.sh: the fixture directory is missing" >&2; exit 1; }

# Memory's base image, the image every stage of the Dockerfile starts from.
BASE_IMAGE=python:3.12-slim
CPUS=4
MEMORY=8g
LOAD_TIMEOUT="${PROOF_LOAD_TIMEOUT:-900}"
RUN_TIMEOUT="${PROOF_RUN_TIMEOUT:-1800}"

log() { printf 'proof.sh: %s\n' "$*" >&2; }
harness_fail() { log "harness failure: $*"; exit 1; }

[[ $# -eq 1 && -n "$1" ]] || { echo "usage: bash services/memory/proposer/proof.sh <out-dir>" >&2; exit 2; }
mkdir -p "$1" || harness_fail "cannot create $1"
out="$(cd "$1" && pwd)"
[[ -w "$out" ]] || harness_fail "$out is not writable"

command -v docker >/dev/null || harness_fail "docker is not installed"
docker info >/dev/null 2>&1 || harness_fail "the Docker daemon does not answer"

shortlist=()
while IFS='|' read -r name _; do
  [[ -z "$name" || "$name" == \#* ]] || shortlist+=("$name")
done < "$here/candidates.conf"
read -r -a names <<<"${PROOF_CANDIDATES:-}"
if (( ${#names[@]} == 0 )); then
  names=("${shortlist[@]}")
fi
for name in "${names[@]}"; do
  [[ " ${shortlist[*]} " == *" $name "* ]] || { echo "proof.sh: '$name' is not a candidate in candidates.conf (${shortlist[*]})" >&2; exit 2; }
done

run_id="g0-$(date -u +%Y%m%dT%H%M%SZ)-$$"
label="aigang.proposer.proof=$run_id"

base_was_present=false
docker image inspect "$BASE_IMAGE" >/dev/null 2>&1 && base_was_present=true
cache_was_empty=false
[[ "$(docker system df --format '{{.Type}}|{{.Size}}' 2>/dev/null | awk -F'|' '$1 == "Build Cache" {print $2}')" == "0B" ]] \
  && cache_was_empty=true

prune_cache() {
  if $cache_was_empty; then
    docker builder prune -af >/dev/null 2>&1 || log "could not prune the build cache"
  fi
}

# The id lists are word-split on purpose: one argument per id.
# shellcheck disable=SC2086
cleanup() {
  local ids
  ids="$(docker ps -aq --filter "label=$label")"
  [[ -z "$ids" ]] || docker rm -fv $ids >/dev/null 2>&1
  ids="$(docker images -q --filter "label=$label" | sort -u)"
  [[ -z "$ids" ]] || docker rmi -f $ids >/dev/null 2>&1
  ids="$(docker volume ls -q --filter "label=$label")"
  [[ -z "$ids" ]] || docker volume rm $ids >/dev/null 2>&1
  $base_was_present || docker rmi "$BASE_IMAGE" >/dev/null 2>&1
  prune_cache
  $cache_was_empty || log "the daemon had build cache before this run, so the cache this run added is left in place"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

docker pull -q "$BASE_IMAGE" >/dev/null || harness_fail "could not pull $BASE_IMAGE"
base_size="$(docker image inspect -f '{{.Size}}' "$BASE_IMAGE")" || harness_fail "could not measure $BASE_IMAGE"

# Runs prove.py from this directory in the base image, as the caller, with
# no network: the judge and the summary need Python, not the host's.
prove() {
  docker run --rm --network none --label "$label" --user "$(id -u):$(id -g)" \
    -v "$here:/proof:ro" -v "$out:/out" "$BASE_IMAGE" python /proof/prove.py "$@"
}

started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
for name in "${names[@]}"; do
  work="$out/.work/$name"
  rm -rf "$work" && mkdir -p "$work" || harness_fail "cannot create $work"
  echo "$base_size" > "$work/base_size"
  tag="aigang-proposer-proof:$name-$run_id"
  container="aigang-proposer-proof-$name-$run_id"

  log "$name: building"
  if docker build --label "$label" --build-arg "MODEL=$name" -t "$tag" "$here" > "$work/build.log" 2>&1; then
    docker image inspect -f '{{.Size}}' "$tag" > "$work/image_size"
    log "$name: starting under --cpus $CPUS --memory $MEMORY"
    if docker run -d --name "$container" --label "$label" --cpus "$CPUS" --memory "$MEMORY" --memory-swap "$MEMORY" \
         --network none "$tag" > /dev/null 2> "$work/run.err"; then
      docker exec "$container" mkdir -p /tmp/proof/fixtures
      for file in prove.py prompt.txt candidates.schema.json decoding.json; do
        docker cp "$here/$file" "$container:/tmp/proof/$file" >/dev/null
      done
      docker cp "$fixtures/." "$container:/tmp/proof/fixtures/" >/dev/null
      docker exec "$container" cat /opt/proposer/model/LICENSE > "$work/license.txt" 2>/dev/null || rm -f "$work/license.txt"
      log "$name: waiting for the model to load (up to ${LOAD_TIMEOUT}s)"
      docker exec "$container" python /tmp/proof/prove.py wait --timeout "$LOAD_TIMEOUT" > "$work/status.json" 2>> "$work/run.err"
      if grep -q '"state": "available"' "$work/status.json"; then
        docker exec "$container" python /tmp/proof/prove.py rss > "$work/rss_start.json" 2>> "$work/run.err"
        log "$name: running the fixture proposal (up to ${RUN_TIMEOUT}s)"
        timeout "$((RUN_TIMEOUT + 60))" docker exec "$container" python /tmp/proof/prove.py run --proof-dir /tmp/proof \
          --timeout "$RUN_TIMEOUT" > "$work/run.json" 2>> "$work/run.err" || rm -f "$work/run.json"
        docker exec "$container" python /tmp/proof/prove.py rss > "$work/rss_peak.json" 2>> "$work/run.err"
      fi
      docker inspect -f '{{.State.OOMKilled}}' "$container" > "$work/oom" 2>/dev/null
      docker logs "$container" > "$work/container.log" 2>&1
      docker rm -fv "$container" >/dev/null 2>&1
    fi
  else
    log "$name: the image did not build (see .work/$name/build.log)"
  fi
  docker rmi -f "$tag" >/dev/null 2>&1
  prune_cache

  prove judge --conf /proof/candidates.conf --name "$name" --work "/out/.work/$name" --out "/out/$name.json" \
    || harness_fail "the judge did not run for $name"
  log "$name: $(grep -m1 -o '"pass": [a-z]*' "$out/$name.json")"
done

cat > "$out/.work/meta.json" <<JSON
{"run_id": "$run_id", "started": "$started", "finished": "$(date -u +%Y-%m-%dT%H:%M:%SZ)", "base_image": "$BASE_IMAGE", "cpus": $CPUS, "memory": "$MEMORY", "host": "$(hostname)"}
JSON
prove summarize --out-dir /out --names "${names[@]}" --meta /out/.work/meta.json \
  || harness_fail "the summary did not run"
log "summary: $out/summary.json ($(grep -m1 -o '"pick": [^,]*' "$out/summary.json"))"
