import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import config from "../brainstem.config.example.mjs";
import { Brainstem, createObservation } from "../src/core/brainstem.mjs";
import { SqliteRecordStore } from "../src/core/record-stores.mjs";
import { BrainstemRuntime } from "../src/runtime/runtime.mjs";
import httpHealthPlugin from "../plugins/http-health/index.mjs";
import githubPlugin from "../plugins/github/index.mjs";
import httpJsonPlugin from "../plugins/http-json/index.mjs";
import opencodeRunnerPlugin from "../plugins/opencode-runner/index.mjs";
import { MemoryPluginStateStore } from "../src/runtime/plugin-state.mjs";
import { createDestinationContext, createOutputEnvelope } from "../src/sdk/index.mjs";
import { evaluateCertificate } from "../plugins/tls-certificate/check.mjs";
import { shouldEmitCertificateObservation } from "../plugins/tls-certificate/state.mjs";
import { fetchIssues, fetchOwnerRepos } from "../plugins/github/api.mjs";
import { normalizeConfig as normalizeGithubConfig } from "../plugins/github/config.mjs";
import { toObservation as toIssueObservation, toPullRequestObservation } from "../plugins/github/observation.mjs";
import { toObservation as emailToObservation } from "../plugins/email-imap/observation.mjs";
import { normalizeMessage as normalizeEmailMessage } from "../plugins/email-imap/imap.mjs";

const minimalPolicyConfig = {
  policy: config.policy,
  laya: config.laya
};

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {}
};

test("input checkpoints commit after successful processing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-checkpoint-success-"));
  const pluginPath = join(dir, "checkpoint-plugin.mjs");
  const checkpointPath = join(dir, "checkpoints.json");

  await writeFile(pluginPath, checkpointPluginSource());

  const runtime = new BrainstemRuntime({
    brainstem: fakeBrainstem(),
    config: checkpointConfig(checkpointPath),
    logger: silentLogger,
    plugins: [
      {
        id: "checkpoint-test-input",
        module: pluginPath
      }
    ]
  });

  await runtime.runOnce();

  const saved = JSON.parse(
    await readFile(checkpointPath, "utf8")
  );

  assert.deepEqual(saved, {
    "checkpoint-test-input": {
      count: 1
    }
  });
});

test("processing failures keep the observation queued and still commit the checkpoint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-checkpoint-failure-"));
  const pluginPath = join(dir, "checkpoint-plugin.mjs");
  const checkpointPath = join(dir, "checkpoints.json");

  await writeFile(pluginPath, checkpointPluginSource());

  const runtime = new BrainstemRuntime({
    brainstem: fakeBrainstem({ fail: true }),
    config: checkpointConfig(checkpointPath),
    logger: silentLogger,
    plugins: [
      {
        id: "checkpoint-test-input",
        module: pluginPath,
        retry: {
          attempts: 1
        }
      }
    ]
  });

  await assert.rejects(
    () => runtime.runOnce(),
    /pipeline job\(s\) failed: process failed/
  );

  // The observation is stored as a decide job, so the
  // checkpoint may move on.
  assert.deepEqual(
    JSON.parse(await readFile(checkpointPath, "utf8")),
    { "checkpoint-test-input": { count: 1 } }
  );

  const [job] = await runtime.transport.listJobs({});
  assert.equal(job.queue, "decide");
  assert.equal(job.state, "ready");
  assert.equal(job.lastError, "process failed");
  assert.ok(job.runAt > Date.now());
});

test("checkpoint.afterCommit runs after the checkpoint is stored, and its errors don't fail the poll", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-after-commit-"));
  const pluginPath = join(dir, "after-commit-plugin.mjs");
  const checkpointPath = join(dir, "checkpoints.json");
  const seenPath = join(dir, "seen.json");

  await writeFile(pluginPath, afterCommitPluginSource({ checkpointPath, seenPath }));

  const runtime = new BrainstemRuntime({
    brainstem: fakeBrainstem(),
    config: checkpointConfig(checkpointPath),
    logger: silentLogger,
    plugins: [{ id: "after-commit-input", module: pluginPath }]
  });

  await runtime.runOnce();

  // The first callback saw the committed checkpoint; the second
  // threw, and the poll still completed.
  assert.deepEqual(
    JSON.parse(await readFile(seenPath, "utf8")),
    { "after-commit-input": { count: 1 } }
  );
  assert.deepEqual(
    JSON.parse(await readFile(checkpointPath, "utf8")),
    { "after-commit-input": { count: 1 } }
  );
});

test("checkpoint.afterCommit does not run when the poll fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-after-commit-fail-"));
  const pluginPath = join(dir, "after-commit-plugin.mjs");
  const checkpointPath = join(dir, "checkpoints.json");
  const seenPath = join(dir, "seen.json");

  await writeFile(pluginPath, afterCommitPluginSource({ checkpointPath, seenPath, fail: true }));

  const runtime = new BrainstemRuntime({
    brainstem: fakeBrainstem(),
    config: checkpointConfig(checkpointPath),
    logger: silentLogger,
    plugins: [{ id: "after-commit-input", module: pluginPath }]
  });

  await runtime.runOnce().catch(() => {});

  assert.equal(existsSync(seenPath), false);
  assert.equal(existsSync(checkpointPath), false);
});

