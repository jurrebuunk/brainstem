const LABEL = "Matrix message destination";

const FORMATS = ["markdown", "text"];

const AS = ["auto", "message", "reaction"];

/*
 * The `message` destination: post a chat message.
 *
 *   roomId   the room to post in when the observation has no Matrix
 *            message to answer (optional: without it, those deliveries
 *            are skipped)
 *   reply    answer the originating message (default true)
 *   thread   stay in the originating thread (default true)
 *   format   "markdown" (default) or "text"
   *   as       "message": always a chat message; "reaction": the text, one
 *            emoji, as a reaction on the originating message; "auto"
 *            (default): a reaction when the text is exactly one emoji
 *            and there is a message to react to, else a message
 *   text     field to post: "auto" (default: an agent's reply, else the
 *            observation message) or a dotted path into the observation
 *            payload, e.g. "data.summary"
 */
export function normalizeConfig(config) {
  const homeserver =
    normalizeHomeserver(config.homeserver, LABEL);

  const token =
    resolveToken(config);

  if (!token) {
    throw new Error(
      `${LABEL} requires accessToken, tokenEnv, or token.env`
    );
  }

  if (
    config.roomId !== undefined &&
    (typeof config.roomId !== "string" || !config.roomId.startsWith("!"))
  ) {
    throw new Error(
      `${LABEL} config.roomId must be a Matrix room id starting with '!'`
    );
  }

  const format =
    config.format ?? "markdown";

  if (!FORMATS.includes(format)) {
    throw new Error(
      `${LABEL} config.format must be ${FORMATS.map(value => `'${value}'`).join(" or ")}`
    );
  }

  const as =
    config.as ?? "auto";

  if (!AS.includes(as)) {
    throw new Error(
      `${LABEL} config.as must be one of ${AS.join(", ")}`
    );
  }

  const text =
    config.text ?? "auto";

  if (typeof text !== "string" || text.length === 0) {
    throw new Error(
      `${LABEL} config.text must be "auto" or a dotted path`
    );
  }

  return {
    homeserver,
    token,
    roomId: config.roomId ?? null,
    reply: config.reply !== false,
    thread: config.thread !== false,
    as,
    format,
    text,
    retry: normalizeRetry(config.retry ?? {})
  };
}

function normalizeRetry(config) {
  const retry = {
    attempts: config.attempts ?? 3,
    minDelayMs: config.minDelayMs ?? 1_000,
    maxDelayMs: config.maxDelayMs ?? 30_000,
    factor: config.factor ?? 2
  };

  if (retry.attempts < 1) {
    throw new Error(
      "Matrix retry.attempts must be at least 1"
    );
  }

  if (
    retry.minDelayMs < 0 ||
    retry.maxDelayMs < retry.minDelayMs ||
    retry.factor < 1
  ) {
    throw new Error(
      "Matrix retry config must use non-negative delays and factor >= 1"
    );
  }

  return retry;
}

export function normalizeHomeserver(
  value,
  label = "Matrix destination"
) {
  const homeserver =
    required(value, "homeserver", label)
      .replace(/\/$/, "");

  validateUrl(homeserver, "homeserver", label);

  return homeserver;
}

export function resolveToken(config) {
  if (typeof config.accessToken === "string") {
    return config.accessToken;
  }

  if (typeof config.token === "string") {
    return config.token;
  }

  if (
    config.token &&
    typeof config.token === "object" &&
    typeof config.token.env === "string"
  ) {
    return process.env[config.token.env];
  }

  if (config.tokenEnv) {
    return process.env[config.tokenEnv];
  }

  return process.env.MATRIX_ACCESS_TOKEN;
}

function required(value, name, label = "Matrix destination") {
  if (
    typeof value !== "string" ||
    value.length === 0
  ) {
    throw new Error(
      `${label} requires config.${name}`
    );
  }

  return value;
}

function validateUrl(value, name, label) {
  try {
    new URL(value);
  }
  catch {
    throw new Error(
      `${label} config.${name} must be a valid URL`
    );
  }
}
