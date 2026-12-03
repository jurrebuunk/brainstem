/*
 * The message sent to the agent for one delivery.
 */
export function promptFor(hermes, output) {
  if (hermes.prompt.template) {
    return String(hermes.prompt.template(output));
  }

  const observation =
    output.payload.observation.payload;

  const decision =
    output.payload.decision.payload;

  if (observation.type === hermes.dispatch.handoff.type && observation.data?.hermes) {
    return repromptFor(observation);
  }

  const lines = [];

  if (hermes.prompt.instructions) {
    lines.push(hermes.prompt.instructions, "");
  }

  const context =
    hermes.prompt.context && Array.isArray(observation.facts?.context)
      ? observation.facts.context
      : [];

  if (context.length > 0) {
    lines.push(
      "Earlier messages:",
      ...context.map(entry => `${entry.senderName ?? entry.sender ?? "?"}: ${entry.body ?? ""}`),
      "",
      "New message:"
    );
  }

  lines.push(
    observation.message,
    "",
    `(via Brainstem: ${observation.source.type}/${observation.source.name}, ${observation.type}, decided ${decision.decision}${decision.route ? `, route ${decision.route}` : ""}${observation.data?.url ? `, ${observation.data.url}` : ""})`
  );

  return lines.join("\n");
}

/*
 * A reply the core sent back (handoff decided for this destination
 * again): ask the agent to improve it in the same session.
 */
function repromptFor(observation) {
  const { request, reply } =
    observation.data.hermes;

  return [
    "Brainstem reviewed your previous reply and sent it back for another attempt.",
    "",
    "Original request:",
    request?.message ?? "(unknown)",
    "",
    "Your reply:",
    reply ?? observation.message,
    "",
    "Improve or complete your answer."
  ].join("\n");
}

/*
 * A kanban task for one delivery: title and body.
 */
export function taskFor(hermes, output) {
  const observation =
    output.payload.observation.payload;

  return {
    title: truncate(observation.title, 200),
    body: promptFor(hermes, output)
  };
}

export function truncate(text, maxLength) {
  const value =
    String(text ?? "");

  return value.length <= maxLength
    ? value
    : `${value.slice(0, maxLength - 1)}…`;
}
