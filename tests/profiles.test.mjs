import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Brainstem, createObservation } from "../src/core/brainstem.mjs";
import { validateConfigSpec } from "../src/config/schema.mjs";
import { BrainstemRuntime } from "../src/runtime/runtime.mjs";
import { runtimeConfig, silentLogger, tempDir, writePlugin } from "./helpers/fixtures.mjs";

const LAYA = fileURLToPath(new URL("./fixtures/instruction-laya.mjs", import.meta.url));

const question = (type, value, extra = {}) => ({ type, instructions: `answer [${value}]`, ...extra });

// Incident questions: everything scores low.
const config = {
  policy: {
    dispatch: { attention: 0.65, actionable: 0.6 },
    queue: { actionable: 0.5, severity: 1.25 },
    actionableQueue: { actionable: 0.9 }
  },
  laya: {
    questions: {
      attention: question("noul", 0.3),
      actionable: question("noul", 0.3),
      severity: question("score", 0),
      route: question("choice", 0, { criteria: { infrastructure: "infra", general: "other" } })
    }
  },
  profiles: {
    // Chat: its own attention and actionable questions.
    chat: {
      laya: {
        questions: {
          attention: question("noul", 0.8),
          actionable: question("noul", 0.7)
        }
      }
    },
    // Same questions, a lower dispatch bar.
    lenient: {
      policy: { dispatch: { attention: 0.2, actionable: 0.2 } }
    }
  }
};

const observation = id => createObservation({
  id,
  source: { type: "matrix", name: "!room:test" },
  type: "message",
  state: "new",
  title: "Message from jurre",
  message: "jurre: hey whats up"
});

async function core() {
  const brainstem = new Brainstem(config, { layaModule: LAYA });
  await brainstem.start();
  return brainstem;
}

test("a profile's questions and policy decide its observations", async () => {
  const brainstem = await core();

  try {
    const plain = await brainstem.process(observation("a"));
    assert.equal(plain.payload.decision, "ignore");
    assert.equal(plain.payload.profile, undefined, "no profile field without a profile");

    const chat = await brainstem.process(observation("b"), { profile: "chat" });
    assert.equal(chat.payload.decision, "dispatch");
    assert.equal(chat.payload.profile, "chat");
    assert.deepEqual(chat.payload.signals, { attention: 0.8, actionable: 0.7, severity: null });

    // Only policy.dispatch overridden: the global questions, a lower bar.
    const lenient = await brainstem.process(observation("c"), { profile: "lenient" });
    assert.equal(lenient.payload.decision, "dispatch");
    assert.equal(lenient.payload.signals.attention, 0.3);
  }
  finally {
    await brainstem.close();
  }
});

test("decisions are cached per profile", async () => {
  const brainstem = await core();

  try {
    globalThis.instructionLayaCalls = 0;

    await brainstem.process(observation("x"), { profile: "chat" });
    const calls = globalThis.instructionLayaCalls;
    assert.ok(calls > 0);

    const again = await brainstem.process(observation("x"), { profile: "chat" });
    assert.equal(globalThis.instructionLayaCalls, calls, "same profile, same state: cached");
    assert.equal(again.payload.decision, "dispatch");

    const plain = await brainstem.process(observation("x"));
    assert.ok(globalThis.instructionLayaCalls > calls, "another profile is evaluated again");
    assert.equal(plain.payload.decision, "ignore");
  }
  finally {
    await brainstem.close();
  }
});

test("an unknown profile fails the decision", async () => {
  const brainstem = await core();

  try {
    await assert.rejects(
      brainstem.process(observation("u"), { profile: "missing" }),
      /Unknown decision profile 'missing'/
    );
  }
  finally {
    await brainstem.close();
  }
});

test("reconfigure applies changed profiles", async () => {
  const brainstem = await core();

  try {
    assert.equal((await brainstem.process(observation("r1"), { profile: "chat" })).payload.decision, "dispatch");

    await brainstem.reconfigure({
      ...config,
      profiles: { chat: { laya: { questions: { attention: question("noul", 0.1) } } } }
    });

    assert.equal((await brainstem.process(observation("r2"), { profile: "chat" })).payload.decision, "ignore");
  }
  finally {
    await brainstem.close();
  }
});

