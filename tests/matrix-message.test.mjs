import assert from "node:assert/strict";
import test from "node:test";

import { createTestOutput, runDestination } from "@brainstem-dev/sdk/testing";

import matrixPlugin from "../plugins/matrix/index.mjs";
import { normalizeConfig } from "../plugins/matrix/config.mjs";
import { markdownToHtml } from "../plugins/matrix/markdown.mjs";

const DM = "!dm:test";

function fakeHomeserver({ failThreads = false, duplicateReaction = false } = {}) {
  const sent = [];

  async function fetch(url, options) {
    const match = /\/rooms\/([^/]+)\/send\/([^/]+)\/([^/]+)$/.exec(new URL(url).pathname);
    const content = JSON.parse(options.body);

    if (failThreads && content["m.relates_to"]?.rel_type === "m.thread") {
      return { ok: false, status: 400, statusText: "Bad Request", headers: new Headers(), async text() { return '{"error":"Cannot start threads from an event with a relation"}'; } };
    }

    if (duplicateReaction && match[2] === "m.reaction") {
      return { ok: false, status: 400, statusText: "Bad Request", headers: new Headers(), async text() { return '{"errcode":"M_DUPLICATE_ANNOTATION","error":"Can\'t send same reaction twice"}'; } };
    }

    sent.push({
      roomId: decodeURIComponent(match[1]),
      type: decodeURIComponent(match[2]),
      txnId: decodeURIComponent(match[3]),
      auth: options.headers.authorization,
      content
    });

    return { ok: true, status: 200, headers: new Headers(), async json() { return { event_id: `$sent${sent.length}` }; }, async text() { return ""; } };
  }

  return { fetch, sent };
}

async function deliver(output, config = {}, server = fakeHomeserver()) {
  const original = globalThis.fetch;
  globalThis.fetch = server.fetch;

  try {
    const result = await runDestination(matrixPlugin, output, {
      destination: "message",
      config: { homeserver: "https://matrix.test", accessToken: "bitch-token", ...config }
    });
    return { ...result, sent: server.sent };
  }
  finally {
    globalThis.fetch = original;
  }
}

// bitch's reply, handed back by the Hermes destination.
const agentReply = (reply, request = {}) => createTestOutput({
  decision: "dispatch",
  idempotencyKey: "delivery-1",
  observation: {
    id: "hermes:bitch:reply:matrix:x:run_1",
    source: { type: "hermes", name: "bitch" },
    type: "agent_reply",
    state: "completed",
    title: "Reply to: Message from Jurre",
    message: reply,
    data: {
      hermes: {
        reply,
        request: { observationId: "matrix:x", data: { roomId: DM, eventId: "$question", threadId: null, ...request } }
      }
    }
  }
});

test("an agent's reply is posted as a reply to the message it answers", async () => {
  const { sent, logs } = await deliver(agentReply("The **backup** ran at `04:00`.\n\n- 12 GB\n- no errors"));

  assert.equal(sent.length, 1);
  const [message] = sent;
  assert.equal(message.roomId, DM);
  assert.equal(message.txnId, "delivery-1", "the delivery's idempotency key is the txnId");
  assert.equal(message.auth, "Bearer bitch-token");
  assert.equal(message.content.msgtype, "m.text");
  assert.equal(message.content.body, "The **backup** ran at `04:00`.\n\n- 12 GB\n- no errors");
  assert.equal(message.content.format, "org.matrix.custom.html");
  assert.equal(
    message.content.formatted_body,
    "<p>The <strong>backup</strong> ran at <code>04:00</code>.</p><ul><li>12 GB</li><li>no errors</li></ul>"
  );
  assert.deepEqual(message.content["m.relates_to"], { "m.in_reply_to": { event_id: "$question" } });
  assert.ok(logs.some(entry => entry.message === "matrix message sent" && entry.fields.eventId === "$sent1"));
});

test("plain text goes without HTML; reply: false posts without a relation", async () => {
  const { sent: [message] } = await deliver(agentReply("sure, on it"), { reply: false });

  assert.equal(message.content.format, undefined);
  assert.equal(message.content["m.relates_to"], undefined);
});

test("a message in a thread is answered in that thread", async () => {
  const { sent: [message] } = await deliver(agentReply("done", { threadId: "$root" }));

  assert.deepEqual(message.content["m.relates_to"], {
    rel_type: "m.thread",
    event_id: "$root",
    is_falling_back: false,
    "m.in_reply_to": { event_id: "$question" }
  });

  // A room that refuses threads gets a plain message.
  const refused = await deliver(agentReply("done", { threadId: "$root" }), {}, fakeHomeserver({ failThreads: true }));
  assert.equal(refused.sent[0].content["m.relates_to"], undefined);
});

test("a Matrix input observation is answered directly; others go to config.roomId", async () => {
  const fromMatrix = createTestOutput({
    observation: { id: "m", source: { type: "matrix", name: DM }, message: "Jurre: ping", data: { roomId: DM, eventId: "$ping" } }
  });
  const { sent: [echo] } = await deliver(fromMatrix);
  assert.equal(echo.roomId, DM);
  assert.equal(echo.content.body, "Jurre: ping");
  assert.deepEqual(echo.content["m.relates_to"], { "m.in_reply_to": { event_id: "$ping" } });

  const alert = createTestOutput({ observation: { id: "h", source: { type: "http", name: "api" }, message: "api is down" } });
  const { sent: [posted] } = await deliver(alert, { roomId: "!ops:test" });
  assert.equal(posted.roomId, "!ops:test");
  assert.equal(posted.content["m.relates_to"], undefined);

  const { sent: none, logs } = await deliver(alert);
  assert.equal(none.length, 0);
  assert.ok(logs.some(entry => entry.level === "warn" && /no originating room/.test(entry.message)));
});