test("sqlite core records are reused after restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-records-"));
  const databasePath = join(dir, "records.sqlite");

  const observation = createObservation({
    id: "persist:test:1",
    source: {
      type: "test",
      name: "persist"
    },
    type: "status",
    state: "open",
    title: "Persistent test",
    message: "Should be evaluated once"
  });

  const firstCounter = { count: 0 };
  const first = new Brainstem(minimalPolicyConfig, {
    store: new SqliteRecordStore({
      path: databasePath
    })
  });

  first.laya = fakeLaya(firstCounter);
  await first.process(observation);
  await first.close();

  const secondCounter = { count: 0 };
  const second = new Brainstem(minimalPolicyConfig, {
    store: new SqliteRecordStore({
      path: databasePath
    })
  });

  second.laya = fakeLaya(secondCounter);
  await second.process({
    ...observation,
    payload: {
      ...observation.payload,
      timestamp: new Date().toISOString()
    }
  });
  await second.close();

  assert.ok(firstCounter.count > 0);
  assert.equal(secondCounter.count, 0);
});

test("destination failures do not block input checkpoints by default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-destination-nonblocking-"));
  const pluginPath = join(dir, "checkpoint-plugin.mjs");
  const destinationPath = join(dir, "failing-destination.mjs");
  const checkpointPath = join(dir, "checkpoints.json");

  await writeFile(pluginPath, checkpointPluginSource());
  await writeFile(destinationPath, failingDestinationPluginSource());

  const runtime = new BrainstemRuntime({
    brainstem: fakeBrainstem({
      decision: "queue",
      route: "coding"
    }),
    config: checkpointConfig(checkpointPath),
    logger: silentLogger,
    plugins: [
      {
        id: "checkpoint-test-input",
        module: pluginPath,
        retry: {
          attempts: 1
        }
      }
    ],
    destinations: [
      {
        module: destinationPath,
        decisions: ["queue"]
      }
    ]
  });

  await assert.rejects(
    () => runtime.runOnce(),
    /destination exploded/
  );

  const saved = JSON.parse(
    await readFile(checkpointPath, "utf8")
  );

  assert.deepEqual(saved, {
    "checkpoint-test-input": {
      count: 1
    }
  });

  const [delivery] = await runtime.deliveries.list({});
  assert.equal(delivery.status, "failed");
  assert.equal(delivery.attempts, 1);
  assert.equal(delivery.lastError, "destination exploded");
});

test("blockInputOnFailure is ignored: the checkpoint commits and the delivery is retried on its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-destination-blocking-"));
  const pluginPath = join(dir, "checkpoint-plugin.mjs");
  const destinationPath = join(dir, "failing-destination.mjs");
  const checkpointPath = join(dir, "checkpoints.json");
  const baseConfig = checkpointConfig(checkpointPath);

  await writeFile(pluginPath, checkpointPluginSource());
  await writeFile(destinationPath, failingDestinationPluginSource());

  const runtime = new BrainstemRuntime({
    brainstem: fakeBrainstem({
      decision: "queue",
      route: "coding"
    }),
    config: {
      ...baseConfig,
      runtime: {
        ...baseConfig.runtime,
        destinations: {
          blockInputOnFailure: true
        }
      }
    },
    logger: silentLogger,
    plugins: [
      {
        id: "checkpoint-test-input",
        module: pluginPath,
        retry: {
          attempts: 1
        }
      }
    ],
    destinations: [
      {
        module: destinationPath,
        decisions: ["queue"]
      }
    ]
  });

  await assert.rejects(
    () => runtime.runOnce(),
    /destination exploded/
  );

  assert.deepEqual(
    JSON.parse(await readFile(checkpointPath, "utf8")),
    { "checkpoint-test-input": { count: 1 } }
  );

  const [job] = await runtime.transport.listJobs({});
  assert.equal(job.queue, "deliver");
  assert.equal(job.state, "ready");
});

test("http health input emits unhealthy observations", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async () => ({
    status: 503,
    statusText: "Service Unavailable"
  });

  try {
    const observations = [];

    for await (
      const observation of httpHealthPlugin.inputs.check.poll({
        config: {
          url: "https://example.com/health",
          name: "example",
          minimumDecisionOnFailure: "dispatch"
        },
        signal: new AbortController().signal,
        observation: createObservation
      })
    ) {
      observations.push(observation);
    }

    assert.equal(observations.length, 1);
    assert.equal(observations[0].payload.source.type, "http");
    assert.equal(observations[0].payload.type, "health_check");
    assert.equal(observations[0].payload.state, "unhealthy");
    assert.equal(observations[0].payload.facts.minimum_decision, "dispatch");
    assert.equal(observations[0].payload.data.status, 503);
  }
  finally {
    globalThis.fetch = originalFetch;
  }
});

test("http health input respects failure and recovery thresholds", async () => {
  const originalFetch = globalThis.fetch;
  const statuses = [503, 503, 503, 200, 200];
  let checkpoint;
  const emitted = [];

  globalThis.fetch = async () => {
    const status = statuses.shift();

    return {
      status,
      statusText:
        status === 200
          ? "OK"
          : "Service Unavailable"
    };
  };

  try {
    for (let index = 0; index < 5; index += 1) {
      const deferred = { value: undefined };

      const ctx = {
        config: {
          url: "https://example.com/health",
          name: "example",
          failureThreshold: 3,
          recoveryThreshold: 2,
          minimumDecisionOnFailure: "dispatch"
        },
        signal: new AbortController().signal,
        observation: createObservation,
        checkpoint: {
          async get() {
            return checkpoint;
          },
          defer(value) {
            deferred.value = value;
          }
        }
      };

      for await (const observation of httpHealthPlugin.inputs.check.poll(ctx)) {
        emitted.push(observation.payload.state);
      }

      checkpoint = deferred.value;
    }
  }
  finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(emitted, [
    "unhealthy",
    "healthy"
  ]);
});