test("config validation checks profiles and the names entries use", () => {
  const valid = {
    ...config,
    inputs: [{ id: "dm", module: "x", profile: "chat" }],
    destinations: [{ id: "agent", module: "y", profile: "lenient" }]
  };

  assert.deepEqual(validateConfigSpec(valid), []);

  assert.match(
    validateConfigSpec({ ...valid, inputs: [{ id: "dm", module: "x", profile: "nope" }] }).join("\n"),
    /\/inputs\/0\/profile: unknown profile 'nope'/
  );
  assert.match(
    validateConfigSpec({ ...valid, destinations: [{ module: "y", profile: "nope" }] }).join("\n"),
    /\/destinations\/0\/profile: unknown profile 'nope'/
  );
  assert.match(
    validateConfigSpec({ ...valid, profiles: { "bad name": {} } }).join("\n"),
    /profile names may only contain/
  );
  assert.notDeepEqual(
    validateConfigSpec({ ...valid, profiles: { chat: { policy: { dispatch: { attention: -1 } } } } }),
    []
  );
  assert.notDeepEqual(
    validateConfigSpec({ ...valid, profiles: { chat: { questions: {} } } }),
    [],
    "questions belong under laya"
  );
});

const echoInput = `
export default {
  apiVersion: "brainstem.input/v1",
  name: "echo",
  inputs: {
    default: {
      mode: "poll",
      async *poll(ctx) {
        yield ctx.observation({
          id: "echo:1",
          source: { type: "echo", name: "e" },
          type: "message",
          state: "new",
          title: "hi",
          message: "hi"
        });
      }
    }
  }
};
`;

const emittingDestination = `
export default {
  apiVersion: "brainstem.destination/v2",
  name: "emitter",
  destinations: {
    default: {
      async handle(ctx, output) {
        const observation = output.payload.observation.payload;
        if (observation.id.startsWith("report:")) return;
        ctx.emit({
          version: "1",
          kind: "observation",
          payload: {
            id: "report:" + observation.id,
            source: { type: "agent", name: "a" },
            type: "report",
            state: "new",
            timestamp: new Date().toISOString(),
            title: "report",
            message: "report",
            facts: {},
            data: {}
          }
        });
      }
    }
  }
};
`;

test("the runtime decides with the profile of the input, or of the destination for handoffs", async () => {
  const dir = await tempDir("profiles");
  const inputPath = await writePlugin(dir, "input.mjs", echoInput);
  const destinationPath = await writePlugin(dir, "destination.mjs", emittingDestination);
  const seen = [];

  const runtime = new BrainstemRuntime({
    brainstem: {
      async start() {},
      async close() {},
      async process(observation, options) {
        seen.push([observation.payload.id, options?.profile ?? null]);
        return {
          version: "1",
          kind: "decision",
          payload: { observation_id: observation.payload.id, revision: 1, decision: "dispatch", route: "general" }
        };
      }
    },
    config: { ...runtimeConfig(join(dir, "checkpoints.json")), profiles: config.profiles },
    logger: silentLogger,
    plugins: [{ id: "echo", module: inputPath, profile: "chat" }],
    destinations: [{ id: "agent", module: destinationPath, decisions: "all", profile: "lenient" }]
  });

  await runtime.runOnce();

  assert.deepEqual(seen, [
    ["echo:1", "chat"],
    ["report:echo:1", "lenient"]
  ]);
});

test("a profile with thresholds above 1 leaves the decision to minimum_decision", async () => {
  const chat = {
    policy: {
      dispatch: { attention: 1.1, actionable: 1.1 },
      queue: { actionable: 1.1, severity: 5 },
      actionableQueue: { actionable: 1.1 }
    },
    // Laya would say yes to everything.
    laya: { questions: { attention: question("noul", 1), actionable: question("noul", 1), severity: question("score", 4) } }
  };
  const settings = { ...config, profiles: { chat } };

  assert.deepEqual(validateConfigSpec(settings), []);

  const brainstem = new Brainstem(settings, { layaModule: LAYA });
  await brainstem.start();

  try {
    const ack = await brainstem.process(observation("ack"), { profile: "chat" });
    assert.equal(ack.payload.decision, "ignore");

    const floored = observation("msg");
    floored.payload.facts = { minimum_decision: "dispatch" };
    const message = await brainstem.process(floored, { profile: "chat" });
    assert.equal(message.payload.decision, "dispatch");
    assert.equal(message.payload.route, "infrastructure", "Laya still picks the route");
  }
  finally {
    await brainstem.close();
  }
});
