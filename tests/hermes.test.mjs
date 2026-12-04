import assert from "node:assert/strict";
import test from "node:test";

import { MemoryPluginStateStore, createPluginState } from "@brainstem-dev/sdk";
import { createTestOutput, runDestination } from "@brainstem-dev/sdk/testing";

import hermesPlugin from "../plugins/hermes/index.mjs";
import { normalizeConfig } from "../plugins/hermes/config.mjs";
import { claimSession, periodOf, recordSession, releaseSession } from "../plugins/hermes/session.mjs";
import { promptFor, taskFor } from "../plugins/hermes/prompt.mjs";
import { chosenDecision, replyObservation } from "../plugins/hermes/handoff.mjs";
import { sessionScope } from "../plugins/hermes/session.mjs";

const API = "http://hermes.test:8642";
const INTAKE = "http://hermes.test:8650";

/*
 * Hermes API server stand-in: /v1/runs, /v1/runs/{id}, /stop, and
 * the kanban intake. A run reports `polls` x "running", then
 * `outcome` ("completed" with an output, or "failed").
 */
function fakeHermes({ polls = 1, outcomes = [] } = {}) {
  const runs = new Map();
  const byIdempotency = new Map();
  const tasks = new Map();
  const calls = [];
  let counter = 0;

  const reply = (status, body) => ({
    ok: status < 400,
    status,
    async text() { return JSON.stringify(body); }
  });

  async function fetch(url, options = {}) {
    const { origin, pathname } = new URL(url);
    const method = options.method ?? "GET";
    const headers = options.headers ?? {};
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ method, origin, pathname, headers, body });

    if (origin === INTAKE && method === "POST" && pathname === "/tasks") {
      const key = body.idempotency_key;
      if (!tasks.has(key)) tasks.set(key, { id: `t_${tasks.size + 1}`, ...body });
      return reply(200, { task: tasks.get(key) });
    }

    if (method === "POST" && pathname === "/v1/runs") {
      const key = headers["Idempotency-Key"];
      if (key && byIdempotency.has(key)) {
        const run = runs.get(byIdempotency.get(key));
        return reply(202, { run_id: run.id, status: run.status, replayed: true });
      }

      counter += 1;
      const id = `run_${counter}`;
      const outcome = outcomes[counter - 1] ?? "completed";
      runs.set(id, { id, status: "queued", polls, outcome, session: body.session_id ?? id, input: body.input });
      if (key) byIdempotency.set(key, id);
      return reply(202, { run_id: id, status: "started", replayed: false });
    }

    const stop = /^\/v1\/runs\/([^/]+)\/stop$/.exec(pathname);
    if (stop) {
      runs.get(stop[1]).status = "cancelled";
      return reply(200, { run_id: stop[1], status: "stopping" });
    }

    const get = /^\/v1\/runs\/([^/]+)$/.exec(pathname);
    if (get && method === "GET") {
      const run = runs.get(get[1]);
      if (!["completed", "failed", "cancelled"].includes(run.status)) {
        if (run.polls > 0) {
          run.polls -= 1;
          run.status = "running";
        }
        else if (run.outcome !== "hang") {
          run.status = run.outcome;
        }
      }
      return reply(200, {
        object: "hermes.run",
        run_id: run.id,
        status: run.status,
        session_id: run.session,
        ...(run.status === "completed" ? { output: `reply to: ${run.input.split("\n").at(-3)}` } : {}),
        ...(run.status === "failed" ? { error: "agent crashed" } : {})
      });
    }

    return reply(404, { error: { message: "not found" } });
  }

  return { fetch, calls, runs, tasks };
}

async function withHermes(hermes, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = hermes.fetch;

  try {
    return await fn();
  }
  finally {
    globalThis.fetch = original;
  }
}

const config = (overrides = {}) => ({
  url: API,
  token: "api-token",
  name: "bitch",
  queue: { intakeUrl: INTAKE, intakeToken: "intake-token" },
  dispatch: { pollIntervalMs: 1, ...overrides.dispatch },
  session: { rotate: false, ...overrides.session },
  ...Object.fromEntries(Object.entries(overrides).filter(([key]) => !["dispatch", "session"].includes(key)))
});