test("http health input does not repeat unchanged unhealthy observations", async () => {
  const originalFetch = globalThis.fetch;
  let checkpoint;
  const emitted = [];

  globalThis.fetch = async () => ({
    status: 503,
    statusText: "Service Unavailable"
  });

  try {
    for (let index = 0; index < 3; index += 1) {
      const deferred = { value: undefined };

      for await (
        const observation of httpHealthPlugin.inputs.check.poll({
          config: {
            url: "https://example.com/health",
            name: "example"
          },
          signal: new AbortController().signal,
          observation: createObservation,
          checkpoint: {
            async get() {
              return checkpoint;
            },
            defer(value) {
              deferred.value = value;
            }
          }
        })
      ) {
        emitted.push(observation.payload.state);
      }

      checkpoint = deferred.value;
    }
  }
  finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(emitted, [
    "unhealthy"
  ]);
});

test("email imap parser extracts body without transport headers", async () => {
  const message = await normalizeEmailMessage(
    {
      uid: 7,
      source: Buffer.from(
        "From: Alice <alice@example.com>\r\n" +
        "To: Bob <bob@example.com>\r\n" +
        "Subject: server is down\r\n" +
        "Received: by mx.example.test\r\n" +
        "Content-Type: text/plain; charset=utf-8\r\n" +
        "\r\n" +
        "hey bob,\r\n\r\nSERVER is down please get it back up asap\r\n"
      ),
      flags: []
    },
    {
      maxBytes: 8192
    }
  );

  assert.equal(message.subject, "server is down");
  assert.equal(message.from[0].address, "alice@example.com");
  assert.match(message.snippet, /SERVER is down/);
  assert.doesNotMatch(message.snippet, /Received:/);
});

test("email imap input normalizes email observations", () => {
  const observation = emailToObservation(
    {
      observation: createObservation
    },
    {
      user: "bob@example.com"
    },
    {
      uid: 42,
      messageId: "message-id",
      subject: "Can you look at this?",
      from: [
        {
          name: "Alice",
          address: "alice@example.com"
        }
      ],
      to: [],
      date: "2026-01-01T00:00:00.000Z",
      flags: [],
      snippet: "The production API is returning errors."
    }
  );

  assert.equal(observation.payload.id, "email:bob@example.com:42");
  assert.equal(observation.payload.source.type, "email");
  assert.equal(observation.payload.type, "message");
  assert.match(observation.payload.message, /production API/);
});

test("tls certificate emission only repeats when changed or due", () => {
  const target = {
    emitHealthy: true,
    repeatAfterMs: null
  };

  const result = {
    state: "expiring",
    ok: false,
    error: "Certificate expires soon",
    authorized: true,
    authorizationError: null,
    validTo: "2026-01-05T00:00:00.000Z",
    fingerprint256: "AA:BB",
    subject: null,
    issuer: null,
    checkedAt: "2026-01-01T00:00:00.000Z"
  };

  const first = shouldEmitCertificateObservation({
    target,
    result,
    now: Date.parse("2026-01-01T00:00:00.000Z")
  });

  const second = shouldEmitCertificateObservation({
    target,
    result: {
      ...result,
      checkedAt: "2026-01-01T01:00:00.000Z"
    },
    previous: first.next,
    now: Date.parse("2026-01-01T01:00:00.000Z")
  });

  const repeated = shouldEmitCertificateObservation({
    target: {
      ...target,
      repeatAfterMs: 60 * 60 * 1000
    },
    result,
    previous: first.next,
    now: Date.parse("2026-01-01T02:00:00.000Z")
  });

  assert.equal(first.emit, true);
  assert.equal(second.emit, false);
  assert.equal(repeated.emit, true);
});

test("tls certificate evaluation detects expiring certificates", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");

  const result = evaluateCertificate(
    {
      warnDays: 14,
      criticalDays: 3,
      checkAuthorization: true
    },
    {
      authorized: true,
      authorizationError: null,
      certificate: {
        valid_to: "Jan 05 00:00:00 2026 GMT",
        fingerprint256: "AA:BB"
      }
    },
    now
  );

  assert.equal(result.state, "expiring");
  assert.equal(result.daysRemaining, 4);
});

test("http json destination posts output envelope", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });

    return {
      ok: true,
      status: 204,
      statusText: "No Content"
    };
  };

  try {
    await httpJsonPlugin.destinations.default.handle(
      {
        config: {
          url: "http://127.0.0.1:8787",
          headers: {
            "x-test": "yes"
          }
        },
        signal: new AbortController().signal,
        logger: silentLogger,
        idempotencyKey: "api-hook:http:example:health:r1:e1"
      },
      createOutputEnvelope({
        idempotencyKey: "api-hook:http:example:health:r1:e1",
        decision: {
          version: "1",
          kind: "decision",
          payload: {
            observation_id: "http:example:health",
            decision: "dispatch",
            route: "infrastructure"
          }
        },
        observation: {
          version: "1",
          kind: "observation",
          payload: {
            id: "http:example:health",
            source: {
              type: "http",
              name: "example"
            },
            type: "health_check",
            state: "unhealthy",
            title: "example is unhealthy",
            message: "example failed"
          }
        },
        input: {
          id: "api-health",
          plugin: "@brainstem/http-health",
          name: "check",
          module: "./plugins/http-health/index.mjs"
        },
        destination: {
          id: "api-hook",
          plugin: "@brainstem/http-json",
          name: "default",
          module: "./plugins/http-json/index.mjs"
        }
      })
    );
  }
  finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8787");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers["content-type"], "application/json");
  assert.equal(calls[0].options.headers["x-test"], "yes");
  assert.equal(
    calls[0].options.headers["idempotency-key"],
    "api-hook:http:example:health:r1:e1"
  );

  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.version, "1");
  assert.equal(body.kind, "brainstem.output");
  assert.equal(
    body.payload.observation.payload.id,
    "http:example:health"
  );
  assert.equal(
    body.payload.decision.payload.decision,
    "dispatch"
  );
  assert.equal(body.payload.input.id, "api-health");
  assert.equal(body.payload.destination.id, "api-hook");
  assert.equal(body.payload.idempotencyKey, "api-hook:http:example:health:r1:e1");
});

