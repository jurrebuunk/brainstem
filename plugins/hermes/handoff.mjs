import { truncate } from "./prompt.mjs";

const SEGMENTER =
  new Intl.Segmenter(undefined, { granularity: "grapheme" });

/*
 * The emoji, when the text is exactly one emoji (one grapheme: flags,
 * skin tones, ZWJ sequences and keycaps included), else null.
 */
export function singleEmoji(text) {
  const value =
    String(text ?? "").trim();

  if (!value || value.length > 64 || [...SEGMENTER.segment(value)].length !== 1) {
    return null;
  }

  return /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(value)
    ? value
    : null;
}

const DECISION_LINE =
  /^\s*\**decision\**\s*:\s*\**\s*([a-z]+)\s*\**\s*(?:\n|$)/i;

/*
 * dispatch.handoff.decisions: the answer's first line may be
 * "decision: <one of them>". Returns that decision (null when the
 * line is missing or names another one, so the minimumDecision floor
 * applies) and the answer without the line.
 */
export function chosenDecision(hermes, output) {
  const text =
    String(output ?? "");

  const allowed =
    hermes.dispatch.handoff.decisions;

  const match =
    allowed ? DECISION_LINE.exec(text) : null;

  if (!match) {
    return { decision: null, text: text.trim() };
  }

  const decision =
    match[1].toLowerCase();

  return {
    decision: allowed.includes(decision) ? decision : null,
    text: text.slice(match[0].length).trim()
  };
}

/*
 * The agent's reply as an observation for the core
 * (dispatch.handoff.enabled). Its type tells what the agent chose: a
 * written reply (dispatch.handoff.type, agent_reply) or a reaction,
 * when the whole answer is one emoji (reactionType, agent_reaction).
 * Decided with this destination entry's profile, then routed by type:
 * a Matrix message or reaction, or back to this destination for
 * another attempt in the same session.
 *
 * data.hermes keeps what those need: the request (its observation,
 * source, message and data, e.g. a Matrix room and event id), the
 * reply (and the emoji for a reaction), run, session and scope, and
 * how many attempts were made.
 */
export function replyObservation(hermes, output, { scope, result }) {
  const request =
    output.payload.observation.payload;

  const previous =
    request.source?.type === "hermes" && request.data?.hermes?.request
      ? request.data.hermes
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

  // The agent's own decision line, when it may choose one.
  const chosen =
    chosenDecision(hermes, result.output);

  const reply =
    truncate(chosen.text, hermes.dispatch.handoff.maxReplyLength);

  // The agent chose to react: its whole answer is one emoji.
  const reaction =
    hermes.dispatch.handoff.reactionType ? singleEmoji(reply) : null;

  const facts = {};

  if (chosen.decision ?? hermes.dispatch.handoff.minimumDecision) {
    facts.minimum_decision = chosen.decision ?? hermes.dispatch.handoff.minimumDecision;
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
      type: reaction ? hermes.dispatch.handoff.reactionType : hermes.dispatch.handoff.type,
      state: "completed",
      timestamp: new Date().toISOString(),
      title: truncate(`${reaction ? "Reaction" : "Reply"} to: ${original.title}`, 200),
      message: reply || "(empty reply)",
      facts,
      data: {
        hermes: {
          scope,
          runId: result.runId,
          sessionId: result.sessionId,
          attempt: (previous?.attempt ?? 0) + 1,
          reply,
          reaction,
          decision: chosen.decision,
          request: original
        }
      }
    }
  };
}
