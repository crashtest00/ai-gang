// Runs once at Jenkins start (init.groovy.d). Registers a listener for the
// pull-request builds that end without running their own failure steps, and
// hands them to jenkins/scripts/publish-pipeline-load-failure.js, which publishes
// `pipeline_retry` for the PR's work item. There are two: a build whose
// Jenkinsfile did not compile (BF-051), and a build that a Jenkins restart ended
// before its failure steps began (Delivery Monitoring REQ-06).
//
// Needed because setup/Jenkinsfile.template's `post { failure { ... } }` publish
// is part of the pipeline itself: when the pipeline fails to compile, no stage
// and no `post` block runs, and the template cannot report its own load failure.
// A compile error is told from a runtime failure by its console line,
// "WorkflowScript: <line>: <message>", which only the compiler writes (a runtime
// stack frame reads "(WorkflowScript:<line>)", with no space). A build that
// compiled and failed has already published from its own `post` block, unless a
// restart ended it first. Jenkins ends such a build as FAILURE or as ABORTED, so
// both reach the script, with the start times, whether a person aborted it, and
// the path of its console log.
//
// This file only gathers what the build knows and starts the script; every
// decision about the message is made in the script, which jenkins/test covers.

import groovy.json.JsonOutput
import hudson.ExtensionList
import hudson.model.Result
import hudson.model.Run
import hudson.model.TaskListener
import hudson.model.listeners.RunListener
import java.lang.management.ManagementFactory
import jenkins.model.CauseOfInterruption
import jenkins.model.InterruptedBuildAction
import jenkins.scm.api.SCMHead
import jenkins.scm.api.SCMRevisionAction
import jenkins.scm.api.mixin.ChangeRequestSCMHead
import org.jenkinsci.plugins.workflow.job.WorkflowRun

class PipelineLoadFailureListener extends RunListener<Run> {
  static final String SCRIPT = '/opt/vertair/jenkins/scripts/publish-pipeline-load-failure.js'
  static final java.util.regex.Pattern COMPILE_ERROR = ~/(?m)^WorkflowScript: \d+: /

  @Override
  void onCompleted(Run run, TaskListener listener) {
    try {
      if (!(run instanceof WorkflowRun) || !(run.result in [Result.FAILURE, Result.ABORTED])) return
      def head = SCMHead.HeadByItem.findHead(run.parent)
      if (!(head instanceof ChangeRequestSCMHead)) return
      List<String> log = run.getLog(200)
      boolean compileError = run.result == Result.FAILURE && COMPILE_ERROR.matcher(log.join('\n')).find()

      def source = run.parent.parent.SCMSources.find { it.metaClass.hasProperty(it, 'repository') }
      if (source == null) return
      // The commit of the pull request that this build took, from the build's
      // own record: the workspace may not exist, or may hold an earlier build.
      def revision = run.getActions(SCMRevisionAction).collect { it.revision }
        .find { it != null && it.metaClass.hasProperty(it, 'pullHash') }
      String input = JsonOutput.toJson([
        compileError       : compileError,
        startedAt          : run.startTimeInMillis,
        serverStartedAt    : ManagementFactory.runtimeMXBean.startTime,
        abortedByPerson    : run.getActions(InterruptedBuildAction).any { action ->
          action.causes.any { it instanceof CauseOfInterruption.UserInterruption }
        },
        headCommit         : revision?.pullHash,
        logFile            : new File(run.rootDir, 'log').path,
        repository         : "${source.repoOwner}/${source.repository}".toString(),
        changeId           : head.id.toString(),
        buildUrl           : run.absoluteUrl,
        buildNumber        : run.number,
        log                : log,
      ])
      Thread.start {
        def process = new ProcessBuilder('node', SCRIPT).redirectErrorStream(true).start()
        process.outputStream.withWriter('UTF-8') { it << input }
        def output = process.inputStream.getText('UTF-8')
        process.waitFor()
        java.util.logging.Logger.getLogger('vertair.pipeline-load-failure').info("${run.fullDisplayName}: ${output.trim()}")
      }
    } catch (Throwable t) {
      java.util.logging.Logger.getLogger('vertair.pipeline-load-failure').warning("${run?.fullDisplayName}: ${t}")
    }
  }
}

ExtensionList.lookup(RunListener).add(new PipelineLoadFailureListener())
