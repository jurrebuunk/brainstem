import assert from "node:assert/strict";
import test from "node:test";

import { PULSE_MS, TRANSFER_STALE_MS, WIRE_LINGER_MS, buildFlowModel } from "../web/src/flow/model.js";

/*
 * Issue #40: wires show transfers, nodes show work. Every hop type
 * (input -> core, core -> destination, destination -> core) with
 * the telemetry the runtime sends.
 */

const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const at = seconds => new Date(T0 + seconds * 1000).toISOString();
// Just past the linger a settled transfer leaves on its wire.
const LANDED = WIRE_LINGER_MS / 1000 + 0.1;

const topology = {
  cores: [{ id: "core-a", status: "running" }],
  consistent: true,
  inputs: [{ id: "app-log", plugin: "@brainstem/log-file", input: "lines" }],
  destinations: [
    { id: "triage", plugin: "@brainstem/agentos-runner", destination: "default" },
    { id: "ops-room", plugin: "@brainstem/matrix", destination: "room" }
  ]
};

const ev = (kind, payload, seconds) => ({
  kind,
  receivedAt: at(seconds),
  payload: { timestamp: at(seconds), coreId: "core-a", ...payload }
});

const inputOrigin = { kind: "input", id: "app-log" };
const triageOrigin = { kind: "destination", id: "triage", depth: 1, lineage: ["triage"] };

// The runtime's events for one envelope, hop by hop.
const poll = (pollId, emissions, s) => [
  ev("brainstem.input.poll.started", { id: "app-log", pollId }, s),
  ev("brainstem.input.poll.completed", {
    id: "app-log",
    pollId,
    observations: emissions.length,
    emissions: emissions.map(([observationId, emissionId]) => ({ observationId, emissionId }))
  }, s)
];
const received = (emissionId, s, { origin = inputOrigin, attempt = 1 } = {}) =>
  ev("brainstem.core.received", { emissionId, origin, inputId: origin.kind === "input" ? origin.id : null, attempt }, s);
const decided = (emissionId, s, { origin = inputOrigin, attempt = 1 } = {}) =>
  ev("brainstem.core.decision", { emissionId, origin, inputId: origin.kind === "input" ? origin.id : null, attempt }, s);
const decideFailed = (emissionId, s, { origin = inputOrigin, attempt = 1, dead = false } = {}) =>
  ev("brainstem.core.failed", { emissionId, origin, inputId: origin.kind === "input" ? origin.id : null, attempt, dead }, s);
const routed = (deliveries, s, origin = inputOrigin) =>
  ev("brainstem.core.routed", { origin, deliveries: deliveries.map(([destinationId, deliveryKey]) => ({ destinationId, deliveryKey })) }, s);
const destination = (kind, destinationId, deliveryKey, s, extra = {}) =>
  ev(`brainstem.destination.${kind}`, { destinationId, deliveryKey, attempt: 1, ...extra }, s);
const emitted = (destinationId, deliveryKey, emissions, s) =>
  destination("emitted", destinationId, deliveryKey, s, {
    observations: emissions.map(([observationId]) => observationId),
    emissions: emissions.map(([observationId, emissionId]) => ({ observationId, emissionId })),
    depth: 1
  });

const model = (events, seconds, extra = {}) =>
  buildFlowModel({ topology, events, now: T0 + seconds * 1000, ...extra });
const wire = (m, id) => m.edges.find(edge => edge.id === id);
const item = (m, id) => m.items.get(id).data;
const INPUT = "edge-input-app-log";
const TRIAGE = "edge-destination-triage";
const OPS = "edge-destination-ops-room";
const REDIRECT = "edge-redirect-triage";

test("input -> core: the wire moves from send to receipt, not while the core decides", () => {
  const events = [...poll("p1", [["o1", "e1"]], 10)];

  const sent = model(events, 11);
  assert.equal(wire(sent, INPUT).animated, true, "queued for a core");
  assert.equal(wire(sent, INPUT).data.pending, 1);
  assert.equal(item(sent, "core").status, "idle", "the core has not got it yet");

  events.push(received("e1", 12));
  const deciding = model(events, 12 + LANDED);
  assert.equal(wire(deciding, INPUT).animated, false, "received: the wire is quiet");
  assert.equal(item(deciding, "core").status, "deciding", "the core works without an active wire");
  assert.equal(item(deciding, "core").active, true);

  events.push(decided("e1", 40));
  const done = model(events, 40 + PULSE_MS / 1000 + 0.1);
  assert.equal(wire(done, INPUT).animated, false, "a decision does not refresh the upstream wire");
  assert.equal(item(done, "core").status, "idle");
});

