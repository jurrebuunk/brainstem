#!/usr/bin/env node
/*
 * Visible lag of the Flow view (issue #40).
 *
 *   node scripts/flow-lag.mjs [path/to/model.js]
 *
 * Feeds one scripted envelope (input -> core -> destination, a long
 * job, a handoff back to the core) to buildFlowModel and samples the
 * model every 100 ms. For each moment that matters it reports how long
 * after the event the drawn state agrees with what happened:
 *
 *   delivery    destination received the envelope -> its wire stops moving
 *   run start   destination.running               -> node status "running"
 *   finish      destination.completed             -> node no longer "running"
 *   finish (lit) destination.completed            -> node no longer highlighted
 *   handoff     core received the handoff         -> redirect wire stops moving
 *
 * Model lag only: the page re-renders on a 1 s clock and on every
 * event, which adds up to 1 s to the time-driven rows on any model.
 * Pass the model from main (git show main:web/src/flow/model.js) to
 * get the "before" numbers.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const modelPath = path.resolve(process.argv[2] ?? new URL("../web/src/flow/model.js", import.meta.url).pathname);
const { buildFlowModel } = await import(pathToFileURL(modelPath).href);

const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const at = s => new Date(T0 + s * 1000).toISOString();
const ev = (kind, payload, s) => ({ kind, receivedAt: at(s), payload: { timestamp: at(s), coreId: "core-a", ...payload } });

const topology = {
  cores: [{ id: "core-a", status: "running" }],
  consistent: true,
  inputs: [{ id: "app-log", plugin: "@brainstem/log-file", input: "lines" }],
  destinations: [{ id: "triage", plugin: "@brainstem/agentos-runner", destination: "default" }]
};
const inputOrigin = { kind: "input", id: "app-log" };
const triageOrigin = { kind: "destination", id: "triage", depth: 1, lineage: ["triage"] };

// Seconds: the job runs from 5 to 125; the handoff is received at 126.
const MOMENTS = { sent: 2, received: 5, finished: 125, handoffSent: 125, handoffReceived: 126 };
const events = [
  ev("brainstem.input.poll.started", { id: "app-log", pollId: "p1" }, 0),
  ev("brainstem.input.observation", { id: "app-log", pollId: "p1", emissionId: "e1", observation: { payload: { id: "o1" } } }, 0),
  ev("brainstem.input.poll.completed", { id: "app-log", pollId: "p1", observations: 1, emissions: [{ observationId: "o1", emissionId: "e1" }] }, 0),
  ev("brainstem.core.received", { emissionId: "e1", origin: inputOrigin, inputId: "app-log", attempt: 1 }, 1),
  ev("brainstem.core.decision", { emissionId: "e1", origin: inputOrigin, inputId: "app-log", attempt: 1, observationId: "o1" }, MOMENTS.sent),
  ev("brainstem.core.routed", { origin: inputOrigin, deliveries: [{ destinationId: "triage", deliveryKey: "k1" }] }, MOMENTS.sent),
  ev("brainstem.destination.running", { destinationId: "triage", deliveryKey: "k1", attempt: 1 }, MOMENTS.received),
  ev("brainstem.destination.emitted", {
    destinationId: "triage", deliveryKey: "k1", observations: ["o2"], emissions: [{ observationId: "o2", emissionId: "e2" }], depth: 1
  }, MOMENTS.handoffSent),
  ev("brainstem.destination.completed", { destinationId: "triage", deliveryKey: "k1", attempt: 1 }, MOMENTS.finished),
  ev("brainstem.core.received", { emissionId: "e2", origin: triageOrigin, attempt: 1 }, MOMENTS.handoffReceived),
  ev("brainstem.core.decision", { emissionId: "e2", origin: triageOrigin, attempt: 1, observationId: "o2" }, MOMENTS.handoffReceived + 1)
];

const sample = s => {
  const now = T0 + s * 1000;
  const model = buildFlowModel({ topology, events: events.filter(event => Date.parse(event.payload.timestamp) <= now), now });
  const edge = id => model.edges.find(candidate => candidate.id === id);
  const node = model.items.get("destination:triage").data;
  return {
    deliveryWire: Boolean(edge("edge-destination-triage")?.animated),
    redirectWire: Boolean(edge("edge-redirect-triage")?.animated),
    status: node.status,
    lit: Boolean(node.active)
  };
};

// Seconds from `from` until predicate holds (sampled every 100 ms, up to 10 min).
const lagUntil = (from, predicate) => {
  for (let tenths = 0; tenths <= 6000; tenths += 1) {
    if (predicate(sample(from + tenths / 10))) return tenths / 10;
  }
  return Infinity;
};
const fmt = s => s === Infinity ? "never" : `${s.toFixed(1)} s`;

const rows = [
  ["in flight shown", "core.routed -> wire moves", fmt(lagUntil(MOMENTS.sent, v => v.deliveryWire))],
  ["delivery", "received -> wire quiet", fmt(lagUntil(MOMENTS.received, v => !v.deliveryWire))],
  ["run start", "destination.running -> running", fmt(lagUntil(MOMENTS.received, v => v.status === "running"))],
  ["finish", "destination.completed -> not running", fmt(lagUntil(MOMENTS.finished, v => v.status !== "running"))],
  ["finish (lit)", "destination.completed -> unlit", fmt(lagUntil(MOMENTS.finished, v => !v.lit))],
  ["handoff", "core.received -> redirect quiet", fmt(lagUntil(MOMENTS.handoffReceived, v => !v.redirectWire))]
];

console.log(`model: ${path.relative(process.cwd(), modelPath)}`);
console.log("| moment | measured from -> to | visible lag |");
console.log("| --- | --- | --- |");
for (const row of rows) console.log(`| ${row.join(" | ")} |`);
