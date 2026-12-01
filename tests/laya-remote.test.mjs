import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { RemoteLaya, remoteLayaOptions } from "../src/core/laya-remote.mjs";
import { Brainstem, createObservation } from "../src/core/brainstem.mjs";
import { validateConfigSpec } from "../src/config/schema.mjs";
import { hashAnswers } from "./fixtures/hash-laya.mjs";
import { minimalPolicyConfig } from "./helpers/fixtures.mjs";

const HASH_LAYA = fileURLToPath(new URL("./fixtures/hash-laya.mjs", import.meta.url));
const KEY = "test-secret-key";
const questions = minimalPolicyConfig.laya.questions;

/*
 * A fake Laya endpoint. `respond(body, request)` returns
 * { status, json, delayMs }; by default it answers like Bifrost
 * (/v1/decisions: kind/value) or laya-serve (/v1/systemone: native)
 * with the hash fixture's answers.
 */
async function fakeEndpoint(respond = null) {
  const requests = [];

  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method: request.method, url: request.url, headers: request.headers, body });

    const reply = respond?.(body, request) ?? defaultReply(request.url, body);
    if (reply.delayMs) await new Promise(resolve => setTimeout(resolve, reply.delayMs));
    if (response.destroyed) return;

    response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
    response.end(typeof reply.json === "string" ? reply.json : JSON.stringify(reply.json));
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    requests,
    close: () => new Promise(resolve => {
      server.closeAllConnections();
      server.close(resolve);
    })
  };
}

function defaultReply(path, body) {
  const native = hashAnswers(body.state, body.questions);

  if (path === "/v1/systemone") {
    // laya-serve sends extra fields; they are ignored.
    return { json: { ...native, latency_ms: 12, extra: true } };
  }

  if (path === "/v1/decisions") {
    return { json: { model: "laya-rl-agent", answers: toDecisions(native.answers), usage: { prompt_tokens: 3 } } };
  }

  return { status: 404, json: { error: "not found" } };
}

// Laya's answers as Bifrost's /v1/decisions sends them.
function toDecisions(answers) {
  return Object.fromEntries(Object.entries(answers).map(([name, answer]) => {
    const { type, probabilities, legend, confidence } = answer;
    return [name, {
      kind: type,
      value: answer[type],
      confidence: confidence ?? 0.5,
      ...(probabilities ? { probabilities } : {}),
      ...(legend ? { legend } : {}),
      answer_confidence: 0.6,
      action: { act_probability: 1 }
    }];
  }));
}

const state = { source: { type: "test", name: "t" }, type: "item", state: "new", title: "Disk full", message: "/var at 100%", data: {} };

test("decisions api: posts model, state and questions with the bearer key and maps kind/value back", async () => {
  const endpoint = await fakeEndpoint();
  const laya = await RemoteLaya.load({ url: `${endpoint.url}/`, model: "typesafe/auto", apiKey: KEY });

  try {
    const result = await laya.systemOne(state, questions);

    const [request] = endpoint.requests;
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/decisions");
    assert.equal(request.headers.authorization, `Bearer ${KEY}`);
    assert.equal(request.headers["content-type"], "application/json");
    assert.deepEqual(request.body, { state, questions, model: "typesafe/auto" });

    const expected = hashAnswers(state, questions).answers;
    assert.deepEqual(result.answers.attention, { type: "noul", noul: expected.attention.noul, confidence: 0.5, rl_agent: { act_probability: 1 } });
    assert.equal(result.answers.severity.type, "score");
    assert.equal(result.answers.severity.score, expected.severity.score);
    assert.deepEqual(result.answers.severity.legend, expected.severity.legend);
    assert.deepEqual(result.answers.severity.probabilities, expected.severity.probabilities);
    assert.equal(result.answers.route.choice, expected.route.choice);
    assert.deepEqual(result.answers.route.probabilities, expected.route.probabilities);
    assert.equal(result.model, "laya-rl-agent");
  }
  finally {
    await laya.close();
    await endpoint.close();
  }
});