test("opencode runner destination calls server API and logs events", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const logs = [];

  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });

    if (String(url).includes("/event")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        body: asyncIterable([
          "event: message\n" +
          "data: {\"type\":\"message\",\"sessionID\":\"ses_test\",\"text\":\"done\"}\n\n"
        ])
      };
    }

    if (String(url).endsWith("/session?directory=%2Ftmp%2Fbrainstem-test")) {
      return jsonResponse({
        id: "ses_test",
        title: "Brainstem task"
      });
    }

    if (String(url).includes("/session/ses_test/prompt_async")) {
      return noContentResponse();
    }

    if (String(url).includes("/session/status")) {
      return jsonResponse({});
    }

    if (String(url).includes("/session/ses_test/message")) {
      return jsonResponse([
        {
          info: {
            id: "msg_user",
            role: "user",
            sessionID: "ses_test"
          },
          parts: [
            {
              type: "text",
              text: "Fix bug"
            }
          ]
        },
        {
          info: {
            id: "msg_test",
            role: "assistant",
            sessionID: "ses_test"
          },
          parts: [
            {
              type: "text",
              text: "I would inspect the failing test and patch the runner."
            }
          ]
        }
      ]);
    }

    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await opencodeRunnerPlugin.destinations.default.handle(
      {
        config: {
          serverUrl: "http://opencode.test",
          dir: "/tmp/brainstem-test",
          systemPrompt: "Use the test instructions.",
          timeoutMs: 5_000,
          waitForCompletion: true,
          initialStatusDelayMs: 0
        },
        signal: new AbortController().signal,
        logger: captureLogger(logs)
      },
      outputEnvelope({
        decision: {
          version: "1",
          kind: "decision",
          payload: {
            observation_id: "github:repo:issue:1",
            decision: "queue",
            route: "coding"
          }
        },
        observation: {
          version: "1",
          kind: "observation",
          payload: {
            id: "github:repo:issue:1",
            source: {
              type: "github",
              name: "repo"
            },
            type: "issue",
            state: "open",
            title: "Fix bug",
            message: "Something is broken"
          }
        }
      })
    );
  }
  finally {
    globalThis.fetch = originalFetch;
  }

  assert.ok(calls.some(call => call.url.includes("/session?")));
  assert.ok(calls.some(call => call.url.includes("/event?")));
  assert.ok(calls.some(call => call.url.includes("/session/ses_test/prompt_async")));
  assert.ok(calls.some(call => call.url.includes("/session/status")));
  assert.ok(calls.some(call => call.url.includes("/session/ses_test/message")));
  assert.ok(
    logs.some(log => log.message === "opencode api runner started")
  );
  assert.ok(
    logs.some(log => log.message === "opencode api event")
  );
  assert.ok(
    logs.some(log =>
      log.message === "opencode assistant output" &&
      log.fields.text === "I would inspect the failing test and patch the runner."
    )
  );
  assert.ok(
    logs.some(log => log.message === "opencode api runner completed")
  );
});

test("opencode runner resumes the session of a retried delivery", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const store = new MemoryPluginStateStore();
  let failPrompt = true;

  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? "GET" });

    if (String(url).includes("/event?")) {
      return { ok: true, status: 200, statusText: "OK", body: asyncIterable([]) };
    }

    if (String(url).includes("/session?")) {
      return jsonResponse({ id: "ses_retry", title: "Brainstem task" });
    }

    if (String(url).includes("/session/ses_retry/prompt_async")) {
      if (failPrompt) {
        failPrompt = false;
        throw new Error("connection reset");
      }
      return noContentResponse();
    }

    if (String(url).includes("/session/status")) {
      return jsonResponse({});
    }

    if (String(url).includes("/session/ses_retry/message")) {
      return jsonResponse([]);
    }

    throw new Error(`unexpected fetch ${url}`);
  };

  const context = attempt => createDestinationContext({
    config: { serverUrl: "http://opencode.test", dir: "/tmp/brainstem-test", timeoutMs: 5_000 },
    signal: new AbortController().signal,
    logger: silentLogger,
    stateStore: store,
    plugin: "@brainstem/opencode-runner",
    destination: "default",
    idempotencyKey: "runner:github:repo:issue:1:r1:e1",
    attempt
  });

  const output = outputEnvelope({
    decision: { version: "1", kind: "decision", payload: { observation_id: "github:repo:issue:1", decision: "queue", route: "coding" } },
    observation: {
      version: "1",
      kind: "observation",
      payload: { id: "github:repo:issue:1", source: { type: "github", name: "repo" }, type: "issue", state: "open", title: "Fix bug", message: "Broken" }
    }
  });

  try {
    await assert.rejects(
      () => opencodeRunnerPlugin.destinations.default.handle(context(1), output),
      /connection reset/
    );
    await opencodeRunnerPlugin.destinations.default.handle(context(2), output);
  }
  finally {
    globalThis.fetch = originalFetch;
  }

  const created = calls.filter(call => call.url.includes("/session?") && call.method === "POST");
  assert.equal(created.length, 1, "the retry must reuse the first session");
  assert.equal(calls.filter(call => call.url.includes("/prompt_async")).length, 2);

  // Finished deliveries do not leave session state behind.
  assert.equal(
    await store.get("destination:@brainstem/opencode-runner:default", "session:runner:github:repo:issue:1:r1:e1"),
    undefined
  );
});

