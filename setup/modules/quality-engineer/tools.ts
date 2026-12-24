// The script tool the Quality Engineer module declares (Quality Engineer
// REQ-05). A script tool is a command a session runs through the shell, from
// the session's PATH; the binding's tool table maps it to no harness tool.
import type { ScriptTool } from '../core/tools.ts';

export const scriptTools: ScriptTool[] = [
  {
    name: 'qe-report',
    description:
      "Submits the verification report: a JSON list with one entry per acceptance criterion, each with `criterion`, `verdict` (pass, fail, ambiguous or unverifiable) and `proof`, or `readings` for an ambiguous one. It reads the criteria from the work item itself, refuses a malformed report and publishes nothing, and otherwise posts one comment whose first line is the derived overall verdict and records that verdict on the thread.",
    script: 'setup/modules/quality-engineer/tools/qe-report',
  },
];
