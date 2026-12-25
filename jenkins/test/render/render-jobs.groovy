// Renders JCasC `jobs:` scripts through Job DSL and compiles every pipeline
// the jobs define. Run by test/jenkins-yaml-render.test.js under the Groovy
// bundled in job-dsl-core's jar-with-dependencies (the same Groovy, 2.4.21,
// that Jenkins' Pipeline runs):
//
//   java -cp job-dsl-core-<v>-jar-with-dependencies.jar groovy.ui.GroovyMain \
//     render-jobs.groovy <scripts.json>
//
// <scripts.json> is a JSON array of Job DSL script texts, each already
// through JCasC's own substitution (`^${` -> `${`). Prints one JSON object:
//   { jobs: [ { name, xml, pipeline: null | { script, compileError, stages, sh: [...], builds: [...] } } ],
//     errors: [ { index, message } ] }
// where `stages` lists the pipeline's stage names in source order and each
// `sh` entry is one `sh` step of the compiled pipeline:
//   { path: [stage or post-condition names], options: {returnStatus: true, …},
//     strings: [GString constant parts],
//     values: [GString interpolated expressions, as source text] }
// A plain-string `sh` has one constant part and no values. `builds` lists the
// pipeline's `build` steps:
//   { path: [as above], arguments: {argument name: its source text} }
//
// Job DSL standalone has no plugins, so dynamic-DSL methods (the generic
// webhook trigger, GitHub branch sources and their traits) resolve through
// RecordingJobManagement below, which records their calls (those with a
// closure body) as XML instead of checking them against the plugins' schemas.

import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import javaposse.jobdsl.dsl.DslScriptLoader
import javaposse.jobdsl.dsl.ExtensibleContext
import javaposse.jobdsl.dsl.Item
import javaposse.jobdsl.dsl.MemoryJobManagement
import org.codehaus.groovy.ast.CodeVisitorSupport
import org.codehaus.groovy.ast.expr.ConstantExpression
import org.codehaus.groovy.ast.expr.Expression
import org.codehaus.groovy.ast.expr.GStringExpression
import org.codehaus.groovy.ast.expr.MapExpression
import org.codehaus.groovy.ast.expr.MethodCallExpression
import org.codehaus.groovy.ast.expr.TupleExpression
import org.codehaus.groovy.control.CompilationFailedException
import org.codehaus.groovy.control.CompilationUnit
import org.codehaus.groovy.control.CompilerConfiguration
import org.codehaus.groovy.control.Phases

class Recorder {
    final Node parent
    Recorder(Node parent) { this.parent = parent }
    Object methodMissing(String name, Object args) {
        parent.append(RecordingJobManagement.record(name, (Object[]) args))
        null
    }
}

class RecordingJobManagement extends MemoryJobManagement {
    RecordingJobManagement(PrintStream out) { super(out) }

    static Node record(String name, Object[] args) {
        Node node = new Node(null, name)
        args.each { arg ->
            if (arg instanceof Closure) {
                Closure body = (Closure) ((Closure) arg).clone()
                body.delegate = new Recorder(node)
                body.resolveStrategy = Closure.DELEGATE_FIRST
                body.call()
            } else if (arg instanceof Map) {
                node.attributes().putAll((Map) arg)
            } else {
                node.value = String.valueOf(arg)
            }
        }
        node
    }

    // Only a call with a closure body is taken as a plugin's dynamic method.
    // Job DSL's own NodeBuilder blocks (cps's `script(...)`, say) also reach
    // methodMissing first, and Jenkins answers those with null; so does this.
    @Override
    Node callExtension(String name, Item item, Class<? extends ExtensibleContext> contextType, Object... args) {
        args && args[-1] instanceof Closure ? record(name, args) : null
    }
}

class ShVisitor extends CodeVisitorSupport {
    static final Set<String> POST_CONDITIONS = ['always', 'changed', 'fixed', 'regression', 'aborted',
        'failure', 'success', 'unstable', 'unsuccessful', 'cleanup'] as Set
    final List<String> path = []
    final List<Map> sh = []
    final List<Map> builds = []
    final List<String> stages = []

