/*
 * @brainstem-dev/plugin-matrix/input: Matrix rooms and direct
 * messages as Brainstem input. Every new message is one observation,
 * so the core decides on each message separately.
 *
 * The package's main export is the Matrix destination; an input
 * plugin needs its own apiVersion, so it lives at this subpath.
 */
import { defineInputPlugin } from "@brainstem-dev/sdk";

import { sendReadReceipt } from "./client.mjs";
import { normalizeInputConfig, senderAllowed } from "./input-config.mjs";
import {
  toMessageObservation,
  toReactionObservation
} from "./input-observation.mjs";
import {
  fetchEvent,
  isReaction,
  isReadable,
  latestEvent,
  matrixApi,
  readRoom,
  resolveRooms,
  roomLabel,
  whoami
} from "./timeline.mjs";

export default defineInputPlugin({
  apiVersion: "brainstem.input/v1",
  name: "@brainstem/matrix",

  inputs: {
    messages: {
      mode: "poll",
      defaultIntervalMs: 30_000,

      async *poll(ctx) {
        const matrix =
          normalizeInputConfig(ctx.config);

        const get =
          matrixApi(matrix, ctx.signal);

        const userId =
          await whoami(get);

        const checkpoint =
          await ctx.checkpoint.get() ?? {};

        const cursors = {
          ...(checkpoint.rooms ?? {})
        };

        const { rooms, failures } =
          await resolveRooms(get, matrix, userId);

        let failed = 0;
        let lastError = null;
        let emitted = 0;

        // Per room, the event to mark read once this poll commits.
        const receipts = [];

        for (const { room, error } of failures) {
          failed += 1;
          lastError = error;

          ctx.logger.warn?.(
            "matrix room could not be resolved",
            {
              room,
              error: error.message
            }
          );
        }

        for (const room of rooms) {
          let result;

          try {
            result =
              await pollRoom(ctx, get, matrix, userId, room, cursors[room.roomId]);
          }
          catch (error) {
            failed += 1;
            lastError = error;

            ctx.logger.warn?.(
              "matrix room could not be read",
              {
                roomId: room.roomId,
                room: room.configured,
                error: error.message
              }
            );

            continue;
          }

          for (const observation of result.observations) {
            yield observation;
            emitted += 1;
          }

          if (result.cursor) {
            cursors[room.roomId] = result.cursor;
          }

          if (matrix.markRead && result.readUpTo) {
            receipts.push({
              roomId: room.roomId,
              eventId: result.readUpTo
            });
          }
        }

        // Some rooms failing is logged; all of them failing fails
        // the poll, so the runtime retries and reports it.
        if (failed > 0 && failed === rooms.length + failures.length) {
          throw lastError;
        }

        ctx.logger.debug?.(
          "matrix input poll result",
          {
            userId,
            rooms: rooms.length,
            failed,
            emitted
          }
        );

        ctx.checkpoint.defer({
          rooms: cursors
        });

        if (receipts.length > 0) {
          markRead(ctx, matrix, receipts);
        }
      }
    }
  }
});

