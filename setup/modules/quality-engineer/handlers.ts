// The Quality Engineer module's handlers (Quality Engineer REQ-07; Agent
// Runtime REQ-06). The agent's working side names `qe_turn`, which resolves
// in this module's own `handlers` record, exported from definitions.ts beside
// `agents` and `prompts`.
import { defineHandler } from '../core/define.ts';

// The name the working side carries.
export const QE_TURN = 'qe_turn';

// The thread values qe-report sets when it accepts a report (tools/qe-report):
// the report itself, then the overall verdict.
const REPORT_KEY = 'qe-report';
const VERDICT_KEY = 'qe-verdict';

export const handlers = {
  // Runs the agent's prompt as one harness turn, as the core module's
  // `harness_turn` does, then reads the verdict. A turn that ended without an
  // accepted report fails the step, so a missing verdict is never read as a
  // pass; the runtime reports the work item failed, as for any failed turn.
  // A turn that itself failed or was cancelled keeps its own outcome.
  //
  // Only a verdict recorded during this turn counts: before the turn starts,
  // the thread's old verdict and then its old report are deleted, so a second
  // turn on the same thread never passes on the first turn's verdict. The
  // verdict goes first, so a stop between the two deletes leaves no verdict
  // standing beside a missing report.
  [QE_TURN]: defineHandler({
    description: "Runs the agent's prompt as one harness turn, then fails the step unless qe-report accepted a verdict during that turn.",
    async execute(state: any) {
      await state.setValue(VERDICT_KEY, null);
      await state.setValue(REPORT_KEY, null);
      const turn = await state.execution.runHarnessTurn();
      if (turn && turn.outcome !== 'completed') return;
      const verdict = await state.getValue(VERDICT_KEY);
      if (verdict === null || verdict === undefined) throw new Error('no verdict was given');
    },
  }),
};