    private static List<Expression> argList(MethodCallExpression call) {
        call.arguments instanceof TupleExpression ? ((TupleExpression) call.arguments).expressions : [call.arguments]
    }

    void visitMethodCallExpression(MethodCallExpression call) {
        String name = call.methodAsString
        List<Expression> args = argList(call)
        String label = null
        if (name == 'stage' && args && args[0] instanceof ConstantExpression) {
            label = String.valueOf(((ConstantExpression) args[0]).value)
            stages << label
        } else if (name == 'post' || (path && path[-1] == 'post' && name in POST_CONDITIONS)) {
            label = name
        }
        if (name == 'sh' && args) {
            Expression text = args[0]
            Map<String, Object> options = [:]
            if (text instanceof MapExpression) {
                ((MapExpression) text).mapEntryExpressions.each {
                    if (it.keyExpression instanceof ConstantExpression && it.valueExpression instanceof ConstantExpression) {
                        options[String.valueOf(it.keyExpression.value)] = ((ConstantExpression) it.valueExpression).value
                    }
                }
                text = ((MapExpression) text).mapEntryExpressions.find {
                    it.keyExpression instanceof ConstantExpression && it.keyExpression.value == 'script'
                }?.valueExpression
                options.remove('script')
            }
            Map step = [path: new ArrayList(path), options: options]
            if (text instanceof GStringExpression) {
                GStringExpression g = (GStringExpression) text
                step += [strings: g.strings*.value, values: g.values*.text]
            } else if (text instanceof ConstantExpression) {
                step += [strings: [String.valueOf(((ConstantExpression) text).value)], values: []]
            } else {
                step += [strings: [], values: [text?.text]]
            }
            sh << step
        }
        if (name == 'build' && args && args[0] instanceof MapExpression) {
            Map<String, String> arguments = [:]
            ((MapExpression) args[0]).mapEntryExpressions.each {
                arguments[it.keyExpression.text] = it.valueExpression.text
            }
            builds << [path: new ArrayList(path), arguments: arguments]
        }
        if (label != null) path.add(label)
        super.visitMethodCallExpression(call)
        if (label != null) path.remove(path.size() - 1)
    }
}

Map compilePipeline(String name, String script) {
    CompilationUnit unit = new CompilationUnit(new CompilerConfiguration())
    unit.addSource(name.replaceAll(/[^A-Za-z0-9_]/, '_') + '.groovy', script)
    try {
        unit.compile(Phases.CLASS_GENERATION)
    } catch (CompilationFailedException e) {
        return [script: script, compileError: e.message, sh: [], builds: [], stages: []]
    }
    ShVisitor visitor = new ShVisitor()
    // After class generation the script's statements live in its run() method.
    unit.AST.modules[0].scriptClassDummy.getMethods('run')*.code*.visit(visitor)
    [script: script, compileError: null, sh: visitor.sh, builds: visitor.builds, stages: visitor.stages]
}

List<String> scripts = (List<String>) new JsonSlurper().parse(new File(args[0]), 'UTF-8')
List<Map> errors = []
RecordingJobManagement jm = new RecordingJobManagement(new PrintStream(new ByteArrayOutputStream()))
scripts.eachWithIndex { String text, int i ->
    try {
        new DslScriptLoader(jm).runScript(text)
    } catch (Throwable e) {
        errors << [index: i, message: e.toString()]
    }
}

List<Map> jobs = jm.savedConfigs.collect { String name, String xml ->
    def root = new XmlSlurper().parseText(xml)
    Map pipeline = null
    if (root.name() == 'flow-definition') {
        pipeline = compilePipeline(name, root.definition.script.text())
    }
    [name: name, xml: xml, pipeline: pipeline]
}

println JsonOutput.toJson([jobs: jobs, errors: errors])