test("github issues input emits only new or changed observations", async () => {
  const originalFetch = globalThis.fetch;
  let issue = githubIssue({
    number: 7,
    title: "Initial issue",
    updatedAt: "2026-01-01T00:00:00Z"
  });
  let checkpoint;

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    async json() {
      return [issue];
    }
  });

  async function poll() {
    const deferred = { value: undefined };
    const observations = [];

    for await (
      const observation of githubPlugin.inputs.issues.poll({
        config: {
          repo: "owner/repo",
          state: "all",
          startFromNow: false,
          perPage: 10,
          maxPages: 1
        },
        signal: new AbortController().signal,
        observation: createObservation,
        checkpoint: {
          async get() {
            return checkpoint;
          },
          defer(value) {
            deferred.value = value;
          }
        }
      })
    ) {
      observations.push(observation.payload.title);
    }

    checkpoint = deferred.value;
    return observations;
  }

  try {
    assert.deepEqual(await poll(), [
      "Initial issue"
    ]);
    assert.deepEqual(await poll(), []);

    issue = githubIssue({
      number: 7,
      title: "Updated issue",
      updatedAt: "2026-01-01T01:00:00Z"
    });

    assert.deepEqual(await poll(), [
      "Updated issue"
    ]);
  }
  finally {
    globalThis.fetch = originalFetch;
  }
});

test("github issues input with emit new emits each issue once", async () => {
  const originalFetch = globalThis.fetch;
  let issues = [githubIssue({ number: 7, title: "First", updatedAt: "2026-01-01T00:00:00Z" })];
  let checkpoint;

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    async json() {
      return issues;
    }
  });

  async function poll() {
    const deferred = { value: undefined };
    const titles = [];

    for await (
      const observation of githubPlugin.inputs.issues.poll({
        config: { repo: "owner/repo", startFromNow: false, emit: "new", perPage: 10, maxPages: 1 },
        signal: new AbortController().signal,
        observation: createObservation,
        checkpoint: {
          async get() {
            return checkpoint;
          },
          defer(value) {
            deferred.value = value;
          }
        }
      })
    ) {
      titles.push(observation.payload.title);
    }

    checkpoint = deferred.value;
    return titles;
  }

  try {
    assert.deepEqual(await poll(), ["First"]);

    issues = [
      githubIssue({ number: 7, title: "First, edited", updatedAt: "2026-01-01T01:00:00Z" }),
      githubIssue({ number: 8, title: "Second", updatedAt: "2026-01-01T01:00:00Z" })
    ];

    assert.deepEqual(await poll(), ["Second"]);
    assert.deepEqual(await poll(), []);
  }
  finally {
    globalThis.fetch = originalFetch;
  }
});

test("github issues input rejects an unknown emit", () => {
  assert.throws(
    () => normalizeGithubConfig({ repo: "owner/repo", emit: "all" }),
    /config.emit must be 'changes' or 'new'/
  );
});

test("github issues input can start from current state without emitting old issues", async () => {
  const originalFetch = globalThis.fetch;
  let checkpoint;

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    async json() {
      return [
        githubIssue({
          number: 8,
          title: "Existing issue",
          updatedAt: "2026-01-01T00:00:00Z"
        })
      ];
    }
  });

  const deferred = { value: undefined };
  const observations = [];

  try {
    for await (
      const observation of githubPlugin.inputs.issues.poll({
        config: {
          repo: "owner/repo"
        },
        signal: new AbortController().signal,
        observation: createObservation,
        checkpoint: {
          async get() {
            return checkpoint;
          },
          defer(value) {
            deferred.value = value;
          }
        }
      })
    ) {
      observations.push(observation);
    }
  }
  finally {
    globalThis.fetch = originalFetch;
  }

  checkpoint = deferred.value;

  assert.deepEqual(observations, []);
  assert.equal(
    checkpoint.issues[8].state,
    "open"
  );
});

test("github issues input paginates and defaults to all states", async () => {
  const originalFetch = globalThis.fetch;
  const pages = [];

  globalThis.fetch = async url => {
    const parsed = new URL(url);
    const page = Number(parsed.searchParams.get("page"));

    pages.push({
      page,
      state: parsed.searchParams.get("state"),
      sort: parsed.searchParams.get("sort")
    });

    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async json() {
        if (page === 1) {
          return [
            { number: 1, state: "open" },
            { number: 2, state: "closed" }
          ];
        }

        return [
          { number: 3, state: "open" }
        ];
      }
    };
  };

  try {
    const issues = await fetchIssues(
      normalizeGithubConfig({
        repo: "owner/repo",
        perPage: 2,
        maxPages: 3
      })
    );

    assert.deepEqual(
      issues.map(issue => issue.number),
      [1, 2, 3]
    );
    assert.deepEqual(
      pages.map(page => page.page),
      [1, 2]
    );
    assert.equal(pages[0].state, "all");
    assert.equal(pages[0].sort, "updated");
  }
  finally {
    globalThis.fetch = originalFetch;
  }
});

