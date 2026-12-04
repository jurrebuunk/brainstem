const LABEL = "Hermes destination";

const SCOPES = ["input", "source", "global"];

const QUEUE_VIA = ["intake", "agent"];

const ON_TIMEOUT = ["stop", "keep"];

const DECISIONS = ["ignore", "queue", "dispatch", "escalate"];

const ACTIONS = ["kanban", "run", "skip"];

export function normalizeConfig(config) {
  const url =
    normalizeUrl(config.url, "url");

  const token =
    resolveSecret(config, "token", "HERMES_API_TOKEN");

  if (!token) {
    throw new Error(
      `${LABEL} requires token, tokenEnv, or token.env (the agent's API_SERVER_KEY)`
    );
  }

  const queue =
    normalizeQueue(config.queue ?? {});

  return {
    url,
    token,
    name: optionalString(config.name, "name") ?? new URL(url).hostname.split(".")[0],
    model: optionalString(config.model, "model"),
    requestTimeoutMs: positiveInteger(config.requestTimeoutMs ?? 30_000, "requestTimeoutMs"),
    actions: normalizeActions(config.actions ?? {}),
    queue,
    dispatch: normalizeDispatch(config.dispatch ?? {}),
    session: normalizeSession(config.session ?? {}),
    prompt: normalizePrompt(config.prompt ?? {})
  };
}

/*
 * Which decision does what: queue -> kanban task, dispatch and
 * escalate -> a run watched until done.
 */
function normalizeActions(actions) {
  const result = {
    ignore: "skip",
    queue: "kanban",
    dispatch: "run",
    escalate: "run",
    ...actions
  };

  for (const [decision, action] of Object.entries(result)) {
    if (!DECISIONS.includes(decision) || !ACTIONS.includes(action)) {
      throw new Error(
        `${LABEL} config.actions.${decision} must be one of ${ACTIONS.join(", ")}`
      );
    }
  }

  return result;
}

function normalizeQueue(queue) {
  const via =
    queue.via ?? "intake";

  if (!QUEUE_VIA.includes(via)) {
    throw new Error(
      `${LABEL} config.queue.via must be ${QUEUE_VIA.map(value => `'${value}'`).join(" or ")}`
    );
  }

  const result = {
    via,
    tenant: optionalString(queue.tenant, "queue.tenant") ?? "brainstem",
    assignee: optionalString(queue.assignee, "queue.assignee"),
    priority: integer(queue.priority ?? 0, "queue.priority"),
    triage: queue.triage === true,
    title: optionalString(queue.title, "queue.title"),
    skills: stringList(queue.skills, "queue.skills"),
    maxRuntimeSeconds:
      queue.maxRuntimeSeconds === undefined
        ? null
        : positiveInteger(queue.maxRuntimeSeconds, "queue.maxRuntimeSeconds")
  };

  if (via === "intake") {
    result.intakeUrl = normalizeUrl(queue.intakeUrl, "queue.intakeUrl");
    result.intakeToken = resolveSecret(queue, "intakeToken", null);

    if (!result.intakeToken) {
      throw new Error(
        `${LABEL} config.queue requires intakeToken, intakeTokenEnv, or intakeToken.env when via is 'intake'`
      );
    }
  }

  return result;
}

function normalizeDispatch(dispatch) {
  const onTimeout =
    dispatch.onTimeout ?? "stop";

  if (!ON_TIMEOUT.includes(onTimeout)) {
    throw new Error(
      `${LABEL} config.dispatch.onTimeout must be ${ON_TIMEOUT.map(value => `'${value}'`).join(" or ")}`
    );
  }

  const handoff =
    dispatch.handoff ?? {};

  return {
    timeoutMs: positiveInteger(dispatch.timeoutMs ?? 30 * 60_000, "dispatch.timeoutMs"),
    pollIntervalMs: positiveInteger(dispatch.pollIntervalMs ?? 3_000, "dispatch.pollIntervalMs"),
    onTimeout,
    handoff: {
      enabled: handoff.enabled === true,
      type: optionalString(handoff.type, "dispatch.handoff.type") ?? "agent_reply",
      // A reply that is exactly one emoji is handed back with this
      // type instead, so the core can route it (e.g. to a Matrix
      // reaction). false: always `type`.
      reactionType:
        handoff.reactionType === false || handoff.reactionType === null
          ? null
          : optionalString(handoff.reactionType, "dispatch.handoff.reactionType") ?? "agent_reaction",
      minimumDecision: decision(handoff.minimumDecision, "dispatch.handoff.minimumDecision"),
      // The agent picks the decision: its answer starts with a line
      // "decision: <one of these>", which the core then applies.
      decisions: decisionList(handoff.decisions, "dispatch.handoff.decisions"),
      maxReplyLength: positiveInteger(handoff.maxReplyLength ?? 8_000, "dispatch.handoff.maxReplyLength")
    }
  };
}

