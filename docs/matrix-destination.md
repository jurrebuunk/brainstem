# Matrix Messages

The Matrix destination `message` posts chat messages through the Matrix Client-Server API.

- **As a reply:** when the observation came from a Matrix message, the post answers that message (`m.in_reply_to`), in its thread if it had one. An agent's reply works the same way: the [Hermes destination](plugins/hermes.md) hands it back with the request it answered.
- **Elsewhere:** everything else goes to the room in `config.roomId`.
- **Formatting:** Markdown is rendered as HTML for Matrix clients, with the plain text as the fallback.
- **Reactions:** with `as: "reaction"` it reacts with an emoji to the message it answers, instead of posting.

The Matrix [input](matrix-input.md) ships in the same package, at `./input`.

## Config

Replies from an agent in the DM they answer: written replies as messages, emoji answers as reactions. The agent chooses, the [Hermes destination](plugins/hermes.md) hands its answer back typed `agent_reply` or `agent_reaction`, and the core routes each type:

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
      tokenEnv: "MATRIX_BITCH_TOKEN",
      as: "message"
    }
  },
  {
    id: "dm-react",
    module: "@brainstem-dev/plugin-matrix",
    destination: "message",
    decisions: ["dispatch"],
    sources: ["hermes"],
    types: ["agent_reaction"],
    config: {
      homeserver: "https://matrix.buunk.org",
      tokenEnv: "MATRIX_BITCH_TOKEN",
      as: "reaction"
    }
  }
]
```

To turn reactions off, route `agent_reaction` to the message destination too, or nowhere.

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
as           // "message": always a chat message
             // "reaction": react with the text (one emoji) to the message it
             //   answers; skipped (logged) otherwise
             // "auto" (default): a reaction when the text is exactly one emoji
             //   and there is a message to react to, else a message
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

## Reactions

A reaction is an annotation (`m.reaction`) on the message being answered, posted with the destination's account. "Exactly one emoji" means one grapheme, so skin tones, flags, keycaps and family sequences count; "👍👍" and "thanks 👍" don't. If the account already has that reaction on the message, the delivery counts as done.

## Delivery

- **No duplicates:** the delivery's idempotency key is the Matrix transaction id, so a retried delivery doesn't post twice.
- **Rate limits and errors:** `429` (honouring `retry_after_ms`), `5xx` and network errors are retried within the delivery (`config.retry`). After that, the [delivery pipeline](delivery-pipeline.md) retries with its own backoff.
- **Threads:** when a room refuses a thread relation, the message is posted without it.

## Loops

The Matrix input skips the account's own messages (`ignoreOwnMessages`, default true), so a reply posted with the same account doesn't come back in as a new message.

## Upgrading from the `room` destination

Before 2.7 the destination was called `room` and sent alert-style notifications, with repeat suppression, recovery messages and notification state. That destination is gone. Change `destination: "room"` to `"message"`, and remove `notify`, `message`, `threading` and `template` from its config. A fixed room stays `roomId`.