test("github issues input with owner polls every repository of the owner", async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  let repos = [
    githubRepo("me/alpha"),
    githubRepo("me/beta"),
    githubRepo("me/old", { archived: true }),
    githubRepo("me/quiet", { has_issues: false }),
    githubRepo("me/skipped"),
    githubRepo("other/theirs")
  ];
  let issues = {
    "me/alpha": [githubIssue({ number: 1, title: "Alpha one", updatedAt: "2026-01-01T00:00:00Z" })],
    "me/beta": [githubIssue({ number: 1, title: "Beta one", updatedAt: "2026-01-01T00:00:00Z" })],
    "me/skipped": [githubIssue({ number: 9, title: "Skipped", updatedAt: "2026-01-01T00:00:00Z" })]
  };
  let failing = new Set();
  let checkpoint;

  globalThis.fetch = async (url, init) => {
    const parsed = new URL(url);

    requested.push(parsed.pathname);

    const json = (() => {
      if (parsed.pathname === "/users/me") {
        return { login: "me", type: "User" };
      }

      if (parsed.pathname === "/user/repos") {
        assert.equal(init.headers.authorization, "Bearer secret");
        assert.equal(parsed.searchParams.get("affiliation"), "owner");
        return repos;
      }

      const repo = parsed.pathname.match(/^\/repos\/(.+)\/issues$/)?.[1];

      if (failing.has(repo)) {
        return null;
      }

      return issues[repo] ?? [];
    })();

    return {
      ok: json !== null,
      status: json === null ? 502 : 200,
      statusText: json === null ? "Bad Gateway" : "OK",
      async json() {
        return json;
      }
    };
  };

  const warnings = [];

  async function poll() {
    const deferred = { value: undefined };
    const ids = [];

    for await (
      const observation of githubPlugin.inputs.issues.poll({
        config: { owner: "me", exclude: ["skipped"], token: "secret", emit: "new", state: "open" },
        signal: new AbortController().signal,
        observation: createObservation,
        logger: { warn: (message, fields) => warnings.push(fields.repo) },
        checkpoint: {
          async get() {
            return checkpoint;
          },
          defer(value) {
            deferred.value = value;
          }
        }
      })
    ) {
      ids.push(observation.payload.id);
    }

    checkpoint = deferred.value;
    return ids;
  }

  try {
    // First poll: startFromNow records the current issues silently.
    assert.deepEqual(await poll(), []);
    assert.deepEqual(checkpoint.repos, ["me/alpha", "me/beta"]);
    assert.deepEqual(Object.keys(checkpoint.issues).sort(), ["me/alpha#1", "me/beta#1"]);
    assert.ok(!requested.some(path => /old|quiet|skipped|theirs/.test(path)));

    // A new issue in a known repo, the same number in another repo, and
    // a repository created since: its old issue stays quiet, its new one
    // is emitted. A failing repository doesn't stop the others.
    const later = new Date(Date.now() + 60_000).toISOString();

    repos = [...repos, githubRepo("me/fresh")];
    issues = {
      ...issues,
      "me/alpha": [
        ...issues["me/alpha"],
        githubIssue({ number: 2, title: "Alpha two", updatedAt: later })
      ],
      "me/beta": [
        ...issues["me/beta"],
        githubIssue({ number: 2, title: "Beta two", updatedAt: later })
      ],
      "me/fresh": [
        githubIssue({ number: 1, title: "Fresh backlog", updatedAt: "2026-01-01T00:00:00Z" }),
        { ...githubIssue({ number: 2, title: "Fresh new", updatedAt: later }), created_at: later }
      ]
    };
    failing = new Set(["me/beta"]);

    assert.deepEqual(await poll(), [
      "github:me/alpha:issue:2",
      "github:me/fresh:issue:2"
    ]);
    assert.deepEqual(warnings, ["me/beta"]);
    assert.deepEqual(checkpoint.repos, ["me/alpha", "me/beta", "me/fresh"]);

    failing = new Set();

    assert.deepEqual(await poll(), ["github:me/beta:issue:2"]);
    assert.deepEqual(await poll(), []);
  }
  finally {
    globalThis.fetch = originalFetch;
  }
});

test("github issues input with owner lists an organization's repositories", async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];

  globalThis.fetch = async url => {
    const parsed = new URL(url);

    requested.push(`${parsed.pathname}?type=${parsed.searchParams.get("type")}`);

    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async json() {
        return parsed.pathname === "/users/acme"
          ? { login: "acme", type: "Organization" }
          : [githubRepo("acme/site")];
      }
    };
  };

  try {
    assert.deepEqual(
      await fetchOwnerRepos(normalizeGithubConfig({ owner: "acme" })),
      ["acme/site"]
    );
    assert.deepEqual(requested, ["/users/acme?type=null", "/orgs/acme/repos?type=all"]);
  }
  finally {
    globalThis.fetch = originalFetch;
  }
});

test("github issues input needs exactly one of repo and owner", () => {
  assert.throws(() => normalizeGithubConfig({}), /config.repo .* or config.owner/);
  assert.throws(() => normalizeGithubConfig({ repo: "a/b", owner: "a" }), /not both/);
  assert.throws(() => normalizeGithubConfig({ owner: "a", exclude: "b" }), /exclude must be a list/);
  assert.deepEqual(normalizeGithubConfig({ owner: "a", exclude: ["b", "c/d"] }).exclude, ["a/b", "c/d"]);
});

