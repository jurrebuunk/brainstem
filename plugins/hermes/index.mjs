import { defineDestinationPlugin } from "@brainstem-dev/sdk";

import { normalizeConfig } from "./config.mjs";
import { replyObservation } from "./handoff.mjs";
import { promptFor } from "./prompt.mjs";
import { queueTask } from "./queue.mjs";
import { runAgent } from "./run.mjs";
import { sessionScope } from "./session.mjs";

/*
 * Brainstem decisions to a Hermes agent (docs/plugins/hermes.md):
 *
 *   queue            a task on the agent's kanban board
 *   dispatch, escalate
 *                    a run in the agent's session for this input,
 *                    watched until done; optionally the reply goes
 *                    back to the core (dispatch.handoff)
 */
export default defineDestinationPlugin({
  apiVersion: "brainstem.destination/v2",
  name: "@brainstem/hermes",

  destinations: {
    default: {
      async handle(ctx, output) {
        const hermes =
          normalizeConfig(ctx.config);

        const decision =
          output.payload.decision.payload.decision;

        const action =
          hermes.actions[decision] ?? "skip";

        const observationId =
          output.payload.observation.payload.id;

        if (action === "skip") {
          ctx.logger.debug?.("hermes: nothing to do for this decision", { observationId, decision });
          return;
        }

        if (action === "kanban") {
          await queueTask(ctx, hermes, output);
          return;
        }

        const scope =
          sessionScope(hermes, output);

        const result =
          await runAgent(ctx, hermes, {
            input: promptFor(hermes, output),
            scope
          });

        ctx.logger.info?.("hermes run completed", {
          observationId,
          runId: result.runId,
          sessionId: result.sessionId,
          scope,
          replyLength: result.output.length
        });

        if (!hermes.dispatch.handoff.enabled) {
          return;
        }

        if (typeof ctx.emit !== "function") {
          ctx.logger.warn?.("hermes: handoff enabled but this context cannot emit", { observationId });
          return;
        }

        ctx.emit(replyObservation(hermes, output, { scope, result }));
      }
    }
  }
});
