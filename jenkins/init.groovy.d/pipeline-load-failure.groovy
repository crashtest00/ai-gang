// Runs once at Jenkins start (init.groovy.d). Registers a listener that, when a
// pull-request build fails because its Jenkinsfile did not compile, hands the
// failure to jenkins/scripts/publish-pipeline-load-failure.js, which publishes
// `pipeline_retry` for the PR's work item (BF-051).
//
// Needed because setup/Jenkinsfile.template's `post { failure { ... } }` publish
// is part of the pipeline itself: when the pipeline fails to compile, no stage
// and no `post` block runs, and the template cannot report its own load failure.
// A compile error is told from a runtime failure by its console line,
// "WorkflowScript: <line>: <message>", which only the compiler writes (a runtime
// stack frame reads "(WorkflowScript:<line>)", with no space). A build that
// compiled has already published from its own `post` block, so it is left alone.
//
// This file only gathers what the build knows and starts the script; every
// decision about the message is made in the script, which jenkins/test covers.

import groovy.json.JsonOutput
import hudson.ExtensionList
import hudson.model.Result
import hudson.model.Run
import hudson.model.TaskListener
import hudson.model.listeners.RunListener
import jenkins.scm.api.SCMHead
import jenkins.scm.api.mixin.ChangeRequestSCMHead
import org.jenkinsci.plugins.workflow.job.WorkflowRun

class PipelineLoadFailureListener extends RunListener<Run> {
  static final String SCRIPT = '/opt/vertair/jenkins/scripts/publish-pipeline-load-failure.js'
  static final java.util.regex.Pattern COMPILE_ERROR = ~/(?m)^WorkflowScript: \d+: /

  @Override
  void onCompleted(Run run, TaskListener listener) {
    try {
      if (!(run instanceof WorkflowRun) || run.result != Result.FAILURE) return
      def head = SCMHead.HeadByItem.findHead(run.parent)
      if (!(head instanceof ChangeRequestSCMHead)) return
      List<String> log = run.getLog(200)
      if (!COMPILE_ERROR.matcher(log.join('\n')).find()) return

      def source = run.parent.parent.SCMSources.find { it.metaClass.hasProperty(it, 'repository') }
      if (source == null) return
      String input = JsonOutput.toJson([
        repository : "${source.repoOwner}/${source.repository}".toString(),
        changeId   : head.id.toString(),
        buildUrl   : run.absoluteUrl,
        buildNumber: run.number,
        log        : log,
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
