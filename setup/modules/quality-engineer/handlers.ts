// The Quality Engineer module's handlers (Quality Engineer REQ-07; Agent
// Runtime REQ-06). The agent's working side names `qe_turn`, which resolves
// in this module's own `handlers` record, exported from definitions.ts beside
// `agents` and `prompts`.
import { defineHandler } from '../core/define.ts';

// The name the working side carries.
export const QE_TURN = 'qe_turn';

// The thread value qe-report sets to the overall verdict when it accepts a
// report (tools/qe-report).
const VERDICT_KEY = 'qe-verdict';

export const handlers = {
  // Runs the agent's prompt as one harness turn, as the core module's
  // `harness_turn` does, then reads the verdict. A turn that ended without an
  // accepted report fails the step, so a missing verdict is never read as a
  // pass; the runtime reports the work item failed, as for any failed turn.
  // A turn that itself failed or was cancelled keeps its own outcome.
  [QE_TURN]: defineHandler({
    description: "Runs the agent's prompt as one harness turn, then fails the step unless qe-report accepted a verdict.",
    async execute(state: any) {
      const turn = await state.execution.runHarnessTurn();
      if (turn && turn.outcome !== 'completed') return;
      const verdict = await state.getValue(VERDICT_KEY);
      if (verdict === null || verdict === undefined) throw new Error('no verdict was given');
    },
  }),
};