async function pollRoom(ctx, get, matrix, userId, room, cursor) {
  if (!cursor && matrix.startFromNow) {
    const latest =
      await latestEvent(get, room.roomId);

    return {
      observations: [],
      cursor: latest
        ? cursorOf(latest)
        : { eventId: null, ts: Date.now() }
    };
  }

  // Without a cursor (startFromNow: false) one page is read, and
  // its newest messages are emitted.
  const read =
    await readRoom(
      get,
      room.roomId,
      cursor ?? { eventId: null, ts: -Infinity },
      {
        contextSize: matrix.context.messages,
        pageSize: matrix.pageSize,
        maxPages: cursor ? matrix.maxPages : 1
      }
    );

  const { events } =
    read;

  if (cursor && !read.reachedCursor) {
    ctx.logger.warn?.(
      "matrix input did not reach the last checkpoint; older messages are skipped",
      {
        roomId: room.roomId,
        fetched: events.length,
        maxPages: matrix.maxPages
      }
    );
  }

  const fresh =
    events.slice(read.newStart);

  const encrypted =
    fresh.filter(event => event.type === "m.room.encrypted").length;

  if (encrypted > 0) {
    ctx.logger.warn?.(
      "matrix input skipped encrypted messages (end-to-end encryption is not supported)",
      {
        roomId: room.roomId,
        encrypted
      }
    );
  }

  let candidates = [];

  for (let index = read.newStart; index < events.length; index += 1) {
    if (isCandidate(matrix, userId, events[index])) {
      candidates.push(index);
    }
  }

  if (!cursor) {
    candidates = candidates.slice(-matrix.maxMessages);
  }

  // More new messages than maxMessages: emit the oldest and resume
  // after the last emitted one next poll.
  const truncated =
    candidates.length > matrix.maxMessages;

  if (truncated) {
    candidates = candidates.slice(0, matrix.maxMessages);
  }

  const next = truncated
    ? cursorOf(events[candidates.at(-1)])
    : events.length > 0
      ? cursorOf(events.at(-1))
      : cursor;

  // The newest event this poll took in (up to the cursor, so
  // messages left for the next poll stay unread), including ones
  // the input doesn't emit: own messages, other senders, reactions.
  const readUpTo =
    fresh.length > 0 && next?.eventId && next.eventId !== cursor?.eventId
      ? next.eventId
      : null;

  if (candidates.length === 0) {
    return {
      observations: [],
      cursor: next,
      readUpTo
    };
  }

  const label =
    await roomLabel(get, room, read.members);

  const observations = [];

  for (const index of candidates) {
    const event =
      events[index];

    if (isReaction(event)) {
      // Only reactions to this account's own messages: the answer to
      // something it said (a 👍 on its question).
      const target =
        await relatedEvent(get, room.roomId, events, event.content["m.relates_to"].event_id);

      if (target?.sender === userId && isReadable(target)) {
        observations.push(
          toReactionObservation(ctx, matrix, {
            room,
            label,
            event,
            target,
            members: read.members
          })
        );
      }

      continue;
    }

    const relation =
      event.content["m.relates_to"] ?? {};

    // In a thread, a reply fallback (is_falling_back) only points
    // at the thread's latest message; it isn't an answer to it.
    const replyId =
      relation.is_falling_back ? null : relation["m.in_reply_to"]?.event_id;

    const replyTo = typeof replyId === "string"
      ? await relatedEvent(get, room.roomId, events, replyId)
      : null;

    observations.push(
      toMessageObservation(ctx, matrix, {
        room,
        label,
        event,
        replyTo: replyTo && isReadable(replyTo) ? replyTo : null,
        context: contextBefore(events, index, matrix.context.messages),
        members: read.members
      })
    );
  }

  return {
    observations,
    cursor: next,
    readUpTo
  };
}

/*
 * Read receipts (config.markRead) are sent only after the runtime
 * has stored this poll's observations and checkpoint, so a poll that
 * fails is never marked read. A receipt that fails is a warning, not
 * a failed poll; the next poll that fetches something marks the
 * newest event again, which covers the earlier ones too.
 */
function markRead(ctx, matrix, receipts) {
  if (typeof ctx.checkpoint.afterCommit !== "function") {
    ctx.logger.warn?.(
      "matrix input markRead needs a Brainstem runtime with checkpoint.afterCommit; no read receipts sent",
      {
        rooms: receipts.length
      }
    );

    return;
  }

  ctx.checkpoint.afterCommit(async () => {
    for (const { roomId, eventId } of receipts) {
      try {
        await sendReadReceipt({
          homeserver: matrix.homeserver,
          token: matrix.token,
          roomId,
          eventId,
          receiptType: matrix.markRead,
          signal: ctx.signal,
          timeoutMs: matrix.timeoutMs
        });
      }
      catch (error) {
        ctx.logger.warn?.(
          "matrix read receipt could not be sent",
          {
            roomId,
            eventId,
            receiptType: matrix.markRead,
            error: error.message
          }
        );
      }
    }
  });
}

function isCandidate(matrix, userId, event) {
  return (
    (
      (isReadable(event) && matrix.msgtypes.includes(event.content.msgtype)) ||
      (matrix.reactions && isReaction(event))
    ) &&
    !(matrix.ignoreOwnMessages && event.sender === userId) &&
    senderAllowed(matrix.senders, event.sender)
  );
}

/*
 * The event a reply or reaction points at: from the page already
 * read, else fetched.
 */
async function relatedEvent(get, roomId, events, eventId) {
  return events.find(event => event.event_id === eventId) ??
    await fetchEvent(get, roomId, eventId);
}

/*
 * The `size` readable messages before events[index], oldest first,
 * from anyone (the sender filters choose what to emit, not what
 * counts as conversation).
 */
function contextBefore(events, index, size) {
  const context = [];

  for (let at = index - 1; at >= 0 && context.length < size; at -= 1) {
    if (isReadable(events[at])) {
      context.unshift(events[at]);
    }
  }

  return context;
}

function cursorOf(event) {
  return {
    eventId: event.event_id,
    ts: event.origin_server_ts
  };
}
