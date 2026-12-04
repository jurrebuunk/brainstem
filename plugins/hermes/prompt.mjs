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

  if (observation.source?.type === "hermes" && observation.data?.hermes?.request) {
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

  if (hermes.prompt.title && observation.title) {
    lines.push(observation.title, "");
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

  const title =
    hermes.queue.title
      ? fillTemplate(hermes.queue.title, observation)
      : observation.title;

  return {
    title: truncate(title, 200),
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

/*
 * "{source.name}#{data.number}: {title}": each {path} is a dotted path
 * into the observation payload; a missing value becomes "".
 */
export function fillTemplate(template, payload) {
  return template.replace(/\{([\w.]+)\}/g, (_, path) => {
    const value =
      path.split(".").reduce((node, key) => node?.[key], payload);

    return value === undefined || value === null ? "" : String(value);
  });
}
