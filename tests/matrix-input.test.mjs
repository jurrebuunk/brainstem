import assert from "node:assert/strict";
import test from "node:test";

import { runInput } from "@brainstem-dev/sdk/testing";

import matrixInput from "../plugins/matrix/input.mjs";
import { normalizeInputConfig } from "../plugins/matrix/input-config.mjs";

const BOT = "@bot:test";
const OPS = "!ops:test";

/*
 * A homeserver with rooms whose timelines are plain arrays (oldest
 * first). /messages pages backwards with the array index as token.
 */
function homeserver({
  rooms = {},
  direct = null,
  aliases = {},
  forbidden = [],
  receiptStatus = []
} = {}) {
  const calls = [];
  const receipts = [];

  async function fetch(url, init = {}) {
    const { pathname, searchParams } = new URL(url);
    const path = decodeURIComponent(pathname.replace("/_matrix/client/v3", ""));
    calls.push(path);

    // POST /rooms/{roomId}/receipt/{type}/{eventId}; receiptStatus
    // answers the next receipts with these statuses (429, 403, ...).
    const receiptMatch = /^\/rooms\/([^/]+)\/receipt\/([^/]+)\/(.+)$/.exec(path);
    if (receiptMatch && init.method === "POST") {
      const [, roomId, type, eventId] = receiptMatch;
      const status = receiptStatus.shift() ?? 200;
      receipts.push({ roomId, type, eventId, body: JSON.parse(init.body), status });
      if (status === 429) return response(429, "Too Many Requests", { errcode: "M_LIMIT_EXCEEDED", error: "slow down", retry_after_ms: 1 });
      return status === 200 ? ok({}) : error(status, "M_FORBIDDEN");
    }

    const roomMatch = /^\/rooms\/([^/]+)\/(.+)$/.exec(path);

    if (path === "/account/whoami") return ok({ user_id: BOT });
    if (path.startsWith("/directory/room/")) {
      const roomId = aliases[path.slice("/directory/room/".length)];
      return roomId ? ok({ room_id: roomId }) : notFound();
    }
    if (path === "/joined_rooms") return ok({ joined_rooms: Object.keys(rooms) });
    if (path === `/user/${BOT}/account_data/m.direct`) return direct ? ok(direct) : notFound();

    if (roomMatch) {
      const [, roomId, rest] = roomMatch;
      const room = rooms[roomId];
      if (!room || forbidden.includes(roomId)) return error(403, "M_FORBIDDEN");

      if (rest === "joined_members") {
        return ok({ joined: Object.fromEntries(Object.keys(room.members ?? {}).map(id => [id, {}])) });
      }
      if (rest === "state/m.room.name") return room.name ? ok({ name: room.name }) : notFound();
      if (rest.startsWith("state/")) return notFound();
      if (rest.startsWith("event/")) {
        const event = [...(room.older ?? []), ...room.events].find(candidate => candidate.event_id === rest.slice("event/".length));
        return event ? ok(event) : notFound();
      }

      if (rest === "messages") {
        const limit = Number(searchParams.get("limit"));
        const from = searchParams.has("from") ? Number(searchParams.get("from")) : room.events.length;
        const start = Math.max(0, from - limit);
        const chunk = room.events.slice(start, from).reverse();
        const senders = new Set(chunk.map(event => event.sender));

        return ok({
          chunk,
          ...(start > 0 ? { end: String(start) } : {}),
          state: [...senders]
            .filter(sender => room.members?.[sender])
            .map(sender => ({
              type: "m.room.member",
              state_key: sender,
              content: { membership: "join", displayname: room.members[sender] }
            }))
        });
      }
    }

    return notFound();
  }

  return { fetch, calls, receipts };
}

function ok(json) {
  return response(200, "OK", json);
}

function notFound() {
  return error(404, "M_NOT_FOUND");
}

function error(status, errcode) {
  return response(status, "Error", { errcode, error: errcode });
}

function response(status, statusText, json) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: new Headers(),
    async text() {
      return JSON.stringify(json);
    }
  };
}

let ts = 1_000;

