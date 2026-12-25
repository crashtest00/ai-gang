#!/bin/sh
# `npm test`'s command for this package (BF-093): runs `node --test` with a
# temporary folder of its own and removes that folder when the run ends,
# whether the tests passed, failed, or the run was interrupted.
#
# About 25 test files create folders with `fs.mkdtempSync(os.tmpdir() ...)`
# and most never remove them. Every pull request build runs this suite in the
# Jenkins container, and the leftovers had filled gigabytes of its disk. This
# is the one place that cleans up for the whole suite: `os.tmpdir()` reads
# TMPDIR (then TMP, then TEMP), and so does `mktemp`, so every folder a test or
# a child process it starts creates lands inside the run's own folder.
#
# The exit status is the exit status of `node --test`, and the arguments after
# `npm test --` are passed to it unchanged (the Jenkinsfile passes
# `--test-skip-pattern` this way). This file is a `.sh` file so that
# `node --test` does not take it for a test: every `.js`, `.cjs` and `.mjs`
# file under `test/` matches its default patterns.

run_tmp=$(mktemp -d "${TMPDIR:-/tmp}/vertair-engine-test.XXXXXX") || {
  echo "run-suite.sh: could not create the run's temporary folder" >&2
  exit 1
}

cleanup() {
  # Tests may leave read-only folders behind; make them removable first.
  chmod -R u+rwx "$run_tmp" 2>/dev/null
  rm -rf "$run_tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

TMPDIR="$run_tmp" TMP="$run_tmp" TEMP="$run_tmp" node --test "$@"
status=$?
exit "$status"