test("core -> destination: receipt followed by a long job keeps the wire quiet and the node running", () => {
  const events = [
    ...poll("p1", [["o1", "e1"]], 0),
    received("e1", 1),
    decided("e1", 2),
    routed([["triage", "k-triage"]], 2)
  ];

  assert.equal(wire(model(events, 3), TRIAGE).animated, true, "routed: in flight to the destination");
  assert.equal(item(model(events, 3), "destination:triage").status, "idle");

  events.push(destination("running", "triage", "k-triage", 5));
  for (const seconds of [5 + LANDED, 60, 30 * 60]) {
    const m = model(events, seconds);
    assert.equal(wire(m, TRIAGE).animated, false, `received; still quiet at ${seconds}s`);
    assert.equal(item(m, "destination:triage").status, "running");
  }

  events.push(destination("completed", "triage", "k-triage", 45 * 60));
  const finished = model(events, 45 * 60 + PULSE_MS / 1000 + 0.1);
  assert.equal(item(finished, "destination:triage").status, "idle", "finished: not running, no recency tail");
  assert.equal(item(finished, "destination:triage").active, false);
  assert.equal(wire(finished, TRIAGE).animated, false);
});

test("a landed transfer keeps its wire moving briefly, then it goes quiet", () => {
  const events = [...poll("p1", [["o1", "e1"]], 10), received("e1", 10.05)];

  const landed = model(events, 10.5);
  assert.equal(wire(landed, INPUT).animated, true, "settled within milliseconds, still visible");
  assert.equal(wire(landed, INPUT).data.pending, 0, "nothing is in flight");

  assert.equal(wire(model(events, 10.05 + LANDED), INPUT).animated, false, "quiet after the linger");
  assert.equal(wire(model(events, 3600), INPUT).animated, false, "replayed history shows no linger");
});

test("destination -> core: the redirect wire exists only while a handoff is in flight", () => {
  const events = [
    destination("running", "triage", "k-triage", 0),
    emitted("triage", "k-triage", [["report:o1", "h1"]], 20),
    destination("completed", "triage", "k-triage", 20)
  ];

  const inFlight = model(events, 21);
  assert.equal(wire(inFlight, REDIRECT).animated, true);
  assert.equal(wire(inFlight, REDIRECT).data.pending, 1);
  assert.equal(item(inFlight, "destination:triage").handingOff, true);
  assert.ok(inFlight.nodes.some(node => node.type === "laneNode"));

  events.push(received("h1", 22, { origin: triageOrigin }), decided("h1", 23, { origin: triageOrigin }));
  const later = model(events, 30);
  assert.equal(wire(later, REDIRECT), undefined, "no transfer left: the line is removed");
  assert.ok(!later.nodes.some(node => node.type === "laneNode"));
  assert.ok(
    item(later, "destination:triage").meta.some(entry => entry.label === "handoffs" && entry.value === 1),
    "past handoffs stay in the inspector"
  );
  assert.equal(wire(later, INPUT).animated, false, "a handoff never lights an input wire");
});

test("simultaneous envelopes on one hop: settling one does not clear its neighbour", () => {
  const events = [
    ...poll("p1", [["o1", "e1"], ["o2", "e2"]], 0),
    received("e1", 1)
  ];
  let m = model(events, 1.5);
  assert.equal(wire(m, INPUT).animated, true, "e2 is still in flight");
  assert.equal(wire(m, INPUT).data.pending, 1);

  events.push(received("e2", 2));
  m = model(events, 2 + LANDED);
  assert.equal(wire(m, INPUT).animated, false);

  // Two deliveries of different observations to one destination.
  events.push(
    routed([["triage", "k1"], ["ops-room", "k-ops"]], 3),
    routed([["triage", "k2"]], 3),
    destination("running", "triage", "k1", 4)
  );
  m = model(events, 4.5);
  assert.equal(wire(m, TRIAGE).data.pending, 1, "k2 is still queued behind k1");
  assert.equal(wire(m, TRIAGE).animated, true);
  assert.equal(wire(m, OPS).animated, true, "another destination's transfer is independent");

  events.push(destination("completed", "triage", "k1", 6), destination("running", "triage", "k2", 6));
  m = model(events, 9);
  assert.equal(wire(m, TRIAGE).animated, false);
  assert.equal(wire(m, OPS).animated, true);
  assert.equal(item(m, "destination:triage").status, "running", "k2 runs");
});