function message(id, sender, body, content = {}) {
  ts += 1_000;

  return {
    type: "m.room.message",
    event_id: `$${id}`,
    sender,
    origin_server_ts: ts,
    content: { msgtype: "m.text", body, ...content }
  };
}

function opsRoom(events = []) {
  return {
    name: "Ops",
    members: { [BOT]: "Bot", "@alice:test": "Alice", "@bob:test": "Bob", "@eve:evil": "Eve" },
    events
  };
}

async function withFetch(fake, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fake;

  try {
    return await fn();
  }
  finally {
    globalThis.fetch = original;
  }
}

function config(overrides = {}) {
  return {
    homeserver: "https://matrix.test",
    accessToken: "secret",
    rooms: [OPS],
    ...overrides
  };
}

async function poll(server, overrides, checkpoint) {
  return await withFetch(server.fetch, () =>
    runInput(matrixInput, {
      input: "messages",
      config: config(overrides),
      checkpoint
    })
  );
}

test("the first poll starts from now, later polls emit one observation per new message", async () => {
  const room = opsRoom([message("old", "@alice:test", "history")]);
  const server = homeserver({ rooms: { [OPS]: room } });

  const first = await poll(server);
  assert.equal(first.observations.length, 0);
  assert.equal(first.checkpoint.rooms[OPS].eventId, "$old");

  room.events.push(
    message("a1", "@alice:test", "the backup failed"),
    message("b1", BOT, "my own message"),
    message("b2", "@bob:test", "looking into it")
  );

  const second = await poll(server, {}, first.checkpoint);
  const payloads = second.observations.map(observation => observation.payload);

  assert.deepEqual(payloads.map(payload => payload.data.body), ["the backup failed", "looking into it"]);
  assert.equal(payloads[0].id, `matrix:${OPS}:message:$a1`);
  assert.deepEqual(payloads[0].source, { type: "matrix", name: OPS });
  assert.equal(payloads[0].type, "message");
  assert.equal(payloads[0].title, "Message from Alice in Ops");
  assert.equal(payloads[0].message, "Alice: the backup failed");
  assert.equal(payloads[0].data.sender, "@alice:test");
  assert.equal(payloads[0].data.url, `https://matrix.to/#/${encodeURIComponent(OPS)}/${encodeURIComponent("$a1")}`);
  assert.deepEqual(payloads[0].facts, {});
  assert.equal(second.checkpoint.rooms[OPS].eventId, "$b2");

  const third = await poll(server, {}, second.checkpoint);
  assert.equal(third.observations.length, 0);
});

test("startFromNow: false emits the newest messages on the first poll", async () => {
  const server = homeserver({
    rooms: {
      [OPS]: opsRoom([
        message("h1", "@alice:test", "one"),
        message("h2", "@alice:test", "two"),
        message("h3", "@alice:test", "three")
      ])
    }
  });

  const { observations } = await poll(server, { startFromNow: false, maxMessages: 2 });
  assert.deepEqual(observations.map(observation => observation.payload.data.body), ["two", "three"]);
});

test("senders.allow and senders.deny choose whose messages are emitted", async () => {
  const room = opsRoom([message("start", "@alice:test", "start")]);
  const server = homeserver({ rooms: { [OPS]: room } });
  const checkpoint = { rooms: { [OPS]: { eventId: "$start", ts: room.events[0].origin_server_ts } } };

  room.events.push(
    message("m1", "@alice:test", "from alice"),
    message("m2", "@bob:test", "from bob"),
    message("m3", "@eve:evil", "from eve")
  );

  const allow = await poll(server, { senders: { allow: ["*:test"] } }, checkpoint);
  assert.deepEqual(allow.observations.map(observation => observation.payload.data.sender), ["@alice:test", "@bob:test"]);

  const deny = await poll(server, { senders: { deny: ["@bob:test"] } }, checkpoint);
  assert.deepEqual(deny.observations.map(observation => observation.payload.data.sender), ["@alice:test", "@eve:evil"]);

  const both = await poll(server, { senders: { allow: ["*:test"], deny: ["@alice:*"] } }, checkpoint);
  assert.deepEqual(both.observations.map(observation => observation.payload.data.sender), ["@bob:test"]);
});

