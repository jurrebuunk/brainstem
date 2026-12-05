import assert from "node:assert/strict";
import test from "node:test";

import {
  CORE_NODE_HEIGHT,
  CORE_NODE_WIDTH,
  PLUGIN_NODE_WIDTH,
  PORT_SIZE,
  buildFlowModel,
  rowCenter
} from "../web/src/flow/model.js";

/*
 * Issue #53: the wires vanished after a while while nodes and
 * handles kept rendering. React Flow drew wires from handles it had
 * measured in the DOM, and forgot those measurements each time the
 * page replaced a node object (every clock tick and event). The
 * model now declares every node's handles, so a wire can always be
 * placed, and the handle set does not change on live updates.
 */

const T0 = Date.parse("2026-12-05T18:00:00.000Z");
const at = seconds => new Date(T0 + seconds * 1000).toISOString();

const topology = {
  cores: [{ id: "core-a", status: "running" }, { id: "core-b", status: "lost" }],
  consistent: true,
  inputs: [
    { id: "dm-jurre", plugin: "@brainstem/matrix", input: "dm" },
    { id: "gh-jurrebuunk", plugin: "@brainstem/github", input: "notifications" },
    { id: "gh-jurrebuunk-pulls", plugin: "@brainstem/github", input: "pulls" }
  ],
  destinations: [
    { id: "log-decisions", plugin: "@brainstem/log-file", destination: "default" },
    { id: "bitch", plugin: "@brainstem/hermes", destination: "agent" },
    { id: "bitch-issues", plugin: "@brainstem/hermes", destination: "agent" },
    { id: "bob", plugin: "@brainstem/hermes", destination: "agent" },
    { id: "ops.room", plugin: "@brainstem/matrix", destination: "room" }
  ]
};

const ev = (kind, payload, seconds) => ({
  kind,
  receivedAt: at(seconds),
  payload: { timestamp: at(seconds), coreId: "core-a", ...payload }
});

// bitch takes a delivery and hands one observation back to the core.
const handoff = [
  ev("brainstem.input.poll.started", { id: "gh-jurrebuunk", pollId: "p1" }, 1),
  ev("brainstem.input.poll.completed", { id: "gh-jurrebuunk", pollId: "p1", emissions: [{ observationId: "o1", emissionId: "e1" }] }, 1),
  ev("brainstem.core.received", { emissionId: "e1", origin: { kind: "input", id: "gh-jurrebuunk" }, attempt: 1 }, 2),
  ev("brainstem.core.decision", { emissionId: "e1", origin: { kind: "input", id: "gh-jurrebuunk" }, attempt: 1 }, 3),
  ev("brainstem.core.routed", { deliveries: [{ destinationId: "bitch", deliveryKey: "d1" }] }, 3),
  ev("brainstem.destination.running", { destinationId: "bitch", deliveryKey: "d1", attempt: 1 }, 4),
  ev("brainstem.destination.completed", { destinationId: "bitch", deliveryKey: "d1", attempt: 1 }, 6),
  ev("brainstem.destination.emitted", { destinationId: "bitch", deliveryKey: "d1", emissions: [{ observationId: "x1", emissionId: "e2" }] }, 6),
  ev("brainstem.core.received", { emissionId: "e2", origin: { kind: "destination", id: "bitch" }, attempt: 1 }, 9),
  ev("brainstem.core.decision", { emissionId: "e2", origin: { kind: "destination", id: "bitch" }, attempt: 1 }, 10)
];

// The page as it runs: a model per second, events arriving as they happen.
const timeline = () => Array.from({ length: 16 }, (_, second) => buildFlowModel({
  topology,
  events: handoff.filter(event => Date.parse(event.payload.timestamp) <= T0 + second * 1000),
  now: T0 + second * 1000
}));

const handleIds = node => (node.handles ?? []).map(handle => `${handle.type}:${handle.id}`);

test("every wire ends on a handle its nodes declare, through a whole handoff", () => {
  const models = timeline();
  assert.ok(models.some(model => model.edges.some(edge => edge.type === "redirect")), "the redirect wire shows up");
  assert.ok(models.some(model => !model.edges.some(edge => edge.type === "redirect")), "and goes again");

  for (const [second, model] of models.entries()) {
    const nodes = new Map(model.nodes.map(node => [node.id, node]));
    const expectedWires = topology.inputs.length + topology.destinations.length;
    assert.ok(model.edges.length >= expectedWires, `t=${second}s: every configured wire is in the model`);

    for (const edge of model.edges) {
      const source = nodes.get(edge.source);
      const target = nodes.get(edge.target);
      assert.ok(source && target, `t=${second}s ${edge.id}: both ends exist`);
      assert.ok(handleIds(source).includes(`source:${edge.sourceHandle}`), `t=${second}s ${edge.id}: source handle ${edge.sourceHandle}`);
      assert.ok(handleIds(target).includes(`target:${edge.targetHandle}`), `t=${second}s ${edge.id}: target handle ${edge.targetHandle}`);
    }
  }
});

test("a live update never changes a node's handles", () => {
  // React Flow applies new nodes before new edges; a handle that
  // went away with its wire would leave that wire without an end.
  const models = timeline();
  const handlesOf = model => Object.fromEntries(model.nodes.filter(node => node.handles).map(node => [node.id, node.handles]));
  const first = handlesOf(models[0]);

  for (const [second, model] of models.entries()) {
    assert.deepEqual(handlesOf(model), first, `t=${second}s`);
  }
});

test("declared handles sit where the node components draw them", () => {
  const model = timeline()[0];
  const center = handle => ({ x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 });
  const byId = (node, id) => node.handles.find(handle => handle.id === id);

  const hermes = model.nodes.find(node => node.id === "plugin:destination:@brainstem/hermes");
  // Rows: bitch, bitch-issues, bob. Ports are centred on the row and
  // on the node's edge inside its 1px border, like .flow-port.
  assert.deepEqual(center(byId(hermes, "in-bob")), { x: 1, y: 1 + rowCenter(2) });
  assert.deepEqual(center(byId(hermes, "redirect-bitch")), { x: PLUGIN_NODE_WIDTH - 1, y: 1 + rowCenter(0) });
  assert.equal(byId(hermes, "in-bob").position, "left");
  assert.equal(byId(hermes, "redirect-bitch").position, "right");
  assert.equal(byId(hermes, "in-bob").width, PORT_SIZE);

  const matrix = model.nodes.find(node => node.id === "plugin:destination:@brainstem/matrix");
  assert.ok(byId(matrix, "in-ops_room"), "handle ids are sanitised like the edges' handle ids");

  const github = model.nodes.find(node => node.id === "plugin:input:@brainstem/github");
  assert.deepEqual(center(byId(github, "out-gh-jurrebuunk-pulls")), { x: PLUGIN_NODE_WIDTH - 1, y: 1 + rowCenter(1) });

  const core = model.nodes.find(node => node.id === "core");
  assert.deepEqual(center(byId(core, "in")), { x: 1, y: CORE_NODE_HEIGHT / 2 });
  assert.deepEqual(center(byId(core, "out")), { x: CORE_NODE_WIDTH - 1, y: CORE_NODE_HEIGHT / 2 });
  assert.deepEqual(center(byId(core, "redirect")), { x: CORE_NODE_WIDTH / 2, y: CORE_NODE_HEIGHT - 1 });
  assert.equal(byId(core, "redirect").position, "bottom");
});