test("config.text picks another field", async () => {
  const output = createTestOutput({ observation: { id: "s", message: "long", data: { summary: "short" } } });
  const { sent: [message] } = await deliver(output, { roomId: "!ops:test", text: "data.summary" });
  assert.equal(message.content.body, "short");
});

test("markdown is escaped and only safe links survive", () => {
  assert.equal(
    markdownToHtml('<img src=x onerror=alert(1)> [ok](https://a.test/?x=1&y=2) [no](javascript:alert(1))'),
    '<p>&lt;img src=x onerror=alert(1)&gt; <a href="https://a.test/?x=1&amp;y=2">ok</a> [no](javascript:alert(1))</p>'
  );
  assert.equal(markdownToHtml("```\n<b>x</b>\n```"), "<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>");
  assert.equal(markdownToHtml("# Title\n> quote"), "<h1>Title</h1><blockquote><p>quote</p></blockquote>");
});

test("config validation", () => {
  const base = { homeserver: "https://matrix.test", accessToken: "t" };
  assert.throws(() => normalizeConfig({ accessToken: "t" }), /requires config.homeserver/);
  assert.throws(() => normalizeConfig({ ...base, roomId: "#alias:test" }), /roomId must be a Matrix room id/);
  assert.throws(() => normalizeConfig({ ...base, format: "html" }), /format/);
  assert.throws(() => normalizeConfig({ ...base, as: "sticker" }), /config.as/);
  assert.deepEqual(
    (({ roomId, reply, thread, format, text }) => ({ roomId, reply, thread, format, text }))(normalizeConfig(base)),
    { roomId: null, reply: true, thread: true, format: "markdown", text: "auto" }
  );
});

test("a rate limit is retried after retry_after_ms with the same txnId", async () => {
  const attempts = [];
  const server = {
    sent: attempts,
    async fetch(url, options) {
      attempts.push(new URL(url).pathname.split("/").at(-1));
      if (attempts.length === 1) {
        return { ok: false, status: 429, statusText: "Too Many Requests", headers: new Headers(), async text() { return '{"errcode":"M_LIMIT_EXCEEDED","retry_after_ms":5}'; } };
      }
      return { ok: true, status: 200, headers: new Headers(), async json() { return { event_id: "$ok" }; }, async text() { return ""; } };
    }
  };

  await deliver(agentReply("hi"), { retry: { attempts: 2, minDelayMs: 1, maxDelayMs: 10 } }, server);

  assert.deepEqual(attempts, ["delivery-1", "delivery-1"]);
});

test("as: reaction reacts to the message it answers", async () => {
  const { sent: [reaction], logs } = await deliver(agentReply(" 👍 "), { as: "reaction" });

  assert.equal(reaction.type, "m.reaction");
  assert.equal(reaction.roomId, DM);
  assert.equal(reaction.txnId, "delivery-1");
  assert.deepEqual(reaction.content, {
    "m.relates_to": { rel_type: "m.annotation", event_id: "$question", key: "👍" }
  });
  assert.ok(logs.some(entry => entry.message === "matrix reaction sent" && entry.fields.emoji === "👍"));

  // Not one emoji, or nothing to react to: skipped, not posted.
  for (const [output, config] of [[agentReply("thanks 👍"), {}], [createTestOutput({ observation: { id: "h", message: "🔥" } }), { roomId: "!ops:test" }]]) {
    const { sent, logs: skipped } = await deliver(output, { as: "reaction", ...config });
    assert.equal(sent.length, 0);
    assert.ok(skipped.some(entry => entry.level === "warn" && /reaction skipped/.test(entry.message)));
  }
});

test("as: message always posts; auto reacts only to a lone emoji", async () => {
  const { sent: [message] } = await deliver(agentReply("👍"), { as: "message" });
  assert.equal(message.type, "m.room.message");
  assert.equal(message.content.body, "👍");

  const { sent: [auto] } = await deliver(agentReply("👍"));
  assert.equal(auto.type, "m.reaction");

  for (const text of ["thanks 👍", "👍👍"]) {
    const { sent: [posted] } = await deliver(agentReply(text));
    assert.equal(posted.type, "m.room.message", text);
  }

  const alert = createTestOutput({ observation: { id: "h", message: "🔥" } });
  const { sent: [posted] } = await deliver(alert, { roomId: "!ops:test" });
  assert.equal(posted.type, "m.room.message", "nothing to react to");
});

test("a reaction that is already there counts as sent", async () => {
  const { sent, logs } = await deliver(agentReply("👍"), { as: "reaction" }, fakeHomeserver({ duplicateReaction: true }));

  assert.equal(sent.length, 0);
  assert.ok(logs.some(entry => entry.message === "matrix reaction sent" && entry.fields.duplicate === true));
});
