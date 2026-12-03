# Matrix Messages

The Matrix destination `message` posts chat messages through the Matrix Client-Server API.

- **As a reply:** when the observation came from a Matrix message, the post answers that message (`m.in_reply_to`), in its thread if it had one. An agent's reply works the same way: the [Hermes destination](plugins/hermes.md) hands it back with the request it answered.
- **Elsewhere:** everything else goes to the room in `config.roomId`.
- **Formatting:** Markdown is rendered as HTML for Matrix clients, with the plain text as the fallback.

The Matrix [input](matrix-input.md) ships in the same package, at `./input`.

## Config

Replies from an agent, in the DM they answer:

```js
destinations: [
  {
    id: "dm-reply",
    module: "@brainstem-dev/plugin-matrix",
    destination: "message",
    decisions: ["dispatch"],
    sources: ["hermes"],
    types: ["agent_reply"],
    config: {
      homeserver: "https://matrix.buunk.org",
      tokenEnv: "MATRIX_BITCH_TOKEN"
    }
  }
]
```

Alerts in a fixed room:

```js
{
  id: "ops-room",
  module: "@brainstem-dev/plugin-matrix",
  destination: "message",
  decisions: ["dispatch", "escalate"],
  sources: ["http", "tls"],
  config: {
    homeserver: "https://matrix.buunk.org",
    tokenEnv: "MATRIX_ACCESS_TOKEN",
    roomId: "!ops:buunk.org"
  }
}
```

## Options

```js
homeserver   // homeserver base URL
tokenEnv     // env var with the account's access token (default MATRIX_ACCESS_TOKEN)
token        // string or { env: "..." }
accessToken  // local testing only

roomId       // room for observations without an originating Matrix message;
             // without it those deliveries are skipped (logged)
reply        // default true: answer the originating message
thread       // default true: stay in the originating thread
format       // "markdown" (default) or "text"
text         // what to post: "auto" (default: an agent's reply, data.hermes.reply,
             // else the observation message), or a dotted path into the
             // observation payload, e.g. "data.summary"
retry        // quick retries within one delivery:
             // { attempts: 3, minDelayMs: 1000, maxDelayMs: 30000, factor: 2 }
```

## Where a message goes

The destination looks for the Matrix message the observation started from, in this order:

1. `data.roomId` / `data.eventId` / `data.threadId`: an observation from the Matrix input;
2. `data.hermes.request.data`: the request an agent's reply answers;
3. `data.request.data`: the same, for other agents.

The first one with a room id wins. Without one, the message goes to `config.roomId`.

## Delivery

- **No duplicates:** the delivery's idempotency key is the Matrix transaction id, so a retried delivery doesn't post twice.
- **Rate limits and errors:** `429` (honouring `retry_after_ms`), `5xx` and network errors are retried within the delivery (`config.retry`). After that, the [delivery pipeline](delivery-pipeline.md) retries with its own backoff.
- **Threads:** when a room refuses a thread relation, the message is posted without it.

## Loops

The Matrix input skips the account's own messages (`ignoreOwnMessages`, default true), so a reply posted with the same account doesn't come back in as a new message.

## Upgrading from the `room` destination

Before 2.7 the destination was called `room` and sent alert-style notifications, with repeat suppression, recovery messages and notification state. That destination is gone. Change `destination: "room"` to `"message"`, and remove `notify`, `message`, `threading` and `template` from its config. A fixed room stays `roomId`.