const message = (id, text, extra = {}) => createTestOutput({
  decision: "dispatch",
  idempotencyKey: `delivery-${id}`,
  input: { id: "dm-jurre", plugin: "@brainstem/matrix", name: "messages", module: null },
  observation: {
    id: `matrix:!dm:test:message:$${id}`,
    source: { type: "matrix", name: "!dm:test" },
    type: "message",
    title: "Message from Jurre in DM",
    message: `Jurre: ${text}`,
    facts: { context: [{ sender: "@bitch:test", senderName: "bitch", body: "earlier reply" }] },
    data: { roomId: "!dm:test", eventId: `$${id}`, url: `https://matrix.to/#/!dm:test/$${id}` }
  },
  ...extra
});

const deliver = (output, { state, ...options } = {}) =>
  runDestination(hermesPlugin, output, { config: config(options.config), state, signal: options.signal });

const runPosts = calls => calls.filter(call => call.method === "POST" && call.pathname === "/v1/runs");

test("dispatch runs the message in the input's session and waits for the reply", async () => {
  const hermes = fakeHermes({ polls: 2 });
  const state = new MemoryPluginStateStore();

  await withHermes(hermes, async () => {
    const first = await deliver(message("a", "can you check the backup?"), { state });
    await deliver(message("b", "and the logs?"), { state });

    const [start, next] = runPosts(hermes.calls);
    assert.equal(start.headers.authorization, "Bearer api-token");
    assert.match(start.body.input, /Earlier messages:\nbitch: earlier reply\n\nNew message:\nJurre: can you check the backup\?/);
    assert.equal(start.body.session_id, undefined, "the first run starts the session");
    assert.equal(start.headers["X-Hermes-Session-Key"], "brainstem:input:dm-jurre");
    assert.match(start.headers["Idempotency-Key"], /^brainstem-[0-9a-f]{40}-g0$/);

    assert.equal(next.body.session_id, "run_1", "the next message continues that session");
    assert.ok(first.logs.some(entry => entry.message === "hermes run completed"));
    assert.deepEqual(first.emitted, [], "no handoff unless enabled");
  });
});

test("prompt.system is sent as the run's instructions", async () => {
  const hermes = fakeHermes();

  await withHermes(hermes, async () => {
    await deliver(message("a", "hi"), { config: { prompt: { system: "You are in a Matrix chat. One emoji = a reaction." } } });
    await deliver(message("b", "hi"));

    const [withSystem, without] = runPosts(hermes.calls);
    assert.equal(withSystem.body.instructions, "You are in a Matrix chat. One emoji = a reaction.");
    assert.equal(without.body.instructions, undefined);
  });
});

test("the reply goes back to the core, and a re-prompt stays in the session", async () => {
  const hermes = fakeHermes();
  const state = new MemoryPluginStateStore();
  const handoff = { config: { dispatch: { handoff: { enabled: true, minimumDecision: "queue" } } } };

  await withHermes(hermes, async () => {
    const { emitted: [reply] } = await deliver(message("a", "hello"), { state, ...handoff });

    assert.equal(reply.payload.type, "agent_reply");
    assert.equal(reply.payload.source.type, "hermes");
    assert.equal(reply.payload.source.name, "bitch");
    assert.equal(reply.payload.message, "reply to: Jurre: hello");
    assert.equal(reply.payload.facts.minimum_decision, "queue");
    assert.equal(reply.payload.data.hermes.attempt, 1);
    assert.equal(reply.payload.data.hermes.sessionId, "run_1");
    assert.equal(reply.payload.data.hermes.request.data.roomId, "!dm:test", "a Matrix reply destination finds the room");

    // The core sends the reply back to this destination (origin: destination).
    const again = createTestOutput({ observation: reply, decision: "dispatch", idempotencyKey: "delivery-reprompt", input: {} });
    const { emitted: [second] } = await deliver(again, { state, ...handoff });

    const reprompt = runPosts(hermes.calls).at(-1);
    assert.match(reprompt.body.input, /^Brainstem reviewed your previous reply/);
    assert.match(reprompt.body.input, /Original request:\nJurre: hello/);
    assert.equal(reprompt.body.session_id, "run_1", "same session as the request");
    assert.equal(second.payload.data.hermes.attempt, 2);
    assert.equal(second.payload.data.hermes.request.observationId, reply.payload.data.hermes.request.observationId);
  });
});

