// Runs once at Jenkins start (init.groovy.d). Writes the time this Jenkins
// process started, in milliseconds, to `vertair-started-at` in the Jenkins home.
//
// setup/Jenkinsfile.template's failure handler compares it with the build's own
// start time. A pull-request build that started earlier was cut by the restart,
// so its failure message carries `infrastructure: true` (Delivery Monitoring
// REQ-06). The name starts with 00 so that the file is written before any other
// script here runs, and Jenkins resumes its builds only after them.
//
// The value is written beside the file and moved over it, so a reader never
// sees half a number.

import java.lang.management.ManagementFactory
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import jenkins.model.Jenkins

def home = Jenkins.get().rootDir.toPath()
def next = home.resolve('vertair-started-at.tmp')
Files.write(next, "${ManagementFactory.runtimeMXBean.startTime}\n".toString().getBytes('UTF-8'))
Files.move(next, home.resolve('vertair-started-at'), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
