// Jenkinsfile
//
// Vertair Source's own pipeline, run by the hosting install's Jenkins. It is
// setup/Jenkinsfile.template with two differences: it never moves `beta` or
// `prod`, and it deploys nothing. Source is released by its own release steps.
//
// One change takes TWO builds of this file, because the PR build is the
// required status check that unlocks the merge, and GitHub merges only after
// that build has ended:
//
//   1. PR build  (BRANCH_NAME = PR-N, CHANGE_ID set)
//      Install -> Test -> Build, then `gh pr merge --auto`. GitHub squash-
//      merges the PR into `dev` once this build reports success.
//
//   2. dev build (BRANCH_NAME = dev), triggered by the push that merge makes
//      Install -> Test -> Build again on the merged tip, then publish ONE
//      `beta_deployed` event naming the pull requests that landed since the
//      last one reported, with the commit's GitHub page as its link. The
//      pipeline remembers the last reported commit in its own ref,
//      `refs/vertair/reported`, which is not a branch.
//
// This pipeline identifies work by **pull request**, never by a tracker key.
// GitHub's own commit -> pull-request association gives the merged PR for
// each first-parent commit not reported yet, and its `html_url` is
// the reference the platform resolves (V5.2 Canonical Delivery State REQ-01,
// REQ-02); an agent records the same url when it opens the PR, which is what
// makes it resolvable. `refs/vertair/reported..dev` is the unit of work, so nothing is
// skipped or double-counted, and a merged commit with no merged PR is
// carried as its SHA and resolves to nothing, which the platform records
// rather than drops.
//
// On failure of either build, Jenkins publishes one `pipeline_retry` message
// naming the same pull requests, to ScrumMaster, over the same durable
// gateway Streams transport agents use, through the raw file/stdin entry
// point of the commons publish tool -- the entry point for a producer that
// already holds a message, which is Jenkins' case; an agent names an
// operation and its fields to a2a-submit.js instead. The tool validates the
// payload before it writes, so a malformed message fails this step rather
// than being dropped server-side (Streams-based delivery only -- no
// PUBLISH/SUBSCRIBE/PSUBSCRIBE in normal operation). It names no agent and
// no ticket: the platform resolves each pull request to a work item, appends
// the failure comment itself, and asks ScrumMaster to redispatch that work
// item's recorded owner.
//
// GitHub prerequisites (setup/JenkinsConfig.md §7): "Allow auto-merge" on
// the repo; `dev` requires the status check `continuous-integration/jenkins/
// pr-merge` (the context a PR build posts) with "require branches to be up
// to date" OFF -- with it on, the second of two queued PRs can never
// auto-merge after the first lands, because nothing updates its branch.

// Matches the project's name in the install's config/projects.json. It is
// held here, outside `pipeline`, and not only in `environment` below,
// because the failure handler needs it on a build whose checkout failed:
// Jenkins then runs `post` outside the agent, and the `environment`
// directive is applied inside the agent, so on that build env.PROJECT_NAME
// is never set (BF-057, BF-083).
def projectName = 'vertair-source'

