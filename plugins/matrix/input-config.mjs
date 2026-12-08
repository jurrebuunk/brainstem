import { normalizeHomeserver, resolveToken } from "./config.mjs";

const LABEL = "Matrix input";

const CONTEXT_MODES = [
  "decision",
  "output"
];

const DECISIONS = [
  "ignore",
  "queue",
  "dispatch",
  "escalate"
];

export function normalizeInputConfig(config) {
  const homeserver =
    normalizeHomeserver(config.homeserver, LABEL);

  const token =
    resolveToken(config);

  if (!token) {
    throw new Error(
      "Matrix input requires accessToken, tokenEnv, or token.env"
    );
  }

  const rooms =
    normalizeRooms(config.rooms ?? []);

  const dms =
    normalizeDms(config.dms ?? []);

  if (
    rooms.length === 0 &&
    dms !== true &&
    dms.length === 0
  ) {
    throw new Error(
      "Matrix input requires config.rooms or config.dms"
    );
  }

  const maxMessages =
    config.maxMessages ?? 20;

  const maxBodyLength =
    config.maxBodyLength ?? 2000;

  const pageSize =
    config.pageSize ?? 50;

  const maxPages =
    config.maxPages ?? 10;

  const timeoutMs =
    config.timeoutMs ?? 10_000;

  validatePositiveInteger(maxMessages, "maxMessages");
  validatePositiveInteger(maxBodyLength, "maxBodyLength");
  validatePositiveInteger(pageSize, "pageSize");
  validatePositiveInteger(maxPages, "maxPages");
  validatePositiveInteger(timeoutMs, "timeoutMs");

  const msgtypes =
    config.msgtypes ?? ["m.text", "m.emote"];

  if (
    !Array.isArray(msgtypes) ||
    msgtypes.some(type => typeof type !== "string")
  ) {
    throw new Error(
      "Matrix input config.msgtypes must be an array of msgtype strings"
    );
  }

  if (
    config.reactions !== undefined &&
    typeof config.reactions !== "boolean"
  ) {
    throw new Error(
      "Matrix input config.reactions must be true or false"
    );
  }

  const markRead =
    normalizeMarkRead(config.markRead);

  return {
    homeserver,
    token,
    rooms,
    dms,
    senders: normalizeSenders(config.senders ?? {}),
    ignoreOwnMessages: config.ignoreOwnMessages ?? true,
    msgtypes,
    reactions: config.reactions ?? false,
    context: normalizeContext(config.context ?? {}),
    startFromNow: config.startFromNow ?? true,
    markRead,
    maxMessages,
    maxBodyLength,
    pageSize,
    maxPages,
    timeoutMs,
    minimumDecision: normalizeMinimumDecision(config.minimumDecision)
  };
}

/*
 * markRead: false (default) sends no read receipts.
 * markRead: true or "public" sends m.read: everyone in the room
 * sees that the account read up to there.
 * markRead: "private" sends m.read.private: only the account's own
 * clients clear their unread count.
 *
 * Normalized to the receipt type, or null.
 */
function normalizeMarkRead(value) {
  if (value === undefined || value === null || value === false) {
    return null;
  }

  if (value === true || value === "public") {
    return "m.read";
  }

  if (value === "private") {
    return "m.read.private";
  }

  throw new Error(
    "Matrix input config.markRead must be true, false, \"public\" or \"private\""
  );
}

/*
 * minimumDecision: "dispatch"
 * minimumDecision: { decision: "dispatch", except: ["ok", "thanks"] }
 *
 * Messages that are only one of the `except` phrases get no floor,
 * so the core decides on them alone. Phrases match the whole message,
 * ignoring case, punctuation and emoji ("Thanks!" is "thanks").
 */
function normalizeMinimumDecision(value) {
  if (value === undefined || value === null) {
    return null;
  }

  const { decision, except = [] } =
    typeof value === "string"
      ? { decision: value }
      : value;

  if (!DECISIONS.includes(decision)) {
    throw new Error(
      `Matrix input config.minimumDecision must be one of ${DECISIONS.join(", ")}, or { decision, except }`
    );
  }

  if (
    !Array.isArray(except) ||
    except.some(phrase => typeof phrase !== "string")
  ) {
    throw new Error(
      "Matrix input config.minimumDecision.except must be an array of phrases"
    );
  }

  return {
    decision,
    except: new Set(
      except
        .map(normalizePhrase)
        .filter(Boolean)
    )
  };
}

