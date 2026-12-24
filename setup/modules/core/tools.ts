// The script tools the core module declares (Coding-Agent Tool Suite REQ-03).
// A script tool is a command a session runs through the shell, from the
// session's PATH; the binding's tool table maps it to no harness tool.
export interface ScriptTool {
  name: string;
  description: string;
  script: string;
}

export const scriptTools: ScriptTool[] = [
  {
    name: 'a2a-submit',
    description:
      'Submits to the gateway: every gateway operation (comment, progress, input-required, auth-required, reassign, create-subtask, create-work-item, add-artifact-link, create-link, create-person-task, record-decision, update-open-decision, completed, failed, canceled, rejected), one operation per call, its fields given as flags.',
    script: 'setup/commons/tools/a2a-submit.js',
  },
  {
    name: 'request-artifact',
    description: 'Asks the librarian for one artifact by id and waits for it.',
    script: 'setup/commons/tools/request-artifact.js',
  },
  {
    name: 'thread-state',
    description: "Reads or writes this thread's durable key-value store: `thread-state.js get <key>` prints the value (a string as it is, anything else as JSON, null when unset); `thread-state.js set <key> <value>` stores the value, parsed as JSON when it is JSON and as a string otherwise; a null value deletes the key.",
    script: 'setup/commons/tools/thread-state.js',
  },
];
