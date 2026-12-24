// The core module's handlers (Agent Runtime REQ-06). A side's `handler` names
// one of these by its key; the module's definition file exports the record as
// `handlers`, beside `agents` and `prompts`.
import { defineHandler } from './define.ts';

// The name every migrated agent's working side carries.
export const HARNESS_TURN = 'harness_turn';

export const handlers = {
  // Runs the agent's prompt as one harness turn through the binding's launch.
  // The runtime hands the handler a step whose `execution` launches the turn.
  [HARNESS_TURN]: defineHandler({
    description: "Runs the agent's prompt as one harness turn.",
    async execute(state: any) {
      await state.execution.runHarnessTurn();
    },
  }),
};
