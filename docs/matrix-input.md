# Matrix Input

The Matrix input reads Matrix rooms and direct messages through the Client-Server API. Every new message becomes its own observation, so the core decides on each message separately.

The input ships in the same package as the [Matrix messages destination](matrix-destination.md), at the `./input` subpath.

## Module

```js
"@brainstem-dev/plugin-matrix/input"
```

The input is named `messages`.

## Config

```js
inputs: [
  {
    id: "matrix-ops",
    module: "@brainstem-dev/plugin-matrix/input",
    input: "messages",
    intervalMs: 30_000,
    config: {
      homeserver: "https://matrix.buunk.org",
      tokenEnv: "MATRIX_ACCESS_TOKEN",

      rooms: ["!abc123:buunk.org", "#ops:buunk.org"],
      dms: ["@jurre:buunk.org"],

      senders: {
        allow: ["*:buunk.org"],
        deny: ["@github-bot:buunk.org"]
      },

      context: {
        messages: 5,
        mode: "decision"
      }
    }
  }
]
```

## Options

```js
homeserver         // homeserver base URL
tokenEnv           // env var with the account's access token (default MATRIX_ACCESS_TOKEN)
token              // string or { env: "MATRIX_ACCESS_TOKEN" }
accessToken        // local testing only

rooms              // room ids ("!...") or aliases ("#..."); the account must be joined
dms                // true (every DM room) or user ids ("@user:server")

senders.allow      // emit only messages from these users
senders.deny       // never emit messages from these users (wins over allow)
ignoreOwnMessages  // default: true; skip the account's own messages
msgtypes           // default: ["m.text", "m.emote"]
reactions          // default: false; true emits emoji reactions to the
                   // account's own messages (see Reactions)

context.messages   // default: 0; earlier messages to send along with each message
context.mode       // "decision" (default) or "output"
                   // `context: 5` is short for { messages: 5 }

startFromNow       // default: true; don't emit history on the first poll
markRead           // default: false; true or "public" sends a read receipt for
                   // what each poll fetched, "private" a private one
                   // (see Read receipts)
maxMessages        // default: 20 per room per poll; the rest follow next poll
maxBodyLength      // default: 2000 characters per message body
minimumDecision    // optional floor: "queue", "dispatch", "escalate",
                   // or { decision, except: ["ok", "thanks"] }: no floor for
                   // messages that are only one of those phrases
pageSize           // default: 50 events per /messages request
maxPages           // default: 10 requests per room per poll
timeoutMs          // default: 10000 per request
```

All rooms in one input entry share these settings. Give rooms that need different settings their own input entry, each with its own `id`.

## Rooms and direct messages

`rooms` takes room ids and aliases. Aliases are resolved on every poll.

`dms` finds the direct-message rooms with the listed users:

- first in the account's `m.direct` account data, the list that Element keeps;
- then, for users that are not listed there, in joined rooms whose only members are this account and that user. This is how DMs are found for bot accounts that joined over the API.

`dms: true` reads every DM room found this way.

The account must already be joined to the rooms. The input doesn't accept invites.

### Encryption

End-to-end encrypted rooms can't be read. The input skips encrypted messages and logs a warning for them. Element encrypts new DMs and private rooms by default, so create the rooms the input reads without encryption. Encryption can't be turned off later.

## Sender filters

```js
senders: {
  allow: ["@jurre:buunk.org", "*:buunk.org"],
  deny: ["@alertbot:buunk.org"]
}
```

- Without `allow`, everyone is allowed.
- `deny` always wins.
- `*` matches any run of characters.

The account's own messages are skipped unless `ignoreOwnMessages: false`. This prevents loops when a Matrix destination posts with the same account.

The filters choose which messages are emitted, not which count as conversation. Context still includes messages from filtered senders.

## Context

`context.messages` sends the N messages before each new message along with it, from any sender, including the account itself. `context.mode` sets who sees them:

| Mode | The decision sees it | Destinations get it |
| --- | --- | --- |
| `decision` | yes, as part of the observation message | yes, in `facts.context` |
| `output` | no | yes, in `facts.context` |

The decision (Laya) reads an observation's `title`, `message` and `data`, but not its `facts`. Use `output` to keep the decision focused on the message alone while a destination, such as an agent that answers, still gets the conversation. A remote Laya behind Bifrost also reads only a limited number of tokens, which is another reason to keep the decision input short.

With `decision`, the observation message reads:

```text
Earlier messages:
Bob: is the backup running?
Bot: checking

New message:
Alice: it failed
```

## Emitted observations

```js
id          = "matrix:<roomId>:message:<eventId>"
source      = { type: "matrix", name: "<roomId>" }
type        = "message"
state       = "new"
timestamp   = the message's server timestamp
title       = "Message from <sender name> in <room name>"
message     = "<sender name>: <body>"   // after the context in decision mode
            // a reply: <sender name> (replying to <their name>: "<their text>"): <body>

data = {
  roomId, roomName, direct,
  eventId, sender, senderName,
  msgtype, body, sentAt,
  threadId,   // thread root when the message is in a thread
  inReplyTo,  // event id it replies to
  replyTo,    // the message it replies to, when it can be read:
              // { eventId, sender, senderName, body, sentAt }
  url         // matrix.to link to the message
}

facts = {
  context: [{ eventId, sender, senderName, body, sentAt }],  // when context.messages > 0
  minimum_decision                                            // when minimumDecision is set
}
```

