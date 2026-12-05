import assert from "node:assert/strict";
import test from "node:test";

import { PULSE_MS, buildFlowModel } from "../web/src/flow/model.js";

const NOW = Date.parse("2026-11-02T12:00:30.000Z");
const at = seconds => new Date(Date.parse("2026-11-02T12:00:00.000Z") + seconds * 1000).toISOString();

const topology = {
  cores: [
    { id: "core-a", status: "running", role: "all", queues: ["poll", "decide", "deliver"], lastSeenAt: at(25) },
    { id: "core-b", status: "lost", role: "all", queues: ["deliver"], lastSeenAt: at(-120) }
  ],
  consistent: true,
  inputs: [{ id: "test-app-log", plugin: "@brainstem/log-file", input: "lines" }],
  destinations: [
    { id: "log-triage", plugin: "@brainstem/agentos-runner", destination: "default" },
    { id: "issue-summary", plugin: "@brainstem/agentos-runner", destination: "default" },
    { id: "ops-room", plugin: "@brainstem/matrix", destination: "room" }
  ]
};

const event = (kind, payload, seconds = 20) => ({
  kind,
  receivedAt: at(seconds),
  payload: { timestamp: at(seconds), ...payload }
});

// One log-triage run that hands its report to ops-room.
const handoffRun = [
  event("brainstem.input.poll.started", { id: "test-app-log", coreId: "core-a", pollId: "p1" }, 10),
  event("brainstem.input.observation", { id: "test-app-log", pollId: "p1", observation: { payload: { id: "log:app:errors" } } }, 10),
  event("brainstem.core.decision", { observationId: "log:app:errors", inputId: "test-app-log", origin: { kind: "input", id: "test-app-log" } }, 11),
  event("brainstem.destination.running", { plugin: "@brainstem/agentos-runner", destination: "default", destinationId: "log-triage", observationId: "log:app:errors" }, 12),
  event("brainstem.destination.emitted", { plugin: "@brainstem/agentos-runner", destination: "default", destinationId: "log-triage", observations: ["agentos:log-triage:log:app:errors"], depth: 1 }, 20),
  event("brainstem.core.decision", { observationId: "agentos:log-triage:log:app:errors", inputId: null, origin: { kind: "destination", id: "log-triage", depth: 1, lineage: ["log-triage"] } }, 21),
  event("brainstem.destination.failed", { plugin: "@brainstem/matrix", destination: "room", destinationId: "ops-room", observationId: "agentos:log-triage:log:app:errors", dead: false }, 22)
];

// Items: the rows and the core, what the inspector shows.
const node = (model, id) => model.items.get(id);
const graphNode = (model, id) => model.nodes.find(candidate => candidate.id === id);
const edge = (model, id) => model.edges.find(candidate => candidate.id === id);

test("the flow is built from the topology: one node per plugin, one row per configured id", () => {
  const model = buildFlowModel({ topology, events: [], now: NOW });

  assert.equal(model.structure, "topology");
  assert.deepEqual([...model.items.keys()], [
    "input:test-app-log",
    "core",
    "destination:log-triage",
    "destination:issue-summary",
    "destination:ops-room"
  ]);
  assert.equal(node(model, "destination:issue-summary").data.label, "issue-summary");
  assert.equal(node(model, "destination:issue-summary").data.subtitle, "@brainstem/agentos-runner.default");

  const plugins = model.nodes.filter(candidate => candidate.type === "pluginNode");
  assert.deepEqual(plugins.map(candidate => [candidate.id, candidate.data.label, candidate.data.rows.map(row => row.id)]), [
    ["plugin:input:@brainstem/log-file", "log-file", ["input:test-app-log"]],
    ["plugin:destination:@brainstem/agentos-runner", "agentos-runner", ["destination:log-triage", "destination:issue-summary"]],
    ["plugin:destination:@brainstem/matrix", "matrix", ["destination:ops-room"]]
  ], "two tasks of one plugin are two rows of one node");

  const runner = graphNode(model, "plugin:destination:@brainstem/agentos-runner");
  assert.equal(runner.data.count, 2);
  assert.ok(runner.height > graphNode(model, "plugin:destination:@brainstem/matrix").height);

  // Every row keeps its own wire.
  const wire = id => edge(model, id);
  assert.deepEqual(
    [wire("edge-input-test-app-log").source, wire("edge-input-test-app-log").sourceHandle, wire("edge-input-test-app-log").target, wire("edge-input-test-app-log").targetHandle],
    ["plugin:input:@brainstem/log-file", "out-test-app-log", "core", "in"]
  );
  assert.deepEqual(
    [wire("edge-destination-issue-summary").source, wire("edge-destination-issue-summary").target, wire("edge-destination-issue-summary").targetHandle],
    ["core", "plugin:destination:@brainstem/agentos-runner", "in-issue-summary"]
  );
  assert.equal(wire("edge-destination-issue-summary").data.item, "destination:issue-summary");

  // Columns: inputs, core, destinations.
  const x = id => graphNode(model, id).position.x;
  assert.ok(x("plugin:input:@brainstem/log-file") < x("core"));
  assert.ok(x("core") < x("plugin:destination:@brainstem/matrix"));
  assert.ok(!model.nodes.some(candidate => candidate.type === "laneNode"), "no redirect lane without handoffs");
});