test("an answer of exactly one emoji is handed back as agent_reaction", async () => {
  const hermes = fakeHermes();
  const original = hermes.fetch;
  hermes.fetch = async (url, options) => {
    const response = await original(url, options);
    if (/\/v1\/runs\/run_\d+$/.test(new URL(url).pathname)) {
      const body = JSON.parse(await response.text());
      if (body.status === "completed") body.output = body.run_id === "run_1" ? " 👍 " : "Sure, 👍 done";
      return { ok: true, status: 200, async text() { return JSON.stringify(body); } };
    }
    return response;
  };
  const state = new MemoryPluginStateStore();
  const handoff = { config: { dispatch: { handoff: { enabled: true } } } };

  await withHermes(hermes, async () => {
    const { emitted: [reaction] } = await deliver(message("a", "thanks!"), { state, ...handoff });
    assert.equal(reaction.payload.type, "agent_reaction");
    assert.equal(reaction.payload.data.hermes.reaction, "👍");
    assert.match(reaction.payload.title, /^Reaction to: /);

    const { emitted: [reply] } = await deliver(message("b", "do it"), { state, ...handoff });
    assert.equal(reply.payload.type, "agent_reply");
    assert.equal(reply.payload.data.hermes.reaction, null);

  });

  assert.equal(normalizeConfig(config({ dispatch: { handoff: { reactionType: false } } })).dispatch.handoff.reactionType, null);
});

test("a retried delivery resumes watching its run instead of starting another", async () => {
  const hermes = fakeHermes({ polls: 3 });
  const state = new MemoryPluginStateStore();

  await withHermes(hermes, async () => {
    const controller = new AbortController();
    const original = hermes.fetch;
    hermes.fetch = async (url, options) => {
      const response = await original(url, options);
      if (new URL(url).pathname === "/v1/runs/run_1") controller.abort(new Error("lease lost"));
      return response;
    };
    globalThis.fetch = hermes.fetch;

    await assert.rejects(deliver(message("a", "slow job"), { state, signal: controller.signal }), /lease lost/);
    assert.equal(hermes.runs.get("run_1").status, "running", "the run is left alone");

    globalThis.fetch = original;
    await deliver(message("a", "slow job"), { state });

    assert.equal(runPosts(hermes.calls).length, 1, "no second run");
    assert.equal(hermes.runs.get("run_1").status, "completed");
  });
});

test("a failed run fails the delivery; the retry starts a new run", async () => {
  const hermes = fakeHermes({ outcomes: ["failed", "completed"] });
  const state = new MemoryPluginStateStore();

  await withHermes(hermes, async () => {
    await assert.rejects(deliver(message("a", "x"), { state }), /run_1 failed: agent crashed/);
    await deliver(message("a", "x"), { state });

    const [first, second] = runPosts(hermes.calls);
    assert.match(first.headers["Idempotency-Key"], /-g0$/);
    assert.match(second.headers["Idempotency-Key"], /-g1$/);
    assert.equal(second.body.session_id, "run_1", "the session survives a failed run");
  });
});

test("a run past timeoutMs is stopped and the delivery fails for good", async () => {
  const hermes = fakeHermes({ outcomes: ["hang"] });

  await withHermes(hermes, async () => {
    const error = await deliver(message("a", "x"), { config: { dispatch: { timeoutMs: 20 } } }).catch(caught => caught);

    assert.match(error.message, /did not finish within 20 ms \(stopped\)/);
    assert.equal(error.permanent, true);
    assert.ok(hermes.calls.some(call => call.pathname === "/v1/runs/run_1/stop"));
  });
});

test("deliveries in one session run one at a time", async () => {
  const hermes = fakeHermes({ polls: 5 });
  const state = new MemoryPluginStateStore();

  await withHermes(hermes, async () => {
    await Promise.all([
      deliver(message("a", "one"), { state }),
      deliver(message("b", "two"), { state })
    ]);

    const posts = runPosts(hermes.calls);
    assert.equal(posts.length, 2);
    assert.ok(
      posts.some(post => post.body.session_id === "run_1"),
      "the second run started after the first, in its session"
    );
  });
});

test("queue puts a task on the kanban board, once per delivery", async () => {
  const hermes = fakeHermes();
  const output = message("q", "clean up old backups when you have time", { decision: "queue" });

  await withHermes(hermes, async () => {
    const { logs } = await deliver(output, { config: { queue: { intakeUrl: INTAKE, intakeToken: "intake-token", tenant: "jurre", priority: 2 } } });
    await deliver(output, { config: { queue: { intakeUrl: INTAKE, intakeToken: "intake-token", tenant: "jurre", priority: 2 } } });

    const posts = hermes.calls.filter(call => call.origin === INTAKE);
    assert.equal(posts.length, 2);
    assert.equal(posts[0].headers.authorization, "Bearer intake-token");
    assert.equal(posts[0].body.title, "Message from Jurre in DM");
    assert.match(posts[0].body.body, /Jurre: clean up old backups/);
    assert.equal(posts[0].body.tenant, "jurre");
    assert.equal(posts[0].body.priority, 2);
    assert.equal(posts[0].body.idempotency_key, posts[1].body.idempotency_key, "a retry creates no second task");
    assert.equal(hermes.tasks.size, 1);
    assert.equal(runPosts(hermes.calls).length, 0, "no agent run");
    assert.ok(logs.some(entry => entry.message === "hermes kanban task created" && entry.fields.taskId === "t_1"));
  });
});