test("context in decision mode is part of the message, in output mode only in facts", async () => {
  const room = opsRoom([
    message("c1", "@bob:test", "is the backup running?"),
    message("c2", BOT, "checking"),
    message("c3", "@eve:evil", "unrelated")
  ]);
  const server = homeserver({ rooms: { [OPS]: room } });
  const checkpoint = { rooms: { [OPS]: { eventId: "$c3", ts: room.events.at(-1).origin_server_ts } } };

  room.events.push(message("new", "@alice:test", "it failed"));

  const decision = await poll(server, { context: { messages: 2 } }, checkpoint);
  const [inDecision] = decision.observations.map(observation => observation.payload);

  assert.equal(
    inDecision.message,
    "Earlier messages:\nBot: checking\nEve: unrelated\n\nNew message:\nAlice: it failed"
  );
  assert.deepEqual(inDecision.facts.context.map(entry => entry.body), ["checking", "unrelated"]);
  assert.equal(inDecision.facts.context[0].sender, BOT);

  const output = await poll(server, { context: { messages: 2, mode: "output" } }, checkpoint);
  const [onlyOutput] = output.observations.map(observation => observation.payload);

  assert.equal(onlyOutput.message, "Alice: it failed");
  assert.deepEqual(onlyOutput.facts.context, inDecision.facts.context);

  const shorthand = await poll(server, { context: 3 }, checkpoint);
  assert.equal(shorthand.observations[0].payload.facts.context.length, 3);
});

test("pages back to the checkpoint and far enough for the context", async () => {
  const room = opsRoom([
    message("x1", "@bob:test", "first"),
    message("x2", "@bob:test", "second")
  ]);
  const server = homeserver({ rooms: { [OPS]: room } });
  const checkpoint = { rooms: { [OPS]: { eventId: "$x2", ts: room.events.at(-1).origin_server_ts } } };

  for (let index = 0; index < 5; index += 1) {
    room.events.push(message(`n${index}`, "@alice:test", `new ${index}`));
  }

  const { observations } = await poll(server, { pageSize: 2, context: { messages: 2 } }, checkpoint);

  assert.deepEqual(observations.map(observation => observation.payload.data.body), ["new 0", "new 1", "new 2", "new 3", "new 4"]);
  assert.deepEqual(observations[0].payload.facts.context.map(entry => entry.body), ["first", "second"]);
  assert.deepEqual(observations[4].payload.facts.context.map(entry => entry.body), ["new 2", "new 3"]);
});

test("more new messages than maxMessages are emitted over several polls", async () => {
  const room = opsRoom([message("s", "@bob:test", "start")]);
  const server = homeserver({ rooms: { [OPS]: room } });
  let checkpoint = { rooms: { [OPS]: { eventId: "$s", ts: room.events[0].origin_server_ts } } };

  for (let index = 0; index < 5; index += 1) {
    room.events.push(message(`q${index}`, "@alice:test", `q ${index}`));
  }

  const bodies = [];

  for (let round = 0; round < 3; round += 1) {
    const result = await poll(server, { maxMessages: 2 }, checkpoint);
    bodies.push(result.observations.map(observation => observation.payload.data.body));
    checkpoint = result.checkpoint;
  }

  assert.deepEqual(bodies, [["q 0", "q 1"], ["q 2", "q 3"], ["q 4"]]);
});