test("the core pool node summarises the registered cores", () => {
  const model = buildFlowModel({ topology, events: [], now: NOW });
  const core = node(model, "core");

  assert.equal(core.data.label, "Core pool");
  assert.equal(core.data.subtitle, "2 cores · 1 running · 1 lost");
  assert.equal(core.data.status, "degraded");
  assert.equal(model.cores.length, 2);

  const offline = buildFlowModel({ topology: { ...topology, cores: [{ id: "c", status: "stopped" }] }, events: [], now: NOW });
  assert.equal(node(offline, "core").data.status, "offline");

  const drift = buildFlowModel({ topology: { ...topology, consistent: false }, events: [], now: NOW });
  assert.equal(node(drift, "core").data.footnote, "cores loaded different configs");
});

test("a destination that hands off gets a redirect wire to the core while the handoff is in flight", () => {
  // handoffRun is older telemetry (no emission ids): the handoff is
  // an instant, so the redirect wire pulses once at the re-decision
  // (21 s) instead of staying for a fixed window.
  const live = buildFlowModel({ topology, events: handoffRun, now: Date.parse(at(22)) });

  assert.ok(!live.items.has("input:destination:log-triage"), "no fake input");

  const redirect = edge(live, "edge-redirect-log-triage");
  assert.equal(redirect.type, "redirect");
  assert.equal(redirect.source, "plugin:destination:@brainstem/agentos-runner");
  assert.equal(redirect.sourceHandle, "redirect-log-triage");
  assert.equal(redirect.target, "core");
  assert.equal(redirect.targetHandle, "redirect");
  assert.equal(redirect.animated, true);
  assert.equal(redirect.data.label, "log-triage → Core pool");
  assert.ok(!live.edges.some(candidate => candidate.id === "edge-redirect-issue-summary"));

  const lane = graphNode(live, "redirect-lane");
  assert.equal(lane.type, "laneNode");
  const bottom = Math.max(...live.nodes
    .filter(candidate => candidate.type === "pluginNode" || candidate.type === "coreNode")
    .map(candidate => candidate.position.y + candidate.height));
  assert.ok(redirect.data.laneY > bottom, "the lane runs under the graph");

  const row = graphNode(live, "plugin:destination:@brainstem/agentos-runner").data.rows[0];
  assert.deepEqual([row.id, row.redirects, row.handingOff], ["destination:log-triage", true, true]);
  assert.equal(node(live, "core").data.active, true, "the core lights up as for any decision");

  // Once the pulse is over the redirect line goes; the count stays in the inspector.
  const later = buildFlowModel({ topology, events: handoffRun, now: Date.parse(at(21)) + PULSE_MS + 1 });
  assert.equal(edge(later, "edge-redirect-log-triage"), undefined);
  assert.ok(!later.nodes.some(candidate => candidate.type === "laneNode"));
  assert.equal(node(later, "destination:log-triage").data.handingOff, false);
  assert.ok(node(later, "destination:log-triage").data.meta.some(item => item.label === "handoffs" && item.value === 1));
  assert.equal(node(later, "destination:ops-room").data.status, "retrying");
});

test("a dead destination shows on its row and wire", () => {
  const dead = [
    event("brainstem.destination.failed", { destinationId: "ops-room", plugin: "@brainstem/matrix", destination: "room", dead: true }, 15)
  ];
  const model = buildFlowModel({ topology, events: dead, now: Date.parse(at(200)) });

  assert.equal(node(model, "destination:ops-room").data.status, "dead", "stays dead after the activity window");
  assert.equal(edge(model, "edge-destination-ops-room").data.dead, true);
  assert.equal(edge(model, "edge-destination-ops-room").style.strokeDasharray, "5 5");
});

test("events are attributed to nodes by id", () => {
  const model = buildFlowModel({ topology, events: handoffRun, now: NOW });

  assert.deepEqual(model.nodeIdsFor(handoffRun[2]), ["input:test-app-log", "core"]);
  assert.deepEqual(model.nodeIdsFor(handoffRun[5]), ["core"], "a handed-off decision belongs to no input");
  assert.deepEqual(model.nodeIdsFor(handoffRun[4]), ["destination:log-triage"]);
  assert.deepEqual(model.nodeIdsFor(handoffRun[3]), ["destination:log-triage"], "not merged with issue-summary");
});