The input skips edits and redacted messages. It strips quoted reply fallbacks from bodies, writes emotes as `* text` and tags other msgtypes, for example `[m.image] cat.png`.

A reply names the message it answers in its `message`, so an agent answers that message and not the last one in the room. The text quoted there is one line, cut at 300 characters; `data.replyTo` has it whole, up to `maxBodyLength`. The input looks it up in the messages already read, else fetches it. When it can't be read, the reply is a plain message.

### Reactions

With `reactions: true`, an emoji reaction to one of the account's own messages is an observation too, for example a 👍 on the agent's question. Reactions to other people's messages are not emitted. The sender filters, `ignoreOwnMessages` and `minimumDecision` apply as to messages, with the emoji as the body.

```js
id      = "matrix:<roomId>:reaction:<eventId>"
type    = "message"      // so the routes for messages take it
title   = "Reaction from <sender name> in <room name>"
message = "<sender name> reacted 👍 to <their name>: \"<their text>\""

data = {
  // as for a message, except:
  eventId,    // the message reacted to, so an answer goes there
  msgtype,    // "m.reaction"
  body,       // the emoji
  inReplyTo,  // the message reacted to
  replyTo,    // that message: { eventId, sender, senderName, body, sentAt }
  reaction,   // { key: "👍", eventId: <the reaction's own event> }
  url         // matrix.to link to the message reacted to
}
```

## Read receipts

With `markRead`, the input marks a room read up to the newest event each poll fetched, so the sender sees that Brainstem picked their message up, instead of it staying unread until an agent answers.

```js
config: {
  dms: ["@jurre:buunk.org"],
  markRead: true
}
```

| Value | Receipt | Who sees it |
| --- | --- | --- |
| `false` (default) | none | |
| `true` or `"public"` | `m.read` | everyone in the room: Element shows the account's avatar under the message |
| `"private"` | `m.read.private` | only the account's own clients, which clear their unread count |

- **What's marked:** the newest event the poll took in, including ones the input doesn't emit (its own messages, filtered senders, reactions), so the room doesn't stay unread because of them. When more than `maxMessages` are new, only up to the last one emitted is marked; the rest are marked by the poll that emits them.
- **When:** after the runtime has stored the poll's observations and checkpoint. A poll that fails marks nothing. A poll that fetched nothing new sends no receipt, and the first poll with `startFromNow: true` doesn't mark the history it skips.
- **Failures:** a receipt is retried on 429 (after `retry_after_ms`), 5xx and network errors, up to 3 attempts. One that still fails (or gets 403) is logged as a warning and never fails the poll. The next poll that fetches something marks its newest event, which covers the earlier ones too.
- **Token:** the same access token as for reading. Receipts need no extra permission; the account must be joined to the room.

`markRead` needs a Brainstem runtime with `ctx.checkpoint.afterCommit` (this release and later). Under an older runtime the input logs a warning and sends no receipts.

## Checkpoints

The checkpoint stores the last message seen per room: `{ rooms: { "<roomId>": { eventId, ts } } }`. Each poll pages backwards through `/messages` until it reaches that message, plus far enough for the context. If it doesn't get there within `maxPages`, it logs a warning and the older messages are skipped.

If a room can't be resolved or read (not joined, unknown alias), the input logs a warning and goes on with the other rooms. The poll fails only when every room fails, and then the runtime retries it.

## Deciding on chat messages

The default questions ask whether an observation is a technical problem, so most chat messages are decided `ignore`. Asking Laya "is this an acknowledgement or a real message?" instead doesn't work reliably either: in tests against Laya, short messages such as "ok", "nice" and "can you check…" scored too close together.

To dispatch every message except bare acknowledgements, decide it with the input instead:

```js
profiles: {
  // Laya never raises a chat message itself (thresholds above 1),
  // so the input's floor alone decides.
  chat: {
    policy: {
      dispatch: { attention: 1.1, actionable: 1.1 },
      queue: { actionable: 1.1, severity: 5 },
      actionableQueue: { actionable: 1.1 }
    }
  }
},

inputs: [{
  id: "matrix-dm",
  module: "@brainstem-dev/plugin-matrix/input",
  input: "messages",
  profile: "chat",
  config: {
    // ...
    minimumDecision: {
      decision: "dispatch",
      except: ["ok", "oke", "okay", "k", "thanks", "thank you", "thx", "ty", "got it", "cool", "nice"]
    }
  }
}]
```

Every message gets a `dispatch` floor, except a message that is only one of the `except` phrases. Matching ignores case, punctuation and emoji, so "Thanks!" and "ok 👍" match. Those messages get no floor, and the `chat` profile decides them `ignore`. Laya still picks the `route` of dispatched messages. See [decision profiles](configuration.md#decision-profiles).

## Routing

Matrix observations have `source.type` `"matrix"`, so a destination can select them:

```js
destinations: [
  {
    id: "matrix-messages",
    module: "@brainstem-dev/plugin-http-json",
    sources: ["matrix"],
    decisions: ["queue", "dispatch", "escalate"],
    config: { url: "http://agent.internal/matrix" }
  }
]
```

To answer in Matrix, the [Matrix messages destination](matrix-destination.md) replies to the message an observation came from: directly, or through an agent such as the [Hermes destination](plugins/hermes.md) with its reply handed back to the core.
