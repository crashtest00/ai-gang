#!/usr/bin/env bash
# Tags the release that the production-promote job has merged, and pushes the
# tag. Prints:
#   TAG=<the release's tag, or empty if it gets none>
# for the calling Jenkins pipeline stage to capture via `sh(returnStdout: true)`.
#
# With RELEASE_RECORDED=true, the approved version (RELEASE_VERSION) becomes an
# annotated tag on the merge commit (MERGE_SHA), for a web and a desktop project
# alike. A tag is never moved: the same tag on another commit stops the job.
#
# With RELEASE_RECORDED=false (an external tracker's project, which has no
# approved version), only a desktop project (has
# .github/workflows/build-desktop.yml) is tagged: the next patch number, as a
# lightweight tag on CANDIDATE_SHA.
#
# In a desktop project, the pushed tag triggers release-desktop.yml on GitHub,
# which builds and publishes the cross-platform GitHub Release.
#
# A step that stops writes its reason to .git/vertair-failure in the clone. The
# job's failure comment quotes it.
#
# Requires: git configured to push to origin, run from inside the project's
# repository with the candidate checked out.
set -euo pipefail

fail() {
  printf '%s\n' "$*" > .git/vertair-failure
  printf 'tag-release.sh: %s\n' "$*" >&2
  exit 1
}

tag_approved_version() {
  local tags placed
  : "${RELEASE_VERSION:?}" "${MERGE_SHA:?}"
  tags=$(git ls-remote --tags origin) || fail 'The tag: could not read the tags'
  # The commit of an annotated tag is on the line that ends with ^{}.
  placed=$(awk -v tag="refs/tags/$RELEASE_VERSION" '$2 == tag || $2 == tag "^{}" { commit = $1 } END { print commit }' <<< "$tags")
  if [[ -z $placed ]]; then
    # An annotated tag needs an author, and the pipeline has no git identity.
    git -c user.name=Vertair -c user.email=vertair@localhost \
      tag -a "$RELEASE_VERSION" -m "Release $RELEASE_VERSION" "$MERGE_SHA" || fail "The tag: git could not make $RELEASE_VERSION"
    git push origin "refs/tags/$RELEASE_VERSION" >&2 || fail "The tag: the code host refused $RELEASE_VERSION"
  elif [[ $placed != "$MERGE_SHA" ]]; then
    fail "The tag: $RELEASE_VERSION is on $placed and the release's merge commit is $MERGE_SHA. A tag is not moved."
  fi
  echo "TAG=$RELEASE_VERSION"
}

tag_next_patch() {
  local existing last next
  if [[ ! -f .github/workflows/build-desktop.yml ]]; then
    echo "TAG="
    return
  fi
  git fetch --tags origin || fail 'The tag: could not read the tags'

  # A re-run of production-promote after a later stage failed (BF-014) finds
  # the candidate already tagged: report that tag rather than adding another.
  existing=$(git tag --points-at "${CANDIDATE_SHA}" --list 'v*' | sort -V | tail -n1)
  if [[ -n "$existing" ]]; then
    echo "TAG=${existing}"
    return
  fi

  last=$(git tag --list 'v*' | sort -V | tail -n1)
  if [[ -z "$last" ]]; then
    next="v0.1.0"
  else
    next=$(echo "$last" | awk -F. '{ printf "v%d.%d.%d", substr($1,2)+0, $2+0, $3+1 }')
  fi
  git tag "$next" "${CANDIDATE_SHA}"
  git push origin "$next" || fail "The tag: the code host refused $next"
  echo "TAG=${next}"
}

case ${RELEASE_RECORDED:?} in
  true) tag_approved_version ;;
  false) tag_next_patch ;;
  *) fail "RELEASE_RECORDED is '$RELEASE_RECORDED', which is neither true nor false" ;;
esac