test("decisions api: the verified Bifrost response normalizes to Laya's shape", async () => {
  const bifrost = {
    model: "laya-rl-agent",
    answers: {
      attention: { kind: "noul", value: 0.4307, confidence: 0.5693, answer_confidence: 0.5693, action: { act_probability: 1.0 } },
      route: { kind: "choice", value: "infrastructure", confidence: 0.3167, probabilities: { coding: 0.1289, general: 0.0488, infrastructure: 0.6825, security: 0.1399 }, answer_confidence: 0.6825, action: { act_probability: 1.0 } },
      severity: { kind: "score", value: 2.1127, confidence: 0.3115, probabilities: { 0: 0.0057, 1: 0.1343, 2: 0.6016, 3: 0.2584 }, legend: { 0: "normal - no problem", 1: "minor", 2: "significant", 3: "critical" }, answer_confidence: 0.6016 }
    },
    usage: { prompt_tokens: 319, total_tokens: 319 },
    extra_fields: { provider: "laya" },
    routing: { chosen: "laya" }
  };
  const endpoint = await fakeEndpoint(() => ({ json: bifrost }));
  const laya = await RemoteLaya.load({ url: endpoint.url, model: "typesafe/auto", apiKey: KEY });

  try {
    const { attention, route, severity } = questions;
    const result = await laya.systemOne(state, { attention, route, severity });

    assert.deepEqual(result.answers, {
      attention: { type: "noul", noul: 0.4307, confidence: 0.5693, rl_agent: { act_probability: 1 } },
      route: { type: "choice", choice: "infrastructure", probabilities: bifrost.answers.route.probabilities, confidence: 0.3167, rl_agent: { act_probability: 1 } },
      severity: { type: "score", score: 2.1127, probabilities: bifrost.answers.severity.probabilities, legend: bifrost.answers.severity.legend, confidence: 0.3115 }
    });
  }
  finally {
    await laya.close();
    await endpoint.close();
  }
});