test("skips edits, redactions, other msgtypes and strips reply fallbacks", async () => {
  const room = opsRoom([message("s", "@bob:test", "start")]);
  const server = homeserver({ rooms: { [OPS]: room } });
  const checkpoint = { rooms: { [OPS]: { eventId: "$s", ts: room.events[0].origin_server_ts } } };

  room.events.push(
    message("edit", "@alice:test", "* fixed", { "m.relates_to": { rel_type: "m.replace", event_id: "$s" } }),
    { ...message("redacted", "@alice:test", ""), content: {} },
    message("img", "@alice:test", "cat.png", { msgtype: "m.image" }),
    message("notice", "@alice:test", "bot notice", { msgtype: "m.notice" }),
    message("reply", "@alice:test", "> <@bob:test> start\n\nreplying", {
      "m.relates_to": { "m.in_reply_to": { event_id: "$s" } }
    }),
    message("emote", "@alice:test", "waves", { msgtype: "m.emote" })
  );

  const { observations } = await poll(server, {}, checkpoint);
  const payloads = observations.map(observation => observation.payload);

  assert.deepEqual(payloads.map(payload => payload.data.body), ["replying", "* waves"]);
  assert.equal(payloads[0].data.inReplyTo, "$s");

  const withImages = await poll(server, { msgtypes: ["m.image"] }, checkpoint);
  assert.deepEqual(withImages.observations.map(observation => observation.payload.data.body), ["[m.image] cat.png"]);
});

function reaction(id, sender, eventId, key) {
  ts += 1_000;

  return {
    type: "m.reaction",
    event_id: `$${id}`,
    sender,
    origin_server_ts: ts,
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key } }
  };
}

test("a reply carries the message it answers, read from the page or fetched", async () => {
  const room = opsRoom([]);
  const question = message("q", BOT, "Quick one:\n\nShall I merge brainstem#50?");
  room.older = [message("old", BOT, "Deploy finished")];
  room.events.push(question, message("later", BOT, "Something else"));
  const server = homeserver({ rooms: { [OPS]: room } });
  const checkpoint = { rooms: { [OPS]: { eventId: "$later", ts: room.events.at(-1).origin_server_ts } } };

  room.events.push(
    message("yes", "@alice:test", "> <@bot:test> Shall I merge?\n\nyes go ahead", {
      "m.relates_to": { "m.in_reply_to": { event_id: "$q" } }
    }),
    message("thx", "@alice:test", "thanks", {
      "m.relates_to": { "m.in_reply_to": { event_id: "$old" } }
    }),
    message("lost", "@alice:test", "what?", {
      "m.relates_to": { "m.in_reply_to": { event_id: "$missing" } }
    }),
    message("thread", "@alice:test", "in the thread", {
      "m.relates_to": { rel_type: "m.thread", event_id: "$q", is_falling_back: true, "m.in_reply_to": { event_id: "$later" } }
    })
  );

  const { observations } = await poll(server, {}, checkpoint);
  const payloads = observations.map(observation => observation.payload);

  assert.equal(payloads[0].message, 'Alice (replying to Bot: "Quick one: Shall I merge brainstem#50?"): yes go ahead');
  assert.equal(payloads[0].data.inReplyTo, "$q");
  assert.equal(payloads[0].data.replyTo.eventId, "$q");
  assert.equal(payloads[0].data.replyTo.senderName, "Bot");
  assert.equal(payloads[1].message, 'Alice (replying to Bot: "Deploy finished"): thanks');
  assert.ok(server.calls.includes(`/rooms/${OPS}/event/$old`));
  assert.equal(payloads[2].message, "Alice: what?");
  assert.equal(payloads[2].data.replyTo, undefined);
  assert.equal(payloads[3].message, "Alice: in the thread");
  assert.equal(payloads[3].data.threadId, "$q");
});

test("reactions: off by default; with reactions: true, those to its own messages are observed", async () => {
  const room = opsRoom([
    message("q", BOT, "Shall I merge brainstem#50?"),
    message("a", "@bob:test", "lunch?")
  ]);
  const server = homeserver({ rooms: { [OPS]: room } });
  const checkpoint = { rooms: { [OPS]: { eventId: "$a", ts: room.events.at(-1).origin_server_ts } } };

  room.events.push(
    reaction("r1", "@alice:test", "$q", "👍"),
    reaction("r2", "@alice:test", "$a", "😂"),
    reaction("r3", BOT, "$a", "👀"),
    reaction("r4", "@eve:evil", "$q", "👎")
  );

  const off = await poll(server, {}, checkpoint);
  assert.equal(off.observations.length, 0);
  assert.equal(off.checkpoint.rooms[OPS].eventId, "$r4");

  const { observations } = await poll(server, {
    reactions: true,
    senders: { deny: ["@eve:evil"] },
    minimumDecision: "dispatch"
  }, checkpoint);
  const payloads = observations.map(observation => observation.payload);

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].id, `matrix:${OPS}:reaction:$r1`);
  assert.equal(payloads[0].type, "message");
  assert.equal(payloads[0].title, "Reaction from Alice in Ops");
  assert.equal(payloads[0].message, 'Alice reacted 👍 to Bot: "Shall I merge brainstem#50?"');
  assert.equal(payloads[0].data.eventId, "$q");
  assert.equal(payloads[0].data.msgtype, "m.reaction");
  assert.equal(payloads[0].data.body, "👍");
  assert.deepEqual(payloads[0].data.reaction, { key: "👍", eventId: "$r1" });
  assert.equal(payloads[0].facts.minimum_decision, "dispatch");
});