test("retry: a failed attempt settles, the retry is a new transfer; a dead job leaves nothing in flight", () => {
  const events = [
    routed([["ops-room", "k-ops"]], 0),
    destination("running", "ops-room", "k-ops", 1),
    destination("failed", "ops-room", "k-ops", 2, { dead: false, retryInMs: 5000 })
  ];
  let m = model(events, 3);
  assert.equal(wire(m, OPS).animated, true, "back on the queue: attempt 2 in flight");
  assert.equal(item(m, "destination:ops-room").status, "retrying");

  events.push(destination("running", "ops-room", "k-ops", 7, { attempt: 2 }));
  m = model(events, 7 + LANDED);
  assert.equal(wire(m, OPS).animated, false);
  assert.equal(item(m, "destination:ops-room").status, "running");

  events.push(destination("failed", "ops-room", "k-ops", 9, { attempt: 2, dead: true }));
  m = model(events, 20);
  assert.equal(wire(m, OPS).animated, false);
  assert.equal(wire(m, OPS).data.dead, true);
  assert.equal(item(m, "destination:ops-room").status, "dead");

  // Decide hop: a failed decision returns to the decide queue.
  const decide = [...poll("p1", [["o1", "e1"]], 0), received("e1", 1), decideFailed("e1", 2)];
  assert.equal(wire(model(decide, 3), INPUT).animated, true, "retry in flight");
  decide.push(received("e1", 5, { attempt: 2 }));
  assert.equal(wire(model(decide, 5 + LANDED), INPUT).animated, false);
  decide.push(decideFailed("e1", 6, { attempt: 2, dead: true }));
  assert.equal(wire(model(decide, 7), INPUT).animated, false, "dead: nothing in flight");
  assert.equal(item(model(decide, 7), "core").status, "idle");
});

test("duplicate and out-of-order events never resurrect a settled transfer", () => {
  const send = poll("p1", [["o1", "e1"]], 0);
  const receipt = received("e1", 1);
  const route = routed([["triage", "k1"]], 2);
  const running = destination("running", "triage", "k1", 3);
  const completed = destination("completed", "triage", "k1", 4);

  // Receipt before send (two cores, one stream).
  let m = model([receipt, ...send], 10);
  assert.equal(wire(m, INPUT).animated, false);

  // Duplicates of everything.
  m = model([...send, receipt, ...send, receipt, route, running, route, running, completed, running], 10);
  assert.equal(wire(m, INPUT).animated, false);
  assert.equal(wire(m, TRIAGE).animated, false);
  assert.equal(item(m, "destination:triage").status, "idle", "a late duplicate start does not reopen the run");

  // Completion seen before its start.
  m = model([route, completed, running], 10);
  assert.equal(wire(m, TRIAGE).animated, false);
  assert.equal(item(m, "destination:triage").status, "idle");

  // A stale attempt-1 send after attempt 2 was received.
  m = model([
    destination("running", "triage", "k1", 1, { attempt: 2 }),
    route
  ], 3);
  assert.equal(wire(m, TRIAGE).data.pending, 0, "the late attempt-1 send is ignored");
  m = model([destination("running", "triage", "k1", 1, { attempt: 2 }), route], 1 + PULSE_MS / 1000 + 0.1);
  assert.equal(wire(m, TRIAGE).animated, false);
});

test("refresh and reconnect: replay draws what is live, and no old pulses", () => {
  const history = [
    ...poll("p1", [["o1", "e1"], ["o2", "e2"]], 0),
    received("e1", 1),
    decided("e1", 2),
    routed([["triage", "k1"]], 2),
    destination("running", "triage", "k1", 3),
    destination("completed", "triage", "k1", 4)
  ];

  // Page reload 10 minutes later: same events, rebuilt from scratch.
  const reloaded = model(history, 600 - 1);
  assert.equal(wire(reloaded, INPUT).animated, true, "e2 was never received: still in flight");
  assert.equal(wire(reloaded, TRIAGE).animated, false);
  assert.equal(item(reloaded, "core").active, false, "no replayed pulse");
  assert.equal(item(reloaded, "destination:triage").active, false);

  // Reconnect: the stream repeats events already loaded.
  const reconnected = model([...history, ...history.slice(2)], 600 - 1);
  assert.deepEqual(
    reconnected.edges.map(edge => [edge.id, edge.animated]),
    reloaded.edges.map(edge => [edge.id, edge.animated])
  );

  // Past TRANSFER_STALE_MS an unreceived transfer is stale, not moving.
  const stale = model(history, TRANSFER_STALE_MS / 1000 + 1);
  assert.equal(wire(stale, INPUT).animated, false);
  assert.equal(wire(stale, INPUT).data.stale, 1);
  assert.ok(wire(stale, INPUT).className.includes("edge-stale"));
});