test("events from older runtimes map onto configured ids", () => {
  const legacy = [
    // No destinationId, but the plugin+name pair is unique: ops-room.
    event("brainstem.destination.running", { plugin: "@brainstem/matrix", destination: "room" }, 15),
    // A handoff recorded as input "destination:log-triage".
    event("brainstem.core.decision", { observationId: "agentos:log-triage:x", inputId: "destination:log-triage" }, 16),
    // Ambiguous pair (two agentos-runner entries): kept apart under its plugin key.
    event("brainstem.destination.running", { plugin: "@brainstem/agentos-runner", destination: "default" }, 17)
  ];
  const model = buildFlowModel({ topology, events: legacy, now: Date.parse(at(18)) });

  assert.deepEqual(model.nodeIdsFor(legacy[0]), ["destination:ops-room"]);
  assert.deepEqual(model.nodeIdsFor(legacy[1]), ["core"]);
  assert.equal(node(model, "destination:log-triage").data.handingOff, true, "a legacy handoff shows the same way");
  assert.ok(!model.items.has("input:destination:log-triage"));
  assert.deepEqual(model.nodeIdsFor(legacy[2]), ["destination:@brainstem/agentos-runner:default"]);
});

test("without a topology the flow falls back to snapshot and events", () => {
  const snapshot = event("brainstem.snapshot", {
    inputs: [{ id: "test-app-log", plugin: "@brainstem/log-file", input: "lines" }],
    destinations: [
      { id: "log-triage", plugin: "@brainstem/agentos-runner", destination: "default" },
      { plugin: "@brainstem/http-json", destination: "default" }
    ]
  }, 1);
  const model = buildFlowModel({ topology: null, events: [snapshot, ...handoffRun], now: Date.parse(at(22)) });

  assert.equal(model.structure, "events");
  assert.equal(node(model, "core").data.label, "Brainstem Core");
  assert.ok(node(model, "destination:log-triage"));
  assert.ok(node(model, "destination:@brainstem/http-json:default"), "a snapshot destination without id keeps its plugin key");
  assert.ok(node(model, "destination:ops-room"), "destinations seen only in events are added");
  assert.equal(node(model, "destination:log-triage").data.handingOff, true);
  assert.ok(![...model.items.keys()].some(id => id.startsWith("input:destination")));
});

test("the polling core is shown on inputs once there are several cores", () => {
  const model = buildFlowModel({ topology, events: handoffRun, now: NOW });
  assert.equal(node(model, "input:test-app-log").data.footnote, "polled by core-a");

  const single = buildFlowModel({ topology: { ...topology, cores: [topology.cores[0]] }, events: handoffRun, now: NOW });
  assert.equal(node(single, "input:test-app-log").data.footnote, null);
});

test("a malformed event does not break the model", () => {
  const model = buildFlowModel({ topology, events: [null, { kind: 42 }, ...handoffRun], now: NOW });
  assert.equal(model.items.size, 5);
});

test("node counters prefer database totals over the event window", () => {
  const nodeTotals = {
    "input:test-app-log": { polls: 812, observations: 9, decisions: 0, delivered: 0, handoffs: 0, errors: 0, lastAt: at(29) },
    core: { polls: 0, observations: 0, decisions: 31, delivered: 0, handoffs: 0, errors: 1, lastAt: at(21) },
    "destination:log-triage": { polls: 0, observations: 0, decisions: 0, delivered: 9, handoffs: 9, errors: 0, lastAt: at(20) }
  };
  const model = buildFlowModel({ topology, events: handoffRun, nodeTotals, now: NOW });
  const meta = id => Object.fromEntries(node(model, id).data.meta.map(item => [item.label, item.value]));

  assert.deepEqual(meta("input:test-app-log"), { polls: 812, outputs: 9, last: "now" });
  assert.deepEqual(meta("core"), { decisions: 31, errors: 1, last: "9s" });
  assert.deepEqual(meta("destination:log-triage"), { delivered: 9, errors: 0, handoffs: 9 });

  // Without totals the window is counted with the same fields.
  const windowOnly = buildFlowModel({ topology, events: handoffRun, now: NOW });
  const windowMeta = id => Object.fromEntries(node(windowOnly, id).data.meta.map(item => [item.label, item.value]));
  assert.equal(windowMeta("core").decisions, 2);
  assert.equal(windowMeta("destination:ops-room").errors, 1);
});

test("the core overview lists each core with its activity, for filtering", async () => {
  const { coreOverview, buildInspectorRecords } = await import("../web/src/telemetry/inspector-records.js");
  const items = [
    event("brainstem.input.poll.started", { id: "test-app-log", coreId: "core-a" }, 10),
    event("brainstem.core.decision", { observationId: "o1", coreId: "core-a" }, 11),
    event("brainstem.core.decision", { observationId: "o2", coreId: "core-c" }, 12),
    event("brainstem.destination.completed", { destinationId: "ops-room", coreId: "core-b" }, 13),
    event("brainstem.destination.failed", { destinationId: "ops-room", coreId: "core-b" }, 14)
  ].map((item, index) => ({ event: item, index }));

  const overview = coreOverview(topology.cores, items);
  assert.deepEqual(
    overview.map(core => [core.id, core.status, core.decided, core.delivered, core.polls, core.failed]),
    [
      ["core-a", "running", 1, 0, 1, 0],
      ["core-b", "lost", 0, 1, 0, 1],
      ["core-c", null, 1, 0, 0, 0]
    ],
    "registry cores first by status, then cores only seen in events"
  );

  const records = buildInspectorRecords({ id: "core" }, items);
  assert.deepEqual(records.map(record => record.coreId).sort(), ["core-a", "core-c"]);
});