test("dms resolve through m.direct, then two-member rooms; aliases resolve", async () => {
  const dmAlice = "!dm-alice:test";
  const dmBob = "!dm-bob:test";
  const group = "!group:test";

  const rooms = {
    [dmAlice]: { members: { [BOT]: "Bot", "@alice:test": "Alice" }, events: [message("da", "@alice:test", "hi")] },
    [dmBob]: { members: { [BOT]: "Bot", "@bob:test": "Bob" }, events: [message("db", "@bob:test", "yo")] },
    [group]: { name: "Group", members: { [BOT]: "Bot", "@alice:test": "Alice", "@bob:test": "Bob" }, events: [message("g", "@bob:test", "all")] }
  };

  const server = homeserver({
    rooms,
    direct: { "@alice:test": [dmAlice] },
    aliases: { "#group:test": group }
  });

  const options = { rooms: ["#group:test"], startFromNow: false };

  const byUser = await poll(server, { ...options, dms: ["@alice:test", "@bob:test"] });
  const payloads = byUser.observations.map(observation => observation.payload);

  assert.deepEqual(payloads.map(payload => [payload.data.roomId, payload.data.direct]), [
    [group, false],
    [dmAlice, true],
    [dmBob, true]
  ]);
  assert.equal(payloads[1].title, "Message from Alice in DM with Alice");

  const all = await poll(server, { dms: true, startFromNow: false });
  assert.deepEqual(all.observations.map(observation => observation.payload.data.roomId), [dmAlice, dmBob]);
});

test("a room that fails is skipped; the poll fails only when every room fails", async () => {
  const other = "!other:test";
  const room = opsRoom([message("s", "@bob:test", "start")]);
  const server = homeserver({
    rooms: { [OPS]: room, [other]: opsRoom([message("o", "@bob:test", "other")]) },
    forbidden: [other]
  });

  const partial = await poll(server, { rooms: [OPS, other, "#missing:test"], startFromNow: false });
  assert.deepEqual(partial.observations.map(observation => observation.payload.data.body), ["start"]);
  assert.ok(partial.checkpoint.rooms[OPS]);
  assert.equal(partial.checkpoint.rooms[other], undefined);
  assert.equal(partial.logs.filter(entry => entry.level === "warn").length, 2);

  await assert.rejects(
    poll(server, { rooms: [other] }),
    /Matrix request failed: 403/
  );
});

test("minimumDecision sets the deterministic floor", async () => {
  const server = homeserver({ rooms: { [OPS]: opsRoom([message("m", "@alice:test", "hi")]) } });
  const { observations } = await poll(server, { startFromNow: false, minimumDecision: "queue" });

  assert.equal(observations[0].payload.facts.minimum_decision, "queue");
});