test("github pull_requests input emits new pull requests, skipping drafts until they are ready", async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  let pulls = {
    "me/alpha": [githubPull({ number: 3, title: "Existing" })],
    "me/quiet": [githubPull({ number: 1, title: "Quiet repo" })]
  };
  let checkpoint;

  globalThis.fetch = async url => {
    const parsed = new URL(url);

    requested.push(parsed.pathname);

    const json =
      parsed.pathname === "/users/me" ? { login: "me", type: "User" } :
      parsed.pathname === "/users/me/repos" ? [githubRepo("me/alpha"), githubRepo("me/quiet", { has_issues: false })] :
      pulls[parsed.pathname.match(/^\/repos\/(.+)\/pulls$/)?.[1]] ?? [];

    return { ok: true, status: 200, statusText: "OK", async json() { return json; } };
  };

  async function poll() {
    const deferred = { value: undefined };
    const observations = [];

    for await (
      const observation of githubPlugin.inputs.pull_requests.poll({
        config: { owner: "me", emit: "new", state: "open", minimumDecision: "dispatch" },
        signal: new AbortController().signal,
        observation: createObservation,
        checkpoint: {
          async get() {
            return checkpoint;
          },
          defer(value) {
            deferred.value = value;
          }
        }
      })
    ) {
      observations.push(observation.payload);
    }

    checkpoint = deferred.value;
    return observations;
  }

  try {
    assert.deepEqual(await poll(), []);
    // Repositories with issues turned off still have pull requests.
    assert.ok(requested.includes("/repos/me/quiet/pulls"));
    assert.ok(!requested.some(path => path.endsWith("/issues")));

    pulls = {
      ...pulls,
      "me/alpha": [
        ...pulls["me/alpha"],
        githubPull({ number: 4, title: "Fix the thing", head: "fix/thing" }),
        githubPull({ number: 5, title: "Work in progress", draft: true })
      ]
    };

    const [pull, ...rest] = await poll();

    assert.equal(rest.length, 0);
    assert.equal(pull.id, "github:me/alpha:pull:4");
    assert.equal(pull.type, "pull_request");
    assert.equal(pull.state, "open");
    assert.deepEqual(pull.facts, { minimum_decision: "dispatch" });
    assert.equal(pull.data.head, "fix/thing");
    assert.equal(pull.data.base, "main");
    assert.equal(pull.data.draft, false);

    // The draft is marked ready: new to the checkpoint, so emitted now.
    pulls["me/alpha"][2] = githubPull({ number: 5, title: "Work in progress" });

    assert.deepEqual((await poll()).map(p => p.data.number), [5]);
    assert.deepEqual(await poll(), []);
  }
  finally {
    globalThis.fetch = originalFetch;
  }
});

test("github pull request observations show merged pull requests as merged", () => {
  const pull = toPullRequestObservation(
    { observation: createObservation },
    "me/alpha",
    { ...githubPull({ number: 9, title: "Done" }), state: "closed", merged_at: "2026-01-02T00:00:00Z" }
  );

  assert.equal(pull.payload.state, "merged");
  assert.deepEqual(pull.payload.facts, {});
});

test("github inputs take a minimumDecision floor above the security label", () => {
  assert.throws(() => normalizeGithubConfig({ repo: "a/b", minimumDecision: "maybe" }), /minimumDecision must be one of/);

  const issue = toIssueObservation(
    { observation: createObservation },
    "me/alpha",
    { ...githubIssue({ number: 1, title: "Leak", updatedAt: "2026-01-01T00:00:00Z" }), labels: [{ name: "security" }] },
    normalizeGithubConfig({ repo: "me/alpha", minimumDecision: "escalate" })
  );

  assert.deepEqual(issue.payload.facts, { minimum_decision: "escalate" });
});

test("the old github-issues package is the github plugin", async () => {
  const { default: old } = await import("../plugins/github-issues/index.mjs");

  assert.equal(old, githubPlugin);
});

test("destinations can filter by decision, route, source, and type", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-destination-filters-"));
  const destinationPath = join(dir, "destination.mjs");
  const outputPath = join(dir, "output.log");

  await writeFile(
    destinationPath,
    destinationPluginSource(outputPath)
  );

  const runtime = new BrainstemRuntime({
    brainstem: fakeBrainstem({
      decision: "queue",
      route: "coding"
    }),
    config: checkpointConfig(join(dir, "checkpoints.json")),
    logger: silentLogger,
    plugins: [
      {
        module: "./plugins/static-observations/index.mjs",
        config: {
          observations: [
            {
              id: "test:filters",
              source: {
                type: "github",
                name: "repo"
              },
              type: "issue",
              state: "open",
              title: "Test",
              message: "Test"
            }
          ]
        }
      }
    ],
    destinations: [
      {
        module: destinationPath,
        decisions: ["queue"],
        routes: ["security"],
        sources: ["github"],
        types: ["issue"],
        config: { name: "wrong-route" }
      },
      {
        module: destinationPath,
        decisions: ["queue"],
        routes: ["coding"],
        sources: ["http"],
        types: ["issue"],
        config: { name: "wrong-source" }
      },
      {
        module: destinationPath,
        decisions: ["queue"],
        routes: ["coding"],
        sources: ["github"],
        types: ["pull_request"],
        config: { name: "wrong-type" }
      },
      {
        module: destinationPath,
        decisions: ["queue"],
        routes: ["coding"],
        sources: ["github"],
        types: ["issue"],
        config: { name: "matched" }
      }
    ]
  });

  await runtime.runOnce();

  const output = await readFile(outputPath, "utf8");

  assert.equal(output.trim(), "matched");
});

