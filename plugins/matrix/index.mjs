import { defineDestinationPlugin } from "@brainstem-dev/sdk";

import { sendRoomMessage } from "./client.mjs";
import { normalizeConfig } from "./config.mjs";
import { messageContent, originOf, reactionContent, singleEmoji, textOf } from "./message.mjs";

/*
  * Matrix chat output (docs/matrix-destination.md): post a message,
 * as a reply in the room the observation came from (a Matrix
 * message, or the request an agent answered), else in config.roomId.
  * With as "reaction" (or "auto" and a text of exactly one emoji) it
 * reacts to the message it answers instead.
 *
 * The input lives at ./input (input.mjs).
 */
export default defineDestinationPlugin({
  apiVersion: "brainstem.destination/v2",
  name: "@brainstem/matrix",

  destinations: {
    message: {
      async handle(ctx, output) {
        const matrix =
          normalizeConfig(ctx.config);

        const observation =
          output.payload.observation.payload;

        const origin =
          originOf(observation);

        const roomId =
          origin?.roomId ?? matrix.roomId;

        if (!roomId) {
          ctx.logger.warn?.(
            "matrix message skipped: no originating room and no config.roomId",
            { observationId: observation.id }
          );
          return;
        }

        const text =
          textOf(matrix, observation).trim();

        if (!text) {
          ctx.logger.warn?.(
            "matrix message skipped: nothing to post",
            { observationId: observation.id, text: matrix.text }
          );
          return;
        }

        const answers =
          origin?.roomId === roomId ? origin : null;

        // A reaction on the message it answers: always with as "reaction"
        // (the core routed a reaction here), with "auto" when the text
        // is exactly one emoji.
        const emoji =
          matrix.as !== "message" && answers?.eventId ? singleEmoji(text) : null;

        if (matrix.as === "reaction" && !emoji) {
          ctx.logger.warn?.(
            "matrix reaction skipped: needs exactly one emoji and a message to react to",
            { observationId: observation.id, hasMessage: Boolean(answers?.eventId) }
          );
          return;
        }

        if (emoji) {
          const reaction =
            await sendRoomMessage({
              homeserver: matrix.homeserver,
              token: matrix.token,
              retry: matrix.retry,
              roomId,
              eventType: "m.reaction",
              txnId: ctx.idempotencyKey ?? undefined,
              content: reactionContent(emoji, answers.eventId),
              signal: ctx.signal
            });

          ctx.logger.info?.(
            "matrix reaction sent",
            {
              observationId: observation.id,
              roomId,
              reactedTo: answers.eventId,
              emoji,
              eventId: reaction.eventId,
              duplicate: reaction.duplicate === true
            }
          );
          return;
        }

        const result =
          await sendRoomMessage({
            homeserver: matrix.homeserver,
            token: matrix.token,
            retry: matrix.retry,
            roomId,
            // Same txnId on every retry: Matrix drops the duplicate.
            txnId: ctx.idempotencyKey ?? undefined,
            content: messageContent(matrix, text, answers),
            signal: ctx.signal
          });

        ctx.logger.info?.(
          "matrix message sent",
          {
            observationId: observation.id,
            roomId,
            replyTo: answers?.eventId ?? null,
            eventId: result.eventId
          }
        );
      }
    }
  }
});