test("minimumDecision.except leaves acknowledgements without a floor", async () => {
  const server = homeserver({
    rooms: {
      [OPS]: opsRoom([
        message("a", "@alice:test", "Thanks!"),
        message("b", "@alice:test", "ok 👍"),
        message("c", "@alice:test", "  Thank   you. "),
        message("d", "@alice:test", "ok", { msgtype: "m.emote" }),
        message("e", "@alice:test", "> <@bob:test> done\n\nok", { "m.relates_to": { "m.in_reply_to": { event_id: "$x" } } }),
        message("f", "@alice:test", "ok, can you restart the backup?"),
        message("g", "@alice:test", "hey whats up")
      ])
    }
  });

  const { observations } = await poll(server, {
    startFromNow: false,
    minimumDecision: { decision: "dispatch", except: ["ok", "thanks", "Thank you!"] }
  });

  assert.deepEqual(
    observations.map(observation => observation.payload.facts.minimum_decision ?? null),
    [null, null, null, null, null, "dispatch", "dispatch"]
  );
});

test("markRead: off by default, no receipts", async () => {
  const room = opsRoom([message("old", "@alice:test", "history")]);
  const server = homeserver({ rooms: { [OPS]: room } });

  const first = await poll(server);
  room.events.push(message("n1", "@alice:test", "hello"));
  const second = await poll(server, {}, first.checkpoint);

  assert.equal(second.observations.length, 1);
  assert.deepEqual(server.receipts, []);
});

test("markRead: one receipt per room per poll, for the newest event, also when it isn't emitted", async () => {
  const other = "!other:test";
  const room = opsRoom([message("old", "@alice:test", "history")]);
  const otherRoom = opsRoom([message("o0", "@bob:test", "before")]);
  const server = homeserver({ rooms: { [OPS]: room, [other]: otherRoom } });
  const options = { rooms: [OPS, other], markRead: true };

  // startFromNow: the first poll fetches nothing new, so it marks nothing.
  const first = await poll(server, options);
  assert.deepEqual(server.receipts, []);

  room.events.push(
    message("a1", "@alice:test", "first"),
    message("a2", "@alice:test", "second"),
    message("own", BOT, "my own message")
  );
  otherRoom.events.push(
    message("o1", "@eve:evil", "denied sender"),
    reaction("r1", "@bob:test", "$o0", "👍")
  );

  const second = await poll(server, { ...options, senders: { deny: ["@eve:evil"] } }, first.checkpoint);

  assert.deepEqual(
    second.observations.map(observation => observation.payload.data.body),
    ["first", "second"]
  );
  assert.deepEqual(
    server.receipts.map(({ roomId, type, eventId, body }) => ({ roomId, type, eventId, body })),
    [
      { roomId: OPS, type: "m.read", eventId: "$own", body: {} },
      { roomId: other, type: "m.read", eventId: "$r1", body: {} }
    ]
  );

  // Nothing new: no receipts.
  await poll(server, options, second.checkpoint);
  assert.equal(server.receipts.length, 2);
});

test("markRead: \"private\" sends m.read.private; messages left for the next poll stay unread", async () => {
  const room = opsRoom([message("old", "@alice:test", "history")]);
  const server = homeserver({ rooms: { [OPS]: room } });
  const options = { markRead: "private", maxMessages: 2 };

  const first = await poll(server, options);

  room.events.push(
    message("m1", "@alice:test", "one"),
    message("m2", "@alice:test", "two"),
    message("m3", "@alice:test", "three")
  );

  const second = await poll(server, options, first.checkpoint);
  assert.equal(second.observations.length, 2);
  assert.deepEqual(server.receipts.map(({ type, eventId }) => [type, eventId]), [["m.read.private", "$m2"]]);

  const third = await poll(server, options, second.checkpoint);
  assert.equal(third.observations.length, 1);
  assert.deepEqual(server.receipts.map(({ eventId }) => eventId), ["$m2", "$m3"]);
});

test("markRead: a receipt that fails is a warning, never a failed poll", async () => {
  const room = opsRoom([message("old", "@alice:test", "history")]);
  const server = homeserver({ rooms: { [OPS]: room }, receiptStatus: [403] });

  const first = await poll(server, { markRead: true });
  room.events.push(message("n1", "@alice:test", "hello"));

  const second = await poll(server, { markRead: true }, first.checkpoint);
  assert.equal(second.observations.length, 1);
  assert.equal(second.checkpoint.rooms[OPS].eventId, "$n1");
  assert.equal(server.receipts.length, 1);
  assert.ok(second.logs.some(entry =>
    entry.level === "warn" &&
    entry.message === "matrix read receipt could not be sent" &&
    /403/.test(entry.fields.error)
  ));

  // The next poll that fetches something marks the newest event again.
  room.events.push(message("n2", "@alice:test", "again"));
  await poll(server, { markRead: true }, second.checkpoint);
  assert.deepEqual(server.receipts.map(({ eventId, status }) => [eventId, status]), [["$n1", 403], ["$n2", 200]]);
});