test("node status is unknown, not running, when its core is gone", () => {
  const events = [routed([["triage", "k1"]], 0), destination("running", "triage", "k1", 1)];
  const lost = buildFlowModel({
    topology: { ...topology, cores: [{ id: "core-a", status: "lost" }, { id: "core-b", status: "running" }] },
    events,
    now: T0 + 5_000
  });
  assert.equal(item(lost, "destination:triage").status, "stale");
});

test("hops without send telemetry (older runtimes) pulse once instead of claiming pending", () => {
  const legacy = [
    ev("brainstem.input.observation", { id: "app-log", pollId: "p1" }, 0),
    ev("brainstem.core.decision", { observationId: "o1", inputId: "app-log", origin: inputOrigin }, 1),
    ev("brainstem.destination.running", { destinationId: "triage" }, 2),
    ev("brainstem.destination.emitted", { destinationId: "triage", observations: ["r1"] }, 3)
  ];

  const now = model(legacy, 3.5);
  assert.equal(wire(now, TRIAGE).animated, true, "pulse at receipt");
  assert.equal(wire(now, REDIRECT).animated, true);
  assert.equal(wire(now, INPUT).animated, false, "pulse from 1 s has expired");

  const later = model(legacy, 3 + PULSE_MS / 1000 + 0.1);
  assert.ok(later.edges.every(edge => !edge.animated), "pulses expire by event time");
  assert.equal(wire(later, REDIRECT), undefined);
});

test("input work: every poll attempt closes on its own terminal event (#51)", () => {
  const started = (pollId, attempt, s) => ev("brainstem.input.poll.started", { id: "app-log", pollId, attempt }, s);
  const failed = (pollId, attempt, s, dead = false) =>
    ev("brainstem.input.poll.failed", { id: "app-log", pollId, attempt, dead, error: "down" }, s);

  // Failure, then a successful retry.
  const retried = [started("p1", 1, 10), failed("p1", 1, 11)];
  assert.equal(item(model(retried, 11), "input:app-log").status, "idle", "the failed attempt is closed");
  retried.push(started("p2", 2, 12));
  assert.equal(item(model(retried, 12), "input:app-log").status, "polling", "the retry polls");
  retried.push(...poll("p2", [], 13).slice(1));
  assert.equal(item(model(retried, 14), "input:app-log").status, "idle");

  // Cancelled (stopping the core, or a lost lease).
  const cancelled = [started("p3", 1, 10), ev("brainstem.input.poll.cancelled", { id: "app-log", pollId: "p3", attempt: 1 }, 11)];
  assert.equal(item(model(cancelled, 12), "input:app-log").status, "idle");
});

test("input work: telemetry from runtimes before per-attempt poll events still settles (#51)", () => {
  // Old runtimes: a new pollId per retry, no terminal event for the
  // failed ones, one pollId-less .failed after the last retry.
  const legacy = [
    ev("brainstem.input.poll.started", { id: "app-log", pollId: "p1" }, 10),
    ev("brainstem.input.poll.started", { id: "app-log", pollId: "p2" }, 11),
    ev("brainstem.input.poll.started", { id: "app-log", pollId: "p3" }, 12)
  ];
  assert.equal(item(model(legacy, 12), "input:app-log").status, "polling");
  legacy.push(ev("brainstem.input.poll.failed", { id: "app-log", error: "down" }, 13));
  assert.equal(item(model(legacy, 14), "input:app-log").status, "idle", "nothing left polling");

  const retriedOk = [
    ev("brainstem.input.poll.started", { id: "app-log", pollId: "p1" }, 10),
    ...poll("p2", [], 11)
  ];
  assert.equal(item(model(retriedOk, 12), "input:app-log").status, "idle", "the abandoned attempt is closed by the retry");
});
