#!/usr/bin/env bash
# Clones a project's GitHub repository, fresh, into a directory of the
# calling release job's own Jenkins workspace, and checks out a ref there:
#
#   checkout-project.sh <project-name> <ref> <dest>
#
# The release jobs (release-candidate, production-promote) used to work in
# the agents' checkout, projects/<name>/src, which isn't mounted into
# Jenkins and has no git credential (BF-012). Now the agents' checkout is
# only read, for its `origin` URL, through the read-only mount
# jenkins/docker-compose.yml gives /vertair/projects; nothing is written to it.
#
# Git authenticates from Jenkins' `github-token` credential: the calling
# pipeline binds it as GIT_CREDS (GIT_CREDS_USR / GIT_CREDS_PSW), and the
# clone's credential helper reads those variables whenever git asks, so the
# token is never written to disk. A PAT authenticates over HTTPS only, so a
# `git@github.com:` origin is fetched over HTTPS.
#
# <dest> is removed first: each run starts from a clean clone, so no state
# (tags, branches) carries over from an earlier run or another project.
set -euo pipefail

PROJECT_NAME="${1:?usage: checkout-project.sh <project-name> <ref> <dest>}"
REF="${2:?usage: checkout-project.sh <project-name> <ref> <dest>}"
DEST="${3:?usage: checkout-project.sh <project-name> <ref> <dest>}"
PROJECTS_ROOT="${VERTAIR_PROJECTS_MOUNT:-/vertair/projects}"

CONFIG="$PROJECTS_ROOT/$PROJECT_NAME/src/.git/config"
if [[ ! -f "$CONFIG" ]]; then
  echo "checkout-project.sh: no checkout of '$PROJECT_NAME' at $PROJECTS_ROOT/$PROJECT_NAME/src (jenkins/docker-compose.yml mounts the projects directory there)" >&2
  exit 1
fi
# BF-061: an unreadable config must not pass for one with no origin. A host
# umask of 027 or 077 leaves it unreadable to Jenkins' uid.
if [[ ! -r "$CONFIG" ]]; then
  echo "checkout-project.sh: cannot read $CONFIG as uid $(id -u): permission denied (make it readable to uid $(id -u), e.g. chmod o+r, or a+rX on the checkout)" >&2
  exit 1
fi
# git config exits 1 only when the key is absent; any other status is a read
# error (git prints its own reason), not a missing remote.
RC=0
URL="$(git config --file "$CONFIG" --get remote.origin.url)" || RC=$?
if (( RC != 0 && RC != 1 )); then
  echo "checkout-project.sh: could not read $CONFIG as uid $(id -u) (git config exited $RC)" >&2
  exit 1
fi
if [[ -z "$URL" ]]; then
  echo "checkout-project.sh: $PROJECTS_ROOT/$PROJECT_NAME/src has no origin remote" >&2
  exit 1
fi
if [[ "$URL" =~ ^git@github\.com:(.+)$ ]]; then
  URL="https://github.com/${BASH_REMATCH[1]}"
fi

rm -rf "$DEST"
git init --quiet "$DEST"
cd "$DEST"
git remote add origin "$URL"
# The empty entry resets any helper inherited from global config.
git config credential.helper ''
# shellcheck disable=SC2016 # expanded by git's shell when the helper runs
git config --add credential.helper '!f() { test "$1" = get || exit 0; echo "username=${GIT_CREDS_USR}"; echo "password=${GIT_CREDS_PSW}"; }; f'
git fetch --quiet --tags origin '+refs/heads/*:refs/remotes/origin/*'
git checkout --quiet --detach "$REF"