test("markRead: a rate-limited receipt is retried after retry_after_ms", async () => {
  const room = opsRoom([message("old", "@alice:test", "history")]);
  const server = homeserver({ rooms: { [OPS]: room }, receiptStatus: [429] });

  const first = await poll(server, { markRead: true });
  room.events.push(message("n1", "@alice:test", "hello"));

  const second = await poll(server, { markRead: true }, first.checkpoint);
  assert.equal(second.observations.length, 1);
  assert.deepEqual(server.receipts.map(({ eventId, status }) => [eventId, status]), [["$n1", 429], ["$n1", 200]]);
  assert.equal(second.logs.filter(entry => entry.level === "warn").length, 0);
});

test("markRead: no receipt when the poll fails", async () => {
  const room = opsRoom([message("old", "@alice:test", "history")]);
  const server = homeserver({ rooms: { [OPS]: room } });

  const first = await poll(server, { markRead: true });
  room.events.push(message("n1", "@alice:test", "hello"));

  const failing = {
    ...matrixInput,
    inputs: {
      messages: {
        ...matrixInput.inputs.messages,
        async *poll(ctx) {
          yield* matrixInput.inputs.messages.poll(ctx);
          throw new Error("commit failed");
        }
      }
    }
  };

  await assert.rejects(
    withFetch(server.fetch, () =>
      runInput(failing, { input: "messages", config: config({ markRead: true }), checkpoint: first.checkpoint })
    ),
    /commit failed/
  );
  assert.deepEqual(server.receipts, []);
});

test("config validation", () => {
  assert.throws(
    () => normalizeInputConfig(config({ reactions: "yes" })),
    /config.reactions must be true or false/
  );

  assert.throws(
    () => normalizeInputConfig(config({ markRead: "yes" })),
    /config.markRead must be true, false, "public" or "private"/
  );
  assert.equal(normalizeInputConfig(config()).markRead, null);
  assert.equal(normalizeInputConfig(config({ markRead: false })).markRead, null);
  assert.equal(normalizeInputConfig(config({ markRead: true })).markRead, "m.read");
  assert.equal(normalizeInputConfig(config({ markRead: "public" })).markRead, "m.read");
  assert.equal(normalizeInputConfig(config({ markRead: "private" })).markRead, "m.read.private");

  const base = { homeserver: "https://matrix.test", accessToken: "secret" };

  assert.throws(() => normalizeInputConfig(base), /requires config.rooms or config.dms/);
  assert.throws(() => normalizeInputConfig({ ...base, rooms: ["ops"] }), /room ids/);
  assert.throws(() => normalizeInputConfig({ ...base, dms: ["alice"] }), /user ids/);
  assert.throws(() => normalizeInputConfig({ ...base, rooms: [OPS], context: { mode: "both" } }), /context.mode/);
  assert.throws(() => normalizeInputConfig({ ...base, rooms: [OPS], senders: { allow: "x" } }), /senders.allow/);
  assert.throws(() => normalizeInputConfig({ ...base, rooms: [OPS], minimumDecision: "panic" }), /minimumDecision/);
  assert.throws(() => normalizeInputConfig({ ...base, rooms: [OPS], minimumDecision: { decision: "dispatch", except: "ok" } }), /minimumDecision.except/);
  assert.throws(() => normalizeInputConfig({ rooms: [OPS], accessToken: "x" }), /Matrix input requires config.homeserver/);

  const normalized = normalizeInputConfig({ ...base, dms: true, context: 4 });
  assert.equal(normalized.dms, true);
  assert.deepEqual(normalized.context, { messages: 4, mode: "decision" });
});