function normalizePhrase(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/*
 * The floor for one message body, or null.
 */
export function minimumDecisionFor(minimumDecision, body) {
  if (
    !minimumDecision ||
    minimumDecision.except.has(normalizePhrase(body))
  ) {
    return null;
  }

  return minimumDecision.decision;
}

function normalizeRooms(rooms) {
  if (
    !Array.isArray(rooms) ||
    rooms.some(room =>
      typeof room !== "string" ||
      !/^[!#]/.test(room)
    )
  ) {
    throw new Error(
      "Matrix input config.rooms must be an array of room ids ('!...') or aliases ('#...')"
    );
  }

  return rooms;
}

/*
 * dms: true          every direct-message room the account is in
 * dms: ["@a:b", ...] the direct-message rooms with these users
 */
function normalizeDms(dms) {
  if (dms === true) {
    return true;
  }

  if (dms === false) {
    return [];
  }

  if (
    !Array.isArray(dms) ||
    dms.some(user => !isUserId(user))
  ) {
    throw new Error(
      "Matrix input config.dms must be true or an array of user ids ('@user:server')"
    );
  }

  return dms;
}

/*
 * senders.allow: emit only messages from these users
 * senders.deny:  never emit messages from these users
 *
 * Entries are user ids; '*' matches any run of characters, so
 * '*:buunk.org' is everyone on buunk.org. deny wins over allow.
 */
function normalizeSenders(senders) {
  if (
    !senders ||
    typeof senders !== "object" ||
    Array.isArray(senders)
  ) {
    throw new Error(
      "Matrix input config.senders must be an object with allow and/or deny"
    );
  }

  return {
    allow: senderPatterns(senders.allow, "allow"),
    deny: senderPatterns(senders.deny, "deny") ?? []
  };
}

function senderPatterns(list, name) {
  if (list === undefined) {
    return null;
  }

  if (
    !Array.isArray(list) ||
    list.some(entry =>
      typeof entry !== "string" ||
      entry.length === 0
    )
  ) {
    throw new Error(
      `Matrix input config.senders.${name} must be an array of user ids or patterns`
    );
  }

  return list.map(senderPattern);
}

function senderPattern(entry) {
  const source = entry
    .split("*")
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");

  return new RegExp(`^${source}$`);
}

/*
 * context: 5 is short for { messages: 5 }.
 *
 * mode "decision": the earlier messages are part of the observation
 * message, so the decision sees them, and are in facts.context for
 * destinations.
 * mode "output": only in facts.context, which the decision does not
 * read; destinations still get them.
 */
function normalizeContext(context) {
  if (typeof context === "number") {
    context = { messages: context };
  }

  if (
    !context ||
    typeof context !== "object" ||
    Array.isArray(context)
  ) {
    throw new Error(
      "Matrix input config.context must be a number or { messages, mode }"
    );
  }

  const messages =
    context.messages ?? 0;

  if (
    !Number.isInteger(messages) ||
    messages < 0
  ) {
    throw new Error(
      "Matrix input config.context.messages must be an integer >= 0"
    );
  }

  const mode =
    context.mode ?? "decision";

  if (!CONTEXT_MODES.includes(mode)) {
    throw new Error(
      `Matrix input config.context.mode must be ${CONTEXT_MODES.map(value => `'${value}'`).join(" or ")}`
    );
  }

  return {
    messages,
    mode
  };
}

export function senderAllowed(senders, userId) {
  if (senders.deny.some(pattern => pattern.test(userId))) {
    return false;
  }

  return senders.allow === null ||
    senders.allow.some(pattern => pattern.test(userId));
}

function isUserId(value) {
  return typeof value === "string" &&
    /^@[^:]+:.+$/.test(value);
}

function validatePositiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `Matrix input config.${name} must be an integer >= 1`
    );
  }
}