test("queue.title templates the card title, triage starts it in triage", async () => {
  const hermes = fakeHermes();
  const output = message("t", "please look", { decision: "queue" });

  await withHermes(hermes, async () => {
    await deliver(output, { config: { queue: { intakeUrl: INTAKE, intakeToken: "intake-token", triage: true, title: "{source.type}/{missing.path}: {title}" } } });

    const post = hermes.calls.find(call => call.origin === INTAKE);
    assert.equal(post.body.title, "matrix/: Message from Jurre in DM");
    assert.equal(post.body.triage, true);
  });
});

test("prompt.title puts the observation title above the message", () => {
  const output = message("pt", "the body", { decision: "dispatch" });
  const hermes = normalizeConfig({ url: API, token: "t", queue: { intakeUrl: INTAKE, intakeToken: "i" }, prompt: { title: true, context: false } });
  const text = promptFor(hermes, output);
  assert.ok(text.startsWith("Message from Jurre in DM\n\n"), text);
  assert.doesNotMatch(promptFor(normalizeConfig({ url: API, token: "t", queue: { intakeUrl: INTAKE, intakeToken: "i" }, prompt: { context: false } }), output), /^Message from Jurre in DM/);
});

function issueOutput() {
  return {
    payload: {
      input: { id: "gh-brainstem" },
      observation: {
        payload: {
          id: "github:jurrebuunk/brainstem:issue:44",
          source: { type: "github", name: "jurrebuunk/brainstem" },
          type: "issue",
          state: "open",
          title: "Core crashes on startup",
          message: "Both cores crashloop.",
          data: { number: 44, url: "https://github.com/jurrebuunk/brainstem/issues/44" },
          facts: {}
        }
      },
      decision: { payload: { decision: "dispatch" } }
    }
  };
}

const triageConfig = {
  url: API,
  token: "t",
  name: "bitch",
  queue: { intakeUrl: INTAKE, intakeToken: "i" },
  dispatch: { handoff: { enabled: true, type: "issue_triage", reactionType: false, minimumDecision: "queue", decisions: ["dispatch", "queue"] } }
};

test("handoff.decisions: the agent's decision line sets the decision and is left out of the reply", () => {
  const hermes = normalizeConfig(triageConfig);

  assert.deepEqual(chosenDecision(hermes, "decision: dispatch\nBob is on it."), { decision: "dispatch", text: "Bob is on it." });
  assert.deepEqual(chosenDecision(hermes, "**Decision:** Queue\n\nWaits for you."), { decision: "queue", text: "Waits for you." });
  assert.equal(chosenDecision(hermes, "decision: escalate\nhm").decision, null, "a decision outside the list");
  assert.equal(chosenDecision(hermes, "No line at all").decision, null);
  assert.equal(chosenDecision(normalizeConfig({ ...triageConfig, dispatch: {} }), "decision: dispatch\nx").text, "decision: dispatch\nx", "off without decisions");
  assert.throws(() => normalizeConfig({ ...triageConfig, dispatch: { handoff: { decisions: ["soon"] } } }), /decisions\[0\] must be one of/);

  const chosen = replyObservation(hermes, issueOutput(), { scope: "global", result: { runId: "r1", sessionId: "s1", output: "decision: dispatch\nBob is on it." } }).payload;
  assert.equal(chosen.type, "issue_triage");
  assert.equal(chosen.facts.minimum_decision, "dispatch");
  assert.equal(chosen.data.hermes.reply, "Bob is on it.");
  assert.equal(chosen.data.hermes.decision, "dispatch");

  const fallback = replyObservation(hermes, issueOutput(), { scope: "global", result: { runId: "r2", output: "Not sure." } }).payload;
  assert.equal(fallback.facts.minimum_decision, "queue", "without a line the floor applies");
  assert.equal(fallback.data.hermes.decision, null);
});