test("systemone api: native answers pass through, extra fields are dropped, model is omitted when unset", async () => {
  const endpoint = await fakeEndpoint();
  const laya = await RemoteLaya.load({ url: `${endpoint.url}/v1`, api: "systemone", apiKey: KEY });

  try {
    const result = await laya.systemOne(state, questions);

    const [request] = endpoint.requests;
    assert.equal(request.url, "/v1/systemone");
    assert.equal(request.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(request.body, { state, questions }, "no model field");

    assert.deepEqual(result.answers, hashAnswers(state, questions).answers);
    assert.equal(result.latency_ms, undefined);
  }
  finally {
    await laya.close();
    await endpoint.close();
  }
});

test("systemone api: sends the model when one is configured", async () => {
  const endpoint = await fakeEndpoint();
  const laya = await RemoteLaya.load({ url: endpoint.url, api: "systemone", model: "laya-small", apiKey: KEY });

  try {
    await laya.systemOne(state, { attention: questions.attention });
    assert.equal(endpoint.requests[0].body.model, "laya-small");
  }
  finally {
    await laya.close();
    await endpoint.close();
  }
});

test("non-2xx responses fail with the status and message, never the key", async () => {
  const endpoint = await fakeEndpoint(() => ({
    status: 400,
    json: { is_bifrost_error: true, status_code: 400, error: { type: "invalid_request_error", message: "questions must not be empty" } }
  }));
  const laya = await RemoteLaya.load({ url: endpoint.url, model: "typesafe/auto", apiKey: KEY });

  try {
    await assert.rejects(laya.systemOne(state, questions), error => {
      assert.match(error.message, /returned 400: questions must not be empty/);
      assert.equal(error.status, 400);
      assert.doesNotMatch(error.message, new RegExp(KEY));
      return true;
    });
  }
  finally {
    await laya.close();
    await endpoint.close();
  }
});

test("a non-JSON error body is reported as text", async () => {
  const endpoint = await fakeEndpoint(() => ({ status: 502, json: "<html>Bad gateway</html>" }));
  const laya = await RemoteLaya.load({ url: endpoint.url, model: "m", apiKey: KEY });

  try {
    await assert.rejects(laya.systemOne(state, questions), /returned 502: <html>Bad gateway<\/html>/);
  }
  finally {
    await laya.close();
    await endpoint.close();
  }
});

test("a missing answer or an answer of the wrong type fails the call", async () => {
  let reply;
  const endpoint = await fakeEndpoint(() => reply);
  const laya = await RemoteLaya.load({ url: endpoint.url, model: "m", apiKey: KEY });

  try {
    reply = { json: { answers: { attention: { kind: "noul", value: 0.5 } } } };
    await assert.rejects(
      laya.systemOne(state, { attention: questions.attention, route: questions.route }),
      /no answer for question "route"/
    );

    reply = { json: { answers: { route: { kind: "noul", value: 0.5 } } } };
    await assert.rejects(laya.systemOne(state, { route: questions.route }), /answered choice question "route" as noul/);

    reply = { json: { answers: { attention: { kind: "noul", value: "high" } } } };
    await assert.rejects(laya.systemOne(state, { attention: questions.attention }), /without a valid noul value/);

    reply = { json: { model: "x" } };
    await assert.rejects(laya.systemOne(state, { attention: questions.attention }), /returned no answers/);
  }
  finally {
    await laya.close();
    await endpoint.close();
  }
});

test("a slow endpoint times out after timeoutMs", async () => {
  const endpoint = await fakeEndpoint(body => ({ ...defaultReply("/v1/decisions", body), delayMs: 1_000 }));
  const laya = await RemoteLaya.load({ url: endpoint.url, model: "m", apiKey: KEY, timeoutMs: 100 });

  try {
    const started = Date.now();
    await assert.rejects(laya.systemOne(state, questions), /timed out after 100 ms/);
    assert.ok(Date.now() - started < 900);
  }
  finally {
    await laya.close();
    await endpoint.close();
  }
});

test("an unreachable endpoint fails the call, not load()", async () => {
  const endpoint = await fakeEndpoint();
  const url = endpoint.url;
  await endpoint.close();

  const laya = await RemoteLaya.load({ url, model: "m", apiKey: KEY });
  try {
    await assert.rejects(laya.systemOne(state, questions), /request to http:\/\/127\.0\.0\.1:\d+\/v1\/decisions failed/);
  }
  finally {
    await laya.close();
  }
});

test("load() fails fast without a url, key, model (decisions) or with an unknown api", async () => {
  const saved = process.env.BRAINSTEM_LAYA_API_KEY;
  delete process.env.BRAINSTEM_LAYA_API_KEY;

  try {
    await assert.rejects(RemoteLaya.load({ model: "m", apiKey: KEY }), /needs a URL/);
    await assert.rejects(RemoteLaya.load({ url: "ftp://x", model: "m", apiKey: KEY }), /must be http\(s\)/);
    await assert.rejects(RemoteLaya.load({ url: "http://x", model: "m" }), /needs an API key: set BRAINSTEM_LAYA_API_KEY/);
    await assert.rejects(RemoteLaya.load({ url: "http://x", apiKey: KEY }), /needs a model/);
    await assert.rejects(RemoteLaya.load({ url: "http://x", api: "chat", apiKey: KEY }), /api must be one of/);

    process.env.TEST_REMOTE_LAYA_KEY = KEY;
    const laya = await RemoteLaya.load({ url: "http://user:pw@x/", model: "m", apiKeyEnv: "TEST_REMOTE_LAYA_KEY" });
    assert.equal(laya.endpoint, "http://x/v1/decisions", "credentials are stripped from the URL");
    assert.equal(JSON.stringify(laya).includes(KEY), false, "the key is not enumerable");
    await laya.close();
  }
  finally {
    delete process.env.TEST_REMOTE_LAYA_KEY;
    if (saved !== undefined) process.env.BRAINSTEM_LAYA_API_KEY = saved;
  }
});

test("remoteLayaOptions: a url selects remote mode and env overrides config", () => {
  assert.equal(remoteLayaOptions(undefined, {}), null);
  assert.equal(remoteLayaOptions({ model: "m" }, {}), null);

  assert.deepEqual(remoteLayaOptions({ url: "https://a" }, {}), {
    url: "https://a", api: "decisions", model: null, apiKeyEnv: "BRAINSTEM_LAYA_API_KEY", timeoutMs: 600_000, concurrency: 4
  });

  assert.deepEqual(
    remoteLayaOptions(
      { url: "https://a", api: "decisions", model: "m", apiKeyEnv: "K", timeoutMs: 5, concurrency: 2 },
      { BRAINSTEM_LAYA_URL: "https://b", BRAINSTEM_LAYA_API: "systemone", BRAINSTEM_LAYA_MODEL: "n", BRAINSTEM_LAYA_TIMEOUT_MS: "7", BRAINSTEM_LAYA_CONCURRENCY: "3" }
    ),
    { url: "https://b", api: "systemone", model: "n", apiKeyEnv: "K", timeoutMs: 7, concurrency: 3 }
  );

  assert.equal(remoteLayaOptions(null, { BRAINSTEM_LAYA_URL: "https://env" }).url, "https://env");
});

test("config schema accepts runtime.laya.remote and rejects bad values", () => {
  const spec = remote => ({ ...minimalPolicyConfig, runtime: { laya: { remote } } });

  assert.deepEqual(validateConfigSpec(spec({ url: "https://ai.example", api: "decisions", model: "typesafe/auto", apiKeyEnv: "K", timeoutMs: 600000, concurrency: 4 })), []);
  assert.ok(validateConfigSpec(spec({ url: "https://a", api: "chat" })).length > 0);
  assert.ok(validateConfigSpec(spec({ url: "ai.example" })).length > 0);
  assert.ok(validateConfigSpec(spec({ url: "https://a", apiKey: "inline" })).length > 0, "no inline key");
});

/*
 * The core decides the same with the model in-process and with
 * the same model behind an endpoint, for either API.
 */
for (const api of ["decisions", "systemone"]) {
  test(`Brainstem decides the same with remote Laya (${api}) as with local Laya`, async () => {
    const endpoint = await fakeEndpoint();
    process.env.TEST_REMOTE_LAYA_KEY = KEY;

    const local = new Brainstem({ ...minimalPolicyConfig, runtime: { laya: { modelDir: "/m" } } }, { layaModule: HASH_LAYA });
    const remote = new Brainstem({
      ...minimalPolicyConfig,
      runtime: {
        laya: {
          // Ignored in remote mode.
          workers: 3,
          modelDir: "/m",
          remote: { url: endpoint.url, api, model: "typesafe/auto", apiKeyEnv: "TEST_REMOTE_LAYA_KEY", concurrency: 2 }
        }
      }
    }, { layaModule: HASH_LAYA });

    await local.start();
    await remote.start();

    try {
      assert.ok(remote.laya instanceof RemoteLaya);
      assert.equal(remote.evaluationConcurrency, 2);
      assert.notEqual(remote.cacheKey, local.cacheKey, "a remote backend has its own decision cache");

      const observations = Array.from({ length: 12 }, (_, index) => ({
        id: `obs-${index}`,
        source: { type: "test", name: "t" },
        type: "item",
        state: index % 2 ? "firing" : "new",
        title: `Observation ${index}`,
        message: `message ${index * 7}`
      }));

      const strip = decision => {
        const { timestamp: _ignored, ...payload } = decision.payload;
        return payload;
      };

      const fromLocal = [];
      const fromRemote = [];
      for (const fields of observations) {
        fromLocal.push(strip(await local.process(createObservation(fields))));
        fromRemote.push(strip(await remote.process(createObservation(fields))));
      }

      assert.deepEqual(fromRemote, fromLocal);
      assert.ok(new Set(fromLocal.map(item => item.decision)).size > 1, "the fixture produces varied decisions");
      assert.ok(endpoint.requests.every(request => request.url === `/v1/${api}`));
    }
    finally {
      await local.close();
      await remote.close();
      await endpoint.close();
      delete process.env.TEST_REMOTE_LAYA_KEY;
    }
  });
}

test("Brainstem with remote Laya evaluates in parallel up to remote.concurrency", async () => {
  const endpoint = await fakeEndpoint(body => ({ ...defaultReply("/v1/decisions", body), delayMs: 100 }));
  process.env.TEST_REMOTE_LAYA_KEY = KEY;

  const brainstem = new Brainstem({
    ...minimalPolicyConfig,
    runtime: { laya: { remote: { url: endpoint.url, model: "m", apiKeyEnv: "TEST_REMOTE_LAYA_KEY", concurrency: 3 } } }
  });
  await brainstem.start();

  try {
    const observation = id => createObservation({ id, source: { type: "test", name: "t" }, type: "item", state: "new", title: `T ${id}`, message: "m" });

    const single = Date.now();
    await brainstem.process(observation("x"));
    const one = Date.now() - single;

    const started = Date.now();
    await Promise.all(["a", "b", "c"].map(id => brainstem.process(observation(id))));
    const three = Date.now() - started;

    assert.ok(three < one * 2, `three evaluations took ${three} ms, one took ${one} ms`);
  }
  finally {
    await brainstem.close();
    await endpoint.close();
    delete process.env.TEST_REMOTE_LAYA_KEY;
  }
});

test("Brainstem.reconfigure reloads when the remote endpoint changes, and switches local/remote", async () => {
  const endpoint = await fakeEndpoint();
  process.env.TEST_REMOTE_LAYA_KEY = KEY;
  const remote = extra => ({ url: endpoint.url, model: "m", apiKeyEnv: "TEST_REMOTE_LAYA_KEY", ...extra });

  const brainstem = new Brainstem({ ...minimalPolicyConfig, runtime: { laya: { remote: remote() } } }, { layaModule: HASH_LAYA });
  await brainstem.start();

  try {
    const first = brainstem.laya;
    const key = brainstem.cacheKey;

    await brainstem.reconfigure({ ...minimalPolicyConfig, runtime: { laya: { remote: remote() } } });
    assert.equal(brainstem.laya, first, "same endpoint keeps the client");
    assert.equal(brainstem.cacheKey, key);

    await brainstem.reconfigure({ ...minimalPolicyConfig, runtime: { laya: { remote: remote({ concurrency: 6 }) } } });
    assert.notEqual(brainstem.laya, first, "changed options reload");
    assert.equal(brainstem.evaluationConcurrency, 6);
    assert.equal(brainstem.cacheKey, key, "concurrency does not change decisions");

    await brainstem.reconfigure({ ...minimalPolicyConfig, runtime: { laya: { remote: remote({ model: "other" }) } } });
    assert.notEqual(brainstem.cacheKey, key, "another model invalidates cached decisions");

    await brainstem.reconfigure({ ...minimalPolicyConfig, runtime: { laya: { modelDir: "/m" } } });
    assert.equal(brainstem.laya instanceof RemoteLaya, false, "back to local Laya");
    assert.equal(brainstem.evaluationConcurrency, 1);
    assert.equal(first.closed, true);
  }
  finally {
    await brainstem.close();
    await endpoint.close();
    delete process.env.TEST_REMOTE_LAYA_KEY;
  }
});