pipeline {
  agent any

  options {
    buildDiscarder(logRotator(numToKeepStr: '20'))
    // One dev build at a time: two of them would race on refs/vertair/reported.
    disableConcurrentBuilds()
  }

  environment {
    // Set projectName above the pipeline, not here.
    PROJECT_NAME = "${projectName}"
  }

  stages {
    // Each stage's first step records its own name in CURRENT_STAGE. The
    // failure handler below reads it. A failed build's `pipeline_retry` carries failed_stage and failure_log:
    // the last stage entered, and the end of the build log. A project's own
    // added stages do the same with one line: script { env.CURRENT_STAGE = '<name>' }
    stage('Resolve') {
      // Work out what this build is for BEFORE testing, so a failure
      // anywhere below can still be attributed to the right ticket(s).
      steps {
        script { env.CURRENT_STAGE = 'Resolve' }
        script {
          if (env.CHANGE_ID) {
            env.PIPELINE_KIND = 'pr'
            // A PR build carries its own pull request. CHANGE_URL is the
            // multibranch plugin's own url for it, the same identifier the
            // dev build takes from GitHub's commit -> PR association, so
            // both builds name work the same way.
            env.PROMOTE_PRS = env.CHANGE_URL ?: ''
            echo "PR #${env.CHANGE_ID}: ${env.CHANGE_BRANCH} -> ${env.CHANGE_TARGET}, ${env.PROMOTE_PRS ?: '(no PR url)'}"
          } else if (env.BRANCH_NAME == 'dev') {
            env.PIPELINE_KIND = 'dev'
            // Multibranch checkouts fetch only their own branch, so bring in
            // the last reported commit explicitly.
            withCredentials([gitUsernamePassword(credentialsId: 'github-token', gitToolName: 'Default')]) {
              sh 'git fetch origin +refs/vertair/reported:refs/remotes/origin/reported'
            }
            // Report exactly the commit this build tested, not whatever
            // `dev` points at by the time we get to publishing.
            env.PROMOTE_SHA = env.GIT_COMMIT
            env.BETA_SHA = sh(returnStdout: true, script: 'git rev-parse origin/reported').trim()
            // Every first-parent commit not reported yet -> its merged
            // PR (GitHub associates squash *and* merge commits with the PR
            // that produced them) -> that PR's web url, which is the form
            // `gh pr create` prints, an agent passes as --pull-request, and
            // the platform resolves (V5.2 REQ-01: "The reference is the pull
            // request's web URL"). Deduplicated, space-separated.
            //
            // A commit with no merged PR, or whose lookup failed, is carried
            // as its own SHA: the platform resolves it to nothing and
            // records it as unresolved, which is strictly better than
            // dropping the commit from the event. Nothing here greps for a
            // tracker key -- that regex, and the key it found, are gone.
            //
            // The same lookup also yields PROMOTE_MERGED, the commit-to-pull-
            // request pairs (Record Graph REQ-05): space-separated tokens,
            // `<full sha>=<pull request url>` for a commit whose merged PR was
            // found and the bare `<full sha>` for one whose was not. The
            // `beta_deployed` event carries them as `merged_commits`, so core
            // can record which commit each pull request's merge put on the
            // branch. PROMOTE_PRS is derived from the pairs, unchanged in form.
            env.PROMOTE_MERGED = sh(returnStdout: true, script: '''
              for sha in $(git rev-list --first-parent --reverse "origin/reported..$PROMOTE_SHA"); do
                url=$(
                  gh api "repos/{owner}/{repo}/commits/$sha/pulls" \
                    --jq '.[] | select(.merged_at != null and .base.ref == "dev") | .html_url' \
                    2>/dev/null | head -1 \
                  || { echo "WARN: PR lookup failed for $sha, carrying its SHA instead" >&2; true; }
                )
                if [ -n "$url" ]; then echo "$sha=$url"; else echo "$sha"; fi
              done | tr '\\n' ' '
            ''').trim()
            env.PROMOTE_PRS = sh(returnStdout: true, script: '''
              for pair in $PROMOTE_MERGED; do
                case "$pair" in
                  *=*) echo "${pair#*=}" ;;
                  *) echo "$pair" ;;
                esac
              done | awk '!seen[$0]++' | tr '\\n' ' '
            ''').trim()
            if (env.PROMOTE_SHA == env.BETA_SHA) {
              echo "${env.PROMOTE_SHA} is already reported -- nothing to report"
            } else {
              echo "Reporting origin/reported..${env.PROMOTE_SHA} (pull requests: ${env.PROMOTE_PRS ?: '(none)'})"
            }
          } else {
            // beta / prod / anything else: build-verify only.
            env.PIPELINE_KIND = 'other'
          }
        }
      }
    }

    stage('Install') {
      steps {
        script { env.CURRENT_STAGE = 'Install' }
        // The workflow engine's tests need js-yaml. The other tests need nothing.
        sh 'cd setup/graphs/engine && npm ci --no-audit --no-fund'
      }
    }

    stage('Test') {
      steps {
        script { env.CURRENT_STAGE = 'Test' }
        // Only tests that need no other service run here. ScrumMaster's suite
        // needs a Redis, and the Python suites are too slow to run on every
        // change, so neither is part of this stage.
        timeout(time: 20, unit: 'MINUTES') {
          sh '''
            git ls-files -z '*.js' '*.mjs' '*.cjs' > .js-files
            [ -s .js-files ] || { echo "no JavaScript files found to check" >&2; exit 1; }
            xargs -0 -n1 node --check < .js-files
            echo "syntax checked: $(tr -cd '\\0' < .js-files | wc -c) files"
          '''
          sh 'cd jenkins && npm test'
          // Five of the engine's tests run `docker compose config`. Jenkins'
          // image has no Compose yet, so they are skipped until it does.
          sh '''
            cd setup/graphs/engine
            if docker compose version >/dev/null 2>&1; then
              npm test
            else
              echo "SKIPPED: five tests that need Docker Compose, which this Jenkins does not have"
              npm test -- \\
                --test-skip-pattern="resolved memory-postgres credentials are Memory's .env values" \\
                --test-skip-pattern="REQ-05: with CORE_PUBLISH_ADDRESS=.*start-core.sh also publishes host port" \\
                --test-skip-pattern="REQ-05: start-core.sh publishes on the bare address" \\
                --test-skip-pattern="REQ-07: the internal port is never mapped to the host"
            fi
          '''
        }
      }
    }

    stage('Build') {
      steps {
        script { env.CURRENT_STAGE = 'Build' }
        echo 'Nothing to build: Source is released from its own branches.'
      }
    }

    // ---- PR build only -------------------------------------------------

    stage('Queue merge to dev') {
      when {
        allOf {
          changeRequest target: 'dev'
          // Only these branches auto-merge. Anything else is tested here,
          // and a person merges it.
          expression { env.CHANGE_BRANCH ==~ /(feature|bugfix|chore)\/.*/ }
        }
      }
      steps {
        script { env.CURRENT_STAGE = 'Queue merge to dev' }
        // Jenkins' own test gate is the only gate -- no tracker transition is
        // needed to reach this point.
        //
        // dev has no required check, so --auto merges at once, and the Test
        // stage above is what holds back a failing change. If dev is ever
        // given a required check, --auto waits for this build's final status
        // instead, which a direct merge could not do. The push the merge
        // makes to dev then triggers the dev build above.
        //
        // Jenkins checks PR builds out as a detached-HEAD merge commit, so
        // gh can't infer the PR from a branch -- pass CHANGE_ID explicitly.
        // Idempotent: a re-run of a build whose PR already has auto-merge
        // queued leaves it alone. Ask gh for a boolean: its --jq prints a JSON
        // null as an empty string, not the literal "null", so comparing the
        // raw autoMergeRequest object against "null" never matches and the
        // merge is silently skipped.
        //
        // The squash subject is pinned to "<PR title> (#N)" so the PR's
        // own number and title are always in dev's history for a human to
        // read. Resolution itself doesn't depend on it: the dev build finds
        // each promoted commit's merged PR from the commit SHA directly
        // (`gh api commits/$sha/pulls`, above), not by parsing this subject
        // for a tracker key (canonical-delivery-state.md REQ-01, REQ-02).
        sh '''
          AUTO_MERGE=$(gh pr view "$CHANGE_ID" --json autoMergeRequest --jq '.autoMergeRequest != null')
          if [ "$AUTO_MERGE" != "true" ]; then
            gh pr merge "$CHANGE_ID" --squash --auto --subject "$CHANGE_TITLE (#$CHANGE_ID)"
          else
            echo "auto-merge already queued for PR #$CHANGE_ID"
          fi
        '''
      }
    }

    // ---- dev build only ------------------------------------------------

    stage('Record the merged commit') {
      when { expression { env.PIPELINE_KIND == 'dev' && env.PROMOTE_SHA != env.BETA_SHA } }
      steps {
        script { env.CURRENT_STAGE = 'Record the merged commit' }
        // Pushes no branch and connects to no server. The publish stage below
        // reads these values.
        script {
          env.BETA_URL = "https://github.com/vertair-ai/vertair/tree/${env.PROMOTE_SHA}"
          env.DEPLOYED_SHA = env.PROMOTE_SHA
          env.BUILD_IDENTIFIER = "${env.PROJECT_NAME}-${env.PROMOTE_SHA.take(7)}-${env.BUILD_NUMBER}"
          env.BETA_DEPLOYED = 'true'
          echo "BETA_URL=${env.BETA_URL}"
        }
      }
    }

    stage('Publish the beta deployment') {
      // Only after the stage above ran.
      when { expression { env.PIPELINE_KIND == 'dev' && env.BETA_DEPLOYED == 'true' } }
      steps {
        script { env.CURRENT_STAGE = 'Publish the beta deployment' }
        // ONE canonical event describing the deployment (V5.2 Canonical
        // Delivery State REQ-01): the promoted pull requests, the deployed
        // SHA, the build identifier, the build url and the link to the commit. Nothing
        // tracker-shaped is in it, and nothing here writes
        // to a tracker: the evidence comment and the move into review are
        // the platform's, made in one handler, evidence first (REQ-04,
        // REQ-05).
        //
        // Built with `jq` and published through the raw entry point of the
        // commons publish tool, which validates it before the write -- so a
        // malformed event fails this step rather than being dropped
        // server-side. The event is a gateway payload of its own `type`, not
        // an A2A message: Jenkins is not an agent, and A2A is the protocol
        // agents speak to each other.
        //
        // A failed publish marks the build UNSTABLE, not FAILURE. The
        // non-zero exit is caught in the shell, the way the failure handler
        // below catches its own, and the script block then sets UNSTABLE --
        // which a not-yet-failed build accepts. So a failed publish never
        // reaches the failure handler below, and never asks for a retry of a
        // build that passed.
        script {
          withEnv([
            "PUBLISH_FAILURE_MARKER=.beta-deployed-publish-failure"
          ]) {
            sh '''
              rm -f "$PUBLISH_FAILURE_MARKER"
              PR_JSON=$(printf '%s\\n' $PROMOTE_PRS | jq -Rsc 'split("\\n") | map(select(length > 0))')
              MERGED_JSON=$(printf '%s\\n' $PROMOTE_MERGED | jq -Rsc 'split("\\n") | map(select(length > 0) | capture("^(?<sha>[^=]+)(=(?<pull_request>.*))?$"))')
              jq -nc \
                  --argjson prs "$PR_JSON" \
                  --argjson merged "$MERGED_JSON" \
                  --arg sha "$DEPLOYED_SHA" \
                  --arg build "$BUILD_IDENTIFIER" \
                  --arg url "$BUILD_URL" \
                  --arg beta "$BETA_URL" \
                  '{type:"beta_deployed",pull_requests:$prs,merged_commits:$merged,deployed_sha:$sha,build_identifier:$build,build_url:$url,beta_url:$beta}' \
                | node /agent-docs/commons/tools/gateway-publish.js "$PROJECT_NAME" - \
                || { echo "WARN: could not publish beta_deployed for $DEPLOYED_SHA" >&2; echo "$DEPLOYED_SHA" >> "$PUBLISH_FAILURE_MARKER"; }
            '''
            if (fileExists(env.PUBLISH_FAILURE_MARKER)) {
              echo "beta_deployed could not be published for ${env.DEPLOYED_SHA} -- " +
                   "the publish tool's own error is in this step's output above. " +
                   "refs/vertair/reported stays where it is, so the next dev build reports it again."
              currentBuild.result = 'UNSTABLE'
            } else {
              withCredentials([gitUsernamePassword(credentialsId: 'github-token', gitToolName: 'Default')]) {
                sh 'git push origin "$PROMOTE_SHA:refs/vertair/reported"'
              }
            }
          }
        }
      }
    }
  }

  post {
    failure {
      script {
        // PR build: this PR. dev build: every pull request whose merge this
        // build was supposed to report (resolved up front, so even a test
        // failure on the merged tip is attributed). Other builds (beta/prod
        // verification) have nobody to tell.
        def promotedPrs = (env.PROMOTE_PRS ?: '').tokenize(' ').findAll { it }
        // BF-057: the declarative checkout runs before any stage, so a PR
        // build whose checkout fails ("Error cloning remote repo") never
        // enters Resolve, and PROMOTE_PRS is never set. The multibranch job
        // still knows the pull request, so take it from CHANGE_URL directly
        // -- the same value Resolve would have copied -- and say the build
        // failed before its first stage, naming Jenkins' own checkout stage.
        // CHECKOUT_FAILED tells the shell to add the checkout's own error,
        // read from the build log, to the failure text.
        def checkoutFailed = env.CHANGE_ID && !env.CURRENT_STAGE
        def failedStage = env.CURRENT_STAGE ?: (checkoutFailed ? 'Declarative: Checkout SCM' : '')
        if (!promotedPrs && env.CHANGE_ID && env.CHANGE_URL) {
          promotedPrs = [env.CHANGE_URL]
        }
        if (promotedPrs) {
          def what = "Pipeline failed on the post-merge dev build (${env.PROMOTE_SHA})."
          if (checkoutFailed) {
            what = "Pipeline failed at checkout, before its first stage, on the PR build (PR #${env.CHANGE_ID}, ${env.CHANGE_BRANCH})."
          } else if (env.PIPELINE_KIND == 'pr') {
            what = "Pipeline failed on the PR build (PR #${env.CHANGE_ID}, ${env.CHANGE_BRANCH})."
          }
          // Jenkins looks nothing up here and writes to no tracker. It
          // publishes ONE message naming the pull requests it promoted, and
          // the platform does the rest: it resolves each reference to a work
          // item, appends the failure comment there (the same comment this
          // handler used to post to each ticket itself -- it survives, in
          // core), and publishes a retry carrying the canonical work-item id
          // so ScrumMaster can redispatch that item's recorded owner. The
          // message names no agent and no ticket.
          //
          // RETRY_FAILURE_MARKER is how a construction failure inside the
          // shell reaches the build's status: the shell cannot set a Groovy
          // build result itself, so it records the failure and carries on.
          // The script block below reads the marker and marks the build
          // UNSTABLE -- error() is deliberately not used anywhere in here,
          // because aborting would swallow the retry signal.
          // The whole handler is bounded. gateway-publish.js gives up on an
          // unreachable Redis in seconds of its own accord, but nothing else in
          // here does: a Redis host that blackholes instead of refusing would
          // leave this step running for the build's life -- and
          // `disableConcurrentBuilds()` above then queues every later dev
          // build behind it. `options` sets no global timeout, so this step
          // is the only bound (V5.0 audit row 9). If it fires, the handler is
          // cut short and the build stays FAILURE, which is what it already
          // was on entry -- nothing that has published so far is undone.
          //
          // BF-057: a build whose checkout failed holds no node here. Jenkins
          // releases the agent before it runs `post` for a build that reached
          // no stage, so `sh`, `fileExists` and `readFile` would each fail
          // for want of a workspace, and nothing would be published. That
          // build runs the publish inside `node`; every other build already
          // holds the agent and runs it directly, with no second node. The
          // publish is written once, as publishRetry, for both. It needs no
          // file from the repository -- the publish tool is the /agent-docs
          // mount, the log is under JENKINS_HOME, and the marker is the
          // shell's own -- so the empty workspace a failed checkout leaves
          // is enough. Allocating that node is inside the timeout, so a
          // build waiting for an executor is bounded too.
          timeout(time: 5, unit: 'MINUTES') {
            def publishRetry = {
              withEnv([
                "PROJECT_NAME=${projectName}",
                "FAILED_PRS=${promotedPrs.join(' ')}",
                "FAILURE_TEXT=${what}",
                "FAILED_STAGE=${failedStage}",
                "CHECKOUT_FAILED=${checkoutFailed ? '1' : ''}",
                "RETRY_FAILURE_MARKER=.pipeline-retry-failures"
              ]) {
                sh '''
                  rm -f "$RETRY_FAILURE_MARKER"
                  PR_JSON=$(printf '%s\\n' $FAILED_PRS | jq -Rsc 'split("\\n") | map(select(length > 0))')
                  # The tail of this build's own console log, read from its file
                  # under JENKINS_HOME (the build URL is Jenkins' own address and
                  # is not reachable from a project container, so the log has to
                  # travel in the message). Jenkins' console markup and colour
                  # codes are stripped; at most the last 40 lines and 4000
                  # bytes are kept. A log that cannot be read is left out of the
                  # message, which then carries the stage alone.
                  FAILURE_LOG=""
                  LOG_PARENT="${JOB_NAME%/*}"
                  LOG_LEAF="${JOB_NAME##*/}"
                  LOG_FILE="${JENKINS_HOME:-/var/jenkins_home}/jobs/$(printf '%s' "$LOG_PARENT" | sed 's#/#/jobs/#g')/branches/$LOG_LEAF/builds/$BUILD_NUMBER/log"
                  if [ -r "$LOG_FILE" ]; then
                    FAILURE_LOG=$(tail -n 40 "$LOG_FILE" \\
                      | sed -e 's/\\x1b\\[8mha:[^\\x1b]*\\x1b\\[0m//g' -e 's/\\x1b\\[[0-9;]*[A-Za-z]//g' \\
                      | tail -c 4000)
                  fi
                  # BF-057: a checkout that failed before any stage names its
                  # own error on an `ERROR:` line (the git plugin's "Error
                  # cloning remote repo ..."). The first one is the cause; the
                  # later ones only repeat that the checkout gave up. It is
                  # read from the whole log, not the tail, because the stack
                  # trace after it can push it out of the last 40 lines.
                  if [ -n "$CHECKOUT_FAILED" ] && [ -r "$LOG_FILE" ]; then
                    CHECKOUT_ERROR=$(sed -e 's/\\x1b\\[8mha:[^\\x1b]*\\x1b\\[0m//g' -e 's/\\x1b\\[[0-9;]*[A-Za-z]//g' "$LOG_FILE" \\
                      | sed -n 's/^ERROR: *//p' | head -n 1 | cut -c 1-500)
                    if [ -n "$CHECKOUT_ERROR" ]; then
                      FAILURE_TEXT="$FAILURE_TEXT Checkout error: $CHECKOUT_ERROR"
                    fi
                  fi
                  jq -nc \
                      --argjson prs "$PR_JSON" \
                      --arg t "$FAILURE_TEXT" \
                      --arg u "$BUILD_URL" \
                      --arg n "$BUILD_NUMBER" \
                      --arg stage "$FAILED_STAGE" \
                      --arg log "$FAILURE_LOG" \
                      '{type:"pipeline_retry",pull_requests:$prs,failure_text:$t,build_url:$u,build_number:$n}
                       + (if $stage != "" then {failed_stage:$stage} else {} end)
                       + (if $log != "" then {failure_log:$log} else {} end)' \
                    | node /agent-docs/commons/tools/gateway-publish.js "$PROJECT_NAME" - \
                    || { echo "WARN: could not publish pipeline_retry for $FAILED_PRS" >&2; echo "$FAILED_PRS" >> "$RETRY_FAILURE_MARKER"; }
                '''
                if (fileExists(env.RETRY_FAILURE_MARKER)) {
                  def unpublished = readFile(env.RETRY_FAILURE_MARKER).split('\n').findAll { it }
                  echo "pipeline_retry could not be published for: ${unpublished.join(', ')} -- " +
                       "the publish tool's own error is in this step's output above. " +
                       "No work item has been told, and nobody will be redispatched for this build."
                  currentBuild.result = 'UNSTABLE'
                }
              }
            }
            if (checkoutFailed) {
              node {
                publishRetry()
              }
            } else {
              publishRetry()
            }
          }
        }
      }
    }
  }
}