/*
 * scope:    which deliveries share a session: "input" (default; one
 *           per input entry, e.g. one Matrix DM), "source" (per
 *           observation source) or "global".
 * rotate:   { at: "04:00", timeZone } a new session every day at that
 *           local time, or { everyMs }, or false (never).
 * maxTurns: start a new session early after this many runs.
 * memoryKey: X-Hermes-Session-Key template ({scope}); Hermes keeps
 *           long-term memory per key, across sessions.
 */
function normalizeSession(session) {
  const scope =
    session.scope ?? "input";

  if (!SCOPES.includes(scope)) {
    throw new Error(
      `${LABEL} config.session.scope must be one of ${SCOPES.join(", ")}`
    );
  }

  return {
    scope,
    rotate: normalizeRotate(session.rotate ?? { at: "04:00", timeZone: "UTC" }),
    maxTurns:
      session.maxTurns === undefined || session.maxTurns === null
        ? null
        : positiveInteger(session.maxTurns, "session.maxTurns"),
    memoryKey:
      session.memoryKey === undefined
        ? "brainstem:{scope}"
        : session.memoryKey === null || session.memoryKey === false
          ? null
          : optionalString(session.memoryKey, "session.memoryKey")
  };
}

function normalizeRotate(rotate) {
  if (rotate === false || rotate === null) {
    return null;
  }

  if (typeof rotate !== "object" || Array.isArray(rotate)) {
    throw new Error(
      `${LABEL} config.session.rotate must be { at, timeZone }, { everyMs } or false`
    );
  }

  if (rotate.everyMs !== undefined) {
    return {
      everyMs: positiveInteger(rotate.everyMs, "session.rotate.everyMs")
    };
  }

  const at =
    rotate.at ?? "04:00";

  const match =
    /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);

  if (!match) {
    throw new Error(
      `${LABEL} config.session.rotate.at must be HH:MM`
    );
  }

  const timeZone =
    rotate.timeZone ?? "UTC";

  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
  }
  catch {
    throw new Error(
      `${LABEL} config.session.rotate.timeZone '${timeZone}' is not a known time zone`
    );
  }

  return {
    atMinutes: Number(match[1]) * 60 + Number(match[2]),
    timeZone
  };
}

/*
 * prompt.context:   include facts.context (earlier messages) in the
 *                   prompt (default true).
 * prompt.system:    instructions added to the agent's system prompt
 *                   for every run (Hermes `instructions`: not stored
 *                   in the session), e.g. how its reply is delivered.
 * prompt.title:     true puts the observation title above its message
 *                   (an issue title above its body).
 * prompt.template:  function(output) -> string, for file configs.
 */
function normalizePrompt(prompt) {
  if (
    prompt.template !== undefined &&
    typeof prompt.template !== "function"
  ) {
    throw new Error(
      `${LABEL} config.prompt.template must be a function`
    );
  }

  return {
    context: prompt.context !== false,
    title: prompt.title === true,
    system: optionalString(prompt.system, "prompt.system"),
    instructions: optionalString(prompt.instructions, "prompt.instructions"),
    template: prompt.template ?? null
  };
}

function resolveSecret(config, name, fallbackEnv) {
  const value =
    config[name];

  if (typeof value === "string" && value.length > 0) {
    return value;
  }

  if (
    value &&
    typeof value === "object" &&
    typeof value.env === "string"
  ) {
    return process.env[value.env];
  }

  const envName =
    config[`${name}Env`];

  if (typeof envName === "string") {
    return process.env[envName];
  }

  return fallbackEnv ? process.env[fallbackEnv] : undefined;
}

function normalizeUrl(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `${LABEL} requires config.${name}`
    );
  }

  try {
    new URL(value);
  }
  catch {
    throw new Error(
      `${LABEL} config.${name} must be a valid URL`
    );
  }

  return value.replace(/\/+$/, "");
}

function decisionList(value, name) {
  if (value === undefined || value === null) {
    return null;
  }

  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      `${LABEL} config.${name} must be a non-empty list of decisions`
    );
  }

  return value.map((entry, index) => decision(entry, `${name}[${index}]`));
}

function decision(value, name) {
  if (value === undefined || value === null) {
    return null;
  }

  if (!DECISIONS.includes(value)) {
    throw new Error(
      `${LABEL} config.${name} must be one of ${DECISIONS.join(", ")}`
    );
  }

  return value;
}

function optionalString(value, name) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `${LABEL} config.${name} must be a non-empty string`
    );
  }

  return value;
}

function stringList(value, name) {
  if (value === undefined || value === null) {
    return null;
  }

  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
    throw new Error(
      `${LABEL} config.${name} must be an array of strings`
    );
  }

  return value;
}

function integer(value, name) {
  if (!Number.isInteger(value)) {
    throw new Error(
      `${LABEL} config.${name} must be an integer`
    );
  }

  return value;
}

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `${LABEL} config.${name} must be an integer >= 1`
    );
  }

  return value;
}