test("another agent's handoff is forwarded with its notes, in this agent's own session", () => {
  const triage = normalizeConfig(triageConfig);
  const handoff = replyObservation(triage, issueOutput(), { scope: "global", result: { runId: "r1", output: "decision: queue\nNeeds Jurre's call on the API." } });
  const output = { payload: { observation: handoff, decision: { payload: { decision: "queue" } } } };

  const bob = normalizeConfig({
    url: API,
    token: "t",
    name: "bob",
    queue: { intakeUrl: INTAKE, intakeToken: "i", title: "{data.hermes.request.source.name}#{data.hermes.request.data.number}: {data.hermes.request.title}" },
    session: { scope: "source" },
    prompt: { title: true, instructions: "Fix this issue." }
  });

  const text = promptFor(bob, output);
  assert.match(text, /^Fix this issue\.\n\nCore crashes on startup\n\nBoth cores crashloop\./);
  assert.match(text, /issues\/44\)/);
  assert.match(text, /Notes from bitch:\nNeeds Jurre's call on the API\.$/);
  assert.doesNotMatch(text, /another attempt/);
  assert.equal(taskFor(bob, output).title, "jurrebuunk/brainstem#44: Core crashes on startup");
  assert.equal(sessionScope(bob, output), "source:hermes/bitch", "not bitch's session");
  assert.equal(sessionScope(triage, output), "global", "the same agent keeps its session");
});

test("sessions rotate daily at the configured local time and after maxTurns", async () => {
  const daily = { atMinutes: 4 * 60, timeZone: "Europe/Amsterdam" };
  // 02:30 and 03:59 Amsterdam (UTC+1) are still the previous day.
  assert.equal(periodOf(daily, Date.parse("2026-12-03T01:30:00Z")), "2026-12-02");
  assert.equal(periodOf(daily, Date.parse("2026-12-03T02:59:00Z")), "2026-12-02");
  assert.equal(periodOf(daily, Date.parse("2026-12-03T03:00:00Z")), "2026-12-03");
  assert.equal(periodOf(null, 0), "all");

  const hermes = normalizeConfig(config({ session: { rotate: { at: "04:00", timeZone: "Europe/Amsterdam" }, maxTurns: 2 } }));
  const ctx = { state: createPluginState(new MemoryPluginStateStore(), "test") };
  let clock = Date.parse("2026-12-03T10:00:00Z");
  const options = { now: () => clock, sleep: async () => {} };
  const turn = async (key, sessionId) => {
    const session = await claimSession(ctx, hermes, "s", key, options);
    await recordSession(ctx, "s", key, sessionId);
    await releaseSession(ctx, "s", key, { completed: true, sessionId });
    return session;
  };

  assert.equal((await turn("k1", "sess-1")).sessionId, null, "first turn: new session");
  assert.equal((await turn("k2", "sess-1")).sessionId, "sess-1", "same day: same session");
  assert.equal((await turn("k3", "sess-2")).sessionId, null, "after maxTurns (2): new session");
  assert.equal((await turn("k4", "sess-2")).sessionId, "sess-2");

  clock = Date.parse("2026-12-04T03:30:00Z"); // 04:30 Amsterdam, the next day
  assert.equal((await claimSession(ctx, hermes, "s", "k5", options)).sessionId, null, "next day: new session");

  // k5 holds the session: k6 waits, and gives up after timeoutMs.
  const waiting = { now: () => clock, sleep: async () => { clock += 60_000; } };
  await assert.rejects(claimSession(ctx, hermes, "s", "k6", waiting), /stayed busy/);
});

test("config validation", () => {
  assert.throws(() => normalizeConfig({ token: "t" }), /requires config.url/);
  assert.throws(() => normalizeConfig({ url: API }), /requires token/);
  assert.throws(() => normalizeConfig({ url: API, token: "t" }), /requires config.queue.intakeUrl/);
  assert.throws(() => normalizeConfig({ ...config(), dispatch: { onTimeout: "explode" } }), /onTimeout/);
  assert.throws(() => normalizeConfig({ ...config(), session: { scope: "room" } }), /session.scope/);
  assert.throws(() => normalizeConfig({ ...config(), session: { rotate: { at: "25:00" } } }), /HH:MM/);
  assert.throws(() => normalizeConfig({ ...config(), actions: { queue: "email" } }), /actions.queue/);

  const agentQueue = normalizeConfig({ url: API, token: "t", queue: { via: "agent" } });
  assert.equal(agentQueue.queue.via, "agent");
  assert.equal(agentQueue.name, "hermes");
  assert.deepEqual(agentQueue.session.rotate, { atMinutes: 240, timeZone: "UTC" });
});
