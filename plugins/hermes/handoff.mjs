import { truncate } from "./prompt.mjs";

/*
 * The agent's reply as an observation for the core
 * (dispatch.handoff.enabled). Decided with this destination entry's
 * profile, then routed: a Matrix reply destination to post it, or
 * back to this destination for another attempt in the same session.
 *
 * data.hermes keeps what both need: the request (its observation,
 * source, message and data, e.g. a Matrix room and event id), the
 * reply, run, session and scope, and how many attempts were made.
 */
export function replyObservation(hermes, output, { scope, result }) {
  const request =
    output.payload.observation.payload;

  const previous =
    request.type === hermes.dispatch.handoff.type
      ? request.data?.hermes ?? null
      : null;

  // A re-prompt answers the original request, not the reply.
  const original =
    previous?.request ?? {
      observationId: request.id,
      source: request.source,
      type: request.type,
      title: request.title,
      message: request.message,
      data: request.data ?? {},
      context: request.facts?.context ?? []
    };

  const reply =
    truncate(result.output, hermes.dispatch.handoff.maxReplyLength);

  const facts = {};

  if (hermes.dispatch.handoff.minimumDecision) {
    facts.minimum_decision = hermes.dispatch.handoff.minimumDecision;
  }

  return {
    version: "1",
    kind: "observation",
    payload: {
      id: `hermes:${hermes.name}:reply:${original.observationId}:${result.runId}`,
      source: {
        type: "hermes",
        name: hermes.name
      },
      type: hermes.dispatch.handoff.type,
      state: "completed",
      timestamp: new Date().toISOString(),
      title: truncate(`Reply to: ${original.title}`, 200),
      message: reply || "(empty reply)",
      facts,
      data: {
        hermes: {
          scope,
          runId: result.runId,
          sessionId: result.sessionId,
          attempt: (previous?.attempt ?? 0) + 1,
          reply,
          request: original
        }
      }
    }
  };
}