function githubRepo(fullName, extra = {}) {
  return {
    full_name: fullName,
    owner: { login: fullName.split("/")[0] },
    archived: false,
    disabled: false,
    has_issues: true,
    ...extra
  };
}

function githubPull({ number, title, draft = false, head = `branch-${number}` }) {
  return {
    number,
    state: "open",
    title,
    body: `${title} body`,
    draft,
    labels: [],
    head: { ref: head, sha: `sha${number}` },
    base: { ref: "main" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    closed_at: null,
    merged_at: null,
    html_url: `https://github.com/me/alpha/pull/${number}`,
    user: { login: "bob" }
  };
}

function githubIssue({
  number,
  title,
  updatedAt,
  state = "open"
}) {
  return {
    number,
    state,
    title,
    body: `${title} body`,
    labels: [],
    comments: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: updatedAt,
    closed_at:
      state === "closed"
        ? updatedAt
        : null,
    html_url: `https://github.com/owner/repo/issues/${number}`,
    user: {
      login: "alice"
    }
  };
}

function noContentResponse() {
  return {
    ok: true,
    status: 204,
    statusText: "No Content",
    async text() {
      return "";
    }
  };
}

function jsonResponse(value) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    async text() {
      return JSON.stringify(value);
    }
  };
}

async function* asyncIterable(chunks) {
  for (const chunk of chunks) {
    yield Buffer.from(chunk);
  }
}

function captureLogger(logs) {
  const push = level => (message, fields) => {
    logs.push({
      level,
      message,
      fields
    });
  };

  return {
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error")
  };
}


function checkpointConfig(path) {
  return {
    policy: config.policy,
    laya: config.laya,
    runtime: {
      records: {
        type: "memory"
      },
      checkpoints: {
        type: "json",
        path
      },
      retry: {
        attempts: 1,
        minDelayMs: 0,
        maxDelayMs: 0,
        factor: 1
      }
    }
  };
}

function fakeBrainstem({
  fail = false,
  decision = "ignore",
  route = null
} = {}) {
  return {
    async start() {},
    async close() {},
    async process(observation) {
      if (fail) {
        throw new Error("process failed");
      }

      return {
        version: "1",
        kind: "decision",
        payload: {
          observation_id: observation.payload.id,
          decision,
          route
        }
      };
    }
  };
}

function fakeLaya(counter) {
  return {
    async systemOne(_state, questions) {
      counter.count += 1;

      const name = Object.keys(questions)[0];
      const answer = name === "route"
        ? {
            choice: "coding",
            probabilities: {
              coding: 1
            }
          }
        : name === "severity"
          ? {
              score: 2
            }
          : {
              noul: 0.9
            };

      return {
        answers: {
          [name]: answer
        }
      };
    },

    async close() {}
  };
}

function checkpointPluginSource() {
  return `
export default {
  apiVersion: "brainstem.input/v1",
  name: "checkpoint-test",
  inputs: {
    default: {
      mode: "poll",
      async *poll(ctx) {
        const checkpoint = await ctx.checkpoint.get();
        const count = checkpoint?.count ?? 0;

        yield ctx.observation({
          id: \`checkpoint:test:\${count}\`,
          source: { type: "checkpoint", name: "test" },
          type: "item",
          state: "new",
          title: \`Item \${count}\`,
          message: \`Checkpoint count \${count}\`
        });

        ctx.checkpoint.defer({ count: count + 1 });
      }
    }
  }
};
`;
}

function afterCommitPluginSource({ checkpointPath, seenPath, fail = false }) {
  return `
import { readFile, writeFile } from "node:fs/promises";

export default {
  apiVersion: "brainstem.input/v1",
  name: "after-commit-test",
  inputs: {
    default: {
      mode: "poll",
      async *poll(ctx) {
        yield ctx.observation({
          id: "after-commit:test:1",
          source: { type: "after-commit", name: "test" },
          type: "item",
          state: "new",
          title: "Item",
          message: "An item"
        });

        ctx.checkpoint.defer({ count: 1 });
        ctx.checkpoint.afterCommit(async () => {
          await writeFile(${JSON.stringify(seenPath)}, await readFile(${JSON.stringify(checkpointPath)}, "utf8"));
        });
        ctx.checkpoint.afterCommit(() => {
          throw new Error("receipt failed");
        });

        if (${fail}) {
          throw new Error("poll failed");
        }
      }
    }
  }
};
`;
}

function destinationPluginSource(outputPath) {
  return `
import { appendFile } from "node:fs/promises";

export default {
  apiVersion: "brainstem.destination/v1",
  name: "destination-test",
  destinations: {
    default: {
      async handle(ctx) {
        await appendFile(${JSON.stringify(outputPath)}, ctx.config.name + "\\n");
      }
    }
  }
};
`;
}

function failingDestinationPluginSource() {
  return `
export default {
  apiVersion: "brainstem.destination/v1",
  name: "failing-destination-test",
  destinations: {
    default: {
      async handle() {
        throw new Error("destination exploded");
      }
    }
  }
};
`;
}

/*
 * Wrap { decision, observation, ... } as the brainstem.output
 * envelope a v2 destination receives.
 */
function outputEnvelope(payload) {
  return {
    version: "1",
    kind: "brainstem.output",
    payload: { pollId: null, input: {}, destination: {}, ...payload }
  };
}
