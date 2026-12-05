import { minimumDecisionFor } from "./input-config.mjs";

/*
 * One observation per Matrix message.
 *
 *   title    "Message from <sender> in <room>"
 *   message  "<sender>: <body>", or for a reply
 *            "<sender> (replying to <them>: "<their text>"): <body>",
 *            after the earlier messages when
 *            context.mode is "decision" (the decision reads title,
 *            message and data)
 *   data     the message itself: room, sender, body, ids, link
 *   facts    context: the earlier messages, for destinations (the
 *            decision does not read facts); minimum_decision when
 *            configured and the message isn't one of its exceptions
 */
export function toMessageObservation(ctx, matrix, {
  room,
  label,
  event,
  replyTo = null,
  context,
  members
}) {
  const sender =
    event.sender;

  const senderName =
    members.get(sender) ?? sender;

  const body =
    messageText(event, matrix.maxBodyLength);

  const relation =
    event.content["m.relates_to"] ?? {};

  const replied =
    replyTo ? quoted(replyTo, members, matrix.maxBodyLength) : null;

  const line = replied
    ? `${senderName} (replying to ${replied.senderName}: "${replied.quote}"): ${body}`
    : `${senderName}: ${body}`;

  const contextEntries =
    context.map(entry => contextEntry(entry, members, matrix.maxBodyLength));

  const message =
    matrix.context.mode === "decision" && contextEntries.length > 0
      ? [
          "Earlier messages:",
          ...contextEntries.map(entry => `${entry.senderName}: ${entry.body}`),
          "",
          "New message:",
          line
        ].join("\n")
      : line;

  const facts = {};

  if (matrix.context.messages > 0) {
    facts.context = contextEntries;
  }

  const minimum =
    minimumDecisionFor(matrix.minimumDecision, body);

  if (minimum) {
    facts.minimum_decision = minimum;
  }

  return ctx.observation({
    id: `matrix:${room.roomId}:message:${event.event_id}`,

    source: {
      type: "matrix",
      name: room.roomId
    },

    type: "message",
    state: "new",

    timestamp:
      new Date(event.origin_server_ts).toISOString(),

    title:
      `Message from ${senderName} in ${label}`,

    message,
    facts,

    data: {
      roomId: room.roomId,
      roomName: label,
      direct: room.direct,
      eventId: event.event_id,
      sender,
      senderName,
      msgtype: event.content.msgtype,
      body,
      sentAt: new Date(event.origin_server_ts).toISOString(),
      threadId:
        relation.rel_type === "m.thread"
          ? relation.event_id
          : null,
      inReplyTo:
        relation["m.in_reply_to"]?.event_id ?? null,
      ...(replied ? { replyTo: replied.entry } : {}),
      url:
        `https://matrix.to/#/${encodeURIComponent(room.roomId)}/${encodeURIComponent(event.event_id)}`
    }
  });
}

/*
 * A reaction to one of this account's messages, as a message
 * observation ("<sender> reacted 👍 to <them>: "<their text>"") so
 * the same routes take it. data.eventId is the message reacted to,
 * so an answer goes there; data.reaction has the emoji and the
 * reaction's own event.
 */
export function toReactionObservation(ctx, matrix, {
  room,
  label,
  event,
  target,
  members
}) {
  const sender =
    event.sender;

  const senderName =
    members.get(sender) ?? sender;

  const { key } =
    event.content["m.relates_to"];

  const reacted =
    quoted(target, members, matrix.maxBodyLength);

  const facts = {};

  const minimum =
    minimumDecisionFor(matrix.minimumDecision, key);

  if (minimum) {
    facts.minimum_decision = minimum;
  }

  const targetRelation =
    target.content["m.relates_to"] ?? {};

  return ctx.observation({
    id: `matrix:${room.roomId}:reaction:${event.event_id}`,

    source: {
      type: "matrix",
      name: room.roomId
    },

    type: "message",
    state: "new",

    timestamp:
      new Date(event.origin_server_ts).toISOString(),

    title:
      `Reaction from ${senderName} in ${label}`,

    message:
      `${senderName} reacted ${key} to ${reacted.senderName}: "${reacted.quote}"`,

    facts,

    data: {
      roomId: room.roomId,
      roomName: label,
      direct: room.direct,
      eventId: target.event_id,
      sender,
      senderName,
      msgtype: "m.reaction",
      body: key,
      sentAt: new Date(event.origin_server_ts).toISOString(),
      threadId:
        targetRelation.rel_type === "m.thread"
          ? targetRelation.event_id
          : null,
      inReplyTo: target.event_id,
      replyTo: reacted.entry,
      reaction: {
        key,
        eventId: event.event_id
      },
      url:
        `https://matrix.to/#/${encodeURIComponent(room.roomId)}/${encodeURIComponent(target.event_id)}`
    }
  });
}

/*
 * The message answered (replied or reacted to): its entry, and a
 * quote of it for the observation message.
 */
function quoted(event, members, maxBodyLength) {
  const entry =
    contextEntry(event, members, maxBodyLength);

  return {
    entry,
    senderName: entry.senderName,
    // One line: the observation message is one line per message.
    quote: truncate(entry.body.replace(/\s+/g, " "), QUOTE_LENGTH)
  };
}

const QUOTE_LENGTH = 300;

function contextEntry(event, members, maxBodyLength) {
  return {
    eventId: event.event_id,
    sender: event.sender,
    senderName: members.get(event.sender) ?? event.sender,
    body: messageText(event, maxBodyLength),
    sentAt: new Date(event.origin_server_ts).toISOString()
  };
}

/*
 * The text of a message: without the quoted reply fallback, emotes
 * as "* text", other non-text types tagged with their msgtype.
 */
export function messageText(event, maxLength) {
  const content =
    event.content;

  let body =
    content.body;

  if (content["m.relates_to"]?.["m.in_reply_to"]) {
    body = stripReplyFallback(body);
  }

  if (content.msgtype === "m.emote") {
    body = `* ${body}`;
  }
  else if (
    content.msgtype &&
    content.msgtype !== "m.text" &&
    content.msgtype !== "m.notice"
  ) {
    body = `[${content.msgtype}] ${body}`;
  }

  return truncate(body.trim(), maxLength);
}

function stripReplyFallback(body) {
  const lines =
    body.split("\n");

  let index = 0;

  while (lines[index]?.startsWith(">")) {
    index += 1;
  }

  if (index > 0 && lines[index] === "") {
    return lines.slice(index + 1).join("\n");
  }

  return body;
}

function truncate(text, maxLength) {
  return text.length <= maxLength
    ? text
    : `${text.slice(0, maxLength)}…`;
}
