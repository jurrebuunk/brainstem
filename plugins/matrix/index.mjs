import { defineDestinationPlugin } from "@brainstem-dev/sdk";

import { sendRoomMessage } from "./client.mjs";
import { normalizeConfig } from "./config.mjs";
import { messageContent, originOf, textOf } from "./message.mjs";

/*
 * Matrix chat output (docs/matrix-destination.md): post a message,
 * as a reply in the room the observation came from (a Matrix
 * message, or the request an agent answered), else in config.roomId.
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

        const result =
          await sendRoomMessage({
            homeserver: matrix.homeserver,
            token: matrix.token,
            retry: matrix.retry,
            roomId,
            // Same txnId on every retry: Matrix drops the duplicate.
            txnId: ctx.idempotencyKey ?? undefined,
            content: messageContent(matrix, text, origin?.roomId === roomId ? origin : null),
            signal: ctx.signal
          });

        ctx.logger.info?.(
          "matrix message sent",
          {
            observationId: observation.id,
            roomId,
            replyTo: origin?.roomId === roomId ? origin.eventId : null,
            eventId: result.eventId
          }
        );
      }
    }
  }
});
