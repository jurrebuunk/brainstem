import { looksLikeMarkdown, markdownToHtml } from "./markdown.mjs";

/*
 * The Matrix message an observation started from, if any: its room,
 * event and thread. Looked for in the observation itself (a Matrix
 * input observation) and in the request an agent answered
 * (data.hermes.request, data.request).
 */
export function originOf(observation) {
  const data =
    observation.data ?? {};

  const candidates = [
    data,
    data.hermes?.request?.data,
    data.request?.data
  ];

  for (const candidate of candidates) {
    if (typeof candidate?.roomId === "string" && candidate.roomId.startsWith("!")) {
      return {
        roomId: candidate.roomId,
        eventId: typeof candidate.eventId === "string" ? candidate.eventId : null,
        threadId: typeof candidate.threadId === "string" ? candidate.threadId : null
      };
    }
  }

  return null;
}

/*
 * The text to post: with "auto", an agent's reply (data.hermes.reply)
 * or else the observation message; otherwise a dotted path into the
 * observation payload.
 */
export function textOf(matrix, observation) {
  if (matrix.text === "auto") {
    return observation.data?.hermes?.reply ?? observation.message ?? "";
  }

  let value = observation;

  for (const part of matrix.text.split(".")) {
    value = value?.[part];
  }

  return value === undefined || value === null
    ? ""
    : typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/*
 * m.room.message content: the text (Markdown as HTML when it has any
 * markup), as a reply to the originating message and in its thread.
 */
export function messageContent(matrix, text, origin) {
  const content = {
    msgtype: "m.text",
    body: text
  };

  if (matrix.format === "markdown" && looksLikeMarkdown(text)) {
    content.format = "org.matrix.custom.html";
    content.formatted_body = markdownToHtml(text);
  }

  const replyTo =
    matrix.reply && origin?.eventId ? origin.eventId : null;

  if (matrix.thread && origin?.threadId) {
    content["m.relates_to"] = {
      rel_type: "m.thread",
      event_id: origin.threadId,
      is_falling_back: !replyTo,
      "m.in_reply_to": { event_id: replyTo ?? origin.threadId }
    };
  }
  else if (replyTo) {
    content["m.relates_to"] = {
      "m.in_reply_to": { event_id: replyTo }
    };
  }

  return content;
}

const SEGMENTER =
  new Intl.Segmenter(undefined, { granularity: "grapheme" });

/*
 * The emoji, when the text is exactly one emoji (one grapheme:
 * flags, skin tones, ZWJ sequences and keycaps included), else null.
 */
export function singleEmoji(text) {
  const value =
    String(text ?? "").trim();

  if (!value || value.length > 64) {
    return null;
  }

  const graphemes =
    [...SEGMENTER.segment(value)];

  if (graphemes.length !== 1) {
    return null;
  }

  return /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(value)
    ? value
    : null;
}

/*
 * m.reaction content: an annotation on the message it answers.
 */
export function reactionContent(emoji, eventId) {
  return {
    "m.relates_to": {
      rel_type: "m.annotation",
      event_id: eventId,
      key: emoji
    }
  };
}
